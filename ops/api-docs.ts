// Writes docs/api.md from the desk's OpenAPI document, the same one /openapi.json serves, so the two cannot drift.
//
//   node --disable-warning=ExperimentalWarning ops/api-docs.ts           write docs/api.md
//   node --disable-warning=ExperimentalWarning ops/api-docs.ts --check   exit 1 when docs/api.md is stale
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openapi } from "../src/openapi.ts";

export const DESK = "https://desk.shippedagents.com";
export const API_DOC = join(import.meta.dirname, "..", "docs", "api.md");

type Schema = Record<string, unknown> & { type?: string | string[]; properties?: Record<string, Schema>; required?: string[]; items?: Schema; anyOf?: Schema[]; oneOf?: Schema[]; enum?: unknown[]; const?: unknown; description?: string };
type Operation = { summary: string; tags: string[]; security?: Record<string, unknown>[]; parameters?: { name: string; in: string; required: boolean; schema: Schema }[]; requestBody?: { content: Record<string, { schema: Schema }> }; responses: Record<string, { description: string; content?: Record<string, { schema?: Schema }> }> };

const TAGS: [string, string][] = [
  ["hire", "Hire"],
  ["tasks", "Tasks and reports"],
  ["seats", "Seats"],
  ["catalog", "Catalog"],
  ["record", "Record"],
  ["operations", "Operations"],
  ["operator", "Operator"],
];

const ADDRESS = "^0x[0-9a-fA-F]{40}$";
// GFM splits a table row at any pipe a backslash does not escape, code spans included. A pipe is escaped with the
// backslashes right before it; other backslashes stay, since a code span such as a pattern shows them as written.
export const cell = (text: string) => text.replace(/\\*\|/g, (run) => run.replace(/[\\|]/g, "\\$&")).replace(/\n+/g, " ");

function typeOf(s: Schema | undefined): string {
  if (!s || Object.keys(s).length === 0) return "any";
  if (s.const !== undefined) return JSON.stringify(s.const);
  if (s.enum) return s.enum.map((v) => JSON.stringify(v)).join(" \\| ");
  const union = s.anyOf ?? s.oneOf;
  if (union) return union.map(typeOf).join(" \\| ");
  const types = Array.isArray(s.type) ? s.type : s.type ? [s.type] : [];
  return types
    .map((t) => {
      if (t === "array") return `${typeOf(s.items)}[]`;
      if (t === "string" && s.pattern === ADDRESS) return "address";
      if (t === "string" && s.format === "uuid") return "uuid";
      return t;
    })
    .join(" \\| ") || "any";
}

function notes(s: Schema): string {
  const out: string[] = [];
  if (s.description) out.push(s.description);
  const n = (v: unknown) => Number(v).toLocaleString("en-US");
  if (typeof s.minLength === "number" && typeof s.maxLength === "number") out.push(`${n(s.minLength)} to ${n(s.maxLength)} characters.`);
  else if (typeof s.maxLength === "number") out.push(`At most ${n(s.maxLength)} characters.`);
  if (typeof s.maxItems === "number") out.push(`At most ${n(s.maxItems)}.`);
  if (s.default !== undefined) out.push(`Default ${JSON.stringify(s.default)}.`);
  if (typeof s.pattern === "string" && s.pattern !== ADDRESS && !s.description) out.push(`Matches \`${s.pattern}\`.`);
  return out.join(" ");
}

function fieldRows(s: Schema, prefix = ""): string[] {
  return Object.entries(s.properties ?? {}).flatMap(([name, field]) => {
    const path = `${prefix}${name}`;
    const row = `| \`${path}\` | ${typeOf(field)} | ${s.required?.includes(name) ? "yes" : "no"} | ${cell(notes(field))} |`;
    return [row, ...fieldRows(field, `${path}.`)];
  });
}

function fields(s: Schema): string[] {
  const rows = fieldRows(s);
  return rows.length ? ["| Field | Type | Required | Notes |", "| --- | --- | --- | --- |", ...rows] : [];
}

function body(s: Schema): string[] {
  const variants = s.oneOf ?? s.anyOf;
  if (!variants) return ["", ...fields(s)];
  return variants.flatMap((v) => {
    const tag = Object.entries(v.properties ?? {}).find(([, p]) => p.const !== undefined);
    return [``, tag ? `With \`${tag[0]}\` ${JSON.stringify(tag[1].const)}:` : v.description ?? "One of:", ``, ...fields(v)];
  });
}

/** The top-level fields of an answer. An error's are always `error` and `detail`, so they are not repeated. */
const responseFields = (s: Schema | undefined) => {
  const names = Object.keys(s?.properties ?? {});
  if (names.length === 0 || names.join() === "error,detail") return "";
  return ` Fields: ${names.map((n) => `\`${n}\``).join(", ")}.`;
};

/** docs/api.md for an OpenAPI document as `openapi()` builds it. */
export function render(doc: ReturnType<typeof openapi>): string {
  const paths = doc.paths as Record<string, Record<string, Operation>>;
  const schemes = (doc.components as { securitySchemes: Record<string, { description: string; name: string }> }).securitySchemes;
  const out = [
    "# Shipped Agents API",
    "",
    `Generated from the desk's \`/openapi.json\`. Version ${doc.info.version}.`,
    "",
    doc.info.description,
    "",
    `Every route is relative to \`${doc.servers[0]!.url}\`.${doc.servers[0]!.description ? ` ${doc.servers[0]!.description} [Status](status.md) says what is live.` : ""} For the whole hire, step by step, read [hiring.md](hiring.md).`,
    "",
    "## Signatures and payments",
    "",
    ...Object.entries(schemes).map(([name, s]) => `- **${name}** (\`${s.name}\`): ${s.description}`),
  ];
  const ops = Object.entries(paths).flatMap(([path, methods]) => Object.entries(methods).map(([method, op]) => ({ path, method, op })));
  for (const [tag, title] of TAGS) {
    const here = ops.filter((o) => o.op.tags[0] === tag);
    if (here.length === 0) continue;
    out.push("", `## ${title}`);
    for (const { path, method, op } of here) {
      out.push("", `### \`${method.toUpperCase()} ${path}\``, "", op.summary);
      const auth = op.security?.map((s) => Object.keys(s)[0]);
      if (auth?.length) {
        const choices = auth.map((name) => name ? `**${name}**` : "a signature in the body");
        out.push("", `Use ${choices.join(" or ")}.`);
      }
      const params = op.parameters ?? [];
      if (params.length) {
        out.push("", "| Parameter | In | Type | Required |", "| --- | --- | --- | --- |");
        for (const p of params) out.push(`| \`${p.name}\` | ${p.in} | ${typeOf(p.schema)} | ${p.required ? "yes" : "no"} |`);
      }
      const request = op.requestBody?.content["application/json"]?.schema;
      if (request) out.push("", "Body:", ...body(request));
      out.push("", "Answers:", "");
      for (const [status, r] of Object.entries(op.responses)) {
        const schema = Object.values(r.content ?? {})[0]?.schema;
        out.push(`- \`${status}\` ${r.description}${responseFields(schema)}`);
      }
    }
  }
  return `${out.join("\n").replace(/\n{3,}/g, "\n\n")}\n`;
}

export const current = () => render(openapi({ publicUrl: DESK }));

if (import.meta.main) {
  const text = current();
  if (process.argv.includes("--check")) {
    const stale = readFileSync(API_DOC, "utf8") !== text;
    console.log(stale ? "docs/api.md is stale: run node ops/api-docs.ts." : "docs/api.md matches /openapi.json.");
    process.exitCode = stale ? 1 : 0;
  } else {
    writeFileSync(API_DOC, text);
    console.log("Wrote docs/api.md.");
  }
}
