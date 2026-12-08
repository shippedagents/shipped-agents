// Where a job delivered by hand stands, read from the chain, and what to do and send next. It signs nothing.
//
//   node ops/hand/status.ts --rpc <url> [--chain 4663] --out <panel folder>
import { parseArgs } from "node:util";
import { deedsAbi } from "@shippedcalls/sdk";
import type { PublicClient } from "viem";
import { DEEDS, USDG } from "../../src/chain.ts";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { panelFiles } from "../sweep/panel.ts";
import { connect, day, deedOf, jobName, jobUrl, ourJob, readJob, usdg, type HandJob } from "./job.ts";

/** Where the panel of the folder `out` keeps its own wallet on Base, as the owner finds it. */
const panelWalletOf = (out: string) => {
  try {
    const { id } = JSON.parse(readFileSync(join(out, "schedule.json"), "utf8")) as { id: string };
    return panelFiles(id).key.replace(homedir(), "~");
  } catch {
    return "the panel-wallet-<id>.key named by the schedule's id";
  }
};

/** How deep an acceptance must be before the report is handed over, as the desk waits before it releases one. */
export const RELEASE_DEPTH = 20n;

export type Ending = "awaiting_funds" | "awaiting_bond" | "working" | "in_review" | "silent" | "accepting" | "accepted" | "rejected" | "invalid" | "silence" | "conceded";

/** The job's state as the chain has it now, and the acceptance as it stood 20 blocks ago. */
export async function endingOf(reads: PublicClient, job: Pick<HandJob, "jobId" | "price" | "bond">): Promise<{ ending: Ending; refundableAt: number; now: number; owed: bigint; worker: string }> {
  const { deed, refundableAt } = await deedOf(reads, job.jobId);
  const head = await reads.getBlock({ blockTag: "latest" });
  const now = Number(head.timestamp);
  const owed = (await reads.readContract({ address: DEEDS, abi: deedsAbi, functionName: "owed", args: [deed.creator, USDG] })) as bigint;
  const base = { refundableAt, now, owed, worker: deed.creator };
  if (deed.status === 4) {
    if (deed.remainderBps === 10_000 && deed.ruling === 1) {
      // An acceptance counts once a reorganisation can no longer undo it.
      const deep = (await reads.readContract({ address: DEEDS, abi: deedsAbi, functionName: "getDeed", args: [BigInt(job.jobId)], blockNumber: head.number - RELEASE_DEPTH }).catch(() => null)) as { status: number; remainderBps: number } | null;
      return { ...base, ending: deep?.status === 4 && deep.remainderBps === 10_000 ? "accepted" : "accepting" };
    }
    const ending: Record<number, Ending> = { 2: "rejected", 4: "invalid", 5: "conceded", 6: "silence" };
    return { ...base, ending: ending[deed.ruling] ?? (deed.remainderBps === 0 ? "rejected" : "silence") };
  }
  const [price, bond] = [BigInt(job.price), BigInt(job.bond)];
  if (deed.balance < price) return { ...base, ending: "awaiting_funds" };
  if (deed.balance < price + bond) return { ...base, ending: "awaiting_bond" };
  if (now > refundableAt) return { ...base, ending: "silent" };
  return { ...base, ending: now <= Number(deed.terms.deadline) ? "working" : "in_review" };
}

/** What to do next and what to send the client, for each state, in the letter's words. */
/** Time a panel takes from the bond to step one: five starts, the combined report and the delivery, with room to spare. */
export const RUN_SECONDS = 3_600;

export function nextOf(ending: Ending, job: HandJob, { refundableAt, owed, now }: { refundableAt: number; owed: bigint; now: number }): string[] {
  const collect = owed > 0n ? [`Our agent's wallet can collect ${usdg(owed)}: node ops/hand/collect.ts.`] : [];
  const late = now + RUN_SECONDS > job.deadline;
  switch (ending) {
    case "awaiting_funds":
      return [late ? `The client has not funded ${usdg(job.price)} to ${jobName(job.jobId)}, and step one could no longer be ready by ${day(job.deadline)}. Ask the client for a new delivery date; the job, opened for this one, is left unfunded and costs nothing.` : `Waiting for the client to fund ${usdg(job.price)} to ${jobName(job.jobId)}. Nothing to send but a reminder of its page, ${jobUrl(job.jobId)}.`];
    case "awaiting_bond":
      return late
        ? [`The client funded too late for step one to be ready by ${day(job.deadline)}. Give the job up: node ops/hand/concede.ts, which returns the client's payment in full at once. Tell the client the run could not be delivered by the date the letter names, and offer a new job with a new date.`]
        : [`The client has funded the price. Post the bond next: node ops/hand/bond.ts.`];
    case "working":
      return [`The job holds the price and the bond, and step one is due by ${day(job.deadline)}. Run the panel, then node ops/hand/deliver.ts.`];
    case "in_review":
      return [`The delivery date has passed, and the reviewer may rule until ${day(refundableAt)}. If step one is not on chain yet, it is late: deliver it now. If the client names a missing checklist item, supply it before the window closes.`];
    case "silent":
      return [`Nobody ruled by ${day(refundableAt)}. Anyone may now settle the job at its default split: node ops/hand/settle.ts. The client is refunded its payment in full and the report stays sealed; step one stays with the client.`];
    case "accepting":
      return ["The reviewer accepted on chain. Wait until the acceptance is 20 blocks deep, then read this again before handing anything over."];
    case "accepted":
      return [`Accepted, 20 blocks deep. Within one working day, send the client and the reviewer the full report: report.md to read and delivery/sealed.json, whose keccak256 is the fingerprint step one gave. They can check every count of step one against it.`, ...collect];
    case "rejected":
      return ["Rejected on chain: the client was credited its payment and our bond, and the reason is public on the job. The report stays sealed; step one stays with the client. Send nothing more. If the reason names a checklist item step one did hold, answer the client with where it is.", ...collect];
    case "invalid":
      return ["The reviewer ruled that the job cannot be judged, which settles as a silence does: the client is refunded its payment, and the report stays sealed. Step one stays with the client.", ...collect];
    case "silence":
      return ["Settled without a ruling: the client was refunded its payment in full, and the report stays sealed. Step one stays with the client.", ...collect];
    case "conceded":
      return ["Conceded: the client was credited everything the job held. Tell the client why, and that the report was not delivered."];
  }
}

export async function main(args: string[] = process.argv.slice(2), say = (line: string) => console.log(line)) {
  const { values } = parseArgs({ args, options: { rpc: { type: "string" }, chain: { type: "string" }, out: { type: "string" } } });
  if (!values.rpc || !values.out) throw new Error("--rpc and --out are required: the endpoint, and the panel's folder with job.json.");
  const job = readJob(values.out);
  const { reads } = await connect(values.rpc, values.chain);
  await ourJob(reads, job);
  const state = await endingOf(reads, job);
  const terminal = ["accepted", "rejected", "invalid", "silence", "conceded"].includes(state.ending);
  say(`${jobName(job.jobId)}, ${jobUrl(job.jobId)}: ${state.ending.replace("_", " ")}. Price ${usdg(job.price)}, bond ${usdg(job.bond)}, due ${day(job.deadline)}, ruling open until ${day(state.refundableAt)}.`);
  for (const line of nextOf(state.ending, job, state)) say(`- ${line}`);
  if (terminal) say(`- What this panel's own wallet on Base did not pay stays in it (${panelWalletOf(values.out)}): no script moves it. Move it yourself; the wallet is never used for another client.`);
  return state;
}

if (import.meta.main) {
  void main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
