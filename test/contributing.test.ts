import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const ci = read(".github/workflows/ci.yml");
const flat = (text: string) => text.replace(/\s+/g, " ");

test("CONTRIBUTING and the contracts README give the gas snapshot command CI checks", () => {
  const checked = /run: (forge snapshot .*) --check$/m.exec(ci)?.[1];
  assert.ok(checked, "CI checks the gas snapshot");
  for (const page of ["CONTRIBUTING.md", "contracts/README.md"]) assert.ok(flat(read(page)).includes(checked), `${page} gives \`${checked}\``);
  assert.match(flat(read("CONTRIBUTING.md")), /the figures its own runner produces .* with the figures CI measured as `consumed`: put those into `\.gas-snapshot`/, "and how to match CI from another platform");
});

test("CI checks the contracts' formatting and that the image holds no TypeScript compiler, and CONTRIBUTING says both", () => {
  assert.match(ci, /^ {6}- run: forge fmt --check$/m);
  assert.match(ci, /'\/app\/node_modules\/typescript', '\/app\/node_modules\/@typescript'/);
  const page = flat(read("CONTRIBUTING.md"));
  assert.ok(page.includes("(cd contracts && forge fmt --check)"));
  assert.ok(page.includes("checks that it holds no TypeScript compiler"));
});

test("CONTRIBUTING names the Foundry and the anvil CI pins", () => {
  const foundry = /^\s*FOUNDRY_VERSION: v(\S+)$/m.exec(ci)?.[1];
  const anvil = /^\s*ANVIL_RELEASE: v(\S+)$/m.exec(ci)?.[1];
  assert.ok(foundry && anvil);
  const page = flat(read("CONTRIBUTING.md"));
  assert.ok(page.includes(`CI runs both on Foundry ${foundry}.`), `Foundry ${foundry}`);
  assert.ok(page.includes(`tested on anvil ${anvil}, which the Fork rehearsal job pins`), `anvil ${anvil}`);
  assert.ok(page.includes(`ANVIL_BIN=<path to anvil ${anvil}>`));
});

test("npm stops before installing on a Node older than 24, with one line that names both versions and .nvmrc", async () => {
  const module = "../ops/node-version.mjs";
  const { tooOld, NEEDED } = (await import(module)) as { tooOld: (version: string) => string | null; NEEDED: number };
  assert.equal(tooOld(process.versions.node), null);
  assert.equal(tooOld("22.12.0"), "Shipped Agents runs on Node 24 or later, and this is Node 22.12.0. Install Node 24 (nvm install reads it from .nvmrc), then run npm ci again.");
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string>; engines: { node: string } };
  assert.equal(pkg.scripts.preinstall, "node ops/node-version.mjs");
  assert.equal(pkg.engines.node, `>=${NEEDED}`);
  assert.equal(read(".nvmrc").trim(), String(NEEDED));
});
