/**
 * Every error the client throws is a ShippedError. Its message says what happened and what to do next, in words a
 * person can act on; `code` is stable to branch on.
 */
export class ShippedError extends Error {
  readonly code: string;
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** The desk answered and said no. `code` and the message are the desk's own. */
export class DeskRefusal extends ShippedError {
  readonly status: number;
  /** Seconds the desk asked to wait before trying again, when it said. */
  readonly retryAfter: number | null;
  /** Figures the desk sent beside its message, such as `earliestDeadline` when the agent could not take a job by its deadline. */
  readonly facts: Record<string, number | string>;
  constructor(status: number, code: string, message: string, retryAfter: number | null = null, facts: Record<string, number | string> = {}) {
    super(code, message);
    this.status = status;
    this.retryAfter = retryAfter;
    this.facts = facts;
  }
}

/** Too many requests: wait `retryAfter` seconds. */
export class RateLimited extends DeskRefusal {}

/**
 * The desk could not be reached, or kept answering that it is restarting, after every retry. `desk` is the address
 * tried and `why` what happened there, for a caller that words it with where the address came from.
 */
export class Unreachable extends ShippedError {
  desk = "";
  why = "";
}

/** The quote ran out, or is too close to running out to sign. Ask for a new one; nothing was charged. */
export class QuoteExpired extends ShippedError {}

/** A check the client makes before it signs or pays found something that does not match. Nothing was signed. */
export class CheckFailed extends ShippedError {
  readonly check: string;
  constructor(check: string, message: string) {
    super("check_failed", message);
    this.check = check;
  }
}

/**
 * The report of a job delivered in two steps is held until the chain shows the work accepted. `state` is `releasing`
 * once the job is accepted on chain and the desk has yet to release the report, and `sealed` otherwise; `stepOne` is
 * where step one, what the reviewer rules on, is read.
 */
export class Sealed extends ShippedError {
  readonly state: "sealed" | "releasing";
  readonly stepOne: string;
  constructor(state: "sealed" | "releasing", stepOne: string, message: string) {
    super("sealed", message);
    this.state = state;
    this.stepOne = stepOne;
  }
}

/** The confirm callback said no. Nothing was signed or paid. */
export class Declined extends ShippedError {
  constructor(message = "Stopped before signing: the step was not confirmed. Nothing was signed or paid.") {
    super("declined", message);
  }
}

/** A payment would go over the spending limit the caller set. Nothing was signed or paid. */
export class OverLimit extends ShippedError {
  readonly limit: bigint;
  readonly wanted: bigint;
  constructor(limit: bigint, wanted: bigint, message: string) {
    super("over_limit", message);
    this.limit = limit;
    this.wanted = wanted;
  }
}
