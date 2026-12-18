import { getAddress, zeroAddress, type Address } from "viem";
import { poolIdOf, type PoolKey } from "../src/pinned/settings.ts";

/** A pinned holding and a pinned message in the settings' own shape, on made-up addresses. */
export const TOKEN: Address = "0x00000000000000000000000000000000000a11ce";
export const WALLET: Address = "0x0000000000000000000000000000000000001001";
export const PAYER: Address = "0x0000000000000000000000000000000000002002";
export const ROUTER: Address = "0x000000000000000000000000000000000000c0de";
export const QUOTER: Address = "0x000000000000000000000000000000000000beef";
export const HOOKS: Address = "0x000000000000000000000000000000000000f00d";
export const POOL: PoolKey = { currency0: zeroAddress, currency1: getAddress(TOKEN), fee: 0, tickSpacing: 200, hooks: HOOKS };

export const holding = (changes: Record<string, unknown> = {}) => ({
  agentId: "7",
  wallet: WALLET,
  chainId: 4663,
  token: TOKEN,
  route: { router: ROUTER, quoter: QUOTER, pool: POOL, poolId: poolIdOf(POOL) },
  maxIn: "70000000000000000",
  minHold: "6000000000000000000",
  maxGas: "20000000000000",
  slippageBps: 99,
  holdUntil: 1_800_000_000,
  ...changes,
});

export const TYPE = "Batch(address holder,string week,Line[] lines,uint64 time,uint64 nonce)Line(uint32 item,string label,string side,uint16 bps)";
export const FIELDS = {
  holder: { is: "signer" },
  week: { is: "utcWeek" },
  lines: { items: [1, 20] },
  "lines[].item": { range: ["0", "4294967295"], distinct: true },
  "lines[].label": { length: [1, 400] },
  "lines[].side": { length: [1, 200] },
  "lines[].bps": { range: ["100", "9900"] },
  time: { is: "now", within: 300 },
  nonce: { is: "fresh" },
};
export const signing = (changes: Record<string, unknown> = {}) => ({
  agentId: "7",
  wallet: WALLET,
  payers: [PAYER],
  domain: { name: "Example Weekly Record", version: "1" },
  type: TYPE,
  fields: FIELDS,
  perWeek: 1,
  hosts: ["api.example.test"],
  ...changes,
});

