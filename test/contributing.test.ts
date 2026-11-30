import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const ci = read(".github/workflows/ci.yml");
const flat = (text: string) => text.replace(/\s+/g, " ");

test("CONTRIBUTING and the contracts README give the gas snapshot command CI checks", () => {
  const checked = /run: (forge snapshot .*) --check$/m.exec(ci)?.[1];
  assert.ok(checked, "CI checks the gas snapshot");
  for (const page of ["CONTRIBUTING.md", "contracts/README.md"]) assert.ok(flat(read(page)).includes(checked), `${page} gives \`${checked}\``);
});
