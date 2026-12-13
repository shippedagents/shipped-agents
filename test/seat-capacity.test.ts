import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { agentPool } from "../src/agents.ts";
import type { Chains } from "../src/chain.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import type { Enclave } from "../src/enclave.ts";
import type { Keystore } from "../src/keystore.ts";
import { openStore } from "../src/store.ts";

test("the total seat ceiling holds after hires and while wallets wait for registration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-seat-capacity-"));
  const store = openStore(dir);
  const desk = privateKeyToAccount(generatePrivateKey());
  const config = loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_DATA_DIR: dir, SA_ENGAGEMENT_REGISTRY: desk.address, SA_IDLE_SEATS: "5", SA_MAX_SEATS: "5" });
  const keys = { create: () => privateKeyToAccount(generatePrivateKey()), load: () => desk } as unknown as Keystore;
  const chains = { reads: { getBalance: async () => 0n, readContract: async () => { throw new Error("offline registry"); } }, writer: () => ({}) } as unknown as Chains;
  const pool = agentPool({ config, chains, keys, enclave: {} as Enclave, store, desk });
  const seats = () => store.pending.list().filter((p) => p.kind === "seat");
  try {
    await pool.keep();
    assert.equal(seats().length, 5);
    assert.equal(store.pending.list().filter((p) => p.kind === "pool").length, 1);
    const wallets = seats().map((p) => p.wallet);
    await pool.keep();
    assert.deepEqual(seats().map((p) => p.wallet), wallets, "unfunded wallets are reused");

    for (const [i, pending] of seats().entries()) {
      store.agents.add({ agent_id: String(i + 1), wallet: pending.wallet, key_name: pending.key_name, kind: "seat", status: i === 0 ? "reserved" : "active" });
      store.pending.remove(pending.key_name);
    }
    await pool.keep();
    assert.equal(seats().length, 0, "hired and reserved seats still occupy their places");

    store.agents.setStatus("1", "retired");
    await pool.keep();
    assert.equal(seats().length, 1, "retirement makes room for one replacement");
    assert.equal(pool.waiting().filter((p) => p.kind === "seat").length, 1);

    config.maxSeats = 3;
    await pool.keep();
    assert.equal(seats().length, 1, "lowering the ceiling keeps an existing pending wallet without creating more");
    assert.equal(pool.waiting().filter((p) => p.kind === "seat").length, 0, "funding does not request gas for a seat beyond the ceiling");
    assert.equal(store.agents.list().filter((r) => r.status !== "retired").length, 4, "lowering the ceiling never retires a client's agent");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
