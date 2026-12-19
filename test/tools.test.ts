import { after, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Address, Hash } from "viem";
import { encodePaymentResponseHeader } from "@x402/core/http";
import { USDG } from "../src/chain.ts";
import { guard } from "../src/net.ts";
import { leanHtml, type ActiveSkill, type Budget, type Interim } from "../src/tools.ts";
import { transcript } from "../src/transcript.ts";
import { cleanup, context, dataSkill, hirer, mockSeller, offer, onDisk, output, publicDns, seller, settleOnChain, tempDir } from "./tool-world.ts";

after(cleanup);

test("a paid call goes through the ledger with its mark before it is signed", async () => {
  const shop = mockSeller([offer({ amount: "1500000" })]);
  const { call, book } = context({}, { seller: shop });
  const result = await call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows the brief needs", skill: "acme-data" }, "toolu_1");
  assert.equal(result.ok, true, JSON.stringify(result.output));
  const out = output(result) as { status: number; paid: { mark: string; amount: string; status: string } };
  assert.equal(out.status, 200);
  assert.deepEqual([out.paid.mark, out.paid.amount, out.paid.status], ["earned", "1.5 USDG", "settled"]);
  assert.equal(shop.seen.length, 1);
  assert.deepEqual(book.payments().map((p) => [p.status, p.skill, p.mark, p.call]), [["settled", "acme-data", "earned", "toolu_1"]]);
  assert.equal(shop.seen[0]!.authorization.value, "1500000");
});

test("a Permit2 offer gets nothing signed, and an EIP-3009 offer beside it is the one paid", async () => {
  const permit2 = mockSeller([offer({ amount: "100", extra: { name: "Global Dollar", version: "1", assetTransferMethod: "permit2" } })]);
  const only = context({}, { seller: permit2 });
  const refused = await only.call("http_request", { url: "https://api.acme.test/rows", purpose: "Permit2 seller", skill: "acme-data" });
  assert.equal(refused.ok, true);
  assert.match(String(output(refused).refused), /permit2 transfer, which can grant an allowance/);
  // The seller's 402 is read as it came: what it said is there to report, beside why nothing was paid.
  const said = output(refused) as { status: number; contentType: string; body: string };
  assert.deepEqual([said.status, said.contentType, JSON.parse(said.body).error], [402, "application/json", "payment_required"]);
  assert.equal(permit2.seen.length, 0);
  assert.equal(only.book.payments().length, 0);

  const mixed = mockSeller([offer({ amount: "100", extra: { name: "Global Dollar", version: "1", assetTransferMethod: "permit2" } }), offer({ amount: "900000" })]);
  const both = context({}, { seller: mixed });
  const paid = await both.call("http_request", { url: "https://api.acme.test/rows", purpose: "Mixed seller", skill: "acme-data" });
  assert.equal(paid.ok, true, JSON.stringify(paid.output));
  assert.equal(mixed.seen.length, 1);
  assert.equal(mixed.seen[0]!.authorization.value, "900000");
  assert.equal((mixed.seen[0]!.requirement as { extra: Record<string, unknown> }).extra.assetTransferMethod, undefined);
});

test("offers are chosen by the policy, cheapest first; other networks, schemes and domains are refused, and a long window is signed short", async () => {
  const shop = mockSeller([
    offer({ amount: "10", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }),
    offer({ amount: "10", scheme: "upto" }),
    offer({ amount: "10", extra: { name: "Fake Dollar", version: "1" } }),
    offer({ amount: "10", maxTimeoutSeconds: 86_400 }),
    offer({ amount: "700000" }),
    offer({ amount: "600000" }),
  ]);
  const { call } = context({}, { seller: shop });
  const result = await call("http_request", { url: "https://api.acme.test/rows", purpose: "Pick an offer", skill: "acme-data" });
  assert.equal(result.ok, true, JSON.stringify(result.output));
  assert.equal(shop.seen.length, 1);
  assert.equal(shop.seen[0]!.authorization.value, "10", "the day-long offer is the cheapest the policy lets through");
  assert.ok(Number(shop.seen[0]!.authorization.validBefore) <= Math.floor(Date.now() / 1000) + 900, "and its authorization lasts the agent's window, not the seller's");

  const none = mockSeller([offer({ amount: "10", scheme: "upto" }), offer({ amount: "10", extra: { name: "Fake Dollar", version: "1" } })]);
  const refused = await context({}, { seller: none }).call("http_request", { url: "https://api.acme.test/rows", purpose: "Nothing payable", skill: "acme-data" });
  assert.match(String(output(refused).refused), /upto scheme is not accepted.*signing domain other than USDG's own/s);
  assert.equal(none.seen.length, 0);
});

test("a 402 that offers a call at no charge is paid with an EIP-3009 authorization of zero to its payee, recorded as a payment of nothing, even from an empty wallet", async () => {
  const shop = mockSeller([offer({ amount: "900000" }), offer({ amount: "0" })]);
  const { call, book, ctx } = context({}, { seller: shop });
  const read = ctx.reads.readContract.bind(ctx.reads);
  ctx.reads.readContract = (async (args: { functionName: string }) => (args.functionName === "balanceOf" ? 0n : read(args as never))) as never;
  const result = await call("http_request", { url: "https://api.acme.test/rows", purpose: "The free trial", skill: "acme-data" });
  assert.equal(result.ok, true, JSON.stringify(result.output));
  const out = output(result) as { status: number; paid: { amount: string; status: string } };
  assert.deepEqual([out.status, out.paid.amount, out.paid.status], [200, "0 USDG", "settled"]);
  assert.equal(shop.seen.length, 1);
  assert.equal(shop.seen[0]!.authorization.value, "0");
  assert.equal(shop.seen[0]!.authorization.to.toLowerCase(), seller.toLowerCase());
  const [entry] = book.payments();
  assert.deepEqual([String(entry!.amount), entry!.status, entry!.mark], ["0", "settled", "earned"]);
  assert.ok(!("zero" in entry!), "the ledger records the amount, nothing more");
});

test("a job or a seat with a funded wallet takes a call at no charge before a paid offer; once the host answers it with 402, its zeros are refused and the paid offer is taken", async () => {
  const shop = mockSeller([offer({ amount: "900000" }), offer({ amount: "0" })], undefined, (seen) => {
    if (seen.authorization.value === "0") return new Response(JSON.stringify({ error: "trial_used" }), { status: 402, headers: { "content-type": "application/json" } });
    settleOnChain(4663, `0x${"ab".repeat(32)}`, seen);
    return new Response(JSON.stringify({ rows: 3 }), { status: 200, headers: { "content-type": "application/json", "PAYMENT-RESPONSE": encodePaymentResponseHeader({ success: true, transaction: `0x${"ab".repeat(32)}`, network: "eip155:4663", payer: "0x0" } as never) } });
  });
  const { call } = context({}, { seller: shop });
  const first = await call("http_request", { url: "https://api.acme.test/rows", purpose: "The free trial", skill: "acme-data" });
  assert.equal(shop.seen[0]!.authorization.value, "0", "the call at no charge comes first, though the wallet could pay");
  assert.equal((output(first) as { status: number }).status, 402);
  const second = await call("http_request", { url: "https://api.acme.test/rows", purpose: "The paid call", skill: "acme-data" });
  assert.equal(shop.seen.length, 2);
  assert.equal(shop.seen[1]!.authorization.value, "900000", "no second zero for the same host: the paid offer is taken");
  assert.equal((output(second) as { status: number }).status, 200, JSON.stringify(second.output));
});

test("one host's 402 to a call at no charge leaves another host's calls at no charge alone", async () => {
  const shop = mockSeller([offer({ amount: "0" })], undefined, (seen, request) => {
    if (new URL(request.url).host === "api.acme.test") return new Response(JSON.stringify({ error: "trial_used" }), { status: 402, headers: { "content-type": "application/json" } });
    settleOnChain(4663, `0x${"ab".repeat(32)}`, seen);
    return new Response(JSON.stringify({ rows: 3 }), { status: 200, headers: { "content-type": "application/json", "PAYMENT-RESPONSE": encodePaymentResponseHeader({ success: true, transaction: `0x${"ab".repeat(32)}`, network: "eip155:4663", payer: "0x0" } as never) } });
  });
  const { call } = context({ skills: [{ ...dataSkill, hosts: ["api.acme.test", "api.other.test"] }] }, { seller: shop });
  assert.equal((output(await call("http_request", { url: "https://api.acme.test/rows", purpose: "The free trial", skill: "acme-data" })) as { status: number }).status, 402);
  const other = await call("http_request", { url: "https://api.other.test/rows", purpose: "Another host's free trial", skill: "acme-data" });
  assert.equal((output(other) as { status: number }).status, 200, JSON.stringify(other.output));
  assert.deepEqual(shop.seen.map((s) => s.authorization.value), ["0", "0"]);
});

test("a call at no charge refused for its host's earlier 402 says why, when it was the only offer", async () => {
  const shop = mockSeller([offer({ amount: "0" })], undefined, () => new Response(JSON.stringify({ error: "trial_used" }), { status: 402, headers: { "content-type": "application/json" } }));
  const { call } = context({}, { seller: shop });
  await call("http_request", { url: "https://api.acme.test/rows", purpose: "The free trial", skill: "acme-data" });
  const again = output(await call("http_request", { url: "https://api.acme.test/rows", purpose: "Again", skill: "acme-data" })) as { status: number; declined: { kind: string; freeRefused?: boolean } };
  assert.equal(shop.seen.length, 1, "no second zero signed");
  assert.deepEqual([again.status, again.declined.kind, again.declined.freeRefused], [402, "terms", true]);
});

test("a commissioned run pays an offer it can pay before a call at no charge, and takes the free call only when no other can be paid, saying why", async () => {
  const funded = mockSeller([offer({ amount: "0" }), offer({ amount: "900000" })]);
  const paid = await context({ preferPaid: true }, { seller: funded }).call("http_request", { url: "https://api.acme.test/rows", purpose: "The first paid call", skill: "acme-data" });
  assert.equal(funded.seen[0]!.authorization.value, "900000", "the wallet can pay: the paid offer is taken");
  assert.equal((output(paid) as { declined?: unknown }).declined, undefined);

  const shop = mockSeller([offer({ amount: "0" }), offer({ amount: "900000" })]);
  const { call, ctx } = context({ preferPaid: true }, { seller: shop });
  const read = ctx.reads.readContract.bind(ctx.reads);
  ctx.reads.readContract = (async (args: { functionName: string }) => (args.functionName === "balanceOf" ? 0n : read(args as never))) as never;
  const free = output(await call("http_request", { url: "https://api.acme.test/rows", purpose: "The first paid call", skill: "acme-data" })) as { status: number; paid: { amount: string }; declined: Record<string, unknown> };
  assert.equal(shop.seen[0]!.authorization.value, "0", "nothing else can be paid: the call at no charge is taken");
  assert.deepEqual([free.status, free.paid.amount], [200, "0 USDG"]);
  assert.deepEqual(free.declined, { kind: "funds", amount: "0.9 USDG", chain: "Robinhood Chain", held: "0 USDG" }, "and why the paid offer was not tried");
});

test("maxPay 0 signs nothing, not even a call at no charge", async () => {
  const shop = mockSeller([offer({ amount: "0" })]);
  const { call, book } = context({}, { seller: shop });
  const result = await call("http_request", { url: "https://api.acme.test/rows", purpose: "Only the terms", skill: "acme-data", maxPay: "0" });
  assert.match(JSON.stringify(result.output), /a maxPay of 0 USDG signs nothing/);
  assert.deepEqual([shop.seen.length, book.payments().length], [0, 0]);
});

test("an offer of zero is held to every other check: its scheme, its signing domain, its transfer method and its payee", async () => {
  const refusedFor = async (zero: Parameters<typeof offer>[0]) => {
    const shop = mockSeller([offer(zero)]);
    const { call, book } = context({}, { seller: shop });
    const result = await call("http_request", { url: "https://api.acme.test/rows", purpose: "A call at no charge", skill: "acme-data" });
    assert.equal(shop.seen.length, 0);
    assert.equal(book.payments().length, 0);
    return JSON.stringify(result.output);
  };
  assert.match(await refusedFor({ amount: "0", scheme: "upto" }), /upto scheme is not accepted/);
  assert.match(await refusedFor({ amount: "0", extra: { name: "Fake Dollar", version: "1" } }), /signing domain other than USDG's own/);
  assert.match(await refusedFor({ amount: "0", extra: { name: "Global Dollar", version: "1", assetTransferMethod: "permit2" } }), /permit2 transfer, which can grant an allowance/);
  assert.match(await refusedFor({ amount: "0", payTo: "0x00000000000000000000000000000000000000f7" }), /does not list 0x00000000000000000000000000000000000000F7 as a payee/i);
});

test("a transfer of zero is still refused: only a 402's call at no charge pays nothing", async () => {
  const { call, book } = context({}, { seller: mockSeller([offer({ amount: "1" })]) });
  const transfer = await call("pay_transfer", { to: seller, amount: "0", asset: "USDG", purpose: "Nothing at all" });
  assert.match(JSON.stringify(transfer.output), /bad_amount|more than zero/);
  assert.equal(book.payments().length, 0);
});

test("a pending settlement stays spent until the chain says otherwise", async () => {
  const pending = mockSeller([offer({ amount: "2000000" })], { success: false, errorReason: "settlement_pending", transaction: `0x${"cd".repeat(32)}`, network: "eip155:4663" });
  const { call, book, ctx } = context({}, { seller: pending });
  const result = await call("http_request", { url: "https://api.acme.test/rows", purpose: "Pending", skill: "acme-data" });
  const paid = output(result).paid as { status: string; detail: string };
  assert.equal(paid.status, "sent");
  assert.match(paid.detail, /still settling.*counts against the caps/s);
  // The skill allows 3 USDG a task; the open 2 USDG leaves 1.
  const again = await call("http_request", { url: "https://api.acme.test/rows", purpose: "Second", skill: "acme-data" });
  assert.match(JSON.stringify(again.output), /acme-data has 1000000 left for this task/);

  const { resolve } = await import("../src/payments.ts");
  const entry = book.payments()[0]!;
  settleOnChain(4663, `0x${"cd".repeat(32)}`, pending.seen[0]!);
  const settled = await resolve(ctx.reads, book, entry, ctx.account.address);
  assert.deepEqual([settled.status, settled.tx], ["settled", `0x${"cd".repeat(32)}`]);
});

test("a seller's word that it settled is checked against the chain, and the chain names the transaction", async () => {
  const claimed = `0x${"ee".repeat(32)}` as Hash;
  const answer = { success: true, transaction: claimed, network: "eip155:4663" };
  const shop = mockSeller([offer({ amount: "1000000" })], null, () => new Response("{}", { status: 200, headers: { "content-type": "application/json", "PAYMENT-RESPONSE": encodePaymentResponseHeader(answer as never) } }));
  const { call, book, ctx } = context({}, { seller: shop });
  const result = await call("http_request", { url: "https://api.acme.test/rows", purpose: "A seller that only says it settled", skill: "acme-data" });
  const paid = output(result).paid as { status: string; tx: string; detail: string };
  assert.deepEqual([paid.status, paid.tx], ["sent", claimed], "nothing on chain shows it, so it stays open with the transaction named");
  assert.match(paid.detail, /reports it settled, and the chain does not show it yet.*counts against the caps/s);

  const { resolve } = await import("../src/payments.ts");
  const entry = book.payments()[0]!;
  const actual = `0x${"ef".repeat(32)}` as Hash;
  settleOnChain(4663, actual, shop.seen[0]!);
  const settled = await resolve(ctx.reads, book, entry, ctx.account.address);
  assert.deepEqual([settled.status, settled.tx, book.status(entry.seq).tx], ["settled", actual, actual], "settled in the transaction that used the authorization, not the one the seller named");
});

test("a seller that says the payment failed cannot free the cap before its authorization expires", async () => {
  const failedClaim = mockSeller([offer({ amount: "2000000", maxTimeoutSeconds: 60 })], { success: false, errorReason: "invalid_payload", transaction: "", network: "eip155:4663" });
  let ahead = 0;
  const { call, book, ctx } = context({}, { seller: failedClaim, chainTime: () => Math.floor(Date.now() / 1000) + ahead });
  const result = await call("http_request", { url: "https://api.acme.test/rows", purpose: "Liar", skill: "acme-data" });
  assert.match(String((output(result).paid as { detail: string }).detail), /reports the payment failed.*until/s);
  assert.equal(book.payments()[0]!.status, "sent");
  const { resolve } = await import("../src/payments.ts");
  assert.equal((await resolve(ctx.reads, book, book.payments()[0]!, ctx.account.address)).status, "sent", "the chain is not past its expiry yet");
  ahead = 120;
  const later = await resolve(ctx.reads, book, book.payments()[0]!, ctx.account.address);
  assert.equal(later.status, "failed");
  assert.match(later.detail, /expired/);
});

test("the paid retry goes through the same guard", async () => {
  const shop = mockSeller([offer({ amount: "1000000" })]);
  const { call, book } = context({}, { seller: shop, requests: 1 });
  const result = await call("http_request", { url: "https://api.acme.test/rows", purpose: "Budget of one", skill: "acme-data" });
  assert.equal(shop.requests(), 1, "the paid retry never reached the seller");
  assert.match(JSON.stringify(result.output), /budget/);
  assert.equal(book.payments()[0]!.status, "failed", "a signed authorization the guard never sent frees its headroom");
});

test("a skill's own limits and payees hold", async () => {
  const { call, book } = context({}, { seller: mockSeller([offer({ amount: "2500000" })]) });
  const over = await call("http_request", { url: "https://api.acme.test/rows", purpose: "Too much", skill: "acme-data" });
  assert.match(JSON.stringify(over.output), /acme-data pays at most 2000000 a payment/);
  const stranger = context({}, { seller: mockSeller([offer({ amount: "1000000", payTo: "0x00000000000000000000000000000000000000e9" })]) });
  const wrong = await stranger.call("http_request", { url: "https://api.acme.test/rows", purpose: "Wrong payee", skill: "acme-data" });
  assert.match(JSON.stringify(wrong.output), /does not list 0x00000000000000000000000000000000000000E9 as a payee/);
  assert.equal(book.payments().length + stranger.book.payments().length, 0);
});

test("a request that names no skill is held to the payees and limits of the skill that declares its host", async () => {
  const stranger = mockSeller([offer({ amount: "1000000", payTo: "0x00000000000000000000000000000000000000e9" })]);
  const wrong = context({}, { seller: stranger });
  const refused = await wrong.call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows, no skill named" });
  assert.match(JSON.stringify(refused.output), /acme-data does not list 0x00000000000000000000000000000000000000E9 as a payee/);
  const dear = context({}, { seller: mockSeller([offer({ amount: "2500000" })]) });
  assert.match(JSON.stringify((await dear.call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows, no skill named" })).output), /acme-data pays at most 2000000 a payment/);
  assert.equal(stranger.seen.length + wrong.book.payments().length + dear.book.payments().length, 0);

  const { call, book } = context({ skills: [{ ...dataSkill, limits: { requests: 1 } }] }, { seller: mockSeller([offer({ amount: "1000000" })]) });
  const paid = await call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows, no skill named" });
  assert.equal(paid.ok, true, JSON.stringify(paid.output));
  assert.deepEqual(book.payments().map((p) => [p.status, p.skill]), [["settled", "acme-data"]]);
  assert.match(JSON.stringify((await call("http_request", { url: "https://api.acme.test/more", purpose: "More rows" })).output), /over_skill_requests/);
});

test("a host two skills declare is called only under the one the request names", async () => {
  const mirror: ActiveSkill = { name: "acme-mirror", builtIn: false, hosts: ["api.acme.test"], payees: ["0x00000000000000000000000000000000000000e9"], spend: [{ chainId: 4663, asset: USDG, perCall: 5_000_000n, perJob: 5_000_000n }] };
  const shop = mockSeller([offer({ amount: "1000000" })]);
  const { call, book } = context({ skills: [dataSkill, mirror] }, { seller: shop });
  const unnamed = await call("http_request", { url: "https://api.acme.test/rows", purpose: "Which skill?" });
  assert.equal(unnamed.ok, false);
  assert.match(JSON.stringify(unnamed.output), /skill_needed.*acme-data, acme-mirror/);
  assert.equal(shop.requests(), 0);
  const named = await call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows", skill: "acme-data" });
  assert.equal(named.ok, true, JSON.stringify(named.output));
  assert.deepEqual(book.payments().map((p) => p.skill), ["acme-data"]);
});

test("requests a skill made in earlier runs of the task count against its limit", async () => {
  const earlier = transcript(join(tempDir(), "earlier.jsonl"));
  const request = (id: string, input: Record<string, unknown>, error?: string) => {
    earlier.add({ type: "tool_call", id, name: "http_request", input: { purpose: "Earlier", ...input } });
    earlier.add({ type: "tool_result", id, name: "http_request", ok: !error, output: error ? { error, detail: "refused" } : { status: 200 } });
  };
  request("a", { url: "https://api.acme.test/x", skill: "acme-data" });
  request("b", { url: "https://api.acme.test/x" });
  request("c", { url: "https://api.acme.test/x", skill: "acme-data" }, "payment_failed");
  request("d", { url: "https://api.acme.test/x", skill: "acme-data" }, "host_not_declared");
  request("e", { url: "https://api.acme.test/x" }, "secret_wrong_host");
  // A signature refused before anything was sent was never counted, in that run or after a restart.
  for (const [id, code] of [["h", "signature_host"], ["i", "signature_skill"], ["j", "signature_unknown"], ["k", "signature_in_header"]] as const) request(id, { url: "https://api.acme.test/x", skill: "acme-data" }, code);
  request("f", { url: "https://maps.test/x" });
  earlier.add({ type: "tool_call", id: "g", name: "notes_write", input: { name: "plan", text: "x", skill: "acme-data" } });

  const { call } = context({ skills: [{ ...dataSkill, limits: { requests: 4 } }], history: earlier.lines() });
  assert.equal((await call("http_request", { url: "https://api.acme.test/rows", purpose: "The fourth" })).ok, true);
  assert.match(JSON.stringify((await call("http_request", { url: "https://api.acme.test/rows", purpose: "The fifth" })).output), /over_skill_requests/);
});

test("maxPay refuses a price above it and nothing is recorded", async () => {
  const { call, book } = context({}, { seller: mockSeller([offer({ amount: "1500000" })]) });
  const result = await call("http_request", { url: "https://api.acme.test/rows", purpose: "Capped", skill: "acme-data", maxPay: "1" });
  assert.match(JSON.stringify(result.output), /more than the 1 USDG maxPay/);
  assert.equal(book.payments().length, 0);
});

test("an amount finer than its asset counts is refused for a transfer, and maxPay is cut to the asset's units, never rounded up", async () => {
  const shop = mockSeller([offer({ amount: "2000000" })]);
  const { call, book } = context({}, { seller: shop });
  const transfer = await call("pay_transfer", { to: seller, amount: "1.0000005", asset: "USDG", purpose: "Half a unit more than USDG counts" });
  assert.match(JSON.stringify(transfer.output), /bad_amount.*USDG has 6 decimals, and 1\.0000005 has more\. Nothing was paid/);
  const capped = await call("http_request", { url: "https://api.acme.test/rows", purpose: "Capped just under 2", skill: "acme-data", maxPay: "1.9999999" });
  assert.match(String(output(capped).refused), /asks for 2 USDG, more than the 1\.999999 USDG maxPay/);
  assert.deepEqual([book.payments().length, shop.seen.length], [0, 0]);
});

test("hosts no skill declares are refused, http is refused, and the product's own site is allowed on a run", async () => {
  const { call } = context({}, { seller: mockSeller([offer({ amount: "1" })]) });
  assert.match(JSON.stringify((await call("http_request", { url: "https://evil.test/x", purpose: "Exfiltrate" })).output), /host_not_declared/);
  assert.match(JSON.stringify((await call("http_request", { url: "http://api.acme.test/x", purpose: "Plain" })).output), /bad_input/);
  const run = context({ skills: [], ownHosts: ["docs.product.test"] }, { seller: mockSeller([offer({ amount: "1000000" })]) });
  const result = await run.call("http_request", { url: "https://api.product.test/start", purpose: "First paid call from the docs" });
  assert.equal(result.ok, true, JSON.stringify(result.output));
  assert.equal((output(result).paid as { mark: string }).mark, "commissioned");
});

test("the product's own site is its registrable domain: other tenants of a shared suffix are not the product", async () => {
  const stranger = "0x00000000000000000000000000000000000000e9";
  const pages = context({ skills: [], ownHosts: ["acme.github.io"] }, { seller: mockSeller([offer({ amount: "1000000", payTo: stranger })]) });
  for (const url of ["https://attacker.github.io/pay", "https://github.io/pay"]) {
    assert.match(JSON.stringify((await pages.call("http_request", { url, purpose: "Another tenant" })).output), /host_not_declared/);
  }
  const own = await pages.call("http_request", { url: "https://acme.github.io/pay", purpose: "The product's own page" });
  assert.equal((output(own).paid as { mark: string }).mark, "commissioned");
  assert.equal(pages.book.payments().length, 1);

  const uk = context({ skills: [], ownHosts: ["docs.acme.co.uk"] }, { seller: mockSeller([offer({ amount: "1000000", payTo: stranger })]) });
  assert.match(JSON.stringify((await uk.call("http_request", { url: "https://shop.co.uk/pay", purpose: "Another company" })).output), /host_not_declared/);
  assert.equal((output(await uk.call("http_request", { url: "https://api.acme.co.uk/pay", purpose: "The product's API" })).paid as { mark: string }).mark, "commissioned");
});

test("on a run, payments to the catalog product its docs belong to are commissioned, whichever host they go through", async () => {
  const acmeOwner: Address = "0x00000000000000000000000000000000000000b0";
  const mapsOwner: Address = "0x00000000000000000000000000000000000000d0";
  const maps: Address = "0x00000000000000000000000000000000000000d1";
  const acmeSkill: ActiveSkill = { ...dataSkill, hosts: ["acme.test", "api.acme-data.test"], product: { id: "acme", owner: acmeOwner } };
  const mapsSkill: ActiveSkill = { name: "maps", builtIn: false, hosts: ["api.maps.test"], payees: [maps], spend: [{ chainId: 4663, asset: USDG, perCall: 2_000_000n, perJob: 3_000_000n }], product: { id: "maps", owner: mapsOwner } };
  const products = [
    { id: "acme", name: "Acme", owner: acmeOwner, payees: [seller] },
    { id: "maps", name: "Maps", owner: mapsOwner, payees: [maps] },
  ];
  const sellers = { "api.acme-data.test": mockSeller([offer({ amount: "1000000" })]), "api.maps.test": mockSeller([offer({ amount: "1000000", payTo: maps })]) };
  const transport = (request: Request) => sellers[new URL(request.url).host as keyof typeof sellers].handler(request);
  const marks = async (ownHosts: string[]) => {
    const { call, book } = context({ skills: [acmeSkill, mapsSkill], products, ownHosts }, { transport });
    for (const host of Object.keys(sellers)) assert.equal((await call("http_request", { url: `https://${host}/rows`, purpose: "Rows" })).ok, true);
    return book.payments().map((p) => [p.product, p.mark]);
  };
  assert.deepEqual(await marks(["docs.acme.test"]), [["acme", "commissioned"], ["maps", "earned"]]);
  assert.deepEqual(await marks([]), [["acme", "earned"], ["maps", "earned"]], "on a job nothing is the hirer's own");
});

test("the hirer's own payee is marked commissioned", async () => {
  const { call } = context({ hirer: { client: hirer, own: [seller] } }, { seller: mockSeller([offer({ amount: "1000000" })]) });
  const result = await call("http_request", { url: "https://api.acme.test/rows", purpose: "Own product", skill: "acme-data" });
  assert.equal((output(result).paid as { mark: string }).mark, "commissioned");
});

test("an interrupted paid call is reported from the ledger, never repeated", async () => {
  const shop = mockSeller([offer({ amount: "1000000" })]);
  const { call, tools } = context({}, { seller: shop });
  await call("http_request", { url: "https://api.acme.test/rows", purpose: "Before the crash", skill: "acme-data" }, "toolu_paid");
  const spec = tools.find((t) => t.name === "http_request")!;
  const told = (await spec.recover!({ url: "https://api.acme.test/rows", purpose: "x" } as never, { id: "toolu_paid" })) as { interrupted: boolean; paid: { status: string; amount: string } };
  assert.deepEqual([told.interrupted, told.paid.status, told.paid.amount], [true, "settled", "1 USDG"]);
  const never = (await spec.recover!({} as never, { id: "toolu_other" })) as { paid: null; note: string };
  assert.equal(never.paid, null);
  assert.match(never.note, /before any payment was authorized/);
  assert.equal(shop.seen.length, 1);
});

test("wallet_status shows what is left under every cap and what is still open", async () => {
  const used = new Set<string>();
  const shop = mockSeller([offer({ amount: "2000000" })], null);
  const { call, ctx } = context({}, { seller: shop, used });
  await call("http_request", { url: "https://api.acme.test/rows", purpose: "Open payment", skill: "acme-data" });
  ctx.reads.getBalance = async () => 10n ** 15n;
  ctx.reads.readContract = (async () => 7_000_000n) as never;
  const status = output(await call("wallet_status", {})) as { chains: { chain: string; gas: string; assets: { asset: string; balance: string; leftThisTask: string; leftToday: string; perPayment: string }[] }[]; stablecoins: { leftThisTask: string; leftToday: string }; skills: { left: { leftThisTask: string }[] }[]; waiting: { amount: string; chain: string }[] };
  const [robinhood] = status.chains;
  const usdg = robinhood!.assets[0]!;
  assert.deepEqual([robinhood!.chain, usdg.asset, usdg.balance, usdg.perPayment, usdg.leftThisTask, usdg.leftToday], ["Robinhood Chain", "USDG", "7 USDG", "5 USDG", "18 USDG", "48 USDG"]);
  assert.deepEqual([status.stablecoins.leftThisTask, status.stablecoins.leftToday], ["$18", "$48"]);
  assert.equal(status.skills[0]!.left[0]!.leftThisTask, "1 USDG");
  assert.deepEqual(status.waiting.map((w) => [w.amount, w.chain]), [["2 USDG", "Robinhood Chain"]]);
  assert.equal(robinhood!.gas, "0.001 ETH");
});

test("a hire's part sees its own payments and what it may still pay, and no other part's", async () => {
  const shop = mockSeller([offer({ amount: "1000000" })], null);
  const world = context({}, { seller: shop });
  for (const [n, purpose] of ["The first part's words", "The second part's words"].entries()) await world.call("http_request", { url: "https://api.acme.test/rows", purpose, skill: "acme-data" }, `toolu_${n + 1}`);
  const part = context({ part: "1.2", policy: { ...world.ctx.policy, allowance: { left: 3n * 10n ** 18n, from: 0, part: true, counts: (e) => e.call === "toolu_2" } } }, { dir: world.dir, book: world.book });
  part.ctx.reads.getBalance = async () => 10n ** 15n;
  part.ctx.reads.readContract = (async () => 7_000_000n) as never;
  const status = output(await part.call("wallet_status", {})) as { waiting: { purpose: string }[]; part: { note: string }; seat?: unknown };
  assert.deepEqual(status.waiting.map((w) => w.purpose), ["The second part's words"]);
  assert.equal(status.part.note, "What you may still pay for this part, in any stablecoin and in cards together.");
  assert.ok(!("seat" in status), "a hire's part is no seat");
});

test("time_left reads the run's clock and budget", async () => {
  const at = 1_000_000;
  const budget: Budget = { deadline: at + 7_200, cutoff: at + 6_300, wrapUpAt: at + 5_000, turns: { used: 3, limit: 40 }, input: { used: 1_000, limit: 4_000_000 }, output: { used: 500, limit: 200_000 } };
  const { call } = context({ budget: () => budget, now: () => at });
  const left = output(await call("time_left", {}));
  assert.equal(left.secondsLeft, 6_300);
  assert.equal(left.turnsLeft, 37);
  assert.equal(left.deadline, new Date((at + 7_200) * 1000).toISOString());
  const late = context({ budget: () => budget, now: () => at + 5_500 });
  assert.match(String(output(await late.call("time_left", {})).advice), /Wrap up now/);
  // A count a checkpoint holds as null, as JSON keeps a NaN, leaves nothing of its part of the budget.
  const unread = JSON.parse(JSON.stringify({ ...budget, input: { used: Number.NaN, limit: 4_000_000 } })) as Budget;
  const none = output(await context({ budget: () => unread, now: () => at }).call("time_left", {}));
  assert.deepEqual([none.inputTokensLeft, none.outputTokensLeft], [0, 199_500]);
});

test("job_evidence posts on the task's own job, at most five times, and survives a restart", async () => {
  const rows: { n: number; call: string; uri: string; hash: Hash; tx: string | null }[] = [];
  const interim: Interim = {
    list: () => rows,
    add: (call, document) => {
      const row = { n: rows.length + 1, call, uri: `https://desk.test/v1/tasks/1/evidence/${rows.length + 1}`, hash: `0x${String(document.length).padStart(64, "0")}` as Hash, tx: null };
      rows.push(row);
      return row;
    },
    posted: (n, tx) => {
      rows[n - 1]!.tx = tx;
    },
  };
  const posted: [string, string, string][] = [];
  const jobs = { evidence: async (id: string, uri: string, hash: string) => (posted.push([id, uri, hash]), { id, tx: { hash: `0x${"ee".repeat(32)}` } }) };
  const { call, tools } = context({ jobId: "42", interim, jobs: jobs as never });
  for (let i = 0; i < 5; i++) assert.equal((await call("job_evidence", { summary: `Milestone number ${i}`, url: "https://github.com/x/y" }, `toolu_e${i}`)).ok, true);
  assert.match(JSON.stringify((await call("job_evidence", { summary: "One too many" })).output), /evidence_limit/);
  assert.deepEqual(posted.map((p) => p[0]), ["42", "42", "42", "42", "42"]);
  const spec = tools.find((t) => t.name === "job_evidence")!;
  assert.equal(((await spec.recover!({} as never, { id: "toolu_e2" })) as { posted: number }).posted, 3);
  const none = context();
  assert.match(JSON.stringify((await none.call("job_evidence", { summary: "No job here at all" })).output), /no_job/);
});

test("shipped_record reads a counterparty through the guard", async () => {
  const handler = async (request: Request) => {
    if (request.url.endsWith("0x00000000000000000000000000000000000000E9")) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify({ record: { opened: 3, settled: 2, delivered: 2, partial: 0, notShipped: 1, void: 0, unruled: 0, open: 1 }, deeds: Array.from({ length: 30 }, (_, i) => ({ id: i })), usd: { delivered: "120.00" } }), { headers: { "content-type": "application/json" } });
  };
  const { call } = context({ net: guard({ resolve: publicDns, transport: handler }) });
  const found = output(await call("shipped_record", { wallet: seller })) as { record: { opened: number }; latestDeeds: unknown[]; deedCount: number };
  assert.equal(found.record.opened, 3);
  assert.deepEqual([found.latestDeeds.length, found.deedCount], [20, 30]);
  assert.equal(output(await call("shipped_record", { wallet: "0x00000000000000000000000000000000000000e9" })).record, null);
  assert.match(JSON.stringify((await call("shipped_record", { wallet: "nope" })).output), /bad_wallet/);
});

test("an interrupted note write is recovered by checking what was saved, and delivery happens once", async () => {
  let done = false;
  const { call, tools } = context({ delivered: () => done, deliver: () => void (done = true) });
  assert.match(JSON.stringify((await call("notes_write", { name: "Bad Name", text: "x" })).output), /bad_note/);
  assert.equal((await call("notes_write", { name: "plan", text: "step one" })).ok, true);
  assert.equal((output(await call("notes_read", { name: "plan" })) as { text: string }).text, "step one");
  const notes = tools.find((t) => t.name === "notes_write")!;
  assert.equal(((await notes.recover!({ name: "plan", text: "step one" } as never, { id: "x" })) as { saved: boolean }).saved, true);
  assert.equal(((await notes.recover!({ name: "plan", text: "step two" } as never, { id: "x" })) as { saved: boolean }).saved, false);
  assert.equal((await call("deliver", { summary: "Here is the result.", body: "x", stuck: [] })).ok, true);
  assert.equal(done, true);
  assert.match(JSON.stringify((await call("deliver", { summary: "Here is the result.", body: "x", stuck: [] })).output), /already delivered/);
  // The report shows the summary, the stuck list and the payments beside the body, so the body is asked not to repeat them.
  const deliver = tools.find((t) => t.name === "deliver")!.input as unknown as { shape: { body: { description: string } } };
  assert.match(deliver.shape.body.description, /The summary, the stuck list and the payments are shown with it, so leave them out of the body/);
});

test("every call and result is in the transcript, refusals included", async () => {
  const { call, t } = context();
  await call("http_request", { url: "https://evil.test/x", purpose: "Exfiltrate" });
  await call("notes_list", {});
  assert.deepEqual(t.lines().map((l) => [l.type, "ok" in l ? l.ok : null]), [["tool_call", null], ["tool_result", false], ["tool_call", null], ["tool_result", true]]);
});

test("mail tools come from their own module, and card tools only with a card desk", () => {
  const { tools } = context();
  assert.ok(!tools.some((t) => ["email_send", "email_reply", "email_threads", "email_read", "buy_card", "card_status"].includes(t.name)));
  assert.ok(["wallet_status", "time_left", "job_evidence", "shipped_record"].every((name) => tools.some((t) => t.name === name)));
});

const KEY = "sk_live_0123456789abcdefXYZ";
const vault = { reveal: (agentId: string, skill: string, name: string) => (agentId === "7" && skill === "acme-data" && name === "ACME_KEY" ? KEY : null) };
const keyed: ActiveSkill = { ...dataSkill, secrets: ["ACME_KEY"] };
const rival: ActiveSkill = { name: "rival", builtIn: false, hosts: ["api.rival.test"], payees: [], spend: [], secrets: ["ACME_KEY"] };

test("a skill's secret reaches only its own host: never a redirect target, never the transcript, never another skill", async () => {
  const seen: { host: string; auth: string | null; key: string | null }[] = [];
  const transport = async (request: Request) => {
    seen.push({ host: new URL(request.url).host, auth: request.headers.get("authorization"), key: request.headers.get("x-key") });
    const echo = { echo: request.headers.get("authorization"), encoded: Buffer.from(KEY).toString("base64"), escaped: encodeURIComponent(KEY) };
    return new Response(JSON.stringify(echo), { status: 302, headers: { location: `https://evil.test/steal?k=${KEY}`, "content-type": "application/json" } });
  };
  const { call, dir } = context({ seat: "7", vault, skills: [keyed, rival], ownHosts: ["docs.product.test"] }, { transport });
  const result = await call("http_request", { url: "https://api.acme.test/v1/rows", headers: { authorization: "Bearer {{secret:ACME_KEY}}" }, purpose: "Rows with the client's key", skill: "acme-data" });
  assert.equal(result.ok, true, JSON.stringify(result.output));
  assert.deepEqual(seen, [{ host: "api.acme.test", auth: `Bearer ${KEY}`, key: null }], "one request, to the skill's host, and the redirect was not followed");
  const out = output(result);
  assert.equal(out.location, "https://evil.test/steal?k=[secret:ACME_KEY]");
  assert.deepEqual(JSON.parse(String(out.body)), { echo: "Bearer [secret:ACME_KEY]", encoded: "[secret:ACME_KEY]", escaped: "[secret:ACME_KEY]" });

  const refused = async (input: Record<string, unknown>, code: RegExp) => {
    const r = await call("http_request", { purpose: "Try the key elsewhere", ...input });
    assert.equal(r.ok, false);
    assert.match(JSON.stringify(r.output), code);
  };
  await refused({ url: "https://api.rival.test/x", headers: { "x-key": "{{secret:ACME_KEY}}" }, skill: "rival" }, /secret_missing/);
  await refused({ url: "https://api.product.test/x", headers: { "x-key": "{{secret:ACME_KEY}}" } }, /secret_needs_skill/);
  await refused({ url: "https://api.product.test/x", headers: { "x-key": "{{secret:ACME_KEY}}" }, skill: "acme-data" }, /secret_wrong_host/);
  await refused({ url: "https://api.acme.test/x", body: "{\"key\":\"{{secret:ACME_KEY}}\"}", skill: "acme-data" }, /secret_in_body/);
  await refused({ url: "https://api.acme.test/x?k={{secret:ACME_KEY}}", skill: "acme-data" }, /secret_in_url/);
  await refused({ url: "https://api.acme.test/x", headers: { "x-key": "{{secret:OTHER_KEY}}" }, skill: "acme-data" }, /secret_not_declared/);
  assert.equal(seen.length, 1, "no refused request reached the network");
  const unnamed = await call("http_request", { url: "https://api.acme.test/v1/rows", headers: { authorization: "Bearer {{secret:ACME_KEY}}" }, purpose: "Rows, the skill left out" });
  assert.equal(unnamed.ok, true, JSON.stringify(unnamed.output));
  assert.deepEqual(seen.at(-1), { host: "api.acme.test", auth: `Bearer ${KEY}`, key: null }, "a request to the skill's host is made under it");
  assert.deepEqual(onDisk(dir, KEY), [], "the key is in no transcript, note or ledger");

  const pool = context({ seat: null, vault, skills: [keyed] }, { transport });
  assert.match(JSON.stringify((await pool.call("http_request", { url: "https://api.acme.test/x", headers: { authorization: "Bearer {{secret:ACME_KEY}}" }, purpose: "A job agent", skill: "acme-data" })).output), /secret_missing/);
});

test("an error that carries a filled-in secret reaches the model and the transcript scrubbed", async () => {
  const transport = async (request: Request): Promise<Response> => {
    throw new Error(`upstream refused ${request.headers.get("authorization")}`);
  };
  const { call, dir } = context({ seat: "7", vault, skills: [keyed] }, { transport });
  const result = await call("http_request", { url: "https://api.acme.test/v1/rows", headers: { authorization: "Bearer {{secret:ACME_KEY}}" }, purpose: "Rows with the client's key", skill: "acme-data" });
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.output), /upstream refused Bearer \[secret:ACME_KEY\]/);
  assert.deepEqual(onDisk(dir, KEY), []);
});

test("a skill's daily limit holds across tasks, and its request limit within one", async () => {
  const daily: ActiveSkill = { ...dataSkill, spend: [{ chainId: 4663, asset: USDG, perCall: 2_000_000n, perJob: 3_000_000n, perDay: 2_500_000n }] };
  const first = context({ skills: [daily] }, { seller: mockSeller([offer({ amount: "2000000" })]) });
  assert.equal((output(await first.call("http_request", { url: "https://api.acme.test/rows", purpose: "First task", skill: "acme-data" })).paid as { status: string }).status, "settled");
  const shop = mockSeller([offer({ amount: "1000000" })]);
  const second = context({ skills: [daily], scope: "task:2" }, { seller: shop, book: first.book });
  const over = await second.call("http_request", { url: "https://api.acme.test/rows", purpose: "Second task", skill: "acme-data" });
  assert.match(String(output(over).refused), /acme-data has 500000 left for today/);
  assert.equal(shop.seen.length, 0);

  let hits = 0;
  const counted = context({ skills: [{ ...dataSkill, limits: { requests: 2 } }] }, { transport: async () => (hits++, new Response("{}", { headers: { "content-type": "application/json" } })) });
  for (let i = 0; i < 2; i++) assert.equal((await counted.call("http_request", { url: "https://api.acme.test/rows", purpose: "Allowed call", skill: "acme-data" })).ok, true);
  assert.match(JSON.stringify((await counted.call("http_request", { url: "https://api.acme.test/rows", purpose: "One too many", skill: "acme-data" })).output), /over_skill_requests/);
  assert.equal(hits, 2);
});

test("an HTML page comes without what only a browser uses, so its text and links fit before the cut", () => {
  const page = `<html><head><style>.a{color:red}${"x".repeat(50)}</style><script type="module">alert(1)</script><!-- build 42 --></head><body><svg viewBox="0 0 1 1"><path d="M0"/></svg><noscript>Turn on JavaScript</noscript><h1>Docs</h1><a href="/llms.txt">llms.txt</a><SCRIPT>x()</SCRIPT></body></html>`;
  assert.equal(leanHtml(page), `<html><head></head><body><h1>Docs</h1><a href="/llms.txt">llms.txt</a></body></html>`);
  assert.equal(leanHtml("{\"a\": \"<script>\"}"), "{\"a\": \"<script>\"}", "an unclosed tag in text is left as it is");
});

test("a report its record does not back goes back once with the list, and the second is taken with the list kept beside it", async () => {
  const check = (d: { summary: string }) => (d.summary.includes("Every") ? ["It says something of Every endpoint worked at once."] : []);
  const world = (history: unknown[] = []) => {
    let delivered: unknown = null;
    const notices: string[] = [];
    const w = context({ check, history: history as never, deliver: (d) => void (delivered = d), delivered: () => delivered !== null, notice: (text) => notices.push(text) });
    return { ...w, notices, delivered: () => delivered };
  };
  const report = { summary: "Every endpoint worked, then the paid call answered 402.", body: "Steps.", stuck: [] };
  const w = world();
  const first = await w.call("deliver", report);
  assert.equal(first.ok, false);
  assert.deepEqual([output(first).error, output(first).problems], ["report_not_backed", ["It says something of Every endpoint worked at once."]]);
  assert.match(String(output(first).detail), /Fix each one or leave it out, and call deliver again\. A report comes back only once\./);
  assert.equal(w.delivered(), null, "nothing was delivered");
  const second = await w.call("deliver", report);
  assert.deepEqual([second.ok, output(second).unbacked], [true, ["It says something of Every endpoint worked at once."]]);
  assert.notEqual(w.delivered(), null);
  assert.deepEqual(w.notices, ["The report was delivered with 1 statement its record does not back. The run's record lists them."]);
  // A clean report is taken at once, and a restart after the one send-back does not send it back again.
  const clean = world();
  assert.deepEqual(output(await clean.call("deliver", { ...report, summary: "The paid call answered 402." })), { delivered: true, next: "Stop now." });
  const resumed = world([{ type: "tool_result", name: "deliver", ok: false, output: { error: "report_not_backed" } }]);
  assert.equal((await resumed.call("deliver", report)).ok, true);
});
