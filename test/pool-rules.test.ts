import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicClient, custom, decodeFunctionData, encodeAbiParameters, encodeFunctionResult, erc20Abi, numberToHex, parseAbi, parseEther, type Address, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { loadConfig, DEV_PRICES } from "../src/config.ts";
import { excessOf, freeOf, refusal, reservedOf, sendable, spendable, targetOf, type Hold, type PoolView } from "../src/pool/book.ts";
import { ethFor, minOutOf, RouteError, robinhoodRoute, ROBINHOOD_ROUTE } from "../src/pool/route.ts";
import { silent } from "../src/log.ts";
import { loops } from "../src/server.ts";
import { USDG as USDG_TOKEN } from "../src/chain.ts";
import { witness } from "../src/pool/witness.ts";
import { MAX_SWAP, poolSettings, type PoolSettings } from "../src/pool/settings.ts";

const USDG = (n: number) => BigInt(Math.round(n * 1e6));
const revenue = privateKeyToAccount(generatePrivateKey()).address;
const config = (env: Record<string, string> = {}) => loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_REVENUE_WALLET: revenue, SA_PRICE_JOB_MAX: "100", SA_HIRE_BOND_CAP: "10", SA_HIRE_MIN: "20", ...env });
const settings: PoolSettings = { bondMax: USDG(10), openBonds: 10, dayOut: USDG(100), dayEth: parseEther("0.001"), headroom: USDG(30), swap: USDG(5), clientOpen: 1, firstWaiting: 5, lossDay: USDG(20) };

test("the pool's settings have their defaults and refuse what could never bond the largest hire", () => {
  const on = (env: Record<string, string>) => poolSettings({ SA_BOND_POOL: "1", ...env }, config());
  assert.equal(poolSettings({}, config()), null, "off unless SA_BOND_POOL=1");
  assert.equal(poolSettings({ SA_BOND_POOL: "0" }, config()), null);
  assert.deepEqual(on({}), { bondMax: USDG(10), openBonds: 10, dayOut: USDG(100), dayEth: parseEther("0.001"), headroom: USDG(30), swap: USDG(5), clientOpen: 1, firstWaiting: 5, lossDay: USDG(20) });
  assert.deepEqual(poolSettings({ SA_BOND_POOL: "1" }, config({ SA_HIRE_BOND_CAP: "5" })), { bondMax: USDG(10), openBonds: 10, dayOut: USDG(100), dayEth: parseEther("0.001"), headroom: USDG(30), swap: USDG(5), clientOpen: 1, firstWaiting: 5, lossDay: USDG(20) }, "the same on a desk with smaller bonds");
  assert.deepEqual(on({ SA_POOL_BOND_MAX: "12", SA_POOL_OPEN_BONDS: "4", SA_POOL_DAY_OUT: "48", SA_POOL_HEADROOM: "20", SA_POOL_DAY_ETH: "0.0005", SA_POOL_SWAP_USDG: "2", SA_POOL_CLIENT_OPEN: "2", SA_POOL_FIRST_WAITING: "3", SA_POOL_LOSS_DAY: "15" }), { bondMax: USDG(12), openBonds: 4, dayOut: USDG(48), dayEth: parseEther("0.0005"), headroom: USDG(20), swap: USDG(2), clientOpen: 2, firstWaiting: 3, lossDay: USDG(15) });
  // A hire pays at least twice the largest bond: SA_HIRE_MIN where it is set, SA_PRICE_JOB_MIN where it is not.
  assert.throws(() => poolSettings({ SA_BOND_POOL: "1" }, config({ SA_HIRE_MIN: "19.99" })), /the least a hire pays is at least twice the largest bond this desk quotes, 20 USDG\. It is 19\.99 USDG, SA_HIRE_MIN\./);
  assert.throws(() => poolSettings({ SA_BOND_POOL: "1" }, { ...config({ SA_PRICE_JOB_MIN: "19", SA_HIRE_MIN: "" }) }), /It is 19 USDG, SA_PRICE_JOB_MIN with SA_HIRE_MIN unset\./);
  assert.ok(poolSettings({ SA_BOND_POOL: "1" }, { ...config({ SA_PRICE_JOB_MIN: "20", SA_HIRE_MIN: "" }) }), "a desk whose least job pays two bonds needs no SA_HIRE_MIN");
  assert.ok(poolSettings({ SA_BOND_POOL: "1" }, { ...config({ SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "5", SA_HIRE_BOND_CAP: "", SA_HIRE_MIN: "" }) }), "nor one with a single job price, as Shipped's desk quotes now");
  assert.throws(() => poolSettings({ SA_BOND_POOL: "1" }, config({ SA_PRICE_JOB_MAX: "200", SA_HIRE_BOND_CAP: "20" })), /SA_POOL_BOND_MAX, unset, is 10 USDG, below the 20 USDG bond on the largest hire/);
  assert.throws(() => on({ SA_POOL_CLIENT_OPEN: "0" }), /SA_POOL_CLIENT_OPEN is a whole number from 1 to 10/);
  assert.throws(() => on({ SA_POOL_OPEN_BONDS: "3", SA_POOL_CLIENT_OPEN: "4" }), /SA_POOL_CLIENT_OPEN is a whole number from 1 to 3/);
  assert.throws(() => on({ SA_POOL_FIRST_WAITING: "0" }), /SA_POOL_FIRST_WAITING is a whole number from 1 to 1000/);
  assert.equal(config({ SA_BOND_POOL: "1" }).firstBond, "council", "with the pool on, first hires carry no bond");
  assert.equal(config().firstBond, null);
  assert.throws(() => on({ SA_POOL_LOSS_DAY: "0" }), /SA_POOL_LOSS_DAY is more than 0 USDG/);
  assert.throws(() => poolSettings({ SA_POOL_HEADROOM: "30" }, config()), /SA_POOL_HEADROOM goes with SA_BOND_POOL=1/);
  assert.throws(() => poolSettings({ SA_BOND_POOL: "yes" }, config()), /SA_BOND_POOL is 1/);
  assert.throws(() => on({ SA_POOL_BOND_MAX: "9.99" }), /below the 10 USDG bond on the largest hire/);
  assert.throws(() => on({ SA_POOL_DAY_OUT: "5" }), /below one 10 USDG bond/);
  assert.throws(() => on({ SA_POOL_HEADROOM: "1" }), /below one 10 USDG bond/);
  assert.throws(() => on({ SA_POOL_SWAP_USDG: "26" }), /from 0.5 USDG to 25 USDG/);
  assert.throws(() => on({ SA_POOL_SWAP_USDG: "0.4" }), /from 0.5 USDG to 25 USDG/);
  assert.throws(() => on({ SA_POOL_DAY_ETH: "0.06" }), /at most 0.05 ETH/);
  assert.throws(() => on({ SA_POOL_OPEN_BONDS: "0" }), /whole number from 1 to 1000/);
  assert.throws(() => on({ SA_BOARD_PARALLEL: "1" }), /do not run together/);
  assert.throws(() => poolSettings({ SA_BOND_POOL: "1" }, { ...config(), revenueWallet: null }), /needs SA_REVENUE_WALLET/);
  assert.throws(() => poolSettings({ SA_BOND_POOL: "1" }, config({ SA_WORKER_BOND_BPS: "0" })), /quotes none/);
  assert.equal(MAX_SWAP, USDG(25));
});

const view = (held: number, holds: [number, "reserved" | "out"][], dayOut = 0): PoolView => ({ held: USDG(held), holds: holds.map(([bond, state], i) => ({ task: `t${i}`, bond: USDG(bond), state })), dayOut: USDG(dayOut) });

test("a bond is promised only from what the pool holds beyond its promises, within its open bonds and its day", () => {
  assert.equal(refusal(USDG(10), view(10, []), settings), null);
  assert.deepEqual(refusal(USDG(10), view(10, [[10, "reserved"]]), settings), { code: "short", free: 0n, bond: USDG(10) }, "the seed covers one hire at a time");
  assert.equal(refusal(USDG(10), view(10, [[10, "out"]]), settings), null, "a bond in a job is no longer the pool's to promise, and what it holds is free");
  assert.deepEqual(refusal(USDG(11), view(100, []), settings), { code: "over_bond_max", bond: USDG(11), most: USDG(10) });
  assert.deepEqual(refusal(USDG(1), view(1_000, Array.from({ length: 10 }, () => [1, "out"] as [number, "out"])), settings), { code: "open_bonds", open: 10, most: 10 });
  assert.deepEqual(refusal(USDG(10), view(1_000, [[10, "reserved"]], 85), settings), { code: "day", left: USDG(5), bond: USDG(10) }, "the day holds every promised bond as well as this one");
  assert.deepEqual(refusal(USDG(10), view(5, []), settings), { code: "short", free: USDG(5), bond: USDG(10) });
  assert.deepEqual(refusal(USDG(1), view(5, [[10, "reserved"]]), settings), { code: "short", free: 0n, bond: USDG(1) }, "a loss below the promises frees nothing");
});

test("a promised bond goes out whole, once, and only while the pool holds it", () => {
  const v = view(30, [[10, "reserved"], [5, "out"]], 20);
  assert.equal(sendable("t0", USDG(10), v, settings), null);
  assert.match(sendable("t0", USDG(9), v, settings)!, /not the hire's bond/);
  assert.match(sendable("t1", USDG(5), v, settings)!, /no promised bond/, "a bond already sent is not sent again");
  assert.match(sendable("t9", USDG(1), v, settings)!, /no promised bond/);
  assert.match(sendable("t0", USDG(10), view(9, [[10, "reserved"]]), settings)!, /less than the bond/);
  assert.match(sendable("t0", USDG(10), view(30, [[10, "reserved"]], 95), settings)!, /day of outflow/);
});

test("the target is the promised bonds plus the headroom, and only what is above it is ever swept", () => {
  assert.equal(targetOf(view(0, [[10, "reserved"], [10, "out"]]), settings), USDG(40));
  assert.equal(excessOf(view(108.9, []), settings), USDG(78.9));
  assert.equal(excessOf(view(30, []), settings), 0n);
  assert.equal(excessOf(view(45, [[10, "reserved"]]), settings), USDG(5));
  assert.equal(excessOf(view(20, [[10, "reserved"]]), settings), 0n);
  assert.equal(spendable(view(50, [[10, "reserved"]], 60), settings), USDG(30), "spending leaves every promised bond and the day's room for them");
  assert.equal(spendable(view(5, [[10, "reserved"]]), settings), 0n);
});

test("a swap's least ETH out is the tighter of the quote and Chainlink, and an off-market quote is refused", () => {
  const price = { usdgPerEth: 1_441_200_000n };
  const oracle = ethFor(USDG(5), price);
  assert.equal(oracle, 3_469_331_112_961_421n, "5 USDG at 1,441.20 USDG an ETH");
  const atMarket = (oracle * 1_001n) / 1_000n;
  assert.equal(minOutOf(atMarket, oracle), (atMarket * 9_970n) / 10_000n, "a quote at the market is bounded by itself less 0.3%");
  const under = (oracle * 990n) / 1_000n;
  assert.equal(minOutOf(under, oracle), (oracle * 9_900n) / 10_000n, "a quote under the market is bounded by Chainlink less 1%");
  assert.throws(() => minOutOf((oracle * 984n) / 1_000n, oracle), RouteError);
});

/** A seeded generator, so a failing run can be replayed from its seed. */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

test("over random days of hires the pool never promises what it cannot send, never sends a bond twice, and sweeps only above its target", () => {
  const DAY = 86_400;
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = random(seed);
    const pick = <T>(list: T[]) => list[Math.floor(rnd() * list.length)]!;
    const s: PoolSettings = { ...settings, openBonds: 1 + Math.floor(rnd() * 8), headroom: USDG(10 + Math.floor(rnd() * 30)), dayOut: USDG(20 + Math.floor(rnd() * 80)) };
    let clock = 1_800_000_000;
    let held = USDG(10);
    let holds: Hold[] = [];
    const outflow: { at: number; amount: bigint }[] = [];
    const sent = new Map<string, bigint>();
    let [inflow, swept, spent, n] = [USDG(10), 0n, 0n, 0];
    const dayOut = () => outflow.filter((o) => o.at > clock - DAY).reduce((sum, o) => sum + o.amount, 0n);
    const now = (): PoolView => ({ held, holds, dayOut: dayOut() });
    const step = (what: string) => {
      const v = now();
      assert.ok(held >= 0n, `seed ${seed}, ${what}: the pool never goes below nothing`);
      assert.ok(held >= reservedOf(v), `seed ${seed}, ${what}: every promised bond is held (${held} < ${reservedOf(v)})`);
      assert.ok(v.dayOut + reservedOf(v) <= s.dayOut, `seed ${seed}, ${what}: every promised bond fits in the day`);
      assert.ok(holds.length <= s.openBonds, `seed ${seed}, ${what}: within the open bonds`);
      assert.equal(held, inflow - [...sent.values()].reduce((a, b) => a + b, 0n) - swept - spent, `seed ${seed}, ${what}: every unit is accounted for`);
    };
    for (let i = 0; i < 200; i++) {
      const action = pick(["accept", "accept", "fund", "fund", "accepted", "rejected", "unfunded", "late", "sweep", "spend", "wait"]);
      const reserved = holds.filter((h) => h.state === "reserved");
      const out = holds.filter((h) => h.state === "out");
      if (action === "accept") {
        const bond = USDG(pick([1, 2.5, 5, 10]));
        if (refusal(bond, now(), s) === null) holds.push({ task: `t${n++}`, bond, state: "reserved" });
      } else if (action === "fund" && reserved.length) {
        const h = pick(reserved);
        if (sendable(h.task, h.bond, now(), s) === null) {
          assert.ok(!sent.has(h.task), `seed ${seed}: a hire's bond goes out once`);
          sent.set(h.task, h.bond);
          held -= h.bond;
          outflow.push({ at: clock, amount: h.bond });
          holds = holds.map((x) => (x.task === h.task ? { ...x, state: "out" } : x));
        }
      } else if (action === "accepted" && out.length) {
        const h = pick(out);
        // The bond back with the pay, less the registry's 1%.
        const back = ((h.bond * 11n) * 99n) / 100n;
        held += back;
        inflow += back;
        holds = holds.filter((x) => x.task !== h.task);
      } else if (action === "rejected" && out.length) {
        holds = holds.filter((x) => x.task !== pick(out).task);
      } else if (action === "unfunded" && reserved.length) {
        holds = holds.filter((x) => x.task !== pick(reserved).task);
      } else if (action === "late" && out.length) {
        // A job given up after its bond arrived: the agent sends the bond back.
        const h = pick(out);
        held += h.bond;
        inflow += h.bond;
        holds = holds.filter((x) => x.task !== h.task);
      } else if (action === "sweep") {
        const excess = excessOf(now(), s);
        held -= excess;
        swept += excess;
        if (excess > 0n) assert.equal(held, targetOf(now(), s), `seed ${seed}: a sweep leaves exactly the target`);
      } else if (action === "spend") {
        const room = spendable(now(), s) - s.bondMax;
        if (room > 0n) {
          const amount = room < USDG(2) ? room : USDG(2);
          held -= amount;
          spent += amount;
          outflow.push({ at: clock, amount });
        }
      } else clock += Math.floor(rnd() * DAY);
      step(action);
    }
  }
});

test("free never counts a promise twice, whatever order hires end in", () => {
  const rnd = random(7);
  for (let i = 0; i < 500; i++) {
    const holds: Hold[] = Array.from({ length: Math.floor(rnd() * 6) }, (_, k) => ({ task: `t${k}`, bond: USDG(1 + Math.floor(rnd() * 10)), state: rnd() < 0.5 ? "reserved" : "out" }));
    const held = USDG(Math.floor(rnd() * 80));
    const v: PoolView = { held, holds, dayOut: 0n };
    assert.equal(freeOf(v), held - holds.filter((h) => h.state === "reserved").reduce((a, h) => a + h.bond, 0n));
    assert.ok(excessOf(v, settings) <= (freeOf(v) > settings.headroom ? freeOf(v) - settings.headroom : 0n));
  }
});

/** One RPC host that answers for the route's contracts, with the ETH price and the quote it is told to give. */
function host({ eth = 1_441n * 10n ** 8n, quote = 3_460_000_000_000_000n }: { eth?: bigint; quote?: bigint } = {}) {
  const feedAbi = parseAbi(["function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)", "function decimals() view returns (uint8)"]);
  const asked: string[] = [];
  const answer = (to: Address, data: Hex): Hex => {
    if (to.toLowerCase() === ROBINHOOD_ROUTE.quoter.toLowerCase()) return encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [quote, BigInt(asked.length)]);
    if (to.toLowerCase() === USDG_TOKEN.toLowerCase()) return encodeFunctionResult({ abi: erc20Abi, functionName: "allowance", result: 5n });
    if (decodeFunctionData({ abi: feedAbi, data }).functionName === "decimals") return encodeFunctionResult({ abi: feedAbi, functionName: "decimals", result: 8 });
    const price = to.toLowerCase() === ROBINHOOD_ROUTE.ethUsd.toLowerCase() ? eth : 10n ** 8n;
    return encodeFunctionResult({ abi: feedAbi, functionName: "latestRoundData", result: [1n, price, 0n, BigInt(Math.floor(Date.now() / 1000)), 1n] });
  };
  return createPublicClient({ transport: custom({ async request({ method, params }: { method: string; params?: unknown[] }) {
    if (method === "eth_chainId") return "0x1237";
    if (method === "eth_getBlockByNumber") return { number: "0x64", hash: `0x${"ab".repeat(32)}`, timestamp: numberToHex(Math.floor(Date.now() / 1000)), baseFeePerGas: "0x1312d00", transactions: [] };
    const call = params![0] as { to: Address; data: Hex };
    asked.push(`${call.to}@${params![1]}`);
    return answer(call.to, call.data);
  } }, { retryCount: 0 }) }) as PublicClient;
}

test("the price, the quote and the approval a swap goes by are each what two chain readers say at one block", async () => {
  const from = privateKeyToAccount(generatePrivateKey()).address;
  const route = (...hosts: PublicClient[]) => robinhoodRoute(witness(hosts, { chainId: 4663, token: USDG_TOKEN }));
  const price = await route(host(), host()).price();
  assert.equal(price.usdgPerEth, USDG(1_441));
  const plan = await route(host(), host()).plan(from, USDG(5), price);
  assert.equal(plan.quoted, 3_460_000_000_000_000n, "the quoter's gas figure, which differs between nodes, is not compared");
  assert.equal(await route(host(), host()).allowance(from), 5n);
  await assert.rejects(route(host(), host({ eth: 2_882n * 10n ** 8n })).price(), /disagree/, "one host's price moves nothing");
  await assert.rejects(route(host(), host({ quote: 1_000n })).plan(from, USDG(5), price), /disagree/, "nor one host's quote");
  await assert.rejects(route(host()).price(), /2 chain readers agree/);
});

test("the balances quotes count on go on being read while the pool waits on one of its own sends", async () => {
  let reads = 0;
  let release = () => {};
  const idle = async () => {};
  const running = loops({ desk: { tick: idle }, worker: { start: () => {}, stop: idle }, pool: { keep: idle }, log: silent as never, metrics: { count: () => {} }, bondPool: { refresh: async () => void reads++, pass: () => new Promise<void>((resolve) => { release = resolve; }) } } as never, { every: 10 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.ok(reads > 3, `read ${reads} times behind a send that never landed`);
  } finally {
    release();
    const stopping = running.stop();
    release();
    await stopping;
  }
});
