import { test } from "node:test";
import assert from "node:assert/strict";
import { grokBuild } from "../src/grok/build.ts";
import { guard } from "../src/net.ts";

const key = "test-api-key";
const agentId = "bc-00000000-0000-0000-0000-000000000001";
const runId = "run-00000000-0000-0000-0000-000000000002";
const start = { type: "start", environment: "qa-mac", prompt: "Test a guest session." } as const;
const run = { id: runId, agentId, status: "CREATING" };
const created = { agent: { id: agentId, status: "ACTIVE" }, run };
const listing = { items: [run] };
const endpoint = "https://api.cursor.com/v1/agents";
const runs = `${endpoint}/${agentId}/runs`;

function fixture(...responses: unknown[]) {
  const calls: Request[] = [];
  const net = guard({
    env: {},
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    transport: async (req) => {
      calls.push(req);
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return response instanceof Response ? response : Response.json(response);
    },
  });
  return { calls, net };
}

test("a launch uses the supplied agent id and only its named environment, without opening a PR", async () => {
  const { calls, net } = fixture(created);
  assert.deepEqual(await grokBuild(net, key, agentId, start), { agentId, runId, status: "CREATING" });
  assert.equal(calls.length, 1);
  const req = calls[0]!;
  assert.equal(req.method, "POST");
  assert.equal(req.url, endpoint);
  assert.equal(req.redirect, "error");
  assert.equal(req.headers.get("authorization"), `Bearer ${key}`);
  assert.equal(req.headers.get("content-type"), "application/json");
  assert.deepEqual(await req.json(), {
    agentId, env: { type: "cloud", name: start.environment }, prompt: { text: start.prompt },
    autoCreatePR: false, workOnCurrentBranch: false,
  });
});

test("a repository-free launch leaves out both the environment and repositories", async () => {
  const { calls, net } = fixture(created);
  await grokBuild(net, key, agentId, { type: "start", prompt: start.prompt });
  const body = await calls[0]!.json() as Record<string, unknown>;
  assert.equal("env" in body, false);
  assert.equal("repos" in body, false);
});

test("bad launch settings and unsafe agent IDs cannot reach the provider", async () => {
  const { net } = fixture();
  await assert.rejects(grokBuild(net, key, agentId, { ...start, environment: " " }));
  await assert.rejects(grokBuild(net, "", agentId, start));
  await assert.rejects(grokBuild(net, key, agentId + "/../other", { type: "cancel" }));
  assert.equal(net.used(), 0);
});

test("the client does not retry or disclose response, redirect or transport details on a failed launch", async () => {
  for (const response of [
    new Response(key, { status: 409 }), Response.redirect(`https://example.com/${key}`),
    new Error(key), new Response(key), { agent: { id: agentId.replace(/1$/, "2") }, run },
    { ...created, run: { ...run, agentId: agentId.replace(/1$/, "2") } }, { ...created, run: { ...run, status: key } },
  ]) {
    const { net } = fixture(response);
    await assert.rejects(grokBuild(net, key, agentId, start), (e) => e instanceof Error && !e.message.includes(key));
    assert.equal(net.used(), 1);
  }
  const { net } = fixture(new Response(JSON.stringify(created) + "     "));
  net.limits.maxBytes = JSON.stringify(created).length;
  await assert.rejects(grokBuild(net, key, agentId, start), /cut short/);
});

test("status and cancel act on the newest run on the launch agent, after a follow-up too", async () => {
  const older = { ...run, id: runId.replace(/2$/, "3"), status: "FINISHED" };
  for (const response of [{ items: [run, older], nextCursor: "next-page" }, { ...listing, nextCursor: null }]) {
    const { calls, net } = fixture(response, { id: runId });
    assert.deepEqual(await grokBuild(net, key, agentId, { type: "cancel" }), { agentId, runId, status: "CANCELLED" });
    assert.deepEqual(calls.map((r) => [r.method, r.url]), [["GET", `${runs}?limit=1`], ["POST", `${runs}/${runId}/cancel`]]);
  }
  for (const response of [
    { items: [] }, { items: [run, { ...older, agentId: agentId.replace(/1$/, "2") }] },
    { items: [{ ...run, agentId: agentId.replace(/1$/, "2") }] }, { items: [{ ...run, id: runId + "/../other" }] },
  ]) {
    const { net } = fixture(response);
    await assert.rejects(grokBuild(net, key, agentId, { type: "cancel" }));
    assert.equal(net.used(), 1);
  }
  const reflected = fixture({ items: [{ ...run, id: runId.replace("00000000", "deadbeef") }] });
  await assert.rejects(grokBuild(reflected.net, "deadbeef", agentId, { type: "cancel" }));
  assert.equal(reflected.net.used(), 1);
  for (const response of [{ ...run, id: runId.replace(/2$/, "1") }, { ...run, agentId: agentId.replace(/1$/, "2") }]) {
    const { net } = fixture(listing, response);
    await assert.rejects(grokBuild(net, key, agentId, { type: "status" }));
  }
});

test("the run status controls the report and a live run has no final result", async () => {
  for (const status of ["CREATING", "RUNNING", "WAITING_FOR_BACKGROUND_WORK"]) {
    const { calls, net } = fixture(listing, { ...run, status, result: "draft" });
    assert.deepEqual(await grokBuild(net, key, agentId, { type: "status" }), { agentId, runId, status });
    assert.deepEqual(calls.map((r) => [r.method, r.url]), [["GET", `${runs}?limit=1`], ["GET", `${runs}/${runId}`]]);
  }
});

test("cancellation requires confirmation for the selected run and leaves terminal runs alone", async () => {
  const { calls, net } = fixture(listing, { id: runId });
  assert.deepEqual(await grokBuild(net, key, agentId, { type: "cancel" }), { agentId, runId, status: "CANCELLED" });
  assert.deepEqual(calls.map((r) => [r.method, r.url]), [["GET", `${runs}?limit=1`], ["POST", `${runs}/${runId}/cancel`]]);
  for (const response of [new Response("", { status: 409 }), { id: runId.replace(/2$/, "1") }]) {
    await assert.rejects(grokBuild(fixture(listing, response).net, key, agentId, { type: "cancel" }));
  }
  for (const status of ["ERROR", "CANCELLED", "EXPIRED"]) {
    const terminal = { ...run, status };
    const f = fixture({ items: [terminal] }, terminal);
    assert.deepEqual(await grokBuild(f.net, key, agentId, { type: "cancel" }), { agentId, runId, status });
    assert.ok(f.calls.every((r) => r.method === "GET"));
  }
});

test("reports include bounded evidence metadata and redact credentials and download links", async () => {
  const url = "https://example.com/evidence?signature=never-shown";
  const result = `Two checks failed. ${url} ${key} ${Buffer.from(key).toString("base64")} ${"x".repeat(12_000)}`;
  const paths = ["artifacts/phone/first.png", "artifacts/desktop.webm", "report.md", "../file.md", "/tmp/file.png", "a/../file.png", "x.js", url, `${key}.png`];
  const { calls, net } = fixture(listing, { ...run, status: "FINISHED", result }, { items: paths.map((path) => ({ path, sizeBytes: 123, url })) });
  const report = await grokBuild(net, key, agentId, { type: "status" });
  assert.equal(report.status, "FINISHED");
  assert.equal(report.resultTruncated, true);
  assert.equal(report.result?.length, 8000);
  assert.match(report.result!, /^Two checks failed/);
  assert.doesNotMatch(JSON.stringify(report), /never-shown|example\.com|test-api-key|dGVzdC1hcGkta2V5/);
  assert.deepEqual(report.artifacts, paths.slice(0, 3).map((path) => ({ path, sizeBytes: 123 })));
  assert.equal(report.artifactsTruncated, true);
  assert.equal(calls.length, 3);
  assert.equal(calls[2]!.url, `${endpoint}/${agentId}/artifacts`);
  assert.equal(calls[2]!.method, "GET");
});

test("missing, empty and oversized artifact lists are distinguishable", async () => {
  const status = (artifacts: unknown) => grokBuild(fixture(listing, { ...run, status: "FINISHED" }, artifacts).net, key, agentId, { type: "status" });
  assert.equal((await status(new Response(key, { status: 503 }))).artifactsUnavailable, true);
  const empty = await status({ items: [] });
  assert.deepEqual(empty.artifacts, []);
  assert.equal(empty.artifactsTruncated, false);
  const partial = await status({ items: [{ path: "desktop.png", sizeBytes: 123 }], nextCursor: "more" });
  assert.equal(partial.artifactsTruncated, true);
  const large = await status({ items: Array.from({ length: 75 }, (_, i) => ({ path: `step-${i}.png`, sizeBytes: i })) });
  assert.equal(large.artifacts?.length, 64);
  assert.equal(large.artifactsTruncated, true);
});
