import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The runner's VM image (deploy/runner/), in the parts that need no build: its Chromium pinned to what playwright-core
 * names. The runner CI job builds the image, tests its guest inside it (test/runner-guest.ts) and boots it
 * (test/runner-boot.ts).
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
