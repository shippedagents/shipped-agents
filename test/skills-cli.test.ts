import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hashJson } from "@shippedcalls/sdk";
import { checkSkill, fromBundle, readDir } from "../src/skills/check.ts";
import { skillsMain } from "../src/skills/cli.ts";

const EXAMPLES = fileURLToPath(new URL("../examples/", import.meta.url));
const made: string[] = [];
const dir = () => {
  const path = mkdtempSync(join(tmpdir(), "sa-cli-"));
  made.push(path);
  return path;
};
after(() => {
  for (const path of made) rmSync(path, { recursive: true, force: true });
});

function capture(t: { mock: { method: (object: Console, name: "log" | "error", impl: () => void) => { mock: { calls: { arguments: unknown[] }[] } } } }) {
  const log = t.mock.method(console, "log", () => {});
  const error = t.mock.method(console, "error", () => {});
  return { out: () => log.mock.calls.map((c) => String(c.arguments[0])).join("\n"), err: () => error.mock.calls.map((c) => String(c.arguments[0])).join("\n") };
}

test("through npm run cli, a relative path is read from the folder npm was run in", () => {
  const ROOT = fileURLToPath(new URL("..", import.meta.url));
  const here = dir();
  const name = `cwd-check-${process.pid}`;
  const cli = (args: string[], from: string, event = "cli") =>
    spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "src/bin/cli.ts", ...args], { cwd: ROOT, env: { PATH: process.env.PATH ?? "", HOME: here, npm_lifecycle_event: event, INIT_CWD: from }, encoding: "utf8" });
  try {
    assert.equal(cli(["skills", "init", name], here).status, 0);
    assert.ok(existsSync(join(here, name, "SKILL.md")), "the folder is made where npm was run");
    assert.ok(!existsSync(join(ROOT, name)), "and not at the checkout's root");
    const checked = cli(["skills", "check", "."], join(here, name));
    assert.match(checked.stdout, new RegExp(`^${name} 0\\.1\\.0 passes`, "m"), checked.stdout + checked.stderr);
    assert.equal(cli(["skills", "check", name], here, "test").status, 1, "another npm script's INIT_CWD is not this command's");
  } finally {
    rmSync(join(ROOT, name), { recursive: true, force: true });
  }
});

test("skills init writes a skill that passes the checker, with one warning until its description is the skill's own", async (t) => {
  const io = capture(t);
  const target = join(dir(), "acme-prices");
  assert.equal(await skillsMain(["init", target]), 0);
  assert.deepEqual(readdirSync(target).sort(), ["SKILL.md", "shipped.json"]);
  assert.match(io.out(), /^Started acme-prices in /);
  const manifest = readFileSync(join(target, "shipped.json"), "utf8");
  for (const field of ["schema", "name", "version", "hosts", "spend", "payees", "publisher", "secrets", "mcp", "limits"]) assert.match(manifest, new RegExp(`// .*\\n[^\\n]*"${field}"|"${field}"`), field);
  assert.ok((manifest.match(/^\s*\/\//gm) ?? []).length >= 15);
  assert.match(manifest, /\/\/ Optional\. The wallet that publishes the skill\. A skill listed in the catalog names the product's\n\s*\/\/ owner wallet here, or leaves it out\. It sets no payment label\./);
  assert.doesNotMatch(manifest, /labelled/, "the publisher sets no label");
  assert.match(io.out(), /then run npm run cli -- skills check /);
  const result = checkSkill(readDir(target), { folder: "acme-prices" });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.warnings.map((w) => [w.rule, w.line, w.message]), [["template-unedited", 3, "The description is still the template's. Say what this skill does and when an agent should use it: agents pick skills by this line."]]);
  assert.equal(result.manifest?.name, "acme-prices");
  const skill = join(target, "SKILL.md");
  writeFileSync(skill, readFileSync(skill, "utf8").replace(/description: >-\n(  .*\n)+/, "description: Buys daily closing prices from Acme's API. Use it when the brief asks for prices over days.\n"));
  assert.deepEqual(checkSkill(readDir(target), { folder: "acme-prices" }).warnings, [], "an edited description clears it");

  assert.equal(await skillsMain(["init", target]), 1);
  assert.match(io.err(), /already exists and is not an empty folder/);
  assert.equal(await skillsMain(["init", join(dir(), "Bad_Name")]), 1);
  assert.match(io.err(), /The folder's name "Bad_Name" is not a skill name/);
  const empty = join(dir(), "empty-one");
  mkdirSync(empty);
  assert.equal(await skillsMain(["init", empty]), 0);
});

test("skills pack writes the bundle, which installs to the same hash, and prints both hashes", async (t) => {
  const io = capture(t);
  const source = join(EXAMPLES, "price-history");
  const out = join(dir(), "bundle.json");
  assert.equal(await skillsMain(["pack", source, "--out", out]), 0);
  const bundle = JSON.parse(readFileSync(out, "utf8"));
  const checked = checkSkill(fromBundle(bundle));
  assert.equal(checked.ok, true);
  assert.equal(checked.hash, checkSkill(readDir(source)).hash);
  assert.match(io.out(), new RegExp(`skill hash   ${checked.hash}`));
  assert.match(io.out(), new RegExp(`bundle hash  ${hashJson(bundle)}`));
  assert.deepEqual(bundle.files.map((f: { path: string }) => f.path), ["SKILL.md", "references/api.md", "shipped.json"]);

  const bad = join(dir(), "bad");
  mkdirSync(bad);
  writeFileSync(join(bad, "SKILL.md"), "no front matter\n");
  assert.equal(await skillsMain(["pack", bad, "--out", join(dir(), "x.json")]), 1);
  assert.match(io.out(), /is refused/);
  assert.equal(await skillsMain(["pack", source, "--out"]), 2);
  const copy = join(dir(), "copy");
  cpSync(source, copy, { recursive: true });
  assert.equal(await skillsMain(["pack", copy, "--out", join(copy, "bundle.json")]), 2, "a bundle inside the skill's folder is refused");
  assert.match(io.err(), /bundle\.json is inside the skill's own folder, so the skill would take the bundle in as one of its files\. Write it outside, such as with --out \.\.\/bundle\.json\./);
  assert.equal(existsSync(join(copy, "bundle.json")), false, "and nothing is written there");

  writeFileSync(out, "an older, longer bundle ".repeat(4_000));
  assert.equal(await skillsMain(["pack", source, "--out", out]), 0, "a file already there is replaced");
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), bundle);
  const kept = join(dir(), "kept.txt");
  writeFileSync(kept, "not a bundle\n");
  const link = join(dir(), "link.json");
  symlinkSync(kept, link);
  for (const target of [link, dir()]) {
    assert.equal(await skillsMain(["pack", source, "--out", target]), 1);
    assert.match(io.err(), /is not a file\./);
  }
  assert.equal(readFileSync(kept, "utf8"), "not a bundle\n", "the write never follows a link");
});

test("skills hash prints the hash alone, and skills check --json prints the result", async (t) => {
  const io = capture(t);
  const source = join(EXAMPLES, "crm-lookup");
  assert.equal(await skillsMain(["hash", source]), 0);
  assert.equal(io.out(), checkSkill(readDir(source)).hash);
  assert.equal(await skillsMain(["check", source, "--json"]), 0);
  const json = JSON.parse(io.out().split("\n").slice(1).join("\n"));
  assert.equal(json.ok, true);
  assert.equal(json.manifest.mcp[0].secret, "CRM_MCP_TOKEN");
  assert.equal("body" in json, false);
  assert.equal(await skillsMain(["hash", join(source, "missing")]), 1);
  assert.equal(await skillsMain(["check", source, "--yaml"]), 2);
});

test("both example skills pass the checker without a warning", () => {
  for (const name of ["price-history", "crm-lookup"]) {
    const result = checkSkill(readDir(join(EXAMPLES, name)), { folder: name });
    assert.equal(result.ok, true, `${name}: ${JSON.stringify(result.problems)}`);
    assert.deepEqual(result.warnings, [], name);
  }
  const paid = checkSkill(readDir(join(EXAMPLES, "price-history"))).manifest!;
  assert.equal(paid.spend[0]?.perCall, "50000");
  assert.ok(paid.payees.length > 0);
  const connected = checkSkill(readDir(join(EXAMPLES, "crm-lookup"))).manifest!;
  assert.deepEqual(connected.mcp.map((m) => [m.name, m.secret, m.tools]), [["crm", "CRM_MCP_TOKEN", ["search_contacts", "get_contact"]]]);
  assert.deepEqual(connected.secrets, ["CRM_API_KEY", "CRM_MCP_TOKEN"]);
});

test("a mistyped skills command is named, with where to read the right ones", async (t) => {
  const io = capture(t);
  assert.equal(await skillsMain(["chek", "."]), 2);
  assert.equal(io.err(), "There is no skills command chek. Run npm run cli -- skills --help.");
});
