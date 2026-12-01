/** An error a client can act on: `detail` is shown to them as written, so it says what to do next. */
export class DeskError extends Error {
  readonly code: string;
  readonly status: number;
  /** Seconds to wait before trying again, sent as Retry-After. */
  readonly retryAfter: number | null;
  /** Figures a client can act on without reading `detail`, sent beside it, such as the earliest deadline a job could take. */
  readonly facts: Record<string, number | string>;
  constructor(status: number, code: string, message: string, retryAfter: number | null = null, facts: Record<string, number | string> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
    this.facts = facts;
  }
}
