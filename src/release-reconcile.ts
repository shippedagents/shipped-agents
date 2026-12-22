import type { Address, Hash, PublicClient } from "viem";
import type { ReleaseGas } from "./release-gas.ts";
import { deskNonces, readSend } from "./release-proof.ts";

export interface Reconciled {
  latest: number;
  pending: number[];
  settled: { nonce: number; agentId: string; hash: Hash; status: "success" | "reverted"; spentWei: string }[];
  freed: { nonce: number; agentId: string; versions: Hash[] }[];
  dropped: { nonce: number; agentId: string }[];
  held: { nonce: number; agentId: string; reason: string }[];
}

/**
 * Settles every proof nonce that may still be open against two readers: a landed version is booked at its cost and the
 * others at its nonce dropped; a nonce used by a transaction the renewal did not sign drops all of its versions; a nonce
 * no reader shows used, with none of its versions known, is freed once `quiet` seconds have passed since the newest was
 * signed, longer than any receipt wait that could still broadcast one. Anything else is left held, and said why.
 */
export async function reconcileRenewal(guard: Pick<ReleaseGas, "unsettledNonces" | "versionsAt" | "settle" | "free" | "drop">,
  readers: readonly PublicClient[], { desk, registry, quiet, now = () => Math.floor(Date.now() / 1000) }:
  { desk: Address; registry: Address; quiet: number; now?: () => number }): Promise<Reconciled> {
  const report: Reconciled = { latest: 0, pending: [], settled: [], freed: [], dropped: [], held: [] };
  ({ latest: report.latest, pending: report.pending } = await deskNonces(readers, desk, now()));
  for (const nonce of guard.unsettledNonces()) {
    const versions = guard.versionsAt(nonce);
    const open = versions.filter((v) => v.state === "signed");
    const agentId = (open[0] ?? versions.at(-1))?.agent_id ?? "";
    // Every version ever signed at the nonce, refused and freed ones too: only one can land, and it may be any of them.
    const standing = await readSend(readers, desk, nonce, versions.map((v) => v.hash), { registry, now: now() });
    if (standing.state === "landed") {
      const row = guard.settle(nonce, standing.landed);
      report.settled.push({ nonce, agentId: row.agent_id, hash: row.hash, status: standing.landed.status, spentWei: String(standing.landed.spent) });
    } else if (standing.state === "passed") {
      guard.drop(nonce);
      report.dropped.push({ nonce, agentId });
    } else if (!open.length) {
      // Refused or freed already, and no reader shows the nonce used: nothing is left to free.
      continue;
    } else if (standing.state === "landing") {
      report.held.push({ nonce, agentId, reason: "A reader shows it mined after the block both readers agree on. Reconcile again shortly." });
    } else if (standing.state === "held") {
      report.held.push({ nonce, agentId, reason: "A reader holds a transaction at this nonce that has not been mined. Wait for it, then reconcile again." });
    } else if (now() - Math.max(...open.map((v) => v.at)) < quiet) {
      report.held.push({ nonce, agentId, reason: `No reader shows it yet. It is freed once ${quiet} seconds have passed since it was signed.` });
    } else if (guard.free(nonce, versions.map((v) => v.hash))) {
      report.freed.push({ nonce, agentId, versions: open.map((v) => v.hash) });
    } else {
      report.held.push({ nonce, agentId, reason: "A newer version was signed while it was read. Reconcile again." });
    }
  }
  return report;
}
