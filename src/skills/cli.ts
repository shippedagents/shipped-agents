import { existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { hashJson } from "@shippedcalls/sdk";
import { CLI } from "../cli-name.ts";
import { checkSkill, readDir, toBundle, type Checked, type Problem } from "./check.ts";
import { skillNameProblem } from "./manifest.ts";

const USAGE = `Usage: ${CLI} skills <command> <dir>

  init <dir>            Start a skill in a new folder named after it.
  check <dir> [--json]  Check a skill folder before you upload it.
  pack <dir> [--out <file>]
                        Check it, then write the upload bundle and print its hashes.
  hash <dir>            Print the skill's hash, as a seat's record shows it.`;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const kb = (bytes: number) => (bytes < 1024 ? `${bytes} bytes` : `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`);

function skillMd(name: string) {
  const title = name.split("-").map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");
  return `---
name: ${name}
description: >-
  Say what this skill does and when an agent should use it, in one or two sentences.
  Agents read this line to decide whether the skill fits the brief.
compatibility: Written for Shipped Agents. List the hosts it calls and what it may spend.
---

# ${title}

Write the steps an agent follows, in order. Name the tool each step uses: \`http_request\` for your API,
\`pay_transfer\` to pay an address directly, \`notes_write\` to keep something for later.

## When to use it

Say which briefs this skill is for, and which it is not for.

## Steps

1. The first call: the URL on one of the hosts in shipped.json, the method, and what to send.
2. What a good answer looks like, and what to do with it.
3. What to do when a call is refused or fails.

## What good output looks like

Describe what the agent hands over: the fields, the format, the sources it cites.
`;
}

function manifestJsonc(name: string) {
  return `{
  // The manifest format. Leave it at 2.
  "schema": 2,

  // The skill's name. It matches name in SKILL.md and the folder's name.
  "name": "${name}",

  // Your version of the skill. Raise it whenever you change a file.
  "version": "0.1.0",

  // Every host the skill calls, without https:// or a path, such as "api.example.com".
  // Calls to any other host are refused.
  "hosts": [],

  // The most the skill may spend, per chain and asset, in the asset's smallest unit.
  // 1 USDG is "1000000". The agent's own caps still apply, and the lower limit wins. Example:
  // { "chainId": 4663, "asset": "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", "perCall": "1000000", "perJob": "5000000", "perDay": "20000000" }
  "spend": [],

  // Every address the skill pays. A payment to any other address under this skill is refused.
  // A skill that spends lists at least one payee.
  "payees": [],

  // Optional. The wallet that publishes the skill. A skill listed in the catalog names the product's
  // owner wallet here, or leaves it out. It sets no payment label. Leave it out for a skill only your own seat uses.
  // "publisher": "0x…",

  // Names of secrets the client stores for this skill, such as an API key: capitals, digits, underscores.
  // The agent never sees a value. It writes {{secret:NAME}} in a header, and the runtime fills it in
  // for this skill's hosts only.
  "secrets": [],

  // Remote MCP servers the agent may call:
  // { "name": "search", "url": "https://mcp.example.com/mcp", "secret": "EXAMPLE_MCP_TOKEN", "tools": ["search"] }
  // The url's host is listed under hosts. secret and tools are optional; tools limits the agent to those tools.
  "mcp": [],

  // Optional limits that narrow the agent's own: "requests" is the most HTTP requests one task makes under this skill.
  "limits": {}
}
`;
}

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

function grouped(list: Problem[], label: string) {
  const byPath = new Map<string, string[]>();
  for (const p of list) byPath.set(p.path, [...(byPath.get(p.path) ?? []), p.message]);
  return [...byPath.entries()].map(([path, messages]) => [path === "." ? "the skill as a whole" : path, ...messages.map((m) => `  ${label}  ${m}`)].join("\n"));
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

  const bundle = toBundle(readDir(path));
  const target = out ?? `${result.manifest!.name}-${result.manifest!.version}.skill.json`;
  if (existsSync(target) && !lstatSync(target).isFile()) {
    console.error(`${target} is not a file.`);
    return 1;
  }
  writeFileSync(target, `${JSON.stringify(bundle)}\n`);
  for (const line of grouped(result.warnings, "warning")) console.log(`${line}\n`);
  console.log(`Wrote ${target}: ${result.manifest!.name} ${result.manifest!.version}, ${plural(bundle.files.length, "file")}.`);
  console.log(`skill hash   ${result.hash}`);
  console.log(`bundle hash  ${hashJson(bundle)}`);
  console.log("The skill hash is what a seat's record shows. The bundle hash is what a seat's client signs to install it.");
  return 0;
}
