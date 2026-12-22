import { openBoardAuto, type BoardAuto } from "./board/auto.ts";
import { openBuyer } from "./board/buyer.ts";
import { dedicatedBoard } from "./board/chain.ts";
import { openOtc } from "./board/otc.ts";
import { openStock } from "./board/stock.ts";
import { openBoard } from "./board/worker.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createAdaptorServer, type ServerType } from "@hono/node-server";
import { getAddress, type Address, type LocalAccount, type PublicClient, type Transport } from "viem";
import { gasBook, type GasBook } from "./accounts.ts";
import { operatorAuth, signedTyped, verifier, type OperatorAuth } from "./access.ts";
import { agentPool, type AgentPool } from "./agents.ts";
import { attention, poolFunding, type Attention } from "./alerts.ts";
import { createApi, SCRIPTED, type Lifecycle, type Readiness, type Views, type Work } from "./api.ts";
import { backupCheck } from "./backup-check.ts";
import { archive, awaitRestore, backupSchedule, tidy } from "./backup.ts";
import { openCatalog, type Catalog } from "./catalog.ts";
import { cardDesk, cardSettings, type CardDesk } from "./buy.ts";
import { connect, DEEDS, meterSends, quickReads, sendSettings, USDG, USDG_DOMAIN, verifyDomains, type Chains } from "./chain.ts";
import type { Config } from "./config.ts";
import { createDesk, type Desk, type Screening } from "./desk.ts";
import { CREDIT_ALERTS, deskKeys, KEYS_OUT, type DeskKeys } from "./deskkey.ts";
import { createMail, emailSettings, providerFrom, withMail } from "./email.ts";
import { createNotices, forgetNotices, type Notices } from "./notices.ts";
import { openEnclave, type Enclave } from "./enclave.ts";
import { openFeatured, readerCheck } from "./featured.ts";
import { fundingNeeds } from "./funding.ts";
import type { TaskHooks } from "./hooks.ts";
import { keystore, type Keystore } from "./keystore.ts";
import type { Payer } from "./tools.ts";
import { books as openBooks, ledger as openLedger, type Books } from "./ledger.ts";
import { bondPool as openBondPool, POOL_KEY, type BondPool } from "./pool/pool.ts";
import { ROBINHOOD_CHAIN, robinhoodRoute } from "./pool/route.ts";
import { poolSettings } from "./pool/settings.ts";
import { termsOf as termsOfRow } from "./quote.ts";
import { plural } from "./plural.ts";
import { readersOf, serving, witness } from "./pool/witness.ts";
import { deskWipers, openHoldings, type Holdings, type Wiper } from "./lifecycle.ts";
import { inviteGate, openInvites, type Invites } from "./invites.ts";
import { openPause, type Pause } from "./pause.ts";
import { pilotGas } from "./pilot-gas.ts";
import { releaseGas } from "./release-gas.ts";
import { reconcileRenewal } from "./release-reconcile.ts";
import { releaseStart } from "./release-start.ts";
import { acceptProxied, limiter, proxyList, type Limiter } from "./limits.ts";
import { logger, type Logger } from "./log.ts";
import type { Product } from "./marks.ts";
import { metrics as openMetrics, type Gauge, type Metrics } from "./metrics.ts";
import { agentPreflight, claudeDriver, claudeMessages, clientKeyDriver, gateOf, keyGated, type Driver, type MessagesApi } from "./model.ts";
import { watched } from "./model-gate.ts";
import { anthropicKeyCheck, formOnlyCheck, modelKeys as openModelKeys, type KeyCheck, type ModelKeys } from "./modelkeys.ts";
import { guard, type Net } from "./net.ts";
import { notebook } from "./notes.ts";
import { verifiedForecast } from "./pinned/commission.ts";
import { openPinnedHoldings } from "./pinned/holdings.ts";
import { deskPolicy, type Policy } from "./policy.ts";
import { memorySettings, openMemory, openRuns, openUsage } from "./runs.ts";
import { createSeats, forWorker, type Seats } from "./seats.ts";
import { vault as openVault, type Vault } from "./secrets.ts";
import { createTill, type Submit, type Till } from "./settlement.ts";
import { seatSkills as openSeatSkills, type SeatSkills } from "./skills/seat.ts";
import { createScreen, screenApi, screenSettings } from "./screen.ts";
import { stagedSkills, type StagedSkills } from "./skills/staged.ts";
import { LIVE, openStore, type Store } from "./store.ts";
import { partsNow } from "./subagents/table.ts";
import { seatUsage, type SeatUsage } from "./usage.ts";
import { createWorker, workerSettings, type SeatGate, type SkillSource, type Worker } from "./worker.ts";
import { workroomFiles } from "./workroom/files.ts";
import { proofRefusal } from "./runner/proof.ts";
import { testSecrets } from "./runner/secrets.ts";
import { runnerSettings } from "./runner/settings.ts";
import type { RunnerDesk } from "./desk.ts";
import { INPUT_BYTES_MAX, uploadSeconds } from "./workroom/wording.ts";
import type { Server as HttpServer } from "node:http";
import { DSTACK_SOCKET, shellRefusal, shellSettings, workrooms, type Launcher } from "./workroom/launcher.ts";
import { facilitatorFor } from "./x402.ts";
import { openTrading, venuesFor, withTrading, type Trading } from "./trading/seat.ts";
import type { Network } from "./trading/mandate.ts";
import type { Venue } from "./trading/venue.ts";

export interface Parts {
  config: Config;
  enclave: Enclave;
  keys: Keystore;
  deskAccount: LocalAccount;
  chains: Chains;
  store: Store;
  policy: Policy;
  books: Books;
  pool: AgentPool;
  desk: Desk;
  till: Till;
  limits: Limiter;
  auth: OperatorAuth;
  metrics: Metrics;
  logger: Logger;
  catalog: Catalog;
  vault: Vault;
  seatSkills: SeatSkills;
  staged: StagedSkills;
  usage: SeatUsage;
  holdings: Holdings;
  gas: GasBook;
  pause: Pause;
  invites: Invites;
  /** Clients' own model keys, sealed, and the check a key passes. */
  clientKeys: { keys: ModelKeys; check: KeyCheck };
}

export interface BootOptions {
  driver?: Driver;
  /**
   * The loop a hire on the client's own key runs on, reading the key through `key` for each model call. By default the
   * model on that key; on a scripted desk, the script, with the key never sent.
   */
  keyed?: (key: () => string | null, model: string) => Driver;
  /** The check a client's key passes before a quote or a change: Anthropic's models endpoint, or its form alone on a scripted desk. */
  keyCheck?: KeyCheck;
  /** What reads a run's report before it is taken (SA_REPORT_READING); the desk's own model unless given. */
  reader?: MessagesApi;
  transport?: Transport;
  views: (parts: Parts & { worker: Worker; seats: Seats; alerts: Attention }) => Views;
  /** The skills a task loads. By default: a seat's uploads and picks, and the catalog by name for the pool. */
  skills?: (parts: Parts) => SkillSource;
  /** Products for the payment labels. By default every product the catalog ever listed. */
  products?: () => readonly Product[];
  /** Extra hooks, run after the desk's own. An `evidenceFor` here replaces the desk's. */
  hooks?: (parts: Parts) => TaskHooks;
  /** Brief screening before a job is accepted or a run or seat is paid for. By default the rules and one model review. */
  screen?: (parts: Omit<Parts, "desk">) => Screening;
  /** The outbound HTTP guard for each task. Tests and rehearsals only. */
  net?: () => Net;
  /**
   * A wallet that pays on one chain in place of every agent's own, as the sweep's paid runs hand the desk. It only
   * signs payments there; the agents keep their own keys for everything they send. Refused outside development mode.
   */
  payer?: Payer;
  /** Parts a seat's release wipes besides the desk's own, such as fetched mail. */
  wipers?: (parts: Parts) => Wiper[];
  logger?: Logger;
  /**
   * `driver` and `screen` are a script, as on a development desk anyone can start: /ready, /v1/config and the record's
   * pages say the work is canned. Refused outside development mode.
   */
  scripted?: boolean;
  /** Starts the workrooms of hires that ask for one. Without it, SA_SHELL=1 is refused. */
  launcher?: Launcher;
  /** How a runner hire's sites are proven at its quote: each site's proof file, read through the net guard, unless given. */
  runnerProof?: RunnerDesk["proof"];
  /** Where a dstack CVM serves its socket; a desk that finds it refuses SA_SHELL=1. Tests point it elsewhere. */
  dstackSocket?: string;
  /** The chain readers whose agreement the bond pool's sends wait for: one per RPC host unless given. Tests only. */
  readers?: (chains: Chains) => PublicClient[];
  /** The trading venue for a network, in place of Hyperliquid's API. Tests hand in a stand-in. */
  venue?: (network: Network) => Venue;
  /** What the desk's own Anthropic clients send their requests with. Tests only: nothing then leaves the machine. */
  modelFetch?: typeof fetch;
}

export type Probe = () => Promise<{ ok: boolean; detail: string }>;

/** A dependency read that must not hang the readiness answer. */
const within = <T>(work: Promise<T>, ms = 5_000) => Promise.race([work, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), ms).unref())]);

/** The checks /ready makes through the RPC. When the RPC is the fault, each says so instead of only failing. */
export function chainProbes(reads: Pick<PublicClient, "getBlockNumber" | "getCode">, registry: Address | null): { rpc: Probe; registry: Probe } {
  const down = "The desk could not read the chain: its RPC did not answer within five seconds, or answered with an error. Check SA_RPC_URL and the endpoint.";
  return {
    rpc: () => within(reads.getBlockNumber()).then((block) => ({ ok: true, detail: `block ${block}` }), () => ({ ok: false, detail: down })),
    registry: async () => {
      if (!registry) return { ok: false, detail: "SA_ENGAGEMENT_REGISTRY is not set." };
      const code = await within(reads.getCode({ address: registry })).catch(() => null);
      if (code === null) return { ok: false, detail: "The Engagement Registry could not be read, because the RPC did not answer." };
      return code && code !== "0x" ? { ok: true, detail: registry } : { ok: false, detail: "No contract at the configured Engagement Registry." };
    },
  };
}

/** The till's movements are submitted by the desk, which pays their gas. A call that would revert is never sent. */
const submitter = (chains: Chains, desk: LocalAccount): Submit => {
  const writes = chains.writer(desk);
  return async (request) => {
    const { request: prepared } = await chains.reads.simulateContract({ ...request, account: desk } as never);
    return writes.writeContract(prepared as never);
  };
};

/**
 * What /ready says about the blocked payees and wallets, the operators and the trusted proxies. Never who is blocked. Outside
 * development mode the desk sits behind the ingress, so without a trusted proxy every client shares its rate limits.
 */
export function settingChecks(config: Pick<Config, "dev" | "blocked" | "blockedWallets" | "operators" | "trustedProxies" | "clientIpHeader" | "proxyProtocol">): Readiness["checks"] {
  const named = config.proxyProtocol ? "the PROXY protocol header" : `the ${config.clientIpHeader} header`;
  return {
    blocked_payees: config.blocked === null ? { ok: config.dev, detail: "SA_BLOCKED_PAYEES is not set." } : { ok: true, detail: config.blocked.length ? "A blocked-payee list is set." : "SA_BLOCKED_PAYEES is set empty: no payee is blocked." },
    blocked_wallets: config.blockedWallets === null ? { ok: config.dev, detail: "SA_BLOCKED_WALLETS is not set." } : { ok: true, detail: config.blockedWallets.length ? "A blocked-wallet list is set." : "SA_BLOCKED_WALLETS is set empty: no wallet is blocked." },
    operators: { ok: true, detail: config.operators.length ? "Operator wallets are set." : "No operator wallet is set: /v1/ops and /metrics are closed." },
    proxies: config.trustedProxies.length
      ? { ok: true, detail: `Client addresses come from ${named} of the trusted proxies.` }
      : { ok: config.dev, detail: config.dev ? "No trusted proxy is set: the socket address is the client." : "No trusted proxy is set: behind the ingress every client has the ingress's address." },
  };
}

/**
 * What /ready says needs a person, by kind only: what each one is about is for operators, at GET /v1/ops/alerts. The
 * desk's credit is for them alone, and so is the pool's funding while an agent can take a hire at the least job price:
 * the desk takes work then, and the alert still names the wallets to fund.
 */
export function attentionOf(listed: { alerts: readonly { kind: string; key: string }[]; checkedAt: number | null }, hiring: boolean) {
  const open = listed.alerts.filter((a) => !CREDIT_ALERTS.has(a.kind) && !(hiring && poolFunding(a)));
  if (listed.checkedAt === null) return { ok: true, detail: "Not checked yet." };
  return open.length ? { ok: false, detail: `Needs a person: ${[...new Set(open.map((a) => a.kind))].join(", ")}.` } : { ok: true, detail: "Nothing needs a person." };
}

/** Why a desk outside development mode does not start on these settings, or null when it starts. */
export function startRefusal(config: Pick<Config, "dev" | "blocked" | "blockedWallets" | "operators" | "publicUrl" | "inviteOnly"> & Partial<Pick<Config, "pinnedHash" | "pinnedSealed">>): string | null {
  if (config.pinnedHash && !config.pinnedSealed) return "SA_PINNED_SHA256 is set and SA_PINNED, the sealed settings it measures, did not arrive. The desk does not start without them.";
  if (config.dev) return null;
  if (config.blocked === null) return "SA_BLOCKED_PAYEES is not set. Outside development mode it is required: the payees agents may never pay, comma-separated, or empty to block none.";
  if (config.blockedWallets === null) return "SA_BLOCKED_WALLETS is not set. Outside development mode it is required: the wallets the desk takes no work from, as client or reviewer, comma-separated, or empty to block none.";
  if (!config.operators.length) return "SA_OPERATORS is not set. Outside development mode it is required: the wallets, comma-separated, that sign operator requests such as refunds, backups and wallet rotations.";
  if (!config.publicUrl.startsWith("https://")) return "SA_PUBLIC_URL is not set. Outside development mode it is required: the desk's https address, such as https://desk.shippedagents.com.";
  if (config.inviteOnly === null) return "SA_INVITE_ONLY is not set. Outside development mode it is required: 1 to take work from invited wallets only, 0 to take it from any wallet.";
  return null;
}

/** Everything the one enclave runs: the desk, the till, the agent pool, the worker and the HTTP API. */
export async function boot(config: Config, options: BootOptions) {
  if (options.scripted && !config.dev) throw new Error("A scripted desk runs only in development mode (SA_DEV=1): its work is canned.");
  if (options.scripted && !(options.driver && options.screen)) throw new Error("A scripted desk needs the script's driver and screen.");
  if (options.payer && !config.dev) throw new Error("A desk with a payer of its own runs only in development mode (SA_DEV=1).");
  const work: Work = options.scripted ? "scripted" : "model";
  const refused = startRefusal(config);
  if (refused) throw new Error(refused);
  const shell = shellSettings(config.env);
  const shellRefused = shellRefusal({ settings: shell, dev: config.dev, cvm: existsSync(options.dstackSocket ?? DSTACK_SOCKET), launcher: Boolean(options.launcher), dataDir: config.dataDir, margin: workerSettings(config.env).margin });
  if (shellRefused) throw new Error(shellRefused);
  const log = options.logger ?? logger({ base: { service: "shipped-agents" } });
  if (!config.operators.length) log.warn("no operator wallet is set (SA_OPERATORS): /v1/ops and /metrics are closed to everyone");
  if (!config.dev && !config.trustedProxies.length) log.warn("no trusted proxy is set (SA_TRUSTED_PROXIES): behind the ingress every client has the ingress's address");
  tidy(config.dataDir, log);
  // Every setting below comes from the config's own settings, never the process's: a desk started with settings of its
  // own (the tests, the sweep) runs by those alone.
  const { env } = config;
  const enclave = await openEnclave({ dataDir: config.dataDir, dev: config.dev, env });
  const chains = connect({ chainId: config.chainId, rpc: config.rpc, env });
  // A restore has to land before the keystore makes keys of its own.
  if (config.restore) await awaitRestore({ config, enclave, reads: chains.reads, log });
  const keys = keystore(config.dataDir, enclave.sealer);
  const deskAccount = keys.loadOrCreate("desk");
  const tillAccount = keys.loadOrCreate("till");
  const mismatched = await verifyDomains(chains);
  if (mismatched.length) throw new Error(mismatched.join(" "));
  const store = openStore(config.dataDir);
  const gas = gasBook(store.db, { log });
  const release = releaseGas(store, chains.reads, deskAccount.address, config, enclave);
  // A renewal proof is settled on readers on two hosts, and freed only after any receipt wait that could resend it.
  const releaseReaders = () => options.readers?.(chains) ?? readersOf(chains.urls);
  const quiet = Math.ceil(sendSettings(env).timeout / 1000) + 120;
  const reconcile = release ? () => reconcileRenewal(release, releaseReaders(), { desk: deskAccount.address, registry: release.settings.registry, quiet }) : undefined;
  const renewal = release && releaseStart(release, store, enclave.composeHash, { pool: config.poolAgents, reconcile });
  const pilot = config.runPilot ? pilotGas(store, chains.reads, deskAccount.address) : undefined;
  // A seat agent's own payment spends its gas: once it lands the funding needs are read again (`spent`, set once the
  // alerts exist), so a top-up is asked for before a later payment could fail for want of it.
  let spent = (_wallet: Address) => {};
  meterSends({ ...gas.meter, prepare: renewal?.prepare ?? pilot?.prepare, landed: (chainId, receipt) => (gas.meter.landed(chainId, receipt), spent(receipt.from)) });
  const policy = deskPolicy(config, chains.registry);
  const books = openBooks(join(config.dataDir, "ledgers"), {
    bondReturned: gas.bondReturned,
    onBondError: (agentId, seq) => log.warn("ledger: return unconfirmed, bond still counts", { agentId, seq }),
  });
  const dedicated = dedicatedBoard(config.env ?? process.env);
  const pinned = openPinnedHoldings({ config, store, chains, log });
  const pool = agentPool({ config, chains, keys, enclave, store, release, renewal, reconcile, readers: releaseReaders, desk: deskAccount, transport: options.transport, log, dedicated, pinned });
  // Shipped's bond pool (SA_BOND_POOL): a sealed wallet that sends each job's bond to its agent as the agent posts it.
  const pooling = poolSettings(env, config);
  const readers = pooling ? (options.readers?.(chains) ?? readersOf(chains.urls)) : [];
  const poolAccount = pooling && keys.loadOrCreate(POOL_KEY);
  const endpoints = poolAccount ? await serving(readers, { chainId: config.chainId, address: poolAccount.address }) : { able: [], refused: [], silent: [] };
  // Named by place, never by address: an endpoint's URL can hold its key.
  const places = (at: number[]) => at.map((i) => i + 1).join(", ");
  if (pooling && endpoints.able.length < 2) {
    throw new Error(`SA_BOND_POOL moves money only on balances two chain readers agree on, at the newest block and at the safe block some ten minutes behind it. SA_RPC_URL names ${plural(readers.length, "host")}${endpoints.refused.length ? `, and number ${places(endpoints.refused)} answered without serving balances that far back` : ""}. Give it endpoints on two hosts that do.`);
  }
  if (endpoints.refused.length) log.warn("pool: the bond pool does not read the endpoints that serve no balances at the safe block", { hosts: places(endpoints.refused) });
  if (endpoints.silent.length) log.warn("pool: some endpoints did not answer, so what they serve is not known yet", { hosts: places(endpoints.silent) });
  // Automatic board work, opened further down: the bond pool keeps its bonds and gas on the agents and leaves them there.
  const boardWork = { keeps: (agentId: string) => boardAuto?.keeps(agentId) ?? 0n, gas: (agentId: string) => boardAuto?.gas(agentId) ?? 0n, holds: (agentId: string) => boardAuto?.holds(agentId) ?? false };
  const witnessed = witness(endpoints.able, { chainId: config.chainId, token: USDG });
  const bondPool: BondPool | null = pooling && openBondPool({
    config,
    settings: pooling,
    chains,
    store,
    books,
    agents: pool,
    account: poolAccount!,
    journal: openLedger(join(config.dataDir, "pool", "journal.jsonl")),
    witness: witnessed,
    policy,
    termsOf: (task) => termsOfRow(store.quotes.get((task.parent ? (store.tasks.get(task.parent) ?? task) : task).quote_id)!),
    needs: () => fundingNeeds({ config, chains, pool, desk: deskAccount.address, store, books, usage, extra: [], bonded: true, boardWork }),
    desk: deskAccount.address,
    boardWork,
    pinned,
    hireGas: () => desk.hireGas(),
    gas,
    route: config.chainId === ROBINHOOD_CHAIN ? robinhoodRoute(witnessed) : null,
    log,
  });
  const limits = limiter(store.db);
  const metrics = openMetrics();
  const till = createTill({ db: store.db, tx: store.tx, reads: chains.reads, chainId: config.chainId, asset: USDG, domain: USDG_DOMAIN, till: tillAccount, submit: submitter(chains, deskAccount), revenue: config.revenueWallet, log });
  // No product may name a wallet Shipped Agents runs, or a token, as its payee.
  const reserved = (): Address[] => [deskAccount.address, tillAccount.address, USDG, DEEDS, ...[config.revenueWallet, config.treasury, bondPool?.address ?? null].filter((a): a is Address => a !== null), ...store.agents.list().map((a) => getAddress(a.wallet))];
  const catalog = openCatalog({ db: store.db, dataDir: config.dataDir, signDomains: config.signDomains, reserved, blocked: () => policy.blocked, verify: verifier(chains.reads), verifyTyped: ({ address, typed, signature }) => signedTyped(chains.reads, address, typed, signature), desk: config.publicUrl, chainId: config.chainId });
  const vault = openVault(config.dataDir, enclave.sealer);
  // Clients' own model keys, sealed like seat secrets. Kept whatever SA_CLIENT_MODEL_KEYS says: it gates new quotes, and
  // hires already on a client's key keep running on it.
  const clientKeys = { keys: openModelKeys(config.dataDir, enclave.sealer), check: options.keyCheck ?? (work === "scripted" ? formOnlyCheck : anthropicKeyCheck(agentPreflight(config))) };
  const keyed = options.keyed ?? (work === "scripted" ? (key: () => string | null) => keyGated(options.driver!, key) : (key: () => string | null, model: string) => clientKeyDriver(config, key, model));
  const cardsSet = cardSettings(env);
  const cards: CardDesk | null = cardsSet.seller ? cardDesk({ account: keys.loadOrCreate("cards"), chains, dataDir: config.dataDir, sealer: enclave.sealer, settings: cardsSet, registry: chains.registry! }) : null;
  const seatSkills = openSeatSkills({ db: store.db, dataDir: config.dataDir, catalog, vault, sealer: enclave.sealer, policy });
  const staged = stagedSkills({ db: store.db, dataDir: config.dataDir, sealer: enclave.sealer, store, skills: seatSkills });
  const usage = seatUsage({ store, books, runs: openUsage(store.db), till, settings: config.seats, log });
  const wipers: Wiper[] = [];
  const holdings = openHoldings({ store, till, usage, settings: config.seats, reads: chains.reads, reader: pool.reader, endEngagement: (id) => pool.deskWrites.endEngagement(id), skills: { ...seatSkills, loadStaged: staged.load }, modelKeys: clientKeys.keys, wipers, log });
  const auth = operatorAuth({ db: store.db, reads: chains.reads, operators: config.operators, desk: config.publicUrl });
  const pause = openPause(store.db);
  // SA_PAUSED pauses at every start; a pause an operator set stays, with its own reason, whatever the setting says.
  if (config.paused && !pause.state()) {
    pause.pause("SA_PAUSED=1 at start");
    log.warn("desk: paused at start by SA_PAUSED: no new quote, accept or paid hire is taken until ops resume");
  } else if (pause.state()) log.warn("desk: paused since before this start: no new quote, accept or paid hire is taken until ops resume", { since: pause.state()!.since, reason: pause.state()!.reason });
  // The desk's own model keys. A call on a key Anthropic refuses goes once more on the next one; with no key left, the desk
  // pauses itself so it takes no new work, and the worker holds model work until an operator restores a key.
  const modelKeys = config.model.apiKey
    ? deskKeys({
        primary: config.model.apiKey,
        backups: config.model.backupKeys,
        model: config.model.name,
        // Each refusal that names a wait holds every request at the gate (src/model-gate.ts).
        fetch: watched(gateOf(config), options.modelFetch),
        log: (message, level) => log[level](message),
        onOut: () => {
          if (pause.state()) return;
          pause.pause(KEYS_OUT);
          log.error("desk: paused itself: no Anthropic API key can be used, so no new quote, accept or paid hire is taken until ops resume");
        },
      })
    : null;
  // Pool agents taking outside board jobs by themselves, only with SA_BOARD_AUTO and after ops board-auto start.
  const boardAuto = openBoardAuto({ config, enclave, pool, store, books, pause, log, ...(modelKeys ? { messages: claudeMessages(config, modelKeys.client(2)) } : {}) }, chains);
  const board = openBoard({ config, enclave, pool, store, books, pause, ...(modelKeys ? { messages: claudeMessages(config, modelKeys.client(2)) } : {}) }, chains);
  const invites = openInvites(store.db);
  const invited = inviteGate({ on: config.inviteOnly === true, invites, requestAccessUrl: config.requestAccessUrl });
  if (config.inviteOnly) log.info("desk: invite only: new work is taken from invited wallets alone", { invited: invites.count() });
  const early = { config, enclave, keys, deskAccount, chains, store, policy, books, pool, till, limits, auth, metrics, logger: log, catalog, vault, seatSkills, staged, usage, holdings, gas, pause, invites, clientKeys };
  const running = workerSettings(env);
  const { margin, maxSeconds } = running;
  const runnerSet = runnerSettings(env);
  // A scripted desk's script stands in for the model: its brief review is the rules alone, before signing and at it.
  // The review knows of the test machine only where workrooms run on it.
  const screening = createScreen({ db: store.db, verifyForecast: (terms) => verifiedForecast(terms, config, pinned.view, Math.floor(Date.now() / 1000)), api: work === "scripted" ? null : screenApi(modelKeys?.client(1) ?? null), policy, settings: screenSettings(env), margin, maxSeconds, scripted: work === "scripted", runner: runnerSet !== null, log: (message, level = "info") => log[level](message) });
  const screen = options.screen?.(early) ?? screening.screen;
  // The alerts are built further down; by the time a seat starts they exist.
  // Workroom hires' files live outside the data folder (SA_SHELL_DIR): the clients' inputs and the delivered archives.
  // A runner hire's test secrets are sealed in the store until its workroom closes.
  const files = shell.on ? workroomFiles({ settings: shell, sealer: enclave.sealer, store, secrets: runnerSet ? testSecrets({ db: store.db, sealer: enclave.sealer, store }) : null }) : null;
  const runner: RunnerDesk | null =
    runnerSet && files?.secrets
      ? {
          offers: { browser: runnerSet.browser, network: runnerSet.network, secrets: runnerSet.secrets, waitSeconds: runnerSet.waitSeconds, perClientDay: runnerSet.perClientDay, perDay: runnerSet.perDay },
          live: () => !options.launcher?.offline?.(),
          proof: options.runnerProof ?? ((sites, client) => proofRefusal(sites, client, { env })),
          unsent: (quoteId, route) => files.secrets!.unsent(quoteId, route),
        }
      : null;
  const trading = openTrading({ settings: config.trading, store, keys, venues: venuesFor(config.trading, options.venue, store.db), log });
  wipers.push(trading.wiper);
  // Mail to a seat wakes it through the seat module, which holds the caps and the month. Mail is built first and
  // reaches the seats through this variable once they exist.
  let seats: Seats | null = null;
  const mailSettings = emailSettings(env);
  const mailProvider = providerFrom(mailSettings);
  const mail = createMail({
    db: store.db,
    sealer: enclave.sealer,
    provider: mailProvider,
    settings: mailSettings,
    holder: (agentId) => {
      const h = store.seats.live(agentId);
      return h && (h.state === "active" || h.state === "grace") ? h.client : null;
    },
    onMail: (holding, wake) => {
      seats?.wake(holding, wake);
    },
    log: (message, level = "info") => log[level](message),
  });
  // A client's email updates on a job or a run go through seat mail's provider and domain, on an allowance of their own.
  // Off, nothing of them exists, and whatever a desk that had them on kept is forgotten.
  const notices = config.notices ? createNotices({ db: store.db, sealer: enclave.sealer, provider: mailProvider, mail: mail.senders, perDay: config.notices.perDay, publicUrl: config.publicUrl, tasks: store.tasks, payments: (taskId) => till.forTask(taskId), log: (message, level = "info") => log[level](message) }) : null;
  if (!notices) {
    const forgotten = forgetNotices(store.db);
    if (forgotten) log.info("notices: email updates are off; forgot the requests a desk with them on kept", { requests: forgotten });
  }
  const desk = createDesk({ config, pilot, chains, store, pool, books, policy, provider: deskAccount.address, till, limits, holdings, usage, catalog, screen, log, trading: config.trading.on ? trading : null, unstaged: (quoteId) => staged.unstaged(quoteId), notices: notices?.enabled ? notices : null, inputsUnsent: (quoteId, route) => files?.unsent(quoteId, route) ?? null, runner, needsFunds: () => void alerts.recheck().catch((error: Error) => log.warn("alerts: funding recheck failed", { error })), run: { maxSeconds, margin }, pause, invited, skillsPrompt: (terms) => seatSkills.preview(terms), jobSkill: seatSkills.jobSkill, modelKeys: clientKeys, listed: (wallet) => invites.invited(wallet), bondPool, quick: quickReads(chains) });
  const parts: Parts = { ...early, desk };

  const extra = options.hooks?.(parts);
  const hooks: Required<TaskHooks> = {
    evidenceFor: extra?.evidenceFor ?? desk.hooks.evidenceFor,
    async delivered(task) {
      await desk.hooks.delivered(task);
      await extra?.delivered?.(task);
    },
    async failed(task, reason) {
      await desk.hooks.failed(task, reason);
      await extra?.failed?.(task, reason);
    },
  };
  /** A seat message's run as it starts, through its one gate (src/seats.ts). */
  const seatGate: SeatGate = (task, started) => forWorker(seats ? seats.gate(task, started) : { spend: () => 0n, stop: () => null, release: () => {} });
  const rooms = shell.on ? workrooms(options.launcher!, { log: (message, level = "info") => log[level](message) }) : null;
  const worker = createWorker({ workrooms: rooms, shell, files, config, chains, store, pool, books, policy, enclave, driver: options.driver ?? claudeDriver(config, modelKeys?.client(4)), skills: withTrading(withMail(options.skills?.(parts) ?? seatSkills.source(), mail), trading), skillsGone: (terms) => seatSkills.gone(terms), jobSkill: seatSkills.jobSkill, products: options.products ?? (() => catalog.products()), hooks, log: (message, level = "info") => log[level](message), vault, cards, seatGate, gas, settings: running, net: options.net ?? (() => guard({ env })), ...(options.payer ? { payer: options.payer } : {}), checkReports: work !== "scripted", reader: work === "scripted" ? null : (options.reader ?? claudeMessages(config, modelKeys?.client(2))), modelKeys, clientKeys: clientKeys.keys, keyed, keyCheck: clientKeys.check, bondPool });
  const seatNotes = (agentId: string) => notebook(config.dataDir, `seat-${agentId}`, enclave.sealer);
  seats = createSeats({ config, store, vault, reads: chains.reads, holdings, usage, mail, notebook: seatNotes, trading: config.trading.on ? trading : null, modelKeys: clientKeys, limits, log });
  const memory = openMemory(store.db, enclave.sealer, { settings: memorySettings(env) });
  const runs = openRuns(store.db, enclave.sealer, { publicUrl: config.publicUrl });
  wipers.push(
    ...deskWipers({ store, dataDir: config.dataDir, skills: seatSkills, vault, runs, notebook: seatNotes, mail, modelKeys: clientKeys.keys }),
    seats.wiper,
    {
      name: "memory",
      wipe: ({ holding }) => void worker.forget({ agentId: holding.agent_id, client: holding.client }),
      left: ({ holding }) => {
        const n = memory.entries({ agentId: holding.agent_id, client: holding.client }).length;
        return n ? [`${n} remembered exchanges`] : [];
      },
    },
    ...(options.wipers?.(parts) ?? []),
  );
  const facilitator = facilitatorFor(config, chains, deskAccount);
  const lifecycle: Lifecycle = { draining: false, inflight: 0 };
  /** Checks other modules add, such as the indexer's lag. */
  const probes = new Map<string, Probe>();
  // With the bond pool on, the pool funds what it covers itself, and the Safe is asked only for the rest.
  const funding = async () => {
    const list = await fundingNeeds({ config, chains, pool, desk: deskAccount.address, store, books, usage, extra: cards ? await cards.funding() : [], bonded: bondPool !== null, boardWork, boardAgents: board?.assigned?.() });
    return bondPool ? bondPool.uncovered(list) : list;
  };
  /** Every wallet the desk runs that a funding batch may pay: the desk, its agents, wallets waiting to register, the card wallet, the bond pool. */
  const wallets = (): Address[] => [deskAccount.address, ...store.agents.list().filter((a) => a.status !== "retired").map((a) => getAddress(a.wallet)), ...pool.waiting().map((w) => w.wallet), ...(cards ? [cards.wallet] : []), ...(bondPool ? [bondPool.address] : [])];
  const backups = backupSchedule({ dataDir: config.dataDir, dir: config.backups.dir, every: config.backups.every, sealer: enclave.sealer, log });
  spent = (wallet) => {
    if (store.agents.byWallet(wallet)?.kind === "seat") void alerts.recheck().catch((error: Error) => log.warn("alerts: funding recheck failed", { error }));
  };
  /**
   * The test machine away while runner hires are live and none of them is at its workroom yet: the launcher says so
   * itself once one waits for a runner.
   */
  let awaySince: number | null = null;
  const runnerAway = () => {
    if (!runner || runner.live()) {
      awaySince = null;
      return [];
    }
    const waiting = store.tasks.inState(...LIVE).filter((t) => !t.parent && termsOfRow(store.quotes.get(t.quote_id)!).runner).length;
    if (!waiting || rooms?.alerts().some((a) => a.kind === "runner_offline")) return [];
    awaySince ??= Math.floor(Date.now() / 1000);
    return [{ kind: "runner_offline" as const, key: "runner", detail: `No runner has checked in, and ${plural(waiting, "runner hire")} ${waiting === 1 ? "is" : "are"} live. A workroom waits up to SA_RUNNER_WAIT_SECONDS for a check-in, then its work fails and is refunded. Run shipped-runner doctor on the runner's machine.`, since: awaySince }];
  };
  const alerts = attention({ config, store, till, mail, pool, funding, indexer: () => probes.get("indexer")?.() ?? Promise.resolve({ ok: true, detail: "No indexer." }), backups, jobs: () => worker.jobAlerts(), workrooms: () => [...(rooms?.alerts() ?? []), ...runnerAway()], board: () => boardAuto?.alerts() ?? [], trading: () => trading.alerts(), paused: () => pause.state(), model: () => modelKeys?.alerts() ?? [], bondPool: () => bondPool?.alerts() ?? [], ...(pinned.on() ? { holdings: () => pinned.alerts() } : {}), log });

  const chain = chainProbes(chains.reads, config.engagementRegistry);
  async function ready(): Promise<Readiness> {
    const checks: Readiness["checks"] = settingChecks(config);
    const run = async (name: string, probe: Probe) => {
      checks[name] = await probe().catch(() => ({ ok: false, detail: "The check could not run." }));
    };
    await Promise.all([
      run("rpc", chain.rpc),
      run("registry", chain.registry),
      run("agent", async () => {
        const agent = dedicated ? pool.pick("pool")?.row
          : store.agents.list().find((a) => a.kind === "pool" && a.status !== "retired" && a.evidence);
        return agent ? { ok: true, detail: `pool agent ${agent.agent_id}` } : { ok: false, detail: "No pool agent is registered and attested yet." };
      }),
      run("model", async () => (work === "scripted" ? { ok: true, detail: SCRIPTED } : config.model.apiKey ? { ok: true, detail: config.model.name } : { ok: false, detail: "SA_ANTHROPIC_API_KEY is not set: the desk cannot review briefs or run agents, so it takes no work." })),
      run("payments", async () => (facilitator ? { ok: true, detail: `x402 into the till ${tillAccount.address}` } : { ok: true, detail: "x402 is off: no revenue wallet is set." })),
      // A paused desk still serves the work it took, so the pause is said here without failing readiness.
      run("work", async () => ({ ok: true, detail: pause.state() ? "Paused: no new quote, accept or paid hire is taken; work already accepted goes on." : "Taking new work." })),
      ...[...probes].map(([name, probe]) => run(name, probe)),
    ]);
    checks.attention = attentionOf(alerts.list(), desk.capacity().agents > 0);
    return { ok: Object.values(checks).every((c) => c.ok), checks };
  }

  function gauges(): Gauge[] {
    const totals = till.totals();
    const agents = new Map<string, number>();
    for (const a of store.agents.list()) agents.set(`${a.kind}:${a.status}`, (agents.get(`${a.kind}:${a.status}`) ?? 0) + 1);
    return [
      { name: "tasks", help: "Tasks by product and state.", samples: store.tasks.counts().map((r) => ({ labels: { product: r.product, state: r.state }, value: r.n })) },
      ...(config.hire?.subagents ? [{ name: "parts", help: "Parts of hires worked by subagents, at work and waiting to start.", samples: Object.entries(partsNow(store.db)).map(([state, value]) => ({ labels: { state }, value })) }] : []),
      { name: "quotes_open", help: "Quotes open now.", samples: [{ value: store.quotes.openTotal() }] },
      { name: "till_payments", help: "Till payments by state.", samples: totals.map((t) => ({ labels: { state: t.state }, value: t.n })) },
      { name: "till_usdg_units", help: "USDG base units of till payments by state.", samples: totals.map((t) => ({ labels: { state: t.state }, value: Number(t.amount) })) },
      { name: "agents", help: "Agents by kind and status.", samples: [...agents].map(([key, n]) => ({ labels: { kind: key.split(":")[0]!, status: key.split(":")[1]! }, value: n })) },
      { name: "seats", help: "Seat holdings by state.", samples: (["active", "grace", "releasing"] as const).map((state) => ({ labels: { state }, value: store.seats.inState(state).length })) },
      { name: "seat_releases_stuck", help: "Seats whose release failed three times or more: a person has to look.", samples: [{ value: store.seats.inState("releasing").filter((h) => h.wipe_attempts >= 3).length }] },
      { name: "draining", help: "1 while the desk shuts down.", samples: [{ value: lifecycle.draining ? 1 : 0 }] },
      { name: "paused", help: "1 while an operator has paused the desk: it takes no new quote, accept or paid hire.", samples: [{ value: pause.state() ? 1 : 0 }] },
      { name: "paused_since", help: "Unix seconds the pause in force began at; 0 when the desk is not paused.", samples: [{ value: pause.state()?.since ?? 0 }] },
      { name: "resident_memory_bytes", help: "Memory the process holds.", samples: [{ value: process.memoryUsage.rss() }] },
      { name: "uptime_seconds", help: "Seconds since the process started.", samples: [{ value: Math.round(process.uptime()) }] },
    ];
  }

  // A development harness sets this when the chain under the desk fails it, so a client following a hire hears why.
  const chainState = { notice: null as string | null };
  const refreshJobFunds = async () => {
    if (pause.state() || (config.inviteOnly && !invites.count())) return;
    await desk.refreshJobFunds();
  };
  const booted = { ...parts, worker, seats, trading, lifecycle, probes, alerts, backups, work, chainState, takesFiles: files !== null, refreshJobFunds, boardAuto, bondPool, funding, modelKeys, notices };
  const views = options.views(booted);
  // The report the home page shows is checked as a reader checks it, through this desk's own API in process.
  // A quote from the previous release must not become payable again after a validated assignment ends.
  if (dedicated) store.quotes.expireFor(dedicated.agentId);
  const featured = openFeatured({ db: store.db, store, terms: (task) => desk.termsOf(task), publicUrl: config.publicUrl, registry: chains.registry, log, check: readerCheck({ fetch: (input, init) => Promise.resolve(app.fetch(new Request(input, init))), publicUrl: config.publicUrl, chainId: config.chainId, rpc: chains.urls, registry: config.engagementRegistry, pccsUrl: config.pccsUrl, baseRpc: (config.env ?? process.env).SHIPPED_AGENTS_BASE_RPC }) });
  const verifyBackup = backupCheck(auth, enclave, { dataDir: config.dataDir, desk: deskAccount.address, till: till.address, cards: cards?.wallet, db: store.db }, log);
  const manual = board && !boardAuto ? { config, enclave, pool, store, books, pause, resumed: () => !renewal || renewal.resumed() } : undefined;
  const app = createApi({
    trading: config.trading.on ? trading : null,
    files,
    runnerRoutes: options.launcher?.routes ?? null,
    runner: runner && runnerSet ? { ...runner.offers, steps: runnerSet.steps, live: runner.live } : null,
    modelKeys: clientKeys,
    config,
    chains,
    store,
    desk,
    till,
    views,
    seats,
    holdings,
    usage,
    catalog,
    vault,
    seatSkills,
    staged,
    mail,
    notices,
    facilitator,
    advise: screening.advise,
    limits,
    auth,
    ops: {
      board, boardAuto, pool, books, funding, wallets, gas, bondPool, renewal, verifyBackup: renewal ? renewal.verify(verifyBackup) : verifyBackup, mail, alerts, pause, invites, modelKeys, pinned,
      otc: manual && openOtc(manual, chains),
      stock: manual && openStock(manual, chains),
      buyer: manual && openBuyer({ ...manual, ownWallets: () => [...reserved(), ...wallets()] }, chains),
      backup: () => archive({ dataDir: config.dataDir, sealer: enclave.sealer, log, exclude: config.backups.dir }),
    },
    ready,
    evidence: (taskId, n) => worker.evidenceDocument(taskId, n),
    gauges,
    metrics,
    lifecycle,
    log,
    work,
    chainNotice: () => chainState.notice,
    featured,
  });
  if (featured.state()) void featured.refresh();
  return { ...booted, views, app, ready, log, cards };
}

export type Booted = Awaited<ReturnType<typeof boot>>;

/**
 * The background loops: the desk reconciles with the chain and opens paid engagements, the pool keeps agents ready,
 * the till moves money it was told to move, and the worker runs tasks on its own scheduler. A till movement can wait
 * minutes for its receipt, so the till has a loop of its own and the others never wait on it. The first passes run at
 * once, so a restart reconciles before it waits; one part failing does not stop the others. `stop` resolves once the
 * passes in flight and every worker step in flight have finished.
 */
export function loops(booted: { refreshJobFunds?: () => Promise<void>; boardAuto?: Pick<BoardAuto, "tick">; bondPool?: Pick<BondPool, "pass" | "refresh"> | null; desk: Pick<Desk, "tick"> & Partial<Pick<Desk, "idle">>; worker: Pick<Worker, "start" | "stop">; pool: Pick<AgentPool, "keep">; till?: Pick<Till, "push">; holdings?: Pick<Holdings, "tick">; seats?: Pick<Seats, "fire">; modelKeys?: Pick<DeskKeys, "tick"> | null; notices?: Pick<Notices, "tick"> | null; work?: Work; staged?: Pick<StagedSkills, "sweep">; alerts?: Pick<Attention, "loop" | "pass">; gas?: Pick<GasBook, "reconcile">; chains?: Chains; trading?: Pick<Trading, "tick">; log: Logger; metrics: Pick<Metrics, "count"> }, { every = 15_000 } = {}) {
  let stopped = false;
  const { till, alerts, refreshJobFunds } = booted;
  /** A loop whose parts run one after another; a pass starts only once the one before has finished. */
  const loop = (parts: [string, () => Promise<unknown>][]) => {
    let current: Promise<void> | null = null;
    return (): Promise<void> => {
      if (current) return current;
      if (stopped) return Promise.resolve();
      current = (async () => {
        for (const [name, step] of parts) {
          if (stopped) return;
          try {
            await step();
            alerts?.loop(name);
          } catch (error) {
            booted.log.error(`${name} loop failed`, { error });
            booted.metrics.count("loop_errors_total", "Background loop passes that failed.", { loop: name });
            alerts?.loop(name, error);
          }
        }
      })().finally(() => {
        current = null;
      });
      return current;
    };
  };
  const passes = [
    loop([
      ["desk", () => booted.desk.tick()],
      ["seats", async () => {
        booted.seats?.fire();
        await booted.holdings?.tick();
        booted.staged?.sweep();
      }],
      ...(booted.gas && booted.chains ? [["gas", () => booted.gas!.reconcile(booted.chains!)] as [string, () => Promise<unknown>]] : []),
    ]),
    // Registering or attesting a hundred agents takes minutes, and paid hires open in the desk's loop meanwhile.
    loop([["pool", () => booted.pool.keep()]]),
    ...(refreshJobFunds ? [loop([["job-funds", refreshJobFunds]])] : []),
    ...(booted.boardAuto ? [loop([["board-auto", () => booted.boardAuto!.tick()]])] : []),
    // The pool's sends wait for their receipts, so it has a loop of its own, as the till does, and the balances quotes
    // count on are read by another, which nothing it sends holds up.
    ...(booted.bondPool ? [loop([["bond-pool-read", () => booted.bondPool!.refresh()]]), loop([["bond-pool", () => booted.bondPool!.pass()]])] : []),
    ...(till ? [loop([["till", () => till.push()]])] : []),
    ...(booted.trading ? [loop([["trading", () => booted.trading!.tick()]])] : []),
    ...(booted.modelKeys && booted.work !== "scripted" ? [loop([["model-keys", () => booted.modelKeys!.tick()]])] : []),
    ...(booted.notices ? [loop([["notices", () => booted.notices!.tick()]])] : []),
    ...(alerts ? [loop([["alerts", () => alerts.pass()]])] : []),
  ];
  const tick = () => Promise.all(passes.map((pass) => pass())).then(() => {});
  const timer = setInterval(() => void tick(), every);
  void tick();
  booted.worker.start();
  return {
    tick,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await Promise.all([tick(), booted.worker.stop(), booted.desk.idle?.()]);
    },
  };
}

/**
 * Serves the API, runs the loops and the backup schedule until SIGTERM or SIGINT, then shuts down in order: stop taking
 * requests, let the requests and the loop pass in flight finish (up to SA_SHUTDOWN_GRACE seconds), close sqlite, exit.
 */
export function run(booted: Booted, { background = [] as { stop: () => unknown }[] } = {}) {
  const { config, log, lifecycle } = booted;
  background = [...background, booted.backups.start()];
  const server: ServerType = createAdaptorServer({ fetch: booted.app.fetch });
  // Node cuts the receipt of every request at five minutes. A desk that takes workroom files raises that, for every
  // request, to the largest file's own time (a minute and a second a MiB) and 30 seconds more; the upload route holds
  // each file to its own time. Any other request's body is small, but a slow sender can take that long to send it.
  if (booted.takesFiles) (server as HttpServer).requestTimeout = Math.max((server as HttpServer).requestTimeout, (uploadSeconds(INPUT_BYTES_MAX) + 30) * 1000);
  if (config.proxyProtocol) acceptProxied(server, proxyList(config.trustedProxies));
  server.listen(config.port, config.host);
  const running = loops(booted);
  let closing: Promise<void> | null = null;

  const shutdown = (signal: string) =>
    (closing ??= (async () => {
      log.info("shutting down", { signal, inflight: lifecycle.inflight });
      lifecycle.draining = true;
      server.close();
      (server as { closeIdleConnections?: () => void }).closeIdleConnections?.();
      for (const job of background) job.stop();
      const deadline = Date.now() + config.shutdownGrace * 1000;
      const waited = await Promise.race([running.stop().then(() => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), config.shutdownGrace * 1000).unref())]);
      while (lifecycle.inflight > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
      booted.bondPool?.close();
      booted.store.close();
      log.info("stopped", { loopFinished: waited, inflight: lifecycle.inflight });
    })());

  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => void shutdown(signal).finally(() => process.exit(0)));
  return { server, loops: running, shutdown };
}
