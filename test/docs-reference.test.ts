import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { outputs, ROOT } from "../ops/docs-reference.ts";

test("the generated references in docs/ match the code", async () => {
  for (const [file, text] of await outputs()) {
    assert.ok(readFileSync(join(ROOT, file), "utf8") === text, `${file} is stale. Run: node --disable-warning=ExperimentalWarning ops/docs-reference.ts`);
  }
});
