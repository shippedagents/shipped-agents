import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { openEnclave } from "../src/enclave.ts";
import { archivePool, FRAME, frameReader, frameWriter, PoolError, roomFor } from "../src/workroom/pool.ts";
import { workroomFiles } from "../src/workroom/files.ts";
import { DeskError } from "../src/errors.ts";
import { CALLER_INPUT_BYTES, EVIDENCE, SIGNATURE_HEADER, WALLET_INPUT_BYTES } from "../src/workroom/wording.ts";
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
/** An upload, with the signature its client made over the quote or, for a caller without it, null. */
const put = (quoteId: string, name: string, body: RequestInit["body"], signature: string | null, headers: Record<string, string> = {}) =>
  d.request(`/v1/quotes/${quoteId}/inputs/${name}`, { method: "PUT", body, headers: { ...(signature ? { [SIGNATURE_HEADER]: signature } : {}), ...headers }, duplex: "half" } as RequestInit);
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
  const signature = await d.sign(client, quote as never);

  // A body that never ends: only a refusal as the bytes arrive answers it.
  const endless = new ReadableStream<Uint8Array>({ pull: (controller) => controller.enqueue(new Uint8Array(64 * 1024)) });
  assert.deepEqual(await answer(await put(quoteId, "rows.csv", endless, signature)), [422, "file_mismatch"], "more bytes than the terms name: refused as they arrive");
  assert.deepEqual(await answer(await put(quoteId, "rows.csv", stream(rows.subarray(0, 5)), signature)), [422, "file_mismatch"], "fewer");
  const tampered = Buffer.from(rows);
  tampered[tampered.length - 2] = 0x39;
  const refused = await put(quoteId, "rows.csv", stream(tampered), signature);
  assert.equal(refused.status, 422);
  assert.match(((await refused.json()) as { detail: string }).detail, /its sha256 differs from the one they name\. Nothing was kept\.$/);
  assert.deepEqual(await answer(await put(quoteId, "rows.csv", rows, signature, { "content-length": String(rows.length + 1) })), [422, "file_mismatch"], "a declared length that differs is refused before the body is read");
  assert.deepEqual(await answer(await put(quoteId, "other.csv", stream(rows), signature)), [404, "not_in_terms"]);
  assert.equal(d.files!.inputs.has(quoteId, 0), false, "nothing of a refused file is kept");
  assert.equal(d.files!.inputs.used(), 0, "and no room is held for it");

  // The hire is refused until every file its terms name is in.
  const early = await d.post(`/v1/quotes/${quoteId}/accept`, { signature });
  assert.equal(early.status, 409);
  assert.deepEqual(await early.json(), { error: "inputs_missing", detail: `The desk has not received your files rows.csv and notes.txt, which this hire's terms name. Nothing was signed or recorded. Upload them to PUT /v1/quotes/${quoteId}/inputs/{name} with the signature you made over the quote in x-engagement-signature, then accept again.` });
  const first = await put(quoteId, "rows.csv", stream(rows), signature);
  assert.equal(first.status, 201);
  assert.deepEqual(await first.json(), { ...listed("rows.csv", rows), stored: true });
  const held = await d.request(`/v1/quotes/${quoteId}/inputs`, { headers: { [SIGNATURE_HEADER]: signature } });
  assert.deepEqual(await held.json(), { inputs: [{ ...listed("rows.csv", rows), received: true }, { ...listed("notes.txt", notes), received: false }] }, "the client can ask which files are in");
  assert.equal(held.headers.get("cache-control"), "private, no-store");
  assert.equal((await d.post(`/v1/quotes/${quoteId}/accept`, { signature })).status, 409, "one file is still missing");
  assert.equal((await put(quoteId, "notes.txt", stream(notes), signature)).status, 201);
  assert.equal((await put(quoteId, "notes.txt", stream(Buffer.from("anything")), signature)).status, 201, "a file already stored answers at once");
  const accepted = await d.post(`/v1/quotes/${quoteId}/accept`, { signature });
  assert.ok([201, 202].includes(accepted.status), await accepted.clone().text());
  assert.deepEqual(await answer(await put(quoteId, "rows.csv", stream(rows), signature)), [409, "quote_used"]);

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
  const [signedA, signedB] = [await d.sign(client, a as never), await d.sign(client, b as never)];
  assert.equal((await put(a.quoteId as string, "a.bin", big.body(), signedA)).status, 201);
  const full = await put(b.quoteId as string, "b.bin", more.body(), signedB);
  assert.equal(full.status, 422);
  assert.deepEqual(await full.json(), { error: "wallet_files_full", detail: `This wallet already has ${WALLET_INPUT_BYTES / MIB} MiB of files waiting on quotes not yet accepted. Accept one of them or let it lapse, then upload again.` });

  // A's quote lapses: its file is deleted, and the wallet has room again.
  d.store.db.prepare("update quotes set expires_at = ? where id = ?").run(Math.floor(Date.now() / 1000) - 1, a.quoteId);
  d.files!.sweep();
  assert.equal(d.files!.inputs.quotes().includes(a.quoteId as string), false);
  assert.equal((await put(b.quoteId as string, "b.bin", zeros(100 * MIB).body(), signedB)).status, 201);
  assert.deepEqual(await answer(await put(a.quoteId as string, "a.bin", big.body(), signedA)), [410, "quote_expired"]);
});

test("the quotes asked from one network address hold at most 512 MiB of files not yet accepted, whatever wallets they name", { timeout: 120_000 }, async () => {
  const ip = "198.51.100.9";
  const reviewer = await d.client();
  const signedFill = async () => {
    const wallet = await d.client();
    const fill = zeros(255 * MIB);
    const quote = await d.quote(workroomJob(wallet.address, reviewer.address, { inputs: [{ name: "fill.bin", size: 255 * MIB, sha256: fill.sha256 }] }), ip);
    assert.equal((await put(quote.quoteId as string, "fill.bin", fill.body(), await d.sign(wallet, quote as never))).status, 201);
    return quote.quoteId as string;
  };
  const first = await signedFill();
  await signedFill();

  // A third fresh wallet, from the same address: refused before any of its file is read.
  const fresh = await d.client();
  const small = zeros(3 * MIB);
  const third = await d.quote(workroomJob(fresh.address, reviewer.address, { inputs: [{ name: "rows.bin", size: 3 * MIB, sha256: small.sha256 }] }), ip);
  const signed = await d.sign(fresh, third as never);
  const before = d.files!.inputs.used();
  const full = await put(third.quoteId as string, "rows.bin", small.body(), signed);
  assert.deepEqual([full.status, await full.json()], [422, { error: "caller_files_full", detail: `Quotes asked for from your network address already have ${CALLER_INPUT_BYTES / MIB} MiB of files waiting on them, not yet accepted. Accept one of them or let it lapse, then upload again.` }]);
  assert.equal(d.files!.inputs.used(), before);

  // The same wallet's hire asked from another address is taken.
  const other = zeros(3 * MIB);
  const elsewhere = await d.quote(workroomJob(fresh.address, reviewer.address, { inputs: [{ name: "rows.bin", size: 3 * MIB, sha256: other.sha256 }] }), "198.51.100.10");
  assert.equal((await put(elsewhere.quoteId as string, "rows.bin", other.body(), await d.sign(fresh, elsewhere as never))).status, 201);

  // Once one of the address's quotes lapses, its third is taken too.
  d.store.db.prepare("update quotes set expires_at = ? where id = ?").run(Math.floor(Date.now() / 1000) - 1, first);
  d.files!.sweep();
  assert.equal((await put(third.quoteId as string, "rows.bin", zeros(3 * MIB).body(), signed)).status, 201);
});

test("without the client's signature over the quote, every upload and every question about one gets the same 404, before any body is read", async () => {
  const client = await d.client();
  const reviewer = await d.client();
  const stranger = await d.client();
  const quote = await d.quote(workroomJob(client.address, reviewer.address, { inputs: [listed("rows.csv", rows)] }));
  const quoteId = quote.quoteId as string;
  const signature = await d.sign(client, quote as never);
  const theirs = await d.sign(stranger, quote as never);
  // A quote whose client is asked about only while the chain cannot be read, so no earlier answer is remembered for it.
  const unread = await d.quote(workroomJob((await d.client()).address, reviewer.address, { inputs: [listed("rows.csv", rows)] }));
  const unreadBy = await d.sign(stranger, unread as never);
  const chainDown = async (ask: () => Response | Promise<Response>) => {
    const getCode = d.w.reads.getCode;
    d.w.reads.getCode = async () => {
      throw new Error("fetch failed");
    };
    try {
      return await ask();
    } finally {
      d.w.reads.getCode = getCode;
    }
  };
  const nobody = { error: "not_found", detail: `Nothing here for this request. A workroom quote's client uploads its files with the signature it made over the quote, in the ${SIGNATURE_HEADER} header.` };
  const endless = () => new ReadableStream<Uint8Array>({ pull: (controller) => controller.enqueue(new Uint8Array(64 * 1024)) });
  const asked = async () => {
    const answers: [string, Response][] = [
      ["no signature", await put(quoteId, "rows.csv", endless(), null)],
      ["another wallet's signature over the same terms", await put(quoteId, "rows.csv", endless(), theirs)],
      ["a signature that is not one", await put(quoteId, "rows.csv", endless(), "0x1234")],
      ["a signature of an odd number of digits", await put(quoteId, "rows.csv", endless(), "0x123")],
      ["a signature checked while the chain cannot be read", await chainDown(() => put(unread.quoteId as string, "rows.csv", endless(), unreadBy))],
      ["a name the terms do not list", await put(quoteId, "other.csv", endless(), null)],
      ["a size that differs", await put(quoteId, "rows.csv", rows, null, { "content-length": "1" })],
      ["a quote that does not exist", await put(randomUUID(), "rows.csv", endless(), signature)],
      ["not a quote id", await put("q", "rows.csv", endless(), signature)],
      ["the list, unsigned", await d.request(`/v1/quotes/${quoteId}/inputs`)],
      ["the list, signed by another wallet", await d.request(`/v1/quotes/${quoteId}/inputs`, { headers: { [SIGNATURE_HEADER]: theirs } })],
    ];
    for (const [label, res] of answers) assert.deepEqual([res.status, await res.json()], [404, nobody], label);
  };
  const before = d.files!.inputs.used();
  await asked();
  assert.equal(d.files!.inputs.used(), before, "nothing of any of them was kept");
  // Once the file is in, the same: no caller without the signature learns that it is.
  assert.equal((await put(quoteId, "rows.csv", stream(rows), signature)).status, 201);
  await asked();
});

test("a wallet's 256 MiB counts only files its own signature sent: quotes asked in its name by anyone else fill nothing", { timeout: 120_000 }, async () => {
  const victim = await d.client();
  const other = await d.client();
  const reviewer = await d.client();
  // Anyone can ask for quotes in any wallet's name, and sign them with their own key.
  const fill = zeros(255 * MIB);
  const before = d.files!.inputs.used();
  const theirs = await d.quote(workroomJob(victim.address, reviewer.address, { inputs: [{ name: "fill.bin", size: 255 * MIB, sha256: fill.sha256 }] }));
  const refused = await put(theirs.quoteId as string, "fill.bin", fill.body(), await d.sign(other, theirs as never));
  assert.equal(refused.status, 404);
  assert.equal(d.files!.inputs.used(), before);
  // The wallet's own hire still has its full room.
  const own = zeros(2 * MIB);
  const mine = await d.quote(workroomJob(victim.address, reviewer.address, { inputs: [{ name: "rows.bin", size: 2 * MIB, sha256: own.sha256 }] }));
  assert.equal((await put(mine.quoteId as string, "rows.bin", own.body(), await d.sign(victim, mine as never))).status, 201);
});

test("a file that does not arrive within a minute and a second a MiB is cut off, and nothing of it is kept", async () => {
  const client = await d.client();
  const reviewer = await d.client();
  const quote = await d.quote(workroomJob(client.address, reviewer.address, { inputs: [listed("rows.csv", rows)] }));
  const files = workroomFiles({ settings: { dir: scratch(), archiveMax: 256 * MIB, archiveQuota: 1024 * MIB, inputQuota: 1024 * MIB }, sealer, store: d.store, uploadMs: () => 2_000 });
  // Five bytes, then nothing: a client that stalled, or one sending a byte at a time.
  async function* stalled() {
    yield rows.subarray(0, 5);
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    yield rows.subarray(5);
  }
  const started = Date.now();
  await assert.rejects(files.put(quote.quoteId as string, "rows.csv", stalled(), rows.length), (error: DeskError) => error instanceof DeskError && error.status === 408 && error.code === "upload_too_slow" && /^rows\.csv did not arrive in the 2 seconds it has/.test(error.message) && /Nothing was kept; upload it again\.$/.test(error.message));
  assert.ok(Date.now() - started < 4_000, "cut off at its time, not at the stalled stream's");
  assert.equal(files.inputs.has(quote.quoteId as string, 0), false);
  assert.equal(files.inputs.used(), 0);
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

test("a job's checks take their time before its deadline: the time to fund it comes that much earlier, and a deadline too close for them is refused with why", async () => {
  const client = await d.client();
  const reviewer = await d.client();
  // Five checks of ten minutes each, the most a job can name.
  const checks = [1, 2, 3, 4, 5].map((n) => ({ command: `python3 /in/checks/${n}`, timeoutSeconds: 600 }));
  // The checks' timeouts, a minute to open their workroom, a second a MiB for the client's files and the delivery's.
  const checksTime = 3_000 + 60 + 1 + 256;
  const work = d.config.minWorkSeconds;
  const deadline = Math.floor(Date.now() / 1000) + work + checksTime + 600 + 120;
  const quote = (await d.quote(workroomJob(client.address, reviewer.address, { deadline, inputs: [listed("rows.csv", rows)], checks }))) as unknown as { terms: { review: { fundBy: number } } };
  assert.equal(quote.terms.review.fundBy, deadline - work - checksTime);

  const close = await d.post("/v1/quotes", workroomJob(client.address, reviewer.address, { deadline: deadline - 300, inputs: [listed("rows.csv", rows)], checks }));
  assert.equal(close.status, 400);
  assert.deepEqual(await close.json(), {
    error: "bad_deadline",
    detail: `A job with these acceptance checks is due at least ${Math.ceil((work + checksTime + 600) / 60)} minutes from now. The checks may take up to 56 minutes after the agent's work and before the deadline, and the job has to be funded in time for the agent to work before them.`,
  });
  const without = (await d.quote(workroomJob(client.address, reviewer.address, { deadline: deadline - 300, inputs: [listed("rows.csv", rows)] }))) as unknown as { terms: { review: { fundBy: number } } };
  assert.equal(without.terms.review.fundBy, deadline - 300 - work, "without checks, the deadline as before");
});
