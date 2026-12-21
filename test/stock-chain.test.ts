import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeEventTopics, encodeFunctionData, encodeFunctionResult, erc20Abi, keccak256, toHex, zeroAddress, zeroHash, type Address, type PublicClient } from "viem";
import { zeniJob } from "../src/board/contract.ts";
import { readStockJob, stockAbi, stockBoard, stockSample, stockTokens } from "../src/board/stock-chain.ts";
import { CHAIN_ID, LOG_SPAN, USDG, type Chains } from "../src/chain.ts";
import { agreed } from "../src/pinned/holdings.ts";

const id = 14n;
const height = 50n;
const token = stockTokens.AMZN;
const worker = zeniJob.wallet;
const amount = 5_600_000_000_000_000n;
const digest = (s: string) => keccak256(toHex(s));
const hash = digest("paid");
const blockHash = digest("block 45");

function fixture(head = height) {
  const row = {
    poster: zeniJob.poster, worker, token, amount, deadline: 120n, reviewWindow: 3600, deliveredAt: 40n,
    rejectedAt: 0n, disputedAt: 0n, status: 6, terms: digest("job"), delivery: digest("report"),
  };
  const mined = { blockHash, blockNumber: 45n, transactionHash: hash, removed: false };
  const event = { ...mined, address: stockBoard, args: { id, worker, token, amount } };
  const paid = {
    ...mined, address: stockBoard, data: toHex(amount, { size: 32 }),
    topics: encodeEventTopics({ abi: stockAbi, eventName: "Paid", args: { id, worker, token } }),
  };
  const transfer = {
    ...mined, address: token, data: toHex(amount, { size: 32 }),
    topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: stockBoard, to: worker } }),
  };
  const receipt = { ...mined, status: "success", logs: [transfer, paid] };
  const state = { row, code: "0x1234", nonce: 8, event, receipt, paid, transfer, queries: 0 };
  const reads = {
    getChainId: async () => CHAIN_ID,
    async getBlock({ blockNumber = head }: { blockNumber?: bigint }) {
      return { number: blockNumber, timestamp: blockNumber, hash: digest("block " + blockNumber), transactions: blockNumber === 45n ? [hash] : [] };
    },
    async getCode(args: unknown) {
      assert.deepEqual(args, { address: stockBoard, blockNumber: head });
      return state.code;
    },
    async getTransactionCount(args: unknown) {
      assert.deepEqual(args, { address: worker, blockNumber: head });
      return state.nonce;
    },
    async readContract(args: unknown) {
      assert.deepEqual(args, { address: stockBoard, blockNumber: head, abi: stockAbi, functionName: "job", args: [id] });
      return row;
    },
    async getContractEvents(options: { address: Address; args: unknown; fromBlock: bigint; toBlock: bigint }) {
      state.queries++;
      assert.equal(options.address, stockBoard);
      assert.deepEqual(options.args, { id, worker, token });
      if (head > LOG_SPAN && options.toBlock === head) return [];
      assert.equal(options.fromBlock, head > LOG_SPAN ? 40n : 0n);
      assert.equal(options.toBlock, head > LOG_SPAN ? head - LOG_SPAN : head);
      return [event];
    },
    async getTransactionReceipt(args: unknown) {
      assert.deepEqual(args, { hash });
      return receipt;
    },
  } as unknown as PublicClient;
  return Object.assign(state, { reads, sample: () => stockSample(reads, head, id) });
}

test("only the regular worker contract is supported, and two distinct hosts on Robinhood Chain are required", async () => {
  assert.equal(stockBoard.toLowerCase(), "0x52d4bc108e9ff8cd1b4f37b3736af04f861cd60d");
  assert.equal(encodeFunctionData({ abi: stockAbi, functionName: "job", args: [id] }).slice(0, 10), "0x2329e48c");
  assert.deepEqual(stockAbi.map(item => item.name), ["job", "deliver", "claim", "Paid"]);
  assert.equal(new Set(Object.values(stockTokens)).size, 11);
  const chains = { chain: { id: CHAIN_ID }, urls: ["https://a.example/one", "https://a.example/two"] } as Chains;
  await assert.rejects(readStockJob(chains, 14, 50), /two hosts/);
  await assert.rejects(readStockJob(chains, 0, 50), /Invalid stock/);
  chains.chain.id = 1;
  await assert.rejects(readStockJob(chains, 14, 50), /Invalid stock/);
});

test("stock readers compare the job, code, nonce and settlement at the same block", async () => {
  const a = fixture();
  const b = fixture();
  const read = () => agreed([a.reads, b.reads], CHAIN_ID, 50, (reads, at) => stockSample(reads, at, id));
  const result = await read();
  assert.equal(result.block, height);
  assert.equal(result.value.paymentBlock, blockHash);
  assert.deepEqual(result.value.job, { ...a.row, at: 50, deadline: 120, deliveredAt: 40, rejectedAt: 0, disputedAt: 0, nonce: 8, payment: hash });
  b.code = "0x12";
  await assert.rejects(read(), /do not agree/);
  b.code = a.code;
  b.nonce++;
  await assert.rejects(read(), /do not agree/);
  b.nonce--;
  b.row.terms = digest("changed");
  await assert.rejects(read(), /do not agree/);
});

test("a later status check finds the payment back to the delivery block", async () => {
  const historical = fixture(height + LOG_SPAN);
  assert.equal((await historical.sample()).job.payment, hash);
  assert.equal(historical.queries, 2);
});

test("a missing or malformed job and an unknown token do not pass as stock work", async () => {
  for (const change of [{ token: USDG }, { amount: 0n }, { poster: zeroAddress }, { terms: zeroHash }, { deadline: 2n ** 54n }, { status: 0 }, { status: 8 }]) {
    const { row, sample } = fixture();
    Object.assign(row, change);
    await assert.rejects(sample(), /Unexpected stock/);
  }
});

test("open, pending, refused and other workers' jobs cannot show stock earnings", async () => {
  for (const status of [1, 2, 3, 4, 5, 6, 7]) {
    const f = fixture();
    const { row, sample } = f;
    row.status = status;
    if (status === 1) row.worker = zeroAddress;
    if (status === 6) row.worker = zeniJob.poster;
    assert.equal((await sample()).job.payment, null);
    assert.equal(f.queries, 0);
  }
});

test("a successful receipt must contain the matching Paid event and exact transfer from the board", async () => {
  const mismatches: ((f: ReturnType<typeof fixture>) => void)[] = [
    f => { f.row.delivery = zeroHash; },
    f => { f.event.removed = true; },
    f => { f.event.blockNumber = height + 1n; },
    f => { f.receipt.status = "reverted"; },
    f => { f.receipt.blockHash = zeroHash; },
    f => { f.receipt.transactionHash = zeroHash; },
    f => { f.receipt.logs.pop(); },
    f => { f.receipt.logs.shift(); },
    f => { f.receipt.logs.push(f.transfer); },
    f => { f.paid.address = token; },
    f => { f.paid.topics[1] = toHex(id + 1n, { size: 32 }); },
    f => { f.transfer.removed = true; },
    f => { f.transfer.transactionHash = zeroHash; },
    f => { f.transfer.address = USDG; },
    f => { f.transfer.data = toHex(amount - 1n, { size: 32 }); },
    f => { f.transfer.topics[1] = zeroHash; },
    f => { f.transfer.topics[2] = zeroHash; },
  ];
  for (const change of mismatches) {
    const f = fixture();
    change(f);
    await assert.rejects(f.sample(), /stock payment/);
  }
});

test("agreement on a replacement contract cannot override the verified board code", async t => {
  const { row } = fixture();
  const calls: Record<string, unknown> = {
    eth_chainId: toHex(CHAIN_ID),
    eth_getBlockByNumber: { number: toHex(height), hash: digest("block"), timestamp: toHex(height), transactions: [] },
    eth_getCode: "0x1234",
    eth_getTransactionCount: "0x8",
    eth_call: encodeFunctionResult({ abi: stockAbi, functionName: "job", result: { ...row, status: 2, deliveredAt: 0n, delivery: zeroHash } }),
  };
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { id, method } = JSON.parse(String(init.body));
    return Response.json({ jsonrpc: "2.0", id, result: calls[method] });
  });
  const chains = { chain: { id: CHAIN_ID }, urls: ["https://a.example", "https://b.example"] } as Chains;
  await assert.rejects(readStockJob(chains, 14, 50), /stock board code/);
});
