import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDesk } from "../src/bin/desk.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { logger } from "../src/log.ts";
import { world, type World } from "./anvil.ts";

/** The deployed desk's own boot, paused: at start with SA_PAUSED, kept across a restart, and lifted. */
process.env.SA_PAY_CHAINS = "";

const DESK = "http://desk.test";
const TOKEN = "scraper-token-for-the-pause-test";
const quiet = logger({ write: () => {} });

let w: World;
let dir: string;
const desks: Awaited<ReturnType<typeof openDesk>>[] = [];

const configOf = (env: Record<string, string> = {}) =>
  loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_DATA_DIR: join(dir, "data"), SA_CHAIN_ID: "31337", SA_RPC_URL: w.url, SA_ENGAGEMENT_REGISTRY: w.registry, SA_PUBLIC_URL: DESK, SA_METRICS_TOKEN_SHA256: createHash("sha256").update(TOKEN).digest("hex"), ...env });

/** Opens the desk on the one data directory, closing the one before, as a restart does. */
async function restart(env: Record<string, string> = {}) {
  desks.at(-1)?.booted.store.close();
  const desk = await openDesk(configOf(env), { logger: quiet });
  desks.push(desk);
  return desk.booted;
}

before(async () => {
  w = await world();
  dir = mkdtempSync(join(tmpdir(), "sa-pause-desk-"));
});

after(() => {
  desks.at(-1)?.booted.store.close();
  w?.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("a desk started with SA_PAUSED takes no new work, says so in its config, readiness, gauges and alerts, and stays paused across a restart until resumed", async () => {
  const first = await restart({ SA_PAUSED: "1" });
  const state = first.pause.state();
  assert.equal(state?.reason, "SA_PAUSED=1 at start");

  const config = (await (await first.app.request("/v1/config")).json()) as { paused: boolean };
  assert.equal(config.paused, true);
  const ready = (await (await first.app.request("/ready")).json()) as { checks: Record<string, { ok: boolean; detail: string }> };
  assert.deepEqual(ready.checks.work, { ok: true, detail: "Paused: no new quote, accept or paid hire is taken; work already accepted goes on." }, "said, and not a failed check: the work already taken is still served");
  const metrics = await (await first.app.request("/metrics", { headers: { authorization: `Bearer ${TOKEN}` } })).text();
  assert.match(metrics, /^shipped_agents_paused 1$/m);
  assert.match(metrics, new RegExp(`^shipped_agents_paused_since ${state!.since}$`, "m"));
  await first.alerts.pass();
  assert.deepEqual(first.alerts.list().alerts.filter((a) => a.kind === "paused").map((a) => [a.key, a.since]), [["paused", state!.since]]);
  const quote = await first.app.request("/v1/quotes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ product: "run", client: w.accounts.clientA.address, docsUrl: "https://docs.example.com/start", brief: "Sign up from the docs and make one paid call." }) });
  assert.equal(quote.status, 503);
  assert.equal(((await quote.json()) as { error: string }).error, "paused");

  // Restarted without the setting: the pause is in the store, with the time it began.
  const second = await restart();
  assert.deepEqual(second.pause.state(), state);
  assert.equal(((await (await second.app.request("/v1/config")).json()) as { paused: boolean }).paused, true);

  // Lifted, the next start takes work.
  second.pause.resume();
  const third = await restart();
  assert.equal(third.pause.state(), null);
  assert.equal(((await (await third.app.request("/v1/config")).json()) as { paused: boolean }).paused, false);
  const ready3 = (await (await third.app.request("/ready")).json()) as { checks: Record<string, { detail: string }> };
  assert.equal(ready3.checks.work!.detail, "Taking new work.");
  assert.match(await (await third.app.request("/metrics", { headers: { authorization: `Bearer ${TOKEN}` } })).text(), /^shipped_agents_paused 0$/m);
});
