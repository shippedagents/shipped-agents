import { hashTypedData, type Address, type Hex, type LocalAccount, type TypedDataDefinition } from "viem";
import { z } from "zod";
import { SIGN_DOMAIN_FIELDS, type SignDomain } from "./config.ts";

/**
 * Off-chain EIP-712 signatures an agent makes with its own wallet for an outside service, such as a forecast it posts to
 * a skill's MCP server. A desk lists the domains its agents may sign under (SA_SIGN_DOMAINS), each exactly a name, a
 * version and a salt. A domain that names a chain or a contract is refused whatever the list holds: permits, transfer
 * authorizations, Safe transactions and orders are signed under one, so nothing signed here can move money. The input is
 * checked field by field against its types before viem hashes it; nothing here encodes.
 */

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
const INTEGER = /^u?int\d*$/;
const DECIMAL = /^(0|-?[1-9]\d*)$/;
const BYTES = /^bytes(\d*)$/;
const HEX_BYTES = /^0x(?:[0-9a-fA-F]{2})*$/;

const field = z.strictObject({ name: z.string(), type: z.string() });

/** The tool's input, as eth_signTypedData_v4 takes typed data. Anything else, a plain message or a hash, is refused. */
export const TYPED_DATA = z.strictObject({
  domain: z.record(z.string(), z.unknown()).describe("The EIP-712 domain: exactly name, version and salt, as the service gives them"),
  types: z.record(z.string(), z.array(field)).describe("Every struct type the message uses, each a list of { name, type }; EIP712Domain may be left out"),
  primaryType: z.string().describe("The struct type of the message, one of types"),
  message: z.record(z.string(), z.unknown()).describe("The message, with every field of the primary type and nothing else"),
});

export type TypedDataInput = z.infer<typeof TYPED_DATA>;

export interface Signed {
  signature: Hex;
  signer: Address;
  digest: Hex;
  domain: SignDomain;
  primaryType: string;
}

function bad(message: string): never {
  throw new SignRefused("bad_typed_data", message);
}

const describe = (d: SignDomain) => `${JSON.stringify(d.name)} version ${JSON.stringify(d.version)} with salt ${d.salt}`;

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
  const { name, version, salt } = input.domain;
  const entry = allowed.find((d) => d.name === name && d.version === version && typeof salt === "string" && d.salt === salt.toLowerCase());
  if (!entry) throw new SignRefused("domain_not_listed", `This desk signs typed data only under ${allowed.length === 1 ? "this domain" : "these domains"}: ${allowed.map(describe).join("; ")}. The domain given is not ${allowed.length === 1 ? "that one" : "any of them"}: its name, version and salt each have to match exactly.`);
  return entry;
}

/** The types other than EIP712Domain, each field named as an identifier and once. */
function structsOf(input: TypedDataInput): Record<string, { name: string; type: string }[]> {
  const structs = Object.fromEntries(Object.entries(input.types).filter(([name]) => name !== "EIP712Domain"));
  for (const [struct, fields] of Object.entries(structs)) {
    const names = new Set<string>();
    for (const f of fields) {
      if (!IDENTIFIER.test(f.name)) bad(`${struct} has a field named ${JSON.stringify(f.name)}: a field's name is letters, digits, _ and $, not starting with a digit.`);
      if (names.has(f.name)) bad(`${struct} has two fields named ${f.name}.`);
      names.add(f.name);
    }
  }
  if (input.primaryType === "EIP712Domain" || !Object.hasOwn(structs, input.primaryType)) bad(`primaryType is ${JSON.stringify(input.primaryType)}, which is not a struct in types. Name the message's own type.`);
  return structs;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `value` checked against `type`, with every integer as a bigint: a whole number, or a decimal string for one past 2^53,
 * since JSON carries no larger exact number. viem checks the rest (ranges, checksums, type names) when it hashes.
 */
function normalized(structs: Record<string, { name: string; type: string }[]>, type: string, value: unknown, path: string, depth: number): unknown {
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
  // A type that is neither a struct nor a Solidity type: viem refuses it below.
  return value;
}

/**
 * Signs `input` with `account` when its domain is one of `allowed` and the message encodes under its types, and returns
 * the signature with the digest it signs. Throws SignRefused otherwise, before anything is signed.
 */
export async function signTyped(account: LocalAccount, allowed: readonly SignDomain[], input: TypedDataInput): Promise<Signed> {
  const size = Buffer.byteLength(JSON.stringify(input));
  if (size > MAX_TYPED_DATA_BYTES) bad(`The typed data is ${size} bytes as JSON, more than the ${MAX_TYPED_DATA_BYTES} this tool signs.`);
  const domain = domainOf(input, allowed);
  const structs = structsOf(input);
  const message = normalized(structs, input.primaryType, input.message, "message", 0) as Record<string, unknown>;
  const definition = { domain, types: { EIP712Domain: DOMAIN_TYPE, ...structs }, primaryType: input.primaryType, message } as unknown as TypedDataDefinition;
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
