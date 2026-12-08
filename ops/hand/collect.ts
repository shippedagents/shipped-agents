// Sends our agent's wallet what Shipped's registry owes it once its job has settled: the price and the bond after an
// acceptance, less the registry's fee, or the bond's share after a silence.
//
//   node ops/hand/collect.ts --key <file> --rpc <url> [--chain 4663] --out <panel folder> [--dry-run]
import { parseArgs } from "node:util";
import { deedsAbi } from "@shippedcalls/sdk";
import { DEEDS, USDG } from "../../src/chain.ts";
import { carry, connect, jobName, onRegistry, ourJob, readJob, signerFor, usdg } from "./job.ts";

export async function main(args: string[] = process.argv.slice(2), say = (line: string) => console.log(line)) {
  const { values } = parseArgs({ args, options: { key: { type: "string" }, rpc: { type: "string" }, chain: { type: "string" }, out: { type: "string" }, "dry-run": { type: "boolean", default: false } } });
  if (!values.rpc || !values.out) throw new Error("--rpc and --out are required: the endpoint, and the panel's folder with job.json.");
  const job = readJob(values.out);
  const { address, account } = signerFor({ dryRun: values["dry-run"], key: values.key, job });
  const { reads } = await connect(values.rpc, values.chain);
  const { deed } = await ourJob(reads, job);
  if (deed.status !== 4) throw new Error(`${jobName(job.jobId)} has not settled yet (status ${deed.status}): read it with ops/hand/status.ts.`);
  const owed = (await reads.readContract({ address: DEEDS, abi: deedsAbi, functionName: "owed", args: [address, USDG] })) as bigint;
  if (owed === 0n) throw new Error(`The registry owes ${address} nothing in USDG.`);
  say(`The registry owes ${address} ${usdg(owed)}.\n`);
  await carry([onRegistry("Collect it", address, "withdrawFor", [address, USDG])], { reads, account, dryRun: values["dry-run"], say });
  return owed;
}

if (import.meta.main) {
  void main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
