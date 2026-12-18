// The fork rehearsal in groups, each in a process of its own on a fresh fork at the latest block. A public Robinhood
// Chain endpoint serves the state of a forked block for about ten minutes, and all thirty-nine scenarios on one fork take
// three minutes on a good day and over fifteen on a slow one; a group finishes well inside that window.
//
//   node --disable-warning=ExperimentalWarning ops/rehearse-groups.ts [--one-fork] [--only <name>,<name>] [--list] [--out <file>]
//
// A group whose failures are all fork trouble (state the endpoint no longer serves, an endpoint turning the machine
// away, a request to the fork timing out) runs once more on a fresh fork. Any other failure stops the run at once, with
// no retry. Every group's results go into ops/out/rehearse-fork.json, and the summary names each group run twice and
// why. `--only`, `--list` and `--one-fork` run ops/rehearse-fork.ts itself, on one fork, as it always has: `--one-fork`
// suits an archive endpoint in FORK_RPC_URL, which serves old state for as long as the run takes.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { forkTroubleIn } from "./anvil.ts";

const SCRIPT = join(import.meta.dirname, "rehearse-fork.ts");
const OUT = join(import.meta.dirname, "out");

/**
 * The groups, in the order the scenarios are listed. On a slow day a job scenario takes about a minute, as its fork
 * reads each contract's state from the endpoint for the first time, and a group's setup (fork, registry, pool agent)
 * about another; each group holds what fits in four minutes then. Within a group the order of the list still holds:
 * the crash, the rotation on Base and the invite-only desk, which run a second desk on the chain's own clock, come
 * before any scenario that moves the clock, and the rotation on the working desk comes after everything that reads the
 * pool agent's wallet.
 */
export const GROUPS: readonly (readonly string[])[] = [
  ["crash-mid-payment", "rotation-on-base", "invite-only"],
  ["run-paid", "run-refunded", "job-accepted"],
  ["jobs-at-once", "agents-at-once"],
  ["job-council", "job-rejected-late", "job-council-rejected"],
  ["job-invalid", "job-silence", "job-silence-stranger"],
  ["job-never-funded", "job-bond-refused"],
  ["job-queued", "job-not-overtaken"],
  ["jobs-never-funded-many", "job-funded-late"],
  ["job-overfunded", "job-overfunded-far", "job-overfunded-dry"],
  ["job-invalid-early", "job-third-party-bond", "job-accepted-early"],
  ["job-council-silence", "job-made-good"],
  ["silence-splits", "job-conceded"],
  ["team-hired"],
  ["seat-race", "seat-topup", "seat-renewed"],
  ["seat-renewal-cancelled", "seat-lapsed"],
  ["hire-in-parts"],
  ["private-words", "rotation-while-hired"],
];

/** A scenario's result, as ops/rehearse-fork.ts writes it. `fork` marks a failure the fork or its RPC caused. */
export interface Outcome {
  name: string;
  ok: boolean;
  seconds: number;
  line: string;
  fork?: boolean;
}

/** One run of a group: how its process ended, what it printed, and the results it wrote, if it got that far. */
export interface GroupRun {
  code: number;
  output: string;
  results: Outcome[] | null;
  registry?: string;
  agentId?: string;
  seconds?: number;
}

export interface GroupReport {
  scenarios: readonly string[];
  /** How many times the group ran: 2 when its first run failed on fork trouble alone. */
  runs: number;
  /** Why the group ran again, as one line, or null. */
  retried: string | null;
  registry: string | null;
  agentId: string | null;
  seconds: number;
}

/** The groups, checked against the scenarios the rehearsal lists: each in exactly one group, in the listed order. */
export function plan(listed: readonly string[], groups: readonly (readonly string[])[] = GROUPS): string[][] {
  const grouped = groups.flat();
  const unknown = grouped.filter((name) => !listed.includes(name));
  if (unknown.length) throw new Error(`ops/rehearse-groups.ts groups scenarios the rehearsal does not list: ${unknown.join(", ")}.`);
  const missing = listed.filter((name) => !grouped.includes(name));
  if (missing.length) throw new Error(`ops/rehearse-groups.ts puts these scenarios in no group: ${missing.join(", ")}. Add each to a group.`);
  const twice = grouped.filter((name, i) => grouped.indexOf(name) !== i);
  if (twice.length) throw new Error(`ops/rehearse-groups.ts puts these scenarios in two groups: ${twice.join(", ")}.`);
  if (grouped.some((name, i) => listed.indexOf(name) !== i)) throw new Error("ops/rehearse-groups.ts groups the scenarios out of the order the rehearsal lists them.");
  return groups.map((g) => [...g]);
}

/**
 * What a group's run means: it passed; it failed on fork trouble alone, which a fresh fork may not meet; or it failed.
 * A run that wrote no results (its fork never started, say) is fork trouble when its output shows it, and a failure
 * otherwise.
 */
export function verdictOf(run: GroupRun): { kind: "passed" } | { kind: "fork"; why: string } | { kind: "failed" } {
  const failed = run.results?.filter((r) => !r.ok) ?? [];
  if (run.results && failed.length === 0 && run.code === 0) return { kind: "passed" };
  if (failed.length) return failed.every((r) => r.fork) ? { kind: "fork", why: failed[0]!.line } : { kind: "failed" };
  const why = forkTroubleIn(run.output);
  return why ? { kind: "fork", why } : { kind: "failed" };
}

/**
 * Runs the groups in order. A group that fails on fork trouble alone runs once more, on a fresh fork; a group that fails
 * for any other reason, or on fork trouble twice, stops the run, and the groups after it do not run.
 */
export async function runGroups(groups: readonly (readonly string[])[], run: (names: readonly string[]) => Promise<GroupRun>, say: (line: string) => void = console.log) {
  const results: Outcome[] = [];
  const reports: GroupReport[] = [];
  for (const [i, names] of groups.entries()) {
    say(`\n# Group ${i + 1} of ${groups.length}: ${names.join(", ")}`);
    let last = await run(names);
    let verdict = verdictOf(last);
    let retried: string | null = null;
    if (verdict.kind === "fork") {
      retried = verdict.why;
      say(`# Group ${i + 1} failed on fork trouble, so it runs once more on a fresh fork: ${verdict.why}`);
      last = await run(names);
      verdict = verdictOf(last);
    }
    results.push(...(last.results ?? []));
    reports.push({ scenarios: names, runs: retried ? 2 : 1, retried, registry: last.registry ?? null, agentId: last.agentId ?? null, seconds: last.seconds ?? 0 });
    if (verdict.kind !== "passed") return { ok: false, results, groups: reports, stopped: i + 1 };
  }
  return { ok: true, results, groups: reports, stopped: null };
}

/** One group in a process of its own, which starts its own fork; its output passes through as it comes. */
function runOne(names: readonly string[]): Promise<GroupRun> {
  const dir = mkdtempSync(join(tmpdir(), "shipped-agents-group-"));
  const out = join(dir, "results.json");
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", SCRIPT, "--only", names.join(","), "--out", out], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk;
      process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk;
      process.stderr.write(chunk);
    });
    child.on("close", (code) => {
      const written = existsSync(out) ? (JSON.parse(readFileSync(out, "utf8")) as { results: Outcome[]; registry: string; agentId: string; seconds: number }) : null;
      rmSync(dir, { recursive: true, force: true });
      resolve({ code: code ?? 1, output, results: written?.results ?? null, registry: written?.registry, agentId: written?.agentId, seconds: written?.seconds });
    });
  });
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.some((a) => a === "--only" || a === "--list" || a === "--one-fork")) {
    const one = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", SCRIPT, ...args.filter((a) => a !== "--one-fork")], { stdio: "inherit" });
    process.exit(one.status ?? 1);
  }
  const at = args.indexOf("--out");
  const outFile = at >= 0 ? args[at + 1]! : join(OUT, "rehearse-fork.json");
  const listed = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", SCRIPT, "--list"], { encoding: "utf8" });
  if (listed.status !== 0) throw new Error(`The rehearsal did not list its scenarios: ${listed.stderr}`);
  const groups = plan(listed.stdout.trim().split("\n"));
  const started = performance.now();
  const run = await runGroups(groups, runOne);
  const seconds = Math.round((performance.now() - started) / 1000);
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), seconds, groups: run.groups, results: run.results }, null, 2));
  const failed = run.results.filter((r) => !r.ok);
  const retried = run.groups.flatMap((g, i) => (g.retried ? [`group ${i + 1} (${g.scenarios.join(", ")}) ran twice: ${g.retried}`] : []));
  console.log(`\n${run.results.length - failed.length} of ${run.results.length} scenarios passed in ${seconds} s, in ${run.groups.length} of ${groups.length} groups, each on a fresh fork${failed.length ? `; failed: ${failed.map((r) => r.name).join(", ")}` : ""}${run.stopped ? `; the run stopped at group ${run.stopped}` : ""}.`);
  console.log(retried.length ? retried.map((line) => `Retried: ${line}`).join("\n") : "No group ran twice.");
  process.exit(run.ok ? 0 : 1);
}
