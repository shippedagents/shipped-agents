// What a task page says: one state line, what happens next and who acts, and the tracking strip. Built from the task as
// the desk serves it, the terms when known, and who is looking.

import type { TaskView } from "../src/client.ts";
import type { Terms } from "./types.ts";
import { endingLine, partsLine, twoStep } from "../src/client/endings.ts";
import { dateTime, relative, span, usdg } from "./format.ts";

export type Viewer = "client" | "reviewer" | "other";
export type Actor = "you" | "reviewer" | "agent" | "desk" | "council" | null;
export type Tone = "shipped" | "live" | "stopped" | "plain";

export interface Step {
  label: string;
  state: "done" | "now" | "todo" | "stopped";
}

export interface Phase {
  stamp: { word: string; tone: Tone };
  line: string;
  next: string | null;
  actor: Actor;
  /** Who acts, in words, when someone has to. */
  who: string | null;
  steps: Step[];
  /** The moment the next thing is due, with what it is. */
  due: { at: number; what: string } | null;
  /** True while the task can still change, so the page keeps following it. */
  live: boolean;
}

const LIVE = new Set(["paying", "opening", "awaiting_funds", "working"]);

/** Delivery can precede both the charge and the refund of unused minutes. */
const settlingRun = (t: TaskView) => t.product === "run" && !!t.payment && ["pending", "held", "releasing", "refunding"].includes(t.payment.state);

export const following = (t: TaskView) => LIVE.has(t.state) || settlingRun(t) || (t.product === "job" && (t.state === "delivered" || (t.state === "paid" && Boolean(t.sealed))));

/** The till's released amount includes any fee sent to the specialist. */
export function leadProceeds(p: NonNullable<TaskView["payment"]>) {
  return BigInt(p.released) - BigInt(p.specialist?.paid ?? "0");
}

export function agentTransfer(p: TaskView["payment"]) {
  return p?.agentWallet && p.agentTx && leadProceeds(p) > 0n && (p.state === "released" || p.state === "split")
    ? { wallet: p.agentWallet, tx: p.agentTx } : null;
}

/**
 * The transfer that settled a run's payment for the page's Payment line: the funding until money came back, then the
 * return to the payer. A refund-first split names that return; any other run's return is its latest transfer.
 */
export function paymentTransfer(product: TaskView["product"], p: NonNullable<TaskView["payment"]>) {
  if (product !== "run" || (p.state !== "split" && p.state !== "refunded")) return p.settledTx;
  return p.splitOrder === "refund_first" ? p.refundTx ?? null : p.movedTx;
}

function runSettlement(p: TaskView["payment"]) {
  if (!p || p.state === "void") return "Nothing was charged.";
  if (p.specialist && (p.state === "released" || p.state === "split")) {
    const lead = leadProceeds(p);
    const fee = p.specialist.paid;
    if (lead < 0n || BigInt(fee) > BigInt(p.specialist.fee)) return "The recorded payouts do not add up. Check the transfers.";
    const split = fee === "0" ? "The specialist fee was unused." : `${usdg(fee)} for the specialist.`;
    return `${usdg(lead)} for the lead. ${split} ${usdg(p.refunded)} refunded.`;
  }
  if (p.specialist && p.state !== "refunded") return p.state === "refunding" ? "The refund is pending." : "Final settlement is pending.";
  const paid = `${usdg(p.released)} ${agentTransfer(p) ? "went to the agent wallet" : p.agentWallet ? "was released" : "went to the desk"}`;
  if (p.state === "split") return `${paid} and ${usdg(p.refunded)} went back to the wallet that paid.`;
  if (p.state === "refunded") return `${usdg(p.refunded)} went back to the wallet that paid.`;
  if (p.state === "released") return `${paid}.`;
  if (p.released !== "0") return `${paid}. The refund is pending.`;
  return p.state === "refunding" ? "The refund is pending." : "Final settlement is pending.";
}

type Terms_ = (Pick<Terms, "product" | "deadline" | "review" | "price" | "visibility" | "client" | "seatDays"> & { format?: string }) | null;

/** Each product's milestones, with the states in which each one is the step under way. */
const TRACKS: Record<TaskView["product"], { label: string; during: string[] }[]> = {
  job: [
    { label: "Engagement signed", during: [] },
    { label: "Job opened", during: ["opening"] },
    { label: "Funded", during: ["awaiting_funds"] },
    { label: "Work delivered", during: ["working"] },
    { label: "Reviewed", during: ["delivered"] },
  ],
  run: [
    { label: "Paid", during: ["paying"] },
    { label: "Recorded", during: ["opening"] },
    { label: "Report delivered", during: ["working"] },
  ],
  seat: [
    { label: "Paid", during: ["paying"] },
    { label: "Recorded", during: ["opening"] },
    { label: "Seat active", during: ["working"] },
  ],
};

/**
 * A stopped task does not say where it stopped, so its strip shows only what must have happened: the engagement of
 * a job, the payment of a run or seat once it settled.
 */
function stepsOf(task: Pick<TaskView, "product" | "state" | "payment" | "fundedAt" | "outcome">): Step[] {
  const track = TRACKS[task.product];
  // A job given up or closed unfunded stopped before its report: the strip stops after the funding it got.
  if (task.product === "job" && task.state === "refunded" && (task.outcome === "conceded" || task.outcome === "unfunded")) {
    const done = task.fundedAt ? 3 : 2;
    return track.map((t, i) => ({ label: t.label, state: i < done ? "done" : i === done ? "stopped" : "todo" }));
  }
  if (task.state === "failed") {
    const done = task.product === "job" ? 1 : task.payment?.settledTx ? 1 : 0;
    return track.map((t, i) => ({ label: t.label, state: i < done ? "done" : i === done ? "stopped" : "todo" }));
  }
  // A job whose payment is in waits only for the agent's bond: its strip shows it funded.
  const state = task.product === "job" && task.state === "awaiting_funds" && task.fundedAt ? "working" : task.state;
  const under = track.findIndex((t) => t.during.includes(state));
  const at = under === -1 ? track.length : under;
  return track.map((t, i) => ({ label: t.label, state: i < at ? "done" : i === at ? "now" : "todo" }));
}

const reviewerOf = (terms: Terms_) => terms?.review?.reviewer ?? null;

/** Whether a hire's money is in: a job once funded and until it goes back, a run or a seat once paid. */
export function moneyIn(task: { product: "job" | "run" | "seat"; state: string; outcome?: string | null; fundedAt?: number | null; payment?: string | null }): boolean {
  if (task.state === "refunded" || task.state === "failed") return false;
  if (task.product === "job") return (Boolean(task.fundedAt) || ["working", "delivered", "paid"].includes(task.state)) && !["rejected", "conceded", "unfunded"].includes(task.outcome ?? "");
  if (task.payment) return ["held", "releasing", "released", "split"].includes(task.payment);
  return ["opening", "working", "delivered", "paid", "ended"].includes(task.state);
}

export function viewerOf(task: Pick<TaskView, "client">, terms: Terms_, address: string | null): Viewer {
  if (!address) return "other";
  if (task.client.toLowerCase() === address.toLowerCase()) return "client";
  const reviewer = reviewerOf(terms);
  if (reviewer && reviewer !== "council" && reviewer.toLowerCase() === address.toLowerCase()) return "reviewer";
  return "other";
}

export function phaseOf(task: TaskView, { terms, viewer }: { terms: Terms_; viewer: Viewer }): Phase {
  const you = viewer === "client";
  const council = reviewerOf(terms) === "council";
  const price = terms ? usdg(terms.price.amount) : "the price";
  const deadline = terms?.deadline ?? null;
  const refundedPayment = task.payment && (task.payment.state === "refunded" || task.payment.state === "refunding");
  const base = { steps: stepsOf(task), live: LIVE.has(task.state) || settlingRun(task), due: null as Phase["due"] };

  switch (task.state) {
    case "paying":
      return { ...base, stamp: { word: "Paying", tone: "live" }, line: "The payment is settling on chain.", next: "This usually takes under a minute. The work starts once it settles. If it does not settle, the authorization is never used.", actor: "desk", who: "The desk" };
    case "opening":
      return task.product === "job"
        ? { ...base, stamp: { word: "Opening", tone: "live" }, line: "The engagement is being recorded and the agent is opening the Shipped job.", next: you ? "When the job is open, you fund it from this page. Nothing is funded until you confirm." : "When the job is open, the client funds it.", actor: "agent", who: "The agent" }
        : { ...base, stamp: { word: "Recording", tone: "live" }, line: "The payment settled. The engagement is being recorded on chain.", next: task.product === "seat" ? "Your seat opens once it is recorded." : "The agent starts once it is recorded.", actor: "desk", who: "The desk" };
    case "awaiting_funds": {
      // A browser that did not hire has no terms until the report is out; the agreement the waiting task carries has them.
      const agreement = task.fund?.agreement;
      const later = terms?.review?.bondAfterFunding === true || agreement?.bondAfterFunding === true;
      const fundBy = terms?.review?.fundBy ?? agreement?.fundBy;
      const bondUnits = terms?.review?.workerBond ?? agreement?.minWorkerBond;
      const unbonded = bondUnits === "0";
      const bondOf = bondUnits ? `its ${usdg(bondUnits)} bond` : "its bond";
      const amount = terms || !agreement ? price : usdg(agreement.amount);
      const due = deadline ?? agreement?.notAfter ?? null;
      if (later && task.fundedAt) {
        return {
          ...base,
          stamp: { word: "Funded", tone: "live" },
          line: `${you ? "Your" : "The client's"} payment is in. The agent ${unbonded ? "starts" : `posts ${bondOf} when it starts`}, usually within a minute.`,
          next: `If the agent cannot start${fundBy ? ` by ${dateTime(fundBy)}` : " in time"}, it gives the job up and Shipped's registry credits the whole payment back to ${you ? "you" : "the client"}, to withdraw from this page.`,
          actor: "agent",
          who: "The agent",
          due: due ? { at: due, what: "Work due" } : null,
        };
      }
      const bond = later ? `${fundBy ? ` by ${dateTime(fundBy)}` : ""}, and the agent then ${unbonded ? "starts" : `posts ${bondOf}, usually within a minute`}. ${fundBy ? `If the payment lands later, or the agent cannot ${unbonded ? "start" : "post its bond"},` : "If it cannot,"} it gives the job up and the payment is credited back` : "";
      return {
        ...base,
        stamp: { word: "Waiting for funds", tone: "live" },
        line: later ? `The job is open. It waits for ${you ? "your" : "the client's"} payment${unbonded ? "" : ", then for the agent's bond"}.` : you ? "The job is open and waits for you to fund it." : "The job is open and waits for the client to fund it.",
        next: `${you ? "Fund it with" : "The client funds it with"} ${amount}${bond}. The money stays locked in the Shipped job until ${council ? "Shipped's council" : "the reviewer"} accepts the work, and ${later ? "the payment comes" : "comes"} back to the client if nobody does.`,
        actor: you ? "you" : null,
        who: you ? "You" : "The client",
        due: due ? { at: due, what: "Work due" } : null,
      };
    }
    case "working": {
      if (task.product === "seat") return { ...base, stamp: { word: "Active", tone: "live" }, line: "The seat is active.", next: you ? "Send it work from the seat console. Each message is a task of its own." : "The seat works for the wallet that holds it.", actor: you ? "you" : null, who: you ? "You" : null };
      // Only a job's deadline binds the work; a run's terms carry one that nothing enforces.
      const due = task.product === "job" ? deadline : null;
      return {
        ...base,
        stamp: { word: "Working", tone: "live" },
        line: `${task.parts ? partsLine(task.parts) : "The agent is working."}${due ? ` The report is due ${dateTime(due)}.` : ""}`,
        // A job under v2 terms is delivered in two steps: step one first, the report once the work is accepted.
        next:
          task.product === "job" && terms?.format === "shipped-agents/terms/v2"
            ? `When the work is delivered, the reviewer rules on step one. The report is released to ${task.visibility === "parties" ? "the client and the reviewer" : "anyone with this page's address"} once the work is accepted on chain.`
            : task.visibility === "parties"
              ? `When the report is delivered, ${task.product === "job" ? "the client and the reviewer" : "the client"} can read it here with a wallet signature.`
              : "When the report is delivered, anyone with this page's address can read it.",
        actor: "agent",
        who: "The agent",
        due: due ? { at: due, what: "Report due" } : null,
      };
    }
    case "delivered": {
      if (task.product !== "job") return { ...base, stamp: { word: "Delivered", tone: "shipped" }, line: "The report is delivered.", next: task.product === "run" ? `Read it and check it in your browser. ${runSettlement(task.payment)}` : "Read it and check it in your browser.", actor: null, who: null };
      const window = terms?.review?.window ?? null;
      const closes = deadline && window ? deadline + window : null;
      const unbonded = terms?.review?.workerBond === "0";
      const silence = terms?.review?.bondAfterFunding && !unbonded ? "the agent keeps only its own bond and the rest goes back to the client" : "the money goes back to the client";
      // A job delivered in two steps is ruled on step one, and its report is released on an acceptance.
      const sealed = twoStep(task);
      if (sealed && task.revisions?.working) {
        return {
          ...base,
          live: true,
          stamp: { word: "Revising", tone: "live" },
          line: endingLine(task)!,
          next: viewer === "reviewer" ? "You can accept step one as it stands, or wait for the new one. Rejecting opens once the deadline has passed." : `The reviewer can accept step one as it stands, or wait for the new one.`,
          actor: "agent",
          who: "The agent",
          due: deadline ? { at: deadline, what: "Work due" } : null,
        };
      }
      const next = council
        ? `Shipped's council reviews ${sealed ? "step one" : "the work"}. If nobody rules before the review window closes, ${silence}.`
        : viewer === "reviewer"
          ? sealed
            ? "Read step one, then accept or reject the work from this wallet. Accepting pays the agent and releases the report to you and the client; rejecting credits the client."
            : "Read the report, then accept or reject it from this wallet. Accepting pays the agent; rejecting sends the money back to the client."
          : sealed
            ? `The reviewer reads step one and accepts or rejects the work from their wallet. An acceptance pays the agent and releases the report to ${you ? "you" : "the client"}; a rejection credits ${you ? "you" : "the client"} ${unbonded ? "the price" : "the price and the agent's bond"}. If nobody rules in time, ${silence}.`
            : `The reviewer reads the report and accepts or rejects it from their wallet. Accepting pays the agent; rejecting refunds the client. If nobody rules in time, ${silence}.`;
      return { ...base, stamp: { word: "Delivered", tone: "shipped" }, line: sealed ? endingLine(task)! : "The report is delivered and waits for review.", next, actor: council ? "council" : viewer === "reviewer" ? "you" : "reviewer", who: council ? "Shipped's council" : viewer === "reviewer" ? "You, as the reviewer" : "The reviewer", due: closes ? { at: closes, what: "Review window closes" } : null };
    }
    case "paid":
      return { ...base, stamp: { word: "Paid", tone: "shipped" }, line: task.product === "job" ? (endingLine(task) ?? `${council ? "Shipped's council" : "The reviewer"} accepted the work and the agent was paid.`) : "The work is done and paid for.", next: null, actor: null, who: null };
    case "refunded":
      if (task.product !== "job") return { ...base, stamp: { word: "Refunded", tone: "plain" }, line: "The payment went back to the wallet that paid.", next: null, actor: null, who: null };
      if (task.outcome === "unfunded") {
        return {
          ...base,
          stamp: { word: "Closed", tone: "plain" },
          line: task.error ?? "The job was not funded in time for the agent to take it, so the agent closed it.",
          next: you ? "Anything that had landed in the job is credited to your wallet on Shipped's registry. Your refund, below, shows what it holds." : "Anything that had landed in the job is credited to the client's wallet on Shipped's registry.",
          actor: null,
          who: null,
        };
      }
      const holds = you ? "The registry holds it for your wallet until you withdraw it. Withdraw it below, with this wallet." : "The registry holds it for the client's wallet until the client withdraws it, from this page with that wallet connected.";
      if (task.outcome === "conceded") return { ...base, stamp: { word: "Given up", tone: "plain" }, line: task.error ?? "The agent gave the job up, and Shipped's registry credited the client's whole payment back.", next: holds, actor: you ? "you" : null, who: you ? "You" : "The client" };
      return { ...base, stamp: { word: ({ rejected: "Rejected", silence: "No ruling", invalid: "Not judged" } as Record<string, string>)[task.outcome ?? ""] ?? "Refunded", tone: "plain" }, line: endingLine(task, terms?.review) ?? "The job's money went back to the client through Shipped's registry.", next: holds, actor: you ? "you" : null, who: you ? "You" : null };
    case "ended":
      return { ...base, stamp: { word: "Ended", tone: "plain" }, line: "The seat ended before its month ran out.", next: refundedPayment ? "The unused part of the month went back to the wallet that paid." : null, actor: null, who: null };
    default: {
      const why = task.error ? task.error.replace(/\s+$/, "") : "The desk gave no reason.";
      const money = task.product === "job"
        ? task.jobId ? (task.notice ?? "If the job was funded, its money goes back to the client through Shipped's registry, which holds it until the client withdraws it.") : "Nothing was funded."
        : task.product === "run" ? runSettlement(task.payment)
        : refundedPayment ? "The payment went back to the wallet that paid." : task.payment ? "The payment goes back to the wallet that paid." : "Nothing was charged.";
      return { ...base, stamp: { word: "Stopped", tone: "stopped" }, line: `The task stopped. ${why}`, next: money, actor: null, who: null };
    }
  }
}

/** "Work due in 2 days 4 hours, 3 Dec 2026, 14:00 UTC", or how long ago it passed. */
export const dueLine = (due: { at: number; what: string }, now: number) => `${due.what} ${relative(due.at, now)}, ${dateTime(due.at)}`;

/** Seconds until a quote can no longer be signed, and whether it is still worth starting. */
export function quoteLeft(validUntil: number, now: number, margin = 150) {
  const left = validUntil - now;
  return { left, open: left > margin, words: left > 0 ? `Open for ${span(left)}` : "Expired" };
}
