import { after, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { ledger } from "../src/ledger.ts";
import type { ActiveSkill } from "../src/tools.ts";
import { baseOffer, cleanup, context, dataSkill, hirer, mockSeller, offer, output, seller, USDC_RULE, USDG_RULE } from "./tool-world.ts";

after(cleanup);

const pin = { id: dataSkill.name, version: 3, skillVersion: "1.2.0", hash: "0x" + "ba".repeat(32) };
const skill: ActiveSkill = {
  ...dataSkill,
  source: "catalog",
  mode: "full",
  hash: pin.hash,
  version: pin.skillVersion,
  product: { id: pin.id, owner: seller, version: pin.version },
};
const taskMode = { pins: [pin], apiBudget: 1_000_000n };
const request = { url: "https://api.acme.test/rows", purpose: "Read the data", skill: pin.id };

test("a task can pay for verified home USDG only, even when the skill and desk also support other networks", async () => {
  const shop = mockSeller([
    baseOffer({ amount: "1" }),
    offer({ amount: "2", extra: { name: "Global Dollar", version: "1", assetTransferMethod: "permit2" } }),
    offer({ amount: "3", extra: { name: "Fake Dollar", version: "1" } }),
    offer({ amount: "4", payTo: hirer }),
    offer({ amount: "1000000" }),
  ]);
  const spend = [...skill.spend, { chainId: USDC_RULE.chainId, asset: USDC_RULE.asset, perCall: 500n, perJob: 500n }];
  const rules = [USDG_RULE, USDC_RULE];
  const { call, book, ctx } = context({ skills: [{ ...skill, spend }], taskMode }, { seller: shop, rules, chains: [{ id: USDC_RULE.chainId }] });
  const result = output(await call("http_request", request));
  assert.equal(result.status, 200);
  assert.deepEqual(shop.seen.map((v) => [v.authorization.value, v.requirement.network, v.requirement.asset]), [["1000000", "eip155:4663", USDG_RULE.asset]]);
  assert.deepEqual(book.payments().map((p) => [p.status, p.skill, p.amount]), [["settled", pin.id, "1000000"]]);
  const wallet = output(await call("wallet_status", {})) as { chains: { transfers: boolean; assets: { asset: string; perPayment: string; leftThisTask: string }[] }[]; skills: { left: { asset: string; perCall: string; leftThisTask: string }[] }[] };
  assert.equal(wallet.chains.length, 1);
  assert.equal(wallet.chains[0]!.transfers, false);
  assert.deepEqual(wallet.chains[0]!.assets.map((a) => [a.asset, a.perPayment, a.leftThisTask]), [["USDG", "1 USDG", "0 USDG"]]);
  assert.deepEqual(wallet.skills[0]!.left.map((a) => [a.asset, a.perCall, a.leftThisTask]), [["USDG", "1 USDG", "0 USDG"]]);
  assert.deepEqual(ctx.policy.rules, rules, "the policy shared with other work stays unchanged");
});

test("a task requires an explicitly named full catalog skill with every signed pin field", async () => {
  const shop = mockSeller([offer({ amount: "1" })]);
  const variants: Partial<ActiveSkill>[] = [
    { builtIn: true },
    { source: "built-in" },
    { source: "upload" },
    { mode: "index" },
    { product: null },
    { product: { ...skill.product!, id: "another" } },
    { product: { ...skill.product!, version: 4 } },
    { hash: "0x" + "bb".repeat(32) },
    { version: "1.2.1" },
  ];
  for (const mismatch of variants) {
    const { call, book } = context({ skills: [{ ...skill, ...mismatch }], taskMode }, { seller: shop });
    assert.equal(output(await call("http_request", request)).status, 402, JSON.stringify(mismatch));
    assert.equal(book.payments().length, 0);
  }
  const { call } = context({ skills: [skill], taskMode }, { seller: shop });
  const unnamed = output(await call("http_request", { ...request, skill: undefined }));
  assert.equal(unnamed.status, 402);
  assert.match(String(unnamed.refused), /named explicitly/);
  const unpinned = context({ skills: [skill], taskMode: { ...taskMode, pins: [] } }, { seller: shop });
  assert.equal(output(await unpinned.call("http_request", request)).status, 402);
  assert.equal(shop.seen.length, 0);
});

test("a task shares one signed budget across skills and counts pending payments after restart", async () => {
  const other = { ...pin, id: "acme-other" };
  const skills = [skill, { ...skill, name: other.id, product: { ...skill.product!, id: other.id } }];
  const mode = { ...taskMode, pins: [pin, other] };
  const shop = mockSeller([offer({ amount: "600000" })], null);
  const first = context({ skills, taskMode: mode }, { seller: shop });
  const result = output(await first.call("http_request", request));
  assert.equal((result.paid as { status: string }).status, "sent");
  first.book.close();
  const book = ledger(join(first.dir, "ledger.jsonl"));
  const again = context({ skills, account: first.ctx.account, taskMode: mode }, { seller: shop, book });
  const refused = output(await again.call("http_request", { ...request, skill: other.id }));
  assert.equal(refused.status, 402);
  assert.equal((refused.declined as { kind: string }).kind, "task_cap");
  assert.equal(shop.seen.length, 1);
  assert.equal(book.payments().length, 1);
});

test("a task enforces the lower of its own and desk payment limits, including with a development payer", async () => {
  const payer = { chainId: 4663, account: context().ctx.account };
  for (const [amount, rule] of [["1000001", USDG_RULE], ["800000", { ...USDG_RULE, perPayment: 700_000n }]] as const) {
    const shop = mockSeller([offer({ amount })]);
    const { call, book } = context({ skills: [skill], taskMode, payer }, { seller: shop, rules: [rule] });
    const refused = output(await call("http_request", request));
    assert.equal(refused.status, 402);
    assert.equal((refused.declined as { kind: string }).kind, "call_cap");
    assert.equal(shop.seen.length, 0);
    assert.equal(book.payments().length, 0);
  }
});

test("a task with zero budget can read free sources without signing anything or using cards, credentials or transfers", async () => {
  const shop = mockSeller([offer({ amount: "0" }), offer({ amount: "1" })]);
  const { call, book, tools } = context({
    skills: [{ ...skill, secrets: ["TOKEN"] }],
    taskMode: { ...taskMode, apiBudget: 0n },
    seat: "7",
    vault: { reveal: () => assert.fail("seat secrets must not be used by a task") },
    cards: { open: () => assert.fail("cards must not be used by a task") } as never,
    pinned: { fill: () => assert.fail("a task must not fill a signed message") } as never,
    ownHosts: ["unknown.test"],
  }, {
    transport: async (req) => {
      assert.equal(req.headers.has("PAYMENT-SIGNATURE") || req.headers.has("X-PAYMENT"), false);
      return req.url.endsWith("/free") ? new Response("free") : shop.handler(req);
    },
  });
  assert.deepEqual(tools.map((t) => t.name).sort(), ["deliver", "http_request", "notes_list", "notes_read", "notes_write", "shipped_record", "time_left", "wallet_status"]);
  const free = output(await call("http_request", { ...request, url: "https://api.acme.test/free", headers: { "Payment-Signature": "forged", "X-PAYMENT": "forged" } }));
  assert.equal(free.status, 200);
  assert.equal(free.paid, null);
  assert.equal(output(await call("http_request", request)).status, 402);
  assert.equal((await call("http_request", { ...request, headers: { authorization: "Bearer {{secret:TOKEN}}" } })).ok, false);
  assert.equal((await call("http_request", { ...request, url: "https://unknown.test/" })).ok, false);
  assert.equal(shop.seen.length, 0);
  assert.equal(book.payments().length, 0);
});

test("two simultaneous authorizations cannot each reserve the same budget", async () => {
  const shop = mockSeller([offer({ amount: "600000" })]);
  const { call, book } = context({ skills: [skill], taskMode }, { seller: shop });
  const results = await Promise.all(["a", "b"].map((id) => call("http_request", request, id)));
  assert.deepEqual(results.map((result) => output(result).status).sort(), [200, 402]);
  assert.equal(shop.seen.length, 1);
  assert.equal(book.payments().length, 1);
});

test("a task still counts payments on other networks toward the desk's daily limit", async () => {
  const shop = mockSeller([offer({ amount: "600000" })]);
  const rules = [USDG_RULE, USDC_RULE].map((r) => ({ ...r, perPayment: 1_000_000n, perJob: 1_000_000n, perDay: 1_000_000n }));
  const { call, book, ctx } = context({ skills: [skill], taskMode }, { seller: shop, rules });
  const prior = book.authorize(ctx.policy, ctx.account.address, {
    kind: "payment", agentId: ctx.agentId, scope: "task:other", client: hirer, mark: "earned", product: null,
    skill: null, purpose: "Earlier purchase", chainId: USDC_RULE.chainId, asset: USDC_RULE.asset, amount: 500_000n, to: seller,
  });
  book.settle(prior.seq, "0x12");
  const result = output(await call("http_request", request));
  assert.equal(result.status, 402);
  assert.equal((result.declined as { kind: string }).kind, "day_cap");
  assert.equal(shop.seen.length, 0);
});
