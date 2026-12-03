import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { serve, type ServerType } from "@hono/node-server";
import { canonical } from "@shippedcalls/sdk";
import { zeroHash, type Hash } from "viem";
import { EMPTY_SKILLS, skillLine, type SkillLine } from "../src/skills/chain.ts";
import { tool } from "./anvil.ts";

/** The skill chain steps of verifying by hand, run as a reader would run them, against a chain and a checkpoint made here. */
const page = readFileSync(join(import.meta.dirname, "..", "docs", "verify", "by-hand.md"), "utf8");
const block = [...page.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((b) => b.includes("skills.jsonl -o skills.jsonl"));

const ID = "26704";
let served = "";
let server: ServerType;
let desk = "";
const dir = mkdtempSync(join(tmpdir(), "sa-by-hand-"));

before(async () => {
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch: (req) => (new URL(req.url).pathname === `/agents/${ID}/skills.jsonl` ? new Response(served) : new Response("", { status: 404 })), hostname: "127.0.0.1", port: 0 }, (info) => resolve(info.port));
  });
  desk = `http://127.0.0.1:${port}`;
});
after(() => {
  server?.close();
  rmSync(dir, { recursive: true, force: true });
});

const chain = () => {
  const first = skillLine(ID, 0, EMPTY_SKILLS.head, { engagement: "11", kind: "catalog", name: "price-history", skillHash: `0x${"ab".repeat(32)}`, catalogVersion: 1, version: "1.0.0" });
  return [first, skillLine(ID, 1, first.hash, { engagement: "12", kind: "upload", name: "notes", skillHash: `0x${"cd".repeat(32)}`, catalogVersion: null, version: null })];
};

/** Runs the page's block with `lines` served as the chain and a checkpoint stating `skills`, and returns what it prints. */
async function run(lines: SkillLine[], skills: { count: number; head: Hash }): Promise<string[]> {
  served = lines.map((l) => `${canonical(l)}\n`).join("");
  writeFileSync(join(dir, "checkpoint.json"), JSON.stringify({ skills }));
  const { stdout } = await promisify(execFile)("sh", ["-c", block[0]!], { cwd: dir, env: { PATH: `${dirname(tool("cast"))}:${process.env.PATH}`, DESK: desk, ID }, encoding: "utf8", timeout: 60_000 });
  return stdout.trim().split("\n");
}

test("the by-hand skill chain steps print the chain's head after the checkpoint's count, then the checkpoint's", async () => {
  assert.equal(block.length, 1);
  const lines = chain();
  assert.deepEqual(await run(lines, { count: 1, head: lines[0]!.hash }), [lines[0]!.hash, lines[0]!.hash], "a checkpoint over the first line, with a load after it");
  assert.deepEqual(await run(lines, EMPTY_SKILLS), [zeroHash, zeroHash], "a checkpoint over no line");
  assert.deepEqual(await run(lines, { count: 2, head: lines[0]!.hash }), [lines[1]!.hash, lines[0]!.hash], "a checkpoint whose head the chain does not have");
  const edited = lines.map((l) => (l.n === 1 ? { ...l, name: "inbox" } : l));
  assert.deepEqual(await run(edited, { count: 2, head: lines[1]!.hash }), ["line 1 does not hash to its hash", lines[1]!.hash, lines[1]!.hash], "a line changed after it was written");
});
