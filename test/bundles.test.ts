import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { parseSignature, toHex, type Address, type Hex, type PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { USDG } from "../src/chain.ts";
import { paymentIdOf, remaining, tokenAbi } from "../src/settlement.ts";
import { bundleQuoteSchema, bundleViewSchema, configSchema } from "../src/hiring.ts";
import { bundleSignatures } from "../src/openapi.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";
import { usdg3009Abi } from "./fixtures/usdg3009.ts";

/** Bundles of seats: one quote for each seat, one signature for the team or one for each seat, one payment for all. */
let d: DeskWorld;
before(async () => {
  // A wallet takes up two quotes in a short time at most here, so a bundle of three pays only as one hire.
  d = await deskWorld({ env: { SA_SEAT_RELEASE_EVERY: "3600", SA_LIMITS: JSON.stringify({ quoteIp: { burst: 40, perMinute: 0.5 }, quoteClient: { burst: 2, perMinute: 0.5 } }) } });
});
after(() => d.stop());

const DAY = 86_400;
const SEAT = 3_000_000n;
const now = () => Math.floor(Date.now() / 1000);
const brief = "Answer our partner inbox and keep notes on every thread.";
const ask = (client: Address, seats: number, extra: Record<string, unknown> = {}) => d.post("/v1/bundles", { seats, request: { product: "seat", client, brief, ...extra } });
async function bundle(client: PrivateKeyAccount, seats: number) {
  const res = await ask(client.address, seats);
  const body = bundleQuoteSchema.parse(await res.json());
  assert.equal(res.status, 201);
  return { ...body, signatures: await Promise.all(body.quotes.map((q) => d.sign(client, q))) };
}
const payBundle = (client: PrivateKeyAccount, id: string, signatures: Hex[]) => d.payer(client)(`http://desk.test/v1/bundles/${id}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signatures }) });
const settled = (check: () => boolean, what: string) =>
  until(async () => {
    await d.holdings.tick();
    await d.till.push();
    return check();
  }, what, 30_000);

const types = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;
const domain = { name: "Global Dollar", version: "1", chainId: 31337, verifyingContract: USDG } as const;
/** A client's x402 authorization for `value` to the till, signed as x402 signs it, and how to submit it as a facilitator does. */
async function authorization(client: PrivateKeyAccount, value: bigint) {
  const block = await d.w.reads.getBlock();
  const message = { from: client.address, to: d.tillAddress, value, validAfter: 0n, validBefore: block.timestamp + 200n, nonce: toHex(crypto.getRandomValues(new Uint8Array(32))) };
  const signature = await client.signTypedData({ domain, types, primaryType: "TransferWithAuthorization", message });
  const payload = { signature, authorization: { ...message, value: value.toString(), validAfter: "0", validBefore: message.validBefore.toString() } };
  const submit = async () => {
    const { v, r, s } = parseSignature(signature);
    const hash = await d.chains.writer(d.w.accounts.desk).writeContract({ account: d.w.accounts.desk, chain: d.chains.chain, address: USDG, abi: tokenAbi, functionName: "transferWithAuthorization", args: [message.from, message.to, message.value, 0n, message.validBefore, message.nonce, Number(v), r, s] });
    await d.w.reads.waitForTransactionReceipt({ hash });
    return hash;
  };
  return { payload, submit };
}

test("a bundle quotes one ordinary seat for each of as many free agents as asked, and no more than the desk has free", async () => {
  for (let i = 0; i < 3; i++) await d.addAgent("seat");
  const client = await d.client(20_000_000n);
  const free = d.store.agents.idle("seat").length;
  const res = await ask(client.address, 3);
  assert.equal(res.status, 201);
  const body = bundleQuoteSchema.parse(await res.json());
  assert.equal(body.quotes.length, 3);
  assert.equal(new Set(body.quotes.map((q) => q.terms.agentId)).size, 3, "a different agent for every seat");
  assert.equal(body.total, (3n * SEAT).toString(), "the total is the seats' prices added");
  assert.deepEqual(new Set(body.quotes.map((q) => (q.typedData.message as { client: string }).client.toLowerCase())), new Set([client.address.toLowerCase()]), "each seat's engagement is the client's own, to sign on its own");

  for (const [seats, extra, status, code, detail] of [
    [free + 1, {}, 409, "not_enough_seats", new RegExp(`^This desk has ${free} seats free now, so a bundle takes at most ${free}\\.`)],
    [1, {}, 400, "bad_request", /A bundle is 2 seats or more/],
    [101, {}, 400, "bad_request", /at most 100 seats/],
    [2, { agentId: "1" }, 400, "bad_request", /A bundle takes new seats/],
    [2, { agent: "1" }, 400, "bad_request", /A bundle takes new seats/],
    [2, { trading: { venue: "hyperliquid", account: client.address, markets: ["BTC"], maxPosition: "100", maxTotal: "100", maxLeverage: 1, maxLossDay: "10", maxLossMonth: "50", maxOrdersHour: 5, ends: Math.floor(Date.now() / 1000) + 86_400 } }, 400, "bad_request", /A bundle takes seats that do not trade/],
  ] as const) {
    const refused = await ask(client.address, seats, extra);
    const problem = (await refused.json()) as { error: string; detail: string };
    assert.deepEqual([refused.status, problem.error], [status, code], `${seats} ${JSON.stringify(extra)}`);
    assert.match(problem.detail, detail);
  }
});

test("team limits cover existing agents after capacity falls and leave the dashboard available", async () => {
  const prior = d.config.maxSeats;
  const wallet = await d.client();
  try {
    for (const [limit, expected] of [[null, 100], [1_000, 100], [100, 100], [5, 5], [2, 2], [1, 1], [0, 0]] as const) {
      d.config.maxSeats = limit;
      const config = configSchema.parse(await (await d.request("/v1/config")).json());
      const team = config.team!;
      assert.equal(team.bundleMax, expected);
      assert.equal(team.dashboard, "/seats#fleet-open");
      assert.equal(team.hire, expected >= 2 ? "/seats#take-seats" : undefined);
      assert.equal(team.caps, expected >= 2 ? "/seats#take-allSeats" : undefined);
      if (expected > 2) continue;
      const refused = await ask(wallet.address, Math.max(2, expected + 1));
      assert.equal(refused.status, 409);
      assert.match((await refused.json() as { detail: string }).detail, /does not offer bundles|allows at most 2 seats/);
    }
  } finally {
    d.config.maxSeats = prior;
  }
});

test("one payment for every seat, each with its own engagement under the client's own signature; a signature for another seat, a missing one or a total that is not the seats' is refused before anything is charged", async () => {
  for (let i = 0; i < 2; i++) await d.addAgent("seat");
  const client = await d.client(20_000_000n);
  const start = await d.balance(client.address);
  const b = await bundle(client, 2);

  const swapped = await d.post(`/v1/bundles/${b.bundleId}/pay`, { signatures: [b.signatures[1], b.signatures[0]] });
  assert.deepEqual([swapped.status, ((await swapped.json()) as { error: string }).error], [401, "bad_signature"], "no signature stands for another seat");
  const twice = await d.post(`/v1/bundles/${b.bundleId}/pay`, { signatures: [b.signatures[0], b.signatures[0]] });
  assert.equal(twice.status, 401, "the same signature twice is one seat's, not two");
  const missing = await d.post(`/v1/bundles/${b.bundleId}/pay`, { signatures: [b.signatures[0]] });
  assert.equal(missing.status, 400, "one signature for each seat");
  const tally = d.store.db.prepare("update seat_bundles set total = ? where id = ?");
  tally.run((2n * SEAT + 1n).toString(), b.bundleId);
  const changed = await d.post(`/v1/bundles/${b.bundleId}/pay`, { signatures: b.signatures });
  assert.deepEqual([changed.status, ((await changed.json()) as { error: string }).error], [409, "bundle_changed"], "a total that is not its seats' takes no payment");
  tally.run((2n * SEAT).toString(), b.bundleId);
  assert.equal(await d.balance(client.address), start, "nothing was charged");

  const wrong = await authorization(client, 2n * SEAT - 1n);
  await assert.rejects(d.desk.holdBundle(b.bundleId, b.signatures, wrong.payload), (e: unknown) => (e as { code?: string }).code === "bad_payment", "a payment that is not exactly the total is refused");

  const res = await payBundle(client, b.bundleId, b.signatures);
  assert.equal(res.status, 202, await res.clone().text());
  const tasks = ((await res.json()) as { tasks: { id: string; agentId: string }[] }).tasks;
  await until(() => tasks.every((t) => d.store.tasks.get(t.id)!.state === "working"), "both seats to start", 30_000);
  assert.equal(await d.balance(client.address), start - 2n * SEAT, "one payment of the total");
  const engagements = await Promise.all(tasks.map((t) => d.w.reader.engagement(BigInt(d.store.tasks.get(t.id)!.engagement_id!))));
  assert.notEqual(engagements[0]!.id, engagements[1]!.id, "an engagement of its own for each seat");
  for (const [n, e] of engagements.entries()) {
    assert.equal(e.client.toLowerCase(), client.address.toLowerCase());
    assert.equal(e.agentId.toString(), b.quotes[n]!.terms.agentId);
    assert.equal(e.termsHash.toLowerCase(), b.quotes[n]!.termsHash.toLowerCase(), "under the terms its own signature covers");
  }
  const parts = d.till.bundle(d.till.forTask(tasks[0]!.id)[0]!.bundle!);
  assert.deepEqual(parts.map((p) => [p.task_id, p.amount, p.state]), tasks.map((t) => [t.id, SEAT.toString(), "held"]), "the till holds each seat's part of the one payment");
  const view = bundleViewSchema.parse(await (await d.request(`/v1/bundles/${b.bundleId}`)).json());
  assert.deepEqual([view.paid, view.seats.map((s) => s.task?.id)], [true, tasks.map((t) => t.id)]);
  const again = await payBundle(client, b.bundleId, b.signatures);
  assert.equal(again.status, 200, "a repeat answers with the same seats and charges nothing");
  assert.equal(await d.balance(client.address), start - 2n * SEAT);
});

test("a bundle is taken whole or not at all: a seat that cannot be taken when the payment arrives takes every seat down, and the whole payment goes back", async () => {
  for (let i = 0; i < 2; i++) await d.addAgent("seat");
  const client = await d.client(20_000_000n);
  const start = await d.balance(client.address);
  const b = await bundle(client, 2);
  const { payload, submit } = await authorization(client, 2n * SEAT);
  const tasks = await d.desk.holdBundle(b.bundleId, b.signatures, payload);
  assert.deepEqual(tasks.map((t) => t.state), ["paying", "paying"]);
  // Between the payment's check and its settlement, an operator retires one seat's agent.
  assert.ok(d.store.agents.swap(tasks[1]!.agent_id, "reserved", "retired"));
  const hash = await submit();
  d.desk.settled(payload, { payer: client.address, transaction: hash });
  for (const t of tasks) {
    const task = d.store.tasks.get(t.id)!;
    assert.equal(task.state, "failed");
    assert.equal(task.error, `One seat of this bundle could not be taken when its payment arrived (seat ${tasks[1]!.agent_id}'s agent is no longer held for it), so none was. Your payment of 3 USDG goes back to ${client.address}.`);
  }
  assert.equal(d.store.agents.get(tasks[0]!.agent_id)!.status, "idle", "the seat that could have been taken is free again");
  await settled(() => tasks.every((t) => d.till.forTask(t.id)[0]!.state === "refunded"), "both parts to go back");
  assert.equal(await d.balance(client.address), start, "the whole payment came back");
  const parts = d.till.bundle(paymentIdOf(payload.authorization as { from: Address; nonce: string }));
  assert.deepEqual(parts.map((p) => [p.refunded, p.released]), [[SEAT.toString(), "0"], [SEAT.toString(), "0"]]);
});

test("the till's accounting for a bundle of three reconciles to the unit with the chain: one seat released, one refunded, one renewed", async () => {
  for (let i = 0; i < 3; i++) await d.addAgent("seat");
  const client = await d.client(30_000_000n);
  // Every payment of this file's desk, summed: the seats of earlier tests keep moving to revenue as their months pass.
  const sums = () => d.till.list(undefined, 10_000).reduce((t, p) => ({ released: t.released + BigInt(p.released), held: t.held + (p.state === "held" ? remaining(p) : 0n) }), { released: 0n, held: 0n });
  const quiet = () => settled(() => d.till.list(undefined, 10_000).every((p) => p.state !== "held" || !p.want), "the till to finish what it decided");
  await quiet();
  const [startClient, startRevenue, startTill, startSums] = [await d.balance(client.address), await d.balance(d.revenue), await d.till.balance(), sums()];
  const before = new Set(d.till.list(undefined, 10_000).map((p) => p.id));
  const b = await bundle(client, 3);
  const res = await payBundle(client, b.bundleId, b.signatures);
  assert.equal(res.status, 202, await res.clone().text());
  const [kept, ended, renewed] = ((await res.json()) as { tasks: { id: string; agent_id?: string; agentId: string }[] }).tasks;
  await until(() => [kept, ended, renewed].every((t) => d.store.tasks.get(t!.id)!.state === "working"), "the three seats to start", 30_000);

  // One seat ended by an operator at once: the time it ran to revenue, the rest back to the client.
  await d.holdings.end(ended!.agentId, { reason: "The client asked to stop.", grace: false });
  // One renewed in its month's last week, paid on its own.
  const h = d.store.seats.live(renewed!.agentId)!;
  await d.travel(h.ends_at - now() - 6 * DAY);
  const q = await d.post("/v1/quotes", { product: "seat", client: client.address, brief, agentId: renewed!.agentId });
  const quote = (await q.json()) as { quoteId: string; terms: { price: { amount: string } }; typedData: { message: Record<string, string> } };
  const paid = await d.payer(client)(`http://desk.test/v1/quotes/${quote.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, quote) }) });
  assert.equal(paid.status, 202);
  const renewal = BigInt(quote.terms.price.amount);
  await until(() => d.store.seats.periods(h.id).length === 2, "the renewal to open", 30_000);
  // Past the month's end: the seat kept to its end is released in full, and so is the renewed seat's first month.
  await d.travel(h.ends_at - now() + 3_600);
  const part = (taskId: string) => d.till.forTask(taskId)[0]!;
  await settled(() => part(kept!.id).state === "released" && part(renewed!.id).state === "released" && ["split", "refunded"].includes(part(ended!.id).state), "every part to move");

  const parts = d.till.bundle(part(kept!.id).bundle!);
  assert.equal(parts.length, 3);
  assert.equal(parts.reduce((sum, p) => sum + BigInt(p.amount), 0n), 3n * SEAT, "the parts are the payment");
  for (const p of parts) assert.equal(BigInt(p.released) + BigInt(p.refunded) + remaining(p), BigInt(p.amount), `part ${p.task_id} accounts for every unit`);
  assert.deepEqual([part(kept!.id).released, part(kept!.id).refunded], [SEAT.toString(), "0"], "released in full");
  assert.deepEqual([part(renewed!.id).released, part(renewed!.id).refunded], [SEAT.toString(), "0"], "its first month released in full");
  const cut = part(ended!.id);
  assert.ok(BigInt(cut.refunded) > 0n && BigInt(cut.released) + BigInt(cut.refunded) === SEAT, "the ended seat's part split between revenue and the client");

  // The chain agrees with the till to the unit.
  await quiet();
  const mine = d.till.list(undefined, 10_000).filter((p) => !before.has(p.id));
  const refunded = mine.reduce((sum, p) => sum + BigInt(p.refunded), 0n);
  const held = mine.reduce((sum, p) => sum + (p.state === "held" ? remaining(p) : 0n), 0n);
  const ahead = d.till.forTask(d.store.tasks.forQuote(quote.quoteId)!.id)[0]!;
  assert.equal(held, renewal - BigInt(ahead.released), "what the till still holds of this client's is what is left of the renewal's month, which has begun");
  assert.equal(await d.balance(client.address), startClient - 3n * SEAT - renewal + refunded, "the client paid the bundle and the renewal, and got back the ended seat's rest");
  const end = sums();
  assert.equal(await d.balance(d.revenue), startRevenue + end.released - startSums.released, "revenue received exactly what the till released");
  assert.equal(await d.till.balance(), startTill + end.held - startSums.held, "the till holds exactly what it says it holds");
});

test("a bundle's settlement the desk missed is found on the chain and takes every seat, and one whose request ended before settling frees every seat", async () => {
  for (let i = 0; i < 4; i++) await d.addAgent("seat");
  const client = await d.client(20_000_000n);
  const b = await bundle(client, 2);
  const { payload, submit } = await authorization(client, 2n * SEAT);
  const tasks = await d.desk.holdBundle(b.bundleId, b.signatures, payload);
  await submit();
  // The settlement's answer never came back: the till reads the chain once the payment is old enough.
  d.store.db.prepare("update till_payments set created_at = created_at - 600 where bundle = ?").run(paymentIdOf(payload.authorization as { from: Address; nonce: string }));
  await until(async () => {
    await d.desk.tick();
    return tasks.every((t) => d.store.tasks.get(t.id)!.state === "working");
  }, "both seats to start from the chain's record", 30_000);

  const other = await bundle(client, 2);
  const second = await authorization(client, 2n * SEAT);
  const held = await d.desk.holdBundle(other.bundleId, other.signatures, second.payload);
  d.desk.canceled(second.payload, "the client went away");
  for (const t of held) {
    assert.equal(d.store.tasks.get(t.id)!.state, "failed");
    assert.equal(d.store.agents.get(t.agent_id)!.status, "idle", "every seat is free again");
  }
});

test("a bundle counts once against the open quotes and as one hire against the wallet's own, once for every ten seats against the address's quotes, and one that cannot be quoted whole leaves no quote behind", async () => {
  for (let i = 0; i < 6; i++) await d.addAgent("seat");
  const client = await d.client(30_000_000n);
  // Open quotes: a bundle is quoted, paid and refunded as one, so it counts once, whatever its size.
  for (let i = 0; i < 3; i++) assert.equal((await d.post("/v1/quotes", { product: "seat", client: client.address, brief })).status, 201);
  assert.equal((await ask(client.address, 6)).status, 201, "three single quotes and a bundle of six are four of the five");
  assert.equal((await d.post("/v1/quotes", { product: "seat", client: client.address, brief })).status, 201, "and one more is the fifth");
  const over = await ask(client.address, 2);
  assert.deepEqual([over.status, ((await over.json()) as { error: string }).error], [429, "too_many_open_quotes"]);

  // A seat that cannot be quoted takes the bundle's other quotes with it.
  const other = await d.client(10_000_000n);
  const open = () => d.store.db.prepare("select count(*) as n from quotes where lower(client) = lower(?) and status = 'open'").get(other.address) as { n: number };
  const add = d.store.quotes.add;
  let made = 0;
  d.store.quotes.add = (row) => {
    if (++made === 2) throw new Error("the disk is full");
    return add(row);
  };
  try {
    assert.equal((await ask(other.address, 2)).status, 500);
  } finally {
    d.store.quotes.add = add;
  }
  assert.equal(open().n, 0, "the first seat's quote is not left open");

  // From one address, a bundle spends the quote limit once for every ten seats, and a request the desk refuses spends nothing.
  const from = "198.51.100.77";
  const quote = (seats: number) => d.request("/v1/bundles", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seats, request: { product: "seat", client: privateKeyToAccount(generatePrivateKey()).address, brief } }) }, from);
  while (d.store.agents.idle("seat").length < 11) await d.addAgent("seat");
  for (let i = 0; i < 5; i++) assert.equal((await quote(100)).status, 409, "too few seats free: refused before anything is counted");
  for (let i = 0; i < 20; i++) assert.equal((await quote(11)).status, 201, `bundle ${i + 1} of eleven seats, ${2 * (i + 1)} of the forty allowed`);
  const limited = await quote(2);
  assert.deepEqual([limited.status, ((await limited.json()) as { error: string }).error], [429, "rate_limited"]);

  // Three seats paid by a wallet that may take up two quotes in a short time: the bundle is one.
  const payer = await d.client(30_000_000n);
  const b = await bundle(payer, 3);
  const res = await payBundle(payer, b.bundleId, b.signatures);
  assert.equal(res.status, 202, await res.clone().text());
});

test("old bundles that were never paid are pruned with their quotes", async () => {
  for (let i = 0; i < 2; i++) await d.addAgent("seat");
  const client = await d.client(10_000_000n);
  const b = await bundle(client, 2);
  d.store.db.prepare("update seat_bundles set expires_at = expires_at - 3 * 86400 where id = ?").run(b.bundleId);
  d.store.db.prepare("update quotes set expires_at = expires_at - 3 * 86400 where id in (select value from json_each((select quotes from seat_bundles where id = ?)))").run(b.bundleId);
  await d.travel(3_700);
  await d.desk.tick();
  assert.equal((await d.request(`/v1/bundles/${b.bundleId}`)).status, 404);
});

test("a payment that does not settle frees every agent at once and can be asked for again, and money that still arrives goes back", async () => {
  while (d.store.agents.idle("seat").length < 4) await d.addAgent("seat");
  const client = await d.client(2n * SEAT);
  await d.w.reads.waitForTransactionReceipt({ hash: await d.chains.writer(d.w.accounts.desk).sendTransaction({ account: d.w.accounts.desk, chain: d.chains.chain, to: client.address, value: 10n ** 17n }) });
  const away = await d.client();
  const hold = d.desk.holdBundle;
  let payload: Parameters<typeof hold>[2];
  // The wallet empties itself between the check of its payment and the settlement, so the token refuses the transfer.
  d.desk.holdBundle = async (...args) => {
    payload = args[2];
    const tasks = await hold(...args);
    assert.ok(tasks.every((t) => d.store.agents.get(t.agent_id)!.status === "reserved"));
    await d.w.reads.waitForTransactionReceipt({ hash: await d.chains.writer(client).writeContract({ account: client, chain: d.chains.chain, address: USDG, abi: usdg3009Abi, functionName: "transfer", args: [away.address, 2n * SEAT] }) });
    return tasks;
  };
  const b = await bundle(client, 2);
  let res: Response;
  try {
    res = await payBundle(client, b.bundleId, b.signatures);
  } finally {
    d.desk.holdBundle = hold;
  }
  assert.equal(res.status, 402, await res.clone().text());
  const tasks = b.quotes.map((q) => d.store.tasks.forQuote(q.quoteId)!);
  assert.deepEqual(tasks.map((t) => [t.state, d.store.agents.get(t.agent_id)!.status]), [["failed", "idle"], ["failed", "idle"]]);
  assert.match(tasks[0]!.error!, /nothing was charged/);
  assert.equal((await ask((await d.client()).address, d.store.agents.idle("seat").length)).status, 201, "another client is quoted every one of them");

  // The signed authorization still stands until it lapses: whoever submits it once the wallet holds the money again.
  await d.mint(client.address, 2n * SEAT);
  const { authorization: auth, signature } = payload as { authorization: { from: Address; to: Address; value: string; validAfter: string; validBefore: string; nonce: Hex }; signature: Hex };
  const { v, r, s: s0 } = parseSignature(signature);
  const hash = await d.chains.writer(d.w.accounts.desk).writeContract({ account: d.w.accounts.desk, chain: d.chains.chain, address: USDG, abi: tokenAbi, functionName: "transferWithAuthorization", args: [auth.from, auth.to, BigInt(auth.value), BigInt(auth.validAfter), BigInt(auth.validBefore), auth.nonce, Number(v), r, s0] });
  await d.w.reads.waitForTransactionReceipt({ hash });
  d.store.db.prepare("update till_payments set created_at = created_at - 600 where bundle = ?").run(paymentIdOf(auth));
  await d.desk.tick();
  await settled(() => tasks.every((t) => d.till.forTask(t.id)[0]!.state === "refunded"), "the late money to go back");
  assert.equal(await d.balance(client.address), 2n * SEAT);
  for (const t of tasks) assert.equal(d.store.tasks.get(t.id)!.error, `The payment settled after its request had ended. Your payment of 3 USDG goes back to ${client.address}.`, "each seat says it was refunded, as a seat paid alone does");
});

test("a settlement reported as failed whose money did arrive goes on, and one still waiting for its receipt holds its agents", async () => {
  while (d.store.agents.idle("seat").length < 4) await d.addAgent("seat");
  const client = await d.client(20_000_000n);
  const arrived = await bundle(client, 2);
  const first = await authorization(client, 2n * SEAT);
  const tasks = await d.desk.holdBundle(arrived.bundleId, arrived.signatures, first.payload);
  await first.submit();
  await d.desk.settleFailed(first.payload, "transaction_failed: the request took too long to respond");
  await until(() => tasks.every((t) => d.store.tasks.get(t.id)!.state === "working"), "both seats to open on the money that arrived", 30_000);

  const waiting = await bundle(client, 2);
  const second = await authorization(client, 2n * SEAT);
  const held = await d.desk.holdBundle(waiting.bundleId, waiting.signatures, second.payload);
  await d.desk.settleFailed(second.payload, "settlement_pending: no receipt yet");
  assert.ok(held.every((t) => d.store.tasks.get(t.id)!.state === "paying" && d.store.agents.get(t.agent_id)!.status === "reserved"));
  d.desk.canceled(second.payload, "done here");
});

test("signing seat by seat covers ten seats, and a larger bundle is told to sign once for the team", async () => {
  while (d.store.agents.idle("seat").length < 11) await d.addAgent("seat");
  const client = await d.client(40_000_000n);
  const from = "198.51.100.78";
  const res = await d.request("/v1/bundles", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seats: 11, request: { product: "seat", client: client.address, brief } }) }, from);
  const b = bundleQuoteSchema.parse(await res.json());
  const signatures = await Promise.all(b.quotes.map((q) => d.sign(client, q)));
  const refused = await payBundle(client, b.bundleId, signatures);
  assert.deepEqual([refused.status, await refused.json()], [400, { error: "bad_request", detail: "body: signatures covers a bundle of 10 seats or fewer, and this has 11. For a larger bundle, sign team.typedData once and send it as { signature }; an up-to-date Shipped Agents package does. Nothing was charged." }]);
  assert.equal(await d.balance(client.address), 40_000_000n);
  assert.ok(b.quotes.every((q) => d.store.agents.get(q.terms.agentId)!.status === "idle"));
  assert.ok(bundleSignatures.safeParse({ signatures: signatures.slice(0, 10) }).success);
});
