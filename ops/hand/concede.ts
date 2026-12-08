// Gives a job up: the client is credited everything the job holds at once, its payment and any bond already posted.
// For a job funded too late to deliver by its date, or one that cannot be delivered at all.
//
//   node ops/hand/concede.ts --key <file> --rpc <url> [--chain 4663] --out <panel folder> --reason <text> [--dry-run]
import { parseArgs } from "node:util";
import { carry, connect, deedOf, keyFrom, onRegistry, readJob, usdg } from "./job.ts";

export async function main(args: string[] = process.argv.slice(2), say = (line: string) => console.log(line)) {
  const { values } = parseArgs({ args, options: { key: { type: "string" }, rpc: { type: "string" }, chain: { type: "string" }, out: { type: "string" }, reason: { type: "string" }, "dry-run": { type: "boolean", default: false } } });
  if (!values.rpc || !values.out) throw new Error("--rpc and --out are required: the endpoint, and the panel's folder with job.json.");
  // The reason is public on chain, so it names nothing of the client's product.
  if (!values.reason) throw new Error('--reason is required, and public on chain: say why without naming the product, such as "funded after the delivery date".');
  const job = readJob(values.out);
  const account = keyFrom(values.key);
  if (account.address !== job.worker) throw new Error(`The key given is ${account.address}'s; job ${job.jobId}'s worker is ${job.worker}.`);
  const { reads } = await connect(values.rpc, values.chain);
  const { deed } = await deedOf(reads, job.jobId);
  if (deed.status !== 1) throw new Error(`Job ${job.jobId} is no longer open (status ${deed.status}): read it with ops/hand/status.ts.`);
  say(`Gives job ${job.jobId} up: the client is credited the ${usdg(deed.balance)} it holds.\n`);
  await carry([onRegistry("Give the job up", account.address, "concede", [BigInt(job.jobId), values.reason])], { reads, account, rpc: values.rpc, dryRun: values["dry-run"], say });
}

if (import.meta.main) {
  void main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
