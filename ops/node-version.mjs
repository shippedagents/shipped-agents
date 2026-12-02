// npm runs this before it installs anything. The code needs Node 24 or later, and an older Node stops on it with an
// error of its own, such as an unknown file extension, that never names the version. Plain JavaScript, so any Node
// reads it.
//
//   node ops/node-version.mjs     exit 1, with one line, below Node 24
import { pathToFileURL } from "node:url";

export const NEEDED = 24;

/** The line to stop with on Node `version`, or null when it is new enough. */
export function tooOld(version) {
  if (Number(version.split(".")[0]) >= NEEDED) return null;
  return `Shipped Agents runs on Node ${NEEDED} or later, and this is Node ${version}. Install Node ${NEEDED} (nvm install reads it from .nvmrc), then run npm ci again.`;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const line = tooOld(process.versions.node);
  if (line) {
    console.error(line);
    process.exit(1);
  }
}
