#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { isAbsolute } from "node:path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { getAddress, isAddress, parseEther, type Address } from "viem";
import { CallsError, createClient, DEEDS, usdgToUnits } from "@shippedcalls/sdk";
import { CHAIN_ID, rpcUrls } from "../chain.ts";
import { ShippedError } from "../client/errors.ts";
import { KEYSTORE_ENV, loadAccount, PASSPHRASE_ENV } from "../client/node.ts";
import { defaultStateFolder, fileLedger } from "../jobs-ledger.ts";
import { BONDS_API, createJobsServer, DEFAULT_MAX_GAS, PUBLIC_RPC, viemChain } from "../jobs-mcp.ts";

/**
 * The jobs MCP server over stdio: jobs and bonds on Shipped's job registry, read from Robinhood Chain and listed from
 * the Bonds API, and with a key written through the jobs client of Shipped's SDK. From the environment:
 *
 *   SHIPPED_AGENTS_KEY or SHIPPED_AGENTS_KEYSTORE with SHIPPED_AGENTS_PASSPHRASE   the wallet it signs with
 *   SHIPPED_AGENTS_MAX_SPEND      the most USDG of that wallet's money it moves; unset or 0, none
 *   SHIPPED_AGENTS_MAX_GAS        the most ETH that wallet spends on gas through it; 0.01 by default
 *   SHIPPED_AGENTS_JOBS_STATE     the folder, an absolute path on a local disk, where what each wallet moved is counted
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

function gasOf(): bigint {
  const value = env.SHIPPED_AGENTS_MAX_GAS?.trim();
  if (!value) return DEFAULT_MAX_GAS;
  if (!/^\d*\.?\d{1,18}$/.test(value)) throw new ShippedError("bad_setting", "SHIPPED_AGENTS_MAX_GAS must be an amount of ETH, such as 0.01.");
  return parseEther(value);
}

function stateOf(): string {
  const value = env.SHIPPED_AGENTS_JOBS_STATE?.trim();
  if (!value) return defaultStateFolder(env);
  if (!isAbsolute(value)) throw new ShippedError("bad_setting", "SHIPPED_AGENTS_JOBS_STATE must be an absolute path.");
  return value;
}

async function start() {
  const account = await loadAccount({
    env,
    ask: async () => {
      throw new ShippedError("no_passphrase", `${KEYSTORE_ENV} is set without ${PASSPHRASE_ENV}. An MCP server cannot ask for a passphrase, so set it in the server's environment.`);
    },
  });
  const max = env.SHIPPED_AGENTS_MAX_SPEND?.trim();
  const limits = { usdg: max ? usdgToUnits(max, "SHIPPED_AGENTS_MAX_SPEND") : null, gas: gasOf() };
  const urls = env.SHIPPED_AGENTS_RPC?.trim() ? rpcUrls(env.SHIPPED_AGENTS_RPC) : [PUBLIC_RPC];
  const chain = viemChain({ urls, registry: registryOf() });
  const api = apiOf();
  // The SDK's own cap per call is 0; each write passes the amount its confirm text named, no more.
  const jobs = account ? createClient({ account, chainId: CHAIN_ID, rpc: urls, maxJobFund: 0n }).jobs : null;
  const state = stateOf();
  const ledger = account ? fileLedger(state, account.address, CHAIN_ID) : undefined;
  // The one place the state file is named: for the user, on the host's log. The agent is never told where it is.
  if (ledger) process.stderr.write(`The jobs MCP server: ${ledger.problem ? `cannot count what ${account!.address} moves in ${ledger.path}: ${ledger.problem}` : `counting what ${account!.address} moves in ${ledger.path}`}\n`);
  serveStdio(() => createJobsServer({ chain, jobs, wallet: account?.address ?? null, limits, ledger, api }));
}

// Only this server's own sentences reach stderr: an error it did not expect is named by its kind alone.
start().catch((error: unknown) => {
  const said = error instanceof ShippedError || error instanceof CallsError ? error.message : `an unexpected ${error instanceof Error ? error.name : "error"}.`;
  process.stderr.write(`The jobs MCP server could not start: ${said}\n`);
  process.exit(1);
});
