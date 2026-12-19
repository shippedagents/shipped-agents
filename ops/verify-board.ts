import { readBoardFile } from "../src/board/file.ts";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { RPC_URLS } from "@shippedcalls/sdk";
import { createPublicClient, fallback, getAddress, hexToBytes, http, isAddressEqual, keccak256, stringToBytes, zeroAddress, zeroHash, type Address, type Hash, type Hex } from "viem";
import { z } from "zod";
import { zeniJob, zeniTerms } from "../src/board/contract.ts";
import { abi, board, codeHash } from "../src/board/chain.ts";
import { CHAIN_ID, IDENTITY_REGISTRY, USDG } from "../src/chain.ts";
import { checkEvidence, decodeAttestation, parseQuote, reportDataOf, verifyQuote } from "../src/evidence.ts";
import { bindingOf, engagementRegistryAbi, identityAbi } from "../src/registry.ts";

const positive = z.int().positive();
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform(v => getAddress(v)).refine(v => v !== zeroAddress);
const hash = z.string().regex(/^0x[0-9a-f]{64}$/).refine(v => v !== zeroHash).transform(v => v as Hash);
const hex = z.string().regex(/^0x(?:[0-9a-fA-F]{2})+$/).transform(v => v as Hex);
const releasePins = z.strictObject({
  appIds: z.array(address).nonempty(), kmsIds: z.array(hex).nonempty(), osImages: z.array(hash).nonempty(),
  boot: z.array(z.strictObject({ mrtd: hex, rtmr0: hex, rtmr1: hex, rtmr2: hex })).nonempty(),
});
const common = {
  chainId: z.literal(CHAIN_ID), board: address,
  job: positive, poster: address, houseFunded: z.boolean(), agentId: positive, wallet: address, measurement: hash, evidenceHash: hash,
  paramsHash: hash, deadline: positive, sourceHash: hash, reportHash: hash, model: z.string().min(1).max(256), costNanos: positive,
};
const receipt = z.strictObject({
  text: z.string().refine(v => v.isWellFormed() && v.trim().length > 0),
  proof: z.strictObject({ type: z.literal("tdx"), quote: hex, attestation: hex }),
  reviewHash: hash,
  statement: z.discriminatedUnion("format", [
    z.strictObject({
      ...common, format: z.literal("shipped-agents/board/v1"),
      rewardMicro: positive, bondMicro: positive, feeMicro: positive, totalMicro: positive,
    }),
    z.strictObject({
      ...common, format: z.literal(zeniTerms.format),
      token: z.literal(zeniJob.token), decimals: z.literal(zeniJob.decimals),
      job: z.literal(zeniJob.id), agentId: z.literal(zeniJob.agentId), wallet: z.literal(zeniJob.wallet), poster: z.literal(zeniJob.poster),
      paramsHash: z.literal(zeniJob.paramsHash), deadline: z.literal(zeniJob.deadline),
      rewardUnits: z.literal(zeniTerms.rewardUnits), bondUnits: z.literal(zeniTerms.bondUnits),
      feeUnits: z.literal(zeniTerms.feeUnits), totalUnits: z.literal(zeniTerms.totalUnits),
    }),
  ]),
});
const digest = (text: string) => keccak256(stringToBytes(text));

class Refused extends Error {}

function requireCheck(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new Refused(detail);
}

async function snapshot(registry: Address, agentId: bigint, job: bigint) {
  const reads = createPublicClient({ transport: fallback(RPC_URLS.map(url => http(url, { timeout: 10_000, retryCount: 0 }))) });
  const [chainId, blockNumber] = await Promise.all([reads.getChainId(), reads.getBlockNumber()]);
  requireCheck(chainId === CHAIN_ID, "Unexpected chain.");
  const identity = { address: IDENTITY_REGISTRY, abi: identityAbi, blockNumber, args: [agentId] } as const;
  const engagement = { address: registry, abi: engagementRegistryAbi, blockNumber } as const;
  const [code, owner, registered, identityRegistry, runtime, binding, row] = await Promise.all([
    reads.getCode({ address: board, blockNumber }),
    reads.readContract({ ...identity, functionName: "ownerOf" }),
    reads.readContract({ ...identity, functionName: "getAgentWallet" }),
    reads.readContract({ ...engagement, functionName: "getIdentityRegistry" }),
    reads.readContract({ ...engagement, functionName: "runtimeOf", args: [agentId] }),
    reads.readContract({ ...engagement, functionName: "bindingOf", args: [agentId] }),
    reads.readContract({ address: board, abi, blockNumber, functionName: "jobOf", args: [job] }),
  ]);
  const bound = { address: board, abi, blockNumber } as const;
  const [houseFunded, paused, bondBps, feeBps, block] = await Promise.all([
    reads.readContract({ ...bound, functionName: "houseFunded", args: [row[0]] }),
    reads.readContract({ ...bound, functionName: "paused" }),
    reads.readContract({ ...bound, functionName: "bondBps" }),
    reads.readContract({ ...bound, functionName: "feeBps" }),
    reads.getBlock({ blockNumber }),
  ]);
  const time = Math.floor(Date.now() / 1000);
  const canAccept = !paused && bondBps === 500n && feeBps === 500n
    && Math.abs(Number(block.timestamp) - time) <= 120 && row[5] > BigInt(time + 1800);
  return { blockNumber, houseFunded, canAccept, boardCode: code && keccak256(code), owner, registered, identityRegistry, binding, runtime, row };
}

interface Inputs {
  measurement: string;
  registry: string;
  evidence: string;
  source?: string;
  draft?: boolean;
  pins?: unknown;
}

export async function verifyBoard(raw: string, inputs: Inputs, { read = snapshot, verify = verifyQuote } = {}) {
  const pin = hash.safeParse(inputs.measurement);
  const registry = address.safeParse(inputs.registry);
  requireCheck(pin.success && registry.success, "Supply the trusted measurement and registry address independently.");
  const file = JSON.parse(raw);
  const parsed = receipt.safeParse(file);
  requireCheck(parsed.success, "Invalid board receipt.");
  const { text, statement: s, proof, reviewHash } = parsed.data;
  // The verifier must retain the producer's field order, before schema parsing or address normalization.
  requireCheck(digest(JSON.stringify(file.statement)) === reviewHash, "Review hash mismatch.");
  requireCheck(digest(text) === s.reportHash, "Report text mismatch.");
  requireCheck(inputs.source === undefined || digest(inputs.source) === s.sourceHash, "Source mismatch.");
  requireCheck(s.measurement === pin.data && s.board === board, "Wrong release or board.");
  if (s.format === "shipped-agents/board/v1") {
    requireCheck(s.job !== zeniJob.id && s.poster !== s.wallet && s.bondMicro === s.feeMicro && s.rewardMicro === 20 * s.bondMicro &&
      s.totalMicro === s.rewardMicro + s.feeMicro, "Inconsistent pilot terms.");
  }
  const terms = s.format === zeniTerms.format ? zeniJob : { token: USDG, reward: BigInt(s.rewardMicro), bond: BigInt(s.bondMicro) };

  const agentId = BigInt(s.agentId);
  const binding = bindingOf(CHAIN_ID, IDENTITY_REGISTRY, agentId, s.wallet);
  const trusted = inputs.pins === undefined ? {} : releasePins.parse(inputs.pins);
  const { doc, checks, open } = checkEvidence(inputs.evidence, {
    chainId: CHAIN_ID, identityRegistry: IDENTITY_REGISTRY, agentId, agentWallet: s.wallet, binding,
    measurement: pin.data, evidenceHash: s.evidenceHash, pins: { ...trusted, composeHashes: [pin.data] },
  });
  requireCheck(doc?.quote && doc.attestation && checks.every(c => c.ok), "Runtime evidence failed verification.");
  const attested = decodeAttestation(hexToBytes(proof.attestation));
  const runtime = decodeAttestation(hexToBytes(doc.attestation));
  const expected = reportDataOf(reviewHash, "deliverable");
  const quote = parseQuote(proof.quote);
  requireCheck(isDeepStrictEqual(attested.quote, hexToBytes(proof.quote)) && isDeepStrictEqual(attested.reportData, expected) &&
    isDeepStrictEqual(quote.reportData, expected), "The quote does not attest this review.");
  requireCheck(isDeepStrictEqual(quote, { ...parseQuote(doc.quote), reportData: expected }) &&
    isDeepStrictEqual(attested.eventLog, runtime.eventLog) && attested.config === runtime.config,
    "The report came from a different runtime.");

  const chain = await read(registry.data, agentId, BigInt(s.job));
  requireCheck(chain.boardCode === codeHash && isAddressEqual(chain.identityRegistry, IDENTITY_REGISTRY), "Board code or registry mismatch.");
  requireCheck(isAddressEqual(chain.owner, s.wallet) && isAddressEqual(chain.registered, s.wallet) && chain.binding === binding,
    "The registered agent wallet or owner differs.");
  const [type, measurement, evidenceHash, recordedBinding, setAt] = chain.runtime;
  requireCheck(type === "tdx" && measurement === pin.data && evidenceHash === s.evidenceHash && recordedBinding === binding && setAt > 0n,
    "The runtime evidence differs from the registry.");
  const [poster, worker, reward, locked, , deadline, , kind, status, params, delivered, token] = chain.row;
  requireCheck(isAddressEqual(poster, s.poster) && isAddressEqual(token, terms.token) &&
    kind === 255 && reward === terms.reward && deadline === BigInt(s.deadline) && params === s.paramsHash,
    "The job differs from the statement.");
  if (inputs.draft) {
    requireCheck(chain.canAccept && chain.houseFunded === s.houseFunded && status === 0 && worker === zeroAddress && locked === 0n && delivered === zeroHash,
      "This job is no longer open for the draft.");
  } else {
    requireCheck(isAddressEqual(worker, s.wallet) && delivered === s.reportHash && (status === 2 || status === 3),
      "No matching delivery or payment on the board.");
    requireCheck(status !== 2 || locked === terms.bond, "The locked bond differs.");
  }

  const verdicts = await Promise.all([verify(doc.quote), verify(proof.quote)]);
  requireCheck(verdicts.every(v => v.ok === true), "Hardware quote verification failed.");
  // settings_measured already refused any unmeasured input outside the allowed secret settings.
  const unresolved = open.filter(c => c.name !== "envs").map(c => c.name);
  return {
    verified: unresolved.length === 0, quoteAndJobMatch: true, unresolved, encryptedInputs: open.some(c => c.name === "envs"),
    houseFundedAtReview: s.houseFunded, houseFundedNow: chain.houseFunded,
    job: s.job, block: String(chain.blockNumber), status: inputs.draft ? "draft" : status === 2 ? "delivered" : "paid",
    reportHash: s.reportHash, reviewHash, sourceChecked: inputs.source !== undefined,
  };
}

const read = (path: string) => readBoardFile(path, 4 * 1024 * 1024);

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { draft: { type: "boolean" }, pins: { type: "string" }, measurement: { type: "string" }, registry: { type: "string" }, evidence: { type: "string" }, source: { type: "string" } },
    });
    const { draft, pins, measurement, registry, evidence, source } = values;
    requireCheck(positionals.length === 1 && positionals[0] && measurement && registry && evidence,
      "Usage: node ops/verify-board.ts FILE --measurement HASH --registry ADDRESS --evidence FILE [--source FILE] [--pins FILE] [--draft]");
    const result = await verifyBoard(read(positionals[0]), { measurement, registry, evidence: read(evidence), source: source && read(source), draft, pins: pins && JSON.parse(read(pins)) });
    console.log(JSON.stringify(result));
    if (!result.verified) process.exitCode = 2;
  } catch (error) {
    console.error(error instanceof Refused ? error.message : "Verification failed. Check the input files, chain access and quote collateral.");
    process.exitCode = 1;
  }
}
