import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { routePath } from "hono/route";
import { formatUnits, getAddress, isAddress, keccak256, parseAbi, stringToBytes, type Address, type Hex, type PublicClient } from "viem";
import { COUNCIL, usdgToUnits, hashJson } from "@shippedcalls/sdk";
import { decodePaymentRequiredHeader, decodePaymentSignatureHeader } from "@x402/core/http";
import type { FacilitatorClient } from "@x402/core/server";
import { paymentMiddleware } from "@x402/hono";
import { holderOf, partyOf, READ_WINDOW, signedEngagement, verifier, type OperatorAuth } from "./access.ts";
import { INVITE_REFUSED } from "./invites.ts";
import { inviteMessage, isInviteCode, noteLength, NOTE_MAX, revisionMessage, SESSION_HOURS, taskMessage } from "./signing.ts";
import { runCount } from "./metered-limit.ts";
import { mountBriefs, type Advise } from "./briefs.ts";
import { bundleCost, bundleLimit } from "./bundles.ts";
import { mountCatalog, type Catalog } from "./catalog.ts";
import { USDG, USDG_DOMAIN, type Chains } from "./chain.ts";
import { deadlineMargin, publicView, type Bucket, type Config } from "./config.ts";
import { pendingSettlement, type Consent, type Desk } from "./desk.ts";
import { MailError, WEBHOOK_MAX, type Mail } from "./email.ts";
import { noticePage, type Notices } from "./notices.ts";
import { envelopeOf, SEALED_SUMMARY, type Deliverable } from "./envelope.ts";
import type { Featured } from "./featured.ts";
import { mountInputs, type WorkroomFiles } from "./workroom/files.ts";
import type { LauncherRoutes } from "./workroom/launcher.ts";
import type { RunnerOffers } from "./quote.ts";
import { mountSecrets as mountTestSecrets } from "./runner/secrets.ts";
import { CODE_HOSTS, HOSTS_MAX, SECRETS_MAX, SITES_MAX } from "./runner/wire.ts";
import { mountHires } from "./hires.ts";
import { DeskError } from "./errors.ts";
import { acceptedView, capacitySchema, configSchema, plain, quoteView, taskView, type Sources } from "./hiring.ts";
import { jobBond, messageFromJson, privateHire, publicTermsOf, termsOf as termsOfRow, type PrivateTerms } from "./quote.ts";
import { DELIVERY_V2 } from "./delivery.ts";
import { sealedWhy } from "./release.ts";
import { engagementTypedData } from "./registry.ts";
import { addressOf, clientIp, ipKey, proxyList, RATE_LIMITED, seconds, SHUTTING_DOWN, type Limiter } from "./limits.ts";
import type { Logger } from "./log.ts";
import type { Metrics } from "./metrics.ts";
import { keyInUse, keyProblem, keyRemovalBody, keyWait, modelKeyBody, takeKeyCheck, type KeyCheck, type ModelKeys } from "./modelkeys.ts";
import { keyLatest, workerSettings } from "./worker.ts";
import type { Holdings } from "./lifecycle.ts";
import { bundleSignatures, openapi, signatureBody } from "./openapi.ts";
import { operatorGate, opsRoutes, type OpsDeps } from "./operator.ts";
import type { Seats } from "./seats.ts";
import { mountSecrets, type Vault } from "./secrets.ts";
import { PAY_TIMEOUT, type Till } from "./settlement.ts";
import { mountSeatSkills, type SeatSkills } from "./skills/seat.ts";
import { mountStaged, type StagedSkills } from "./skills/staged.ts";
import { HttpError, signatures } from "./skills/signed.ts";
import { DELIVERED_BEFORE, MAX_REVISIONS, openRevisions, ownAddress, partNamed, revisable, revisableUntil, revisionBody, revisionView } from "./revisions.ts";
import { firstEvidence } from "./runs.ts";
import { formatTime } from "./client/checks.ts";
import { refundOfTask } from "./refunds.ts";
import { partKey, progressOf } from "./subagents/table.ts";
import { transcriptText } from "./transcript.ts";
import { LIVE } from "./store.ts";
import { IllegalMove, type QuoteRow, type Store, type TaskRow } from "./store.ts";
import { roster } from "./roster.ts";
import { TEAM_TERMS, TEAM_TERMS_HEADER } from "./terms-shape.ts";
import { STATEMENT_HEADERS, statementPage, type SeatUsage } from "./usage.ts";
import { networkOf, PAYER_UNREAD, resourceServer } from "./x402.ts";
import type { Trading } from "./trading/seat.ts";

/** The public pages and machine-readable files, built in their own modules. */
export interface Views {
  /** The record's pages. A desk that mounts the full record (`mountRecord`) leaves these out. */
  agentPage?: (agentId: string) => Promise<string | null>;
  agentData?: (agentId: string) => Promise<unknown | null>;
  agentsIndex?: () => Promise<string>;
  registration: (agentId: string) => unknown | null;
  domainRegistration: () => unknown;
  agentCard: () => unknown;
  llmsTxt: () => string;
  skillMd: () => string;
}

export interface Readiness {
  ok: boolean;
  checks: Record<string, { ok: boolean; detail: string }>;
}

/** Whether the process is taking requests, and how many it is serving: shutdown waits on both. */
export interface Lifecycle {
  draining: boolean;
  inflight: number;
}

export type { Seats };

/** Who does a desk's work: the model, or on a development desk a script whose work is canned. */
export type Work = "model" | "scripted";

export const SCRIPTED = "Scripted development desk: a script plays the model, so the work in every report is canned.";

/** Shown at the top of every page of a scripted desk's record. */
const SCRIPTED_NOTICE = `<div class="notice"><strong>Scripted development desk.</strong> A script plays the model here, so the work in every report is canned. Payments and the record are real on this desk's chain.</div>`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;
// MCP and A2A quote through this route in process, so each quote spends the bucket whichever way it came.
// A bundle spends the same bucket once for each seat, in its route, once the desk has checked it.
const QUOTING = new Set(["POST /v1/quotes"]);
const UNLIMITED = new Set(["/health", "/ready"]);
const JSON_RPC = new Set(["/mcp", "/a2a"]);
const COUNCIL_ABI = parseAbi(["function isMember(address account) view returns (bool)"]);

/** Headers for an answer that holds what only a hire's parties read. */
const PRIVATE_HEADERS = { "cache-control": "private, no-store", vary: "x-wallet, x-wallet-at, x-wallet-signature" };

const PUBLIC = ["/v1/quotes", "/v1/quotes/*", "/v1/bundles", "/v1/bundles/*", "/v1/briefs/check", "/v1/invites/*", "/v1/hires", "/v1/tasks/*", "/v1/terms/*", "/v1/config", "/v1/capacity", "/v1/seats", "/v1/seats/*", "/v1/sessions", "/v1/sessions/*", "/v1/agents", "/v1/agents/*", "/v1/featured", "/v1/catalog", "/v1/catalog/*", "/agents", "/agents/*", "/catalog", "/catalog/*", "/seats/*", "/.well-known/*", "/llms.txt", "/skill.md", "/openapi.json", "/mcp", "/a2a"];

const peerOf = (c: Context) => {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } }; server?: { incoming?: { socket?: { remoteAddress?: string } } } } | undefined;
  return addressOf((env?.server ?? env)?.incoming?.socket);
};
// Operator requests are signed by an operator wallet, so they count apart from the anonymous traffic of their address.
const operatorPath = (path: string) => path === "/metrics" || path.startsWith("/v1/ops/");

export interface ApiDeps {
  config: Config;
  chains: Chains;
  store: Store;
  desk: Desk;
  till: Till;
  views: Views;
  seats: Seats;
  holdings: Holdings;
  usage: SeatUsage;
  /** The catalog, the secrets vault and the seat-skill service, mounted with the seat holder and operator checks. */
  catalog: Catalog;
  vault: Vault;
  seatSkills: SeatSkills;
  /** A seat's own skills staged against its quote, loaded when the seat is recorded. */
  staged: StagedSkills;
  /** Seat mail: the inbound webhook and one-click unsubscribes. Null when no provider is configured. */
  mail: Pick<Mail, "receive" | "unsubscribe"> | null;
  /** Clients' email updates: the links to confirm and to stop them (src/notices.ts). */
  notices?: Pick<Notices, "confirm" | "stop"> | null;
  facilitator: FacilitatorClient | null;
  /** The desk's advice on a draft brief, before any quote: the brief screen's `advise`. */
  advise: Advise;
  limits: Limiter;
  auth: OperatorAuth;
  ops: Omit<OpsDeps, "config" | "chains" | "store" | "desk" | "till" | "auth" | "log" | "holdings" | "usage" | "featured">;
  ready: () => Promise<Readiness>;
  /** Interim evidence an agent posted on its own job, as the worker stored it: the bytes its on-chain hash covers. */
  evidence: (taskId: string, n: number) => string | null;
  gauges: () => Parameters<Metrics["render"]>[0];
  metrics: Metrics;
  lifecycle: Lifecycle;
  log: Logger;
  work?: Work;
  /** What a development harness knows about the chain, such as a fork gone stale; null when nothing is wrong. */
  chainNotice?: () => string | null;
  /**
   * Whether an address is one of Shipped's council members, as the council contract says: they read step one of a job
   * the council reviews, with their own keys. Defaults to asking the chain.
   */
  councilMember?: (address: Address) => Promise<boolean>;
  /** Workroom hires' files: the clients' inputs and the delivered archives. Null when the desk runs no workrooms. */
  files?: WorkroomFiles | null;
  /** The routes the runner polls, on a desk whose workrooms run on the runner's machine. */
  runnerRoutes?: LauncherRoutes | null;
  /** What that desk offers of its test machine, and whether a runner checked in lately. */
  runner?: (RunnerOffers & { steps: number; live: () => boolean }) | null;
  /** The report an operator features (src/featured.ts). Null when the desk features none. */
  featured?: Featured | null;
  /** Seat trading: the venues and the trade skill /v1/config publishes. Null on a desk that does not trade. */
  trading?: Pick<Trading, "settings" | "skill"> | null;
  /** Clients' own model keys and the check Anthropic answers on one. Null on a desk that runs none. */
  modelKeys?: { keys: ModelKeys; check: KeyCheck } | null;
}

/** A sealed file's frames as a response body, opened one at a time as the client reads. */
function streamOf(frames: AsyncGenerator<Buffer>) {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await frames.next();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await frames.return(undefined);
    },
  });
}

export function createApi({ config, chains, store, desk, till, views, seats, holdings, usage, catalog, vault, seatSkills, staged, mail, facilitator, advise, limits, auth, ops, ready, evidence, gauges, metrics, lifecycle, log, work = "model", chainNotice, councilMember, files = null, runnerRoutes = null, runner = null, featured = null, trading = null, modelKeys = null, notices = null }: ApiDeps) {
  const app = new Hono();
  // The record's pages are built in their own modules; on a scripted desk each says so at the top. The web app's page is
  // served already compressed and says it in its own top strip, so an encoded body is passed through untouched.
  if (work === "scripted") {
    app.use("*", async (c, next) => {
      await next();
      if (!c.res.headers.get("content-type")?.startsWith("text/html") || c.res.headers.has("content-encoding")) return;
      const html = await c.res.text();
      const headers = new Headers(c.res.headers);
      headers.delete("content-length");
      c.res = new Response(html.replace("<main>", `<main>${SCRIPTED_NOTICE}`), { status: c.res.status, headers });
    });
  }
  const reads = chains.reads as PublicClient;
  const revisions = openRevisions(store.db);
  const margin = deadlineMargin(config.env ?? process.env);
  const sources: Sources = { config, store, payments: till.forTask, chainNotice, revisions: { list: revisions.list, margin, first: (taskId) => firstEvidence(store.db, taskId) }, parts: (taskId) => progressOf(store.db, taskId), refund: (taskId, delivery) => refundOfTask(store.db, taskId, delivery) };
  const proxies = config.trustedProxies.length ? proxyList(config.trustedProxies) : null;
  const header = config.proxyProtocol ? null : config.clientIpHeader;
  // By context, not by request: body limits swap `c.req.raw` for a wrapper before the handler runs.
  const requests = new WeakMap<Context, { id: string; ip: string }>();
  const callerOf = (c: Context) => ipKey(requests.get(c)?.ip ?? "unknown");
  const now = () => Math.floor(Date.now() / 1000);

  const json = <T>(c: Context, schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } } }): Promise<T> =>
    c.req.json().then(
      (body: unknown) => {
        const parsed = schema.safeParse(body);
        if (!parsed.success) throw new DeskError(400, "bad_request", parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
        return parsed.data;
      },
      () => {
        throw new DeskError(400, "bad_request", "The body is not JSON.");
      },
    );
  const signatureOf = async (c: Context): Promise<Hex> => (await json(c, signatureBody)).signature as Hex;
  const consentOf = async (c: Context): Promise<Consent> => {
    const body = await json(c, bundleSignatures);
    return ("signature" in body ? body.signature : body.signatures) as Consent;
  };
  const bundleId = (c: Context) => {
    const id = c.req.param("id") ?? "";
    if (!UUID.test(id)) throw new DeskError(404, "unknown_bundle", "No bundle has that id. Ask for one first.");
    return id;
  };
  /** A bundle as its client follows it: its seats' quotes in order, and each one's task once taken. */
  const bundleView = (bundleId: string) => {
    const { bundle, quotes } = desk.bundleOf(bundleId);
    const tasks = desk.bundleTasks(bundleId);
    return { bundleId: bundle.id, client: getAddress(bundle.client as Address), total: bundle.total, expiresAt: bundle.expires_at, paid: bundle.payment !== null, engagementId: bundle.engagement_id, seats: quotes.map((quoteId, n) => ({ quoteId, task: tasks[n] ? taskView(tasks[n]!, sources) : null })) };
  };
  const quoteId = (c: Context) => {
    const id = c.req.param("id") ?? "";
    if (!UUID.test(id)) throw new DeskError(404, "unknown_quote", "No quote has that id. Ask for a quote first.");
    return id;
  };
  const taskOf = (c: Context): TaskRow => {
    const id = c.req.param("id") ?? "";
    const task = UUID.test(id) ? store.tasks.get(id) : undefined;
    if (!task) throw new DeskError(404, "not_found", "No task has that id.");
    return task;
  };

  app.onError((error, c) => {
    if (error instanceof DeskError) {
      if (error.retryAfter !== null) c.header("retry-after", String(error.retryAfter));
      return c.json({ ...error.facts, error: error.code, detail: error.message }, error.status as 400);
    }
    if (error instanceof IllegalMove) return c.json({ error: "conflict", detail: "The task moved on while this request ran. Read it again." }, 409);
    if ((error instanceof HttpError && error.status < 500) || error instanceof MailError) return c.json({ error: error.code, detail: error.message }, error.status as 400);
    log.error("request failed", { request: requests.get(c)?.id, path: c.req.path, error });
    return c.json({ error: "internal", detail: "Something went wrong on our side. Try again in a minute." }, 500);
  });
  app.notFound((c) => c.json({ error: "not_found", detail: `Nothing is at ${c.req.method} ${c.req.path}. The API is described at ${config.publicUrl}/openapi.json.` }, 404));

  app.use("*", async (c, next) => {
    const given = c.req.header("x-request-id");
    const id = given && REQUEST_ID.test(given) ? given : randomUUID();
    const ip = clientIp(peerOf(c), c.req.raw.headers, { proxies, header });
    requests.set(c, { id, ip });
    c.header("x-request-id", id);
    if (lifecycle.draining && !UNLIMITED.has(c.req.path)) {
      c.header("connection", "close");
      if (JSON_RPC.has(c.req.path)) return c.json({ jsonrpc: "2.0", id: null, error: { code: SHUTTING_DOWN, message: "The desk is restarting. Try again in a few seconds." } }, 503);
      return c.json({ error: "shutting_down", detail: "The desk is restarting. Try again in a few seconds." }, 503);
    }
    const started = performance.now();
    lifecycle.inflight++;
    try {
      await next();
    } finally {
      lifecycle.inflight--;
      const seconds = (performance.now() - started) / 1000;
      const matched = routePath(c, -1);
      const route = matched && !matched.endsWith("*") ? matched : "unmatched";
      metrics.count("http_requests_total", "HTTP requests by route and status.", { method: c.req.method, route, status: String(c.res.status) });
      metrics.observe("http_request_duration_seconds", "HTTP request time by route.", { method: c.req.method, route }, seconds);
      if (!UNLIMITED.has(c.req.path)) log.info("request", { request: id, method: c.req.method, path: c.req.path, status: c.res.status, ms: Math.round(seconds * 1000), ip });
    }
  });

  const allowed = cors({
    origin: config.corsOrigins.includes("*") ? "*" : config.corsOrigins,
    allowMethods: ["GET", "POST", "PUT", "OPTIONS"],
    allowHeaders: ["content-type", "payment-signature", "x-payment", "x-engagement-signature", "x-wallet", "x-wallet-at", "x-wallet-nonce", "x-wallet-signature", "x-seat-session", "x-client-session", TEAM_TERMS_HEADER, "x-request-id", "mcp-protocol-version", "mcp-session-id", "mcp-method", "mcp-name"],
    exposeHeaders: ["payment-required", "payment-response", "x-payment-response", "x-request-id", "retry-after"],
    maxAge: 600,
  });
  for (const path of PUBLIC) app.use(path, allowed);

  app.use("*", async (c, next) => {
    if (UNLIMITED.has(c.req.path) || c.req.method === "OPTIONS") return next();
    // A pinned runner polls often: a request its signature shows is the runner's skips the per-address limit.
    if (runnerRoutes && c.req.path.startsWith("/v1/runner/") && (await runnerRoutes.exempt(c))) return next();
    const ip = callerOf(c);
    const buckets = [[operatorPath(c.req.path) ? "ops" : "ip", config.limits.ip] as const, ...(QUOTING.has(`${c.req.method} ${c.req.path}`) ? [["quote-ip", config.limits.quoteIp] as const] : [])];
    for (const [rule, bucket] of buckets) {
      const take = limits.take(`${rule}:${ip}`, bucket);
      if (take.ok) continue;
      metrics.count("rate_limited_total", "Requests refused by a rate limit.", { rule });
      const refused = new DeskError(429, "rate_limited", `Too many requests from this address. Try again in ${seconds(take.retryAfter)}.`, take.retryAfter);
      if (!JSON_RPC.has(c.req.path)) throw refused;
      c.header("retry-after", String(take.retryAfter));
      return c.json({ jsonrpc: "2.0", id: null, error: { code: RATE_LIMITED, message: refused.message, data: { retryAfter: take.retryAfter } } }, 429);
    }
    await next();
  });

  // Received mail carries its attachments, so the webhook is answered here, under its own limit, before the one for
  // every other request.
  app.post("/v1/inbound/email", bodyLimit({ maxSize: WEBHOOK_MAX, onError: (c) => c.json({ error: "too_large", detail: "Mail is at most 40 MB." }, 413) }), async (c) => {
    if (!mail) throw new DeskError(404, "no_inbox", "No inbox is configured.");
    return c.json({ ok: true as const, ...(await mail.receive(await c.req.text(), c.req.raw.headers)) });
  });
  // A workroom hire's file may be up to 255 MiB, so it is taken here, before the limit every other request has.
  if (files) {
    mountInputs(app, files, async (quote, signature) => {
      const row = store.quotes.get(quote);
      if (!row) return false;
      const message = messageFromJson(row.message);
      return signedEngagement(reads, message.client, engagementTypedData(config.chainId, desk.registry, message), signature as Hex);
    });
  } else {
    const none = () => {
      throw new DeskError(404, "no_workrooms", "This desk runs no workrooms, so it takes no files.");
    };
    app.put("/v1/quotes/:id/inputs/:name", none);
    app.get("/v1/quotes/:id/inputs", none);
  }
  // A stream chunk from the runner may be 4 MiB, so its routes come before the limit too. The runner learns the address
  // the desk sees it at, by the rules every caller's is read by, so it can keep its workrooms off its own network.
  runnerRoutes?.mount(app, (c) => {
    const ip = requests.get(c)?.ip ?? "";
    const family = isIP(ip);
    // An address the desk cannot read, or one of its own proxies, says nothing of where the runner is.
    if (!family || proxies?.check(ip, family === 6 ? "ipv6" : "ipv4")) return null;
    return ip;
  });
  app.post("/v1/ops/backup/verify", async (c) => {
    if (!ops.verifyBackup) throw new DeskError(503, "unavailable", "Restore checks are unavailable.");
    c.header("cache-control", "no-store");
    return c.json(await ops.verifyBackup(c.req.raw));
  });
  // Answered before any of the upload is read: a running desk never restores over its own data.
  app.post("/v1/ops/restore", () => {
    throw new DeskError(409, "not_empty", "This desk runs from its own data. A backup is restored only by a desk started with SA_RESTORE=1 on an empty data directory.");
  });
  app.use("/v1/ops/*", bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: "too_large", detail: "Operator requests are at most 64 KB." }, 413) }));
  app.use("/v1/*", bodyLimit({ maxSize: 3 * 1024 * 1024, onError: (c) => c.json({ error: "too_large", detail: "Requests are at most 3 MB." }, 413) }));
  // A runner hire's test secrets are a few KiB each, under the limit every request has. A desk without the test machine
  // serves no such route, as before it.
  if (files?.secrets) mountTestSecrets(app, files.secrets, async (quote, signature) => {
    const row = store.quotes.get(quote);
    if (!row) return false;
    const message = messageFromJson(row.message);
    return signedEngagement(reads, message.client, engagementTypedData(config.chainId, desk.registry, message), signature as Hex);
  });

  // A bundle is checked whole before x402 is asked for anything: its signatures, its seats and its total. A bundle that
  // is already paid answers with its seats, so a retry never pays twice.
  app.post("/v1/bundles/:id/pay", async (c, next) => {
    if (!facilitator || !config.revenueWallet) throw new DeskError(503, "payments_off", "This desk does not take x402 payments right now.");
    const prior = await desk.bundlePayable(bundleId(c), await consentOf(c));
    if (prior) return c.json({ tasks: prior.map((t) => taskView(t, sources)) }, 200);
    await next();
  });

  // A quote that is already paid answers with its task before x402 is asked for anything, so a retry never pays twice.
  app.post("/v1/quotes/:id/pay", async (c, next) => {
    if (!facilitator || !config.revenueWallet) throw new DeskError(503, "payments_off", "This desk does not take x402 payments right now.");
    const prior = await desk.payable(quoteId(c), await signatureOf(c));
    if (prior) return c.json({ task: taskView(prior, sources) }, 200);
    await next();
  });

  const topupOf = (c: Context) => {
    const topup = usage.get(c.req.param("id") ?? "");
    if (!topup || topup.agent_id !== c.req.param("agentId")) throw new DeskError(404, "unknown_topup", "This seat has no top-up with that id. Ask for one first.");
    return topup;
  };
  // A top-up that cannot be paid is refused before x402 asks for anything.
  app.post("/v1/seats/:agentId/topups/:id/pay", async (c, next) => {
    if (!facilitator || !config.revenueWallet) throw new DeskError(503, "payments_off", "This desk does not take x402 payments right now.");
    const topup = topupOf(c);
    if (topup.state === "paying" || topup.state === "paid") return c.json({ topup: usage.topupView(topup, config.publicUrl) }, 200);
    if (topup.state !== "open" || topup.expires_at < now()) throw new DeskError(410, "topup_expired", "This top-up can no longer be paid. Ask for a new one. Nothing was charged.");
    holdings.current(topup.agent_id);
    await next();
  });

  /**
   * What a client is told when its payment was taken and did not settle. While the transaction waits for its receipt the
   * money may still arrive, and the hire with it, so the client follows it and does not pay again. After any other
   * failure the chain showed no payment and what it would have bought is free again; a transaction already sent can still
   * land, and then the money goes back.
   */
  const unsettled = (follow: (path: string) => string, what: "quote" | "bundle" | "top-up") => async ({ path }: { path: string }, failure: { errorReason?: string }) => {
    const pending = pendingSettlement(failure.errorReason);
    const body = pending
      ? { error: "settlement_pending", detail: `The payment was sent and is not confirmed yet. It may still settle, so do not pay again: follow ${config.publicUrl}${follow(path)} until it shows the outcome. If it never settles, nothing is charged.` }
      : { error: "payment_not_settled", detail: `The payment did not settle. If it still lands, it goes back to the wallet that paid. Ask for a new ${what} to pay again.` };
    return { contentType: "application/json", body };
  };

  if (facilitator && config.revenueWallet) {
    const server = resourceServer(chains, facilitator)
      .onAfterSettle(async ({ paymentPayload, result }) => desk.settled(paymentPayload.payload, result))
      .onSettleFailure(async ({ paymentPayload, requirements, error }) => {
        // The money arrived although settlement reported a failure: the hire goes on, so the client is answered as paid.
        const transaction = await desk.settleFailed(paymentPayload.payload, error.message);
        if (!transaction) return;
        const payer = (paymentPayload.payload as { authorization?: { from?: string } }).authorization?.from;
        return { recovered: true as const, result: { success: true, transaction, network: requirements.network, ...(payer ? { payer } : {}) } };
      })
      .onVerifiedPaymentCanceled(async ({ paymentPayload, reason }) => desk.canceled(paymentPayload.payload, reason));
    // x402 answers a payment it could not check because the chain did not answer as if the signature were bad. Nothing
    // was charged and the same payment goes through once the chain answers, so the client is told to try again.
    const refusedFor = (res: Response) => {
      const header = res.headers.get("payment-required");
      try {
        return header ? decodePaymentRequiredHeader(header).error : undefined;
      } catch {
        return undefined;
      }
    };
    const unchecked = async (c: Context, next: () => Promise<void>) => {
      await next();
      if (c.res.status !== 402 || refusedFor(c.res) !== PAYER_UNREAD) return;
      log.warn("desk: payment not checked, the chain did not answer", { path: c.req.path });
      // x402 set what to pay on the context: a 503 asks for no payment.
      c.header("payment-required", undefined);
      throw new DeskError(503, "chain_unavailable", "The desk could not reach the chain to check your payment. Nothing was charged. Try again in a minute.", 60);
    };
    for (const path of ["/v1/quotes/:id/pay", "/v1/bundles/:id/pay", "/v1/seats/:agentId/topups/:id/pay"]) app.post(path, unchecked);
    app.use(
      paymentMiddleware(
        {
          "POST /v1/quotes/*/pay": {
            accepts: {
              scheme: "exact",
              network: networkOf(config.chainId),
              payTo: getAddress(till.address),
              price: async (ctx) => {
                const quote = store.quotes.get(ctx.path.split("/")[3] ?? "");
                if (!quote || quote.product === "job") throw new DeskError(404, "unknown_quote", "No paid quote has that id.");
                return { asset: USDG, amount: quote.price, extra: { ...USDG_DOMAIN } };
              },
              maxTimeoutSeconds: PAY_TIMEOUT,
            },
            description: "Shipped Agents: a commissioned run or a monthly seat, as quoted.",
            mimeType: "application/json",
            settlementFailedResponseBody: unsettled((path) => `/v1/quotes/${path.split("/")[3]}`, "quote"),
          },
          "POST /v1/bundles/*/pay": {
            accepts: {
              scheme: "exact",
              network: networkOf(config.chainId),
              payTo: getAddress(till.address),
              price: async (ctx) => {
                const { bundle } = desk.bundleOf(ctx.path.split("/")[3] ?? "");
                return { asset: USDG, amount: bundle.total, extra: { ...USDG_DOMAIN } };
              },
              maxTimeoutSeconds: PAY_TIMEOUT,
            },
            description: "Shipped Agents: a bundle of monthly seats, as quoted, one payment for all of them.",
            mimeType: "application/json",
            settlementFailedResponseBody: unsettled((path) => `/v1/bundles/${path.split("/")[3]}`, "bundle"),
          },
          "POST /v1/seats/*/topups/*/pay": {
            accepts: {
              scheme: "exact",
              network: networkOf(config.chainId),
              payTo: getAddress(till.address),
              price: async (ctx) => {
                const topup = usage.get(ctx.path.split("/")[5] ?? "");
                if (!topup || topup.state !== "open") throw new DeskError(404, "unknown_topup", "No open top-up has that id.");
                return { asset: USDG, amount: topup.amount, extra: { ...USDG_DOMAIN } };
              },
              maxTimeoutSeconds: PAY_TIMEOUT,
            },
            description: "Shipped Agents: usage paid in advance for a seat you hold.",
            mimeType: "application/json",
            settlementFailedResponseBody: unsettled((path) => `/v1/seats/${path.split("/")[3]}/usage`, "top-up"),
          },
        },
        server,
      ),
    );
  }

  app.get("/health", (c) => c.json({ ok: true as const }));
  app.get("/ready", async (c) => {
    const result = lifecycle.draining ? { ok: false, checks: { shutdown: { ok: false, detail: "The desk is shutting down." } } } : await ready();
    return c.json(result, result.ok ? 200 : 503);
  });
  /**
   * A scraper's bearer token, checked against the sha256 in the measured compose. An operator signature also opens
   * /metrics.
   */
  const scraper = (header: string | undefined) => {
    if (!config.metricsToken || !header?.startsWith("Bearer ")) return false;
    return timingSafeEqual(createHash("sha256").update(header.slice(7)).digest(), config.metricsToken);
  };
  app.get("/metrics", async (c) => {
    if (!scraper(c.req.header("authorization"))) await auth.check({ method: "GET", path: "/metrics", headers: c.req.raw.headers });
    return c.body(metrics.render(gauges()), 200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
  });
  app.get("/openapi.json", (c) => c.json(openapi(config)));
  // Caps for a chain the agents do not pay on (not in SA_PAY_CHAINS, or with no RPC) would promise spending that never happens.
  const paysOn = (chainId: number) => chains.networks?.has(chainId) ?? chainId === config.chainId;
  // A scripted desk takes work without a model key: its script does the work.
  app.get("/v1/config", (c) => {
    const view = publicView(config);
    if (view.runMeter && config.runLimit !== undefined) {
      view.runMeter = { ...view.runMeter, remaining: Math.max(0, config.runLimit - runCount(store)) };
    }
    const bundleMax = bundleLimit(config.maxSeats);
    const team = {
      bundleMax,
      ...(bundleMax > 1 ? { hire: "/seats#take-seats", caps: "/seats#take-allSeats" } : {}),
      dashboard: "/seats#fleet-open",
      bundles: "/v1/bundles",
      sessions: "/v1/sessions",
      seats: "/v1/seats",
      sessionHoursMax: SESSION_HOURS,
    };
    return c.json(configSchema.parse({ ...view, team, caps: view.caps.filter((cap) => paysOn(cap.chainId)), takesWork: view.takesWork || work === "scripted", work, workroom: files !== null && (runner === null || runner.live()), ...(files ? { workroomArchiveMax: files.archiveMax } : {}), ...(runner ? { runner: { live: runner.live(), browser: runner.browser, network: runner.network, secrets: runner.secrets, steps: runner.steps, waitSeconds: runner.waitSeconds, sitesMax: SITES_MAX, hostsMax: HOSTS_MAX, secretsMax: SECRETS_MAX, codeHosts: [...CODE_HOSTS] } } : {}), paused: Boolean(ops.pause?.state()), till: getAddress(till.address), ...(trading?.settings.on && trading.skill ? { trading: { venues: [{ name: "hyperliquid", network: trading.settings.network }], skill: trading.skill } } : {}) }));
  });

  // Redeeming an invite code: the wallet signs the code, the desk and the time, and is invited if the code holds. Every
  // code that cannot be used is refused alike, and the code is never logged, kept or sent back.
  app.post("/v1/invites/redeem", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { code?: unknown; wallet?: unknown; at?: unknown; signature?: unknown } | null;
    const code = typeof body?.code === "string" ? body.code : "";
    const wallet = typeof body?.wallet === "string" && isAddress(body.wallet) ? getAddress(body.wallet) : null;
    const at = Number(body?.at);
    const signature = typeof body?.signature === "string" && /^0x[0-9a-fA-F]+$/.test(body.signature) ? (body.signature as Hex) : null;
    if (!code || !wallet || !Number.isInteger(at) || !signature) throw new DeskError(400, "bad_request", "Send code, wallet, at and signature: the wallet signs the four lines \"Shipped Agents\", \"Redeem invite <code>\", \"Desk " + config.publicUrl + "\" and \"At <unix seconds>\" (personal_sign).");
    const tried = (rule: string, key: string, bucket: Bucket) => {
      const take = limits.take(`${rule}:${key}`, bucket);
      if (!take.ok) throw new DeskError(429, "rate_limited", `Too many invite codes tried from here. Try again in ${seconds(take.retryAfter)}.`, take.retryAfter);
    };
    if (!ops.invites) throw new DeskError(503, "unavailable", "Invites are not available on this desk.");
    tried("redeem-ip", callerOf(c), config.limits.redeemIp);
    // A code of the wrong shape gets the refusal every unusable code gets, before it reaches a signed message.
    if (!isInviteCode(code)) throw new DeskError(403, "invite_refused", INVITE_REFUSED);
    if (Math.abs(Math.floor(Date.now() / 1000) - at) > READ_WINDOW) throw new DeskError(401, "stale_signature", `The signature is more than ${READ_WINDOW / 60} minutes from this desk's clock. Sign again with the time now.`);
    if (!(await verifier(reads)({ address: wallet, message: inviteMessage(code, config.publicUrl, at), signature }))) throw new DeskError(401, "bad_signature", "The signature is not this wallet's over the code, this desk and the time.");
    // By wallet once the wallet has signed, so nobody can use up another wallet's tries.
    tried("redeem-wallet", wallet.toLowerCase(), config.limits.redeemWallet);
    const entry = ops.invites.redeem(code, wallet);
    log.info("desk: invite redeemed", { wallet, via: entry.via });
    return c.json({ invited: true, wallet });
  });

  // Whether a wallet is invited: what a quote naming it would show anyway, so the console can say so before the form.
  app.get("/v1/invites/check", (c) => {
    const wallet = c.req.query("wallet") ?? "";
    if (!isAddress(wallet)) throw new DeskError(400, "bad_request", "Pass wallet, an address.");
    return c.json({ inviteOnly: config.inviteOnly === true, invited: config.inviteOnly !== true || Boolean(ops.invites?.invited(wallet)) });
  });

  app.post("/v1/quotes", async (c) => {
    const body = await c.req.json().catch(() => {
      throw new DeskError(400, "bad_request", "The body is not JSON.");
    });
    return c.json(quoteView(await desk.quote(body, callerOf(c), { holder: await renewalHolder(c, body), readsTeams: c.req.header(TEAM_TERMS_HEADER) === TEAM_TERMS }), config), 201);
  });

  /**
   * Whether a seat renewal's request came with the read proof of the wallet that holds the seat, so its quote may carry
   * the seat's own caps. A request without one gets the caps it sends or the desk's; a proof that does not hold is
   * refused, never quietly dropped.
   */
  async function renewalHolder(c: Context, body: unknown): Promise<boolean> {
    const r = body as { product?: unknown; agentId?: unknown } | null;
    if (r?.product !== "seat" || typeof r.agentId !== "string" || !/^\d{1,20}$/.test(r.agentId) || !c.req.header("x-wallet")) return false;
    const h = store.seats.live(r.agentId);
    if (!h) return false;
    await holderOf(reads, { agentId: r.agentId, desk: config.publicUrl, holder: getAddress(h.client as Address), headers: c.req.raw.headers, query: {}, now: Math.floor(Date.now() / 1000) });
    return true;
  }
  const invites = ops.invites;
  mountBriefs(app, {
    advise, limits, buckets: config.limits, callerOf, pricing: config,
    access: {
      invited: config.inviteOnly ? (wallet) => invites?.invited(wallet) ?? false : null,
      requestAccessUrl: config.requestAccessUrl,
      desk: config.publicUrl,
      signedBy: (address, message, signature) => verifier(reads)({ address, message, signature }),
    },
  });
  mountHires(app, { store, db: store.db, reads, publicUrl: config.publicUrl });

  // A hire picked up again after a restart: the quote as it was issued, where it stands, and the task it became.
  app.get("/v1/quotes/:id", async (c) => {
    const row = store.quotes.get(quoteId(c));
    if (!row) throw new DeskError(404, "unknown_quote", "No quote has that id. Ask for a quote first.");
    const message = messageFromJson(row.message);
    const quote = quoteView({ terms: publicTermsOf(row), private: await privateFor(c, row), termsHash: row.terms_hash as `0x${string}`, termsURI: `${config.publicUrl}/v1/terms/${row.terms_hash}`, typedData: engagementTypedData(config.chainId, desk.registry, message) }, config);
    const task = store.tasks.forQuote(row.id);
    const status = row.status === "open" && row.expires_at < now() ? "expired" : row.status;
    // A v2 quote can carry what its client wrote, so no cache keeps it for the next caller.
    return c.json({ quote, status, task: task ? taskView(task, sources) : null }, 200, row.private ? PRIVATE_HEADERS : {});
  });

  app.get("/v1/terms/:hash", (c) => {
    const hash = c.req.param("hash");
    const terms = HASH.test(hash) ? (store.quotes.byTermsHash(hash)?.terms ?? desk.teamTerms(hash)) : null;
    if (!terms) return c.json({ error: "not_found", detail: "No terms have that hash." }, 404);
    return c.body(terms, 200, { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=31536000, immutable" });
  });

  // What the client of v2 terms wrote: to anyone when the hire is public, else to the client and the reviewer.
  app.get("/v1/terms/:hash/private", async (c) => {
    const hash = c.req.param("hash");
    const row = HASH.test(hash) ? store.quotes.byTermsHash(hash) : undefined;
    if (!row) return c.json({ error: "not_found", detail: "No terms have that hash." }, 404);
    if (!row.private) return c.json({ error: "not_found", detail: `These terms keep nothing private: every field is at ${config.publicUrl}/v1/terms/${row.terms_hash}.` }, 404);
    const part = await privateFor(c, row);
    const task = store.tasks.forQuote(row.id);
    if (!part && task) throw new DeskError(401, "signature_required", `Only the client and the reviewer can read what these terms keep private. Send a read proof for task ${task.id}, as for its report.`);
    if (!part) throw new DeskError(403, "not_a_party", "Only the client and the reviewer can read what these terms keep private. The wallet that asked for the quote has it in the quote's answer.");
    return c.json(part, 200, publicTermsOf(row).visibility === "public" ? { "cache-control": "public, max-age=31536000, immutable" } : PRIVATE_HEADERS);
  });

  app.post("/v1/quotes/:id/accept", async (c) => {
    const task = await desk.acceptJob(quoteId(c), await signatureOf(c));
    if (task.state === "failed" && !task.job_id) throw new DeskError(503, "not_opened", `${task.error ?? "The job could not be opened."} Ask for a new quote.`);
    return c.json(acceptedView(task, sources), task.state === "opening" ? 202 : 201);
  });

  app.post("/v1/bundles", async (c) => {
    const body = await c.req.json().catch(() => {
      throw new DeskError(400, "bad_request", "The body is not JSON.");
    });
    // Checked first, so a request the desk refuses spends nothing more of the address's quote limit.
    const { seats } = desk.bundleAsked(body);
    const cost = Math.min(bundleCost(seats), Math.floor(config.limits.quoteIp.burst));
    const take = limits.take(`quote-ip:${callerOf(c)}`, config.limits.quoteIp, cost);
    if (!take.ok) throw new DeskError(429, "rate_limited", `Too many quotes from this address: a bundle of ${seats} seats counts as ${cost}. Try again in ${seconds(take.retryAfter)}.`, take.retryAfter);
    const { bundle, quotes, team } = await desk.quoteBundle(body, callerOf(c));
    return c.json({ bundleId: bundle.id, total: bundle.total, expiresAt: bundle.expires_at, quotes: quotes.map((q) => quoteView(q, config)), team: { terms: team.terms, termsHash: team.termsHash, termsURI: team.termsURI, typedData: plain(team.typedData) } }, 201);
  });

  app.get("/v1/bundles/:id", (c) => c.json(bundleView(bundleId(c))));

  app.post("/v1/bundles/:id/pay", async (c) => {
    const header = c.req.header("PAYMENT-SIGNATURE") ?? c.req.header("X-PAYMENT");
    if (!header) throw new DeskError(402, "payment_required", "Pay over x402.");
    const payment = decodePaymentSignatureHeader(header);
    const tasks = await desk.holdBundle(bundleId(c), await consentOf(c), payment.payload);
    return c.json({ tasks: tasks.map((t) => taskView(t, sources)) }, 202);
  });

  app.post("/v1/quotes/:id/pay", async (c) => {
    const header = c.req.header("PAYMENT-SIGNATURE") ?? c.req.header("X-PAYMENT");
    if (!header) throw new DeskError(402, "payment_required", "Pay over x402.");
    const payment = decodePaymentSignatureHeader(header);
    const task = await desk.holdPaid(quoteId(c), await signatureOf(c), payment.payload);
    return c.json({ task: taskView(task, sources) }, 202);
  });

  app.get("/v1/tasks/:id", (c) => c.json(taskView(taskOf(c), sources)));

  // Shipped's council as reviewer is no wallet that signs a read proof: it reads a parties hire with its member keys,
  // which this list gains when the council's reading lands.
  const partiesOf = (task: TaskRow): Address[] => {
    const reviewer = desk.termsOf(task).review?.reviewer;
    return [getAddress(task.client), ...(reviewer && reviewer !== "council" ? [getAddress(reviewer)] : [])];
  };

  /**
   * The private part of v2 terms for this request: to anyone when the hire is public, and otherwise to a party of the
   * task the quote became, on a read proof. Null for v1 terms, and when the request carries no proof.
   */
  async function privateFor(c: Context, row: QuoteRow): Promise<PrivateTerms | null> {
    if (!row.private) return null;
    const part = JSON.parse(row.private) as PrivateTerms;
    if (publicTermsOf(row).visibility === "public") return part;
    const task = store.tasks.forQuote(row.id);
    if (!task || !c.req.header("x-wallet")) return null;
    await partyOf(reads, { taskId: task.id, desk: config.publicUrl, parties: partiesOf(task), headers: c.req.raw.headers, now: now(), what: "what this hire's terms keep private" });
    return part;
  }

  const onCouncil = (address: Address) =>
    reads.readContract({ address: COUNCIL, abi: COUNCIL_ABI, functionName: "isMember", args: [address] }).catch(() => {
      throw new DeskError(503, "chain_unavailable", "Whether this wallet sits on Shipped's council could not be read from the chain right now. Try again in a minute.", 60);
    });

  /** Refuses, to anyone, what a job delivered in two steps holds back until the chain shows the work accepted. */
  function unsealed(task: TaskRow) {
    const why = sealedWhy(task, desk.termsOf(task), config.publicUrl);
    if (why) throw new DeskError(403, "sealed", why);
  }

  /** A v2 preview quotes the agent, so even a public job's preview stays private until release. */
  async function forParties(c: Context, task: TaskRow, body: string, what?: string, stepOne = false) {
    const terms = desk.termsOf(task);
    const restricted = terms.visibility === "parties" || (stepOne && terms.stepOne !== undefined && sealedWhy(task, terms, config.publicUrl) !== null);
    // Shipped's council rules on step one: its members read it with their own keys, and nothing more.
    const member = stepOne && terms.review?.reviewer === "council" ? (councilMember ?? onCouncil) : undefined;
    if (restricted) await partyOf(reads, { taskId: task.id, desk: config.publicUrl, parties: partiesOf(task), headers: c.req.raw.headers, now: now(), ...(what ? { what } : {}), ...(member ? { member } : {}) });
    return c.body(body, 200, { "content-type": "application/json; charset=utf-8", "cache-control": restricted ? "private, no-store" : "public, max-age=300", vary: "x-wallet, x-wallet-at, x-wallet-signature" });
  }

  app.get("/v1/tasks/:id/report", async (c) => {
    const task = taskOf(c);
    if (!task.report) throw new DeskError(404, "not_delivered", "The report is not ready yet. Follow the task until it is delivered.");
    unsealed(task);
    return forParties(c, task, task.report);
  });

  // Every delivered part's work log, by its number, one part at a time: a check of the whole report reads them all.
  app.get("/v1/tasks/:id/parts/transcripts", async (c) => {
    const task = taskOf(c);
    if (!task.report) throw new DeskError(404, "not_delivered", "The parts' work logs come with the report, which is not ready yet. Follow the task until it is delivered.");
    const listed = (JSON.parse(task.deliverable ?? "{}") as Partial<Deliverable>).subagents?.parts.flatMap((e) => (e.state === "delivered" ? [e] : []));
    if (!listed) throw new DeskError(404, "no_part", "This task's hire was not worked by subagents, so it has no parts' work logs.");
    unsealed(task);
    const head = await forParties(c, task, "", "the work logs of this task's parts");
    const encoder = new TextEncoder();
    let next = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const entry = listed[next];
        if (!entry) {
          controller.enqueue(encoder.encode(listed.length ? "}" : "{}"));
          return controller.close();
        }
        controller.enqueue(encoder.encode(`${next++ ? "," : "{"}"${entry.part}":${transcriptText(config.dataDir, partKey(task.id, entry.part, entry.tries), entry.record.lines) ?? "[]"}`));
      },
    });
    return c.body(body, 200, Object.fromEntries(head.headers));
  });

  // One part's own work log, for a hire worked by subagents: the report's manifest names each one by its head.
  app.get("/v1/tasks/:id/parts/:part/transcript", async (c) => {
    const task = taskOf(c);
    if (!task.report) throw new DeskError(404, "not_delivered", "A part's work log comes with the report, which is not ready yet. Follow the task until it is delivered.");
    const part = Number(c.req.param("part"));
    const entry = (JSON.parse(task.deliverable ?? "{}") as Partial<Deliverable>).subagents?.parts.find((e) => e.part === part);
    if (entry?.state !== "delivered") throw new DeskError(404, "no_part", "This task's report lists no delivered part with that number.");
    unsealed(task);
    // As far as the part's subagent signed it: a revision that brought no delivery adds lines after those.
    const lines = transcriptText(config.dataDir, partKey(task.id, part, entry.tries), entry.record.lines);
    if (lines === null) throw new DeskError(404, "not_found", "This part has no work log.");
    return forParties(c, task, lines, "this part's work log");
  });

  // What a workroom hire delivered from /work/out, as the one tar its report names by sha256: under the report's rule.
  app.get("/v1/tasks/:id/files", async (c) => {
    const task = taskOf(c);
    if (!task.report) throw new DeskError(404, "not_delivered", "The files come with the report, which is not ready yet. Follow the task until it is delivered.");
    const size = (JSON.parse(task.deliverable ?? "{}") as Partial<Deliverable>).workroom?.files?.size;
    if (size === undefined || !files?.archives.has(task.id)) throw new DeskError(404, "no_files", "This task delivered no files.");
    unsealed(task);
    if (desk.termsOf(task).visibility === "parties") await partyOf(reads, { taskId: task.id, desk: config.publicUrl, parties: partiesOf(task), headers: c.req.raw.headers, now: now(), what: "the files this task delivered" });
    return c.body(streamOf(files.archives.read(task.id)), 200, { "content-type": "application/x-tar", "content-length": String(size), "content-disposition": `attachment; filename="task-${task.id}.tar"`, "cache-control": "private, no-store", vary: "x-wallet, x-wallet-at, x-wallet-signature" });
  });

  // A runner hire's evidence from its test machine, as the one tar its report's runner section names: under the report's
  // rule. A desk without the test machine has no such route, as before it.
  if (runner) app.get("/v1/tasks/:id/evidence", async (c) => {
    const task = taskOf(c);
    if (!task.report) throw new DeskError(404, "not_delivered", "The evidence comes with the report, which is not ready yet. Follow the task until it is delivered.");
    const size = (JSON.parse(task.deliverable ?? "{}") as Partial<Deliverable>).runner?.evidence?.size;
    if (size === undefined || !files?.evidence.has(task.id)) throw new DeskError(404, "no_evidence", "This task has no evidence from the test machine.");
    unsealed(task);
    if (desk.termsOf(task).visibility === "parties") await partyOf(reads, { taskId: task.id, desk: config.publicUrl, parties: partiesOf(task), headers: c.req.raw.headers, now: now(), what: "the evidence from this task's test machine" });
    return c.body(streamOf(files.evidence.read(task.id)), 200, { "content-type": "application/x-tar", "content-length": String(size), "content-disposition": `attachment; filename="task-${task.id}-evidence.tar"`, "cache-control": "private, no-store", vary: "x-wallet, x-wallet-at, x-wallet-signature" });
  });

  app.get("/v1/tasks/:id/evidence/:n", async (c) => {
    const task = taskOf(c);
    const n = c.req.param("n");
    const document = /^[1-9]\d{0,5}$/.test(n) ? evidence(task.id, Number(n)) : null;
    if (!document) throw new DeskError(404, "not_found", "The agent posted no evidence with that number on this task.");
    // Interim evidence quotes the work, so it is held with the report.
    unsealed(task);
    return forParties(c, task, document);
  });

  app.get("/v1/tasks/:id/delivery", async (c) => {
    const task = taskOf(c);
    if (!task.delivery) throw new DeskError(404, "not_delivered", task.report ? "This task's report is delivered whole, with no step one. Read the report." : "Step one is not ready yet. Follow the task until it is delivered.");
    return forParties(c, task, task.delivery, "step one of this delivery", true);
  });

  // Each delivery's step one, exactly as its evidence was posted: the first, then one for each revision delivered.
  app.get("/v1/tasks/:id/deliveries/:n", async (c) => {
    const task = taskOf(c);
    const n = c.req.param("n");
    const document = /^[1-9]$/.test(n) ? revisions.stepOne(task.id, Number(n), task.delivery) : null;
    if (!document) throw new DeskError(404, "not_found", "This task has no delivery with that number.");
    return forParties(c, task, document, "step one of this delivery", true);
  });

  /** A job's revision notes and what came of each, as its parties read them. */
  const revisionsOf = (task: TaskRow) => {
    const list = revisions.list(task.id);
    return { max: MAX_REVISIONS, asked: list.length, until: revisableUntil(desk.termsOf(task).deadline!, margin), revisions: list.map(revisionView) };
  };
  const revisableTask = (task: TaskRow) => {
    const terms = desk.termsOf(task);
    if (task.product !== "job" || !revisable(terms) || !task.job_id) throw new DeskError(409, "not_revisable", terms.workroom ? "A job worked in a workroom is not revised: its files and acceptance checks are fixed when it is delivered. Rule on step one as it stands." : "Only a job delivered in two steps can be revised: its reviewer reads step one while the report is sealed.");
    return terms;
  };

  app.get("/v1/tasks/:id/revisions", async (c) => {
    const task = taskOf(c);
    revisableTask(task);
    return forParties(c, task, JSON.stringify(revisionsOf(task)), "this job's revision notes");
  });

  const signedOnce = signatures(store.db, { verify: verifier(reads), now });
  /**
   * A note from the job's client or reviewer, signed by that wallet, asking the agent to revise the work it delivered.
   * Taken only while step one is on the job, before the time the agent needs ahead of the deadline, up to three a job
   * and one at a time. The worker takes it up; the delivery in force stands until a new one is on the job.
   */
  app.post("/v1/tasks/:id/revisions", async (c) => {
    const task = taskOf(c);
    const terms = revisableTask(task);
    const body = await json(c, revisionBody);
    const first = firstEvidence(store.db, task.id);
    if (first && !ownAddress(task.id, first.uri)) throw new DeskError(409, "not_revisable", DELIVERED_BEFORE);
    if (LIVE.includes(task.state) || (task.state === "delivered" && (!task.delivery || !first))) throw new DeskError(409, "not_delivered", "Step one is not on the job yet. Send a note once it is: the agent revises work it has delivered.");
    if (task.state !== "delivered") throw new DeskError(409, "job_ended", `Job ${task.job_id} has been ruled on or has ended, so there is nothing to revise.`);
    const deadline = terms.deadline!;
    const until = revisableUntil(deadline, margin);
    if (now() >= deadline) throw new DeskError(409, "past_deadline", `The deadline, ${formatTime(deadline)}, has passed, and the agent works only before it. Rule on step one as it stands.`);
    if (now() > until) throw new DeskError(409, "too_late", `The desk takes notes until ${formatTime(until)}, so the agent has time to work before the deadline, ${formatTime(deadline)}. Rule on step one as it stands.`);
    const list = revisions.list(task.id);
    if (list.length >= MAX_REVISIONS) throw new DeskError(409, "revisions_used", `Job ${task.job_id} has had its ${MAX_REVISIONS} revisions. Rule on step one as it stands.`);
    const open = list.find((r) => r.state === "asked" || r.state === "working" || r.state === "posting");
    if (open) throw new DeskError(409, "revision_under_way", `The agent is working on revision ${open.n}. Send another note once it delivers again or that revision ends.`);
    if (!body.note.trim() || noteLength(body.note) > NOTE_MAX) throw new DeskError(400, "bad_request", `Write the note in 1 to ${NOTE_MAX.toLocaleString("en")} characters.`);
    const wallet = getAddress(body.wallet);
    const reviewer = terms.review?.reviewer;
    const role = wallet === getAddress(task.client) ? "client" : reviewer && reviewer !== "council" && wallet === getAddress(reviewer) ? "reviewer" : null;
    if (!role) throw new DeskError(403, "not_a_party", "Only the job's client and its reviewer wallet can ask for a revision.");
    if (terms.subagents) {
      const part = partNamed(body.note);
      if (part === null || part < 1 || part > terms.parts!.length) throw new DeskError(400, "name_the_part", `Each part of this hire is worked by its own subagent, so a note is about one of them. Start it with the part's number, 1 to ${terms.parts!.length}, such as "Part 3: ".`);
    }
    const n = list.length + 1;
    try {
      await signedOnce.check(wallet, revisionMessage(task.id, n, config.publicUrl, body.at, body.note), body.at, body.signature);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      if (error.code === "bad_signature") throw new DeskError(401, "bad_signature", `The signature is not ${wallet}'s over this note. Sign the lines "Shipped Agents", "Ask for revision ${n} of task ${task.id}", "Desk ${config.publicUrl}" and "At <unix seconds>", a blank line, then the note exactly as sent, with that wallet (personal_sign).`);
      throw new DeskError(error.status, error.code, error.message);
    }
    if (!revisions.ask({ task_id: task.id, n, wallet, role, note: body.note, signed_at: body.at, signature: body.signature })) throw new DeskError(409, "revision_under_way", "Another note was taken for this job just now. Read the job's revisions and send again if it still needs one.");
    log.info("desk: revision asked", { task: task.id, n, by: role });
    return c.json(revisionsOf(task), 201, PRIVATE_HEADERS);
  });

  /**
   * A job's or a run's client replaces or removes the Anthropic API key it runs on, signed by the client wallet. Taken
   * while the hire can still make model calls: a run until it ends, a job until it is ruled on, revisions included. Asked
   * only once the client's signature holds (`byClient`), so nobody else learns whether a hire runs on its own key.
   */
  const keyedTask = (task: TaskRow) => {
    if (task.product === "seat") throw new DeskError(400, "wrong_route", `A seat's key is set on the seat: PUT ${config.publicUrl}/v1/seats/${task.agent_id}/model-key.`);
    const model = termsOfRow(store.quotes.get(task.quote_id)!).model;
    if (!model || !modelKeys) throw new DeskError(409, "not_on_own_key", "This hire runs on the desk's key. A hire runs on your own key only when its quote was asked with modelKey.");
    if (!keyInUse(task)) throw new DeskError(409, "hire_ended", "This hire makes no more model calls, so its key is gone already.");
    return { task, model, keys: modelKeys };
  };
  const byClient = async (task: TaskRow, body: { at: number; signature: string }, hash: string) => {
    try {
      await signedOnce.check(getAddress(task.client as Address), taskMessage(task.id, config.publicUrl, body.at, hash), body.at, body.signature);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      throw new DeskError(error.status, error.code, error.code === "bad_signature" ? `The signature is not the client's over this request. Sign the lines "Shipped Agents task ${task.id}", "Desk ${config.publicUrl}", the unix time and the request's content hash with ${getAddress(task.client as Address)} (personal_sign).` : error.message);
    }
  };

  /**
   * The key a job or a run on the client's own key runs on, as its client alone reads it with a read proof: when it was
   * stored and checked, and, after a restore left it behind, until when the hire waits for a new one. Never the key.
   */
  app.get("/v1/tasks/:id/model-key", async (c) => {
    const task = taskOf(c);
    await partyOf(reads, { taskId: task.id, desk: config.publicUrl, parties: [getAddress(task.client as Address)], headers: c.req.raw.headers, now: now(), what: "this hire's model key" });
    const terms = termsOfRow(store.quotes.get(task.quote_id)!);
    if (task.product === "seat") throw new DeskError(400, "wrong_route", `A seat's key is read with the seat: GET ${config.publicUrl}/v1/seats/${task.agent_id}.`);
    if (!terms.model || !modelKeys) throw new DeskError(409, "not_on_own_key", "This hire runs on the desk's key. A hire runs on your own key only when its quote was asked with modelKey.");
    const scope = { kind: "quote" as const, id: task.quote_id };
    const info = modelKeys.keys.info(scope);
    const gone = info ? null : modelKeys.keys.gone(scope);
    const until = keyInUse(task) ? keyWait(gone, keyLatest(terms, task.state, workerSettings(config.env).margin), now()) : null;
    const stopped = modelKeys.keys.stopOf(scope);
    return c.json({ modelKey: { storedAt: info?.storedAt ?? null, checkedAt: info?.checkedAt ?? null, removed: gone === "removed", waitsUntil: until, stopped: stopped === "missing" ? "lost" : stopped } }, 200, PRIVATE_HEADERS);
  });

  app.put("/v1/tasks/:id/model-key", async (c) => {
    const task = taskOf(c);
    const body = await json(c, modelKeyBody);
    await byClient(task, body, hashJson({ action: "model-key.put", key: body.key }));
    const { model, keys } = keyedTask(task);
    const problem = keyProblem(body.key);
    if (problem) throw new DeskError(400, "model_key_refused", `${problem} The hire's key was not changed.`);
    takeKeyCheck(limits, config.limits, { wallet: task.client }, "The hire's key was not changed.");
    const verdict = await keys.check(body.key, model.name);
    if (!verdict.ok) throw new DeskError(verdict.code === "model_key_unchecked" ? 503 : 400, verdict.code, `${verdict.detail} The hire's key was not changed.`, verdict.retryAfter);
    const stored = keys.keys.put({ kind: "quote", id: task.quote_id }, body.key);
    log.info("desk: a client stored its model key", { task: task.id });
    return c.json({ modelKey: stored }, 200, PRIVATE_HEADERS);
  });

  app.post("/v1/tasks/:id/model-key/delete", async (c) => {
    const task = taskOf(c);
    const body = await json(c, keyRemovalBody);
    await byClient(task, body, hashJson({ action: "model-key.delete" }));
    const { keys } = keyedTask(task);
    if (!keys.keys.remove({ kind: "quote", id: task.quote_id })) throw new DeskError(404, "no_model_key", "This hire holds no model key.");
    log.info("desk: a client removed its model key", { task: task.id });
    const detail = task.product === "job"
      ? "The key is deleted. If the agent is working, it stops at its next model call and delivers what it has, marked as stopped, for your reviewer to rule on. If it has not posted its bond yet, it gives the job up and your payment is credited back to you."
      : "The key is deleted. If the agent is working, it stops at its next model call, the run fails, and your payment goes back to the wallet that paid.";
    return c.json({ removed: true as const, detail }, 200, PRIVATE_HEADERS);
  });

  app.get("/v1/tasks/:id/envelope", (c) => {
    const task = taskOf(c);
    if (!task.report) throw new DeskError(404, "not_delivered", "The report is not ready yet. Follow the task until it is delivered.");
    let envelope = task.envelope;
    if (!envelope) {
      // A sealed report's envelope carries the fixed line whatever the hire's visibility. It is kept as first served,
      // so a public job's envelope served before the release keeps the line; its released report carries the summary.
      const sealed = sealedWhy(task, desk.termsOf(task), config.publicUrl) !== null;
      envelope = sealed ? envelopeOf(task.report, false, SEALED_SUMMARY) : envelopeOf(task.report, !privateHire(desk.termsOf(task)));
      store.tasks.update(task.id, { envelope });
    }
    return c.body(envelope, 200, { "content-type": "application/json; charset=utf-8", "cache-control": revisable(desk.termsOf(task)) ? "no-cache" : "public, max-age=31536000, immutable", etag: `"${keccak256(stringToBytes(envelope))}"` });
  });

  app.post("/v1/seats/:agentId/topups/:id/pay", async (c) => {
    const header = c.req.header("PAYMENT-SIGNATURE") ?? c.req.header("X-PAYMENT");
    if (!header) throw new DeskError(402, "payment_required", "Pay over x402.");
    const topup = await desk.holdTopup(topupOf(c).id, decodePaymentSignatureHeader(header).payload);
    return c.json({ topup: usage.topupView(topup, config.publicUrl) }, 202);
  });
  app.route("/v1/seats", seats.routes());
  // The agents a client can choose when quoting, with what each takes, whether it is free, its skills and its record.
  app.get("/v1/agents", (c) => c.json({ agents: roster({ store, ready: desk.agentReady, skills: (agentId) => seatSkills.record(agentId) }) }, 200, { "cache-control": "no-cache" }));
  app.route("/v1/sessions", seats.sessionRoutes());
  // How many agents can take a job hire of a given price now: what a client reads before it splits a hire.
  app.get("/v1/capacity", (c) => {
    const least = config.hire && config.hire.min > config.prices.jobMin ? config.hire.min : config.prices.jobMin;
    const raw = c.req.query("amount") ?? formatUnits(least, 6);
    if (!/^\d{1,12}(\.\d{1,6})?$/.test(raw)) throw new DeskError(400, "bad_request", 'Give amount in USDG as a decimal string, such as "100" or "12.5".');
    const amount = usdgToUnits(raw, "amount");
    const { agents, of } = desk.capacity(amount);
    return c.json(capacitySchema.parse({ amount: amount.toString(), bond: jobBond(amount, config).toString(), agents, of, min: config.hire ? config.hire.min.toString() : null, partsPerAgent: config.hire?.partsPerAgent ?? null }), 200, { "cache-control": "no-cache" });
  });
  // The report Shipped Agents' home page shows, while it stands as an example; nothing otherwise, and never a stand-in.
  app.get("/v1/featured", (c) => {
    const view = featured?.current() ?? null;
    if (!view) return c.json({ error: "not_found", detail: "This desk features no report right now." }, 404, { "cache-control": "no-cache" });
    return c.json(view, 200, { "cache-control": "public, max-age=60" });
  });
  const verify = verifier(reads);
  mountSeatSkills(app, { skills: seatSkills, db: store.db, desk: config.publicUrl, seatClient: seats.seatClient, verify, reader: seats.reader });
  mountStaged(app, { staged, reader: seats.reader });
  mountSecrets(app, { vault, db: store.db, desk: config.publicUrl, seatClient: seats.seatClient, verify });
  // The one-click link in every message's List-Unsubscribe header (RFC 8058): the recipient is never mailed again.
  app.post("/v1/mail/unsubscribe/:token", (c) => {
    if (!mail?.unsubscribe(c.req.param("token"))) throw new DeskError(404, "not_found", "That link is not one this desk sent. Reply to the message and ask to stop instead.");
    return c.json({ unsubscribed: true as const });
  });
  // The links in a client's email updates. Opening one shows what it does; only its form, posted back, does it. A
  // provider's one-click unsubscribe (RFC 8058) posts to the same address, so the link in the header stops them too.
  const noticeLink = (c: Context, kind: Parameters<typeof noticePage>[0]) => {
    const page = noticePage(kind);
    return c.html(page.html, page.status, page.headers);
  };
  if (notices) {
    app.get("/notices/confirm/:token", (c) => noticeLink(c, "confirm"));
    app.post("/notices/confirm/:token", (c) => noticeLink(c, notices.confirm(c.req.param("token")) ? "confirmed" : "gone"));
    app.get("/notices/stop/:token", (c) => noticeLink(c, "stop"));
    app.post("/notices/stop/:token", (c) => noticeLink(c, notices.stop(c.req.param("token")) ? "stopped" : "gone"));
  }
  app.get("/seats/:agentId/usage", async (c) => c.html(statementPage(await seats.statementWithTrading(await seats.reader(c, c.req.param("agentId"))), config.publicUrl), 200, STATEMENT_HEADERS));

  const gate = operatorGate(auth, log);
  app.route("/v1/ops", opsRoutes({ config, chains, store, desk, till, auth, log, holdings, usage, featured, ...ops }, gate));
  mountCatalog(app, { catalog, requireOperator: gate });

  const { agentsIndex, agentData, agentPage } = views;
  if (agentsIndex) app.get("/agents", async (c) => c.html(await agentsIndex()));
  app.get("/agents/:id/evidence.json", (c) => {
    const row = store.agents.get(c.req.param("id"));
    if (!row?.evidence) return c.json({ error: "not_found", detail: "No evidence for that agent." }, 404);
    // Served byte for byte as stored: the registry holds the keccak256 of exactly these bytes.
    return c.body(row.evidence, 200, { "content-type": "application/json; charset=utf-8" });
  });
  // Every runtime the agent recorded on the Engagement Registry, each with the transaction that recorded it: a report is
  // checked against the runtime that made it, which a release replaces as the agent's current one.
  app.get("/agents/:id/runtimes.json", (c) => {
    const id = c.req.param("id");
    if (!store.agents.get(id)) return c.json({ error: "not_found", detail: "No agent has that id." }, 404);
    const runtimes = store.agents.runtimes(id).map((r) => ({ evidenceHash: r.evidence_hash, measurement: r.measurement, tx: r.tx, block: r.block, evidence: r.evidence }));
    return c.json({ agentId: id, runtimes }, 200, { "cache-control": "no-cache" });
  });
  app.get("/agents/:id/registration.json", (c) => {
    const file = views.registration(c.req.param("id"));
    return file ? c.json(file) : c.json({ error: "not_found", detail: "No agent has that id." }, 404);
  });
  if (agentData) {
    app.get("/agents/:id/data.json", async (c) => {
      const data = await agentData(c.req.param("id"));
      return data ? c.json(data) : c.json({ error: "not_found", detail: "No agent has that id." }, 404);
    });
  }
  if (agentPage) {
    app.get("/agents/:id", async (c) => {
      const html = await agentPage(c.req.param("id"));
      return html ? c.html(html) : c.json({ error: "not_found", detail: "No agent has that id." }, 404);
    });
  }

  app.get("/.well-known/agent-card.json", (c) => c.json(views.agentCard()));
  app.get("/.well-known/agent-registration.json", (c) => c.json(views.domainRegistration()));
  app.get("/llms.txt", (c) => c.text(views.llmsTxt()));
  app.get("/skill.md", (c) => c.body(views.skillMd(), 200, { "content-type": "text/markdown; charset=utf-8" }));

  return app;
}
