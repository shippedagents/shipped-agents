import { hashTypedData, type Address, type Hex, type LocalAccount, type TypedDataDefinition } from "viem";
import { z } from "zod";

/**
 * Off-chain EIP-712 signatures an agent makes with its own wallet for an outside service, such as a forecast it posts to
 * a skill's MCP server. A desk lists the domains its agents may sign under (SA_SIGN_DOMAINS), each exactly a name, a
 * version and a salt, with the message types it signs pinned to their EIP-712 type strings; a task signs under those its
 * active skills declare too. A domain that names a chain or a contract is refused whatever the lists hold, so no
 * contract that binds its domain to a chain or an address accepts what is signed here. The input is checked field by
 * field against the pinned types before viem hashes it under them; nothing here encodes.
 */

/** The fields of a domain an agent signs under: bound to no chain and no contract. */
export const SIGN_DOMAIN_FIELDS = ["name", "version", "salt"] as const;

export type Structs = Record<string, { name: string; type: string }[]>;

/** A message type a domain signs: its EIP-712 type string, and the structs that string defines. */
export interface PinnedType {
  encodeType: string;
  structs: Structs;
}

/** A domain as a skill declares it: the domain alone. */
export interface DomainRef {
  name: string;
  version: string;
  salt: Hex;
}

/** A domain as the desk lists it, with the message types it signs by name. */
export interface SignDomain extends DomainRef {
  types: Record<string, PinnedType>;
}

/** A refusal before anything is signed: `code` says which, the message what to do next. */
export class SignRefused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${message} Nothing was signed.`);
    this.code = code;
  }
}

/** The domain type every allowed domain hashes under: EIP712Domain(string name,string version,bytes32 salt). */
const DOMAIN_TYPE = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "salt", type: "bytes32" },
] as const;

/** The largest typed data signed, as JSON. A batch of a few hundred entries fits. */
export const MAX_TYPED_DATA_BYTES = 64 * 1024;
/** How deep a message's structs and arrays may nest. */
const MAX_DEPTH = 16;

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const SIZES = Array.from({ length: 32 }, (_, i) => (i + 1) * 8).join("|");
/** The Solidity types EIP-712 hashes as they are, sized as a verifier writes them. */
const ATOMIC = new RegExp(`^(address|bool|string|bytes([1-9]|[12][0-9]|3[0-2])?|u?int(${SIZES}))$`);
const INTEGER = /^u?int\d*$/;
const DECIMAL = /^(0|-?[1-9]\d*)$/;
const BYTES = /^bytes(\d*)$/;
const HEX_BYTES = /^0x(?:[0-9a-fA-F]{2})*$/;
const STRUCT = /([A-Za-z_$][A-Za-z0-9_$]*)\(([^()]*)\)/y;
const MEMBER = /^([A-Za-z_$][A-Za-z0-9_$]*(?:\[\d*\])*) ([A-Za-z_$][A-Za-z0-9_$]*)$/;

/** A type without its array dimensions: Entry for Entry[] or Entry[2][]. */
const baseOf = (type: string) => type.replace(/(\[\d*\])+$/, "");

/**
 * The structs an EIP-712 type string defines, such as "Mail(Person from,string body)Person(address wallet)", or what is
 * wrong with it. It has to be the string a verifier hashes for its primary type: `primary` first, then every struct it
 * uses and nothing else, in alphabetical order, each member as "type name", with no spaces besides.
 */
export function structsOfType(primary: string, text: string): Structs | string {
  const structs: Structs = {};
  const order: string[] = [];
  for (let at = 0; at < text.length; at = STRUCT.lastIndex) {
    STRUCT.lastIndex = at;
    const m = STRUCT.exec(text);
    if (!m) return `from character ${at + 1} it is not a struct written Name(type name,type name)`;
    const [, name, body] = m as unknown as [string, string, string];
    if (Object.hasOwn(structs, name)) return `it defines ${name} twice`;
    if (ATOMIC.test(name) || /^(u?int|bytes)\d*$/.test(name) || name === "EIP712Domain") return `it defines ${name}, which is not a message struct's name`;
    const fields: Structs[string] = [];
    for (const member of body ? body.split(",") : []) {
      const parts = MEMBER.exec(member);
      if (!parts) return `${name} has the member ${JSON.stringify(member)}, which is not "type name"`;
      if (fields.some((f) => f.name === parts[2])) return `${name} has two members named ${parts[2]}`;
      fields.push({ name: parts[2]!, type: parts[1]! });
    }
    structs[name] = fields;
    order.push(name);
  }
  if (order[0] !== primary) return `it starts with ${order[0] ?? "nothing"}, not ${primary}`;
  for (const name of order) {
    const unknown = structs[name]!.find((f) => !ATOMIC.test(baseOf(f.type)) && !Object.hasOwn(structs, baseOf(f.type)));
    if (unknown) return `${name}.${unknown.name} has type ${unknown.type}, which is neither a sized Solidity type nor a struct it defines`;
  }
  const used = new Set([primary]);
  for (const name of used) for (const f of structs[name]!) if (Object.hasOwn(structs, baseOf(f.type))) used.add(baseOf(f.type));
  const idle = order.find((name) => !used.has(name));
  if (idle) return `it defines ${idle}, which ${primary} does not use`;
  const sorted = order.slice(1).sort();
  if (sorted.join() !== order.slice(1).join()) return `the structs after ${primary} are not in alphabetical order, ${sorted.join(", ")}`;
  return structs;
}

const field = z.strictObject({ name: z.string(), type: z.string() });

/** The tool's input, as eth_signTypedData_v4 takes typed data. Anything else, a plain message or a hash, is refused. */
export const TYPED_DATA = z.strictObject({
  domain: z.record(z.string(), z.unknown()).describe("The EIP-712 domain: exactly name, version and salt, as the service gives them"),
  types: z.record(z.string(), z.array(field)).describe("Every struct type the message uses, each a list of { name, type }; EIP712Domain may be left out"),
  primaryType: z.string().describe("The struct type of the message, one the domain signs"),
  message: z.record(z.string(), z.unknown()).describe("The message, with every field of the primary type and nothing else"),
});

export type TypedDataInput = z.infer<typeof TYPED_DATA>;

export interface Signed {
  signature: Hex;
  signer: Address;
  digest: Hex;
  domain: DomainRef;
  primaryType: string;
}

function bad(message: string): never {
  throw new SignRefused("bad_typed_data", message);
}

/** A domain as the model and the record read it: its name, version and salt, and the message types it signs. */
export const describeDomain = (d: SignDomain) => `${JSON.stringify(d.name)} version ${JSON.stringify(d.version)} with salt ${d.salt}, for ${Object.keys(d.types).join(" and ")}`;

/** Whether two domains are the same, field for field; a salt's hex is read in either case. */
export const sameDomain = (a: DomainRef, b: { name?: unknown; version?: unknown; salt?: unknown }) => a.name === b.name && a.version === b.version && typeof b.salt === "string" && a.salt.toLowerCase() === b.salt.toLowerCase();

/** The allowed entry the typed data's domain is, or a refusal saying why it is none. */
function domainOf(input: TypedDataInput, allowed: readonly SignDomain[]): SignDomain {
  const declared = input.types.EIP712Domain;
  const fields = [...Object.keys(input.domain), ...(declared ?? []).map((f) => f.name)];
  const bound = fields.find((f) => f === "chainId" || f === "verifyingContract");
  if (bound) throw new SignRefused("domain_not_allowed", `The domain has ${bound}. A domain bound to a chain or a contract is what permits, transfer authorizations, Safe transactions and orders are signed under, and this tool never signs one.`);
  const other = fields.find((f) => !(SIGN_DOMAIN_FIELDS as readonly string[]).includes(f));
  if (other !== undefined) throw new SignRefused("domain_not_allowed", `The domain has ${JSON.stringify(other)}. A domain here has exactly ${SIGN_DOMAIN_FIELDS.join(", ")}.`);
  if (declared && (declared.length !== DOMAIN_TYPE.length || declared.some((f, i) => f.name !== DOMAIN_TYPE[i]!.name || f.type !== DOMAIN_TYPE[i]!.type))) {
    throw new SignRefused("domain_not_allowed", "EIP712Domain is (string name,string version,bytes32 salt), in that order. Leave it out of types and it is taken from the domain.");
  }
  const entry = allowed.find((d) => sameDomain(d, input.domain));
  if (!entry) throw new SignRefused("domain_not_listed", `This task signs typed data only under ${allowed.length === 1 ? "this domain" : "these domains"}: ${allowed.map(describeDomain).join("; ")}. The domain given is not ${allowed.length === 1 ? "that one" : "any of them"}: its name, version and salt each have to match exactly.`);
  return entry;
}

/** The types other than EIP712Domain, each struct and field named as an identifier, and no field typed EIP712Domain. */
function structsOf(input: TypedDataInput): Structs {
  const structs = Object.fromEntries(Object.entries(input.types).filter(([name]) => name !== "EIP712Domain"));
  for (const [struct, fields] of Object.entries(structs)) {
    if (!IDENTIFIER.test(struct)) bad(`types has a struct named ${JSON.stringify(struct)}: a struct's name is letters, digits, _ and $, not starting with a digit.`);
    const names = new Set<string>();
    for (const f of fields) {
      if (!IDENTIFIER.test(f.name)) bad(`${struct} has a field named ${JSON.stringify(f.name)}: a field's name is letters, digits, _ and $, not starting with a digit.`);
      if (names.has(f.name)) bad(`${struct} has two fields named ${f.name}.`);
      if (baseOf(f.type) === "EIP712Domain") bad(`${struct}.${f.name} has type ${f.type}. EIP712Domain is the domain's own type and never part of a message.`);
      names.add(f.name);
    }
  }
  if (input.primaryType === "EIP712Domain" || !Object.hasOwn(structs, input.primaryType)) bad(`primaryType is ${JSON.stringify(input.primaryType)}, which is not a struct in types. Name the message's own type.`);
  return structs;
}

/** The pinned type the message is signed as, when its domain lists the primary type and the given structs are the pinned ones. */
function pinnedOf(entry: SignDomain, primaryType: string, structs: Structs): PinnedType {
  const pinned = Object.hasOwn(entry.types, primaryType) ? entry.types[primaryType]! : null;
  if (!pinned) throw new SignRefused("type_not_listed", `The domain ${JSON.stringify(entry.name)} signs ${Object.keys(entry.types).join(" and ")} only, and ${primaryType} is not one of them.`);
  const same = (a: Structs[string] | undefined, b: Structs[string]) => a !== undefined && a.length === b.length && a.every((f, i) => f.name === b[i]!.name && f.type === b[i]!.type);
  const differs = Object.keys(pinned.structs).find((name) => !same(structs[name], pinned.structs[name]!));
  if (differs) throw new SignRefused("type_not_listed", `${differs} in types is not the one the domain signs: ${primaryType} is signed as ${pinned.encodeType}, with those fields in that order.`);
  return pinned;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `value` checked against `type`, with every integer as a bigint: a whole number, or a decimal string for one past 2^53,
 * since JSON carries no larger exact number. viem checks the rest (ranges, checksums, array lengths) when it hashes.
 */
function normalized(structs: Structs, type: string, value: unknown, path: string, depth: number): unknown {
  if (depth > MAX_DEPTH) bad(`${path} nests deeper than ${MAX_DEPTH} levels.`);
  const array = /^(.+)\[(\d*)\]$/.exec(type);
  if (array) {
    if (!Array.isArray(value)) return bad(`${path} has type ${type}: give an array.`);
    return value.map((item, i) => normalized(structs, array[1]!, item, `${path}[${i}]`, depth + 1));
  }
  if (Object.hasOwn(structs, type)) {
    const fields = structs[type]!;
    if (!isRecord(value)) return bad(`${path} has type ${type}: give an object with ${fields.map((f) => f.name).join(", ")}.`);
    const extra = Object.keys(value).find((k) => !fields.some((f) => f.name === k));
    if (extra !== undefined) bad(`${path} has ${JSON.stringify(extra)}, which ${type} does not. A field outside the type would not be signed.`);
    return Object.fromEntries(
      fields.map((f) => {
        if (!Object.hasOwn(value, f.name)) bad(`${path} has no ${f.name}.`);
        return [f.name, normalized(structs, f.type, value[f.name], `${path}.${f.name}`, depth + 1)];
      }),
    );
  }
  if (INTEGER.test(type)) {
    if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
    if (typeof value === "string" && DECIMAL.test(value)) return BigInt(value);
    return bad(`${path} has type ${type}: give a whole number, or a decimal string such as "18446744073709551615" for one past 2^53.`);
  }
  if (type === "string" || type === "address") return typeof value === "string" ? value : bad(`${path} has type ${type}: give a string.`);
  if (type === "bool") return typeof value === "boolean" ? value : bad(`${path} has type bool: give true or false.`);
  const bytes = BYTES.exec(type);
  if (bytes) {
    const size = bytes[1] ? Number(bytes[1]) : null;
    if (typeof value !== "string" || !HEX_BYTES.test(value) || (size !== null && value.length !== 2 + 2 * size)) return bad(`${path} has type ${type}: give 0x and ${size === null ? "whole bytes" : `${size} bytes`} in hex.`);
    return value;
  }
  return bad(`${path} has type ${type}, which is neither a struct in types nor a Solidity type.`);
}

/**
 * Signs `input` with `account` when its domain is one of `allowed`, its primary type is one the domain lists with the
 * same structs, and the message encodes under them; returns the signature with the digest it signs. Throws SignRefused
 * otherwise, before anything is signed.
 */
export async function signTyped(account: LocalAccount, allowed: readonly SignDomain[], input: TypedDataInput): Promise<Signed> {
  const size = Buffer.byteLength(JSON.stringify(input));
  if (size > MAX_TYPED_DATA_BYTES) bad(`The typed data is ${size} bytes as JSON, more than the ${MAX_TYPED_DATA_BYTES} this tool signs.`);
  const entry = domainOf(input, allowed);
  const pinned = pinnedOf(entry, input.primaryType, structsOf(input));
  const message = normalized(pinned.structs, input.primaryType, input.message, "message", 0) as Record<string, unknown>;
  const domain = { name: entry.name, version: entry.version, salt: entry.salt };
  const definition = { domain, types: { EIP712Domain: DOMAIN_TYPE, ...pinned.structs }, primaryType: input.primaryType, message } as unknown as TypedDataDefinition;
  let digest: Hex;
  try {
    digest = hashTypedData(definition);
  } catch (error) {
    const said = (error as { shortMessage?: string }).shortMessage ?? (error as Error).message;
    return bad(`The typed data does not encode under its types: ${said.slice(0, 300).replace(/\.?$/, ".")}`);
  }
  const signature = await account.signTypedData(definition);
  return { signature, signer: account.address, digest, domain, primaryType: input.primaryType };
}
