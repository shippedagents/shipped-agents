import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { keyAt, prove, REFUSED, TESTNET } from "../ops/trading-testnet.ts";
import { hyperliquidStandIn } from "./hyperliquid-standin.ts";

const START = Date.UTC(2026, 11, 17, 12, 0, 0);

async function setup({ approve = true, dex = false } = {}) {
  let clock = START;
  const hl = hyperliquidStandIn({ now: () => clock });
  const client = privateKeyToAccount(generatePrivateKey());
  const key = privateKeyToAccount(generatePrivateKey());
  hl.deposit(client.address, "1000", START - 60_000);
  if (dex) hl.fundDex(client.address, "xyz", "100");
  if (approve) await hl.approve(client, key.address, `shipped valid_until ${START + 30 * 86_400_000}`);
  const run = (market = "xyz:TSLA", probe = false) => prove({ account: client.address, key, market, probe, fetch: hl.fetch, url: hl.url, now: () => (clock += 10) });
  return { hl, client, key, run };
}

test("the runner places and cancels one post-only order through the guard, and every transfer is refused unsigned", async () => {
  const { hl, client, run } = await setup({ dex: true });
  const proof = await run();
  const out = proof.lines.join("\n");
  assert.equal(proof.ok, true, out);
  assert.match(out, /Approved as "shipped", valid until 2027-01-16/);
  assert.match(out, /Market xyz:TSLA, price now 431\.17/);
  assert.match(out, /Order: buy 0\.027 at 409\.61, post-only: resting, order \d+/);
  assert.match(out, /Cancel: done/);
  for (const { kind } of REFUSED) assert.match(out, new RegExp(`  ${kind}: action_not_allowed, 0 signatures, 0 requests to the venue`));
  assert.match(out, /Proof complete\./);
  assert.deepEqual(hl.resting(client.address), []);
  const sent = hl.exchanged().map((s) => (s.body.action as { type: string }).type);
  assert.deepEqual(sent, ["approveAgent", "updateLeverage", "order", "cancelByCloid"], "only the order, its leverage and the cancel reached the venue");
  assert.ok(hl.exchanged().slice(1).every((s) => (s.body.expiresAfter as number) > 0 && s.body.vaultAddress === null));
});

test("without USDC in the stock dex the runner uses BTC, and an unapproved key gets the approval step and nothing else", async () => {
  const funded = await setup();
  const proof = await funded.run();
  assert.equal(proof.ok, true);
  assert.match(proof.lines.join("\n"), /holds no USDC in the xyz dex.*Using BTC\.\n[^]*Market BTC/);

  const fresh = await setup({ approve: false });
  const refused = await fresh.run();
  assert.equal(refused.ok, false);
  assert.match(refused.lines.join("\n"), new RegExp(`not approved for the account yet\\.\\nApprove it: open https://app\\.hyperliquid-testnet\\.xyz/API .*enter ${fresh.key.address} as the API wallet address`));
  assert.deepEqual(fresh.hl.exchanged(), []);
});

test("the probe has the key sign transfers itself: the stand-in, like the SDK's agent example, applies them to the key's own empty account", async () => {
  const { hl, client, run } = await setup();
  const before = hl.balance(client.address);
  const proof = await run("BTC", true);
  const out = proof.lines.join("\n");
  assert.equal(proof.ok, true, out);
  for (const type of ["withdraw3", "usdSend", "usdClassTransfer"]) assert.match(out, new RegExp(`  ${type}: \\{"status":"err","response":"User or API Wallet 0x[0-9a-fA-F]{40} does not exist\\."\\}`));
  assert.match(out, /The account's ledger since: nothing moved/);
  assert.equal(hl.balance(client.address), before);
});

test("the runner talks to the testnet only, and makes its key readable by its owner alone", () => {
  assert.equal(TESTNET, "https://api.hyperliquid-testnet.xyz");
  const dir = mkdtempSync(join(tmpdir(), "sa-trading-key-"));
  try {
    const path = join(dir, "keys", "agent.key");
    const made = keyAt(path);
    assert.equal(made.made, true);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const again = keyAt(path);
    assert.deepEqual([again.made, again.key.address], [false, made.key.address]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
