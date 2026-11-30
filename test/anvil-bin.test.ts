import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anvilBin } from "../ops/anvil.ts";

const dir = mkdtempSync(join(tmpdir(), "sa-anvil-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const fake = (path: string, version: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `#!/bin/sh\necho "anvil Version: ${version}"\necho "Commit SHA: 0000"\n`);
  chmodSync(path, 0o755);
  return path;
};

test("the fork scripts say which anvil they start, and where its path came from", () => {
  const named = fake(join(dir, "bin", "anvil"), "1.8.1-stable");
  assert.deepEqual(anvilBin({ ANVIL_BIN: named }, dir), { path: named, line: `anvil 1.8.1-stable at ${named} (from ANVIL_BIN)` });
  const stable = fake(join(dir, ".foundry", "versions", "stable", "anvil"), "1.5.1-stable");
  assert.deepEqual(anvilBin({}, dir), { path: stable, line: `anvil 1.5.1-stable at ${stable} (the default while ANVIL_BIN is not set)` });
  assert.throws(() => anvilBin({ ANVIL_BIN: join(dir, "missing") }, dir), { message: `No anvil runs at ${join(dir, "missing")} (from ANVIL_BIN). Set ANVIL_BIN to an anvil binary; 1.5.1 is the version tested.` });
});
