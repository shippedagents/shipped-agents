import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The runner's VM image (deploy/runner/), in the parts that need no build: its Chromium pinned to what playwright-core
 * names, and the check that two builds of a commit agree. The runner CI job builds the image, tests its guest inside it
 * (test/runner-guest.ts) and boots it (test/runner-boot.ts).
 */
const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

test("the image's Chromium and ffmpeg are the builds playwright-core names, each checked by its SHA-256", () => {
  const dockerfile = read("deploy/runner/Dockerfile");
  const arg = (name: string) => new RegExp(`^ARG ${name}=(.+)$`, "m").exec(dockerfile)?.[1];
  const browsers = (JSON.parse(read("node_modules/playwright-core/browsers.json")) as { browsers: { name: string; revision: string; browserVersion?: string }[] }).browsers;
  const shell = browsers.find((b) => b.name === "chromium-headless-shell")!;
  const ffmpeg = browsers.find((b) => b.name === "ffmpeg")!;
  assert.deepEqual([arg("CHROMIUM_VERSION"), arg("CHROMIUM_REVISION"), arg("FFMPEG_REVISION")], [shell.browserVersion, shell.revision, ffmpeg.revision]);
  for (const name of ["CHROMIUM_SHA256", "FFMPEG_SHA256"]) assert.match(arg(name) ?? "", /^[0-9a-f]{64}$/, name);
  for (const zip of ["shell", "ffmpeg"]) assert.ok(new RegExp(`echo "\\$\\{\\w+_SHA256\\}  /tmp/${zip}\\.zip" \\| sha256sum -c -.*unzip -q /tmp/${zip}\\.zip`, "s").test(dockerfile), `${zip}.zip is checked before it is unpacked`);
  assert.doesNotMatch(dockerfile, /cli\.js install|playwright install/, "nothing downloaded by its version alone");
});

test("comparing two builds of the image fails when they differ, after saying how, and passes when they agree", () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-compare-"));
  try {
    const build = (name: string, kernel: string) => {
      const out = join(dir, name);
      mkdirSync(out);
      writeFileSync(join(out, "rootfs.img"), "the same root filesystem");
      writeFileSync(join(out, "image.json"), "{}\n");
      writeFileSync(join(out, "SHA256SUMS"), `${"a".repeat(64)}  rootfs.img\n${kernel.repeat(64)}  vmlinux\n`);
      return out;
    };
    const compare = (a: string, b: string) => spawnSync(join(root, "deploy/runner/compare.sh"), [a, b], { encoding: "utf8" });
    const [first, same, other] = [build("first", "1"), build("same", "1"), build("other", "2")];
    assert.equal(compare(first, same).status, 0);
    const differ = compare(first, other);
    assert.equal(differ.status, 1, differ.stderr);
    assert.match(differ.stdout, new RegExp(`< ${"1".repeat(64)}  vmlinux\\n---\\n> ${"2".repeat(64)}  vmlinux`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the runner CI job tests the guest in the image, boots it, and fails when a second build gives another image", () => {
  const ci = read(".github/workflows/ci.yml");
  const job = ci.slice(ci.indexOf("\n  runner:\n"), ci.indexOf("\n  docker:\n"));
  const again = job.slice(job.indexOf("- name: Build the image again from scratch and compare"));
  assert.match(job, /-e RUNNER_GUEST=vm shipped-agents-runner \\\n\s+node .*--test .*test\/runner-guest\.ts/);
  assert.match(job, /RUNNER_IMAGE_DIR="\$RUNNER_TEMP\/image" node .*--test test\/runner-boot\.ts/);
  assert.ok(job.indexOf("test/runner-boot.ts") < job.indexOf("Build the image again from scratch"), "the boot runs whatever the second build gives");
  assert.match(again, /echo "::error::Two builds of this commit gave different runner images: .*deploy\/runner\/compare\.sh "\$RUNNER_TEMP\/image" "\$RUNNER_TEMP\/again".*\n\s+exit 1\n*$/s);
});
