import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { bytesToHex, keccak256, zeroAddress, zeroHash, type Address, type Hash, type Hex } from "viem";
import { verifyBoard } from "../ops/verify-board.ts";
import { zeniJob, zeniTerms } from "../src/board/contract.ts";
import { board, codeHash } from "../src/board/chain.ts";
import { CHAIN_ID, IDENTITY_REGISTRY, USDG } from "../src/chain.ts";
import { evidenceHashOf, parseQuote, type EvidenceDocument } from "../src/evidence.ts";
import { bindingOf } from "../src/registry.ts";
import { tdxEvidence } from "./fixtures/tdx.ts";
import { tdxAttest } from "./record-world.ts";

const digest = (s: string) => keccak256(Buffer.from(s));
const wallet = `0x${"11".repeat(20)}` as Address;
const poster = `0x${"22".repeat(20)}` as Address;
const registry = `0x${"33".repeat(20)}` as Address;
const binding = bindingOf(CHAIN_ID, IDENTITY_REGISTRY, 14n, wallet);
const evidence = tdxEvidence({ chainId: CHAIN_ID, identityRegistry: IDENTITY_REGISTRY, agentId: 14n, agentWallet: wallet, binding });
const measurement: Hash = JSON.parse(evidence).composeHash;
const evidenceHash = evidenceHashOf(evidence);
const source = "Raw data\n";
const text = "Report with non-ASCII text. 例\n";
const inputs = { measurement, registry, evidence, source };
const statement = {
  job: 17, format: "shipped-agents/board/v1", chainId: CHAIN_ID, board, poster, houseFunded: false, agentId: 14, wallet,
  measurement, evidenceHash, paramsHash: digest("job"), deadline: 1800000000, rewardMicro: 1000000,
  bondMicro: 50000, feeMicro: 50000, totalMicro: 1050000, sourceHash: digest(source), reportHash: digest(text),
  model: "example", costNanos: 100,
};
const reviewHash = digest(JSON.stringify(statement));
const proof = tdxAttest(reviewHash);
const file = { text, statement, proof, reviewHash };
const raw = JSON.stringify(file, null, 2);
const runtime = ["tdx", measurement, evidenceHash, binding, 101n] as const;
const row = [poster, wallet, 1000000n, 50000n, 100n, 1800000000n, 102n, 255, 2, statement.paramsHash, statement.reportHash, USDG] as const;
const state = { canAccept: true, houseFunded: false, blockNumber: 23n, boardCode: codeHash, owner: wallet, registered: wallet, identityRegistry: IDENTITY_REGISTRY, binding, runtime, row } as const;
const read = async (address: Address, agent: bigint, job: bigint) => {
  assert.deepEqual([address, agent, job], [registry, 14n, 17n]);
  return state;
};
const verify = async () => ({ ok: true, status: "UpToDate", advisories: [] });

test("verify the signed statement in file order, both quotes and the exact delivered report", async () => {
  const checked: Hex[] = [];
  const result = await verifyBoard(raw, inputs, {
    read, verify: async q => { checked.push(q); return verify(); },
  });
  assert.deepEqual(checked, [JSON.parse(evidence).quote, proof.quote]);
  assert.ok(result.unresolved.includes("app_pinned"));
  assert.deepEqual(result, { encryptedInputs: true, houseFundedAtReview: false, houseFundedNow: false, unresolved: result.unresolved, verified: false, quoteAndJobMatch: true, job: 17, block: "23", status: "delivered", reportHash: statement.reportHash, reviewHash, sourceChecked: true });
});

test("distinguish payment from delivery and disclose an unchecked source", async () => {
  const paid = { ...state, row: [poster, wallet, 1000000n, 0n, 100n, 1800000000n, 102n, 255, 3, statement.paramsHash, statement.reportHash, USDG] } as const;
  const result = await verifyBoard(raw, { ...inputs, source: undefined }, {
    read: async () => paid, verify,
  });
  assert.equal(result.status, "paid");
  assert.equal(result.sourceChecked, false);
});

test("reject text, source, field order, quote purpose, pins and evidence changes before chain reads", async () => {
  let count = 0;
  const offline = { read: async () => { count++; return state; }, verify };
  for (const change of [{ measurement: "" }, { measurement: digest("other") }, { source: source.trim() }, { registry: zeroAddress }, { evidence: evidence + " " }]) {
    await assert.rejects(verifyBoard(raw, { ...inputs, ...change }, offline));
  }
  for (const change of [
    { text: text.trim() }, { reviewHash: digest("other") }, { statement: Object.fromEntries(Object.entries(statement).reverse()) },
    { statement: { ...statement, model: "other" } }, { proof: { ...proof, type: "dev" } }, { proof: tdxAttest(reviewHash, "binding") },
    { proof: { ...proof, attestation: tdxAttest(digest("other")).attestation } },
  ]) await assert.rejects(verifyBoard(JSON.stringify({ ...file, ...change }), inputs, offline));
  assert.equal(count, 0);
});

test("even a matching hash cannot excuse conflicting pilot terms", async () => {
  const changed = { ...statement, totalMicro: statement.rewardMicro };
  const altered = digest(JSON.stringify(changed));
  const other = { text, statement: changed, reviewHash: altered, proof: tdxAttest(altered) };
  await assert.rejects(verifyBoard(JSON.stringify(other), inputs, { read, verify }), /pilot terms/);
});

test("reject mismatched registries, owner, wallet, runtime and board code", async () => {
  for (const change of [{ owner: poster }, { registered: poster }, { boardCode: zeroHash }, { identityRegistry: poster }, { binding: zeroHash },
    { runtime: ["tdx", measurement, zeroHash, binding, 101n] as const }, { runtime: ["dev", measurement, evidenceHash, binding, 101n] as const }]) {
    await assert.rejects(verifyBoard(raw, inputs, { read: async () => ({ ...state, ...change }), verify }), /registry|wallet|runtime/);
  }
});

test("reject mismatched on-chain work, payout conditions and unconfirmed deliveries", async () => {
  for (const [index, value] of [[0, wallet], [1, poster], [2, 1n], [3, 0n], [5, 0n], [7, 0], [8, 1], [8, 4], [9, zeroHash], [10, zeroHash], [11, wallet]] as const) {
    const changed = Object.assign([...row] as [...typeof row], { [index]: value });
    await assert.rejects(verifyBoard(raw, inputs, {
      read: async () => ({ ...state, row: changed }), verify,
    }), /job|delivery|bond/);
  }
});

test("both hardware quotes must pass", async () => {
  for (const rejected of [JSON.parse(evidence).quote, proof.quote]) {
    await assert.rejects(verifyBoard(raw, inputs, {
      read, verify: async quote => ({ ...await verify(), ok: quote !== rejected }),
    }), /Hardware quote/);
  }
});

test("CLI refuses missing independent pins and conceals file names", () => {
  const cli = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "ops/verify-board.ts", "private-file-name"], { encoding: "utf8" });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /--measurement/);
  assert.doesNotMatch(cli.stderr + cli.stdout, /private-file-name/);
});


test("independently check the open job before a bond without treating it as delivered", async () => {
  const open = { ...state, row: [poster, zeroAddress, 1000000n, 0n, 100n, 1800000000n, 0n, 255, 0, statement.paramsHash, zeroHash, USDG] } as const;
  const draft = { ...inputs, draft: true };
  const result = await verifyBoard(raw, draft, { read: async () => open, verify });
  assert.equal(result.status, "draft");
  assert.equal(result.quoteAndJobMatch, true);
  assert.equal(result.verified, false);
  await assert.rejects(verifyBoard(raw, draft, { read: async () => ({ ...open, canAccept: false }), verify }), /no longer open/);
  await assert.rejects(verifyBoard(raw, draft, { read, verify }), /no longer open/);
  await assert.rejects(verifyBoard(raw, inputs, { read: async () => open, verify }), /delivery/);
});

test("approved hardware pins allow the expected encrypted inputs and reject a different app", async () => {
  const doc = JSON.parse(evidence) as EvidenceDocument;
  const quote = parseQuote(doc.quote!);
  const kms = doc.eventLog.find(e => e.event === "key-provider")!;
  const provider = JSON.parse(Buffer.from(kms.event_payload, "hex").toString("utf8"));
  const pins = {
    appIds: [doc.appId], kmsIds: ["0x" + provider.id], osImages: [doc.osImageHash],
    boot: [{ mrtd: bytesToHex(quote.mrTd), rtmr0: bytesToHex(quote.rtmrs[0]!), rtmr1: bytesToHex(quote.rtmrs[1]!), rtmr2: bytesToHex(quote.rtmrs[2]!) }],
  };
  const result = await verifyBoard(raw, { ...inputs, pins }, { read, verify });
  assert.equal(result.verified, true);
  assert.equal(result.encryptedInputs, true);
  assert.deepEqual(result.unresolved, []);
  await assert.rejects(verifyBoard(raw, { ...inputs, pins: { ...pins, appIds: [poster] } }, { read, verify }));
});

test("the ZENI statement binds the approved base-unit amounts, token, Reader and poster", async () => {
  const { agentId, wallet, poster, token, paramsHash, deadline, created, reward, bond, id } = zeniJob;
  const binding = bindingOf(CHAIN_ID, IDENTITY_REGISTRY, BigInt(agentId), wallet);
  const evidence = tdxEvidence({ chainId: CHAIN_ID, identityRegistry: IDENTITY_REGISTRY, agentId: BigInt(agentId), agentWallet: wallet, binding });
  const evidenceHash = evidenceHashOf(evidence);
  const s = {
    ...zeniTerms, chainId: CHAIN_ID, board, job: id, poster, houseFunded: false, agentId, wallet, measurement, evidenceHash, paramsHash,
    deadline, sourceHash: digest(source), reportHash: digest(text), model: "example", costNanos: 100,
  };
  const make = (change = {}) => {
    const statement = { ...s, ...change };
    const reviewHash = digest(JSON.stringify(statement));
    return JSON.stringify({ text, statement, reviewHash, proof: tdxAttest(reviewHash) });
  };
  const job = (asset: Address = token, locked = bond) => ({
    ...state, owner: wallet, registered: wallet, binding, runtime: ["tdx", measurement, evidenceHash, binding, 101n],
    row: [poster, wallet, reward, locked, BigInt(created), BigInt(deadline), BigInt(created + 10), 255, 2, paramsHash, s.reportHash, asset],
  } as const);
  const check = (change = {}, at = job()) => verifyBoard(make(change), { ...inputs, evidence }, { read: async () => at, verify });
  assert.equal((await check()).status, "delivered");
  for (const change of [
    { rewardUnits: Number(reward) }, { bondUnits: "20" }, { totalUnits: "420" }, { feeUnits: "0" }, { decimals: 6 },
    { job: id + 1 }, { agentId: agentId + 1 }, { token: USDG }, { poster: wallet }, { bondMicro: 20 },
  ]) await assert.rejects(check(change), /Invalid board receipt/);
  await assert.rejects(check({}, job(USDG)), /job differs/);
  await assert.rejects(check({}, job(token, 20_000_000n)), /locked bond/);
});
