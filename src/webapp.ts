import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Context, Hono } from "hono";

/**
 * Serves the web app the build wrote (`node ops/build-web.ts`) from the desk itself: the pages the build lists answer
 * with index.html under a strict Content-Security-Policy, and `/web/*` serves the hashed, precompressed assets.
 * Nothing is rendered on the server and nothing loads from another origin. The mount needs only the build's output.
 */
export interface WebappOptions {
  /** The build's output directory, holding manifest.json. */
  dir: string;
  /** Public RPC endpoints the page reads the chain through. Each one's origin is allowed in connect-src. */
  rpc: readonly string[];
  /** The desk's public URL. An https desk also sends HSTS and upgrades insecure requests. */
  publicUrl: string;
}

interface Manifest {
  format: string;
  entry: { js: string; css: string; html: string };
  /** The app's pages, as Hono paths: the build takes them from web/routes.ts. */
  routes: string[];
  tree: string;
  files: { path: string; bytes: number; sha256: string }[];
}

const TYPES: Record<string, string> = {
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  html: "text/html; charset=utf-8",
  svg: "image/svg+xml",
  ttf: "font/ttf",
  webp: "image/webp",
  mp4: "video/mp4",
  json: "application/json; charset=utf-8",
};

const HASHED = /\.[A-Za-z0-9]{8}\.[a-z0-9]+$/;

const originOf = (url: string) => {
  const u = new URL(url);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error(`An RPC endpoint for the web app is an http(s) URL; ${u.protocol} is not.`);
  return u.origin;
};

/** The page's Content-Security-Policy: its own origin for everything, the RPC origins for reads, no inline code. */
export function contentSecurityPolicy({ rpc, publicUrl }: Pick<WebappOptions, "rpc" | "publicUrl">) {
  const connect = [...new Set(rpc.map(originOf))].sort();
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "media-src 'self'",
    "font-src 'self'",
    `connect-src 'self'${connect.length ? ` ${connect.join(" ")}` : ""}`,
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "require-trusted-types-for 'script'",
    "trusted-types 'none'",
    ...(publicUrl.startsWith("https:") ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
}

/** Headers on every page of the app, besides the policy. */
export function pageHeaders(options: Pick<WebappOptions, "rpc" | "publicUrl">): Record<string, string> {
  return {
    "content-security-policy": contentSecurityPolicy(options),
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "permissions-policy": "accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=(), interest-cohort=()",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "cache-control": "no-cache",
    ...(options.publicUrl.startsWith("https:") ? { "strict-transport-security": "max-age=63072000; includeSubDomains" } : {}),
  };
}

interface Asset {
  body: Uint8Array;
  br: Uint8Array | null;
  gz: Uint8Array | null;
  type: string;
  cache: string;
}

/** Safari probes the first two bytes before playing. Ignore multi-range requests and validators we cannot match. */
function sendVideo(c: Context, bytes: Uint8Array, extra: Record<string, string>) {
  const size = bytes.length;
  const range = c.req.method === "GET" && !c.req.header("if-range") ? c.req.header("range") : undefined;
  const match = range?.trim().match(/^bytes=(\d*)-(\d*)$/i);
  const headers = { ...extra, "accept-ranges": "bytes" };
  if (!match || (!match[1] && !match[2])) return c.body(bytes as Uint8Array<ArrayBuffer>, 200, { ...headers, "content-length": String(size) });
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start > end) return c.body(null, 416, { ...headers, "cache-control": "no-store", "content-range": `bytes */${size}`, "content-length": "0" });
  return c.body(bytes.subarray(start, end + 1) as Uint8Array<ArrayBuffer>, 206, {
    ...headers,
    "content-range": `bytes ${start}-${end}/${size}`,
    "content-length": String(end - start + 1),
  });
}

const IMMUTABLE = "public, max-age=31536000, immutable";
/** The record pages' stylesheet names each font without its hash, so those names are kept for a day, not a year. */
const FONT_ALIAS = "public, max-age=86400";
const FONT = /^(fonts\/[\w-]+)\.[A-Za-z0-9]{8}\.ttf$/;

/**
 * Mounts the app. Returns false, and mounts nothing, when there is no build at `dir`: the desk's API and record
 * pages run the same either way.
 */
export function mountWebapp(app: Hono, options: WebappOptions): boolean {
  const manifestPath = join(options.dir, "manifest.json");
  if (!existsSync(manifestPath)) return false;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
  if (manifest.format !== "shipped-agents/web/v1") throw new Error(`${manifestPath} is not a web build this desk knows (${manifest.format}).`);

  const assets = new Map<string, Asset>();
  const read = (path: string) => (existsSync(join(options.dir, path)) ? new Uint8Array(readFileSync(join(options.dir, path))) : null);
  for (const file of manifest.files) {
    if (/\.(br|gz)$/.test(file.path)) continue;
    const ext = file.path.split(".").pop()!;
    const asset = { body: read(file.path)!, br: read(`${file.path}.br`), gz: read(`${file.path}.gz`), type: TYPES[ext] ?? "application/octet-stream", cache: HASHED.test(file.path) ? IMMUTABLE : "no-cache" };
    assets.set(file.path, asset);
    const font = file.path.match(FONT);
    if (font) assets.set(`${font[1]}.ttf`, { ...asset, cache: FONT_ALIAS });
  }
  const index = assets.get(manifest.entry.html);
  if (!index) throw new Error(`${manifestPath} names ${manifest.entry.html}, which the build did not write.`);
  const headers = pageHeaders(options);
  const settings = JSON.stringify({ rpc: [...options.rpc] });

  const send = (c: Context, asset: Asset, extra: Record<string, string>) => {
    const headers = {
      "content-type": asset.type,
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
      ...extra,
    };
    if (asset.type === "video/mp4") return sendVideo(c, asset.body, headers);
    const accepts = c.req.header("accept-encoding") ?? "";
    const [body, encoding] = asset.br && /\bbr\b/.test(accepts) ? [asset.br, "br"] : asset.gz && /\bgzip\b/.test(accepts) ? [asset.gz, "gzip"] : [asset.body, null];
    return c.body(body as Uint8Array<ArrayBuffer>, 200, {
      ...headers,
      "content-length": String(body.length),
      ...(encoding ? { "content-encoding": encoding } : {}),
      ...(asset.br || asset.gz ? { vary: "accept-encoding" } : {}),
    });
  };

  app.get("/web/settings.json", (c) => c.body(settings, 200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" }));
  app.get("/web/*", (c, next) => {
    const asset = assets.get(c.req.path.slice("/web/".length));
    if (!asset || asset === index) return next();
    return send(c, asset, { "cache-control": asset.cache });
  });
  for (const path of manifest.routes) {
    if (!path.startsWith("/") || /^\/(v1|web|agents|catalog|products|numbers|mcp|a2a|\.well-known)(\/|$)/.test(path)) throw new Error(`The web build claims ${path}, which belongs to the desk.`);
    app.get(path, (c) => send(c, index, headers));
  }
  return true;
}

/** The tree hash of the build at `dir`, for the desk's logs and its measured release notes. */
export const webTree = (dir: string): string | null => {
  const path = join(dir, "manifest.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Manifest).tree : null;
};
