// Step 4: delivers step one. The panel's combined report is sealed for this job, once, in the desk's own format, with
// the job, the client and our agent's wallet named; step one is built from it with the desk's deliveryOf, and its
// keccak256 goes on the job as the evidence. A second run reuses what the first sealed, so the hash never changes.
//
//   node ops/hand/deliver.ts --key <file> --rpc <url> [--chain 4663] --out <panel folder> [--agent-id <id>] [--dry-run]
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { canonical } from "@shippedcalls/sdk";
import { keccak256, stringToBytes, type Hash } from "viem";
import { DELIVERY_FORMAT, type DeliveryDocument } from "../../src/delivery.ts";
import type { Combined } from "../sweep/combined.ts";
import { scheduleOf, startsIn } from "../sweep/panel.ts";
import type { SweepRecord } from "../sweep/record.ts";
import { sealPanel, stepOneMarkdown } from "../sweep/seal.ts";
import { carry, connect, day, deedOf, jobFile, keyFrom, onRegistry, readJob, usdg, type HandJob } from "./job.ts";

/** The panel's sealed report and step one for its job, sealed on the first call and read back on every one after. */
export function sealedFor(out: string, job: HandJob, agentId: string, deliveredAt?: number): { sealed: string; stepOne: string; stepOneHash: Hash; fresh: boolean } {
  const dir = join(out, "delivery");
  const files = { sealed: join(dir, "sealed.json"), stepOne: join(dir, "step-one.json"), text: join(dir, "step-one.md") };
  let kept: string | null = null;
  try {
    kept = readFileSync(files.stepOne, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (kept !== null) return { sealed: readFileSync(files.sealed, "utf8"), stepOne: kept, stepOneHash: keccak256(stringToBytes(kept)), fresh: false };
  const schedule = scheduleOf(readFileSync(join(out, "schedule.json"), "utf8"));
  const starts = join(out, "starts");
  const models = readdirSync(starts).filter((f) => /^start-\d+\.record\.json$/.test(f)).sort((a, b) => Number(/\d+/.exec(a)![0]) - Number(/\d+/.exec(b)![0])).map((f) => (JSON.parse(readFileSync(join(starts, f), "utf8")) as SweepRecord).model);
  if (!models.length) throw new Error(`No start has run in ${out}: run the panel first.`);
  let words: string;
  try {
    words = readFileSync(join(out, "combined.json"), "utf8");
  } catch {
    throw new Error(`No combined report in ${out}: the panel has not finished, or its report did not pass the fact check (check.json).`);
  }
  const combined = { ...(JSON.parse(words) as Omit<Combined, "results">), results: [] };
  const { sealed, stepOne, stepOneHash, document } = sealPanel({ id: schedule.id, starts: startsIn(starts, models), combined, termsHash: keccak256(stringToBytes(canonical(schedule))), parties: { client: job.client, agentId, agentWallet: job.worker, jobId: job.jobId, engagementId: null, deadline: job.deadline }, ...(deliveredAt ? { deliveredAt } : {}) });
  mkdirSync(dir, { recursive: true });
  writeFileSync(files.sealed, sealed);
  writeFileSync(files.text, stepOneMarkdown(schedule.product, document, stepOneHash));
  // Step one is written last and never over another: once it exists, the delivery is sealed.
  writeFileSync(files.stepOne, stepOne, { flag: "wx" });
  return { sealed, stepOne, stepOneHash, fresh: true };
}

export async function main(args: string[] = process.argv.slice(2), say = (line: string) => console.log(line)) {
  const { values } = parseArgs({ args, options: { key: { type: "string" }, rpc: { type: "string" }, chain: { type: "string" }, out: { type: "string" }, "agent-id": { type: "string", default: "" }, "dry-run": { type: "boolean", default: false } } });
  if (!values.rpc || !values.out) throw new Error("--rpc and --out are required: the endpoint, and the panel's folder with job.json.");
  const job = readJob(values.out);
  if ((job as HandJob & { evidence?: unknown }).evidence) throw new Error(`Job ${job.jobId}'s step one is on chain already. Read what comes next with ops/hand/status.ts.`);
  const account = keyFrom(values.key);
  if (account.address !== job.worker) throw new Error(`The key given is ${account.address}'s; job ${job.jobId}'s worker is ${job.worker}.`);
  const { reads } = await connect(values.rpc, values.chain);
  const { deed } = await deedOf(reads, job.jobId);
  if (deed.status !== 1) throw new Error(`Job ${job.jobId} is no longer open (status ${deed.status}): read it with ops/hand/status.ts.`);
  if (deed.balance < BigInt(job.price) + BigInt(job.bond)) throw new Error(`Job ${job.jobId} holds ${usdg(deed.balance)}: post the bond before delivering (ops/hand/bond.ts).`);
  const now = Number((await reads.getBlock({ blockTag: "latest" })).timestamp);
  const { stepOne, stepOneHash, fresh } = sealedFor(values.out, job, values["agent-id"], now);
  const doc = JSON.parse(stepOne) as DeliveryDocument;
  say(`${fresh ? "Sealed" : "Read back"} the report for job ${job.jobId} in ${join(values.out, "delivery")}: sealed.json, step-one.json and step-one.md. Step one says the report's fingerprint is ${doc.report.hash}, and its own is ${stepOneHash}.`);
  say(`${doc.outcome.onTime === false ? `Late: the delivery date was ${day(job.deadline)}.` : `On time for ${day(job.deadline)}.`}\n`);
  await carry([onRegistry("Post step one's hash as the job's evidence", account.address, "postEvidence", [BigInt(job.jobId), DELIVERY_FORMAT, stepOneHash])], { reads, account, rpc: values.rpc, dryRun: values["dry-run"], say });
  if (values["dry-run"]) return;
  writeFileSync(jobFile(values.out), `${JSON.stringify({ ...job, evidence: { hash: stepOneHash, at: now } }, null, 2)}\n`);
  say(`\nSend the client delivery/step-one.md and delivery/step-one.json now. Keep sealed.json: it goes to the client and the reviewer only once the acceptance is on chain, 20 blocks deep (ops/hand/status.ts says when).`);
}

if (import.meta.main) {
  void main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
