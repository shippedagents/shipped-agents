// Step 1 of a commissioned run delivered by hand: our agent's wallet opens the job on Shipped's registry for the client, as the desk
// opens one. The client's wallet is the client, its second wallet the reviewer, ours the worker; the price, a bond of
// 10 percent posted once the client funds, the delivery date as the deadline and three days for the ruling after it.
// The brief on chain is generic, so the job names no product, and it ends in the amounts tag the desk writes.
//
//   node ops/hand/open.ts --key <file> --rpc <url> [--chain 4663] --client <0x..> --reviewer <0x..> \
//     --price <USDG> --deadline <ISO time> --out <panel folder> [--dry-run]
import { existsSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { jobTerms, usdgToUnits } from "@shippedcalls/sdk";
import { getAddress, isAddress, type Address } from "viem";
import { DEEDS } from "../../src/chain.ts";
import { carry, connect, day, jobFile, jobUrl, keyFrom, onRegistry, usdg, type HandJob } from "./job.ts";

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

export async function main(args: string[] = process.argv.slice(2), say = (line: string) => console.log(line)) {
  const { values } = parseArgs({ args, options: { key: { type: "string" }, rpc: { type: "string" }, chain: { type: "string" }, client: { type: "string" }, reviewer: { type: "string" }, price: { type: "string" }, deadline: { type: "string" }, out: { type: "string" }, "dry-run": { type: "boolean", default: false } } });
  if (!values.rpc) throw new Error("--rpc is required: a Robinhood Chain endpoint, or a fork's.");
  if (!values.out) throw new Error("--out is required: the panel's folder, where job.json is kept.");
  if (existsSync(jobFile(values.out))) throw new Error(`${jobFile(values.out)} exists: this panel's job is open already. Read it with ops/hand/status.ts.`);
  const client = address(values.client, "client");
  const reviewer = address(values.reviewer, "reviewer");
  if (!values.price || !/^\d+(\.\d{1,6})?$/.test(values.price)) throw new Error("--price is the job's price in USDG, such as 1000.");
  const price = usdgToUnits(values.price);
  const deadline = Math.floor(Date.parse(values.deadline ?? "") / 1000);
  if (!Number.isFinite(deadline)) throw new Error("--deadline is the delivery date in the letter's schedule, as an ISO time such as 2026-12-20T17:00:00Z.");
  const account = keyFrom(values.key);
  const { reads } = await connect(values.rpc, values.chain);
  const now = Number((await reads.getBlock({ blockTag: "latest" })).timestamp);
  const { bond, plan } = openPlan({ worker: account.address, client, reviewer, price, deadline, now });
  say(
    [
      `Opens a job on Shipped's registry (${DEEDS}) for a commissioned run delivered by hand:`,
      `  client   ${client}, who funds ${usdg(price)} and is refunded on a rejection or a silence`,
      `  reviewer ${reviewer}, the client's second wallet, which rules on step one`,
      `  worker   ${account.address}, our agent's wallet, which posts a bond of ${usdg(bond)} (10 percent) once the client funds`,
      `  due      ${day(deadline)}; the reviewer then has until ${day(deadline + REVIEW_WINDOW)}`,
      "",
    ].join("\n"),
  );
  const [sent] = await carry([plan], { reads, account, rpc: values.rpc, dryRun: values["dry-run"], say });
  if (!sent) return null;
  // The registry mints the job's paid side to the worker as token id * 2, from the zero address.
  const minted = sent.logs.find((log) => log.address.toLowerCase() === DEEDS.toLowerCase() && log.topics[0] === TRANSFER && BigInt(log.topics[1]!) === 0n);
  if (!minted) throw new Error(`Transaction ${sent.hash} landed, and its job id could not be read from it: read it on the explorer.`);
  const job: HandJob = { jobId: (BigInt(minted.topics[3]!) / 2n).toString(), client, reviewer, worker: account.address, price: price.toString(), bond: bond.toString(), deadline, reviewWindow: REVIEW_WINDOW, opened: { tx: sent.hash, block: sent.block.toString() } };
  writeFileSync(jobFile(values.out), `${JSON.stringify(job, null, 2)}\n`);
  say(`\nJob ${job.jobId} is open: ${jobUrl(job.jobId)}. Send the client its id: the client funds ${usdg(price)} to it, and the reviewer is ${reviewer}.`);
  return job;
}

if (import.meta.main) {
  void main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
