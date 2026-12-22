import type { Address, TransactionSerializable } from "viem";
import type { backupCheck } from "./backup-check.ts";
import { CHAIN_ID, type PreparedSend } from "./chain.ts";
import { DeskError } from "./errors.ts";
import { spendingNow } from "./gas.ts";
import type { Pause } from "./pause.ts";
import type { ReleaseGas } from "./release-gas.ts";
import type { Reconciled } from "./release-reconcile.ts";
import type { Store } from "./store.ts";

const held = () => new DeskError(503, "release_gas", "Check the release measurement, runtime record, nonce and fee allowance before signing.");

interface Options {
  /** The pool agents the fleet holds; the rest of `agents` are seats. */
  pool: number;
  now?: () => number;
  /** Settles open proof nonces on two readers and frees the ones never used (src/release-reconcile.ts). */
  reconcile?: () => Promise<Reconciled>;
}

/**
 * The operator's side of a measured fleet renewal: a fresh sealed backup authorizes it, every proof must land before the
 * pause lifts, and the pause lifts with the handback in one commit.
 *
 * While it is open, the renewal's wallet on the home chain sends nothing but proofs. Every other wallet keeps the paused
 * desk's rules, as work already taken goes on, except for what would change the roster or a binding: registering an
 * agent, rotating a wallet or recording a runtime. The till's payouts and refunds, seat top-ups and x402 settlements are
 * submitted by the desk wallet and so wait: they would take nonces in the middle of the renewal's run, behind any proof
 * that is stuck, and the renewal proves that no proof nonce is lost or used twice by keeping that run unbroken.
 */
export function releaseStart(guard: ReleaseGas, store: Pick<Store, "agents" | "pending">, measurement: string,
  { pool, now = () => Math.floor(Date.now() / 1000), reconcile }: Options) {
  const { agents, wallet, wallets } = guard.settings;
  const roster = () => {
    const rows = store.agents.list();
    if (store.pending.list().length || rows.length !== agents || rows.some((row) => row.status === "retired" || !row.evidence)
      || rows.filter((row) => row.kind === "pool").length !== pool || rows.filter((row) => row.kind === "seat").length !== agents - pool
      || new Set(rows.map((row) => row.wallet.toLowerCase())).size !== rows.length) return [];
    return rows;
  };
  const complete = () => {
    if (guard.unsettledNonces().some((nonce) => guard.versionsAt(nonce).some((v) => v.state === "signed"))) return false;
    const rows = roster();
    return rows.length === agents && rows.every((row) => JSON.parse(row.evidence!).composeHash === measurement);
  };
  let normal = false;
  let enabled = complete();
  let checked: { sha256: string; backupAt: number } | undefined;
  const status = () => ({ ...guard.status(), enabled, resumed: normal, complete: complete() });
  return {
    enabled: () => enabled,
    resumed: () => normal,
    complete,
    finish(resume: Pause["resume"]) {
      if (!complete()) throw new DeskError(409, "release_gas", "Wait for all runtime proofs before resuming.");
      if (normal) return resume();
      const was = guard.handback(measurement, complete, resume);
      normal = true;
      return was;
    },
    async prepare(signer: Address, request: TransactionSerializable): Promise<TransactionSerializable | PreparedSend> {
      const home = signer.toLowerCase() === wallet && (request.chainId === undefined || request.chainId === CHAIN_ID);
      if (!home) {
        const use = spendingNow();
        if (!normal && (use?.release === true || use?.purpose === "registration" || use?.purpose === "rotation")) throw held();
        return request;
      }
      if (!enabled) throw new DeskError(409, "release_gas", "Check a fresh fleet backup and authorize proof renewals first.");
      return guard.prepare(signer, request, !normal);
    },
    verify(check: ReturnType<typeof backupCheck>): ReturnType<typeof backupCheck> {
      return async (request) => {
        const receipt = await check(request);
        if (!enabled && receipt.statement.wallets === wallets) checked = receipt.statement;
        return receipt;
      };
    },
    start(sha256: string) {
      const at = now();
      if (enabled || !roster().length || !checked || checked.sha256 !== sha256 || checked.backupAt > at || at - checked.backupAt > 1800) {
        throw new DeskError(409, "release_gas", "Verify a fresh full backup on this boot and use its exact digest.");
      }
      enabled = true;
    },
    /** Settles the open proof nonces on two readers and frees the ones never used. Sends nothing. */
    async reconcile() {
      if (!reconcile) throw new DeskError(503, "unavailable", "This desk has no chain readers for the renewal.");
      const report = await reconcile();
      return { ...report, renewal: status() };
    },
    status,
  };
}

export type ReleaseStart = ReturnType<typeof releaseStart>;
