// The requests a run made, read from its transcript: what was sent and what came back, each numbered as the run's
// report numbers it. The panel's combined report and a run's own report read them the same way. No Node-only import,
// for readers in a browser.
import type { Line, Step } from "./lines.ts";

/** An offer a 402 made, as the desk recorded it beside the seller's own terms. */
export interface Offered {
  /** The amount in the token's own unit, such as "0.001 USDC", or null for a token the desk does not know. */
  amount: string | null;
  /**
   * The amount in the token's smallest unit, as the 402 gave it: the product's own number, decoded from its 402, so it
   * counts as what the product asked. `amount` is the desk's reading of it.
   */
  units: string;
  asset: string;
  network: string;
  /** The network's name, such as "Base", or null for one the desk does not know. */
  chain: string | null;
  /** Null for a payee the desk does not name: one its policy refuses. */
  payTo: string | null;
  scheme: string;
  maxTimeoutSeconds: number | null;
}

/** A payment a request made, as the request's result records it. */
export interface Paid {
  amount: string;
  chain: string;
  to: string;
  status: string;
  tx: string | null;
  /** The offer the payment took. Absent from results recorded before it was kept. */
  scheme?: string;
  asset?: string;
  /**
   * The amount signed for, in the token's smallest unit: the ledger's own figure for the authorization the wallet
   * signed, so it counts as what was paid. `amount` is the same in the token's unit.
   */
  units?: string;
  /**
   * Why the seller said the payment failed, when it said so: the seller's free text, at most 120 characters. Shown
   * only as the seller's words, never taken as a fact about the payment; the ledger and the chain say what happened.
   */
  reason?: string | null;
}

/** Why a 402 went unpaid when it did, as the code that declined it decided: one kind a report can name. */
export interface Declined {
  kind: "funds" | "network" | "token" | "scheme" | "terms" | "call_cap" | "task_cap" | "day_cap" | "probe" | "payee" | "signer";
  /** The offer the reason is about: its amount as the desk writes it, or null for a token it does not know, and its network. */
  amount: string | null;
  chain: string | null;
  /** For funds: what the wallet held on that network. */
  held?: string;
  /** For terms: the offer was a call at no charge, and the seller had answered one with 402 earlier in the run. */
  freeRefused?: boolean;
}

/** A paid 402 as the product sent it: its decoded PAYMENT-REQUIRED header and the answer itself. */
export interface Challenge {
  /** The product's own JSON, as decoded: shown only as the product's bytes, quoted as such, and never read as a fact. */
  required: unknown;
  status: number;
  contentType: string | null;
  body: string | null;
  truncated: boolean;
}

/** An answer's length, kept when the record holds only its first part. */
export interface Length {
  characters: number;
  /** False when the download itself stopped short, so the answer is longer still. */
  whole: boolean;
}

export interface Exchange {
  /** Its place among every request the agent asked for, sent or not. */
  n: number;
  /** Its number in a run's report: set when it reached the product or the product's robots.txt kept it back. */
  request: number | null;
  /** The tool call that made it. */
  call: string;
  method: string;
  url: string;
  /** The headers as they were sent, where the result records them, else as the agent asked for them. */
  headers: Record<string, string>;
  /** The body the agent sent. */
  sent: string | null;
  /** The product's answer; 402 for a payment the run could not make. Null when nothing came back. */
  status: number | null;
  contentType: string | null;
  location: string | null;
  body: string | null;
  /** What stands in for a body the record does not show, such as an image's size. */
  note: string | null;
  /** The record holds only the answer's first part. */
  truncated: boolean;
  length: Length | null;
  paid: Paid | null;
  /** Why the run did not pay what a 402 asked. */
  refused: string | null;
  declined: Declined | null;
  challenge: Challenge | null;
  asked: string[];
  offers: Offered[];
  /** The code of a request that got no answer. */
  error: string | null;
  detail: string | null;
}

/**
 * Failures of a request sent, or tried, toward the product: its 402 came back and waits for funds, it timed out or
 * broke off, or its host did not resolve or take the connection (the report lists those as no answer: the product's
 * team should know).
 */
const UNANSWERED = new Set(["waiting_for_funds", "timeout", "connect_failed", "dns_failed", "bad_response", "payment_unknown"]);

/**
 * Whether a request's result gets a number in a run's report: it was sent, or tried, toward the product, or the
 * product's own robots.txt kept it from being sent. A refusal before anything left the desk (a host outside the
 * product's site, a bad input, a spent budget) is the run's own and gets none, as does a call a restart cut off before
 * it paid, since whether it was sent is not known. One cut off after it paid was answered with a 402: it is numbered.
 */
export function numbered(ok: boolean, output: unknown): boolean {
  const o = (output ?? {}) as { interrupted?: unknown; paid?: unknown; error?: unknown; detail?: unknown };
  if (ok) return o.interrupted !== true || (o.paid !== null && o.paid !== undefined);
  if (o.error === "blocked_host") return /robots\.txt/.test(String(o.detail ?? ""));
  return UNANSWERED.has(String(o.error));
}

type Output = {
  request?: unknown;
  status?: unknown;
  contentType?: unknown;
  location?: unknown;
  body?: unknown;
  note?: unknown;
  truncated?: unknown;
  length?: Length;
  paid?: Paid | null;
  refused?: unknown;
  declined?: Declined | null;
  challenge?: Challenge;
  sent?: { headers?: Record<string, string> };
  asked?: string[];
  offers?: Offered[];
  error?: unknown;
  detail?: unknown;
  answer?: { status?: number; body?: string | null; contentType?: string | null; location?: string | null; note?: string; truncated?: boolean; length?: Length };
};

const text = (v: unknown) => (typeof v === "string" ? v : null);

/** Every request an `http_request` call asked for, in order, with what came back. */
/**
 * What a request's 402 asked and what became of it, as the desk records and renders them: each offer's amount, units,
 * asset, network, chain, payee and scheme; the terms as the run described them; the payment made, or what the wallet
 * held when none could be.
 */
export function termsOf(x: Exchange): string {
  const paid = x.paid ? [x.paid.amount, x.paid.chain, x.paid.to, x.paid.scheme ?? "", x.paid.units ?? "", x.paid.asset ?? ""] : [];
  const declined = x.declined ? [x.declined.amount ?? "", x.declined.chain ?? "", x.declined.held ?? ""] : [];
  return [...x.offers.flatMap((o) => [o.amount ?? "", o.units, o.asset, o.network, o.chain ?? "", o.payTo ?? "", o.scheme]), ...x.asked, ...paid, ...declined].filter(Boolean).join("\n");
}

export function exchangesOf(lines: readonly (Step | Line)[]): Exchange[] {
  const calls = new Map<string, { method: string; url: string; headers: Record<string, string>; sent: string | null }>();
  const out: Exchange[] = [];
  let count = 0;
  for (const line of lines) {
    if (line.type === "tool_call" && line.name === "http_request") {
      const input = (line.input ?? {}) as { method?: string; url?: string; headers?: Record<string, string>; body?: string };
      calls.set(line.id, { method: (input.method ?? "GET").toUpperCase(), url: input.url ?? "", headers: input.headers ?? {}, sent: input.body ?? null });
    }
    if (line.type !== "tool_result" || line.name !== "http_request") continue;
    const call = calls.get(line.id);
    if (!call) continue;
    const o = (line.output ?? {}) as Output;
    const waiting = !line.ok && o.error === "waiting_for_funds";
    // A result recorded before requests were numbered is numbered here by the same rule.
    const request = numbered(line.ok, o) ? (typeof o.request === "number" ? o.request : count + 1) : null;
    if (request !== null) count = request;
    const answer = line.ok ? o : (o.answer ?? {});
    out.push({
      n: out.length + 1,
      request,
      call: line.id,
      method: call.method,
      url: call.url,
      headers: o.sent?.headers ?? call.headers,
      sent: call.sent,
      status: line.ok ? (typeof o.status === "number" ? o.status : null) : waiting ? 402 : null,
      contentType: text(answer.contentType),
      location: text(answer.location),
      body: text(answer.body),
      note: text(answer.note),
      truncated: answer.truncated === true,
      length: answer.length ?? null,
      paid: line.ok && o.paid ? { ...o.paid, amount: String(o.paid.amount ?? ""), to: String(o.paid.to ?? ""), status: String(o.paid.status ?? ""), tx: o.paid.tx ?? null } : null,
      refused: line.ok ? text(o.refused) : null,
      declined: o.declined ?? null,
      challenge: o.challenge ?? null,
      asked: o.asked ?? [],
      offers: o.offers ?? [],
      error: line.ok ? null : String(o.error ?? "error"),
      detail: line.ok ? null : text(o.detail),
    });
  }
  return out;
}
