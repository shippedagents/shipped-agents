// What the scripts that deliver a commissioned run by hand share: Shipped's live job registry on Robinhood Chain, worked without
// a desk. Each script prints the exact transaction it would send and, on a dry run, signs nothing and reads no key.
// Each takes its key from a file only its owner can read, whose path and contents are never printed, and acts on a
// live chain only when --chain names its id; an anvil fork on this machine needs no flag. Before every signature the
// job on chain is checked against job.json, kept in the panel's folder beside its report.
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { bondNumberOf, checkJob, deedsAbi, readJobTag, type ChainDeed } from "@shippedcalls/sdk";
import { createPublicClient, decodeFunctionData, encodeFunctionData, erc20Abi, formatUnits, getAddress, http, isAddress, keccak256, parseAbi, type Abi, type Address, type Hash, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { DEEDS, USDG } from "../../src/chain.ts";

export const CHAIN_ID = 4663;
/** The registry's calls the scripts make or read, beside the SDK's own: the ruling a job cannot be judged by is not in it. */
export const registryAbi = [...deedsAbi, ...parseAbi(["function ruleInvalid(uint256 deedId, string reason)", "function feeBps() view returns (uint16)"])] as Abi;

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
  /** The job's number on the app, beside the registry's id in `jobId`. */
  appNumber?: number;
  /** Set while the opening is signed and not yet read back: its hash, and the signed bytes to send again. */
  pending?: { hash: Hash; raw: Hex };
}

export const usdg = (units: bigint | string) => `${formatUnits(BigInt(units), 6)} USDG`;
const CET = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Copenhagen", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
/** A time as the owner reads it: Central European, CET or CEST as the date has it. */
export const day = (unix: number) => CET.format(new Date(unix * 1000)).replace("GMT+1", "CET").replace("GMT+2", "CEST");
/** The job's number on the app, as its page shows it: on Robinhood Chain, the registry's id less one. */
export const appNumberOf = (id: string | bigint) => bondNumberOf(BigInt(id), CHAIN_ID);
export const jobUrl = (id: string | bigint) => `https://app.shippedagents.com/bonds/${appNumberOf(id)}`;
/** A job as every script names it: the number a person sees on its page first, then the registry's id. */
export const jobName = (id: string | bigint) => `Job No. ${String(appNumberOf(id)).padStart(6, "0")} on the app (registry id ${id})`;

const LOCAL = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
/** Whether an endpoint is a fork this machine runs: anvil by its own word, at this machine's own address. */
export const isFork = (rpc: string, version: string) => LOCAL.has(new URL(rpc).hostname) && /^anvil\//i.test(version);

/**
 * The chain behind `rpc`: an anvil fork on this machine, or anything else, which is used only when `chain` names its
 * id. An endpoint's word that it is anvil counts only from this machine's own address.
 */
export async function connect(rpc: string, chain: string | undefined): Promise<{ reads: PublicClient; fork: boolean }> {
  const reads = createPublicClient({ cacheTime: 0, transport: http(rpc, { timeout: 60_000 }) }) as PublicClient;
  const id = await reads.getChainId();
  const version = LOCAL.has(new URL(rpc).hostname) ? String(await reads.request({ method: "web3_clientVersion" } as never).catch(() => "")) : "";
  const fork = isFork(rpc, version);
  if (id !== CHAIN_ID) throw new Error(`The RPC serves chain ${id}; Shipped's job registry is on Robinhood Chain, ${CHAIN_ID}.`);
  if (!fork && chain === undefined) throw new Error(`The RPC serves the live chain ${id}, not a fork. Run again with --chain ${id} to act on it.`);
  if (!fork && Number(chain) !== id) throw new Error(`--chain ${chain} is not the chain the RPC serves (${id}).`);
  return { reads, fork };
}

/** The key in `path`, from a file only its owner can read. Neither the path nor the key appears in anything printed or thrown. */
export function keyFrom(path: string | undefined): PrivateKeyAccount {
  if (!path) throw new Error("--key is required: the path of the file that holds the wallet's private key.");
  let text: string;
  let mode: number;
  try {
    const fd = openSync(path, "r");
    try {
      mode = fstatSync(fd).mode;
      text = readFileSync(fd, "utf8").trim();
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error("The key file given with --key cannot be read.");
  }
  if (mode & 0o077) throw new Error("The key file given with --key can be read by others than its owner. Run chmod 600 on it, then run this again.");
  if (!/^0x[0-9a-fA-F]{64}$/.test(text)) throw new Error("The key file given with --key does not hold a private key (0x and 64 hex digits).");
  return privateKeyToAccount(text as Hex);
}

export const jobFile = (dir: string) => join(dir, "job.json");
export const readJob = (dir: string, { pending = false } = {}): HandJob => {
  let job: HandJob;
  try {
    job = JSON.parse(readFileSync(jobFile(dir), "utf8")) as HandJob;
  } catch {
    throw new Error(`No job.json in ${dir}: open the job first (ops/hand/open.ts).`);
  }
  if (job.pending && !pending) throw new Error(`The job's opening was signed and not yet read back: run ops/hand/open.ts again with the same options to finish it.`);
  return job;
};

/**
 * Who signs: on a dry run the address alone, from job.json or --address, and no key is read; otherwise the key in the
 * file --key names, which has to be that address.
 */
export function signerFor({ dryRun, key, address, job }: { dryRun: boolean; key?: string; address?: string; job?: Pick<HandJob, "worker"> }): { address: Address; account: PrivateKeyAccount | null } {
  const expected = job?.worker ?? (address && isAddress(address) ? getAddress(address) : null);
  if (dryRun) {
    if (!expected) throw new Error("A dry run reads no key: give our wallet's address with --address.");
    return { address: expected, account: null };
  }
  const account = keyFrom(key);
  if (expected && account.address !== expected) throw new Error(`The key given is ${account.address}'s, and the job's worker is ${expected}.`);
  return { address: account.address, account };
}

/** States a job passes through; the check before each signature leaves them to each step. */
const STATE = new Set(["not_open", "deadline_too_soon", "already_funded"]);

/** Every way the job on chain differs from job.json, by the SDK's own check of a job against its agreement. */
export function differences(deed: ChainDeed, job: HandJob): string[] {
  const agreed = { amount: BigInt(job.price), reviewers: [job.reviewer], worker: job.worker, client: job.client, bondAfterFunding: true, minWorkerBond: BigInt(job.bond), silenceReturnsBond: true };
  const off = checkJob(deed, agreed, { client: job.client, now: 0 }).filter((p) => !STATE.has(p.code)).map((p) => p.message);
  // The SDK holds a deadline only to a latest date; job.json names one date and one window, and the chain has to match both.
  if (Number(deed.terms.deadline) !== job.deadline) off.push(`The job is due ${day(Number(deed.terms.deadline))}, not ${day(job.deadline)}.`);
  if (Number(deed.terms.verifierGrace) !== job.reviewWindow) off.push(`The reviewer has ${Number(deed.terms.verifierGrace)} seconds to rule, not ${job.reviewWindow}.`);
  return off;
}

/** The job on chain, as long as it is the one job.json describes: ours, at its price and bond, its reviewer and client, in USDG. */
export async function ourJob(reads: PublicClient, job: HandJob, blockNumber?: bigint) {
  const got = await deedOf(reads, job.jobId, blockNumber);
  const off = differences(got.deed, job);
  if (off.length) throw new Error(`${jobName(job.jobId)} on chain is not the one job.json describes, so nothing was signed. ${off.join(" ")}`);
  return got;
}

export async function deedOf(reads: PublicClient, id: string | bigint, blockNumber?: bigint) {
  const at = blockNumber === undefined ? {} : { blockNumber };
  const deed = (await reads.readContract({ address: DEEDS, abi: deedsAbi, functionName: "getDeed", args: [BigInt(id)], ...at })) as unknown as ChainDeed;
  const timeline = (await reads.readContract({ address: DEEDS, abi: deedsAbi, functionName: "timeline", args: [BigInt(id)], ...at })) as readonly bigint[];
  return { deed, tag: readJobTag(deed.terms.milestone), refundableAt: Number(timeline[3]) };
}

/** One transaction, as it is printed before it is sent and sent exactly as printed. */
export interface Planned {
  what: string;
  from: Address;
  to: Address;
  data: Hex;
  /** The nonce to send it at, when it has to take one already given to another transaction. */
  nonce?: number;
}

const NAMES: Record<string, string> = { [DEEDS.toLowerCase()]: "Shipped's job registry", [USDG.toLowerCase()]: "USDG" };
const json = (value: unknown) => JSON.stringify(value, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));

export const planned = (what: string, from: Address, to: Address, abi: Abi, functionName: string, args: readonly unknown[]): Planned => ({ what, from, to, data: encodeFunctionData({ abi, functionName, args } as never) });
export const onRegistry = (what: string, from: Address, functionName: string, args: readonly unknown[]) => planned(what, from, DEEDS, registryAbi, functionName, args);
export const onUsdg = (what: string, from: Address, functionName: "approve" | "transfer", args: readonly unknown[]) => planned(what, from, USDG, erc20Abi as Abi, functionName, args);

/** A transaction as the owner reads it: who sends it, to which contract, the call and its arguments, and the bytes sent. */
export function describe(p: Planned): string {
  const nonce = p.nonce === undefined ? [] : [`  nonce ${p.nonce}`];
  if (p.data === "0x") return [`${p.what}:`, `  from ${p.from}`, `  to   ${p.to} (itself)`, "  call none: it moves nothing", ...nonce].join("\n");
  const abi = p.to.toLowerCase() === USDG.toLowerCase() ? (erc20Abi as Abi) : registryAbi;
  const call = decodeFunctionData({ abi, data: p.data });
  return [`${p.what}:`, `  from ${p.from}`, `  to   ${p.to} (${NAMES[p.to.toLowerCase()] ?? "contract"})`, `  call ${call.functionName}(${(call.args ?? []).map(json).join(", ")})`, `  data ${p.data}`, ...nonce].join("\n");
}

/**
 * Prints each transaction, then on a dry run checks the first against the chain and signs nothing. Otherwise each in
 * turn is checked the same way, signed, handed to `signed` with its hash before it is sent, then sent and waited for;
 * the first that would fail stops the rest. Returns the receipts.
 */
export async function carry(plans: readonly Planned[], { reads, account, dryRun, signed, before, say = (line: string) => console.log(line) }: { reads: PublicClient; account: PrivateKeyAccount | null; dryRun: boolean; signed?: (hash: Hash, raw: Hex) => void; before?: (index: number) => Promise<void>; say?: (line: string) => void }): Promise<{ hash: Hash; block: bigint; logs: readonly { address: Address; topics: readonly Hex[] }[] }[]> {
  for (const p of plans) say(describe(p));
  if (dryRun || !account) {
    await reads.call({ account: plans[0]!.from, to: plans[0]!.to, data: plans[0]!.data }).catch((error: Error) => {
      throw new Error(`The chain would refuse ${plans[0]!.what.toLowerCase()} now: ${error.message.split("\n")[0]}`);
    });
    say(`\nDry run: nothing was signed and nothing was sent.${plans.length > 1 ? ` The chain accepts the first transaction as it stands; the ${plans.length === 2 ? "second follows" : "others follow"} from it.` : " The chain accepts it as it stands."}`);
    return [];
  }
  const done = [];
  for (const [i, p] of plans.entries()) {
    // What the chain holds may have changed since the transaction before: `before` reads it again and stops the rest.
    await before?.(i);
    if (getAddress(p.from) !== account.address) throw new Error(`${p.what} is sent from ${p.from}, and the key given is ${account.address}'s.`);
    await reads.call({ account: p.from, to: p.to, data: p.data }).catch((error: Error) => {
      throw new Error(`The chain would refuse ${p.what.toLowerCase()}, so it was not sent: ${error.message.split("\n")[0]}`);
    });
    const [pending, gas, fees] = await Promise.all([reads.getTransactionCount({ address: account.address, blockTag: "pending" }), reads.estimateGas({ account: account.address, to: p.to, data: p.data }), reads.estimateFeesPerGas()]);
    const nonce = p.nonce ?? pending;
    const raw = await account.signTransaction({ type: "eip1559", chainId: CHAIN_ID, nonce, gas: (gas * 5n) / 4n, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas, to: p.to, data: p.data });
    const hash = keccak256(raw);
    signed?.(hash, raw);
    await reads.sendRawTransaction({ serializedTransaction: raw });
    const receipt = await reads.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (receipt.status !== "success") throw new Error(`${p.what} failed on chain: ${hash}.`);
    say(`Sent: ${hash}`);
    done.push({ hash, block: receipt.blockNumber, logs: receipt.logs });
  }
  return done;
}
