// The work of a scripted development desk (ops/scripted-desk.ts): a script plays the model and the brief review applies
// the deterministic rules only. Development mode only; the desk's image carries nothing under ops/.
import type { Address } from "viem";
import type { DeskOptions } from "../src/bin/desk.ts";
import type { Screening } from "../src/desk.ts";
import { logger, type Logger } from "../src/log.ts";
import { scriptedDriver, type Step } from "../src/model.ts";
import type { Policy } from "../src/policy.ts";
import { rules, screenSettings, worded } from "../src/screen.ts";
import { workerSettings } from "../src/worker.ts";
import { forkTrouble } from "./anvil.ts";

/** What each task's one payment costs: small enough to leave a seat's allowance and an agent's float nearly whole. */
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

/** The brief review without a model: what the rules decline is declined, and the rest is taken. */
export function rulesOnly(policy: Policy): Screening {
  const { margin, maxSeconds } = workerSettings();
  const { minWorkMinutes } = screenSettings();
  return async (terms) => {
    const declined = rules(terms, { policy, margin, maxSeconds, minWorkMinutes, now: Math.floor(Date.now() / 1000) });
    return declined ? worded(declined) : { decision: "take", code: "taken", reason: "The rules passed the brief; a scripted desk has no model to review it.", retryAfter: null };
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

/** `openDesk`'s `scripted` option: the canned work, paying `shop`, and the rules-only review. */
export function scriptedWork(shop: Address): NonNullable<DeskOptions["scripted"]> {
  return { driver: scriptedDriver((prompt) => cannedSteps(prompt, shop)), screen: ({ policy }) => rulesOnly(policy) };
}
