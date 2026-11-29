import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { DEV_PRICES, loadConfig, publicView } from "../src/config.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";

const BLOCKED = ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222"];
let d: DeskWorld;

before(async () => {
  d = await deskWorld({ env: { SA_BLOCKED_PAYEES: BLOCKED.join(",") } });
  await d.addAgent("pool");
});
after(() => d.stop());

const leaks = (text: string) => BLOCKED.filter((a) => text.toLowerCase().includes(a.slice(2).toLowerCase()));

test("the blocked payees are read from either name and kept out of the public view", () => {
  assert.deepEqual(loadConfig({ ...DEV_PRICES, BLOCKED_PAYEES: BLOCKED[0] }).blocked, [BLOCKED[0]]);
  assert.deepEqual(d.config.blocked, BLOCKED);
  assert.deepEqual(leaks(JSON.stringify(publicView(d.config))), []);
});

test("the blocked payees never appear in any public or operator output", async () => {
  const outputs: string[] = [];
  for (const path of ["/v1/config", "/openapi.json", "/health", "/ready", "/v1/catalog"]) outputs.push(await (await d.request(path)).text());
  for (const path of ["/metrics", "/v1/ops/funding", "/v1/ops/accounts", "/v1/ops/usage", "/v1/ops/agents", "/v1/ops/seats", "/v1/ops/tasks"]) {
    const res = await d.request(path, { headers: await d.opsHeaders("GET", path) });
    assert.equal(res.status, 200, path);
    outputs.push(await res.text());
  }
  outputs.push(d.lines.join("\n"));
  assert.deepEqual(outputs.flatMap(leaks), []);
});
