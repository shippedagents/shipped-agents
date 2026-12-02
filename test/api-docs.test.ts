import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { API_DOC, cell, current } from "../ops/api-docs.ts";
import { failures, routesOf } from "../ops/docs-reference.ts";
import { openapi, openapiPath, ROUTES } from "../src/openapi.ts";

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

// The error table says where each refusal comes from; the routes it names there must list its status.
test("every status a route's refusals carry is listed in the OpenAPI document for a route they come from", () => {
  const doc = openapi({ publicUrl: "https://desk.test" }) as { paths: Record<string, Record<string, { responses: Record<string, unknown> }>> };
  const unlisted = failures()
    .filter((f) => f.reach === "http")
    .flatMap((f) => {
      const from = routesOf(f).split(" but ")[0]!;
      const routes = [...from.matchAll(/`(?:(GET|POST|PUT) )?(\/[^`]*)`/g)].flatMap(([, method, path]) => ROUTES.filter((r) => (!method || r.method === method.toLowerCase()) && (openapiPath(r.path) === path || openapiPath(r.path).startsWith(`${path}/`))));
      return routes.length && !routes.some((r) => String(f.status) in doc.paths[openapiPath(r.path)]![r.method]!.responses) ? [`${f.status} ${f.code} from ${from}`] : [];
    });
  assert.deepEqual(unlisted, []);
});

test("a table cell keeps its row whole, whatever backslashes come before a pipe", () => {
  assert.equal(cell("Matches `^\\d+$`."), "Matches `^\\d+$`.");
  assert.equal(cell("a | b"), "a \\| b");
  assert.equal(cell("ends in \\| here"), "ends in \\\\\\| here");
  assert.equal(cell("two\nlines"), "two lines");
});
