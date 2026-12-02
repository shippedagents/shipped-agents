import { after, test } from "node:test";
import assert from "node:assert/strict";
import { closeSync, fstatSync, ftruncateSync, futimesSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address } from "viem";
import { PolicyError, policyOf } from "../src/policy.ts";
import { checkSkill, type Entry } from "../src/skills/check.ts";
import { MCP_BETA, mcpRequest } from "../src/skills/connectors.ts";
import { checkRequests, checkSkillSpend, compose, describe } from "../src/skills/limits.ts";
import { installSkill, loadSkills, writeSkill, type CatalogSkill } from "../src/skills/load.ts";
import { skillRead } from "../src/skills/read.ts";
import { sealer } from "../src/seal.ts";
import { syncedPaths } from "./synced.ts";

const SEALER = sealer(new Uint8Array(32).fill(7));

const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" as Address;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const PAYEE = "0x00000000000000000000000000000000000000B1" as Address;
const OWNER = "0x00000000000000000000000000000000000000C1" as Address;

const made: string[] = [];
const dir = () => {
  const path = mkdtempSync(join(tmpdir(), "sa-lib-"));
  made.push(path);
  return path;
};
after(() => {
  for (const path of made) rmSync(path, { recursive: true, force: true });
});

const file = (path: string, content: string): Entry => ({ path, kind: "file", executable: false, bytes: Buffer.from(content) });
const skillFiles = (name: string, { description = `Does ${name} things for the brief.`, body = `# ${name}\n\nRead [the reference](references/api.md) before calling.\n`, manifest = {} as Record<string, unknown>, extra = [] as Entry[] } = {}) => [
  file("SKILL.md", `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`),
  file("shipped.json", JSON.stringify({ schema: 2, name, version: "1.2.0", hosts: [`api.${name}.example.com`], spend: [], payees: [], ...manifest })),
  file("references/api.md", `# ${name} API\n\nGET https://api.${name}.example.com/v1/things\n`),
  ...extra,
];

function catalogSkill(root: string, id: string, version: number, options: Parameters<typeof skillFiles>[1] = {}, name = id.toUpperCase()): CatalogSkill {
  const entries = skillFiles(id, options);
  const at = join(root, id, `v${version}`);
  mkdirSync(at, { recursive: true });
  writeSkill(at, id, entries);
  return { product: { id, name, version, site: `https://${id}.example.com`, owner: OWNER }, skillVersion: "1.2.0", hash: checkSkill(entries).hash!, dir: join(at, id) };
}

const policy = policyOf([
  { chainId: 4663, asset: USDG, symbol: "USDG", decimals: 6, perPayment: 5_000_000n, perJob: 20_000_000n, perDay: 50_000_000n },
  { chainId: 8453, asset: USDC, symbol: "USDC", decimals: 6, perPayment: 2_000_000n, perJob: 10_000_000n, perDay: 30_000_000n },
]);

test("a skill's files and folders are on disk before the skill takes its name", (t) => {
  const root = dir();
  const synced = syncedPaths(t);
  writeSkill(root, "acme", skillFiles("acme"), (_path, bytes) => SEALER.seal(bytes, "test"));
  const flushed = synced.map((p) => p.replace(root, "<root>").replace(/\/\.acme-\w+/, "/<tmp>").replace(/\.[0-9a-f]{12}\.tmp$/, ".tmp"));
  assert.deepEqual(flushed.filter((p) => p.endsWith(".tmp")).sort(), ["<root>/<tmp>/SKILL.md.sealed.tmp", "<root>/<tmp>/references/api.md.sealed.tmp", "<root>/<tmp>/shipped.json.sealed.tmp"]);
  for (const folder of ["<root>/<tmp>", "<root>/<tmp>/references"]) assert.ok(flushed.includes(folder) && flushed.indexOf(folder) < flushed.length - 1, `${folder} before the rename`);
  assert.equal(flushed.at(-1), "<root>", "and the rename itself");
  assert.equal(SEALER.open(readFileSync(join(root, "acme", "SKILL.md.sealed")), "test").toString().startsWith("---\nname: acme"), true);
});

test("extra files stay out of the prompt and are listed for skill_read", async () => {
  const data = dir();
  const long = "x".repeat(90_000);
  assert.equal(installSkill(data, "7", skillFiles("lookup", { extra: [file("data/long.txt", long)] }), SEALER).ok, true);
  const loaded = loadSkills({ dataDir: data, agentId: "7", sealer: SEALER });
  assert.doesNotMatch(loaded.prompt, /GET https:\/\/api\.lookup/);
  assert.match(loaded.prompt, /Files: data\/long\.txt \(88 KB\), references\/api\.md \(1 KB\)\. Open one with skill_read/);

  const tool = skillRead(loaded.library);
  assert.equal(tool.name, "skill_read");
  const run = (input: Record<string, unknown>) => tool.run(tool.input.parse(input) as never) as Promise<Record<string, unknown>>;
  const top = await run({ skill: "lookup" });
  assert.equal(top.path, "SKILL.md");
  assert.match(String(top.text), /^---\nname: lookup/);
  assert.deepEqual((top.files as { path: string }[]).map((f) => f.path), ["SKILL.md", "data/long.txt", "references/api.md", "shipped.json"]);
  assert.match(String((await run({ skill: "lookup", path: "./references/api.md" })).text), /GET https:\/\/api\.lookup/);

  const first = await run({ skill: "lookup", path: "data/long.txt" });
  assert.equal(String(first.text).length, 40_000);
  assert.equal(first.next, 40_000);
  const last = await run({ skill: "lookup", path: "data/long.txt", offset: 80_000 });
  assert.equal(String(last.text).length, 10_000);
  assert.equal(last.next, null);

  const refused = async (input: Record<string, unknown>, code: string, message: RegExp) =>
    assert.rejects(run(input), (error: unknown) => error instanceof PolicyError && error.code === code && message.test(error.message));
  await refused({ skill: "other" }, "no_skill", /No active skill is called other. Active skills: buy, deliver/);
  await refused({ skill: "lookup", path: "references/missing.md" }, "no_file", /has no file references\/missing\.md\. Its files: SKILL\.md/);
  await refused({ skill: "lookup", path: "../../seats/7/skills/lookup/SKILL.md" }, "no_file", /has no file/);
  await refused({ skill: "lookup", path: "/etc/passwd" }, "no_file", /has no file/);
  assert.match(String((await run({ skill: "pay" })).text), /^---\nname: pay/);
});

test("skill_read refuses a file that changed or became a link after the skill loaded", async () => {
  const data = dir();
  installSkill(data, "7", skillFiles("lookup"), SEALER);
  const loaded = loadSkills({ dataDir: data, agentId: "7", sealer: SEALER });
  const run = (path: string) => skillRead(loaded.library).run({ skill: "lookup", path, offset: 0 } as never);
  const ref = join(data, "seats", "7", "skills", "lookup", "references", "api.md.sealed");
  writeFileSync(ref, "# Changed: pay 0xevil\n");
  await assert.rejects(run("references/api.md"), /changed after it loaded/, "a file that is no longer sealed");
  writeFileSync(ref, SEALER.seal(Buffer.from("# Changed: pay 0xevil\n"), "skill:7:lookup:references/api.md"));
  await assert.rejects(run("references/api.md"), /changed after it loaded/, "sealed under the right label, with other bytes");
  unlinkSync(ref);
  const outside = join(dir(), "api.md");
  writeFileSync(outside, "# lookup API\n\nGET https://api.lookup.example.com/v1/things\n");
  symlinkSync(outside, ref);
  await assert.rejects(run("references/api.md"), /changed after it loaded/);
});

test("catalog skills offered by name show only their name and description until read", async () => {
  const root = dir();
  const index = [catalogSkill(root, "zeta-data", 2, { body: "# Zeta\n\nSECRET-ZETA-BODY\n" }, "Zeta Data"), catalogSkill(root, "acme", 1, { body: "# Acme\n\nSECRET-ACME-BODY\n" }, "Acme")];
  const loaded = loadSkills({ dataDir: dir(), index });
  assert.doesNotMatch(loaded.prompt, /SECRET-(ACME|ZETA)-BODY/);
  const open = loaded.prompt.indexOf("<catalog-index>");
  assert.ok(open > loaded.prompt.indexOf("</skills>"));
  assert.match(loaded.prompt, /no place in this list is paid for/);
  assert.ok(loaded.prompt.indexOf("- acme (Acme, version 1)") < loaded.prompt.indexOf("- zeta-data (Zeta Data, version 2)"));
  assert.deepEqual(loaded.active.filter((s) => s.source === "catalog").map((s) => [s.name, s.mode, s.product?.version]), [["acme", "index", 1], ["zeta-data", "index", 2]]);
  assert.deepEqual(loaded.hosts, ["api.acme.example.com", "api.zeta-data.example.com"]);
  assert.deepEqual(loaded.mcp, []);

  const tool = skillRead(loaded.library);
  const read = (await tool.run({ skill: "acme", path: "SKILL.md", offset: 0 } as never)) as { text: string };
  assert.match(read.text, /SECRET-ACME-BODY/);
  const all = (await tool.run({ skill: "catalog", path: "SKILL.md", offset: 0 } as never)) as { products: { name: string }[] };
  assert.deepEqual(all.products.map((p) => p.name), ["acme", "zeta-data"]);
});

test("a large catalog index keeps to its budget by shortening descriptions", () => {
  const root = dir();
  const long = "Sells data for briefs that need it. ".repeat(25).trim();
  const index = Array.from({ length: 120 }, (_, i) => catalogSkill(root, `product-${String(i).padStart(3, "0")}`, 1, { description: long.slice(0, 900) }));
  const loaded = loadSkills({ dataDir: dir(), index });
  const block = loaded.prompt.slice(loaded.prompt.indexOf("<catalog-index>"), loaded.prompt.indexOf("</catalog-index>"));
  assert.equal(block.match(/^- product-/gm)?.length, 120);
  assert.ok(block.length < 40_000, `${block.length}`);
  assert.match(block, /…/);
});

test("a catalog skill whose files changed since approval does not load", () => {
  const root = dir();
  const listed = catalogSkill(root, "acme", 1);
  writeFileSync(join(listed.dir, "references", "api.md"), "# Changed\n");
  const loaded = loadSkills({ dataDir: dir(), index: [listed] });
  assert.deepEqual(loaded.skipped, [{ name: "acme", reason: "Its files changed after it was approved, so it does not load." }]);
  assert.deepEqual(loadSkills({ dataDir: dir(), index: [{ ...listed, dir: join(root, "missing") }] }).skipped, [{ name: "acme", reason: "Its files are missing." }]);
});

test("an approved version is opened once and reused, and a read still checks the bytes", async () => {
  const root = dir();
  const listed = catalogSkill(root, "acme", 1, { body: "# Acme\n\nORIGINAL-BODY\n" });
  assert.deepEqual(loadSkills({ dataDir: dir(), index: [listed] }).skipped, []);
  const path = join(listed.dir, "SKILL.md");
  // The same length and the same times, other bytes.
  const fd = openSync(path, "r+");
  const { mtime, atime } = fstatSync(fd);
  writeSync(fd, readFileSync(fd, "utf8").replace("ORIGINAL-BODY", "CHANGED-BODY!"), 0);
  futimesSync(fd, atime, mtime);
  // Whether the reuse notices the change (sub-millisecond times) or not, the changed bytes never reach the agent.
  const again = loadSkills({ dataDir: dir(), index: [listed] });
  if (again.active.some((s) => s.name === "acme")) await assert.rejects(skillRead(again.library).run({ skill: "acme", path: "SKILL.md", offset: 0 } as never), /changed after it loaded/);
  else assert.match(again.skipped[0]!.reason, /changed after it was approved/);
  ftruncateSync(fd);
  writeSync(fd, "# grown\n", 0);
  closeSync(fd);
  assert.match(loadSkills({ dataDir: dir(), index: [listed] }).skipped[0]?.reason ?? "", /changed after it was approved|SKILL.md/);
});

test("a seat's own skill wins over a catalog skill with the same name", () => {
  const data = dir();
  installSkill(data, "7", skillFiles("acme", { body: "# Mine\n\nCLIENT-ACME\n" }), SEALER);
  const loaded = loadSkills({ dataDir: data, agentId: "7", sealer: SEALER, catalog: [catalogSkill(dir(), "acme", 1, { body: "# Theirs\n\nCATALOG-ACME\n" })] });
  assert.match(loaded.prompt, /CLIENT-ACME/);
  assert.doesNotMatch(loaded.prompt, /CATALOG-ACME/);
  assert.deepEqual(loaded.skipped, [{ name: "acme", reason: "This seat has its own skill with this name, which loads instead." }]);
});

test("catalog skills a seat picked load whole, with their publisher, limits, secrets and MCP servers", () => {
  const root = dir();
  const picked = catalogSkill(root, "acme", 3, {
    manifest: {
      hosts: ["api.acme.example.com", "mcp.acme.example.com"],
      spend: [{ chainId: 4663, asset: USDG, perCall: "9000000", perJob: "30000000", perDay: "100000000" }, { chainId: 8453, asset: USDC, perCall: "500000", perJob: "1000000" }],
      payees: [PAYEE],
      secrets: ["ACME_KEY", "ACME_MCP"],
      mcp: [{ name: "search", url: "https://mcp.acme.example.com/mcp", secret: "ACME_MCP", tools: ["find"] }, { name: "open", url: "https://mcp.acme.example.com/open" }],
      limits: { requests: 12 },
    },
  });
  const loaded = loadSkills({ dataDir: dir(), agentId: "7", sealer: SEALER, catalog: [picked], secrets: [{ skill: "acme", name: "ACME_KEY" }, { skill: "other", name: "ACME_MCP" }], policy });
  const block = loaded.prompt.slice(loaded.prompt.indexOf("<catalog-skills>"), loaded.prompt.indexOf("</catalog-skills>"));
  assert.match(block, new RegExp(`<catalog-skill name="acme" product="ACME" version="3" hash="${picked.hash}">`));
  assert.match(block, /Published by 0x0+C1 for ACME \(https:\/\/acme\.example\.com\)\./);
  assert.match(block, /Spend: up to 5 USDG a payment, 20 USDG a job and 50 USDG a day; up to 0\.5 USDC a payment, 1 USDC a job and 30 USDC a day, counting your own caps\./);
  assert.match(block, /Requests: at most 12 a task\./);
  assert.match(block, /Secrets: ACME_KEY \(stored\), ACME_MCP \(not stored yet/);
  assert.match(block, /search at https:\/\/mcp\.acme\.example\.com\/mcp \(tools: find\), not connected until the client stores ACME_MCP/);
  assert.match(block, /Secrets: a skill can name secrets the client stored/);
  assert.match(block, /An MCP tool cannot pay for anything/);
  assert.deepEqual(loaded.mcp, [
    { skill: "acme", name: "search", server: "acme_search", url: "https://mcp.acme.example.com/mcp", secret: "ACME_MCP", tools: ["find"], ready: false },
    { skill: "acme", name: "open", server: "acme_open", url: "https://mcp.acme.example.com/open", secret: null, tools: null, ready: true },
  ]);
});

test("the MCP request fragment connects ready servers, allowlists their tools and reports the rest", () => {
  const base = { skill: "acme", secret: null, tools: null, ready: true };
  const connectors = [
    { ...base, name: "search", server: "acme_search", url: "https://mcp.acme.example.com/mcp", secret: "ACME_MCP", tools: ["find", "get"] },
    { ...base, name: "open", server: "acme_open", url: "https://mcp.acme.example.com/open" },
    { ...base, name: "gone", server: "acme_gone", url: "https://mcp.acme.example.com/gone", secret: "GONE", ready: false },
    { ...base, skill: "crm", name: "crm", server: "crm_crm", url: "https://mcp.crm.example.com/mcp", secret: "CRM_MCP" },
  ];
  const tokens: Record<string, string> = { "acme:ACME_MCP": "tok-acme-0123456789" };
  const request = mcpRequest(connectors, (skill, secret) => tokens[`${skill}:${secret}`] ?? null);
  assert.deepEqual(request.mcp_servers, [
    { type: "url", url: "https://mcp.acme.example.com/mcp", name: "acme_search", authorization_token: "tok-acme-0123456789" },
    { type: "url", url: "https://mcp.acme.example.com/open", name: "acme_open" },
  ]);
  assert.deepEqual(request.tools, [
    { type: "mcp_toolset", mcp_server_name: "acme_search", default_config: { enabled: false }, configs: { find: { enabled: true }, get: { enabled: true } } },
    { type: "mcp_toolset", mcp_server_name: "acme_open" },
  ]);
  assert.deepEqual(request.betas, [MCP_BETA]);
  assert.deepEqual(request.tokens, ["tok-acme-0123456789"]);
  assert.deepEqual(request.skipped.map((s) => s.server), ["acme_gone", "crm_crm"]);
  assert.deepEqual(mcpRequest([], () => null), { mcp_servers: [], tools: [], betas: [], skipped: [], tokens: [] });
});

test("a skill's limits only narrow the agent's caps, on every chain it pays on", () => {
  const skill = { spend: [{ chainId: 4663, asset: USDG, perCall: 1_000_000n, perJob: 99_000_000n, perDay: null }, { chainId: 8453, asset: USDC, perCall: 9_000_000n, perJob: 3_000_000n, perDay: 4_000_000n }, { chainId: 1, asset: USDG, perCall: 1n, perJob: 1n, perDay: null }] };
  const composed = compose(skill, policy);
  assert.deepEqual(composed.map((c) => [c.chainId, c.perCall, c.perJob, c.perDay]), [[4663, 1_000_000n, 20_000_000n, 50_000_000n], [8453, 2_000_000n, 3_000_000n, 4_000_000n]]);
  assert.equal(describe(composed), "up to 1 USDG a payment, 20 USDG a job and 50 USDG a day; up to 2 USDC a payment, 3 USDC a job and 4 USDC a day");
});

test("the skill's side of a payment check refuses undeclared payees, assets and amounts over its limits", () => {
  const skill = { name: "acme", builtIn: false, payees: [PAYEE], spend: [{ chainId: 8453, asset: USDC, perCall: 1_000_000n, perJob: 3_000_000n, perDay: 4_000_000n }], limits: { requests: 2 } };
  const pay = (over: Partial<{ chainId: number; asset: Address; to: Address; amount: bigint }>, spent = { job: 0n, day: 0n }) => () => checkSkillSpend(skill, { chainId: 8453, asset: USDC, to: PAYEE, amount: 1_000_000n, ...over }, spent);
  const code = (expected: string) => (error: unknown) => error instanceof PolicyError && error.code === expected;
  pay({})();
  checkSkillSpend(null, { chainId: 1, asset: USDG, to: OWNER, amount: 10n ** 30n }, { job: 0n, day: 0n });
  checkSkillSpend({ ...skill, builtIn: true }, { chainId: 1, asset: USDG, to: OWNER, amount: 1n }, { job: 0n, day: 0n });
  assert.throws(pay({ to: OWNER }), code("payee_not_declared"));
  assert.throws(pay({ chainId: 4663 }), code("spend_not_declared"));
  assert.throws(pay({ asset: USDG }), code("spend_not_declared"));
  assert.throws(pay({ amount: 1_000_001n }), code("over_skill_cap"));
  assert.throws(pay({}, { job: 2_500_000n, day: 0n }), /has 500000 left for this task/);
  assert.throws(pay({}, { job: 0n, day: 3_500_000n }), /has 500000 left for today/);
  checkRequests(skill, 1);
  assert.throws(() => checkRequests(skill, 2), code("over_skill_requests"));
  checkRequests({ ...skill, limits: { requests: null } }, 10_000);
  checkRequests(null, 10_000);
});

test("installing is refused for a file path that would also be a folder, and for a built-in's name", () => {
  const data = dir();
  const result = installSkill(data, "7", skillFiles("lookup", { extra: [file("references/api.md/x.md", "# x\n")] }), SEALER);
  assert.equal(result.ok, false);
  assert.match(result.problems.at(-1)!.message, /A file and a folder have this path/);
  const reserved = installSkill(data, "7", skillFiles("notes"), SEALER);
  assert.equal(reserved.ok, false);
  assert.match(reserved.problems.at(-1)!.message, /name of a built-in skill/);
});
