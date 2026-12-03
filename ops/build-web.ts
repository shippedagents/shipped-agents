import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { build, version, type Plugin } from "esbuild";
import type { Kit, KitFile } from "../src/figure/kit.ts";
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

/**
 * The parts kit as the desk serves it: each image under `kit/` with its content hash in its name, and `kit/kit.json`
 * naming them so. The page and the record pages read that one file; it changes only when the kit does.
 */
function kitFiles(files: Map<string, Uint8Array>) {
  const source = JSON.parse(readFileSync(join(ROOT, "web", "kit", "kit.json"), "utf8")) as Omit<Kit, "parts"> & { parts: (Kit["parts"][number] & { from?: unknown })[] };
  const served = (f: KitFile): KitFile => {
    const bytes = new Uint8Array(readFileSync(join(ROOT, "web", "kit", f.file)));
    if (sha(bytes) !== f.sha256) throw new Error(`web/kit/${f.file} does not match its hash in web/kit/kit.json. Run ops/figure-kit.ts again.`);
    const name = `kit/${f.file.split("/").pop()!.replace(/\.webp$/, "")}.${f.sha256.slice(0, 8)}.webp`;
    files.set(name, bytes);
    return { file: name, bytes: f.bytes, sha256: f.sha256 };
  };
  const parts = source.parts.map(({ from: _from, ...p }) => ({ ...p, ...served(p), ...(p.core ? { core: served(p.core) } : {}) }));
  const kit: Kit = { format: source.format, version: source.version, issued: source.issued, parts };
  files.set("kit/kit.json", new TextEncoder().encode(`${JSON.stringify(kit)}\n`));
}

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

/** Swaps the module the app takes its Shipped jobs client from, for a test build on a chain without Shipped. */
const swapJobs = (path: string): Plugin => ({
  name: "jobs",
  setup(b) {
    b.onResolve({ filter: /^\.\/jobs\.ts$/ }, (args) => (args.importer.endsWith(join("web", "desk.ts")) ? { path: resolve(ROOT, path) } : undefined));
  },
});

export async function buildWeb({ out = join(ROOT, "web", "dist"), jobs }: { out?: string; jobs?: string } = {}): Promise<Built> {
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
    target: ["es2022", "chrome111", "firefox114", "safari16.4"],
    minify: true,
    treeShaking: true,
    sourcemap: false,
    legalComments: "eof",
    charset: "utf8",
    jsx: "automatic",
    jsxImportSource: "preact",
    define: { "process.env.NODE_ENV": '"production"' },
    alias: { "node:crypto": "./web/shims/crypto.ts", "node:fs": "./web/shims/fs.ts", "node:path": "./web/shims/path.ts" },
    plugins: jobs ? [englishOnly, swapJobs(jobs)] : [englishOnly],
    logLevel: "warning",
  });

  const files = new Map<string, Uint8Array>();
  for (const file of result.outputFiles) files.set(relative(join(ROOT, "dist"), file.path).split("\\").join("/"), file.contents);
  const js = [...files.keys()].find((p) => /^app\.[A-Z0-9]+\.js$/.test(p))!;
  const css = [...files.keys()].find((p) => /^styles\.[A-Z0-9]+\.css$/.test(p))!;
  // The app's icon: the mark in ink and gold on a black tile, so it reads on a light tab and a dark one.
  const line = (d: string, rule = "") => `<path d="${d}" fill="#edebe6"${rule}/>`;
  const icon = new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#050506"/><g transform="translate(10.5 10.5) scale(1.344)">${line(MARK.frame, ' fill-rule="evenodd"')}${MARK.lines.map((d) => line(d)).join("")}<path d="${MARK.s}" fill="#daba91"/></g></svg>`,
  );
  const iconName = `icon.${sha(icon).slice(0, 8)}.svg`;
  files.set(iconName, icon);
  kitFiles(files);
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
    define: { "process.env.NODE_ENV": '"production"' },
    alias: { "node:crypto": "./web/shims/crypto.ts", "node:fs": "./web/shims/fs.ts", "node:path": "./web/shims/path.ts" },
    plugins: [englishOnly],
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
