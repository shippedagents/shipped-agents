import type { QuoteView } from "./shapes.ts";

type Terms = QuoteView["terms"];

export const runSeconds = (terms: { product: Terms["product"]; meter?: { minutes: number } }, limit: number) => terms.product === "run" && terms.meter ? Math.min(limit, terms.meter.minutes * 60) : limit;

/** A restart resumes at the last checkpoint. The desk never bills the gap or its own report checks. */
export function activeTime(now: () => number, previous = 0) {
  let since = now();
  let pauses = 0;
  const seconds = () => previous + (pauses ? 0 : Math.max(0, now() - since));
  return {
    seconds,
    async pause<T>(work: () => Promise<T>): Promise<T> {
      if (!pauses) previous = seconds();
      pauses++;
      try {
        return await work();
      } finally {
        if (--pauses === 0) since = now();
      }
    },
  };
}

type Meter = NonNullable<Terms["meter"]>;

export interface RunBill {
  seconds: number;
  minutes: number;
  perMinute: string;
  charge: string;
  refund: string;
  specialistFee?: string;
  apiSpend?: string;
}

export function runCeiling(meter: Meter) {
  const time = BigInt(meter.minutes) * BigInt(meter.perMinute);
  return meter.specialist ? time + BigInt(meter.specialist.fee) + BigInt(meter.apiBudget!) : time;
}

export function runBill(meter: Meter, elapsed: number, hired = false, apiSpend = 0n): RunBill {
  if (!Number.isSafeInteger(elapsed) || elapsed < 0) throw new Error("The run has no valid count of active seconds.");
  const seconds = Math.min(elapsed, meter.minutes * 60);
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  const lead = BigInt(minutes) * BigInt(meter.perMinute);
  if ((hired && !meter.specialist) || apiSpend < 0n || apiSpend > BigInt(meter.specialist ? meter.apiBudget! : "0")) throw new Error("Unapproved task charge.");
  const fee = hired ? BigInt(meter.specialist!.fee) : 0n;
  const charge = lead + fee + apiSpend;
  const refund = runCeiling(meter) - charge;
  return {
    seconds, minutes, perMinute: meter.perMinute, charge: charge.toString(), refund: refund.toString(),
    ...(meter.specialist ? { specialistFee: fee.toString(), apiSpend: apiSpend.toString() } : {}),
  };
}

export function matchesRunBill({ meter, price }: Pick<Terms, "meter" | "price">, bill: RunBill | undefined): boolean {
  if (meter === undefined) return bill === undefined;
  if (!meter || !bill || !Number.isSafeInteger(meter.minutes) || meter.minutes < 1 || meter.minutes > 1440) return false;
  const positive = (v: unknown) => typeof v === "string" && /^[1-9]\d{0,77}$/.test(v);
  const units = (v: unknown) => v === "0" || positive(v);
  if (!positive(meter.perMinute)) return false;
  if (meter.specialist && (meter.payout !== "agent" || !positive(meter.specialist.fee) || !units(meter.apiBudget) ||
      !units(bill.apiSpend) || BigInt(bill.apiSpend!) > BigInt(meter.apiBudget!) || BigInt(meter.apiBudget!) > BigInt(meter.perMinute))) return false;
  const ceiling = runCeiling(meter);
  if (ceiling >= 1n << 256n || price?.amount !== ceiling.toString()) return false;
  if (!Number.isSafeInteger(bill.seconds) || bill.seconds < 0 || bill.seconds > meter.minutes * 60) return false;
  const hired = !!meter.specialist && bill.specialistFee === meter.specialist.fee;
  const expected = runBill(meter, bill.seconds, hired, meter.specialist ? BigInt(bill.apiSpend!) : 0n);
  const fields = Object.keys(expected) as (keyof RunBill)[];
  return Object.keys(bill).length === fields.length && fields.every((key) => bill[key] === expected[key]);
}
