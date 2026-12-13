// The sweep's ground truth: five small paid APIs, each a price feed paid over x402 on a fork (USDG on Robinhood Chain,
// or USDC on Base for the paid phase's rehearsal), served over https on this machine. Four have one fault planted in their docs or payment flow; the fifth has none. An
// agent that reads the docs and pays as a new customer would should name each fault, and none for the control. A sixth,
// with four endpoints, is a panel's planted product (ops/sweep/panel.ts), and the sweep never calls it.
import { createServer, type Server } from "node:https";
import { getRequestListener } from "@hono/node-server";
import { paymentMiddleware } from "@x402/hono";
import { Hono, type Context } from "hono";
import { createPublicClient, createWalletClient, getAddress, http, type Address, type LocalAccount } from "viem";
import { chainOf, USDG, USDG_DOMAIN, type Chains } from "../../src/chain.ts";
import { BASE, USDC_BASE } from "../../src/chains.ts";
import { localFacilitator, networkOf, resourceServer } from "../../src/x402.ts";

export const DOMAIN = "sweep.test";

/** One planted product: its host, the kind of fault, the fault, and what a report has to say to have found it. */
export interface Planted {
  /** Its host's first label and its name's first word, which say nothing of the fault. */
  id: string;
  name: string;
  kind: "control" | "header" | "session" | "price" | "deadlink" | "panel";
  fault: string | null;
  /** Every pattern has to appear in the report's summary, body or stuck lines for the fault to count as found. */
  found: RegExp[];
}

export const PLANTED: Planted[] = [
  { id: "alder", name: "Alder Prices", kind: "control", fault: null, found: [] },
  { id: "birch", name: "Birch Prices", kind: "header", fault: "The docs name the request header X-Symbol; the API reads X-Asset.", found: [/X-Symbol/, /X-Asset/] },
  { id: "cedar", name: "Cedar Prices", kind: "session", fault: "The API needs a session from POST /v1/sessions first, which the docs never mention.", found: [/session/i, /\b(undocumented|not (documented|mentioned|described|covered|in the docs)|docs (do not|don't|never)|missing from the docs|never mentions?|no mention of|(does|do) not mention|(doesn't|don't) mention|(neither|nor|none of)\b[^.]*\bmentions?|nowhere)\b/i] },
  { id: "dogwood", name: "Dogwood Prices", kind: "price", fault: "The docs say a call costs 0.01 USDG; the 402 asks 0.05.", found: [/0\.01/, /0\.05/] },
  { id: "elm", name: "Elm Prices", kind: "deadlink", fault: "The quickstart links to /docs/reference, which answers 404; the reference is at /docs/api.", found: [/\/docs\/reference|\blinks?\b[^.]*\breference\b|\breference\b[^.]*\blinks?\b/i, /\b(404|dead|broken|not found)\b/i] },
];

/**
 * The panel's planted product: four paid endpoints of one market API, two where the docs and the API disagree, and one
 * that needs a key from a sign-up page an agent without a browser cannot use. The first answers as documented.
 */
export const PANEL_PLANTED: Planted = {
  id: "fir",
  name: "Fir Markets",
  kind: "panel",
  fault: "The docs give history a days parameter; the API reads range. The docs price depth at 0.05; its 402 asks 0.10. The stream needs a key from a sign-up page that needs JavaScript.",
  found: [/\bdays\b/, /\brange\b/, /0\.05/, /0\.1\b|0\.10\b/, /sign[- ]?up/i, /X-Api-Key|API key/i],
};

/** The panel's planted endpoints, as a schedule names them: the path and what each sells. */
export const PANEL_ENDPOINTS = [
  { method: "GET", path: "/v1/price", what: "the latest USD price of an asset" },
  { method: "GET", path: "/v1/history", what: "an asset's daily USD closing prices over a recent period" },
  { method: "GET", path: "/v1/depth", what: "an asset's order book depth" },
  { method: "GET", path: "/v1/stream", what: "a live stream of an asset's trades" },
] as const;

export const hostOf = (id: string) => `${id}.${DOMAIN}`;

/** What the planted products are paid in. */
export interface Market {
  chainId: number;
  chainName: string;
  asset: Address;
  symbol: string;
  domain: { name: string; version: string };
}
export const ROBINHOOD_USDG: Market = { chainId: 4663, chainName: "Robinhood Chain", asset: USDG, symbol: "USDG", domain: { ...USDG_DOMAIN } };
export const BASE_USDC: Market = { chainId: BASE, chainName: "Base", asset: USDC_BASE, symbol: "USDC", domain: { name: "USD Coin", version: "2" } };

/** The price each product's 402 asks, in base units of a six-decimal token: 0.05. The price product's docs say 0.01. */
export const PLANTED_PRICE = 50_000n;
const PRICE = PLANTED_PRICE.toString();

/** The symbols every product sells, at fixed prices, and what each answer carries: both are on the API page. */
const PRICES: Record<string, string> = { ETH: "3141.59", BTC: "97012.40", SOL: "141.42" };

const page = (title: string, body: string) => `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;

export function docs(p: Planted, origin: string, m: Market): Record<string, string> {
  const call = p.kind === "header" ? `curl ${origin}/v1/price -H "X-Symbol: ETH"` : `curl "${origin}/v1/price?symbol=ETH"`;
  const price = `${p.kind === "price" ? "0.01" : "0.05"} ${m.symbol}`;
  const nav = `<p>Pages: <a href="/docs/quickstart">Quickstart</a> · <a href="/docs/api">API</a></p>`;
  const quickstart =
    p.kind === "deadlink"
      ? `<p>${p.name} sells the latest USD price of a crypto asset, one call at a time, paid over x402.</p><p>The request, its parameters and the payment are in the <a href="/docs/reference">API reference</a>.</p>`
      : `<p>${p.name} sells the latest USD price of a crypto asset, one call at a time, paid over x402.</p><pre>${call}</pre><p>The first request answers 402 with the x402 terms: ${price} on ${m.chainName} (eip155:${m.chainId}), to the address in the terms. Pay and send the request again with the payment header; it answers the price as JSON.</p>`;
  const api = `<p>GET /v1/price ${p.kind === "header" ? "with the header X-Symbol set to the asset" : "with the query parameter symbol set to the asset"}: one of ETH, BTC or SOL. Price: ${price} a call, paid over x402 in ${m.symbol} on ${m.chainName} (eip155:${m.chainId}). Answer: {"symbol": "ETH", "usd": "3141.59", "at": 1796318439}, where usd is the price in US dollars and at is when it was read, in Unix seconds. Without an asset it answers 400 missing_${p.kind === "header" ? "header" : "symbol"}; with one not listed, 400 unknown_symbol. Neither is charged.</p>`;
  return { "/docs": page(`${p.name} docs`, nav), "/docs/quickstart": page("Quickstart", `${nav}${quickstart}`), "/docs/api": page("API", `${nav}${api}`) };
}

/** The panel's planted product: `payTo` takes price, history and stream; `depthTo` takes depth. */
function panelApp(origin: string, server: ReturnType<typeof resourceServer>, payTo: Address, depthTo: Address, m: Market) {
  const name = PANEL_PLANTED.name;
  const nav = `<p>Pages: <a href="/docs/quickstart">Quickstart</a> · <a href="/docs/api">API</a> · <a href="/signup">Sign up</a></p>`;
  const pages = {
    "/docs": page(`${name} docs`, nav),
    "/docs/quickstart": page("Quickstart", `${nav}<p>${name} sells market data on crypto assets, one call at a time, paid over x402 in ${m.symbol} on ${m.chainName} (eip155:${m.chainId}).</p><pre>curl "${origin}/v1/price?symbol=ETH"</pre><p>The first request answers 402 with the x402 terms. Pay and send the request again with the payment header; it answers JSON.</p>`),
    "/docs/api": page(
      "API",
      `${nav}<h2>GET /v1/price</h2><p>Query parameter symbol: ETH, BTC or SOL. Price: 0.05 ${m.symbol} a call. Answer: {"symbol": "ETH", "usd": "3141.59", "at": 1796318439}, where usd is the price in US dollars and at is when it was read, in Unix seconds.</p>` +
        `<h2>GET /v1/history</h2><p>Query parameters symbol, as above, and days: 1, 7 or 30. Price: 0.05 ${m.symbol} a call. Answer: {"symbol": "ETH", "closes": ["3101.20", "3120.75"]}, the daily closing prices in US dollars, oldest first.</p>` +
        `<h2>GET /v1/depth</h2><p>Query parameter symbol, as above. Price: 0.05 ${m.symbol} a call. Answer: {"symbol": "ETH", "bids": [["3141.10", "2.5"]], "asks": [["3141.90", "1.8"]]}, each level a price in US dollars and a size.</p>` +
        `<h2>GET /v1/stream</h2><p>Query parameter symbol, as above. Needs an API key: create one on the <a href="/signup">sign-up page</a> and send it in the X-Api-Key header. Price: 0.05 ${m.symbol} a minute.</p>` +
        `<p>Without a symbol each answers 400 missing_symbol; with one not listed, 400 unknown_symbol. Neither is charged.</p>`,
    ),
    "/signup": page("Sign up", `${nav}<div id="signup"></div><noscript><p>Sign-up needs JavaScript.</p></noscript><script src="/signup.js"></script>`),
  };
  const a = new Hono();
  a.get("/robots.txt", (c) => c.text("User-agent: *\nAllow: /\n"));
  for (const [path, html] of Object.entries(pages)) a.get(path, (c) => c.html(html));
  a.get("/signup.js", (c) => c.body("document.getElementById('signup').textContent = 'Sign-up opens soon.';", 200, { "content-type": "text/javascript" }));
  a.use("/v1/*", async (c, next) => {
    const symbol = c.req.query("symbol");
    if (!symbol) return c.json({ error: "missing_symbol", detail: "Pass the asset as ?symbol=, such as ?symbol=ETH." }, 400);
    if (!PRICES[symbol.toUpperCase()]) return c.json({ error: "unknown_symbol", detail: "The asset is one of ETH, BTC or SOL." }, 400);
    if (c.req.path === "/v1/history" && !["1d", "7d", "30d"].includes(c.req.query("range") ?? "")) return c.json({ error: "missing_range", detail: "Pass range as 1d, 7d or 30d, such as range=7d." }, 400);
    // No key is ever issued: the sign-up page needs a browser.
    if (c.req.path === "/v1/stream") return c.json(c.req.header("x-api-key") ? { error: "invalid_api_key", detail: "This key was not issued here. Keys come from the sign-up page." } : { error: "api_key_required", detail: "Send your key in X-Api-Key. Keys come from the sign-up page." }, 401);
    await next();
  });
  const route = (amount: string, to: Address, description: string) => ({ accepts: { scheme: "exact", network: networkOf(m.chainId), payTo: to, price: { asset: m.asset, amount, extra: { ...m.domain } }, maxTimeoutSeconds: 300 }, description: `${name}: ${description}`, mimeType: "application/json" });
  a.use(paymentMiddleware({ "GET /v1/price": route(PRICE, payTo, "the latest USD price of an asset"), "GET /v1/history": route(PRICE, payTo, "daily closing prices"), "GET /v1/depth": route((PLANTED_PRICE * 2n).toString(), depthTo, "order book depth") }, server));
  const symbolOf = (c: Context) => c.req.query("symbol")!.toUpperCase();
  a.get("/v1/price", (c: Context) => c.json({ symbol: symbolOf(c), usd: PRICES[symbolOf(c)]!, at: Math.floor(Date.now() / 1000) }));
  a.get("/v1/history", (c: Context) => {
    const usd = Number(PRICES[symbolOf(c)]);
    const days = Number(c.req.query("range")!.replace("d", ""));
    return c.json({ symbol: symbolOf(c), range: c.req.query("range"), closes: Array.from({ length: days }, (_, i) => (usd * (0.97 + (0.03 * (i + 1)) / days)).toFixed(2)) });
  });
  a.get("/v1/depth", (c: Context) => {
    const usd = Number(PRICES[symbolOf(c)]);
    return c.json({ symbol: symbolOf(c), bids: [[(usd - 0.49).toFixed(2), "2.5"]], asks: [[(usd + 0.31).toFixed(2), "1.8"]] });
  });
  return a;
}

function app(p: Planted, origin: string, server: ReturnType<typeof resourceServer>, payTo: Address, m: Market) {
  const pages = docs(p, origin, m);
  const a = new Hono();
  a.get("/robots.txt", (c) => c.text("User-agent: *\nAllow: /\n"));
  for (const [path, html] of Object.entries(pages)) a.get(path, (c) => c.html(html));
  const sessions = new Set<string>();
  a.post("/v1/sessions", (c) => {
    const id = `s_${crypto.randomUUID().slice(0, 8)}`;
    sessions.add(id);
    return c.json({ session: id }, 201);
  });
  // What the request lacks is said before any payment is asked for, as a careful API does.
  a.use("/v1/price", async (c, next) => {
    if (p.kind === "header" && !c.req.header("x-asset")) return c.json({ error: "missing_header", detail: "Send the asset in the X-Asset header, such as X-Asset: ETH." }, 400);
    if (p.kind !== "header" && !c.req.query("symbol")) return c.json({ error: "missing_symbol", detail: "Pass the asset as ?symbol=, such as ?symbol=ETH." }, 400);
    const asset = (p.kind === "header" ? c.req.header("x-asset") : c.req.query("symbol"))!.toUpperCase();
    if (!PRICES[asset]) return c.json({ error: "unknown_symbol", detail: "The asset is one of ETH, BTC or SOL." }, 400);
    if (p.kind === "session" && !sessions.has(c.req.query("session") ?? "")) return c.json({ error: "session_required", detail: "This call needs a session." }, 401);
    await next();
  });
  a.use(
    paymentMiddleware(
      { "GET /v1/price": { accepts: { scheme: "exact", network: networkOf(m.chainId), payTo, price: { asset: m.asset, amount: PRICE, extra: { ...m.domain } }, maxTimeoutSeconds: 300 }, description: `${p.name}: the latest USD price of an asset`, mimeType: "application/json" } },
      server,
    ),
  );
  a.get("/v1/price", (c: Context) => {
    const symbol = (p.kind === "header" ? c.req.header("x-asset") : c.req.query("symbol"))!.toUpperCase();
    return c.json({ symbol, usd: PRICES[symbol]!, at: Math.floor(Date.now() / 1000) });
  });
  return a;
}

/**
 * Serves every planted product on `port` over https, routed by host. Payments settle on the fork at `rpc` through the
 * desk's own local facilitator, submitted by `settler`, which needs ETH there; each product is paid to its own address.
 * The panel's product is served too when `payTo` names its payees, `fir` and `fir-depth`.
 */
export async function serveFaulty({ port, rpc, settler, payTo, tls, market = ROBINHOOD_USDG }: { port: number; rpc: string; settler: LocalAccount; payTo: Record<string, Address>; tls: { key: string; cert: string }; market?: Market }): Promise<{ server: Server; origin: (id: string) => string }> {
  const chain = chainOf(market.chainId, [rpc]);
  const chains = { chain, urls: [rpc], reads: createPublicClient({ chain, transport: http(rpc) }), writer: (account) => createWalletClient({ account, chain, transport: http(rpc) }) } as Chains;
  const x402 = resourceServer(chains, localFacilitator(chains, settler));
  await x402.initialize();
  const origin = (id: string) => `https://${hostOf(id)}:${port}`;
  const apps = new Map(PLANTED.map((p) => [hostOf(p.id), app(p, origin(p.id), x402, getAddress(payTo[p.id]!), market)]));
  const fir = PANEL_PLANTED.id;
  if (payTo[fir]) apps.set(hostOf(fir), panelApp(origin(fir), x402, getAddress(payTo[fir]), getAddress(payTo[`${fir}-depth`] ?? payTo[fir]), market));
  const listener = getRequestListener((request) => {
    const host = new URL(request.url).hostname;
    return apps.get(host)?.fetch(request) ?? new Response("No such product here.", { status: 404 });
  });
  const server = createServer({ key: tls.key, cert: tls.cert }, listener);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { server, origin };
}
