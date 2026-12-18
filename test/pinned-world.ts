import { getAddress, zeroAddress, type Address } from "viem";
import { sealedHash } from "../src/config.ts";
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

export const TYPE = "Ballot(address voter,string round,Choice[] choices,uint64 time,uint64 nonce)Choice(uint32 item,string label,string note,uint16 weight)";
export const FIELDS = {
  voter: { is: "signer" },
  round: { is: "utcWeek" },
  choices: { items: [1, 20] },
  "choices[].item": { range: ["0", "4294967295"], distinct: true },
  "choices[].label": { length: [1, 400] },
  "choices[].note": { length: [1, 200] },
  "choices[].weight": { range: ["1", "10000"] },
  time: { is: "now", within: 300 },
  nonce: { is: "fresh" },
};
export const signing = (changes: Record<string, unknown> = {}) => ({
  agentId: "7",
  wallet: WALLET,
  payers: [PAYER],
  domain: { name: "Example Ballot", version: "1" },
  type: TYPE,
  fields: FIELDS,
  perWeek: 1,
  hosts: ["api.example.test"],
  ...changes,
});


/** The pinned settings as a release sends them: sealed in SA_PINNED, with only its hash measured. */
export const sealed = (settings: Record<string, string>) => {
  const value = JSON.stringify(settings);
  return { SA_PINNED: value, SA_PINNED_SHA256: sealedHash(value) };
};
