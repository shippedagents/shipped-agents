import { z } from "zod";
import { ToolError, type ToolSpec } from "../tools.ts";
import { TradeRefused, type Guard, type Origin } from "./guard.ts";
import { marketWords, usdcText, venueName } from "./mandate.ts";
import type { TradeStore } from "./store.ts";
import { VenueError, type Status, type Tif } from "./venue.ts";

/** The agent's trading tools. Each order, cancel and close goes through the guard; none of them can sign anything itself. */
export const TRADE_TOOLS = ["trade_markets", "trade_account", "trade_order", "trade_cancel", "trade_close_all"] as const;

const decimal = z.string().regex(/^\d{1,18}(\.\d{1,18})?$/, "a decimal number such as 0.25 or 64000");
const market = z.string().min(1).max(48).describe("The market as the venue names it, such as BTC, xyz:TSLA, PURR/USDC or #6734700");
const TIF: Record<"limit" | "ioc" | "post_only", Tif> = { limit: "Gtc", ioc: "Ioc", post_only: "Alo" };

const tool = <S extends z.ZodObject>(spec: { name: string; description: string; input: S; run: (input: z.infer<S>) => Promise<unknown> }): ToolSpec => spec as unknown as ToolSpec;

/** A refusal as the model reads it: the guard's code and its sentence, which says what still passes. */
async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof TradeRefused || (error instanceof VenueError && error.code === "venue_busy")) throw new ToolError(error.code, error.message);
    throw new ToolError("venue_unreadable", `The venue did not answer: ${(error as Error).message.slice(0, 200)}. Nothing new was signed unless the record says so; read trade_account before trying again.`);
  }
}

const statusView = (status: Status | null, error: string | null) => {
  if (error) return { state: "refused_by_venue", error };
  if (!status) return { state: "done" };
  if (status.state === "error") return { state: "refused_by_venue", error: status.error };
  return status;
};

export function tradeTools({ guard, trades, agentId, taskId }: { guard: Guard; trades: TradeStore; agentId: string; taskId: string }): ToolSpec[] {
  const origin: Origin = { source: "agent", taskId };
  return [
    tool({
      name: "trade_markets",
      description: "The markets this seat's trading mandate allows, with each one's kind, price now, size and price precision and most leverage; give market to also get its order book's best levels.",
      input: z.object({ market: market.optional() }),
      run: ({ market: name }) =>
        guarded(async () => {
          const { seat, markets } = await guard.markets(agentId);
          const book = name ? markets.find((m) => m.name === name) : undefined;
          if (name && !book) throw new TradeRefused("market_not_allowed", `${name} is not one of the mandate's markets now.`);
          return {
            venue: venueName(seat.mandate.venue),
            network: seat.mandate.network,
            allowed: seat.mandate.markets.map(marketWords),
            markets: markets.map((m) => ({ name: m.name, kind: m.kind, price: m.mark, sizeDecimals: m.szDecimals, priceDecimals: m.pxDecimals, maxLeverage: m.maxLeverage, isolatedOnly: m.isolated, ...(m.description ? { description: m.description } : {}) })),
            ...(book ? { book: await guard.book(agentId, book) } : {}),
          };
        }),
    }),
    tool({
      name: "trade_account",
      description: "The client's account as the venue reports it, read at most 10 seconds ago and again after each order you place: its value, positions and resting orders (yours marked), whether your key is still approved, and what the mandate leaves: exposure, loss today and this month, orders this hour, and when it ends.",
      input: z.object({}),
      run: () =>
        guarded(async () => {
          const { seat, state, approved, room } = await guard.view(agentId, "agent");
          const mine = trades.oids(seat.holdingId);
          return {
            account: seat.mandate.account,
            keyApproved: approved,
            value: state.value,
            positions: state.positions,
            orders: state.orders.map((o) => ({ ...o, yours: mine.has(o.oid) })),
            mandate: { maxPosition: usdcText(seat.mandate.maxPosition), maxTotal: usdcText(seat.mandate.maxTotal), maxLeverage: seat.mandate.maxLeverage, maxLossDay: usdcText(seat.mandate.maxLossDay), maxLossMonth: usdcText(seat.mandate.maxLossMonth), maxOrdersHour: seat.mandate.maxOrdersHour },
            room,
          };
        }),
    }),
    tool({
      name: "trade_order",
      description: "Place one order in the client's account, held to the mandate before it is signed. limit rests until filled or cancelled, ioc fills what it can now and cancels the rest, post_only only rests. reduceOnly orders can only shrink a position and always pass the mandate's limits; on spot and outcome markets, sell what the account holds instead. A refusal is final for that order: say why in your reply rather than splitting or resizing it to get around a limit.",
      input: z.object({
        market,
        side: z.enum(["buy", "sell"]),
        size: decimal.describe("In the market's units, within its size decimals"),
        price: decimal.describe("The limit price, within the market's price rules: at most 5 significant figures"),
        type: z.enum(["limit", "ioc", "post_only"]).default("limit"),
        reduceOnly: z.boolean().default(false),
      }),
      run: (input) =>
        guarded(async () => {
          const out = await guard.place(agentId, { market: input.market, buy: input.side === "buy", size: input.size, price: input.price, tif: TIF[input.type], reduceOnly: input.reduceOnly }, origin);
          return { record: out.id, ...statusView(out.status, out.error) };
        }),
    }),
    tool({
      name: "trade_cancel",
      description: "Cancel one of your own resting orders by its order id. Always allowed while your key is approved.",
      input: z.object({ market, oid: z.number().int().nonnegative() }),
      run: (input) =>
        guarded(async () => {
          const out = await guard.cancel(agentId, input, origin);
          return { record: out.id, ...statusView(out.status, out.error) };
        }),
    }),
    tool({
      name: "trade_close_all",
      description: "Cancel every resting order you placed and close every position in the mandate's markets with immediate reduce-only orders a little past the price now. Spot balances stay: they are the client's holdings.",
      input: z.object({}),
      run: () => guarded(() => guard.closeAll(agentId, origin)),
    }),
  ];
}
