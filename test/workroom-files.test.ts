import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { openEnclave } from "../src/enclave.ts";
import { archivePool, FRAME, frameReader, frameWriter, PoolError, roomFor } from "../src/workroom/pool.ts";
import { EVIDENCE, WALLET_INPUT_BYTES } from "../src/workroom/wording.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";

const MIB = 1024 * 1024;
const dirs: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-pool-"));
  dirs.push(dir);
  return dir;
};
const sealer = (await openEnclave({ dataDir: scratch(), dev: true })).sealer;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

setFlagsFromString("--expose-gc");
// So a collection frees dead buffers before it returns. V8 sweeps them on another thread by default, and a reading taken
// right after gc() could count tens of MiB already dead.
setFlagsFromString("--no-concurrent-array-buffer-sweeping");
const gc = runInNewContext("gc") as () => void;
/** What the desk holds in memory after a collection: the heap and the buffers outside it. */
const held = () => {
  gc();
  const m = process.memoryUsage();
  return m.heapUsed + m.arrayBuffers;
};

let d: DeskWorld;
before(async () => {
  d = await deskWorld({ env: { SA_SHELL: "1" } });
  const agent = await d.addAgent("pool");
  await d.mint(d.store.agents.get(agent)!.wallet as `0x${string}`, 50_000_000n);
});
after(() => {
  d.stop();
  dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

test("a 256 MiB archive is sealed frame by frame and read back with the desk holding at most 4 MiB more than before", { timeout: 120_000 }, async () => {
  const path = join(scratch(), "archive.sealed");
  const chunk = randomBytes(64 * 1024);
  const total = 256 * MIB;
  const hash = createHash("sha256");
  const base = held();
  let peak = 0;
  const writer = frameWriter(path, "workroom-archive t", sealer);
  for (let at = 0; at < total; at += chunk.length) {
    writer.write(chunk);
    hash.update(chunk);
    if (at % (16 * MIB) === 0) peak = Math.max(peak, held() - base);
  }
  const stored = writer.finish();
  assert.deepEqual(stored, { size: total, sha256: hash.digest("hex") });
  assert.ok(peak < 4 * MIB, `writing held ${(peak / MIB).toFixed(1)} MiB over the baseline`);

  const read = createHash("sha256");
  let size = 0;
  let frames = 0;
  peak = 0;
  for await (const plain of frameReader(path, "workroom-archive t", sealer)) {
    read.update(plain);
    size += plain.length;
    if (frames++ % 16 === 0) peak = Math.max(peak, held() - base);
  }
  assert.deepEqual({ size, sha256: read.digest("hex") }, stored);
  assert.equal(frames, total / FRAME, "1 MiB frames");
  assert.ok(peak < 4 * MIB, `reading held ${(peak / MIB).toFixed(1)} MiB over the baseline`);
});

/** A framed file's frames, each its 4-byte length and sealed blob, to take apart and put back together. */
function framesOf(path: string) {
  const bytes = readFileSync(path);
  const out: Buffer[] = [];
  for (let at = 0; at < bytes.length; ) {
    const n = 4 + bytes.readUInt32BE(at);
    out.push(bytes.subarray(at, at + n));
    at += n;
  }
  return out;
}

async function opens(path: string, label = "workroom-archive t") {
  let got = 0;
  try {
    for await (const plain of frameReader(path, label, sealer)) got += plain.length;
    return { ok: true as const, got };
  } catch (error) {
    assert.ok(error instanceof PoolError, `a PoolError, not ${(error as Error).message}`);
    return { ok: false as const, got, why: error.message };
  }
}

test("a frame dropped, repeated, moved, cut short, flipped or taken from another file does not open", async () => {
  const dir = scratch();
  const path = join(dir, "a.sealed");
  const plain = randomBytes(3 * FRAME + 1234);
  const writer = frameWriter(path, "workroom-archive t", sealer);
  writer.write(plain);
  writer.finish();
  assert.deepEqual(await opens(path), { ok: true, got: plain.length });
  const frames = framesOf(path);
  assert.equal(frames.length, 6, "a start, four data frames and an end");
  const other = join(dir, "b.sealed");
  const otherWriter = frameWriter(other, "workroom-archive u", sealer);
  otherWriter.write(randomBytes(3 * FRAME + 1234));
  otherWriter.finish();
  const foreign = framesOf(other);

  // An earlier write of the same file: its frames carry the same labels, and only the end's sha256 tells them apart.
  const earlier = join(dir, "earlier.sealed");
  const rewrite = frameWriter(earlier, "workroom-archive t", sealer);
  rewrite.write(randomBytes(3 * FRAME + 1234));
  rewrite.finish();
  const stale = framesOf(earlier);

  const flipped = Buffer.from(frames[2]!);
  flipped[flipped.length - 20]! ^= 1;
  const cases: [string, Buffer[] | Buffer, RegExp][] = [
    ["dropped", [frames[0]!, frames[1]!, frames[3]!, frames[4]!, frames[5]!], /not in its place/],
    ["repeated", [frames[0]!, frames[1]!, frames[1]!, frames[2]!, frames[3]!, frames[4]!, frames[5]!], /not in its place/],
    ["moved", [frames[0]!, frames[2]!, frames[1]!, frames[3]!, frames[4]!, frames[5]!], /not in its place/],
    ["from another file", [frames[0]!, frames[1]!, foreign[2]!, frames[3]!, frames[4]!, frames[5]!], /not in its place/],
    ["from an earlier write", [frames[0]!, frames[1]!, stale[2]!, frames[3]!, frames[4]!, frames[5]!], /are not the ones its end names/],
    ["without its end", frames.slice(0, 5), /ends without its end/],
    ["cut short", Buffer.concat(frames).subarray(0, -10), /cut short/],
    ["flipped", [frames[0]!, frames[1]!, flipped, frames[3]!, frames[4]!, frames[5]!], /does not open/],
    ["with more after its end", [...frames, frames[5]!], /not in its place/],
  ];
  for (const [name, parts, why] of cases) {
    const bad = join(dir, `${name}.sealed`);
    writeFileSync(bad, Array.isArray(parts) ? Buffer.concat(parts) : parts);
    const result = await opens(bad);
    assert.equal(result.ok, false, `${name}: refused`);
    assert.match(result.ok ? "" : result.why, why, name);
  }
});

test("a file whose check fails never moves into place, and a write cut off leaves nothing a reader can find", () => {
  const dir = scratch();
  const path = join(dir, "in.sealed");
  const writer = frameWriter(path, "workroom-input q 0", sealer);
  writer.write(Buffer.from("rows"));
  assert.throws(() => writer.finish(() => {
    throw new Error("its sha256 differs");
  }), /its sha256 differs/);
  writer.abort();
  assert.deepEqual(readdirSync(dir), []);
  const cut = frameWriter(path, "workroom-input q 0", sealer);
  cut.write(Buffer.from("rows"));
  assert.deepEqual(readdirSync(dir).filter((n) => !n.endsWith(".part")), [], "until its end is written, only a temporary file exists");
  cut.abort();
});

test("an archive's room is promised before the work starts: the pool refuses a reservation it could not keep, and a delivery always fits", () => {
  const max = MIB;
  const dir = scratch();
  const pool = archivePool({ dir, quota: 2 * roomFor(max), max, sealer });
  assert.equal(pool.reserve("a"), true);
  assert.equal(pool.reserve("b"), true);
  assert.equal(pool.reserve("c"), false, "a third would not fit: it waits");
  assert.throws(() => pool.writer("c"), /holds no room/, "no task writes an archive without its room");
  for (const task of ["a", "b"]) {
    const w = pool.writer(task);
    w.write(randomBytes(max));
    w.finish();
  }
  assert.ok(pool.used() <= 2 * roomFor(max), "both archives at the largest size fit in what was promised");
  pool.release("a");
  assert.equal(pool.reserve("c"), false, "a's archive still holds its room until its report goes");
  pool.drop("a");
  assert.equal(pool.reserve("c"), true);
  // A restart drops the reservations and keeps the archives; one cut off mid-write leaves nothing behind.
  writeFileSync(join(dir, "archives", "d.sealed.abc.part"), "half");
  const again = archivePool({ dir, quota: 2 * roomFor(max), max, sealer });
  assert.deepEqual(readdirSync(join(dir, "archives")).sort(), ["b.sealed"]);
  assert.equal(again.has("b"), true);
});

// The desk's side of a workroom hire's files, through its API.

const rows = Buffer.from("id,amount\n1,10\n2,x\n3,30\n");
const notes = Buffer.from("Column amount is in cents.\n");
const listed = (name: string, bytes: Buffer) => ({ name, size: bytes.length, sha256: sha256(bytes) });
const put = (quoteId: string, name: string, body: RequestInit["body"], headers: Record<string, string> = {}) => d.request(`/v1/quotes/${quoteId}/inputs/${name}`, { method: "PUT", body, headers, duplex: "half" } as RequestInit);
const stream = (...parts: Buffer[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const p of parts) controller.enqueue(p);
      controller.close();
    },
  });
/** A stream of `size` zero bytes, sent in 1 MiB pieces, and its sha256. */
const zeros = (size: number) => {
  const piece = Buffer.alloc(MIB);
  const hash = createHash("sha256");
  for (let at = 0; at < size; at += MIB) hash.update(piece.subarray(0, Math.min(MIB, size - at)));
  let at = 0;
  return {
    sha256: hash.digest("hex"),
    body: () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (at >= size) return controller.close();
          const n = Math.min(MIB, size - at);
          at += n;
          controller.enqueue(piece.subarray(0, n));
        },
      }),
  };
};
const workroomJob = (client: string, reviewer: string, extra: Record<string, unknown> = {}) => ({ product: "job", client, title: "Count the rows", brief: "Count the rows in my files and list the malformed ones, with their line numbers.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 7 * 86_400, reviewer, workroom: true, ...extra });
const answer = async (res: Response) => [res.status, ((await res.json()) as { error?: string }).error ?? null] as const;

test("a file that does not match its terms is refused as it arrives, and nothing of it is kept", async () => {
  const client = await d.client(10_000_000n);
  const reviewer = await d.client();
  const quote = await d.quote(workroomJob(client.address, reviewer.address, { inputs: [listed("rows.csv", rows), listed("notes.txt", notes)] }));
  const quoteId = quote.quoteId as string;

  // A body that never ends: only a refusal as the bytes arrive answers it.
  const endless = new ReadableStream<Uint8Array>({ pull: (controller) => controller.enqueue(new Uint8Array(64 * 1024)) });
  assert.deepEqual(await answer(await put(quoteId, "rows.csv", endless)), [422, "file_mismatch"], "more bytes than the terms name: refused as they arrive");
  assert.deepEqual(await answer(await put(quoteId, "rows.csv", stream(rows.subarray(0, 5)))), [422, "file_mismatch"], "fewer");
  const tampered = Buffer.from(rows);
  tampered[tampered.length - 2] = 0x39;
  const refused = await put(quoteId, "rows.csv", stream(tampered));
  assert.equal(refused.status, 422);
  assert.match(((await refused.json()) as { detail: string }).detail, /its sha256 differs from the one they name\. Nothing was kept\.$/);
  assert.deepEqual(await answer(await put(quoteId, "rows.csv", rows, { "content-length": String(rows.length + 1) })), [422, "file_mismatch"], "a declared length that differs is refused before the body is read");
  assert.deepEqual(await answer(await put(quoteId, "other.csv", stream(rows))), [404, "not_in_terms"]);
  assert.equal(d.files!.inputs.has(quoteId, 0), false, "nothing of a refused file is kept");
  assert.equal(d.files!.inputs.used(), 0, "and no room is held for it");

  // The hire is refused until every file its terms name is in.
  const signature = await d.sign(client, quote as never);
  const early = await d.post(`/v1/quotes/${quoteId}/accept`, { signature });
  assert.equal(early.status, 409);
  assert.deepEqual(await early.json(), { error: "inputs_missing", detail: `The desk has not received your files rows.csv and notes.txt, which this hire's terms name. Nothing was signed or recorded. Upload them to PUT /v1/quotes/${quoteId}/inputs/{name}, then accept again.` });
  const first = await put(quoteId, "rows.csv", stream(rows));
  assert.equal(first.status, 201);
  assert.deepEqual(await first.json(), { ...listed("rows.csv", rows), stored: true });
  assert.equal((await d.post(`/v1/quotes/${quoteId}/accept`, { signature })).status, 409, "one file is still missing");
  assert.equal((await put(quoteId, "notes.txt", stream(notes))).status, 201);
  assert.equal((await put(quoteId, "notes.txt", stream(Buffer.from("anything")))).status, 201, "a file already stored answers at once");
  const accepted = await d.post(`/v1/quotes/${quoteId}/accept`, { signature });
  assert.ok([201, 202].includes(accepted.status), await accepted.clone().text());
  assert.deepEqual(await answer(await put(quoteId, "rows.csv", stream(rows))), [409, "quote_used"]);

  // Each file reads back as it was sent, and goes once the task's work is over.
  const read = async (at: number) => {
    const parts: Buffer[] = [];
    for await (const p of d.files!.inputs.read(quoteId, at)) parts.push(p);
    return Buffer.concat(parts);
  };
  assert.deepEqual([await read(0), await read(1)], [rows, notes]);
  const { task } = (await accepted.json()) as { task: { id: string } };
  d.files!.sweep();
  assert.equal(d.files!.inputs.has(quoteId, 0), true, "kept while the task is open");
  d.store.db.prepare("update tasks set state = 'ended' where id = ?").run(task.id);
  d.files!.sweep();
  assert.equal(d.files!.inputs.quotes().includes(quoteId), false, "deleted once the task ended");
});

test("a wallet holds at most 256 MiB of files across its quotes not yet accepted, and a lapsed quote's files are deleted", { timeout: 120_000 }, async () => {
  const client = await d.client();
  const reviewer = await d.client();
  const big = zeros(200 * MIB);
  const more = zeros(100 * MIB);
  const a = await d.quote(workroomJob(client.address, reviewer.address, { inputs: [{ name: "a.bin", size: 200 * MIB, sha256: big.sha256 }] }));
  const b = await d.quote(workroomJob(client.address, reviewer.address, { inputs: [{ name: "b.bin", size: 100 * MIB, sha256: more.sha256 }] }));
  assert.equal((await put(a.quoteId as string, "a.bin", big.body())).status, 201);
  const full = await put(b.quoteId as string, "b.bin", more.body());
  assert.equal(full.status, 422);
  assert.deepEqual(await full.json(), { error: "wallet_files_full", detail: `This wallet already has ${WALLET_INPUT_BYTES / MIB} MiB of files waiting on quotes not yet accepted. Accept one of them or let it lapse, then upload again.` });

  // A's quote lapses: its file is deleted, and the wallet has room again.
  d.store.db.prepare("update quotes set expires_at = ? where id = ?").run(Math.floor(Date.now() / 1000) - 1, a.quoteId);
  d.files!.sweep();
  assert.equal(d.files!.inputs.quotes().includes(a.quoteId as string), false);
  assert.equal((await put(b.quoteId as string, "b.bin", zeros(100 * MIB).body())).status, 201);
  assert.deepEqual(await answer(await put(a.quoteId as string, "a.bin", big.body())), [410, "quote_expired"]);
});

test("acceptance checks are for jobs: a run that names them is refused, and a job's terms carry them privately with the evidence sentence", async () => {
  const client = await d.client();
  const reviewer = await d.client();
  const run = await d.post("/v1/quotes", { product: "run", client: client.address, docsUrl: "https://docs.product.test/start", brief: "Count the rows in my files and list the malformed ones, with their line numbers.", workroom: true, checks: [{ command: "test -s /work/out/rows.txt", timeoutSeconds: 60 }] });
  assert.equal(run.status, 400);
  assert.deepEqual(await run.json(), { error: "checks_job_only", detail: "Acceptance checks are for jobs, whose reviewer weighs them before ruling. A run has no reviewer. Ask without checks, or hire a job." });
  const without = await d.post("/v1/quotes", workroomJob(client.address, reviewer.address, { workroom: undefined, checks: [{ command: "true", timeoutSeconds: 60 }] }));
  assert.equal(without.status, 400);
  assert.equal(((await without.json()) as { error: string }).error, "workroom_needed");

  const command = "python3 /in/checks/verify.py /work/out/rows.txt";
  const quote = await d.quote(workroomJob(client.address, reviewer.address, { checks: [{ command, timeoutSeconds: 120 }] }));
  const row = d.store.quotes.get(quote.quoteId as string)!;
  const part = JSON.parse(row.private!) as { checks: unknown; evidence: string };
  assert.deepEqual(part.checks, [{ command, timeoutSeconds: 120 }]);
  assert.equal(part.evidence, EVIDENCE);
  assert.equal(EVIDENCE, "The acceptance checks are evidence for the reviewer. The reviewer's ruling decides the payment.");
  const publicTerms = await (await d.request(`/v1/terms/${row.terms_hash}`)).text();
  assert.doesNotMatch(publicTerms, /verify\.py|checks|inputs/, "the public terms name no check and no file");
});
