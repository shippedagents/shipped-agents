import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { encodeFunctionData, keccak256, numberToHex, stringToBytes, TransactionNotFoundError, TransactionReceiptNotFoundError, type Address, type Hash, type PublicClient, type TransactionSerializable } from "viem";
import { gasBook } from "../src/accounts.ts";
import { CHAIN_ID, IDENTITY_REGISTRY } from "../src/chain.ts";
import { EVIDENCE_FORMAT, evidenceHashOf, sha256Hex } from "../src/evidence.ts";
import { bindingOf, engagementRegistryAbi } from "../src/registry.ts";
import { releaseGas } from "../src/release-gas.ts";
import { openStore } from "../src/store.ts";

export const desk: Address = "0xc0ffee0000000000000000000000000000000001";
export const registry: Address = "0x2e9f000000000000000000000000000000000002";
export const r20 = sha256Hex("measurement before the first renewal") as Hash;
export const r21 = sha256Hex("measurement of the renewal that stopped") as Hash;
export const live = sha256Hex("recovery") as Hash;
export const publicUrl = "https://desk.example";
export const wallet = (n: number): Address => numberToHex(n, { size: 20 });

export function doc(n: number, composeHash: string, createdAt = 1) {
  const binding = bindingOf(CHAIN_ID, IDENTITY_REGISTRY, BigInt(n), wallet(n));
  return JSON.stringify({ format: EVIDENCE_FORMAT, type: "tdx", chainId: CHAIN_ID, identityRegistry: IDENTITY_REGISTRY,
    agentId: String(n), agentWallet: wallet(n), binding, composeHash, createdAt });
}

export const callOf = (n: number, evidence: string) => encodeFunctionData({ abi: engagementRegistryAbi, functionName: "setRuntime",
  args: [BigInt(n), "tdx", live, `${publicUrl}/agents/${n}/evidence.json`, evidenceHashOf(evidence)] });

interface Tx { hash: Hash; nonce: number; input: `0x${string}`; known: boolean; block: bigint | null; status: "success" | "reverted"; gasUsed: bigint; price: bigint }

/**
 * A chain as two readers on different hosts see it: the desk's mined and pending nonces, the transactions it knows, and
 * the registry's runtime records. Both readers answer alike unless a test sets `split`.
 */
export function mockChain() {
  const chain = {
    head: 1_000n, latest: 0, pending: 0, txs: new Map<string, Tx>(),
    runtimes: new Map<string, readonly [string, Hash, Hash, Hash, bigint]>(),
    /** A version the desk broadcast: the node holds it until `mine`. */
    hold(hash: Hash, nonce: number, input: `0x${string}`) {
      chain.txs.set(hash, { hash, nonce, input, known: true, block: null, status: "success", gasUsed: 0n, price: 0n });
      chain.pending = Math.max(chain.pending, nonce + 1);
    },
    /** Mines a held version, two blocks before the head so both readers agree on it, and records its runtime. */
    mine(hash: Hash, { status = "success", gasUsed = 71_500n, price = 20_030_000n, agent, evidence }: { status?: "success" | "reverted"; gasUsed?: bigint; price?: bigint; agent?: number; evidence?: string } = {}) {
      const tx = chain.txs.get(hash)!;
      chain.head += 3n;
      Object.assign(tx, { block: chain.head - 2n, status, gasUsed, price, known: true });
      chain.latest = Math.max(chain.latest, tx.nonce + 1);
      chain.pending = Math.max(chain.pending, chain.latest);
      if (status === "success" && agent !== undefined && evidence !== undefined) {
        chain.runtimes.set(String(agent), ["tdx", live, evidenceHashOf(evidence) as Hash, bindingOf(CHAIN_ID, IDENTITY_REGISTRY, BigInt(agent), wallet(agent)), 1n]);
      }
    },
    forget(hash: Hash) {
      chain.txs.delete(hash);
    },
  };
  const reader = (): PublicClient => ({
    getChainId: async () => CHAIN_ID,
    getGasPrice: async () => 20_000_000n,
    getBlock: async (req: { blockTag?: string; blockNumber?: bigint }) => {
      if (req.blockTag) return { number: chain.head, timestamp: BigInt(Math.floor(Date.now() / 1000)), baseFeePerGas: 20_030_000n };
      const txs = [...chain.txs.values()].filter((t) => t.block === req.blockNumber).map((t) => t.hash);
      return { number: req.blockNumber, hash: keccak256(stringToBytes(`block ${req.blockNumber}`)), transactions: txs };
    },
    getTransactionCount: async (req: { blockTag?: string }) => (req.blockTag === "pending" ? chain.pending : chain.latest),
    getTransactionReceipt: async ({ hash }: { hash: Hash }) => {
      const tx = chain.txs.get(hash);
      if (!tx || tx.block === null) throw new TransactionReceiptNotFoundError({ hash });
      return { transactionHash: hash, transactionIndex: 0, status: tx.status, blockNumber: tx.block, blockHash: keccak256(stringToBytes(`block ${tx.block}`)), gasUsed: tx.gasUsed, effectiveGasPrice: tx.price };
    },
    getTransaction: async ({ hash }: { hash: Hash }) => {
      const tx = chain.txs.get(hash);
      if (!tx || !tx.known) throw new TransactionNotFoundError({ hash });
      return { hash, nonce: tx.nonce, from: desk, to: registry, value: 0n, input: tx.input, chainId: CHAIN_ID, blockHash: tx.block === null ? null : keccak256(stringToBytes(`block ${tx.block}`)), blockNumber: tx.block };
    },
    readContract: async ({ functionName, args }: { functionName: string; args: [bigint] }) => {
      if (functionName === "runtimeOf") return chain.runtimes.get(String(args[0])) ?? ["", `0x${"0".repeat(64)}`, `0x${"0".repeat(64)}`, `0x${"0".repeat(64)}`, 0n];
      if (functionName === "bindingOf") return bindingOf(CHAIN_ID, IDENTITY_REGISTRY, args[0], wallet(Number(args[0])));
      throw new Error(`unexpected read ${functionName}`);
    },
  }) as unknown as PublicClient;
  return { chain, readers: [reader(), reader()], reads: reader() };
}

/** A desk store with `count` agents whose proofs carry an earlier measurement, and the renewal's guard over it. */
export function renewalWorld(t: TestContext, count: number, settings: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sa-renewal-"));
  let store = openStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.tx(() => {
    for (let i = 1; i <= count; i++) {
      store.agents.add({ agent_id: String(i), wallet: wallet(i), key_name: String(i), status: "idle", kind: i <= Math.min(count, 1) ? "pool" : "seat" });
      store.agents.setEvidence(String(i), doc(i, i % 2 ? r20 : r21));
    }
  });
  const mock = mockChain();
  const clock = { now: Math.floor(Date.now() / 1000) };
  const config = {
    publicUrl, engagementRegistry: registry, dev: false, paused: true, chainId: CHAIN_ID,
    env: { SA_RELEASE_GAS: JSON.stringify({ firstNonce: 0, wallet: desk, registry, previous: [r20, r21], agents: count, wallets: count + 2,
      capWei: "2529900000000000", txWei: "5000000000000", ...settings }) },
  };
  const open = () => {
    const { meter } = gasBook(store.db);
    const guard = releaseGas(store, mock.reads, desk, config, { mode: "tdx", composeHash: live }, () => clock.now)!;
    let n = 0;
    /** Signs as the desk's queued account does: through the guard, booking the hash with the reservation. */
    const sign = async (request: TransactionSerializable) => {
      const plan = await guard.prepare(desk, request, true);
      if (!("commit" in plan)) throw new Error("expected a reservation");
      const hash = sha256Hex(`${++n}:${request.nonce}:${String((plan.request as { maxFeePerGas?: bigint }).maxFeePerGas)}`) as Hash;
      const send = { hash, chainId: CHAIN_ID, wallet: desk, nonce: request.nonce! };
      plan.commit(send, () => meter.signed(send));
      return { hash, request: plan.request };
    };
    return { guard, sign };
  };
  return { store: () => store, mock, clock, config, open, reopen() {
    store.close();
    store = openStore(dir);
    return open();
  } };
}
