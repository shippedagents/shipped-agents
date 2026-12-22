import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, defineChain, http, keccak256, parseEther, parseTransaction, type Abi, type Address, type Hash, type PrivateKeyAccount, type PublicClient, type Transport } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { anvilBin, forkEndpoints, forkPatience, startFork } from "../ops/anvil.ts";
import { gasBook } from "../src/accounts.ts";
import { engagementRegistryBytecode } from "../src/abi/engagement-registry.bytecode.ts";
import { engagementRegistryAbi } from "../src/abi/engagement-registry.ts";
import { agentPool } from "../src/agents.ts";
import { CHAIN_ID, IDENTITY_REGISTRY, meterSends, queued, type Chains } from "../src/chain.ts";
import { EVIDENCE_FORMAT, evidenceHashOf, sha256Hex } from "../src/evidence.ts";
import { openPause } from "../src/pause.ts";
import { bindingOf, freshNonce, providerTypedData, readRegistry, registerAgent, sender, writeRegistry } from "../src/registry.ts";
import { releaseGas } from "../src/release-gas.ts";
import { readersOf } from "../src/release-proof.ts";
import { reconcileRenewal } from "../src/release-reconcile.ts";
import { releaseStart } from "../src/release-start.ts";
import { openStore, type Store } from "../src/store.ts";
import { freeForkPort } from "./anvil.ts";

/**
 * A measured fleet renewal on an anvil fork of Robinhood Chain, with the real identity registry, a fresh Engagement
 * Registry and fresh keys only (anvil's default accounts carry delegations on this chain). The fork starts where the
 * desk stopped: two agents renewed under the measurement that stopped, a third agent's proof reserved at the next nonce,
 * refused by the node and never seen again, and the rest still on the measurement before. The recovery release runs at
 * the production per-transaction cap. It frees that nonce on two readers, takes a base fee spike past the cap in the
 * middle of the renewal (the node refuses the proof in flight, and the renewal holds rather than bid past the cap until
 * the fee falls), stops after a proof landed and before it was recorded, and on its next boot carries on from there
 * without sending any landed proof again. Off unless SA_FORK_TEST=1.
 */
const enabled = process.env.SA_FORK_TEST === "1";
const skip = !enabled && "set SA_FORK_TEST=1 to run the renewal on a fork of Robinhood Chain";
const BASE = 20_030_000n;
const r20 = sha256Hex("measurement before the first renewal") as Hash;
const r21 = sha256Hex("measurement of the renewal that stopped") as Hash;
const live = sha256Hex("measurement of the recovery release") as Hash;
const publicUrl = "https://desk.example";
const POOL = 2;
/** The per-transaction cap the recovery release runs with. */
const TX_WEI = 6_000_000_000_000n;
const AGENTS = 8;

let anvil: ChildProcess | undefined;
let ticker: NodeJS.Timeout | undefined;
const dirs: string[] = [];

test("the renewal recovers from a refused nonce, holds through a fee spike past its cap, and resumes after a restart without sending a proof twice", { skip, timeout: 900_000 }, async () => {
  const port = await freeForkPort(1);
  // Fresh keys only, and the chain's own fee level; blocks keep coming so two readers can agree on a block behind the head.
  anvil = await startFork(anvilBin().path, forkEndpoints(), port, { patience: forkPatience(), args: ["--no-storage-caching", "--accounts", "0", "--hardfork", "cancun", "--base-fee", String(BASE), "--no-priority-fee"] });
  const urls = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  const chain = defineChain({ id: CHAIN_ID, name: "fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: urls } } });
  const reads = createPublicClient({ chain, transport: http(urls[0]), pollingInterval: 100 }) as PublicClient;
  const node = createTestClient({ chain, mode: "anvil", transport: http(urls[0]) });
  let base = BASE;
  ticker = setInterval(() => {
    void node.request({ method: "anvil_setNextBlockBaseFeePerGas", params: [`0x${base.toString(16)}`] } as never).then(() => node.mine({ blocks: 1 })).catch(() => {});
  }, 400);

  const fresh = () => privateKeyToAccount(generatePrivateKey());
  const fund = (account: PrivateKeyAccount) => node.setBalance({ address: account.address, value: parseEther("1") });
  const plain = (account: PrivateKeyAccount) => createWalletClient({ account, chain, transport: http(urls[0]) });
  const desk = fresh();
  await fund(desk);
  const deployer = fresh();
  await fund(deployer);
  const deployed = await plain(deployer).deployContract({ abi: engagementRegistryAbi as Abi, bytecode: engagementRegistryBytecode, args: [IDENTITY_REGISTRY] } as never);
  const registry = (await reads.waitForTransactionReceipt({ hash: deployed })).contractAddress!;
  const deskSend = writeRegistry(sender(reads, plain(desk), desk), registry);

  // The fleet: agents registered on the real identity registry, each naming the desk its provider.
  const doc = (agentId: bigint, wallet: Address, composeHash: Hash) => JSON.stringify({ format: EVIDENCE_FORMAT, type: "tdx", chainId: CHAIN_ID,
    identityRegistry: IDENTITY_REGISTRY, agentId: String(agentId), agentWallet: wallet, binding: bindingOf(CHAIN_ID, IDENTITY_REGISTRY, agentId, wallet), composeHash, createdAt: Math.floor(Date.now() / 1000) });
  const uri = (agentId: bigint) => `${publicUrl}/agents/${agentId}/evidence.json`;
  const fleet: { id: bigint; wallet: Address; evidence: string }[] = [];
  for (let i = 0; i < AGENTS; i++) {
    const owner = fresh();
    await fund(owner);
    const { agentId: id } = await registerAgent(sender(reads, plain(owner), owner), IDENTITY_REGISTRY, "");
    const nonce = freshNonce();
    const deadline = (await reads.getBlock()).timestamp + 3_600n;
    const signature = await desk.signTypedData(providerTypedData(CHAIN_ID, registry, { agentId: id, provider: desk.address, owner: owner.address, nonce, deadline }));
    await writeRegistry(sender(reads, plain(owner), owner), registry).setProvider(id, desk.address, nonce, deadline, signature);
    const evidence = doc(id, owner.address, r20);
    await deskSend.setRuntime(id, "tdx", r20, uri(id), evidenceHashOf(evidence));
    fleet.push({ id, wallet: owner.address, evidence });
  }
  // The renewal that stopped: the first two agents' proofs landed under its measurement.
  for (const agent of fleet.slice(0, 2)) {
    agent.evidence = doc(agent.id, agent.wallet, r21);
    await deskSend.setRuntime(agent.id, "tdx", r21, uri(agent.id), evidenceHashOf(agent.evidence));
  }
  const stopped = await reads.getTransactionCount({ address: desk.address, blockTag: "latest" });
  assert.equal(await reads.getTransactionCount({ address: desk.address, blockTag: "pending" }), stopped);

  const dir = mkdtempSync(join(tmpdir(), "sa-renewal-fork-"));
  dirs.push(dir);
  let store = openStore(dir);
  store.tx(() => {
    fleet.forEach((agent, i) => {
      store.agents.add({ agent_id: String(agent.id), wallet: agent.wallet, key_name: `agent-${i}`, status: "idle", kind: i < POOL ? "pool" : "seat" });
      store.agents.setEvidence(String(agent.id), agent.evidence);
    });
  });
  // The third agent's proof as the stopped desk left it: reserved and booked at the next nonce, never on chain.
  gasBook(store.db);
  const lost = keccak256(`0x${"ab".repeat(32)}`);
  const third = fleet[2]!;
  store.db.exec(`create table release_window (slot integer primary key check (slot = 1), measurement text not null, first_nonce integer not null);
    create table release_handback (slot integer primary key check (slot = 1), measurement text not null);
    create table release_gas (agent_id text primary key, nonce integer not null unique, call text not null, evidence text not null,
      kind text not null, gas integer not null check (gas > 0), wei integer not null check (wei > 0));`);
  store.db.prepare("insert into release_window values (1, ?, ?)").run(r21, stopped - 2);
  store.db.prepare("insert into release_gas values (?, ?, 'call', ?, 'eip1559', 90702, ?)").run(String(third.id), stopped, doc(third.id, third.wallet, r21), 90_702n * 20_000_000n);
  store.db.prepare("insert into gas (chain_id, tx, wallet, nonce, purpose, agent_id, state, at) values (?, ?, ?, ?, 'evidence', ?, 'sent', ?)")
    .run(CHAIN_ID, lost, desk.address.toLowerCase(), stopped, String(third.id), Math.floor(Date.now() / 1000) - 3_600);

  // The desk's sends: the base fee spikes as one proof reaches the node, and a later one lands while the desk stops.
  let sends = 0;
  let spiked = 0n;
  let inFlight = 0n;
  let spikeAt = 2;
  let stopAt = 5;
  const halted = new Promise<never>(() => {});
  const transport: Transport = (options) => {
    const inner = http(urls[0])(options);
    return { ...inner, async request(args: { method: string }, opts?: unknown) {
      if (args.method !== "eth_sendRawTransaction") return inner.request(args as never, opts as never);
      sends += 1;
      if (sends === spikeAt) {
        // As this proof reaches the node the base fee jumps past what the per-transaction cap lets any proof bid, and
        // stays up for a few seconds.
        const signed = parseTransaction((args as unknown as { params: [`0x${string}`] }).params[0]);
        inFlight = signed.maxFeePerGas!;
        spiked = TX_WEI / signed.gas! + 1n;
        base = spiked;
        await node.request({ method: "anvil_setNextBlockBaseFeePerGas", params: [`0x${spiked.toString(16)}`] } as never);
        setTimeout(() => (base = BASE), 6_000);
      }
      const result = await inner.request(args as never, opts as never);
      if (sends === stopAt) return halted;
      return result;
    } } as ReturnType<Transport>;
  };
  const chains: Chains = { chain, urls, reads, writer: (account) => createWalletClient({ account: account.type === "local" ? queued(account) : account, chain, transport }) };
  const readers = () => readersOf(urls);
  const config = {
    publicUrl, engagementRegistry: registry, dev: false, paused: true, chainId: CHAIN_ID, runPilot: null, poolAgents: POOL, idleSeats: 0, maxSeats: AGENTS - POOL, caps: [], prices: {},
    env: { SA_RELEASE_GAS: JSON.stringify({ firstNonce: stopped, wallet: desk.address, registry, previous: [r20, r21], agents: AGENTS, wallets: AGENTS + 2,
      capWei: "2529900000000000", txWei: String(TX_WEI) }) },
  };
  const enclave = { mode: "tdx" as const, composeHash: live, evidence: async ({ agentId, agentWallet }: { agentId: bigint; agentWallet: Address }) => doc(agentId, agentWallet, live) };
  const sha = "c".repeat(64);
  const bootDesk = async (db: Store) => {
    const gas = gasBook(db.db);
    const guard = releaseGas(db, reads, desk.address, config as never, enclave)!;
    const reconcile = () => reconcileRenewal(guard, readers(), { desk: desk.address, registry, quiet: 300 });
    const renewal = releaseStart(guard, db, live, { pool: POOL, reconcile })!;
    meterSends({ ...gas.meter, prepare: renewal.prepare });
    const pool = agentPool({ config: config as never, chains, keys: {} as never, enclave: enclave as never, store: db, desk, release: guard, renewal, reconcile, readers });
    await renewal.verify(async () => ({ statement: { format: "shipped-agents/backup-check/v1", sha256: sha, backupAt: Math.floor(Date.now() / 1000), wallets: AGENTS + 2, files: 1, nonce: "a".repeat(32) }, proof: { type: "tdx", quote: "0x01", attestation: "0x01" } }) as never)(new Request("https://desk.example"));
    return { guard, renewal, pool };
  };

  try {
    const first = await bootDesk(store);
    // The operator's reconcile frees the stopped desk's reservation: no reader shows the nonce used or the proof held.
    const report = await first.renewal.reconcile();
    assert.deepEqual([report.latest, report.pending, report.freed.map((f) => [f.nonce, f.agentId])], [stopped, [stopped, stopped], [[stopped, String(third.id)]]]);
    first.renewal.start(sha);
    // The pass stops as the fifth proof reaches the node: it lands, and the desk never hears back.
    // Passes go on until the fifth proof reaches the node: it lands, and the desk never hears back.
    const deadline = Date.now() + 240_000;
    const stopped$ = async () => {
      while (sends < stopAt && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
    };
    let heldDuringSpike: string[] | null = null;
    let signedDuringSpike = -1;
    while (sends < stopAt && Date.now() < deadline) {
      const ended = await Promise.race([first.pool.keep().then(() => true), stopped$().then(() => false)]);
      if (ended && heldDuringSpike === null) {
        heldDuringSpike = first.pool.failing().map((f) => f.agentId);
        const caught = first.guard.versionsAt(stopped + 1).find((v) => v.state === "refused");
        signedDuringSpike = caught ? first.guard.versionsFor(caught.agent_id).length : -1;
      }
      if (ended) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.equal(sends, stopAt);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const refused = first.guard.versionsAt(stopped + 1).filter((v) => v.state === "refused" || v.state === "dropped");
    assert.equal(refused.length, 1, "the proof sent into the spike was refused at its nonce");
    assert.equal(refused[0]!.wei / BigInt(refused[0]!.gas), inFlight);
    const spikedAgent = refused[0]!.agent_id;
    assert.ok(heldDuringSpike?.includes(spikedAgent), "while the base fee sat past the cap the renewal held that proof");
    assert.equal(signedDuringSpike, 1, "and signed nothing more for it while the fee sat past the cap");
    const landedBeforeStop = store.agents.list().filter((r) => JSON.parse(r.evidence!).composeHash === live).length;
    assert.equal(landedBeforeStop, 3, "three proofs recorded before the stop; the fourth landed unrecorded");

    // A restart: a new boot over the same data directory, which needs the operator's start again.
    store.close();
    store = openStore(dir);
    spikeAt = 0;
    stopAt = 0;
    const second = await bootDesk(store);
    assert.equal(second.renewal.enabled(), false);
    second.renewal.start(sha);
    await second.pool.keep();
    assert.deepEqual(second.pool.failing(), []);

    const registryReads = readRegistry(reads, registry);
    for (const agent of fleet) {
      const row = store.agents.get(String(agent.id))!;
      const runtime = await registryReads.runtimeOf(agent.id);
      assert.equal(JSON.parse(row.evidence!).composeHash, live);
      assert.equal(runtime?.measurement, live);
      assert.equal(runtime?.evidenceHash, evidenceHashOf(row.evidence!));
    }
    // Every agent's proof went out once: the refused one took no nonce, and the unrecorded one was not sent again.
    const mined = await reads.getTransactionCount({ address: desk.address, blockTag: "latest" });
    assert.equal(mined, stopped + AGENTS);
    const versions = second.guard.versionsFor(spikedAgent);
    assert.equal(versions.length, 2, "the agent caught in the spike was sent again once, after the fee fell");
    const rebid = versions.find((v) => v.state === "mined")!;
    assert.ok(rebid.wei / BigInt(rebid.gas) < spiked);
    for (let n = stopped; n < stopped + AGENTS; n++) for (const v of second.guard.versionsAt(n)) assert.ok(v.wei <= TX_WEI, "no version past the per-transaction cap");
    const status = second.renewal.status();
    assert.equal(status.renewed, AGENTS);
    assert.deepEqual(status.open, []);
    assert.ok(BigInt(status.spentWei) <= 2_529_900_000_000_000n);
    assert.equal(status.complete, true);
    const pause = openPause(store.db);
    pause.pause("release");
    assert.ok(second.renewal.finish(pause.resume));
    assert.equal(second.guard.handedBack(live), true);
    console.log(`renewal fork: ${AGENTS} proofs from nonce ${stopped}, spent ${status.spentWei} wei of a ${status.capWei} cap, held through a spike to ${spiked} wei past the ${TX_WEI} wei cap, landed at ${rebid.wei / BigInt(rebid.gas)} once it fell`);
  } finally {
    meterSends(null);
    store.close();
  }
});

after(() => {
  if (ticker) clearInterval(ticker);
  anvil?.kill("SIGTERM");
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

before(() => {});
