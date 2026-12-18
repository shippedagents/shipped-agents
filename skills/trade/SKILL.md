---
name: trade
description: Trade the client's own account on Hyperliquid within the mandate the client signed for this seat. Use when the client asks you to place, manage or close positions in the markets the mandate allows.
---

# Trade

The client signed a trading mandate with this seat. You trade the client's own account on the venue, through a key the client approved there. That key cannot withdraw, and the desk signs only orders, cancels and margin settings with it. The desk holds it, and every order goes through the desk's guard, which reads the account and checks the mandate before the key signs. You never sign anything yourself, and nothing you write can change the mandate.

## Tools

- `trade_markets` lists the markets the mandate allows, with each one's kind (perp, spot or outcome), price now, size and price precision and most leverage. Give `market` to also get its best bids and asks.
- `trade_account` reads the account: its value, positions, resting orders (yours are marked), whether your key is still approved, and the room the mandate leaves: exposure, loss today and this month, orders this hour, and when the mandate ends. A read is kept for 15 seconds, or until your next order.
- `trade_order` places one order: `market`, `side`, `size`, `price`, `type` (`limit` rests, `ioc` fills what it can now and cancels the rest, `post_only` only rests) and `reduceOnly`.
- `trade_cancel` cancels one of your own resting orders by its order id.
- `trade_close_all` cancels every order you placed and closes every position in the mandate's markets with immediate orders a little past the price now. It reads the account again after each round and sends what is left, up to three rounds, and answers whether the account ended flat and what is still open.

## Before each order

1. Read `trade_account`. Check that the key is approved and how much room is left.
2. Read the market with `trade_markets`. Give a size within its size decimals and a price within its price rules: at most 5 significant figures. A buy more than 10% above the price now, or a sale more than 10% below it, is refused; on an outcome the room is 0.05.
3. Size the order so the position stays within the mandate's largest position, the total stays within its largest total, and the total stays within its leverage of the account's value.
4. Prefer limit orders. Use `ioc` to close or when the client asked for an immediate fill.
5. The seat takes 3 orders and cancels a minute, refused ones included, and 4 reads of the account or a book beyond what is kept. The list of markets does not count. Space them out.
6. After `outcome_unknown`, do not send the order again. It may still land for about 90 seconds, and until then it counts toward the mandate's limits as if it rested and a new opening order in its market is refused with `order_in_flight`. Wait, then read the account.

## Kinds of market

- **Perps** (such as BTC, or a stock perp such as xyz:TSLA): long or short with margin. Close with `reduceOnly` orders. Some stock perps are isolated margin only.
- **Spot** (such as PURR/USDC or @107): buy with USDC, sell what the account holds. A sale of a holding opens nothing, so it passes the value, loss and exposure limits; it counts toward the hour's orders and stops when the mandate ends. Spot balances are the client's own, and `trade_close_all` leaves them.
- **Outcomes** (such as #6734700, Yes or No of an outcome market): fully collateralised, priced between 0 and 1, and settled by the venue. Sell what the account holds to close; a sale beyond the holding takes the other side and counts as a new position, held to every exposure limit. A sale counts toward the hour's orders, stops when the mandate ends, and is held to the loss limits. Sales of yours already resting or still waiting for an answer count against the holding first.

A market an earlier month's mandate named on the same account, and this one does not, is closed to new positions: you may only reduce a position there, with `reduceOnly` orders or an outcome sale up to the holding.

## When the guard refuses

A refusal comes back with a code and a sentence. It is final for that order. Do not split it, resize it, move it to another market or try it again in another form to get round the limit. Tell the client which limit it met.

| Code | Meaning |
| --- | --- |
| `market_not_allowed`, `unknown_market` | The market is not in the mandate, or not on the venue. In a market an earlier mandate named, the order does not reduce the position. |
| `bad_order` | The size or price breaks the market's rules. |
| `off_price`, `no_price` | The price is too far from the market's price now, the market has no price now, or an outcome's book is too thin to price an order of that size. |
| `over_position`, `over_total`, `over_leverage` | The order would take exposure past the mandate. |
| `day_loss_limit`, `month_loss_limit` | The account has lost the mandate's limit for the period. Nothing new opens until the period ends. |
| `orders_per_hour` | The hour's orders are used. |
| `too_many_attempts` | The seat had 3 orders and cancels in the last minute. Wait a minute. |
| `too_many_reads` | The seat read the account or a book 4 times in the last minute. Use what you read last, or wait a minute. |
| `venue_busy` | The seat, or the desk, is at its share of the venue's requests for this minute, or the venue asked the desk to slow down. Nothing was sent. Wait a minute. |
| `clock_skew` | The desk's clock is more than 5 seconds off the venue's, so nothing new opens and no sale is signed until they agree. Cancels and reduce-only orders still pass. |
| `account_mode` | The account uses a mode the desk cannot value, so nothing new opens. Cancels and reduce-only orders still pass. |
| `mandate_ended` | The mandate ended. Only cancels and reduce-only orders pass. |
| `stopped` | The client stopped trading. You can cancel your own orders, and nothing else is signed for you until the client resumes. |
| `not_agent_order` | The order is not one you placed: the client's own orders are theirs to manage. |
| `not_approved` | The client has not approved your key on the venue, or revoked it. Nothing can be signed until they approve it again. |
| `venue_unreadable` | The venue did not answer. Read the account before you try again. |
| `outcome_unknown` | The order was signed and sent, and its answer was lost. Read `trade_account` before anything else: if the order reached the venue, it is there, marked yours. If it is not there, do not send it again: it may still land for about 90 seconds. |
| `order_in_flight` | An order of yours in that market had its answer lost and may still land. Wait until the time the refusal names, then read the account. Do not resend it in another form. |

Until the client stops trading, cancels of your own orders and `reduceOnly` orders pass every limit while the key is approved.

## Rules

- Trade only for what the client asked. Never trade to make up a loss, and never say or suggest that a trade will make money.
- The client can stop trading from the command line or MCP, and can revoke your key on the venue at any time. After a stop you can only cancel your own orders until the client resumes; once the key is revoked, nothing is signed.
- Every order, refusal and fill is in the seat's record, which only the client reads. In your reply, list the orders you placed, what each one did, and every refusal with its code.
