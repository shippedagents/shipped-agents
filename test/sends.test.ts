import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { createTestClient, createWalletClient, http, parseEther, type Address, type PublicClient, type WalletClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { confirm, connect, queued, SendError, submit, type Chains } from "../src/chain.ts";
import { sender } from "../src/registry.ts";

const anvilBin = existsSync(join(homedir(), ".foundry", "bin", "anvil")) ? join(homedir(), ".foundry", "bin", "anvil") : "anvil";

let node: ChildProcess;
let url: string;
let chains: Chains;
let reads: PublicClient;
let testClient: ReturnType<typeof createTestClient>;

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

before(async () => {
  const port = await freePort();
  node = spawn(anvilBin, ["--port", String(port), "--silent"], { stdio: "ignore" });
  url = `http://127.0.0.1:${port}`;
  chains = connect({ chainId: 31337, rpc: url });
  reads = chains.reads;
  reads.pollingInterval = 20;
  testClient = createTestClient({ chain: chains.chain, mode: "anvil", transport: http(url) });
  for (let i = 0; ; i++) {
    try {
      await reads.getChainId();
      break;
    } catch (error) {
      if (i > 100) throw error;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
});

const dirs: string[] = [];
after(async () => {
  node.kill();
  const { rmSync } = await import("node:fs");
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const fresh = async (eth = "10") => {
  const account = privateKeyToAccount(generatePrivateKey());
  await testClient.setBalance({ address: account.address, value: parseEther(eth) });
  return account;
};
const someone = () => privateKeyToAccount(generatePrivateKey()).address;
const nonceOf = (address: Address) => reads.getTransactionCount({ address });
const quick = { poll: 20, stuckAfter: 60_000, timeout: 20_000 };

test("concurrent sends from one key through every path get distinct nonces and all land", async () => {
  const key = generatePrivateKey();
  const first = privateKeyToAccount(key);
  await testClient.setBalance({ address: first.address, value: parseEther("10") });
  // A second object for the same key, as the keystore hands out, and a client the Shipped SDK would build itself.
  const second = queued(privateKeyToAccount(key));
  const sdkWrites = createWalletClient({ account: second, chain: chains.chain, transport: http(url) });
  const writes = chains.writer(first);
  const ours = Array.from({ length: 6 }, () => submit(writes, first, { to: someone(), value: 1n }).then((hash) => confirm(reads, hash, quick)));
  const viemPath = Array.from({ length: 6 }, () => sdkWrites.sendTransaction({ account: second, chain: chains.chain, to: someone(), value: 1n }).then((hash) => confirm(reads, hash, quick)));
  const receipts = await Promise.all([...ours, ...viemPath]);
  assert.ok(receipts.every((r) => r.status === "success"));
  const nonces = await Promise.all(receipts.map(async (r) => (await reads.getTransaction({ hash: r.transactionHash })).nonce));
  assert.deepEqual([...nonces].sort((a, b) => a - b), Array.from({ length: 12 }, (_, i) => i));
  assert.equal(await nonceOf(first.address), 12);
});

test("a send refused before or at the node gives its nonce to the next send", async () => {
  const account = await fresh("1");
  const writes = chains.writer(account);
  // Fails at the node after a nonce was consumed: a fee below the base fee.
  const underpriced = writes.sendTransaction({ account, chain: chains.chain, to: someone(), value: 1n, gas: 21_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n });
  // Fails in gas estimation after viem consumed the nonce: more value than the wallet holds.
  const tooMuch = writes.sendTransaction({ account, chain: chains.chain, to: someone(), value: parseEther("5") });
  const fine = Array.from({ length: 4 }, () => submit(writes, account, { to: someone(), value: 1n }).then((hash) => confirm(reads, hash, quick)));
  const results = await Promise.allSettled([underpriced, tooMuch, ...fine]);
  assert.equal(results[0]!.status, "rejected");
  assert.equal(results[1]!.status, "rejected");
  assert.ok(results.slice(2).every((r) => r.status === "fulfilled"));
  assert.equal(await nonceOf(account.address), 4);
  const later = await confirm(reads, await submit(writes, account, { to: someone(), value: 1n }), quick);
  assert.equal((await reads.getTransaction({ hash: later.transactionHash })).nonce, 4);
});

test("sends from another process with the same key are picked up from the chain", async () => {
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  await testClient.setBalance({ address: account.address, value: parseEther("10") });
  const writes = chains.writer(account);
  await confirm(reads, await submit(writes, account, { to: someone(), value: 1n }), quick);
  // The same key signing outside the queue, as an operator's script would.
  const outside = createWalletClient({ account: privateKeyToAccount(key), chain: chains.chain, transport: http(url) });
  await confirm(reads, await outside.sendTransaction({ to: someone(), value: 1n }), quick);
  const hash = await submit(writes, account, { to: someone(), value: 1n });
  await confirm(reads, hash, quick);
  assert.equal((await reads.getTransaction({ hash })).nonce, 2);
});

async function withoutMining<T>(work: () => Promise<T>): Promise<T> {
  await testClient.setAutomine(false);
  try {
    return await work();
  } finally {
    await testClient.setAutomine(true);
  }
}

test("a dropped transaction is broadcast again and lands", async () => {
  const account = await fresh();
  const writes = chains.writer(account);
  const receipt = await withoutMining(async () => {
    const hash = await submit(writes, account, { to: someone(), value: 1n });
    await testClient.dropTransaction({ hash });
    assert.equal(await reads.getTransaction({ hash }).catch(() => null), null);
    const waiting = confirm(reads, hash, { poll: 20, stuckAfter: 200, timeout: 10_000 });
    while (!(await reads.getTransaction({ hash }).catch(() => null))) await new Promise((r) => setTimeout(r, 20));
    await testClient.mine({ blocks: 1 });
    const done = await waiting;
    assert.equal(done.transactionHash, hash);
    return done;
  });
  assert.equal(receipt.status, "success");
});

test("a transaction stuck unmined is repriced at the same nonce and the queue carries on", async () => {
  const account = await fresh();
  const writes = chains.writer(account);
  const { original, fee, receipt } = await withoutMining(async () => {
    const original = await submit(writes, account, { to: someone(), value: 1n });
    const fee = (await reads.getTransaction({ hash: original })).maxFeePerGas!;
    const waiting = confirm(reads, original, { poll: 20, stuckAfter: 150, timeout: 10_000 });
    await new Promise((r) => setTimeout(r, 500));
    await testClient.mine({ blocks: 1 });
    return { original, fee, receipt: await waiting };
  });
  assert.notEqual(receipt.transactionHash, original);
  const landed = await reads.getTransaction({ hash: receipt.transactionHash });
  assert.equal(landed.nonce, 0);
  assert.ok(landed.maxFeePerGas! > fee);
  const next = await confirm(reads, await submit(writes, account, { to: someone(), value: 1n }), quick);
  assert.equal((await reads.getTransaction({ hash: next.transactionHash })).nonce, 1);
});

test("a receipt that never comes ends as unknown with the hash, not as a failure", async () => {
  const account = await fresh();
  const writes = chains.writer(account);
  await withoutMining(async () => {
    const hash = await submit(writes, account, { to: someone(), value: 1n });
    await assert.rejects(confirm(reads, hash, { poll: 20, stuckAfter: 60_000, timeout: 300 }), (error: unknown) => error instanceof SendError && error.code === "unknown" && error.hash === hash && /may still land/.test(error.message));
    await testClient.dropTransaction({ hash });
  });
});

test("a transaction whose nonce another one took is reported replaced", async () => {
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  await testClient.setBalance({ address: account.address, value: parseEther("10") });
  const writes = chains.writer(account);
  const outside = createWalletClient({ chain: chains.chain, transport: http(url) });
  await withoutMining(async () => {
    const hash = await submit(writes, account, { to: someone(), value: 1n });
    const ours = await reads.getTransaction({ hash });
    // The same key, outside the queue, at the same nonce and twice our fees: it replaces ours in the pool. Priced off
    // the base fee instead, it is underpriced whenever the base fee has decayed below our priority fee.
    const replacement = await privateKeyToAccount(key).signTransaction({ chainId: 31337, nonce: 0, to: someone(), value: 2n, gas: 21_000n, maxFeePerGas: ours.maxFeePerGas! * 2n, maxPriorityFeePerGas: ours.maxPriorityFeePerGas! * 2n });
    await outside.sendRawTransaction({ serializedTransaction: replacement });
    await testClient.mine({ blocks: 1 });
    await assert.rejects(confirm(reads, hash, { poll: 20, stuckAfter: 60_000, timeout: 5_000 }), (error: unknown) => error instanceof SendError && error.code === "replaced");
  });
});

test("the registry sender simulates first and names a revert", async () => {
  const account = await fresh();
  const reverter: Address = "0x00000000000000000000000000000000000c0de1";
  await testClient.setCode({ address: reverter, bytecode: "0x60006000fd" });
  const send = sender(reads, chains.writer(account), account);
  await assert.rejects(send({ address: reverter, abi: [{ type: "function", name: "poke", inputs: [], outputs: [], stateMutability: "nonpayable" }], functionName: "poke", args: [] }));
  assert.equal(await nonceOf(account.address), 0, "a simulated failure sends nothing");
  const writes: WalletClient = chains.writer(account);
  const hash = await submit(writes, account, { to: reverter, gas: 50_000n });
  await assert.rejects(confirm(reads, hash, quick), (error: unknown) => error instanceof SendError && error.code === "reverted" && error.hash === hash);
  assert.equal(await nonceOf(account.address), 1);
});

async function payTools(ethCap = "1000000000000000000") {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { DEV_PRICES, loadConfig } = await import("../src/config.ts");
  const { ledger } = await import("../src/ledger.ts");
  const { notebook } = await import("../src/notes.ts");
  const { NATIVE, policyOf } = await import("../src/policy.ts");
  const { sealer } = await import("../src/seal.ts");
  const { openStore } = await import("../src/store.ts");
  const { buildTools } = await import("../src/tools.ts");
  const { transcript } = await import("../src/transcript.ts");
  const { invoke } = await import("../src/model.ts");
  const dir = mkdtempSync(join(tmpdir(), "sa-pay-"));
  dirs.push(dir);
  const caps = JSON.stringify([{ chainId: 31337, asset: NATIVE, symbol: "ETH", decimals: 18, perPayment: ethCap, perJob: ethCap, perDay: ethCap }]);
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: dir, SA_CHAIN_ID: "31337", SA_CAPS: caps });
  const account = await fresh();
  const book = ledger(join(dir, "ledger.jsonl"));
  const tools = buildTools({ config, reads, writes: chains.writer(account), account, agentId: "7", scope: "task:1", hirer: { client: someone(), own: [] }, policy: policyOf(config.caps), book, products: [], skills: [], ownHosts: [], notes: notebook(dir, "task-1", sealer(new Uint8Array(32).fill(1))), jobs: {} as never, store: openStore(dir), seat: null, deliver: () => {} });
  const t = transcript(join(dir, "t.jsonl"));
  const pay = tools.find((x) => x.name === "pay_transfer")!;
  return { account, book, pay, call: (input: unknown, id: string) => invoke(pay, input, t, id) };
}

test("pay_transfer records the payment before signing, then its transaction, then the receipt", async () => {
  const { book, call } = await payTools();
  const to = someone();
  const result = await call({ to, amount: "0.01", asset: "ETH", purpose: "Gas money for a test" }, "toolu_t1");
  assert.equal(result.ok, true, JSON.stringify(result.output));
  assert.equal(await reads.getBalance({ address: to }), parseEther("0.01"));
  assert.deepEqual(book.entries().map((e) => e.type), ["authorized", "sent", "settled"]);
  assert.equal(book.payments()[0]!.call, "toolu_t1");
});

test("a transfer that would revert is refused before signing and frees the cap", async () => {
  const { book, call } = await payTools();
  const reverter: Address = "0x00000000000000000000000000000000000c0de2";
  await testClient.setCode({ address: reverter, bytecode: "0x60006000fd" });
  const result = await call({ to: reverter, amount: "0.01", asset: "ETH", purpose: "Pay a contract that refuses" }, "toolu_t2");
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.output), /transfer_failed|did not go through/);
  assert.equal(book.payments()[0]!.status, "failed");
});

test("a transfer with no receipt in time stays open, and a restart resolves it from the receipt", async () => {
  const { book, call, pay, account } = await payTools();
  process.env.SA_RECEIPT_TIMEOUT_MS = "300";
  try {
    await withoutMining(async () => {
      const result = await call({ to: someone(), amount: "0.01", asset: "ETH", purpose: "Slow chain" }, "toolu_t3");
      assert.equal(result.ok, false);
      assert.match(JSON.stringify(result.output), /outcome_unknown.*may still land/);
      assert.equal(book.payments()[0]!.status, "sent", "an unknown outcome is not a failure");
      await testClient.mine({ blocks: 1 });
    });
  } finally {
    delete process.env.SA_RECEIPT_TIMEOUT_MS;
  }
  const told = (await pay.recover!({} as never, { id: "toolu_t3" })) as { paid: { status: string; tx: string } };
  assert.equal(told.paid.status, "settled");
  assert.equal(book.payments()[0]!.status, "settled");
  assert.equal(await nonceOf(account.address), 1);
});
