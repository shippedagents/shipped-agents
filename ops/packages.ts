// Builds the four npm packages from this repository's sources: the CLI, the client library and the two MCP servers.
// Each is bundled with esbuild into ops/out/packages/<name>/dist, so what is published is JavaScript Node runs from
// node_modules, and its dependencies are the packages its bundle imports, at the versions this repository pins.
// The library ships declarations for its public surface only. Nothing here publishes: .github/workflows/publish.yml
// does, from the tarballs --check packs into ops/out/tarballs.
//
//   node --disable-warning=ExperimentalWarning ops/packages.ts            build every package
//   node --disable-warning=ExperimentalWarning ops/packages.ts --check    build, pack, check, and install each tarball
//                                                                           outside the repository to run it
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { builtinModules } from "node:module";
import { build, type Metafile, type Plugin } from "esbuild";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

export const ROOT = join(import.meta.dirname, "..");
export const OUT = join(ROOT, "ops", "out", "packages");
/** Where --check leaves the tarballs it checked, with packages.json listing them: what the publish job publishes. */
export const TARBALLS = join(ROOT, "ops", "out", "tarballs");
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

/**
 * Declarations for the entries' public surface: tsc writes one for every module the entries reach, and only those the
 * entries' own declarations import are kept, so a module the library bundles but never names in a type ships none.
 */
function declarations(spec: Spec, dir: string) {
  const emitted = join(dir, ".types");
  const config = join(dir, "tsconfig.types.json");
  writeFileSync(config, JSON.stringify({
    extends: relative(dir, join(ROOT, "tsconfig.json")),
    compilerOptions: { noEmit: false, declaration: true, emitDeclarationOnly: true, rootDir: relative(dir, join(ROOT, "src")), outDir: ".types", typeRoots: [join(ROOT, "node_modules", "@types")] },
    include: [],
    files: Object.values(spec.entries).map((file) => relative(dir, join(ROOT, file))),
  }));
  const tsc = spawnSync(process.execPath, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", config], { cwd: dir, encoding: "utf8" });
  rmSync(config);
  if (tsc.status !== 0) throw new Error(`Declarations for ${spec.dir} failed:\n${tsc.stdout}${tsc.stderr}`);
  for (const file of declared(emitted, entryDeclarations(spec))) {
    mkdirSync(dirname(join(dir, "dist", "types", file)), { recursive: true });
    cpSync(join(emitted, file), join(dir, "dist", "types", file));
  }
  rmSync(emitted, { recursive: true, force: true });
}

/** Each entry's declaration file, relative to the declarations' root: src/client/node.ts is client/node.d.ts. */
const entryDeclarations = (spec: Spec) => Object.values(spec.entries).map((file) => relative(join(ROOT, "src"), join(ROOT, file)).replace(/\.ts$/, ".d.ts"));

const SPECIFIER = /(?:^|\s)(?:import|export)\b[^;"']*?\sfrom\s+["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)|^\/\/\/\s*<reference\s+types=["']([^"']+)["']/gm;

/** Every module one declaration file imports, as written. */
export function specifiers(text: string): string[] {
  return [...text.matchAll(SPECIFIER)].map((m) => m[1] ?? m[2] ?? m[3]!);
}

/** The declaration files under `root` that `entries` import, themselves included, relative to `root`. */
export function declared(root: string, entries: string[]): string[] {
  const found = new Set<string>();
  const visit = (file: string) => {
    if (found.has(file)) return;
    found.add(file);
    for (const specifier of specifiers(readFileSync(join(root, file), "utf8"))) {
      if (!specifier.startsWith(".")) continue;
      const target = join(dirname(file), specifier.replace(/\.(ts|js)$/, "")) + ".d.ts";
      if (existsSync(join(root, target))) visit(target);
    }
  };
  entries.forEach(visit);
  return [...found].sort();
}

/**
 * What a project that installs the library would fail to resolve in its declarations: a package it does not depend on,
 * or, from the main entry, which runs in a browser, a Node module.
 */
export function declarationProblems(spec: Spec, dir: string, manifest: Manifest): string[] {
  const root = join(dir, "dist", "types");
  const deps = new Set(Object.keys(manifest.dependencies ?? {}));
  const [main] = entryDeclarations(spec);
  const browser = new Set(declared(root, [main!]));
  const out: string[] = [];
  for (const file of declared(root, entryDeclarations(spec))) {
    for (const specifier of specifiers(readFileSync(join(root, file), "utf8"))) {
      if (specifier.startsWith(".")) continue;
      if (builtin(specifier) || specifier === "node") {
        if (browser.has(file)) out.push(`types/${file} imports ${specifier}, which a browser project has no types for`);
      } else if (!deps.has(packageOf(specifier))) out.push(`types/${file} imports ${specifier}, which the package does not depend on`);
    }
  }
  return out;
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
  filename: string;
  size: number;
  unpackedSize: number;
  files: { path: string; size: number }[];
}

/** Packs a built package into `destination` as npm would publish it: the tarball's path and what npm put in it. */
export function pack(dir: string, destination: string): Packed & { tarball: string } {
  mkdirSync(destination, { recursive: true });
  const run = spawnSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", destination], { cwd: dir, encoding: "utf8", env: { ...process.env, npm_config_loglevel: "error" } });
  if (run.status !== 0) throw new Error(`npm pack failed in ${dir}:\n${run.stderr}`);
  const packed = (JSON.parse(run.stdout) as Packed[])[0]!;
  return { ...packed, tarball: join(destination, packed.filename) };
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
  if (spec.types) out.push(...declarationProblems(spec, dir, manifest));
  if (spec.dir === "client") {
    const meta = read<Metafile>(join(dir, ".meta.json"));
    const reached = builtinsReached(meta, relative(ROOT, join(dir, "dist", "index.js")));
    if (reached.length) out.push(`the library's main entry reaches ${reached.join(", ")}, so it would not run in a browser`);
  }
  return out;
}

const leaves = (value: unknown): string[] => (typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(leaves) : []);

const node = (args: string[], { cwd, env = {} }: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
  spawnSync(process.execPath, args, { cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...env }, timeout: 60_000 });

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

const pinned = (name: string) => read<{ devDependencies: Record<string, string> }>(join(ROOT, "package.json")).devDependencies[name];

/**
 * Installs a packed tarball from npm's registry into an empty project outside this repository, as a user would, so
 * nothing in this checkout's node_modules stands in for a dependency the package does not declare, then runs what it
 * installed: the command's help, an MCP server's handshake, the library's imports and a program that compiles against
 * its declarations with skipLibCheck off.
 */
export async function installedProblems(spec: Spec, tarball: string, manifest: Manifest): Promise<string[]> {
  const project = mkdtempSync(join(tmpdir(), `shipped-agents-${spec.dir}-`));
  try {
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "package-check", private: true, type: "module" }));
    const tools = spec.types ? [`typescript@${pinned("typescript")}`, `@types/node@${pinned("@types/node")}`] : [];
    const install = spawnSync("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", "--no-package-lock", tarball, ...tools], {
      cwd: project,
      encoding: "utf8",
      env: { ...process.env, npm_config_loglevel: "error" },
      timeout: 300_000,
    });
    if (install.status !== 0) return [`npm install of the tarball failed: ${install.stderr.trim().slice(0, 500)}`];
    const bin = (name: string) => join(project, "node_modules", ".bin", name);
    const out: string[] = [];
    if (spec.dir === "cli") {
      const help = node([bin("shipped-agents"), "--help"]);
      if (help.status !== 0 || !help.stdout.includes("Usage: shipped-agents ")) out.push(`--help exited ${help.status}: ${help.stderr.trim().slice(0, 300)}`);
      const ops = node([bin("shipped-agents"), "ops"]);
      if (ops.status !== 2 || !ops.stderr.includes("checkout")) out.push(`ops should point to a checkout, and exited ${ops.status}`);
    }
    if (spec.dir === "mcp") out.push(...(await serves(bin("shipped-agents-mcp"), manifest.version, { SHIPPED_AGENTS_URL: "http://127.0.0.1:9" })));
    if (spec.dir === "jobs-mcp") {
      const state = join(project, "jobs-state");
      mkdirSync(state);
      out.push(...(await serves(bin("shipped-agents-jobs-mcp"), manifest.version, { SHIPPED_AGENTS_RPC: "http://127.0.0.1:9", SHIPPED_AGENTS_JOBS_STATE: state })));
    }
    if (spec.dir === "client") {
      writeFileSync(join(project, "probe.js"), `const m = await import(${JSON.stringify(manifest.name)}); const n = await import(${JSON.stringify(`${manifest.name}/node`)});
if (typeof m.createClient !== "function" || typeof n.nodeChecks !== "function" || typeof n.loadAccount !== "function") process.exit(1);
`);
      const probe = node(["probe.js"], { cwd: project });
      if (probe.status !== 0) out.push(`importing the library failed: ${probe.stderr.trim().slice(0, 300)}`);
      out.push(...consumerTypes(project, manifest.name));
    }
    return out;
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** Compiles a small program against the installed library's declarations, with the TypeScript installed beside it. */
function consumerTypes(project: string, name: string): string[] {
  writeFileSync(join(project, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "es2024", module: "nodenext", moduleResolution: "nodenext", strict: true, noEmit: true, types: ["node"], skipLibCheck: false }, files: ["use.ts"] }));
  writeFileSync(join(project, "use.ts"), `import { createClient, DEFAULT_DESK, ShippedError, type ShippedAgents, type TaskView, type HireOptions } from "${name}";
import { nodeChecks, loadAccount } from "${name}/node";

const shipped: ShippedAgents = createClient({ desk: DEFAULT_DESK, ...nodeChecks({}) });
const options: HireOptions = { signal: AbortSignal.timeout(1_000) };
export const reads = async (id: string): Promise<TaskView> => shipped.task(id);
export const wallet = loadAccount;
export { options, ShippedError };
`);
  const tsc = node([join(project, "node_modules", "typescript", "bin", "tsc"), "-p", project]);
  return tsc.status === 0 ? [] : [`a project using the library does not compile against its declarations:\n${tsc.stdout}${tsc.stderr}`.trim()];
}

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} kB`;

async function main() {
  const check = process.argv.includes("--check");
  if (check) rmSync(TARBALLS, { recursive: true, force: true });
  const listed: { dir: string; name: string; version: string; file: string }[] = [];
  let failed = false;
  for (const spec of PACKAGES) {
    const { dir, manifest } = await buildPackage(spec);
    if (!check) {
      console.log(`${manifest.name}@${manifest.version}  ${relative(ROOT, dir)}`);
      continue;
    }
    const packed = pack(dir, TARBALLS);
    const problems = [...packageProblems(spec, dir, manifest, packed), ...(await installedProblems(spec, packed.tarball, manifest))];
    const deps = Object.keys(manifest.dependencies ?? {}).join(", ") || "none";
    console.log(`${problems.length ? "FAIL" : "ok  "} ${manifest.name}@${manifest.version}  ${packed.files.length} files, ${kb(packed.size)} packed, ${kb(packed.unpackedSize)} unpacked  dependencies: ${deps}`);
    for (const p of problems) console.log(`     ${p}`);
    failed ||= problems.length > 0;
    listed.push({ dir: spec.dir, name: manifest.name, version: manifest.version, file: packed.filename });
  }
  if (failed) process.exit(1);
  if (check) writeFileSync(join(TARBALLS, "packages.json"), `${JSON.stringify(listed, null, 2)}\n`);
}

if (import.meta.main) await main();
