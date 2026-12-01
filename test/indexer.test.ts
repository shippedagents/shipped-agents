import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createPublicClient, http, type Address, type PublicClient } from "viem";
import { chainOf } from "../src/chain.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { indexer, ranges, shippedRecords } from "../src/indexer.ts";
import { world, type World } from "./anvil.ts";
import { addAgentWith, identityEvents } from "./record-world.ts";

let w: World;
let agentId: bigint;

before(async () => {
  w = await world();
  agentId = await w.addAgent(w.accounts.agent);
  await w.attest(agentId, w.accounts.agent.address, "https://example.test/agents/1/evidence.json");
  await w.hire(agentId, w.accounts.clientA, 30n * 86_400n);
  const second = await w.hire(agentId, w.accounts.clientB, 7n * 86_400n);
  await w.end(second);
});

after(() => w?.stop());

/** The public client, with calls to `method` recorded and the first `failures` of them refused. */
function flaky(reads: PublicClient, failures = 0, message = "query exceeds max block range", method: "getLogs" | "getBlock" = "getLogs") {
  const ranges: [bigint, bigint][] = [];
  let left = failures;
  const proxy = new Proxy(reads, {
    get(target, prop, receiver) {
      if (prop !== method) return Reflect.get(target, prop, receiver);
      return async (args: { fromBlock: bigint; toBlock: bigint }) => {
        if (method === "getLogs") ranges.push([args.fromBlock, args.toBlock]);
        if (left-- > 0) throw new Error(message);
        return (target[method] as (a: unknown) => Promise<unknown>)(args);
      };
    },
  });
  return { reads: proxy, ranges };
}

const fast = { backoffMs: 1, sleep: async () => {} };

test("indexes every registry event in small ranges and resumes from its cursor", async () => {
  const db = new DatabaseSync(":memory:");
  const { reads, ranges } = flaky(w.reads);
  const index = indexer({ db, reads, registry: w.registry, chunk: 3n, maxChunk: 3n, confirmations: 0n });

  const first = index.sync();
  assert.equal(index.sync(), first, "a second call joins the pass in flight");
  const { events, done } = await first;
  assert.equal(events, 5);
  assert.equal(done, true);
  assert.ok(ranges.length > 2 && ranges.every(([from, to]) => to - from < 3n));

  const [a, b] = index.engagements(agentId);
  assert.equal(a?.client, w.accounts.clientA.address);
  assert.equal(a?.endedAt, null);
  assert.equal(b?.client, w.accounts.clientB.address);
  assert.equal(b?.endedBy, w.accounts.desk.address);
  assert.ok(b && b.end > 0n && b.endedAt !== null);

  const opened = index.events(agentId, "EngagementOpened")[0]!;
  const block = await w.reads.getBlock({ blockNumber: BigInt(opened.block) });
  assert.equal(opened.at, Number(block.timestamp));
  assert.equal(a?.openedAt, Number(block.timestamp));

  assert.equal(index.latestRuntime(agentId)?.evidenceURI, "https://example.test/agents/1/evidence.json");
  assert.deepEqual(index.events(agentId).map((e) => e.name), ["ProviderSet", "RuntimeSet", "EngagementOpened", "EngagementOpened", "EngagementEnded"]);

  const summary = index.agent(agentId)!;
  assert.equal(summary.provider, w.accounts.desk.address);
  assert.equal(summary.engagements, 2);
  assert.equal(summary.clients, 2);
  assert.ok(summary.runtimeAt !== null && summary.runtimeVoidAt === null);

  assert.equal((await index.sync()).events, 0);
  await w.hire(agentId, w.accounts.clientB, 0n);
  assert.equal((await index.sync()).events, 1);
  assert.equal(index.engagements(agentId).at(-1)?.end, 0n);

  const reopened = indexer({ db, reads: w.reads, registry: w.registry, confirmations: 0n });
  assert.equal(reopened.cursor(), index.cursor());
  assert.equal((await reopened.sync()).events, 0);
  assert.equal(reopened.engagements(agentId).length, 3);
});

test("halves the range on a refusal, uses the range an error states, and grows back", async () => {
  const db = new DatabaseSync(":memory:");
  const { reads, ranges: seen } = flaky(w.reads, 2);
  const index = indexer({ db, reads, registry: w.registry, chunk: 8n, maxChunk: 8n, confirmations: 0n, ...fast });
  await index.sync();
  assert.equal(seen[2]![1] - seen[2]![0], 1n, "two refusals take a range of 8 down to 2");
  assert.equal(index.engagements(agentId).length, 3);
  assert.equal(index.events(agentId).length, 6);

  const walker = ranges({ chunk: 1_000n, max: 4_000n, ...fast });
  const spans: bigint[] = [];
  let refuse = 2;
  const messages = ["eth_getLogs is limited to a 100 block range", "Log response size exceeded. This range should work: [0x10, 0x2f]"];
  await walker.walk(0n, 10_000n, async (from, to) => {
    if (refuse > 0) throw new Error(messages[2 - refuse--]);
    spans.push(to - from + 1n);
  }, () => {});
  assert.equal(spans[0], 32n, "a stated limit, then a suggested range");
  assert.ok(spans.some((s) => s === 64n), "the span doubles after a run of successes");
  assert.ok(spans.every((s) => s <= 4_000n));
});

test("waits out a throttled RPC without shrinking the range", async () => {
  const delays: number[] = [];
  const walker = ranges({ chunk: 500n, max: 500n, backoffMs: 100, sleep: async (ms) => void delays.push(ms) });
  const spans: bigint[] = [];
  let refuse = 1;
  await walker.walk(0n, 999n, async (from, to) => {
    if (refuse-- > 0) throw new Error("HTTP 429 Too Many Requests");
    spans.push(to - from + 1n);
  }, () => {});
  assert.deepEqual(spans, [500n, 500n]);
  assert.ok(delays[0]! >= 320, "a throttle waits four times the base backoff");
});

test("a failure part-way through a chunk writes nothing for it, and the next pass leaves no gap", async () => {
  const db = new DatabaseSync(":memory:");
  const { reads } = flaky(w.reads, 100, "upstream timeout", "getBlock");
  const broken = indexer({ db, reads, registry: w.registry, chunk: 4n, maxChunk: 4n, confirmations: 0n, retries: 1, ...fast });
  await assert.rejects(broken.sync());
  assert.equal(broken.cursor(), 0n);
  assert.equal(broken.events(agentId).length, 0);
  assert.match(broken.status().lastError ?? "", /timeout/);

  const healthy = indexer({ db, reads: w.reads, registry: w.registry, chunk: 4n, maxChunk: 4n, confirmations: 0n });
  await healthy.sync();
  const clean = indexer({ db: new DatabaseSync(":memory:"), reads: w.reads, registry: w.registry, confirmations: 0n });
  await clean.sync();
  assert.deepEqual(healthy.events(agentId), clean.events(agentId));
});

test("gives up after its retries without printing the RPC URL", async () => {
  const db = new DatabaseSync(":memory:");
  const { reads } = flaky(w.reads, 100, `request to ${w.url} failed`);
  const index = indexer({ db, reads, registry: w.registry, confirmations: 0n, retries: 2, ...fast });
  await assert.rejects(index.sync(), (error: Error) => !error.message.includes(w.url) && error.message.includes("[url]"));
  assert.equal(index.cursor(), 0n);
});

test("starts at the configured block, reports progress and keeps each pass bounded", async () => {
  assert.equal(loadConfig({ ...DEV_PRICES }).registryFromBlock, 0n);
  assert.equal(loadConfig({ ...DEV_PRICES, SA_REGISTRY_FROM_BLOCK: "123" }).registryFromBlock, 123n);
  assert.throws(() => loadConfig({ ...DEV_PRICES, SA_REGISTRY_FROM_BLOCK: "-1" }), /block number/);

  const head = await w.reads.getBlockNumber();
  const late = indexer({ db: new DatabaseSync(":memory:"), reads: w.reads, registry: w.registry, fromBlock: head, confirmations: 0n });
  await late.sync();
  assert.deepEqual(late.events(agentId).map((e) => e.name), ["EngagementOpened"]);

  const progress: number[] = [];
  const bounded = indexer({ db: new DatabaseSync(":memory:"), reads: w.reads, registry: w.registry, chunk: 2n, maxChunk: 2n, confirmations: 0n, maxPassMs: 0 });
  assert.equal(bounded.lag(), null);
  const first = await bounded.sync({ onProgress: (p) => progress.push(p.done) });
  assert.equal(first.done, false, "a pass with no time left stops after one chunk");
  assert.ok(bounded.status().catchingUp);
  assert.ok((bounded.lag() ?? 0n) > 0n);
  const end = await bounded.catchUp({ onProgress: (p) => progress.push(p.done) });
  assert.equal(end.done, true);
  assert.equal(progress.at(-1), 1);
  assert.ok(progress.every((p, i) => i === 0 || p >= progress[i - 1]!));
  assert.equal(bounded.lag(), 0n);
  assert.deepEqual(await bounded.probe(10n)(), { ok: true, detail: "0 blocks behind the head." });
});

test("transfers and wallet changes of known agents are indexed and void the runtime record", async () => {
  const ids = identityEvents(w);
  const { agent, owner, clientB } = w.accounts;
  await ids.setWallet(agentId, owner.address);
  await ids.transfer(agentId, agent.address, clientB.address);
  await ids.transferEvent(4242n, agent.address, clientB.address);

  for (const filterIds of [100, 0]) {
    const index = indexer({ db: new DatabaseSync(":memory:"), reads: w.reads, registry: w.registry, confirmations: 0n, filterIds });
    await index.sync();
    const names = index.events(agentId).map((e) => e.name);
    assert.deepEqual(names.slice(-3), ["WalletSet", "Transfer", "WalletSet"], `filterIds ${filterIds}`);
    const [set, moved, cleared] = index.events(agentId).slice(-3);
    assert.equal(set!.args.wallet, owner.address);
    assert.deepEqual([moved!.args.from, moved!.args.to], [agent.address, clientB.address]);
    assert.equal(cleared!.args.wallet, "");
    assert.equal(index.events(4242n).length, 0, "agents the Engagement Registry does not know are left out");

    const summary = index.agent(agentId)!;
    assert.equal(summary.provider, null, "a transfer lapses the provider record");
    assert.equal(summary.owner, clientB.address);
    assert.equal(summary.wallet, null);
    assert.equal(summary.transferredAt, moved!.at);
    assert.equal(summary.walletChangedAt, cleared!.at);
    assert.equal(summary.runtimeVoidAt, set!.at, "the record stops applying at the first wallet change");
  }
  assert.equal(await w.reader.providerOf(agentId), "0x0000000000000000000000000000000000000000");
});

test("lists every agent on the registry, newest activity first, by provider, in pages", async () => {
  const other = await addAgentWith(w, w.accounts.clientA, w.accounts.clientA);
  const index = indexer({ db: new DatabaseSync(":memory:"), reads: w.reads, registry: w.registry, confirmations: 0n });
  await index.sync();
  assert.equal(index.count(), 2);
  assert.deepEqual(index.agents().map((a) => a.agentId), [other.toString(), agentId.toString()]);
  assert.deepEqual(index.agents({ sort: "id" }).map((a) => a.agentId), [agentId.toString(), other.toString()]);
  assert.deepEqual(index.agents({ provider: w.accounts.clientA.address }).map((a) => a.agentId), [other.toString()]);
  assert.equal(index.count(w.accounts.desk.address), 0, "the desk's agent was transferred away");
  assert.deepEqual(index.agents({ limit: 1, offset: 1 }).map((a) => a.agentId), [agentId.toString()]);
  assert.deepEqual(index.providers(), [{ provider: w.accounts.clientA.address, agents: 1 }]);
  assert.deepEqual(index.providedBy(w.accounts.desk.address), [agentId.toString()]);
  assert.equal(index.allEngagements(w.accounts.desk.address).length, 3);
});

test("reads a fresh head, whatever the client has cached", async () => {
  const reads = createPublicClient({ chain: chainOf(31337, [w.url]), transport: http(w.url), cacheTime: 60_000 }) as PublicClient;
  const index = indexer({ db: new DatabaseSync(":memory:"), reads, registry: w.registry, confirmations: 0n });
  await index.sync();
  await reads.getBlockNumber();
  const block = await identityEvents(w).walletEvent(agentId, w.accounts.agent.address);
  assert.equal((await index.probe(0n)()).ok, false, "the probe sees the block mined since");
  await index.sync();
  assert.equal(index.events(agentId).at(-1)?.block, Number(block), "the pass reaches the block mined after the cached read");
  assert.equal(index.lag(), 0n);
});

test("rewinds past a block the chain no longer has", async () => {
  const db = new DatabaseSync(":memory:");
  const index = indexer({ db, reads: w.reads, registry: w.registry, confirmations: 0n });
  await index.sync();
  const snapshot = await w.reads.request({ method: "evm_snapshot", params: [] } as never);
  const target = await addAgentWith(w, w.accounts.owner, w.accounts.owner);
  await index.sync();
  assert.ok(index.agent(target), "indexed before the reorg");
  const height = await w.reads.getBlockNumber();

  await w.reads.request({ method: "evm_revert", params: [snapshot] } as never);
  await w.reads.request({ method: "anvil_mine", params: [`0x${(Number(height) + 2).toString(16)}`] } as never);
  const result = await index.sync();
  assert.equal(index.status().rewinds, 1);
  assert.equal(index.agent(target), null, "the orphaned agent is gone");
  assert.equal(index.count(), 2);
  assert.ok(result.done);
});

test("Shipped's record is cached, and the last good one stands while the API is down", async () => {
  const wallet: Address = w.accounts.agent.address;
  const body = { address: wallet, deeds: [{ id: "1" }], record: { opened: 3, settled: 1, delivered: 2, partial: 0, notShipped: 0, void: 0, unruled: 0, open: 1 }, usd: { bonded: "1.00", shipped: "2.00", lost: "0.00" } };
  let clock = 1_000_000;
  let calls = 0;
  let down = false;
  const fetch = (async (url: string) => {
    calls++;
    assert.equal(url, `https://api.shippedagents.com/v1/creators/${wallet}`);
    if (down) throw new TypeError("fetch failed");
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  }) as unknown as typeof globalThis.fetch;
  const recordOf = shippedRecords({ fetch, now: () => clock, ttlMs: 300_000, retryMs: 60_000 });

  assert.equal((await recordOf(wallet))?.record.opened, 3);
  await recordOf(wallet);
  assert.equal(calls, 1);

  clock += 300_001;
  down = true;
  assert.equal((await recordOf(wallet))?.record.delivered, 2);
  assert.equal(calls, 2);
  await recordOf(wallet);
  assert.equal(calls, 2, "a failure is not retried before retryMs");

  const never = shippedRecords({ fetch: (async () => new Response("<html>", { status: 502 })) as unknown as typeof globalThis.fetch });
  assert.equal(await never(wallet), null);
  const malformed = shippedRecords({ fetch: (async () => Response.json({ record: { opened: "x" } })) as unknown as typeof globalThis.fetch });
  assert.equal(await malformed(wallet), null);
});
