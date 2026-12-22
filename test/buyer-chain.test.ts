import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, erc20Abi, keccak256, pad, parseAbiParameters, toEventSelector, toFunctionSelector, toHex, zeroAddress, zeroHash, type Address, type Hash, type PublicClient } from "viem";
import { buyerSample, exposureSample, readBuyer, readExposure, readSettlement, settlementSample } from "../src/board/buyer-chain.ts";
import { zeniJob } from "../src/board/contract.ts";
import { seaport } from "../src/board/otc-wire.ts";
import { stockTokens } from "../src/board/stock-chain.ts";
import { CHAIN_ID, USDG, type Chains } from "../src/chain.ts";
import { agreed } from "../src/pinned/holdings.ts";

const buyer = zeniJob.wallet;
const seller = zeniJob.poster;
const token = stockTokens.AMZN;
const lot = 10n ** 15n;
const cost = 263_450n;
const digest = (s: string) => keccak256(toHex(s));
const order = digest("order");
const fill = digest("fill");
const pending = { action: "fill", hash: fill, nonce: 13 } as const;
const anchor = 356n;
const mined = { blockNumber: anchor - 1n, blockHash: digest("block 355"), transactionHash: fill, transactionIndex: 0 };
const event = "0x9d9af8e38d66c62e2c12f0225249fd9d721c54b83f48d9352c97c6cacdcb6f31";

function payload({ hash = order, recipient = buyer, quantity = lot, price = cost, paidTo = seller, asset = token, currency = USDG } = {}) {
  const shape = parseAbiParameters("bytes32,address,(uint8,address,uint256,uint256)[],(uint8,address,uint256,uint256,address)[]");
  return encodeAbiParameters(shape, [hash, recipient, [[1, asset, 0n, quantity]], [[1, currency, 0n, price, paidTo]]]);
}

function move(address: Address, from: Address, to: Address, amount: bigint) {
  return { ...mined, logIndex: address === token ? 1 : 2, removed: false, address, data: toHex(amount, { size: 32 }),
    topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to } }) };
}

function fixture() {
  const match = { ...mined, removed: false, address: seaport, data: payload(), topics: [event, pad(seller), zeroHash] };
  const stock = move(token, seller, buyer, lot);
  const payment = move(USDG, buyer, seller, cost);
  const receipt = { ...mined, status: "success", from: buyer, to: seaport, logs: [match, stock, payment] };
  const tx = { hash: fill, nonce: 13, input: "0x87201b41", transactionIndex: 0, blockHash: mined.blockHash, blockNumber: mined.blockNumber, from: buyer, to: seaport, value: 0n };
  const state = {
    match, stock, payment, receipt, tx, transactions: [fill], allowance: 0n, nonce: 14, code: "0xaa", status: [true, false, 1n, 1n],
    exposureOnly: false,
    history: { stock: "0xaa", usd: "0xbb", port: "0xcc", decimals: 18, units: 6, scale: 10n ** 18n, status: [true, false, 1n, 1n] },
    before: { usdg: 700_000n, amzn: 0n }, after: { usdg: 700_000n - cost, amzn: lot },
    parentHash: digest("block 354"), blockLogs: [stock, payment],
    stockBalance: lot, stockAllowance: lot, decimals: 18, units: 6, scale: 10n ** 18n,
  };
  const reads = {
    getChainId: async () => CHAIN_ID,
    async getBlock({ blockNumber = anchor }: { blockNumber?: bigint }) {
      const parentHash = blockNumber === mined.blockNumber ? state.parentHash : digest("block " + (blockNumber - 1n));
      return { number: blockNumber, timestamp: blockNumber, hash: digest("block " + blockNumber), parentHash, transactions: state.transactions };
    },
    async getLogs(params: unknown) {
      assert.deepEqual(params, { address: [USDG, token], fromBlock: mined.blockNumber, toBlock: mined.blockNumber });
      return state.blockLogs;
    },
    async getCode({ address, blockNumber }: { address: Address; blockNumber: bigint }) {
      assert.ok([token, USDG, seaport].includes(address));
      if (blockNumber === mined.blockNumber) return address === token ? state.history.stock : address === USDG ? state.history.usd : state.history.port;
      assert.equal(blockNumber, anchor);
      if (state.exposureOnly) assert.notEqual(address, token);
      return state.code;
    },
    async getTransactionCount(args: unknown) {
      assert.deepEqual(args, { address: buyer, blockNumber: anchor });
      return state.nonce;
    },
    async readContract({ address, blockNumber, functionName, args }: { address: Address; blockNumber: bigint; functionName: string; args: unknown[] }) {
      if (blockNumber === mined.blockNumber && functionName !== "balanceOf") {
        if (functionName === "getOrderStatus") {
          assert.equal(address, seaport);
          assert.deepEqual(args, [order]);
          return state.history.status;
        }
        if (functionName === "uiMultiplier") {
          assert.equal(address, token);
          return state.history.scale;
        }
        assert.equal(functionName, "decimals");
        assert.ok(address === token || address === USDG);
        return address === token ? state.history.decimals : state.history.units;
      }
      if (blockNumber !== anchor) {
        assert.ok(blockNumber === mined.blockNumber || blockNumber === mined.blockNumber - 1n);
        assert.equal(functionName, "balanceOf");
        assert.deepEqual(args, [buyer]);
        assert.ok(address === token || address === USDG);
        const balances = blockNumber === mined.blockNumber ? state.after : state.before;
        return address === USDG ? balances.usdg : balances.amzn;
      }
      if (state.exposureOnly) {
        assert.equal(address, USDG);
        assert.ok(functionName === "allowance" || functionName === "decimals");
      }
      if (functionName === "getCounter") {
        assert.equal(address, seaport);
        assert.deepEqual(args, [seller]);
        return 12n;
      }
      if (functionName === "getOrderStatus") {
        assert.equal(address, seaport);
        assert.deepEqual(args, [order]);
        return state.status;
      }
      if (functionName === "decimals") return address === USDG ? state.units : state.decimals;
      if (functionName === "uiMultiplier") return state.scale;
      if (functionName === "balanceOf") return address === USDG ? 430_000n : args[0] === buyer ? 2n * lot : state.stockBalance;
      assert.equal(functionName, "allowance");
      assert.deepEqual(args, [address === USDG ? buyer : seller, seaport]);
      return address === USDG ? state.allowance : state.stockAllowance;
    },
    async getTransactionReceipt({ hash }: { hash: Hash }) {
      assert.equal(hash, fill);
      return receipt;
    },
    async getTransaction({ hash }: { hash: Hash }) {
      assert.equal(hash, fill);
      return tx;
    },
  } as unknown as PublicClient;
  return Object.assign(state, { reads, sample: () => buyerSample(reads, anchor, seller, order, fill) });
}

test("buyer pins the chain, seller and references before reading and requires two independent hosts", async () => {
  assert.equal(token, "0x12f190a9F9d7D37a250758b26824B97CE941bF54");
  assert.equal(USDG, "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168");
  assert.equal(seaport, "0x0000000000000068F116a894984e2DB1123eB395");
  const chains = { chain: { id: CHAIN_ID }, urls: ["https://a.example/one", "https://a.example/two"] } as Chains;
  await assert.rejects(readBuyer(chains, 356, seller, order), /two hosts/);
  await assert.rejects(readSettlement(chains, 356, seller, order, pending), /two hosts/);
  await assert.rejects(readSettlement(chains, 356, buyer, order, pending), /seller/);
  await assert.rejects(readSettlement(chains, 356, zeroAddress, order, pending), /seller/);
  await assert.rejects(readSettlement(chains, 356, seller, zeroHash, pending), /order/);
  await assert.rejects(readSettlement(chains, 356, seller, order, { ...pending, action: "approve" }), /fill/);
  await assert.rejects(readSettlement(chains, 356, seller, order, { ...pending, hash: zeroHash }), /fill/);
  await assert.rejects(readSettlement(chains, 356, seller, order, { ...pending, nonce: -1 }), /fill/);
  await assert.rejects(readBuyer(chains, 356, buyer, order), /seller/);
  await assert.rejects(readBuyer(chains, 356, zeroAddress, order), /seller/);
  await assert.rejects(readBuyer(chains, 356, seller, undefined, fill), /order/);
  await assert.rejects(readBuyer(chains, 356, seller, zeroHash), /order/);
  await assert.rejects(readExposure(chains, 356), /two hosts/);
  await assert.rejects(readExposure(chains, 356, { hash: zeroHash, nonce: 13, action: "approve" }), /transaction/);
  await assert.rejects(readExposure(chains, 356, { hash: fill, nonce: -1, action: "fill" }), /transaction/);
  chains.chain.id = 1;
  await assert.rejects(readSettlement(chains, 356, seller, order, pending), /chain/);
  await assert.rejects(readExposure(chains, 356), /chain/);
  await assert.rejects(readBuyer(chains, 356, seller, order), /chain/);
});

test("exposure reads only USDG and Seaport, without an order or transaction", async () => {
  const a = fixture();
  const b = fixture();
  for (const f of [a, b]) {
    f.allowance = cost;
    f.decimals = 0;
    f.reads.getTransactionReceipt = async () => { throw new Error("Missing receipt"); };
  }
  const read = () => agreed([a.reads, b.reads], CHAIN_ID, Number(anchor), exposureSample);
  const { block, value } = await read();
  assert.equal(block, anchor);
  assert.equal(value.nonce, 14);
  assert.equal(value.allowance, cost);
  assert.equal(value.transaction, null);
  b.allowance = 0n;
  await assert.rejects(read(), /do not agree/);
  b.allowance = cost;
  b.nonce++;
  await assert.rejects(read(), /do not agree/);
});

const approval = (amount: bigint, spender = seaport) =>
  encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, amount] });

function approvalFixture(amount: bigint) {
  const f = fixture();
  f.tx.to = f.receipt.to = USDG;
  f.tx.input = approval(amount);
  f.receipt.logs = [];
  f.allowance = amount;
  return f;
}

test("exposure requires matching canonical outcomes for approvals, revocations and fills", async () => {
  for (const action of ["approve", "revoke", "fill"] as const) {
    const sample = () => action === "fill" ? fixture() : approvalFixture(action === "approve" ? cost : 0n);
    const a = sample(), b = sample();
    const tx = { action, hash: fill, nonce: 13 };
    const read = () => agreed([a.reads, b.reads], CHAIN_ID, Number(anchor), (r, block) => exposureSample(r, block, tx));
    assert.equal((await read()).value.transaction?.status, "success");
    b.receipt.status = "reverted";
    await assert.rejects(read(), /do not agree/);
    a.receipt.status = "reverted";
    assert.equal((await read()).value.transaction?.status, "reverted");
  }
});

test("exposure fails closed on missing receipts, replacements, shallow blocks and inexact revocations", async () => {
  const tx = { hash: fill, nonce: 13, action: "revoke" } as const;
  const bad: ((f: ReturnType<typeof fixture>) => void)[] = [
    f => { f.reads.getTransactionReceipt = async () => { throw new Error("Missing receipt"); }; },
    f => { f.tx.input = approval(1n); },
    f => { f.tx.input = approval(0n, seller); },
    f => { f.tx.input += "00"; },
    f => { f.tx.value = 1n; },
    f => { f.tx.nonce--; },
    f => { f.nonce--; },
    f => { f.tx.hash = zeroHash; },
    f => { f.receipt.transactionHash = zeroHash; },
    f => { f.tx.to = f.receipt.to = seaport; },
    f => { f.tx.from = f.receipt.from = seller; },
    f => { f.transactions = []; },
    f => { f.tx.blockNumber = f.receipt.blockNumber = anchor; f.tx.blockHash = f.receipt.blockHash = digest("block " + anchor); },
    f => { f.tx.blockHash = f.receipt.blockHash = zeroHash; },
    f => { f.units = 18; },
  ];
  for (const change of bad) {
    const f = approvalFixture(0n);
    change(f);
    await assert.rejects(exposureSample(f.reads, anchor, tx), /receipt|AMZN|nonce|approval/);
  }
  await assert.rejects(exposureSample(approvalFixture(0n).reads, anchor, { ...tx, action: "approve" }), /approval/);
  await assert.rejects(exposureSample(approvalFixture(cost).reads, anchor, { ...tx, action: "fill" }), /receipt/);
});

test("only an unused uncancelled order with enough seller stock and allowance is available", async () => {
  const f = fixture();
  f.status = [false, false, 0n, 0n];
  assert.equal((await buyerSample(f.reads, anchor, seller)).state.available, false);
  const check = async () => (await buyerSample(f.reads, anchor, seller, order)).state;
  assert.deepEqual(await check(), {
    at: 356, nonce: 14, usdg: 430_000n, amzn: 2n * lot, allowance: 0n, sellerStock: lot, sellerAllowance: lot,
    counter: 12n, available: true, payment: null, received: null,
  });
  f.stockAllowance--;
  assert.equal((await check()).available, false);
  f.stockAllowance++;
  f.stockBalance--;
  assert.equal((await check()).available, false);
  f.stockBalance++;
  for (const status of [[true, true, 0n, 0n], [true, false, 1n, 2n], [true, false, 1n, 1n]]) {
    f.status = status;
    assert.equal((await check()).available, false);
  }
  f.scale++;
  await assert.rejects(check(), /units/);
  f.scale--;
  f.units = 18;
  await assert.rejects(check(), /units/);
});

test("the two readers agree on a single AMZN lot and its USDG micros at a shared block", async () => {
  const a = fixture();
  const b = fixture();
  const read = () => agreed([a.reads, b.reads], CHAIN_ID, Number(anchor), (r, block) => buyerSample(r, block, seller, order, fill));
  const result = await read();
  assert.equal(result.block, anchor);
  assert.equal(result.value.fillBlock, mined.blockHash);
  assert.equal(result.value.state.payment, cost);
  assert.equal(result.value.state.received, lot);
  assert.equal(result.value.state.available, false);
  b.code = "0xbb";
  await assert.rejects(read(), /do not agree/);
  b.code = a.code;
  b.stockAllowance++;
  await assert.rejects(read(), /do not agree/);
});

test("recovery compares both historical balances even if current balances changed and both hosts report identical deltas", async () => {
  const a = fixture(), b = fixture();
  const read = () => agreed([a.reads, b.reads], CHAIN_ID, Number(anchor), (r, block) => buyerSample(r, block, seller, order, fill));
  const { value } = await read();
  assert.equal(value.state.payment, cost);
  assert.notEqual(value.state.usdg, a.after.usdg);
  assert.notEqual(value.state.amzn, a.after.amzn);
  assert.deepEqual(value.balances, {
    before: { ...a.before, hash: a.parentHash },
    after: { ...a.after, hash: mined.blockHash },
  });
  for (const asset of ["usdg", "amzn"] as const) {
    b.before[asset]++;
    b.after[asset]++;
    await assert.rejects(read(), /do not agree/);
    b.before[asset]--;
    b.after[asset]--;
  }
});

test("recovery rejects wrong debits, wrong credits, forks, missing history and offsetting transfers", async () => {
  for (const asset of ["usdg", "amzn"] as const) {
    for (const delta of [1n, -1n]) {
      const f = fixture();
      f.after[asset] += delta;
      await assert.rejects(f.sample(), /balances/);
    }
  }
  const fork = fixture();
  fork.parentHash = digest("other block");
  await assert.rejects(fork.sample(), /balances/);
  const missing = fixture();
  missing.reads.getLogs = async () => { throw new Error("Missing history"); };
  await assert.rejects(missing.sample(), /Missing history/);
  const other = fixture();
  other.blockLogs.push(move(token, seller, zeroAddress, lot));
  assert.equal((await other.sample()).state.payment, cost);
  other.blockLogs.push(move(USDG, seller, buyer, 1n), move(USDG, buyer, seller, 1n));
  await assert.rejects(other.sample(), /Ambiguous/);
});

function partial(quantity = lot / 2n, price = cost / 2n) {
  const f = fixture();
  f.match.data = payload({ quantity, price });
  f.stock.data = toHex(quantity, { size: 32 });
  f.payment.data = toHex(price, { size: 32 });
  f.after.amzn = f.before.amzn + quantity;
  f.after.usdg = f.before.usdg - price;
  return f;
}

test("a lost response recovers from historical settlement and current USDG exposure alone", async () => {
  const a = partial(), b = partial();
  for (const f of [a, b]) {
    f.exposureOnly = true;
    f.history.status = [true, false, 1n, 2n];
    f.allowance = 53n;
    f.nonce = 21;
  }
  const read = () => agreed([a.reads, b.reads], CHAIN_ID, Number(anchor), (r, block) => settlementSample(r, block, seller, order, pending));
  const { value } = await read();
  assert.equal(value.fill.payment, cost / 2n);
  assert.equal(value.fill.received, lot / 2n);
  assert.equal(value.current.allowance, 53n);
  assert.equal(value.current.nonce, 21);
  assert.equal(value.stockCode, keccak256("0xaa"));
  assert.equal(value.usdgCode, keccak256("0xbb"));
  assert.equal(value.portCode, keccak256("0xcc"));
  b.allowance++;
  await assert.rejects(read(), /do not agree/);
  b.allowance--;
  b.history.status = [true, false, 1n, 1n];
  await assert.rejects(read(), /do not agree/);
  b.history.status = a.history.status;
  b.history.stock = "0xdd";
  await assert.rejects(read(), /do not agree/);
});

test("recovery needs the exact mined fill, historical contracts, units, order progress and balance proof", async () => {
  const bad: ((f: ReturnType<typeof fixture>) => void)[] = [
    f => { f.history.stock = ""; },
    f => { f.history.usd = ""; },
    f => { f.history.port = ""; },
    f => { f.history.scale++; },
    f => { f.history.decimals--; },
    f => { f.history.units++; },
    f => { f.history.status = [true, true, 1n, 1n]; },
    f => { f.history.status = [false, false, 0n, 0n]; },
    f => { f.history.status = [true, false, 1n, 2n]; },
    f => { f.history.status = [true, false, 2n, 1n]; },
    f => { f.tx.nonce--; },
    f => { f.nonce = pending.nonce; },
    f => { f.tx.to = f.receipt.to = USDG; },
    f => { f.tx.from = f.receipt.from = seller; },
    f => { f.receipt.status = "reverted"; },
    f => { f.match.topics[1] = pad(buyer); },
    f => { f.payment.data = toHex(cost + 1n, { size: 32 }); },
    f => { f.after.amzn--; },
    f => { f.before.usdg--; },
    f => { f.units++; },
  ];
  for (const change of bad) {
    const f = fixture();
    change(f);
    await assert.rejects(settlementSample(f.reads, anchor, seller, order, pending), /AMZN|Seaport|nonce/);
  }
});

test("recovery reports only the Reader's shares and charge even if it filled the last remainder", async () => {
  for (const [filled, size] of [[1n, 2n], [1n, 1n]] as const) {
    const a = partial(), b = partial();
    a.status = b.status = [true, false, filled, size];
    const { value } = await agreed([a.reads, b.reads], CHAIN_ID, Number(anchor), (r, block) => buyerSample(r, block, seller, order, fill));
    assert.equal(value.state.received, lot / 2n);
    assert.equal(value.state.payment, cost / 2n);
    assert.equal(value.state.available, false);
  }
});

test("partial recovery rejects malformed amounts, invalid status, mismatched transfers and ambiguous balances", async () => {
  for (const f of [partial(0n), partial(lot + 1n), partial(lot / 2n, 0n)]) await assert.rejects(f.sample(), /terms/);
  const bad: ((f: ReturnType<typeof partial>) => void)[] = [
    f => { f.status = [true, false, 1n, 3n]; },
    f => { f.status = [true, false, 3n, 2n]; },
    f => { f.status = [true, true, 1n, 2n]; },
    f => { f.match.topics[1] = pad(buyer); },
    f => { f.stock.topics[1] = pad(buyer); },
    f => { f.payment.topics[2] = pad(buyer); },
    f => { f.stock.data = toHex(lot, { size: 32 }); },
    f => { f.payment.data = toHex(cost, { size: 32 }); },
    f => { f.after.amzn++; },
    f => { f.after.usdg++; },
    f => { f.receipt.logs.push(f.payment); },
    f => { f.blockLogs.push(move(token, seller, buyer, 1n), move(token, buyer, seller, 1n)); },
  ];
  for (const change of bad) {
    const f = partial();
    change(f);
    await assert.rejects(f.sample(), /AMZN|Seaport|transfer|fill/);
  }
});

test("a replacement, revert, incomplete order or mismatched settlement never confirms payment", async () => {
  const bad: ((f: ReturnType<typeof fixture>) => void)[] = [
    f => { f.status = [true, false, 1n, 2n]; },
    f => { f.status = [false, false, 0n, 0n]; },
    f => { f.tx.value = 1n; },
    f => { f.tx.transactionIndex = 1; },
    f => { f.payment.transactionIndex = 1; },
    f => { f.tx.from = seller; },
    f => { f.receipt.to = USDG; },
    f => { f.receipt.status = "reverted"; },
    f => { f.receipt.transactionHash = zeroHash; },
    f => { f.receipt.blockNumber = anchor; },
    f => { f.transactions = []; },
    f => { f.tx.blockHash = zeroHash; },
    f => { f.stock.removed = true; },
    f => { f.match.transactionHash = zeroHash; },
    f => { f.match.topics[1] = pad(buyer); },
    f => { f.match.topics[2] = pad(buyer); },
    f => { f.match.address = token; },
    f => { f.match.data = payload({ hash: zeroHash }); },
    f => { f.match.data = payload({ paidTo: buyer }); },
    f => { f.match.data = payload({ recipient: seller }); },
    f => { f.match.data = payload({ asset: stockTokens.NVDA }); },
    f => { f.match.data = payload({ price: cost + 1n }); },
    f => { f.match.data = payload({ quantity: lot * 2n }); },
    f => { f.payment.address = token; },
    f => { f.payment.topics[2] = pad(buyer); },
    f => { f.stock.topics[1] = pad(buyer); },
    f => { f.stock.data = toHex(lot - 1n, { size: 32 }); },
    f => { f.receipt.logs.pop(); },
    f => { f.receipt.logs.push(f.match); },
    f => { f.receipt.logs.push(f.payment); },
    f => { f.receipt.logs.push({ ...f.payment, topics: [toEventSelector("TransferSingle(address,address,address,uint256,uint256)")] }); },
  ];
  for (const change of bad) {
    const f = fixture();
    change(f);
    await assert.rejects(f.sample(), /AMZN|Seaport|transfer|fill/);
  }
});

test("two agreeing hosts cannot replace a pinned contract", async t => {
  const calls: Record<string, unknown> = {
    eth_chainId: toHex(CHAIN_ID),
    eth_getBlockByNumber: { number: toHex(anchor), hash: digest("block"), timestamp: toHex(anchor), transactions: [] },
    eth_getCode: "0x00",
    eth_getTransactionCount: "0x8",
  };
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init.body));
    let result = calls[method];
    if (method === "eth_call") {
      const { to, data } = params[0];
      const selector = data.slice(0, 10);
      let value = 0n;
      if (selector === toFunctionSelector("decimals()")) value = to.toLowerCase() === token.toLowerCase() ? 18n : 6n;
      if (selector === toFunctionSelector("uiMultiplier()")) value = 10n ** 18n;
      result = toHex(value, { size: 32 });
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  const chains = { chain: { id: CHAIN_ID }, urls: ["https://a.example", "https://b.example"] } as Chains;
  await assert.rejects(readExposure(chains, Number(anchor)), /USDG and Seaport code/);
  await assert.rejects(readBuyer(chains, Number(anchor), seller), /AMZN, USDG and Seaport code/);
});
