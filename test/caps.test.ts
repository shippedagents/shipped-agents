import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zeroAddress, type Address } from "viem";
import { USDG } from "../src/chain.ts";
import { BASE, chainRegistry, RegistryError, USDC_BASE } from "../src/chains.ts";
import { ledger } from "../src/ledger.ts";
import { NATIVE, parseDollars, policyOf, usd, type AssetRule } from "../src/policy.ts";

const usdg: AssetRule = { chainId: 4663, asset: USDG, symbol: "USDG", decimals: 6, perPayment: 5_000_000n, perJob: 20_000_000n, perDay: 50_000_000n };
const usdc: AssetRule = { chainId: BASE, asset: USDC_BASE, symbol: "USDC", decimals: 6, perPayment: 5_000_000n, perJob: 20_000_000n, perDay: 50_000_000n };
const eth = (chainId: number): AssetRule => ({ chainId, asset: NATIVE, symbol: "ETH", decimals: 18, perPayment: 10n ** 15n, perJob: 10n ** 15n, perDay: 10n ** 16n });
const self: Address = "0x00000000000000000000000000000000000000a1";
const shop: Address = "0x00000000000000000000000000000000000000b1";

test("without a configured total, a second chain shares the first one's headroom", () => {
  const policy = policyOf([usdg, usdc, eth(4663)]);
  assert.deepEqual(policy.dollars!.caps, { perPayment: parseDollars("5", "x"), perJob: parseDollars("20", "x"), perDay: parseDollars("50", "x") });
  assert.deepEqual(policy.dollars!.assets, [`4663:${USDG}`, `${BASE}:${USDC_BASE}`], "ETH keeps its own rule");

  const dir = mkdtempSync(join(tmpdir(), "sa-caps-"));
  try {
    let clock = 1_000_000;
    const book = ledger(join(dir, "ledger.jsonl"), { now: () => clock });
    const pay = (rule: AssetRule, amount: bigint, scope: string) => book.authorize(policy, self, { kind: "payment", agentId: "7", scope, client: shop, mark: "earned", product: null, skill: null, purpose: "data", chainId: rule.chainId, asset: rule.asset, amount, to: shop });
    for (let i = 0; i < 3; i++) pay(usdg, 5_000_000n, "task:1");
    pay(usdc, 5_000_000n, "task:1");
    assert.throws(() => pay(usdc, 1_000_000n, "task:1"), { code: "over_total_job_cap" });
    for (let i = 0; i < 2; i++) for (const rule of [usdg, usdc]) pay(rule, 5_000_000n, `task:${i + 2}`);
    pay(usdc, 5_000_000n, "task:9");
    pay(usdg, 5_000_000n, "task:9");
    assert.throws(() => pay(usdg, 1_000_000n, "task:10"), { code: "over_total_day_cap" }, "50 USDG and 50 USDC a day is now 50 dollars a day");
    pay(eth(4663), 10n ** 15n, "task:10");
    clock += 86_401;
    pay(usdg, 5_000_000n, "task:11");
    const room = book.dollarRoom(policy, { scope: "task:11", agentId: "7" })!;
    assert.deepEqual([usd(room.job), usd(room.day)], ["$15", "$45"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a configured total can be tighter than every asset rule", () => {
  const policy = policyOf([usdg, usdc], [], { total: { perPayment: parseDollars("2.5", "x"), perJob: parseDollars("4", "x"), perDay: parseDollars("8", "x") } });
  const dir = mkdtempSync(join(tmpdir(), "sa-caps-"));
  try {
    const book = ledger(join(dir, "ledger.jsonl"));
    const pay = (rule: AssetRule, amount: bigint) => book.authorize(policy, self, { kind: "payment", agentId: "7", scope: "task:1", client: shop, mark: "earned", product: null, skill: null, purpose: "data", chainId: rule.chainId, asset: rule.asset, amount, to: shop });
    assert.throws(() => pay(usdc, 3_000_000n), /\$3 is over the \$2.50 cap for one payment in any stablecoin/);
    pay(usdg, 2_500_000n);
    assert.throws(() => pay(usdc, 2_000_000n), /This job has \$1.50 left of its \$4 cap/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a policy whose parts contradict each other stops the boot", () => {
  assert.throws(() => policyOf([{ ...usdc, decimals: 18 }]), /USDC on Base has 6 decimals, and its spending rule says 18/);
  assert.throws(() => policyOf([{ ...usdc, symbol: "USDG" }]), /is USDC, and its spending rule calls it USDG/);
  assert.throws(() => policyOf([usdc, { ...usdc, asset: "0x00000000000000000000000000000000000000c5" }]), /Two spending rules on chain 8453 are called USDC/);
  assert.throws(() => policyOf([{ ...usdc, symbol: "USDT", asset: "0x00000000000000000000000000000000000000c5" }]), /which the chain registry does not list/);
  assert.throws(() => policyOf([eth(BASE)]), /ETH spending rule for Base, where agents hold no gas/);
  assert.doesNotThrow(() => policyOf([eth(BASE)], [], { registry: chainRegistry({ SA_CHAINS: JSON.stringify([{ id: BASE, gas: true }]) }) }));
  assert.throws(() => policyOf([usdg], [], { total: { perPayment: 10n, perJob: 5n, perDay: 20n } }), /dollar total's caps have to grow/);
  assert.throws(() => policyOf([eth(4663)], [], { total: { perPayment: 1n, perJob: 1n, perDay: 1n } }), /no spending rule is for a dollar stablecoin/);
  assert.throws(() => policyOf([eth(31337)], [], { dollars: [`31337:${zeroAddress}`], total: null }), /ETH on chain 31337 cannot count as a dollar/);
  assert.throws(() => policyOf([{ ...usdg, chainId: 31337, decimals: 24 }], [], { dollars: [`31337:${USDG}`], total: null }), /at most 18/);
  assert.equal(policyOf([{ ...usdg, chainId: 31337 }], [], { total: null, dollars: [] }).dollars, null, "a chain the registry does not know counts as dollars only when listed");
});

test("the chain registry refuses what would make a payment ambiguous", () => {
  const chains = (value: unknown) => chainRegistry({ SA_CHAINS: JSON.stringify(value) });
  assert.throws(() => chains([{ id: 10, name: "OP", slug: "base", assets: [] }]), /Two chains are called base/);
  assert.throws(() => chains([{ id: 10, name: "OP", slug: "op", assets: [{ symbol: "USDC", address: USDC_BASE, decimals: 6 }, { symbol: "USDC", address: USDG, decimals: 6 }] }]), /lists USDC twice/);
  assert.throws(() => chains([{ id: 10, name: "OP", slug: "op", assets: [{ symbol: "BIG", address: USDG, decimals: 24, dollar: true }] }]), /a dollar stablecoin may have at most 18/);
  assert.throws(() => chains([{ id: 10, name: "OP", slug: "op", assets: [{ symbol: "ETH", address: zeroAddress, decimals: 18, dollar: true }] }]), /native asset/);
  assert.throws(() => chainRegistry({ SA_PAY_CHAINS: "10" }), /no chain spec describes/);
  assert.throws(() => chainRegistry({ SA_CHAINS: "{" }), RegistryError);
  const third = chainRegistry({ SA_CHAINS: JSON.stringify([{ id: 10, name: "OP Mainnet", slug: "op", explorer: "https://optimistic.etherscan.io", assets: [{ symbol: "USDC", address: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", decimals: 6, domain: { name: "USD Coin", version: "2" }, dollar: true }] }]), SA_RPC_URL_10: "https://op.example, https://op2.example" });
  assert.deepEqual(third.chains.get(10)!.rpc, ["https://op.example", "https://op2.example"]);
  assert.deepEqual(third.pay, [4663, BASE, 10]);
});
