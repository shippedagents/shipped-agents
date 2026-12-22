import { nextDue } from "../src/schedule.ts";

export interface Plan {
  text: string;
  days: string[];
  times: string[];
  timeZone: string;
}

export const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export const DAY_NAMES: Record<string, string> = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };

export function cadence({ days, times, timeZone }: Plan) {
  const when = days.length === 7 ? "Every day" : days.map((d) => DAY_NAMES[d] ?? d).join(", ");
  return `${when} at ${times.join(", ")} (${timeZone})`;
}

export function upcoming(plan: Plan, now: number, endsAt: number) {
  const times: number[] = [];
  let after = now;
  while (times.length < 3) {
    after = nextDue(plan, after);
    if (after >= endsAt) break;
    times.push(after);
  }
  return times;
}
