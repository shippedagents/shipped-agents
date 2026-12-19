import { encodeAbiParameters, encodeFunctionData, erc20Abi, getAddress, parseAbi, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { USDG } from "../chain.ts";
import type { Witness } from "./witness.ts";

/** A price the route did not make: USDG units for one ETH, and when its source last updated it. */
export interface Price {
  usdgPerEth: bigint;
  updatedAt: number;
}

/** One swap of USDG for ETH: the calls the pool sends in order, the last being the swap itself. */
export interface Plan {
  router: Address;
  quoted: bigint;
  minOut: bigint;
  calls: { to: Address; data: Hex }[];
}

export interface Route {
  price(): Promise<Price>;
  plan(from: Address, amountIn: bigint, price: Price): Promise<Plan>;
  /** The USDG approval a swap that failed may have left standing. */
  allowance(from: Address): Promise<bigint>;
  /** The call that takes it back. */
  revoke: { to: Address; data: Hex };
}

export const ROBINHOOD_CHAIN = 4663;

/**
 * Robinhood Chain's contracts for the route, from Uniswap's deployment list (developers.uniswap.org/deployments.json)
 * and Chainlink's feed directory for the chain. The pool is Uniswap v4's ETH and USDG pool at a 0.01% fee with no hook,
 * so no operator sets its fee and no hook code runs on the swap.
 */
export const ROBINHOOD_ROUTE = {
  router: getAddress("0x204FAca1764B154221e35c0d20aBb3c525710498"),
  quoter: getAddress("0x8Dc178eFB8111BB0973Dd9d722ebeFF267c98F94"),
  permit2: getAddress("0x000000000022D473030F116dDEE9F6B43aC78BA3"),
  key: { currency0: zeroAddress, currency1: USDG, fee: 100, tickSpacing: 1, hooks: zeroAddress },
  ethUsd: getAddress("0x78F3556b67E17Df817D51Ef5a990cDaF09E8d3A9"),
  usdgUsd: getAddress("0x61B7e5650328764B076A108EFF5fa7282a1B9aD2"),
} as const;

/** Both feeds update at least once a day; an hour's grace on top. */
export const FEED_AGE = 25 * 3_600;
/** The least out against the route's own quote, which nothing in the same block should move further. */
const QUOTE_SLIP_BPS = 30n;
/**
 * The least out against Chainlink, which may lag the market by its 0.5% deviation threshold, plus fees. A quote under
 * it means the pool is off the market, and no swap is sent: one could only revert.
 */
const ORACLE_SLIP_BPS = 100n;

const V4_SWAP = "0x10";
const SWAP_EXACT_IN_SINGLE = 0x06;
const SETTLE_ALL = 0x0c;
const TAKE_ALL = 0x0f;

const feedAbi = parseAbi(["function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)", "function decimals() view returns (uint8)"]);
const permit2Abi = parseAbi(["function approve(address token, address spender, uint160 amount, uint48 expiration)"]);
const routerAbi = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
const keyType = { type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] } as const;
const quoterAbi = [{
  type: "function", name: "quoteExactInputSingle", stateMutability: "nonpayable",
  inputs: [{ name: "params", type: "tuple", components: [{ name: "poolKey", ...keyType }, { name: "zeroForOne", type: "bool" }, { name: "exactAmount", type: "uint128" }, { name: "hookData", type: "bytes" }] }],
  outputs: [{ name: "amountOut", type: "uint256" }, { name: "gasEstimate", type: "uint256" }],
}] as const;
const exactInSingle = { type: "tuple", components: [{ name: "poolKey", ...keyType }, { name: "zeroForOne", type: "bool" }, { name: "amountIn", type: "uint128" }, { name: "amountOutMinimum", type: "uint128" }, { name: "hookData", type: "bytes" }] } as const;

export class RouteError extends Error {}

/** ETH out for `usdg` in, at `price`. */
export const ethFor = (usdg: bigint, price: Pick<Price, "usdgPerEth">) => (usdg * 10n ** 18n) / price.usdgPerEth;

/**
 * The least ETH a swap may return: the route's quote less 0.3%. A swap goes out only while that is at least Chainlink's
 * price less 1%, so the least out always leaves the quote its 0.3% and the swap never needs more than the pool gives.
 */
export function minOutOf(quoted: bigint, oracleOut: bigint): bigint {
  const byQuote = (quoted * (10_000n - QUOTE_SLIP_BPS)) / 10_000n;
  const byOracle = (oracleOut * (10_000n - ORACLE_SLIP_BPS)) / 10_000n;
  if (byQuote < byOracle) throw new RouteError(`The pool quotes ${quoted} wei, which less ${Number(QUOTE_SLIP_BPS) / 100}% is under Chainlink's ${oracleOut} less ${Number(ORACLE_SLIP_BPS) / 100}%: no swap.`);
  return byQuote;
}

/**
 * USDG to ETH on Robinhood Chain through Uniswap's UniversalRouter, one pool, exact in. The price, the quote and the
 * standing approval are each read on two chain readers at one block, as the pool's balances are. Each swap approves
 * exactly its amount: USDG to Permit2, which the swap uses up and a swap that failed has taken back (`revoke`), and
 * Permit2 to the router, which lapses in half an hour.
 */
export function robinhoodRoute({ agreed }: Pick<Witness, "agreed">, { now = () => Math.floor(Date.now() / 1000), contracts = ROBINHOOD_ROUTE } = {}): Route {
  const feed = async (reads: PublicClient, address: Address, blockNumber: bigint) => {
    const [round, decimals] = await Promise.all([reads.readContract({ address, abi: feedAbi, functionName: "latestRoundData", blockNumber }), reads.readContract({ address, abi: feedAbi, functionName: "decimals", blockNumber })]);
    return { address, answer: round[1], updatedAt: round[3], decimals };
  };
  function checked({ address, answer, updatedAt, decimals }: Awaited<ReturnType<typeof feed>>) {
    if (answer <= 0n) throw new RouteError(`Chainlink's feed at ${address} answers ${answer}.`);
    if (Number(updatedAt) < now() - FEED_AGE) throw new RouteError(`Chainlink's feed at ${address} was last updated at ${new Date(Number(updatedAt) * 1000).toISOString()}, over ${FEED_AGE / 3_600} hours ago.`);
    return { answer, decimals, updatedAt: Number(updatedAt) };
  }

  return {
    async price() {
      const { value } = await agreed((reads, blockNumber) => Promise.all([feed(reads, contracts.ethUsd, blockNumber), feed(reads, contracts.usdgUsd, blockNumber)]));
      const [eth, usdg] = [checked(value[0]), checked(value[1])];
      // USD per ETH over USD per USDG, in USDG units.
      const usdgPerEth = (eth.answer * 10n ** 6n * 10n ** BigInt(usdg.decimals)) / (usdg.answer * 10n ** BigInt(eth.decimals));
      return { usdgPerEth, updatedAt: Math.min(eth.updatedAt, usdg.updatedAt) };
    },

    async plan(from, amountIn, price) {
      // The amount alone: the quoter's own gas figure depends on the node that ran it.
      const { value: quoted } = await agreed(async (reads, blockNumber) => (await reads.simulateContract({ account: from, address: contracts.quoter, abi: quoterAbi, functionName: "quoteExactInputSingle", args: [{ poolKey: contracts.key, zeroForOne: false, exactAmount: amountIn, hookData: "0x" }], blockNumber })).result[0]);
      const minOut = minOutOf(quoted, ethFor(amountIn, price));
      const deadline = BigInt(now() + 1_800);
      const swap = encodeAbiParameters([exactInSingle], [{ poolKey: contracts.key, zeroForOne: false, amountIn, amountOutMinimum: minOut, hookData: "0x" }]);
      const settle = encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [USDG, amountIn]);
      const take = encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [zeroAddress, minOut]);
      const actions = `0x${[SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL].map((a) => a.toString(16).padStart(2, "0")).join("")}` as Hex;
      const input = encodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], [actions, [swap, settle, take]]);
      return {
        router: contracts.router,
        quoted,
        minOut,
        calls: [
          { to: USDG, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [contracts.permit2, amountIn] }) },
          { to: contracts.permit2, data: encodeFunctionData({ abi: permit2Abi, functionName: "approve", args: [USDG, contracts.router, amountIn, Number(deadline)] }) },
          { to: contracts.router, data: encodeFunctionData({ abi: routerAbi, functionName: "execute", args: [V4_SWAP, [input], deadline] }) },
        ],
      };
    },

    allowance: async (from) => (await agreed((reads, blockNumber) => reads.readContract({ address: USDG, abi: erc20Abi, functionName: "allowance", args: [from, contracts.permit2], blockNumber }))).value,
    revoke: { to: USDG, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [contracts.permit2, 0n] }) },
  };
}
