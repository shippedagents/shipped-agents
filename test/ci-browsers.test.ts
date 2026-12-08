import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const locked = (lock: string) => (JSON.parse(read(lock)) as { packages: Record<string, { version: string }> }).packages["node_modules/playwright-core"]!.version;

test("the browser jobs run in Playwright's own image, pinned by digest, at the version playwright-core is locked at", () => {
  const from = /^FROM (mcr\.microsoft\.com\/playwright:v(\d+\.\d+\.\d+)-noble@sha256:[0-9a-f]{64})$/m.exec(read("ci/playwright/Dockerfile"));
  assert.ok(from, "ci/playwright/Dockerfile names Playwright's image by tag and digest");
  for (const lock of ["package-lock.json", "docs-site/package-lock.json"]) assert.equal(locked(lock), from[2], `${lock} locks playwright-core ${locked(lock)}, and the browser image is Playwright ${from[2]}: move them together`);
  for (const pkg of ["package.json", "docs-site/package.json"]) {
    const { dependencies = {}, devDependencies = {} } = JSON.parse(read(pkg)) as Record<string, Record<string, string>>;
    assert.equal(dependencies["playwright-core"] ?? devDependencies["playwright-core"], from[2], `${pkg} names playwright-core exactly, so the lock cannot move alone`);
  }
});

test("no workflow installs a browser or its system packages: each browser job takes the pinned image", () => {
  for (const workflow of ["ci.yml", "docs.yml"]) {
    const text = read(join(".github", "workflows", workflow));
    assert.doesNotMatch(text, /playwright-core install --with-deps|install-deps|apt-get/, `${workflow} installs nothing from apt`);
    assert.match(text, /container:\n\s+image: \$\{\{ needs\.browser-image\.outputs\.image \}\}/, `${workflow} runs its browser job in the image`);
    assert.match(text, /uses: \.\/\.github\/actions\/playwright-image/, `${workflow} reads the image from ci/playwright/Dockerfile`);
  }
  assert.match(read(".github/dependabot.yml"), /package-ecosystem: docker\n\s+directory: \/ci\/playwright/, "Dependabot keeps the image up to date");
});
