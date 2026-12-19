import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { toolsFor } from "../src/model.ts";
import { promptBytes } from "../src/prices.ts";
import { browserTool, browserView } from "../src/runner/tool.ts";
import { tarReader } from "../src/runner/tar.ts";
import { HOSTS_MAX, SECRETS_MAX, SITES_MAX } from "../src/runner/wire.ts";
import { RUNNER_TOOLS } from "../src/worker.ts";
import { shellTool } from "../src/workroom/tool.ts";
import { browsed, tarOf } from "./runner-fake.ts";

const hasher = () => {
  const hash = createHash("sha256");
  return { update: (bytes: Uint8Array) => void hash.update(bytes), digest: () => hash.digest("hex") };
};

test("a runner hire's browser and its longer shell, at the largest hire, fit what a quote counts for them", () => {
  const host = (n: number) => `host-${String(n).padStart(2, "0")}.a-long-subdomain-of-the-client.example.com`;
  const machine = { sites: Array.from({ length: SITES_MAX }, (_, n) => host(n)), hosts: Array.from({ length: HOSTS_MAX }, (_, n) => host(SITES_MAX + n)), browser: true, secrets: Array.from({ length: SECRETS_MAX }, (_, n) => `A_SECRET_NAME_OF_SOME_LENGTH_${n}`) };
  const plain = promptBytes(toolsFor([shellTool({ task: "t" } as never)], false));
  const runner = promptBytes(toolsFor([shellTool({ task: "t", machine } as never), browserTool({ task: "t", machine, maxSteps: 2_000 } as never)], false));
  assert.ok(runner - plain <= RUNNER_TOOLS, `${runner - plain} bytes more, within ${RUNNER_TOOLS}`);
});

test("the browser tool takes every action but finish, and refuses an action out of its format before anything is sent", async () => {
  const tool = browserTool({ task: "t", machine: { sites: ["app.example.com"], hosts: [], browser: true, secrets: [] }, maxSteps: 5, state: { sealed: () => false, seal: () => assert.fail("no seal for an action never sent") } } as never);
  assert.equal(tool.input.safeParse({ action: "finish", session: "a" }).success, false);
  await assert.rejects(tool.run({ action: "fill", session: "home", target: { label: "Password" }, text: "x", secret: "PASSWORD" } as never, { id: "c" }), { code: "bad_action" });
  await assert.rejects(tool.run({ action: "open", session: "Home Page", viewport: "desktop", url: "https://app.example.com/" } as never, { id: "c" }), { code: "bad_action" });
  // What the model reads of a step: the screenshot by name, without the hashes the record keeps.
  const view = browserView(browsed(3, { session: "home" })) as Record<string, unknown>;
  assert.equal(view.screenshot, "home-3.png");
  assert.doesNotMatch(JSON.stringify(view), /[0-9a-f]{64}/);
  assert.deepEqual(browserView({ not: "a result" }), { not: "a result" });
});

test("the desk reads a tar as it passes: long names, files split across chunks, and an archive cut short refused", () => {
  const long = `${"a".repeat(120)}.png`;
  const pax = (name: string) => {
    const body = ` path=${name}\n`;
    let length = body.length + 1;
    while (String(length).length + body.length !== length) length = String(length).length + body.length;
    return Buffer.from(`${length}${body}`);
  };
  const files = [{ name: "b.log", bytes: Buffer.from("x".repeat(700)) }];
  const plain = tarOf(files);
  // A pax record before a header carries the long name, as the supervisor writes one.
  const record = pax(long);
  const withPax = Buffer.concat([tarOf([{ name: "pax", bytes: record }]).subarray(0, 512 + Math.ceil(record.length / 512) * 512), tarOf([{ name: long.slice(0, 100), bytes: Buffer.from("png") }])]);
  withPax[156] = "x".charCodeAt(0);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : withPax[i]!;
  withPax.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  const read = (bytes: Buffer, step: number) => {
    const reader = tarReader(hasher, { keep: (name) => name === "b.log" });
    for (let at = 0; at < bytes.length; at += step) reader.add(bytes.subarray(at, at + step));
    return reader.done();
  };
  for (const step of [1, 7, 512, 100_000]) {
    const got = read(plain, step);
    assert.deepEqual(got.files, [{ name: "b.log", bytes: 700, sha256: createHash("sha256").update(files[0]!.bytes).digest("hex") }]);
    assert.equal(Buffer.from(got.kept.get("b.log")!).toString(), "x".repeat(700));
  }
  assert.deepEqual(read(withPax, 300).files.map((f) => f.name), [long]);
  assert.throws(() => read(plain.subarray(0, plain.length - 600), 512), /cut short/);
  const bad = Buffer.from(plain);
  bad[0] = 0x62 + 1;
  assert.throws(() => read(bad, 512), /checksum/);
});
