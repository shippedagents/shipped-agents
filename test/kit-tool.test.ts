import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Kit } from "../src/figure/kit.ts";

const ROOT = join(import.meta.dirname, "..");
const kit = JSON.parse(readFileSync(join(ROOT, "web", "kit", "kit.json"), "utf8")) as Kit;

/**
 * A stand-in for the parts kit's own folder, built from this repository's kit: its manifest in the kit's format, its
 * images, and an assembler and layout that are this repository's port. `change` edits the manifest's parts.
 */
function standIn(change: (parts: Record<string, unknown>[]) => void = () => {}) {
  const lab = mkdtempSync(join(tmpdir(), "sa-kit-lab-"));
  mkdirSync(join(lab, "parts"));
  for (const f of readdirSync(join(ROOT, "web", "kit", "parts"))) copyFileSync(join(ROOT, "web", "kit", "parts", f), join(lab, "parts", f));
  const parts = kit.parts.map(({ core, ...p }) => ({ ...p, file: basename(p.file), ...(core ? { core: basename(core.file) } : {}), status: "ok", source: "original" }));
  change(parts);
  writeFileSync(join(lab, "manifest.json"), JSON.stringify({ version: kit.version, parts, named: {} }));
  const port = (file: string) => pathToFileURL(join(ROOT, "src", "figure", file)).href;
  writeFileSync(join(lab, "assemble.js"), `import { createKit as port } from ${JSON.stringify(port("kit.ts"))};\nexport function createKit(m) {\n  const k = port(m);\n  return { ...k, recipe: (seed, o) => k.recipe(seed, { version: o.version, order: BigInt(o.order) }) };\n}\n`);
  writeFileSync(join(lab, "compositor.js"), `export { layoutRobot } from ${JSON.stringify(port("layout.ts"))};\n`);
  return lab;
}

/** Runs the kit tool on `lab` with its own temporary folder and no libwebp on the path. */
function run(lab: string) {
  const temp = mkdtempSync(join(tmpdir(), "sa-kit-temp-"));
  const before = readFileSync(join(ROOT, "web", "kit", "kit.json"));
  const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "ops/figure-kit.ts", "--lab", lab], { cwd: ROOT, encoding: "utf8", env: { PATH: dirname(process.execPath), TMPDIR: temp, HOME: temp }, timeout: 120_000 });
  const left = readdirSync(temp);
  rmSync(temp, { recursive: true, force: true });
  rmSync(lab, { recursive: true, force: true });
  return { status: result.status, stderr: result.stderr, left, unchanged: readFileSync(join(ROOT, "web", "kit", "kit.json")).equals(before) };
}

test("the kit tool refuses a part not drawn from text alone, and leaves nothing behind", () => {
  const r = run(standIn((parts) => (parts[0]!.source = "reference")));
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /^Refusing to copy parts not drawn from text alone: /);
  assert.deepEqual(r.left, [], "no staging folder");
  assert.ok(r.unchanged, "web/kit untouched");
});

test("the kit tool removes its staging folder when it stops partway, and writes nothing", () => {
  // The stand-in's core layers are this kit's own, not the drawings they came from, so the tool would write them again,
  // and libwebp is not on its path: it stops after staging has begun.
  const r = run(standIn());
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /^cwebp and dwebp \(libwebp\) are needed/);
  assert.deepEqual(r.left, [], "no staging folder");
  assert.ok(r.unchanged, "web/kit untouched");
});
