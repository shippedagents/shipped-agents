import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { getAddress, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { hashJson } from "@shippedcalls/sdk";
import { openCatalog, submitHash, type ProductInput } from "../src/catalog.ts";
import { sealer } from "../src/seal.ts";
import { vault } from "../src/secrets.ts";
import { checkSkill, toBundle, type Entry } from "../src/skills/check.ts";
import { EMPTY_SKILLS, parseSkillExport, skillsBrokenAt } from "../src/skills/chain.ts";
import { skillRead } from "../src/skills/read.ts";
import { mountSeatSkills, SeatSkillError, seatSkills, skillRecord } from "../src/skills/seat.ts";
import { catalogMessage, seatMessage } from "../src/skills/signed.ts";
import { spellings } from "./spellings.ts";

const P2 = getAddress("0x2222222222222222222222222222222222222222");
const SEALER = sealer(randomBytes(32));

const made: string[] = [];
const dir = () => {
  const path = mkdtempSync(join(tmpdir(), "sa-seat-"));
  made.push(path);
  return path;
};
after(() => {
  for (const path of made) rmSync(path, { recursive: true, force: true });
});

let clock = 1_800_000_000;
const now = () => clock;
const file = (path: string, content: string): Entry => ({ path, kind: "file", executable: false, bytes: Buffer.from(content) });
const entries = (id: string, { body = `Use ${id}.`, version = "1.0.0", payees = [] as Address[], manifest = {} as Record<string, unknown> } = {}) => [
  file("SKILL.md", `---\nname: ${id}\ndescription: Works with ${id} for the brief.\n---\n\n# ${id}\n\n${body}\n`),
  file("shipped.json", JSON.stringify({ schema: 2, name: id, version, hosts: [`${id}.example.com`], spend: [], payees, ...manifest })),
];

async function listed(catalog: ReturnType<typeof openCatalog>, owner: PrivateKeyAccount, id: string, options: Parameters<typeof entries>[1] = {}) {
  const bundle = toBundle(entries(id, options));
  const product: ProductInput = { id, name: id.toUpperCase(), description: `${id} is a product agents can use while they work.`, site: `https://${id}.example.com`, owner: owner.address, payees: options.payees ?? [] };
  clock += 1;
  const at = clock;
  const queued = await catalog.submit({ product, bundle, at, signature: await owner.signMessage({ message: catalogMessage(id, "https://desk.test", at, submitHash(product, bundle)) }) });
  return catalog.approve(queued.id);
}

function setup() {
  const db = new DatabaseSync(":memory:");
  const dataDir = dir();
  const catalog = openCatalog({ db, dataDir, desk: "https://desk.test", chainId: 31337, now });
  const secrets = vault(dataDir, sealer(randomBytes(32)), { now });
  const skills = seatSkills({ db, dataDir, catalog, vault: secrets, sealer: SEALER, now });
  return { db, dataDir, catalog, secrets, skills };
}

const seat = { product: "seat" as const, agent_id: "7", engagement_id: "70" };
const job = { product: "job" as const, agent_id: "3", engagement_id: "30" };

test("a seat loads its uploads and its picks whole; the pool offers the catalog by name", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { catalog, skills, secrets } = setup();
  await listed(catalog, owner, "acme", { body: "ACME-BODY", manifest: { hosts: ["acme.example.com", "mcp.acme.example.com"], secrets: ["ACME_MCP"], mcp: [{ name: "search", url: "https://mcp.acme.example.com/mcp", secret: "ACME_MCP", tools: ["find"] }] } });
  await listed(catalog, owner, "zeta", { body: "ZETA-BODY", payees: [P2], manifest: { spend: [{ chainId: 4663, asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", perCall: "1", perJob: "2" }] } });
  skills.install("7", entries("mine", { body: "MINE-BODY" }));
  skills.select("7", "acme");
  secrets.put("7", "acme", "ACME_MCP", "token-0123456789");

  const forSeat = skills.load(seat);
  assert.match(forSeat.prompt, /ACME-BODY/);
  assert.match(forSeat.prompt, /MINE-BODY/);
  assert.doesNotMatch(forSeat.prompt, /ZETA-BODY|catalog-index/);
  assert.deepEqual(forSeat.active.filter((s) => !s.builtIn).map((s) => [s.name, s.source, s.mode]), [["mine", "upload", "full"], ["acme", "catalog", "full"]]);
  assert.match(forSeat.prompt, /ACME_MCP \(stored\)/);
  assert.deepEqual(forSeat.mcp.map((m) => [m.server, m.ready]), [["acme_search", true]]);

  const forJob = skills.load(job);
  assert.doesNotMatch(forJob.prompt, /ACME-BODY|ZETA-BODY|MINE-BODY/);
  assert.deepEqual(forJob.active.filter((s) => !s.builtIn).map((s) => [s.name, s.mode]), [["acme", "index"], ["zeta", "index"]]);
  assert.deepEqual(forJob.mcp, []);
  assert.deepEqual(forJob.hosts, ["acme.example.com", "mcp.acme.example.com", "zeta.example.com"], "a job may reach the hosts of every catalog skill it is offered");
  assert.equal(typeof skills.source(), "function");
});

test("a pick stays on the version picked until the client moves it, and a withdrawn pick stops loading", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { catalog, skills } = setup();
  await listed(catalog, owner, "acme", { body: "VERSION-ONE" });
  assert.deepEqual(skills.select("7", "acme"), { name: "acme", version: 1, hash: catalog.get("acme")!.skill.hash, changed: true });
  assert.equal(skills.select("7", "acme").changed, false);
  await listed(catalog, owner, "acme", { body: "VERSION-TWO", version: "2.0.0" });
  assert.match(skills.load(seat).prompt, /VERSION-ONE/);
  assert.deepEqual(skills.list("7").catalog.map((c) => [c.name, c.version, c.latest, c.loads]), [["acme", 1, 2, true]]);
  assert.equal(skills.select("7", "acme").version, 2);
  assert.match(skills.load(seat).prompt, /VERSION-TWO/);

  clock += 1;
  await catalog.withdraw("acme", { at: clock, signature: await owner.signMessage({ message: catalogMessage("acme", "https://desk.test", clock, hashJson({ action: "catalog.withdraw", product: "acme" })) }) });
  const loaded = skills.load(seat);
  assert.doesNotMatch(loaded.prompt, /VERSION-TWO/);
  assert.deepEqual(loaded.skipped, [{ name: "acme", reason: "Its publisher withdrew it from the catalog, so it no longer loads." }]);
  assert.deepEqual(skills.record("7").current.filter((r) => r.source === "catalog"), [], "what the seat loads now leaves it out");
  assert.equal(skills.record("7").history[0]!.name, "acme", "its history stays");
  assert.throws(() => skills.select("7", "acme"), (e: unknown) => e instanceof SeatSkillError && e.code === "not_listed");
});

test("names cannot clash between a seat's uploads, its picks and the built-ins", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { catalog, skills } = setup();
  await listed(catalog, owner, "acme");
  skills.select("7", "acme");
  assert.throws(() => skills.install("7", entries("acme")), (e: unknown) => e instanceof SeatSkillError && e.code === "name_taken");
  await listed(catalog, owner, "beta");
  skills.install("7", entries("beta"));
  assert.throws(() => skills.select("7", "beta"), /has its own skill named beta/);
  assert.throws(() => skills.install("7", entries("pay")), (e: unknown) => e instanceof SeatSkillError && e.code === "skill_refused" && e.problems.some((p) => /built-in/.test(p.message)));
  assert.throws(() => skills.install("7", [...entries("bad"), file("run.sh", "x\n")]), (e: unknown) => e instanceof SeatSkillError && e.status === 422);
  assert.throws(() => skills.remove("7", "nothing"), (e: unknown) => e instanceof SeatSkillError && e.status === 404);
});

test("catalog skills in the seat's quote are picked once, when it opens", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { catalog, skills } = setup();
  await listed(catalog, owner, "acme");
  skills.adopt("7", ["acme", "unlisted"]);
  assert.deepEqual(skills.list("7").catalog.map((c) => c.name), ["acme"]);
  skills.remove("7", "acme");
  skills.adopt("7", ["acme"]);
  skills.load(seat);
  assert.deepEqual(skills.list("7").catalog, []);
});

const pinOf = (catalog: ReturnType<typeof openCatalog>, id: string, version: number) => {
  const at = catalog.skillAt(id, version)!;
  return { id, version, skillVersion: at.skillVersion, hash: at.hash.toLowerCase() };
};

test("a job loads exactly the catalog skills its terms name, at their versions and whole, and nothing else from the catalog", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { catalog, skills } = setup();
  const spend = [{ chainId: 4663, asset: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", perCall: "1", perJob: "2" }];
  await listed(catalog, owner, "acme", { body: "ACME-ONE", payees: [P2], manifest: { spend } });
  await listed(catalog, owner, "zeta", { body: "ZETA-BODY" });
  const terms = { catalog: [pinOf(catalog, "acme", 1)] };
  await listed(catalog, owner, "acme", { body: "ACME-TWO", version: "2.0.0", payees: [P2], manifest: { spend } });

  const loaded = skills.load(job, terms);
  assert.match(loaded.prompt, /ACME-ONE/, "the version the terms name, though a newer one is listed");
  assert.doesNotMatch(loaded.prompt, /ACME-TWO|ZETA-BODY|catalog-index/);
  const acme = loaded.active.filter((s) => !s.builtIn);
  assert.deepEqual(acme.map((s) => [s.name, s.source, s.mode, s.product?.version]), [["acme", "catalog", "full", 1]]);
  assert.deepEqual(acme[0]!.spend.map((x) => [x.perCall, x.perJob]), [[1n, 2n]], "its own spend limits come with it, as on a seat");
  assert.deepEqual(loaded.hosts, ["acme.example.com"], "a job reaches the hosts of its own skills only");
  assert.deepEqual(skills.record("3").history.filter((r) => r.action === "used").map((r) => [r.name, r.productVersion]), [["acme", 1]], "the agent's record shows the version it used");
  assert.equal(skills.gone(terms), null);

  assert.deepEqual(skills.load(job, { catalog: [] }).active.filter((s) => !s.builtIn), [], "a job that names none loads none");
  assert.deepEqual(skills.load(job).active.filter((s) => !s.builtIn).map((s) => s.mode), ["index", "index"], "terms from before jobs named skills read the index as before");

  clock += 1;
  await catalog.withdraw("acme", { at: clock, signature: await owner.signMessage({ message: catalogMessage("acme", "https://desk.test", clock, hashJson({ action: "catalog.withdraw", product: "acme" })) }) });
  const agreed = skills.load(job, terms);
  assert.match(agreed.prompt, /ACME-ONE/, "a job whose agent is working keeps the version its terms name");
  assert.deepEqual(agreed.skipped, []);
  assert.deepEqual(skills.load(job, { catalog: [{ ...pinOf(catalog, "zeta", 1), hash: `0x${"0".repeat(64)}` }] }).skipped, [{ name: "zeta", reason: "The catalog no longer offers it at version 1, the version this job's terms name." }], "never another version's files");
  assert.match(skills.gone(terms)!, /^This job names the catalog skill acme at version 1, which is no longer offered, so the agent posted no bond and gave the job up\. .+ It was withdrawn from the catalog\.$/);
  assert.match(skills.gone({ catalog: [{ ...pinOf(catalog, "zeta", 1), hash: `0x${"0".repeat(64)}` }] })!, /Version 1 is listed now: read it in the catalog, then ask for a new quote\.$/, "a hash other than the version's is not that version");
});

test("a seat paid before its pick was withdrawn records the pick, then does not load it, and says why", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { catalog, skills } = setup();
  await listed(catalog, owner, "acme", { body: "ACME-ONE" });
  const pin = pinOf(catalog, "acme", 1);
  clock += 1;
  await catalog.withdraw("acme", { at: clock, signature: await owner.signMessage({ message: catalogMessage("acme", "https://desk.test", clock, hashJson({ action: "catalog.withdraw", product: "acme" })) }) });
  skills.adopt("8", [pin]);
  assert.deepEqual(skills.list("8").catalog.map((c) => [c.name, c.version, c.loads]), [["acme", 1, false]], "listed on the seat, not loading");
  assert.deepEqual(skills.record("8").history.filter((r) => r.action === "selected").map((r) => [r.name, r.productVersion]), [["acme", 1]], "and on its record");
  const loaded = skills.load({ ...seat, agent_id: "8" });
  assert.doesNotMatch(loaded.prompt, /ACME-ONE/);
  assert.deepEqual(loaded.skipped, [{ name: "acme", reason: "Its publisher withdrew it from the catalog, so it no longer loads." }]);
});

test("a seat opens with its catalog skills at the versions its quote named", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { catalog, skills } = setup();
  await listed(catalog, owner, "acme", { body: "ACME-ONE" });
  const pin = pinOf(catalog, "acme", 1);
  await listed(catalog, owner, "acme", { body: "ACME-TWO", version: "2.0.0" });
  skills.adopt("7", [pin]);
  assert.deepEqual(skills.list("7").catalog.map((c) => [c.name, c.version, c.latest]), [["acme", 1, 2]]);
  assert.match(skills.load(seat).prompt, /ACME-ONE/);
  skills.remove("7", "acme");
  assert.equal(skills.select("7", "acme", pin).version, 1, "a renewal adds it back at the version its quote named");
  assert.throws(() => skills.select("7", "acme", { ...pin, version: 9 }), /no longer offers acme at version 9/);
});

test("the record shows every skill's hash and version with the time, and what loads now", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { catalog, skills, secrets } = setup();
  await listed(catalog, owner, "acme");
  skills.load(seat);
  const builtins = skillRecord(skills)("7").current.filter((r) => r.source === "built-in");
  assert.equal(builtins.length, 7);
  assert.ok(builtins.every((r) => /^0x[0-9a-f]{64}$/.test(r.hash) && r.version === (r.name === "notes" ? "1.1.0" : "1.2.0")), JSON.stringify(builtins.map((r) => [r.name, r.version])));
  skills.load(seat);
  assert.equal(skills.record("7").history.filter((r) => r.action === "loaded").length, 7);

  clock += 10;
  const first = skills.install("7", entries("mine"));
  clock += 10;
  const second = skills.install("7", entries("mine", { version: "1.1.0", body: "Changed." }));
  clock += 10;
  skills.select("7", "acme");
  const record = skills.record("7", { named: true });
  assert.deepEqual(record.history.slice(0, 3).map((r) => [r.action, r.source, r.name, r.version, r.at]), [["selected", "catalog", "acme", "1.0.0", clock], ["updated", "upload", "mine", "1.1.0", clock - 10], ["installed", "upload", "mine", "1.0.0", clock - 20]]);
  assert.equal(record.history[1]!.hash, second.hash);
  assert.equal(record.history[2]!.hash, first.hash);
  assert.deepEqual(record.current.filter((r) => r.source !== "built-in").map((r) => [r.source, r.name, r.hash, r.productVersion]), [["catalog", "acme", catalog.get("acme")!.skill.hash, 1], ["upload", "mine", second.hash, null]]);
  // The public record names a seat's own skill by its hash alone: its name and version are the client's.
  const shown = skills.record("7");
  assert.deepEqual(shown.history.slice(0, 3).map((r) => [r.source, r.name, r.version]), [["catalog", "acme", "1.0.0"], ["upload", second.hash, ""], ["upload", first.hash, ""]]);
  assert.deepEqual(shown.current.filter((r) => r.source === "upload").map((r) => [r.name, r.version, r.hash]), [[second.hash, "", second.hash]]);

  clock += 10;
  skills.remove("7", "mine");
  assert.deepEqual(skills.record("7").current.filter((r) => r.source === "upload"), []);
  assert.equal(skills.record("7").history[0]!.action, "removed");

  secrets.put("7", "acme", "ACME_KEY", "key-0123456789");
  skills.install("7", entries("again"));
  clock += 10;
  assert.deepEqual(skills.release("7"), { secrets: 1 });
  const released = skills.record("7");
  assert.equal(released.history[0]!.action, "released");
  assert.deepEqual(released.current.filter((r) => r.source !== "built-in"), []);
  assert.equal(released.current.length, 7);
  assert.deepEqual(skills.list("7"), { builtIn: ["buy", "deliver", "email", "notes", "pay", "research", "shipped"], uploads: [], catalog: [] });
  assert.deepEqual(secrets.list("7"), []);
});

test("a pool agent's record counts each catalog skill it read, once per version", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { catalog, skills } = setup();
  await listed(catalog, owner, "acme");
  for (let i = 0; i < 2; i++) {
    const loaded = skills.load(job);
    await skillRead(loaded.library).run({ skill: "acme", path: "SKILL.md", offset: 0 } as never);
    await skillRead(loaded.library).run({ skill: "pay", path: "SKILL.md", offset: 0 } as never);
  }
  const used = skills.record("3").history.filter((r) => r.action === "used");
  assert.deepEqual(used.map((r) => [r.name, r.source, r.productVersion]), [["acme", "catalog", 1]]);
  assert.equal(used[0]!.hash, catalog.get("acme")!.skill.hash);
  assert.ok(skills.record("3").current.every((r) => r.source === "built-in"));
});

test("the seat's skill routes take the seat client's signature and serve the public record", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const client = privateKeyToAccount(generatePrivateKey());
  const { db, catalog, skills } = setup();
  await listed(catalog, owner, "acme");
  const app = new Hono();
  mountSeatSkills(app, { skills, db, desk: "https://desk.test", seatClient: async () => client.address, now });
  const sign = async (hash: string, signer = client) => ({ at: clock, signature: await signer.signMessage({ message: seatMessage("7", "https://desk.test", clock, hash) }) });
  const post = (path: string, payload: unknown) => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });

  const bundle = toBundle(entries("mine"));
  const upload = { bundle, ...(await sign(hashJson(bundle))) };
  let res = await post("/v1/seats/7/skills", upload);
  assert.equal(res.status, 201);
  const installed = (await res.json()) as { name: string; hash: string };
  assert.deepEqual([installed.name, installed.hash], ["mine", checkSkill(entries("mine")).hash]);
  for (const signature of spellings(upload.signature)) {
    res = await post("/v1/seats/7/skills", { ...upload, signature });
    assert.ok(["replayed", "bad_signature"].includes(((await res.json()) as { error: string }).error), `installed again with the signature spelled ${signature}`);
  }

  res = await post("/v1/seats/7/skills", { bundle, ...(await sign(hashJson(bundle), privateKeyToAccount(generatePrivateKey()))) });
  assert.equal(res.status, 401);
  const bad = toBundle([...entries("bad"), file("run.sh", "x\n")]);
  res = await post("/v1/seats/7/skills", { bundle: bad, ...(await sign(hashJson(bad))) });
  assert.equal(res.status, 422);
  assert.ok(((await res.json()) as { problems: { path: string }[] }).problems.some((p) => p.path === "run.sh"));

  res = await post("/v1/seats/7/skills/catalog", { product: "acme", ...(await sign(hashJson({ action: "skill.select", product: "acme" }))) });
  assert.deepEqual(((await res.json()) as { name: string }).name, "acme");
  res = await post("/v1/seats/7/skills/mine/remove", await sign(hashJson({ action: "skill.remove", name: "mine" })));
  assert.deepEqual(await res.json(), { removed: "mine" });

  const current = ((await (await app.request("/v1/seats/7/skills")).json()) as { skills: { name: string }[] }).skills.map((s) => s.name);
  assert.ok(current.includes("acme") && !current.includes("mine"));
  const record = (await (await app.request("/v1/agents/7/skills")).json()) as { history: { action: string }[] };
  assert.deepEqual(record.history.slice(0, 3).map((r) => r.action), ["removed", "selected", "installed"]);
});

test("each hire's load puts the skills its terms name on the skill chain, once per hire, with nothing its terms do not carry", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { catalog, skills } = setup();
  await listed(catalog, owner, "acme", { body: "ACME-ONE" });
  const terms = { catalog: [pinOf(catalog, "acme", 1)] };
  skills.load(job, terms);
  skills.load(job, terms);
  skills.load({ ...job, engagement_id: "31" }, terms);
  const lines = parseSkillExport(skills.chainExport("3"));
  assert.deepEqual(lines.map((l) => [l.n, l.engagement, l.kind, l.name, l.skillHash, l.catalogVersion, l.version]), [[0, "30", "catalog", "acme", terms.catalog[0]!.hash.toLowerCase(), 1, "1.0.0"], [1, "31", "catalog", "acme", terms.catalog[0]!.hash.toLowerCase(), 1, "1.0.0"]], "one line per hire, however often it loads");
  assert.deepEqual(Object.keys(lines[0]!).sort(), ["agentId", "catalogVersion", "engagement", "hash", "kind", "n", "name", "prev", "skillHash", "version"], "only what the terms carry, besides the chain's own fields");
  assert.equal(skillsBrokenAt(lines, "3"), null);
  assert.deepEqual(skills.chainHead("3"), { count: 2, head: lines[1]!.hash });
  assert.deepEqual(skills.chainHead("4"), EMPTY_SKILLS);

  skills.load({ ...job, engagement_id: "32" }, { catalog: [] });
  skills.load({ ...job, engagement_id: "33" });
  assert.equal(skills.chainHead("3").count, 2, "a job that names no skill, and terms from before skills were named, add nothing");

  // A seat: its picks and its own skills as the terms name them; a skill loaded at another hash than the terms give is not put on it.
  skills.install("7", entries("mine", { body: "MINE-BODY" }));
  skills.install("7", entries("other", { body: "OTHER-BODY" }));
  skills.select("7", "acme");
  const mine = skills.list("7").uploads.find((u) => u.name === "mine")!.hash!;
  skills.load(seat, { catalog: terms.catalog, uploads: [{ name: "mine", hash: mine }, { name: "other", hash: `0x${"ab".repeat(32)}` }] });
  assert.deepEqual(parseSkillExport(skills.chainExport("7")).map((l) => [l.engagement, l.kind, l.name, l.catalogVersion, l.version]), [["70", "catalog", "acme", 1, "1.0.0"], ["70", "upload", "mine", null, null]]);

  // Terms that keep the client's words private (v2) name its own skills in that private part: the public chain carries
  // such a skill by its hash, and its catalog picks by id as before.
  skills.load({ ...seat, engagement_id: "71" }, { format: "shipped-agents/terms/v2", catalog: terms.catalog, uploads: [{ name: "mine", hash: mine }] });
  skills.load({ ...seat, engagement_id: "71" }, { format: "shipped-agents/terms/v2", catalog: terms.catalog, uploads: [{ name: "mine", hash: mine }] });
  const v2 = parseSkillExport(skills.chainExport("7")).filter((l) => l.engagement === "71");
  assert.deepEqual(v2.map((l) => [l.kind, l.name, l.skillHash]), [["catalog", "acme", terms.catalog[0]!.hash.toLowerCase()], ["upload", mine.toLowerCase(), mine.toLowerCase()]], "once per hire, and never by its name");
});

test("a skill line is written in the transaction that records its load: a stop between them leaves neither", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { db, catalog, skills } = setup();
  await listed(catalog, owner, "acme", { body: "ACME-ONE" });
  const terms = { catalog: [pinOf(catalog, "acme", 1)] };
  const used = () => db.prepare("select count(*) as n from skill_record where agent_id = '3' and action = 'used'").get() as { n: number };
  db.exec("create trigger stopped before insert on skill_chain begin select raise(abort, 'stopped before the line was written'); end");
  assert.throws(() => skills.load(job, terms), /stopped before the line was written/);
  assert.equal(used().n, 0, "the record of the load was rolled back with it");
  assert.equal(skills.chainHead("3").count, 0);
  db.exec("drop trigger stopped");
  skills.load(job, terms);
  assert.equal(used().n, 1);
  assert.equal(skills.chainHead("3").count, 1, "the next load writes both");
});

test("a seat's own skill its client replaces after the month's first load leaves the chain at that first load, as the ledger page says", async () => {
  const { skills } = setup();
  skills.install("7", entries("mine", { body: "FIRST" }));
  const first = skills.list("7").uploads.find((u) => u.name === "mine")!.hash!;
  const terms = { catalog: [], uploads: [{ name: "mine", hash: first }] };
  skills.load(seat, terms);
  skills.install("7", entries("mine", { body: "REPLACED BY THE CLIENT" }));
  skills.load(seat, terms);
  assert.deepEqual(parseSkillExport(skills.chainExport("7")).map((l) => [l.engagement, l.name, l.skillHash]), [["70", "mine", first.toLowerCase()]], "only the first load, at the hash the terms name");
  const page = readFileSync(join(import.meta.dirname, "..", "docs", "verify", "ledger.md"), "utf8").replace(/\s+/g, " ");
  assert.ok(page.includes("recorded loading, at each hire's first load, the skill files whose hashes its terms name"));
  assert.ok(page.includes("A seat's client can change the seat's own skills later in the month; those changes are on the agent's skill record, not on the chain."));
});
