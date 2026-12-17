// Builds the four npm packages from this repository's sources: the CLI, the client library and the two MCP servers.
// Each is bundled with esbuild into ops/out/packages/<name>/dist, so what is published is JavaScript Node runs from
// node_modules, and its dependencies are the packages its bundle imports, at the versions this repository pins.
// Nothing here publishes: .github/workflows/publish.yml does, from the folders this writes.
//
//   node --disable-warning=ExperimentalWarning ops/packages.ts            build every package
//   node --disable-warning=ExperimentalWarning ops/packages.ts --check    build, then pack each one dry and check it
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { builtinModules } from "node:module";
import { build, type Metafile, type Plugin } from "esbuild";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

export const ROOT = join(import.meta.dirname, "..");
export const OUT = join(ROOT, "ops", "out", "packages");
export const REPOSITORY = "git+https://github.com/shippedagents/shipped-agents.git";

export interface Spec {
  /** The folder under packages/ that holds its package.json, README.md and, for an MCP server, server.json. */
  dir: string;
  /** Output name to source, each bundled with everything it imports from src/. */
  entries: Record<string, string>;
  /** The file name of the package's command, which starts the one entry, `main`. */
  bin?: string;
  /** How the package's instructions name the command line. */
  cli: string;
  /** Write type declarations for the entries. */
  types?: boolean;
  /**
   * How its dependencies are pinned: exactly for a command, which signs and pays with what it was tested with, or as a
   * caret range for the library, so a project that also uses viem installs one copy of it.
   */
  ranges?: "exact" | "caret";
}

const NPX_CLI = "npx @shippedagents/cli";

export const PACKAGES: Spec[] = [
  { dir: "cli", entries: { main: "src/bin/cli.ts" }, bin: "cli", cli: "shipped-agents" },
  { dir: "client", entries: { index: "src/client.ts", node: "src/client/node.ts" }, cli: NPX_CLI, types: true, ranges: "caret" },
  { dir: "mcp", entries: { main: "src/bin/mcp.ts" }, bin: "mcp", cli: NPX_CLI },
  { dir: "jobs-mcp", entries: { main: "src/bin/jobs-mcp.ts" }, bin: "jobs-mcp", cli: NPX_CLI },
];

/** Operator commands stay with the desk's checkout: they drive a desk, and bring the desk's own dependencies. */
const OPS_STUB = `export async function opsMain() {
  process.stderr.write("Operator commands run from a checkout of the desk's repository: npm run cli -- ops --help\\n");
  return 2;
}
`;

type Manifest = Record<string, unknown> & { name: string; version: string; bin?: Record<string, string>; exports?: Record<string, unknown>; mcpName?: string; dependencies?: Record<string, string> };

const read = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;

/** Swaps the modules a package carries its own copy of: the command's name, its version and the operator commands. */
function packaged(spec: Spec, version: string): Plugin {
  const modules: Record<string, string> = {
    "cli-name": `export const CLI = ${JSON.stringify(spec.cli)};\n`,
    "package-json": `export default { version: ${JSON.stringify(version)} };\n`,
    operator: OPS_STUB,
  };
  const as = (path: keyof typeof modules) => () => ({ path, namespace: "packaged" });
  return {
    name: "packaged",
    setup(b) {
      b.onResolve({ filter: /(^|\/)cli-name\.ts$/ }, as("cli-name"));
      b.onResolve({ filter: /^(\.\.\/)+package\.json$/ }, as("package-json"));
      b.onResolve({ filter: /(^|\/)operator\.ts$/ }, as("operator"));
      b.onLoad({ filter: /.*/, namespace: "packaged" }, (args) => ({ contents: modules[args.path], loader: "js" }));
    },
  };
}

/**
 * A command's file: it starts the bundle in main.js. Node notes on every start that its SQLite module is experimental,
 * and the commands keep their local state in it, so that one notice is left out of the terminal and the MCP client's
 * log, as the repository's own scripts leave it out with --disable-warning.
 */
const LAUNCHER = `#!/usr/bin/env node
const emit = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const type = typeof rest[0] === "string" ? rest[0] : rest[0]?.type;
  if (type === "ExperimentalWarning" && String(warning).startsWith("SQLite")) return;
  return emit.call(this, warning, ...rest);
};
await import("./main.js");
`;

const packageOf = (path: string) => path.match(/^(@[^/]+\/[^/]+|[^/]+)/)![1]!;
const builtin = (path: string) => path.startsWith("node:") || builtinModules.includes(path.split("/")[0]!);

/** The packages a build's output imports, each at the version the root package.json pins. */
export function dependenciesOf(meta: Metafile, pins: Record<string, string>, ranges: Spec["ranges"] = "exact"): Record<string, string> {
  const used = new Set<string>();
  for (const output of Object.values(meta.outputs)) for (const { path, external } of output.imports) if (external && !builtin(path)) used.add(packageOf(path));
  const out: Record<string, string> = {};
  for (const name of [...used].sort()) {
    const pin = pins[name];
    if (!pin || !/^\d+\.\d+\.\d+$/.test(pin)) throw new Error(`The bundle imports ${name}, which the root package.json does not pin to one version.`);
    out[name] = ranges === "caret" ? `^${pin}` : pin;
  }
  return out;
}

/** The node: modules a build's output reaches from `entry`, through the chunks it shares. */
export function builtinsReached(meta: Metafile, entry: string): string[] {
  const found = new Set<string>();
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const { path, external, kind } of meta.outputs[file]?.imports ?? []) {
      if (external && builtin(path)) found.add(path);
      else if (!external && kind !== "dynamic-import") walk(path);
    }
  };
  walk(entry);
  return [...found].sort();
}

/** Builds one package into `out/<dir>`: its bundle, declarations, manifest, README and license. */
export async function buildPackage(spec: Spec, out = OUT): Promise<{ dir: string; manifest: Manifest }> {
  const source = join(ROOT, "packages", spec.dir);
  const template = read<Manifest>(join(source, "package.json"));
  const root = read<{ dependencies: Record<string, string>; devDependencies: Record<string, string> }>(join(ROOT, "package.json"));
  const dir = join(out, spec.dir);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "dist"), { recursive: true });

  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: Object.fromEntries(Object.entries(spec.entries).map(([name, file]) => [name, join(ROOT, file)])),
    outdir: join(dir, "dist"),
    bundle: true,
    splitting: Object.keys(spec.entries).length > 1,
    chunkNames: "chunks/[name]-[hash]",
    platform: "node",
    format: "esm",
    target: "node24",
    packages: "external",
    metafile: true,
    legalComments: "none",
    logLevel: "silent",
    // A command's bundle is started by its launcher, so it runs as the main module it was written as.
    ...(spec.bin ? { define: { "import.meta.main": "true" } } : {}),
    plugins: [packaged(spec, template.version)],
  });

  if (spec.bin) {
    const main = join(dir, "dist", "main.js");
    writeFileSync(main, readFileSync(main, "utf8").replace(/^#![^\n]*\n/, ""));
    const file = join(dir, "dist", `${spec.bin}.js`);
    writeFileSync(file, LAUNCHER);
    chmodSync(file, 0o755);
  }
  if (spec.types) declarations(spec, dir);

  const manifest: Manifest = {
    ...template,
    license: "MIT",
    homepage: template.homepage ?? "https://shippedagents.com",
    repository: { type: "git", url: REPOSITORY, directory: `packages/${spec.dir}` },
    bugs: { url: "https://github.com/shippedagents/shipped-agents/issues" },
    type: "module",
    engines: { node: ">=24" },
    files: ["dist"],
    dependencies: dependenciesOf(result.metafile, { ...root.devDependencies, ...root.dependencies }, spec.ranges),
    publishConfig: { access: "public", provenance: true },
  };
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  cpSync(join(source, "README.md"), join(dir, "README.md"));
  cpSync(join(ROOT, "LICENSE"), join(dir, "LICENSE"));
  writeFileSync(join(dir, ".meta.json"), JSON.stringify(result.metafile));
  return { dir, manifest };
}

function declarations(spec: Spec, dir: string) {
  const config = join(dir, "tsconfig.types.json");
  writeFileSync(config, JSON.stringify({
    extends: relative(dir, join(ROOT, "tsconfig.json")),
    compilerOptions: { noEmit: false, declaration: true, emitDeclarationOnly: true, rootDir: relative(dir, join(ROOT, "src")), outDir: "dist/types" },
    include: [],
    files: Object.values(spec.entries).map((file) => relative(dir, join(ROOT, file))),
  }));
  const tsc = spawnSync(process.execPath, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", config], { cwd: dir, encoding: "utf8" });
  rmSync(config);
  if (tsc.status !== 0) throw new Error(`Declarations for ${spec.dir} failed:\n${tsc.stdout}${tsc.stderr}`);
}

/** Secrets and private paths that must never be in a published file. */
export const FORBIDDEN: [string, RegExp][] = [
  ["an absolute home path", /(?:\/Users|\/home)\/[A-Za-z0-9._-]+\//],
  ["a private key block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["a model API key", /\bsk-(?:ant-)?[A-Za-z0-9_-]{24,}/],
  ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ["an npm token", /\bnpm_[A-Za-z0-9]{30,}/],
  ["a webhook signing secret", /\bwhsec_[A-Za-z0-9+/=]{20,}/],
  ["an AWS key", /\bAKIA[0-9A-Z]{16}\b/],
  ["a Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["anvil's well-known key", /ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80/i],
  ["a seed phrase", /\btest test test test test test test test test test test junk\b/],
];

const ALLOWED = /^(package\.json|README\.md|LICENSE|dist\/.+\.(js|d\.ts))$/;

/** What is wrong with one packed file, by name and content. */
export function fileProblems(name: string, text: string): string[] {
  const out: string[] = [];
  if (!ALLOWED.test(name)) out.push(`${name} is not a file a package ships`);
  for (const [what, pattern] of FORBIDDEN) if (pattern.test(text)) out.push(`${name} holds ${what}`);
  return out;
}

interface Packed {
  name: string;
  version: string;
  size: number;
  unpackedSize: number;
  files: { path: string; size: number }[];
}

export function packDry(dir: string): Packed {
  const run = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: dir, encoding: "utf8", env: { ...process.env, npm_config_loglevel: "error" } });
  if (run.status !== 0) throw new Error(`npm pack failed in ${dir}:\n${run.stderr}`);
  return (JSON.parse(run.stdout) as Packed[])[0]!;
}

/** Everything wrong with a built package: its manifest, its files and their contents, and its registry entry. */
export function packageProblems(spec: Spec, dir: string, manifest: Manifest, packed: Packed): string[] {
  const out: string[] = [];
  const repository = manifest.repository as { url?: string } | undefined;
  if (repository?.url !== REPOSITORY) out.push(`repository.url is not ${REPOSITORY}, which npm's provenance checks against`);
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version)) out.push(`version ${manifest.version} is not a plain release`);
  for (const file of packed.files) out.push(...fileProblems(file.path, readFileSync(join(dir, file.path), "utf8")));
  const shipped = new Set(packed.files.map((f) => f.path));
  for (const target of Object.values(manifest.bin ?? {})) {
    const path = target.replace(/^\.\//, "");
    if (!shipped.has(path)) out.push(`bin ${target} is not in the package`);
    else if (!readFileSync(join(dir, path), "utf8").startsWith("#!/usr/bin/env node\n")) out.push(`bin ${target} does not start with #!/usr/bin/env node`);
  }
  for (const target of leaves(manifest.exports)) {
    const path = target.replace(/^\.\//, "");
    if (path !== "package.json" && !shipped.has(path)) out.push(`exports names ${target}, which is not in the package`);
  }
  const serverFile = join(ROOT, "packages", spec.dir, "server.json");
  if (manifest.mcpName || existsSync(serverFile)) {
    if (!existsSync(serverFile)) out.push("mcpName is set and packages/<dir>/server.json is missing");
    else {
      const server = read<{ name: string; version: string; description: string; packages?: { registryType: string; identifier: string; version: string }[] }>(serverFile);
      if (server.name !== manifest.mcpName) out.push(`server.json names ${server.name} and mcpName is ${manifest.mcpName}: the MCP registry requires them equal`);
      if (server.version !== manifest.version) out.push(`server.json is version ${server.version} and the package ${manifest.version}`);
      if (server.description.length > 100) out.push("server.json's description is over the registry's 100 characters");
      const npm = server.packages?.find((p) => p.registryType === "npm");
      if (!npm || npm.identifier !== manifest.name || npm.version !== manifest.version) out.push(`server.json's npm package is not ${manifest.name}@${manifest.version}`);
    }
  }
  return out;
}

const leaves = (value: unknown): string[] => (typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(leaves) : []);

const run = (args: string[], env: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, args, { encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...env }, timeout: 60_000 });

async function serves(file: string, version: string, env: Record<string, string>): Promise<string[]> {
  const mcp = new Client({ name: "package-check", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [file], env: { PATH: process.env.PATH ?? "", ...env }, stderr: "pipe" });
  try {
    await mcp.connect(transport);
    const served = mcp.getServerVersion()?.version;
    const { tools } = await mcp.listTools();
    const out: string[] = [];
    if (served !== version) out.push(`serves version ${served}, not the package's ${version}`);
    if (tools.length === 0) out.push("lists no tools");
    return out;
  } finally {
    await mcp.close();
  }
}

/** Runs what a package installs: the command's help, an MCP server's handshake, the library's exports and types. */
export async function smokeProblems(spec: Spec, dir: string, manifest: Manifest): Promise<string[]> {
  const out: string[] = [];
  const meta = read<Metafile>(join(dir, ".meta.json"));
  if (spec.dir === "cli") {
    const help = run([join(dir, "dist", "cli.js"), "--help"]);
    if (help.status !== 0 || !help.stdout.includes("Usage: shipped-agents ")) out.push(`--help exited ${help.status}: ${help.stderr.trim().slice(0, 300)}`);
    const ops = run([join(dir, "dist", "cli.js"), "ops"]);
    if (ops.status !== 2 || !ops.stderr.includes("checkout")) out.push(`ops should point to a checkout, and exited ${ops.status}`);
  }
  if (spec.dir === "mcp") out.push(...(await serves(join(dir, "dist", "mcp.js"), manifest.version, { SHIPPED_AGENTS_URL: "http://127.0.0.1:9" })));
  if (spec.dir === "jobs-mcp") {
    const state = mkdtempIn("jobs-state");
    try {
      out.push(...(await serves(join(dir, "dist", "jobs-mcp.js"), manifest.version, { SHIPPED_AGENTS_RPC: "http://127.0.0.1:9", SHIPPED_AGENTS_JOBS_STATE: state })));
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  }
  if (spec.dir === "client") {
    const index = relative(ROOT, join(dir, "dist", "index.js"));
    const reached = builtinsReached(meta, index);
    if (reached.length) out.push(`the library's main entry reaches ${reached.join(", ")}, so it would not run in a browser`);
    const probe = run(["--input-type=module", "-e", `const m = await import(${JSON.stringify(join(dir, "dist", "index.js"))}); const n = await import(${JSON.stringify(join(dir, "dist", "node.js"))}); if (typeof m.createClient !== "function" || typeof n.nodeChecks !== "function" || typeof n.loadAccount !== "function") process.exit(1);`]);
    if (probe.status !== 0) out.push(`importing the library failed: ${probe.stderr.trim().slice(0, 300)}`);
    out.push(...consumerTypes(dir, manifest.name));
  }
  return out;
}

const mkdtempIn = (label: string) => {
  const dir = join(tmpdir(), `shipped-agents-${label}-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** Compiles a small program against the library's declarations, as a project that installed it would. */
function consumerTypes(dir: string, name: string): string[] {
  const consumer = join(dirname(dir), ".consumer");
  rmSync(consumer, { recursive: true, force: true });
  mkdirSync(join(consumer, "node_modules", ...name.split("/").slice(0, -1)), { recursive: true });
  cpSync(dir, join(consumer, "node_modules", name), { recursive: true });
  writeFileSync(join(consumer, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "es2024", module: "nodenext", moduleResolution: "nodenext", strict: true, noEmit: true, types: ["node"], skipLibCheck: false }, files: ["use.ts"] }));
  writeFileSync(join(consumer, "use.ts"), `import { createClient, DEFAULT_DESK, ShippedError, type ShippedAgents, type TaskView, type HireOptions } from "${name}";
import { nodeChecks, loadAccount } from "${name}/node";

const shipped: ShippedAgents = createClient({ desk: DEFAULT_DESK, ...nodeChecks({}) });
const options: HireOptions = { signal: AbortSignal.timeout(1_000) };
export const reads = async (id: string): Promise<TaskView> => shipped.task(id);
export const wallet = loadAccount;
export { options, ShippedError };
`);
  const tsc = spawnSync(process.execPath, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", consumer], { encoding: "utf8" });
  rmSync(consumer, { recursive: true, force: true });
  return tsc.status === 0 ? [] : [`a project using the library does not compile against its declarations:\n${tsc.stdout}${tsc.stderr}`.trim()];
}

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} kB`;

async function main() {
  const check = process.argv.includes("--check");
  let failed = false;
  for (const spec of PACKAGES) {
    const { dir, manifest } = await buildPackage(spec);
    if (!check) {
      console.log(`${manifest.name}@${manifest.version}  ${relative(ROOT, dir)}`);
      continue;
    }
    const packed = packDry(dir);
    const problems = [...packageProblems(spec, dir, manifest, packed), ...(await smokeProblems(spec, dir, manifest))];
    const deps = Object.keys(manifest.dependencies ?? {}).join(", ") || "none";
    console.log(`${problems.length ? "FAIL" : "ok  "} ${manifest.name}@${manifest.version}  ${packed.files.length} files, ${kb(packed.size)} packed, ${kb(packed.unpackedSize)} unpacked  dependencies: ${deps}`);
    for (const p of problems) console.log(`     ${p}`);
    failed ||= problems.length > 0;
  }
  if (failed) process.exit(1);
}

if (import.meta.main) await main();
