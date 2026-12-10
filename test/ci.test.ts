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
  const users = Object.keys(jobs).filter((id) => /\b(forge|cast|anvil) |npm test| --test-shard=/.test(jobs[id]!));
  assert.deepEqual(users, ["unit", "contracts", "docker", "fork"]);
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

test("the unit tests run in parts at once, each the npm test command on its share, behind the one Unit tests check", () => {
  const unit = jobs.unit!;
  const parts = /part: \[([\d, ]+)\]/.exec(unit)![1]!.split(",").map((n) => Number(n.trim()));
  assert.deepEqual(parts, parts.map((_, i) => i + 1), "parts numbered from 1");
  const script = (JSON.parse(read("package.json")) as { scripts: { test: string } }).scripts.test;
  const run = /- run: (node .* --test-shard=\$\{\{ matrix\.part \}\}\/(\d+) .*)\n/.exec(unit)!;
  assert.equal(Number(run[2]), parts.length, "every part runs, and no file is left out");
  assert.equal(run[1]!.replace(/ --test-shard=\$\{\{ matrix\.part \}\}\/\d+/, ""), script.replace(/\\"/g, '"'), "each part runs npm test's command");
  assert.match(unit, /fail-fast: false/, "a part that fails leaves the others to finish");

  // The name the branch protection requires, on a job that passes only when every part did.
  const check = jobs.test!;
  assert.match(check, /^test:\n {4}name: Unit tests\n/);
  assert.match(check, /\n {4}needs: unit\n {4}if: always\(\)\n/);
  assert.match(check, /- run: test "\$PARTS" = success\n\s+env:\n\s+PARTS: \$\{\{ needs\.unit\.result \}\}/);
  assert.equal(ci.match(/name: Unit tests\n/g)?.length, 1, "one check by that name");
});
