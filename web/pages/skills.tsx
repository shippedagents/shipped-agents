import { Fragment } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { formatUnits, getAddress, type Address } from "viem";
import type { Bundle } from "../../src/skills/check.ts";
import type { DeskConfig } from "../../src/client/checks.ts";
import { useApp } from "../app.tsx";
import { publishers, readBundle, shown, type Bundled, type Conflict, type Filters, type Reach } from "../catalog.ts";
import { chainName, date, plural, short, undirected } from "../format.ts";
import type { Listing } from "../types.ts";
import { Addr, Button, Loading, Markdown, ProblemNotice } from "../ui.tsx";

// The catalog in the build sheet: one line per skill with the facts that matter, search and filters that keep the
// catalog's name order, a detail sheet read from the skill's own files, the loadout and the reach sheet.

interface Detail {
  versions: { version: number; skillVersion: string; hash: string; approvedAt: number; supersededAt: number | null }[];
}

const bundles = new Map<string, Promise<Bundled>>();
const details = new Map<string, Promise<Detail>>();

/** The catalog, with each listed version's files read once and kept for as long as the page is open. */
export function useCatalog(enabled: boolean) {
  const { anon, origin } = useApp();
  const [listings, setListings] = useState<Listing[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [bundled, setBundled] = useState<ReadonlyMap<string, Bundled>>(new Map());
  const [unreadable, setUnreadable] = useState<ReadonlySet<string>>(new Set());

  const fetchListings = () => anon.catalog.list().then((c) => (c.products as Listing[]).map((l) => ({ ...l, name: undirected(l.name), description: undirected(l.description) })));
  const load = () => {
    setError(null);
    fetchListings().then(setListings).catch(setError);
  };
  /** Reads the listing again now, as a quote is asked for, and answers with it. */
  const refresh = async () => {
    const fresh = await fetchListings();
    setListings(fresh);
    return fresh;
  };
  useEffect(() => {
    if (enabled && listings === null) load();
  }, [enabled]);

  const read = (l: Listing) => {
    const key = `${l.id}@${l.version}`;
    let p = bundles.get(key);
    if (!p) {
      p = fetch(`${origin}/v1/catalog/${encodeURIComponent(l.id)}/bundle?version=${l.version}`)
        .then((r) => (r.ok ? (r.json() as Promise<Bundle>) : Promise.reject(new Error(`The desk answered ${r.status} for ${l.id}'s files.`))))
        .then(readBundle);
      bundles.set(key, p);
      p.catch(() => bundles.delete(key));
    }
    return p.then(
      (b) => {
        setBundled((m) => (m.get(l.id) === b ? m : new Map(m).set(l.id, b)));
        return b;
      },
      (e: unknown) => {
        setUnreadable((s) => new Set(s).add(l.id));
        throw e;
      },
    );
  };

  // Each listed skill's files, four at a time, so every line and the secret filter fill in without a click.
  useEffect(() => {
    if (!listings) return;
    let stop = false;
    const queue = [...listings];
    const next = async (): Promise<void> => {
      const l = queue.shift();
      if (!l || stop) return;
      await read(l).catch(() => undefined);
      return next();
    };
    void Promise.all([next(), next(), next(), next()]);
    return () => {
      stop = true;
    };
  }, [listings]);

  const detail = (id: string) => {
    let p = details.get(id);
    if (!p) {
      p = fetch(`${origin}/v1/catalog/${encodeURIComponent(id)}`).then((r) => (r.ok ? (r.json() as Promise<Detail>) : Promise.reject(new Error(`The desk answered ${r.status} for ${id}.`))));
      details.set(id, p);
      p.catch(() => details.delete(id));
    }
    return p;
  };

  /** Reads one skill's files now, again after a failure. */
  const retry = (l: Listing) => {
    setUnreadable((s) => {
      const next = new Set(s);
      next.delete(l.id);
      return next;
    });
    return read(l);
  };

  return { listings, error, reload: load, refresh, bundled, unreadable, detail, retry };
}

export type Catalog = ReturnType<typeof useCatalog>;

type Caps = Pick<DeskConfig, "caps">["caps"];

/** An amount in a manifest's asset, named and scaled by the desk's caps when the desk pays in that asset. */
function assetAmount(caps: Caps, chainId: number, asset: string, units: bigint) {
  const cap = caps.find((c) => c.chainId === chainId && c.asset.toLowerCase() === asset.toLowerCase());
  return cap ? `${formatUnits(units, cap.decimals)} ${cap.symbol}` : `${units} base units of ${short(asset)}, an asset this desk does not pay in`;
}

const spendLine = (caps: Caps, s: Reach["spend"][number]) =>
  `${assetAmount(caps, s.chainId, s.asset, s.perCall)} a call, ${assetAmount(caps, s.chainId, s.asset, s.perJob)} a task${s.perDay !== null ? `, ${assetAmount(caps, s.chainId, s.asset, s.perDay)} a day` : ""} on ${chainName(s.chainId)}`;

/** The four facts of one line, from the listing and, once read, the skill's own manifest. */
function Facts({ listing, bundled, unreadable, caps, id }: { listing: Listing; bundled: Bundled | undefined; unreadable: boolean; caps: Caps; id: string }) {
  const m = bundled?.manifest ?? null;
  const reading = !bundled && !unreadable;
  const spends = m ? (m.spend.length ? m.spend.map((s) => `${assetAmount(caps, s.chainId, s.asset, BigInt(s.perJob))} a task`).join("; ") : "Nothing") : reading ? "Reading its files" : "Not readable";
  const needs = m ? (m.secrets.length ? m.secrets.join(", ") : "No secrets") : reading ? "Reading its files" : "Not readable";
  return (
    <dl class="skill-facts" id={id}>
      <div>
        <dt>Reaches</dt>
        <dd>{listing.skill.hosts.length ? listing.skill.hosts.join(", ") : "No hosts"}</dd>
      </div>
      <div>
        <dt>Spends</dt>
        <dd>{spends}</dd>
      </div>
      <div>
        <dt>Pays</dt>
        <dd>{listing.payees.length ? plural(listing.payees.length, "payee") : "Nobody"}</dd>
      </div>
      <div>
        <dt>Needs</dt>
        <dd>{needs}</dd>
      </div>
    </dl>
  );
}

const editable = (el: Element | null) => !!el && (el instanceof HTMLInputElement ? el.type !== "checkbox" && el.type !== "radio" : el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement || (el as HTMLElement).isContentEditable);

export function SkillPicker({ catalog, chosen, onToggle, locked, filters, onFilters, sheet, onSheet, conflicts }: { catalog: Catalog; chosen: readonly string[]; onToggle: (id: string) => void; locked: boolean; filters: Filters; onFilters: (f: Filters) => void; sheet: string | null; onSheet: (id: string | null) => void; conflicts: Conflict[] }) {
  const { config } = useApp();
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);

  // `/` reaches the search from anywhere in the page but a field.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || editable(document.activeElement)) return;
      e.preventDefault();
      search.current?.focus();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);

  const { listings, error, reload, bundled } = catalog;
  if (error !== null) return <ProblemNotice error={error} onRetry={reload} />;
  if (listings === null) return <Loading what="Reading the catalog" />;
  if (listings.length === 0) {
    return (
      <div class="empty">
        <p>Nothing is listed in the catalog yet.</p>
        <p>Take the seat without catalog skills: it keeps the built-in ones, and you can upload your own once it is yours.</p>
      </div>
    );
  }

  const rows = shown(listings, filters, bundled);
  const set = (patch: Partial<Filters>) => onFilters({ ...filters, ...patch });
  const owners = publishers(listings);

  const onKey = (e: KeyboardEvent) => {
    const target = e.target as HTMLElement;
    if (!(target instanceof HTMLInputElement) || target.type !== "checkbox") return;
    const boxes = [...(list.current?.querySelectorAll<HTMLInputElement>("input[type=checkbox]") ?? [])];
    const at = boxes.indexOf(target);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      boxes[Math.min(boxes.length - 1, Math.max(0, at + (e.key === "ArrowDown" ? 1 : -1)))]?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      boxes[e.key === "Home" ? 0 : boxes.length - 1]?.focus();
    } else if (e.key === "Enter") {
      e.preventDefault();
      onSheet(target.value);
    }
  };

  return (
    <div class="stack">
      <div class="field">
        <label for="c-skill-search">Search the catalog</label>
        <div class="field-hint" id="c-skill-search-hint">
          By name, publisher, description or host. Press / to come back here, the arrow keys to move down the list, space to choose a skill and enter to read it.
        </div>
        <input ref={search} type="search" id="c-skill-search" aria-describedby="c-skill-search-hint" aria-controls="c-skill-list" value={filters.query} onInput={(e) => set({ query: e.currentTarget.value })} placeholder="prices, api.example.com" autoComplete="off" spellcheck={false} />
      </div>
      <fieldset>
        <legend>Show only skills that</legend>
        <div class="presets">
          <label class="check-row">
            <input type="checkbox" checked={filters.web} onChange={(e) => set({ web: e.currentTarget.checked })} />
            reach the web
          </label>
          <label class="check-row">
            <input type="checkbox" checked={filters.pays} onChange={(e) => set({ pays: e.currentTarget.checked })} />
            pay someone
          </label>
          <label class="check-row">
            <input type="checkbox" checked={filters.secret} onChange={(e) => set({ secret: e.currentTarget.checked })} />
            need a secret
          </label>
        </div>
        <div class="field">
          <label for="c-skill-publisher">Publisher</label>
          <select id="c-skill-publisher" value={filters.publisher ?? ""} onChange={(e) => set({ publisher: (e.currentTarget.value || null) as Address | null })}>
            <option value="">Any publisher</option>
            {owners.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
        </div>
      </fieldset>
      <p class="field-hint" aria-live="polite">
        {rows.length === listings.length ? plural(listings.length, "skill") : `${rows.length} of ${plural(listings.length, "skill")}`}, in order of name. Listing is free and placement is never sold.
      </p>
      {rows.length === 0 ? (
        <div class="empty">
          <p>No skill matches the search and the filters.</p>
          <div class="btn-row">
            <Button size="sm" onClick={() => onFilters({ query: "", web: false, pays: false, secret: false, publisher: null })}>
              Clear the search and filters
            </Button>
          </div>
        </div>
      ) : (
        <ul class="skill-list" id="c-skill-list" ref={list} onKeyDown={onKey} aria-label="Skills in the catalog">
          {rows.map((l) => {
            const id = `c-skill-${l.id}`;
            const own = conflicts.filter((c) => c.skills.includes(l.id));
            return (
              <li key={l.id} class="skill-row" data-chosen={chosen.includes(l.id) ? "true" : undefined} data-open={sheet === l.id ? "true" : undefined}>
                <input type="checkbox" id={id} value={l.id} checked={chosen.includes(l.id)} disabled={locked} onChange={() => onToggle(l.id)} aria-describedby={`${id}-facts${own.length ? ` ${id}-conflicts` : ""}`} />
                <div class="skill-row-body">
                  <div class="row">
                    <label for={id} class="skill-name">
                      {l.name}
                    </label>
                    <span class="muted mono">by {short(l.owner)}</span>
                  </div>
                  <p class="muted">{l.description}</p>
                  <Facts listing={l} bundled={bundled.get(l.id)} unreadable={catalog.unreadable.has(l.id)} caps={config.caps} id={`${id}-facts`} />
                  {own.length > 0 && (
                    <ul class="legend" id={`${id}-conflicts`}>
                      {own.map((c) => (
                        <li key={c.message} data-kind={c.kind}>
                          {c.message}
                        </li>
                      ))}
                    </ul>
                  )}
                  <div>
                    <button type="button" class="text-button" aria-expanded={sheet === l.id} aria-controls="c-skill-sheet" onClick={() => onSheet(sheet === l.id ? null : l.id)}>
                      {sheet === l.id ? `Close ${l.name}` : `Read ${l.name}`}
                    </button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** The chosen skills as chips, in name order, each one removable. */
export function Loadout({ listings, chosen, onRemove, locked, limit }: { listings: readonly Listing[] | null; chosen: readonly string[]; onRemove: (id: string) => void; locked: boolean; limit: number }) {
  const order = new Map((listings ?? []).map((l, i) => [l.id, i]));
  const named = [...chosen].sort((a, b) => (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9) || (a < b ? -1 : 1));
  const name = (id: string) => listings?.find((l) => l.id === id)?.name ?? id;
  return (
    <div class="stack-sm">
      <p class="field-hint" aria-live="polite">
        <strong>
          {chosen.length} of {limit}
        </strong>{" "}
        catalog skills chosen.
      </p>
      {named.length > 0 && (
        <ul class="chips" aria-label="Chosen skills">
          {named.map((id) => (
            <li key={id} class="chip">
              <span>{name(id)}</span>
              <button type="button" onClick={() => onRemove(id)} disabled={locked} aria-label={`Remove ${name(id)}`}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** One skill in full: its page, its manifest, its version and hash, who listed it and whether its files match. */
export function SkillSheet({ listing, catalog, chosen, onToggle, onClose, locked }: { listing: Listing; catalog: Catalog; chosen: boolean; onToggle: () => void; onClose: () => void; locked: boolean }) {
  const { config } = useApp();
  const [detail, setDetail] = useState<Detail | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const b = catalog.bundled.get(listing.id);
  const m = b?.manifest ?? null;
  useEffect(() => {
    setDetail(null);
    catalog.detail(listing.id).then(setDetail, () => setDetail(null));
    if (!catalog.bundled.has(listing.id)) catalog.retry(listing).catch(() => undefined);
    heading.current?.focus({ preventScroll: true });
  }, [listing.id]);
  const reviewed = detail?.versions.find((v) => v.version === listing.version) ?? null;
  const integrity = !b ? (catalog.unreadable.has(listing.id) ? "Its files could not be read from the desk. Close this sheet and open it again to try once more." : "Reading its files.") : b.hash === null ? "Its files could not be checked in this page." : b.hash.toLowerCase() === listing.skill.hash.toLowerCase() ? `The files served for catalog version ${listing.version} hash to the hash the catalog lists.` : `The files served hash to ${short(b.hash)}, and the catalog lists ${short(listing.skill.hash)}. Do not choose this skill until they match.`;
  return (
    <section class="skill-sheet stack" id="c-skill-sheet" aria-labelledby="c-skill-sheet-title">
      <div class="row" style={{ justifyContent: "space-between" }}>
        <h3 id="c-skill-sheet-title" ref={heading} tabIndex={-1}>
          {listing.name}
        </h3>
        <Button size="sm" kind="quiet" onClick={onClose}>
          Close
        </Button>
      </div>
      <p class="muted">{listing.description}</p>
      <dl class="terms">
        <dt>Version</dt>
        <dd>
          Catalog version {listing.version}, skill version {listing.skill.version}
        </dd>
        <dt>Hash</dt>
        <dd>
          <Addr value={listing.skill.hash} />
        </dd>
        <dt>Publisher</dt>
        <dd>
          Listed by <Addr value={getAddress(listing.owner)} />.{" "}
          <a href={`/products/${encodeURIComponent(listing.id)}`} target="_blank" rel="noopener">
            Its record
          </a>
        </dd>
        <dt>Files</dt>
        <dd>{integrity}</dd>
        {reviewed && (
          <>
            <dt>Review</dt>
            <dd>
              Reviewed for the catalog at version {listing.version}, on {date(reviewed.approvedAt)}.
            </dd>
          </>
        )}
        <dt>Reaches</dt>
        <dd>{listing.skill.hosts.length ? listing.skill.hosts.join(", ") : "No hosts"}</dd>
        <dt>Spends</dt>
        <dd>{!m ? "Not read yet" : m.spend.length ? m.spend.map((s) => spendLine(config.caps, { skill: listing.id, chainId: s.chainId, asset: s.asset, perCall: BigInt(s.perCall), perJob: BigInt(s.perJob), perDay: s.perDay === null ? null : BigInt(s.perDay) })).join("; ") : "Nothing"}</dd>
        <dt>Pays</dt>
        <dd>
          {listing.payees.length
            ? listing.payees.map((p) => (
                <Fragment key={p}>
                  <Addr value={getAddress(p)} />{" "}
                </Fragment>
              ))
            : "Nobody"}
        </dd>
        <dt>Needs</dt>
        <dd>{!m ? "Not read yet" : m.secrets.length ? m.secrets.join(", ") : "No secrets"}</dd>
        <dt>Tool servers</dt>
        <dd>{!m ? "Not read yet" : m.mcp.length ? m.mcp.map((s) => `${s.name} at ${new URL(s.url).host}${s.tools ? `, tools ${s.tools.join(", ")}` : ", every tool it lists"}`).join("; ") : "None"}</dd>
        <dt>Requests</dt>
        <dd>{!m ? "Not read yet" : m.limits.requests !== null ? `At most ${plural(m.limits.requests, "request")} a task` : "No limit of its own"}</dd>
      </dl>
      <div class="btn-row">
        <Button kind={chosen ? "outline" : "solid"} size="sm" onClick={onToggle} disabled={locked}>
          {chosen ? `Remove ${listing.name}` : `Choose ${listing.name}`}
        </Button>
      </div>
      {b?.page ? (
        <div class="skill-page">
          <h4 class="caps">Its page, SKILL.md</h4>
          <Markdown source={b.page} foreign />
        </div>
      ) : b ? null : (
        <Loading what="Reading its page" />
      )}
    </section>
  );
}

/** Everything the chosen skills let the agent do, across all of them. Shown on the Skills step and again on review. */
export function ReachSheet({ reach, chosen, conflicts, id, onRetry, job = false }: { reach: Reach; chosen: number; conflicts: Conflict[]; id: string; onRetry?: () => void; job?: boolean }) {
  const { config } = useApp();
  // While a chosen skill is unread, an empty row is not known to be empty.
  const none = (word: string) => (reach.unread.length ? "Not known until every skill is read" : word);
  return (
    <section class="reach-sheet stack-sm" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`}>What the chosen skills let the agent do</h3>
      {chosen === 0 ? (
        <p class="muted">No catalog skills are chosen, so the agent works with the built-in skills only.</p>
      ) : (
        <dl class="terms">
          <dt>Hosts it can call</dt>
          <dd>{reach.hosts.length ? reach.hosts.map((h) => `${h.host} (${h.skills.join(", ")})`).join("; ") : none("None")}</dd>
          <dt>Who it can pay</dt>
          <dd>
            {reach.payees.length
              ? reach.payees.map((p) => (
                  <span key={p.address} class="reach-payee">
                    <Addr value={p.address} /> <span class="mark-chip" data-mark={p.mark}>
                      <span>{p.mark === "earned" ? "Earned" : "Commissioned"}</span>
                    </span>{" "}
                    <span class="muted">({p.skills.join(", ")})</span>
                  </span>
                ))
              : none("Nobody")}
          </dd>
          <dt>The most it can spend</dt>
          <dd>{reach.spend.length ? reach.spend.map((s) => `${s.skill}: ${spendLine(config.caps, s)}`).join("; ") : none("Nothing under these skills")}</dd>
          <dt>Secrets it will ask for</dt>
          <dd>{reach.secrets.length ? reach.secrets.map((s) => `${s.name} (${s.skills.join(", ")})`).join("; ") : none("None")}</dd>
          <dt>Tool servers</dt>
          <dd>{reach.servers.length ? reach.servers.map((s) => `${s.name} at ${s.host} (${s.skill})`).join("; ") : none("None")}</dd>
        </dl>
      )}
      {reach.unread.length > 0 && (
        <div class="stack-sm" role="status">
          <p class="field-hint">Not read yet: {reach.unread.join(", ")}. What {reach.unread.length === 1 ? "it allows is" : "they allow is"} added here once read, and the quote waits until then.</p>
          {onRetry && (
            <div>
              <Button size="sm" onClick={onRetry}>
                Read them again
              </Button>
            </div>
          )}
        </div>
      )}
      {chosen > 0 && <p class="field-hint">A payment to a skill's payee is labelled Earned, or Commissioned when you publish the skill. All together the agent never spends more than the caps under Wallet{job ? "" : " and the seat's month allowance"}.</p>}
      {conflicts.length > 0 && (
        <ul class="legend">
          {conflicts.map((c) => (
            <li key={c.message} data-kind={c.kind}>
              {c.kind === "blocking" ? "Stops the quote: " : ""}
              {c.message}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** True at the width where the build sheet has a column beside it. */
export function useWide() {
  const query = "(min-width: 960px)";
  const [wide, setWide] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const m = matchMedia(query);
    const on = () => setWide(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return wide;
}
