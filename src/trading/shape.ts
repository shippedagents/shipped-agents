import { z } from "zod";
import { mandateSchema } from "./mandate.ts";

const text = z.string();
const nullable = <T extends z.ZodType>(schema: T) => schema.nullable();
const at = z.number().int();
const usdc = text.describe("USDC as a decimal amount, such as 1,250.5.");

const position = z.strictObject({ market: text, size: text.describe("Signed: negative is short."), entry: nullable(text), value: text, unrealized: text });
const order = z.strictObject({ market: text, oid: z.number().int(), buy: z.boolean(), size: text, price: text, reduceOnly: z.boolean(), placedAt: z.number().int() });
const pnl = nullable(z.strictObject({ from: at.describe("When the period's value mark was taken."), start: usdc, movedIn: usdc.describe("What was moved into the account since, less what was moved out."), change: usdc.describe("The account's value now, less its value at the mark and what was moved in since.") }));

export const roomSchema = z.strictObject({
  value: usdc,
  exposure: usdc.describe("Every position and resting opening order, at the larger of the mark and its price."),
  exposureLeft: usdc,
  leverageLeft: usdc,
  lossToday: usdc,
  lossTodayLeft: usdc,
  lossMonth: usdc,
  lossMonthLeft: usdc,
  ordersThisHour: z.number().int(),
  ordersLeft: z.number().int(),
  endsAt: at,
  stopped: nullable(z.strictObject({ at, by: z.enum(["agent", "client"]) })),
  ended: z.boolean(),
});

export const actionSchema = z.strictObject({
  at,
  by: z.enum(["agent", "client"]).describe("agent: the agent's own tools; client: Stop trading."),
  kind: z.enum(["order", "cancel", "margin"]).describe("margin: the market's margin setting, set to the mandate's multiple of the account's value before the agent's first position there."),
  market: nullable(text),
  side: nullable(z.enum(["buy", "sell"])),
  size: nullable(text),
  price: nullable(text),
  type: nullable(text).describe("Gtc rests, Ioc fills now or cancels, Alo only rests."),
  reduceOnly: nullable(z.boolean()),
  leverage: nullable(z.number().int()),
  oid: nullable(z.number().int()),
  decision: z.enum(["refused", "signed"]).describe("refused: the guard held it outside the mandate and nothing was signed."),
  refusal: nullable(z.strictObject({ code: nullable(text), reason: nullable(text) })),
  outcome: nullable(z.enum(["resting", "filled", "done", "error", "unknown"])).describe("What the venue answered to a signed action; unknown when its answer was lost."),
  venue: z.unknown().describe("The venue's answer, as it gave it."),
});

export const fillSchema = z.strictObject({ at, market: text, side: z.enum(["buy", "sell"]), size: text, price: text, fee: text, closedPnl: text, oid: z.number().int(), link: text.optional().describe("The fill's transaction in the venue's explorer.") });

export const tradingRecordSchema = z
  .strictObject({
    mandate: nullable(mandateSchema.extend({ words: z.array(z.strictObject({ label: text, text })) })),
    stopped: nullable(z.strictObject({ at, by: z.enum(["agent", "client"]) })),
    actions: z.array(actionSchema),
    fills: z.array(fillSchema).describe("Fills of the orders the agent placed."),
    links: nullable(z.strictObject({ account: text })),
    live: nullable(
      z.strictObject({
        approved: z.boolean().describe("Whether the agent's key is still approved for the account on the venue."),
        value: text,
        positions: z.array(position),
        orders: z.array(order),
        room: roomSchema,
        pnl: z.strictObject({ day: pnl, month: pnl, closedOnAgentFills: usdc.describe("Profit or loss the venue booked on the agent's fills this month, less their fees.") }),
      }),
    ),
    error: nullable(text),
  })
  .describe("A seat's trading as its holder reads it: the mandate, every order, cancel and refusal, the agent's fills, and the account read now. Nobody else can read it.");
