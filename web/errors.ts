import { CheckFailed, Declined, DeskRefusal, OverLimit, QuoteExpired, RateLimited, ShippedError, Unreachable } from "../src/client/errors.ts";

export type Problem = {
  kind: "declined" | "wallet" | "check" | "desk" | "network" | "expired" | "busy" | "bug";
  title: string;
  detail: string;
  /** Seconds to wait before trying again, when there is something to wait for. */
  wait: number | null;
  /** The desk's code or the client's check, for support. */
  code: string | null;
};

/** The EIP-1193 code anywhere in an error's cause chain: wallets and viem wrap each other's errors. */
export function walletCode(error: unknown): number | null {
  for (let e = error as { code?: unknown; cause?: unknown } | undefined, depth = 0; e && depth < 8; e = e.cause as typeof e, depth++) {
    if (typeof e.code === "number") return e.code;
  }
  return null;
}

const WALLET: Record<number, Pick<Problem, "title" | "detail">> = {
  4001: { title: "You declined in your wallet", detail: "Nothing was signed or paid. Try again when you are ready." },
  4100: { title: "Your wallet has not allowed this site", detail: "Open your wallet, connect it to this site, then try again." },
  4200: { title: "Your wallet cannot do this step", detail: "It does not support the request this step needs. Try another wallet." },
  4900: { title: "Your wallet is disconnected", detail: "Open your wallet and reconnect it, then try again." },
  4901: { title: "Your wallet is not connected to this chain", detail: "Switch your wallet to the desk's chain, then try again." },
  [-32002]: { title: "Your wallet has a request waiting", detail: "Open your wallet and answer the request that is already open." },
  [-32603]: { title: "Your wallet reported an error", detail: "Nothing was signed. Check the wallet is unlocked and on the right chain, then try again." },
};

const DESK: Record<string, Pick<Problem, "title" | "detail">> = {
  no_agent: { title: "No agent is free right now", detail: "Every agent that does this work is busy. Ask again in a few minutes; nothing was charged." },
  quote_expired: { title: "This quote has expired", detail: "Quotes are open for an hour. Ask for a new one; nothing was signed or charged." },
  no_wallet: { title: "Connect a wallet first", detail: "This step needs a wallet to sign." },
  // The desk's words for these name request headers and fields; the page says what to do in its own.
  signature_required: { title: "Connect the wallet this belongs to", detail: "This needs a signature from the wallet that holds the hire or the seat. Connect that wallet and try again. Nothing was signed or charged." },
  client_outdated: { title: "Reload this page", detail: "This page is older than the desk. Reload it and try again. Nothing was signed or charged." },
  model_key_public: { title: "A public hire runs on the desk's model", detail: "To use your own Anthropic API key, keep the hire private to its parties and ask again. Nothing was quoted." },
  notice_limit: { title: "Too many email updates today", detail: "This wallet has asked for email updates on as many hires as a day allows. Ask again without an email address, or tomorrow. Nothing was quoted." },
  settlement_pending: { title: "Your payment is still settling", detail: "The payment was sent and is not confirmed yet. It may still land, so do not pay again. Reload this page in a few minutes to see where the hire stands." },
  payment_not_settled: { title: "The payment did not go through", detail: "The payment did not settle. If it still lands, it goes back to the wallet that paid. Ask for a new quote to pay again." },
};

/** Titles for the desk's other refusals. The detail under them is the desk's own message, which says what to do. */
const REFUSED: Record<string, string> = {
  declined: "The desk declined this brief",
  chain_unavailable: "The desk could not reach the chain",
  payments_off: "This desk is not taking payments",
  seat_taken: "Someone took this seat first",
  quote_used: "This quote was already used",
  not_taking_work: "This wallet gets no new quotes",
  not_invited: "This wallet is not invited yet",
  invite_refused: "This invite cannot be used",
  inputs_missing: "Your files have not reached the desk",
  workroom_unavailable: "This desk does not offer workrooms",
  wallet_files_full: "Too many files are waiting",
  no_room: "The desk has no room for files right now",
  uploading: "This file is on its way already",
  no_files: "No files to download",
  secrets_missing: "Your test secrets have not reached the desk",
  runner_unavailable: "The test machine is offline",
  runner_browser_off: "The test machine offers no browser now",
  runner_network_off: "The test machine reaches only the public code hosts now",
  runner_secrets_off: "The test machine takes no test secrets now",
  bad_runner: "The test machine cannot be set up as asked",
  site_unproven: "A site does not name your wallet",
  host_outside_sites: "A host is not under one of your sites",
  runner_needed: "Workrooms on this desk run on the test machine",
  runner_client_limit: "This wallet has reached today's limit of test machine hires",
  runner_desk_limit: "The test machine has taken all its hires for today",
  runner_metered: "A run on the test machine is fixed-price for now",
  no_evidence: "No evidence to download",
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function problemOf(error: unknown): Problem {
  const code = walletCode(error);
  if (error instanceof Declined) return { kind: "declined", title: "Stopped before signing", detail: "Nothing was signed or paid.", wait: null, code: "declined" };
  if (code !== null && WALLET[code]) return { kind: code === 4001 ? "declined" : "wallet", ...WALLET[code]!, wait: null, code: `wallet_${code}` };
  if (error instanceof QuoteExpired) return { kind: "expired", ...DESK.quote_expired!, wait: null, code: error.code };
  // Files are checked after the signature, so for them the detail says what was and was not sent.
  if (error instanceof CheckFailed && error.check === "files") return { kind: "check", title: "Your files were not sent", detail: error.message, wait: null, code: error.check };
  if (error instanceof CheckFailed && error.check === "secrets") return { kind: "check", title: "Your test secrets were not sent", detail: error.message, wait: null, code: error.check };
  // The library's way past a check that could not be made is an option this page does not offer: here it is trying again.
  if (error instanceof CheckFailed && (error.check === "evidence" || error.check === "parts" || error.check === "refund")) return { kind: "check", title: "A check could not be made, so nothing was sent", detail: error.message.replace(/; to accept without that check, [^.]*\./, "."), wait: null, code: error.check };
  if (error instanceof CheckFailed) return { kind: "check", title: "A check failed, so nothing was signed", detail: error.message, wait: null, code: error.check };
  if (error instanceof OverLimit) return { kind: "check", title: "Over your limit", detail: error.message, wait: null, code: error.code };
  // A wallet's daily allowance of email updates is a limit of its own, not a busy desk: it is said in its own words.
  if (error instanceof DeskRefusal && error.code === "notice_limit") return { kind: "desk", ...DESK.notice_limit!, wait: null, code: error.code };
  if (error instanceof RateLimited) return { kind: "busy", title: "Too many requests", detail: `The desk asked to wait${error.retryAfter ? ` ${error.retryAfter} seconds` : ""} before trying again. Nothing was charged.`, wait: error.retryAfter, code: error.code };
  if (error instanceof DeskRefusal) {
    const wait = error.retryAfter;
    if (error.code === "no_agent") return { kind: "busy", ...DESK.no_agent!, wait, code: error.code };
    // The desk's words for these name an API address to follow; the page says what to do in its own.
    if (error.code === "settlement_pending" || error.code === "payment_not_settled" || error.code === "signature_required" || error.code === "client_outdated" || error.code === "model_key_public") return { kind: "desk", ...DESK[error.code]!, wait: null, code: error.code };
    // The engagement is recorded and the job could not open on it, so this quote is spent: only a new one goes on.
    if (error.code === "not_opened") return { kind: "expired", title: "The job could not be opened", detail: error.message, wait: null, code: error.code };
    // The desk's own words name the upload route; the page sends the files itself when the client continues.
    if (error.code === "inputs_missing") return { kind: "desk", title: REFUSED.inputs_missing!, detail: "The hire stopped before it was recorded, and nothing was charged. Continue, and this page sends the files the desk does not have yet.", wait, code: error.code };
    if (error.code === "secrets_missing") return { kind: "desk", title: REFUSED.secrets_missing!, detail: "The hire stopped before it was recorded, and nothing was charged. Continue, and this page sends the test secrets the desk does not have yet.", wait, code: error.code };
    return { kind: error.status === 503 ? "busy" : "desk", title: REFUSED[error.code] ?? "The desk said no", detail: error.message, wait, code: error.code };
  }
  if (error instanceof Unreachable) return { kind: "network", title: "The desk could not be reached", detail: "Check your connection and try again. Trying again is safe: nothing is signed or paid twice.", wait: null, code: error.code };
  if (error instanceof ShippedError) {
    const known = DESK[error.code];
    return { kind: error.code === "wallet_refused" ? "wallet" : "desk", title: known?.title ?? "This step stopped", detail: known?.detail ?? error.message, wait: null, code: error.code };
  }
  if (error instanceof TypeError && /fetch/i.test(error.message)) return { kind: "network", title: "The connection failed", detail: "Check your connection and try again. Trying again is safe.", wait: null, code: "fetch" };
  const chain = (error ?? {}) as { shortMessage?: unknown; name?: unknown };
  if (typeof chain.shortMessage === "string") return { kind: "network", title: "The chain did not take this step", detail: `${chain.shortMessage.replace(/\.?$/, ".")} Try again: a step that already went through is not repeated.`, wait: null, code: typeof chain.name === "string" ? chain.name : null };
  return { kind: "bug", title: "Something went wrong in this page", detail: `${message(error).slice(0, 300)} Reload the page to continue where you were.`, wait: null, code: null };
}

/** True when an error means the reader chose to stop, which is shown calmly rather than as a failure. */
export const isDeclined = (error: unknown) => problemOf(error).kind === "declined";
