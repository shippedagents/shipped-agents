import { existsSync } from "node:fs";
import { RPC_URLS } from "@shippedcalls/sdk";
import { mountA2a } from "../a2a.ts";
import { createCards } from "../cards.ts";
import { commitKey, openRecord, type PublicRecord } from "../checkpoints.ts";
import { loadConfig, publicView, type Config } from "../config.ts";
import { deskHiring } from "../hiring.ts";
import { indexer, shippedRecords } from "../indexer.ts";
import { logger as openLogger, type Logger } from "../log.ts";
import { deskVerifier, mountMcp } from "../mcp.ts";
import { deedJobs, mountNumbers, numbers, shippedWallets, storeHires } from "../numbers.ts";
import { mountRecord, pages } from "../pages.ts";
import { boot, run, type BootOptions } from "../server.ts";
import { workerSettings } from "../worker.ts";
import { skillRecord } from "../skills/seat.ts";
import { mountWebapp, webTree } from "../webapp.ts";
import { runnerLauncher } from "../runner/desk.ts";
import { runnerSettings } from "../runner/settings.ts";
import { deskId, dockerLauncher, dockerSettings } from "../workroom/docker.ts";
import { DSTACK_SOCKET, shellRefusal, shellSettings } from "../workroom/launcher.ts";

/** The indexer may trail the head by this many blocks before /ready says so. */
const MAX_INDEXER_LAG = 600n;

const loopback = (url: string) => {
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
  } catch {
    return false;
  }
};

/**
 * The RPC endpoints the web app reads the chain through. A development desk on a local chain or a fork hands out its
 * own node, so the page reads the chain the desk works on. Otherwise only public endpoints: SA_RPC_URL can carry a key.
 */
export function webRpc(config: Pick<Config, "dev" | "rpc" | "chainId">): string[] {
  const local = config.dev ? (config.rpc ?? "").split(",").map((url) => url.trim()).filter(loopback) : [];
  if (local.length) return local;
  return config.chainId === 4663 ? [...RPC_URLS] : [];
}

export interface DeskOptions {
  webDir?: string;
  logger?: Logger;
  /** A development desk whose model and brief review are a script (ops/scripted.ts), marked so wherever it shows. */
  scripted?: Pick<BootOptions, "driver" | "screen" | "net">;
  /** The agents' outbound guard on a development desk with a real model, such as one that also reaches a test product on this machine. */
  net?: BootOptions["net"];
  /** A development desk's payer on one chain, as the sweep's paid runs hand it the wallet they pay from. */
  payer?: BootOptions["payer"];
  /** Starts workrooms for hires that ask for one, on a development desk with SA_SHELL=1. */
  launcher?: BootOptions["launcher"];
  dstackSocket?: BootOptions["dstackSocket"];
  modelFetch?: BootOptions["modelFetch"];
}

/**
 * The desk as it is deployed: `boot` plus the public record, the numbers, MCP, A2A and the web app, all mounted.
 * Nothing runs in the background until `start`, whose jobs `run` stops on shutdown.
 */
export async function openDesk(config: Config, { webDir = "web/dist", logger, scripted, net, payer, launcher, dstackSocket, modelFetch }: DeskOptions = {}) {
  let index: ReturnType<typeof indexer> | null = null;
  let site: ReturnType<typeof pages> | null = null;
  let record: PublicRecord | null = null;
  let excluded: ReturnType<typeof shippedWallets> = () => [];

  // Skills come from the seat-skill service (a seat's uploads and picks, the catalog by name for the pool) and the
  // payment labels from every product the catalog ever listed: both are boot's defaults.
  const booted = await boot(config, {
    logger,
    ...(net ? { net } : {}),
    ...(payer ? { payer } : {}),
    ...(launcher ? { launcher } : {}),
    ...(dstackSocket ? { dstackSocket } : {}),
    ...(modelFetch ? { modelFetch } : {}),
    ...(scripted ? { ...scripted, scripted: true } : {}),
    views: ({ config, chains, store, books, desk, deskAccount, catalog, seatSkills, enclave, alerts, logger: log }) => {
      const registry = indexer({ db: store.db, reads: chains.reads, registry: config.engagementRegistry!, fromBlock: config.registryFromBlock });
      index = registry;
      record = openRecord({ db: store.db, books, key: commitKey(config.dataDir, enclave.sealer), agents: () => store.agents.list().map((a) => a.agent_id), enclave, chainId: config.chainId, identity: () => registry.identity(), skills: { head: seatSkills.chainHead, export: seatSkills.chainExport }, log: (message, fields) => log.error(message, fields), outcome: (agentId, error) => alerts.checkpoint(agentId, error) });
      site = pages({ config, agentReady: desk.agentReady, reads: chains.reads, chains: chains.registry, store, index: registry, recordOf: shippedRecords(), books, record, excluded: () => excluded(), products: () => catalog.products(), listing: (id) => catalog.get(id), skills: skillRecord(seatSkills), desk: deskAccount.address });
      // The agent, product and export routes come from `mountRecord` below, so the API's plain agent routes stay off.
      return createCards({ config, store, scripted: Boolean(scripted) });
    },
    hooks: () => ({ delivered: async (task) => void (await record?.afterDelivery(task.agent_id)) }),
  });

  const { app, store, deskAccount, till, keys, chains } = booted;
  const hiring = deskHiring({ config, store, desk: booted.desk, payments: till.forTask });
  mountMcp(app, { hiring, verify: deskVerifier(config), publicUrl: config.publicUrl, runtime: scripted ? "scripted" : config.dev ? "dev" : "tdx" });
  mountA2a(app, { hiring, publicUrl: config.publicUrl });
  const web = mountWebapp(app, { dir: webDir, rpc: webRpc(config), publicUrl: config.publicUrl });

  const registry = index!;
  const publicRecord = record!;
  const agentIds = () => store.agents.list().map((a) => a.agent_id);
  excluded = shippedWallets({ config, store, index: registry, desk: deskAccount.address, till: till.address, card: keys.has("cards") ? keys.load("cards").address : null, pool: booted.bondPool?.address ?? null });
  mountRecord(app, { site: site!, record: publicRecord });
  mountNumbers(app, numbers({ config, hires: storeHires({ config, store, till, index: registry, desk: deskAccount.address }), record: publicRecord, excluded, jobOf: deedJobs(chains.reads), agents: agentIds, desk: deskAccount.address, till: till.address }));
  booted.probes.set("indexer", registry.probe(MAX_INDEXER_LAG));
  // One pass of the indexer. A pass that keeps failing raises loop_failing, as the desk's own loops do.
  const syncIndex = () =>
    registry.sync().then(
      () => booted.alerts.loop("indexer"),
      (error: Error) => {
        booted.log.warn("indexer sync failed", { error });
        booted.alerts.loop("indexer", error);
      },
    );

  return {
    booted,
    index: registry,
    record: publicRecord,
    web: web ? webTree(webDir) : null,
    syncIndex,
    start() {
      publicRecord.start();
      const syncing = setInterval(() => void syncIndex(), 30_000);
      return [{ stop: () => clearInterval(syncing) }, { stop: () => publicRecord.stop() }];
    },
  };
}

/** Serves `openDesk` with its background jobs until SIGTERM or SIGINT, and logs the line that says it is up. */
export async function serveDesk(config: Config, options: DeskOptions = {}) {
  const desk = await openDesk(config, options);
  const served = run(desk.booted, { background: desk.start() });
  const view = publicView(config);
  // As /v1/config says it: a scripted desk takes work without a model key.
  desk.booted.log.info("listening", { port: config.port, work: desk.booted.work, config: { ...view, takesWork: view.takesWork || desk.booted.work === "scripted" }, web: desk.web });
  return { ...desk, ...served };
}

/**
 * The workroom launcher a desk with SA_SHELL=1 starts its workrooms with. The runner's takes them to the runner's
 * machine, which polls the desk. Docker's starts once its image is on this machine and the containers an earlier run
 * of this desk left are gone. None where the shell is off or boot will refuse it, so boot's own refusal says why.
 */
export async function workroomLauncher(config: Config, { log = openLogger({ base: { service: "shipped-agents" } }), docker }: { log?: Logger; docker?: string } = {}): Promise<Pick<DeskOptions, "launcher">> {
  const shell = shellSettings(config.env);
  if (shellRefusal({ settings: shell, dev: config.dev, cvm: existsSync(DSTACK_SOCKET), launcher: true, dataDir: config.dataDir, margin: workerSettings(config.env).margin }) || !shell.on) return {};
  if (shell.launcher === "runner") {
    const runner = runnerSettings(config.env)!;
    log.info("workrooms: runner", { image: runner.image, runners: runner.keys.map((k) => k.id), browser: runner.browser, network: runner.network, secrets: runner.secrets });
    return { launcher: runnerLauncher({ settings: runner, log: (text, level = "info") => log[level](text) }) };
  }
  const settings = dockerSettings(config.env);
  if (!settings.image) throw new Error("SA_SHELL=1 needs SA_SHELL_IMAGE: the workroom image, pinned by digest.");
  const launcher = dockerLauncher({ image: settings.image, slots: settings.slots, uidBase: settings.uidBase, desk: deskId(config.dataDir), ...(docker ? { docker } : {}), log: (text, level = "info") => log[level](text) });
  const image = await launcher.image();
  const removed = await launcher.cleanup();
  log.info("workrooms: docker", { image, slots: settings.slots, uidBase: settings.uidBase, removed });
  return { launcher };
}

if (import.meta.main) {
  const config = loadConfig();
  await serveDesk(config, { webDir: process.env.SA_WEB_DIR ?? "web/dist", ...(await workroomLauncher(config)) });
}
