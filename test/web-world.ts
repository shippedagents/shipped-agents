import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createWalletClient, getAddress, hexToString, http, isHex, numberToHex, type Hex, type PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { buildWeb } from "../ops/build-web.ts";
import { withDevWallet } from "../ops/dev-wallet.ts";
import type { MailProvider } from "../src/email.ts";
import { createScreen, type Screen } from "../src/screen.ts";
import { mountWebapp } from "../src/webapp.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";

/**
 * The desk world with the web app mounted, a browser from Playwright's cache, and an EIP-1193 wallet injected into
 * the page that signs with a viem local account and reads anvil. Pages load from http://desk.test, answered in
 * process by the desk's own app, so the policy and headers are the desk's.
 */
type Browser = import("playwright-core").Browser;
type Page = import("playwright-core").Page;

export interface TestWallet {
  account: PrivateKeyAccount;
  chainId: number;
  known: Set<number>;
  /** Methods the wallet refuses once each, as a person declining in the wallet would. */
  refuse: Set<string>;
  locked: boolean;
  /** Every request the page made of the wallet, in order. */
  calls: string[];
}

const RPC = "http://rpc.test";

export interface JobCall {
  op: string;
  args: unknown[];
}

/** The engine the browser tests run in: Chromium, or WebKit or Firefox with WEB_BROWSER=webkit or firefox. */
export const ENGINE = (() => {
  const name = process.env.WEB_BROWSER || "chromium";
  if (name !== "chromium" && name !== "webkit" && name !== "firefox") throw new Error(`WEB_BROWSER is ${name}; use chromium, webkit or firefox.`);
  return name;
})();

/** Why a browser test skips when the engine is not in Playwright's cache. */
export const MISSING = `Playwright's ${ENGINE} is not in the local cache (npx playwright-core install ${ENGINE})`;

/** Playwright's browser for ENGINE from the local cache, or null when it is not there. */
export async function launch(): Promise<Browser | null> {
  let pw: typeof import("playwright-core");
  try {
    pw = await import("playwright-core");
  } catch {
    return null;
  }
  if (!existsSync(pw[ENGINE].executablePath())) return null;
  return pw[ENGINE].launch({ headless: true });
}

const PROVIDER = `(() => {
  const listeners = {};
  const provider = {
    request: async ({ method, params }) => {
      const answer = await window.__wallet(method, params ?? []);
      if (answer && answer.error) {
        const error = new Error(answer.error.message);
        error.code = answer.error.code;
        throw error;
      }
      return answer.result;
    },
    on: (event, fn) => { (listeners[event] ??= []).push(fn); },
    removeListener: (event, fn) => { listeners[event] = (listeners[event] ?? []).filter((f) => f !== fn); },
  };
  window.__walletEmit = (event, value) => (listeners[event] ?? []).forEach((fn) => fn(value));
  const info = { uuid: "5a7a1d4e-0000-4000-8000-000000000001", name: "Test Wallet", icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAzMiAzMiI+PHJlY3Qgd2lkdGg9IjMyIiBoZWlnaHQ9IjMyIiByeD0iOCIgZmlsbD0iIzA1MDUwNiIvPjwvc3ZnPg==", rdns: "test.wallet" };
  const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
  window.addEventListener("eip6963:requestProvider", announce);
  announce();
})();`;

const bigintsOf = (types: Record<string, { name: string; type: string }[]>, primary: string, message: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const field of types[primary] ?? []) {
    const value = message[field.name];
    out[field.name] = /^u?int\d*$/.test(field.type) && (typeof value === "string" || typeof value === "number") ? BigInt(value) : value;
  }
  return out;
};

/**
 * The model the brief review reads with, as a stub: it takes every brief but one that asks for every chain, which it
 * finds too broad. The review at signing takes every brief but one that says "(declined at signing)", as a review that
 * reads the price and the terms may decline what the check before signing took.
 */
const reply = (content: string) => {
  const broad = /every chain/i.test(content);
  const answer = broad
    ? { decision: "decline", category: "too_broad", reason: "Ranking every seller on every chain is too broad for one run.", deliverable: "A ranked list of every seller.", caps: "cover" }
    : { decision: "take", category: "fits", reason: "The brief asks for a short list with sources, which a reviewer can check.", deliverable: "A list of five sellers, each with its price, what it sells and a source.", caps: "cover" };
  return { content: [{ type: "text", text: JSON.stringify(answer) }], stop_reason: "end_turn" } as unknown as BetaMessage;
};

/** With `devWallet`, the desk serves its pages as a scripted desk does: with the development wallet on that key. */
const settling = { pending: false };

export async function webWorld({ browser, jobs = [] as JobCall[], mail = null, devWallet, env = {}, runner }: { browser: Browser; jobs?: JobCall[]; mail?: MailProvider | null; devWallet?: Hex; env?: Record<string, string>; runner?: NonNullable<Parameters<typeof hireWorld>[0]>["runner"] }) {
  let screen: Screen | null = null;
  const h: HireWorld = await hireWorld({
    runner,
    // A test sets `settling.pending` to have the next payments land while their settlement reports no receipt yet.
    facilitator: (inner) => ({
      ...inner,
      async settle(payload, requirements) {
        const result = await inner.settle(payload, requirements);
        return settling.pending ? { success: false, errorReason: "settlement_pending", errorMessage: "No receipt yet.", transaction: result.transaction, network: result.network } : result;
      },
    }),
    mailProvider: mail,
    // The four settings the desk publishes mail as on with; the stand-in provider is what it sends through.
    env: { ...(mail ? { SA_EMAIL_PROVIDER: mail.name, SA_EMAIL_API_KEY: "test-mail-key", SA_EMAIL_WEBHOOK_SECRET: "test-mail-webhook-secret", SA_EMAIL_DOMAIN: "mail.agents.test" } : {}), SA_LIMITS: JSON.stringify({ ip: { burst: 5000, perMinute: 5000 }, quoteIp: { burst: 200, perMinute: 200 }, quoteClient: { burst: 200, perMinute: 200 }, briefIp: { burst: 500, perMinute: 500 }, briefClient: { burst: 500, perMinute: 500 } }), ...env },
    advise: (draft, admit) => screen!.advise(draft, admit),
    screen: async (terms) => (terms.brief.includes("(declined at signing)") ? { decision: "decline" as const, code: "not_checkable", reason: "No reviewer could check this result against the price.", deliverable: null, caps: null, by: "model" as const, retryAfter: null } : { decision: "take" as const, code: "taken", reason: "Taken.", retryAfter: null }),
  });
  screen = createScreen({ verifyForecast: null, db: new DatabaseSync(":memory:"), api: { create: async (params) => reply(String(params.messages[0]!.content)) }, policy: h.policy });
  const built = mkdtempSync(join(tmpdir(), "sa-web-"));
  await buildWeb({ out: built, jobs: "test/web-jobs.ts" });
  // Chromium keeps a page on a public origin from reaching loopback, so the page reads anvil through a stand-in host.
  const dir = devWallet ? await withDevWallet(built, `${built}-dev`, { key: devWallet, chainId: h.chains.chain.id, rpc: RPC, desk: h.config.publicUrl }) : built;
  mountWebapp(h.app, { dir, rpc: [RPC], publicUrl: h.config.publicUrl });
  const fetchApp = h.fetcher();
  const funded = new Set<string>();
  /** The price each job was funded with: the job then holds it and the agent's tenth as its bond. */
  const fundedWith = new Map<string, bigint>();
  /** Jobs calls that fail once each, as a flaky RPC would. */
  const failJobs = new Set<string>();
  /** What Shipped's registry holds for each wallet, in USDG units, as settled jobs credit it. */
  const owed = new Map<string, bigint>();

  const answerJobs = async (op: string, args: unknown[]): Promise<unknown> => {
    jobs.push({ op, args });
    if (failJobs.delete(op)) throw new Error("The RPC endpoint did not answer.");
    const id = String(args[0]);
    if (op === "get") return { id, funded: funded.has(id), escrow: funded.has(id) ? String((fundedWith.get(id) ?? 10_000_000n) * 11n / 10n) : "0", state: funded.has(id) ? "in_progress" : "awaiting_funds" };
    if (op === "check") return { ok: true, problems: [] };
    if (op === "fund") {
      funded.add(id);
      fundedWith.set(id, BigInt((args[1] as { amount: string | bigint }).amount));
      h.fundJob();
      const task = h.store.tasks.inState("awaiting_funds").find((t) => t.job_id === id);
      if (task) h.store.tasks.move(task.id, "awaiting_funds", "working");
      return { id, tx: { hash: `0x${"ab".repeat(32)}` }, amount: String((args[1] as { amount: string }).amount) };
    }
    if (op === "accept") return { id, tx: { hash: `0x${"cd".repeat(32)}` } };
    if (op === "reject") return { id, tx: { hash: `0x${"ef".repeat(32)}` } };
    if (op === "owed") return String(owed.get(getAddress(id)) ?? 0n);
    if (op === "collect") {
      owed.delete(getAddress(id));
      return { tx: { hash: `0x${"0c".repeat(32)}` } };
    }
    throw new Error(`no such jobs call: ${op}`);
  };

  async function walletFor(page: Page, wallet: TestWallet) {
    const writes = createWalletClient({ account: wallet.account, chain: h.chains.chain, transport: http(h.w.url) });
    await page.exposeBinding("__wallet", async (_source, method: string, params: unknown[]) => {
      wallet.calls.push(method);
      if (wallet.refuse.has(method)) {
        wallet.refuse.delete(method);
        return { error: { code: 4001, message: "User rejected the request." } };
      }
      const accounts = wallet.locked ? [] : [wallet.account.address.toLowerCase()];
      switch (method) {
        case "eth_requestAccounts":
          if (wallet.locked) return { error: { code: 4001, message: "User rejected the request." } };
          return { result: accounts };
        case "eth_accounts":
          return { result: accounts };
        case "eth_chainId":
          return { result: numberToHex(wallet.chainId) };
        case "wallet_switchEthereumChain": {
          const id = Number.parseInt((params[0] as { chainId: string }).chainId, 16);
          if (!wallet.known.has(id)) return { error: { code: 4902, message: "Unrecognized chain ID." } };
          wallet.chainId = id;
          await page.evaluate(`window.__walletEmit("chainChanged", "${numberToHex(id)}")`);
          return { result: null };
        }
        case "wallet_addEthereumChain":
          wallet.known.add(Number.parseInt((params[0] as { chainId: string }).chainId, 16));
          return { result: null };
        case "personal_sign": {
          const [data, from] = params as [Hex, string];
          if (getAddress(from) !== wallet.account.address) return { error: { code: 4100, message: "Not this account." } };
          return { result: await wallet.account.signMessage({ message: isHex(data) ? { raw: data } : hexToString(data as Hex) }) };
        }
        case "eth_signTypedData_v4": {
          const [from, json] = params as [string, string];
          if (getAddress(from) !== wallet.account.address) return { error: { code: 4100, message: "Not this account." } };
          const typed = JSON.parse(json) as { domain: Record<string, unknown>; types: Record<string, { name: string; type: string }[]>; primaryType: string; message: Record<string, unknown> };
          if (Number(typed.domain.chainId) !== wallet.chainId) return { error: { code: -32603, message: `Provided chainId ${typed.domain.chainId} must match the active chainId ${wallet.chainId}` } };
          const { EIP712Domain: _, ...types } = typed.types;
          return { result: await wallet.account.signTypedData({ domain: { ...typed.domain, chainId: Number(typed.domain.chainId) } as never, types, primaryType: typed.primaryType, message: bigintsOf(types, typed.primaryType, typed.message) as never }) };
        }
        case "eth_sendTransaction": {
          const tx = params[0] as { to: Hex; data?: Hex; value?: Hex };
          return { result: await writes.sendTransaction({ account: wallet.account, chain: h.chains.chain, to: tx.to, data: tx.data, value: tx.value ? BigInt(tx.value) : undefined }) };
        }
        default: {
          const response = await fetch(h.w.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
          const answer = (await response.json()) as { result?: unknown; error?: { code: number; message: string } };
          return answer.error ? { error: answer.error } : { result: answer.result };
        }
      }
    });
    await page.addInitScript(PROVIDER);
  }

  /** A page wired to the desk, in a new browser context or another tab of `tab`'s. */
  async function open({ wallet, width = 1440, height = 1000, tab, motion = "reduce" }: { wallet?: TestWallet; width?: number; height?: number; tab?: Awaited<ReturnType<Browser["newContext"]>>; motion?: "reduce" | "no-preference" } = {}) {
    const context = tab ?? (await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, reducedMotion: motion }));
    const page = await context.newPage();
    const problems: string[] = [];
    page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
    // What the page still has on the way. WebKit refuses a request a page starts while it is being left, and Firefox
    // reports a module whose load the leaving cuts short as failing its integrity check, each with a console error, so a
    // test leaves a page only once it has settled, as a person reads a page that has finished loading.
    let inflight = 0;
    let moved = Date.now();
    page.on("request", () => void (inflight++, (moved = Date.now())));
    const ended = () => void (inflight--, (moved = Date.now()));
    page.on("requestfinished", ended);
    page.on("requestfailed", ended);
    /** Resolves once the page has had nothing on the way for `quiet` ms. */
    const settled = async (quiet = 500) => {
      const until = Date.now() + 20_000;
      while (inflight > 0 || Date.now() - moved < quiet) {
        if (Date.now() > until) throw new Error(`The page still had ${inflight} requests on the way after 20 seconds.`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    // Every way a test leaves a page waits for it to settle first, so no test can leave one mid-load.
    const leaving = async () => {
      if (page.url() !== "about:blank") await settled();
    };
    const { goto, reload, goBack, goForward } = { goto: page.goto.bind(page), reload: page.reload.bind(page), goBack: page.goBack.bind(page), goForward: page.goForward.bind(page) };
    page.goto = async (url, options) => (await leaving(), goto(url, options));
    page.reload = async (options) => (await leaving(), reload(options));
    page.goBack = async (options) => (await leaving(), goBack(options));
    page.goForward = async (options) => (await leaving(), goForward(options));
    // The browser logs every non-2xx response; a 402 before an x402 payment and a 404 for evidence a dev desk lacks are expected.
    page.on("console", (message) => {
      const text = message.text();
      // Firefox reports a font load cut short by the next page as an error (NS_BINDING_ABORTED); the page lost nothing.
      const cut = text.includes("downloadable font: download failed") && text.includes("status=2152398850");
      if (message.type() === "error" && !text.startsWith("Failed to load resource") && !text.includes("Cross-Origin-Opener-Policy") && !cut) problems.push(`console: ${text}`);
    });
    await page.route("http://desk.test/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === "/__test/jobs") {
        const { op, args } = JSON.parse(request.postData() ?? "{}") as JobCall;
        try {
          return await route.fulfill({ json: { result: await answerJobs(op, args) } });
        } catch (error) {
          return route.fulfill({ json: { error: (error as Error).message } });
        }
      }
      const headers = { ...request.headers() };
      delete headers["accept-encoding"];
      const method = request.method();
      const response = await fetchApp(new Request(request.url(), { method, headers, body: method === "GET" || method === "HEAD" ? undefined : request.postDataBuffer() }));
      // This desk has no model key, yet it takes work: its brief review is the test's own. Its settings say so.
      if (url.pathname === "/v1/config" && response.ok) return route.fulfill({ json: { ...((await response.json()) as object), takesWork: true } });
      // Never kept in the browser's cache, so every load of an asset comes through this route.
      await route.fulfill({ status: response.status, headers: { ...Object.fromEntries(response.headers), "cache-control": "no-store" }, body: Buffer.from(await response.arrayBuffer()) });
    });
    await page.route(`${RPC}/**`, async (route) => {
      const request = route.request();
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "POST" } });
      const response = await fetch(h.w.url, { method: "POST", headers: { "content-type": "application/json" }, body: request.postDataBuffer() });
      await route.fulfill({ status: response.status, headers: { "content-type": "application/json", "access-control-allow-origin": "*" }, body: Buffer.from(await response.arrayBuffer()) });
    });
    if (wallet) await walletFor(page, wallet);
    return { page, context, problems, settled };
  }

  /** A wallet holding `usdgUnits` of USDG and gas, on the desk's chain unless `chainId` says otherwise. */
  const wallet = async ({ usdgUnits = 0n, chainId = 31337 }: { usdgUnits?: bigint; chainId?: number } = {}): Promise<TestWallet> => {
    const account = privateKeyToAccount(generatePrivateKey());
    if (usdgUnits > 0n) await h.mint(account.address, usdgUnits);
    return { account, chainId, known: new Set([chainId]), refuse: new Set(), locked: false, calls: [] };
  };

  return {
    ...h,
    settling,
    dir,
    open,
    wallet,
    jobs,
    failJobs,
    owed,
    stop: async () => {
      await h.stop();
      for (const path of new Set([built, dir])) rmSync(path, { recursive: true, force: true });
    },
  };
}

export type WebWorld = Awaited<ReturnType<typeof webWorld>>;
