import { z } from "zod";
import { mandateSchema } from "./mandate.ts";

const text = z.string();
const nullable = <T extends z.ZodType>(schema: T) => schema.nullable();
const at = z.number().int();
const usdc = text.describe("USDC as a decimal amount, such as 1,250.5.");
const by = z.enum(["agent", "client", "desk"]);

const position = z.strictObject({ market: text, size: text.describe("Signed: negative is short."), entry: nullable(text), value: text, unrealized: text });
const cloid = nullable(text).describe("The client order id the order was placed with; every order the agent places has one.");
const order = z.strictObject({ market: text, oid: z.number().int(), cloid, buy: z.boolean(), size: text, price: text, reduceOnly: z.boolean(), placedAt: z.number().int() });
const pnl = nullable(z.strictObject({ from: at.describe("When the period's value mark was taken."), start: usdc, movedIn: usdc.describe("What was moved into the account since, less what was moved out."), change: usdc.describe("The account's value now, less its value at the mark and what was moved in since.") }));

export const roomSchema = z.strictObject({
  value: usdc,
  exposure: usdc.describe("Every position and resting opening order in the mandate's markets, at the larger of the price now and its own."),
  exposureLeft: usdc,
  leverageLeft: usdc,
  lossToday: usdc,
  lossTodayLeft: usdc,
  lossMonth: usdc,
  lossMonthLeft: usdc,
  ordersThisHour: z.number().int(),
  ordersLeft: z.number().int(),
  endsAt: at,
  stopped: nullable(z.strictObject({ at, by })),
  ended: z.boolean(),
});

export const actionSchema = z.strictObject({
  at,
  by: by.describe("agent: the agent's own tools; client: Stop trading; desk: the agent's resting orders cancelled when the mandate stopped being live, and Stop trading run again until it ends flat."),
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
    mandate: nullable(mandateSchema.extend({ words: z.array(z.strictObject({ label: text, text })) })).describe("The month's mandate now, or the seat's latest one once no month carries it."),
    key: nullable(text).describe("The key the desk signs with for this mandate's account: the address to approve on the venue's API page, and to revoke there when the seat ends."),
    stopped: nullable(
      z.strictObject({
        at,
        by,
        flatAt: nullable(at).describe("When a run of the stop ended with nothing left open; null while the desk is still closing."),
        runs: z.number().int().describe("How many times the stop has run: once when the client stopped, with up to three rounds, then one round at a time until it ends flat, a minute after the last at first and twice as long each time nothing changed, up to 16 minutes."),
        error: nullable(text).describe("What the last run left open, or why it failed."),
      }),
    ).describe("Since when the client has stopped the seat's trading, and how closing has gone. It holds through renewals until the client resumes."),
    actions: z.array(actionSchema),
    fills: z.array(fillSchema).describe("Fills of the orders the agent placed."),
    resting: z
      .array(z.strictObject({ market: text, oid: nullable(z.number().int()).describe("Null while the venue's answer to the order is unknown: the desk finds it on the account by its client order id."), cloid, reduceOnly: z.boolean() }))
      .describe("The agent's orders that may still rest on the venue, including any whose answer was lost. The desk cancels each one within a minute of the mandate no longer allowing it, and before the seat is released; while it cannot, they are listed here."),
    links: nullable(z.strictObject({ account: text })),
    live: nullable(
      z.strictObject({
        approved: z.boolean().describe("Whether the agent's key is still approved for the account on the venue."),
        value: nullable(text).describe("What the mandate's limits count: USDC, perp equity, and holdings in the mandate's markets at what selling them into the book would fetch, the account's own bids left out. On a unified account, its spot USDC, which holds the perps' profit and loss, and those holdings. Null when the account's mode cannot be valued."),
        unvalued: nullable(text).describe("Why the account could not be valued, when it could not."),
        positions: z.array(position),
        orders: z.array(order),
        room: nullable(roomSchema),
        pnl: z.strictObject({ day: pnl, month: pnl, closedOnAgentFills: usdc.describe("Profit or loss the venue booked on the agent's fills this month, less their fees.") }),
      }),
    ),
    error: nullable(text),
  })
  .describe("A seat's trading as its holder reads it: the mandate, every order, cancel and refusal, the agent's fills, and the account read now. Nobody else can read it.");
