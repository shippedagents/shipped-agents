import type { DatabaseSync } from "node:sqlite";
import { fallback, getAddress, http, isAddress, zeroAddress, type Address } from "viem";
import { USDG } from "./chain.ts";
import { assetOf, type Registry } from "./chains.ts";
import { CLI } from "./cli-name.ts";
import type { Verdict } from "./client/report.ts";
import type { Deliverable } from "./envelope.ts";
import { DeskError } from "./errors.ts";
import type { Logger } from "./log.ts";
import { twoStep, type Terms } from "./quote.ts";
import { sealedWhy } from "./release.ts";
import type { FeaturedView } from "./shapes.ts";
import type { Store, TaskRow } from "./store.ts";

/**
 * The one report a desk features, for Shipped Agents' home page to show as an example of finished work. An operator
 * names it (`ops feature <taskId>`), and the choice is kept in the store rather than in a setting: a setting is part of
 * the measured release, so naming a report there would change the measurement every earlier report is checked
 * against, the named one included.
 *
 * /v1/featured serves it only while it stands as an example: a public job whose reviewer accepted the work, or a public
 * commissioned run, with its report released, and every check a reader makes with `npm run cli -- report` passed and
 * none left unchecked. The desk makes those checks as a reader would, through its own API, the chain and Intel's
 * collateral. Until they have passed, and from the first run of them that does not pass, nothing is featured.
 */

/** How long a run of the checks stands before a request starts the next: a pass, and anything else. */
export const FRESH_SECONDS = 600;
export const RETRY_SECONDS = 120;
/** The longest one run of the checks may take before it is cancelled and counts as not made. */
export const CHECK_TIMEOUT_MS = 120_000;

/**
 * The checks a featured report must have passed by name, beyond passing every check it was given: made inside an
 * enclave Intel's collateral confirms, measured as the agent's recorded runtime, under an engagement on chain, and for a
 * job, with the evidence on the job.
 */
const REQUIRED = ["envelope", "deliverable", "transcript", "attestation", "task", "engagement", "enclave", "runtime", "release", "intel"];

/** The last run of the checks on the named report. */
export interface FeaturedCheck {
  at: number;
  shown: boolean;
  passed: string[];
  failed: { name: string; detail: string }[];
  notChecked: { name: string; detail: string }[];
  /** Why it is not shown, in a sentence for the operator; null when it is. */
  why: string | null;
}

export interface FeaturedState {
  taskId: string;
  since: number;
  /** Null until the first run of the checks on it has finished. */
  check: FeaturedCheck | null;
}

export interface Featured {
  /** What /v1/featured serves, or null. A run of the checks older than it may stand starts in the background. */
  current(): FeaturedView | null;
  /** The report named, since when, and how its last check went: for the operator. */
  state(): FeaturedState | null;
  /** Names a report and runs the checks on it. A task that could never be an example is refused. */
  set(taskId: string): Promise<FeaturedState>;
  /** Features nothing. Returns what was named, or null. */
  clear(): { taskId: string; since: number } | null;
  /** Runs the checks on the named report now, or joins the run already going. */
  refresh(): Promise<void>;
}

/** Runs every check a reader runs on a task's report, as `report` in the client library does, until `signal` aborts. */
export type ReportCheck = (taskId: string, signal: AbortSignal) => Promise<Verdict>;

/**
 * The checks `npm run cli -- report <taskId>` makes, made by the client library against what the desk serves through
 * `fetch`: the desk's own API in process, the chain through `rpc`, and Intel's collateral for the TDX quote.
 */
export function readerCheck({ fetch, publicUrl, chainId, rpc, registry, pccsUrl, baseRpc }: { fetch: typeof globalThis.fetch; publicUrl: string; chainId: number; rpc: string | readonly string[]; registry?: Address | null; pccsUrl?: string; baseRpc?: string }): ReportCheck {
  return async (taskId, signal) => {
    const [{ createClient }, { nodeChecks }] = await Promise.all([import("./client.ts"), import("./client/node.ts")]);
    const { verifyQuote, base } = nodeChecks({ pccsUrl, baseRpc });
    // Every request the checks make stops when the run is cancelled: the desk's API, the chain and Intel's collateral.
    const transport = (urls: string | readonly string[]) => {
      const reads = (typeof urls === "string" ? [urls] : urls).map((url) => http(url, { fetchOptions: { signal } }));
      return reads.length === 1 ? reads[0]! : fallback(reads);
    };
    // The desk is reached in process, so its address here is only a base for paths; what the client checks it against
    // is the address the desk names itself by.
    const reader = createClient({
      desk: "http://desk.internal",
      publicUrl,
      fetch: (input, init) => (signal.throwIfAborted(), fetch(input, { ...init, signal })),
      chainId,
      transport: transport(rpc),
      base: { transport: transport(base!.rpc!) },
      ...(registry ? { registry } : {}),
      verifyQuote: (quote) => (signal.throwIfAborted(), verifyQuote!(quote)),
      attempts: 2,
    });
    return (await reader.report(taskId)).verdict;
  };
}

export interface FeaturedDeps {
  db: DatabaseSync;
  store: Pick<Store, "tasks">;
  terms: (task: TaskRow) => Terms;
  publicUrl: string;
  registry?: Registry;
  check: ReportCheck;
  log: Logger;
  now?: () => number;
  /** CHECK_TIMEOUT_MS unless a test says otherwise. */
  timeoutMs?: number;
}

/**
 * Why a task cannot be featured as it stands, or null when it can be once its report passes every check. A seat's
 * work, a report only its parties read, a report still sealed and a job not accepted never stand as an example.
 */
export function unfit(task: TaskRow | undefined, terms: Pick<Terms, "format" | "product" | "visibility" | "workroom"> | null, publicUrl: string): string | null {
  if (!task || !terms) return "No task has that id.";
  if (task.product === "seat" || task.parent !== null) return "A seat's work is its holder's alone: only a job or a commissioned run is featured.";
  if (terms.visibility !== "public" || terms.workroom === true) return "Its report is for its parties alone: only a public report is featured.";
  if (!task.report) return "It has no report yet.";
  const sealed = sealedWhy(task, terms, publicUrl);
  if (sealed) return `Its report is sealed. ${sealed}`;
  if (task.product === "job" && (task.state !== "paid" || task.outcome !== "accepted")) return "Its reviewer has not accepted the work, so the job is not featured.";
  if (task.product === "run" && task.state !== "delivered") return "The run is not delivered.";
  return null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function openFeatured({ db, store, terms: termsOf, publicUrl, registry, check, log, now = () => Math.floor(Date.now() / 1000), timeoutMs = CHECK_TIMEOUT_MS }: FeaturedDeps): Featured {
  db.exec("create table if not exists desk_featured (id integer primary key check (id = 1), task_id text not null, since integer not null)");
  const choice = () => {
    const row = db.prepare("select task_id, since from desk_featured where id = 1").get() as { task_id: string; since: number } | undefined;
    return row ? { taskId: row.task_id, since: row.since } : null;
  };
  let last: (FeaturedCheck & { taskId: string; view: FeaturedView | null }) | null = null;
  let inflight: Promise<void> | null = null;

  const look = (taskId: string) => {
    const task = store.tasks.get(taskId);
    let terms: Terms | null = null;
    try {
      terms = task ? termsOf(task) : null;
    } catch {
      // Terms the desk cannot read stand as no terms: the task is unfit, and says so.
    }
    return { task, terms, why: unfit(task, terms, publicUrl) };
  };

  const notShown = (at: number, why: string): FeaturedCheck => ({ at, shown: false, passed: [], failed: [], notChecked: [], why });
  const said = (error: unknown) => String((error as Error)?.message ?? error).split("\n")[0]!.slice(0, 200);

  /** One run of the checks on the named report. Whatever fails in it, the report is recorded as not shown. */
  async function run() {
    const at = now();
    let taskId: string | null = null;
    try {
      const chosen = choice();
      if (!chosen) {
        last = null;
        return;
      }
      taskId = chosen.taskId;
      const { task, terms, why } = look(taskId);
      if (why || !task || !terms) return record(taskId, notShown(at, why ?? "No task has that id."), null);
      let verdict: Verdict;
      try {
        verdict = await cancelAfter(timeoutMs, (signal) => check(taskId!, signal));
      } catch (error) {
        return record(taskId, notShown(at, `The checks could not run: ${said(error)}`), null);
      }
      const passed = verdict.checks.filter((c) => c.ok).map((c) => c.name);
      const failed = verdict.checks.filter((c) => !c.ok).map(({ name, detail }) => ({ name, detail }));
      const notChecked = verdict.notChecked.map(({ name, detail }) => ({ name, detail }));
      const { deliverable } = JSON.parse(task.report!) as { deliverable: Deliverable };
      const required = [...REQUIRED];
      if (task.product === "job") required.push("evidence");
      if (twoStep(terms)) required.push("delivery");
      if (deliverable.payments.some((p) => p.status === "settled")) required.push("payments");
      // The reader can pass the transfers it found while another payment has no transaction to check.
      if (deliverable.payments.some((p) => p.status === "used" || (p.status === "settled" && (!p.tx || !isAddress(p.asset, { strict: false }))))) {
        notChecked.push({ name: "payments", detail: "The reader could not verify the transaction and asset for every payment counted as spent." });
      }
      const missing = required.filter((name) => !passed.includes(name));
      const shown = verdict.ok && failed.length === 0 && notChecked.length === 0 && missing.length === 0;
      const reason = shown ? null : failed.length ? `Failed: ${failed.map((c) => c.name).join(", ")}.` : notChecked.length ? `Not checked: ${notChecked.map((c) => c.name).join(", ")}.` : `Never made: ${missing.join(", ")}.`;
      record(taskId, { at, shown, passed, failed, notChecked, why: reason }, shown ? viewOf(task, terms, deliverable, passed, at) : null);
    } catch (error) {
      log.error("featured: the check failed", { taskId, error });
      if (taskId) record(taskId, notShown(at, `The checks could not finish: ${said(error)}`), null);
      else last = null;
    }
  }

  function record(taskId: string, result: FeaturedCheck, view: FeaturedView | null) {
    const was = last?.taskId === taskId ? last.shown : null;
    last = { ...result, taskId, view };
    if (was === result.shown) return;
    if (result.shown) log.info("featured: report shown", { taskId });
    else log.warn("featured: report not shown", { taskId, why: result.why });
  }

  function viewOf(task: TaskRow, terms: Terms, d: Deliverable, passed: string[], at: number): FeaturedView {
    const spent = new Map<string, FeaturedView["spent"][number]>();
    for (const p of d.payments) {
      if (p.status !== "settled") continue;
      const asset = getAddress(p.asset);
      const key = `${p.chainId}:${asset}`;
      const known = (registry ? assetOf(registry, p.chainId, asset) : undefined) ?? (asset === USDG ? { decimals: 6, symbol: "USDG" } : asset === zeroAddress ? { decimals: 18, symbol: "ETH" } : null);
      const sum = spent.get(key) ?? { chainId: p.chainId, asset, symbol: known?.symbol ?? null, decimals: known?.decimals ?? null, amount: "0", payments: 0 };
      spent.set(key, { ...sum, amount: (BigInt(sum.amount) + BigInt(p.amount)).toString(), payments: sum.payments + 1 });
    }
    return {
      taskId: task.id,
      product: task.product as "job" | "run",
      agentId: task.agent_id,
      jobId: task.job_id,
      title: terms.title,
      brief: terms.brief,
      docsUrl: terms.docsUrl,
      heading: d.heading,
      summary: d.summary,
      deliveredAt: d.deliveredAt,
      price: terms.price.amount,
      spent: [...spent.values()],
      report: `${publicUrl}/tasks/${task.id}/report`,
      check: `${CLI} report ${task.id}`,
      checkedAt: at,
      checks: passed,
    };
  }

  function refresh(): Promise<void> {
    inflight ??= run().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  const state = (): FeaturedState | null => {
    const chosen = choice();
    if (!chosen) return null;
    const ran = last?.taskId === chosen.taskId ? last : null;
    return { taskId: chosen.taskId, since: chosen.since, check: ran ? { at: ran.at, shown: ran.shown, passed: ran.passed, failed: ran.failed, notChecked: ran.notChecked, why: ran.why } : null };
  };

  return {
    current() {
      try {
        const chosen = choice();
        if (!chosen) return null;
        if (last?.taskId !== chosen.taskId) {
          void refresh();
          return null;
        }
        const age = now() - last.at;
        if (age >= (last.shown ? FRESH_SECONDS : RETRY_SECONDS)) void refresh();
        // A pass stands while the next run may still be going, and no longer. A ruling can be overturned between two
        // runs, so that is read from the store on every request.
        if (!last.view || age > FRESH_SECONDS + timeoutMs / 1000 || look(chosen.taskId).why) return null;
        return last.view;
      } catch (error) {
        log.error("featured: could not read the featured report", { error });
        return null;
      }
    },
    state,
    async set(taskId) {
      if (!UUID.test(taskId)) throw new DeskError(400, "bad_request", "Name the task by its id: those look like 6f1c0b8e-....");
      const { task, why } = look(taskId);
      if (!task) throw new DeskError(404, "not_found", "No task has that id.");
      if (why) throw new DeskError(409, "not_featurable", why);
      db.prepare("insert into desk_featured (id, task_id, since) values (1, ?, ?) on conflict (id) do update set task_id = excluded.task_id, since = excluded.since").run(task.id, now());
      log.info("featured: report named", { taskId: task.id });
      // A run already going is for what was named before; this one is for the report just named.
      await inflight;
      await refresh();
      return state()!;
    },
    clear() {
      const was = choice();
      db.prepare("delete from desk_featured where id = 1").run();
      last = null;
      if (was) log.info("featured: report cleared", { taskId: was.taskId });
      return was;
    },
    refresh,
  };
}

/** Runs `work` with a signal that aborts after `ms`, and rejects then, so a run that hangs neither holds its place nor keeps going. */
async function cancelAfter<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const late = new Error(`they took more than ${ms / 1000} seconds`);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(late);
      reject(late);
    }, ms);
    timer.unref();
  });
  try {
    return await Promise.race([work(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
