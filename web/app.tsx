import { createContext, type ComponentChildren } from "preact";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { Address } from "viem";
import type { DeskConfig, ShippedAgents, Step } from "../src/client.ts";
import { DeskRefusal } from "../src/client/errors.ts";
import { FOOTER_NAV, PRODUCT_NAV, RECORD_NAV, SITE, WORK_LINK } from "./chrome.ts";
import { anonymous, session, type Session, type Settings } from "./desk.ts";
import { inviteStatus } from "./invite.tsx";
import { problemOf } from "./errors.ts";
import { chainName, short } from "./format.ts";
import { saved, type Saved } from "./hire.ts";
import { href, isAppPath, match, type Route } from "./routes.ts";
import { Button, Dialog, Lockup, Notice, ProblemNotice } from "./ui.tsx";
import type { Announced, WalletState, Wallets } from "./wallet.ts";
import { ConsolePage } from "./pages/console.tsx";
import { StartPage } from "./pages/hire.tsx";
import { ListPage, SubmissionPage } from "./pages/list.tsx";
import { QuotePage } from "./pages/quote.tsx";
import { ReportPage } from "./pages/report.tsx";
import { SeatPage } from "./pages/seat.tsx";
import { SeatsPage } from "./pages/team.tsx";
import { TaskPage } from "./pages/task.tsx";
import { MissingPage, WorkPage } from "./pages/work.tsx";

type ConfirmHandler = (step: Step) => boolean | Promise<boolean>;

export interface App {
  origin: string;
  config: DeskConfig;
  settings: Settings;
  wallets: Wallets;
  wallet: WalletState;
  /** Signing clients for the connected account, rebuilt whenever the account changes. Null until one connects. */
  session: Session | null;
  /** Reads that need no wallet. */
  anon: ShippedAgents;
  saved: Saved;
  navigate: (href: string, options?: { replace?: boolean }) => void;
  /** Opens the wallet picker; resolves with the account once one is connected. */
  connect: () => Promise<Address | null>;
  /** The session as it is now: after `connect` resolves, the new account's, which `session` shows only on the next render. */
  sessionNow: () => Session | null;
  /** True when the wallet is on the desk's chain. */
  onChain: boolean;
  /** Sets what the client's confirm callback does while a flow runs; returns the function that restores the default. */
  onConfirm: (handler: ConfirmHandler) => () => void;
  /** The code an invite link carried, kept in memory until it is redeemed. */
  invite: string | null;
  /** The page was opened from an invite link of the old form, whose code is not honoured. */
  staleInvite: boolean;
  /** Whether the connected wallet may hire: true unless the desk is invite only; null until a wallet is connected and checked. */
  invited: boolean | null;
  /** The invite was redeemed for the connected wallet. */
  redeemed: () => void;
}

const Ctx = createContext<App | null>(null);
export const useApp = () => useContext(Ctx)!;

/** Sets the document title. Focus moves to the page's heading in `navigate`, so a route change is announced. */
export function usePage(title: string) {
  useEffect(() => {
    document.title = `${title} · ${SITE.name}`;
  }, [title]);
}

export function A({ href, children, ...rest }: { href: string; children: ComponentChildren; class?: string; "aria-current"?: "page" | undefined }) {
  const { navigate } = useApp();
  const onClick = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const url = new URL(href, location.origin);
    if (url.origin !== location.origin || !isAppPath(url.pathname)) return;
    event.preventDefault();
    navigate(url.pathname + url.search + url.hash);
  };
  return (
    <a href={href} onClick={onClick} {...rest}>
      {children}
    </a>
  );
}

function activeKey(route: Route) {
  if (route.page === "start" || route.page === "console") return "hire";
  if (route.page === "list" || route.page === "submission") return "list";
  if (route.page === "seats" || route.page === "seat") return "team";
  if (route.page === "work" || route.page === "task" || route.page === "report") return "work";
  return null;
}

function WalletButton() {
  const { wallet, connect, onChain, config, wallets, settings } = useApp();
  const [busy, setBusy] = useState(false);
  if (wallet.status === "detecting") return <span class="btn btn-sm wallet-chip" aria-hidden="true" style={{ visibility: "hidden" }}>Connect wallet</span>;
  if (wallet.account) {
    if (!onChain) {
      return (
        <Button size="sm" kind="solid" busy={busy} onClick={async () => {
          setBusy(true);
          await wallets.switchTo(config.chainId, settings.rpc).catch(() => undefined);
          setBusy(false);
        }}>
          <span class="long">Switch to {chainName(config.chainId)}</span>
          <span class="short">Switch chain</span>
        </Button>
      );
    }
    return (
      <Button size="sm" class="wallet-chip" onClick={() => void connect()}>
        <span class="dot" aria-hidden="true" />
        <span class="visually-hidden">Manage the connected wallet </span>
        <span class="mono" title={wallet.account}>
          {short(wallet.account)}
        </span>
      </Button>
    );
  }
  return (
    <Button size="sm" kind="solid" onClick={() => void connect()}>
      Connect wallet
    </Button>
  );
}

function Header({ route }: { route: Route }) {
  const { config } = useApp();
  const [open, setOpen] = useState(false);
  const active = activeKey(route);
  useEffect(() => setOpen(false), [route]);
  const link = (l: { key: string; label: string; href: string }, cls = "nav-link") => (
    <A key={l.key} href={l.href} class={cls} aria-current={l.key === active ? "page" : undefined}>
      {l.label}
    </A>
  );
  return (
    <header class="site-header">
      <div class="topline">
        <div class="wrap">
          <span>Desk · {chainName(config.chainId)} · Prices in USDG</span>
          {config.work === "scripted" ? <span class="dev">Scripted development desk: the work is canned and reports are not attested</span> : config.runtime === "dev" ? <span class="dev">Development desk: reports are not attested</span> : <span>Times in UTC</span>}
        </div>
      </div>
      <div class="wrap header-row">
        <A href="/" class="sa-lockup">
          <Lockup />
          <span class="visually-hidden">, home</span>
        </A>
        <nav class="header-nav" aria-label="Main">
          {PRODUCT_NAV.map((l) => link(l))}
          <span class="nav-gap" aria-hidden="true" />
          {RECORD_NAV.map((l) => (
            <a key={l.key} href={l.href} class="nav-link">
              {l.label}
            </a>
          ))}
        </nav>
        <div class="header-actions">
          <span class="work-link">{link(WORK_LINK)}</span>
          <WalletButton />
          <button type="button" class="btn btn-sm menu-button" aria-expanded={open} aria-controls="mobile-nav" onClick={() => setOpen(!open)}>
            {open ? "Close" : "Menu"}
          </button>
        </div>
      </div>
      {!open && route.page === "start" && (
        <nav class="wrap team-shortcuts" aria-label="Team">
          <A href={href.seats()}>Team hire</A>
          <a href="/seats#fleet-open">Team dashboard</a>
        </nav>
      )}
      <nav id="mobile-nav" class="mobile-nav" data-open={open ? "true" : "false"} aria-label="Main">
        {PRODUCT_NAV.map((l) => link(l, ""))}
        {link(WORK_LINK, "")}
        <span class="caps">The record</span>
        {RECORD_NAV.map((l) => (
          <a key={l.key} href={l.href}>
            {l.label}
          </a>
        ))}
      </nav>
    </header>
  );
}

function Footer() {
  const { config } = useApp();
  return (
    <footer class="site-footer">
      <div class="wrap footer-row">
        <a href="/" class="sa-lockup">
          <Lockup size={20} />
          <span class="visually-hidden">, home</span>
        </a>
        <nav aria-label="Footer">
          {FOOTER_NAV.map((l) => (
            <a key={l.key} href={l.href}>
              {l.label}
            </a>
          ))}
          <a href={SITE.home}>shippedagents.com</a>
        </nav>
        <p class="footer-note">
          Prices, limits and addresses on these pages come from this desk's published settings at <a href="/v1/config">/v1/config</a>. Work is paid in USDG on {chainName(config.chainId)}.
        </p>
      </div>
    </footer>
  );
}

function WalletDialog({ open, onClose, onConnected }: { open: boolean; onClose: () => void; onConnected: (account: Address) => void }) {
  const { wallet, wallets, config, onChain, settings } = useApp();
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    if (open) setError(null);
  }, [open]);

  const pick = async (entry: Announced) => {
    setBusy(entry.info.uuid);
    setError(null);
    try {
      const account = await wallets.connect(entry);
      if (account) onConnected(account);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} title={wallet.account ? "Your wallet" : "Connect a wallet"}>
      {wallet.account ? (
        <div class="stack">
          <p>
            Connected as <span class="addr">{wallet.account}</span>
            {wallet.chosen ? ` through ${wallet.chosen.info.name}` : ""}.
          </p>
          {!onChain && (
            <Notice title={`Your wallet is on ${wallet.chainId ? chainName(wallet.chainId) : "another chain"}`} actions={<Button size="sm" kind="solid" onClick={() => wallets.switchTo(config.chainId, settings.rpc).catch(setError)}>Switch to {chainName(config.chainId)}</Button>}>
              <p>Hiring, paying and signing happen on {chainName(config.chainId)}. Switching changes nothing else in your wallet.</p>
            </Notice>
          )}
          {error !== null && <ProblemNotice error={error} />}
          <div class="btn-row">
            <Button onClick={() => { wallets.disconnect(); onClose(); }}>Disconnect from this site</Button>
            <Button kind="quiet" onClick={onClose}>Done</Button>
          </div>
        </div>
      ) : (
        <div class="stack">
          <p class="muted">Your wallet signs each step after you see exactly what it is. Pick the wallet to use on this site.</p>
          {wallet.providers.length === 0 ? (
            <Notice title="No wallet was found in this browser">
              <p>
                To hire an agent you need a browser wallet that holds USDG on {chainName(config.chainId)}, such as MetaMask, Rabby or Coinbase Wallet. Install one, reload this page, and it appears here. A job also needs a little ETH for gas.
              </p>
            </Notice>
          ) : (
            <div class="wallets">
              {wallet.providers.map((p) => (
                <button key={p.info.uuid} type="button" class="wallet-option" onClick={() => pick(p)} aria-busy={busy === p.info.uuid ? "true" : undefined} disabled={busy !== null}>
                  {p.info.icon ? <img class="wallet-icon" src={p.info.icon} alt="" /> : <span class="wallet-icon" aria-hidden="true" />}
                  <span>{p.info.name}</span>
                  {busy === p.info.uuid && <span class="spinner" aria-hidden="true" style={{ marginLeft: "auto" }} />}
                </button>
              ))}
            </div>
          )}
          {error !== null && <ProblemNotice error={error} />}
          <p class="field-hint">Wallets on a phone that connect by QR code are not supported. From a computer, use the desk's command line or MCP server instead.</p>
        </div>
      )}
    </Dialog>
  );
}

function Page({ route }: { route: Route }) {
  switch (route.page) {
    case "start":
      return <StartPage />;
    case "console":
      return <ConsolePage renew={route.renew} fragment={route.fragment} />;
    case "quote":
      return <QuotePage quoteId={route.quoteId} />;
    case "task":
      return <TaskPage taskId={route.taskId} />;
    case "report":
      return <ReportPage taskId={route.taskId} />;
    case "work":
      return <WorkPage />;
    case "seats":
      return <SeatsPage />;
    case "seat":
      return <SeatPage agentId={route.agentId} tab={route.tab} />;
    case "list":
      return <ListPage />;
    case "submission":
      return <SubmissionPage submissionId={route.submissionId} />;
    default:
      return <MissingPage path={route.path} />;
  }
}

export function Root({ origin, config, settings, wallets, invite: arrived = { code: null, stale: false } }: { origin: string; config: DeskConfig; settings: Settings; wallets: Wallets; invite?: { code: string | null; stale: boolean } }) {
  const [route, setRoute] = useState<Route>(() => match(location.pathname, location.search, location.hash));
  const [wallet, setWallet] = useState<WalletState>(wallets.get());
  const [picker, setPicker] = useState(false);
  const waiting = useRef<((account: Address | null) => void) | null>(null);
  const confirmer = useRef<ConfirmHandler>(() => true);
  const store = useMemo(() => saved(localStorage), []);
  const anon = useMemo(() => anonymous(origin, config, settings), [origin, config, settings]);

  useEffect(() => {
    const off = wallets.subscribe(setWallet);
    const stop = wallets.start();
    store.prune(Math.floor(Date.now() / 1000));
    return () => {
      off();
      stop();
    };
  }, [wallets, store]);

  useEffect(() => {
    const onPop = () => setRoute(match(location.pathname, location.search, location.hash));
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  const navigate = useCallback((href: string, { replace = false } = {}) => {
    const url = new URL(href, location.origin);
    if (replace) history.replaceState(null, "", url);
    else history.pushState(null, "", url);
    const next = match(url.pathname, url.search, url.hash);
    setRoute(next);
    // A fragment on the console carries the build, not a place on the page.
    if (!url.hash || next.page === "console") scrollTo(0, 0);
    // The new page's heading takes focus, unless something on the new page already has it.
    requestAnimationFrame(() => {
      if (document.activeElement?.closest("main")) return;
      document.querySelector<HTMLElement>("main h1")?.focus({ preventScroll: true });
    });
  }, []);

  const provider = wallet.chosen?.provider ?? null;
  const live = useMemo(() => (provider && wallet.account ? session({ origin, config, settings, provider, account: wallet.account, confirm: (step) => confirmer.current(step) }) : null), [provider, wallet.account, origin, config, settings]);
  // Set as the page renders, before `connect` resolves in the effect below, so a caller reads the new session at once.
  const current = useRef<Session | null>(live);
  current.current = live;
  const sessionNow = useCallback(() => current.current, []);

  useEffect(() => {
    if (wallet.account && waiting.current) {
      waiting.current(wallet.account);
      waiting.current = null;
      setPicker(false);
    }
  }, [wallet.account]);

  const connect = useCallback(() => {
    setPicker(true);
    return new Promise<Address | null>((resolve) => {
      waiting.current?.(null);
      waiting.current = resolve;
    });
  }, []);

  // A record page's "Connect wallet" link arrives with #connect: open the picker once, then drop the fragment.
  useEffect(() => {
    if (location.hash !== "#connect") return;
    history.replaceState(history.state, "", location.pathname + location.search);
    void connect();
  }, [connect]);

  const onConfirm = useCallback((handler: ConfirmHandler) => {
    confirmer.current = handler;
    return () => {
      if (confirmer.current === handler) confirmer.current = () => true;
    };
  }, []);

  const [invite, setInvite] = useState(arrived.code);
  const [listed, setListed] = useState<{ account: Address; invited: boolean } | null>(null);
  useEffect(() => {
    const account = wallet.account;
    if (config.inviteOnly !== true || !account) return;
    let live = true;
    // A check that fails leaves the answer unknown: the desk still refuses an uninvited wallet with its own sentence.
    inviteStatus(origin, account).then((invited) => live && setListed({ account, invited }), () => undefined);
    return () => {
      live = false;
    };
  }, [config.inviteOnly, wallet.account, origin]);
  const invited = config.inviteOnly !== true ? true : wallet.account && listed?.account === wallet.account ? listed.invited : null;
  const redeemed = useCallback(() => {
    setInvite(null);
    if (wallet.account) setListed({ account: wallet.account, invited: true });
  }, [wallet.account]);

  const app: App = { origin, config, settings, wallets, wallet, session: live, anon, saved: store, navigate, connect, sessionNow, onChain: wallet.chainId === config.chainId, onConfirm, invite, staleInvite: arrived.stale, invited, redeemed };

  return (
    <Ctx.Provider value={app}>
      <a class="skip" href="#main">
        Skip to main content
      </a>
      <Header route={route} />
      <main id="main">
        <Page route={route} />
      </main>
      <Footer />
      <WalletDialog
        open={picker}
        onClose={() => {
          setPicker(false);
          waiting.current?.(wallet.account);
          waiting.current = null;
        }}
        onConnected={() => undefined}
      />
    </Ctx.Provider>
  );
}

/** Shown when the desk cannot be read at all: nothing on any page works without its settings. */
export function Offline({ error, retry }: { error: unknown; retry: () => void }) {
  const problem = problemOf(error);
  const answered = error instanceof DeskRefusal;
  return (
    <main id="main" class="wrap page">
      <div class="page-head">
        <span class="sa-lockup">
          <Lockup />
        </span>
        <h1 tabIndex={-1}>{answered ? "The desk could not open this page" : "The desk did not answer"}</h1>
        <p class="lede">This page reads the desk's prices and addresses before it shows anything, and {answered ? "the desk answered with an error" : "the desk could not be reached"}. Nothing was signed or paid.</p>
      </div>
      <Notice title={problem.title} actions={<Button kind="solid" onClick={retry}>Try again</Button>}>
        <p>{problem.kind === "bug" ? "Check your connection, then try again." : problem.detail}</p>
      </Notice>
    </main>
  );
}
