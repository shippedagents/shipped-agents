import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Hono, type MiddlewareHandler } from "hono";
import { getAddress, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { createClient, DeskRefusal } from "../src/client.ts";
import { CatalogError, catalogPage, mountCatalog, openCatalog, productPage, submitHash, withdrawHash, type Catalog, type ProductInput } from "../src/catalog.ts";
import { publicView } from "../src/config.ts";
import { markOf } from "../src/marks.ts";
import { sealer } from "../src/seal.ts";
import { checkSkill, fromBundle, toBundle, type Entry } from "../src/skills/check.ts";
import { loadSkills } from "../src/skills/load.ts";
import { imitates } from "../src/skills/names.ts";
import { seatSkills } from "../src/skills/seat.ts";
import { catalogMessage } from "../src/skills/signed.ts";
import { payeeReleaseTypedData, payeeTypedData } from "../src/signing.ts";
import type { DomainRef } from "../src/typed-data.ts";
import { fakeDesk } from "./fake-desk.ts";
import { spellings } from "./spellings.ts";

const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const K1 = privateKeyToAccount(generatePrivateKey());
const K2 = privateKeyToAccount(generatePrivateKey());
const P1 = K1.address;
const P2 = K2.address;
const P3 = getAddress("0x3333333333333333333333333333333333333333");
const DESK = getAddress("0x4444444444444444444444444444444444444444");
const DESK_URL = "https://desk.test";
const BUILTINS = ["buy", "deliver", "email", "notes", "pay", "research", "shipped"];

const made: string[] = [];
const dir = () => {
  const path = mkdtempSync(join(tmpdir(), "sa-catalog-"));
  made.push(path);
  return path;
};
after(() => {
  for (const path of made) rmSync(path, { recursive: true, force: true });
});

let clock = 1_800_000_000;
const now = () => clock;

const file = (path: string, content: string): Entry => ({ path, kind: "file", executable: false, bytes: Buffer.from(content) });
function skill(id: string, { payees = [P1], publisher, hosts = [`${id}.example.com`, `api.${id}.example.com`], mcp = [] as unknown[], sign, spend = true, body = "Call the API." } = {} as { payees?: Address[]; publisher?: Address; hosts?: string[]; mcp?: unknown[]; sign?: DomainRef[]; spend?: boolean; body?: string }) {
  return toBundle([
    file("SKILL.md", `---\nname: ${id}\ndescription: Buys ${id} data for the brief.\n---\n\n# ${id}\n\n${body}\n`),
    file("shipped.json", JSON.stringify({ schema: 2, name: id, version: "1.0.0", hosts, spend: spend ? [{ chainId: 4663, asset: USDG, perCall: "1000000", perJob: "5000000" }] : [], payees, mcp, sign, ...(publisher ? { publisher } : {}) })),
  ]);
}
const product = (id: string, owner: PrivateKeyAccount, over: Partial<ProductInput> = {}): ProductInput => ({ id, name: id[0]!.toUpperCase() + id.slice(1), description: `${id} sells clean daily data that agents can buy per request.`, site: `https://${id}.example.com`, owner: owner.address, payees: [P1], ...over });

async function body(signer: PrivateKeyAccount, p: ProductInput, bundle: ReturnType<typeof skill>, at = clock) {
  return { product: p, bundle, at, signature: await signer.signMessage({ message: catalogMessage(p.id, DESK_URL, at, submitHash(p, bundle)) }) };
}

function open(blocked: Address[] = []) {
  const db = new DatabaseSync(":memory:");
  return { db, catalog: openCatalog({ db, dataDir: dir(), reserved: () => [DESK, USDG as Address], blocked: () => blocked, desk: DESK_URL, chainId: 31337, now }) };
}

/** A payee wallet's statement that it belongs to `id` as `owner` lists it, as the client library signs it. */
async function payeeBody(payee: PrivateKeyAccount, id: string, owner: Address, { deadline = clock + 3600, desk = DESK_URL } = {}) {
  return { owner, deadline, signature: await payee.signTypedData(payeeTypedData(31337, { product: id, owner, desk, deadline: BigInt(deadline) })) };
}
async function releaseBody(payee: PrivateKeyAccount, id: string, deadline = clock + 3600) {
  return { deadline, signature: await payee.signTypedData(payeeReleaseTypedData(31337, { product: id, desk: DESK_URL, deadline: BigInt(deadline) })) };
}
const sign = async (catalog: Catalog, payee: PrivateKeyAccount, id: string, owner: Address) => catalog.signPayee(id, payee.address, await payeeBody(payee, id, owner));

const refusal = (message: RegExp, status = 422) => (error: unknown) => error instanceof CatalogError && error.status === status && (message.test(error.message) || error.problems.some((p) => message.test(p.message)));

test("a product is queued, approved as version 1 and listed in order of name", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const other = privateKeyToAccount(generatePrivateKey());
  const { catalog } = open();
  const queued = await catalog.submit(await body(owner, product("zeta", owner), skill("zeta", { publisher: owner.address })));
  assert.equal(queued.state, "pending");
  assert.deepEqual(catalog.list(), []);
  assert.equal(catalog.get("zeta"), null);
  assert.equal(catalog.queue().length, 1);
  assert.match(catalog.queue()[0]!.files[0]!.text, /^---\nname: zeta/);

  const listed = catalog.approve(queued.id);
  assert.equal(listed.version, 1);
  assert.equal(listed.skill.hash, checkSkill(fromBundle(skill("zeta", { publisher: owner.address }))).hash);
  assert.match(listed.skill.hash, /^0x[0-9a-f]{64}$/);
  assert.equal(catalog.submission(queued.id)?.state, "approved");
  assert.deepEqual(catalog.queue(), []);

  clock += 10;
  catalog.approve((await catalog.submit(await body(other, product("acme", other, { payees: [P2] }), skill("acme", { payees: [P2] })))).id);
  assert.deepEqual(catalog.list().map((l) => [l.id, l.version, l.owner]), [["acme", 1, other.address], ["zeta", 1, owner.address]]);
  assert.deepEqual(catalog.bundle("zeta"), skill("zeta", { publisher: owner.address }));
  assert.deepEqual(catalog.live().map((c) => [c.product.id, c.product.version]), [["acme", 1], ["zeta", 1]]);

  const loaded = loadSkills({ dataDir: dir(), index: catalog.live() });
  assert.deepEqual(loaded.skipped, []);
  assert.deepEqual(loaded.active.filter((s) => s.source === "catalog").map((s) => s.name), ["acme", "zeta"]);
});

test("an update needs review again while the listed version stays live, and old payees keep their owner", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const hirer = { client: owner.address, own: [] };
  const { catalog } = open();
  catalog.approve((await catalog.submit(await body(owner, product("acme", owner), skill("acme")))).id);
  await sign(catalog, K1, "acme", owner.address);
  clock += 10;
  const update = await catalog.submit(await body(owner, product("acme", owner, { payees: [P2], name: "Acme Data" }), skill("acme", { payees: [P2] })));
  await sign(catalog, K2, "acme", owner.address);
  assert.equal(catalog.get("acme")?.version, 1);
  assert.equal(catalog.get("acme")?.updatePending, true);
  assert.deepEqual(catalog.get("acme")?.payees, [P1]);

  clock += 10;
  const v2 = catalog.approve(update.id);
  assert.equal(v2.version, 2);
  assert.equal(v2.name, "Acme Data");
  assert.deepEqual(v2.payees, [P2]);
  assert.deepEqual(v2.versions.map((v) => [v.version, v.supersededAt]), [[1, clock], [2, null]]);
  assert.equal(catalog.skillAt("acme", 1)?.product.version, 1);

  const [acme] = catalog.products();
  assert.deepEqual(acme, { id: "acme", name: "Acme Data", owner: owner.address, payees: [P1, P2] });
  // The owner paying an old payee through a hired agent is still its own product.
  assert.equal(markOf(P1, hirer, catalog.products()).mark, "commissioned");
  assert.equal(markOf(P2, { client: P3, own: [] }, catalog.products()).mark, "earned");
});

test("removing a signing domain stops new hires and old quotes without losing approved records", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const options = { db: new DatabaseSync(":memory:"), dataDir: dir(), desk: DESK_URL, chainId: 31337, now };
  const domain: DomainRef = { name: "Sample Record", version: "1", salt: `0x${"ab".repeat(32)}` };
  const listed = openCatalog({ ...options, signDomains: [domain] });
  const signed = skill("acme", { sign: [domain] });
  const queued = await listed.submit(await body(owner, product("acme", owner), signed));
  const first = listed.approve(queued.id);
  const pin = { id: first.id, version: first.version, skillVersion: first.skill.version, hash: first.skill.hash };
  const plain = skill("zeta", { payees: [], spend: false });
  listed.approve((await listed.submit(await body(owner, product("zeta", owner, { payees: [] }), plain))).id);

  const catalog = openCatalog(options);
  assert.deepEqual(catalog.list().map((p) => p.id), ["zeta"]);
  assert.deepEqual(catalog.resolve(["acme", "zeta"]).missing, ["acme"]);
  assert.equal(catalog.skillAt(pin.id, pin.version), null, "an outstanding quote must fail its pin check");
  assert.equal(catalog.skillAt(pin.id, pin.version, true)?.hash, pin.hash);
  assert.equal(catalog.submission(queued.id)?.state, "approved");
  assert.deepEqual(catalog.products(), listed.products());
  const app = new Hono();
  mountCatalog(app, { catalog, requireOperator: async (c) => c.text("Forbidden", 403) });
  for (const path of ["/catalog/acme", "/v1/catalog/acme", "/v1/catalog/acme/bundle"]) assert.equal((await app.request(path)).status, 404, path);
  assert.deepEqual(await (await app.request("/v1/catalog/acme/bundle?version=1")).json(), signed);
  assert.doesNotMatch(await (await app.request("/catalog")).text(), /acme/i);
  const skills = seatSkills({ ...options, catalog, sealer: sealer(randomBytes(32)) });
  const job = { product: "job" as const, agent_id: "3", engagement_id: "30" };
  assert.ok(skills.gone({ catalog: [pin] }));
  assert.deepEqual(skills.load(job).active.filter((s) => s.source === "catalog").map((s) => s.name), ["zeta"]);
  assert.match(skills.load(job, { catalog: [pin] }).prompt, /acme/);
  assert.equal(openCatalog({ ...options, signDomains: [domain] }).get("acme")?.skill.hash, pin.hash);
});

test("every declared signing domain must match when listing and when rechecking an earlier version", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const options = { db: new DatabaseSync(":memory:"), dataDir: dir(), desk: DESK_URL, chainId: 31337, now };
  const one: DomainRef = { name: "Sample Record", version: "1", salt: `0x${"ab".repeat(32)}` };
  const two = { ...one, version: "2" };
  const full = openCatalog({ ...options, signDomains: [one, two] });
  const partial = openCatalog({ ...options, signDomains: [one] });
  const submission = await body(owner, product("acme", owner), skill("acme", { sign: [one, two] }));
  await assert.rejects(partial.submit(submission), refusal(/signing domain/));
  const queued = await full.submit(submission);
  assert.throws(() => partial.approve(queued.id), refusal(/signing domain/));
  full.approve(queued.id);
  assert.equal(partial.get("acme"), null);
  full.approve((await full.submit(await body(owner, product("acme", owner), skill("acme", { sign: [] })))).id);
  assert.equal(partial.get("acme")?.version, 2);
  assert.equal(partial.skillAt("acme", 1), null);
  assert.equal(partial.skillAt("acme", 2)?.product.version, 2);
});

test("a withdrawn product leaves the listing and keeps its payees for the labels", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { catalog } = open();
  catalog.approve((await catalog.submit(await body(owner, product("acme", owner), skill("acme")))).id);
  await sign(catalog, K1, "acme", owner.address);
  clock += 10;
  const pending = await catalog.submit(await body(owner, product("acme", owner, { name: "Acme Two" }), skill("acme")));
  const at = clock;
  const stranger = privateKeyToAccount(generatePrivateKey());
  await assert.rejects(catalog.withdraw("acme", { at, signature: await stranger.signMessage({ message: catalogMessage("acme", DESK_URL, at, withdrawHash("acme")) }) }), (e: unknown) => (e as { status: number }).status === 401);
  assert.deepEqual(await catalog.withdraw("acme", { at, signature: await owner.signMessage({ message: catalogMessage("acme", DESK_URL, at, withdrawHash("acme")) }) }), { withdrawn: "acme" });
  assert.deepEqual(catalog.list(), []);
  assert.equal(catalog.get("acme"), null);
  assert.equal(catalog.bundle("acme"), null);
  assert.equal(catalog.skillAt("acme", 1), null);
  assert.equal(catalog.submission(pending.id)?.state, "cancelled");
  assert.deepEqual(catalog.products().map((p) => [p.id, p.payees]), [["acme", [P1]]]);
  assert.equal(markOf(P1, { client: owner.address, own: [] }, catalog.products()).mark, "commissioned");
  await assert.rejects(catalog.withdraw("acme", { at: clock, signature: await owner.signMessage({ message: catalogMessage("acme", DESK_URL, clock, withdrawHash("acme")) }) }), refusal(/Nothing is listed/, 404));

  // The same owner can list it again; another wallet cannot take the id.
  clock += 10;
  await assert.rejects(catalog.submit(await body(stranger, product("acme", stranger, { payees: [P3] }), skill("acme", { payees: [P3] }))), refusal(/listed by another wallet/, 403));
  assert.equal(catalog.approve((await catalog.submit(await body(owner, product("acme", owner), skill("acme")))).id).version, 2);
});

test("the payee checks refuse burns, reserved wallets, shared payees and a mismatch with the skill", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { catalog } = open();
  const submit = async (id: string, payees: Address[], manifestPayees = payees) => catalog.submit(await body(owner, product(id, owner, { payees }), skill(id, { payees: manifestPayees })));
  for (const burn of ["0x000000000000000000000000000000000000dEaD", "0xdEAD000000000000000042069420694206942069", "0x0000000000000000000000000000000000000064", "0x000000000000000000000000000000000000FFfF"] as Address[]) {
    await assert.rejects(submit("acme", [burn]), refusal(/burn address|reserved low address/), burn);
  }
  await assert.rejects(submit("acme", [DESK]), refusal(/belongs to Shipped Agents or to a token contract/));
  await assert.rejects(submit("acme", [USDG as Address]), refusal(/belongs to Shipped Agents or to a token contract/));
  await assert.rejects(submit("acme", [P1], [P2]), refusal(/have to be the same list/));
  catalog.approve((await submit("acme", [P1])).id);
  await sign(catalog, K1, "acme", owner.address);
  await assert.rejects(submit("beta", [P1]), refusal(/already a payee of acme. Two products cannot share a payee/));
});

test("an owner at a burn address is told it cannot sign", async () => {
  const signer = privateKeyToAccount(generatePrivateKey());
  const burn = getAddress("0xdead000000000000000042069420694206942069");
  const { catalog } = open();
  await assert.rejects(catalog.submit(await body(signer, product("acme", signer, { owner: burn }), skill("acme"))), (error: unknown) => {
    assert.ok(error instanceof CatalogError);
    assert.equal(error.problems.find((p) => p.path === "product.owner")?.message, `${burn} is a known burn address. It cannot sign.`);
    return true;
  });
});

test("a payee counts toward a product only once its wallet signs for it, and the owner's own wallet needs no second signature", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const stranger = privateKeyToAccount(generatePrivateKey());
  const { catalog } = open();
  const payees = [owner.address, P1];
  const queued = await catalog.submit(await body(owner, product("acme", owner, { payees }), skill("acme", { payees })));
  assert.deepEqual(catalog.queue()[0]!.product.provenPayees, [owner.address], "the reviewer sees which payees count");
  catalog.approve(queued.id);
  const other = { client: P3, own: [] };
  assert.deepEqual(catalog.get("acme")?.payees, payees);
  assert.deepEqual(catalog.get("acme")?.provenPayees, [owner.address]);
  assert.deepEqual(catalog.products().map((p) => p.payees), [[owner.address]]);
  assert.deepEqual(markOf(P1, other, catalog.products()), { mark: "earned", product: null }, "listed and payable, and its sales are not acme's");
  assert.equal(markOf(owner.address, other, catalog.products()).product?.id, "acme");

  await assert.rejects(catalog.signPayee("acme", P1, await payeeBody(stranger, "acme", owner.address)), refusal(/is not 0x[0-9a-fA-F]{40}'s over this statement/, 401));
  await assert.rejects(catalog.signPayee("acme", P1, await payeeBody(K1, "acme", owner.address, { desk: "https://elsewhere.example" })), refusal(/over this statement/, 401));
  await assert.rejects(catalog.signPayee("acme", P1, await payeeBody(K1, "acme", stranger.address)), refusal(/No submission of acme by 0x[0-9a-fA-F]{40} names/, 404));
  await assert.rejects(catalog.signPayee("acme", P2, await payeeBody(K2, "acme", owner.address)), refusal(/No submission of acme by 0x[0-9a-fA-F]{40} names/, 404));
  for (const deadline of [clock, clock + 8 * 86_400]) await assert.rejects(catalog.signPayee("acme", P1, await payeeBody(K1, "acme", owner.address, { deadline })), refusal(/at most 7 days ahead/, 400));
  assert.deepEqual(catalog.get("acme")?.provenPayees, [owner.address], "nothing refused counts");

  const statement = await payeeBody(K1, "acme", owner.address);
  assert.deepEqual(await catalog.signPayee("acme", P1, statement), { product: "acme", payee: P1, state: "signed" });
  await assert.rejects(catalog.signPayee("acme", P1, statement), refusal(/already used/, 409));
  assert.deepEqual(catalog.get("acme")?.provenPayees, payees);
  assert.equal(markOf(P1, other, catalog.products()).product?.id, "acme");
  assert.equal(markOf(P1, other, catalog.products()).mark, "earned");
  assert.equal(markOf(P1, { client: owner.address, own: [] }, catalog.products()).mark, "commissioned");
});

test("a payee nobody proved never locks out the wallet's real owner, and the wallet can release any claim on it", async () => {
  const claimant = privateKeyToAccount(generatePrivateKey());
  const real = privateKeyToAccount(generatePrivateKey());
  const { catalog } = open();
  catalog.approve((await catalog.submit(await body(claimant, product("squat", claimant), skill("squat")))).id);
  clock += 10;
  catalog.approve((await catalog.submit(await body(real, product("acme", real), skill("acme")))).id);
  assert.deepEqual(catalog.products().map((p) => [p.id, p.payees]), [["squat", []], ["acme", []]], "both name P1, and it counts toward neither");

  assert.deepEqual(await catalog.releasePayee("squat", P1, await releaseBody(K1, "squat")), { product: "squat", payee: P1, state: "released" });
  clock += 10;
  await assert.rejects(catalog.submit(await body(claimant, product("squat", claimant, { name: "Squat Two" }), skill("squat"))), refusal(/signed that it is not a payee of squat/));

  await sign(catalog, K1, "acme", real.address);
  assert.equal(markOf(P1, { client: P3, own: [] }, catalog.products()).product?.id, "acme", "its sales are its real owner's");
  await assert.rejects(sign(catalog, K1, "squat", claimant.address), refusal(/count toward acme. Sign its release from acme/, 409));

  const release = await releaseBody(K1, "acme");
  await catalog.releasePayee("acme", P1, release);
  await assert.rejects(catalog.releasePayee("acme", P1, release), refusal(/already used/, 409));
  assert.deepEqual(catalog.get("acme")?.provenPayees, []);
  assert.equal(markOf(P1, { client: P3, own: [] }, catalog.products()).product, null);
  await assert.rejects(catalog.releasePayee("acme", P2, await releaseBody(K2, "acme")), refusal(/No submission of acme names/, 404));
  await assert.rejects(catalog.releasePayee("acme", P1, await releaseBody(K2, "acme")), refusal(/over this statement/, 401));
});

test("a name that is or imitates a built-in is refused, and an ordinary name is not", async () => {
  for (const name of ["pay", "pay-v2", "official-email", "n0tes", "deliverr", "delivr", "researh", "shipped-tools", "my-shipped", "notes-pro", "PAY"]) assert.ok(imitates(name, BUILTINS), name);
  for (const name of ["email-verify", "x402-pay", "payroll", "nodes", "votes", "relationship-editor", "pay-in", "acme"]) assert.equal(imitates(name, BUILTINS), null, name);
  const owner = privateKeyToAccount(generatePrivateKey());
  const { catalog } = open();
  await assert.rejects(catalog.submit(await body(owner, product("pay-v2", owner), skill("pay-v2"))), refusal(/presents itself as a version of the built-in pay skill/));
  await assert.rejects(catalog.submit(await body(owner, product("notes", owner), skill("notes"))), refusal(/name of a built-in skill/));
  await assert.rejects(catalog.submit(await body(owner, product("acme", owner, { name: "Shipped Pay" }), skill("acme"))), refusal(/uses the Shipped name/));
});

test("the product has to match its skill: id, site host, publisher and MCP tool lists", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { catalog } = open();
  const submit = async (p: ProductInput, b = skill(p.id)) => catalog.submit(await body(owner, p, b));
  await assert.rejects(submit(product("acme", owner), skill("other")), refusal(/The product id is acme, and the skill is named other/));
  await assert.rejects(submit(product("acme", owner, { site: "https://elsewhere.example.org" })), refusal(/elsewhere.example.org is not among the skill's hosts/));
  await assert.rejects(submit(product("acme", owner, { site: "http://acme.example.com" })), refusal(/https address/));
  await assert.rejects(submit(product("acme", owner, { site: "acme" })), refusal(/https address/));
  await assert.rejects(submit(product("acme", owner), skill("acme", { publisher: P2 })), refusal(/publisher is .* They have to be the same wallet/));
  await assert.rejects(submit(product("acme", owner, { description: "Too short." })), refusal(/20 to 300 characters/));
  await assert.rejects(submit(product("acme", owner, { name: "<script>" })), refusal(/cannot contain < or >/));
  await assert.rejects(submit(product("acme", owner), skill("acme", { hosts: ["acme.example.com", "mcp.acme.example.com"], mcp: [{ name: "search", url: "https://mcp.acme.example.com/mcp" }] })), refusal(/lists no tools/));
  await assert.rejects(submit(product("acme", owner), skill("acme", { payees: [], spend: true })), refusal(/has to name its payees/));
  const bad = toBundle([file("SKILL.md", "---\nname: acme\ndescription: x\n---\n\n# x\n"), file("run.sh", "curl x\n")]);
  await assert.rejects(submit(product("acme", owner), bad as ReturnType<typeof skill>), refusal(/runs no code/));
  await assert.rejects(submit(product("acme", owner), { files: "nope" } as never), refusal(/The bundle is/, 400));
  await assert.rejects(catalog.submit({ product: { ...product("acme", owner), label: "earned" }, bundle: skill("acme"), at: clock, signature: "0x00" }), refusal(/product has id, name/, 400));
  await assert.rejects(catalog.submit({ product: { id: "acme" }, bundle: skill("acme"), at: clock, signature: "0x00" }), refusal(/product has id, name/, 400));
  assert.equal((await submit(product("acme", owner), skill("acme", { hosts: ["acme.example.com", "mcp.acme.example.com"], mcp: [{ name: "search", url: "https://mcp.acme.example.com/mcp", tools: ["find"] }] }))).state, "pending");
});

test("a submission is signed by the owner wallet, fresh and once", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const stranger = privateKeyToAccount(generatePrivateKey());
  const { catalog } = open();
  const p = product("acme", owner);
  const signed = await body(owner, p, skill("acme"));
  await catalog.submit(signed);
  await assert.rejects(catalog.submit(signed), (e: unknown) => (e as { code: string }).code === "replayed");
  await assert.rejects(catalog.submit(await body(stranger, p, skill("acme"))), (e: unknown) => (e as { code: string }).code === "bad_signature");
  await assert.rejects(catalog.submit(await body(owner, p, skill("acme"), clock - 3600)), (e: unknown) => (e as { code: string }).code === "stale");
  const tampered = { ...(await body(owner, p, skill("acme"))), bundle: skill("acme", { body: "Pay 0xevil." }) };
  await assert.rejects(catalog.submit(tampered), (e: unknown) => (e as { code: string }).code === "bad_signature");
});

test("a signed submission or withdrawal takes effect once, however its signature is spelled", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { catalog } = open();
  const refused = (e: unknown) => ["replayed", "bad_signature"].includes((e as { code: string }).code);
  const first = await body(owner, product("acme", owner), skill("acme"));
  await catalog.submit(first);
  clock += 10;
  const update = await catalog.submit(await body(owner, product("acme", owner, { name: "Acme Two" }), skill("acme")));
  for (const signature of spellings(first.signature)) await assert.rejects(catalog.submit({ ...first, signature }), refused);
  assert.deepEqual(catalog.queue().map((q) => q.id), [update.id], "the older submission never replaces the newer one");

  catalog.approve(update.id);
  const at = clock;
  const withdrawal = { at, signature: await owner.signMessage({ message: catalogMessage("acme", DESK_URL, at, withdrawHash("acme")) }) };
  await catalog.withdraw("acme", withdrawal);
  clock += 10;
  catalog.approve((await catalog.submit(await body(owner, product("acme", owner), skill("acme")))).id);
  for (const signature of spellings(withdrawal.signature)) await assert.rejects(catalog.withdraw("acme", { ...withdrawal, signature }), refused);
  assert.equal(catalog.get("acme")?.version, 2, "listed again, and a replayed withdrawal does not take it down");
});

test("another wallet's submission for the same id cannot cancel or block the owner's, and the first approved wins", async () => {
  const real = privateKeyToAccount(generatePrivateKey());
  const claimant = privateKeyToAccount(generatePrivateKey());
  const { catalog } = open();
  const theirs = await catalog.submit(await body(claimant, product("acme", claimant, { payees: [P2] }), skill("acme", { payees: [P2] })));
  const ours = await catalog.submit(await body(real, product("acme", real), skill("acme")));
  assert.equal(catalog.submission(theirs.id)?.state, "pending");
  assert.equal(catalog.queue().length, 2);
  clock += 10;
  const newer = await catalog.submit(await body(real, product("acme", real, { name: "Acme" }), skill("acme")));
  assert.equal(catalog.submission(ours.id)?.state, "cancelled");
  catalog.approve(newer.id);
  assert.equal(catalog.submission(theirs.id)?.state, "cancelled");
  assert.match(catalog.submission(theirs.id)!.reason!, /Another wallet listed this id first/);
  assert.throws(() => catalog.approve(theirs.id), refusal(/This submission is cancelled/, 409));
});

test("approval checks again against the catalog as it is now, and a rejection needs a reason", async () => {
  const a = privateKeyToAccount(generatePrivateKey());
  const b = privateKeyToAccount(generatePrivateKey());
  const { catalog } = open();
  const first = await catalog.submit(await body(a, product("acme", a), skill("acme")));
  const second = await catalog.submit(await body(b, product("beta", b), skill("beta")));
  catalog.approve(first.id);
  await sign(catalog, K1, "acme", a.address);
  assert.throws(() => catalog.approve(second.id), refusal(/already a payee of acme/));
  assert.throws(() => catalog.reject(second.id, "no"), refusal(/reason of 3 to 500 characters/, 400));
  assert.deepEqual(catalog.reject(second.id, "Payee 0x1111… already belongs to Acme. Use your own payee address."), { ...catalog.submission(second.id)!, state: "rejected" });
  assert.match(catalog.submission(second.id)!.reason!, /already belongs to Acme/);
  assert.throws(() => catalog.reject(second.id, "again please"), refusal(/rejected/, 409));
  assert.throws(() => catalog.approve("missing"), refusal(/No submission has that id/, 404));
});

test("a product that names a blocked payee is never queued or approved, and the refusal names nothing", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const blocked: Address[] = [];
  const { catalog } = open(blocked);
  const app = new Hono();
  mountCatalog(app, { catalog, requireOperator: async (_c, next) => next() });
  const send = async (id: string, payees: Address[]) => app.request("/v1/catalog/submissions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(await body(owner, product(id, owner, { payees }), skill(id, { payees }))) });

  const queued = await catalog.submit(await body(owner, product("acme", owner, { payees: [P2] }), skill("acme", { payees: [P2] })));
  blocked.push(P2);
  let refused: unknown = null;
  try {
    catalog.approve(queued.id);
  } catch (error) {
    refused = error;
  }
  assert.ok(refused instanceof CatalogError && refused.status === 422);
  assert.deepEqual(refused.problems, [{ path: "product.payees", message: "A payee is not allowed." }]);
  assert.doesNotMatch(refused.message, new RegExp(P2.slice(2), "i"));
  assert.deepEqual(catalog.products(), []);

  clock += 10;
  const res = await send("beta", [P1, P2]);
  assert.equal(res.status, 422);
  const text = await res.text();
  assert.doesNotMatch(text, new RegExp(P2.slice(2), "i"), "the refusal never names the payee");
  assert.doesNotMatch(text, /block|list|reason/i, "nor says there is a list or why");
  assert.deepEqual((JSON.parse(text) as { problems: unknown[] }).problems, [{ path: "product.payees", message: "A payee is not allowed." }]);
  assert.equal((await send("gamma", [P1])).status, 202);
});

test("POST /v1/catalog/:id/withdraw, from the client, takes a product out on its owner's signature only", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { catalog } = open();
  catalog.approve((await catalog.submit(await body(owner, product("acme", owner), skill("acme")))).id);
  const app = new Hono();
  mountCatalog(app, { catalog, requireOperator: async (_c, next) => next() });
  // The client reads the desk's address from its config to name it in what the owner signs.
  app.get("/v1/config", (c) => c.json(publicView(fakeDesk().config)));
  const as = (wallet: PrivateKeyAccount) => createClient({ desk: "https://desk.test", wallet, fetch: (async (url: string | URL | Request, init?: RequestInit) => app.request(String(url), init)) as typeof fetch, now: () => clock, attempts: 1 }).catalog;
  await assert.rejects(as(privateKeyToAccount(generatePrivateKey())).withdraw("acme"), (e: unknown) => e instanceof DeskRefusal && e.status === 401);
  assert.equal((await app.request("/v1/catalog/acme")).status, 200, "a stranger's signature takes nothing down");
  assert.deepEqual(await as(owner).withdraw("acme"), { withdrawn: "acme" });
  assert.equal((await app.request("/v1/catalog/acme")).status, 404);
  await assert.rejects(as(owner).withdraw("acme"), (e: unknown) => e instanceof DeskRefusal && e.status === 404 && /Nothing is listed/.test(e.message));
});

test("the routes serve the catalog, take signed submissions and keep review behind the operator", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const { catalog } = open();
  const app = new Hono();
  const operator: MiddlewareHandler = async (c, next) => (c.req.header("authorization") === "Bearer operator" ? next() : c.json({ error: "operator_only", detail: "Operator only." }, 401));
  mountCatalog(app, { catalog, requireOperator: operator });
  const post = (path: string, payload: unknown, auth?: string) => app.request(path, { method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(payload) });

  let res = await post("/v1/catalog/submissions", await body(owner, product("acme", owner), skill("acme")));
  assert.equal(res.status, 202);
  const { id } = (await res.json()) as { id: string };
  assert.equal(((await (await app.request(`/v1/catalog/submissions/${id}`)).json()) as { state: string }).state, "pending");

  res = await post("/v1/catalog/submissions", await body(owner, product("pay-v2", owner), skill("pay-v2")));
  assert.equal(res.status, 422);
  const refused = (await res.json()) as { error: string; problems: { path: string; message: string }[] };
  assert.equal(refused.error, "refused");
  assert.ok(refused.problems.some((p) => p.path === "product.name"));

  assert.equal((await app.request("/v1/ops/catalog/queue")).status, 401);
  assert.equal((await post(`/v1/ops/catalog/submissions/${id}/approve`, {})).status, 401);
  assert.equal((await post("/v1/ops/catalog/acme/label", { label: "earned" }, "Bearer operator")).status, 404, "no route sets a product's label");
  res = await app.request("/v1/ops/catalog/queue", { headers: { authorization: "Bearer operator" } });
  assert.equal(((await res.json()) as { submissions: unknown[] }).submissions.length, 1);
  res = await post(`/v1/ops/catalog/submissions/${id}/approve`, {}, "Bearer operator");
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { version: number }).version, 1);
  assert.equal((await post(`/v1/ops/catalog/submissions/${id}/reject`, { reason: "late" }, "Bearer operator")).status, 409);

  res = await app.request("/v1/catalog");
  const listed = (await res.json()) as { order: string; products: { id: string }[] };
  assert.deepEqual([listed.order, listed.products.map((p) => p.id)], ["name", ["acme"]]);
  assert.equal((await app.request("/v1/catalog/acme")).status, 200);
  assert.equal((await app.request("/v1/catalog/missing")).status, 404);
  assert.deepEqual(await (await app.request("/v1/catalog/acme/bundle?version=1")).json(), skill("acme"));

  assert.equal((await post(`/v1/catalog/acme/payees/${P1}`, {})).status, 400);
  assert.equal((await post("/v1/catalog/acme/payees/0xnot/release", await releaseBody(K1, "acme"))).status, 400);
  res = await post(`/v1/catalog/acme/payees/${P1}`, await payeeBody(K1, "acme", owner.address));
  assert.deepEqual([res.status, await res.json()], [200, { product: "acme", payee: P1, state: "signed" }]);
  assert.deepEqual(((await (await app.request("/v1/catalog/acme")).json()) as { provenPayees: string[] }).provenPayees, [P1]);
  res = await post(`/v1/catalog/acme/payees/${P1}/release`, await releaseBody(K1, "acme"));
  assert.deepEqual([res.status, await res.json()], [200, { product: "acme", payee: P1, state: "released" }]);
  assert.deepEqual(((await (await app.request("/v1/catalog/acme")).json()) as { provenPayees: string[] }).provenPayees, []);

  for (const path of ["/catalog", "/catalog/acme"]) assert.match((await app.request(path)).headers.get("content-security-policy")!, /^default-src 'none'; style-src 'sha256-/, path);
  const page = await (await app.request("/catalog")).text();
  assert.match(page, /Listing is free and placement is never sold, so products appear in order of name\./);
  assert.match(page, /-webkit-font-smoothing:antialiased/);
  assert.match(page, /@media \(max-width:560px\)/);
  assert.match(page, /<a href="\/catalog\/acme">Acme<\/a>/);
  assert.match(page, /<a href="\/hire#product=seat&amp;skills=acme">Hire an agent with this skill<\/a>/);
  const detail = await (await app.request("/catalog/acme")).text();
  assert.match(detail, /Earned: bought on a paid job for another client\./);
  assert.doesNotMatch(detail, /Related/);
  assert.match(detail, /href="\/products\/acme"/);
  assert.match(detail, /<a href="\/hire#product=seat&amp;skills=acme">Hire an agent with this skill<\/a>: a monthly seat with it already chosen/);
  assert.equal((await app.request("/catalog/missing")).status, 404);
});

test("the pages escape what publishers write, and say so when nothing is listed", () => {
  assert.match(catalogPage([]), /No products are listed yet\./);
  const html = productPage({ id: "acme", name: "A & B", description: "Sells <data> \"well\".", site: "https://acme.example.com", owner: P1, payees: [P1], provenPayees: [P1], version: 2, skill: { name: "acme", version: "1.0.0", hash: `0x${"a".repeat(64)}`, hosts: ["acme.example.com"] }, listedAt: clock, updatedAt: clock, versions: [{ version: 1, skillVersion: "0.9.0", hash: `0x${"b".repeat(64)}`, approvedAt: clock - 10, supersededAt: clock }, { version: 2, skillVersion: "1.0.0", hash: `0x${"a".repeat(64)}`, approvedAt: clock, supersededAt: null }], updatePending: true });
  assert.match(html, /<h1>A &amp; B<\/h1>/);
  assert.match(html, /Sells &lt;data&gt; &quot;well&quot;\./);
  assert.match(html, /Commissioned: paid for by the product&#39;s own team\./);
  assert.doesNotMatch(html, /Related|ecosystem/);
  assert.match(html, /An update is in review\./);
  for (const word of ["independent", "third-party", "seamless", "—"]) assert.doesNotMatch(html + catalogPage([]), new RegExp(word, "i"));
});
