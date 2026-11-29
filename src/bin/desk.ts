import { RPC_URLS } from "@shippedcalls/sdk";
import { mountA2a } from "../a2a.ts";
import { createCards } from "../cards.ts";
import { commitKey, openRecord, type PublicRecord } from "../checkpoints.ts";
import { loadConfig, publicView } from "../config.ts";
import { deskHiring } from "../hiring.ts";
import { indexer, shippedRecords } from "../indexer.ts";
import { deskVerifier, mountMcp } from "../mcp.ts";
import { deedJobs, displayFor, mountNumbers, numbers, shippedWallets, storeHires } from "../numbers.ts";
import { mountRecord, pages } from "../pages.ts";
import { boot, run } from "../server.ts";
import { skillRecord } from "../skills/seat.ts";
import { mountWebapp, webTree } from "../webapp.ts";

/** The indexer may trail the head by this many blocks before /ready says so. */
const MAX_INDEXER_LAG = 600n;

const config = loadConfig();
let index: ReturnType<typeof indexer> | null = null;
let site: ReturnType<typeof pages> | null = null;
let record: PublicRecord | null = null;
let excluded: ReturnType<typeof shippedWallets> = () => [];

// Skills come from the seat-skill service (a seat's uploads and picks, the catalog by name for the pool) and the
// payment labels from every product the catalog ever listed: both are boot's defaults.
const booted = await boot(config, {
  views: ({ config, chains, store, books, deskAccount, catalog, seatSkills, enclave }) => {
    const registry = indexer({ db: store.db, reads: chains.reads, registry: config.engagementRegistry!, fromBlock: config.registryFromBlock });
    index = registry;
    record = openRecord({ db: store.db, books, key: commitKey(config.dataDir, enclave.sealer), agents: () => store.agents.list().map((a) => a.agent_id), enclave, chainId: config.chainId, identity: () => registry.identity() });
    site = pages({ config, reads: chains.reads, store, index: registry, recordOf: shippedRecords(), books, record, excluded: () => excluded(), products: () => catalog.products(), listing: (id) => catalog.get(id), skills: skillRecord(seatSkills), desk: deskAccount.address });
    // The agent, product and export routes come from `mountRecord` below, so the API's plain agent routes stay off.
    return createCards({ config, store });
  },
  hooks: () => ({ delivered: async (task) => void (await record?.afterDelivery(task.agent_id)) }),
});

const { app, log } = booted;
const hiring = deskHiring({ config, store: booted.store, desk: booted.desk, payments: booted.till.forTask });
mountMcp(app, { hiring, verify: deskVerifier(config), publicUrl: config.publicUrl });
mountA2a(app, { hiring, publicUrl: config.publicUrl });
// The page reads the chain through public endpoints only, never through SA_RPC_URL, which can carry a key. In
// development the local node stands in for them.
const webDir = process.env.SA_WEB_DIR ?? "web/dist";
const webRpc = config.chainId === 4663 ? [...RPC_URLS] : config.dev && config.rpc ? config.rpc.split(",").map((url) => url.trim()).filter(Boolean) : [];
const web = mountWebapp(app, { dir: webDir, rpc: webRpc, publicUrl: config.publicUrl });

const { store, deskAccount, till, keys, chains } = booted;
const agentIds = () => store.agents.list().map((a) => a.agent_id);
excluded = shippedWallets({ config, store, index: index!, desk: deskAccount.address, till: till.address, card: keys.has("cards") ? keys.load("cards").address : null });
mountRecord(app, { site: site!, record: record! });
mountNumbers(app, numbers({ config, hires: storeHires({ config, store, till, index: index!, desk: deskAccount.address }), record: record!, excluded, jobOf: deedJobs(chains.reads), agents: agentIds, desk: deskAccount.address, till: till.address, display: displayFor(config) }));
record!.start();

booted.probes.set("indexer", async () => {
  const lag = (await booted.chains.reads.getBlockNumber()) - index!.cursor();
  return { ok: lag <= MAX_INDEXER_LAG, detail: `${lag < 0n ? 0n : lag} blocks behind the head` };
});

const syncing = setInterval(() => {
  index?.sync().catch((error: Error) => log.warn("indexer sync failed", { error }));
}, 30_000);

run(booted, { background: [{ stop: () => clearInterval(syncing) }, { stop: () => record!.stop() }] });
log.info("listening", { port: config.port, config: publicView(config), web: web ? webTree(webDir) : null });
