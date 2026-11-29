import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bytesToHex, concat, createWalletClient, encodeAbiParameters, encodeEventTopics, hexToBytes, http, parseAbi, type Address, type Hash, type Hex, type PrivateKeyAccount } from "viem";
import { chainOf } from "../src/chain.ts";
import { parseQuote, reportDataOf, type EvidenceDocument, type Pins, type Purpose } from "../src/evidence.ts";
import { metadataSetEvent, transferEvent } from "../src/indexer.ts";
import { freshNonce, providerTypedData, writeRegistry, sender } from "../src/registry.ts";
import type { World } from "./anvil.ts";
import { decode, encode } from "./simulator/attestation.ts";

// Two log emitters: the first logs calldata[0..128) as four topics, the second logs calldata[0..96) as three topics
// with the rest as data. Swapped into the mock Identity Registry's address for one call, they make it emit the events
// the real ERC-8004 registry emits; the mock's storage is untouched by a code swap.
const LOG4 = "0x60603560403560203560003560006000a400";
const LOG3 = "0x604035602035600035606036038060606000376000a300";

const mockAbi = parseAbi(["function transfer(uint256 agentId, address to)", "function setAgentWallet(uint256 agentId, address wallet)", "function register(address owner) returns (uint256)", "function count() view returns (uint256)"]);

export function identityEvents(w: World) {
  const chain = chainOf(31337, [w.url]);
  const writer = (account: PrivateKeyAccount) => createWalletClient({ account, chain, transport: http(w.url) });
  const mine = async (hash: Hex) => (await w.reads.waitForTransactionReceipt({ hash })).blockNumber;

  async function emit(code: string, data: Hex) {
    const original = await w.reads.getCode({ address: w.identity });
    await w.reads.request({ method: "anvil_setCode", params: [w.identity, code] } as never);
    try {
      return await mine(await writer(w.accounts.desk).sendTransaction({ to: w.identity, data }));
    } finally {
      await w.reads.request({ method: "anvil_setCode", params: [w.identity, original] } as never);
    }
  }

  const walletEvent = (agentId: bigint, wallet: Address | null) => {
    const topics = encodeEventTopics({ abi: [metadataSetEvent], eventName: "MetadataSet", args: { agentId, indexedMetadataKey: "agentWallet" } }) as Hex[];
    return emit(LOG3, concat([...topics, encodeAbiParameters([{ type: "string" }, { type: "bytes" }], ["agentWallet", wallet ?? "0x"])]));
  };

  return {
    /** setAgentWallet as ERC-8004 does it: the wallet changes and MetadataSet is emitted. */
    async setWallet(agentId: bigint, wallet: Address) {
      await mine(await writer(w.accounts.desk).writeContract({ address: w.identity, abi: mockAbi, functionName: "setAgentWallet", args: [agentId, wallet] }));
      return walletEvent(agentId, wallet);
    },
    /** A transfer as ERC-8004 does it: the owner changes, the wallet is cleared, Transfer and MetadataSet are emitted. */
    async transfer(agentId: bigint, from: Address, to: Address) {
      await mine(await writer(w.accounts.desk).writeContract({ address: w.identity, abi: mockAbi, functionName: "transfer", args: [agentId, to] }));
      const topics = encodeEventTopics({ abi: [transferEvent], eventName: "Transfer", args: { from, to, tokenId: agentId } }) as Hex[];
      await emit(LOG4, concat(topics));
      return walletEvent(agentId, null);
    },
    /** Only the event, for an agent the registry does not know. */
    transferEvent: (agentId: bigint, from: Address, to: Address) => emit(LOG4, concat(encodeEventTopics({ abi: [transferEvent], eventName: "Transfer", args: { from, to, tokenId: agentId } }) as Hex[])),
    walletEvent,
  };
}

/** Registers an agent owned by `owner` and names `provider` as its provider, signed by both. */
export async function addAgentWith(w: World, owner: PrivateKeyAccount, provider: PrivateKeyAccount) {
  const chain = chainOf(31337, [w.url]);
  const send = (account: PrivateKeyAccount) => sender(w.reads, createWalletClient({ account, chain, transport: http(w.url) }), account);
  await send(w.accounts.desk)({ address: w.identity, abi: mockAbi, functionName: "register", args: [owner.address] });
  const agentId = (await w.reads.readContract({ address: w.identity, abi: mockAbi, functionName: "count" })) as bigint;
  const nonce = freshNonce();
  const deadline = (await w.reads.getBlock()).timestamp + 3_600n;
  const signature = await provider.signTypedData(providerTypedData(31337, w.registry, { agentId, provider: provider.address, owner: owner.address, nonce, deadline }));
  await writeRegistry(send(owner), w.registry).setProvider(agentId, provider.address, nonce, deadline, signature);
  return agentId;
}

const tdxBase = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "dstack", "evidence-v1.json"), "utf8")) as { quote: Hex; attestation: Hex; composeHash: Hash; appId: Hex };

/**
 * The dstack simulator's recorded TDX quote with other report data written in, as `enclave.attest` would return it.
 * Every offline check holds; the quote's signature does not, so tests stub Intel's check.
 */
export function tdxAttest(data: Hash, purpose: Purpose = "deliverable") {
  const reportData = reportDataOf(data, purpose);
  const quote = hexToBytes(tdxBase.quote);
  quote.set(reportData, 48 + 520);
  const attestation = decode(hexToBytes(tdxBase.attestation)) as Map<string, Map<string, Map<string, number[]>>>;
  attestation.get("platform")!.get("data")!.set("quote", Array.from(quote));
  attestation.get("stack")!.get("data")!.set("report_data", Array.from(reportData));
  return { type: "tdx" as const, quote: bytesToHex(quote), attestation: bytesToHex(encode(attestation as never)) };
}

/** The compose hash and app id the simulator's recording measured. */
export const tdxRuntime = { composeHash: tdxBase.composeHash, appId: tdxBase.appId };

/** Pins that match the simulator's recorded evidence exactly, read from a served evidence document. */
export function pinsFor(served: string): Pins {
  const doc = JSON.parse(served) as EvidenceDocument;
  const quote = parseQuote(doc.quote!);
  const event = (name: string) => doc.eventLog.find((e) => e.imr === 3 && e.event === name)!.event_payload;
  const kms = JSON.parse(Buffer.from(event("key-provider"), "hex").toString("utf8")) as { id: string };
  return { composeHashes: [doc.composeHash], appIds: [doc.appId!], kmsIds: [`0x${kms.id}`], osImages: [doc.osImageHash! as Hash], boot: [{ mrtd: bytesToHex(quote.mrTd), rtmr0: bytesToHex(quote.rtmrs[0]!), rtmr1: bytesToHex(quote.rtmrs[1]!), rtmr2: bytesToHex(quote.rtmrs[2]!) }] };
}
