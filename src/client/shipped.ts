import { CallsError } from "@shippedcalls/sdk";
import type { Transport } from "viem";
import { formatTime } from "./checks.ts";
import { CheckFailed, Declined, ShippedError } from "./errors.ts";

/** What a call to Shipped's job registry was for: it decides what the error says did not happen. */
export type JobStep = "read" | "fund" | "rule" | "withdraw";

const UNDONE: Record<JobStep, string> = {
  read: "Nothing was sent.",
  fund: "Nothing was funded.",
  rule: "No ruling was sent.",
  withdraw: "Nothing was withdrawn.",
};

const AGAIN: Record<JobStep, string> = {
  read: "Reading it again is safe.",
  fund: "Running the hire again reads the job first and never funds it twice.",
  rule: "Running it again reads the job first and never sends a second ruling.",
  withdraw: "A second withdrawal reads what is owed first.",
};

/** The SDK's codes for a job that no longer matches what the client agreed to, raised when funding checks it again. */
const MISMATCH = new Set(["not_open", "no_reviewers", "reviewer_not_agreed", "backup_not_agreed", "panel_not_agreed", "refund_elsewhere", "wrong_worker", "pays_on_silence", "has_check", "allows_partial", "wrong_asset", "wrong_amount", "bond_too_small", "bond_not_agreed", "bond_missing", "fee_too_high", "deadline_too_soon", "deadline_too_late"]);

/** EIP-1193 codes a wallet answers with when it does not send: declined, not allowed, unsupported, disconnected, busy. */
const WALLET_CODES = new Set([4001, 4100, 4200, 4900, 4901, -32002]);

const codeOf = (error: unknown) => {
  for (let e = error as { code?: unknown; cause?: unknown } | undefined, depth = 0; e && depth < 8; e = e.cause as typeof e, depth++) {
    if (typeof e.code === "number") return e.code;
  }
  return null;
};

/**
 * The wallet's transport, with the last refusal it answered kept: the Shipped SDK reports any failure it cannot name
 * as an unreachable chain, and this is how a declined transaction is told apart.
 */
export function watched(transport: Transport) {
  let refusal: unknown = null;
  const wrapped: Transport = (params) => {
    const inner = transport(params);
    const request = (async (args: never, options: never) => {
      try {
        return await inner.request(args, options);
      } catch (error) {
        if (WALLET_CODES.has(codeOf(error) ?? 0)) refusal = error;
        throw error;
      }
    }) as typeof inner.request;
    return { ...inner, request };
  };
  return {
    transport: wrapped,
    /** The wallet's refusal since the last call, cleared as it is read. */
    take() {
      const last = refusal;
      refusal = null;
      return last;
    },
  };
}

export interface JobContext {
  step: JobStep;
  /** The wallet the call was made from. */
  address: string;
  jobId?: string | null;
  /** The job's deadline, unix seconds, for a rejection sent too early. */
  deadline?: number | null;
  /** What the wallet refused during the call, from `watched`. */
  refusal?: unknown;
}

/** An error from the Shipped SDK as this client's own, saying what did not happen and what to do. Others pass through. */
export function jobError(error: unknown, { step, address, jobId = null, deadline = null, refusal = null }: JobContext): unknown {
  if (!(error instanceof CallsError)) return error;
  const undone = UNDONE[step];
  const job = jobId ? `job ${jobId}` : "the job";
  const own = (code: string, message: string) => new ShippedError(code, message, { cause: error });
  if (refusal && (error.code === "rpc_unavailable" || error.code === "unknown")) {
    if (codeOf(refusal) === 4001) return new Declined(`You declined in your wallet. ${undone}`);
    return new ShippedError("wallet_refused", `The wallet did not send the transaction. ${undone} Open it, check it is unlocked and on Robinhood Chain, and try again.`, { cause: refusal });
  }
  switch (error.code) {
    case "insufficient_funds":
      return own("no_gas", `${address} has too little ETH for gas on Robinhood Chain. ${undone} Add a little ETH to it and run this again.`);
    case "insufficient_usdg": {
      const [, has, needs] = /holds ([\d.]+) USDG, and this needs ([\d.]+) USDG/.exec(error.message) ?? [];
      return own("no_usdg", `${has ? `${address} holds ${has} USDG, and funding ${job} needs ${needs} USDG.` : `${address} holds too little USDG to fund ${job}.`} ${undone} Add USDG to it and run the hire again.`);
    }
    case "rpc_unavailable":
      return own("chain_unavailable", `Robinhood Chain did not answer on any RPC endpoint. ${undone} Try again in a minute, or through another RPC endpoint.`);
    case "receipt_unknown": {
      const hash = /0x[0-9a-fA-F]{64}/.exec(error.message)?.[0];
      return own("receipt_unknown", `${hash ? `Transaction ${hash} was sent` : "A transaction was sent"}, and its receipt could not be read. Check it on the explorer before you try again. ${AGAIN[step]}`);
    }
    case "wrong_chain": {
      const served = /serves chain (\d+)/.exec(error.message)?.[1];
      return own("wrong_chain", `The RPC endpoint serves ${served ? `chain ${served}` : "another chain"}, not Robinhood Chain. ${undone} Use an endpoint for Robinhood Chain.`);
    }
    case "bad_job_id":
    case "not_a_job":
    case "UnknownDeed":
      return new CheckFailed("job", `The desk names ${job}, and Shipped's registry has no such job. ${undone}`);
    case "already_funded":
      return own("already_funded", `Job ${jobId} is already funded. ${undone}`);
    case "over_cap":
      return new CheckFailed("job", `Funding ${job} would lock more than the price you signed for. ${undone}`);
    case "NotOpen":
      return own("job_closed", `${step === "fund" ? `Job ${jobId} is closed: it was ruled on or refunded.` : `Job ${jobId} was already ruled on or refunded.`} ${undone}`);
    case "TooEarly":
      return own("too_early", `Before the deadline the reviewer can only accept. ${undone}${deadline ? ` Reject ${job} after ${formatTime(deadline)}.` : ""}`);
    case "WindowClosed":
      return own("window_closed", `The review window of ${job} has closed, so it can no longer be ruled on. ${undone} Anyone can now refund the client.`);
    case "NotVerifier":
      return own("not_reviewer", `Only the reviewer wallet of ${job} can rule on it, and this is ${address}. ${undone}`);
    case "NothingOwed":
      return own("nothing_owed", `Shipped's registry owes ${address} no USDG. ${undone}`);
    case "TransferMismatch":
    case "SafeERC20FailedOperation":
      return own("transfer_refused", `The USDG transfer to Shipped's registry was refused. ${undone} Check that ${address} holds the price in USDG, then run the hire again.`);
    case "reverted":
      return own("chain_refused", `The transaction failed on chain. ${undone} ${AGAIN[step]}`);
    case "unknown":
      return own("chain_refused", `The call to Shipped's registry did not go through. ${undone} ${AGAIN[step]}`);
  }
  if (MISMATCH.has(error.code)) return new CheckFailed("job", `Job ${jobId} on chain does not match the terms you signed: ${error.message.replace(/^Not funded\.\s*/, "")} ${undone}`);
  return own("chain_refused", `Shipped's registry refused this (${error.code}). ${undone}`);
}
