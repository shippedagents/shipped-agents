import { createDecipheriv, pbkdf2Sync, scryptSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { bytesToHex, concat, hexToBytes, keccak256, type Hex, type LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { ClientOptions } from "../client.ts";
import { ShippedError } from "./errors.ts";

/** Base's public endpoints, which serve its history, as the chain registry (src/chains.ts) lists them. */
const BASE_RPCS = ["https://mainnet.base.org", "https://base-rpc.publicnode.com"];

/**
 * The Node side of the client: where a key comes from, and the checks that need Node (Intel's collateral for a TDX
 * quote, an agent's full verification). Browsers use the client without this file.
 */

export const KEY_ENV = "SHIPPED_AGENTS_KEY";
export const KEYSTORE_ENV = "SHIPPED_AGENTS_KEYSTORE";
export const PASSPHRASE_ENV = "SHIPPED_AGENTS_PASSPHRASE";

interface KeystoreV3 {
  version: number;
  crypto?: Crypto;
  Crypto?: Crypto;
}
interface Crypto {
  cipher: string;
  ciphertext: string;
  cipherparams: { iv: string };
  kdf: "scrypt" | "pbkdf2";
  kdfparams: { dklen: number; salt: string; n?: number; r?: number; p?: number; c?: number; prf?: string };
  mac: string;
}

const hex = (value: string) => hexToBytes(value.startsWith("0x") ? (value as Hex) : `0x${value}`);

/** Opens a Web3 Secret Storage (v3) keystore, as geth, Foundry's `cast wallet import` and most wallets write them. */
export function openKeystore(json: string, passphrase: string): Hex {
  let file: KeystoreV3;
  try {
    file = JSON.parse(json) as KeystoreV3;
  } catch {
    throw new ShippedError("bad_keystore", "The keystore file is not JSON. Point to a v3 keystore, such as one cast wallet import wrote.");
  }
  const c = file.crypto ?? file.Crypto;
  if (file.version !== 3 || !c) throw new ShippedError("bad_keystore", "The keystore is not a version 3 keystore.");
  if (c.cipher !== "aes-128-ctr") throw new ShippedError("bad_keystore", `The keystore uses ${c.cipher}; only aes-128-ctr is supported.`);
  const p = c.kdfparams;
  const salt = hex(p.salt);
  let derived: Uint8Array;
  if (c.kdf === "scrypt") derived = scryptSync(passphrase.normalize("NFKC"), salt, p.dklen, { N: p.n!, r: p.r!, p: p.p!, maxmem: 256 * (p.n ?? 0) * (p.r ?? 0) + 1024 * 1024 });
  else if (c.kdf === "pbkdf2" && p.prf === "hmac-sha256") derived = pbkdf2Sync(passphrase.normalize("NFKC"), salt, p.c!, p.dklen, "sha256");
  else throw new ShippedError("bad_keystore", `The keystore uses ${c.kdf}; only scrypt and pbkdf2 with hmac-sha256 are supported.`);
  const ciphertext = hex(c.ciphertext);
  if (keccak256(concat([derived.slice(16, 32), ciphertext])).slice(2) !== c.mac.toLowerCase().replace(/^0x/, "")) throw new ShippedError("bad_passphrase", "That passphrase does not open the keystore. Try again.");
  const decipher = createDecipheriv("aes-128-ctr", derived.slice(0, 16), hex(c.cipherparams.iv));
  const key = new Uint8Array(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
  derived.fill(0);
  if (key.length !== 32) throw new ShippedError("bad_keystore", "The keystore does not hold a 32-byte key.");
  return bytesToHex(key);
}

/** Reads a passphrase from the terminal without echoing it. */
export function askSecret(prompt: string, { input = process.stdin, output = process.stderr }: { input?: NodeJS.ReadStream; output?: NodeJS.WriteStream } = {}): Promise<string> {
  if (!input.isTTY) throw new ShippedError("no_terminal", `There is no terminal to ask for the passphrase. Set ${PASSPHRASE_ENV}, or run this in a terminal.`);
  return new Promise((resolve, reject) => {
    let value = "";
    output.write(prompt);
    input.setRawMode(true);
    input.resume();
    input.setEncoding("utf8");
    const finish = (error?: Error) => {
      input.setRawMode(false);
      input.pause();
      input.off("data", onData);
      output.write("\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return finish();
        if (ch === "\u0003") return finish(new ShippedError("cancelled", "Cancelled."));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    input.on("data", onData);
  });
}

export interface KeySource {
  env?: NodeJS.ProcessEnv;
  /** A keystore path given on the command line; the env variable is used otherwise. */
  keystore?: string;
  /** How to ask for a passphrase when the environment holds none. */
  ask?: (prompt: string) => Promise<string>;
}

/**
 * The client's wallet, from SHIPPED_AGENTS_KEY, or from a keystore file opened with SHIPPED_AGENTS_PASSPHRASE or a
 * passphrase typed at a prompt. Null when none is set. The key is never printed and never taken from a flag.
 */
export async function loadAccount({ env = process.env, keystore, ask = askSecret }: KeySource = {}): Promise<LocalAccount | null> {
  const raw = env[KEY_ENV]?.trim();
  const path = keystore ?? env[KEYSTORE_ENV]?.trim();
  if (raw && path) throw new ShippedError("two_keys", `Both ${KEY_ENV} and a keystore are set. Keep one, so it is clear which wallet signs.`);
  if (raw) {
    if (!/^(0x)?[0-9a-fA-F]{64}$/.test(raw)) throw new ShippedError("bad_key", `${KEY_ENV} must be a private key: 64 hex characters, with or without 0x. Its value was not printed.`);
    return privateKeyToAccount((raw.startsWith("0x") ? raw : `0x${raw}`) as Hex);
  }
  if (!path) return null;
  let json: string;
  try {
    json = readFileSync(path, "utf8");
  } catch {
    throw new ShippedError("no_keystore", `No keystore can be read at ${path}.`);
  }
  const passphrase = env[PASSPHRASE_ENV] ?? (await ask(`Passphrase for ${path}: `));
  return privateKeyToAccount(openKeystore(json, passphrase));
}

/**
 * The checks that need Node, for `createClient`: Intel's collateral for TDX quotes, full agent verification, and Base
 * for the app's approvals (`baseRpc`, comma-separated, or Base's public endpoints).
 * `desk` names a desk whose own evidence addresses are read from it directly, as `verify agent --desk` does, which is
 * how an agent of a development desk at http://127.0.0.1 is checked. Without it every evidence address goes through
 * the network guard, which takes public https addresses only.
 */
export function nodeChecks({ rpc, pccsUrl, desk, baseRpc, pins }: { rpc?: string; pccsUrl?: string; desk?: string; baseRpc?: string; pins?: import("../evidence.ts").Pins } = {}): Pick<ClientOptions, "verifyQuote" | "verifyAgent" | "base"> {
  return {
    verifyQuote: async (quote) => (await import("../evidence.ts")).verifyQuote(quote, { pccsUrl }),
    verifyAgent: async (agentId, { allowUnattested, registry }) => {
      const verify = await import("../verify.ts");
      const result = await verify.verifyAgent({ agentId, registry, rpc, allowUnattested, pccsUrl, pins, ...(desk ? { fetchEvidence: verify.evidenceFrom(desk) } : {}) });
      return result as unknown as Awaited<ReturnType<NonNullable<ClientOptions["verifyAgent"]>>>;
    },
    // The app's approvals are read at the block a report was delivered in, so the endpoint must keep Base's history.
    base: { rpc: baseRpc ? baseRpc.split(",").map((url) => url.trim()).filter(Boolean) : BASE_RPCS },
  };
}
