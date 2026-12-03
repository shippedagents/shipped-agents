import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const DOCS = join(import.meta.dirname, "..", "docs");
const pages = (readdirSync(DOCS, { recursive: true, encoding: "utf8" }) as string[]).filter((f) => f.endsWith(".md")).map((f) => join(DOCS, f));

/** A page's own words: no code, and no message it quotes from the desk or a client, which keep theirs. */
const prose = (markdown: string) =>
  markdown
    .replace(/^```[\s\S]*?^```/gm, "")
    .replace(/`[^`\n]*`/g, "")
    .replace(/"[^"\n]*"|“[^”\n]*”/g, "");

test("a page says once that nothing was charged, and never that a confirm is not the user's approval", () => {
  const repeated: string[] = [];
  for (const page of pages) {
    const name = relative(DOCS, page);
    // The error reference lists every refusal's own message, each of which keeps what it tells its reader.
    if (name === join("reference", "errors.md")) continue;
    const text = prose(readFileSync(page, "utf8"));
    const charged = text.match(/nothing (was|is) charged/gi)?.length ?? 0;
    if (charged > 1) repeated.push(`${name}: "nothing was charged" ${charged} times`);
    if (/not the user's approval/i.test(text)) repeated.push(`${name}: "not the user's approval"`);
  }
  assert.deepEqual(repeated, []);
});
