// Where the build sheet keeps its build. The working copy belongs to the tab (sessionStorage), so two tabs never write
// over each other. A copy for coming back later lives in the browser (localStorage), written from the tab in use; a
// copy holding a quote or a seat is never replaced there by a build with neither.

import type { Hire } from "../src/client.ts";
import { restoreBuild, sameRequest, type Build } from "./console.ts";
import type { Store } from "./hire.ts";
import type { QuoteInput } from "../src/client/checks.ts";

const KEY = "sa:build:console";
const keyOf = (renew: string | null) => (renew ? `${KEY}:renew:${renew}` : KEY);
const EARLIER = (renew: string | null) => (renew ? `sa:draft:console:renew:${renew}` : "sa:draft:console");

export function drafts({ tab, browser, hire, now = () => Math.floor(Date.now() / 1000) }: { tab: Store; browser: Store; hire: (quoteId: string) => Hire | null; now?: () => number }) {
  const read = (store: Store, key: string): Build | null => {
    try {
      const raw = store.getItem(key);
      return raw ? restoreBuild(JSON.parse(raw)) : null;
    } catch {
      return null;
    }
  };
  const write = (store: Store, key: string, build: Build) => {
    try {
      store.setItem(key, JSON.stringify(build));
    } catch {
      // A build that cannot be kept is only lost when the tab closes.
    }
  };
  const remove = (store: Store, key: string) => {
    try {
      store.removeItem(key);
    } catch {
      // Nothing to remove.
    }
  };
  /** A build that holds a seat, a signed quote, or a quote that can still be signed. */
  const holds = (b: Build | null): b is Build => {
    if (!b) return false;
    if (b.seat) return true;
    if (!b.quoteId) return false;
    const h = hire(b.quoteId);
    return Boolean(h && (h.signature || h.quote.terms.validUntil > now()));
  };

  return {
    /** This tab's build, else the copy kept for later, else a draft from before builds were kept. */
    read: (renew: string | null): Build | null => read(tab, keyOf(renew)) ?? read(browser, keyOf(renew)) ?? read(tab, EARLIER(renew)),
    keep(build: Build) {
      write(tab, keyOf(build.renew), build);
      const kept = read(browser, keyOf(build.renew));
      if (holds(kept) && kept.quoteId !== build.quoteId && !holds(build)) return;
      write(browser, keyOf(build.renew), build);
    },
    /** Forgets this build in this tab, and the copy kept for later when it is this build or holds nothing. */
    drop(build: Build) {
      remove(tab, keyOf(build.renew));
      remove(tab, EARLIER(build.renew));
      const kept = read(browser, keyOf(build.renew));
      if (!kept || !holds(kept) || (kept.quoteId === build.quoteId && kept.seat?.taskId === build.seat?.taskId)) remove(browser, keyOf(build.renew));
    },
    /** The copy kept for later when it holds a quote or a seat that is not this tab's build. */
    elsewhere(build: Build): Build | null {
      const kept = read(browser, keyOf(build.renew));
      return holds(kept) && (kept.quoteId !== build.quoteId || kept.seat?.taskId !== build.seat?.taskId) ? kept : null;
    },
  };
}

export type Drafts = ReturnType<typeof drafts>;

/**
 * A hire of this very request that is signed and not recorded yet, or already recorded: asking for another quote would
 * sign or pay for the same build twice.
 */
export function twinOf(hires: readonly Hire[], request: QuoteInput): Hire | null {
  const same = hires.filter((h) => (h.signature || h.taskId) && sameRequest(h.request, request));
  return same.find((h) => !h.taskId) ?? same[0] ?? null;
}

/** Forgets every build the build sheet keeps, in this tab and in the browser. Saved hires and the work list stay. */
export function clearBuilds(stores: Pick<Storage, "length" | "key" | "removeItem">[]) {
  for (const store of stores) {
    const keys: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (key?.startsWith("sa:build:console") || key?.startsWith("sa:draft:console")) keys.push(key);
    }
    for (const key of keys) store.removeItem(key);
  }
}
