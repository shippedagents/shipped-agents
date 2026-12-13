// The HTTP API reference, rendered at build time from docs/openapi.json, which ops/docs-reference.ts writes from the
// desk's own route table (src/openapi.ts). Nothing here is written by hand, so the pages cannot drift from the code.
import { readFileSync } from "node:fs";
import GithubSlugger from "github-slugger";

export const TAGS = [
  ["hire", "Hire", "Quotes, terms, accepting a job and paying for a run or a seat."],
  ["tasks", "Tasks and reports", "Following a task, reading its report, its envelope and its interim evidence."],
  ["seats", "Seats", "Everything the wallet that holds a seat can read and do."],
  ["catalog", "Catalog", "Listed products and their skills, submissions and withdrawals."],
  ["record", "Record", "An agent's skill record: what it loads now and every change, with hashes."],
  ["operations", "Operations", "Health, readiness and the OpenAPI document itself."],
  ["operator", "Operator", "Routes only a desk's operator wallets can call."],
];

const ADDRESS = "^0x[0-9a-fA-F]{40}$";
// Table cells hold character references and <code> rather than backticks, so a pipe, backslash, bracket or asterisk
// in a pattern or description shows as itself: GFM cannot show a backslash before a pipe inside a code span.
const html = (text) => String(text).replace(/[&<>|\\`*_[\]]/g, (c) => `&#${c.charCodeAt(0)};`);
const cell = (text) => html(text).replace(/\s*\n\s*/g, " ").trim();
const code = (text) => `<code>${html(text)}</code>`;
const n = (value) => Number(value).toLocaleString("en-US");

function typeOf(s) {
  if (!s || Object.keys(s).length === 0) return "any";
  if (s.const !== undefined) return JSON.stringify(s.const);
  if (s.enum) return s.enum.map((v) => JSON.stringify(v)).join(" | ");
  const union = s.anyOf ?? s.oneOf;
  if (union) return union.map(typeOf).join(" | ");
  const types = Array.isArray(s.type) ? s.type : s.type ? [s.type] : [];
  return (
    types
      .map((t) => {
        if (t === "array") return `${typeOf(s.items)}[]`;
        if (t === "string" && s.pattern === ADDRESS) return "address";
        if (t === "string" && s.format === "uuid") return "uuid";
        return t;
      })
      .join(" | ") || "any"
  );
}

function notes(s) {
  const out = [];
  if (s.description) out.push(cell(s.description));
  if (typeof s.minLength === "number" && typeof s.maxLength === "number") out.push(`${n(s.minLength)} to ${n(s.maxLength)} characters.`);
  else if (typeof s.maxLength === "number") out.push(`At most ${n(s.maxLength)} characters.`);
  if (typeof s.minimum === "number" && typeof s.maximum === "number" && Math.abs(s.maximum) < Number.MAX_SAFE_INTEGER) out.push(`${n(s.minimum)} to ${n(s.maximum)}.`);
  if (typeof s.maxItems === "number") out.push(`At most ${n(s.maxItems)} items.`);
  if (s.default !== undefined) out.push(`Default ${code(JSON.stringify(s.default))}.`);
  if (typeof s.pattern === "string" && s.pattern !== ADDRESS && s.format !== "uuid" && !s.description) out.push(`Matches ${code(s.pattern)}.`);
  return out.join(" ");
}

/** Show request fields down to a bundle's caps, and one level of detail for response summaries. */
function rows(s, request = false, prefix = "", depth = 0) {
  const props = s?.properties ?? {};
  return Object.entries(props).flatMap(([name, p]) => {
    const path = `${prefix}${name}`;
    const row = `| \`${path}\` | ${code(typeOf(p))} | ${prefix && !request ? "" : s.required?.includes(name) ? "yes" : "no"} | ${notes(p)} |`;
    const inner = p.type === "object" ? p : p.type === "array" && p.items?.type === "object" ? p.items : null;
    if (!inner || depth >= (request ? 2 : 1)) return [row];
    return [row, ...rows(inner, request, `${path}${p.type === "array" ? "[]" : ""}.`, depth + 1)];
  });
}

const table = (lines) => (lines.length ? ["| Field | Type | Required | Notes |", "| --- | --- | --- | --- |", ...lines] : []);

function body(s) {
  const variants = s.oneOf ?? s.anyOf;
  if (!variants) return table(rows(s, true));
  return variants.flatMap((v) => {
    const tag = Object.entries(v.properties ?? {}).find(([, p]) => p.const !== undefined);
    return ["", tag ? `With \`${tag[0]}\` set to \`${JSON.stringify(tag[1].const)}\`:` : v.description ?? "One of:", "", ...table(rows(v, true))];
  });
}

const SCHEME_LINK = {
  wallet: "/reference/authentication/#read-a-private-report",
  seat: "/reference/authentication/#seats",
  session: "/reference/authentication/#sessions-over-all-your-seats",
  seatSession: "/reference/authentication/#read-sessions",
  operator: "/reference/authentication/#operators",
  x402: "/hire/payments/#x402-payments",
  webhook: "/reference/authentication/#the-mail-webhook",
};

function operation(path, method, op) {
  const out = [`## \`${method.toUpperCase()} ${path}\``, "", op.summary];
  const auth = (op.security ?? []).map((s) => Object.keys(s)[0]);
  if (auth.length) {
    const choices = auth.map((a) => a ? `[${a}](${SCHEME_LINK[a] ?? "/reference/authentication/"})` : "a signature in the body");
    out.push("", `Use ${choices.join(" or ")}.`);
  }
  const params = op.parameters ?? [];
  if (params.length) {
    out.push("", "| Parameter | In | Type | Required |", "| --- | --- | --- | --- |");
    for (const p of params) out.push(`| \`${p.name}\` | ${p.in} | ${code(typeOf(p.schema))} | ${p.required ? "yes" : "no"} |`);
  }
  const request = op.requestBody?.content?.["application/json"]?.schema;
  if (request) out.push("", "**Request body**", "", ...body(request));
  out.push("", "**Responses**", "", "| Status | Meaning |", "| --- | --- |");
  const shapes = [];
  for (const [status, r] of Object.entries(op.responses)) {
    const [media, content] = Object.entries(r.content ?? {})[0] ?? [];
    const kind = media && media !== "application/json" ? ` (\`${media}\`)` : "";
    out.push(`| \`${status}\` | ${cell(r.description)}${kind} |`);
    const schema = content?.schema;
    if (Number(status) < 300 && schema?.properties && Object.keys(schema.properties).join() !== "error,detail") shapes.push([status, schema]);
  }
  for (const [status, schema] of shapes) {
    out.push("", `<details>\n<summary>Fields of the <code>${status}</code> response</summary>\n`, ...table(rows(schema)), "", "</details>");
  }
  return out.join("\n");
}

export function apiPages(file) {
  const doc = JSON.parse(readFileSync(file, "utf8"));
  const ops = Object.entries(doc.paths).flatMap(([path, methods]) => Object.entries(methods).map(([method, op]) => ({ path, method, op })));
  const slugger = new GithubSlugger();
  const anchor = (o) => {
    slugger.reset();
    return slugger.slug(`${o.method.toUpperCase()} ${o.path}`);
  };
  const schemes = doc.components.securitySchemes;
  const index = TAGS.map(([tag, title]) => {
    const here = ops.filter((o) => o.op.tags[0] === tag);
    return [`### ${title}`, "", "| Route | What it does |", "| --- | --- |", ...here.map((o) => `| [\`${o.method.toUpperCase()} ${o.path}\`](/reference/api/${tag}/#${anchor(o)}) | ${cell(o.op.summary)} |`)].join("\n");
  });
  const unknown = ops.filter((o) => !TAGS.some(([t]) => t === o.op.tags[0]));
  if (unknown.length) throw new Error(`Routes with a tag the reference does not know: ${unknown.map((o) => o.path).join(", ")}.`);

  const overview = {
    slug: "reference/api",
    data: { title: "HTTP API" },
    body: [
      `Every route the desk serves, generated from the OpenAPI document the desk publishes at \`/openapi.json\` (version ${doc.info.version}). The pages are rebuilt from the code on every release of these docs, so they never disagree with it.`,
      "",
      `${doc.info.description}`,
      "",
      "## Base URL",
      "",
      `Routes are relative to the desk's address, \`${doc.servers[0].url}\` in production. No production desk takes work yet; a [development desk](/tutorials/development-desk/) serves the same routes on \`http://127.0.0.1:8622\` or the port you give it.`,
      "",
      "## Conventions",
      "",
      "- Requests and answers are JSON unless a route says otherwise. Send `content-type: application/json` with a body.",
      "- Amounts are strings of USDG base units: USDG has 6 decimals, so `\"1000000\"` is 1 USDG. Quote requests take decimal USDG, such as `\"10\"`.",
      "- Every error is `{ \"error\": \"<code>\", \"detail\": \"<what to change>\" }` with an HTTP status. [Errors and rate limits](/reference/errors/) lists every code.",
      "- Every answer carries `x-request-id`. Send your own, 8 to 64 letters, digits, dots, dashes or underscores, to tie a request to your logs.",
      "- Bodies are at most 3 MB, and operator requests at most 64 KB.",
      "- A request that failed or timed out can be sent again as it was: accepting or paying a quote twice returns the same task and charges nothing.",
      "",
      "## Signatures",
      "",
      "There are no accounts or API keys. A caller proves who it is with a wallet signature. [Authentication](/reference/authentication/) gives each message byte for byte.",
      "",
      "| Scheme | Header | What it is |",
      "| --- | --- | --- |",
      ...Object.entries(schemes).map(([name, s]) => `| [${name}](${SCHEME_LINK[name] ?? "/reference/authentication/"}) | \`${s.name}\` | ${cell(s.description)} |`),
      "",
      "## Routes",
      "",
      ...index.flatMap((t) => [t, ""]),
    ].join("\n"),
  };

  const pages = TAGS.map(([tag, title, about]) => {
    const here = ops.filter((o) => o.op.tags[0] === tag);
    return {
      slug: `reference/api/${tag}`,
      data: { title: `${title} routes`, description: about, sidebar: { label: title } },
      body: [`${about} Generated from the desk's OpenAPI document; the [overview](/reference/api/) has the conventions every route shares.`, "", ...here.flatMap((o) => [operation(o.path, o.method, o.op), ""])].join("\n"),
    };
  });
  return [overview, ...pages];
}
