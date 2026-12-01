import { formatUsdg } from "../src/client/checks.ts";

/** USDG base units (6 decimals), as a string or bigint, in words a reader expects: "12.5 USDG". */
export const usdg = (units: string | bigint | null | undefined) => {
  if (units === null || units === undefined || (typeof units === "string" && !/^\d+$/.test(units))) return "Not set";
  return `${formatUsdg(BigInt(units))} USDG`;
};

export const short = (address: string | null | undefined) => (address && address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : (address ?? ""));

const DATE = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const DATE_TIME = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" });

/** Every time on the desk is shown in UTC: the clock deadlines are judged by. */
export const date = (seconds: number) => (Number.isFinite(new Date(seconds * 1000).getTime()) ? DATE.format(new Date(seconds * 1000)) : "a date out of range");
// A time no Date can hold reads as words rather than taking the page down.
export const dateTime = (seconds: number) => (Number.isFinite(new Date(seconds * 1000).getTime()) ? `${DATE_TIME.format(new Date(seconds * 1000))} UTC` : "a date out of range");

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

/** Text from outside the desk without direction controls, so it cannot reorder an address or a name shown beside it. */
export const undirected = (text: string) => text.replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "");
