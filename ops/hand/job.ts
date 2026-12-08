// What the scripts that deliver a commissioned run by hand share: Shipped's live job registry on Robinhood Chain, worked without
// a desk. Each script prints the exact transaction it would send and, on a dry run, signs nothing. Each takes its key
// from a file whose path and contents are never printed, and acts on a live chain only when --chain names its id; a
// fork (anvil) needs no flag. The job's facts are kept in job.json in the panel's folder, beside its report.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bondNumberOf, deedsAbi, readJobTag, type ChainDeed } from "@shippedcalls/sdk";
import { createPublicClient, createWalletClient, decodeFunctionData, defineChain, encodeFunctionData, erc20Abi, formatUnits, getAddress, http, parseAbi, type Abi, type Address, type Hash, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { DEEDS, USDG } from "../../src/chain.ts";

export const CHAIN_ID = 4663;
/** The registry's calls the scripts make or read, beside the SDK's own: the ruling a job cannot be judged by is not in it. */
export const registryAbi = [...deedsAbi, ...parseAbi(["function ruleInvalid(uint256 deedId, string reason)"])] as Abi;

/** A job opened by hand, as job.json keeps it. Amounts are USDG units. */
export interface HandJob {
  jobId: string;
  client: Address;
  reviewer: Address;
  worker: Address;
  price: string;
  bond: string;
  deadline: number;
  reviewWindow: number;
  opened: { tx: Hash; block: string };
}

export const usdg = (units: bigint | string) => `${formatUnits(BigInt(units), 6)} USDG`;
const CET = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Copenhagen", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
/** A time as the owner reads it: Central European, CET or CEST as the date has it. */
export const day = (unix: number) => CET.format(new Date(unix * 1000)).replace("GMT+1", "CET").replace("GMT+2", "CEST");
export const jobUrl = (id: string | bigint) => `https://app.shipped.bond/bonds/${bondNumberOf(BigInt(id), CHAIN_ID)}`;

/** The chain behind `rpc`: a fork as anvil serves one, or a live chain, which is used only when `chain` names its id. */
export async function connect(rpc: string, chain: string | undefined): Promise<{ reads: PublicClient; fork: boolean }> {
  const reads = createPublicClient({ cacheTime: 0, transport: http(rpc, { timeout: 60_000 }) }) as PublicClient;
  const id = await reads.getChainId();
  const version = String(await reads.request({ method: "web3_clientVersion" } as never).catch(() => ""));
  const fork = /anvil/i.test(version);
  if (id !== CHAIN_ID) throw new Error(`The RPC serves chain ${id}; Shipped's job registry is on Robinhood Chain, ${CHAIN_ID}.`);
  if (!fork && chain === undefined) throw new Error(`The RPC serves the live chain ${id}, not a fork. Run again with --chain ${id} to act on it.`);
  if (!fork && Number(chain) !== id) throw new Error(`--chain ${chain} is not the chain the RPC serves (${id}).`);
  return { reads, fork };
}

/** The key in `path`. Neither the path nor the key appears in anything printed or thrown. */
export function keyFrom(path: string | undefined): PrivateKeyAccount {
  if (!path) throw new Error("--key is required: the path of the file that holds the wallet's private key.");
  let text: string;
  try {
    text = readFileSync(path, "utf8").trim();
  } catch {
    throw new Error("The key file given with --key cannot be read.");
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(text)) throw new Error("The key file given with --key does not hold a private key (0x and 64 hex digits).");
  return privateKeyToAccount(text as Hex);
}

export const jobFile = (dir: string) => join(dir, "job.json");
export const readJob = (dir: string): HandJob => {
  try {
    return JSON.parse(readFileSync(jobFile(dir), "utf8")) as HandJob;
  } catch {
    throw new Error(`No job.json in ${dir}: open the job first (ops/hand/open.ts).`);
  }
};

export async function deedOf(reads: PublicClient, id: string | bigint) {
  const deed = (await reads.readContract({ address: DEEDS, abi: deedsAbi, functionName: "getDeed", args: [BigInt(id)] })) as unknown as ChainDeed;
  const timeline = (await reads.readContract({ address: DEEDS, abi: deedsAbi, functionName: "timeline", args: [BigInt(id)] })) as readonly bigint[];
  return { deed, tag: readJobTag(deed.terms.milestone), refundableAt: Number(timeline[3]) };
}

/** One transaction, as it is printed before it is sent and sent exactly as printed. */
export interface Planned {
  what: string;
  from: Address;
  to: Address;
  data: Hex;
}

const NAMES: Record<string, string> = { [DEEDS.toLowerCase()]: "Shipped's job registry", [USDG.toLowerCase()]: "USDG" };
const json = (value: unknown) => JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));

export const planned = (what: string, from: Address, to: Address, abi: Abi, functionName: string, args: readonly unknown[]): Planned => ({ what, from, to, data: encodeFunctionData({ abi, functionName, args } as never) });
export const onRegistry = (what: string, from: Address, functionName: string, args: readonly unknown[]) => planned(what, from, DEEDS, registryAbi, functionName, args);
export const onUsdg = (what: string, from: Address, functionName: "approve" | "transfer", args: readonly unknown[]) => planned(what, from, USDG, erc20Abi as Abi, functionName, args);

/** A transaction as the owner reads it: who sends it, to which contract, the call and its arguments, and the bytes sent. */
export function describe(p: Planned): string {
  const abi = p.to.toLowerCase() === USDG.toLowerCase() ? (erc20Abi as Abi) : registryAbi;
  const call = decodeFunctionData({ abi, data: p.data });
  return [`${p.what}:`, `  from ${p.from}`, `  to   ${p.to} (${NAMES[p.to.toLowerCase()] ?? "contract"})`, `  call ${call.functionName}(${(call.args ?? []).map(json).join(", ")})`, `  data ${p.data}`].join("\n");
}

/**
 * Prints each transaction, then on a dry run checks the first against the chain without signing, and otherwise sends
 * each in turn after checking it the same way, stopping at the first that would fail. Returns the receipts' hashes.
 */
export async function carry(plans: readonly Planned[], { reads, account, rpc, dryRun, say = (line: string) => console.log(line) }: { reads: PublicClient; account: PrivateKeyAccount; rpc: string; dryRun: boolean; say?: (line: string) => void }): Promise<{ hash: Hash; block: bigint; logs: readonly { address: Address; topics: readonly Hex[] }[] }[]> {
  for (const p of plans) say(describe(p));
  if (dryRun) {
    await reads.call({ account: plans[0]!.from, to: plans[0]!.to, data: plans[0]!.data }).catch((error: Error) => {
      throw new Error(`The chain would refuse ${plans[0]!.what.toLowerCase()} now: ${error.message.split("\n")[0]}`);
    });
    say(`\nDry run: nothing was signed and nothing was sent.${plans.length > 1 ? ` The chain accepts the first transaction as it stands; the ${plans.length === 2 ? "second follows" : "others follow"} from it.` : " The chain accepts it as it stands."}`);
    return [];
  }
  const chain = defineChain({ id: CHAIN_ID, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const writes = createWalletClient({ account, chain, transport: http(rpc, { timeout: 60_000 }) });
  const done = [];
  for (const p of plans) {
    if (getAddress(p.from) !== account.address) throw new Error(`${p.what} is sent from ${p.from}, and the key given is ${account.address}'s.`);
    await reads.call({ account: p.from, to: p.to, data: p.data }).catch((error: Error) => {
      throw new Error(`The chain would refuse ${p.what.toLowerCase()}, so it was not sent: ${error.message.split("\n")[0]}`);
    });
    const hash = await writes.sendTransaction({ to: p.to, data: p.data });
    const receipt = await reads.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (receipt.status !== "success") throw new Error(`${p.what} failed on chain: ${hash}.`);
    say(`Sent: ${hash}`);
    done.push({ hash, block: receipt.blockNumber, logs: receipt.logs });
  }
  return done;
}
