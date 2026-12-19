import { usdgText, type DeskConfig } from "../src/client/checks.ts";

/** USDG base units (6 decimals), as a string or bigint, in words a reader expects: "12.5 USDG", "1,500 USDG". */
export const usdg = (units: string | bigint | null | undefined) => {
  if (units === null || units === undefined || (typeof units === "string" && !/^\d+$/.test(units))) return "Not set";
  return `${usdgText(BigInt(units))} USDG`;
};

type JobPricing = Pick<DeskConfig, "prices" | "hire">;

// The minimum for one part can be lower than the minimum for the whole hire.
export const jobMinimum = ({ prices, hire }: JobPricing) =>
  hire && BigInt(hire.min) > BigInt(prices.jobMin) ? hire.min : prices.jobMin;

export function jobPrice(config: JobPricing) {
  const min = jobMinimum(config);
  const max = config.prices.jobMax;
  return min === max ? usdg(min) : `${usdg(min)} to ${usdg(max)}`;
}

export const short = (address: string | null | undefined) => (address && address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : (address ?? ""));

// Written out from the UTC fields: each engine's Intl words a date its own way (Safari's "3 Sep 2026 at 07:05" is
// Chromium's "3 Sept 2026, 07:05"). The months are the desk's record pages' own, Node's en-GB.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sept", "Oct", "Nov", "Dec"];
const two = (n: number) => String(n).padStart(2, "0");

/** A time no Date can hold reads as words rather than taking the page down. */
const utc = (seconds: number, words: (d: Date) => string) => {
  const d = new Date(seconds * 1000);
  return Number.isFinite(d.getTime()) ? words(d) : "a date out of range";
};
const day = (d: Date) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;

/** Every time on the desk is shown in UTC: the clock deadlines are judged by. */
export const date = (seconds: number) => utc(seconds, day);
export const dateTime = (seconds: number) => utc(seconds, (d) => `${day(d)}, ${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`);

const UNITS: [number, string][] = [
  [86_400, "day"],
  [3_600, "hour"],
  [60, "minute"],
];

/** A span in its largest unit and the next: "2 days 4 hours", "3 hours 5 minutes", "35 minutes", "under a minute". */
export function span(seconds: number) {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return "under a minute";
  const at = UNITS.findIndex(([size]) => s >= size);
  const [size, name] = UNITS[at]!;
  const n = Math.floor(s / size);
  const next = UNITS[at + 1];
  const rest = next ? Math.floor((s - n * size) / next[0]) : 0;
  return rest > 0 ? `${plural(n, name)} ${plural(rest, next![1])}` : plural(n, name);
}

/** How far a moment is from now, as a phrase: "in 3 hours", "2 days ago". */
export const relative = (seconds: number, now: number) => (seconds >= now ? `in ${span(seconds - now)}` : `${span(now - seconds)} ago`);

export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;

export const bytes = (n: number) => (n < 1024 ? plural(n, "byte") : n < 1024 * 1024 ? `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/** A chain's name as wallets show it. */
export const chainName = (chainId: number) => (chainId === 4663 ? "Robinhood Chain" : chainId === 31337 ? "Local test chain" : `Chain ${chainId}`);

export const percent = (value: number) => `${Math.round(value)}%`;

export { undirected } from "../src/client/text.ts";
