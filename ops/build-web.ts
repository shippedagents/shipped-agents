import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { build, version, type Plugin } from "esbuild";
import { MARK, SITE } from "../web/chrome.ts";
import { APP_PATHS } from "../web/routes.ts";

/**
 * Builds the web app into static files the desk serves from inside the enclave. Same sources and the same
 * dependency versions give the same bytes: no timestamps, no absolute paths, content-hashed names, and compressed
 * copies made without file times. `manifest.json` lists every file with its sha256, and `tree` is the sha256 of
 * that list, the one value to compare between two builds.
 */
export interface Built {
  out: string;
  tree: string;
  files: { path: string; bytes: number; sha256: string }[];
  entry: { js: string; css: string };
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const COMPRESS = /\.(js|css|html|svg|ttf|json)$/;

const sha = (bytes: Uint8Array, algorithm = "sha256", encoding: "hex" | "base64" = "hex") => createHash(algorithm).update(bytes).digest(encoding);

/** zlib writes the build machine's OS into byte 9 of the gzip header; 255 is "unknown", the same on every machine. */
const gzip = (bytes: Uint8Array) => {
  const out = gzipSync(bytes, { level: 9 });
  out[9] = 255;
  return out;
};

/**
 * zod re-exports its error messages in some fifty languages as `z.locales`, which nothing in the app reads: it speaks
 * English, which zod loads on its own. The re-export is answered with English alone, about 190 KB lighter.
 */
const englishOnly: Plugin = {
  name: "zod-locales",
  setup(b) {
    b.onResolve({ filter: /^\.\.\/locales\/index\.js$/ }, (args) => (/[\\/]zod[\\/]v4[\\/](core|classic)$/.test(args.resolveDir) ? { path: "zod-locales", namespace: "zod-locales" } : undefined));
    b.onLoad({ filter: /.*/, namespace: "zod-locales" }, () => ({ contents: 'export { default as en } from "zod/v4/locales/en.js";', resolveDir: ROOT }));
  },
};

/**
 * Two parts of zod the page never runs, which the `z` namespace still pulls in whole: its schema compiler, which builds
 * functions with eval (the page's policy refuses eval, and web/zod.ts sets jitless), and its JSON Schema reader, which
 * nothing here calls. Each is answered with stand-ins that throw if called, about 44 KB lighter.
 */
const away = (name: string) => `() => { throw new Error("zod's ${name} is left out of the web app."); }`;
const STAND_INS: Record<string, string> = {
  "compile.js": `export const INVALID = Symbol.for("zod.compile.invalid");
export class ZodCompileAsyncError extends Error {}
export class ZodCompileUnsupportedError extends Error {}
export const compile = ${away("compile")};
export const compileFn = ${away("compileFn")};
export const withParser = ${away("withParser")};`,
  "from-json-schema.js": `export const fromJSONSchema = ${away("fromJSONSchema")};`,
};
const unusedZod: Plugin = {
  name: "zod-unused",
  setup(b) {
    b.onResolve({ filter: /^\.\/(compile|from-json-schema)\.js$/ }, (args) => (/[\\/]zod[\\/]v4[\\/](core|classic)$/.test(args.resolveDir) ? { path: args.path.slice(2), namespace: "zod-unused" } : undefined));
    b.onLoad({ filter: /.*/, namespace: "zod-unused" }, (args) => ({ contents: STAND_INS[args.path]! }));
  },
};

/** Swaps the module the app takes its Shipped jobs client from, for a test build on a chain without Shipped. */
const swapJobs = (path: string): Plugin => ({
  name: "jobs",
  setup(b) {
    b.onResolve({ filter: /^\.\/jobs\.ts$/ }, (args) => (args.importer.endsWith(join("web", "desk.ts")) ? { path: resolve(ROOT, path) } : undefined));
  },
});

export const TARGET = ["es2022", "chrome111", "firefox114", "safari16.4"];

/**
 * The turning figure beside the build sheet: `web/figure3d/` and three.js as one module of its own, which the app
 * fetches only once the page is idle. The app is built knowing its name and its sha384, and preloads it with that
 * integrity, so the browser checks it as it checks the app's own script.
 */
async function figureModule() {
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: { figure3d: "web/figure3d/index.js" },
    bundle: true,
    write: false,
    outdir: "dist",
    entryNames: "[name].[hash]",
    format: "esm",
    platform: "browser",
    target: TARGET,
    minify: true,
    treeShaking: true,
    sourcemap: false,
    legalComments: "eof",
    charset: "utf8",
    logLevel: "warning",
  });
  return moduleOf(result.outputFiles);
}

function moduleOf([file]: { path: string; contents: Uint8Array }[]) {
  const name = relative(join(ROOT, "dist"), file!.path).split("\\").join("/");
  return { name, bytes: file!.contents, integrity: `sha384-${sha(file!.contents, "sha384", "base64")}` };
}

const PARTS = "web/pages/workroom-parts.tsx";
const HOST = "web/pages/workroom-host.ts";

/**
 * The parts only a workroom hire shows (`web/pages/workroom-parts.tsx`), as a module of their own that the app fetches
 * the first time a page shows one, with its name and sha384 built in and preloaded with that integrity, as the figure
 * is. It carries none of the app: every import it makes is answered from `web/pages/workroom-host.ts`, whose exports
 * become bindings the app fills by calling the module's `bindHost` with its own copy of that file. So the module shares
 * the app's preact, context and held files, and the first load carries no shared chunk. Any other import stops the build.
 */
async function workroomModule() {
  const names = Object.values((await build({ absWorkingDir: ROOT, entryPoints: [HOST], bundle: false, write: false, metafile: true, outdir: "dist", format: "esm", logLevel: "silent" })).metafile.outputs)[0]!.exports;
  const host = resolve(ROOT, HOST);
  const bindings = names.join(", ");
  const fromHost: Plugin = {
    name: "workroom-host",
    setup(b) {
      b.onResolve({ filter: /^workroom$/ }, (args) => (args.kind === "entry-point" ? { path: "entry", namespace: "workroom" } : undefined));
      b.onResolve({ filter: /.*/ }, (args) => {
        if (args.namespace === "workroom") return args.path === "host" ? { path: "host", namespace: "workroom" } : undefined;
        if (args.path === "preact/jsx-runtime" || resolve(args.resolveDir, args.path) === host) return { path: "host", namespace: "workroom" };
        return { errors: [{ text: `${relative(ROOT, args.importer)} imports ${args.path}. The workroom module takes what it uses from the app: export it from ${HOST}.` }] };
      });
      b.onLoad({ filter: /^entry$/, namespace: "workroom" }, () => ({ contents: `export * from "./${PARTS}";\nexport { bindHost } from "host";\n`, resolveDir: ROOT, loader: "js" }));
      b.onLoad({ filter: /^host$/, namespace: "workroom" }, () => ({ contents: `export let ${bindings};\nexport function bindHost(app) { ({ ${bindings} } = app); }\n`, loader: "js" }));
    },
  };
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: { workroom: "workroom" },
    bundle: true,
    write: false,
    outdir: "dist",
    entryNames: "[name].[hash]",
    format: "esm",
    platform: "browser",
    target: TARGET,
    minify: true,
    treeShaking: true,
    sourcemap: false,
    legalComments: "eof",
    charset: "utf8",
    jsx: "automatic",
    jsxImportSource: "preact",
    plugins: [fromHost],
    logLevel: "warning",
  });
  return moduleOf(result.outputFiles);
}

const CHECKER = "src/skills/check.ts";
const CHECKER_HOST = "web/checker-host.ts";
/** The checker's own files: everything else it imports, the app holds already. */
const CHECKER_OWN = [CHECKER, "src/skills/yaml.ts", "src/skills/rules.ts"];
/** What the app takes from the checker (`web/checker.ts`). */
const CHECKER_EXPORTS = ["checkSkill", "MAX_FILE", "MAX_FILES"] as const;

/**
 * The skill checker (`src/skills/check.ts`), as a module of its own that the app fetches the first time a page checks a
 * skill, by name and sha384 as the figure is. It carries only its own files: every other import it makes is answered
 * from `web/checker-host.ts`, which the app puts where the module reads it before importing it (`web/checker.ts`). The
 * checker builds schemas from those imports as it loads, so they are read when it is evaluated rather than bound after,
 * as the workroom's are. Any other import stops the build.
 */
async function checkerModule() {
  const names = Object.values((await build({ absWorkingDir: ROOT, entryPoints: [CHECKER_HOST], bundle: false, write: false, metafile: true, outdir: "dist", format: "esm", logLevel: "silent" })).metafile.outputs)[0]!.exports;
  const shared = new Set(["node:crypto", "node:fs", "node:path", "zod", "@shippedcalls/sdk", ...["src/skills/manifest.ts", "src/skills/template.ts"].map((f) => resolve(ROOT, f))]);
  const own = new Set(CHECKER_OWN.map((f) => resolve(ROOT, f)));
  const fromHost: Plugin = {
    name: "checker-host",
    setup(b) {
      b.onResolve({ filter: /^checker$/ }, (args) => (args.kind === "entry-point" ? { path: "entry", namespace: "checker" } : undefined));
      b.onResolve({ filter: /.*/ }, (args) => {
        if (args.namespace === "checker") return args.path === "host" ? { path: "host", namespace: "checker" } : undefined;
        const local = args.path.startsWith(".") ? resolve(args.resolveDir, args.path) : args.path;
        if (own.has(local)) return undefined;
        if (shared.has(local)) return { path: "host", namespace: "checker" };
        return { errors: [{ text: `${relative(ROOT, args.importer)} imports ${args.path}. The skill checker takes what it uses from the app: export it from ${CHECKER_HOST}.` }] };
      });
      // Only what the app calls, so the rest of the checker's exports (its rule table, the bundle's schema) stay out.
      b.onLoad({ filter: /^entry$/, namespace: "checker" }, () => ({ contents: `export { ${CHECKER_EXPORTS.join(", ")} } from "./${CHECKER}";\n`, resolveDir: ROOT, loader: "js" }));
      b.onLoad({ filter: /^host$/, namespace: "checker" }, () => ({ contents: `export const { ${names.join(", ")} } = globalThis[Symbol.for("shipped-agents.skill-checker-host")];\n`, loader: "js" }));
    },
  };
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: { checker: "checker" },
    bundle: true,
    write: false,
    outdir: "dist",
    entryNames: "[name].[hash]",
    format: "esm",
    platform: "browser",
    target: TARGET,
    minify: true,
    treeShaking: true,
    sourcemap: false,
    legalComments: "eof",
    charset: "utf8",
    plugins: [fromHost],
    logLevel: "warning",
  });
  return moduleOf(result.outputFiles);
}

/** The run check's own files: it imports nothing else. */
const RUN_CHECK_OWN = ["src/runreport.ts", "src/exchanges.ts", "src/runreport/v1/exchanges.ts", "src/runreport/v1/render.ts", "src/runreport/v1/shown.ts", "src/runreport/v2/render.ts"];

/**
 * The check of a run's report (`checkRun` in `src/runreport.ts`) and the renderer it re-renders with, as a module of its
 * own that the app fetches the first time it reads a report with a run part, by name and sha384 as the figure is
 * (`web/runcheck.ts`). It needs nothing from the app, so it imports nothing: any import outside its own files stops the
 * build.
 */
async function runCheckModule() {
  const own = new Set(RUN_CHECK_OWN.map((f) => resolve(ROOT, f)));
  const alone: Plugin = {
    name: "run-check",
    setup(b) {
      b.onResolve({ filter: /^run-check$/ }, (args) => (args.kind === "entry-point" ? { path: "entry", namespace: "run-check" } : undefined));
      b.onResolve({ filter: /.*/ }, (args) => {
        if (args.namespace === "run-check" || own.has(resolve(args.resolveDir, args.path))) return undefined;
        return { errors: [{ text: `${relative(ROOT, args.importer)} imports ${args.path}. The run check imports nothing but its own files (${RUN_CHECK_OWN.join(", ")}).` }] };
      });
      // Only what the client calls, so the rest of the module (the summary's words, the masker) stays out.
      b.onLoad({ filter: /^entry$/, namespace: "run-check" }, () => ({ contents: `export { checkRun } from "./${RUN_CHECK_OWN[0]}";\n`, resolveDir: ROOT, loader: "js" }));
    },
  };
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: { "run-check": "run-check" },
    bundle: true,
    write: false,
    outdir: "dist",
    entryNames: "[name].[hash]",
    format: "esm",
    platform: "browser",
    target: TARGET,
    minify: true,
    treeShaking: true,
    sourcemap: false,
    legalComments: "eof",
    charset: "utf8",
    plugins: [alone],
    logLevel: "warning",
  });
  return moduleOf(result.outputFiles);
}

export async function buildWeb({ out = join(ROOT, "web", "dist"), jobs }: { out?: string; jobs?: string } = {}): Promise<Built> {
  const figure = await figureModule();
  const workroom = await workroomModule();
  const checker = await checkerModule();
  const runCheck = await runCheckModule();
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: { app: "web/main.tsx", styles: "web/styles.css" },
    bundle: true,
    write: false,
    outdir: "dist",
    publicPath: "/web/",
    entryNames: "[name].[hash]",
    assetNames: "fonts/[name].[hash]",
    loader: { ".ttf": "file" },
    format: "esm",
    platform: "browser",
    target: TARGET,
    minify: true,
    treeShaking: true,
    sourcemap: false,
    legalComments: "eof",
    charset: "utf8",
    jsx: "automatic",
    jsxImportSource: "preact",
    define: { "process.env.NODE_ENV": '"production"', FIGURE3D: JSON.stringify({ src: `/web/${figure.name}`, integrity: figure.integrity }), WORKROOM: JSON.stringify({ src: `/web/${workroom.name}`, integrity: workroom.integrity }), SKILL_CHECKER: JSON.stringify({ src: `/web/${checker.name}`, integrity: checker.integrity }), RUN_CHECK: JSON.stringify({ src: `/web/${runCheck.name}`, integrity: runCheck.integrity }) },
    alias: { "node:crypto": "./web/shims/crypto.ts", "node:fs": "./web/shims/fs.ts", "node:path": "./web/shims/path.ts" },
    plugins: jobs ? [englishOnly, unusedZod, swapJobs(jobs)] : [englishOnly, unusedZod],
    logLevel: "warning",
  });

  const files = new Map<string, Uint8Array>();
  for (const file of result.outputFiles) files.set(relative(join(ROOT, "dist"), file.path).split("\\").join("/"), file.contents);
  files.set(figure.name, figure.bytes);
  files.set(workroom.name, workroom.bytes);
  files.set(checker.name, checker.bytes);
  files.set(runCheck.name, runCheck.bytes);
  const js = [...files.keys()].find((p) => /^app\.[A-Z0-9]+\.js$/.test(p))!;
  const css = [...files.keys()].find((p) => /^styles\.[A-Z0-9]+\.css$/.test(p))!;
  // The app's icon: the mark in ink and gold on a black tile, so it reads on a light tab and a dark one.
  const line = (d: string, rule = "") => `<path d="${d}" fill="#edebe6"${rule}/>`;
  const icon = new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#050506"/><g transform="translate(10.5 10.5) scale(1.344)">${line(MARK.frame, ' fill-rule="evenodd"')}${MARK.lines.map((d) => line(d)).join("")}<path d="${MARK.s}" fill="#daba91"/></g></svg>`,
  );
  const iconName = `icon.${sha(icon).slice(0, 8)}.svg`;
  files.set(iconName, icon);
  const fonts = [...files.keys()].filter((p) => p.startsWith("fonts/") && /(geist-400|newsreader-300)/.test(p)).sort();
  const integrity = (path: string) => `sha384-${sha(files.get(path)!, "sha384", "base64")}`;

  const html = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${SITE.name}</title>`,
    '<meta name="description" content="Hire an agent for a job, commission a run of your product, or take a monthly seat. Paid in USDG, with reports you can check in your browser.">',
    '<meta name="color-scheme" content="dark">',
    '<meta name="theme-color" content="#050506">',
    `<link rel="icon" href="/web/${iconName}" type="image/svg+xml">`,
    ...fonts.map((f) => `<link rel="preload" href="/web/${f}" as="font" type="font/ttf" crossorigin>`),
    `<link rel="stylesheet" href="/web/${css}" integrity="${integrity(css)}">`,
    `<script type="module" src="/web/${js}" integrity="${integrity(js)}"></script>`,
    "</head>",
    "<body>",
    '<div id="app"><noscript><p class="noscript">This desk needs JavaScript to sign with your wallet and to check reports in your browser. The same steps are in the API at /openapi.json and in the guide at /llms.txt.</p></noscript></div>',
    "</body>",
    "</html>",
    "",
  ].join("\n");
  files.set("index.html", new TextEncoder().encode(html));

  for (const [path, bytes] of [...files]) {
    if (!COMPRESS.test(path)) continue;
    files.set(`${path}.br`, brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } }));
    files.set(`${path}.gz`, gzip(bytes));
  }

  const list = [...files].map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: sha(bytes) })).sort((a, b) => (a.path < b.path ? -1 : 1));
  const tree = sha(new TextEncoder().encode(list.map((f) => `${f.sha256}  ${f.path}\n`).join("")));
  const manifest = { format: "shipped-agents/web/v1", esbuild: version, entry: { js, css, html: "index.html" }, routes: APP_PATHS, tree, files: list };

  rmSync(out, { recursive: true, force: true });
  for (const [path, bytes] of files) {
    mkdirSync(dirname(join(out, path)), { recursive: true });
    writeFileSync(join(out, path), bytes);
  }
  writeFileSync(join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return { out, tree, files: list, entry: { js, css } };
}

/** The bundle's inputs by package, for the audit in docs/web.md. */
export async function audit() {
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: ["web/main.tsx"],
    bundle: true,
    write: false,
    outdir: "dist",
    format: "esm",
    platform: "browser",
    minify: true,
    metafile: true,
    jsx: "automatic",
    jsxImportSource: "preact",
    define: { "process.env.NODE_ENV": '"production"', FIGURE3D: "null", WORKROOM: "null", SKILL_CHECKER: "null", RUN_CHECK: "null" },
    alias: { "node:crypto": "./web/shims/crypto.ts", "node:fs": "./web/shims/fs.ts", "node:path": "./web/shims/path.ts" },
    plugins: [englishOnly, unusedZod],
    logLevel: "silent",
  });
  const by = new Map<string, number>();
  for (const output of Object.values(result.metafile.outputs)) {
    for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
      const m = input.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/);
      const key = m ? m[1]! : input.split("/").slice(0, 2).join("/");
      by.set(key, (by.get(key) ?? 0) + bytesInOutput);
    }
  }
  return [...by].sort((a, b) => b[1] - a[1]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const flag = (name: string) => {
    const at = process.argv.indexOf(name);
    return at === -1 ? undefined : process.argv[at + 1];
  };
  if (process.argv.includes("--audit")) {
    for (const [name, bytes] of await audit()) console.log(`${String(bytes).padStart(9)}  ${name}`);
  } else {
    const built = await buildWeb({ out: flag("--out") ? resolve(flag("--out")!) : undefined });
    const size = (name: string) => built.files.find((f) => f.path === name)?.bytes ?? 0;
    console.log(`web: ${built.files.length} files in ${relative(process.cwd(), built.out) || "."}`);
    console.log(`  ${built.entry.js} ${size(built.entry.js)} bytes, ${size(`${built.entry.js}.br`)} brotli`);
    console.log(`  ${built.entry.css} ${size(built.entry.css)} bytes, ${size(`${built.entry.css}.br`)} brotli`);
    console.log(`  tree sha256 ${built.tree}`);
  }
}
