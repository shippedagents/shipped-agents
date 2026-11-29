import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

/** The app compiles under the browser's types with its own tsconfig (web/tsconfig.json extends the root one and adds the DOM). */
test("the web app type-checks under the browser's types", () => {
  const run = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "--noEmit", "-p", "web"], { encoding: "utf8" });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`.slice(0, 2000));
});
