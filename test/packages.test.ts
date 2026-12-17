import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { buildPackage, dependenciesOf, fileProblems, packageProblems, packDry, PACKAGES, ROOT, smokeProblems } from "../ops/packages.ts";

test("each npm package builds, packs only its own files and runs the way it would once installed", async () => {
  mkdirSync(join(ROOT, "ops", "out"), { recursive: true });
  const out = mkdtempSync(join(ROOT, "ops", "out", "packages-test-"));
  try {
    for (const spec of PACKAGES) {
      const { dir, manifest } = await buildPackage(spec, out);
      const packed = packDry(dir);
      assert.deepEqual([...packageProblems(spec, dir, manifest, packed), ...(await smokeProblems(spec, dir, manifest))], [], manifest.name);
      assert.ok(Object.keys(manifest.dependencies ?? {}).length > 0, `${manifest.name} lists its dependencies`);
      assert.ok(!("@anthropic-ai/sdk" in (manifest.dependencies ?? {})), `${manifest.name} carries none of the desk's model code`);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("a secret or a private path in a packed file stops the check", () => {
  // Assembled here, so this file holds none of them whole.
  const samples = [
    ["dist/main.js", `const dir = "${["", "Users", "someone", "work", "x.ts"].join("/")}";`],
    ["dist/main.js", `const key = "${["-----BEGIN", "PRIVATE", "KEY-----"].join(" ")}";`],
    ["dist/main.js", `const t = "${"gh" + "p_" + "Ab1".repeat(12)}";`],
    ["dist/main.js", `const t = "${"np" + "m_" + "Ab1".repeat(12)}";`],
    ["dist/main.js", `const t = "${"sk-" + "ant-" + "Ab1".repeat(10)}";`],
    ["dist/main.js", `const t = "${"wh" + "sec_" + "Ab1".repeat(10)}";`],
    ["dist/main.js", `const k = "0x${"ac0974bec39a17e36ba4a6b4d238ff94" + "4bacb478cbed5efcae784d7bf4f2ff80"}";`],
  ] as const;
  for (const [name, text] of samples) assert.equal(fileProblems(name, text).length, 1, text);
  assert.deepEqual(fileProblems("dist/main.js", "export const ok = 1;"), []);
  assert.deepEqual(fileProblems(".env", ""), [".env is not a file a package ships"]);
  assert.deepEqual(fileProblems("src/client.ts", ""), ["src/client.ts is not a file a package ships"]);
});

test("a package's dependencies are the ones its bundle imports, each pinned as the repository pins it", () => {
  const meta = { inputs: {}, outputs: { "dist/main.js": { bytes: 0, inputs: {}, exports: [], imports: [{ path: "viem/accounts", kind: "import-statement" as const, external: true }, { path: "node:fs", kind: "import-statement" as const, external: true }, { path: "zod", kind: "import-statement" as const, external: true }] } } };
  const pins = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).dependencies as Record<string, string>;
  assert.deepEqual(dependenciesOf(meta, pins), { viem: pins.viem, zod: pins.zod });
  assert.deepEqual(dependenciesOf(meta, pins, "caret"), { viem: `^${pins.viem}`, zod: `^${pins.zod}` });
  assert.throws(() => dependenciesOf(meta, { viem: "2.0.0" }), /zod/);
});
