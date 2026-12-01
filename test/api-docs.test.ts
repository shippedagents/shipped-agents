import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { API_DOC, cell, current } from "../ops/api-docs.ts";
import { openapiPath, ROUTES } from "../src/openapi.ts";

test("docs/api.md is generated from the OpenAPI document as it is now", () => {
  assert.ok(readFileSync(API_DOC, "utf8") === current(), "docs/api.md is stale. Run: node --disable-warning=ExperimentalWarning ops/api-docs.ts");
});

// That every route the desk serves is in ROUTES, or has a reason not to be, is checked against the router in
// test/desk-entry.test.ts.
test("the API document has a section for every route in the OpenAPI document and keeps to the copy standard", () => {
  const text = current();
  for (const route of ROUTES) assert.ok(text.includes(`### \`${route.method.toUpperCase()} ${openapiPath(route.path)}\``), `${route.method} ${route.path}`);
  assert.doesNotMatch(text, /—/);
  assert.doesNotMatch(text, /agents\.shipped\.bond/);
});

test("a table cell keeps its row whole, whatever backslashes come before a pipe", () => {
  assert.equal(cell("Matches `^\\d+$`."), "Matches `^\\d+$`.");
  assert.equal(cell("a | b"), "a \\| b");
  assert.equal(cell("ends in \\| here"), "ends in \\\\\\| here");
  assert.equal(cell("two\nlines"), "two lines");
});
