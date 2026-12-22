import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attention, dropWaitingEvents, poolFunding, type Alert } from "../src/alerts.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import type { Need } from "../src/funding.ts";
import { logger } from "../src/log.ts";
import { attentionOf } from "../src/server.ts";
import type { PaymentRow } from "../src/settlement.ts";
import { openStore } from "../src/store.ts";

const SECRET = "s".repeat(40);
const NOW = 1_900_000_000;

function setup({ webhook = "https://alerts.example/hook" as string | null, backupEvery = 0, store = openStore(mkdtempSync(join(tmpdir(), "sa-alerts-"))) } = {}) {
  const lines: { level: string; msg: string; key?: string }[] = [];
  const sent: { body: string; signature: string }[] = [];
  const state = {
    clock: NOW,
    stuck: [] as { payment: PaymentRow; error: string | null }[],
    pauses: [] as { agentId: string; reason: string; at: number }[],
    failing: [] as { agentId: string; since: number; error: string }[],
    rotations: [] as { agentId: string; startedAt: number }[],
    needs: [] as Need[],
    /** Why the wallets' balances cannot be read right now, if they cannot. */
    unread: null as string | null,
    indexer: { ok: true, detail: "20 blocks behind the head." },
    receiver: "up" as "up" | "down",
    backup: null as number | null,
  };
  const alerts = attention({
    config: { publicUrl: "https://desk.test", alerts: { webhook, secret: webhook ? SECRET : null } },
    store,
    till: { stuck: () => state.stuck },
    mail: { pauses: () => state.pauses },
    pool: { failing: () => state.failing, rotations: () => state.rotations },
    funding: async () => {
      if (state.unread) throw new Error(state.unread);
      return state.needs;
    },
    indexer: async () => state.indexer,
    backups: { every: backupEvery, dir: "/data/backups", newest: () => state.backup },
    log: logger({ write: (line) => void lines.push(JSON.parse(line)) }),
    send: (async (_url: string, init: RequestInit) => {
      if (state.receiver === "down") throw new Error("connection refused");
      sent.push({ body: String(init.body), signature: (init.headers as Record<string, string>)["x-shipped-agents-signature"]! });
      return new Response(null, { status: 204 });
    }) as typeof fetch,
    now: () => state.clock,
  });
  return { store, alerts, lines, sent, state };
}

const kinds = (list: Alert[]) => list.map((a) => a.kind).sort();

test("each condition that needs a person is raised once, logged, and cleared once it no longer holds", async () => {
  const { store, alerts, lines, state } = setup({ webhook: null });
  for (let i = 0; i < 3; i++) alerts.loop("desk", new Error("rpc down"));
  store.seats.add({ id: "h1", agent_id: "12", client: "0x00000000000000000000000000000000000000c1", opened_at: NOW, ends_at: NOW, billed_through: NOW });
  store.seats.set("h1", { state: "releasing", wipe_attempts: 3, wipe_error: "notes: 2 notes" });
  state.stuck = [{ payment: { id: "p1", task_id: "t1", want: "refund", updated_at: NOW - 3_600 } as PaymentRow, error: "reverted" }];
  state.pauses = [{ agentId: "12", reason: "three hard bounces in a week", at: NOW - 60 }];
  state.failing = [{ agentId: "7", since: NOW - 900, error: "out of gas" }, { agentId: "8", since: NOW - 60, error: "timeout" }];
  state.needs = [{ address: "0x00000000000000000000000000000000000000d1", amount: "0.0001", token: "ETH", chain: "Robinhood Chain", why: "desk: opens engagements", chainId: 4663, asset: null, decimals: 18, floor: "100000000000000", units: "100000000000000" }];
  state.indexer = { ok: false, detail: "700 blocks behind the head." };

  assert.deepEqual(alerts.list(), { alerts: [], checkedAt: null });
  await alerts.pass();
  assert.deepEqual(kinds(alerts.list().alerts), ["attestation_failing", "funding", "indexer_lag", "mail_paused", "movement_stuck", "release_stuck"], "three failed passes are not yet a failing loop; a minute-old attestation failure waits");
  const byKind = Object.fromEntries(alerts.list().alerts.map((a) => [a.kind, a.detail]));
  assert.equal(byKind.funding, "desk: opens engagements: send 0.0001 ETH on Robinhood Chain to 0x00000000000000000000000000000000000000d1.");
  assert.equal(byKind.movement_stuck, "The refund of task t1's payment has not reached the chain: reverted");
  assert.equal(lines.filter((l) => l.level === "warn" && l.msg.startsWith("alert: ")).length, 6);

  alerts.loop("desk", new Error("rpc down"));
  await alerts.pass();
  assert.ok(kinds(alerts.list().alerts).includes("loop_failing"));
  assert.equal(lines.filter((l) => l.msg === "alert: funding").length, 1, "a condition that holds is not raised again");

  alerts.loop("desk");
  state.pauses = [];
  state.indexer = { ok: true, detail: "20 blocks behind the head." };
  state.needs = [];
  state.clock += 15;
  await alerts.pass();
  assert.deepEqual(lines.filter((l) => l.msg.startsWith("alert cleared: ")).map((l) => [l.level, l.msg]).sort(), [["info", "alert cleared: funding"], ["info", "alert cleared: indexer_lag"], ["info", "alert cleared: loop_failing"], ["info", "alert cleared: mail_paused"]], "a need met clears at the next pass");
});

test("a wallet rotation unfinished after fifteen minutes needs a person, once, and is cleared when it finishes", async () => {
  const { alerts, lines, state } = setup({ webhook: null });
  state.rotations = [{ agentId: "26695", startedAt: NOW - 600 }];
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts, [], "ten minutes in, it may still be running");
  state.clock += 300;
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts.map((a) => [a.kind, a.key, a.detail]), [["rotation_stopped", "rotation:26695", "Agent 26695's wallet rotation began at 2030-03-17 17:36:40Z and has not finished, so the agent takes no new work. Run ops rotate 26695 again: it carries on from the step it reached."]]);
  state.clock += 600;
  await alerts.pass();
  assert.equal(lines.filter((l) => l.msg === "alert: rotation_stopped").length, 1, "raised once");
  state.rotations = [];
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts, []);
  assert.equal(lines.filter((l) => l.msg === "alert cleared: rotation_stopped").length, 1, "cleared when the rotation finished");
});

test("checkpoints of one agent that keep failing need a person, and one that works clears it", async () => {
  const { alerts } = setup({ webhook: null });
  for (let i = 0; i < 2; i++) alerts.checkpoint("77", new Error("unreadable entry 3"));
  alerts.checkpoint("78", new Error("timed out"));
  alerts.checkpoint("78");
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts, [], "two failures in a row are not yet a pattern");
  alerts.checkpoint("77", new Error("unreadable entry 3"));
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts.map((a) => [a.kind, a.key, a.detail]), [["checkpoint_failing", "checkpoint:77", "Agent 77's checkpoint failed 3 times in a row: unreadable entry 3"]]);
  alerts.checkpoint("77");
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts, []);
});

test("with backups on a schedule, a newest backup older than twice the interval needs a person", async () => {
  const off = setup({ webhook: null });
  off.state.clock += 30 * 86_400;
  await off.alerts.pass();
  assert.deepEqual(off.alerts.list().alerts, [], "no schedule, no backup alert");

  const { alerts, state } = setup({ webhook: null, backupEvery: 3_600 });
  state.clock += 7_200;
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts, [], "a desk that just started has twice the interval to keep its first");
  state.clock += 1;
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts.map((a) => [a.kind, a.detail, a.since]), [["backup_stale", "No scheduled backup is in /data/backups, and one was due every 3600 seconds.", NOW + 7_200]]);
  state.backup = state.clock - 60;
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts, [], "a backup kept clears it");
  state.clock += 7_200;
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts.map((a) => a.detail), [`The newest scheduled backup in /data/backups is from ${new Date(state.backup * 1000).toISOString()}, more than twice SA_BACKUP_EVERY (3600 seconds) ago.`]);
});

test("an RPC URL with its key in a failing loop's error is kept and sent without it", async () => {
  const { alerts, store, sent, state } = setup();
  state.receiver = "down";
  for (let i = 0; i < 4; i++) alerts.loop("indexer", new Error('HTTP request failed. URL: https://rpc.example/v2/sk_live_9f8e7d6c Details: "rate limited"'));
  await alerts.pass();
  const stored = JSON.stringify(store.db.prepare("select body from alert_events").all());
  assert.match(stored, /loop_failing/);
  assert.doesNotMatch(stored, /sk_live_9f8e7d6c/);
  assert.match(alerts.list().alerts[0]!.detail, /URL: https:\/\/\[redacted\]/);
  state.receiver = "up";
  await alerts.pass();
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0]!.body, /sk_live_9f8e7d6c/);
});

test("webhook events the receiver missed wait in the store through a restart, a hundred at most", async () => {
  const before = setup();
  before.state.receiver = "down";
  before.state.pauses = [{ agentId: "12", reason: "three hard bounces in a week", at: NOW }];
  await before.alerts.pass();
  assert.equal(before.sent.length, 0);

  const after = setup({ store: before.store });
  await after.alerts.pass();
  await after.alerts.pass();
  assert.deepEqual(after.sent.map((s) => JSON.parse(s.body) as { event: string; alert: Alert }).map((e) => [e.event, e.alert.key]), [["raised", "mail:12"], ["cleared", "mail:12"]], "sent once by the restarted desk, then cleared, since the pause ended during the restart");

  const holding = setup();
  holding.state.pauses = [{ agentId: "12", reason: "three hard bounces in a week", at: NOW }];
  await holding.alerts.pass();
  const restarted = setup({ store: holding.store });
  restarted.state.pauses = holding.state.pauses;
  await restarted.alerts.pass();
  assert.deepEqual(restarted.sent, [], "a condition that still holds is not raised a second time");
  assert.equal(restarted.alerts.list().alerts.length, 1);

  const busy = setup();
  busy.state.receiver = "down";
  for (let i = 0; i < 60; i++) {
    busy.state.pauses = [{ agentId: String(i), reason: "three hard bounces in a week", at: NOW }];
    await busy.alerts.pass();
  }
  busy.state.receiver = "up";
  await busy.alerts.pass();
  const sent = busy.sent.map((s) => JSON.parse(s.body) as { event: string; alert: Alert });
  assert.equal(sent.length, 100, "119 events, the oldest 19 dropped");
  assert.deepEqual([sent[0]!.event, sent[0]!.alert.key, sent.at(-1)!.event, sent.at(-1)!.alert.key], ["raised", "mail:10", "cleared", "mail:58"], "the newest hundred, in order");
  assert.ok(busy.lines.some((l) => l.msg === "alerts: webhook events dropped while it was down"));
});

test("a restore forgets a raised alert whose event it dropped, so no cleared is sent without its raised", async () => {
  const backup = setup();
  backup.state.receiver = "down";
  backup.state.pauses = [{ agentId: "12", reason: "three hard bounces in a week", at: NOW }];
  await backup.alerts.pass();
  assert.equal(dropWaitingEvents(backup.store.db), 1);
  const ended = setup({ store: backup.store });
  await ended.alerts.pass();
  assert.deepEqual(ended.sent, [], "the pause ended: nothing to clear for a raise the receiver never got");

  const again = setup();
  again.state.receiver = "down";
  again.state.pauses = [{ agentId: "12", reason: "three hard bounces in a week", at: NOW }];
  await again.alerts.pass();
  dropWaitingEvents(again.store.db);
  const holding = setup({ store: again.store });
  holding.state.pauses = again.state.pauses;
  await holding.alerts.pass();
  assert.deepEqual(holding.sent.map((s) => (JSON.parse(s.body) as { event: string }).event), ["raised"], "a pause that still holds is raised again");
});

test("the webhook gets each event as JSON signed with the shared secret, and what it missed while down", async () => {
  const { alerts, lines, sent, state } = setup();
  state.pauses = [{ agentId: "12", reason: "a recipient marked its mail as spam", at: NOW }];
  state.receiver = "down";
  await alerts.pass();
  assert.equal(sent.length, 0);
  assert.ok(lines.some((l) => l.level === "warn" && l.msg === "alerts: webhook not delivered"));

  state.receiver = "up";
  state.pauses = [];
  state.clock += 15;
  await alerts.pass();
  assert.deepEqual(sent.map((s) => (JSON.parse(s.body) as { event: string }).event), ["raised", "cleared"], "the missed event goes first");
  for (const { body, signature } of sent) {
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(signature)!;
    assert.equal(v1, createHmac("sha256", SECRET).update(`${t}.${body}`).digest("hex"));
  }
  const raised = JSON.parse(sent[0]!.body) as { alert: Alert; desk: string };
  assert.deepEqual([raised.alert.kind, raised.alert.key, raised.desk], ["mail_paused", "mail:12", "https://desk.test"]);
});

test("a webhook is an https URL with a shared secret of at least 32 characters", () => {
  const load = (env: Record<string, string>) => () => loadConfig({ ...DEV_PRICES, ...env });
  assert.throws(load({ SA_ALERT_WEBHOOK_URL: "https://alerts.example/hook" }), /needs SA_ALERT_WEBHOOK_SECRET, at least 32 characters/);
  assert.throws(load({ SA_ALERT_WEBHOOK_URL: "https://alerts.example/hook", SA_ALERT_WEBHOOK_SECRET: "short" }), /at least 32 characters/);
  assert.throws(load({ SA_ALERT_WEBHOOK_URL: "http://alerts.example/hook", SA_ALERT_WEBHOOK_SECRET: SECRET }), /an https URL/);
  assert.deepEqual(loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_ALERT_WEBHOOK_URL: "http://127.0.0.1:9000/hook", SA_ALERT_WEBHOOK_SECRET: SECRET }).alerts, { webhook: "http://127.0.0.1:9000/hook", secret: SECRET }, "plain http in development");
  assert.deepEqual(loadConfig({ ...DEV_PRICES }).alerts, { webhook: null, secret: null });
});

test("a wallet that just came to need money raises the funding alert at once, and passes at the same moment raise it once", async () => {
  const { alerts, lines, state } = setup({ webhook: null });
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts, []);
  const seat: Need = { address: "0x00000000000000000000000000000000000000a7", amount: "1", token: "USDG", chain: "Robinhood Chain", why: "seat agent 7: what it may still spend for its client this month, up to a day of its caps", chainId: 4663, asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", decimals: 6, floor: "1000000", units: "1000000" };
  state.needs = [seat];
  state.clock += 60;
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts, [], "with nothing open, the funding needs are read every ten minutes");
  await Promise.all([alerts.recheck(), alerts.pass()]);
  assert.deepEqual(alerts.list().alerts.map((a) => [a.kind, a.detail]), [["funding", `${seat.why}: send 1 USDG on Robinhood Chain to ${seat.address}.`]]);
  assert.equal(lines.filter((l) => l.msg === "alert: funding").length, 1, "raised once");
  state.needs = [];
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts, [], "an open need is read again every pass, so it clears once the money arrives");
});

test("balances that cannot be read raise an alert at once, keep the needs from before, and clear on the next read that works", async () => {
  const { alerts, state } = setup({ webhook: null });
  const seat: Need = { address: "0x00000000000000000000000000000000000000a7", amount: "1", token: "USDG", chain: "Robinhood Chain", why: "seat agent 7: bond", chainId: 4663, asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", decimals: 6, floor: "1000000", units: "1000000" };
  state.needs = [seat];
  await alerts.pass();
  state.unread = "Incomplete balance response.";
  state.clock += 60;
  await alerts.pass();
  assert.deepEqual(kinds(alerts.list().alerts), ["funding", "funding_unread"]);
  const unread = alerts.list().alerts.find((a) => a.kind === "funding_unread")!;
  assert.equal(unread.detail, "The desk could not read its wallets' balances (Incomplete balance response). The funding needs listed are from before, so a wallet that ran short since is not among them.");
  assert.equal(unread.since, state.clock);
  state.clock += 60;
  await alerts.pass();
  assert.equal(alerts.list().alerts.find((a) => a.kind === "funding_unread")!.since, unread.since, "the same outage, raised once");
  state.unread = null;
  state.needs = [];
  state.clock += 60;
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts, [], "read again on the next pass, not ten minutes later");
});

test("balances that could not be read are read again on the next pass, even with no need open", async () => {
  const { alerts, state } = setup({ webhook: null });
  state.unread = "Incomplete balance response.";
  await alerts.pass();
  assert.deepEqual(kinds(alerts.list().alerts), ["funding_unread"]);
  state.unread = null;
  state.clock += 60;
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts, [], "a minute later, not at the next ten-minute read");
});

const ETH = { token: "ETH", chain: "Robinhood Chain", chainId: 4663, asset: null, decimals: 18 } as const;
const seatNeed = (n: number): Need => ({ ...ETH, address: `0x${n.toString(16).padStart(40, "0")}`, amount: "0.000008", why: `agent ${n}: gas`, floor: "8000000000000", units: "8000000000000", agent: "seat" });

test("a hundred seats short of gas are one alert that names the total, apart from the desk's own and the pool's", async () => {
  const { alerts, sent, state, store } = setup();
  const seats = Array.from({ length: 99 }, (_, i) => seatNeed(i + 1));
  const desk: Need = { ...ETH, address: "0x00000000000000000000000000000000000000d1", amount: "0.0001", why: "desk: opens engagements", floor: "100000000000000", units: "100000000000000" };
  state.needs = [desk, ...seats, { ...seatNeed(200), agent: "pool" }];
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts.map((a) => [a.key, a.wallets, a.detail]), [
    [`funding:Robinhood Chain:ETH:${desk.address}`, undefined, `desk: opens engagements: send 0.0001 ETH on Robinhood Chain to ${desk.address}.`],
    ["funding:Robinhood Chain:ETH:seats", 99, "99 seat agents' wallets hold too little ETH on Robinhood Chain: send 0.000792 ETH in all. Run ops funding for each wallet and its amount."],
    ["funding:Robinhood Chain:ETH:pool", 1, `agent 200: gas: send 0.000008 ETH on Robinhood Chain to ${seatNeed(200).address}.`],
  ]);
  assert.equal(sent.length, 3);

  // One met and another short in its place: the same count, other wallets. Sent again, no more than once in ten minutes.
  state.needs = [desk, ...seats.slice(1), seatNeed(300)];
  await alerts.pass();
  assert.equal(sent.length, 4, "the pool's cleared; the seats' is not repeated within ten minutes");
  state.clock += 600;
  await alerts.pass();
  await alerts.pass();
  const last = JSON.parse(sent.at(-1)!.body) as { event: string; alert: Alert };
  assert.deepEqual([sent.length, last.event, last.alert.wallets, last.alert.since], [5, "raised", 99, NOW], "then once, for the wallets short now");

  // A restart remembers what was sent: the same wallets are not sent again, and a change still is.
  const restarted = setup({ store });
  restarted.state.clock = state.clock + 600;
  restarted.state.needs = state.needs;
  await restarted.alerts.pass();
  assert.equal(restarted.sent.length, 0);
  restarted.state.needs = [desk, ...seats];
  await restarted.alerts.pass();
  assert.deepEqual(restarted.sent.map((s) => (JSON.parse(s.body) as { alert: Alert }).alert.key), ["funding:Robinhood Chain:ETH:seats"]);
});

test("with the webhook down, wallets short of money never push out an alert about a client's refund", async () => {
  const { alerts, sent, state } = setup();
  state.receiver = "down";
  state.stuck = [{ payment: { id: "p1", task_id: "t1", want: "refund", updated_at: NOW - 3_600 } as PaymentRow, error: "reverted" }];
  await alerts.pass();
  // Two hundred wallets that each fall short on their own, as the desk's and the card wallet's do, and other alerts past their room.
  state.needs = Array.from({ length: 200 }, (_, i) => ({ ...seatNeed(i + 1), agent: undefined }));
  state.clock += 600;
  state.pauses = Array.from({ length: 150 }, (_, i) => ({ agentId: String(i), reason: "three hard bounces in a week", at: NOW }));
  await alerts.pass();
  state.receiver = "up";
  await alerts.pass();
  const kept = sent.map((s) => (JSON.parse(s.body) as { alert: Alert }).alert);
  assert.equal(kept[0]!.key, "payment:p1", "the stuck refund is still the first one sent");
  assert.deepEqual(["movement_stuck", "funding", "mail_paused"].map((kind) => kept.filter((a) => a.kind === kind).length), [1, 100, 100], "each sort keeps its own newest");
});

test("/ready leaves the pool's funding out of what needs a person while an agent can take a hire, and nothing else", async () => {
  const { alerts, state } = setup();
  const desk: Need = { ...ETH, address: "0x00000000000000000000000000000000000000d1", amount: "0.0001", why: "desk: opens engagements", floor: "100000000000000", units: "100000000000000" };
  const pool: Need = { ...seatNeed(200), agent: "pool" };
  state.needs = [pool];
  assert.deepEqual(attentionOf(alerts.list(), true), { ok: true, detail: "Not checked yet." });
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts.map((a) => [a.key, poolFunding(a)]), [["funding:Robinhood Chain:ETH:pool", true]]);
  assert.deepEqual(attentionOf(alerts.list(), true), { ok: true, detail: "Nothing needs a person." }, "an agent can take a hire, so the desk takes work");
  assert.deepEqual(attentionOf(alerts.list(), false), { ok: false, detail: "Needs a person: funding." }, "no agent can take one");
  state.needs = [pool, desk, seatNeed(1)];
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts.filter(poolFunding).map((a) => a.key), ["funding:Robinhood Chain:ETH:pool"], "the desk's and the seats' are not the pool's");
  assert.deepEqual(attentionOf(alerts.list(), true), { ok: false, detail: "Needs a person: funding." }, "the desk's own gas and the seats' still need a person");
  assert.deepEqual(attentionOf({ checkedAt: 1, alerts: [{ kind: "model_key_moved", key: "model:1" }, { kind: "paused", key: "paused" }] }, true),
    { ok: false, detail: "Needs a person: paused." }, "the model credit stays the operators' alone");
});
