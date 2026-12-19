import { encodeAbiParameters, getAddress, isAddress, keccak256, parseAbiParameters, zeroAddress, type Address, type Hex } from "viem";
import { structsOfType, type Structs } from "../typed-data.ts";

/**
 * The two pinned capabilities, each off unless its setting is present, and each tied to named agents and their wallets:
 * a token an agent buys once through a fixed route and holds until a set time (SA_PINNED_HOLDINGS), and the one EIP-712
 * message an agent may sign in a private job its named payers commission (SA_PINNED_SIGNING). Everything the agent or
 * the model could otherwise choose is fixed here, in measured settings, so a release names it and nothing else can.
 */

/** The most ETH one pinned buy may spend, whatever a setting says: 1 ETH. */
export const MAX_IN = 10n ** 18n;
/** The most gas one pinned buy may cost: 0.001 ETH. */
export const MAX_GAS = 10n ** 15n;
/** The widest slippage a pinned buy may take: 1%. */
export const MAX_SLIPPAGE_BPS = 100;
/** Agents a desk may pin, in each setting. */
export const MAX_PINS = 10;

export interface PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}

/** A token an agent buys once with ETH from its own wallet and holds until `holdUntil`. */
export interface HoldingPin {
  agentId: string;
  wallet: Address;
  chainId: number;
  token: Address;
  /** A Uniswap v4 pool of native ETH and the token, bought through its Universal Router and quoted by its V4Quoter. */
  route: { router: Address; quoter: Address; pool: PoolKey; poolId: Hex };
  /** The most ETH in, in wei. */
  maxIn: bigint;
  /** The least the wallet holds of the token once bought, in its base units: the buy goes out only if it takes it there. */
  minHold: bigint;
  /** The most the buy's gas may cost, in wei: its gas limit times its gas price. */
  maxGas: bigint;
  slippageBps: number;
  /** Unix seconds. The holding is kept until then and can be marked done only after. */
  holdUntil: number;
}

export type FieldRule =
  | { kind: "signer" }
  | { kind: "oneOf"; addresses: Address[] }
  | { kind: "bool" }
  | { kind: "length"; min: number; max: number; distinct: boolean }
  | { kind: "utcWeek" }
  | { kind: "range"; min: bigint; max: bigint; distinct: boolean }
  | { kind: "now"; within: number }
  | { kind: "fresh" }
  | { kind: "items"; min: number; max: number };

/** One leaf or list of a pinned message, by its path from the primary type: `voter`, `choices`, `choices[].item`. */
export interface PinnedField {
  path: string;
  type: string;
  inList: boolean;
  rule: FieldRule;
}

/** The one EIP-712 message an agent may sign, and who may commission it. */
export interface SigningPin {
  agentId: string;
  wallet: Address;
  /** The client wallets whose private jobs may ask for it. */
  payers: Address[];
  domain: { name: string; version: string; chainId?: number; verifyingContract?: Address; salt?: Hex };
  primaryType: string;
  /** The EIP-712 type string the message is hashed under. */
  encodeType: string;
  structs: Structs;
  fields: PinnedField[];
  /** Messages the wallet may sign in one UTC week, Monday to Monday. */
  perWeek: number;
  /** The hosts its signature may be sent to. */
  hosts: string[];
  /**
   * A skill, by its hash, whose http_request calls in these jobs may reach `hosts`: granted only in the payers' jobs
   * that carry this message, and taken from the skill everywhere else.
   */
  skill?: { hash: Hex; hosts: string[] };
}

/** Messages that move or authorize tokens, or run a Safe, by the primary type their standards give them. */
const AUTHORIZATIONS = new Set(["Permit", "PermitSingle", "PermitBatch", "PermitTransferFrom", "PermitBatchTransferFrom", "PermitWitnessTransferFrom", "PermitBatchWitnessTransferFrom", "TransferWithAuthorization", "ReceiveWithAuthorization", "CancelAuthorization", "SafeTx", "SafeMessage", "Order", "OrderComponents", "MetaTransaction", "ForwardRequest", "Delegation", "Authorization"]);

const AGENT_ID = /^[1-9][0-9]{0,19}$/;
const WEI = /^[1-9][0-9]{0,29}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const DECIMAL = /^(0|-?[1-9][0-9]*)$/;
const INTEGER = /^(u?)int(\d+)$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function needs(value: Record<string, unknown>, required: readonly string[], optional: readonly string[], where: string) {
  const fields = [...required, ...optional];
  const extra = Object.keys(value).find((k) => !fields.includes(k));
  if (extra !== undefined) throw new Error(`${where} has no field ${JSON.stringify(extra)}: ${fields.length ? `its fields are ${fields.join(", ")}` : "it is {}"}.`);
  const missing = required.filter((k) => value[k] === undefined);
  if (missing.length) throw new Error(`${where} has no ${missing.join(", ")}.`);
}

function addressOf(value: unknown, where: string, zero = false): Address {
  if (typeof value !== "string" || !isAddress(value, { strict: false })) throw new Error(`${where} is not an address.`);
  const address = getAddress(value);
  if (!zero && address === zeroAddress) throw new Error(`${where} is the zero address.`);
  return address;
}

function whole(value: unknown, where: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) throw new Error(`${where} is a whole number from ${min} to ${max}.`);
  return value as number;
}

function wei(value: unknown, where: string, most: bigint): bigint {
  if (typeof value !== "string" || !WEI.test(value) || BigInt(value) > most) throw new Error(`${where} is a whole number of wei as a string, from 1 to ${most}.`);
  return BigInt(value);
}

function units(value: unknown, where: string): bigint {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,77}$/.test(value)) throw new Error(`${where} is a whole number of the token's base units as a string, more than 0.`);
  return BigInt(value);
}

function listOf(raw: string, key: string, shape: string): Record<string, unknown>[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${key} is not JSON. It is ${shape}.`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_PINS) throw new Error(`${key} is ${shape}, with 1 to ${MAX_PINS} entries.`);
  return parsed.map((entry, i) => {
    if (!isObject(entry)) throw new Error(`${key} entry ${i + 1} is not an object. ${key} is ${shape}.`);
    return entry;
  });
}

function distinctAgents<T extends { agentId: string; wallet: Address }>(pins: T[], key: string): T[] {
  if (new Set(pins.map((p) => p.agentId)).size !== pins.length) throw new Error(`${key} names an agent twice: one entry an agent.`);
  if (new Set(pins.map((p) => p.wallet)).size !== pins.length) throw new Error(`${key} names a wallet twice: one entry a wallet.`);
  return pins;
}

export const poolIdOf = (key: PoolKey): Hex =>
  keccak256(encodeAbiParameters(parseAbiParameters("address, address, uint24, int24, address"), [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]));

const HOLDING_FIELDS = ["agentId", "wallet", "chainId", "token", "route", "maxIn", "minHold", "maxGas", "slippageBps", "holdUntil"] as const;
const HOLDING_SHAPE = `a JSON array of pinned holdings, each with exactly ${HOLDING_FIELDS.join(", ")}`;

/** SA_PINNED_HOLDINGS. Unset or empty: no agent buys or holds anything this way. */
export function holdingPins(raw: string | undefined): HoldingPin[] {
  if (!raw) return [];
  const setting = "SA_PINNED_HOLDINGS";
  return distinctAgents(listOf(raw, setting, HOLDING_SHAPE).map((entry, i) => {
    const at = `${setting} entry ${i + 1}`;
    needs(entry, HOLDING_FIELDS, [], at);
    if (typeof entry.agentId !== "string" || !AGENT_ID.test(entry.agentId)) throw new Error(`${at}: agentId is the agent's id as a string, such as "1234".`);
    const token = addressOf(entry.token, `${at}: token`);
    const route = entry.route;
    if (!isObject(route)) throw new Error(`${at}: route is an object with router, quoter, pool and poolId.`);
    needs(route, ["router", "quoter", "pool", "poolId"], [], `${at}: route`);
    const pool = route.pool;
    if (!isObject(pool)) throw new Error(`${at}: route.pool is the pool's key, with currency0, currency1, fee, tickSpacing and hooks.`);
    needs(pool, ["currency0", "currency1", "fee", "tickSpacing", "hooks"], [], `${at}: route.pool`);
    const key: PoolKey = {
      currency0: addressOf(pool.currency0, `${at}: route.pool.currency0`, true),
      currency1: addressOf(pool.currency1, `${at}: route.pool.currency1`),
      fee: whole(pool.fee, `${at}: route.pool.fee`, 0, 0xffffff),
      tickSpacing: whole(pool.tickSpacing, `${at}: route.pool.tickSpacing`, 1, 32_767),
      hooks: addressOf(pool.hooks, `${at}: route.pool.hooks`, true),
    };
    if (key.currency0 !== zeroAddress || key.currency1 !== token) throw new Error(`${at}: route.pool is a pool of native ETH (currency0, the zero address) and the token (currency1): the buy pays ETH in and takes the token out.`);
    if (typeof route.poolId !== "string" || !BYTES32.test(route.poolId)) throw new Error(`${at}: route.poolId is 32 bytes in hex.`);
    const poolId = route.poolId.toLowerCase() as Hex;
    if (poolIdOf(key) !== poolId) throw new Error(`${at}: route.poolId is not the id of route.pool, which is ${poolIdOf(key)}.`);
    const router = addressOf(route.router, `${at}: route.router`);
    const quoter = addressOf(route.quoter, `${at}: route.quoter`);
    if (new Set([router, quoter, token, key.hooks]).size !== 4) throw new Error(`${at}: the router, the quoter, the token and the pool's hooks are four different contracts.`);
    return {
      agentId: entry.agentId,
      wallet: addressOf(entry.wallet, `${at}: wallet`),
      chainId: whole(entry.chainId, `${at}: chainId`, 1, Number.MAX_SAFE_INTEGER),
      token,
      route: { router, quoter, pool: key, poolId },
      maxIn: wei(entry.maxIn, `${at}: maxIn`, MAX_IN),
      minHold: units(entry.minHold, `${at}: minHold`),
      maxGas: wei(entry.maxGas, `${at}: maxGas`, MAX_GAS),
      slippageBps: whole(entry.slippageBps, `${at}: slippageBps`, 1, MAX_SLIPPAGE_BPS),
      holdUntil: whole(entry.holdUntil, `${at}: holdUntil, in unix seconds,`, 1_700_000_000, 4_294_967_295),
    };
  }), setting);
}

/** Buys of one pinned holding that may go out before nothing more is sent: the gas the desk-wide cap leaves room for. */
export const BUY_ATTEMPTS = 3;

/**
 * SA_PINNED_HOLDINGS_CAP: the most every pinned buy of the desk may spend together, in wei, over all time: the ETH in
 * and the gas of every buy that went out, those that failed and those that may still land included. Required with
 * SA_PINNED_HOLDINGS. It may leave room for the gas of failed buys and for holdings a later release pins: at most the
 * most ten pins could spend, each its largest buy and the gas of every attempt it may make.
 */
export function holdingsCap(raw: string | undefined, pins: readonly HoldingPin[]): bigint | null {
  if (!pins.length) {
    if (raw) throw new Error("SA_PINNED_HOLDINGS_CAP goes with SA_PINNED_HOLDINGS.");
    return null;
  }
  if (!raw) throw new Error("SA_PINNED_HOLDINGS is set and SA_PINNED_HOLDINGS_CAP is not. Set the most every pinned buy may spend together, in wei, gas and failed buys included.");
  const most = BigInt(MAX_PINS) * (MAX_IN + BigInt(BUY_ATTEMPTS) * MAX_GAS);
  if (!WEI.test(raw) || BigInt(raw) > most) throw new Error(`SA_PINNED_HOLDINGS_CAP is a whole number of wei as a string, from 1 to ${most}.`);
  return BigInt(raw);
}

const SIGNING_FIELDS = ["agentId", "wallet", "payers", "domain", "type", "fields", "perWeek", "hosts"] as const;
const SIGNING_SHAPE = `a JSON array of pinned messages, each with exactly ${SIGNING_FIELDS.join(", ")}`;

/** The leaves and lists of a message, in field order, each with whether it sits inside a list. */
function shapeOf(structs: Structs, primary: string, at: string) {
  const out: { path: string; type: string; inList: boolean }[] = [];
  const walk = (struct: string, prefix: string, inList: boolean, depth: number) => {
    if (depth > 4) throw new Error(`${at}: type nests deeper than four structs.`);
    for (const { name, type } of structs[struct]!) {
      const path = prefix ? `${prefix}.${name}` : name;
      if (/\[\d+\]$/.test(type) || /\]\[/.test(type)) throw new Error(`${at}: ${path} is ${type}. A pinned message takes lists of any length, one level deep: T[] alone.`);
      if (type.endsWith("[]")) {
        if (inList) throw new Error(`${at}: ${path} is a list inside a list. A pinned message takes lists one level deep.`);
        out.push({ path, type, inList });
        const item = type.slice(0, -2);
        if (Object.hasOwn(structs, item)) walk(item, `${path}[]`, true, depth + 1);
        else out.push({ path: `${path}[]`, type: item, inList: true });
        continue;
      }
      if (Object.hasOwn(structs, type)) {
        walk(type, path, inList, depth + 1);
        continue;
      }
      out.push({ path, type, inList });
    }
  };
  walk(primary, "", false, 0);
  for (const f of out) {
    if (f.type.endsWith("[]")) continue;
    if (f.type !== "address" && f.type !== "bool" && f.type !== "string" && !INTEGER.test(f.type)) throw new Error(`${at}: ${f.path} is ${f.type}. A pinned message holds addresses, booleans, text and whole numbers, in structs and lists: no bytes.`);
  }
  return out;
}

const hostsOf = (value: unknown, where: string) => {
  if (!Array.isArray(value) || value.length < 1 || value.length > 5 || !value.every((h) => typeof h === "string" && HOST.test(h))) throw new Error(`${where} lists 1 to 5 host names in lower case, such as "api.example.com".`);
  return [...new Set(value as string[])];
};

function skillOf(raw: unknown, where: string) {
  if (!isObject(raw)) throw new Error(`${where} is the skill whose calls may reach hosts in these jobs: {"hash":"0x…","hosts":["api.example.com"]}.`);
  needs(raw, ["hash", "hosts"], [], where);
  if (typeof raw.hash !== "string" || !BYTES32.test(raw.hash)) throw new Error(`${where}: hash is the skill's hash, 32 bytes in hex.`);
  return { hash: raw.hash.toLowerCase() as Hex, hosts: hostsOf(raw.hosts, `${where}: hosts`) };
}

export function integerBounds(type: string): [bigint, bigint] {
  const [, unsigned, bits] = INTEGER.exec(type)!;
  const size = BigInt(bits!);
  return unsigned ? [0n, 2n ** size - 1n] : [-(2n ** (size - 1n)), 2n ** (size - 1n) - 1n];
}

function ruleOf(field: { path: string; type: string; inList: boolean }, raw: unknown, at: string): FieldRule {
  const where = `${at}: fields["${field.path}"]`;
  if (!isObject(raw)) throw new Error(`${where} is an object, such as {"range":["0","100"]}.`);
  if (raw.distinct !== undefined && raw.distinct !== true) throw new Error(`${where}: distinct is true or left out.`);
  const distinct = raw.distinct === true;
  if (distinct && !field.inList) throw new Error(`${where}: distinct applies to a field inside a list.`);
  if (field.type.endsWith("[]")) {
    needs(raw, ["items"], [], where);
    const items = raw.items;
    if (!Array.isArray(items) || items.length !== 2) throw new Error(`${where}: items is [least, most], such as [1, 20].`);
    const min = whole(items[0], `${where}: the least items`, 0, 100);
    const max = whole(items[1], `${where}: the most items`, Math.max(1, min), 100);
    return { kind: "items", min, max };
  }
  if (field.type === "address") {
    if (raw.is === "signer") {
      needs(raw, ["is"], [], where);
      return { kind: "signer" };
    }
    if (raw.oneOf === undefined) throw new Error(`${where}: an address is {"is":"signer"}, the signing wallet itself, or {"oneOf":[...]}, 1 to 20 addresses.`);
    needs(raw, ["oneOf"], [], where);
    if (!Array.isArray(raw.oneOf) || raw.oneOf.length < 1 || raw.oneOf.length > 20) throw new Error(`${where}: an address is {"is":"signer"}, the signing wallet itself, or {"oneOf":[...]}, 1 to 20 addresses.`);
    return { kind: "oneOf", addresses: [...new Set(raw.oneOf.map((a, i) => addressOf(a, `${where}: oneOf ${i + 1}`)))] };
  }
  if (field.type === "bool") {
    needs(raw, [], [], where);
    return { kind: "bool" };
  }
  if (field.type === "string") {
    if (raw.is === "utcWeek") {
      needs(raw, ["is"], [], where);
      return { kind: "utcWeek" };
    }
    needs(raw, ["length"], ["distinct"], where);
    const length = raw.length;
    if (!Array.isArray(length) || length.length !== 2) throw new Error(`${where}: text is {"length":[least, most]} in characters, or {"is":"utcWeek"}.`);
    const min = whole(length[0], `${where}: the least characters`, 0, 4_000);
    return { kind: "length", min, max: whole(length[1], `${where}: the most characters`, Math.max(1, min), 4_000), distinct };
  }
  const [least, most] = integerBounds(field.type);
  if (raw.is === "now") {
    needs(raw, ["is", "within"], [], where);
    if (field.inList || !field.type.startsWith("uint") || least !== 0n || most < 2n ** 32n - 1n) throw new Error(`${where}: "now" is for a uint of 32 bits or more outside a list.`);
    return { kind: "now", within: whole(raw.within, `${where}: within, in seconds,`, 1, 3_600) };
  }
  if (raw.is === "fresh") {
    needs(raw, ["is"], [], where);
    if (field.inList) throw new Error(`${where}: "fresh" is for a field outside a list.`);
    return { kind: "fresh" };
  }
  needs(raw, ["range"], ["distinct"], where);
  const range = raw.range;
  if (!Array.isArray(range) || range.length !== 2 || !range.every((v) => typeof v === "string" && DECIMAL.test(v))) throw new Error(`${where}: a whole number is {"range":["least","most"]} as decimal strings, {"is":"now","within":seconds} or {"is":"fresh"}.`);
  const [min, max] = range.map((v) => BigInt(v as string)) as [bigint, bigint];
  if (min < least || max > most || min > max) throw new Error(`${where}: the range is within ${field.type}, ${least} to ${most}, least first.`);
  return { kind: "range", min, max, distinct };
}

/** SA_PINNED_SIGNING. Unset or empty: no agent is offered the pinned signing tool. */
export function signingPins(raw: string | undefined): SigningPin[] {
  if (!raw) return [];
  const key = "SA_PINNED_SIGNING";
  return distinctAgents(listOf(raw, key, SIGNING_SHAPE).map((entry, i) => {
    const at = `${key} entry ${i + 1}`;
    needs(entry, SIGNING_FIELDS, ["skill"], at);
    if (typeof entry.agentId !== "string" || !AGENT_ID.test(entry.agentId)) throw new Error(`${at}: agentId is the agent's id as a string, such as "1234".`);
    const wallet = addressOf(entry.wallet, `${at}: wallet`);
    const skill = entry.skill === undefined ? undefined : skillOf(entry.skill, `${at}: skill`);
    if (!Array.isArray(entry.payers) || entry.payers.length < 1 || entry.payers.length > 10) throw new Error(`${at}: payers lists 1 to 10 client wallets.`);
    const payers = [...new Set(entry.payers.map((p, n) => addressOf(p, `${at}: payers ${n + 1}`)))];
    if (payers.includes(wallet)) throw new Error(`${at}: the agent's own wallet is not a payer.`);
    const d = entry.domain;
    if (!isObject(d)) throw new Error(`${at}: domain is the EIP-712 domain, with name and version, and chainId, verifyingContract and salt only where the message's verifier uses them.`);
    needs(d, ["name", "version"], ["chainId", "verifyingContract", "salt"], `${at}: domain`);
    if (typeof d.name !== "string" || !d.name.trim() || d.name.length > 100) throw new Error(`${at}: domain.name is text of 1 to 100 characters.`);
    if (typeof d.version !== "string" || !d.version.trim() || d.version.length > 20) throw new Error(`${at}: domain.version is text of 1 to 20 characters.`);
    if (d.salt !== undefined && (typeof d.salt !== "string" || !BYTES32.test(d.salt))) throw new Error(`${at}: domain.salt is 32 bytes in hex.`);
    const domain: SigningPin["domain"] = {
      name: d.name,
      version: d.version,
      ...(d.chainId !== undefined ? { chainId: whole(d.chainId, `${at}: domain.chainId`, 1, Number.MAX_SAFE_INTEGER) } : {}),
      ...(d.verifyingContract !== undefined ? { verifyingContract: addressOf(d.verifyingContract, `${at}: domain.verifyingContract`) } : {}),
      ...(d.salt !== undefined ? { salt: (d.salt as string).toLowerCase() as Hex } : {}),
    };
    if (typeof entry.type !== "string" || !/^[A-Za-z_$]/.test(entry.type)) throw new Error(`${at}: type is the message's EIP-712 type string, such as "Mail(address to,string body)".`);
    const primaryType = /^([A-Za-z_$][A-Za-z0-9_$]*)\(/.exec(entry.type)?.[1] ?? "";
    const structs = structsOfType(primaryType, entry.type);
    if (typeof structs === "string") throw new Error(`${at}: type is not an EIP-712 type string: ${structs}.`);
    if (AUTHORIZATIONS.has(primaryType)) throw new Error(`${at}: ${primaryType} is a token permit, a transfer authorization, an order or a Safe's own message. A pinned message is none of these.`);
    const shape = shapeOf(structs, primaryType, at);
    const rules = entry.fields;
    if (!isObject(rules)) throw new Error(`${at}: fields gives a rule for every field of the message, by its path, such as {"voter":{"is":"signer"}}.`);
    const unknown = Object.keys(rules).find((path) => !shape.some((f) => f.path === path));
    if (unknown !== undefined) throw new Error(`${at}: fields names ${JSON.stringify(unknown)}, which the message does not have. Its fields are ${shape.map((f) => f.path).join(", ")}.`);
    const missing = shape.filter((f) => !Object.hasOwn(rules, f.path)).map((f) => f.path);
    if (missing.length) throw new Error(`${at}: fields has no rule for ${missing.join(", ")}. Every field of a pinned message has one.`);
    const fields = shape.map((f) => ({ ...f, rule: ruleOf(f, rules[f.path], at) }));
    hostsOf(entry.hosts, `${at}: hosts, where the signature may be sent,`);
    const hosts = [...new Set(entry.hosts as string[])];
    if (skill && !skill.hosts.some((h) => hosts.includes(h))) throw new Error(`${at}: skill.hosts shares no host with hosts. The skill sends the signature, so one of its hosts has to be one the signature may go to.`);
    return {
      agentId: entry.agentId,
      wallet,
      payers,
      domain,
      primaryType,
      encodeType: entry.type,
      structs,
      fields,
      perWeek: whole(entry.perWeek, `${at}: perWeek`, 1, 7),
      hosts,
      ...(skill ? { skill } : {}),
    };
  }), key);
}

const RULE_WORDS: Record<FieldRule["kind"], (rule: never, pin: SigningPin) => string> = {
  signer: (_r, pin) => `address, your own wallet ${pin.wallet}`,
  oneOf: (r: { addresses: Address[] }) => `address, one of ${r.addresses.join(", ")}`,
  bool: () => "true or false",
  length: (r: { min: number; max: number; distinct: boolean }) => `text of ${r.min} to ${r.max} characters${r.distinct ? ", different in every item" : ""}`,
  utcWeek: () => "text, the Monday that starts the current UTC week, as YYYY-MM-DD",
  range: (r: { min: bigint; max: bigint; distinct: boolean }) => `whole number from ${r.min} to ${r.max}${r.distinct ? ", different in every item" : ""}`,
  now: (r: { within: number }) => `whole number, the current unix time in seconds, within ${r.within} seconds of the desk's clock`,
  fresh: () => "whole number this wallet has never signed in this field before, such as a random one",
  items: (r: { min: number; max: number }) => `list of ${r.min} to ${r.max} items`,
};

const describeDomain = (d: SigningPin["domain"]) => Object.entries(d).map(([k, v]) => `${k} ${JSON.stringify(v)}`).join(", ");

/** The tool's description, which tells the model the one message it may sign and every field's rule. */
export function describePinned(pin: SigningPin): string {
  const fields = pin.fields.map((f) => `${f.path} (${f.type}): ${RULE_WORDS[f.rule.kind](f.rule as never, pin)}`).join("; ");
  return `Sign the one message this job allows with your own wallet: ${pin.primaryType} under the EIP-712 domain ${describeDomain(pin.domain)}, typed ${pin.encodeType}. Give the message's fields alone; the desk builds the domain and the types, checks every field and records the digest. Its fields: ${fields}. Give a whole number past 2^53 as a decimal string. Your wallet signs at most ${pin.perWeek === 1 ? "one such message" : `${pin.perWeek} such messages`} in a UTC week, Monday to Monday, across all its jobs; asking again for the same message gives the same digest. You never see the signature. The answer has a placeholder, {{signature:<digest>}}: put it where the signature goes in the body of an http_request to ${pin.hosts.join(" or ")}, and the runtime fills it in on the way out and takes it out of every answer. Never put it anywhere else.`;
}

/** What the tool's description and input add to a request, in prompt bytes, for the largest pinned message a desk lists. */
export const pinnedInput = (pins: readonly SigningPin[]) => pins.reduce((most, pin) => Math.max(most, Buffer.byteLength(describePinned(pin)) + 512), 0);
