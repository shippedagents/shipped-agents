import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { encodeFunctionData, getAddress, hashTypedData, isAddress, isHex, parseAbi, verifyMessage, verifyTypedData, type Address, type Hex, type LocalAccount, type PublicClient } from "viem";
import { DeskError } from "./errors.ts";
import { readMessage, seatReadMessage } from "./signing.ts";

/**
 * Who may do what, proven by wallet signatures (EIP-191 `personal_sign`). There are no accounts, passwords or bearer
 * tokens: a client proves it is the client by signing, and an operator by signing from a wallet in SA_OPERATORS.
 *
 * Headers, for both:
 *   X-Wallet            the signing address
 *   X-Wallet-At         unix seconds when it was signed
 *   X-Wallet-Signature  the signature over the message below
 *   X-Wallet-Nonce      operators only: a fresh random string, used once
 */
export const READ_WINDOW = 300;
export const OPERATOR_WINDOW = 60;

export { readMessage, seatReadMessage };

/**
 * The sha256 of a request body, in hex, as an operator signs it. A body too large to hold in memory, such as a backup,
 * is hashed as it streams in.
 */
export const bodyDigest = (body: string | Uint8Array) => createHash("sha256").update(body).digest("hex");

export const operatorMessage = ({ desk, method, path, at, nonce, digest }: { desk: string; method: string; path: string; at: number; nonce: string; digest: string }) =>
  `Shipped Agents operator\nDesk ${desk}\n${method.toUpperCase()} ${path}\nAt ${at}\nNonce ${nonce}\nBody ${digest}`;

const NONCE = /^[A-Za-z0-9_-]{16,64}$/;

export interface Proof {
  address: Address;
  at: number;
  signature: Hex;
  nonce: string | null;
}

/** The proof in a request's headers, or null when it carries none. A proof that is there but malformed is refused. */
export function proofOf(headers: Headers): Proof | null {
  const address = headers.get("x-wallet");
  const at = headers.get("x-wallet-at");
  const signature = headers.get("x-wallet-signature");
  const nonce = headers.get("x-wallet-nonce");
  if (!address && !at && !signature) return null;
  if (!address || !isAddress(address, { strict: false })) throw new DeskError(400, "bad_proof", "X-Wallet must be the signing address.");
  if (!at || !/^\d{1,12}$/.test(at)) throw new DeskError(400, "bad_proof", "X-Wallet-At must be the unix time of the signature, in seconds.");
  if (!signature || !isHex(signature) || signature.length < 132) throw new DeskError(400, "bad_proof", "X-Wallet-Signature must be the hex signature.");
  if (nonce !== null && !NONCE.test(nonce)) throw new DeskError(400, "bad_proof", "X-Wallet-Nonce must be 16 to 64 letters, digits, dashes or underscores.");
  return { address: getAddress(address), at: Number(at), signature, nonce };
}

const HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/**
 * A plain wallet's signature also verifies with v as 0 or 1, as its high-s twin, and with its last hex digit dropped.
 * Only the form wallets produce is taken, the one the Engagement Registry accepts: 65 bytes, s in the lower half of the
 * curve order, v 27 or 28. A smart account's signature is the account's to judge.
 */
function canonical(signature: Hex): true {
  const v = signature.slice(130).toLowerCase();
  if (signature.length === 132 && (v === "1b" || v === "1c") && BigInt(`0x${signature.slice(66, 130)}`) <= HALF_ORDER) return true;
  throw new DeskError(401, "bad_signature", "Send the signature in the form wallets return: 65 bytes, with s in the lower half of the curve order and v as 27 or 28.");
}

const unavailable = () => new DeskError(503, "chain_unavailable", "The signature could not be checked right now. Try again in a minute.", 60);

/** How long an address found to hold no code is taken for a plain wallet without asking the chain again. */
const PLAIN_FOR = 600_000;
const plain = new WeakMap<object, Map<Address, number>>();

/**
 * Whether `address` holds code, so a 65-byte signature that does not recover to it could still be its own (ERC-1271).
 * One that holds none is remembered for a while: a plain wallet's wrong signature is then refused with no call at all.
 */
async function contractAt(reads: Pick<PublicClient, "getCode">, address: Address): Promise<boolean> {
  const known = plain.get(reads) ?? new Map<Address, number>();
  plain.set(reads, known);
  const now = Date.now();
  if ((known.get(address) ?? 0) > now) return false;
  const code = await reads.getCode({ address }).catch(() => {
    throw unavailable();
  });
  if (code && code !== "0x") return true;
  if (known.size >= 10_000) for (const [seen, until] of known) if (until <= now) known.delete(seen);
  known.set(address, now + PLAIN_FOR);
  return false;
}

/**
 * True when `address` signed `message`. A plain wallet's signature is checked here without a network call; a smart
 * account's (ERC-1271, or ERC-6492 before it is deployed) through the chain. A 65-byte signature that does not recover
 * goes to the chain only when the address holds code. A chain that cannot be read is an error, never a refusal, so an
 * outage does not read as a bad signature.
 */
export async function signedBy(reads: Pick<PublicClient, "verifyMessage" | "getCode">, address: Address, message: string, signature: Hex, localOnly = false): Promise<boolean> {
  if (signature.length % 2 === 1 || (signature.length === 132 && (await verifyMessage({ address, message, signature }).catch(() => false)))) return canonical(signature);
  if (localOnly || (signature.length === 132 && !(await contractAt(reads, address)))) return false;
  try {
    return await reads.verifyMessage({ address, message, signature });
  } catch (error) {
    if (/revert|execution reverted|invalid signature/i.test((error as Error).message)) return false;
    throw unavailable();
  }
}

/** `signedBy` for EIP-712 typed data, such as a catalog payee's statement. An Engagement goes by `signedEngagement`. */
export async function signedTyped(reads: Pick<PublicClient, "verifyTypedData" | "getCode">, address: Address, typed: object, signature: Hex): Promise<boolean> {
  const args = { address, ...typed, signature } as never;
  if (signature.length % 2 === 1 || (signature.length === 132 && (await verifyTypedData(args).catch(() => false)))) return canonical(signature);
  if (signature.length === 132 && !(await contractAt(reads, address))) return false;
  try {
    return await reads.verifyTypedData(args);
  } catch (error) {
    if (/revert|execution reverted|invalid signature/i.test((error as Error).message)) return false;
    throw unavailable();
  }
}

const erc1271 = parseAbi(["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"]);
const MAGIC = `0x1626ba7e${"0".repeat(56)}`;

/**
 * The Engagement Registry's own rule for a client's signature over an Engagement, so the desk takes exactly what the
 * chain will take when it opens the engagement: 65 bytes that recover to the client, with s in the lower half and v 27
 * or 28, or `isValidSignature` answering its selector from code already at the client's address, given the signature
 * as sent. An account that is not deployed yet signs nothing the registry accepts, ERC-6492 or otherwise.
 */
export async function signedEngagement(reads: Pick<PublicClient, "getCode" | "call">, address: Address, typed: object, signature: Hex): Promise<boolean> {
  if (signature.length % 2 === 1 || (signature.length === 132 && (await verifyTypedData({ address, ...typed, signature } as never).catch(() => false)))) return canonical(signature);
  if (!(await contractAt(reads, address))) return false;
  try {
    const { data } = await reads.call({ to: address, data: encodeFunctionData({ abi: erc1271, functionName: "isValidSignature", args: [hashTypedData(typed as never), signature] }) });
    return data !== undefined && data.slice(0, 66).toLowerCase() === MAGIC;
  } catch (error) {
    if (/revert/i.test((error as Error).message)) return false;
    throw unavailable();
  }
}

/**
 * Lets a report, or a hire's private terms (`what`), through to one of its parties. `parties` are the client and, for a
 * job, a reviewer wallet. Throws 401 when the request is not signed or the signature is stale or wrong, and 403 when
 * the signer is not a party.
 */
export async function partyOf(reads: Pick<PublicClient, "verifyMessage" | "getCode">, { taskId, desk, parties, headers, now, what = "this report", member }: { taskId: string; desk: string; parties: readonly Address[]; headers: Headers; now: number; what?: string; member?: (address: Address) => Promise<boolean> }): Promise<Address> {
  const proof = proofOf(headers);
  // Only a job with a reviewer wallet has a second party: a run's or a seat's report is the client's alone. A job the
  // council reviews has the council's members as its second party, for step one.
  const reviewed = parties.length > 1 || Boolean(member);
  const readers = member ? "the client and Shipped's council" : reviewed ? "the client and the reviewer" : "the client";
  const how = `Sign the four lines "Shipped Agents", "Read task ${taskId}", "Desk ${desk}" and "At <unix seconds>" with the ${member ? "client wallet or a council member's key" : reviewed ? "client or reviewer wallet" : "client wallet"} (personal_sign), then send X-Wallet, X-Wallet-At and X-Wallet-Signature. If your client signs without the Desk line, update it.`;
  if (!proof) throw new DeskError(401, "signature_required", `Only ${readers} can read ${what}. ${how}`);
  if (Math.abs(now - proof.at) > READ_WINDOW) throw new DeskError(401, "stale", `The signed time is more than five minutes off. ${how}`);
  const party = parties.some((p) => p === proof.address);
  // The membership check is a chain read, so a proof is checked first: an unsigned guess at an address costs no read.
  if (!party && !member) throw new DeskError(403, "not_a_party", `Only ${readers} can read ${what}.`);
  if (!(await signedBy(reads, proof.address, readMessage(taskId, desk, proof.at), proof.signature))) throw new DeskError(401, "bad_signature", `The signature does not match X-Wallet. ${how}`);
  if (!party && !(await member!(proof.address))) throw new DeskError(403, "not_a_party", `Only ${readers} can read ${what}.`);
  return proof.address;
}

/** `signedBy` as the catalog, seat-skill and secrets modules take it, so smart accounts (ERC-1271) sign there too. */
export const verifier = (reads: Pick<PublicClient, "verifyMessage" | "getCode">) => ({ address, message, signature }: { address: Address; message: string; signature: Hex }) => signedBy(reads, address, message, signature);

/**
 * Lets a seat's holder read what the seat holds: its messages, results, usage, mail and notes. The proof is in the
 * X-Wallet headers, or for a page opened in a browser in the query as `wallet`, `at` and `signature`. Reads are not
 * single-use: a proof works for five minutes, like a report read.
 */
export async function holderOf(reads: Pick<PublicClient, "verifyMessage" | "getCode">, { agentId, desk, holder, headers, query, now }: { agentId: string; desk: string; holder: Address; headers: Headers; query: Record<string, string | undefined>; now: number }): Promise<Address> {
  const fromQuery = query.wallet || query.at || query.signature ? new Headers({ "x-wallet": query.wallet ?? "", "x-wallet-at": query.at ?? "", "x-wallet-signature": query.signature ?? "" }) : null;
  const proof = proofOf(fromQuery ?? headers);
  const how = `Sign the four lines "Shipped Agents", "Read seat ${agentId}", "Desk ${desk}" and "At <unix seconds>" with the wallet that holds the seat (personal_sign), then send X-Wallet, X-Wallet-At and X-Wallet-Signature, or add wallet, at and signature to the address. If your client signs without the Desk line, update it.`;
  if (!proof) throw new DeskError(401, "signature_required", `Only the client who holds this seat can read it. ${how}`);
  if (Math.abs(now - proof.at) > READ_WINDOW) throw new DeskError(401, "stale", `The signed time is more than five minutes off. ${how}`);
  if (proof.address !== getAddress(holder)) throw new DeskError(403, "not_the_holder", "Only the client who holds this seat can read it.");
  if (!(await signedBy(reads, proof.address, seatReadMessage(agentId, desk, proof.at), proof.signature))) throw new DeskError(401, "bad_signature", `The signature does not match the wallet. ${how}`);
  return proof.address;
}

/** Operator signatures, each used once: the nonces seen inside the window are kept in sqlite across restarts. */
export function operatorAuth({ db, reads, operators, desk, now = () => Math.floor(Date.now() / 1000) }: { db: DatabaseSync; reads: Pick<PublicClient, "verifyMessage" | "getCode">; operators: readonly Address[]; desk: string; now?: () => number }) {
  db.exec("create table if not exists operator_nonces (signer text not null, nonce text not null, at integer not null, primary key (signer, nonce))");
  const use = db.prepare("insert or ignore into operator_nonces (signer, nonce, at) values (?, ?, ?)");
  const prune = db.prepare("delete from operator_nonces where at < ?");

  return {
    enabled: operators.length > 0,
    /** `digest` stands in for `body` when the body streams in after the check: the caller then holds it to the digest. */
    async check({ method, path, body = "", digest = bodyDigest(body), headers, localOnly }: { method: string; path: string; body?: string; digest?: string; headers: Headers; localOnly?: boolean }): Promise<Address> {
      if (operators.length === 0) throw new DeskError(404, "not_found", "Not found.");
      const proof = proofOf(headers);
      if (!proof?.nonce) throw new DeskError(401, "operator_signature_required", "Sign the request from an operator wallet: X-Wallet, X-Wallet-At, X-Wallet-Nonce and X-Wallet-Signature.");
      if (!operators.includes(proof.address)) throw new DeskError(403, "not_an_operator", "That wallet is not an operator of this desk.");
      const t = now();
      if (Math.abs(t - proof.at) > OPERATOR_WINDOW) throw new DeskError(401, "stale", "The signed time is more than a minute off.");
      const message = operatorMessage({ desk, method, path, at: proof.at, nonce: proof.nonce, digest });
      if (!(await signedBy(reads, proof.address, message, proof.signature, localOnly))) throw new DeskError(401, "bad_signature", "The signature does not match the request.");
      prune.run(t - 2 * OPERATOR_WINDOW);
      if (Number(use.run(proof.address, proof.nonce, proof.at).changes) !== 1) throw new DeskError(401, "replayed", "That signature was already used.");
      return proof.address;
    },
  };
}

export type OperatorAuth = ReturnType<typeof operatorAuth>;

/** The headers for one operator request, as the CLI and tests send them. */
export async function signOperator(account: LocalAccount, { desk, method, path, body = "", digest = bodyDigest(body), now = Math.floor(Date.now() / 1000) }: { desk: string; method: string; path: string; body?: string; digest?: string; now?: number }) {
  const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString("base64url");
  const signature = await account.signMessage({ message: operatorMessage({ desk, method, path, at: now, nonce, digest }) });
  return { "x-wallet": account.address, "x-wallet-at": String(now), "x-wallet-nonce": nonce, "x-wallet-signature": signature };
}

/** The headers a seat's holder sends to read the seat on the desk at `desk`. */
export async function signSeatRead(account: LocalAccount, agentId: string, desk: string, now = Math.floor(Date.now() / 1000)) {
  const signature = await account.signMessage({ message: seatReadMessage(agentId, desk, now) });
  return { "x-wallet": account.address, "x-wallet-at": String(now), "x-wallet-signature": signature };
}

/** The headers a client or reviewer sends to read a report on the desk at `desk`. */
export async function signRead(account: LocalAccount, taskId: string, desk: string, now = Math.floor(Date.now() / 1000)) {
  const signature = await account.signMessage({ message: readMessage(taskId, desk, now) });
  return { "x-wallet": account.address, "x-wallet-at": String(now), "x-wallet-signature": signature };
}
