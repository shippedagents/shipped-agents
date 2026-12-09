import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shown } from "../src/hostile.ts";
import { connect, FRAME_MAX, OUTPUT_MAX, PROTOCOL, WorkroomLost, WorkroomRefused, type Workroom } from "../src/workroom/protocol.ts";
import * as supervisor from "../workroom/supervisor.ts";

/**
 * The supervisor against a pipe, as a plain process: no container, no other uids, commands run as this user in a
 * folder of their own and killed by process group. What needs the container (uids, the kill helper, limits) is
 * tested against real containers in the workroom CI job (test/workroom-container.ts).
 */
const BOUNDED = { timeout: 60_000 };
const SUPERVISOR = new URL("../workroom/supervisor.ts", import.meta.url).pathname;
const dirs: string[] = [];
const children: ReturnType<typeof spawn>[] = [];
after(() => {
  for (const c of children) c.kill("SIGKILL");
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** A supervisor on a plain machine, said hello to, with its folder and its exit. */
async function started(kind: "build" | "acceptance" = "build", { hello = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sa-supervisor-"));
  dirs.push(dir);
  const instance = randomBytes(16).toString("hex");
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", SUPERVISOR, "serve", "--instance", instance, "--kind", kind, "--plain", dir], { stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  let log = "";
  child.stderr.on("data", (chunk: Buffer) => void (log += chunk.toString("utf8")));
  const exit = once(child, "exit").then(([code]) => code as number | null);
  const losses: WorkroomLost[] = [];
  const room = connect({ input: child.stdin, output: child.stdout }, instance, { onLost: (lost) => losses.push(lost) });
  if (hello) await room.hello({ commands: 200 });
  return { dir, instance, child, room, losses, exit, log: () => log };
}

const text = (b: Buffer) => b.toString("utf8");

/** The entries of a tar, as a reader that honours pax names sees them. */
function entriesOf(tar: Buffer) {
  const out: { name: Buffer; type: string; mode: number; body: Buffer }[] = [];
  let name: Buffer | null = null;
  for (let at = 0; at + 512 <= tar.length; ) {
    const h = tar.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    const size = parseInt(h.subarray(124, 136).toString("latin1"), 8);
    const type = String.fromCharCode(h[156]!);
    const body = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      const record = body.subarray(body.indexOf(0x20) + 1, body.length - 1);
      name = Buffer.from(record.subarray("path=".length));
      continue;
    }
    const short = h.subarray(0, 100);
    out.push({ name: name ?? Buffer.from(short.subarray(0, short.indexOf(0) < 0 ? 100 : short.indexOf(0))), type, mode: parseInt(h.subarray(100, 108).toString("latin1"), 8), body: Buffer.from(body) });
    name = null;
  }
  return out;
}

async function archived(room: Workroom, max = 64 << 20) {
  const chunks: Buffer[] = [];
  const answer = await room.archive(max, (chunk) => void chunks.push(Buffer.from(chunk)));
  return { ...answer, bytes: Buffer.concat(chunks) };
}

test("the supervisor speaks the desk's protocol version and frame limits", () => {
  assert.equal(supervisor.PROTOCOL, PROTOCOL);
  assert.equal(supervisor.FRAME_MAX, FRAME_MAX);
  assert.equal(supervisor.OUTPUT_MAX, OUTPUT_MAX);
});

test("a command's output and exit reach the desk, each stream counted, and the workroom closes on request", BOUNDED, async () => {
  const s = await started();
  const ran = await s.room.exec("printf 'one\\ntwo\\n'; printf 'oops' >&2; exit 3", 10_000);
  assert.deepEqual([ran.exit, ran.signal, ran.timedOut, ran.killedFor], [3, null, false, null]);
  assert.equal(text(ran.stdout.head), "one\ntwo\n");
  assert.equal(text(ran.stderr.head), "oops");
  assert.equal(ran.stdout.sha256, sha(Buffer.from("one\ntwo\n")));
  // Each call starts fresh in the work folder, which keeps its files.
  await s.room.exec("echo kept > note.txt; cd /; export GONE=1", 10_000);
  const again = await s.room.exec('cat note.txt; echo "${GONE:-unset}"; echo "$HOME" | grep -c work', 10_000);
  assert.equal(text(again.stdout.head), "kept\nunset\n1\n");
  await s.room.close();
  assert.equal(await s.exit, 0);
});

test("a command past its timeout is killed with what it left behind, and the next one runs", BOUNDED, async () => {
  const s = await started();
  const began = Date.now();
  const ran = await s.room.exec("trap '' TERM; echo started; sleep 30 & sleep 30", 300);
  assert.ok(Date.now() - began < 5_000, `answered in ${Date.now() - began} ms`);
  assert.deepEqual([ran.timedOut, ran.killedFor, ran.signal, ran.exit], [true, "timeout", "SIGKILL", null]);
  assert.equal(text(ran.stdout.head), "started\n");
  assert.equal(text((await s.room.exec("echo next", 5_000)).stdout.head), "next\n");
  await s.room.close();
});

test("a command that prints without end is killed at 64 MiB, and every byte up to there reaches the desk", BOUNDED, async () => {
  const s = await started();
  const ran = await s.room.exec("yes 0123456789abcdef", 30_000);
  assert.equal(ran.killedFor, "output");
  assert.equal(ran.timedOut, false);
  assert.equal(ran.stdout.bytes, OUTPUT_MAX);
  assert.equal(text(ran.stdout.head.subarray(0, 17)), "0123456789abcdef\n");
  assert.equal(s.room.lost, null);
  assert.equal(text((await s.room.exec("echo after", 5_000)).stdout.head), "after\n");
  await s.room.close();
});

test("inputs: put stores a named file the command can read; a bad name, a wrong hash or a second copy is refused and leaves nothing", BOUNDED, async () => {
  const s = await started();
  const rows = Buffer.from("id,amount\n1,10\n2,\n");
  await s.room.put("rows.csv", rows.length, sha(rows), [rows.subarray(0, 5), rows.subarray(5)]);
  assert.equal(text((await s.room.exec("wc -l < ../in/rows.csv", 5_000)).stdout.head).trim(), "3");
  await assert.rejects(s.room.put("rows.csv", rows.length, sha(rows), [rows]), (e: WorkroomRefused) => e.code === "name");
  for (const name of ["../escape", ".hidden", "a/b", "x".repeat(101), "checks/6", "checks", "a..b"]) await assert.rejects(s.room.put(name, rows.length, sha(rows), [rows]), (e: WorkroomRefused) => e.code === "name", name);
  await assert.rejects(s.room.put("other.csv", rows.length, "0".repeat(64), [rows]), (e: WorkroomRefused) => e.code === "hash");
  await s.room.put("checks/1", rows.length, sha(rows), [rows]);
  assert.deepEqual(readdirSync(join(s.dir, "in")).sort(), ["checks", "rows.csv"]);
  assert.equal(s.room.lost, null, "a refusal leaves the workroom as it was");
  await s.room.close();
});

test("an acceptance check starts with an empty HOME it cannot write, no Python user site, and a TMPDIR of its own", BOUNDED, async () => {
  const s = await started("acceptance");
  const env = async () => text((await s.room.exec(`echo "$HOME"; echo "$TMPDIR"; echo "$PYTHONNOUSERSITE"; ls -A "$HOME"; ls -A "$TMPDIR"; touch "$TMPDIR/left"`, 5_000)).stdout.head).trim().split("\n");
  const [home, firstTmp, noUserSite, ...rest] = await env();
  assert.notEqual(home, join(s.dir, "work"), "HOME is not /work, where an earlier check could leave a dotfile");
  assert.equal(noUserSite, "1");
  assert.deepEqual(rest, [], "HOME and TMPDIR start empty");
  const [, nextTmp, , ...after] = await env();
  assert.notEqual(nextTmp, firstTmp, "each check has a TMPDIR of its own");
  assert.deepEqual(after, [], "and the earlier one's file is not in it");
  await s.room.close();
});

test("the archive: regular files and folders by name, links and pipes skipped and counted, the same bytes twice, unpacked whole in an acceptance workroom", BOUNDED, async () => {
  const s = await started();
  const long = "n".repeat(255);
  const made = await s.room.exec(
    [
      "mkdir -p out/sub out/empty && printf 'data\\n' > out/sub/b.txt && printf 'x' > out/a.txt && printf '#!/bin/sh\\n' > out/run.sh && chmod 755 out/run.sh",
      `printf 'line\\nbreak' > "out/$(printf 'new\\nline')" && printf 'dash' > out/-rf && printf 'rlo' > "out/$(printf '\\342\\200\\256')evil" && printf 'esc' > "out/$(printf '\\033[2J')" && printf 'long' > out/${long}`,
      // macOS folds names that are equal after normalisation into one file; Linux, where workrooms run, keeps both.
      process.platform === "linux" ? "printf 'nfc' > \"out/$(printf '\\303\\251')\" && printf 'nfd' > \"out/$(printf 'e\\314\\201')\"" : "true",
      "ln -s /etc/passwd out/passwd && mkfifo out/pipe && printf 'shared' > out/one && ln out/one out/two",
    ].join(" && "),
    10_000,
  );
  assert.equal(made.exit, 0, text(made.stderr.head));
  const first = await archived(s.room);
  assert.equal(first.sent, true);
  assert.equal(first.skipped, 4, "the symlink, the pipe and both names of the hard link");
  assert.equal(first.sha256, sha(first.bytes));
  const entries = entriesOf(first.bytes);
  assert.equal(entries.length, first.entries);
  const names = entries.map((e) => e.name.toString("utf8"));
  assert.deepEqual(names, [...names].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))), "sorted by name");
  for (const name of ["a.txt", "sub/", "sub/b.txt", "empty/", "new\nline", "-rf", "\u202eevil", "\u001b[2J", long, "run.sh", ...(process.platform === "linux" ? ["\u00e9", "e\u0301"] : [])]) assert.ok(names.includes(name), `holds ${JSON.stringify(name)}`);
  for (const gone of ["passwd", "pipe", "one", "two"]) assert.ok(!names.includes(gone), `leaves out ${gone}`);
  assert.equal(entries.find((e) => e.name.toString() === "run.sh")!.mode, 0o755);
  assert.equal(entries.find((e) => e.name.toString() === "a.txt")!.mode, 0o644);
  // A name shown anywhere is shown escaped, and the desk writes nothing by any of these names.
  assert.equal(shown(Buffer.from("\u202eevil")), "\\u{202E}evil");
  assert.equal(shown(Buffer.from("\u001b[2J")), "\\u{001B}[2J");
  const second = await archived(s.room);
  assert.equal(second.sha256, first.sha256, "the same files give the same bytes");
  const over = await archived(s.room, first.size - 1);
  assert.deepEqual([over.sent, over.size, over.bytes.length], [false, first.size, 0]);
  await s.room.close();

  const a = await started("acceptance");
  const unpacked = await a.room.unpack(first.size, first.sha256, 64 << 20, [first.bytes]);
  assert.deepEqual([unpacked.entries, unpacked.skipped], [first.entries, 0]);
  assert.equal(readFileSync(join(a.dir, "work", "out", "sub", "b.txt"), "utf8"), "data\n");
  assert.equal(readFileSync(join(a.dir, "work", "out", "new\nline"), "utf8"), "line\nbreak");
  assert.equal(readFileSync(join(a.dir, "work", "out", long), "utf8"), "long");
  await a.room.close();
});

test("a file in /work/out its owner cannot read is left out of the archive and counted, and the archive is still sent", BOUNDED, async () => {
  const s = await started();
  const made = await s.room.exec("mkdir out && (umask 777 && printf a > out/masked) && printf b > out/closed && chmod 000 out/closed && printf c > out/open", 10_000);
  assert.equal(made.exit, 0, text(made.stderr.head));
  const kept = await archived(s.room);
  assert.deepEqual([kept.sent, kept.entries, kept.skipped], [true, 1, 2]);
  assert.deepEqual(entriesOf(kept.bytes).map((e) => e.name.toString()), ["open"]);
  assert.equal(s.losses.length, 0);
  await s.room.close();
});

/** A tar by hand: one header for `name` that claims `claimed` bytes, followed by `carried` bytes and maybe an end. */
function handMade(name: string, claimed: number, carried: number, type = "0") {
  const h = Buffer.alloc(512);
  h.write(name, 0, "latin1");
  h.write("0000644\0", 100, "latin1");
  h.write(`${claimed.toString(8).padStart(11, "0")}\0`, 124, "latin1");
  h.write("00000000000\0", 136, "latin1");
  h.write("        ", 148, "latin1");
  h.write(type, 156, "latin1");
  h.write("ustar\0", 257, "latin1");
  h.write("00", 263, "latin1");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return Buffer.concat([h, Buffer.alloc(carried, 0x61)]);
}

test("unpack refuses a tar whose headers claim more than they carry or more than its max, and skips names that would leave the folder", BOUNDED, async () => {
  const cases = [
    { why: "claims more than it carries", tar: handMade("big.bin", 4096, 100), max: 1 << 20, code: "size" },
    { why: "claims more than max", tar: Buffer.concat([handMade("big.bin", 2048, 2048), Buffer.alloc(1024)]), max: 1024, code: "size" },
    { why: "a header that is not a header", tar: Buffer.alloc(512, 0x41), max: 1 << 20, code: "size" },
  ];
  // One workroom for all of them: a refusal leaves no folder behind, so the next unpack is not busy.
  const refusing = await started("acceptance");
  for (const c of cases) {
    await assert.rejects(refusing.room.unpack(c.tar.length, sha(c.tar), c.max, [c.tar]), (e: WorkroomRefused) => e.code === c.code, c.why);
    assert.equal(refusing.room.lost, null, c.why);
    assert.ok(!existsSync(join(refusing.dir, "work", "out")), c.why);
  }
  await refusing.room.close();
  const a = await started("acceptance");
  const tar = Buffer.concat([handMade("../escape", 3, 512), handMade("/etc/owned", 3, 512), handMade("link", 0, 0, "2"), handMade("ok.txt", 2, 512), Buffer.alloc(1024)]);
  const done = await a.room.unpack(tar.length, sha(tar), 1 << 20, [tar]);
  assert.deepEqual([done.entries, done.skipped], [1, 3]);
  assert.deepEqual(readdirSync(join(a.dir, "work", "out")), ["ok.txt"]);
  assert.ok(!existsSync(join(a.dir, "work", "escape")));
  await assert.rejects(a.room.unpack(tar.length, sha(tar), 1 << 20, [tar]), (e: WorkroomRefused) => e.code === "busy", "a second unpack");
  await a.room.close();

  // Bytes that do not hash to what the desk declared are refused, and what they unpacked is taken out again.
  const wrong = await started("acceptance");
  await assert.rejects(wrong.room.unpack(tar.length, "0".repeat(64), 1 << 20, [tar]), (e: WorkroomRefused) => e.code === "hash");
  assert.ok(!existsSync(join(wrong.dir, "work", "out")));
  await wrong.room.close();

  // A build workroom takes no unpack: the request is out of place, and the supervisor ends.
  const b = await started();
  await assert.rejects(b.room.unpack(tar.length, sha(tar), 1 << 20, [tar]), WorkroomLost);
  assert.equal(await b.exit, 2);
});

test("a supervisor ends on a hello for another workroom, a frame out of turn, or the desk's stream closing", BOUNDED, async () => {
  const wrong = await started("build", { hello: false });
  const other = connect({ input: wrong.child.stdin, output: wrong.child.stdout }, randomBytes(16).toString("hex"));
  await assert.rejects(other.hello({}), WorkroomLost);
  assert.equal(await wrong.exit, 2);
  assert.match(wrong.log(), /another workroom/);

  const stray = await started();
  stray.child.stdin.write(Buffer.from([0x44, 0, 0, 0, 1, 0x41]));
  assert.equal(await stray.exit, 2);
  assert.match(stray.log(), /D frame with no transfer/);

  const gone = await started();
  gone.child.stdin.end();
  assert.equal(await gone.exit, 0);
});
