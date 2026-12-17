import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildPackage, declarationProblems, declared, dependenciesOf, fileProblems, installedProblems, pack, packageProblems, PACKAGES, ROOT } from "../ops/packages.ts";

test("each npm package builds, packs only its own files, and runs once installed from its tarball outside the repository", async () => {
  mkdirSync(join(ROOT, "ops", "out"), { recursive: true });
  const out = mkdtempSync(join(ROOT, "ops", "out", "packages-test-"));
  const tarballs = mkdtempSync(join(tmpdir(), "shipped-agents-tarballs-"));
  try {
    for (const spec of PACKAGES) {
      const { dir, manifest } = await buildPackage(spec, out);
      const packed = pack(dir, tarballs);
      assert.deepEqual([...packageProblems(spec, dir, manifest, packed), ...(await installedProblems(spec, packed.tarball, manifest))], [], manifest.name);
      assert.ok(Object.keys(manifest.dependencies ?? {}).length > 0, `${manifest.name} lists its dependencies`);
      assert.ok(!("@anthropic-ai/sdk" in (manifest.dependencies ?? {})), `${manifest.name} carries none of the desk's model code`);
      if (spec.types) {
        const types = packed.files.map((f) => f.path).filter((path) => path.endsWith(".d.ts"));
        assert.ok(types.includes("dist/types/client.d.ts") && types.includes("dist/types/client/node.d.ts"));
        for (const server of ["store", "briefs", "screen", "desk", "api", "secrets", "skills/staged", "skills/seat"]) {
          assert.ok(!types.includes(`dist/types/${server}.d.ts`), `the library ships no declarations for src/${server}.ts`);
        }
      }
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(tarballs, { recursive: true, force: true });
  }
});

test("only the declarations the entries import ship, and each resolves for a project that installs the package alone", () => {
  const root = mkdtempSync(join(tmpdir(), "shipped-agents-declared-"));
  const dir = join(root, "client");
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(dir, "dist", "types", file)), { recursive: true });
    writeFileSync(join(dir, "dist", "types", file), text);
  };
  try {
    write("client.d.ts", 'import type { A } from "./a.ts";\nimport { type Address } from "viem";\nexport declare const b: typeof import("./b.ts");\n');
    write("a.d.ts", 'import type { Hono } from "hono";\nexport type A = Hono;\n');
    write("b.d.ts", 'import type { DatabaseSync } from "node:sqlite";\nexport type B = DatabaseSync;\n');
    write("client/node.d.ts", 'export * from "../client.ts";\nimport type { Stats } from "node:fs";\n/// <reference types="node" />\n');
    write("server.d.ts", 'import type { Context } from "hono";\n');
    const spec = PACKAGES.find((s) => s.dir === "client")!;
    assert.deepEqual(declared(join(dir, "dist", "types"), ["client.d.ts", "client/node.d.ts"]), ["a.d.ts", "b.d.ts", "client.d.ts", "client/node.d.ts"], "server.d.ts is imported by neither entry");
    assert.deepEqual(declarationProblems(spec, dir, { name: "@shippedagents/client", version: "0.1.0", dependencies: { viem: "^2.0.0" } }), [
      "types/a.d.ts imports hono, which the package does not depend on",
      "types/b.d.ts imports node:sqlite, which a browser project has no types for",
    ], "the node entry may name Node's own modules; the main entry may not");
  } finally {
    rmSync(root, { recursive: true, force: true });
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
