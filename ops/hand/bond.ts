// Step 2: once the client's funding is 20 blocks deep, our agent's wallet posts the job's bond, 10 percent of the price.
// The registry takes a funding from anyone into any open job, so this step checks it does not over-fund: the job on
// chain has to be ours as job.json says, and hold exactly the price and not yet the bond, now and 20 blocks back.
//
//   node ops/hand/bond.ts --key <file> --rpc <url> [--chain 4663] --out <panel folder> [--dry-run]
import { parseArgs } from "node:util";
import { DEEDS } from "../../src/chain.ts";
import { carry, connect, day, jobName, onRegistry, onUsdg, ourJob, readJob, signerFor, usdg } from "./job.ts";
import { RELEASE_DEPTH } from "./status.ts";

/** `afterApprove` runs between the two transactions: a test's way to change the chain there. */
export async function main(args: string[] = process.argv.slice(2), say = (line: string) => console.log(line), { afterApprove }: { afterApprove?: () => Promise<void> } = {}) {
  const { values } = parseArgs({ args, options: { key: { type: "string" }, rpc: { type: "string" }, chain: { type: "string" }, out: { type: "string" }, "dry-run": { type: "boolean", default: false } } });
  if (!values.rpc || !values.out) throw new Error("--rpc and --out are required: the endpoint, and the panel's folder with job.json.");
  const job = readJob(values.out);
  const { address, account } = signerFor({ dryRun: values["dry-run"], key: values.key, job });
  const { reads } = await connect(values.rpc, values.chain);
  const head = await reads.getBlock({ blockTag: "latest" });
  const { deed } = await ourJob(reads, job);
  const [price, bond] = [BigInt(job.price), BigInt(job.bond)];
  if (deed.status !== 1) throw new Error(`${jobName(job.jobId)} is no longer open (status ${deed.status}): read it with ops/hand/status.ts.`);
  if (deed.balance > price) throw new Error(`${jobName(job.jobId)} holds ${usdg(deed.balance)}, more than its ${usdg(price)} price: the bond is in already, or someone else funded it. Nothing was signed.`);
  if (deed.balance < price) throw new Error(`The client has not funded ${jobName(job.jobId)} yet: it holds ${usdg(deed.balance)} of the ${usdg(price)} price.`);
  // The funding counts once a reorganisation can no longer undo it, as an acceptance does.
  const deep = await ourJob(reads, job, head.number - RELEASE_DEPTH).catch(() => null);
  if (deep?.deed.balance !== price) throw new Error(`The client's funding of ${jobName(job.jobId)} is not ${RELEASE_DEPTH} blocks deep yet. Run this again in a minute.`);
  if (Number(head.timestamp) >= job.deadline) say(`The delivery date, ${day(job.deadline)}, has passed. Step one can no longer be on time; consider conceding instead of bonding.\n`);
  say(`Posts the bond of ${usdg(bond)} into ${jobName(job.jobId)} from our agent's wallet: the job then holds ${usdg(price + bond)}.\n`);
  // The approval and the bond are two transactions: the job is read again between them, and a job that changed stops
  // the bond, saying what changed and how to take the approval back.
  const again = async (i: number) => {
    if (i !== 1) return;
    await afterApprove?.();
    const now = await ourJob(reads, job).catch((error: Error) => ({ error }));
    const changed = "error" in now ? now.error.message : now.deed.status !== 1 ? `it is no longer open (status ${now.deed.status})` : now.deed.balance !== price ? `it holds ${usdg(now.deed.balance)}, not its ${usdg(price)} price` : null;
    if (changed) throw new Error(`${jobName(job.jobId)} changed after the approval, so the bond was not posted: ${changed}. The registry may still take ${usdg(bond)} of USDG from our wallet; set that back to zero with:\n  node ops/hand/unapprove.ts --rpc <rpc>${values.chain ? ` --chain ${values.chain}` : ""} --out ${values.out} --dry-run\nthen the same with --key and without --dry-run.`);
  };
  await carry([onUsdg("Let the registry take the bond", address, "approve", [DEEDS, bond]), onRegistry("Post the bond", address, "fund", [BigInt(job.jobId), bond])], { reads, account, dryRun: values["dry-run"], before: again, say });
  if (!values["dry-run"]) say(`\nThe bond is posted. Run the panel now, then deliver with ops/hand/deliver.ts.`);
}


if (import.meta.main) {
  void main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
