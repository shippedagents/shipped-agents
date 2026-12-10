// A web page as the reader of a report has it: its text, links kept with their addresses, and what a person does not
// see on the page (a meta tag, a hidden element) kept but marked. The reading and the code rules both read pages this
// way, so a statement is held to what the page shows and never to its markup alone.

const HIDDEN = "[not shown on the page]";
const DECODED: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (text: string) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ref: string) => {
    if (ref[0] !== "#") return DECODED[ref.toLowerCase()] ?? whole;
    const point = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
    return Number.isFinite(point) && point > 0 && point < 0x110000 ? String.fromCodePoint(point) : whole;
  });
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const BLOCK = /^(?:p|div|section|article|header|footer|main|nav|aside|h[1-6]|li|ul|ol|tr|table|pre|blockquote|dd|dt|dl|br|hr|title|figure|figcaption|form)$/i;
const attribute = (tag: string, name: string) => new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag)?.slice(2).find((v) => v !== undefined) ?? null;
const hiddenTag = (tag: string, name: string) => name === "template" || /\shidden(?:\s|=|>|\/)/i.test(tag) || attribute(tag, "aria-hidden") === "true" || /display\s*:\s*none/i.test(attribute(tag, "style") ?? "");

/**
 * An HTML page as text, as a reader of the page has it: links kept as `text <href>`, and each meta tag and hidden
 * element's text kept but marked as not shown on the page. With `visible`, only what a person sees.
 */
export function pageText(html: string, { visible = false }: { visible?: boolean } = {}): string {
  const out: string[] = [];
  const stack: { name: string; hidden: boolean; href: string | null }[] = [];
  const hidden = () => stack.some((e) => e.hidden);
  const source = html.replace(/<!--[\s\S]*?-->/g, " ").replace(/<[!?][^>]*>/g, " ").replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  for (const m of source.matchAll(/<\/?([a-zA-Z][\w-]*)\b[^>]*>|[^<]+|</g)) {
    const [token, tagName] = [m[0], m[1]?.toLowerCase()];
    if (!tagName) {
      const text = decode(token).replace(/\s+/g, " ");
      if (!text.trim()) {
        out.push(text);
        continue;
      }
      if (hidden()) {
        if (!visible) out.push(` ${HIDDEN} ${text.trim()} `);
      } else out.push(text);
      continue;
    }
    if (token.startsWith("</")) {
      const at = stack.findLastIndex((e) => e.name === tagName);
      if (at === -1) continue;
      const [closed] = stack.splice(at);
      if (closed!.href && !hidden()) out.push(` <${closed!.href}>`);
      if (BLOCK.test(tagName)) out.push("\n");
      continue;
    }
    if (tagName === "meta") {
      const said = attribute(token, "content");
      if (said && !visible) out.push(`\n${HIDDEN} meta ${attribute(token, "name") ?? attribute(token, "property") ?? ""}: ${decode(said)}\n`);
      continue;
    }
    if (BLOCK.test(tagName)) out.push("\n");
    if (VOID.has(tagName) || token.endsWith("/>")) continue;
    stack.push({ name: tagName, hidden: hiddenTag(token, tagName), href: tagName === "a" ? attribute(token, "href") : null });
  }
  return out.join("").replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
