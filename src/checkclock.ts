// The time a commissioned run's report checks take, kept back before the run's cutoff so a report sent back can be
// rewritten and read again in time.

/** The longest one reading of a report may take, in seconds. */
export const READING_SECONDS = 150;
/** A reading with less time than this is not run: the code checks alone decide. */
export const READING_FLOOR = 30;
/** What a reading leaves before the cutoff, so the delivery after it still lands. */
export const CUTOFF_MARGIN = 60;
/** One turn for the agent to rewrite a report sent back. */
export const REWRITE_SECONDS = 120;
/** At most this many readings of one report: the first delivery's and the rewrite's. */
export const MAX_READINGS = 2;
/** The time a report's editing pass keeps back, its one more try included, in seconds. */
export const EDIT_SECONDS = 60;
const EDIT_FLOOR = 20;

/** The checks a run's report goes through before it is taken: how many readings, and whether it can be sent back once. */
export interface ReportChecks {
  readings: number;
  rewrite: boolean;
  /** Whether the report taken goes through the editing pass. */
  edit?: boolean;
}

/** The time the checks need before the cutoff: each reading at its limit, one rewrite turn, and the editing pass. */
export function checksReserve({ readings, rewrite, edit = false }: ReportChecks): number {
  return Math.min(readings, MAX_READINGS) * READING_SECONDS + (rewrite ? REWRITE_SECONDS : 0) + (edit ? EDIT_SECONDS : 0);
}

/**
 * The last moment a report can still be sent back: one rewrite, the readings and the margin before the cutoff. A report
 * delivered later is taken as it is, with what its record does not back listed beside it, as a second attempt is.
 */
export const sendBackUntil = (cutoff: number, checks: ReportChecks) => cutoff - checksReserve(checks) - CUTOFF_MARGIN;

/**
 * When a checked run is told to deliver now: a rewrite's time before the last moment a report is sent back, so a report
 * written on the notice still gets its one send-back.
 */
export const deliverBy = (cutoff: number, checks: ReportChecks) => sendBackUntil(cutoff, checks) - REWRITE_SECONDS;

/** The least work a run is given before any checks of its report: a run checked needs that and the checks' reserve. */
export const MIN_RUN = 300;
export const shortestRun = (checks: ReportChecks | null) => MIN_RUN + (checks ? checksReserve(checks) : 0);

/**
 * When the model is told to wrap up: 80% of the way from the start to the cutoff, earlier by the checks' reserve, and
 * never before the start.
 */
export function wrapUpAt(startedAt: number, cutoff: number, reserve = 0): number {
  return Math.max(startedAt, Math.floor(startedAt + (cutoff - startedAt) * 0.8) - reserve);
}

/**
 * A reading's time limit, in seconds: the lesser of READING_SECONDS and the time left before the cutoff less
 * CUTOFF_MARGIN. Null when that is under READING_FLOOR: no reading is run, and the code checks alone decide.
 */
/** The editing pass's time limit, in seconds: as a reading's, with its own share and floor. */
export function editLimit(cutoff: number, now: number): number | null {
  const limit = Math.min(EDIT_SECONDS, cutoff - now - CUTOFF_MARGIN);
  return limit < EDIT_FLOOR ? null : limit;
}

export function readingLimit(cutoff: number, now: number): number | null {
  const limit = Math.min(READING_SECONDS, cutoff - now - CUTOFF_MARGIN);
  return limit < READING_FLOOR ? null : limit;
}
