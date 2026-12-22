import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { canary, receipt } from "../ops/specialist-canary.ts";
import { IDENTITY_REGISTRY } from "../src/chain.ts";
import { createClient, type ReportResult } from "../src/client.ts";
import { AGENT_WALLET, fakeDesk, PROVIDER, recording, REGISTRY, SPECIALIST_WALLET, TILL, registryNode } from "./fake-desk.ts";

const source = "https://www.rfc-editor.org/rfc/rfc2606.txt";
const findings = `Section 2 lists .test, .example, .invalid and .localhost. See ${source}`;
const bytes = new TextEncoder().encode(findings);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const hash = (n: string) => `0x${n.repeat(64)}`;
const checks = ["task", "terms", "envelope", "transcript", "deliverable", "attestation", "engagement", "enclave", "runtime", "intel", "release", "meter", "specialist", "split_receipt"];

function report(id: string, termsHash: string, payer: string) {
  const specialist = { agentId: "13", wallet: SPECIALIST_WALLET };
  return {
    verdict: { ok: true, checks: checks.map(name => ({ name, ok: true })), notChecked: [], failures: [] },
    task: { id, visibility: "public", state: "delivered", payment: {
      payer, state: "split", amount: "1000000", agentWallet: AGENT_WALLET, released: "300000", refunded: "700000",
      settledTx: hash("1"), agentTx: hash("2"), movedTx: hash("4"), specialist: { ...specialist, tx: hash("3"), fee: "200000", paid: "200000" },
    } },
    report: { deliverable: {
      termsHash, taskId: id, agentId: "12", agentWallet: AGENT_WALLET, body: findings,
      specialist: { ...specialist, body: findings, sources: [{ url: source, sha256, truncated: false }] },
      meter: { minutes: 1, perMinute: "100000", charge: "300000", refund: "700000", apiSpend: "0", specialistFee: "200000" },
    } },
  } as unknown as ReportResult;
}

/** The registries the client reads before it signs, naming both workers' wallets. */
const node = await registryNode();
after(() => node.close());

function setup() {
  const desk = fakeDesk({ env: { SA_PRICE_RUN_MINUTE: "0.1", SA_RUN_PAYOUT: "agent", SA_SPECIALIST_FEE_MAX: "5" } });
  const signer = recording(privateKeyToAccount(generatePrivateKey()));
  const env = { SHIPPED_AGENTS_URL: "https://desk.test", SHIPPED_AGENTS_TILL: TILL, SHIPPED_AGENTS_REGISTRY: REGISTRY };
  const log: string[] = [];
  const seen = { rpc: undefined as unknown, loads: 0, workers: [] as string[], reports: 0 };
  const agents = ["12", "13"].map(agentId => ({ agentId, takes: ["run"], free: true }));
  desk.tamper.intercept = req => new URL(req.url).pathname === "/v1/agents" ? Response.json({ agents }) : undefined;
  const config: Record<string, unknown> = { runtime: "tdx", work: "model", takesWork: true };
  desk.tamper.config = current => ({ ...current, ...config });
  const changed: Record<string, unknown> = {};
  const makeClient: typeof createClient = options => ({
    ...createClient({ ...options, rpc: options?.rpc ?? node.url, fetch: desk.fetch }),
    async verifyAgent(agentId) {
      seen.rpc = options?.rpc;
      seen.workers.push(agentId);
      return {
        ok: true, verified: true, agentId, chainId: 4663, registry: REGISTRY, identity: IDENTITY_REGISTRY, provider: PROVIDER,
        wallet: agentId === "12" ? AGENT_WALLET : SPECIALIST_WALLET, quote: { ok: true }, warnings: [], failures: [], report: "",
        ...(agentId === "13" ? changed : {}),
      };
    },
    async waitFor(id, opts) {
      assert.equal(opts?.timeout, 5400);
      const task = report(id, hash("d"), signer.wallet.address).task;
      assert.equal(opts?.until?.({ ...task, payment: { ...task.payment!, state: "refunding" } }), false);
      assert.equal(opts?.until?.({ ...task, state: "failed" }), true);
      assert.equal(opts?.until?.(task), true);
      return task;
    },
    async report(id, opts) {
      seen.reports++;
      assert.equal(opts?.allowUnattested, false);
      assert.equal(options?.wallet, undefined, "a public report needs no wallet");
      return report(id, opts!.termsHash!, signer.wallet.address);
    },
  });
  const run = (args: string[]) => canary(args, {
    env, makeClient, account: async () => { seen.loads++; return signer.wallet; },
    readSource: async () => bytes, log: line => log.push(line),
  });
  return { run, signer, desk, config, changed, agents, seen, log, env };
}

const live = ["--live", "--max", "1", "--pins", "deploy/releases/r1/pins.json"];

test("dry runs verify both workers and the public source without loading a wallet, quoting or paying", async () => {
  const { run, desk, signer, seen, log } = setup();
  await run([]);
  assert.deepEqual(seen, { rpc: undefined, loads: 0, workers: ["12", "13"], reports: 0 });
  assert.equal(signer.signed.length, 0);
  assert.deepEqual(desk.requests.map(r => [r.method, new URL(r.url).pathname]), [["GET", "/v1/config"], ["GET", "/v1/agents"]]);
  assert.deepEqual(JSON.parse(log[0]!), {
    dryRun: true, desk: "https://desk.test", chainId: 4663, lead: "12", specialist: "13", minutes: 8, rateUSDG: "0.1",
    feeUSDG: "0.2", maximumUSDG: "1", visibility: "public", inviteOnly: false, source, sourceHash: sha256,
  });
});

test("incompatible desks, unsupported caps, repeated options and unverified workers stop before the SDK wallet is loaded", async () => {
  for (const args of [["--live"], ["--live", "--max", "1"], [...live, "--max", "1"], ["--live", "--max", "1.000001"], ["--live", "--max", "0.999999"],
    [...live, "--lead", "12", "--specialist", "12"], [...live, "--lead", "014"], [...live, "--lead", "14"], [...live, "--verify", randomUUID()]]) {
    const { run, seen } = setup();
    await assert.rejects(run(args));
    assert.equal(seen.loads, 0);
  }
  for (const bad of [{ chainId: 31337 }, { runtime: "dev" }, { work: "scripted" }, { takesWork: false }, { paused: true }, { runMeter: undefined }, { till: PROVIDER }]) {
    const { run, config, seen } = setup();
    Object.assign(config, bad);
    await assert.rejects(run(live));
    assert.equal(seen.loads, 0);
  }
  for (const bad of [{ quote: null }, { verified: false }, { ok: false }, { wallet: AGENT_WALLET }, { wallet: TILL }, { provider: REGISTRY }, { chainId: 1 }]) {
    const { run, changed, seen } = setup();
    Object.assign(changed, bad);
    await assert.rejects(run(live));
    assert.equal(seen.loads, 0);
  }
});

test("operator limits and the public desk pin survive explicit opt-in", async () => {
  for (const constraint of [{ SHIPPED_AGENTS_MAX_SPEND: "0.999999" }, { SHIPPED_AGENTS_PUBLIC_URL: "https://different.test" }]) {
    const { env, run, seen } = setup();
    Object.assign(env, constraint);
    await assert.rejects(run(live));
    assert.equal(seen.loads, 0);
  }
});

test("the opt-in path uses the SDK's checked quote and one exact payment against an isolated fixture", async () => {
  const { run, desk, signer, seen, log } = setup();
  await run([...live, "--lead", "12", "--specialist", "13"]);
  assert.equal(seen.loads, 1);
  assert.equal(seen.reports, 1);
  assert.equal(desk.payments.length, 1);
  assert.equal(desk.payments[0]!.authorization.value, "1000000");
  assert.equal(desk.payments[0]!.authorization.to!.toLowerCase(), TILL.toLowerCase());
  const quote = [...desk.quotes.values()][0]!;
  assert.equal(quote.terms.meter?.apiBudget, "0");
  assert.equal(quote.terms.meter?.specialist?.fee, "200000");
  assert.equal(quote.terms.visibility, "public");
  assert.match(quote.private!.brief, /hire_agent/);
  assert.ok(quote.private!.specialistBrief!.split(/\s+/).includes(source));
  assert.ok(log.some(line => line.includes("--verify") && line.includes("--terms-hash")));
  assert.ok(!log.join("").toLowerCase().includes(signer.wallet.address.toLowerCase()));
  const summary = JSON.parse(log.at(-1)!);
  assert.equal(summary.verified, true);
  assert.equal(summary.chargedUSDG, "0.3");
  assert.equal(summary.lead.paidUSDG, "0.1");
  assert.equal(summary.specialist.paidUSDG, "0.2");
  assert.equal(summary.refundedUSDG, "0.7");
  assert.equal(summary.refundTx, hash("4"));
});

test("a worker wallet that changes between preflight and quote is refused before funding", async () => {
  const { run, changed, desk } = setup();
  changed.wallet = REGISTRY;
  await assert.rejects(run(live), /differs from the verified workers/);
  assert.equal(desk.payments.length, 0);
});

test("rechecking a public receipt never creates a hire, even if the original workers are busy", async () => {
  const { run, agents, seen, desk } = setup();
  agents.length = 0;
  await run(["--verify", randomUUID(), "--terms-hash", hash("c")]);
  assert.deepEqual(seen, { rpc: undefined, loads: 0, workers: [], reports: 1 });
  assert.equal(desk.quotes.size, 0);
  assert.equal(desk.payments.length, 0);
});

test("incomplete or misdirected payments, missing evidence and unsigned source claims cannot pass", () => {
  const id = randomUUID();
  const terms = hash("d");
  const invalid: ((r: ReportResult) => void)[] = [
    r => { r.verdict.ok = false; },
    r => { r.verdict.notChecked.push({ name: "intel", detail: "unavailable" }); },
    r => { r.verdict.checks = r.verdict.checks.filter(c => c.name !== "split_receipt"); },
    r => { r.task.payment!.specialist!.paid = "0"; },
    r => { r.task.payment!.specialist!.tx = r.task.payment!.agentTx!; },
    r => { r.task.payment!.refunded = "0"; },
    r => { r.task.payment!.payer = PROVIDER; },
    r => { r.report!.deliverable.specialist = undefined; },
    r => { r.report!.deliverable.specialist!.wallet = AGENT_WALLET; },
    r => { r.report!.deliverable.specialist!.sources![0]!.truncated = true; },
    r => { r.report!.deliverable.specialist!.sources![0]!.sha256 = "a".repeat(64); },
    r => { r.report!.deliverable.meter!.apiSpend = "1"; },
    r => { r.report!.deliverable.termsHash = hash("a"); },
  ];
  for (const change of invalid) {
    const result = report(id, terms, REGISTRY);
    change(result);
    assert.throws(() => receipt(result, id, terms, sha256, 1_000_000n, REGISTRY));
  }
});

test("an older public desk can verify both workers but cannot charge for a specialist", async () => {
  const { config, run, log, seen, env } = setup();
  Object.assign(env, { SHIPPED_AGENTS_RPC: "https://one.example, https://two.example" });
  config.runMeter = undefined;
  await assert.rejects(run([]), /does not advertise/);
  assert.deepEqual(seen.rpc, ["https://one.example", "https://two.example"]);
  assert.deepEqual(seen.workers, ["12", "13"]);
  assert.equal(JSON.parse(log[0]!).specialists, false);
  assert.equal(seen.loads, 0);
});
