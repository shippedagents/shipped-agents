import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, zeroAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { checkJob, jobStateOf, jobTerms, silenceSplit, USDG, type ChainDeed } from "@shippedcalls/sdk";

// The rules of Shipped's jobs the desk relies on, as @shippedcalls/sdk keeps them.

const BPS = 10_000n;
const FEE_BPS = 100n;

/** Shipped's registry `_settle` at a default split: no reviewer fee, the worker's share rounded down, 1% of it to the treasury. */
function settleDefault(escrow: bigint, bps: number) {
  const share = (escrow * BigInt(bps)) / BPS;
  const fee = (share * FEE_BPS) / BPS;
  return { client: escrow - share, agent: share - fee, treasury: fee };
}

const usdg = (text: string) => BigInt(Math.round(Number(text) * 1e6));
const bondOf = (price: bigint) => (price * 1_000n) / BPS;

test("the silence split returns the whole price to the client and the bond, less only the fee and the split's rounding, to the agent", () => {
  for (const price of ["10", "7.777777", "2.27", "1.000001", "25", "3.333333", "0.5", "13.1", "24.999999", "0.000010"].map(usdg)) {
    const bond = bondOf(price);
    const bps = silenceSplit(price, bond);
    const paid = settleDefault(price + bond, bps);
    assert.ok(paid.client >= price, `the client gets at least ${price} back, not ${paid.client}`);
    assert.ok((price + bond) * BigInt(bps + 1) / BPS > bond || bps === 10_000, `${bps} + 1 would pay the agent more than its ${bond} bond`);
    const share = paid.agent + paid.treasury;
    assert.ok(share <= bond, `the agent's share ${share} is at most its bond ${bond}`);
    assert.ok(bond - share < (price + bond) / BPS + 1n, `the rounding left out of the agent's bond is under 0.01% of the job (${bond - share})`);
    assert.equal(paid.treasury, (share * FEE_BPS) / BPS, "the only fee is the registry's, on the returned share");
  }
  assert.equal(silenceSplit(10_000_000n, 1_000_000n), 909);
  assert.deepEqual(settleDefault(11_000_000n, 909), { client: 10_000_100n, agent: 989_901n, treasury: 9_999n });
  assert.equal(silenceSplit(10_000_000n, 0n), 0, "no bond, nothing to return");
  assert.equal(silenceSplit(1n, 1n), 9_999);
});

const worker = privateKeyToAccount(generatePrivateKey()).address;
const client = privateKeyToAccount(generatePrivateKey()).address;
const reviewer = privateKeyToAccount(generatePrivateKey()).address;
const NOW = 1_800_000_000;
const input = { title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", client, amount: 10_000_000n, deadline: NOW + 86_400, reviewer, reviewWindow: 3_600, workerBond: 1_000_000n };

const deedOf = (terms: ReturnType<typeof jobTerms>, balance: bigint, status = 1): ChainDeed => ({ creator: worker, status, ruling: 0, remainderBps: 0, balance, terms });
const agreement = { amount: 10_000_000n, reviewers: [reviewer], worker, client, notAfter: NOW + 86_400, maxReviewerFee: 0n, minWorkerBond: 1_000_000n, bondAfterFunding: true, silenceReturnsBond: true };

test("a job whose bond follows the funding is fine to fund empty, and only up to the split that returns the agreed bond", () => {
  const terms = jobTerms({ ...input, bondAfterFunding: true, silenceReturnsBond: true }, { worker, now: NOW });
  assert.equal(terms.defaultRemainderBps, 909);
  assert.equal(jobTerms(input, { worker, now: NOW }).defaultRemainderBps, 0, "without silenceReturnsBond, silence refunds everything");
  assert.deepEqual(checkJob(deedOf(terms, 0n), agreement, { client, now: NOW }), []);
  const codes = (deed: ChainDeed, a: typeof agreement | Omit<typeof agreement, "bondAfterFunding" | "silenceReturnsBond"> = agreement) => checkJob(deed, a, { client, now: NOW }).map((p) => p.code);
  assert.deepEqual(codes(deedOf(terms, 10_000_000n)), ["already_funded"], "a job that holds its price is not funded again");
  assert.deepEqual(codes(deedOf({ ...terms, defaultRemainderBps: 910 }, 0n)), ["pays_on_silence"], "one basis point over the bond's share is refused");
  assert.match(checkJob(deedOf({ ...terms, defaultRemainderBps: 910 }, 0n), agreement, { client, now: NOW })[0]!.message, /more than its bond/);
  const { bondAfterFunding: _b, silenceReturnsBond: _s, ...plain } = agreement;
  assert.deepEqual(codes(deedOf(terms, 0n), plain).sort(), ["bond_missing", "pays_on_silence"], "an agreement without the options keeps the SDK's refusals");
  const bigger = jobTerms({ ...input, workerBond: 5_000_000n, bondAfterFunding: true, silenceReturnsBond: true }, { worker, now: NOW });
  assert.ok(codes(deedOf(bigger, 0n)).includes("pays_on_silence"), "a bigger bond in the tag cannot raise the split past the agreed bond's share");
  assert.ok(codes(deedOf(bigger, 0n)).includes("bond_not_agreed"), "a job whose bond follows the funding names exactly the agreed bond");
  const smaller = jobTerms({ ...input, workerBond: 500_000n, bondAfterFunding: true, silenceReturnsBond: true }, { worker, now: NOW });
  assert.ok(codes(deedOf(smaller, 0n)).includes("bond_not_agreed"), "and never a smaller one");
  assert.ok(codes(deedOf(terms, 0n), { ...agreement, minWorkerBond: undefined } as never).includes("bond_not_agreed"), "and an agreement has to name it");
  assert.deepEqual(codes(deedOf({ ...terms, refundTo: getAddress(reviewer) }, 0n)), ["refund_elsewhere"]);
  assert.deepEqual(codes(deedOf({ ...terms, asset: zeroAddress }, 0n)), ["wrong_asset"]);
  assert.equal(terms.asset, USDG);
});

test("a job that holds the client's price and not the bond reads awaiting_bond", () => {
  const terms = jobTerms({ ...input, bondAfterFunding: true, silenceReturnsBond: true }, { worker, now: NOW });
  const refundableAt = NOW + 86_400 + 3_600;
  assert.equal(jobStateOf(deedOf(terms, 0n), refundableAt, NOW), "awaiting_funds");
  assert.equal(jobStateOf(deedOf(terms, 9_999_999n), refundableAt, NOW), "awaiting_funds");
  assert.equal(jobStateOf(deedOf(terms, 10_000_000n), refundableAt, NOW), "awaiting_bond");
  assert.equal(jobStateOf(deedOf(terms, 11_000_000n), refundableAt, NOW), "in_progress");
  assert.equal(jobStateOf(deedOf(terms, 10_000_000n), refundableAt, refundableAt + 1), "refundable");
  assert.equal(jobStateOf({ ...deedOf(terms, 11_000_000n, 4), remainderBps: 909 }, refundableAt, refundableAt + 1), "partly_paid");
});
