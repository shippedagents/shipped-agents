// Settles a job nobody ruled on once its review window has closed: the client gets its payment back and our agent's
// wallet its bond, less Shipped's fee on it. Anyone may send it; our agent's wallet does.
//
//   node ops/hand/settle.ts --key <file> --rpc <url> [--chain 4663] --out <panel folder> [--dry-run]
import { parseArgs } from "node:util";
import { carry, connect, day, jobName, onRegistry, ourJob, readJob, signerFor } from "./job.ts";
import { endingOf } from "./status.ts";

export async function main(args: string[] = process.argv.slice(2), say = (line: string) => console.log(line)) {
  const { values } = parseArgs({ args, options: { key: { type: "string" }, rpc: { type: "string" }, chain: { type: "string" }, out: { type: "string" }, "dry-run": { type: "boolean", default: false } } });
  if (!values.rpc || !values.out) throw new Error("--rpc and --out are required: the endpoint, and the panel's folder with job.json.");
  const job = readJob(values.out);
  const { address, account } = signerFor({ dryRun: values["dry-run"], key: values.key, job });
  const { reads } = await connect(values.rpc, values.chain);
  await ourJob(reads, job);
  const state = await endingOf(reads, job);
  if (state.ending !== "silent") throw new Error(`${jobName(job.jobId)} is not waiting on a silent reviewer (${state.ending.replace("_", " ")}${state.ending === "in_review" || state.ending === "working" ? `; the ruling stays open until ${day(state.refundableAt)}` : ""}).`);
  await carry([onRegistry("Settle the job at its default split", address, "settleDefault", [BigInt(job.jobId)])], { reads, account, dryRun: values["dry-run"], say });
  if (!values["dry-run"]) say("\nSettled. The client is refunded; collect our bond with ops/hand/collect.ts.");
}

if (import.meta.main) {
  void main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
