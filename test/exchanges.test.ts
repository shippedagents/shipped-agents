import { after, test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { USDG } from "../src/chain.ts";
import { keptToRobots } from "../ops/sweep.ts";
import { exchangesOf, numbered } from "../src/exchanges.ts";
import type { Line, Step } from "../src/lines.ts";
import { guard, NetError } from "../src/net.ts";
import { policyOf } from "../src/policy.ts";
import { baseOffer, cleanup, context, mockSeller, offer, output, publicDns, seller, USDG_RULE } from "./tool-world.ts";

after(cleanup);

/** A product that answers by path: its robots.txt, pages, a long answer, a timeout; anything else answers 200. */
function product(): (request: Request) => Promise<Response> {
  return async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /private\n", { status: 200, headers: { "content-type": "text/plain" } });
    if (pathname === "/slow") throw new NetError("timeout", "api.acme.test went silent for 30 s.");
    if (pathname === "/long") return new Response(JSON.stringify({ rows: "x".repeat(150_000) }), { status: 200, headers: { "content-type": "application/json" } });
    if (pathname === "/page") return new Response(`<html><head><title>Docs</title><script>${"var a = 1;".repeat(20_000)}</script></head><body><h1>Docs</h1>${"<p>Read me.</p>".repeat(8_000)}</body></html>`, { status: 200, headers: { "content-type": "text/html" } });
    return new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } });
  };
}

/** The tool world's guard over `transport`, kept to the product's robots.txt as the sweep's runs are. */
const netOver = (transport: (request: Request) => Promise<Response>) => keptToRobots(guard({ resolve: publicDns, transport }));

/** The last result the transcript recorded, whole: the record, not what the model was shown. */
const recorded = (t: { lines: () => readonly (Step | Line)[] }) => (t.lines().findLast((l) => l.type === "tool_result") as { output: Record<string, unknown> }).output;

test("a request is numbered when it reached the product or its robots.txt kept it back, and the record numbers it the same", async () => {
  const { call, t } = context({ net: netOver(product()) });
  const ask = (url: string) => call("http_request", { url, purpose: "Read the docs" });
  const results = [
    await ask("https://api.acme.test/one"),
    await ask("https://other.example/elsewhere"),
    await ask("https://api.acme.test/private"),
    await ask("https://api.acme.test/slow"),
    await ask("https://api.acme.test/two"),
  ];
  assert.deepEqual(results.map((r) => [r.ok, output(r).error ?? null, output(r).request ?? null]), [
    [true, null, 1],
    [false, "host_not_declared", null],
    [false, "blocked_host", 2],
    [false, "timeout", 3],
    [true, null, 4],
  ]);
  assert.match(String(output(results[2]!).detail), /^https:\/\/api\.acme\.test\/robots\.txt asks general clients to stay off \/private, so the request was not sent\./, "the sweep's own refusal");
  const read = exchangesOf(t.lines());
  assert.deepEqual(read.map((x) => [x.n, x.request]), [[1, 1], [2, null], [3, 2], [4, 3], [5, 4]], "the panel's n counts every request; the report's number only those that reached the product");
});

test("numbering goes on from the transcript after a restart, and an old transcript is numbered by the same rule", async () => {
  const first = context({ net: netOver(product()) });
  await first.call("http_request", { url: "https://api.acme.test/one", purpose: "Read the docs" });
  await first.call("http_request", { url: "https://other.example/x", purpose: "Read the docs" });
  const resumed = context({ net: netOver(product()), history: first.t.lines() });
  assert.equal(output(await resumed.call("http_request", { url: "https://api.acme.test/two", purpose: "Read the docs" })).request, 2);

  const call = (id: string, url: string): Step => ({ type: "tool_call", id, name: "http_request", input: { url } });
  const result = (id: string, ok: boolean, out: Record<string, unknown>): Step => ({ type: "tool_result", id, name: "http_request", ok, output: out });
  const old: Step[] = [
    call("a", "https://x.example/"),
    result("a", true, { status: 200, body: "hi" }),
    call("b", "https://x.example/again"),
    result("b", true, { interrupted: true, paid: null, note: "cut off" }),
    call("c", "https://x.example/pay"),
    result("c", false, { error: "waiting_for_funds", detail: "Your wallet holds 0 USDC.", asked: ["0.01 USDC on Base"], answer: { status: 402, body: "{}" } }),
    call("d", "https://x.example/off"),
    result("d", false, { error: "budget", detail: "This task has made 200 outbound requests, the most it may." }),
    call("e", "https://x.example/paid"),
    result("e", true, { interrupted: true, paid: { amount: "0.01 USDC", chain: "Base", to: seller, status: "sent", tx: null }, note: "cut off" }),
    call("f", "https://nowhere.example/"),
    result("f", false, { error: "dns_failed", detail: "nowhere.example did not resolve." }),
  ];
  assert.deepEqual(exchangesOf(old).map((x) => [x.request, x.status, x.body]), [[1, 200, "hi"], [null, null, null], [2, 402, "{}"], [null, null, null], [3, null, null], [4, null, null]], "a call cut off after it paid was answered; a host that did not resolve was tried");
  assert.equal(numbered(false, { error: "connect_failed", detail: "x.example refused the connection." }), true);
  assert.equal(numbered(false, { error: "blocked_host", detail: "localhost is not a public internet host." }), false, "only the product's robots.txt numbers a blocked host");
});

test("a call a restart cut off after it paid gets the next number when it is recovered; one cut off before it paid gets none", async () => {
  const shop = mockSeller([offer({ amount: "250000" })]);
  const first = context({}, { seller: shop, rules: [USDG_RULE] });
  await first.call("http_request", { url: "https://api.acme.test/one", purpose: "Rows" }, "toolu_a");
  await first.call("http_request", { url: "https://api.acme.test/two", purpose: "Rows" }, "toolu_b");
  // The restart came after the second call paid and before its result was written.
  const history = first.t.lines().filter((l) => !(l.type === "tool_result" && l.id === "toolu_b"));
  const resumed = context({ history }, { seller: shop, rules: [USDG_RULE], book: first.book });
  const http = resumed.tools.find((x) => x.name === "http_request")!;
  const after = (await http.recover!({ url: "https://api.acme.test/two" } as never, { id: "toolu_b" })) as Record<string, unknown>;
  assert.deepEqual([after.interrupted, after.request, (after.paid as { amount: string }).amount], [true, 2, "0.25 USDG"]);
  const lost = (await http.recover!({ url: "https://api.acme.test/three" } as never, { id: "toolu_c" })) as Record<string, unknown>;
  assert.deepEqual([lost.paid, "request" in lost], [null, false]);
  assert.equal(numbered(true, after), true);
});

test("a paid request records the offer it took, and each offer the 402 made with its amount where the token is known", async () => {
  const unknown = "0x00000000000000000000000000000000000000aa";
  const blocked = "0x00000000000000000000000000000000000000ff";
  const shop = mockSeller([offer({ amount: "250000" }), baseOffer({ amount: "900000", scheme: "upto" }), offer({ amount: "7", network: "eip155:999999", asset: unknown, extra: {} }), offer({ amount: "300000", payTo: blocked })]);
  const world = context({}, { seller: shop, rules: [USDG_RULE] });
  const { call, t } = context({ policy: policyOf([USDG_RULE], [blocked], { registry: world.chains.registry! }) }, { seller: shop, rules: [USDG_RULE] });
  await call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows the brief needs" });
  const out = recorded(t);
  const paid = out.paid as Record<string, unknown>;
  assert.deepEqual([paid.amount, paid.scheme, paid.asset, paid.units, paid.reason], ["0.25 USDG", "exact", USDG, "250000", null]);
  const offers = out.offers as { amount: string | null; units: string; chain: string | null; scheme: string; payTo: string | null }[];
  assert.deepEqual(offers.map((o) => [o.amount, o.units, o.chain, o.scheme, o.payTo]), [
    ["0.25 USDG", "250000", "Robinhood Chain", "exact", seller],
    ["0.9 USDC", "900000", "Base", "upto", seller],
    [null, "7", null, "exact", seller],
    ["0.3 USDG", "300000", "Robinhood Chain", "exact", null],
  ], "USDC on Base is written in its own unit from the registry, though no rule pays in it; a refused payee is not named");
  assert.equal(offers.length, (out.asked as string[]).length, "every offer the 402 made, as asked lists them");
  assert.equal(exchangesOf([{ type: "tool_call", id: "p", name: "http_request", input: { url: "https://api.acme.test/rows" } }, { type: "tool_result", id: "p", name: "http_request", ok: true, output: out }])[0]!.paid?.scheme, "exact");
});

test("a seller's stated reason for a failed settlement is kept with the payment", async () => {
  const shop = mockSeller([offer({ amount: "250000" })], { success: false, errorReason: "insufficient_funds", network: "eip155:4663" });
  const paid = output(await context({}, { seller: shop, rules: [USDG_RULE] }).call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows" })).paid as Record<string, unknown>;
  assert.deepEqual([paid.status, paid.reason], ["sent", "insufficient_funds"]);
  const pending = mockSeller([offer({ amount: "250000" })], { success: false, errorReason: "settlement_pending", network: "eip155:4663" });
  assert.equal((output(await context({}, { seller: pending, rules: [USDG_RULE] }).call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows" })).paid as Record<string, unknown>).reason, null, "still settling is not a failure");
});

test("an answer held in part carries its whole length as served; one held whole carries none", async () => {
  const { call } = context({ net: netOver(product()) });
  const long = output(await call("http_request", { url: "https://api.acme.test/long", purpose: "Rows" }));
  assert.deepEqual([long.truncated, long.length, (long.body as string).length], [true, { characters: 150_011, whole: true }, 100_000]);
  const page = output(await call("http_request", { url: "https://api.acme.test/page", purpose: "Docs" }));
  assert.equal(page.truncated, true);
  assert.ok((page.length as { characters: number }).characters > 300_000, "the page as served, scripts and all, not the part kept");
  const short = output(await call("http_request", { url: "https://api.acme.test/one", purpose: "Docs" }));
  assert.equal("length" in short, false);
});

test("a paid request keeps the 402 it answered, as the product sent it", async () => {
  const shop = mockSeller([offer({ amount: "250000" }), offer({ amount: "250000", scheme: "upto" })]);
  const world = context({}, { seller: shop, rules: [USDG_RULE] });
  await world.call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows" });
  const challenge = recorded(world.t).challenge as { required: { x402Version: number; accepts: unknown[] }; status: number; body: string };
  assert.deepEqual([challenge.status, challenge.required.x402Version, challenge.required.accepts.length, JSON.parse(challenge.body).error], [402, 2, 2, "payment_required"]);
  const other = context({}, { seller: mockSeller([offer({ amount: "250000", scheme: "upto" })]), rules: [USDG_RULE] });
  await other.call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows" });
  assert.equal("challenge" in recorded(other.t), false, "a 402 not paid is the answer itself");
});

test("the model reads the answer it paid for, the payment and the request's number; the record keeps the 402, the offers and the headers", async () => {
  const shop = mockSeller([offer({ amount: "250000" }), baseOffer({ amount: "250000" })]);
  // A product whose 402 is as long as an answer can be.
  const transport = async (request: Request) => {
    if (new URL(request.url).pathname === "/slow") throw new NetError("timeout", "api.acme.test went silent for 30 s.");
    const res = await shop.handler(request);
    return res.status === 402 ? new Response(JSON.stringify({ error: "payment_required", terms: "t".repeat(150_000) }), { status: 402, headers: res.headers }) : res;
  };
  const { call, t } = context({}, { transport, rules: [USDG_RULE] });
  const seen = output(await call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows", headers: { "X-Symbol": "ETH" } }));
  const kept = recorded(t);
  assert.deepEqual(Object.keys(kept).filter((k) => !(k in seen)).sort(), ["challenge", "offers", "sent"]);
  assert.deepEqual([seen.request, seen.body, (seen.paid as { status: string }).status], [1, '{"rows":3}', "settled"]);
  assert.ok(JSON.stringify(seen).length < 5_000, "nothing of the 402 reaches the model");
  assert.equal(((kept.challenge as { body: string }).body).length, 100_000, "the record keeps the 402 as it keeps any answer");
  assert.equal((kept.offers as unknown[]).length, 2);

  // A call that got no answer: its record keeps what it sent; the model reads the failure and its number.
  const failed = await call("http_request", { url: "https://api.acme.test/slow", purpose: "Rows", headers: { "X-Symbol": "BTC" } });
  assert.deepEqual([failed.ok, output(failed).error, output(failed).request, "sent" in output(failed)], [false, "timeout", 2, false]);
  assert.deepEqual((recorded(t).sent as { headers: Record<string, string> }).headers, { "x-symbol": "BTC" });
});

test("a 402 not paid says why, as the code decided it, the run's own reason first", async () => {
  const declined = async (accepts: Parameters<typeof mockSeller>[0], extra: Record<string, unknown> = {}) => {
    const result = await context({}, { seller: mockSeller(accepts), rules: [USDG_RULE] }).call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows", ...extra });
    return output(result).declined as { kind: string; amount: string | null; chain: string | null; held?: string } | undefined;
  };
  assert.deepEqual(await declined([offer({ amount: "250000" })], { maxPay: "0.1" }), { kind: "probe", amount: "0.25 USDG", chain: "Robinhood Chain" });
  assert.equal((await declined([offer({ amount: "6000000" })]))?.kind, "call_cap");
  assert.equal((await declined([offer({ amount: "250000", scheme: "upto" })]))?.kind, "scheme");
  assert.equal((await declined([offer({ amount: "250000", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" })]))?.kind, "network");
  assert.equal((await declined([offer({ amount: "250000", asset: "0x00000000000000000000000000000000000000aa", extra: {} })]))?.kind, "token");
  assert.deepEqual(await declined([offer({ amount: "250000", scheme: "upto" }), offer({ amount: "250000" })], { maxPay: "0.1" }), { kind: "probe", amount: "0.25 USDG", chain: "Robinhood Chain" }, "the run's own limit says more than a scheme it does not use");
  assert.equal(await declined([offer({ amount: "250000" })]), undefined, "a 402 that was paid declined nothing");

  const capped = async (rule: Partial<typeof USDG_RULE>, accepts = [offer({ amount: "250000" })], blocked: string[] = []) => {
    const world = context({}, { rules: [{ ...USDG_RULE, ...rule }] });
    const ctx = context({ policy: policyOf([{ ...USDG_RULE, ...rule }], blocked as never, { registry: world.chains.registry! }) }, { seller: mockSeller(accepts), rules: [{ ...USDG_RULE, ...rule }] });
    return (output(await ctx.call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows" })).declined as { kind: string } | undefined)?.kind;
  };
  assert.equal(await capped({}, undefined, [seller]), "payee");
  // The task's and the day's caps, met by what was paid before.
  const tight = { ...USDG_RULE, perPayment: 300_000n, perJob: 300_000n, perDay: 300_000n };
  const first = context({}, { seller: mockSeller([offer({ amount: "250000" })]), rules: [tight] });
  const rows = { url: "https://api.acme.test/rows", purpose: "Rows" };
  assert.equal((output(await first.call("http_request", rows)).paid as { status: string }).status, "settled");
  assert.equal((output(await first.call("http_request", rows)).declined as { kind: string }).kind, "task_cap");
  const other = context({ scope: "task:2" }, { seller: mockSeller([offer({ amount: "250000" })]), rules: [tight], book: first.book });
  assert.equal((output(await other.call("http_request", rows)).declined as { kind: string }).kind, "day_cap");
  assert.equal(await capped({}, [offer({ amount: "250000", maxTimeoutSeconds: 0 })]), "terms");

  const poor = await context({}, { seller: mockSeller([offer({ amount: "850000" })]), homeBalance: 150_000n }).call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows" });
  assert.deepEqual(output(poor).declined, { kind: "funds", amount: "0.85 USDG", chain: "Robinhood Chain", held: "0.15 USDG" });
});

test("a 402 whose payment the paying key would not sign is declined by the signer", async () => {
  const key = privateKeyToAccount(generatePrivateKey());
  const refusing = { ...key, signTypedData: async () => { throw new Error("these terms are not ones this key signs"); } };
  const result = await context({ payer: { chainId: 4663, account: refusing as never } }, { seller: mockSeller([offer({ amount: "250000" })]), rules: [USDG_RULE] }).call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows" });
  assert.deepEqual(output(result).declined, { kind: "signer", amount: "0.25 USDG", chain: "Robinhood Chain" });
});

test("a result records the headers as they left, less what the tool drops", async () => {
  const { call, t } = context({ net: netOver(product()) });
  await call("http_request", { url: "https://api.acme.test/one", purpose: "Docs", headers: { "X-Symbol": "ETH", "X-Forwarded-For": "1.2.3.4", Cookie: "a=b" } });
  const sent = (recorded(t).sent as { headers: Record<string, string> }).headers;
  assert.equal(sent["X-Symbol"] ?? sent["x-symbol"], "ETH");
  assert.ok(!Object.keys(sent).some((k) => /^(x-forwarded-for|cookie)$/i.test(k)), JSON.stringify(sent));
  await call("http_request", { url: "https://api.acme.test/slow", purpose: "Docs", headers: { "X-Symbol": "BTC" } });
  assert.deepEqual((recorded(t).sent as { headers: Record<string, string> }).headers, { "x-symbol": "BTC" }, "a request that got no answer was still sent");
});

test("a download cut at its size limit says it holds at least that many bytes", async () => {
  const transport = async () => new Response(new Uint8Array(5_000), { status: 200, headers: { "content-type": "image/png" } });
  const { call } = context({ net: guard({ resolve: publicDns, transport, limits: { maxBytes: 1_000 } }) });
  const out = output(await call("http_request", { url: "https://api.acme.test/logo.png", purpose: "Logo" }));
  assert.deepEqual([out.truncated, out.note], [true, "At least 1000 bytes of image/png, not shown."]);
});
