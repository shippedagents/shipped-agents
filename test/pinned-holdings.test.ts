import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createPublicClient, createWalletClient, custom, formatEther, getAddress, decodeAbiParameters, decodeFunctionData, encodeAbiParameters, erc20Abi, keccak256, numberToHex, pad, parseAbi, parseAbiParameters, parseEther, parseTransaction, recoverTransactionAddress, RpcRequestError, toEventSelector, toHex, type Address, type Hash, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { gasBook } from "../src/accounts.ts";
import { agentPool, gasFee, type Agent } from "../src/agents.ts";
import { attention } from "../src/alerts.ts";
import { chainOf, queued, type Chains } from "../src/chain.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { openEnclave } from "../src/enclave.ts";
import { DeskError } from "../src/errors.ts";
import { poolGasFloor } from "../src/funding.ts";
import { keystore } from "../src/keystore.ts";
import { silent } from "../src/log.ts";
import { opsMain } from "../src/operator.ts";
import { agreed, buyCalldata, DEADLINE, gasWithMargin, MAX_ATTEMPTS, minOutOf, openPinnedHoldings, SIZE_STEP, sizeTo, spendOf, spentOf } from "../src/pinned/holdings.ts";
import { openStore } from "../src/store.ts";
import { holding, HOOKS, POOL, QUOTER, ROUTER, sealed, TOKEN } from "./pinned-world.ts";
import { cleanup, tempDir } from "./tool-world.ts";

after(cleanup);

/** A small generator with a seed, so a failure names the case it found. */
function* random(seed: number) {
  for (let x = seed >>> 0; ; ) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    yield (x >>> 0) / 2 ** 32;
  }
}

test("property: a buy never spends past its cap, never into the gas it keeps, and never takes less than the quote less its slippage", () => {
  const r = random(4663);
  const wei = (most: bigint) => (BigInt(Math.floor(r.next().value! * 2 ** 31)) * most) / 2n ** 31n;
  for (let n = 0; n < 2_000; n++) {
    const maxIn = wei(10n ** 18n) + 1n;
    const gasCost = wei(10n ** 15n);
    const keep = wei(10n ** 15n);
    const balance = wei(2n * 10n ** 18n);
    const { amountIn, short } = spendOf({ balance, maxIn, gasCost, keep });
    assert.ok(amountIn >= 0n && amountIn <= maxIn, `case ${n}`);
    if (amountIn > 0n) assert.ok(amountIn + gasCost + keep <= balance, `case ${n}`);
    assert.equal(short, maxIn + gasCost + keep > balance ? maxIn + gasCost + keep - balance : 0n, `case ${n}`);
    assert.equal(short === 0n, amountIn === maxIn, `case ${n}`);
    const quote = wei(10n ** 27n);
    const bps = 1 + Math.floor(r.next().value! * 500);
    const minOut = minOutOf(quote, bps);
    assert.ok(minOut <= quote && minOut * 10_000n >= quote * BigInt(10_000 - bps) - 10_000n, `case ${n}`);
    const estimate = wei(10n ** 7n);
    assert.ok(gasWithMargin(estimate) >= estimate + 120_000n && gasWithMargin(estimate) >= (estimate * 3n) / 2n, `case ${n}`);
  }
  assert.deepEqual(spendOf({ balance: 0n, maxIn: 1n, gasCost: 1n, keep: 1n }), { amountIn: 0n, short: 3n });
});

test("the buy calls the pinned router once: exactly the ETH in, at least the floor out, to the sender", () => {
  const calldata = buyCalldata(POOL, 70n, 60n, 1_000n);
  const { args } = decodeFunctionData({ abi: parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]), data: calldata });
  assert.deepEqual([args[0], args[2]], ["0x10", 1_000n]);
  const [actions, params] = decodeAbiParameters(parseAbiParameters("bytes, bytes[]"), args[1][0]!);
  assert.equal(actions, "0x060c0f");
  const [swap] = decodeAbiParameters([{ type: "tuple", components: [{ name: "poolKey", type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] }, { name: "zeroForOne", type: "bool" }, { name: "amountIn", type: "uint128" }, { name: "amountOutMinimum", type: "uint128" }, { name: "minHopPriceX36", type: "uint256" }, { name: "hookData", type: "bytes" }] }], params[0]!);
  assert.deepEqual(swap, { poolKey: { ...POOL, hooks: getAddress(POOL.hooks) }, zeroForOne: true, amountIn: 70n, amountOutMinimum: 60n, minHopPriceX36: 0n, hookData: "0x" });
  assert.deepEqual(decodeAbiParameters(parseAbiParameters("address, uint256"), params[1]!), [POOL.currency0, 70n]);
  assert.deepEqual(decodeAbiParameters(parseAbiParameters("address, uint256"), params[2]!), [POOL.currency1, 60n]);
});

const TRANSFER = toEventSelector("Transfer(address,address,uint256)");
const QUOTE_ABI = [{ type: "function", name: "quoteExactInputSingle", stateMutability: "nonpayable", inputs: [{ name: "params", type: "tuple", components: [{ name: "poolKey", type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] }, { name: "zeroForOne", type: "bool" }, { name: "exactAmount", type: "uint128" }, { name: "hookData", type: "bytes" }] }], outputs: [{ type: "uint256" }, { type: "uint256" }] }] as const;

type Mode = "mine" | "revert" | "hang" | "drop" | "refuse";

/**
 * One chain node behind every client in a test: balances, the pinned contracts, a quote of 100 tokens a wei, and
 * transactions that are mined, reverted, left waiting, dropped or refused as `mode` says. Every block is mined now.
 */
function node(clock: () => number) {
  const s = {
    head: 100n,
    gasPrice: 20_000_000n,
    estimate: 230_000n,
    mode: "mine" as Mode,
    eth: new Map<string, bigint>(),
    tokens: new Map<string, bigint>(),
    mined: new Map<string, number>(),
    pending: new Map<string, number>(),
    txs: new Map<Hash, { from: Address; to: Address; value: bigint; nonce: number; gas: bigint; gasPrice: bigint; data: Hex; block: bigint | null; status: "0x1" | "0x0" | null; logs: unknown[] }>(),
    sent: 0,
    skew: 0n,
    /** Readers, by index, that know no transaction and no receipt: a node behind, or one that lies. */
    blind: new Set<number>(),
  };
  const key = (a: string) => a.toLowerCase();
  const nonceOf = (a: string, tag: string) => (tag === "pending" ? (s.pending.get(key(a)) ?? s.mined.get(key(a)) ?? 0) : (s.mined.get(key(a)) ?? 0));
  const zeroish = `0x${"0".repeat(64)}`;
  const block = (n: bigint) => ({ number: numberToHex(n), hash: keccak256(numberToHex(n)), parentHash: keccak256(numberToHex(n - 1n)), timestamp: numberToHex(clock()), baseFeePerGas: numberToHex(s.gasPrice), gasLimit: "0x1c9c380", gasUsed: "0x0", transactions: [], miner: `0x${"0".repeat(40)}`, nonce: "0x0000000000000000", difficulty: "0x0", extraData: "0x", logsBloom: `0x${"0".repeat(512)}`, receiptsRoot: zeroish, sha3Uncles: zeroish, stateRoot: zeroish, transactionsRoot: zeroish, size: "0x0", uncles: [] });
  const txView = (hash: Hash) => {
    const t = s.txs.get(hash);
    if (!t) return null;
    return { hash, from: t.from, to: t.to, value: numberToHex(t.value), nonce: numberToHex(t.nonce), gas: numberToHex(t.gas), gasPrice: numberToHex(t.gasPrice), input: t.data, blockNumber: t.block === null ? null : numberToHex(t.block), blockHash: t.block === null ? null : keccak256(numberToHex(t.block)), transactionIndex: t.block === null ? null : "0x0", type: "0x0", chainId: "0x1237", v: "0x1b", r: zeroish, s: zeroish };
  };
  const transport = (reader = 0) => custom({
    async request({ method, params }: { method: string; params?: unknown }) {
      const p = (params ?? []) as unknown[];
      switch (method) {
        case "eth_chainId": return "0x1237";
        case "eth_blockNumber": return numberToHex(s.head);
        case "eth_getBlockByNumber": return block(p[0] === "latest" || p[0] === "pending" ? s.head : BigInt(p[0] as string));
        case "eth_getCode": return [ROUTER, QUOTER, TOKEN].some((a) => key(a) === key(p[0] as string)) ? "0x6000" : "0x";
        case "eth_getBalance": return numberToHex((s.eth.get(key(p[0] as string)) ?? 0n) + (reader ? s.skew : 0n));
        case "eth_getTransactionCount": return numberToHex(nonceOf(p[0] as string, p[1] as string));
        case "eth_gasPrice": return numberToHex(s.gasPrice);
        case "eth_maxPriorityFeePerGas": return "0x0";
        case "eth_estimateGas": {
          const tx = p[0] as { from: string; value?: Hex };
          const overridden = p[2] !== undefined;
          if (!overridden && BigInt(tx.value ?? "0x0") > (s.eth.get(key(tx.from)) ?? 0n)) throw new RpcRequestError({ body: {}, url: "fake", error: { code: -32000, message: "insufficient funds for transfer" } });
          return numberToHex(s.estimate);
        }
        case "eth_call": {
          const { to, data } = p[0] as { to: string; data: Hex };
          if (key(to) === key(QUOTER)) {
            const { args } = decodeFunctionData({ abi: QUOTE_ABI, data });
            return encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [args[0].exactAmount * 100n, 150_000n]);
          }
          if (key(to) === key(TOKEN)) {
            const { functionName, args } = decodeFunctionData({ abi: [...erc20Abi, ...parseAbi(["function decimals() view returns (uint8)"])], data });
            if (functionName === "decimals") return encodeAbiParameters([{ type: "uint8" }], [18]);
            if (functionName === "balanceOf") return encodeAbiParameters([{ type: "uint256" }], [s.tokens.get(key(args![0] as string)) ?? 0n]);
          }
          throw new Error(`fake node: eth_call to ${to}`);
        }
        case "eth_sendRawTransaction": {
          const raw = p[0] as Hex;
          const hash = keccak256(raw);
          if (s.mode === "refuse") throw new RpcRequestError({ body: {}, url: "fake", error: { code: -32000, message: "nonce too low" } });
          s.sent++;
          const t = parseTransaction(raw);
          const from = await recoverTransactionAddress({ serializedTransaction: raw as never });
          const entry = { from, to: t.to!, value: t.value ?? 0n, nonce: t.nonce!, gas: t.gas!, gasPrice: t.gasPrice!, data: t.data!, block: null as bigint | null, status: null as "0x1" | "0x0" | null, logs: [] as unknown[] };
          if (s.mode === "drop") return hash;
          s.txs.set(hash, entry);
          s.pending.set(key(from), t.nonce! + 1);
          if (s.mode === "hang") return hash;
          land(hash);
          return hash;
        }
        case "eth_getTransactionReceipt": {
          if (s.blind.has(reader)) return null;
          const t = s.txs.get(p[0] as Hash);
          if (!t || t.block === null) return null;
          return { transactionHash: p[0], blockNumber: numberToHex(t.block), blockHash: keccak256(numberToHex(t.block)), transactionIndex: "0x0", from: t.from, to: t.to, status: t.status, logs: t.logs, gasUsed: numberToHex(200_000n), effectiveGasPrice: numberToHex(t.gasPrice), cumulativeGasUsed: numberToHex(200_000n), contractAddress: null, logsBloom: `0x${"0".repeat(512)}`, type: "0x0" };
        }
        case "eth_getTransactionByHash": return s.blind.has(reader) ? null : txView(p[0] as Hash);
        default: throw new Error(`fake node: ${method}`);
      }
    },
  });
  /** Mines a waiting transaction now: the swap pays its quote to the sender, or it reverts with only its gas spent. */
  function land(hash: Hash) {
    const t = s.txs.get(hash)!;
    s.head += 1n;
    t.block = s.head;
    s.head += 1n;
    s.mined.set(key(t.from), t.nonce + 1);
    const gas = 200_000n * t.gasPrice;
    s.eth.set(key(t.from), (s.eth.get(key(t.from)) ?? 0n) - gas - (s.mode === "revert" ? 0n : t.value));
    if (s.mode === "revert") {
      t.status = "0x0";
      return;
    }
    t.status = "0x1";
    const out = t.value * 100n;
    s.tokens.set(key(t.from), (s.tokens.get(key(t.from)) ?? 0n) + out);
    t.logs = [{ address: TOKEN, topics: [TRANSFER, pad(HOOKS), pad(t.from)], data: toHex(out, { size: 32 }), blockNumber: numberToHex(t.block), blockHash: keccak256(numberToHex(t.block)), transactionHash: hash, transactionIndex: "0x0", logIndex: "0x0", removed: false }];
  }
  return { s, transport, land };
}

/** A desk's pinned holdings over one fake node, with two readers, a clock the test moves, and `agents` pool agents from 7 up. */
function world({ pins, agents = 1, cap }: { pins?: Record<string, unknown>[]; agents?: number; cap?: bigint } = {}) {
  const clock = { at: 1_797_000_000 };
  const now = () => clock.at;
  const accounts = Array.from({ length: agents }, () => queued(privateKeyToAccount(generatePrivateKey())));
  const account = accounts[0]!;
  const n = node(now);
  const chain = chainOf(4663, ["http://fake.test"]);
  const client = (reader = 0) => createPublicClient({ chain, transport: n.transport(reader), pollingInterval: 5, cacheTime: 0 }) as PublicClient;
  const chains: Pick<Chains, "reads" | "writer" | "urls"> = { reads: client(), writer: (a) => createWalletClient({ account: a, chain, transport: n.transport() }), urls: [] };
  const dir = tempDir("sa-pinned-");
  const list: Record<string, unknown>[] = (pins ?? accounts.map((a, i) => holding({ agentId: String(7 + i), wallet: a.address }))).map((p) => ({ ...p, wallet: p.wallet ?? account.address }));
  const total = list.reduce((sum, p) => sum + BigInt(p.maxIn as string) + BigInt(p.maxGas as string), 0n);
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: dir, SA_CHAIN_ID: "4663", ...(list.length ? sealed({ SA_PINNED_HOLDINGS: JSON.stringify(list), SA_PINNED_HOLDINGS_CAP: String(cap ?? total) }) : {}) });
  const store = openStore(dir);
  accounts.forEach((a, i) => store.agents.add({ agent_id: String(7 + i), wallet: a.address, key_name: `agent-${7 + i}`, kind: "pool", status: "idle" }));
  const agentOf = (id: string): Agent => ({ id: BigInt(id), row: store.agents.get(id)!, account: accounts[Number(id) - 7]!, shipped: {} as never });
  const agent = agentOf("7");
  let readers = [client(), client(1)];
  const pinned = openPinnedHoldings({ config, store, chains, log: silent, now, readers: () => readers, receiptWait: 300 });
  // What the wallet keeps for its work, at the fee the desk reads from the node.
  const keep = () => gasFee(chains.reads).then((fee) => poolGasFloor(config, fee));
  const fund = (wei: bigint, i = 0) => n.s.eth.set(accounts[i]!.address.toLowerCase(), wei);
  return { n, clock, account, accounts, agent, agentOf, store, config, pinned, keep, fund, dir, chains, setReaders: (list: PublicClient[]) => (readers = list), client };
}

/** The least ETH in, in whole sizing steps, whose take at the fake node's price of 100 a wei reaches `need` after 99 bps. */
const sizedFor = (need: bigint) => {
  let steps = 1n;
  while (minOutOf(steps * SIZE_STEP * 100n, 99) < need) steps++;
  return steps * SIZE_STEP;
};
const FLOOR = 6n * 10n ** 18n;

const code = (name: string) => (error: unknown) => error instanceof DeskError && error.code === name;
type Shown = Record<string, unknown>;

test("chain readers on two hosts must agree at the second-newest current head, and a reader behind or alone stops the buy", async () => {
  const w = world();
  const [a, b] = [w.client(), w.client()];
  const read = async (reads: PublicClient, block: bigint) => ({ block, eth: await reads.getBalance({ address: w.account.address, blockNumber: block }) });
  assert.deepEqual((await agreed([a, b], 4663, w.clock.at, read)).block, 100n);
  await assert.rejects(agreed([a], 4663, w.clock.at, read), code("two_readers"));
  await assert.rejects(agreed([a, b], 4663, w.clock.at + 121, read), code("two_readers"));
  await assert.rejects(agreed([a, b], 1, w.clock.at, read), code("two_readers"));
  w.n.s.skew = 1n;
  await assert.rejects(agreed([a, w.client(1)], 4663, w.clock.at, read), code("readers_disagree"));
});

test("the dry run sizes the buy to the least ETH that reaches the floor, any input may be looked at, and --send buys once only if it reaches the floor", async () => {
  const w = world();
  const pin = w.config.pinnedHoldings[0]!;
  const keep = await w.keep();
  assert.ok(keep > 0n);
  const sized = sizedFor(FLOOR);
  assert.ok(sized < pin.maxIn && minOutOf((sized - SIZE_STEP) * 100n, 99) < FLOOR);
  const cost = gasWithMargin(230_000n) * ((20_000_000n * 5n) / 4n);
  // Funded short, the dry run shows what is missing, and nothing is sent.
  w.fund(sized / 2n);
  const half = (await w.pinned.buy(w.agent, "7")) as Shown;
  assert.deepEqual([half.sent, half.ready, half.state, half.sized, parseEther(half.amountIn as string)], [false, false, "pinned", true, sized]);
  assert.equal(parseEther(half.short as string), sized + cost + keep - sized / 2n);
  assert.match(String(half.why), /Send it /);
  await assert.rejects(w.pinned.buy(w.agent, "7", { send: half.amountIn as string }), code("not_ready"));
  w.fund(pin.maxIn + cost + keep);
  const dry = (await w.pinned.buy(w.agent, "7")) as Shown;
  assert.deepEqual([parseEther(dry.amountIn as string), dry.short, dry.ready, dry.minHold, dry.gasLimit], [sized, "0", true, "6", gasWithMargin(230_000n).toString()]);
  // A smaller input may be looked at; it is not sent, since it leaves the wallet under its floor.
  const less = (await w.pinned.buy(w.agent, "7", { input: "0.05" })) as Shown;
  assert.deepEqual([less.amountIn, less.sized, less.ready, less.quote, less.minOut], ["0.05", false, false, "5", "4.9505"]);
  assert.match(String(less.why), /under its floor of 6/);
  await assert.rejects(w.pinned.buy(w.agent, "7", { send: "0.05" }), code("not_ready"));
  await assert.rejects(w.pinned.buy(w.agent, "7", { send: "0.0700001" }), (error: unknown) => code("not_ready")(error) && /over the 0.07 ETH cap/.test((error as Error).message));
  assert.equal(w.n.s.sent, 0);
  const bought = (await w.pinned.buy(w.agent, "7", { send: dry.amountIn as string })) as Shown;
  assert.deepEqual([bought.state, bought.sent, bought.bought, bought.paid], ["held", true, (sized * 100n).toString(), dry.amountIn]);
  const sent = [...w.n.s.txs.values()][0]!;
  assert.deepEqual([sent.to.toLowerCase(), sent.value, sent.gas * sent.gasPrice <= pin.maxGas], [ROUTER.toLowerCase(), sized, true]);
  assert.equal(sent.data, buyCalldata(pin.route.pool, sized, minOutOf(sized * 100n, 99), BigInt(w.clock.at + DEADLINE)));
  // No repeat buy and no top-up, asked any way.
  for (const ask of [{}, { send: dry.amountIn as string }, { input: "0.01" }]) {
    const again = (await w.pinned.buy(w.agent, "7", ask)) as Shown;
    assert.deepEqual([again.state, again.sent], ["held", false]);
  }
  assert.equal(w.n.s.sent, 1);
  assert.match(w.pinned.holds("7")!, /holds a pinned token until/);
  assert.deepEqual(await w.pinned.alerts(), []);
  w.n.s.tokens.set(w.account.address.toLowerCase(), sized * 100n - 1n);
  const [short] = await w.pinned.alerts();
  assert.deepEqual([short!.kind, short!.key], ["holding_short", "holding:7"]);
  assert.match(short!.detail, /less than the 6\.\d+ it bought/);
});

test("property: the buy is sized to the least step whose take after slippage reaches the floor, or to the cap when none does", async () => {
  const r = random(20261218);
  for (let n = 0; n < 200; n++) {
    const price = 1n + BigInt(Math.floor(r.next().value! * 1_000_000));
    const maxIn = SIZE_STEP * (1n + BigInt(Math.floor(r.next().value! * 10_000)));
    const bps = 1 + Math.floor(r.next().value! * 100);
    const need = BigInt(Math.floor(r.next().value! * 2 ** 40)) * price;
    const quoteOf = async (amount: bigint) => amount * price;
    const amount = await sizeTo(need, { maxIn, slippageBps: bps }, quoteOf);
    assert.ok(amount > 0n && amount <= maxIn, `case ${n}`);
    const reaches = (a: bigint) => minOutOf(a * price, bps) >= need;
    if (reaches(maxIn)) {
      assert.ok(reaches(amount), `case ${n}`);
      assert.ok(amount === SIZE_STEP || amount % SIZE_STEP === 0n || amount === maxIn, `case ${n}`);
      if (amount > SIZE_STEP && amount < maxIn) assert.ok(!reaches(amount - SIZE_STEP), `case ${n}`);
    } else assert.equal(amount, maxIn, `case ${n}`);
  }
});

test("every pinned buy of the desk together stays under the desk-wide cap, gas and failed buys counted, and one buy runs at a time after the last landed", async () => {
  const sized = sizedFor(FLOOR);
  const cost = gasWithMargin(230_000n) * ((20_000_000n * 5n) / 4n);
  // Room for one buy and one reverted send's gas, not for a second buy.
  const w = world({ agents: 2, cap: 2n * cost + sized + sized / 2n });
  w.fund(10n ** 18n, 0);
  w.fund(10n ** 18n, 1);
  w.n.s.mode = "revert";
  await assert.rejects(w.pinned.buy(w.agent, "7", { send: formatEther(sized) }), code("buy_reverted"));
  w.n.s.mode = "mine";
  const first = (await w.pinned.buy(w.agent, "7", { send: formatEther(sized) })) as Shown;
  assert.equal(first.state, "held");
  const second = (await w.pinned.buy(w.agentOf("8"), "8")) as Shown;
  assert.equal(second.ready, false);
  assert.equal(second.spentAll, formatEther(2n * cost + sized));
  assert.match(String(second.why), /may spend 0\.\d+ ETH together, gas and failed buys included/);
  await assert.rejects(w.pinned.buy(w.agentOf("8"), "8", { send: formatEther(sized) }), code("not_ready"));
  assert.equal(w.n.s.sent, 2);

  const two = world({ agents: 2 });
  two.fund(10n ** 18n, 0);
  two.fund(10n ** 18n, 1);
  // One buy at a time across the desk.
  const buying = two.pinned.buy(two.agent, "7", { send: formatEther(sized) });
  await assert.rejects(two.pinned.buy(two.agentOf("8"), "8"), code("busy"));
  await buying;
  // A quote from before the last pinned buy landed is not used.
  two.store.db.prepare("update pinned_holdings set block = 100000 where agent_id = '7'").run();
  assert.match(String(((await two.pinned.buy(two.agentOf("8"), "8")) as Shown).why), /before the last pinned buy landed in block 100000/);
  two.store.db.prepare("update pinned_holdings set block = 1 where agent_id = '7'").run();
  // Another agent's buy without an outcome holds every other quote back.
  const three = world({ agents: 2 });
  three.fund(10n ** 18n, 0);
  three.fund(10n ** 18n, 1);
  three.n.s.mode = "hang";
  await assert.rejects(three.pinned.buy(three.agent, "7", { send: formatEther(sized) }), code("buy_unconfirmed"));
  assert.match(String(((await three.pinned.buy(three.agentOf("8"), "8")) as Shown).why), /Agent 7's pinned buy has no outcome yet/);
  assert.equal(((await two.pinned.buy(two.agentOf("8"), "8")) as Shown).ready, true);
  // A buy no node shows any more still counts in full: under a cap with room for one, no second goes out.
  const dropped = world();
  dropped.fund(10n ** 18n);
  dropped.n.s.mode = "drop";
  await assert.rejects(dropped.pinned.buy(dropped.agent, "7", { send: "0.07" }), code("buy_unconfirmed"));
  dropped.clock.at += 121;
  assert.match(String(((await dropped.pinned.buy(dropped.agent, "7")) as Shown).why), /gas and failed buys included/);
  assert.equal(dropped.n.s.sent, 1);
});

test("a buy that reverted spent only its gas, and the next one may go; one that may still land is waited for, never sent again", async () => {
  const w = world();
  const pin = w.config.pinnedHoldings[0]!;
  w.fund(10n ** 18n);
  w.n.s.mode = "revert";
  await assert.rejects(w.pinned.buy(w.agent, "7", { send: "0.07" }), code("buy_reverted"));
  assert.equal(w.pinned.attempts("7")[0]!.reverted, true);
  w.n.s.mode = "hang";
  await assert.rejects(w.pinned.buy(w.agent, "7", { send: "0.07" }), code("buy_unconfirmed"));
  assert.equal(w.n.s.sent, 2);
  // Later, and after a restart, the journal answers first: the waiting buy is read, not repeated.
  w.clock.at += 3_600;
  const restarted = openPinnedHoldings({ config: w.config, store: w.store, chains: w.chains, log: silent, now: () => w.clock.at, readers: () => [w.client(), w.client()], receiptWait: 300 });
  const waiting = (await restarted.buy(w.agent, "7")) as Shown;
  assert.equal(waiting.sent, false);
  assert.match(String(waiting.pending), /^0x/);
  await assert.rejects(restarted.buy(w.agent, "7", { send: "0.07" }), code("buy_pending"));
  await assert.rejects(restarted.done("7", "too early"), code("buy_pending"));
  const [open] = await restarted.alerts();
  assert.equal(open!.kind, "holding_open");
  w.n.s.mode = "mine";
  w.n.land(waiting.pending as Hash);
  const held = (await restarted.buy(w.agent, "7")) as Shown;
  assert.deepEqual([held.state, held.bought], ["held", (pin.maxIn * 100n).toString()]);
  assert.equal(w.n.s.sent, 2);
});

test("a revert one reader alone shows frees no second buy, and the cap counts the first in full until two readers agree", async () => {
  const w = world();
  const pin = w.config.pinnedHoldings[0]!;
  w.fund(10n ** 18n);
  w.n.s.blind.add(1);
  w.n.s.mode = "revert";
  await assert.rejects(w.pinned.buy(w.agent, "7", { send: "0.07" }), code("buy_unconfirmed"));
  const [attempt] = w.pinned.attempts("7");
  assert.equal(attempt!.reverted, undefined);
  const full = BigInt(attempt!.gas) * BigInt(attempt!.gasPrice) + pin.maxIn;
  const waiting = (await w.pinned.buy(w.agent, "7")) as Shown;
  assert.deepEqual([waiting.sent, waiting.pending, spentOf(w.pinned.attempts("7"))], [false, attempt!.hash, full]);
  await assert.rejects(w.pinned.buy(w.agent, "7", { send: "0.07" }), code("buy_pending"));
  assert.equal(w.n.s.sent, 1);
  // Once the second reader shows the same reverted receipt, only the gas counts and the next buy may go.
  w.n.s.blind.clear();
  const freed = (await w.pinned.buy(w.agent, "7")) as Shown;
  assert.deepEqual([freed.ready, freed.spentAll], [true, formatEther(full - pin.maxIn)]);
  assert.equal(w.pinned.attempts("7")[0]!.settled, "reverted");
  w.n.s.mode = "mine";
  assert.equal(((await w.pinned.buy(w.agent, "7", { send: String(freed.amountIn) })) as Shown).state, "held");
  assert.equal(w.n.s.sent, 2);
});

test("a send a node refused counts in full until two readers know nothing of it and the wallet's nonce has moved past it", async () => {
  const sized = sizedFor(FLOOR);
  const cost = gasWithMargin(230_000n) * ((20_000_000n * 5n) / 4n);
  // Room for one buy and its gas, not for a refused send's ETH beside it.
  const w = world({ cap: sized + 2n * cost });
  w.fund(10n ** 18n);
  w.n.s.mode = "refuse";
  await assert.rejects(w.pinned.buy(w.agent, "7", { send: formatEther(sized) }), code("buy_not_sent"));
  w.n.s.mode = "mine";
  const held = (await w.pinned.buy(w.agent, "7")) as Shown;
  assert.equal(held.ready, false, "one node's refusal is not enough to spend the ETH again");
  assert.match(String(held.why), /gas and failed buys included/);
  // Another transaction of the wallet's took the nonce, and neither reader knows the refused one.
  w.n.s.mined.set(w.account.address.toLowerCase(), 1);
  const freed = (await w.pinned.buy(w.agent, "7")) as Shown;
  assert.equal(freed.ready, true, String(freed.why));
  assert.equal(w.pinned.attempts("7")[0]!.settled, "gone");
  assert.equal(((await w.pinned.buy(w.agent, "7", { send: formatEther(sized) })) as Shown).state, "held");
});

test("a buy no node took is passed over once it can no longer land, a refused one at once, and after three sends nothing more goes out", async () => {
  // A cap with room for three buys: one that may have reached a node is counted in full until it lands or cannot.
  const w = world({ pins: [holding({ wallet: undefined, maxIn: "300000000000000000" })] });
  w.fund(10n ** 18n);
  w.n.s.mode = "refuse";
  await assert.rejects(w.pinned.buy(w.agent, "7", { send: "0.07" }), code("buy_not_sent"));
  assert.equal(w.pinned.attempts("7")[0]!.refused, true);
  w.n.s.mode = "drop";
  await assert.rejects(w.pinned.buy(w.agent, "7", { send: "0.07" }), code("buy_unconfirmed"));
  // Within two minutes of signing, a broadcast that may have reached a node is still waited for.
  assert.match(String(((await w.pinned.buy(w.agent, "7")) as Shown).pending), /^0x/);
  w.clock.at += 121;
  assert.equal(((await w.pinned.buy(w.agent, "7")) as Shown).ready, true);
  assert.equal(w.pinned.attempts("7")[1]!.lost, true);
  await assert.rejects(w.pinned.buy(w.agent, "7", { send: "0.07" }), code("buy_unconfirmed"));
  w.clock.at += 121;
  await assert.rejects(w.pinned.buy(w.agent, "7", { send: "0.07" }), code("buy_unconfirmed"));
  w.clock.at += 121;
  await assert.rejects(w.pinned.buy(w.agent, "7", { send: "0.07" }), code("buy_attempts"));
  assert.equal(w.pinned.attempts("7").filter((a) => a.hash).length, MAX_ATTEMPTS + 1);
  assert.equal(w.n.s.sent, MAX_ATTEMPTS);
});

test("the buy waits for gas under its cap, refuses a wallet that already holds the token, and never buys after its time", async () => {
  const w = world();
  w.fund(10n ** 18n);
  w.n.s.gasPrice = 100_000_000n;
  const dear = (await w.pinned.buy(w.agent, "7")) as Shown;
  assert.equal(dear.ready, false);
  assert.match(String(dear.why), /over the 0.00002 ETH the setting allows/);
  await assert.rejects(w.pinned.buy(w.agent, "7", { send: "0.07" }), code("not_ready"));
  w.n.s.gasPrice = 20_000_000n;
  // A stray transfer of a little does not stop the buy; a buy's worth does.
  w.n.s.tokens.set(w.account.address.toLowerCase(), 1n);
  assert.equal(((await w.pinned.buy(w.agent, "7")) as Shown).ready, true);
  w.n.s.tokens.set(w.account.address.toLowerCase(), 7n * 10n ** 16n);
  assert.match(String(((await w.pinned.buy(w.agent, "7")) as Shown).why), /already holds/);
  w.n.s.tokens.clear();
  w.fund(0n);
  assert.match(String(((await w.pinned.buy(w.agent, "7")) as Shown).why), /holds 0 ETH, and this buy takes 0\.0606 ETH/);
  w.fund(10n ** 18n);
  // Another transaction of the wallet's still waiting: the buy waits for it.
  w.n.s.pending.set(w.account.address.toLowerCase(), 1);
  assert.match(String(((await w.pinned.buy(w.agent, "7")) as Shown).why), /a transaction waiting at nonce 0/);
  w.n.s.pending.clear();
  // Within a minute of its time on the chain's clock, nothing is bought; within five, the router takes it no later than then.
  w.clock.at = 1_800_000_000 - 50;
  assert.match(String(((await w.pinned.buy(w.agent, "7")) as Shown).why), /within a minute of the holding's time/);
  w.clock.at = 1_800_000_000 - 120;
  await w.pinned.buy(w.agent, "7", { send: "0.07" });
  const [sent] = [...w.n.s.txs.values()];
  const { args } = decodeFunctionData({ abi: parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]), data: sent!.data });
  assert.equal(args[2], 1_800_000_000n);
  const late = world();
  late.clock.at = 1_800_000_000;
  late.fund(10n ** 18n);
  await assert.rejects(late.pinned.buy(late.agent, "7"), code("hold_passed"));
  assert.equal(late.n.s.sent, 0);
});

test("only the pinned pool agent, on its own wallet, buys", async () => {
  const w = world({ pins: [holding({ wallet: privateKeyToAccount(generatePrivateKey()).address })] });
  await assert.rejects(w.pinned.buy(w.agent, "7"), code("wrong_wallet"));
  await assert.rejects(w.pinned.buy(w.agent, "8"), code("not_pinned"));
  await assert.rejects(w.pinned.buy(null, "7"), code("not_found"));
  const seat = world();
  seat.store.agents.setStatus("7", "retired");
  await assert.rejects(seat.pinned.buy({ ...seat.agent, row: seat.store.agents.get("7")! }, "7"), code("not_pool"));
});

test("a holding is marked done only after its time on both clocks; a pin that never bought, at any time; and then the wallet is free", async () => {
  const w = world();
  assert.match(w.pinned.holds("7")!, /is pinned to buy and hold/);
  w.fund(10n ** 18n);
  await w.pinned.buy(w.agent, "7", { send: "0.07" });
  await assert.rejects(w.pinned.done("7", "too early"), code("holding_until"));
  w.clock.at = 1_800_000_000;
  const done = await w.pinned.done("7", "the commission ended");
  assert.deepEqual([done.state, done.doneReason], ["done", "the commission ended"]);
  assert.equal(w.pinned.holds("7"), null);
  await assert.rejects(w.pinned.done("7", "again"), code("already_done"));
  assert.deepEqual(((await w.pinned.buy(w.agent, "7")) as Shown).state, "done");
  const never = world();
  assert.equal((await never.pinned.done("7", "no commission")).state, "done");
  assert.equal(never.pinned.holds("7"), null);
  await assert.rejects(never.pinned.done("8", "unknown"), code("not_pinned"));
});

test("off, nothing is pinned, nothing is read and no table is made", async () => {
  const w = world({ pins: [] as Record<string, unknown>[] });
  assert.equal(w.pinned.on(), false);
  assert.equal(w.pinned.holds("7"), null);
  assert.deepEqual(w.pinned.list(), []);
  assert.deepEqual(await w.pinned.alerts(), []);
  assert.equal(w.store.db.prepare("select 1 from sqlite_master where name = 'pinned_holdings'").get(), undefined);
});

test("the pool refuses to rotate a pinned agent's wallet before anything moves", async () => {
  const w = world();
  const config = { ...w.config, engagementRegistry: privateKeyToAccount(generatePrivateKey()).address } as typeof w.config;
  const enclave = await openEnclave({ dataDir: w.dir, dev: true });
  const pool = agentPool({ config, chains: w.chains as Chains, keys: keystore(w.dir, enclave.sealer), enclave, store: w.store, desk: privateKeyToAccount(generatePrivateKey()), log: silent, pinned: w.pinned });
  await assert.rejects(pool.rotate("7"), (error: Error & { code?: string }) => error.code === "holding" && /SA_PINNED_HOLDINGS/.test(error.message));
  assert.equal(w.store.db.prepare("select count(*) as n from wallet_rotations").get()!.n, 0);
  assert.equal(w.n.s.sent, 0);
});

test("a wallet holding less than it bought is raised once as an alert, and cleared once it holds it again", async () => {
  const w = world();
  w.fund(10n ** 18n);
  await w.pinned.buy(w.agent, "7", { send: "0.07" });
  const alerts = attention({ config: { publicUrl: "https://desk.test", alerts: { webhook: null, secret: null } }, store: w.store, till: { stuck: () => [] }, mail: { pauses: () => [] }, pool: { failing: () => [], rotations: () => [] }, funding: async () => [], holdings: () => w.pinned.alerts(), log: silent, now: () => w.clock.at });
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts, []);
  const bought = w.n.s.tokens.get(w.account.address.toLowerCase())!;
  w.n.s.tokens.set(w.account.address.toLowerCase(), bought / 2n);
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts.map((a) => a.kind), ["holding_short"]);
  w.n.s.tokens.set(w.account.address.toLowerCase(), bought);
  await alerts.pass();
  assert.deepEqual(alerts.list().alerts, []);
});

test("ops holding commands are a dry run unless --send names the amount, and status says what each agent holds and until when", async () => {
  const calls: { method: string; path: string; body: string }[] = [];
  const status = { paused: null, takesNewWork: true, inviteOnly: false, invited: 0, modelKey: null, alerts: null, holdings: [
    { agentId: "7", wallet: "0x1", token: TOKEN, state: "held", holdUntil: 1_800_000_000, holdUntilAt: "2027-01-15T08:00:00Z", bought: "8491066054130634818889166", decimals: 18, tx: "0xab", boughtAt: 1, balance: "1", checkedAt: 1, doneAt: null, doneReason: null },
    { agentId: "8", wallet: "0x2", token: TOKEN, state: "pinned", holdUntil: 1_800_000_000, holdUntilAt: "2027-01-15T08:00:00Z", bought: null, decimals: null, tx: null, boughtAt: null, balance: null, checkedAt: null, doneAt: null, doneReason: null },
  ] };
  const fetcher = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname + new URL(url).search;
    if (path === "/v1/config") return Response.json({ publicUrl: "https://desk.test" });
    calls.push({ method: init?.method ?? "GET", path, body: String(init?.body ?? "") });
    return Response.json(path === "/v1/ops/status" ? status : {});
  }) as typeof fetch;
  const lines: string[] = [];
  const run = (argv: string[]) => opsMain(argv, { env: { SA_OPERATOR_KEY: generatePrivateKey(), SHIPPED_AGENTS_URL: "https://desk.test" }, fetcher, out: (l) => void lines.push(l), err: (l) => void lines.push(l) });
  assert.equal(await run(["holding", "buy", "7"]), 0);
  assert.equal(await run(["holding", "buy", "7", "--send", "0.07"]), 0);
  assert.equal(await run(["holding", "done", "7", "the", "commission", "ended"]), 0);
  assert.equal(await run(["holdings"]), 0);
  assert.equal(await run(["signed", "--agent", "7"]), 0);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path} ${c.body}`), [
    "POST /v1/ops/holdings/7/buy {}",
    'POST /v1/ops/holdings/7/buy {"amount":"0.07"}',
    'POST /v1/ops/holdings/7/done {"reason":"the commission ended"}',
    "GET /v1/ops/holdings ",
    "GET /v1/ops/signed?agent=7 ",
  ]);
  for (const bad of [["holding"], ["holding", "buy"], ["holding", "sell", "7"], ["holding", "done", "7"], ["holding", "buy", "7", "--send"], ["holdings", "7"]]) assert.equal(await run(bad), 2, bad.join(" "));
  lines.length = 0;
  assert.equal(await run(["status"]), 0);
  assert.ok(lines.includes(`Agent 7 holds 8491066.054130634818889166 of ${TOKEN} until 2027-01-15T08:00:00Z, bought in 0xab. ITS WALLET HELD ONLY 0.000000000000000001 AT THE LAST CHECK.`), lines.join("\n"));
  assert.ok(lines.includes(`Agent 8 is pinned to buy ${TOKEN} and hold it until 2027-01-15T08:00:00Z. Not bought yet: ops holding buy 8 shows the buy.`));
});

test("a holding is never marked done while its buy is under way, nor while the wallet holds the token a lost buy may have bought", async () => {
  const w = world();
  w.fund(10n ** 18n);
  const buying = w.pinned.buy(w.agent, "7", { send: "0.07" });
  await assert.rejects(w.pinned.done("7", "the commission ended"), code("busy"));
  assert.equal(((await buying) as Shown).state, "held");

  const lost = world();
  lost.fund(10n ** 18n);
  lost.n.s.mode = "drop";
  await assert.rejects(lost.pinned.buy(lost.agent, "7", { send: "0.07" }), code("buy_unconfirmed"));
  lost.clock.at += 121;
  await lost.pinned.buy(lost.agent, "7");
  assert.equal(lost.pinned.attempts("7")[0]!.lost, true);
  lost.n.s.tokens.set(lost.account.address.toLowerCase(), 7n * 10n ** 18n);
  await assert.rejects(lost.pinned.done("7", "the commission ended"), code("holding_unrecorded"));
  lost.n.s.tokens.clear();
  // A buy that starts while the holding is being checked stops the marking: it is never marked done under a buy.
  const marking = lost.pinned.done("7", "the commission ended");
  const racing = lost.pinned.buy(lost.agent, "7").catch(() => null);
  await assert.rejects(marking, code("busy"));
  await racing;
  assert.equal((await lost.pinned.done("7", "the commission ended")).state, "done");
});

test("a buy that landed as another version at its nonce is found in the desk's gas book, and never bought again", async () => {
  const w = world();
  gasBook(w.store.db, { log: silent });
  w.fund(10n ** 18n);
  w.n.s.mode = "hang";
  await assert.rejects(w.pinned.buy(w.agent, "7", { send: "0.07" }), code("buy_unconfirmed"));
  const [first] = w.pinned.attempts("7");
  const original = w.n.s.txs.get(first!.hash!)!;
  // The same buy at the same nonce for a higher fee landed, and no node has the first any more.
  const raw = await w.account.signTransaction({ chainId: 4663, nonce: first!.nonce!, to: original.to, value: original.value, data: original.data, gas: original.gas, gasPrice: original.gasPrice * 2n, type: "legacy" });
  w.n.s.txs.delete(first!.hash!);
  w.n.s.mode = "mine";
  await w.client().sendRawTransaction({ serializedTransaction: raw });
  w.store.db.prepare("insert into gas (chain_id, tx, wallet, nonce, purpose, agent_id, state, at) values (4663, ?, ?, ?, 'holding', '7', 'sent', ?)").run(keccak256(raw), w.account.address.toLowerCase(), first!.nonce!, w.clock.at);
  const held = (await w.pinned.buy(w.agent, "7")) as Shown;
  assert.deepEqual([held.state, held.tx], ["held", keccak256(raw)]);
  assert.equal(w.n.s.sent, 2);
});
