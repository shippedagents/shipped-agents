import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { API_DOC, cell, current } from "../ops/api-docs.ts";

test("docs/api.md is generated from the OpenAPI document as it is now", () => {
  assert.ok(readFileSync(API_DOC, "utf8") === current(), "docs/api.md is stale. Run: node --disable-warning=ExperimentalWarning ops/api-docs.ts");
});

test("the API document covers every route and keeps to the copy standard", () => {
  const text = current();
  for (const route of ["POST /v1/quotes", "POST /v1/quotes/{id}/accept", "POST /v1/quotes/{id}/pay", "GET /v1/tasks/{id}/report", "GET /v1/tasks/{id}/envelope"]) assert.ok(text.includes(`### \`${route}\``), route);
  assert.doesNotMatch(text, /—/);
  assert.doesNotMatch(text, /agents\.shipped\.bond/);
});

test("a table cell keeps its row whole, whatever backslashes come before a pipe", () => {
  assert.equal(cell("Matches `^\\d+$`."), "Matches `^\\d+$`.");
  assert.equal(cell("a | b"), "a \\| b");
  assert.equal(cell("ends in \\| here"), "ends in \\\\\\| here");
  assert.equal(cell("two\nlines"), "two lines");
});
