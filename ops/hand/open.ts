// Step 1 of a commissioned run delivered by hand: our agent's wallet opens the job on Shipped's registry for the client, as the desk
// opens one. The client's wallet is the client, its second wallet the reviewer, ours the worker; the price, a bond of
// 10 percent posted once the client funds, the delivery date as the deadline and three days for the ruling after it.
// The brief on chain is generic, so the job names no product, and it ends in the amounts tag the desk writes.
//
//   node ops/hand/open.ts --key <file> --rpc <url> [--chain 4663] --client <0x..> --reviewer <0x..> \
//     --price <USDG> --deadline <ISO time> --out <panel folder> [--dry-run]
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { jobTerms, usdgToUnits } from "@shippedcalls/sdk";
import { getAddress, isAddress, parseTransaction, type Address, type Hash, type Hex, type PublicClient } from "viem";
import { DEEDS } from "../../src/chain.ts";
import { appNumberOf, carry, connect, day, jobFile, jobName, jobUrl, onRegistry, readJob, registryAbi, signerFor, usdg, type HandJob } from "./job.ts";

export const TITLE = "Shipped Agents job";
/** The brief on chain: public, so it names no product, and says what the job's evidence is. */
export const BRIEF = "A commissioned run of a paid API, delivered under a signed letter. The evidence is the keccak256 of step one; the full report follows acceptance.";
export const BOND_BPS = 1_000n;
export const REVIEW_WINDOW = 3 * 86_400;
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** The job as the desk opens one, for these parties and this price: its terms, the bond, and the transaction. */
export function openPlan({ worker, client, reviewer, price, deadline, now }: { worker: Address; client: Address; reviewer: Address; price: bigint; deadline: number; now: number }) {
  const bond = (price * BOND_BPS) / 10_000n;
  const terms = jobTerms({ title: TITLE, brief: BRIEF, client, amount: price, deadline, reviewer, reviewWindow: REVIEW_WINDOW, reviewerFee: 0n, workerBond: bond, bondAfterFunding: true, silenceReturnsBond: true }, { worker, now });
  return { bond, terms, plan: onRegistry("Open the job", worker, "create", [terms, 0n]) };
}

const address = (value: string | undefined, name: string): Address => {
  if (!value || !isAddress(value)) throw new Error(`--${name} is the ${name}'s wallet address, 0x and 40 hex digits.`);
  return getAddress(value);
};

/** The job id the registry minted in an opening's receipt: its paid side goes to the worker as token id * 2, from the zero address. */
const jobIdIn = (logs: readonly { address: Address; topics: readonly Hex[] }[], hash: Hash) => {
  const minted = logs.find((log) => log.address.toLowerCase() === DEEDS.toLowerCase() && log.topics[0] === TRANSFER && BigInt(log.topics[1]!) === 0n);
  if (!minted) throw new Error(`Transaction ${hash} landed, and its job id could not be read from it: read it on the explorer.`);
  return (BigInt(minted.topics[3]!) / 2n).toString();
};

/** How long a pending opening sent again is waited for before it counts as dropped. */
export const LAND_SECONDS = 120;

/**
 * Finishes an opening that was signed and not read back, as a crash may leave it: sends the signed bytes again, which
 * the chain takes at most once, and reads the job id from the receipt. It never signs a second opening. An opening
 * that can no longer land, its nonce taken by another transaction or nothing mined after LAND_SECONDS, is said to be
 * so, with no job opened by it, and the command that clears it.
 */
async function finish(reads: PublicClient, out: string, job: HandJob, chain: string | undefined, wait: number, say: (line: string) => void): Promise<HandJob> {
  const { hash, raw } = job.pending!;
  const { nonce } = parseTransaction(raw);
  say(`The opening ${hash} was signed before and not read back. Sending the same signed bytes again and reading the job from its receipt.`);
  let receipt = await reads.getTransactionReceipt({ hash }).catch(() => null);
  if (!receipt) {
    const used = await reads.getTransactionCount({ address: job.worker, blockTag: "latest" });
    const lost = (why: string) => new Error(`The signed opening ${hash} can no longer land: ${why}. No job was opened by it: the chain has no receipt for it. Clear it with\n  node ops/hand/open.ts --rpc <rpc>${chain ? ` --chain ${chain}` : ""} --out ${out} --forget-pending --dry-run\nthen the same with --key and without --dry-run, and open the job again.`);
    if (used > (nonce ?? 0)) throw lost(`its nonce ${nonce} was used by another transaction of ${job.worker}`);
    await reads.sendRawTransaction({ serializedTransaction: raw }).catch(() => undefined);
    receipt = await reads.waitForTransactionReceipt({ hash, timeout: wait * 1000 }).catch(() => null);
    if (!receipt) throw lost(`it was sent again and nothing mined it within ${wait} s`);
  }
  if (receipt.status !== "success") throw new Error(`The opening ${hash} failed on chain, so no job was opened by it. Clear it with node ops/hand/open.ts --rpc <rpc> --out ${out} --forget-pending, and open the job again.`);
  const { pending: _pending, ...rest } = job;
  const jobId = jobIdIn(receipt.logs, hash);
  const done: HandJob = { ...rest, jobId, appNumber: appNumberOf(jobId), opened: { tx: hash, block: receipt.blockNumber.toString() } };
  writeFileSync(jobFile(out), `${JSON.stringify(done, null, 2)}\n`);
  return done;
}

/**
 * Clears an opening that never landed. Checked on chain first: no receipt for it. If its nonce is still free, a
 * transaction that moves nothing takes it first, so the old opening can never land after a new one.
 */
async function forget(reads: PublicClient, out: string, job: HandJob, { key, dryRun, say }: { key?: string; dryRun: boolean; say: (line: string) => void }) {
  const { hash, raw } = job.pending!;
  if (await reads.getTransactionReceipt({ hash }).catch(() => null)) throw new Error(`The opening ${hash} is on chain: run ops/hand/open.ts again without --forget-pending to read the job from it.`);
  const nonce = parseTransaction(raw).nonce ?? 0;
  const used = await reads.getTransactionCount({ address: job.worker, blockTag: "latest" });
  const { address, account } = signerFor({ dryRun, key, job });
  if (used <= nonce) await carry([{ what: `Take nonce ${nonce}, so the old opening can never land`, from: address, to: address, data: "0x", nonce }], { reads, account, dryRun, say });
  if (dryRun) return;
  rmSync(jobFile(out));
  say(`Cleared: no job was opened by ${hash}, and ${jobFile(out)} is gone. Open the job again.`);
}

export async function main(args: string[] = process.argv.slice(2), say = (line: string) => console.log(line), { wait = LAND_SECONDS }: { wait?: number } = {}) {
  const { values } = parseArgs({ args, options: { key: { type: "string" }, address: { type: "string" }, rpc: { type: "string" }, chain: { type: "string" }, client: { type: "string" }, reviewer: { type: "string" }, price: { type: "string" }, deadline: { type: "string" }, out: { type: "string" }, "forget-pending": { type: "boolean", default: false }, "dry-run": { type: "boolean", default: false } } });
  if (!values.rpc) throw new Error("--rpc is required: a Robinhood Chain endpoint, or a fork's.");
  if (!values.out) throw new Error("--out is required: the panel's folder, where job.json is kept.");
  const kept = existsSync(jobFile(values.out)) ? readJob(values.out, { pending: true }) : null;
  if (kept && !kept.pending) throw new Error(`${jobFile(values.out)} exists: this panel's job is open already. Read it with ops/hand/status.ts.`);
  if (values["forget-pending"]) {
    if (!kept?.pending) throw new Error(`${jobFile(values.out)} holds no pending opening to clear.`);
    const { reads } = await connect(values.rpc, values.chain);
    await forget(reads, values.out, kept, { key: values.key, dryRun: values["dry-run"], say });
    return null;
  }
  if (kept) {
    const { reads } = await connect(values.rpc, values.chain);
    const job = await finish(reads, values.out, kept, values.chain, wait, say);
    say(`\n${jobName(job.jobId)} is open: ${jobUrl(job.jobId)}. Send the client that page.`);
    return job;
  }
  const client = address(values.client, "client");
  const reviewer = address(values.reviewer, "reviewer");
  if (!values.price || !/^\d+(\.\d{1,6})?$/.test(values.price)) throw new Error("--price is the job's price in USDG, such as 1000.");
  const price = usdgToUnits(values.price);
  const deadline = Math.floor(Date.parse(values.deadline ?? "") / 1000);
  if (!Number.isFinite(deadline)) throw new Error("--deadline is the delivery date in the letter's schedule, as an ISO time such as 2026-12-20T17:00:00Z.");
  const { address: worker, account } = signerFor({ dryRun: values["dry-run"], key: values.key, address: values.address });
  const { reads } = await connect(values.rpc, values.chain);
  const now = Number((await reads.getBlock({ blockTag: "latest" })).timestamp);
  const feeBps = Number(await reads.readContract({ address: DEEDS, abi: registryAbi, functionName: "feeBps" }));
  const { bond, plan } = openPlan({ worker, client, reviewer, price, deadline, now });
  say(
    [
      `Opens a job on Shipped's registry (${DEEDS}) for a commissioned run delivered by hand:`,
      `  client   ${client}, who funds ${usdg(price)} and is refunded on a rejection or a silence`,
      `  reviewer ${reviewer}, the client's second wallet, which rules on step one`,
      `  worker   ${worker}, our agent's wallet, which posts a bond of ${usdg(bond)} (10 percent) once the client funds`,
      `  due      ${day(deadline)}; the reviewer then has until ${day(deadline + REVIEW_WINDOW)}`,
      `  fee      ${feeBps / 100} percent of what the job pays out, the registry's fee as it stands now`,
      "",
    ].join("\n"),
  );
  // The opening is written down signed, before it is sent, so a crash leaves something to finish and never a second job.
  const pending = (hash: Hash, raw: Hex) => writeFileSync(jobFile(values.out!), `${JSON.stringify({ jobId: "", client, reviewer, worker, price: price.toString(), bond: bond.toString(), deadline, reviewWindow: REVIEW_WINDOW, opened: { tx: hash, block: "" }, pending: { hash, raw } } satisfies HandJob, null, 2)}\n`);
  const [sent] = await carry([plan], { reads, account, dryRun: values["dry-run"], signed: pending, say });
  if (!sent) return null;
  const jobId = jobIdIn(sent.logs, sent.hash);
  const job: HandJob = { jobId, appNumber: appNumberOf(jobId), client, reviewer, worker, price: price.toString(), bond: bond.toString(), deadline, reviewWindow: REVIEW_WINDOW, opened: { tx: sent.hash, block: sent.block.toString() } };
  writeFileSync(jobFile(values.out), `${JSON.stringify(job, null, 2)}\n`);
  say(`\n${jobName(job.jobId)} is open: ${jobUrl(job.jobId)}. Send the client that page: the client funds ${usdg(price)} to it, and the reviewer is ${reviewer}.`);
  return job;
}

if (import.meta.main) {
  void main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
