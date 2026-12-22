import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createTestClient, createWalletClient, erc20Abi, http, parseEther } from "viem";
import { deedsAbi } from "@shippedcalls/sdk";
import { gasBook } from "../src/accounts.ts";
import type { Agent } from "../src/agents.ts";
import { DEEDS, queued, USDG } from "../src/chain.ts";
import { ledger } from "../src/ledger.ts";
import { scriptedDriver } from "../src/model.ts";
import { bondPool, type BondPool } from "../src/pool/pool.ts";
import { witness } from "../src/pool/witness.ts";
import { termsOf } from "../src/quote.ts";
import { createWorker } from "../src/worker.ts";
import { readsOf, withDeeds, type Deed } from "./deeds.ts";
import { until } from "./desk-world.ts";
import { hireWorld } from "./hire-world.ts";

const price = 100_000_000n;
const full = 10_000_000n;

for (const pooled of [false, true]) {
  test(`a fully repaid bond funds another hire the same day with ${pooled ? "the pool" : "the agent wallet"}`, async t => {
    // A new local chain reuses the registrar address. Let its prior send leave the process-wide nonce queue.
    if (pooled) {
      const wall = Date.now;
      t.mock.method(Date, "now", () => wall() + 61_000);
    }
    let pool: BondPool | null = null;
    const h = await hireWorld({
      env: { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "500", SA_HIRE_MIN: "100", SA_HIRE_BOND_CAP: "10", SA_BOND_DAY: "10.5", SA_CAPS: "[]", SA_BOND_POOL: pooled ? "1" : "0" },
      bondPool: pooled ? {
        room: (...args) => pool!.room(...args), networkFee: n => pool!.networkFee(n), promised: job => pool!.promised(job),
        fuel: (...args) => pool!.fuel(...args), bonding: (...args) => pool!.bonding(...args),
      } : null,
    });
    t.after(() => h.stop());
    const { agent, agentId, store, config, policy, books, enclave } = h;
    const { clientA: buyer, clientB: reviewer, owner: successor, wallet } = h.w.accounts;
    const local = { chain: h.chains.chain, transport: http(h.w.url) };
    const anvil = createTestClient({ mode: "anvil", ...local });
    if (pooled) await anvil.increaseTime({ seconds: 61 });
    const deeds = new Map<string, Deed>();
    const chains = { ...h.chains, reads: readsOf(withDeeds(h, deeds)) };
    const gas = gasBook(store.db);
    const jobs = h.jobs.get(agentId)!;
    const current = () => ({ id: BigInt(agentId), row: store.agents.get(agentId)!, account: agent, shipped: { jobs } }) as unknown as Agent;
    const agents = { get: current, all: () => [current()], waiting: () => [], rotating: (id: string) => h.rotating.has(id) };
    await h.mint(buyer.address, 4n * price);
    if (pooled) {
      const journal = ledger(join(h.dataDir, "pool-journal.jsonl"));
      t.after(() => journal.close());
      await h.pay(wallet.address, await h.balance(agent.address));
      pool = bondPool({
        config, chains, store, books, agents, policy, gas, journal, account: queued(wallet),
        settings: { bondMax: full, openBonds: 10, dayOut: 10n * full, dayEth: parseEther("1"), headroom: 3n * full, swap: 5_000_000n, clientOpen: 1, firstWaiting: 5 },
        witness: witness([h.w.reads, chains.reads], { chainId: config.chainId, token: USDG }),
        termsOf: task => termsOf(store.quotes.get(task.quote_id)!), needs: async () => [], desk: h.w.accounts.desk.address,
      });
    }
    const worker = createWorker({
      pause: null,
      config, chains, store, pool: agents, books, policy, enclave, gas, bondPool: pool, hooks: h.desk.hooks,
      driver: scriptedDriver(() => [{ tool: "deliver", input: { summary: "The scan is done.", body: "# Scan\n\nThe five sellers, with sources.", stuck: [] } }]),
      skills: () => ({ prompt: "", active: [] }), products: () => [], seatGate: () => ({ left: () => 0n, stop: () => null, release: () => {} }),
    });
    const request = { product: "job", amount: "100", client: buyer.address, reviewer: reviewer.address, title: "Market scan", brief: "List the five largest sellers on Base with sources.", deadline: Math.floor(Date.now() / 1000) + 7 * 86400 };
    const capacity = async () => {
      await pool?.refresh();
      await h.desk.refreshJobFunds();
      return h.desk.capacity(price, full).agents;
    };

    // The local chain runs the engagement and USDG contracts. Model the job registry's replies at each block.
    async function hire(bond: bigint) {
      const quote = await h.quote(request);
      const signature = await h.sign(buyer, quote);
      const accept = () => h.post(`/v1/quotes/${quote.quoteId}/accept`, { signature });
      const reply = await accept();
      assert.ok(reply.ok, await reply.clone().text());
      const { task: { id } } = await reply.json() as { task: { id: string } };
      const task = () => store.tasks.get(id)!;
      await until(() => task().state === "awaiting_funds", "job opening");
      const job = task().job_id!;
      assert.equal(termsOf(store.quotes.get(quote.quoteId)!).review?.workerBond, String(bond));
      await h.pay(DEEDS, price, buyer);
      const deed: Deed = { status: 1, ruling: 0, remainderBps: 0, client: buyer.address, reviewer: reviewer.address, balance: price };
      deeds.set(job, deed);
      let owed = 0n;
      Object.assign(jobs, {
        get: async (jobId: string) => {
          const d = deeds.get(jobId)!;
          const state = d.status === 4 ? "paid" : d.balance < price + bond ? "awaiting_bond" : "in_progress";
          return { id: jobId, state, funded: state !== "awaiting_bond", escrow: String(d.balance), deadline: request.deadline };
        },
        postBond: async () => {
          const { tx } = await h.pay(DEEDS, bond);
          deed.balance += bond;
          return { id: job, amount: String(bond), tx: { hash: tx } };
        },
        evidence: async () => ({ tx: { hash: await h.postDelivered(id) } }),
        owed: async () => String(owed),
        collect: async () => {
          await anvil.impersonateAccount({ address: DEEDS });
          await anvil.setBalance({ address: DEEDS, value: parseEther("1") });
          const hash = await createWalletClient({ ...local, account: DEEDS }).writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [agent.address, owed] });
          assert.equal((await h.w.reads.waitForTransactionReceipt({ hash })).status, "success");
          owed = 0n;
          return { tx: { hash } };
        },
      });
      await worker.tick();
      assert.equal(task().state, "delivered");
      assert.equal(deed.balance, price + bond);
      return { id, task, accept, async approve() {
        const hash = await createWalletClient({ ...local, account: reviewer }).writeContract({ address: DEEDS, abi: deedsAbi, functionName: "rule", args: [BigInt(job), 10_000, "Accepted"] });
        const receipt = await h.w.reads.waitForTransactionReceipt({ hash });
        assert.equal(receipt.status, "success");
        Object.assign(deed, { status: 4, ruling: 1, remainderBps: 10_000, at: receipt.blockNumber });
        owed = deed.balance - deed.balance / 100n;
        await worker.tick();
        assert.equal(task().state, "paid");
        assert.equal(task().released_at, null);
      } };
    }

    assert.equal(await capacity(), 1);
    if (pooled) {
      const first = await hire(0n);
      await first.approve();
      await anvil.mine({ blocks: 25 });
      await worker.tick();
      assert.equal(first.task().earned, 1);
      assert.equal(await capacity(), 1);
    }
    const firstBonded = await hire(full);
    assert.equal(await capacity(), 0, "delivered and awaiting review");
    assert.equal((await h.post("/v1/quotes", request)).status, 503);
    await firstBonded.approve();
    assert.equal(await capacity(), 0, "acceptance is not deep enough");
    await anvil.mine({ blocks: 25 });
    await worker.tick();
    assert.ok(firstBonded.task().released_at);
    assert.equal(gas.settlement(firstBonded.id)?.bondBack, full);
    const book = books(agentId);
    const head = book.head();
    await worker.tick();
    assert.equal(book.head(), head, "settlement replay moves no money");
    assert.equal(await capacity(), 1);
    h.rotating.add(agentId);
    assert.equal(await capacity(), 0);
    const key = store.agents.get(agentId)!.key_name;
    await h.mint(successor.address, 4n * full);
    store.agents.rekey(agentId, successor.address, "replacement");
    h.rotating.delete(agentId);
    assert.equal(await capacity(), 0, "a funded replacement cannot claim another wallet's return");
    store.agents.rekey(agentId, agent.address, key);
    assert.equal(((await (await firstBonded.accept()).json()) as { task: { id: string } }).task.id, firstBonded.id);
    assert.equal(await capacity(), 1);
    await hire(full);
    assert.equal(await capacity(), 0, "the second bond is still out");
    const posted = book.payments(e => e.kind === "bond");
    assert.deepEqual(posted.map(b => [b.status, b.amount]), [["settled", String(full)], ["settled", String(full)]]);
  });
}
