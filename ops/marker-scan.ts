// Looks for a private hire's words where anyone can see them. A test or a rehearsal puts marker words in what a client
// writes, then searches every GET route the desk's app registers, filled in with the hire's ids, and the bytes of every
// transaction and event on chain. A route with a parameter this file cannot fill stops the search, so a route added
// later is searched or named here.

import type { Hex } from "viem";

/** The ids a search fills routes with, by what they name. */
export interface Ids {
  tasks: string[];
  quotes: string[];
  terms: string[];
  agents: string[];
  /** Checkpoint files, by agent: `/agents/:id/checkpoints/:file`. */
  checkpoints?: string[];
}

/** The words of `marks` that `text` holds, in any case. */
export const leaks = (text: string, marks: readonly string[]) => marks.filter((m) => text.toLowerCase().includes(m.toLowerCase()));

/** Calldata or event data as the text it may hold. */
export const bytesText = (hex: Hex) => Buffer.from(hex.slice(2), "hex").toString("latin1");

/**
 * Every concrete path for the app's GET routes, each parameter filled with every id it can name. Throws for a
 * parameter it has no ids for.
 */
export function routePaths(routes: readonly { method: string; path: string }[], ids: Ids): { route: string; path: string }[] {
  const seen = new Set<string>();
  const out: { route: string; path: string }[] = [];
  for (const { method, path: route } of routes) {
    if (method !== "GET" || seen.has(route)) continue;
    seen.add(route);
    let paths = [unpatterned(route)];
    for (const [, name] of route.matchAll(/:(\w+)/g)) {
      const values = valuesFor(route, name!, ids);
      paths = paths.flatMap((p) => values.map((v) => p.replace(new RegExp(`:${name}(?![\\w])`), encodeURIComponent(v))));
    }
    // A wildcard serves files from the app's own build, the same for every hire.
    for (const path of paths) out.push({ route, path: path.replace(/\/\*$/, "/") });
  }
  return out;
}

/** A route without the patterns its parameters carry, `{…}`, nested braces included. */
function unpatterned(route: string): string {
  let out = "";
  let depth = 0;
  for (const c of route) {
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (depth === 0) out += c;
  }
  return out;
}

function valuesFor(route: string, name: string, ids: Ids): string[] {
  const under = (...prefixes: string[]) => prefixes.some((p) => route.startsWith(p));
  if (name === "hash") return ids.terms;
  if (name === "taskId") return ids.tasks;
  if (name === "agentId") return ids.agents;
  if (name === "n" || name === "part") return ["1", "2"];
  // A parameter that takes one of a few words, such as the web app's pages for each product or seat tab: each of them.
  const words = new RegExp(`:${name}\\{([\\w|]+)\\}`).exec(route)?.[1];
  if (words) return words.split("|");
  if (name === "file") return ids.checkpoints?.length ? ids.checkpoints : ["0.json"];
  // A note, a topup, a catalog product or an operator's record: none of them carries what a client wrote in its terms.
  if (name === "name" || name === "topupId") return ["notes"];
  // A job on the outside board, by its number there: its text comes from the board's poster, never from a hire.
  if (name === "job" && route.startsWith("/v1/ops/board-auto/")) return ["1"];
  // A link in a client's email update: its page says what the link does, and holds nothing of any hire.
  if (name === "token" && route.startsWith("/notices/")) return ["none"];
  if (name === "id") {
    if (under("/v1/tasks/", "/tasks/", "/v1/ops/tasks/")) return ids.tasks;
    if (under("/v1/quotes/", "/quotes/")) return ids.quotes;
    // A bundle names its seats' quotes and tasks by id, with each task's view, which the task routes are searched for.
    if (under("/v1/bundles/")) return ["00000000-0000-4000-8000-000000000000"];
    if (under("/agents/", "/v1/agents/", "/seats/", "/v1/seats/", "/v1/ops/agents/", "/v1/ops/seats/")) return ids.agents;
    if (under("/v1/catalog/", "/catalog/", "/products/", "/v1/ops/catalog/")) return ["none"];
    // The web app's page for a catalog listing, which a hire's words never reach.
    if (under("/list/")) return ["00000000-0000-4000-8000-000000000000"];
    if (under("/v1/ops/")) return ["none"];
  }
  throw new Error(`The route ${route} takes :${name}, which ops/marker-scan.ts does not fill. Name its ids there so the route is searched.`);
}
