// The work of a scripted development desk (ops/scripted-desk.ts): a script plays the model and the brief review applies
// the deterministic rules only. Development mode only; the desk's image carries nothing under ops/.
import type { Address } from "viem";
import type { DeskOptions } from "../src/bin/desk.ts";
import type { Screening } from "../src/desk.ts";
import { logger, type Logger } from "../src/log.ts";
import { scriptedDriver, type Step } from "../src/model.ts";
import type { Policy } from "../src/policy.ts";
import { rules, screenSettings } from "../src/screen.ts";
import { workerSettings } from "../src/worker.ts";
import { forkTrouble } from "./anvil.ts";

export interface Need {
  address: Address;
  amount: string | null;
  token: string;
}

/**
 * The desk's funding list, as the scripted treasury reads it through `read`. When the list cannot be read, a fork at
 * `fork` that no longer answers is the reason given, since the desk then cannot read the chain either.
 */
export async function fundingNeeds(read: () => Promise<Response>, fork: string): Promise<Need[]> {
  const res = await read().catch(() => null);
  const body = (await res?.json().catch(() => null)) as { needs?: unknown; detail?: unknown } | null;
  if (res?.ok && Array.isArray(body?.needs)) return body.needs as Need[];
  const up = await fetch(fork, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }), signal: AbortSignal.timeout(5_000) }).then((r) => r.ok, () => false);
  if (!up) throw new Error(`The fork at ${fork} has stopped answering, so the treasury funded nothing. Stop the desk with Ctrl-C and start it again.`);
  throw new Error(`The desk's funding list could not be read, so the treasury funded nothing: ${typeof body?.detail === "string" ? body.detail : `HTTP ${res?.status ?? "no answer"}`}`);
}

/** What each task's one payment costs: small enough to leave a seat's allowance and an agent's float nearly whole. */
/**
 * Waits until every ledger the desk's public numbers name has its first checkpoint, re-reading the list as it goes. An
 * agent the desk provisions during a tour, such as the idle seat agent that follows a seat's hire, gets its first
 * checkpoint within 30 seconds (src/checkpoints.ts), and `verify numbers` reads every ledger the numbers name.
 */
export async function firstCheckpoints(desk: string, { seconds = 90, get = fetch, wait = (ms: number) => new Promise((r) => setTimeout(r, ms)) }: { seconds?: number; get?: typeof fetch; wait?: (ms: number) => Promise<unknown> } = {}): Promise<void> {
  const until = Date.now() + seconds * 1_000;
  for (;;) {
    const { ledgers } = (await (await get(`${desk}/numbers.json`)).json()) as { ledgers: { agentId: string; checkpoints: string }[] };
    const missing: string[] = [];
    for (const ledger of ledgers) if (!((await (await get(`${desk}${ledger.checkpoints}`)).json()) as { latest: unknown }).latest) missing.push(ledger.agentId);
    if (!missing.length) return;
    if (Date.now() > until) throw new Error(`Agent ${missing.join(", ")} still has no checkpoint ${seconds} s on.`);
    await wait(2_000);
  }
}

export const CANNED_PAYMENT = "0.25";

const quoted = (text: string) => text.trim().slice(0, 600).split("\n").map((line) => `> ${line}`).join("\n");

/** The client's words in a task's prompt, as the worker writes it (src/worker.ts). */
function briefOf(prompt: string) {
  for (const marker of ["Message from the client:\n", "Runtime note:\n", "Brief:\n"]) {
    const at = prompt.lastIndexOf(marker);
    if (at >= 0) return prompt.slice(at + marker.length);
  }
  return "";
}

/**
 * Every task writes a note, pays `shop` once and delivers a report that says it is canned. A seat's mail wake only
 * notes and delivers: mail comes from strangers and pays for nothing.
 */
export function cannedSteps(prompt: string, shop: Address): Step[] {
  const brief = briefOf(prompt);
  const mail = prompt.includes("Runtime note:\n");
  const what = prompt.includes("This is a commissioned run") ? "run" : prompt.includes("This is a job titled") ? "job" : "seat message";
  const pay = { tool: "pay_transfer", input: { to: shop, amount: CANNED_PAYMENT, asset: "USDG", purpose: `Canned purchase for a scripted ${what}` } };
  const body = [
    "# Canned result",
    "",
    `A scripted development desk wrote this report. A script played the model: it wrote a note${mail ? "" : `, paid ${CANNED_PAYMENT} USDG to a stand-in shop on the desk's chain`} and delivered. Nothing in the brief was researched.`,
    "",
    "## The brief as the agent received it",
    "",
    quoted(brief) || "> (empty)",
  ].join("\n");
  return [
    { tool: "notes_write", input: { name: "scripted", text: `Last ${what}: ${brief.trim().slice(0, 200)}` } },
    ...(mail ? [] : [pay]),
    { tool: "deliver", input: { summary: `Canned ${what} from a scripted development desk: one note${mail ? "" : ", one payment"}, this report.`, body, stuck: ["Nothing was researched: a script played the model."] } },
  ];
}

/** The brief review without a model: what the rules decline is declined, and the rest is taken, by the desk's own settings. */
export function rulesOnly(policy: Policy, env: NodeJS.ProcessEnv | undefined): Screening {
  const { margin, maxSeconds } = workerSettings(env);
  const { minWorkMinutes } = screenSettings(env);
  return async (terms, pieces = [terms]) => {
    const declined = pieces.map((piece) => rules(piece, { policy, margin, maxSeconds, minWorkMinutes, now: Math.floor(Date.now() / 1000) })).find((found) => found !== null);
    return declined ?? { decision: "take", code: "taken", reason: "The rules passed the brief; a scripted desk has no model to review it.", retryAfter: null };
  };
}

/**
 * The desk's own log lines, without one per request or per treasury pass. The first time a line shows the fork's RPC
 * refusing reads, or the fork gone stale, a plain line after it says so.
 */
export function deskLog(write: (line: string) => void = (line) => void process.stdout.write(`${line}\n`)): Logger {
  const said = new Set<string>();
  return logger({
    write: (line) => {
      if (/"msg":"(ops: )?request"/.test(line)) return;
      write(line);
      const trouble = forkTrouble(line);
      if (!trouble || said.has(trouble)) return;
      said.add(trouble);
      write(trouble);
    },
  });
}

/** `openDesk`'s `scripted` option: the canned work, paying `shop`, as the desk's `model`, and the rules-only review. */
export function scriptedWork(shop: Address, model: string): NonNullable<DeskOptions["scripted"]> {
  return { driver: scriptedDriver((prompt) => cannedSteps(prompt, shop), { model }), screen: ({ policy, config }) => rulesOnly(policy, config.env) };
}
