/** Decimal strings as venues give them, as fixed-point bigints with 18 decimals, so no risk check rests on a float. */

const DECIMALS = 18;
export const ONE = 10n ** BigInt(DECIMALS);
const NUMBER = /^-?\d+(\.\d+)?$/;

export function fixed(text: string): bigint {
  const s = text.trim();
  if (!NUMBER.test(s)) throw new Error(`${JSON.stringify(text)} is not a decimal number.`);
  const negative = s.startsWith("-");
  const [whole, fraction = ""] = (negative ? s.slice(1) : s).split(".");
  const v = BigInt(whole!) * ONE + BigInt(fraction.slice(0, DECIMALS).padEnd(DECIMALS, "0"));
  return negative ? -v : v;
}

export function text(v: bigint): string {
  const negative = v < 0n;
  const abs = negative ? -v : v;
  const fraction = (abs % ONE).toString().padStart(DECIMALS, "0").replace(/0+$/, "");
  return `${negative && abs !== 0n ? "-" : ""}${abs / ONE}${fraction ? `.${fraction}` : ""}`;
}

export const abs = (v: bigint) => (v < 0n ? -v : v);

/** size × price in USDC base units (6 decimals), rounded up: a notional is never understated. */
export function notional(size: bigint, price: bigint): bigint {
  const scale = ONE * ONE / 1_000_000n;
  const product = abs(size) * abs(price);
  return (product + scale - 1n) / scale;
}

/** A fixed-point USDC value in base units, rounded toward zero. */
export const usdc = (v: bigint) => v / (ONE / 1_000_000n);
