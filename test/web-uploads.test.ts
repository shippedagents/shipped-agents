import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { readDir, toBundle } from "../src/skills/check.ts";
import { manifestJsonc, skillMd } from "../src/skills/template.ts";
import { reachOf } from "../web/catalog.ts";
import { emptyBuild, problemsOf, restoreBuild } from "../web/console.ts";
import { checkPicked, readPicked } from "../web/skills.ts";
import { BUILTIN_SKILLS, replaceStaged, retryable, secretsNeeded, stageOf, uploadConflicts, walkDropped, type DroppedEntry } from "../web/uploads.ts";
import { undirected } from "../web/format.ts";
import { contentHash } from "../src/client/messages.ts";
import { readBundle } from "../web/catalog.ts";
import { checkSkill } from "../src/skills/check.ts";
import { skillFolder } from "./web-flows.ts";

const client = privateKeyToAccount(generatePrivateKey()).address;

const picked = (dir: string, folder: string) =>
  readDir(dir)
    .filter((e) => e.kind === "file")
    .map((e) => ({ path: `${folder}/${e.path}`, size: e.bytes!.length, read: async () => new Uint8Array(e.bytes!) }));

const reportOf = async (dir: string, folder: string, extra: { path: string; text: string }[] = []) =>
  checkPicked(await readPicked([...picked(dir, folder), ...extra.map((x) => ({ path: `${folder}/${x.path}`, size: x.text.length, read: async () => new TextEncoder().encode(x.text) }))]));

test("uploads: the built-in skills the page knows are the ones the desk ships", () => {
  assert.deepEqual([...BUILTIN_SKILLS].sort(), readdirSync("skills").sort());
});

test("uploads: a folder that passes the check is staged with its hash and manifest, and one that fails is not", async () => {
  const dir = skillFolder(client, "price-notes").dir;
  const staged = stageOf(await reportOf(dir, "price-notes"))!;
  assert.equal(staged.name, "price-notes");
  assert.equal(staged.hash, checkSkill(readDir(dir), { folder: "price-notes" }).hash, "the hash the CLI computes for the same folder");
  assert.deepEqual([staged.state, staged.manifest.hosts], ["waiting", ["prices.example.com"]]);
  const bad = await reportOf(skillFolder(client, "price-notes").dir, "price-notes", [{ path: "fetch.sh", text: "#!/bin/sh\n" }]);
  assert.equal(stageOf(bad), null);
});

test("uploads: dropping a corrected folder replaces only the skill of that name", async () => {
  const a = stageOf(await reportOf(skillFolder(client, "price-notes").dir, "price-notes"))!;
  const b = stageOf(await reportOf(skillFolder(client, "alpha-notes").dir, "alpha-notes"))!;
  const again = { ...a, version: "1.0.1" };
  assert.deepEqual(replaceStaged(replaceStaged([a], b), again).map((u) => [u.name, u.version]), [["alpha-notes", "1.0.0"], ["price-notes", "1.0.1"]]);
});

test("uploads: a built-in name or a chosen catalog skill's name stops the quote, at the upload", async () => {
  const notes = { ...stageOf(await reportOf(skillFolder(client, "price-notes").dir, "price-notes"))!, name: "notes" };
  const twin = { ...notes, name: "price-history" };
  const found = uploadConflicts([notes, twin], ["price-history"]);
  assert.deepEqual(found.map((c) => [c.kind, c.skills]), [["blocking", ["notes"]], ["blocking", ["price-history"]]]);
  const config = { engagementRegistry: "0x01", till: "0x02", revenueWallet: "0x03", prices: { jobMin: "1", jobMax: "2", run: "3", seat: "4" }, takesWork: true, workerBondBps: 1000, seats: { grace: 604800, renewWindow: 604800, markupBps: 0, modelCap: "50000000", spendCap: "50000000" } };
  const seat = { ...emptyBuild(), product: "seat" as const, brief: "Keep a note on every new x402 seller on Base each week.", skills: ["price-history"], uploads: [twin] };
  assert.match(problemsOf(seat, { config, client, now: 0 }).skills.skills!, /price-history is also a catalog skill you chose/);
});

test("uploads: each finding in the page's report carries the checker's rule, and its line where the checker knows it", async () => {
  const dir = skillFolder(client, "price-notes").dir;
  const report = await reportOf(dir, "price-notes", [{ path: "references/hosts.md", text: "# Hosts\n\nCall https://other.example.com for more.\n" }]);
  const warning = report.files.find((f) => f.path === "references/hosts.md")!.warnings[0]!;
  assert.match(warning.message, /Mentions other\.example\.com/);
  assert.deepEqual([warning.rule, warning.line], ["host-undeclared", 3]);
  const refused = await reportOf(dir, "price-notes", [{ path: "fetch.sh", text: "#!/bin/sh\n" }]);
  assert.deepEqual(refused.files.find((f) => f.path === "fetch.sh")!.problems.map((p) => [p.rule, p.line]), [["file-type", undefined], ["file-binary", undefined]]);
});

test("uploads: a dropped folder is read in batches, nested folders included, as a folder pick would give it", async () => {
  const file = (name: string, text: string): DroppedEntry => ({ name, isFile: true, isDirectory: false, file: (ok) => ok({ size: text.length, arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer }) });
  const dir = (name: string, batches: DroppedEntry[][]): DroppedEntry => ({ name, isFile: false, isDirectory: true, createReader: () => { const queue = [...batches, []]; return { readEntries: (ok) => ok(queue.shift() ?? []) }; } });
  const root = dir("acme", [[file("SKILL.md", "x"), dir("references", [[file("a.md", "aa")], [file("b.md", "bbb")]])], [file("shipped.json", "{}")]]);
  const files = await walkDropped(root);
  assert.deepEqual(files.map((f) => [f.path, f.size]), [["acme/SKILL.md", 1], ["acme/references/a.md", 2], ["acme/references/b.md", 3], ["acme/shipped.json", 2]]);
  assert.equal(new TextDecoder().decode(await files[2]!.read()), "bbb");
});

test("uploads: the reach sheet counts a seat's own skills, and the secrets asked for after signing cover both kinds", async () => {
  const crm = stageOf(await reportOf("examples/crm-lookup", "crm-lookup"))!;
  const reach = reachOf([], new Map(), client, [crm]);
  assert.deepEqual(reach.hosts.map((h) => [h.host, h.skills]), [["api.crm.example.com", ["crm-lookup"]], ["mcp.crm.example.com", ["crm-lookup"]]]);
  assert.deepEqual(reach.servers.map((s) => s.name), ["crm"]);
  assert.deepEqual(secretsNeeded([crm], [{ skill: "price-history", secrets: ["PRICES_KEY"] }]), [
    { skill: "crm-lookup", name: "CRM_API_KEY" },
    { skill: "crm-lookup", name: "CRM_MCP_TOKEN" },
    { skill: "price-history", name: "PRICES_KEY" },
  ]);
  assert.deepEqual(restoreBuild({ uploads: [crm, { name: 3 }], seat: { taskId: "t", agentId: "12" } }).uploads.map((u) => u.name), ["crm-lookup"]);
});

test("uploads: the template is the two files skills init writes, and it passes the check once a folder holds it", async () => {
  const files = [
    { path: "acme-orders/SKILL.md", text: skillMd("acme-orders") },
    { path: "acme-orders/shipped.json", text: manifestJsonc("acme-orders") },
  ];
  const report = await checkPicked(await readPicked(files.map((f) => ({ path: f.path, size: f.text.length, read: async () => new TextEncoder().encode(f.text) }))));
  assert.equal(report.checked.ok, true, JSON.stringify(report.checked.problems));
  assert.equal(report.checked.name, "acme-orders");
});

test("uploads: a failure that can pass on stays waiting, one the desk decided does not", () => {
  for (const kind of ["declined", "wallet", "network", "busy"]) assert.equal(retryable(kind), true, kind);
  for (const kind of ["desk", "check", "expired", "bug"]) assert.equal(retryable(kind), false, kind);
});

test("uploads: the hash the page says the wallet signs is the one the client signs, over the files as sent", async () => {
  const { dir } = skillFolder(privateKeyToAccount(generatePrivateKey()).address, "price-notes");
  const bundle = toBundle(readDir(dir));
  const read = await readBundle(bundle);
  assert.equal(read.hash, checkSkill(readDir(dir)).hash, "the page recomputes the checked hash from the files it keeps");
  assert.notEqual(contentHash.bundle(bundle), read.hash, "the signature is over the bundle as sent, not the skill hash");
});

test("catalog text: direction controls are removed, so nothing can reorder what sits beside it", () => {
  assert.equal(undirected("Prices\u202E 0x1234\u202C by\u2066x\u2069\u200F"), "Prices 0x1234 byx");
  assert.equal(undirected("Plain name"), "Plain name");
});
