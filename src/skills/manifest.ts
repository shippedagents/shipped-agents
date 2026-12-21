import { getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import { GROK_SCOPE } from "../grok/command.ts";
import { sameDomain, type DomainRef } from "../typed-data.ts";
import type { Rule } from "./rules.ts";

export const MANIFEST = "shipped.json";
export const SCHEMA = 2;

export const MAX_HOSTS = 20;
export const MAX_SPEND = 10;
export const MAX_PAYEES = 50;
export const MAX_SECRETS = 10;
export const MAX_MCP = 5;
export const MAX_MCP_TOOLS = 50;
export const MAX_SIGN = 5;
export const MAX_REQUESTS = 10_000;

/** Tools reserved by the runtime, including directly signed commands. A skill's MCP tools cannot take these names. */
export const RUNTIME_TOOLS = [
  "pay_transfer",
  "http_request",
  "wallet_status",
  "time_left",
  "job_status",
  "job_evidence",
  "shipped_record",
  "notes_list",
  "notes_read",
  "notes_write",
  "deliver",
  "skill_read",
  "buy_card",
  "card_status",
  "sign_typed_data",
  "sign_pinned_message",
  "email_send",
  "email_reply",
  "email_threads",
  "email_read",
  "web_search",
  "web_fetch",
  "shell",
  "grok_qa",
  "trade_markets",
  "trade_account",
  "trade_order",
  "trade_cancel",
  "trade_close_all",
] as const;

export const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const AMOUNT = /^\d{1,30}$/;
const VERSION = /^[0-9][0-9A-Za-z.+-]{0,31}$/;
const MCP_TOOL = /^[A-Za-z0-9_.-]{1,64}$/;
const RESERVED_WORDS = ["anthropic", "claude"];

export interface SpendLimit {
  chainId: number;
  asset: Address;
  /** Amounts are whole numbers in the asset's smallest unit, as strings. */
  perCall: string;
  perJob: string;
  /** The most the skill spends in any 24 hours across all of the agent's work. Null: only the agent's daily cap. */
  perDay: string | null;
}

export interface McpServer {
  name: string;
  url: string;
  /** The seat secret sent as the server's authorization token. */
  secret: string | null;
  /** The only tools of the server the agent may call. Null: every tool the server lists. */
  tools: string[] | null;
}

export interface Manifest {
  schema: typeof SCHEMA;
  name: string;
  version: string;
  /** The only hosts the skill's calls may reach, through the built-in HTTP and x402 tools and its MCP servers. */
  hosts: string[];
  spend: SpendLimit[];
  /** Every address the skill pays. A payment to any other address under this skill is refused. */
  payees: Address[];
  /** The wallet that publishes the skill. Its payees are marked commissioned when it hires. */
  publisher: Address | null;
  /** Names of seat secrets the skill may send, in a header, to its own hosts. */
  secrets: string[];
  mcp: McpServer[];
  limits: { requests: number | null };
  /**
   * The EIP-712 domains the skill's steps sign typed data under, each by name, version and salt. The agent signs under
   * one only when the desk lists it too (SA_SIGN_DOMAINS). Left out of a manifest that declares none.
   */
  sign?: DomainRef[];
  /** A trading skill's venues and mandate fields. Only skills shipped with the runtime declare it; left out of every other manifest. */
  trade?: TradeDeclaration;
}

/**
 * What a trading skill trades and what a client's mandate for it holds. The runtime's guard enforces the mandate; the
 * declaration says which venues the skill's instructions cover and that a mandate with exactly these fields attaches it.
 */
export interface TradeDeclaration {
  venues: { name: string; networks: string[]; markets: string[] }[];
  mandate: string[];
}

/** The venues, networks and market kinds a trading skill may name, and the fields every mandate has. */
export const TRADE_VENUES: Record<string, { networks: readonly string[]; markets: readonly string[] }> = { hyperliquid: { networks: ["testnet", "mainnet"], markets: ["perp", "spot", "outcome"] } };
export const MANDATE_FIELDS = ["markets", "maxPosition", "maxTotal", "maxLeverage", "maxLossDay", "maxLossMonth", "maxOrdersHour", "ends"] as const;

/** A manifest finding with its rule, and the top-level field it is about when there is one, so its line can be found. */
export interface ManifestFinding {
  message: string;
  rule: Rule;
  key: string | null;
}

export interface ParsedManifest {
  manifest: Manifest | null;
  problems: string[];
  warnings: string[];
  /** The same problems and warnings, in the same order, each with its rule and field. */
  found: { problems: ManifestFinding[]; warnings: ManifestFinding[] };
  /** The schema the file was written in, when it was older than the current one and was read through a migration. */
  migratedFrom: number | null;
}

const FIELDS_1 = ["name", "version", "hosts", "spend", "payees", "publisher"];
const FIELDS_2 = ["schema", ...FIELDS_1, "secrets", "mcp", "limits", "sign", "trade"];

export function skillNameProblem(name: string, what = "name"): string | null {
  if (name.length === 0) return `${what} is empty.`;
  if (name.length > 64) return `${what} is at most 64 characters.`;
  if (!SKILL_NAME.test(name)) return `${what} "${name}" is not a skill name. Use lowercase letters, digits and single hyphens, such as price-lookup.`;
  if (name === GROK_SCOPE) return `${GROK_SCOPE} is reserved for the seat's Grok credentials.`;
  const word = RESERVED_WORDS.find((w) => name.split("-").includes(w));
  if (word) return `${what} cannot contain the word ${word}.`;
  return null;
}

const quote = (value: unknown) => (typeof value === "string" ? `"${value.length > 60 ? `${value.slice(0, 60)}…` : value}"` : JSON.stringify(value));
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Reads `shipped.json` in any schema this runtime knows and returns it in the current one. Schema 1 (no `schema`
 * field) is the first release's format; it reads as schema 2 with no secrets, MCP servers or limits. The file itself
 * is never rewritten, so a skill's hash does not change when the runtime upgrades.
 */
export function parseManifest(raw: unknown): ParsedManifest {
  const problems: string[] = [];
  const warnings: string[] = [];
  const out: ParsedManifest = { manifest: null, problems, warnings, migratedFrom: null, found: { problems: [], warnings: [] } };
  const fail: Fail = (rule, key, message) => {
    problems.push(message);
    out.found.problems.push({ message, rule, key });
  };
  const warn: Fail = (rule, key, message) => {
    warnings.push(message);
    out.found.warnings.push({ message, rule, key });
  };
  if (!isObject(raw)) {
    fail("manifest-not-object", null, "The manifest is a JSON object with name, version, hosts, spend and payees.");
    return out;
  }

  let schema = 1;
  if ("schema" in raw) {
    if (!Number.isInteger(raw.schema) || (raw.schema as number) < 1) {
      fail("manifest-schema", "schema", `schema is ${quote(raw.schema)}. Write "schema": ${SCHEMA}.`);
      return out;
    }
    schema = raw.schema as number;
  }
  if (schema > SCHEMA) {
    fail("manifest-schema-newer", "schema", `This manifest uses schema ${schema}, which this version of Shipped Agents does not read yet. Update the skills tool, or write "schema": ${SCHEMA}.`);
    return out;
  }
  if (schema < SCHEMA) {
    out.migratedFrom = schema;
    warn("manifest-schema-old", null, `The manifest has no "schema": ${SCHEMA} line, so it is read as the first format. Add "schema": ${SCHEMA} to use secrets, MCP servers and limits.`);
  }
  const known = schema === 1 ? FIELDS_1 : FIELDS_2;
  for (const key of Object.keys(raw)) {
    if (known.includes(key) || (schema === 1 && key === "schema")) continue;
    if (schema === 1 && FIELDS_2.includes(key)) fail("manifest-needs-schema", key, `${key} needs "schema": ${SCHEMA} at the top of the manifest.`);
    else fail("manifest-unknown-field", key, `${key} is not a manifest field. Remove it, or check the spelling. The fields are ${FIELDS_2.join(", ")}.`);
  }

  const name = typeof raw.name === "string" ? raw.name : null;
  if (name === null) fail("manifest-name", raw.name === undefined ? null : "name", raw.name === undefined ? "name is missing. Give the skill's name, the same as in SKILL.md." : "name is text, such as price-lookup.");
  else {
    const problem = skillNameProblem(name);
    if (problem) fail("manifest-name", "name", problem);
  }

  const version = typeof raw.version === "string" ? raw.version : null;
  if (version === null) fail("manifest-version", raw.version === undefined ? null : "version", raw.version === undefined ? `version is missing. Write "version": "1.0.0".` : `version is text, such as "1.0.0".`);
  else if (!VERSION.test(version)) fail("manifest-version", "version", `version ${quote(version)} is not a version. Start with a digit and use at most 32 letters, digits, dots and dashes, such as 1.0.0.`);

  const list = (field: string, max: number): unknown[] => {
    const value = raw[field];
    if (value === undefined) {
      fail("manifest-list", null, `${field} is missing. Write "${field}": [] if the skill has none.`);
      return [];
    }
    if (!Array.isArray(value)) {
      fail("manifest-list", field, `${field} is a list in square brackets.`);
      return [];
    }
    if (value.length > max) fail("manifest-list", field, `${field} lists ${value.length} entries; the most is ${max}.`);
    return value;
  };
  const optionalList = (field: string, max: number): unknown[] => (raw[field] === undefined ? [] : list(field, max));

  const hosts: string[] = [];
  for (const [i, host] of list("hosts", MAX_HOSTS).entries()) {
    const at = `hosts ${i + 1}`;
    if (typeof host !== "string") fail("manifest-host", "hosts", `${at} is text, such as api.example.com.`);
    else if (host.startsWith("*.")) fail("manifest-host", "hosts", `${at}: ${quote(host)} uses a wildcard. List each host the skill calls, such as api.example.com.`);
    else if (!HOST.test(host.toLowerCase())) fail("manifest-host", "hosts", `${at}: ${quote(host)} is not a host name. Write the host alone, without https:// or a path, such as api.example.com.`);
    else if (hosts.includes(host.toLowerCase())) fail("manifest-host", "hosts", `${at}: ${host} is listed twice.`);
    else hosts.push(host.toLowerCase());
  }

  const address = (value: unknown, at: string, key: string): Address | null => {
    if (typeof value !== "string" || !isAddress(value, { strict: false })) {
      fail("manifest-address", key, `${at}: ${quote(value)} is not an address. Write a 0x address of 40 hexadecimal digits.`);
      return null;
    }
    return getAddress(value);
  };

  const spend: SpendLimit[] = [];
  for (const [i, entry] of list("spend", MAX_SPEND).entries()) {
    const at = `spend ${i + 1}`;
    if (!isObject(entry)) {
      fail("manifest-spend", "spend", `${at} is an object with chainId, asset, perCall and perJob.`);
      continue;
    }
    const extra = Object.keys(entry).filter((k) => !["chainId", "asset", "perCall", "perJob", "perDay"].includes(k));
    if (extra.length > 0) fail("manifest-spend", "spend", `${at}: ${extra.join(", ")} is not a spend field. The fields are chainId, asset, perCall, perJob and perDay.`);
    if (!Number.isInteger(entry.chainId) || (entry.chainId as number) <= 0) fail("manifest-spend", "spend", `${at}: chainId is the chain's number, such as 4663 for Robinhood Chain.`);
    const asset = address(entry.asset, `${at}: asset`, "spend");
    const amount = (field: string, required: boolean): bigint | null => {
      const value = entry[field];
      if (value === undefined && !required) return null;
      if (typeof value !== "string" || !AMOUNT.test(value)) {
        fail("manifest-spend-amount", "spend", `${at}: ${field} ${value === undefined ? "is missing" : `${quote(value)} is not a whole number`}. Amounts are text in the asset's smallest unit: 1 USDG is "1000000".`);
        return null;
      }
      if (BigInt(value) === 0n) {
        fail("manifest-spend-amount", "spend", `${at}: ${field} is zero. Leave the asset out of spend if the skill does not pay in it.`);
        return null;
      }
      return BigInt(value);
    };
    const perCall = amount("perCall", true);
    const perJob = amount("perJob", true);
    const perDay = amount("perDay", false);
    if (perCall !== null && perJob !== null && perCall > perJob) fail("manifest-spend-order", "spend", `${at}: perCall is more than perJob, so no call could ever be paid in full.`);
    if (perCall !== null && perDay !== null && perCall > perDay) fail("manifest-spend-order", "spend", `${at}: perCall is more than perDay, so no call could ever be paid in full.`);
    if (asset && spend.some((s) => s.chainId === entry.chainId && s.asset === asset)) fail("manifest-spend-duplicate", "spend", `${at}: chain ${String(entry.chainId)} and ${asset} are listed twice.`);
    if (asset && perCall !== null && perJob !== null && Number.isInteger(entry.chainId) && (entry.chainId as number) > 0) {
      spend.push({ chainId: entry.chainId as number, asset, perCall: perCall.toString(), perJob: perJob.toString(), perDay: perDay?.toString() ?? null });
    }
  }

  const payees: Address[] = [];
  for (const [i, value] of list("payees", MAX_PAYEES).entries()) {
    const payee = address(value, `payees ${i + 1}`, "payees");
    if (!payee) continue;
    if (payee === zeroAddress) fail("manifest-payee", "payees", `payees ${i + 1} is the zero address, which nobody can spend from.`);
    else if (payees.includes(payee)) fail("manifest-payee", "payees", `payees ${i + 1}: ${payee} is listed twice.`);
    else payees.push(payee);
  }

  const publisher = raw.publisher === undefined || raw.publisher === null ? null : address(raw.publisher, "publisher", "publisher");

  const secrets: string[] = [];
  for (const [i, value] of optionalList("secrets", MAX_SECRETS).entries()) {
    if (typeof value !== "string" || !SECRET_NAME.test(value)) fail("manifest-secret", "secrets", `secrets ${i + 1}: ${quote(value)} is not a secret name. Use capital letters, digits and underscores, starting with a letter, such as ACME_API_KEY.`);
    else if (secrets.includes(value)) fail("manifest-secret", "secrets", `secrets ${i + 1}: ${value} is listed twice.`);
    else secrets.push(value);
  }

  const mcp: McpServer[] = [];
  for (const [i, entry] of optionalList("mcp", MAX_MCP).entries()) {
    const at = `mcp ${i + 1}`;
    if (!isObject(entry)) {
      fail("manifest-mcp", "mcp", `${at} is an object with name and url, and optionally secret and tools.`);
      continue;
    }
    const extra = Object.keys(entry).filter((k) => !["name", "url", "secret", "tools"].includes(k));
    if (extra.length > 0) fail("manifest-mcp", "mcp", `${at}: ${extra.join(", ")} is not an MCP field. The fields are name, url, secret and tools.`);
    const serverName = typeof entry.name === "string" ? entry.name : null;
    if (serverName === null || serverName.length > 32 || !SKILL_NAME.test(serverName)) fail("manifest-mcp", "mcp", `${at}: name is lowercase letters, digits and single hyphens, at most 32 characters, such as search.`);
    else if (mcp.some((m) => m.name === serverName)) fail("manifest-mcp", "mcp", `${at}: the name ${serverName} is used twice.`);
    const url = mcpUrl(entry.url, at, hosts, fail);
    if (url && mcp.some((m) => m.url === url)) fail("manifest-mcp", "mcp", `${at}: ${url} is listed twice.`);
    let secret: string | null = null;
    if (entry.secret !== undefined && entry.secret !== null) {
      if (typeof entry.secret !== "string" || !SECRET_NAME.test(entry.secret)) fail("manifest-mcp-secret", "mcp", `${at}: secret is the name of a seat secret, such as ACME_MCP_TOKEN.`);
      else if (!secrets.includes(entry.secret)) fail("manifest-mcp-secret", "mcp", `${at}: the server uses the secret ${entry.secret}. List it under secrets too.`);
      else secret = entry.secret;
    }
    let tools: string[] | null = null;
    if (entry.tools !== undefined && entry.tools !== null) {
      if (!Array.isArray(entry.tools) || entry.tools.length === 0) fail("manifest-mcp-tools", "mcp", `${at}: tools is a list of the server's tool names the agent may call. Leave it out to allow every tool.`);
      else if (entry.tools.length > MAX_MCP_TOOLS) fail("manifest-mcp-tools", "mcp", `${at}: tools lists ${entry.tools.length} names; the most is ${MAX_MCP_TOOLS}.`);
      else {
        tools = [];
        for (const tool of entry.tools) {
          if (typeof tool !== "string" || !MCP_TOOL.test(tool)) fail("manifest-mcp-tools", "mcp", `${at}: ${quote(tool)} is not a tool name.`);
          else if ((RUNTIME_TOOLS as readonly string[]).includes(tool)) fail("manifest-mcp-tools", "mcp", `${at}: ${tool} is the name of a built-in tool. The server's tool would be confused with it.`);
          else if (tools.includes(tool)) fail("manifest-mcp-tools", "mcp", `${at}: ${tool} is listed twice.`);
          else tools.push(tool);
        }
      }
    }
    if (serverName && url) mcp.push({ name: serverName, url, secret, tools });
  }

  let requests: number | null = null;
  if (raw.limits !== undefined) {
    if (!isObject(raw.limits)) fail("manifest-limits", "limits", `limits is an object, such as { "requests": 50 }.`);
    else {
      const extra = Object.keys(raw.limits).filter((k) => k !== "requests");
      if (extra.length > 0) fail("manifest-limits", "limits", `limits: ${extra.join(", ")} is not a limit. The one limit is requests.`);
      const value = raw.limits.requests;
      if (value !== undefined) {
        if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > MAX_REQUESTS) fail("manifest-limits", "limits", `limits: requests is a whole number from 1 to ${MAX_REQUESTS}, the most HTTP requests one task makes under this skill.`);
        else requests = value as number;
      }
    }
  }

  const sign: DomainRef[] = [];
  for (const [i, entry] of optionalList("sign", MAX_SIGN).entries()) {
    const at = `sign ${i + 1}`;
    if (!isObject(entry)) {
      fail("manifest-sign", "sign", `${at} is an object with name, version and salt: an EIP-712 domain bound to no chain and no contract.`);
      continue;
    }
    const extra = Object.keys(entry).filter((k) => !["name", "version", "salt"].includes(k));
    if (extra.length > 0) fail("manifest-sign", "sign", `${at}: ${extra.join(", ")} is not a sign field. The fields are name, version and salt: the agent never signs under a domain bound to a chain or a contract.`);
    const { name: domainName, version: domainVersion, salt } = entry;
    if (typeof domainName !== "string" || !domainName.trim()) fail("manifest-sign", "sign", `${at}: name is the domain's name, as text.`);
    if (typeof domainVersion !== "string" || !domainVersion.trim()) fail("manifest-sign", "sign", `${at}: version is the domain's version, as text, such as "1".`);
    if (typeof salt !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(salt)) fail("manifest-sign", "sign", `${at}: salt is 32 bytes in hex, 0x and 64 hex digits.`);
    else if (extra.length === 0 && typeof domainName === "string" && domainName.trim() && typeof domainVersion === "string" && domainVersion.trim()) {
      const domain = { name: domainName, version: domainVersion, salt: salt.toLowerCase() as Hex };
      if (sign.some((d) => sameDomain(d, domain))) fail("manifest-sign", "sign", `${at}: the domain is listed twice.`);
      else sign.push(domain);
    }
  }

  const trade = raw.trade === undefined ? null : tradeOf(raw.trade, fail);
  if (spend.length > 0 && payees.length === 0) fail("manifest-payees-required", "payees", "A skill that spends has to name its payees. List every address it pays under payees.");
  if (secrets.length > 0 && hosts.length === 0) fail("manifest-secrets-need-hosts", "hosts", "The skill names secrets but no hosts. A secret is only ever sent to the skill's own hosts, so list them under hosts.");

  if (problems.length > 0 || name === null || version === null) return out;
  out.manifest = { schema: SCHEMA, name, version, hosts, spend, payees, publisher, secrets, mcp, limits: { requests }, ...(sign.length ? { sign } : {}), ...(trade ? { trade } : {}) };
  return out;
}

function tradeOf(value: unknown, fail: Fail): TradeDeclaration | null {
  const bad = (message: string) => {
    fail("manifest-trade", "trade", message);
    return null;
  };
  if (!isObject(value)) return bad(`trade is an object with venues and mandate.`);
  const extra = Object.keys(value).filter((k) => k !== "venues" && k !== "mandate");
  if (extra.length > 0) return bad(`trade: ${extra.join(", ")} is not a trade field. The fields are venues and mandate.`);
  if (!Array.isArray(value.venues) || value.venues.length === 0) return bad("trade: venues lists at least one venue, such as { \"name\": \"hyperliquid\", \"networks\": [\"testnet\"], \"markets\": [\"perp\"] }.");
  const venues: TradeDeclaration["venues"] = [];
  for (const [i, v] of value.venues.entries()) {
    const at = `trade: venues ${i + 1}`;
    if (!isObject(v) || Object.keys(v).some((k) => !["name", "networks", "markets"].includes(k))) return bad(`${at} is an object with name, networks and markets.`);
    const known = typeof v.name === "string" ? TRADE_VENUES[v.name] : undefined;
    if (!known) return bad(`${at}: ${quote(v.name)} is not a venue this runtime trades on. The venues are ${Object.keys(TRADE_VENUES).join(", ")}.`);
    if (venues.some((w) => w.name === v.name)) return bad(`${at}: ${String(v.name)} is listed twice.`);
    const list = (field: "networks" | "markets") => {
      const items = v[field];
      if (!Array.isArray(items) || items.length === 0 || items.some((n) => typeof n !== "string" || !known[field].includes(n)) || new Set(items).size !== items.length) return null;
      return items as string[];
    };
    const networks = list("networks");
    const markets = list("markets");
    if (!networks) return bad(`${at}: networks lists each of ${known.networks.join(", ")} the skill covers, once.`);
    if (!markets) return bad(`${at}: markets lists each kind of ${known.markets.join(", ")} the skill covers, once.`);
    venues.push({ name: v.name as string, networks, markets });
  }
  const mandate = value.mandate;
  if (!Array.isArray(mandate) || mandate.length !== MANDATE_FIELDS.length || MANDATE_FIELDS.some((f) => !mandate.includes(f))) return bad(`trade: mandate lists the fields every mandate holds: ${MANDATE_FIELDS.join(", ")}.`);
  return { venues, mandate: [...MANDATE_FIELDS] };
}

type Fail = (rule: Rule, key: string | null, message: string) => void;

function mcpUrl(value: unknown, at: string, hosts: string[], fail: Fail): string | null {
  const bad = (message: string) => fail("manifest-mcp-url", "mcp", message);
  if (typeof value !== "string") {
    bad(`${at}: url is the server's https address, such as https://mcp.example.com/mcp.`);
    return null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    bad(`${at}: ${quote(value)} is not a URL. Write the full https address, such as https://mcp.example.com/mcp.`);
    return null;
  }
  if (url.protocol !== "https:") bad(`${at}: the URL starts with ${url.protocol}//. MCP servers are reached over https only.`);
  else if (url.username || url.password) bad(`${at}: the URL has a user name or password in it. Put the token in a secret and name it under secret.`);
  else if (url.search || url.hash) bad(`${at}: the URL has a query or a fragment. Use the plain endpoint, and put any token in a secret.`);
  else if (url.port) bad(`${at}: the URL names port ${url.port}. MCP servers are reached on the standard https port.`);
  else if (!HOST.test(url.hostname)) bad(`${at}: ${url.hostname} is not a public host name.`);
  else if (!hosts.includes(url.hostname)) bad(`${at}: ${url.hostname} is not in hosts. Add it to hosts, so every host the skill reaches is declared in one place.`);
  else return url.href;
  return null;
}
