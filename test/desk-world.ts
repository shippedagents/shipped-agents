import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestClient, createWalletClient, custom, encodeFunctionData, http, type Address, type Hash, type Hex, type LocalAccount, type PrivateKeyAccount, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { toClientEvmSigner } from "@x402/evm";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { gasBook } from "../src/accounts.ts";
import { operatorAuth, signedTyped, signOperator, verifier } from "../src/access.ts";
import type { Agent } from "../src/agents.ts";
import { inviteGate, openInvites } from "../src/invites.ts";
import { openFeatured, readerCheck, type ReportCheck } from "../src/featured.ts";
import { openPause } from "../src/pause.ts";
import { attention } from "../src/alerts.ts";
import { createApi, type Views } from "../src/api.ts";
import { archive } from "../src/backup.ts";
import { openCatalog } from "../src/catalog.ts";
import { createMail, emailSettings, type MailProvider } from "../src/email.ts";
import { createNotices } from "../src/notices.ts";
import { chainOf, USDG, USDG_DOMAIN, type Chains } from "../src/chain.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { createDesk, type DeskDeps, type Pool, type RunnerDesk, type Screening } from "../src/desk.ts";
import type { Advise } from "../src/briefs.ts";
import { createScreen } from "../src/screen.ts";
import { stagedSkills } from "../src/skills/staged.ts";
import { workroomFiles } from "../src/workroom/files.ts";
import { testSecrets } from "../src/runner/secrets.ts";
import { shellSettings, type LauncherRoutes } from "../src/workroom/launcher.ts";
import { openEnclave } from "../src/enclave.ts";
import { keystore } from "../src/keystore.ts";
import { books as openBooks } from "../src/ledger.ts";
import { deskWipers, openHoldings, type Wiper } from "../src/lifecycle.ts";
import { limiter } from "../src/limits.ts";
import { logger } from "../src/log.ts";
import { metrics } from "../src/metrics.ts";
import { formOnlyCheck, modelKeys as openModelKeys, type KeyCheck } from "../src/modelkeys.ts";
import { notebook } from "../src/notes.ts";
import { deskPolicy } from "../src/policy.ts";
import { engagementTypedData } from "../src/registry.ts";
import { openRuns, openUsage } from "../src/runs.ts";
import { createSeats } from "../src/seats.ts";
import { vault as openVault } from "../src/secrets.ts";
import { createTill, tokenAbi, type Submit } from "../src/settlement.ts";
import { seatSkills as openSeatSkills } from "../src/skills/seat.ts";
import { openStore, type AgentKind } from "../src/store.ts";
import { seatUsage } from "../src/usage.ts";
import { localFacilitator } from "../src/x402.ts";
import type { FacilitatorClient } from "@x402/core/server";
import { openTrading, venuesFor } from "../src/trading/seat.ts";
import type { Network } from "../src/trading/mandate.ts";
import type { Venue } from "../src/trading/venue.ts";
import { world } from "./anvil.ts";
import { usdg3009Abi, usdg3009Runtime } from "./fixtures/usdg3009.ts";


export const stubViews: Views = {
  agentPage: async () => null,
  agentData: async () => null,
  agentsIndex: async () => "",
  registration: () => null,
  domainRegistration: () => ({}),
  agentCard: () => ({}),
  llmsTxt: () => "",
  skillMd: () => "",
};

export type Jobs = Record<string, (...args: never[]) => Promise<unknown>>;

/**
 * A desk on a plain anvil: the real Engagement Registry, a USDG stand-in with EIP-3009 at USDG's own address, the real
 * till, x402 middleware and local facilitator. Only the agent pool is stood in for, with registered agents and plain
 * keys, and an agent's Shipped jobs client is whatever a test gives it.
 */
export async function deskWorld({ runner, env = {}, submit: wrap, wipers: extraWipers = [], mailProvider = null, screen, advise, needsFunds, councilMember, featuredCheck, venue, facilitator = (inner) => inner, keyCheck = formOnlyCheck, bondPool = null, quick }: { runner?: { offers?: Partial<RunnerDesk["offers"]>; live?: () => boolean; proof?: RunnerDesk["proof"]; routes?: LauncherRoutes }; facilitator?: (inner: FacilitatorClient) => FacilitatorClient; env?: Record<string, string>; submit?: (inner: Submit) => Submit; wipers?: Wiper[]; mailProvider?: MailProvider | null; screen?: Screening; advise?: Advise; needsFunds?: () => void; councilMember?: (address: Address) => Promise<boolean>; featuredCheck?: ReportCheck; venue?: (network: Network) => Venue; keyCheck?: KeyCheck; bondPool?: DeskDeps["bondPool"]; quick?: (reads: PublicClient) => PublicClient } = {}) {
  const w = await world();
  const chain = chainOf(31337, [w.url]);
  const transport = http(w.url);
  const testClient = createTestClient({ mode: "anvil", chain, transport });
  await testClient.setCode({ address: USDG, bytecode: usdg3009Runtime });
  const chains: Chains = { chain, urls: [w.url], reads: w.reads, writer: (account) => createWalletClient({ account, chain, transport, pollingInterval: 20 }) };
  const desk = w.accounts.desk;
  const deskWrites = chains.writer(desk);
  /**
   * While `payer` is set, the chain does not answer the facilitator's read of a payer's code, its first read in the x402
   * check, as an RPC that has gone away would not.
   */
  const chainDown = { payer: false };
  const rpc = http(w.url)({ chain, retryCount: 0 });
  const facilitatorChains: Chains = {
    ...chains,
    writer: (account) =>
      createWalletClient({
        account,
        chain,
        pollingInterval: 20,
        transport: custom({
          request: async ({ method, params }) => {
            if (method === "eth_getCode" && chainDown.payer) throw new Error("HTTP request failed: the RPC did not answer.");
            return rpc.request({ method, params });
          },
        }),
      }),
  };

  const mint = async (to: Address, units: bigint) => {
    const hash = await deskWrites.writeContract({ account: desk, chain, address: USDG, abi: usdg3009Abi, functionName: "mint", args: [to, units] });
    await w.reads.waitForTransactionReceipt({ hash });
  };
  const balance = (address: Address) => w.reads.readContract({ address: USDG, abi: tokenAbi, functionName: "balanceOf", args: [address] });
  const used = (authorizer: Address, nonce: Hex) => w.reads.readContract({ address: USDG, abi: tokenAbi, functionName: "authorizationState", args: [authorizer, nonce] });
  const later = async (seconds: number) => {
    await testClient.increaseTime({ seconds });
    await testClient.mine({ blocks: 1 });
  };
  const real = Date.now.bind(Date);
  let offset = 0;
  /** Moves the desk's clock and the chain's together, so a month can pass in a test. */
  const travel = async (seconds: number) => {
    offset += seconds * 1000;
    Date.now = () => real() + offset;
    await later(seconds);
  };

  const dataDir = mkdtempSync(join(tmpdir(), "sa-desk-"));
  const revenue = privateKeyToAccount(generatePrivateKey()).address;
  const operatorKey = generatePrivateKey();
  const operator = privateKeyToAccount(operatorKey);
  const config = loadConfig({
    ...DEV_PRICES,
    SA_DATA_DIR: dataDir,
    SA_DEV: "1",
    SA_CHAIN_ID: "31337",
    SA_RPC_URL: w.url,
    SA_ENGAGEMENT_REGISTRY: w.registry,
    SA_REVENUE_WALLET: revenue,
    SA_PUBLIC_URL: "http://desk.test",
    SA_PRICE_RUN: "2",
    SA_PRICE_SEAT: "3",
    SA_OPERATORS: operator.address,
    SA_CAPS: JSON.stringify([{ chainId: 31337, asset: USDG, symbol: "USDG", decimals: 6, perPayment: "5000000", perJob: "20000000", perDay: "50000000" }]),
    // USDG counts as dollars here as it does on Robinhood Chain, where the chain registry says so: seat allowances and
    // the dollar total are measured in dollars, and a payment in an asset that does not count passes them unmeasured.
    SA_DOLLAR_ASSETS: `31337:${USDG}`,
    // The council reads step one with its members' keys here, so tests can name it; a desk turns this on only once it does.
    SA_COUNCIL_READS_STEP_ONE: "1",
    ...env,
  });
  const store = openStore(dataDir);
  const enclave = await openEnclave({ dataDir, dev: true });
  const keys = keystore(dataDir, enclave.sealer);
  const tillAccount = keys.loadOrCreate("till");
  const lines: string[] = [];
  const log = logger({ write: (line) => lines.push(line) });
  const limits = limiter(store.db);
  const baseSubmit: Submit = async (request) => {
    const { request: prepared } = await w.reads.simulateContract({ ...request, account: desk } as never);
    return deskWrites.writeContract(prepared as never);
  };
  const submit = wrap ? wrap(baseSubmit) : baseSubmit;
  const makeTill = (reads = w.reads) => createTill({ db: store.db, tx: store.tx, reads, chainId: 31337, asset: USDG, domain: USDG_DOMAIN, till: tillAccount, submit, revenue, log, receiptTimeout: 10_000 });
  const till = makeTill();

  const accounts = new Map<string, PrivateKeyAccount>();
  const jobs = new Map<string, Jobs>();
  const addAgent = async (kind: AgentKind, by: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey())) => {
    await testClient.setBalance({ address: by.address, value: 10n ** 18n });
    const id = (await w.addAgent(by)).toString();
    store.agents.add({ agent_id: id, wallet: by.address, key_name: `agent-${id}`, kind, status: "idle" });
    // Registered as the pool finishes an agent: the desk named as provider, the evidence recorded.
    store.agents.setEvidence(id, await w.attest(BigInt(id), by.address, `${config.publicUrl}/agents/${id}/evidence.json`));
    accounts.set(id, by);
    return id;
  };
  const agentOf = (id: string): Agent | null => {
    const row = store.agents.get(id);
    return row ? ({ id: BigInt(row.agent_id), row, account: accounts.get(id)!, shipped: { jobs: jobs.get(id) ?? {} } } as unknown as Agent) : null;
  };
  const rotating = new Set<string>();
  const unverified = new Set<string>();
  const ready: Pool["ready"] = (row) => row.evidence !== null && !rotating.has(row.agent_id) && !unverified.has(row.agent_id);
  const pool: Pool = {
    registry: w.registry,
    reader: w.reader,
    deskWrites: w.deskWrites,
    get: (id) => agentOf(id.toString()),
    pick: (kind) => {
      const row = store.agents.list().find((r) => r.kind === kind && r.status !== "retired" && ready(r));
      return row ? agentOf(row.agent_id) : null;
    },
    ready,
    attest: async () => `0x${"ab".repeat(32)}` as Hash,
  };
  const books = openBooks(join(dataDir, "ledgers"), { bondReturned: gasBook(store.db).bondReturned });
  const policy = deskPolicy(config, chains.registry);
  const catalog = openCatalog({ db: store.db, dataDir, reserved: () => [desk.address, tillAccount.address, USDG], verify: verifier(w.reads), verifyTyped: ({ address, typed, signature }) => signedTyped(w.reads, address, typed, signature), desk: config.publicUrl, chainId: config.chainId, blocked: () => policy.blocked });
  const vault = openVault(dataDir, enclave.sealer);
  // Clients' own model keys, as the desk keeps them; the check stands in for Anthropic's, so nothing is sent.
  const modelKeys = { keys: openModelKeys(dataDir, enclave.sealer), check: keyCheck };
  const seatSkills = openSeatSkills({ db: store.db, dataDir, catalog, vault, sealer: enclave.sealer, policy });
  const staged = stagedSkills({ db: store.db, dataDir, sealer: enclave.sealer, store, skills: seatSkills });
  const runUsage = openUsage(store.db);
  const usage = seatUsage({ store, books, runs: runUsage, till, settings: config.seats, log });
  const wipers: Wiper[] = [];
  const holdings = openHoldings({ store, till, usage, settings: config.seats, reads: w.reads, reader: w.reader, endEngagement: (id) => w.deskWrites.endEngagement(id), skills: { ...seatSkills, loadStaged: staged.load }, modelKeys: modelKeys.keys, wipers, log });
  const pause = openPause(store.db);
  const invites = openInvites(store.db);
  const invited = inviteGate({ on: config.inviteOnly === true, invites, requestAccessUrl: config.requestAccessUrl });
  // A desk that offers workrooms keeps their files in a folder of their own, outside the data folder.
  const shell = shellSettings(config.env);
  const shellDir = shell.on ? (shell.dir ?? mkdtempSync(join(tmpdir(), "sa-shell-"))) : null;
  const files = shellDir ? workroomFiles({ settings: { ...shell, dir: shellDir }, sealer: enclave.sealer, store, secrets: runner ? testSecrets({ db: store.db, sealer: enclave.sealer, store }) : null }) : null;
  // A desk whose workrooms run on the test machine, as boot wires it, with the machine's state and the proof check the test's.
  const runnerDesk: RunnerDesk | null =
    runner && files?.secrets
      ? { offers: { browser: true, network: true, secrets: true, waitSeconds: 600, perClientDay: 3, perDay: 20, ...runner.offers }, live: runner.live ?? (() => true), proof: runner.proof ?? (async () => null), unsent: (quoteId, route) => files.secrets!.unsent(quoteId, route) }
      : null;
  // Trading as server.ts wires it, on a venue the test hands in: never Hyperliquid's own API.
  const trading = config.trading.on && venue ? openTrading({ settings: config.trading, store, keys, venues: venuesFor(config.trading, venue) }) : null;
  if (trading) wipers.push(trading.wiper);
  const woken: Parameters<typeof seats.wake>[] = [];
  const mail = createMail({
    db: store.db,
    sealer: enclave.sealer,
    provider: mailProvider,
    settings: emailSettings({ SA_EMAIL_DOMAIN: config.email.domain ?? "", SA_PUBLIC_URL: config.publicUrl, ...(env.SA_EMAIL_DOMAIN_PER_DAY ? { SA_EMAIL_DOMAIN_PER_DAY: env.SA_EMAIL_DOMAIN_PER_DAY } : {}) }),
    holder: (agentId) => {
      const h = store.seats.live(agentId);
      return h && (h.state === "active" || h.state === "grace") ? h.client : null;
    },
    onMail: (holding, wake) => {
      woken.push([holding, wake]);
      seats.wake(holding, wake);
    },
  });
  const notices = config.notices && createNotices({ db: store.db, sealer: enclave.sealer, provider: mailProvider, mail: mail.senders, perDay: config.notices.perDay, publicUrl: config.publicUrl, tasks: store.tasks, payments: (taskId) => till.forTask(taskId), now: () => Math.floor(Date.now() / 1000) });
  const deskApi = createDesk({ config, chains, store, pool, books, policy, provider: desk.address, till, limits, holdings, usage, catalog, screen, log, needsFunds, unstaged: (quoteId) => staged.unstaged(quoteId), inputsUnsent: (quoteId, route) => files?.unsent(quoteId, route) ?? null, runner: runnerDesk, pause, invited, trading, skillsPrompt: (terms) => seatSkills.preview(terms), jobSkill: seatSkills.jobSkill, modelKeys, bondPool, ...(quick ? { quick: quick(chains.reads) } : {}), listed: (wallet) => invites.invited(wallet), notices: notices && notices.enabled ? notices : null });
  const auth = operatorAuth({ db: store.db, reads: w.reads, operators: config.operators, desk: config.publicUrl });
  const notes = (agentId: string) => notebook(dataDir, `seat-${agentId}`, enclave.sealer);
  const seats = createSeats({ config, store, vault, reads: w.reads, holdings, usage, mail, notebook: notes, trading, modelKeys, limits, pause, log });
  const runs = openRuns(store.db, enclave.sealer, { publicUrl: config.publicUrl });
  wipers.push(...deskWipers({ store, dataDir, skills: seatSkills, vault, runs, notebook: notes, mail, modelKeys: modelKeys.keys }), seats.wiper, ...extraWipers);
  const lifecycle = { draining: false, inflight: 0 };
  const interim = new Map<string, string>();
  const alerts = attention({ config, store, till, mail, pool: { failing: () => [], rotations: () => [] }, funding: async () => [], paused: () => pause.state(), log });
  const registry = metrics();
  // The featured report is checked as a reader checks it, through this app in process, unless a test stands in for that.
  const featured = openFeatured({ db: store.db, store, terms: (task) => deskApi.termsOf(task), publicUrl: config.publicUrl, registry: chains.registry, log, check: featuredCheck ?? readerCheck({ fetch: (input, init) => fetcher()(input, init), publicUrl: config.publicUrl, chainId: 31337, rpc: w.url, registry: w.registry }) });
  const app = createApi({
    files,
    runner: runnerDesk ? { ...runnerDesk.offers, steps: 300, live: runnerDesk.live } : null,
    runnerRoutes: runner?.routes ?? null,
    modelKeys,
    config,
    chains,
    store,
    desk: deskApi,
    till,
    views: stubViews,
    seats,
    holdings,
    usage,
    catalog,
    vault,
    seatSkills,
    staged,
    mail,
    notices,
    facilitator: facilitator(localFacilitator(facilitatorChains, desk)),
    // With no model key, the advice on a draft comes from the fixed rules alone, as on a desk that has none.
    advise: advise ?? createScreen({ verifyForecast: null, db: store.db, api: null, policy }).advise,
    limits,
    auth,
    ops: { pool: { ...pool, all: () => store.agents.list().map((r) => agentOf(r.agent_id)!), waiting: () => [] }, books, funding: async () => [], backup: () => archive({ dataDir, sealer: enclave.sealer, log }), mail, alerts, pause, invites },
    ready: async () => ({ ok: true, checks: {} }),
    evidence: (taskId, n) => interim.get(`${taskId}:${n}`) ?? null,
    gauges: () => [{ name: "tasks", help: "Tasks.", samples: store.tasks.counts().map((r) => ({ labels: { product: r.product, state: r.state }, value: r.n })) }],
    metrics: registry,
    lifecycle,
    log,
    ...(councilMember ? { councilMember } : {}),
    featured,
    trading,
  });

  const env0 = (ip: string) => ({ incoming: { socket: { remoteAddress: ip } } });
  const request = (path: string, init: RequestInit = {}, ip = "203.0.113.7") => app.fetch(new Request(`http://desk.test${path}`, init), env0(ip));
  const post = (path: string, body: unknown, headers: Record<string, string> = {}, ip?: string) => request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }, ip);
  /** A fetch that reaches the app in process, as if over the network from `ip`. */
  const fetcher = (ip = "203.0.113.7", seen: Request[] = []): typeof fetch =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      seen.push(req.clone());
      return app.fetch(req, env0(ip));
    }) as typeof fetch;

  const client = async (usdgUnits = 0n) => {
    const account = privateKeyToAccount(generatePrivateKey());
    if (usdgUnits > 0n) await mint(account.address, usdgUnits);
    return account;
  };

  /** Signs a quote's typed data as served, with bigints restored. */
  const sign = (account: LocalAccount, quote: { typedData: { message: Record<string, string> } }) => {
    const m = quote.typedData.message;
    return account.signTypedData!(engagementTypedData(31337, w.registry, { agentId: BigInt(m.agentId!), client: m.client as Address, provider: m.provider as Address, start: BigInt(m.start!), end: BigInt(m.end!), termsHash: m.termsHash as Hash, nonce: BigInt(m.nonce!), deadline: BigInt(m.deadline!) }));
  };

  /** An x402 buyer for `account`, capped at a few USDG, whose requests reach the app in process. */
  const payer = (account: PrivateKeyAccount, ip?: string, seen: Request[] = []) => {
    const buyer = new x402Client();
    registerExactEvmScheme(buyer, { signer: toClientEvmSigner(account as never, w.reads as never), networks: ["eip155:31337"] });
    buyer.setSpendControls({ maxAmountPerPayment: "$5", allowedAssets: [{ network: "eip155:31337", asset: USDG }] } as never);
    return wrapFetchWithPayment(fetcher(ip, seen), buyer);
  };

  const quote = async (body: Record<string, unknown>, ip?: string) => {
    const res = await post("/v1/quotes", body, {}, ip);
    const json = (await res.json()) as Record<string, unknown> & { quoteId: string; typedData: { message: Record<string, string> } };
    if (res.status !== 201) throw new Error(`quote: ${res.status} ${JSON.stringify(json)}`);
    return json;
  };

  const opsHeaders = (method: string, path: string, body = "", signer: LocalAccount = operator) => signOperator(signer, { desk: config.publicUrl, method, path, body });

  return {
    chainDown,
    trading,
    keys,
    files,
    pause,
    invites,
    featured,
    w,
    rotating,
    unverified,
    chains,
    config,
    store,
    runs,
    till,
    makeTill,
    desk: deskApi,
    holdings,
    usage,
    seats,
    mail,
    notices,
    woken: () => woken,
    catalog,
    vault,
    modelKeys,
    seatSkills,
    staged,
    runUsage,
    notes,
    enclave,
    dataDir,
    app,
    lifecycle,
    alerts,
    lines,
    revenue,
    operator,
    operatorKey,
    tillAddress: tillAccount.address,
    jobs,
    interim,
    books,
    /** The desk's spending policy, built as the desk builds it: a worker a test runs on this desk pays under it. */
    policy,
    addAgent,
    mint,
    balance,
    used,
    later,
    travel,
    request,
    post,
    fetcher,
    client,
    sign,
    payer,
    quote,
    opsHeaders,
    encodeFunctionData,
    /**
     * Lets the openings a payment started finish against the chain first: one cut off with its node gone would poll
     * the dead node until its receipt timeout and hold the test file's process for minutes. The clock is the real one
     * again at once, so a world made right after this call does not take this one's for real.
     */
    stop: async () => {
      Date.now = real;
      let bound: NodeJS.Timeout | undefined;
      await Promise.race([deskApi.idle(), new Promise((resolve) => (bound = setTimeout(resolve, 20_000)))]).finally(() => clearTimeout(bound));
      store.close();
      w.stop();
      rmSync(dataDir, { recursive: true, force: true });
      if (shellDir && !shell.dir) rmSync(shellDir, { recursive: true, force: true });
    },
  };
}

export type DeskWorld = Awaited<ReturnType<typeof deskWorld>>;

/** Polls until `check` holds, for work the desk does in the background. */
export async function until(check: () => boolean | Promise<boolean>, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
