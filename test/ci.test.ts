import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const ci = read(".github/workflows/ci.yml");
const jobs = Object.fromEntries(
  ci
    .slice(ci.indexOf("\njobs:\n"))
    .split(/\n {2}(?=[\w-]+:\n)/)
    .slice(1)
    .map((block) => [block.slice(0, block.indexOf(":")), block]),
);

test("every CI job that runs Foundry installs the pinned release by its checksum and retries a failed download", () => {
  const users = Object.keys(jobs).filter((id) => /\b(forge|cast|anvil) |npm test/.test(jobs[id]!));
  assert.deepEqual(users, ["test", "contracts", "docker", "fork"]);
  assert.match(ci, /^ {2}FOUNDRY_VERSION: v\d+\.\d+\.\d+$/m, "one exact release");
  assert.match(ci, /^ {2}FOUNDRY_SHA256: [0-9a-f]{64}$/m);
  for (const id of users.filter((id) => id !== "fork")) {
    assert.match(jobs[id]!, /- uses: \.\/\.github\/actions\/foundry\n\s+with:\n\s+version: \$\{\{ env\.FOUNDRY_VERSION \}\}\n\s+sha256: \$\{\{ env\.FOUNDRY_SHA256 \}\}\n/, id);
  }
  assert.doesNotMatch(ci, /foundry-toolchain|foundryup/, "the installer that gave up on one failed download");

  const action = read(".github/actions/foundry/action.yml");
  for (const install of [action, jobs.fork!]) {
    assert.match(install, /curl -fsSL --retry \d+ --retry-all-errors /);
    assert.match(install, /echo "\$\w*SHA256 {2}\$\S+" \| sha256sum -c -/);
  }
});
