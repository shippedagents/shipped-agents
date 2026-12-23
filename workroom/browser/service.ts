import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, errors, type Browser, type BrowserContext, type Locator, type Page, type Request } from "playwright-core";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { z } from "zod";
import { browserActionSchema, LISTED_MAX, SESSIONS_MAX, SNAPSHOT_CHARS, VIEWPORTS, type BROWSER_ERRORS, type BrowserAction, type BrowserResult, type Target } from "../../src/runner/browser.ts";
import { SECRET_NAME, SITES_MAX } from "../../src/runner/wire.ts";
import { patternsOf, scrubText, type Pattern } from "../scrub.ts";
import { CAPTCHA, fillRefusal, pressRefusal, selectRefusal, type Field } from "./conduct.ts";
import { Evidence } from "./evidence.ts";
import { answer, BINDING, freshWallet, providerScript, type WalletState } from "./wallet.ts";

/**
 * The browser service of a runner workroom: Playwright driving headless Chromium for the agent's browser actions
 * (src/runner/browser.ts). It runs as the VM's browser uid, takes its actions from the supervisor alone, and keeps
 * every step's evidence in /evidence, which the job cannot write.
 */

export const configSchema = z.strictObject({
  sites: z.array(z.string()).max(SITES_MAX),
  /** The forwarder to the runner's allow-list proxy, or null: a workroom without network, where every request fails. */
  proxy: z.string().nullable(),
  secrets: z.record(z.string().regex(SECRET_NAME), z.string()),
  evidence: z.string().min(1),
});
export type Config = z.infer<typeof configSchema>;

type Code = (typeof BROWSER_ERRORS)[number];
type Problem = { code: Code; message: string };
type Viewport = keyof typeof VIEWPORTS;
type Storage = Awaited<ReturnType<BrowserContext["storageState"]>>;
type Item<K extends "console" | "failed" | "blocked" | "wallet"> = BrowserResult[K][number];

/** An action the browser will not take, or could not, by one of the result's error codes. */
export class Stop extends Error {
  readonly code: Code;
  constructor(code: Code, message: string) {
    super(message);
    this.code = code;
  }
}

interface Session {
  name: string;
  viewport: Viewport;
  context: BrowserContext;
  /** The page the session opened with, whose video is the session's. */
  main: Page;
  /** The page actions go to: a popup on one of the sites while it is open, the main page otherwise. */
  page: Page;
  wallet: WalletState | null;
  videoDir: string;
  /** The HTTP status of the last navigation of the page in this step. */
  status: number | null;
  console: Item<"console">[];
  failed: Item<"failed">[];
  blocked: Item<"blocked">[];
  calls: Item<"wallet">[];
}

/** How long an action may wait for the page to finish loading after it, within its time, before the step's evidence. */
const SETTLE_MS = 5_000;
const IDLE_MS = 1_500;
const POPUP_MS = 250;
/** Of an action's timeout, what is kept back for its screenshot, snapshot and checks. */
const EVIDENCE_MS = 10_000;

/** A Chrome of this version on Android or Linux, as Chrome's own reduced user agent string names it. */
const userAgent = (viewport: Viewport, major: string) =>
  viewport === "phone"
    ? `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`
    : `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;

/** The host of an http or https URL, or null for any other. */
export function hostOf(url: string): string | null {
  if (!URL.canParse(url)) return null;
  const parsed = new URL(url);
  return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.hostname : null;
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** A step's evidence is kept short: the newest LISTED_MAX of each list. */
function listed<T>(list: T[], item: T) {
  list.push(item);
  if (list.length > LISTED_MAX) list.shift();
}

/** The snapshot as the result carries it: cut at SNAPSHOT_CHARS with a line saying so. */
export const snapshotOf = (text: string) => (text.length > SNAPSHOT_CHARS ? `${text.slice(0, SNAPSHOT_CHARS)}\n[cut at ${SNAPSHOT_CHARS} characters]` : text);

/** How an action's timeout splits: the action itself, and what is left for its evidence. */
export function budgetOf(timeoutMs: number): { action: number; evidence: number } {
  const evidence = Math.min(EVIDENCE_MS, Math.floor(timeoutMs / 2));
  return { action: Math.max(1_000, timeoutMs - evidence), evidence };
}

const describeTarget = (target: Target) => ("role" in target ? `the ${target.role}${target.name ? ` named ${JSON.stringify(target.name)}` : ""}` : "label" in target ? `the label ${JSON.stringify(target.label)}` : "text" in target ? `the text ${JSON.stringify(target.text)}` : `the selector ${JSON.stringify(target.selector)}`);

function locate(page: Page, target: Target): Locator {
  if ("role" in target) return page.getByRole(target.role as Parameters<Page["getByRole"]>[0], target.name === undefined ? {} : { name: target.name });
  if ("label" in target) return page.getByLabel(target.label);
  if ("text" in target) return page.getByText(target.text);
  return page.locator(target.selector);
}

// Scripts that run in the page. They are plain JavaScript: this project's types describe Node, not the DOM.

const FIELD = new Function(
  "el",
  `return { tag: el.tagName.toLowerCase(), type: (el.getAttribute("type") || "").toLowerCase(), autocomplete: (el.getAttribute("autocomplete") || "").toLowerCase(), name: el.getAttribute("name") || "", id: el.id || "" };`,
) as (el: unknown) => Field;

const FOCUSED = `(() => {
  const el = document.activeElement;
  if (!el || el === document.body || el.tagName === "IFRAME") return null;
  return { tag: el.tagName.toLowerCase(), type: (el.getAttribute("type") || "").toLowerCase(), autocomplete: (el.getAttribute("autocomplete") || "").toLowerCase(), name: el.getAttribute("name") || "", id: el.id || "" };
})()`;

/** Whether a click on the element would land in a captcha frame: the frame itself, or one drawn over its middle. */
const IN_CAPTCHA = new Function(
  "el",
  "pattern",
  `const captcha = new RegExp(pattern, "i");
  const framed = (node) => !!node && node.tagName === "IFRAME" && captcha.test(node.src || "");
  if (framed(el)) return true;
  const box = el.getBoundingClientRect();
  return framed(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));`,
) as (el: unknown, pattern: string) => boolean;

/** The four checks: horizontal overflow, broken images, tap targets under 44 by 44 CSS pixels on a phone, and a captcha. */
const checksScript = (phone: boolean) => `(() => {
  const captcha = new RegExp(${JSON.stringify(CAPTCHA.source)}, "i");
  // Against the layout viewport, which a mobile browser's zoom leaves alone: innerWidth grows when it zooms out to fit.
  const overflowX = Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0) > document.documentElement.clientWidth;
  const brokenImages = [...document.images].filter((img) => img.complete && img.naturalWidth === 0 && (img.currentSrc || img.getAttribute("src"))).length;
  const visible = (el) => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const smallTargets = ${phone}
    ? [...document.querySelectorAll("a[href], button, input:not([type=hidden]), select, textarea, [role=button], [role=link]")].filter((el) => {
        if (!visible(el)) return false;
        const box = el.getBoundingClientRect();
        return box.width < 44 || box.height < 44;
      }).length
    : null;
  const found = [...document.querySelectorAll("iframe[src], script[src]")].some((el) => captcha.test(el.src));
  return { overflowX, brokenImages, smallTargets, captcha: found };
})()`;

const NO_CHECKS: BrowserResult["checks"] = { overflowX: false, brokenImages: 0, smallTargets: null, captcha: false };

/**
 * The page a navigation request is for, or null for a popup's first navigation, which comes before Playwright has its
 * page and makes request.frame() throw to say so.
 */
function pageOf(request: Request): Page | null {
  try {
    return request.frame().page();
  } catch (error) {
    if ((error as Error).message.startsWith("Frame for this navigation request is not available")) return null;
    throw error;
  }
}

/** A new popup's page, once Playwright has it, waited for up to two seconds. */
async function popupOf(request: Request): Promise<Page | null> {
  for (const until = Date.now() + 2_000; Date.now() < until; await new Promise((resolve) => setTimeout(resolve, 25))) {
    const page = pageOf(request);
    if (page) return page;
  }
  return null;
}

/** A timeout while the page settles is no error: the step's evidence shows the page as it stands. */
const stillLoading = (error: unknown) => {
  if (!(error instanceof errors.TimeoutError)) throw error;
};

function problemOf(error: unknown): Problem {
  const message = (error as Error)?.message?.split("\n")[0] ?? String(error);
  if (error instanceof Stop) return { code: error.code, message: error.message };
  if (error instanceof errors.TimeoutError) return { code: "timeout", message: "The action did not finish in its time." };
  if (/net::ERR_|NS_ERROR_/.test(message)) return { code: "navigation", message: cut(`The page did not load: ${message.replace(/^.*?(net::ERR_\w+).*$/, "$1")}.`, 500) };
  if (/closed/i.test(message)) return { code: "browser_failed", message: "The page closed during the action." };
  return { code: "browser_failed", message: cut(message, 500) };
}

export class Service {
  readonly address: `0x${string}`;
  readonly #account: PrivateKeyAccount;
  readonly #browser: Browser;
  readonly #config: Config;
  readonly #patterns: Pattern[];
  readonly #evidence: Evidence;
  readonly #sessions = new Map<string, Session>();
  /** What the last closed session of each viewport left: its storage, and the origins its wallet was connected to. */
  readonly #returning = new Map<Viewport, { storage: Storage; connected: Set<string> }>();
  readonly #major: string;
  #step = 0;
  #walletShown = false;

  private constructor(config: Config, browser: Browser) {
    this.#config = config;
    this.#browser = browser;
    this.#patterns = patternsOf(config.secrets);
    this.#evidence = new Evidence(config.evidence);
    // The test wallet's key: made here, held in this process's memory alone, gone when it ends.
    this.#account = privateKeyToAccount(generatePrivateKey());
    this.address = this.#account.address;
    this.#major = browser.version().split(".")[0] ?? "0";
  }

  static async start(config: Config): Promise<Service> {
    // Chromium's own sandbox needs user namespaces, which the VM turns off for the job's commands. The browser runs as
    // its own uid in a VM that serves one hire and is gone at its end, and its pages are that hire's proven sites.
    const browser = await chromium.launch({ headless: true, chromiumSandbox: false, timeout: 60_000, ...(config.proxy ? { proxy: { server: config.proxy } } : {}) });
    return new Service(config, browser);
  }

  #scrub(text: string) {
    return scrubText(text, this.#patterns);
  }

  /** One action, and its result. It never throws: what went wrong is in the result's error. */
  async run(raw: unknown, timeoutMs: number): Promise<BrowserResult> {
    const step = ++this.#step;
    const parsed = browserActionSchema.safeParse(raw);
    if (!parsed.success) {
      const problem: Problem = { code: "refused", message: cut(`The browser does not take that action: ${parsed.error.issues[0]?.message ?? "it is not one of its actions"}.`, 500) };
      this.#evidence.log({ step, kind: "error", ...problem });
      return this.#bare(step, null, problem);
    }
    const action = parsed.data;
    this.#evidence.log({ step, kind: "action", ...this.#described(action) });
    if (action.action === "finish") return this.#finish(step);
    const budget = budgetOf(timeoutMs);
    if (action.action === "open") return this.#open(step, action, budget);
    const session = this.#sessions.get(action.session);
    if (!session) return this.#bare(step, action.session, { code: "no_session", message: `No session is named ${action.session}. Open it first.` });
    session.status = null;
    let problem: Problem | null = null;
    try {
      if (action.action !== "close") await this.#act(session, action, Date.now() + budget.action);
    } catch (error) {
      problem = problemOf(error);
    }
    const result = await this.#observe(step, session, problem, budget.evidence);
    if (action.action === "close") result.video = await this.#end(session);
    return result;
  }

  /** The action as the log keeps it: a secret by its name, typed text scrubbed. */
  #described(action: BrowserAction): Record<string, unknown> {
    if (action.action === "fill" && action.text !== undefined) return { ...action, text: this.#scrub(action.text) };
    return { ...action };
  }

  async #open(step: number, action: Extract<BrowserAction, { action: "open" }>, budget: { action: number; evidence: number }): Promise<BrowserResult> {
    const { session: name, viewport } = action;
    if (this.#sessions.has(name)) return this.#bare(step, name, { code: "session_open", message: `A session named ${name} is open already. Close it first, or open another name.` });
    if (this.#sessions.size >= SESSIONS_MAX) return this.#bare(step, name, { code: "sessions_full", message: `${SESSIONS_MAX} sessions are open, the most at once. Close one first.` });
    const returning = action.visit === "returning" ? this.#returning.get(viewport) : undefined;
    if (action.visit === "returning" && !returning) return this.#bare(step, name, { code: "refused", message: `No ${viewport} session has closed yet, so there is no returning visit to start. Open and close a first visit, then open a returning one.` });
    const host = hostOf(action.url);
    if (!host || !this.#config.sites.includes(host)) return this.#bare(step, name, { code: "blocked", message: this.#offSite(host, action.url) });
    const device = VIEWPORTS[viewport];
    const deadline = Date.now() + budget.action;
    const videoDir = mkdtempSync(join(tmpdir(), "sa-video-"));
    const context = await this.#browser.newContext({
      viewport: { width: device.width, height: device.height },
      deviceScaleFactor: device.deviceScaleFactor,
      isMobile: device.isMobile,
      hasTouch: device.hasTouch,
      userAgent: userAgent(viewport, this.#major),
      acceptDownloads: false,
      recordVideo: { dir: videoDir },
      ...(returning ? { storageState: returning.storage } : {}),
    });
    const page = await context.newPage();
    const session: Session = { name, viewport, context, main: page, page, wallet: action.wallet ? { ...freshWallet(), connected: new Set(returning?.connected ?? []) } : null, videoDir, status: null, console: [], failed: [], blocked: [], calls: [] };
    this.#sessions.set(name, session);
    await this.#watch(session);
    if (session.wallet) {
      this.#walletShown = true;
      await context.exposeBinding(BINDING, (source, call: unknown) => this.#walletCall(session, source.frame.url(), call));
      await context.addInitScript(providerScript(randomUUID()));
    }
    let problem: Problem | null = null;
    try {
      await this.#navigate(session, action.url, deadline);
    } catch (error) {
      problem = problemOf(error);
    }
    return this.#observe(step, session, problem, budget.evidence);
  }

  #offSite(host: string | null, url: string) {
    return `${host ?? cut(this.#scrub(url), 200)} is not one of this hire's sites, so the browser does not open it as a page.`;
  }

  /** Every request, console line and page of the session's context, into its lists and the log. */
  async #watch(session: Session) {
    const { context } = session;
    const log = (kind: string, entry: Record<string, unknown>) => this.#evidence.log({ step: this.#step, session: session.name, kind, ...entry });
    /** Navigations listed as blocked, which closing their popup would list as failed too. */
    const blocked = new WeakSet<Request>();
    await context.route("**/*", async (route, request) => {
      if (!this.#config.proxy) return route.abort("internetdisconnected");
      if (request.serviceWorker() || !request.isNavigationRequest()) return route.continue();
      const page = pageOf(request);
      if (page && request.frame().parentFrame()) return route.continue();
      const host = hostOf(request.url());
      if (host && this.#config.sites.includes(host)) return route.continue();
      // The session opened one page; any other in its context is a popup.
      const popup = page !== session.main;
      const item = { url: cut(this.#scrub(request.url()), 500), reason: popup ? "a popup to a page outside the hire's sites, closed" : "a page outside the hire's sites" };
      blocked.add(request);
      listed(session.blocked, item);
      log("blocked", item);
      // A navigation answered 204 goes nowhere: the page stays where it was, with no error page in its place.
      await route.fulfill({ status: 204 });
      if (popup) await (page ?? (await popupOf(request)))?.close();
    });
    context.on("requestfailed", (request) => {
      if (blocked.has(request)) return;
      const item = { url: cut(this.#scrub(request.url()), 500), reason: cut(request.failure()?.errorText ?? "failed", 200) };
      listed(session.failed, item);
      log("failed", item);
    });
    context.on("response", (response) => {
      const request = response.request();
      if (request.isNavigationRequest() && pageOf(request) === session.page && !request.frame().parentFrame()) session.status = response.status();
      if (response.status() < 400) return;
      const item = { url: cut(this.#scrub(response.url()), 500), reason: `HTTP ${response.status()}` };
      listed(session.failed, item);
      log("failed", item);
    });
    context.on("console", (message) => {
      const level = message.type() === "error" ? "error" : message.type() === "warning" ? "warning" : null;
      if (!level) return;
      const item = { level, text: cut(this.#scrub(message.text()), 1_000) } as const;
      listed(session.console, item);
      log("console", item);
    });
    context.on("weberror", (error) => {
      const item = { level: "error", text: cut(this.#scrub(`Uncaught ${error.error().message}`), 1_000) } as const;
      listed(session.console, item);
      log("console", item);
    });
    context.on("dialog", (dialog) => {
      const item = { level: "warning", text: cut(this.#scrub(`A ${dialog.type()} dialog was dismissed: ${dialog.message()}`), 1_000) } as const;
      listed(session.console, item);
      log("console", item);
      void dialog.dismiss();
    });
    context.on("page", (page) => {
      session.page = page;
      page.once("close", () => {
        if (session.page === page) session.page = session.main;
      });
    });
  }

  async #walletCall(session: Session, frameUrl: string, call: unknown) {
    const { method, params } = (call ?? {}) as { method?: unknown; params?: unknown };
    if (typeof method !== "string" || !session.wallet) return { error: { code: -32600, message: "A request names its method." } };
    const origin = URL.canParse(frameUrl) ? new URL(frameUrl).origin : "null";
    const reply = await answer(this.#account, session.wallet, origin, method, params);
    const item = { method: cut(method, 60), decision: reply.decision, detail: cut(this.#scrub(`${origin}: ${reply.detail}`), 500) };
    listed(session.calls, item);
    this.#evidence.log({ step: this.#step, session: session.name, kind: "wallet", origin, ...item });
    return { result: reply.result, error: reply.error, events: reply.events };
  }

  /** One action on a session's page, each wait in it bounded by `deadline`. */
  async #act(session: Session, action: Exclude<BrowserAction, { action: "open" | "finish" | "close" }>, deadline: number) {
    const page = session.page;
    const ms = () => Math.max(1, deadline - Date.now());
    switch (action.action) {
      case "goto":
        return this.#navigate(session, action.url, deadline);
      case "click": {
        const target = await this.#find(page, action.target, ms());
        await this.#outsideCaptcha(target, ms());
        await target.click({ timeout: ms() });
        return this.#settle(session, deadline);
      }
      case "fill": {
        const target = await this.#find(page, action.target, ms());
        const why = fillRefusal(await target.evaluate(FIELD), action.secret === undefined ? "text" : "secret");
        if (why) throw new Stop("refused", why);
        const value = action.secret === undefined ? action.text! : this.#config.secrets[action.secret];
        if (value === undefined) throw new Stop("refused", `This workroom has no secret named ${action.secret}.`);
        return target.fill(value, { timeout: ms() });
      }
      case "select": {
        const target = await this.#find(page, action.target, ms());
        const why = selectRefusal(await target.evaluate(FIELD));
        if (why) throw new Stop("refused", why);
        await target.selectOption(action.option, { timeout: ms() });
        return this.#settle(session, deadline);
      }
      case "press": {
        const why = pressRefusal((await page.evaluate(FOCUSED)) as Field | null, action.key);
        if (why) throw new Stop("refused", why);
        await page.keyboard.press(action.key);
        return this.#settle(session, deadline);
      }
      case "scroll":
        await page.evaluate(`window.scrollTo(0, ${action.to === "top" ? 0 : action.to === "bottom" ? "document.documentElement.scrollHeight" : action.to})`);
        return page.waitForTimeout(Math.min(300, ms()));
      case "wait":
        if (action.text !== undefined) return page.getByText(action.text).first().waitFor({ state: "visible", timeout: ms() });
        return page.waitForTimeout(Math.min(action.seconds! * 1_000, ms()));
      case "look":
        return;
      case "back": {
        const response = await page.goBack({ timeout: ms(), waitUntil: "load" });
        if (response) session.status = response.status();
        return;
      }
    }
  }

  async #navigate(session: Session, url: string, deadline: number) {
    const host = hostOf(url);
    if (!host || !this.#config.sites.includes(host)) {
      const item = { url: cut(this.#scrub(url), 500), reason: "a page outside the hire's sites" };
      listed(session.blocked, item);
      this.#evidence.log({ step: this.#step, session: session.name, kind: "blocked", ...item });
      throw new Stop("blocked", this.#offSite(host, url));
    }
    const response = await session.page.goto(url, { timeout: Math.max(1, deadline - Date.now()), waitUntil: "load" });
    session.status = response?.status() ?? null;
    await this.#settle(session, deadline);
  }

  /**
   * Lets the page finish what the action started, a few seconds at most and never past the action's time. A popup the
   * action opened becomes the session's page as it appears, so the wait starts a moment late and is for that page.
   */
  async #settle(session: Session, deadline: number) {
    const left = (most: number) => Math.min(most, deadline - Date.now());
    if (left(POPUP_MS) > 0) await session.page.waitForTimeout(left(POPUP_MS));
    if (left(SETTLE_MS) > 0) await session.page.waitForLoadState("load", { timeout: left(SETTLE_MS) }).catch(stillLoading);
    if (left(IDLE_MS) > 0) await session.page.waitForLoadState("networkidle", { timeout: left(IDLE_MS) }).catch(stillLoading);
  }

  /** The first element the target matches, once it is on the page. */
  async #find(page: Page, target: Target, ms: number): Promise<Locator> {
    const locator = locate(page, target).first();
    try {
      await locator.waitFor({ state: "attached", timeout: ms });
    } catch (error) {
      if (error instanceof errors.TimeoutError) throw new Stop("not_found", cut(`Nothing on the page matches ${describeTarget(target)}.`, 500));
      throw new Stop("not_found", cut(`The browser cannot look for ${describeTarget(target)}: ${(error as Error).message.split("\n")[0]}`, 500));
    }
    return locator;
  }

  async #outsideCaptcha(target: Locator, ms: number) {
    const handle = await target.elementHandle({ timeout: ms });
    for (let frame = await handle?.ownerFrame(); frame; frame = frame.parentFrame()) if (CAPTCHA.test(frame.url())) throw new Stop("refused", "That is inside a captcha, which the browser does not click. Report the captcha instead.");
    await target.scrollIntoViewIfNeeded({ timeout: ms });
    if (await target.evaluate(IN_CAPTCHA, CAPTCHA.source)) throw new Stop("refused", "That would click into a captcha, which the browser does not do. Report the captcha instead.");
  }

  /** A piece of a step's evidence, or `fallback` when the page cannot give it in time; the log says which was missing and why. */
  async #piece<T>(label: string, work: Promise<T>, fallback: T, ms = 6_000): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), ms)));
    try {
      const got = await Promise.race([work, late]);
      if (got !== "late") return got;
      this.#evidence.log({ step: this.#step, kind: "missing", piece: label, why: `not given within ${ms / 1000} s` });
    } catch (error) {
      this.#evidence.log({ step: this.#step, kind: "missing", piece: label, why: cut(this.#scrub((error as Error).message.split("\n")[0] ?? ""), 300) });
    } finally {
      clearTimeout(timer);
    }
    work.catch(() => {});
    return fallback;
  }

  /** A full-page screenshot, or the viewport alone when the full page is over the room left; `ms` for both. */
  async #screenshot(page: Page, ms: number): Promise<Buffer | null> {
    const room = this.#evidence.screenshotRoom();
    if (!room) return null;
    const fullMs = Math.round(ms * 0.65);
    const full = await this.#piece("full-page screenshot", page.screenshot({ fullPage: true, timeout: fullMs }), null, fullMs + 500);
    if (full && full.length <= room) return full;
    return this.#piece("screenshot", page.screenshot({ timeout: ms - fullMs }), null, ms - fullMs + 500);
  }

  /** The step's result: the page as it stands after the action, its screenshot kept as evidence, all within `ms`. */
  async #observe(step: number, session: Session, problem: Problem | null, ms: number): Promise<BrowserResult> {
    const page = session.page.isClosed() ? session.main : session.page;
    const share = (part: number) => Math.max(500, Math.round(ms * part));
    const file = this.#evidence.screenshot(session.name, step, page.isClosed() ? null : await this.#screenshot(page, share(0.5)));
    const snapshot = page.isClosed() ? "" : await this.#piece("snapshot", page.ariaSnapshot({ timeout: share(0.25) }), "", share(0.25) + 500);
    const checks = page.isClosed() ? NO_CHECKS : await this.#piece("checks", page.evaluate(checksScript(session.viewport === "phone")) as Promise<BrowserResult["checks"]>, NO_CHECKS, share(0.15));
    const captcha = checks.captcha || page.frames().some((frame) => CAPTCHA.test(frame.url()));
    const title = page.isClosed() ? null : await this.#piece("title", page.title(), null as string | null, share(0.1));
    const result: BrowserResult = {
      step,
      session: session.name,
      url: cut(this.#scrub(page.url()), 2_000),
      title: title === null ? null : cut(this.#scrub(title), 500),
      status: session.status,
      snapshot: snapshotOf(this.#scrub(snapshot)),
      checks: { ...checks, captcha },
      console: session.console.splice(0),
      failed: session.failed.splice(0),
      blocked: session.blocked.splice(0),
      wallet: session.calls.splice(0),
      screenshot: file && { name: file.name, bytes: file.bytes, sha256: file.sha256 },
      video: null,
      address: session.wallet ? this.address : null,
      error: problem,
    };
    this.#evidence.log({ step, session: session.name, kind: "step", url: result.url, status: result.status, screenshot: file?.name ?? null, checks: result.checks, error: problem });
    return result;
  }

  /** A result with no page to show: an action refused before any, or the end. */
  #bare(step: number, session: string | null, problem: Problem | null): BrowserResult {
    if (problem) this.#evidence.log({ step, session, kind: "error", ...problem });
    return { step, session, url: null, title: null, status: null, snapshot: "", checks: NO_CHECKS, console: [], failed: [], blocked: [], wallet: [], screenshot: null, video: null, address: null, error: problem };
  }

  /** Closes a session: its storage kept for a returning visit of its viewport, its video finished and kept. */
  async #end(session: Session): Promise<BrowserResult["video"]> {
    this.#sessions.delete(session.name);
    const storage = await this.#piece("storage", session.context.storageState(), null);
    if (storage) this.#returning.set(session.viewport, { storage, connected: new Set(session.wallet?.connected ?? []) });
    const video = session.main.video();
    await session.context.close();
    const path = video ? await this.#piece("video", video.path(), null) : null;
    const file = path && existsSync(path) ? this.#evidence.video(session.name, path) : null;
    if (!path) this.#evidence.dropped.videos++;
    rmSync(session.videoDir, { recursive: true, force: true });
    return file && { name: file.name, bytes: file.bytes, sha256: file.sha256 };
  }

  /** The desk's last action: every session closed, its video finished, and the manifest written. */
  async #finish(step: number): Promise<BrowserResult> {
    for (const session of [...this.#sessions.values()]) await this.#end(session);
    this.#evidence.log({ step, kind: "finish" });
    this.#evidence.manifest(this.#walletShown ? this.address : null);
    return this.#bare(step, null, null);
  }

  /** Ends the service: what is open is finished as by `finish`, then Chromium closes. */
  async close() {
    if (this.#sessions.size) await this.#finish(++this.#step);
    await this.#browser.close();
  }
}
