// Gives a job up: the client is credited everything the job holds at once. For a job funded too late to deliver by
// its date, or one that cannot be delivered at all. Once our bond is in the job, giving it up hands the client the bond
// as well, so that needs --give-bond.
//
//   node ops/hand/concede.ts --key <file> --rpc <url> [--chain 4663] --out <panel folder> --reason <text> [--give-bond] [--dry-run]
import { parseArgs } from "node:util";
import { carry, connect, jobName, onRegistry, ourJob, readJob, signerFor, usdg } from "./job.ts";

export async function main(args: string[] = process.argv.slice(2), say = (line: string) => console.log(line)) {
  const { values } = parseArgs({ args, options: { key: { type: "string" }, rpc: { type: "string" }, chain: { type: "string" }, out: { type: "string" }, reason: { type: "string" }, "give-bond": { type: "boolean", default: false }, "dry-run": { type: "boolean", default: false } } });
  if (!values.rpc || !values.out) throw new Error("--rpc and --out are required: the endpoint, and the panel's folder with job.json.");
  // The reason is public on chain, so it names nothing of the client's product.
  if (!values.reason) throw new Error('--reason is required, and public on chain: say why without naming the product, such as "funded after the delivery date".');
  const job = readJob(values.out);
  const { address, account } = signerFor({ dryRun: values["dry-run"], key: values.key, job });
  const { reads } = await connect(values.rpc, values.chain);
  const { deed } = await ourJob(reads, job);
  if (deed.status !== 1) throw new Error(`${jobName(job.jobId)} is no longer open (status ${deed.status}): read it with ops/hand/status.ts.`);
  const price = BigInt(job.price);
  const bonded = deed.balance > price;
  if (bonded && !values["give-bond"]) throw new Error(`${jobName(job.jobId)} holds ${usdg(deed.balance)}: our bond is in it, and giving the job up now hands the client ${usdg(deed.balance - price)} of it besides its payment. Add --give-bond to do it anyway. Nothing was signed.`);
  say(`Gives ${jobName(job.jobId)} up. The client would receive ${usdg(deed.balance)}: ${bonded ? `its payment of ${usdg(price)} and ${usdg(deed.balance - price)} of our bond` : deed.balance === 0n ? "nothing, since it has not funded" : "its payment, in full"}.\n`);
  await carry([onRegistry("Give the job up", address, "concede", [BigInt(job.jobId), values.reason])], { reads, account, dryRun: values["dry-run"], say });
}

if (import.meta.main) {
  void main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
