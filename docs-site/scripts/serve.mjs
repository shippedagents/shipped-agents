// Serves dist/ with the response headers in headers.json, as the static host is set up to, so the content security
// policy and the 404 page can be checked before a deploy:
//
//   node scripts/serve.mjs [port]
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";

const DIST = join(import.meta.dirname, "..", "dist");
const HEADERS = JSON.parse(readFileSync(join(import.meta.dirname, "..", "headers.json"), "utf8"));
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ttf": "font/ttf", ".xml": "application/xml", ".txt": "text/plain; charset=utf-8", ".wasm": "application/wasm" };
const matches = (pattern, path) => (pattern.endsWith("*") ? path.startsWith(pattern.slice(0, -1)) : path === pattern);

createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  let file = normalize(join(DIST, path));
  if (!file.startsWith(DIST)) file = DIST;
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
  const found = existsSync(file);
  for (const [pattern, headers] of Object.entries(HEADERS)) if (matches(pattern, path)) for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  const body = readFileSync(found ? file : join(DIST, "404.html"));
  const ext = found ? extname(file) : ".html";
  res.writeHead(found ? 200 : 404, { "content-type": TYPES[ext] ?? (ext.startsWith(".pf") ? "application/octet-stream" : "application/octet-stream") });
  res.end(body);
}).listen(Number(process.argv[2] ?? 4322), () => console.log(`dist/ with headers.json on http://localhost:${process.argv[2] ?? 4322}`));
