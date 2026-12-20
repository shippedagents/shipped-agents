import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { getAddress, isAddress, type Address } from "viem";
import { usdgToUnits } from "@shippedcalls/sdk";
import { CLI } from "../cli-name.ts";
import { createClient, DEFAULT_DESK, ShippedError } from "../client.ts";
import { KEY_ENV, KEYSTORE_ENV, loadAccount, nodeChecks, PASSPHRASE_ENV } from "../client/node.ts";
import { DeskError } from "../errors.ts";
import { remoteHiring } from "../hiring.ts";
import { createMcpServer, type Signing } from "../mcp.ts";
import { verifyAgent } from "../verify.ts";

/**
 * A hirer's own MCP server over stdio. Quotes and tasks go to the desk over HTTP. Reports, skills and agents are
 * checked here, reports and agents against the chain, so none of them rests on the desk's word, with or without a key.
 * It signs and pays only with a key and a spending limit from its environment:
 *
 *   SHIPPED_AGENTS_KEY or SHIPPED_AGENTS_KEYSTORE with SHIPPED_AGENTS_PASSPHRASE   the wallet
 *   SHIPPED_AGENTS_MAX_SPEND                                                       the most it pays this session, USDG
 *   SHIPPED_AGENTS_URL, SHIPPED_AGENTS_RPC, SHIPPED_AGENTS_CHAIN_ID, SHIPPED_AGENTS_REGISTRY, SHIPPED_AGENTS_TILL
 */
const env = process.env;
const base = (env.SHIPPED_AGENTS_URL ?? DEFAULT_DESK).replace(/\/$/, "");
const rpc = env.SHIPPED_AGENTS_RPC;
const pin = (name: string): Address | undefined => {
  const value = env[name];
  if (!value) return undefined;
  if (!isAddress(value, { strict: false })) throw new ShippedError("bad_setting", `${name} must be an address.`);
  return getAddress(value);
};

async function start() {
  const account = await loadAccount({
    env,
    ask: async () => {
      throw new ShippedError("no_passphrase", `${KEYSTORE_ENV} is set without ${PASSPHRASE_ENV}. An MCP server cannot ask for a passphrase, so set it in the server's environment.`);
    },
  });
  const max = env.SHIPPED_AGENTS_MAX_SPEND?.trim();
  const limit = max ? usdgToUnits(max, "SHIPPED_AGENTS_MAX_SPEND") : null;
  const scheduleSeats = env.SHIPPED_AGENTS_SCHEDULE_SEATS?.trim().split(",").map((id) => id.trim()) ?? [];
  if (scheduleSeats.some((id) => !/^\d{1,20}$/.test(id))) throw new ShippedError("bad_setting", "SHIPPED_AGENTS_SCHEDULE_SEATS takes comma-separated seat ids.");
  const signing: Signing | null = account && limit !== null && limit > 0n ? { address: account.address, limit, scheduleSeats } : null;
  const readOnlyReason = account && !signing ? `A wallet is configured but SHIPPED_AGENTS_MAX_SPEND is ${limit === null ? "not" : "0"}, so this server does not sign or pay.` : !account ? `To let it hire and pay, set ${KEY_ENV} (or a keystore) and SHIPPED_AGENTS_MAX_SPEND in its environment.` : undefined;
  const registry = pin("SHIPPED_AGENTS_REGISTRY");
  const till = pin("SHIPPED_AGENTS_TILL");
  const client = createClient({
    desk: base,
    ...(env.SHIPPED_AGENTS_PUBLIC_URL ? { publicUrl: env.SHIPPED_AGENTS_PUBLIC_URL } : {}),
    ...(signing ? { wallet: account!, limit: max } : {}),
    ...(rpc ? { rpc } : {}),
    ...(env.SHIPPED_AGENTS_CHAIN_ID ? { chainId: Number(env.SHIPPED_AGENTS_CHAIN_ID) } : {}),
    ...(registry ? { registry } : {}),
    ...(till ? { till } : {}),
    ...nodeChecks({ rpc, pccsUrl: env.SA_PCCS_URL, baseRpc: env.SHIPPED_AGENTS_BASE_RPC }),
  });

  // How the desk runs, read once at start for the instructions; a desk that does not answer in time is left unnamed.
  const runtime = await fetch(`${base}/v1/config`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5_000) })
    .then((r) => (r.ok ? (r.json() as Promise<{ runtime?: unknown; work?: unknown }>) : null))
    .then((c) => (c?.work === "scripted" ? "scripted" : c?.runtime === "dev" || c?.runtime === "tdx" ? c.runtime : null))
    .catch(() => null);

  const registryOf = async (): Promise<Address> => {
    const named = registry ?? (await client.config()).engagementRegistry;
    if (!named || !isAddress(named, { strict: false })) throw new DeskError(503, "no_registry", "No Engagement Registry address: set SHIPPED_AGENTS_REGISTRY.");
    return getAddress(named);
  };

  serveStdio(() =>
    createMcpServer({
      hiring: remoteHiring(base),
      publicUrl: base,
      client,
      signing,
      readOnlyReason,
      local: true,
      runtime,
      verify: async (agentId, { allowUnattested }) => verifyAgent({ agentId, registry: await registryOf(), rpc, pccsUrl: env.SA_PCCS_URL || undefined, allowUnattested }),
    }),
  );
}

start().catch((error: unknown) => {
  process.stderr.write(`${CLI} mcp could not start: ${error instanceof ShippedError ? error.message : (error as Error).message}\n`);
  process.exit(1);
});
