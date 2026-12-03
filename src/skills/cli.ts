import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, writeFileSync, writeSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { hashJson } from "@shippedcalls/sdk";
import { CLI } from "../cli-name.ts";
import { plural } from "../plural.ts";
import { checkSkill, readDir, toBundle, type Checked, type Problem } from "./check.ts";
import { skillNameProblem } from "./manifest.ts";
import { manifestJsonc, skillMd } from "./template.ts";

const USAGE = `Usage: ${CLI} skills <command> <dir>

  init <dir>            Start a skill in a new folder named after it.
  check <dir> [--json]  Check a skill folder before you upload it.
  pack <dir> [--out <file>]
                        Check it, then write the upload bundle and print its hashes.
  hash <dir>            Print the skill's hash, as a seat's record shows it.`;

const kb = (bytes: number) => (bytes < 1024 ? `${bytes} bytes` : `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`);

function init(dir: string): number {
  const name = basename(resolve(dir));
  const problem = skillNameProblem(name, "The folder's name");
  if (problem) {
    console.error(`${problem} The folder's name becomes the skill's name.`);
    return 1;
  }
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || readdirSync(dir).length > 0)) {
    console.error(`${dir} already exists and is not an empty folder. Choose a new folder.`);
    return 1;
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), skillMd(name), { flag: "wx" });
  writeFileSync(join(dir, "shipped.json"), manifestJsonc(name), { flag: "wx" });
  console.log(`Started ${name} in ${dir}.`);
  console.log("  SKILL.md       the instructions the agent reads");
  console.log("  shipped.json   the hosts it may call, what it may spend and whom it pays");
  console.log(`Next: write the steps in SKILL.md, fill in shipped.json, then run ${CLI} skills check ${dir}.`);
  return 0;
}

/** Findings under their file, in the checker's order, each with its line where the checker knows it. */
function grouped(list: Problem[], label: string) {
  const byPath = new Map<string, string[]>();
  for (const p of list) byPath.set(p.path, [...(byPath.get(p.path) ?? []), `  ${label}  ${p.line ? `line ${p.line}: ` : ""}${p.message}`]);
  return [...byPath.entries()].map(([path, lines]) => [path === "." ? "the skill as a whole" : path, ...lines].join("\n"));
}

function summary(result: Checked): string[] {
  const m = result.manifest!;
  const lines: string[] = [];
  const row = (label: string, value: string) => lines.push(`  ${label.padEnd(9)} ${value}`);
  row("hosts", m.hosts.join(", ") || "none");
  row("spend", m.spend.map((s) => `${s.perCall} a payment, ${s.perJob} a job${s.perDay ? `, ${s.perDay} a day` : ""} of ${s.asset} on chain ${s.chainId}`).join("; ") || "none");
  row("payees", m.payees.join(", ") || "none");
  if (m.publisher) row("publisher", m.publisher);
  if (m.secrets.length) row("secrets", m.secrets.join(", "));
  if (m.mcp.length) row("mcp", m.mcp.map((s) => `${s.name} at ${s.url}${s.tools ? ` (${s.tools.join(", ")})` : " (every tool)"}`).join("; "));
  if (m.limits.requests !== null) row("requests", `${m.limits.requests} a task`);
  return lines;
}

function report(dir: string, result: Checked) {
  const label = result.manifest ? `${result.manifest.name} ${result.manifest.version}` : (result.name ?? dir);
  const sections = [...grouped(result.problems, "problem"), ...grouped(result.warnings, "warning")];
  if (sections.length > 0) console.log(`${sections.join("\n\n")}\n`);
  if (!result.ok) {
    const warned = result.warnings.length ? `, ${plural(result.warnings.length, "warning")}` : "";
    console.log(`${label} is refused: ${plural(result.problems.length, "problem")}${warned}. Fix the problems and run ${CLI} skills check again.`);
    return;
  }
  const size = result.files.reduce((n, f) => n + f.size, 0);
  console.log(`${label} passes: ${plural(result.files.length, "file")}, ${kb(size)}${result.warnings.length ? `, ${plural(result.warnings.length, "warning")}` : ""}.`);
  for (const line of summary(result)) console.log(line);
  console.log(`hash  ${result.hash}`);
}

function folder(dir: string | undefined): string | null {
  if (!dir) return null;
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
    console.error(`${dir} is not a folder.`);
    return null;
  }
  return dir;
}

const checkDir = (dir: string) => checkSkill(readDir(dir), { folder: basename(resolve(dir)) });

/** The regular file at `path`, made if it is missing, open for writing; null when a link, a folder or another kind of file is there. */
function openFile(path: string): number | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o666);
  } catch (error) {
    if (["ELOOP", "EISDIR", "ENXIO"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
  if (fstatSync(fd).isFile()) return fd;
  closeSync(fd);
  return null;
}

/**
 * `skills init|check|pack|hash <dir>`. Exits 0 when the command did what it says or on help, 1 when the skill is
 * refused or a folder or file it needs is missing, 2 on bad usage.
 */
export async function skillsMain(argv: string[]): Promise<number> {
  if (argv[0] === "help" || argv.some((a) => a === "--help" || a === "-h")) {
    console.log(USAGE);
    return 0;
  }
  const [command, dir, ...rest] = argv;
  const flags = new Set(rest.filter((a) => a.startsWith("--")));
  const outAt = rest.indexOf("--out");
  const out = outAt >= 0 ? rest[outAt + 1] : undefined;
  const known: Record<string, (r: string[]) => boolean> = {
    init: (r) => r.length === 0,
    check: (r) => r.length === 0 || (r.length === 1 && r[0] === "--json"),
    pack: (r) => r.length === 0 || (r.length === 2 && r[0] === "--out" && Boolean(r[1])),
    hash: (r) => r.length === 0,
  };
  if (command && !(command in known)) {
    console.error(`There is no skills command ${command}. Run ${CLI} skills --help.`);
    return 2;
  }
  if (!command || !dir || !known[command]?.(rest)) {
    console.error(USAGE);
    return 2;
  }
  if (command === "init") return init(dir);

  const path = folder(dir);
  if (!path) return 1;
  const result = checkDir(path);

  if (command === "check") {
    if (flags.has("--json")) {
      const { body: _, ...json } = result;
      console.log(JSON.stringify(json, null, 2));
    } else report(path, result);
    return result.ok ? 0 : 1;
  }

  if (!result.ok) {
    report(path, result);
    return 1;
  }
  if (command === "hash") {
    console.log(result.hash);
    return 0;
  }

  const target = out ?? `${result.manifest!.name}-${result.manifest!.version}.skill.json`;
  // A bundle written into the skill's folder becomes one of its files, and the next check and pack take it in.
  const within = relative(path, resolve(target));
  if (within && !within.startsWith("..") && !isAbsolute(within)) {
    console.error(`${target} is inside the skill's own folder, so the skill would take the bundle in as one of its files. Write it outside, such as with --out ../${basename(target)}.`);
    return 2;
  }
  const bundle = toBundle(readDir(path));
  // Opened without following a link, so nothing put in its place can redirect the write.
  const fd = openFile(target);
  if (fd === null) {
    console.error(`${target} is not a file.`);
    return 1;
  }
  try {
    ftruncateSync(fd);
    writeSync(fd, `${JSON.stringify(bundle)}\n`);
  } finally {
    closeSync(fd);
  }
  for (const line of grouped(result.warnings, "warning")) console.log(`${line}\n`);
  console.log(`Wrote ${target}: ${result.manifest!.name} ${result.manifest!.version}, ${plural(bundle.files.length, "file")}.`);
  console.log(`skill hash   ${result.hash}`);
  console.log(`bundle hash  ${hashJson(bundle)}`);
  console.log("The skill hash is what a seat's record shows. The bundle hash is what a seat's client signs to install it.");
  return 0;
}
