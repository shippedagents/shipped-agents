import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hashJson } from "@shippedcalls/sdk";
import { submitHash, type ProductInput } from "../src/catalog.ts";
import { termsSchema } from "../src/hiring.ts";
import { toBundle, type Entry } from "../src/skills/check.ts";
import { catalogMessage } from "../src/skills/signed.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";

let d: DeskWorld;
let poolId: string;
const owners = new Map<string, ReturnType<typeof privateKeyToAccount>>();
before(async () => {
  d = await deskWorld({ env: { SA_LIMITS: JSON.stringify({ quoteIp: { burst: 100, perMinute: 100 }, quoteClient: { burst: 100, perMinute: 100 } }) } });
  poolId = await d.addAgent("pool");
  await d.mint(d.store.agents.get(poolId)!.wallet as `0x${string}`, 2_000_000n);
  let jobs = 0;
  d.jobs.set(poolId, { open: async () => ({ id: String(700 + ++jobs), tx: { hash: `0x${String(jobs).padStart(64, "0")}` } }) });
});
after(() => d.stop());

const now = () => Math.floor(Date.now() / 1000);
const file = (path: string, content: string): Entry => ({ path, kind: "file", executable: false, bytes: Buffer.from(content) });
const job = (client: string, reviewer: string, extra: Record<string, unknown> = {}) => ({ product: "job", client, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: now() + 7 * 86_400, reviewer, ...extra });
const body = async (res: Response) => (await res.json()) as { error: string; detail: string };

async function list(id: string, { version = "1.0.0", secrets = [] as string[] } = {}) {
  const owner = owners.get(id) ?? privateKeyToAccount(generatePrivateKey());
  owners.set(id, owner);
  const bundle = toBundle([
    file("SKILL.md", `---\nname: ${id}\ndescription: Reads ${id} figures for the brief.\n---\n\n# ${id}\n\nCall the API at ${id}.example.com. Version ${version}.\n`),
    file("shipped.json", JSON.stringify({ schema: 2, name: id, version, hosts: [`${id}.example.com`], spend: [], payees: [], secrets, publisher: owner.address })),
  ]);
  const product: ProductInput = { id, name: id, description: `${id} sells daily figures agents can read while they work.`, site: `https://${id}.example.com`, owner: owner.address, payees: [] };
  const at = now();
  const queued = await d.catalog.submit({ product, bundle, at, signature: await owner.signMessage({ message: catalogMessage(id, d.config.publicUrl, at, submitHash(product, bundle)) }) });
  const approve = `/v1/ops/catalog/submissions/${queued.id}/approve`;
  const res = await d.request(approve, { method: "POST", headers: await d.opsHeaders("POST", approve) });
  assert.equal(res.status, 200, await res.clone().text());
}

async function withdraw(id: string) {
  const owner = owners.get(id)!;
  const at = now();
  await d.catalog.withdraw(id, { at, signature: await owner.signMessage({ message: catalogMessage(id, d.config.publicUrl, at, hashJson({ action: "catalog.withdraw", product: id })) }) });
}

test("a job's quote names its catalog skills at the versions listed, each with its skill hash, and a run's takes none", async () => {
  await list("tide-prices");
  const client = await d.client(20_000_000n);
  const reviewer = (await d.client()).address;
  const q = await d.quote(job(client.address, reviewer, { skills: ["tide-prices"] }));
  const terms = termsSchema.parse(q.terms);
  const listed = d.catalog.get("tide-prices")!;
  assert.deepEqual(terms.skills, ["tide-prices"]);
  assert.deepEqual(terms.catalog, [{ id: "tide-prices", version: listed.version, skillVersion: "1.0.0", hash: listed.skill.hash.toLowerCase() }]);
  assert.deepEqual(termsSchema.parse((await d.quote(job(client.address, reviewer))).terms).catalog, [], "a job that names none says so");

  const unknown = await d.post("/v1/quotes", job(client.address, reviewer, { skills: ["no-such-skill"] }));
  assert.equal(unknown.status, 400);
  assert.match((await body(unknown)).detail, /^Nothing is listed in the catalog as no-such-skill\. Pick skills from .+\/v1\/catalog\.$/);
  const twice = await d.post("/v1/quotes", job(client.address, reviewer, { skills: ["tide-prices", "tide-prices"] }));
  assert.match((await body(twice)).detail, /Pick each skill once/);
  const run = await d.post("/v1/quotes", { product: "run", client: client.address, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call.", skills: ["tide-prices"] });
  assert.equal(run.status, 400, "a run takes no skills");
});

test("a job refuses a catalog skill that needs a seat's secrets", async () => {
  await list("keyed-desk", { secrets: ["KEYED_API_KEY"] });
  const client = await d.client(20_000_000n);
  const res = await d.post("/v1/quotes", job(client.address, (await d.client()).address, { skills: ["keyed-desk"] }));
  assert.equal(res.status, 400);
  assert.deepEqual(await body(res), { error: "skill_needs_secrets", detail: "keyed-desk needs a secret, such as an API key, which only a monthly seat can hold. Take a seat to use it, or pick other skills for the job." });
});

test("a newer version listed after the quote leaves the quoted one in place, and a withdrawn skill stops the hire before anything is recorded", async () => {
  await list("reef-ledger");
  const client = await d.client(20_000_000n);
  const reviewer = (await d.client()).address;
  const q = await d.quote(job(client.address, reviewer, { skills: ["reef-ledger"] }));
  await list("reef-ledger", { version: "2.0.0" });
  assert.equal(d.catalog.get("reef-ledger")!.version, 2);
  const kept = await d.quote(job(client.address, reviewer, { skills: ["reef-ledger"] }));
  assert.equal(termsSchema.parse(kept.terms).catalog![0]!.version, 2, "a new quote names the version listed now");
  const accepted = await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(client, q) });
  assert.ok(accepted.status < 300, `the version quoted is still offered: ${await accepted.clone().text()}`);

  await withdraw("reef-ledger");
  const refused = await d.post(`/v1/quotes/${kept.quoteId}/accept`, { signature: await d.sign(client, kept) });
  assert.equal(refused.status, 409);
  assert.deepEqual(await body(refused), { error: "skill_changed", detail: "This quote names the catalog skill reef-ledger, which was withdrawn from the catalog. Nothing was recorded or charged. Ask for a new quote without it." });
  assert.equal(d.store.tasks.forQuote(kept.quoteId), undefined, "nothing recorded");
});

test("a job's skills leave the desk's plan for the agent's queue as it is", async () => {
  const client = await d.client(30_000_000n);
  const reviewer = (await d.client()).address;
  const first = await d.quote(job(client.address, reviewer));
  const taken = await d.post(`/v1/quotes/${first.quoteId}/accept`, { signature: await d.sign(client, first) });
  assert.ok(taken.status < 300, await taken.clone().text());
  // Funded and started, the job reserves the agent until a set time: its start plus a whole run.
  const held = d.store.tasks.forQuote(first.quoteId)!.id;
  d.store.tasks.update(held, { funded_at: now() });
  d.store.db.prepare("insert into run_usage (task_id, agent_id, turn, at, model, input, output, cache_read, cache_write_5m, cache_write_1h, web_searches, web_fetches, cost_nanos) values (?, ?, 0, ?, 'test', 0, 0, 0, 0, 0, 0, 0, 0)").run(held, poolId, now());
  const due = now() + 3_700;
  const refusal = async (extra: Record<string, unknown>) => {
    const q = await d.quote(job(client.address, reviewer, { deadline: due, ...extra }));
    const res = await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(client, q) });
    assert.equal(res.status, 503);
    return body(res);
  };
  const plain = await refusal({});
  const skilled = await refusal({ skills: ["tide-prices"] });
  assert.equal(plain.error, "agent_unavailable");
  assert.equal(skilled.detail, plain.detail, "the same wait and the same earliest deadline, skills or not");
});
