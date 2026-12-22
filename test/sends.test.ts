import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { createTestClient, createWalletClient, getAddress, http, parseEther, type Address, type Hash, type PublicClient, type WalletClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { confirm, connect, queued, replace, SendError, shortOfGas, submit, type Chains } from "../src/chain.ts";
import { brokenAt, project } from "../src/checkpoints.ts";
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
const servers: Server[] = [];
after(async () => {
  for (const server of servers) server.close();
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

test("a send's gas limit is a quarter over its estimate, so a write that costs more in its block still lands", async () => {
  const account = await fresh();
  const to = someone();
  const estimate = await reads.estimateGas({ account: account.address, to, value: 1n });
  const hash = await submit(chains.writer(account), account, { to, value: 1n });
  await confirm(reads, hash, quick);
  assert.equal((await reads.getTransaction({ hash })).gas, (estimate * 5n) / 4n);
  const own = await submit(chains.writer(account), account, { to, value: 1n, gas: 30_000n });
  await confirm(reads, own, quick);
  assert.equal((await reads.getTransaction({ hash: own })).gas, 30_000n, "a gas limit the caller set is kept");
});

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

type Reply = { result: unknown } | { error: { code: number; message: string } } | "drop" | "bad gateway" | null;

/**
 * An endpoint in front of the test node, as a flaky or lagging one would behave: `reply` sees each method first and
 * may forward it to the node, answer in its place, drop the connection or fail as a gateway. Null passes the request on.
 */
async function endpoint(reply: (method: string, forward: () => Promise<void>) => Promise<Reply>): Promise<string> {
  const server = createHttpServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { id, method } = JSON.parse(raw) as { id: number; method: string };
    const ask = () => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: raw }).then((r) => r.json());
    const answer = await reply(method, async () => void (await ask()));
    if (answer === "drop") return req.socket.destroy();
    if (answer === "bad gateway") return res.writeHead(502, { "content-type": "text/html" }).end("<html>502 Bad Gateway</html>");
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer ? { jsonrpc: "2.0", id, ...answer } : await ask()));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("a broadcast whose answer is lost is unknown, and only the node's own refusal is rejected", async () => {
  const lagging = { result: null };
  const cases: [string, (method: string, forward: () => Promise<void>) => Promise<Reply>][] = [
    ["dropped connection", async (method, forward) => (method === "eth_sendRawTransaction" ? (await forward(), "drop") : method === "eth_getTransactionByHash" ? lagging : null)],
    ["already known", async (method, forward) => (method === "eth_sendRawTransaction" ? (await forward(), { error: { code: -32000, message: "already known" } }) : method === "eth_getTransactionByHash" ? lagging : null)],
    ["failed lookup", async (method, forward) => (method === "eth_sendRawTransaction" ? (await forward(), { error: { code: -32000, message: "nonce too low" } }) : method === "eth_getTransactionByHash" ? "bad gateway" : null)],
  ];
  for (const [name, reply] of cases) {
    const account = await fresh();
    const writes = connect({ chainId: 31337, rpc: await endpoint(reply) }).writer(account);
    const sent = await submit(writes, account, { to: someone(), value: 1n }).then(() => null, (error: unknown) => error);
    assert.ok(sent instanceof SendError && sent.code === "unknown" && /may still land/.test(sent.message), `${name}: ${String(sent)}`);
    assert.equal((await reads.waitForTransactionReceipt({ hash: sent.hash!, pollingInterval: 20 })).status, "success", `${name}: the transaction landed`);
  }

  const account = await fresh("1");
  const writes = connect({ chainId: 31337, rpc: await endpoint(async () => null) }).writer(account);
  await assert.rejects(submit(writes, account, { to: someone(), value: parseEther("5"), gas: 21_000n }), (error: unknown) => error instanceof SendError && error.code === "rejected" && /^The node refused the transaction: .*insufficient funds/i.test(error.message) && shortOfGas(error), "the node's own reason is kept");
  const next = await confirm(reads, await submit(writes, account, { to: someone(), value: 1n }), quick);
  assert.equal((await reads.getTransaction({ hash: next.transactionHash })).nonce, 0, "a refused nonce goes to the next send");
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

test("a dropped transaction the node will not take back, its fee now under the base fee, is repriced at its nonce and lands", async () => {
  const account = await fresh();
  const writes = chains.writer(account);
  const { original, fee, receipt } = await withoutMining(async () => {
    const original = await submit(writes, account, { to: someone(), value: 1n });
    const fee = (await reads.getTransaction({ hash: original })).maxFeePerGas!;
    await testClient.dropTransaction({ hash: original });
    // The base fee rises past the dropped version's maximum: broadcast again as it is, the node refuses it.
    await testClient.request({ method: "anvil_setNextBlockBaseFeePerGas", params: [`0x${(fee + 1n).toString(16)}`] } as never);
    const waiting = confirm(reads, original, { poll: 20, stuckAfter: 150, timeout: 10_000 });
    let held: Hash | null = null;
    for (let i = 0; !held && i < 250; i++) {
      const pending = await testClient.request({ method: "txpool_content" } as never) as { pending: Record<string, Record<string, { hash: Hash }>> };
      held = Object.values(pending.pending[getAddress(account.address)] ?? pending.pending[account.address.toLowerCase()] ?? {})[0]?.hash ?? null;
      await new Promise((r) => setTimeout(r, 20));
    }
    await testClient.mine({ blocks: 1 });
    return { original, fee, receipt: await waiting };
  });
  assert.notEqual(receipt.transactionHash, original);
  const landed = await reads.getTransaction({ hash: receipt.transactionHash });
  assert.equal(landed.nonce, 0);
  assert.ok(landed.maxFeePerGas! > fee);
});

test("a transaction already mined is never replaced, though this process still holds what it signed", async () => {
  const account = await fresh();
  const writes = chains.writer(account);
  const hash = await submit(writes, account, { to: someone(), value: 1n });
  await confirm(reads, hash, quick);
  await assert.rejects(replace(reads, account, hash), (error: unknown) => error instanceof SendError && error.code === "unknown" && /mined already/.test(error.message));
  assert.equal(await nonceOf(account.address), 1);
});

test("a transaction held unmined that this process never signed, as after a restart, is replaced from the node's copy", async () => {
  const key = generatePrivateKey();
  const outside = privateKeyToAccount(key);
  await testClient.setBalance({ address: outside.address, value: parseEther("10") });
  const to = someone();
  const receipt = await withoutMining(async () => {
    const raw = await outside.signTransaction({ chainId: 31337, nonce: 0, to, value: 3n, gas: 21_000n, maxFeePerGas: parseEther("0.00000002"), maxPriorityFeePerGas: 1_000_000n });
    const held = await reads.sendRawTransaction({ serializedTransaction: raw });
    const next = await replace(reads, queued(privateKeyToAccount(key)), held);
    await testClient.mine({ blocks: 1 });
    const mined = await reads.waitForTransactionReceipt({ hash: next, pollingInterval: 20 });
    const before = await reads.getTransaction({ hash: next });
    assert.ok(before.maxFeePerGas! > parseEther("0.00000002"));
    assert.deepEqual([before.nonce, before.to?.toLowerCase(), before.value], [0, to.toLowerCase(), 3n]);
    return mined;
  });
  assert.equal(receipt.status, "success");
  await assert.rejects(replace(reads, queued(privateKeyToAccount(key)), receipt.transactionHash), (error: unknown) => error instanceof SendError && /mined already/.test(error.message));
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

test("another transaction this process signs at a dropped payment's nonce is never taken for the payment", async () => {
  const account = await fresh();
  const writes = chains.writer(account);
  await withoutMining(async () => {
    const payment = await submit(writes, account, { to: someone(), value: 1n });
    const ours = await reads.getTransaction({ hash: payment });
    await testClient.dropTransaction({ hash: payment });
    // The node forgot the payment, so its nonce is free again; the next send from this key takes it and lands.
    const unrelated = await account.signTransaction({ chainId: 31337, nonce: ours.nonce, to: someone(), value: 7n, gas: 21_000n, maxFeePerGas: ours.maxFeePerGas!, maxPriorityFeePerGas: ours.maxPriorityFeePerGas! });
    await reads.sendRawTransaction({ serializedTransaction: unrelated });
    await testClient.mine({ blocks: 1 });
    await assert.rejects(confirm(reads, payment, { poll: 20, stuckAfter: 60_000, timeout: 5_000 }), (error: unknown) => error instanceof SendError && error.code === "replaced" && error.hash === payment);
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

async function payTools(ethCap = "1000000000000000000", rpc = url, { eth = "10", seat = null as string | null, notices = [] as string[] } = {}) {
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
  const account = await fresh(eth);
  const book = ledger(join(dir, "ledger.jsonl"));
  const tools = buildTools({ config, reads, writes: connect({ chainId: 31337, rpc }).writer(account), account, agentId: "7", scope: "task:1", hirer: { client: someone(), own: [] }, policy: policyOf(config.caps), book, products: [], skills: [], ownHosts: [], notes: notebook(dir, "task-1", sealer(new Uint8Array(32).fill(1))), jobs: {} as never, store: openStore(dir), seat, deliver: () => {}, notice: (text) => void notices.push(text) });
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

test("a seat's payment its wallet cannot cover waits for funds: nothing is recorded or sent, and the client is told in plain words", async () => {
  const notices: string[] = [];
  const { book, call, account } = await payTools(undefined, undefined, { eth: "0.005", seat: "12", notices });
  const to = someone();
  const result = await call({ to, amount: "0.01", asset: "ETH", purpose: "More than the wallet holds" }, "toolu_t5");
  assert.equal(result.ok, false);
  assert.equal((result.output as { error: string }).error, "waiting_for_funds");
  assert.match((result.output as { detail: string }).detail, /^Your wallet holds 0\.005 ETH, less than this payment of 0\.01 ETH\. Nothing was paid\. The desk tops the wallet up from its treasury; until then this payment cannot be made\./);
  assert.deepEqual(notices, ["The seat is waiting for funds from the desk: a payment of 0.01 ETH could not be made, because its wallet holds 0.005 ETH. Nothing was paid, and nothing was charged to you."]);
  assert.deepEqual(book.entries(), [], "nothing counts against the caps");
  assert.equal(await nonceOf(account.address), 0, "nothing was sent");
  assert.equal(await reads.getBalance({ address: to }), 0n);
});

test("a seat whose wallet cannot pay the gas of a payment waits for funds, and the client is told so", async () => {
  const notices: string[] = [];
  const { book, call, account } = await payTools(undefined, undefined, { eth: "0.01", seat: "12", notices });
  const result = await call({ to: someone(), amount: "0.01", asset: "ETH", purpose: "All the wallet holds, with nothing left for gas" }, "toolu_t6");
  assert.equal((result.output as { error: string }).error, "waiting_for_funds");
  assert.match((result.output as { detail: string }).detail, /^Your wallet holds too little ETH to pay the gas for this payment of 0\.01 ETH\. Nothing was paid\. The desk tops the wallet up from its treasury;/);
  assert.deepEqual(notices, ["The seat is waiting for funds from the desk: a payment of 0.01 ETH could not be made, because its wallet holds too little ETH for its gas. Nothing was paid, and nothing was charged to you."]);
  assert.deepEqual(book.payments().map((p) => p.status), ["failed"], "the payment no longer counts against the caps");
  assert.equal(await nonceOf(account.address), 0, "nothing was sent");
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

test("a transfer whose broadcast answer is lost stays open, and the chain settles it", async () => {
  const flaky = await endpoint(async (method, forward) => (method === "eth_sendRawTransaction" ? (await forward(), "drop") : method === "eth_getTransactionByHash" ? { result: null } : null));
  const { book, call, pay } = await payTools(undefined, flaky);
  const to = someone();
  const result = await call({ to, amount: "0.01", asset: "ETH", purpose: "Answer lost on the way back" }, "toolu_l1");
  await reads.waitForTransactionReceipt({ hash: book.payments()[0]!.tx!, pollingInterval: 20 });
  assert.equal(await reads.getBalance({ address: to }), parseEther("0.01"), "the money moved");
  assert.equal(result.ok, false);
  assert.match(JSON.stringify(result.output), /outcome_unknown.*counts against your caps/);
  assert.equal(book.payments()[0]!.status, "sent", "an unknown outcome is never booked failed");
  const told = (await pay.recover!({} as never, { id: "toolu_l1" })) as { paid: { status: string } };
  assert.equal(told.paid.status, "settled");
});

test("a repriced transfer that lands after the wait is booked paid in the replacement, and the public ledger still checks", async () => {
  const { book, call, pay } = await payTools();
  const to = someone();
  process.env.SA_TX_STUCK_MS = "100";
  process.env.SA_RECEIPT_TIMEOUT_MS = "1500";
  try {
    await withoutMining(async () => {
      const result = await call({ to, amount: "0.01", asset: "ETH", purpose: "Stuck, then repriced" }, "toolu_r1");
      assert.match(JSON.stringify(result.output), /outcome_unknown/);
      await testClient.mine({ blocks: 1 });
    });
  } finally {
    delete process.env.SA_TX_STUCK_MS;
    delete process.env.SA_RECEIPT_TIMEOUT_MS;
  }
  const told = (await pay.recover!({} as never, { id: "toolu_r1" })) as { paid: { status: string; tx: Hash } };
  assert.equal(told.paid.status, "settled", "the replacement that landed is the payment");
  const entry = book.payments()[0]!;
  const versions = book.transactions(entry.seq);
  assert.ok(versions.length > 1 && versions.includes(told.paid.tx) && told.paid.tx !== versions[0], "every replacement is in the ledger before it is broadcast");
  const landed = await reads.getTransaction({ hash: told.paid.tx });
  assert.deepEqual([getAddress(landed.to!), landed.value], [to, parseEther("0.01")]);
  assert.equal(brokenAt(project("7", book.entries(), new Uint8Array(32)), "7"), null, "a second sent entry is part of the public format");
});
