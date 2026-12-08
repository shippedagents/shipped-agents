// Step 2: once the client has funded the price, our agent's wallet posts the job's bond, 10 percent of the price. The
// registry takes it only while the job holds the price and not yet the bond.
//
//   node ops/hand/bond.ts --key <file> --rpc <url> [--chain 4663] --out <panel folder> [--dry-run]
import { parseArgs } from "node:util";
import { DEEDS } from "../../src/chain.ts";
import { carry, connect, day, deedOf, keyFrom, onRegistry, onUsdg, readJob, usdg } from "./job.ts";

export async function main(args: string[] = process.argv.slice(2), say = (line: string) => console.log(line)) {
  const { values } = parseArgs({ args, options: { key: { type: "string" }, rpc: { type: "string" }, chain: { type: "string" }, out: { type: "string" }, "dry-run": { type: "boolean", default: false } } });
  if (!values.rpc || !values.out) throw new Error("--rpc and --out are required: the endpoint, and the panel's folder with job.json.");
  const job = readJob(values.out);
  const account = keyFrom(values.key);
  if (account.address !== job.worker) throw new Error(`The key given is ${account.address}'s; job ${job.jobId}'s worker is ${job.worker}.`);
  const { reads } = await connect(values.rpc, values.chain);
  const { deed } = await deedOf(reads, job.jobId);
  const [price, bond] = [BigInt(job.price), BigInt(job.bond)];
  if (deed.status !== 1) throw new Error(`Job ${job.jobId} is no longer open (status ${deed.status}): read it with ops/hand/status.ts.`);
  if (deed.balance >= price + bond) throw new Error(`Job ${job.jobId} holds its bond already.`);
  if (deed.balance < price) throw new Error(`The client has not funded job ${job.jobId} yet: it holds ${usdg(deed.balance)} of the ${usdg(price)} price.`);
  const now = Number((await reads.getBlock({ blockTag: "latest" })).timestamp);
  if (now >= job.deadline) say(`The delivery date, ${day(job.deadline)}, has passed. Step one can no longer be on time; consider conceding instead of bonding.\n`);
  say(`Posts job ${job.jobId}'s bond of ${usdg(bond)} from our agent's wallet: the job then holds ${usdg(price + bond)}.\n`);
  await carry([onUsdg("Let the registry take the bond", account.address, "approve", [DEEDS, bond]), onRegistry("Post the bond", account.address, "fund", [BigInt(job.jobId), bond])], { reads, account, rpc: values.rpc, dryRun: values["dry-run"], say });
  if (!values["dry-run"]) say(`\nThe bond is posted. Run the panel now, then deliver with ops/hand/deliver.ts.`);
}

if (import.meta.main) {
  void main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
