import { z } from "zod";
import { DAYS } from "./schedule.ts";

export const schedulePlan = z.strictObject({
  text: z.string().min(20, "Write the instruction in 20 to 2,000 characters.").max(2_000, "Write the instruction in 20 to 2,000 characters."),
  days: z.array(z.enum(DAYS)).min(1).max(7).default([...DAYS]),
  times: z.array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Give times as "HH:MM", such as "08:30".')).min(1).max(4, "A schedule runs at most four times a day."),
  timeZone: z.string().min(1).max(64).default("UTC"),
});
