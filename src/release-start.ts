import { encodeFunctionData, erc20Abi, isAddressEqual, type Address, type TransactionSerializable } from "viem";
import { zeniJob as reader } from "./board/contract.ts";
import { seaport } from "./board/otc-wire.ts";
import type { backupCheck } from "./backup-check.ts";
import { DeskError } from "./errors.ts";
import type { ReleaseGas } from "./release-gas.ts";
import { CHAIN_ID, USDG, type Meter } from "./chain.ts";
import { spendingNow } from "./gas.ts";
import type { Pause } from "./pause.ts";
import type { Store } from "./store.ts";

const revoke = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [seaport, 0n] });

// An interrupted purchase can leave an allowance that must be cleared before the desk may resume.
function buyerCleanup(signer: Address, tx: TransactionSerializable) {
  const use = spendingNow();
  const cap = use?.buyerRevoke;
  return !!cap && use.purpose === "holding" && use.agentId === String(reader.agentId) && !use.release && !use.taskId && !use.paymentId
    && isAddressEqual(signer, reader.wallet) && tx.chainId === CHAIN_ID && tx.type === "legacy"
    && tx.to && isAddressEqual(tx.to, USDG) && tx.data === revoke && !tx.value
    && tx.nonce === cap.nonce && tx.gas === cap.gas && tx.gasPrice === cap.gasPrice
    && cap.gas > 0n && cap.gasPrice > 0n && cap.gas * cap.gasPrice <= 50_000_000_000_000n;
}

export function releaseStart(guard: ReleaseGas, store: Pick<Store, "agents" | "pending">, measurement: string,
  now = () => Math.floor(Date.now() / 1000)) {
  const roster = () => {
    const rows = store.agents.list();
    if (store.pending.list().length || rows.length !== 1100 || rows.some(row => row.status === "retired" || !row.evidence)
      || rows.filter(row => row.kind === "pool").length !== 100 || rows.filter(row => row.kind === "seat").length !== 1000
      || new Set(rows.map(row => row.wallet.toLowerCase())).size !== rows.length) return [];
    return rows;
  };
  const complete = () => {
    if (guard.count() !== 1100) return false;
    const rows = roster();
    return rows.length === 1100 && rows.every(row => JSON.parse(row.evidence!).composeHash === measurement);
  };
  let normal = false;
  let enabled = complete();
  const returning = enabled && guard.handedBack(measurement);
  let checked: { sha256: string; backupAt: number } | undefined;
  return {
    enabled: () => enabled,
    resumed: () => normal,
    complete,
    finish(resume: Pause["resume"]) {
      if (!complete()) throw new DeskError(409, "release_gas", "Wait for all runtime proofs before resuming.");
      if (normal) return resume();
      const was = guard.handback(measurement, resume);
      normal = true;
      return was;
    },
    async prepare(...args: Parameters<NonNullable<Meter["prepare"]>>) {
      if (!enabled) throw new DeskError(409, "release_gas", "Check a fresh fleet backup and authorize proof renewals first.");
      const cleanup = !normal && returning && buyerCleanup(...args) && complete() && guard.handedBack(measurement);
      return guard.prepare(...args, !normal && !cleanup);
    },
    verify(check: ReturnType<typeof backupCheck>): ReturnType<typeof backupCheck> {
      return async request => {
        const receipt = await check(request);
        if (!enabled && receipt.statement.wallets === 1102) checked = receipt.statement;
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
  };
}

export type ReleaseStart = ReturnType<typeof releaseStart>;
