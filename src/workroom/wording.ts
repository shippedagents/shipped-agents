/**
 * What a workroom hire's client reads about the record, the checks and what went wrong, word for word wherever it is
 * shown: the report, the envelope, the terms, the task page, the CLI. No Node-only import, for the web app.
 */

/** The record's sentence: all a workroom hire claims of its record, in the report and wherever the record is described. */
export const RECORD = "The record shows every command the desk ran and what it printed during this run; rerunning may differ, and the work is checked by your own tests on the delivered files.";

/** Beside the record's sentence, wherever it appears. */
export const REPORTED = "Exit codes, signals and timings in the record are as the workroom reported them.";

/** What a job's acceptance checks decide, in its terms and its report. */
export const EVIDENCE = "The acceptance checks are evidence for the reviewer. The reviewer's ruling decides the payment.";

/** Why a task fails when its workroom never started. */
export const NEVER_STARTED = "The workroom for this work could not be started, so the agent could not do the work.";

/** Why a task fails when its workroom was lost with the files in it. */
export const LOST = "The workroom failed during the work and its files could not be recovered, so the agent could not finish. The commands that ran are in the record.";

/** The delivered files, when they were over the archive's limit. */
export const overCap = (maxBytes: number) => `The delivered files were over the ${mib(maxBytes)} limit and are not attached.`;

/** Acceptance checks that could not be run, with the reason from the failure cases. */
export const checksNotRun = (reason: string) => `The acceptance checks could not be run (neither passed nor failed). ${reason}`;

/** Some of a job's acceptance checks ran and some could not, with the reason. */
export const someNotRun = (reason: string) => `Some acceptance checks could not be run (neither passed nor failed). ${reason}`;

/** A check whose workroom stopped while it ran: neither passed nor not run. Those after it were not run. */
export const stoppedWhile = (position: number, later: boolean) => `The workroom stopped while check ${position} ran. Check ${position} is recorded as stopped, which is neither a pass nor a fail${later ? ", and the checks after it were not run" : ""}.`;

/** The most input files one hire takes, and their size in all: the workroom keeps a little of its 256 MiB for the checks. */
export const INPUT_FILES_MAX = 20;
export const INPUT_BYTES_MAX = 255 * 1024 * 1024;
/** What a client wallet may hold in input files across its quotes not yet accepted. */
export const WALLET_INPUT_BYTES = 256 * 1024 * 1024;
/**
 * What the quotes asked from one network address (an IPv4 address, or an IPv6 /64) may hold in input files while not
 * yet accepted, whatever wallets they name: so fresh wallets made by one caller cannot fill the desk's room for files.
 */
export const CALLER_INPUT_BYTES = 512 * 1024 * 1024;
/** The most acceptance checks a job names, and the longest one may run. */
export const CHECKS_MAX = 5;
export const CHECK_SECONDS_MAX = 600;

/** What a job's acceptance checks leave before its deadline, in seconds: time to store the report and post its evidence. */
export const CHECKS_RESERVE = 300;

/**
 * The time the desk allows, in seconds, to open the checks' workroom, send it the client's files and unpack the
 * delivered files: a minute to open, and a second a MiB for each transfer.
 */
export const checksSetup = (inputBytes: number, archiveBytes: number) => 60 + Math.ceil(inputBytes / (1024 * 1024)) + Math.ceil(archiveBytes / (1024 * 1024));

/**
 * All that a job's acceptance checks may take after its work, in seconds: their setup, the wait for a machine to open
 * their workroom on (`wait`, a runner hire's), and every check's full time. None without checks.
 */
export const checksSeconds = (checks: readonly { timeoutSeconds: number }[], inputBytes: number, archiveMax: number, wait = 0) => (checks.length ? checksSetup(inputBytes, archiveMax) + wait + checks.reduce((sum, c) => sum + c.timeoutSeconds, 0) : 0);

/** The longest one input file's upload may take, in seconds: a minute, and a second a MiB. */
export const uploadSeconds = (bytes: number) => 60 + Math.ceil(bytes / (1024 * 1024));

/** The header an upload carries the client's signature over the quote in: the one it sends to accept or pay. */
export const SIGNATURE_HEADER = "x-engagement-signature";

/** A size in MiB as the client reads it: "256 MiB", "1.5 MiB". */
export function mib(bytes: number): string {
  const n = bytes / (1024 * 1024);
  return `${Number.isInteger(n) ? n : n.toFixed(1)} MiB`;
}

/** A file's size as the client reads it, in bytes, KiB or MiB. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MiB`;
}
