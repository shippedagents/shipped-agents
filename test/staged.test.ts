import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { signSeatRead } from "../src/access.ts";
import { checkSkill, readDir, toBundle, type Bundle } from "../src/skills/check.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";
import { syncedPaths } from "./synced.ts";
import { skillFolder } from "./web-flows.ts";

/**
 * A seat's own skills staged against its quote before the seat exists: taken only as the terms name them, sealed,
 * never served back, loaded when the seat is recorded, and dropped when the quote lapses or the seat never opens.
 */
let d: DeskWorld;
before(async () => {
  d = await deskWorld({ env: { SA_LIMITS: JSON.stringify({ ip: { burst: 5000, perMinute: 5000 }, quoteIp: { burst: 500, perMinute: 500 }, quoteClient: { burst: 500, perMinute: 500 }, openQuotes: 50 }) } });
  await d.addAgent("pool");
});
after(() => d.stop());

const DESK = "http://desk.test";
const brief = "Answer our partner inbox and keep notes on every thread.";
const b64 = (text: string) => Buffer.from(text).toString("base64");

function folder(client: PrivateKeyAccount, name: string) {
  const { dir } = skillFolder(client.address, name);
  const bundle = toBundle(readDir(dir));
  return { bundle, hash: checkSkill(readDir(dir)).hash! };
}

async function seatQuote(client: PrivateKeyAccount, uploads: { name: string; hash: string }[]) {
  await d.addAgent("seat");
  return d.quote({ product: "seat", client: client.address, brief, uploads });
}
const stage = async (quoteId: string, bundle: unknown) => {
  const res = await d.post(`/v1/quotes/${quoteId}/skills`, { bundle });
  return { status: res.status, body: (await res.json()) as { error?: string; detail?: string; name?: string; state?: string; problems?: { message: string; rule?: string }[] } };
};
async function pay(client: PrivateKeyAccount, q: Awaited<ReturnType<typeof seatQuote>>) {
  const res = await d.payer(client)(`${DESK}/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, q) }) });
  const body = (await res.json()) as { task: { id: string } };
  assert.equal(res.status, 202, JSON.stringify(body));
  await until(() => d.store.tasks.get(body.task.id)!.state === "working", "the seat to start");
  return { taskId: body.task.id, agentId: (q.terms as { agentId: string }).agentId };
}
const stagedFiles = (quoteId: string) => (existsSync(join(d.config.dataDir, "staged", quoteId)) ? readdirSync(join(d.config.dataDir, "staged", quoteId)) : []);

test("the terms' private part names each skill of the client's own by its hash, and staging takes those files, sealed", async () => {
  const client = await d.client(20_000_000n);
  const notes = folder(client, "price-notes");
  const q = await seatQuote(client, [{ name: "price-notes", hash: notes.hash }]);
  assert.deepEqual((q.private as { uploads: unknown }).uploads, [{ name: "price-notes", hash: notes.hash }]);
  assert.equal((q.terms as { uploads?: unknown }).uploads, undefined, "the public terms name none of them");
  const staged = await stage(q.quoteId, notes.bundle);
  assert.deepEqual([staged.status, staged.body], [201, { name: "price-notes", hash: notes.hash, state: "staged" }]);
  const [file] = stagedFiles(q.quoteId);
  assert.equal(file, "price-notes.sealed");
  const sealed = readFileSync(join(d.config.dataDir, "staged", q.quoteId, file!), "utf8");
  const skillMd = Buffer.from(notes.bundle.files.find((f) => f.path === "SKILL.md")!.content, "base64").toString();
  assert.ok(!sealed.includes(skillMd.slice(0, 40)) && !notes.bundle.files.some((f) => sealed.includes(f.content)), "the files are sealed on the desk");
  assert.equal((await d.request(`/v1/quotes/${q.quoteId}/skills`)).status, 404, "nothing staged is served back");
  const seatQuoteNoUploads = await seatQuote(client, []);
  assert.deepEqual((seatQuoteNoUploads.private as { uploads: unknown }).uploads, [], "a seat with none names none");
});

test("a staged skill is on disk, in a folder on disk, before the desk records it as staged", async (t) => {
  const client = await d.client(20_000_000n);
  const notes = folder(client, "price-notes");
  const q = await seatQuote(client, [{ name: "price-notes", hash: notes.hash }]);
  const root = join(d.config.dataDir, "staged");
  const synced = syncedPaths(t);
  assert.equal((await stage(q.quoteId, notes.bundle)).status, 201);
  const ours = synced.filter((p) => p.startsWith(root)).map((p) => p.replace(root, "<staged>").replace(/\.[0-9a-f]{12}\.tmp$/, ".tmp"));
  assert.deepEqual(ours, ["<staged>", `<staged>/${q.quoteId}/price-notes.sealed.tmp`, `<staged>/${q.quoteId}`]);
});

test("staging is refused for files the terms do not name, for a paid or lapsed quote, and past every limit the page holds to", async () => {
  const client = await d.client(20_000_000n);
  const notes = folder(client, "price-notes");
  const q = await seatQuote(client, [{ name: "price-notes", hash: notes.hash }]);
  const refused = async (quoteId: string, bundle: unknown) => {
    const { status, body } = await stage(quoteId, bundle);
    return [status, body.error];
  };
  const changed: Bundle = { files: notes.bundle.files.map((f) => (f.path === "SKILL.md" ? { ...f, content: b64(`${Buffer.from(f.content, "base64").toString()}\nOne more line.\n`) } : f)) };
  // Changed files and a name the terms do not list are refused alike, with nothing of the terms in the answer.
  const [other, unnamed] = [await stage(q.quoteId, changed), await stage(q.quoteId, folder(client, "crm-notes").bundle)];
  assert.deepEqual([other.status, other.body.error], [409, "not_in_terms"]);
  assert.deepEqual(unnamed, other, "the same answer whichever way the files differ");
  assert.ok(!JSON.stringify(other.body).includes(notes.hash.slice(2, 18)), "the hash the terms name is not echoed");
  assert.deepEqual(await refused(randomUUID(), notes.bundle), [404, "unknown_quote"]);
  const run = await d.quote({ product: "run", client: client.address, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call." });
  assert.deepEqual(await refused(run.quoteId, notes.bundle), [400, "wrong_product"]);
  assert.deepEqual(await refused(q.quoteId, "not a bundle"), [400, "bad_bundle"]);
  assert.equal((await d.post(`/v1/quotes/${q.quoteId}/skills`, {})).status, 400);

  const add = (files: { path: string; content: string }[]): Bundle => ({ files: [...notes.bundle.files, ...files] });
  const limits: [string, Bundle, number, string][] = [
    ["201 files", add(Array.from({ length: 201 - notes.bundle.files.length }, (_, i) => ({ path: `refs/${i}.md`, content: b64("x\n") }))), 422, "skill-file-count"],
    ["a file over 256 KB", add([{ path: "refs/big.md", content: b64("x".repeat(256 * 1024 + 1)) }]), 422, "file-too-large"],
    ["a binary", add([{ path: "refs/tool.md", content: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1]).toString("base64") }]), 422, "file-binary"],
    ["code", add([{ path: "run.sh", content: b64("#!/bin/sh\n") }]), 422, "file-type"],
  ];
  for (const [what, bundle, status, rule] of limits) {
    const { status: got, body } = await stage(q.quoteId, bundle);
    assert.equal(got, status, what);
    assert.ok(body.problems?.some((p) => p.rule === rule), `${what}: ${JSON.stringify(body.problems)}`);
  }
  assert.deepEqual(await refused(q.quoteId, add([{ path: `${"deep/".repeat(110)}x.md`, content: b64("x\n") }])), [400, "bad_bundle"], "a path longer than a desk takes");
  assert.deepEqual(await refused(q.quoteId, add(Array.from({ length: 202 - notes.bundle.files.length }, (_, i) => ({ path: `refs/${i}.md`, content: b64("x\n") })))), [400, "bad_bundle"], "past 201 files the bundle is not read at all");
  const total = add(Array.from({ length: 9 }, (_, i) => ({ path: `refs/part-${i}.md`, content: b64("y".repeat(250 * 1024)) })));
  const tooMuch = await d.post(`/v1/quotes/${q.quoteId}/skills`, { bundle: total });
  assert.ok(tooMuch.status === 413 || tooMuch.status === 422, `over 2 MB in all: ${tooMuch.status}`);
  assert.deepEqual(stagedFiles(q.quoteId), [], "nothing refused is kept");

  assert.equal((await stage(q.quoteId, notes.bundle)).status, 201);
  await pay(client, q);
  assert.deepEqual(await refused(q.quoteId, notes.bundle), [409, "quote_paid"]);
  const lapsing = await seatQuote(client, [{ name: "price-notes", hash: notes.hash }]);
  await d.travel(3_700);
  assert.deepEqual(await refused(lapsing.quoteId, notes.bundle), [410, "quote_expired"]);
});

test("what was staged loads when the seat is recorded, is shown to its holder only, and a seat is not paid for before every skill it names is sent", async () => {
  const client = await d.client(20_000_000n);
  const notes = folder(client, "price-notes");
  const other = folder(client, "crm-notes");
  const q = await seatQuote(client, [{ name: "price-notes", hash: notes.hash }, { name: "crm-notes", hash: other.hash }]);
  assert.equal((await stage(q.quoteId, notes.bundle)).status, 201);
  const before = await d.balance(client.address);
  const refused = await d.payer(client)(`${DESK}/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, q) }) });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: "skills_not_staged", detail: "The desk has not received the files of your skill crm-notes, which this seat's terms name. Nothing was charged. Send its files, then pay again." });
  assert.equal(await d.balance(client.address), before, "nothing was charged");
  assert.equal((await stage(q.quoteId, other.bundle)).status, 201);
  const { agentId } = await pay(client, q);
  d.staged.sweep();
  assert.deepEqual(stagedFiles(q.quoteId), [], "loaded, the sealed copy is dropped once the opening has committed");
  const res = await d.request(`/v1/seats/${agentId}/skills/status`, { headers: await signSeatRead(client, agentId, d.config.publicUrl) });
  const { skills } = (await res.json()) as { skills: { name: string; source: string; hash: string; state: string; reason: string | null }[] };
  assert.deepEqual(skills.map((s) => [s.name, s.source, s.state]).sort(), [["crm-notes", "upload", "loaded"], ["price-notes", "upload", "loaded"]]);
  assert.equal(skills.find((s) => s.name === "price-notes")!.hash, notes.hash);
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  const stranger = privateKeyToAccount(generatePrivateKey());
  assert.equal((await d.request(`/v1/seats/${agentId}/skills/status`, { headers: await signSeatRead(stranger, agentId, d.config.publicUrl) })).status, 403, "only the holder reads it");
  assert.equal((await d.request(`/v1/seats/${agentId}/skills/status`)).status, 401);
  // The public list shows a seat's own skills by hash alone; the holder reads them named, and nobody else can.
  const shown = ((await (await d.request(`/v1/seats/${agentId}/skills`)).json()) as { skills: { name: string; source: string; version: string; hash: string }[] }).skills.filter((s) => s.source === "upload");
  assert.deepEqual(shown.map((s) => [s.name, s.version]).sort(), [[notes.hash, ""], [other.hash, ""]].sort(), "by hash, with no name or version");
  const holding = await d.request(`/v1/seats/${agentId}/skills`, { headers: await signSeatRead(client, agentId, d.config.publicUrl) });
  assert.deepEqual(((await holding.json()) as { skills: { name: string; source: string }[] }).skills.filter((s) => s.source === "upload").map((s) => s.name).sort(), ["crm-notes", "price-notes"]);
  assert.equal(holding.headers.get("cache-control"), "private, no-store");
  assert.equal((await d.request(`/v1/seats/${agentId}/skills`, { headers: await signSeatRead(stranger, agentId, d.config.publicUrl) })).status, 403, "a proof from anyone else is refused");
  assert.ok(!(await (await d.request(`/v1/agents/${agentId}/skills`)).text()).includes("price-notes"), "nor does the agent's public record name it");
});

test("what was staged stays sealed until the seat's opening commits, so a rollback loads it on the next try", async () => {
  const client = await d.client(20_000_000n);
  const notes = folder(client, "price-notes");
  const q = await seatQuote(client, [{ name: "price-notes", hash: notes.hash }]);
  assert.equal((await stage(q.quoteId, notes.bundle)).status, 201);
  const agentId = (q.terms as { agentId: string }).agentId;
  const state = () => (d.store.db.prepare("select state from staged_skills where quote_id = ?").get(q.quoteId) as { state: string }).state;
  assert.throws(() => d.store.tx(() => {
    d.staged.load(agentId, q.quoteId);
    throw new Error("stopped before the commit");
  }));
  assert.equal(state(), "staged");
  d.staged.sweep();
  assert.deepEqual(stagedFiles(q.quoteId), ["price-notes.sealed"], "the sealed copy is still there");
  d.staged.load(agentId, q.quoteId);
  assert.equal(state(), "loaded", "the next try loads it");
  d.staged.sweep();
  assert.deepEqual(stagedFiles(q.quoteId), []);
});

test("what was staged is dropped when the quote lapses unpaid, or when its seat never opens", async () => {
  const client = await d.client(20_000_000n);
  const notes = folder(client, "price-notes");
  const lapses = await seatQuote(client, [{ name: "price-notes", hash: notes.hash }]);
  assert.equal((await stage(lapses.quoteId, notes.bundle)).status, 201);
  const fails = await seatQuote(client, [{ name: "price-notes", hash: notes.hash }]);
  assert.equal((await stage(fails.quoteId, notes.bundle)).status, 201);
  d.store.tasks.add({ id: randomUUID(), product: "seat", quote_id: fails.quoteId, engagement_id: null, agent_id: (fails.terms as { agentId: string }).agentId, client: client.address, job_id: null, payment_key: null, signature: null, parent: null, brief: null, state: "failed" as never });
  assert.ok(d.staged.sweep() >= 1);
  assert.deepEqual(stagedFiles(fails.quoteId), [], "a seat that never opened drops its staged skills at once");
  assert.deepEqual(stagedFiles(lapses.quoteId), ["price-notes.sealed"], "an open quote keeps them");
  await d.travel(3_700);
  assert.ok(d.staged.sweep() >= 1);
  assert.deepEqual(stagedFiles(lapses.quoteId), [], "a lapsed quote drops them");
  assert.equal(Number((d.store.db.prepare("select count(*) as n from staged_skills where quote_id in (?, ?)").get(lapses.quoteId, fails.quoteId) as { n: number }).n), 0);
});
