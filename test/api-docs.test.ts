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

test("a team quote advertises new seats and the per-seat and wallet caps", () => {
  const doc = openapi({ publicUrl: "https://desk.test" });
  type Schema = { properties: Record<string, Schema>; const?: string; maximum?: number; minimum?: number };
  const operation = doc.paths["/v1/bundles"]!.post as { requestBody: { content: { "application/json": { schema: Schema } } } };
  const { seats, request } = operation.requestBody.content["application/json"].schema.properties;
  assert.deepEqual([seats!.minimum, seats!.maximum], [2, 100]);
  const fields = request!.properties;
  assert.equal(fields.product!.const, "seat");
  assert.ok(!("agentId" in fields) && !("agent" in fields));
  assert.deepEqual(Object.keys(fields.caps!.properties).sort(), ["allSeats", "model", "spend"]);
  for (const cap of ["model", "spend", "allSeats"]) assert.ok(current().includes(`\`request.caps.${cap}\``));
});

test("clients can discover session reads, messaging and revocation without granting access to note text", () => {
  const doc = openapi({ publicUrl: "https://desk.test" });
  const auth = (path: string, method = "get") => (doc.paths[path]![method] as { security: Record<string, unknown>[] }).security;
  const seat = "/v1/seats/{agentId}";
  assert.equal(doc.components.securitySchemes.session.name, "X-Client-Session");
  assert.equal(doc.components.securitySchemes.seatSession.name, "X-Seat-Session");
  assert.deepEqual(auth("/v1/seats"), [{ session: [] }]);
  assert.deepEqual(auth("/v1/sessions/end", "post"), [{ session: [] }]);
  assert.deepEqual(auth(`${seat}/sessions/end`, "post"), [{ seatSession: [] }]);
  for (const suffix of ["", "/messages", "/messages/{taskId}", "/contacts", "/schedules", "/usage", "/notes", "/skills/status"]) {
    assert.deepEqual(auth(seat + suffix), [{ seat: [] }, { seatSession: [] }, { session: [] }], suffix);
  }
  for (const suffix of ["/notes/{name}", "/notebook"]) assert.deepEqual(auth(seat + suffix), [{ seat: [] }]);
  assert.deepEqual(auth(`${seat}/messages`, "post"), [{ session: [] }, {}]);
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
