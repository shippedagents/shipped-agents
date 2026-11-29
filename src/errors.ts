/** An error a client can act on: `detail` is shown to them as written, so it says what to do next. */
export class DeskError extends Error {
  readonly code: string;
  readonly status: number;
  /** Seconds to wait before trying again, sent as Retry-After. */
  readonly retryAfter: number | null;
  constructor(status: number, code: string, message: string, retryAfter: number | null = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}
