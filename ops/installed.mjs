// npm runs this before the CLI. Without `npm ci` the CLI would stop on a module it cannot find, with a stack trace that
// never says to install. Plain JavaScript, so it runs before anything is installed.
//
//   node ops/installed.mjs [root]     exit 1, with one line, when the checkout's dependencies are not installed
import { existsSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? join(import.meta.dirname, "..");
if (!existsSync(join(root, "node_modules", "viem", "package.json"))) {
  console.error("The checkout's dependencies are not installed. Run npm ci in the checkout first.");
  process.exit(1);
}
