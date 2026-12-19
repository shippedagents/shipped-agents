import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { BUNDLE_NAME } from "../runner/home.ts";

/**
 * Bundles the runner service (runner/cli.ts) into one file that needs nothing but Node 24: no node_modules, no
 * TypeScript. `shipped-runner install` copies it into the runner's app/ folder. Its version carries the commit it was
 * built from.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const RUNNER_BUNDLE = join(ROOT, "ops", "out", "runner", BUNDLE_NAME);

export async function bundleRunner(outfile = RUNNER_BUNDLE): Promise<string> {
  const commit = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  await build({
    entryPoints: [join(ROOT, "runner", "cli.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    banner: { js: "#!/usr/bin/env node" },
    define: { "process.env.SHIPPED_RUNNER_COMMIT": JSON.stringify(commit) },
    legalComments: "none",
    logLevel: "warning",
  });
  return outfile;
}

if (import.meta.main) process.stdout.write(`${await bundleRunner()}\n`);
