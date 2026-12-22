import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, erc20Abi, http, parseEther, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { anvilBin, forkEndpoints, forkPatience, startFork, usdgFromWhale } from "../ops/anvil.ts";
import { engagementRegistryAbi } from "../src/abi/engagement-registry.ts";
import { engagementRegistryBytecode } from "../src/abi/engagement-registry.bytecode.ts";
import { CHAIN_ID, IDENTITY_REGISTRY, USDG, chainOf } from "../src/chain.ts";
import { createClient } from "../src/client.ts";
import { loadConfig } from "../src/config.ts";
import { silent } from "../src/log.ts";
import { modelSettings, scriptedDriver } from "../src/model.ts";
import { identityAbi } from "../src/registry.ts";
import { boot } from "../src/server.ts";
import { paymentView } from "../src/settlement.ts";
import { freeForkPort } from "./anvil.ts";

const skip = process.env.SA_FORK_TEST !== "1" && "set SA_FORK_TEST=1 to run shared-budget settlement on a Robinhood Chain fork";
const fresh = () => privateKeyToAccount(generatePrivateKey());

for (const mode of ["pilot", "limited"]) test(`one USDG authorization pays two registered agents and returns change after safe blocks on a Robinhood Chain fork (${mode})`, { skip }, async (t) => {
  const port = await freeForkPort(1);
  // Anvil otherwise recommends a 1 gwei tip, well above the measured Robinhood pilot ceiling.
  const fork = await startFork(anvilBin().path, forkEndpoints(), port, {
    patience: forkPatience(), args: ["--host", "127.0.0.1", "--no-storage-caching", "--accounts", "0", "--disable-min-priority-fee"],
  });
  const rpc = `http://127.0.0.1:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), "sa-specialist-fork-"));
  t.after(() => {
    fork.kill("SIGTERM");
    rmSync(dataDir, { recursive: true, force: true });
  });
  const chain = chainOf(CHAIN_ID, [rpc]);
  const transport = http(rpc, { timeout: 120_000 });
  const reads = createPublicClient({ chain, transport, cacheTime: 0, pollingInterval: 100 });
  const anvil = createTestClient({ mode: "anvil", chain, transport });
  assert.equal(await reads.getChainId(), 4663);
  assert.match(await reads.getCode({ address: USDG }) ?? "", /^0x[0-9a-f]{20,}$/i);
  const fundGas = (address: Address) => anvil.setBalance({ address, value: parseEther("1") });
  const balance = (address: Address) => reads.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [address] });
  const wallet = (id: string) => reads.readContract({ address: IDENTITY_REGISTRY, abi: identityAbi, functionName: "getAgentWallet", args: [BigInt(id)] });
  const advance = () => anvil.mine({ blocks: 80, interval: 0 });
  await advance();
  const deployer = fresh();
  const buyer = fresh();
  const revenue = fresh().address;
  await fundGas(deployer.address);
  const deployed = await createWalletClient({ chain, transport, account: deployer }).deployContract({
    abi: engagementRegistryAbi, bytecode: engagementRegistryBytecode, args: [IDENTITY_REGISTRY],
  });
  const registry = (await reads.waitForTransactionReceipt({ hash: deployed })).contractAddress!;
  const config = loadConfig({
    SA_DATA_DIR: dataDir, SA_DEV: "1", SA_CHAIN_ID: "4663", SA_RPC_URL: rpc, SA_PAY_CHAINS: "4663", SA_CAPS: "[]",
    SA_ENGAGEMENT_REGISTRY: registry, SA_REVENUE_WALLET: revenue, SA_PUBLIC_URL: "http://desk.test",
    SA_IDLE_SEATS: "0", SA_POOL_AGENTS: "2", SA_PRICE_RUN_MINUTE: "0.1", SA_RUN_PAYOUT: "agent", SA_SPECIALIST_FEE_MAX: "5",
    ...(mode === "pilot" ? { SA_RUN_PILOT: buyer.address } : {
      SA_RUN_LIMIT: "1", SA_RUN_MODEL_CAP: "1", SA_TASK_MODEL_CAP: "12.5", SA_MAX_TOKENS_PER_TURN: "8192", SA_MODEL: "claude-sonnet-5-5",
    }),
  });
  const assignment = "Independently verify the difference between 150 and 105 units.";
  const answer = { summary: "The difference is 45 units.", body: "Subtracting 105 from 150 leaves 45 units." };
  const driver = scriptedDriver((prompt) => prompt === assignment
    ? [{ tool: "deliver", input: answer }]
    : [{ tool: "hire_agent", input: {} }, { tool: "deliver", input: { ...answer, stuck: [] } }], { model: config.model.name, maxTokens: modelSettings(config.env).maxTokens });
  const app = await boot(config, {
    driver, scripted: true, logger: silent,
    screen: () => async () => ({ decision: "take", code: "taken", reason: "Fork test.", retryAfter: null }),
    views: () => ({
      agentData: async (agentId) => ({ agentId, identity: { wallet: await wallet(agentId) } }),
      registration: () => null, domainRegistration: () => ({}), agentCard: () => ({}), llmsTxt: () => "", skillMd: () => "",
    }),
  });
  t.after(async () => {
    await app.worker.stop();
    app.store.close();
  });
  await fundGas(app.deskAccount.address);
  await app.pool.keep();
  for (const { wallet } of app.pool.waiting()) await fundGas(wallet);
  await app.pool.keep();
  // A changed measurement refreshes existing agents. New registrations are ordinary pool work.
  for (const agent of app.store.agents.list()) {
    const evidence = JSON.parse(agent.evidence!);
    app.store.agents.setEvidence(agent.agent_id, JSON.stringify({ ...evidence, composeHash: "previous" }));
  }
  await app.pool.keep();
  const [lead, second] = app.pool.all();
  assert.ok(lead && second && app.pool.ready(lead.row) && app.pool.ready(second.row));
  assert.notEqual(lead.id, second.id);
  assert.notEqual(lead.account.address, second.account.address);
  for (const agent of [lead, second]) assert.equal(await wallet(agent.row.agent_id), agent.account.address);
  await usdgFromWhale(rpc, buyer.address, 1_000_000n);
  const balances = () => Promise.all([lead.account.address, second.account.address, buyer.address, app.till.address, revenue].map(balance));
  assert.deepEqual(await balances(), [0n, 0n, 1_000_000n, 0n, 0n]);
  const fetchDesk: typeof fetch = async (input, init) => app.app.fetch(new Request(input, init), { incoming: { socket: { remoteAddress: "203.0.113.9" } } });
  const client = createClient({ desk: config.publicUrl, chainId: CHAIN_ID, rpc, wallet: buyer, fetch: fetchDesk, limit: "1" });
  if (mode === "limited") assert.equal((await client.config()).runMeter?.remaining, 1);
  const { task, hire } = await client.commissionRun({
    product: "run", mode: "task", agent: lead.row.agent_id, client: buyer.address, minutes: 8,
    brief: "Calculate the difference between 150 and 105 units and ask the specialist to verify it.",
    specialist: { agent: second.row.agent_id, fee: "0.2", brief: assignment },
  }, { maxPrice: "1" });
  await app.desk.idle();
  assert.equal(hire.quote.terms.price.amount, "1000000");
  assert.deepEqual(await balances(), [0n, 0n, 0n, 1_000_000n, 0n]);
  const [payment] = app.till.forTask(task.id);
  assert.ok(payment?.settle_tx);
  const view = () => paymentView(app.till.get(payment.id)!);
  await app.worker.tick();
  await app.worker.stop();
  await app.desk.idle();
  const row = app.store.tasks.get(task.id)!;
  assert.equal(row.state, "delivered", row.error ?? "");
  assert.equal(view().state, "releasing");
  assert.equal(app.till.moves(payment.id).length, 0, "funding has not reached the safe head");

  // Keep the real chain ID. Anvil's safe head trails the tip, so each pass confirms the previous transfer.
  for (const [state, released, refunded] of [
    ["releasing", "0", "0"], ["releasing", "100000", "0"], ["refunding", "300000", "0"], ["split", "300000", "700000"],
  ]) {
    await advance();
    await app.till.drive(payment.id);
    const current = view();
    assert.deepEqual([current.state, current.released, current.refunded], [state, released, refunded]);
  }
  await app.till.push();
  assert.equal(app.till.forTask(task.id).length, 1);
  assert.deepEqual(await balances(), [100_000n, 200_000n, 700_000n, 0n, 0n]);
  assert.equal(app.till.specialistBusy(second.row.agent_id), false);
  assert.deepEqual(app.till.moves(payment.id).map((m) => [m.to_address, m.state, m.value]), [
    [lead.account.address, "done", "100000"], [second.account.address, "done", "200000"], [buyer.address, "done", "700000"],
  ]);
  await assert.rejects(client.quote({
    product: "run", mode: "task", agent: lead.row.agent_id, client: buyer.address, minutes: 8,
    brief: "Double-check the reported difference between 150 and 105 units.",
  }), { code: mode === "pilot" ? "pilot_used" : "run_limit" });
  if (mode === "limited") {
    const current = await client.config();
    assert.equal(current.runMeter?.remaining, 0);
  } else {
    const reservations = app.store.db.prepare("select phase, wei, gas.tx from pilot_gas join gas using(wallet, nonce)").all() as { phase: string; wei: number; tx: `0x${string}` }[];
    assert.deepEqual(reservations.map((row) => row.phase).sort(), ["funding", "payout", "payout", "payout", "release", "release", "work"]);
    assert.ok(reservations.reduce((sum, row) => sum + row.wei, 0) <= 80_000_000_000_000);
    for (const row of reservations) {
      const sent = await reads.getTransaction({ hash: row.tx });
      assert.ok(sent.gas * (sent.maxFeePerGas ?? sent.gasPrice!) <= BigInt(row.wei));
    }
  }
  const report = await client.report(task.id, { allowUnattested: true, termsHash: hire.quote.termsHash });
  assert.ok(report.verdict.ok, JSON.stringify(report.verdict));
  for (const check of ["meter", "specialist", "split_receipt"]) {
    assert.ok(report.verdict.checks.some((c) => c.name === check && c.ok), JSON.stringify(report.verdict));
  }
  assert.equal(report.report!.deliverable.specialist?.body, answer.body);
  assert.equal(report.report!.deliverable.paymentId, payment.id);
});
