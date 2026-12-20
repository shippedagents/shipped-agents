import { DeskError } from "./errors.ts";
import { plural } from "./plural.ts";

export const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
type Cadence = { days: readonly string[]; times: readonly string[]; timeZone: string };

/** The UTC offset of `timeZone` at `at` (unix ms), in ms: local time minus UTC. */
function offsetOf(timeZone: string, at: number) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(at)).map((p) => [p.type, p.value]));
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second)) - Math.floor(at / 1000) * 1000;
}

/** The unix time of a wall-clock time in `timeZone`. A time a clock change skips runs an hour later. */
function zoned(year: number, month: number, day: number, hour: number, minute: number, timeZone: string) {
  const guess = Date.UTC(year, month, day, hour, minute);
  const first = guess - offsetOf(timeZone, guess);
  const second = guess - offsetOf(timeZone, first);
  return Math.floor((first === second ? first : Math.max(first, second)) / 1000);
}

/** The first time after `after` (unix seconds) the schedule is due. */
export function nextDue(schedule: Cadence, after: number): number {
  const local = new Date(after * 1000 + offsetOf(schedule.timeZone, after * 1000));
  let best = Infinity;
  for (let i = -1; i <= 8; i++) {
    const date = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + i));
    if (!schedule.days.includes(DAYS[date.getUTCDay()]!)) continue;
    for (const time of schedule.times) {
      const [h, m] = time.split(":").map(Number) as [number, number];
      const due = zoned(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), h, m, schedule.timeZone);
      if (due > after && due < best) best = due;
    }
  }
  return best;
}

/** The least gap between a schedule's times, in words. Times are whole minutes, so the setting rounds up to one. */
function apart(seconds: number) {
  const minutes = Math.ceil(seconds / 60);
  return minutes === 60 ? "an hour" : minutes % 60 === 0 ? plural(minutes / 60, "hour") : plural(minutes, "minute");
}

/** Whether a new schedule fits the limits beside the seat's others. */
export function scheduleProblem(plan: Cadence, existing: Cadence[], limits: { max: number; perDay: number; gap: number }): DeskError | null {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: plan.timeZone });
  } catch {
    return new DeskError(400, "bad_time_zone", `${plan.timeZone} is not a time zone. Use an IANA name such as Europe/Berlin or America/New_York.`);
  }
  const minutes = [...new Set(plan.times)].map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3))).sort((a, b) => a - b);
  if (minutes.length !== plan.times.length) return new DeskError(400, "bad_schedule", "List each time once.");
  for (let i = 0; i < minutes.length; i++) {
    const gap = i === 0 ? minutes[0]! + 1_440 - minutes.at(-1)! : minutes[i]! - minutes[i - 1]!;
    if (minutes.length > 1 && gap * 60 < limits.gap) return new DeskError(400, "too_often", `Times in a schedule are at least ${apart(limits.gap)} apart.`);
  }
  if (existing.length >= limits.max) return new DeskError(409, "too_many_schedules", `A seat keeps at most ${limits.max} schedules. Delete one first.`);
  for (const d of plan.days) {
    const that = existing.filter((s) => s.days.includes(d)).reduce((n, s) => n + s.times.length, 0);
    if (that + plan.times.length > limits.perDay) return new DeskError(409, "too_often", `A seat runs at most ${limits.perDay} scheduled instructions a day, and this would make ${that + plan.times.length} on ${d}.`);
  }
  return null;
}
