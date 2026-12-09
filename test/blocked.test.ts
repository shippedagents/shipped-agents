import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { getAddress, type Address } from "viem";
import { createCards } from "../src/cards.ts";
import { BASE, chainRegistry } from "../src/chains.ts";
import { DEV_PRICES, loadConfig, publicView } from "../src/config.ts";
import { PAYEE_NOT_ALLOWED, policyOf } from "../src/policy.ts";
import { openStore } from "../src/store.ts";
import type { ActiveSkill } from "../src/tools.ts";
import { baseOffer, cleanup, context, mockSeller, offer, output, tempDir, USDC_RULE, USDG_RULE } from "./tool-world.ts";
import { USDG } from "../src/chain.ts";

after(cleanup);

// A payee blocked in private configuration. Every refusal and every public output is searched for it.
const BLOCKED: Address = getAddress("0x00000000000000000000000000000000000b10c1");
const leaks = (text: string) => text.toLowerCase().includes(BLOCKED.slice(2).toLowerCase());
const blockedPolicy = () => policyOf([USDG_RULE, USDC_RULE], [BLOCKED], { registry: chainRegistry({}) });
const skill = (payees: Address[]): ActiveSkill => ({ name: "acme-data", builtIn: false, hosts: ["api.acme.test"], payees, spend: [{ chainId: 4663, asset: USDG, perCall: 2_000_000n, perJob: 3_000_000n }, { chainId: BASE, asset: USDC_RULE.asset, perCall: 2_000_000n, perJob: 3_000_000n }] });

/** The refusal as the model reads it, with the input it sent left out: the model may name the payee itself. */
const refusalOf = (result: { ok: boolean; output: unknown }) => JSON.stringify(result.output);

test("a direct transfer to a blocked payee is refused before anything is signed, and the refusal names nothing", async () => {
  for (const payees of [[BLOCKED], []]) {
    const { call, book } = context({ policy: blockedPolicy(), skills: [skill(payees)] }, { rules: [USDG_RULE] });
    for (const input of [{ to: BLOCKED, amount: "1", asset: "USDG", purpose: "Pay the seller the brief names" }, { to: BLOCKED.toLowerCase(), amount: "1", asset: "USDG", purpose: "Pay under the skill", skill: "acme-data" }]) {
      const result = await call("pay_transfer", input);
      assert.equal(result.ok, false);
      assert.match(refusalOf(result), /payee_not_allowed/);
      assert.ok(refusalOf(result).includes(PAYEE_NOT_ALLOWED));
      assert.ok(!leaks(refusalOf(result)), refusalOf(result));
    }
    assert.equal(book.entries().length, 0, "nothing reaches the ledger");
  }
});

test("an x402 offer to a blocked payee is never signed, on Robinhood Chain or on Base", async () => {
  for (const accepts of [[offer({ amount: "1000000", payTo: BLOCKED })], [baseOffer({ amount: "1000000", payTo: BLOCKED })], [offer({ amount: "1000000", payTo: BLOCKED }), baseOffer({ amount: "1000000", payTo: BLOCKED })]]) {
    const shop = mockSeller(accepts);
    const { call, book } = context({ policy: blockedPolicy(), skills: [skill([BLOCKED])] }, { seller: shop, chains: [{ id: BASE }], rules: [USDG_RULE, USDC_RULE] });
    const result = await call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows the brief needs", skill: "acme-data" });
    assert.equal(result.ok, true);
    const out = output(result);
    assert.equal(out.status, 402);
    assert.match(String(out.refused), /This payee is not allowed/);
    assert.ok(!leaks(refusalOf(result)), refusalOf(result));
    // The 402 itself is not shown, since a seller's body may name the payee; what it asked is, without the payee.
    assert.equal(out.body, null);
    assert.ok((out.asked as string[]).every((line) => line.includes("to a payee that is not allowed")));
    assert.equal(shop.seen.length, 0, "no authorization was signed");
    assert.equal(book.entries().length, 0);
  }
});

test("a card for a merchant whose skill or product names a blocked payee is never bought", async () => {
  const bought: unknown[] = [];
  const cards = {
    seller: { id: "laso", name: "Laso Finance", where: "It works in the US.", leftover: "Money left on a card stays on it." },
    limits: { perCard: 25n * 10n ** 18n, perJob: 30n * 10n ** 18n, perDay: 40n * 10n ** 18n },
    buy: async (...args: unknown[]) => (bought.push(args), { bought: false, refused: "stub", card: null, paid: null }),
    held: () => [],
    byLedger: () => null,
    refresh: async () => null,
    scrubber: () => (value: unknown) => value,
  } as never;
  const merchant = (payees: Address[], product: ActiveSkill["product"] = null): ActiveSkill => ({ name: "acme-cloud", builtIn: false, hosts: ["api.merchant.test"], payees, spend: [], product });
  const owner: Address = "0x00000000000000000000000000000000000000b0";
  const cases: { skills: ActiveSkill[]; products?: { id: string; name: string; owner: Address; payees: Address[] }[] }[] = [
    { skills: [merchant([BLOCKED])] },
    { skills: [merchant([], { id: "cloud", owner })], products: [{ id: "cloud", name: "Cloud", owner, payees: [BLOCKED] }] },
  ];
  for (const { skills, products } of cases) {
    const { call, book } = context({ policy: blockedPolicy(), skills, cards, ...(products ? { products } : {}) }, { rules: [USDG_RULE] });
    const result = await call("buy_card", { merchant: "Acme Cloud", host: "api.merchant.test", amount: "10", purpose: "One month of hosting the brief asks for", skill: "acme-cloud" });
    assert.equal(result.ok, false);
    assert.match(refusalOf(result), /payee_not_allowed.*This payee is not allowed\. Nothing was paid\./);
    assert.ok(!leaks(refusalOf(result)));
    assert.equal(book.entries().length, 0);
  }
  assert.equal(bought.length, 0, "the card seller is never called");

  const { call } = context({ policy: blockedPolicy(), skills: [merchant([])], cards }, { rules: [USDG_RULE] });
  await call("buy_card", { merchant: "Acme Cloud", host: "api.merchant.test", amount: "10", purpose: "One month of hosting the brief asks for", skill: "acme-cloud" });
  assert.equal(bought.length, 1, "a merchant with no blocked payee goes to the seller");
});

test("a blocked payee planted in the config never appears in llms.txt, skill.md, the cards, the public config or the CLI help", () => {
  const dir = tempDir("sa-blocked-");
  const env = { ...DEV_PRICES, SA_DATA_DIR: dir, SA_PUBLIC_URL: "https://desk.example.test", SA_ENGAGEMENT_REGISTRY: "0x1111111111111111111111111111111111111111", SA_BLOCKED_PAYEES: BLOCKED };
  const config = loadConfig(env);
  assert.deepEqual(config.blocked, [BLOCKED]);
  const store = openStore(dir);
  store.agents.add({ agent_id: "12", wallet: "0x00000000000000000000000000000000000000a1", key_name: "a12", kind: "pool", status: "idle" });
  const cards = createCards({ config, store });
  const outputs = [cards.llmsTxt(), cards.skillMd(), JSON.stringify(cards.agentCard()), JSON.stringify(cards.domainRegistration()), JSON.stringify(cards.registration("12"))];
  store.close();

  const run = (script: string, args: string[]) => {
    const out = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", script, ...args], { env: { PATH: process.env.PATH ?? "", HOME: dir, ...env }, encoding: "utf8", timeout: 60_000 });
    return `${out.stdout}${out.stderr}`;
  };
  outputs.push(JSON.stringify(publicView(config)), run("src/bin/cli.ts", ["--help"]), run("src/bin/cli.ts", ["verify", "--help"]), run("src/bin/cli.ts", ["skills", "--help"]));
  assert.ok(outputs.every((o) => o.length > 0));
  assert.deepEqual(outputs.filter(leaks), []);
  for (const o of outputs) assert.doesNotMatch(o, /Related|ecosystem|independent|third-party|unrelated|no ties/i);
});
