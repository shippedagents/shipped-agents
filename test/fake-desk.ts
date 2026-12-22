import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { decodeFunctionData, encodeFunctionResult, getAddress, isAddressEqual, verifyTypedData, type Address, type Hex, type LocalAccount } from "viem";
import { USDG } from "@shippedcalls/sdk";
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader } from "@x402/core/http";
import { draftRequest } from "../src/briefs.ts";
import { DEV_PRICES, loadConfig, publicView } from "../src/config.ts";
import { quoteView, type QuoteView, type TaskView } from "../src/hiring.ts";
import { buildQuote, QuoteError, quoteRequest, type Quote } from "../src/quote.ts";
import { engagementRegistryAbi } from "../src/abi/engagement-registry.ts";
import { IDENTITY_REGISTRY } from "../src/chain.ts";
import { engagementTypedData, identityAbi } from "../src/registry.ts";

export const REGISTRY: Address = "0x1111111111111111111111111111111111111111";
export const TILL: Address = "0x7111111111111111111111111111111111111117";
export const PROVIDER: Address = "0x00000000000000000000000000000000000000d1";
export const AGENT_WALLET: Address = "0x00000000000000000000000000000000000000a1";
export const SPECIALIST_WALLET: Address = "0x00000000000000000000000000000000000000a2";

export interface Requirement {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: Record<string, unknown>;
}

/** Ways a test makes the desk misbehave. Each returns what the desk serves in place of the honest answer. */
export interface Tamper {
  config?: (config: Record<string, unknown>) => Record<string, unknown>;
  view?: (view: QuoteView, quote: Quote) => QuoteView;
  document?: (document: string) => string;
  fund?: (fund: NonNullable<TaskView["fund"]>) => NonNullable<TaskView["fund"]>;
  requirement?: (requirement: Requirement) => Requirement;
  /** Answers a request before the desk does, for transport failures and rate limits. */
  intercept?: (request: Request) => Response | Promise<Response> | null | undefined;
  /** The public catalog as served: every skill a quote has named, listed at version 3. */
  catalog?: (products: CatalogListing[]) => CatalogListing[];
}

/** A product as `GET /v1/catalog` lists it, as far as the client reads it. */
export interface CatalogListing {
  id: string;
  version: number;
  skill: { name: string; version: string; hash: string; hosts: string[] };
}

/**
 * A desk in miniature for the client's unit tests: real quotes, terms, typed data and x402 requirements from the
 * desk's own builders, served over a fetch function the test can make lie.
 */
export function fakeDesk({ chainId = 4663, till = TILL, env = {}, invited = false }: { chainId?: number; till?: Address | null; env?: Record<string, string>; invited?: boolean } = {}) {
  const config = loadConfig({ ...DEV_PRICES, SA_COUNCIL_READS_STEP_ONE: "1", SA_PUBLIC_URL: "https://desk.test", SA_ENGAGEMENT_REGISTRY: REGISTRY, SA_CHAIN_ID: String(chainId), SA_REVENUE_WALLET: "0x00000000000000000000000000000000000000e1", ...env });
  const quotes = new Map<string, Quote>();
  const tasks = new Map<string, TaskView>();
  const byQuote = new Map<string, string>();
  const payments: { quoteId: string; authorization: Record<string, string> }[] = [];
  const envelopes = new Map<string, string>();
  const requests: Request[] = [];
  const tamper: Tamper = {};
  const listed = new Set<string>();
  let clock = () => Math.floor(Date.now() / 1000);

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const refuse = (status: number, error: string, detail: string, headers: Record<string, string> = {}) => json({ error, detail }, status, headers);

  function task(quote: Quote, state: TaskView["state"]): TaskView {
    const known = byQuote.get(quote.terms.quoteId);
    if (known) return tasks.get(known)!;
    const id = randomUUID();
    const view: TaskView = {
      id,
      product: quote.terms.product,
      state,
      agentId: quote.terms.agentId,
      client: quote.terms.client,
      engagementId: "5",
      jobId: quote.terms.product === "job" ? "77" : null,
      error: null,
      notice: null,
      visibility: quote.terms.visibility,
      status: `https://desk.test/v1/tasks/${id}`,
      report: null,
      envelope: null,
      payment: null,
      fund: null,
      ...(quote.terms.product === "job" && quote.terms.review ? { review: { workerBond: quote.terms.review.workerBond, reviewerFee: quote.terms.review.reviewerFee } } : {}),
      updatedAt: clock(),
    };
    tasks.set(id, view);
    byQuote.set(quote.terms.quoteId, id);
    return view;
  }

  const signedBy = async (quote: Quote, signature: string) =>
    verifyTypedData({ address: quote.terms.client, ...engagementTypedData(chainId, REGISTRY, quote.message), signature: signature as Hex } as never).catch(() => false);

  async function handle(request: Request): Promise<Response> {
    requests.push(request.clone());
    const early = await tamper.intercept?.(request);
    if (early) return early;
    const url = new URL(request.url);
    const path = url.pathname;
    const body = request.method === "GET" ? null : ((await request.json().catch(() => null)) as Record<string, unknown> | null);
    if (path === "/agents/13/data.json") return json({ agentId: "13", identity: { wallet: SPECIALIST_WALLET } });
    if (path === "/v1/catalog") {
      const products = [...listed].map((id): CatalogListing => ({ id, version: 3, skill: { name: id, version: "1.2.0", hash: `0x${"5a".repeat(32)}`, hosts: [] } }));
      return json({ order: "name", products: tamper.catalog ? tamper.catalog(products) : products });
    }
    if (path === "/v1/config") return json((tamper.config ?? ((c) => c))({ ...publicView(config), ...(till ? { till } : {}) }));
    if (path === "/v1/briefs/check" && request.method === "POST") {
      const parsed = draftRequest.safeParse(body);
      if (!parsed.success) return refuse(400, "bad_request", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
      return json({ decision: "accepted", code: "rules_passed", reason: "The brief passes the desk's fixed rules.", change: null, deliverable: null, by: "rules", complete: true, unreviewed: { code: "scripted", reason: "A scripted desk reviews with its fixed rules alone.", retryAfter: null } });
    }
    if (path === "/v1/quotes" && request.method === "POST") {
      const parsed = quoteRequest.safeParse(body);
      if (!parsed.success) return refuse(400, "bad_request", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
      let quote: Quote;
      try {
        // Every catalog skill this stand-in desk is asked for is listed at version 3.
        const pins = (parsed.data.skills ?? []).map((id) => ({ id, version: 3, skillVersion: "1.2.0", hash: `0x${"5a".repeat(32)}` }));
        for (const pin of pins) listed.add(pin.id);
        // A model key sent is taken as the desk takes a checked one: the hire runs on it, and the terms say so.
        const model = typeof parsed.data.modelKey === "string" ? { provider: "anthropic" as const, key: "client" as const, name: config.model.name } : null;
        // With `invited`, every client is on the invite list, as on a desk that is invite only.
        const single = invited && parsed.data.product === "job" && parsed.data.parts === undefined && parsed.data.subagents !== true && (parsed.data.visibility ?? "parties") === "parties";
        quote = buildQuote(parsed.data, { config, provider: PROVIDER, agentId: 12n, agentWallet: AGENT_WALLET, specialistWallet: SPECIALIST_WALLET, now: clock(), registry: REGISTRY, pins, model, single });
      } catch (error) {
        if (error instanceof QuoteError) return refuse(400, error.code, error.message);
        throw error;
      }
      quotes.set(quote.terms.quoteId, quote);
      const view = quoteView(quote, config);
      return json(tamper.view ? tamper.view(view, quote) : view, 201);
    }
    const terms = /^\/v1\/terms\/(0x[0-9a-f]{64})$/i.exec(path);
    if (terms) {
      const quote = [...quotes.values()].find((q) => q.termsHash.toLowerCase() === terms[1]!.toLowerCase());
      if (!quote) return refuse(404, "not_found", "No terms have that hash.");
      return new Response(tamper.document ? tamper.document(quote.document) : quote.document, { headers: { "content-type": "application/json" } });
    }
    const step = /^\/v1\/quotes\/([0-9a-f-]{36})\/(accept|pay)$/.exec(path);
    if (step) {
      const quote = quotes.get(step[1]!);
      if (!quote) return refuse(404, "unknown_quote", "No quote has that id.");
      if (!(await signedBy(quote, String(body?.signature)))) return refuse(401, "bad_signature", "The signature is not the client's over this quote.");
      if (step[2] === "accept") {
        const view = task(quote, "awaiting_funds");
        const review = quote.terms.review!;
        const later = review.bondAfterFunding ? { bondAfterFunding: true, silenceReturnsBond: Boolean(review.silenceSplitBps), ...(review.fundBy ? { fundBy: review.fundBy } : {}) } : {};
        const fund = { jobId: "77", agreement: { amount: quote.terms.price.amount, reviewers: [review.reviewer], worker: quote.terms.agentWallet, notAfter: quote.terms.deadline!, maxReviewerFee: review.reviewerFee, minWorkerBond: review.workerBond, ...later }, how: "Check the job against the agreement and fund its price." };
        view.fund = tamper.fund ? tamper.fund(fund) : fund;
        return json({ task: view, fund: view.fund }, 201);
      }
      const prior = byQuote.get(quote.terms.quoteId);
      if (prior) return json({ task: tasks.get(prior) }, 200);
      const header = request.headers.get("payment-signature");
      const requirement: Requirement = { scheme: "exact", network: `eip155:${chainId}`, asset: USDG, amount: quote.terms.price.amount, payTo: till ?? TILL, maxTimeoutSeconds: 300, extra: { name: "Global Dollar", version: "1" } };
      const offered = tamper.requirement ? tamper.requirement(requirement) : requirement;
      if (!header) {
        // As the x402 middleware answers: with an error even when no payment was sent.
        const required = { x402Version: 2, error: "Payment required", resource: { url: request.url, description: "Shipped Agents", mimeType: "application/json" }, accepts: [offered] };
        return json({}, 402, { "payment-required": encodePaymentRequiredHeader(required as never) });
      }
      const payload = decodePaymentSignatureHeader(header).payload as { authorization: Record<string, string> };
      payments.push({ quoteId: quote.terms.quoteId, authorization: payload.authorization });
      return json({ task: task(quote, "paying") }, 202);
    }
    const held = /^\/v1\/quotes\/([0-9a-f-]{36})$/.exec(path);
    if (held && request.method === "GET") {
      const quote = quotes.get(held[1]!);
      if (!quote) return refuse(404, "unknown_quote", "No quote has that id. Ask for a quote first.");
      const taskId = byQuote.get(held[1]!);
      return json({ quote: quoteView(quote, config), status: taskId ? "accepted" : "open", task: taskId ? tasks.get(taskId) : null });
    }
    const sealed = /^\/v1\/tasks\/([0-9a-f-]{36})\/envelope$/.exec(path);
    if (sealed) {
      const envelope = envelopes.get(sealed[1]!);
      return envelope ? new Response(envelope, { headers: { "content-type": "application/json" } }) : refuse(404, "not_delivered", "The report is not ready yet.");
    }
    const read = /^\/v1\/tasks\/([0-9a-f-]{36})$/.exec(path);
    if (read) {
      const view = tasks.get(read[1]!);
      return view ? json(view) : refuse(404, "not_found", "No task has that id.");
    }
    return refuse(404, "not_found", `Nothing at ${path}.`);
  }

  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => handle(new Request(input, init))) as typeof fetch;

  return {
    config,
    quotes,
    tasks,
    payments,
    envelopes,
    requests,
    tamper,
    fetch: fetcher,
    setClock: (fn: () => number) => {
      clock = fn;
    },
  };
}

/** A local account that records what it is asked to sign. */
export function recording(account: LocalAccount) {
  const signed: unknown[] = [];
  const wallet: LocalAccount = {
    ...account,
    signMessage: async (args) => {
      signed.push(args);
      return account.signMessage(args);
    },
    signTypedData: async (args) => {
      signed.push(args);
      return account.signTypedData(args as never);
    },
  };
  return { wallet, signed, address: getAddress(account.address) };
}

/**
 * A chain node in miniature for the reads a client makes of the registries: the Engagement Registry at REGISTRY names
 * the identity registry, which names each agent's wallet as `wallets` gives it. Anything else is an error.
 */
export async function registryNode(wallets: Record<string, Address> = { "12": AGENT_WALLET, "13": SPECIALIST_WALLET }) {
  const answer = ({ id, method, params }: { id: number; method: string; params: [{ to: Address; data: Hex }] }) => {
    if (method === "eth_chainId") return { jsonrpc: "2.0", id, result: "0x122f" };
    if (method !== "eth_call") return { jsonrpc: "2.0", id, error: { code: -32601, message: "not served" } };
    const { to, data } = params[0];
    if (isAddressEqual(to, REGISTRY)) {
      const call = decodeFunctionData({ abi: engagementRegistryAbi, data });
      if (call.functionName === "getIdentityRegistry") return { jsonrpc: "2.0", id, result: encodeFunctionResult({ abi: engagementRegistryAbi, functionName: "getIdentityRegistry", result: IDENTITY_REGISTRY }) };
    }
    if (isAddressEqual(to, IDENTITY_REGISTRY)) {
      const call = decodeFunctionData({ abi: identityAbi, data });
      if (call.functionName === "getAgentWallet") {
        const wallet = wallets[String(call.args[0])] ?? "0x0000000000000000000000000000000000000000";
        return { jsonrpc: "2.0", id, result: encodeFunctionResult({ abi: identityAbi, functionName: "getAgentWallet", result: wallet }) };
      }
    }
    return { jsonrpc: "2.0", id, error: { code: 3, message: "execution reverted" } };
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const request = JSON.parse(body);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(Array.isArray(request) ? request.map(answer) : answer(request)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, wallets, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
