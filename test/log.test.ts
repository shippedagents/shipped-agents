import { test } from "node:test";
import assert from "node:assert/strict";
import { DeskError } from "../src/errors.ts";
import { logger } from "../src/log.ts";

test("a logged error keeps its code, status, cause and code locations, with URLs and blobs scrubbed", () => {
  const lines: string[] = [];
  const log = logger({ write: (line) => lines.push(line) });
  const rpc = Object.assign(new Error("HTTP request failed. URL: https://rpc.example/key-abc123"), { shortMessage: "HTTP request failed.", details: "fetch failed", status: 429 });
  const sent = Object.assign(new Error("Transaction was sent and no receipt came within 120 s.", { cause: rpc }), { code: "unknown", hash: `0x${"ab".repeat(32)}` });
  log.warn("till: movement not done yet", { payment: "p1", error: sent });
  log.error("request failed", { error: new DeskError(409, "busy", `Signed with 0x${"cd".repeat(65)}`) });

  const [first, second] = lines.map((l) => JSON.parse(l) as { error: Record<string, unknown> });
  assert.equal(first!.error.code, "unknown");
  assert.equal(first!.error.hash, `0x${"ab".repeat(32)}`, "a transaction hash is kept");
  const cause = first!.error.cause as Record<string, unknown>;
  assert.deepEqual([cause.status, cause.shortMessage, cause.details], [429, "HTTP request failed.", "fetch failed"]);
  assert.equal(cause.message, "HTTP request failed. URL: https://[redacted]");
  assert.ok(Array.isArray(first!.error.stack) && (first!.error.stack as string[]).every((frame) => frame.startsWith("at ")));
  assert.deepEqual([second!.error.code, second!.error.status, second!.error.message], ["busy", 409, "Signed with 0x[redacted]"]);
  assert.ok(!lines.join("\n").includes("key-abc123"));
});
