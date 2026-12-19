import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSkill, jsonLine, MAX_FILE, MAX_FILES, MAX_TOTAL, stripComments, topKeys, type Entry } from "../src/skills/check.ts";
import { parseManifest, SCHEMA } from "../src/skills/manifest.ts";
import { frontMatter, YamlError } from "../src/skills/yaml.ts";

const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAYEE = "0x00000000000000000000000000000000000000B1";

const fields = (yaml: string) => frontMatter(`---\n${yaml}\n---\n\n# Body\n`)!.fields;
const yamlError = (yaml: string, message: RegExp, line?: number) =>
  assert.throws(
    () => fields(yaml),
    (error: unknown) => error instanceof YamlError && message.test(error.message) && (line === undefined || error.line === line),
    `expected ${message} for ${JSON.stringify(yaml)}`,
  );

const file = (path: string, content: string): Entry => ({ path, kind: "file", executable: false, bytes: Buffer.from(content) });
const manifest = (over: Record<string, unknown> = {}) => JSON.stringify({ schema: 2, name: "lookup", version: "1.0.0", hosts: ["api.example.com"], spend: [], payees: [], ...over });
const skill = (front: string, body = "# Lookup\n\nSteps.\n", extra: Entry[] = [], man = manifest()) => checkSkill([file("SKILL.md", `---\n${front}\n---\n\n${body}`), file("shipped.json", man), ...extra]);
const problems = (result: ReturnType<typeof checkSkill>) => result.problems.map((p) => p.message).join("\n");
const warnings = (result: ReturnType<typeof checkSkill>) => result.warnings.map((p) => p.message).join("\n");

test("plain values fold over several lines, and blank lines become line breaks", () => {
  assert.deepEqual(fields("name: lookup\ndescription: Looks prices up\n  for the brief,\n\n  then cites them."), { name: "lookup", description: "Looks prices up for the brief,\nthen cites them." });
  assert.deepEqual(fields("a: 1.0\nb: true\nc: https://x.example.com/a#b # a comment"), { a: "1.0", b: "true", c: "https://x.example.com/a#b" });
  assert.deepEqual(fields("a:\nb: x"), { a: null, b: "x" });
});

test("quoted values unescape and fold", () => {
  assert.deepEqual(fields(`a: "caf\\u00e9 \\"quoted\\" \\\\ \\t tab"\nb: 'it''s'\nc: "one\n  two\n\n  three"\nd: 'multi\n  line'\ne: "joined\\\n  here" # comment`), {
    a: 'café "quoted" \\ \t tab',
    b: "it's",
    c: "one two\nthree",
    d: "multi line",
    e: "joinedhere",
  });
  assert.deepEqual(fields(`a: "  spaces kept  "`), { a: "  spaces kept  " });
  assert.deepEqual(fields(`"quoted key": v`), { "quoted key": "v" });
});

test("block scalars keep or fold lines, with each chomping and an explicit indent", () => {
  const f = fields("lit: |\n  one\n    two\n\n  three\nfold: >\n  a\n  b\n\n  c\n    d\n  e\nstrip: |-\n  x\n\nkeep: |+\n  y\n\n\nind: |2\n    four\nlast: z");
  assert.equal(f.lit, "one\n  two\n\nthree\n");
  assert.equal(f.fold, "a b\nc\n  d\ne\n");
  assert.equal(f.strip, "x");
  assert.equal(f.keep, "y\n\n\n");
  assert.equal(f.ind, "  four\n");
  assert.equal(f.last, "z");
  assert.deepEqual(fields("empty: |\nnext: 1"), { empty: "", next: "1" });
  yamlError("a: |x\n  y", /not a block header/);
  yamlError("a: |\n    deep\n  shallow", /indented less than the first line/);
});

test("lists come as block or flow sequences, and maps as nested or flow mappings", () => {
  assert.deepEqual(fields("allowed-tools:\n  - Read\n  - 'Bash(git:*)'\n  - \"Grep\""), { "allowed-tools": ["Read", "Bash(git:*)", "Grep"] });
  assert.deepEqual(fields("tools:\n- a\n- b\nname: x"), { tools: ["a", "b"], name: "x" });
  assert.deepEqual(fields("tools: [Read, \"a, b\", 'c''d',]\nempty: []"), { tools: ["Read", "a, b", "c'd"], empty: [] });
  assert.deepEqual(fields("tools: [Read,\n  Grep]"), { tools: ["Read", "Grep"] });
  assert.deepEqual(fields("metadata:\n  author: example-org\n  version: \"1.0\"\n  # a comment\n  url: https://example.com"), { metadata: { author: "example-org", version: "1.0", url: "https://example.com" } });
  assert.deepEqual(fields("metadata: {author: me, version: '2'}"), { metadata: { author: "me", version: "2" } });
});

test("SKILL.md may open with a byte order mark and use CRLF line ends", () => {
  const parsed = frontMatter("\uFEFF---\r\nname: lookup\r\ndescription: Looks up.\r\n---\r\n# Lookup\r\n");
  assert.deepEqual(parsed?.fields, { name: "lookup", description: "Looks up." });
  assert.equal(parsed?.body, "# Lookup\n");
  assert.equal(frontMatter("# No front matter\n"), null);
  assert.deepEqual(frontMatter("---\nname: x\ndescription: y\n---")?.fields, { name: "x", description: "y" });
});

test("YAML that could expand, hide or mislead is refused with its line in SKILL.md", () => {
  yamlError("name: &a x\nother: *a", /Anchors/, 2);
  yamlError("name: x\nother: *a", /Aliases/, 3);
  yamlError("name: !!str x", /Tags/);
  yamlError("? complex\n: key", /Complex keys/);
  yamlError("%YAML 1.2", /Directives/);
  yamlError("name: x\nname: y", /name appears twice/, 3);
  yamlError("name: x\n\tdescription: y", /spaces, not tabs/);
  yamlError("description: Use when: the user asks", /contains ": "/);
  yamlError("description: one\n  two: three", /looks like a new field/);
  yamlError("description: one\n  # comment", /comment inside description/);
  yamlError('description: "never closed', /no closing "/);
  yamlError("a:\n  b:\n    c:\n      d:\n        e: deep", /nests at most/);
  yamlError("__proto__: x", /cannot be a field name/);
  yamlError("name: x\n...\nmore: y", /one document/);
  yamlError("- a\n- b", /not a list/);
  yamlError("tools: - a", /next line/);
  yamlError("tools: [a, b", /: The list has no closing \]\.$/);
  yamlError("metadata: {author: me", /: The mapping has no closing }\.$/);
  yamlError("metadata: {tags: [a]}", /: Lists and mappings inside a mapping are not read\.$/);
  yamlError("metadata: {a: 1,, b: 2}", /: The mapping has an empty entry between two commas\.$/);
  yamlError("tools:\n  - a: b", /plain values/);
  yamlError("name: @x", /cannot start with @/);
  yamlError("  name: x", /left edge/);
  yamlError("name: x\n   stray: y", /belongs to nothing|looks like a new field/);
  assert.throws(() => frontMatter("---\nname: x\n"), /no closing ---/);
  assert.throws(() => frontMatter(`---\ndescription: ${"a".repeat(17 * 1024)}\n---\n`), /at most 16 KB/);
});

test("the front matter follows the Agent Skills rules for name and description", () => {
  for (const name of ["Look-Up", "-lookup", "lookup-", "look--up", "look_up", "a".repeat(65), "claude-helper", "anthropic"]) {
    const result = skill(`name: ${name}\ndescription: Looks prices up.`, undefined, [], manifest({ name }));
    assert.equal(result.ok, false, name);
  }
  assert.match(problems(skill("name: look--up\ndescription: Looks up.", undefined, [], manifest({ name: "look--up" }))), /single hyphens/);
  assert.match(problems(skill("name: claude-helper\ndescription: Helps.", undefined, [], manifest({ name: "claude-helper" }))), /cannot contain the word claude/);
  assert.match(problems(skill("name: lookup\ndescription: Use <b>bold</b> prices.")), /cannot contain tags/);
  assert.match(problems(skill(`name: lookup\ndescription: ${"a".repeat(1025)}`)), /at most 1024 characters. This one is 1025/);
  assert.match(problems(skill("name: lookup\ndescription: \"\"")), /description is missing or empty/);
  assert.match(problems(skill("name: lookup")), /description is missing/);
  assert.match(problems(skill("license: MIT")), /name and description are missing or empty/);
  assert.match(problems(skill("name: lookup\ndescription: Looks up.", "")), /no instructions after the front matter/);
  assert.equal(skill("name: lookup\ndescription: Looks up.").name, "lookup");
  assert.equal(skill("name: lookup\ndescription: [a list]").name, "lookup");
});

test("optional fields are read, checked, and kept", () => {
  const result = skill("name: lookup\ndescription: Looks up.\nlicense: Apache-2.0\ncompatibility: Calls api.example.com only.\nmetadata:\n  author: example-org\n  version: \"1.0\"\nallowed-tools: http_request notes_write");
  assert.equal(result.ok, true, problems(result));
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.skill, { name: "lookup", description: "Looks up.", license: "Apache-2.0", compatibility: "Calls api.example.com only.", metadata: { author: "example-org", version: "1.0" }, allowedTools: ["http_request", "notes_write"] });

  assert.deepEqual(skill("name: lookup\ndescription: Looks up.\nallowed-tools: [http_request, deliver]").skill?.allowedTools, ["http_request", "deliver"]);
  assert.match(warnings(skill("name: lookup\ndescription: Looks up.\nallowed-tools: Bash(git:*) Read http_request")), /allowed-tools names Bash\(git:\*\), Read, which Shipped Agents does not have/);
  assert.match(warnings(skill("name: lookup\ndescription: Looks up.\nmodel: opus\nargument-hint: x")), /ignores the front matter field model/);
  assert.match(problems(skill(`name: lookup\ndescription: Looks up.\ncompatibility: ${"a".repeat(501)}`)), /compatibility is 1 to 500 characters/);
  assert.match(problems(skill("name: lookup\ndescription: Looks up.\nmetadata:\n  tags: [a, b]")), /metadata tags is text/);
  assert.match(problems(skill("name: lookup\ndescription: Looks up.\nmetadata: just text")), /metadata is a set of key: value lines/);
  assert.match(problems(skill("name: lookup\ndescription: Looks up.\nlicense: [MIT]")), /license is one line of text/);
});

test("the checker warns about long bodies, broken links and a folder that does not match", () => {
  const long = skill("name: lookup\ndescription: Looks up.", `# Lookup\n\n${"Step.\n".repeat(501)}`);
  assert.equal(long.ok, true);
  assert.match(warnings(long), /SKILL.md is 503 lines. Keep it under 500/);
  assert.match(warnings(skill("name: lookup\ndescription: Looks up.", `# Lookup\n\n${"word ".repeat(4500)}\n`)), /about \d+ tokens/);

  const links = skill("name: lookup\ndescription: Looks up.", "# Lookup\n\nSee [the API](references/api.md), [gone](references/gone.md#part), [up](../secret.md), [site](https://api.example.com/x), [top](#lookup) and [folder](references).\n", [file("references/api.md", "# API\n\n[back](../SKILL.md) [missing](more.md)\n")]);
  assert.equal(links.ok, true, problems(links));
  assert.deepEqual(links.warnings.map((w) => `${w.path}: ${w.message}`), [
    "SKILL.md: Links to references/gone.md, which is not in the skill.",
    "SKILL.md: Links to ../secret.md, which is outside the skill. The agent cannot read it.",
    "references/api.md: Links to more.md, which is not in the skill.",
  ]);

  assert.match(warnings(checkSkill([file("SKILL.md", "---\nname: lookup\ndescription: Looks up.\n---\n\n# Lookup\n"), file("shipped.json", manifest())], { folder: "prices" })), /folder is named prices, and the skill is named lookup/);
  assert.deepEqual(checkSkill([file("SKILL.md", "---\nname: lookup\ndescription: Looks up.\n---\n\n# Lookup\n"), file("shipped.json", manifest())], { folder: "lookup" }).warnings, []);
});

test("a link whose percent-escapes do not decode is a problem the checker reports, with the fix", () => {
  const garbled = skill("name: lookup\ndescription: Looks up.", "# Lookup\n\nSee [the notes](notes%E0%A4.md).\n", [file("notes.md", "# Notes\n")]);
  assert.equal(garbled.ok, false);
  assert.deepEqual(garbled.problems.map((p) => `${p.path}: ${p.message}`), ["SKILL.md: Links to notes%E0%A4.md, whose percent-escapes do not decode. Write the path as it is, or escape it correctly."]);
});

test("a YAML error in SKILL.md is a problem that names the line, and the skill keeps its name", () => {
  const result = skill("name: lookup\ndescription: Use when: asked");
  assert.equal(result.ok, false);
  assert.equal(result.problems[0]!.path, "SKILL.md");
  assert.match(result.problems[0]!.message, /^Line 3: description contains ": "/);
});

const parse = (over: Record<string, unknown> = {}) => parseManifest({ schema: 2, name: "lookup", version: "1.0.0", hosts: ["api.example.com"], spend: [], payees: [], ...over });
const refusedManifest = (over: Record<string, unknown>, message: RegExp) => {
  const result = parse(over);
  assert.equal(result.manifest, null, JSON.stringify(over));
  assert.ok(result.problems.some((p) => message.test(p)), `${JSON.stringify(result.problems)} should match ${message}`);
};

test("a manifest without a schema is read as the first format and migrated, and a field or schema it cannot read is named", () => {
  const raw = { name: "lookup", version: "1.0.0", hosts: ["API.Example.com"], spend: [{ chainId: 4663, asset: USDG.toLowerCase(), perCall: "1", perJob: "5" }], payees: [PAYEE], publisher: PAYEE.toLowerCase() };
  const result = parseManifest(raw);
  assert.equal(result.migratedFrom, 1);
  assert.match(result.warnings[0]!, /read as the first format/);
  assert.deepEqual(result.manifest, { schema: SCHEMA, name: "lookup", version: "1.0.0", hosts: ["api.example.com"], spend: [{ chainId: 4663, asset: USDG, perCall: "1", perJob: "5", perDay: null }], payees: [PAYEE], publisher: PAYEE, secrets: [], mcp: [], limits: { requests: null } });
  assert.equal(parseManifest({ ...raw, schema: 1 }).migratedFrom, 1);

  const v1 = parseManifest({ name: "lookup", version: "1", hosts: [], spend: [], payees: [], secrets: ["KEY_ONE"] });
  assert.match(v1.problems.join("\n"), /secrets needs "schema": 2/);
  assert.match(parseManifest({ ...raw, schema: 3 }).problems[0]!, /schema 3, which this version of Shipped Agents does not read yet/);
  assert.match(parseManifest({ ...raw, schema: "2" }).problems[0]!, /schema is "2"/);
});

test("manifest refusals say what to write instead", () => {
  refusedManifest({ tools: ["shell"] }, /tools is not a manifest field. Remove it, or check the spelling/);
  refusedManifest({ name: undefined }, /name is missing/);
  refusedManifest({ version: "v1" }, /not a version/);
  refusedManifest({ hosts: "api.example.com" }, /hosts is a list in square brackets/);
  refusedManifest({ hosts: ["*.example.com"] }, /wildcard/);
  refusedManifest({ hosts: ["https://api.example.com"] }, /without https:\/\/ or a path/);
  refusedManifest({ hosts: ["10.0.0.1"] }, /not a host name/);
  refusedManifest({ hosts: ["api.example.com", "API.example.com"] }, /listed twice/);
  refusedManifest({ payees: [PAYEE], spend: [{ chainId: 4663, asset: USDG, perCall: "1.5", perJob: "5" }] }, /1 USDG is "1000000"/);
  refusedManifest({ payees: [PAYEE], spend: [{ chainId: 4663, asset: USDG, perCall: "0", perJob: "5" }] }, /perCall is zero/);
  refusedManifest({ payees: [PAYEE], spend: [{ chainId: 4663, asset: USDG, perCall: "6", perJob: "5" }] }, /perCall is more than perJob/);
  refusedManifest({ payees: [PAYEE], spend: [{ chainId: 4663, asset: USDG, perCall: "6", perJob: "50", perDay: "5" }] }, /perCall is more than perDay/);
  refusedManifest({ payees: [PAYEE], spend: [{ chainId: 4663, asset: USDG, perCall: "1", perJob: "5", fee: "1" }] }, /fee is not a spend field/);
  refusedManifest({ payees: [PAYEE], spend: [1, 2].map(() => ({ chainId: 4663, asset: USDG, perCall: "1", perJob: "5" })) }, /listed twice/);
  refusedManifest({ payees: ["0x0000000000000000000000000000000000000000"] }, /zero address/);
  refusedManifest({ payees: [PAYEE, PAYEE.toLowerCase()] }, /listed twice/);
  refusedManifest({ spend: [{ chainId: 4663, asset: USDG, perCall: "1", perJob: "5" }] }, /has to name its payees/);
  refusedManifest({ secrets: ["api-key"] }, /capital letters, digits and underscores/);
  refusedManifest({ hosts: [], secrets: ["API_KEY"] }, /names secrets but no hosts/);
  refusedManifest({ limits: { requests: 0 } }, /whole number from 1 to 10000/);
  refusedManifest({ limits: { calls: 3 } }, /calls is not a limit/);
});

test("spend is keyed by chain and asset, so a skill can pay on more than one chain", () => {
  const result = parse({ payees: [PAYEE], spend: [{ chainId: 4663, asset: USDG, perCall: "1000000", perJob: "5000000" }, { chainId: 8453, asset: BASE_USDC, perCall: "1000000", perJob: "5000000", perDay: "9000000" }] });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.manifest?.spend.map((s) => [s.chainId, s.asset, s.perDay]), [[4663, USDG, null], [8453, BASE_USDC, "9000000"]]);
});

test("MCP servers are validated strictly against the declared hosts and secrets", () => {
  const ok = parse({ hosts: ["mcp.example.com"], secrets: ["MCP_TOKEN"], mcp: [{ name: "search", url: "https://mcp.example.com/mcp", secret: "MCP_TOKEN", tools: ["find", "get_item"] }, { name: "open", url: "https://mcp.example.com/open" }] });
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.manifest?.mcp, [
    { name: "search", url: "https://mcp.example.com/mcp", secret: "MCP_TOKEN", tools: ["find", "get_item"] },
    { name: "open", url: "https://mcp.example.com/open", secret: null, tools: null },
  ]);
  const server = (over: Record<string, unknown>) => ({ hosts: ["mcp.example.com"], secrets: ["MCP_TOKEN"], mcp: [{ name: "search", url: "https://mcp.example.com/mcp", ...over }] });
  refusedManifest(server({ url: "http://mcp.example.com/mcp" }), /https only/);
  refusedManifest(server({ url: "https://other.example.com/mcp" }), /other.example.com is not in hosts/);
  refusedManifest(server({ url: "https://user:pass@mcp.example.com/mcp" }), /user name or password/);
  refusedManifest(server({ url: "https://mcp.example.com/mcp?key=abc" }), /query or a fragment/);
  refusedManifest(server({ url: "https://mcp.example.com:8443/mcp" }), /port 8443/);
  refusedManifest(server({ url: "https://localhost/mcp" }), /not a public host name/);
  refusedManifest(server({ url: "not a url" }), /not a URL/);
  refusedManifest(server({ secret: "OTHER_TOKEN" }), /List it under secrets too/);
  refusedManifest(server({ tools: [] }), /Leave it out to allow every tool/);
  refusedManifest(server({ tools: ["pay_transfer"] }), /name of a built-in tool/);
  // The workroom's tool, though no hire with a workroom has connectors.
  refusedManifest(server({ tools: ["shell"] }), /shell is the name of a built-in tool/);
  refusedManifest(server({ tools: ["sign_pinned_message"] }), /sign_pinned_message is the name of a built-in tool/);
  refusedManifest(server({ tools: ["a b"] }), /not a tool name/);
  refusedManifest(server({ name: "Search_1" }), /lowercase letters/);
  refusedManifest(server({ transport: "sse" }), /transport is not an MCP field/);
  refusedManifest({ hosts: ["mcp.example.com"], mcp: [{ name: "a", url: "https://mcp.example.com/a" }, { name: "a", url: "https://mcp.example.com/b" }] }, /used twice/);
  refusedManifest({ hosts: ["mcp.example.com"], mcp: Array.from({ length: 6 }, (_, i) => ({ name: `s${i}`, url: `https://mcp.example.com/${i}` })) }, /the most is 5/);
});

test("shipped.json may carry comments, and slashes inside strings are kept", () => {
  const text = `{\n  // the format\n  "schema": 2, /* inline */ "name": "lookup",\n  "version": "1.0.0",\n  "hosts": ["api.example.com"],\n  "spend": [], "payees": [],\n  "mcp": [], "secrets": [], "limits": {}\n}`;
  assert.deepEqual(JSON.parse(stripComments(text)).name, "lookup");
  assert.equal(JSON.parse(stripComments(`{"url": "https://a.example.com/x // y", "q": "a\\"//b"}`)).url, "https://a.example.com/x // y");
  assert.equal(JSON.parse(stripComments(`{"q": "a\\"//b"}`)).q, 'a"//b');
  const result = checkSkill([file("SKILL.md", "---\nname: lookup\ndescription: Looks up.\n---\n\n# Lookup\n"), file("shipped.json", text)]);
  assert.equal(result.ok, true, problems(result));
  assert.match(problems(checkSkill([file("SKILL.md", "---\nname: lookup\ndescription: Looks up.\n---\n\n# Lookup\n"), file("shipped.json", "{ name: lookup }")])), /not valid JSON/);
});

test("a skill that uses a secret its manifest does not list gets a warning", () => {
  const result = skill("name: lookup\ndescription: Looks up.", "# Lookup\n\nSend `authorization: Bearer {{secret:API_KEY}}` and {{secret:OTHER}}.\n", [], manifest({ secrets: ["API_KEY"] }));
  assert.equal(result.ok, true, problems(result));
  assert.deepEqual(result.warnings.map((w) => w.message), ["Uses the secret OTHER, which the manifest does not list under secrets. It will be refused."]);
});

test("findings name their rule, and their line where the checker knows it", async () => {
  const pretty = `{\n  "schema": 2,\n  "name": "lookup",\n  "version": "1.0.0",\n  "hosts": ["https://api.example.com"],\n  "spend": [],\n  "payees": []\n}\n`;
  const result = skill("name: lookup\ndescription: Looks prices up.\nmood: calm", "# Lookup\n\nCall https://other.example.com, then read [notes](notes.md).\n", [], pretty);
  const by = (rule: string) => [...result.problems, ...result.warnings].find((f) => f.rule === rule);
  assert.deepEqual([by("manifest-host")?.path, by("manifest-host")?.line], ["shipped.json", 5], "a manifest field's line");
  assert.deepEqual([by("front-matter-ignored")?.path, by("front-matter-ignored")?.line], ["SKILL.md", 4], "a front matter field's line");
  assert.equal(by("link-missing")?.line, 9, "a link's line");
  const broken = checkSkill([file("SKILL.md", "---\nname: lookup\ndescription: Looks.\n---\n\n# Lookup\n"), file("shipped.json", `{\n  "schema": 2,\n  "name": "lookup"\n  "hosts": []\n}\n`)]);
  assert.deepEqual([broken.problems[0]!.rule, broken.problems[0]!.line], ["manifest-json", 4], "a JSON parse position, where the engine names one");
  const yaml = checkSkill([file("SKILL.md", "---\nname: lookup\n\tdescription: x\n---\n\n# L\n"), file("shipped.json", manifest())]);
  assert.deepEqual([yaml.problems[0]!.rule, yaml.problems[0]!.line], ["front-matter-yaml", 3], "a YAML parse position");
  const missing = checkSkill([file("SKILL.md", "---\nname: lookup\ndescription: Looks.\n---\n\n# Lookup\n")]);
  assert.deepEqual(missing.problems.map((p) => [p.rule, p.line]), [["manifest-missing", undefined]], "a finding with no line has none");
});

test("every finding carries a rule code, and every code is unique, kebab-case and listed in the skills reference", async () => {
  const { RULES } = await import("../src/skills/rules.ts");
  const { readFileSync } = await import("node:fs");
  const docs = readFileSync("docs/skills.md", "utf8");
  for (const code of Object.keys(RULES)) {
    assert.match(code, /^[a-z0-9]+(-[a-z0-9]+)*$/, code);
    assert.match(docs, new RegExp(`\\| \`${code}\` \\|`), `${code} is in docs/skills.md`);
  }
  const results = [
    skill("name: Lookup\ndescription: <b>x</b>\nlicense: 3\nmetadata: x\nallowed-tools: nope\nmood: calm", "", [file(".hidden", "x"), file("run.sh", "#!/bin/sh\n"), file("refs/a.md", "[x](../out.md) [y](missing.md) https://other.example.com {{secret:NOPE}}")], manifest({ name: "other", hosts: ["*.example.com"], extra: 1 })),
    checkSkill([file("SKILL.md", "no front matter")]),
  ];
  for (const r of results) for (const f of [...r.problems, ...r.warnings]) assert.ok(f.rule && f.rule in RULES, `${f.path}: ${f.message} has a rule (${f.rule})`);
});

test("a line never comes from text the engine quotes back, a key's line is its top-level one, and a repeat is found at its first mention", () => {
  const quoted = checkSkill([file("SKILL.md", "---\nname: lookup\ndescription: Looks.\n---\n\n# Lookup\n"), file("shipped.json", '{"line 77": tru}')]);
  assert.equal(quoted.problems[0]!.rule, "manifest-json");
  assert.equal(quoted.problems[0]!.line, undefined, "the engine quoted the file, so no line is claimed");
  assert.equal(jsonLine("{\n\n x", new Error('Unexpected token \'x\', "line 9" is not valid JSON')), null);
  assert.equal(jsonLine("{\n\n x", new Error("Expected property name or '}' in JSON at position 4")), 3, "a bare position is counted in the text");

  const nested = `{\n  "mcp": [{ "name": "tools", "url": "https://api.example.com/mcp" }],\n  "schema": 2,\n  "version": "1.0.0",\n  "hosts": ["api.example.com"],\n  "note": "a \\"name\\": here",\n  "name": "Not A Name"\n}\n`;
  assert.deepEqual([...topKeys(nested)], [["mcp", 2], ["schema", 3], ["version", 4], ["hosts", 5], ["note", 6], ["name", 7]]);
  const named = skill("name: lookup\ndescription: Looks.", undefined, [], nested);
  assert.equal(named.problems.find((p) => p.rule === "manifest-name")?.line, 7, "the top-level name, not the server's");

  const repeated = skill("name: lookup\ndescription: Looks.", `# Lookup\n\n${Array.from({ length: 5 }, () => "See https://other.example.com.").join("\n")}\n[a](gone.md) and [b](gone.md)\n`);
  assert.deepEqual(repeated.warnings.filter((w) => w.rule === "host-undeclared").map((w) => w.line), [8], "said once, at its first line");
  assert.deepEqual(repeated.warnings.filter((w) => w.rule === "link-missing").map((w) => w.line), [13]);
});

test("a path longer than a desk takes is refused in the check, before anything is paid", () => {
  const long = `${"deep/".repeat(110)}notes.md`;
  const result = skill("name: lookup\ndescription: Looks.", undefined, [file(long, "notes\n")]);
  assert.deepEqual(result.problems.map((p) => [p.rule, p.path]), [["path-too-long", long]]);
  assert.match(result.problems[0]!.message, /^The path is 558 characters, and a desk takes at most 512\. Use shorter folder and file names\.$/);
  assert.equal(skill("name: lookup\ndescription: Looks.", undefined, [file(`${"deep/".repeat(100)}notes.md`, "notes\n")]).ok, true, "508 characters pass");
});

/**
 * A skill at every size limit at once, made of what costs the checker most: 200 files and close to 2 MB, a file of
 * nothing but links, one of links that all miss, one of distinct host mentions, one of the same host, one of secrets,
 * and a manifest whose every field is wrong, spread over thousands of lines.
 */
function worst(scale: number): Entry[] {
  const size = Math.floor(MAX_FILE * scale) - 64;
  const fill = (line: (i: number) => string) => {
    const lines: string[] = [];
    for (let i = 0, n = 0; n + 40 < size; i++) n += lines[lines.push(line(i)) - 1]!.length;
    return lines.join("");
  };
  const big = [
    file("shipped.json", `{"name":"worst","version":"1.0.0","hosts":["api.example.com"]${"\n".repeat(Math.floor(size / 4))},"payees":[${Array(Math.floor((size * 3) / 8) - 64).fill("1").join(",")}]}`),
    file("links.md", fill(() => "[a](a.md)\n")),
    file("missing.md", fill((i) => `[m](m${i}.md)\n`)),
    file("hosts.md", fill((i) => `https://h${i}.co\n`)),
    file("same.md", fill(() => "https://e.co\n")),
    file("secrets.md", fill((i) => `{{secret:S${i}}}\n`)),
    file("mixed.md", fill((i) => `[x](x${i}.md) https://e${i}.co {{secret:T${i}}}\n`)),
  ];
  const small = Array.from({ length: MAX_FILES - big.length - 2 }, (_, i) => file(`refs/${i}.md`, `[x](../a.md) https://r${i}.co\n`));
  return [file("SKILL.md", "---\nname: worst\ndescription: The worst case.\n---\n\nRead [a](a.md).\n"), file("a.md", "a\n"), ...big, ...small];
}

test("a skill at every size limit is checked in under a second, and twice the input takes about twice the time", () => {
  const full = worst(1);
  const bytes = full.reduce((n, e) => n + e.bytes!.length, 0);
  assert.equal(full.length, MAX_FILES);
  assert.ok(bytes > MAX_TOTAL * 0.85 && bytes <= MAX_TOTAL, `${bytes} bytes`);
  const time = (entries: Entry[]) => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const started = performance.now();
      checkSkill(entries);
      best = Math.min(best, performance.now() - started);
    }
    return best;
  };
  const half = time(worst(0.5));
  const whole = time(full);
  assert.ok(whole < 1_000, `${Math.round(whole)} ms for ${bytes} bytes`);
  assert.ok(whole < 3 * Math.max(half, 10), `${Math.round(half)} ms for half, ${Math.round(whole)} ms for all`);
  const result = checkSkill(full);
  assert.equal(result.ok, false);
  assert.ok(result.warnings.length > 10_000, "every finding is still found");
});
