import type { Verdict } from "../src/client.ts";
import type { UNATTESTED } from "../src/client/report.ts";
import { plural } from "./format.ts";

/** The test machine's work, which a runner report always lists as not checked: typed by the library's own name for it. */
const TEST_MACHINE: (typeof UNATTESTED)["name"] = "test_machine";

/** Every check the client makes on a report, in reading order, with what a pass establishes in plain words. */
export const CHECKS: { name: string; label: string; short: string; establishes: string }[] = [
  { name: "specialist", short: "the specialist fee and API expenses", label: "Specialist work and API expenses", establishes: "The specialist fee matches the approved terms and any signed delivery. API expenses match the recorded payments." },
  { name: "split_receipt", short: "the payment transfers", label: "Funding, agent payouts and refund", establishes: "The USDG transfers on chain match the signed task and its bill." },
  { name: "meter", short: "the run bill", label: "The run bill adds up", establishes: "The charge and refund match the signed rate, limit and reported time. Check the task for settlement." },
  { name: "envelope", short: "its public envelope", label: "Matches its public envelope", establishes: "The report is the one its public envelope describes, hash for hash." },
  { name: "step_one", short: "step one's task", label: "It is this task's step one", establishes: "Step one names this task, its client, its agent and its job." },
  { name: "format", short: "step one's format", label: "In the format its terms name", establishes: "Step one is in the format the job's terms name, so it shows everything the client signed for." },
  { name: "delivery", short: "step one", label: "Holds what step one showed", establishes: "The report is the one step one binds, and holds everything step one showed: every count, section by section, and for a job quoted now the outline and each stuck point." },
  { name: "deliverable", short: "the deliverable's hash", label: "The deliverable is unchanged", establishes: "The deliverable hashes to the value the attestation covers." },
  { name: "transcript", short: "the work log", label: "The work log is complete", establishes: "Every line of the work log chains from the brief to the delivery, with nothing dropped, reordered or edited." },
  { name: "workroom", short: "the workroom section", label: "The workroom section matches the work log", establishes: "The delivered files and the check results the deliverable gives are the ones the work log records." },
  { name: "runner", short: "the test machine section", label: "The test machine section matches the work log", establishes: "The test machine's sentence, test wallet, browser steps, network and evidence files are the ones the work log records." },
  { name: TEST_MACHINE, short: "the test machine's work", label: "The test machine's work, outside the attestation", establishes: "Listed as not checked on every runner report: the browser and shell work ran on Shipped's test machine, outside the attested enclave, and no attestation covers it." },
  { name: "run", short: "the desk's parts", label: "The desk's parts match the work log", establishes: "The request list, the payments and where the run stopped, which the desk wrote, are the ones the work log records." },
  { name: "subagents", short: "the parts and who worked them", label: "Each part signed by its subagent", establishes: "Each part is signed by a subagent the agent certified, the agent signed the list of them, and the report holds exactly the parts the client signed." },
  { name: "parts", short: "the parts the client signed", label: "The parts the client signed", establishes: "The parts listed are the ones in the signed terms, as many, in their order and under their titles." },
  { name: "refund", short: "what comes back for missing parts", label: "The refund for missing parts", establishes: "What comes back on an acceptance is the missing parts' shares of the price in the signed terms, and the agent's wallet has signed the order for it." },
  { name: "part_logs", short: "the parts' work logs", label: "The parts' work logs match", establishes: "Every part's own work log is the one its subagent signed, and holds the requests and paid calls the report counts." },
  { name: "attestation", short: "the attestation", label: "The attestation covers this report", establishes: "The attestation's report data is made from this deliverable and this work log." },
  { name: "task", short: "the task it names", label: "It is this task's report", establishes: "The report names this task, its client and its agent." },
  { name: "terms", short: "the terms it names", label: "Made under the terms signed", establishes: "The report names the terms the client signed." },
  { name: "engagement", short: "the engagement on chain", label: "The engagement on chain matches", establishes: "The Engagement Registry records this agent, this client and these terms." },
  { name: "evidence", short: "the job's evidence on chain", label: "The job's evidence on chain matches", establishes: "The evidence the agent posted on the Shipped job is the hash of this report, its envelope or its step one." },
  { name: "payments", short: "the payments on chain", label: "Each payment is on chain", establishes: "Every settled payment in the report is a transfer for that amount to that payee, from the agent's wallet or, for a card, from the desk's card wallet." },
  { name: "other_chains", short: "the payments on other chains", label: "Payments on other chains", establishes: "Payments made on another chain, such as Base, are checked against the agent's public ledger." },
  { name: "enclave", short: "the enclave quote", label: "Made inside the enclave", establishes: "A TDX quote from Intel hardware carries this report's data." },
  { name: "runtime", short: "the runtime measurements", label: "Measured as the agent's recorded runtime", establishes: "The quote's measurements equal those of the runtime the agent has on record." },
  { name: "intel", short: "Intel's certificates", label: "Intel confirms the hardware", establishes: "Intel's certificates confirm the quote came from genuine, up-to-date hardware." },
  { name: "chain", short: "the chain reads", label: "Read from the chain", establishes: "The engagement, the job's evidence and the payments were read from Robinhood Chain." },
];

export type Status = "passed" | "failed" | "not checked" | "allowed";

export interface Row {
  name: string;
  label: string;
  /** What the check is about, as a noun: "the work log". */
  short: string;
  status: Status;
  detail: string;
}

const BROWSER_DETAIL: Record<string, string> = {
  intel: "A browser cannot fetch Intel's certificates. Run npm run cli -- report with the task id, in a checkout of the repository, to check them.",
};

export interface Summary {
  ok: boolean;
  rows: Row[];
  failed: Row[];
  headline: string;
  sub: string;
}

/** "the work log", "the work log and the attestation", "a, b and c". */
export const listOf = (items: string[]) => (items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/** The verdict as the panel shows it. A failed check is never softened, and nothing unchecked reads as passed. */
export function summarize(verdict: Verdict): Summary {
  const rows: Row[] = [];
  const order = new Map(CHECKS.map((c, i) => [c.name, i]));
  for (const check of verdict.checks) {
    const known = CHECKS.find((c) => c.name === check.name);
    const allowed = !check.ok && !verdict.failures.includes(check.name);
    rows.push({ name: check.name, label: known?.label ?? check.name, short: known?.short ?? check.name, status: check.ok ? "passed" : allowed ? "allowed" : "failed", detail: check.detail });
  }
  for (const item of verdict.notChecked) {
    const known = CHECKS.find((c) => c.name === item.name);
    rows.push({ name: item.name, label: known?.label ?? item.name, short: known?.short ?? item.name, status: "not checked", detail: BROWSER_DETAIL[item.name] ?? item.detail });
  }
  rows.sort((a, b) => (order.get(a.name) ?? 99) - (order.get(b.name) ?? 99));
  const failed = rows.filter((r) => r.status === "failed");
  const passed = rows.filter((r) => r.status === "passed").length;
  // The test machine's work is outside the attestation wherever the report is read, so it is said apart, never as an
  // item this browser could not check.
  const unattested = rows.some((r) => r.name === TEST_MACHINE && r.status === "not checked");
  const open = rows.filter((r) => (r.status === "not checked" && r.name !== TEST_MACHINE) || r.status === "allowed").length;
  if (failed.length) {
    return { ok: false, rows, failed, headline: `${plural(failed.length, "check")} failed`, sub: "Do not rely on this report until you know why. Each failed check below says what did not match." };
  }
  const outside = unattested ? " The browser and shell work ran on Shipped's test machine, outside the attested enclave, and no check covers it." : "";
  return {
    ok: true,
    rows,
    failed,
    headline: `${plural(passed, "check")} passed`,
    sub: `${open === 1 ? "1 item could not be checked here. It is listed below, and it does not count as passed." : open ? `${plural(open, "item")} could not be checked here. They are listed below, and none of them counts as passed.` : "Every check was made, and every one passed."}${outside}`,
  };
}
