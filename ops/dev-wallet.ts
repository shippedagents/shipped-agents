import { createHash } from "node:crypto";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type { Hex } from "viem";
import { TARGET } from "./build-web.ts";

/**
 * The development wallet a scripted desk serves on its own pages, so its web app takes a hire to the end: a copy of the
 * web build whose page loads one more same-origin script, ops/dev-wallet-page.ts. That script is an EIP-1193 wallet,
 * announced as "Development wallet (fork only)", which signs with the desk's throwaway client key for `chainId` only and
 * sends transactions to `rpc` only. The page's policy already allows it (script-src 'self'), the product's build is
 * left as it is, and only ops/scripted-desk.ts serves the copy.
 */
export interface DevWallet {
  key: Hex;
  chainId: number;
  /** The fork's endpoint: the one place the wallet reads and sends. */
  rpc: string;
  /** The desk's public address, which every message the wallet signs names. */
  desk: string;
}

interface Manifest {
  entry: { html: string };
  tree: string;
  files: { path: string; bytes: number; sha256: string }[];
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sha = (bytes: Uint8Array, algorithm = "sha256", encoding: "hex" | "base64" = "hex") => createHash(algorithm).update(bytes).digest(encoding);

/** Writes the web build at `web` to `out` with the development wallet on its page, and returns `out`. */
export async function withDevWallet(web: string, out: string, wallet: DevWallet): Promise<string> {
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: ["ops/dev-wallet-page.ts"],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: TARGET,
    minify: true,
    legalComments: "none",
    charset: "utf8",
    define: { DEV_WALLET: JSON.stringify({ ...wallet, desk: wallet.desk.replace(/\/+$/, "") }) },
    logLevel: "warning",
  });
  const script = result.outputFiles[0]!.contents;
  const name = `dev-wallet.${sha(script).slice(0, 8)}.js`;

  rmSync(out, { recursive: true, force: true });
  cpSync(web, out, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as Manifest;
  const page = manifest.entry.html;
  const html = readFileSync(join(out, page), "utf8");
  const tag = `<script src="/web/${name}" integrity="sha384-${sha(script, "sha384", "base64")}"></script>\n`;
  const at = html.indexOf('<script type="module"');
  if (at === -1) throw new Error(`${page} in ${web} loads no app script, so the development wallet has nowhere to go.`);
  const index = new TextEncoder().encode(html.slice(0, at) + tag + html.slice(at));

  // The desk sends a page's compressed copy when there is one, so the page's copies go with the change.
  const stale = new Set([`${page}.br`, `${page}.gz`]);
  for (const path of stale) rmSync(join(out, path), { force: true });
  writeFileSync(join(out, page), index);
  writeFileSync(join(out, name), script);
  const files = [...manifest.files.filter((f) => !stale.has(f.path) && f.path !== page), { path: page, bytes: index.length, sha256: sha(index) }, { path: name, bytes: script.length, sha256: sha(script) }].sort((a, b) => (a.path < b.path ? -1 : 1));
  const tree = sha(new TextEncoder().encode(files.map((f) => `${f.sha256}  ${f.path}\n`).join("")));
  writeFileSync(join(out, "manifest.json"), `${JSON.stringify({ ...manifest, tree, files }, null, 2)}\n`);
  return out;
}
