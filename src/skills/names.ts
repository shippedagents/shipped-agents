/**
 * Whether a catalog name passes for one of the built-in skills of Shipped Agents. A listed product sits beside the
 * built-in skills in every agent's prompt, so a name that reads as a built-in (pay-v2, official-email, n0tes, delivr)
 * could be taken for the runtime's own. Exact matches after spelling tricks, one-letter misses of the longer names, and
 * built-in names dressed as official are refused; names that merely contain a common word, such as email-verify, are
 * not.
 */

const LEET: Record<string, string> = { "0": "o", "1": "l", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", $: "s" };
const DRESSING = new Set(["official", "offical", "builtin", "built", "core", "system", "runtime", "native", "default", "real", "true", "agent", "agents", "v2", "v3", "new", "plus", "pro", "secure", "verified"]);

const squash = (name: string) =>
  name
    .toLowerCase()
    .replace(/[0-9@$]/g, (c) => LEET[c] ?? "")
    .replace(/[^a-z]/g, "")
    .replace(/(.)\1+/g, "$1");

const BRAND = squash("shipped");

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const next = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = next;
    }
  }
  return row[b.length]!;
}

/** The reason a name imitates a built-in, or null. `builtins` are the built-in skill names. */
export function imitates(name: string, builtins: readonly string[]): string | null {
  const flat = squash(name);
  const tokens = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (flat.startsWith(BRAND) || flat.endsWith(BRAND) || tokens.some((t) => squash(t) === BRAND)) return `${name} uses the Shipped name, which is kept for the built-in skills of Shipped Agents.`;
  for (const builtin of builtins) {
    const base = squash(builtin);
    if (flat === base) return `${name} reads as the built-in ${builtin} skill.`;
    if (base.length >= 7 && distance(flat, base) <= 1) return `${name} is one letter away from the built-in ${builtin} skill.`;
    if (tokens.includes(builtin) && tokens.some((t) => DRESSING.has(t))) return `${name} presents itself as a version of the built-in ${builtin} skill.`;
  }
  return null;
}
