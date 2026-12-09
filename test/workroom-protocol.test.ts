import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { shown } from "../src/hostile.ts";
import { connect, frame, FRAME_MAX, KEPT, message, OUTPUT_MAX, transferMs, WorkroomLost, type Workroom } from "../src/workroom/protocol.ts";
import { streamText, viewOf } from "../src/workroom/tool.ts";
import { pipe } from "./workroom-fake.ts";

/** A test waits on its workroom's events; one that never comes fails it here instead of hanging the suite. */
const BOUNDED = { timeout: 30_000 };
const INSTANCE = "a".repeat(32);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** A workroom whose supervisor end the test drives, said hello to already. */
async function opened(options: { idleMs?: number; answerMs?: number } = {}) {
  const p = pipe();
  const losses: WorkroomLost[] = [];
  const room = connect(p.stream, INSTANCE, { ...options, onLost: (lost) => losses.push(lost) });
  const hello = room.hello({});
  const sent = await p.next();
  p.answer({ type: "ready", id: sent.body!.id, instance: INSTANCE, protocol: 1 });
  await hello;
  return { p, room, losses };
}

/** Sends `exec` and hands the test its id. */
async function execOpen(room: Workroom, p: ReturnType<typeof pipe>, command = "true", timeoutMs = 5_000) {
  const result = room.exec(command, timeoutMs);
  result.catch(() => {});
  const sent = await p.next();
  return { result, id: sent.body!.id as number };
}

const exited = (id: number, bytes = { stdout: 0, stderr: 0 }, instance = INSTANCE) => ({ type: "exited", id, instance, exit: 0, signal: null, timedOut: false, killedFor: null, ms: 1, bytes });

async function lostWith(room: Workroom, losses: WorkroomLost[], pending: Promise<unknown>, pattern: RegExp) {
  await assert.rejects(pending, (error: Error) => error instanceof WorkroomLost && pattern.test(error.message));
  assert.ok(room.lost, "the workroom is lost");
  assert.equal(losses.length, 1, "the launcher is told once, to destroy it");
  await assert.rejects(room.exec("true", 1_000), WorkroomLost, "every later request fails with it");
}

test("a correct exchange: hello, a command's output in frames on both streams, its exit, and close", BOUNDED, async () => {
  const { p, room, losses } = await opened();
  const { result, id } = await execOpen(room, p, "echo hi");
  p.send(frame("O", Buffer.from("hi\n")));
  p.send(frame("E", Buffer.from("warn\n")));
  p.answer(exited(id, { stdout: 3, stderr: 5 }));
  const r = await result;
  assert.equal(r.stdout.head.toString(), "hi\n");
  assert.equal(r.stderr.head.toString(), "warn\n");
  assert.equal(r.stdout.sha256, sha(Buffer.from("hi\n")));
  const closing = room.close();
  const sent = await p.next();
  assert.equal(sent.body!.type, "close");
  p.answer({ type: "closed", id: sent.body!.id, instance: INSTANCE });
  await closing;
  assert.equal(room.lost, null);
  assert.deepEqual(losses, []);
});

test("every way a supervisor can break the protocol loses the workroom, at the first bad frame", BOUNDED, async (t) => {
  const cases: [string, (p: ReturnType<typeof pipe>, id: number) => void, RegExp][] = [
    ["an unknown kind", (p) => p.send(Buffer.concat([Buffer.from("X"), Buffer.alloc(4)])), /unknown kind/],
    // Only the header arrives: the desk refuses on the length, before reading a byte of the payload.
    ["a frame over the limit", (p) => p.send(Buffer.from([0x4f, ...[0, 0, 0, 0].map((_, i) => (i === 1 ? 0x10 : i === 3 ? 0x01 : 0))])), /over the/],
    ["a J frame that is not UTF-8", (p) => p.send(frame("J", Buffer.from([0x7b, 0xff, 0x7d]))), /not UTF-8 JSON/],
    ["a J frame that is not JSON", (p) => p.send(frame("J", Buffer.from("{nope"))), /not UTF-8 JSON/],
    ["an answer with another request's id", (p, id) => p.answer(exited(id + 7)), /another request's id/],
    ["an answer from another workroom", (p, id) => p.answer(exited(id, undefined, "b".repeat(32))), /another workroom's instance/],
    ["a D frame with no transfer open", (p) => p.send(frame("D", Buffer.from("x"))), /D frame came while a command ran/],
    ["an answer of the wrong type", (p, id) => p.answer({ type: "stored", id, instance: INSTANCE, name: "x", size: 1, sha256: "0".repeat(64) }), /not the exited/],
    ["a stream that ends inside a frame", (p) => {
      p.send(frame("O", Buffer.from("partial")).subarray(0, 8));
      p.end();
    }, /ended inside a frame/],
    ["a stream that ends", (p) => p.end(), /stream ended/],
    ["a count of bytes that differs from the bytes sent", (p, id) => {
      p.send(frame("O", Buffer.from("seven b")));
      p.answer(exited(id, { stdout: 3, stderr: 0 }));
    }, /said 3 and 0 bytes, and 7 and 0 arrived/],
  ];
  for (const [name, act, pattern] of cases) {
    await t.test(name, async () => {
      const { p, room, losses } = await opened();
      const { result, id } = await execOpen(room, p);
      act(p, id);
      await lostWith(room, losses, result, pattern);
    });
  }

  await t.test("an O frame with no command running", async () => {
    const { p, room, losses } = await opened();
    const closing = room.close();
    closing.catch(() => {});
    const sent = await p.next();
    p.send(frame("O", Buffer.from("late")));
    await lostWith(room, losses, closing, /O frame came that the open request does not take/);
    assert.ok(sent.body);
  });

  await t.test("a hello answered twice", async () => {
    const p = pipe();
    const losses: WorkroomLost[] = [];
    const room = connect(p.stream, INSTANCE, { onLost: (lost) => losses.push(lost) });
    const hello = room.hello({});
    const sent = await p.next();
    p.answer({ type: "ready", id: sent.body!.id, instance: INSTANCE, protocol: 1 });
    await hello;
    p.answer({ type: "ready", id: sent.body!.id, instance: INSTANCE, protocol: 1 });
    const alive = setTimeout(() => {}, 2_000);
    await Promise.race([room.ended, new Promise((resolve) => setTimeout(resolve, 1_000))]);
    clearTimeout(alive);
    assert.match(room.lost?.message ?? "", /no request open/);
    assert.equal(losses.length, 1);
  });

  await t.test("a short transfer: an archive that stops before its declared size", async () => {
    const { p, room, losses } = await opened({ idleMs: 200 });
    const taking = room.archive(1 << 20, () => {});
    taking.catch(() => {});
    const sent = await p.next();
    p.answer({ type: "archive", id: sent.body!.id, instance: INSTANCE, size: 10, sha256: "0".repeat(64), entries: 1, skipped: 0 });
    p.send(frame("D", Buffer.from("12345")));
    await lostWith(room, losses, taking, /no frame for 0.2 s inside a transfer/);
  });
});

test("the desk counts and hashes a command's output itself: a supervisor that lies about it loses the workroom", BOUNDED, async () => {
  const { p, room, losses } = await opened();
  const { result, id } = await execOpen(room, p);
  p.send(frame("O", Buffer.from("what really came out")));
  p.answer(exited(id, { stdout: 5, stderr: 0 }));
  await lostWith(room, losses, result, /said 5 and 0 bytes, and 20 and 0 arrived/);

  // An archive whose bytes do not hash to what its answer says is not taken either.
  const next = await opened();
  const taking = next.room.archive(1 << 20, () => {});
  taking.catch(() => {});
  const sent = await next.p.next();
  next.p.answer({ type: "archive", id: sent.body!.id, instance: INSTANCE, size: 5, sha256: sha(Buffer.from("other")), entries: 1, skipped: 0 });
  next.p.send(frame("D", Buffer.from("bytes")));
  await lostWith(next.room, next.losses, taking, /do not hash to what its answer said/);
});

test("what the record keeps of a stream is what arrived: the desk's hash and kept ends, and the model's text is their escaping", BOUNDED, async () => {
  const { p, room } = await opened();
  const { result, id } = await execOpen(room, p);
  const evil = Buffer.concat([Buffer.from("ok \u202e\u001b[2J done ", "utf8"), Buffer.from([0xff])]);
  p.send(frame("O", evil));
  p.answer(exited(id, { stdout: evil.length, stderr: 0 }));
  const r = await result;
  assert.equal(r.stdout.sha256, sha(evil));
  assert.deepEqual(r.stdout.head, evil);
  assert.equal(streamText(r.stdout), "ok \\u{202E}\\u{001B}[2J done \\x{FF}");
});

test("a stream up to 32 KiB is kept whole; a longer one keeps its first and last 16 KiB, with every byte counted and hashed", BOUNDED, async () => {
  for (const size of [0, 2 * KEPT, 2 * KEPT + 1, 300_000]) {
    const { p, room } = await opened();
    const { result, id } = await execOpen(room, p);
    const out = Buffer.alloc(size);
    for (let i = 0; i < size; i++) out[i] = 97 + (i % 26);
    for (let at = 0; at < size; at += 50_000) p.send(frame("O", out.subarray(at, at + 50_000)));
    p.answer(exited(id, { stdout: size, stderr: 0 }));
    const r = await result;
    assert.equal(r.stdout.bytes, size);
    assert.equal(r.stdout.sha256, sha(out));
    if (size <= 2 * KEPT) {
      assert.deepEqual([r.stdout.cut, r.stdout.head.length, r.stdout.tail.length], [false, size, 0]);
    } else {
      assert.equal(r.stdout.cut, true);
      assert.deepEqual(r.stdout.head, out.subarray(0, KEPT));
      assert.deepEqual(r.stdout.tail, out.subarray(size - KEPT));
      assert.match(streamText(r.stdout), new RegExp(`\\[${(size - 2 * KEPT).toLocaleString("en")} bytes left out here, of ${size.toLocaleString("en")} in all\\]`));
    }
  }
});

test("frames that arrive in many small reads are joined once each: the desk copies output in proportion to its size", BOUNDED, async () => {
  const { p, room } = await opened();
  const { result, id } = await execOpen(room, p);
  const frames = 8;
  const bytes = frame("O", Buffer.alloc(FRAME_MAX, 0x61));
  const concat = Buffer.concat;
  let joined = 0;
  Buffer.concat = (list, total) => {
    const out = concat(list, total);
    joined += out.length;
    return out;
  };
  try {
    for (let n = 0; n < frames; n++) {
      // One read each, as a pipe delivers them.
      for (let at = 0; at < bytes.length; at += 64 << 10) {
        p.send(bytes.subarray(at, at + (64 << 10)));
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  } finally {
    Buffer.concat = concat;
  }
  p.answer(exited(id, { stdout: frames * FRAME_MAX, stderr: 0 }));
  const r = await result;
  assert.equal(r.stdout.bytes, frames * FRAME_MAX);
  assert.ok(joined <= 1.1 * frames * FRAME_MAX, `the desk joined ${(joined / FRAME_MAX).toFixed(1)} MiB to read ${frames} MiB`);
});

test("more than 64 MiB on one stream loses the workroom: the supervisor should have killed the command there", BOUNDED, async () => {
  const { p, room, losses } = await opened();
  const { result } = await execOpen(room, p);
  const block = Buffer.alloc(FRAME_MAX, 0x61);
  for (let sent = 0; sent < OUTPUT_MAX; sent += FRAME_MAX) p.send(frame("O", block));
  p.send(frame("O", Buffer.from("x")));
  await lostWith(room, losses, result, /more than 67108864 bytes on one stream/);
});

test("deadlines: each answer has one, a transfer's grows a second a MiB, and a transfer that goes quiet is lost", BOUNDED, async (t) => {
  // The deadlines never hold a desk's process open, so the test holds it while they run.
  const alive = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(alive));
  assert.equal(transferMs(0), 30_000);
  assert.equal(transferMs(5 << 20), 35_000);
  assert.equal(transferMs((5 << 20) + 1), 36_000);

  const p = pipe();
  const losses: WorkroomLost[] = [];
  const room = connect(p.stream, INSTANCE, { answerMs: 100, onLost: (lost) => losses.push(lost) });
  const hello = room.hello({});
  await p.next();
  await lostWith(room, losses, hello, /no ready within 0 s/);

  // An archive whose bytes start and then stop is lost at the idle limit.
  const quiet = await opened({ idleMs: 100 });
  const taking = quiet.room.archive(4 << 20, () => {});
  taking.catch(() => {});
  const sent = await quiet.p.next();
  quiet.p.answer({ type: "archive", id: sent.body!.id, instance: INSTANCE, size: 3 << 20, sha256: "0".repeat(64), entries: 1, skipped: 0 });
  quiet.p.send(frame("D", Buffer.alloc(1024)));
  await lostWith(quiet.room, quiet.losses, taking, /no frame for 0.1 s inside a transfer/);

  // A command's own deadline is its timeout and ten seconds' grace; a command that answers in time is not lost.
  const slow = await opened();
  const { result, id } = await execOpen(slow.room, slow.p, "sleep 0.2", 200);
  await new Promise((resolve) => setTimeout(resolve, 300));
  slow.p.answer(exited(id));
  assert.equal((await result).exit, 0);
});

test("a put or unpack where only the desk sends stays open past the idle limit while its frames keep moving, and is lost once they stop", BOUNDED, async (t) => {
  const alive = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(alive));
  // Six frames 60 ms apart: the transfer takes 360 ms, over twice the 150 ms a transfer may go without a frame.
  const chunk = Buffer.from("0123456789");
  const all = Buffer.concat(Array.from({ length: 6 }, () => chunk));
  async function* slowly(gapMs = 60, count = 6) {
    for (let i = 0; i < count; i++) {
      await new Promise((resolve) => setTimeout(resolve, gapMs));
      yield chunk;
    }
  }
  /** Reads the request and its data frames as the supervisor would, then answers. */
  async function take(p: ReturnType<typeof pipe>, answer: (id: number) => Record<string, unknown>) {
    const request = await p.next();
    let received = 0;
    while (received < all.length) received += (await p.next()).bytes.length;
    p.answer(answer(request.body!.id as number));
  }

  const { p, room, losses } = await opened({ idleMs: 150 });
  const putting = room.put("rows.csv", all.length, sha(all), slowly());
  await take(p, (id) => ({ type: "stored", id, instance: INSTANCE, name: "rows.csv", size: all.length, sha256: sha(all) }));
  await putting;
  const unpacking = room.unpack(all.length, sha(all), 1 << 20, slowly());
  await take(p, (id) => ({ type: "unpacked", id, instance: INSTANCE, entries: 1, skipped: 0 }));
  assert.deepEqual(await unpacking, { type: "unpacked", id: 2, instance: INSTANCE, entries: 1, skipped: 0 });
  assert.equal(room.lost, null);
  assert.deepEqual(losses, []);

  // A source that stalls past the limit loses the workroom all the same.
  const stalled = await opened({ idleMs: 150 });
  const stalling = stalled.room.put("rows.csv", all.length, sha(all), slowly(400, 2));
  await lostWith(stalled.room, stalled.losses, stalling, /no frame for 0.15 s inside a transfer/);
});

test("while the supervisor works without sending, packing an archive before its first frame or unpacking after the desk's last, the idle limit does not run", BOUNDED, async (t) => {
  const alive = setInterval(() => {}, 1_000);
  t.after(() => clearInterval(alive));
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const { p, room, losses } = await opened({ idleMs: 100 });

  // 300 ms packing and hashing before the answer, and 300 ms more before the first frame: three times the idle limit each.
  const bytes = Buffer.from("tar bytes, after a long pack");
  const taking = room.archive(1 << 20, () => {});
  const asked = await p.next();
  await wait(300);
  p.answer({ type: "archive", id: asked.body!.id, instance: INSTANCE, size: bytes.length, sha256: sha(bytes), entries: 1, skipped: 0 });
  await wait(300);
  p.send(frame("D", bytes));
  assert.equal((await taking).sent, true);

  // 300 ms extracting after the desk's last frame of an unpack, and of a put.
  for (const [request, answer] of [
    [() => room.unpack(bytes.length, sha(bytes), 1 << 20, [bytes]), (id: number) => ({ type: "unpacked", id, instance: INSTANCE, entries: 1, skipped: 0 })],
    [() => room.put("rows.csv", bytes.length, sha(bytes), [bytes]), (id: number) => ({ type: "stored", id, instance: INSTANCE, name: "rows.csv", size: bytes.length, sha256: sha(bytes) })],
  ] as const) {
    const pending = request();
    const sent = await p.next();
    await p.next();
    await wait(300);
    p.answer(answer(sent.body!.id as number));
    await pending;
  }
  assert.equal(room.lost, null);
  assert.deepEqual(losses, []);
});

test("an archive arrives in frames to its sink, checked against its declared size and hash; one over the cap sends only its size", BOUNDED, async () => {
  const { p, room } = await opened();
  const got: Buffer[] = [];
  const taking = room.archive(1 << 20, (chunk) => void got.push(Buffer.from(chunk)));
  const sent = await p.next();
  const bytes = Buffer.from("tar bytes, in two frames");
  p.answer({ type: "archive", id: sent.body!.id, instance: INSTANCE, size: bytes.length, sha256: sha(bytes), entries: 2, skipped: 1 });
  p.send(frame("D", bytes.subarray(0, 9)));
  p.send(frame("D", bytes.subarray(9)));
  const answer = await taking;
  assert.deepEqual([answer.sent, answer.entries, answer.skipped], [true, 2, 1]);
  assert.deepEqual(Buffer.concat(got), bytes);

  const over = room.archive(10, () => assert.fail("no bytes for an archive over the cap"));
  const asked = await p.next();
  p.answer({ type: "archive", id: asked.body!.id, instance: INSTANCE, size: 11, sha256: "0".repeat(64), entries: 1, skipped: 0 });
  assert.equal((await over).sent, false);
  assert.equal(room.lost, null);
});

test("a refusal is an answer: the workroom stays, and the request fails with its code", BOUNDED, async () => {
  const { p, room } = await opened();
  const { result, id } = await execOpen(room, p);
  p.answer({ type: "refused", id, instance: INSTANCE, code: "busy" });
  await assert.rejects(result, { code: "busy" });
  assert.equal(room.lost, null);
});

test("the model reads what the record keeps, escaped; the record keeps the raw bytes as base64 with their hashes", () => {
  const head = Buffer.from("line\n\u0007bell \u2066iso\u2069 tab\t", "utf8");
  const record = { exit: 1, signal: null, timedOut: false, killedFor: null, ms: 1500, stdout: { bytes: head.length, sha256: sha(head), cut: false, head: head.toString("base64"), headSha256: sha(head), tail: "", tailSha256: sha(Buffer.alloc(0)) }, stderr: { bytes: 0, sha256: sha(Buffer.alloc(0)), cut: false, head: "", headSha256: sha(Buffer.alloc(0)), tail: "", tailSha256: sha(Buffer.alloc(0)) } };
  assert.deepEqual(viewOf(record), { exit: 1, signal: null, timedOut: false, killedFor: null, seconds: 1.5, stdout: { bytes: head.length, text: shown(head) }, stderr: { bytes: 0, text: "" } });
  assert.equal(shown(head), "line\n\\u{0007}bell \\u{2066}iso\\u{2069} tab\t");
  assert.ok(!JSON.stringify(record).includes("\u2066"), "the record holds no raw control");
});

test("message frames carry their JSON, and no frame is built past the limit", () => {
  const f = message({ type: "hello", id: 0 });
  assert.equal(f.subarray(0, 1).toString(), "J");
  assert.equal(f.readUInt32BE(1), f.length - 5);
  assert.throws(() => frame("D", Buffer.alloc(FRAME_MAX + 1)), /at most/);
});
