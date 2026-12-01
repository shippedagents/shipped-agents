#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { getAddress, isAddress, type Address } from "viem";
import { createClient, DEEDS, usdgToUnits } from "@shippedcalls/sdk";
import { CHAIN_ID, rpcUrls } from "../chain.ts";
import { ShippedError } from "../client/errors.ts";
import { KEYSTORE_ENV, loadAccount, PASSPHRASE_ENV } from "../client/node.ts";
import { BONDS_API, createJobsServer, PUBLIC_RPC, session, viemChain } from "../jobs-mcp.ts";

/**
 * The jobs MCP server over stdio: jobs and bonds on Shipped's job registry, read from Robinhood Chain and listed from
 * the Bonds API, and with a key written through the jobs client of Shipped's SDK. From the environment:
 *
 *   SHIPPED_AGENTS_KEY or SHIPPED_AGENTS_KEYSTORE with SHIPPED_AGENTS_PASSPHRASE   the wallet it signs with
 *   SHIPPED_AGENTS_MAX_SPEND      the most USDG of that wallet's money it moves this session; unset or 0, none
 *   SHIPPED_AGENTS_RPC            Robinhood Chain RPC endpoints, comma-separated; the public endpoint by default
 *   SHIPPED_AGENTS_JOB_REGISTRY   pins the job registry: Shipped's live one, the only one the SDK writes to
 *   SHIPPED_AGENTS_BONDS_API      the Bonds API the listings come from; https://api.shippedagents.com by default
 */
const env = process.env;

function registryOf(): Address {
  const value = env.SHIPPED_AGENTS_JOB_REGISTRY?.trim();
  if (!value) return DEEDS;
  if (!isAddress(value, { strict: false })) throw new ShippedError("bad_setting", "SHIPPED_AGENTS_JOB_REGISTRY must be an address.");
  if (getAddress(value) !== DEEDS) throw new ShippedError("bad_setting", `SHIPPED_AGENTS_JOB_REGISTRY is ${getAddress(value)}, and Shipped's SDK writes to ${DEEDS} only.`);
  return DEEDS;
}

function apiOf(): string {
  const value = env.SHIPPED_AGENTS_BONDS_API?.trim() || BONDS_API;
  if (!/^https?:\/\/[^\s/]+/.test(value)) throw new ShippedError("bad_setting", "SHIPPED_AGENTS_BONDS_API must be an http or https URL.");
  return value.replace(/\/$/, "");
}

async function start() {
  const account = await loadAccount({
    env,
    ask: async () => {
      throw new ShippedError("no_passphrase", `${KEYSTORE_ENV} is set without ${PASSPHRASE_ENV}. An MCP server cannot ask for a passphrase, so set it in the server's environment.`);
    },
  });
  const max = env.SHIPPED_AGENTS_MAX_SPEND?.trim();
  const spend = session(max ? usdgToUnits(max, "SHIPPED_AGENTS_MAX_SPEND") : null);
  const urls = env.SHIPPED_AGENTS_RPC?.trim() ? rpcUrls(env.SHIPPED_AGENTS_RPC) : [PUBLIC_RPC];
  const chain = viemChain({ urls, registry: registryOf() });
  const api = apiOf();
  // The SDK's own cap per call is 0; each write passes the amount its confirm text named, no more.
  const jobs = account ? createClient({ account, chainId: CHAIN_ID, rpc: urls, maxJobFund: 0n }).jobs : null;
  serveStdio(() => createJobsServer({ chain, jobs, wallet: account?.address ?? null, session: spend, api }));
}

start().catch((error: unknown) => {
  process.stderr.write(`npm run mcp:jobs could not start: ${(error as Error).message}\n`);
  process.exit(1);
});
