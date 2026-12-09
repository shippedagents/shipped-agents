// The catalog as the console reads it: each listed skill's facts from its listing and, for what the listing leaves
// out, from its public bundle; search and filters that keep the catalog's own name order; the loadout's reach sheet;
// and the conflicts a loadout can cause. Pure, so the page and the tests read the same answers.

import { getAddress, type Address, type Hex } from "viem";
import type { Bundle, Entry } from "../src/skills/check.ts";
import type { Manifest } from "../src/skills/manifest.ts";
import { markOf, type Mark } from "../src/marks.ts";
import type { Listing } from "./types.ts";
import { checker } from "./checker.ts";
import { listOf } from "./verdict.ts";

export interface Bundled {
  /** The manifest as the bundle carries it, or null when it does not parse. */
  manifest: Manifest | null;
  /** SKILL.md after its front matter, for the detail sheet. */
  page: string | null;
  /** The skill hash of the files served, computed here: the catalog's listed hash should be the same. */
  hash: Hex | null;
  files: number;
}

const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

/** Reads a served bundle with the desk's own checker: the manifest, the page and the hash of exactly these files. */
export async function readBundle(bundle: Bundle): Promise<Bundled> {
  // The checker takes the bytes as the browser holds them, as it does for a folder chosen in the page.
  const entries: Entry[] = bundle.files.map((f) => ({ path: f.path, kind: "file", executable: false, bytes: bytesOf(f.content) as unknown as Entry["bytes"] }));
  const checked = (await checker()).checkSkill(entries);
  return { manifest: checked.manifest, page: checked.body, hash: checked.hash, files: bundle.files.length };
}

export interface Filters {
  query: string;
  /** Only skills that reach at least one host. */
  web: boolean;
  /** Only skills that pay someone. */
  pays: boolean;
  /** Only skills that need a secret (known once their bundle is read). */
  secret: boolean;
  /** Only skills this wallet publishes. */
  publisher: Address | null;
}

export const noFilters = (): Filters => ({ query: "", web: false, pays: false, secret: false, publisher: null });

const words = (q: string) => q.toLowerCase().split(/\s+/).filter(Boolean);

/** True when every word of the query is in the skill's name, id, description, publisher or hosts. */
export function matches(listing: Listing, query: string): boolean {
  const hay = [listing.id, listing.name, listing.description, listing.owner, ...listing.skill.hosts].join(" ").toLowerCase();
  return words(query).every((w) => hay.includes(w));
}

/**
 * The listings that pass the search and the filters, in the catalog's own order. A skill whose bundle is not read yet
 * stays in under the secret filter until it is, so a slow read never hides it.
 */
export function shown(listings: readonly Listing[], filters: Filters, bundled: ReadonlyMap<string, Bundled>): Listing[] {
  return listings.filter((l) => {
    if (!matches(l, filters.query)) return false;
    if (filters.web && l.skill.hosts.length === 0) return false;
    if (filters.pays && l.payees.length === 0) return false;
    if (filters.publisher && getAddress(l.owner) !== getAddress(filters.publisher)) return false;
    if (filters.secret) {
      const b = bundled.get(l.id);
      if (b && (b.manifest?.secrets.length ?? 0) === 0) return false;
    }
    return true;
  });
}

/** Every publisher in the catalog, once each, in the order they first appear. */
export const publishers = (listings: readonly Listing[]) => [...new Set(listings.map((l) => getAddress(l.owner)))];

export interface Reach {
  hosts: { host: string; skills: string[] }[];
  payees: { address: Address; skills: string[]; mark: Mark }[];
  spend: { skill: string; chainId: number; asset: Address; perCall: bigint; perJob: bigint; perDay: bigint | null }[];
  secrets: { name: string; skills: string[] }[];
  servers: { skill: string; name: string; host: string; tools: string[] | null }[];
  /** Skills whose bundle is not read yet, so their spend, secrets and servers are not in the sheet. */
  unread: string[];
}

const add = <T extends { skills: string[] }>(map: Map<string, T>, key: string, skill: string, make: () => T) => {
  const entry = map.get(key) ?? make();
  if (!entry.skills.includes(skill)) entry.skills.push(skill);
  map.set(key, entry);
};

/**
 * The union of what the loadout lets the agent do: hosts it can call, who it can pay and under which label, each
 * skill's spend limits, the secrets it will ask for and the tool servers it connects. `client` decides the labels: a
 * payment to a product the client publishes is Commissioned, any other Earned.
 */
export function reachOf(loadout: readonly Listing[], bundled: ReadonlyMap<string, Bundled>, client: Address | null, own: readonly { name: string; manifest: Manifest }[] = [], chosen: readonly string[] = loadout.map((l) => l.id)): Reach {
  const hosts = new Map<string, { host: string; skills: string[] }>();
  const payees = new Map<string, { address: Address; skills: string[]; mark: Mark }>();
  const secrets = new Map<string, { name: string; skills: string[] }>();
  const spend: Reach["spend"] = [];
  const servers: Reach["servers"] = [];
  // A chosen skill whose listing or files the page has not read, or whose files do not parse, reaches what nobody here knows.
  const unread: string[] = chosen.filter((id) => !loadout.some((l) => l.id === id));
  const products = loadout.map((l) => ({ id: l.id, name: l.name, owner: getAddress(l.owner), payees: l.payees.map((p) => getAddress(p)) }));
  for (const l of loadout) {
    for (const host of l.skill.hosts) add(hosts, host, l.id, () => ({ host, skills: [] }));
    for (const payee of l.payees) {
      const address = getAddress(payee);
      const mark = markOf(address, client ? { client: getAddress(client), own: [] } : null, products).mark;
      add(payees, address, l.id, () => ({ address, skills: [], mark }));
    }
    const b = bundled.get(l.id);
    if (!b) {
      unread.push(l.id);
      continue;
    }
    const m = b.manifest;
    if (!m) {
      unread.push(l.id);
      continue;
    }
    for (const s of m.spend) spend.push({ skill: l.id, chainId: s.chainId, asset: s.asset, perCall: BigInt(s.perCall), perJob: BigInt(s.perJob), perDay: s.perDay === null ? null : BigInt(s.perDay) });
    for (const name of m.secrets) add(secrets, name, l.id, () => ({ name, skills: [] }));
    for (const server of m.mcp) servers.push({ skill: l.id, name: server.name, host: new URL(server.url).host, tools: server.tools });
  }
  for (const u of own) {
    const m = u.manifest;
    for (const host of m.hosts) add(hosts, host, u.name, () => ({ host, skills: [] }));
    for (const payee of m.payees) {
      const address = getAddress(payee);
      const mark = markOf(address, client ? { client: getAddress(client), own: [] } : null, products).mark;
      add(payees, address, u.name, () => ({ address, skills: [], mark }));
    }
    for (const s of m.spend) spend.push({ skill: u.name, chainId: s.chainId, asset: s.asset, perCall: BigInt(s.perCall), perJob: BigInt(s.perJob), perDay: s.perDay === null ? null : BigInt(s.perDay) });
    for (const name of m.secrets) add(secrets, name, u.name, () => ({ name, skills: [] }));
    for (const server of m.mcp) servers.push({ skill: u.name, name: server.name, host: new URL(server.url).host, tools: server.tools });
  }
  const byKey = <T>(map: Map<string, T>) => [...map.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v);
  return { hosts: byKey(hosts), payees: byKey(payees), spend, secrets: byKey(secrets), servers, unread };
}

export interface Conflict {
  /** Blocking stops the quote; advice does not. */
  kind: "blocking" | "advice";
  /** The skills that cause it, so each row can show it. */
  skills: string[];
  message: string;
}

/** What a loadout runs into, said at the skills that cause it. */
export function conflictsOf(loadout: readonly string[], reach: Reach, limit: number, product: "job" | "seat" = "seat"): Conflict[] {
  const out: Conflict[] = [];
  if (loadout.length > limit) out.push({ kind: "blocking", skills: loadout.slice(limit), message: `A ${product} takes at most ${limit} skills, and this one would have ${loadout.length}. Removing any ${loadout.length - limit === 1 ? "one" : loadout.length - limit} of them lets you ask for a quote.` });
  // A job has no vault: a skill that asks for a secret cannot work on one.
  if (product === "job") {
    for (const id of loadout.filter((id) => reach.secrets.some((s) => s.skills.includes(id)))) out.push({ kind: "blocking", skills: [id], message: `${id} needs a secret, such as an API key, which only a monthly seat can hold. Take a seat to use it, or pick another skill for the job.` });
    return out;
  }
  for (const s of reach.secrets) {
    if (s.skills.length < 2) continue;
    out.push({ kind: "advice", skills: s.skills, message: `${listOf(s.skills)} each ask for a secret named ${s.name}. Each skill keeps its own copy, so you store it once for each of them after the seat opens; removing one of them leaves one copy fewer to store.` });
  }
  return out;
}
