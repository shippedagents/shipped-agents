# Trading on a seat

A seat can trade your own Hyperliquid account for you, inside limits you sign: the markets, the size of each position
and of all of them together as an amount and as a multiple of the account's value, the loss in a day and in a month at
which the agent stops opening positions, how many orders it may place in an hour, and when it ends.

**Trading runs on Hyperliquid's testnet only, with test money.** It is not available with real funds on Hyperliquid's
main network.

Agents trade your own account through a key you approve on Hyperliquid. The key cannot withdraw, and the desk signs only
orders, cancels and each market's margin setting with it.

Your funds stay in your account the whole time. You can stop the trading from the CLI or MCP, and you can revoke the key
on Hyperliquid at any time, which ends every signature at once. The web app does not take a mandate or stop trading;
use the CLI or MCP for both.

Trading is offered only where a desk turns it on. `/v1/config` shows `trading` with the network when a desk offers it,
and leaves it out when it does not.
[Status](../status.md) says what is live. Commands run from a checkout of the repository ([Before you
hire](../hiring.md)).

## The mandate

The mandate is part of the seat's terms, in the private part only you and the desk read, and your wallet signs it with
the rest of the terms. Amounts are in USDC.

| Field | Meaning |
| --- | --- |
| `account` | Your Hyperliquid account: the address whose funds the agent trades. It cannot be a wallet of the desk or of its agents. |
| `markets` | The only markets the agent may open positions in, as Hyperliquid names them, at most 50. |
| `maxPosition` | The most one position may be worth, counting the market's resting orders as if they filled. |
| `maxTotal` | The most every position and resting order together may be worth. At least `maxPosition`. |
| `maxLeverage` | The most every position and resting order together may be worth, as a multiple of the account's value, from 1 to 50. 1 means no borrowing. |
| `maxLossDay` | The loss in a UTC day, measured from the account's value, at which the agent opens nothing new until the next day. Positions already open stay open and can lose more. |
| `maxLossMonth` | The same for the seat's month, until the next month. At least `maxLossDay`. |
| `maxOrdersHour` | The most new orders the agent may place in any 60 minutes, from 1 to 600. Spot and outcome sales count. Cancels and reduce-only orders on a perpetual do not. |
| `ends` | When the mandate ends: at least an hour from the quote, and at most 366 days. After it, the agent may only cancel its orders and send reduce-only orders on a perpetual. |

Name markets the way Hyperliquid does:

| Kind | Examples | What it is |
| --- | --- | --- |
| Perpetual | `BTC`, `ETH` | Long or short with margin, on Hyperliquid's own perpetuals. |
| Stock perpetual | `xyz:TSLA`, `xyz:NVDA` | A perpetual on a builder-deployed exchange, named `exchange:SYMBOL`. Some are isolated margin only. |
| Spot | `PURR/USDC`, `@107` | Buy with USDC, sell what the account holds. Only pairs quoted in USDC. |
| Outcome | `#6734700` | One side of an outcome market: priced between 0 and 1, fully paid for, and settled by Hyperliquid. |
| Recurring outcomes on an asset | `outcomes:BTC` | Hyperliquid's own recurring outcome markets on BTC, every one listed while the mandate runs. Each period's market has a new name, so naming one would lapse with it. An outcome market that someone else lists on BTC is not included: name it to allow it. |

A stock perpetual trades from that exchange's own USDC balance, apart from your main one. Move USDC to it in
Hyperliquid's app before the agent trades there.

## Ask for a seat that trades

A mandate goes with one seat in one quote, with its brief, and the seat stays private to you: a quote that asks for it
with `visibility: public`, or as part of a bundle of seats, is refused. A renewal trades only if its own quote names a
mandate again. A quote carries no key: the desk makes the seat's key once you pay.

A renewal that names the same account keeps the key. If it drops a market the earlier mandate named, the agent may
only reduce a position there, with reduce-only orders and outcome sales up to the holding, and the desk cancels its
other orders in that market within a minute of the new month starting. Stop trading closes positions there as well.

<!-- tabs -->

#### CLI

Write the mandate to a file. `ends` takes a date or unix seconds, and `venue` defaults to `hyperliquid`:

```json
{
  "account": "0x8ba1f109551bD432803012645Ac136ddd64DBA72",
  "markets": ["BTC", "xyz:TSLA", "outcomes:BTC"],
  "maxPosition": "500",
  "maxTotal": "1000",
  "maxLeverage": 2,
  "maxLossDay": "50",
  "maxLossMonth": "200",
  "maxOrdersHour": 10,
  "ends": "2027-01-15"
}
```

```sh
npm run cli -- hire seat --brief "Trade BTC and TSLA in my account within the mandate. Keep positions small and report every trade with its fill." --trade mandate.json
```

#### MCP

Pass the same fields as `trading` to `quote` or `take_seat`, with `ends` in unix seconds. Both answer with the mandate
in words, for you to read before you sign.

<!-- /tabs -->

The quote shows the mandate in plain words before your wallet signs, the same words in the CLI and MCP. For the file
above, on the testnet:

```text
Trading mandate: the agent trades your own account on Hyperliquid within these limits, and the desk signs nothing outside them.
Account: Your Hyperliquid account 0x8ba1f109551bD432803012645Ac136ddd64DBA72, on the testnet. Your funds stay in it.
Agent key: Made for this seat in the desk's enclave once you pay, and shown in the seat's trading record. Approve it on Hyperliquid's API page as an API wallet, valid until the mandate ends or later. The key cannot withdraw, and the desk signs only orders, cancels and margin settings with it.
Markets: BTC; xyz:TSLA; Hyperliquid's recurring BTC outcome markets, every one listed while the mandate runs
Largest position: 500 USDC in one market, 1,000 USDC across these markets, positions and resting orders together.
Leverage: At most 2x the account's value, positions and resting orders in these markets together.
Loss limits: 50 USDC a day (UTC) and 200 USDC in the seat's month, measured from the account's value. At either limit the agent opens nothing new until the period ends. Positions already open stay open and can lose more.
Orders: At most 10 an hour, spot and outcome sales included. Cancels and reduce-only orders are not counted. A price more than 10% worse than the market's price now, or 0.05 on an outcome, is refused.
Ends: 2027-01-15 00:00 UTC. After that the agent may only cancel its orders and send reduce-only orders.
To stop: Use Stop trading from the CLI or MCP until the seat is released: the desk cancels the agent's resting orders, closes every position in these markets with immediate orders, yours as well, leaves spot balances as they are, and signs nothing more for the agent until you resume. If anything is left open, the desk keeps trying until it is closed, unless you revoke the key. Revoking the key on Hyperliquid stops every signature, at any time.
When the seat ends: The desk cancels the agent's resting orders when the last month with this mandate ends, and deletes the key when the seat is released. Your positions stay. Revoke the key on Hyperliquid's API page as well.
```

The desk makes the agent key inside its enclave once the seat is paid, one key for this seat and this account, and
only its address leaves the enclave. It is never the agent's own wallet, and the agent never sees it. Whoever holds the
agent after you gets a different key, one your account has never approved, so your approval works for your seat only.

## Approve the key

Until you approve the key, every order is refused with `not_approved` and nothing is signed. Once the seat opens, read
the key's address from the seat's trading record:

<!-- tabs -->

#### CLI

```sh
npm run cli -- seat trading 26697
```

#### MCP

`seat_trading` with the seat's `agentId`.

<!-- /tabs -->

Then approve it:

1. Open Hyperliquid's API page ([app.hyperliquid.xyz/API](https://app.hyperliquid.xyz/API), or
   [app.hyperliquid-testnet.xyz/API](https://app.hyperliquid-testnet.xyz/API) on the testnet) with the wallet of the
   account in the mandate.
2. Enter the agent key's address from the record as the API wallet's address and give it a name.
3. Set the days it is valid to cover the mandate. Hyperliquid allows at most 180 days, so a longer mandate needs the key
   approved again before then.
4. Authorize it, and sign in your wallet.

An account holds one unnamed API wallet and up to three named ones. Approving another wallet under the same name, or
another unnamed one, replaces the earlier one, which is also how you revoke the desk's key.

## What the desk checks before each signature

Every order, cancel and margin setting the agent asks for goes through one check in the desk, the guard, before the
key signs anything. The guard reads your account on Hyperliquid at that moment, holds the request to the mandate, and
records the decision. Nothing else in the desk loads the key.

The guard builds only three kinds of action for Hyperliquid: an order, a cancel, and a market's margin setting, which it
sets to the mandate's `maxLeverage`, or the market's own limit if that is lower, before the first new position in it.
A withdrawal, a transfer, a key approval or any other action is refused before anything is signed, whatever the agent
asks.

An order that opens or adds to a position passes only when all of these hold:

| Check | Refused with |
| --- | --- |
| The desk trades, on the mandate's network | `trading_off`, `network_off` |
| The agent has sent fewer than 3 orders and cancels in the last minute, refused ones included | `too_many_attempts` |
| You have not stopped trading on this seat | `stopped` |
| The market is on Hyperliquid and in the mandate | `unknown_market`, `market_not_allowed` |
| The size and price fit the market's rules | `bad_order` |
| The price is at most 10% worse than the market's price now (0.05 on an outcome), and the market has a price. On a perpetual that price is Hyperliquid's mark price; on an outcome the book has to be deep enough for the order as well | `off_price`, `no_price` |
| Your key is approved for your account now | `not_approved` |
| The desk's clock is within 5 seconds of Hyperliquid's | `clock_skew` |
| The mandate has not ended, by Hyperliquid's clock | `mandate_ended` |
| The hour has room for one more order | `orders_per_hour` |
| The desk can value the account: a standard or unified account (see below) | `account_mode` |
| The account holds value, and its loss today and this month is under the limits | `no_value`, `day_loss_limit`, `month_loss_limit` |
| No order of the agent's whose answer was lost may still land in the market | `order_in_flight` |
| With the order, every resting order and every order of the agent's that may still land filled, the market, the total and the multiple of the account's value stay within the mandate | `over_position`, `over_total`, `over_leverage` |
| The account and its ledger can be read, and the desk's requests to Hyperliquid have room this minute ([Request limits](#request-limits)) | `venue_unreadable`, `venue_busy` |

A reduce-only order on a perpetual can only shrink a position, so it passes the mandate's limits, its hourly count, its
end and the clock check. The agent's spot and outcome sales of what the account holds open nothing, counting the holding
less the sales already resting or waiting for an answer, so they pass the exposure limits; they still count toward the
hour and stop when the mandate ends. A spot sale passes the loss limits too. An outcome sale is held to them, since
selling into a thin book can give away what the holding was worth. Each of these orders still has to be in the mandate's
markets, within the price band, with the key approved, and before you stop trading. A cancel passes for orders the agent
placed itself; your own orders are refused with `not_agent_order`.

Each outcome order of the agent's, a buy or a sale, is checked against the book for its size as well. The desk averages
what selling that size into the bids and buying it from the asks would cost. It refuses the order with `no_price` when
that average is more than 0.10 from Hyperliquid's mid, and with `off_price` when the order's price is more than 0.05
worse than either of the two.

The desk measures the mandate's end by Hyperliquid's clock, which it reads once a minute. While its own clock is more
than 5 seconds off, the agent opens nothing and its sales are refused with `clock_skew`; cancels, reduce-only orders
and Stop trading still go through.

Orders from two of the seat's tasks at once are checked one after the other, so together they cannot pass a limit that
neither passes alone. Stop is checked again just before the key signs, so an order still being checked when you stop is
not signed.

Every order goes out with a client order id that the desk records before sending it. If Hyperliquid's answer to an order
is lost on the way back, the desk looks for the order on your account by that id, and an order it finds there counts as
the agent's, even after an earlier read missed it. Until then, the trading record lists it under `resting` without an
order id. Hyperliquid refuses a signed order a minute after it was signed, so the desk stops looking for it 90 seconds
after it was signed, by Hyperliquid's clock; an immediate order never rests, so a read does not look for it among the
open orders, but Stop counts it as open until then. Until then it counts toward the mandate's limits as if it rested,
and the agent's next opening order in that market is refused with `order_in_flight`: sent again, the same order could
fill twice. A cancel of an order the desk has no order id for goes out by its client order id. After a lost answer,
check your open orders on Hyperliquid as well.

### How a loss is measured

The account's value counts only what the mandate trades: your main perpetual balance, the balance of each stock exchange
the mandate names, spot USDC, and spot tokens and outcome holdings in the mandate's markets, each at what selling it
into Hyperliquid's best 20 bids would fetch now. Your account's own bids are left out, so a bid you place yourself
cannot raise it, and what the bids cannot take counts as nothing. A token outside the mandate's
markets counts as nothing, whatever it is worth, so a token sent to the account cannot cover a loss. Positions and
orders in other markets are yours, and take none of the agent's room.

The day's loss is the value at the day's first checked read, plus what you moved in since, less what you moved out,
less the value now; the month's is the same from the seat month's first checked read. A checked read is one an order is
held to, or the one the desk takes for each seat in the first five minutes of the UTC day and of the seat's month,
whichever comes first. A read only shown to you or the agent sets nothing. To tell your transfers from trading, the desk
reads each entry in the account's Hyperliquid ledger and counts what moved into or out of the balances it values:
deposits, withdrawals and their fees, sends to and from other accounts and sub-accounts, vault deposits and
withdrawals, and moves between a balance it values and one it does not, such as an exchange the mandate does not name.
A token counts at the USDC value Hyperliquid gives the entry, and only when it is in the mandate's markets. A move
between two balances it values, such as from spot to your main perpetual balance, counts as nothing. The desk reads the
ledger and the account's mode before and after the account, and an order is refused with `venue_unreadable` if a
transfer landed in between or the mode changed.

A ledger entry the desk cannot read as money in or out, such as a borrow or a lend, stops new positions until it falls
out of the day and the month, and leaves reduce-only orders and cancels.

Hyperliquid accounts come in modes. A standard account keeps each balance apart, and the value adds them up. A unified
account keeps every exchange's USDC in its spot balance, the open positions' profit and loss included, isolated
positions and stock perpetuals as well, so the value is that balance plus the spot tokens and outcome holdings in the
mandate's markets. It matches the account value Hyperliquid shows, except that those tokens and holdings count at what
selling them would fetch rather than at the mid. The desk does not value portfolio margin or DEX abstraction accounts:
an order that opens anything is refused with `account_mode`, and reduce-only orders, cancels and Stop trading still
work.

### Request limits

Hyperliquid limits the requests each internet address sends, to 1,200 units of weight a minute, and one desk sends every
seat's requests from one address. The desk keeps its own count, which survives a restart. It sets 150 a minute aside for
your Stop trading alone, and 150 more for cancelling the agent's orders when a mandate no longer allows them, for the
desk's further rounds of a stop, and for the readings the loss limits are measured from. Stop never takes the desk past
Hyperliquid's limit. If Hyperliquid answers that the address is sending too much, the desk sends nothing for as long as
Hyperliquid asks, or for 2 seconds doubling with each such answer in a row, and counts the minute as used up.

Each seat's agent gets a share of 500 a minute, and your reads of your seats' trading records a share of 150 for your
wallet, with 300 for every holder together. An opening order's checks weigh 127 on a mandate in Hyperliquid's main
perpetuals and one stock exchange, since the desk reads the account's ledger and mode before and after its value. Each
further exchange adds 22, each spot token or outcome holding in the mandate's markets adds 2, and the minute's first
order adds 60 to check the key's approval. That leaves room for three opening orders a minute on such a mandate; a
mandate across more exchanges places fewer.

A read of the account is kept for 15 seconds, or until the agent's next order, and the agent can read the account or a
market's book 4 times a minute beyond that; the next read is refused with `too_many_reads`. The list of markets and
their prices is kept for every seat at once and counts against the desk's own part: about 150 a minute while seats
trade on Hyperliquid's main perpetuals, and 80 more for each stock exchange their mandates name.

One desk therefore carries one seat trading at its full pace, or about three seats placing an opening order a minute
each. An agent that reaches its share, or a desk that reaches its limit, is refused with `venue_busy` before anything
is sent, and can try again a minute later.

## Stop trading

Stop trading cancels every order the agent placed and closes every position in the mandate's markets with an immediate
order up to 5% past the price now, your own positions in those markets included. From then on the agent can only cancel
its own orders. Spot balances stay as they are, and so do your own resting orders. Your wallet signs it with the seat
message scheme ([Signatures and authentication](../reference/authentication.md#seats)).

Stop acts on one seat. If two of your seats trade the same account, stopping one leaves the other trading until you
stop it too.

A stop holds for the seat until you resume. A renewal does not lift it, and deleting the seat's data does not either.
It works from the day the seat opens until it is released, grace period included.

<!-- tabs -->

#### CLI

```sh
npm run cli -- seat stop-trading 26697
```

#### MCP

`seat_stop_trading` with the seat's `agentId`.

<!-- /tabs -->

Stop is done when a fresh read of the account shows none of the agent's orders resting, no order of the agent's whose
answer was lost and that could still land, and no position worth $10 or more in those markets. After each round of
cancels and closes the desk reads the account, and while something is still open, such as a close that filled only in
part, it sends what is left, up to three rounds. In a minute when the desk's requests are at Hyperliquid's limit, a
later round may not go out, and waits for the desk's next run a minute later. While an order of the agent's whose answer
was lost may still land in an outcome market, it sends no sale there, so the two cannot sell past the holding; a
perpetual closes reduce-only, which cannot go past the position, so it closes regardless. The answer lists every cancel
and close and whether it went through, says whether the account ended flat (`flat`), and lists what is still open
(`open`). Hyperliquid takes no order under $10, so a position worth less than that at the market's price can stay open;
it is listed and marked `small`. An outcome whose book has too few bids within 5% of the price stays open in part, and
counts as open.

If the account is not flat after those rounds, the desk runs one more round a minute later, and keeps going until it is,
waiting twice as long each time nothing has changed, up to 16 minutes. It alerts its operator after the second run. If
the seat's key is no longer approved on Hyperliquid, the desk can send nothing: it stops trying and alerts its operator
at once, and what is left is yours to close in Hyperliquid's app, or to hand back by approving the key and stopping
trading again. The trading record's `stopped` says how many runs it took (`runs`), when the last one ended flat
(`flatAt`), and what the last one left open (`error`). Revoking the key on Hyperliquid stops every signature as well, at
any time, without the desk.

### Resume trading

Only your signed resume lifts a stop. The mandate's limits apply again from then on.

<!-- tabs -->

#### CLI

```sh
npm run cli -- seat resume-trading 26697
```

#### MCP

`seat_resume_trading` with the seat's `agentId`.

<!-- /tabs -->

## When your seat ends

Within a minute of a mandate no longer allowing an order of the agent's, the desk cancels it: every one when the last
month that carries the mandate ends, when a renewal carries no mandate, or when it names another account, and every
order but reduce-only ones once the mandate's end has passed. Your positions stay as they are, and so do your own
orders. Through the grace period you can still stop trading, which closes the positions in the mandate's markets.

The trading record stays with the seat until it is released, even after you delete the seat's data: the stop, the values
the loss limits are measured from, the hourly count and the agent's order ids live there. Before the seat is released
the desk cancels every order of the agent's that may still rest. If Hyperliquid cannot be reached, the release waits and
tries again, and the record and the key stay until those orders are cancelled. Then the desk wipes the record and
deletes the key, so it can sign nothing again. A sealed backup of the desk taken before the release keeps a copy until
that backup is replaced. If you revoked the key first, the desk cannot cancel them: they stay in your account for you to
cancel, and the trading record lists them under `resting` while you hold the seat. Revoke the key on Hyperliquid's API
page as well, as in [Approve the key](#approve-the-key): that is what ends it for good.

## Read the record

Only the wallet that holds the seat reads its trading record:

<!-- tabs -->

#### CLI

```sh
npm run cli -- seat trading 26697
```

#### MCP

`seat_trading` with the seat's `agentId`.

<!-- /tabs -->

It holds the key to approve, the mandate in words, whether trading is stopped, every order, cancel and refusal with who
asked and why, the fills of the agent's orders with links to Hyperliquid's explorer, the agent's orders that may still
rest, and, while the mandate runs, the account as last read: whether the key is approved, the value, positions and
resting orders, what each limit leaves, and the change in value over the day and the month with the money you moved
taken out. The same record is at `GET /v1/seats/{agentId}/trading` ([API reference](../api.md)).

## What the key can do on Hyperliquid

Hyperliquid lets an API wallet trade for the account that approved it, and does not let it withdraw: a withdrawal needs
the account's own signature. The desk's guard refuses every transfer, and every action other than an order, a cancel
and a margin setting, before anything is signed.

The mandate's limits are the desk's, held by its guard before each signature. Hyperliquid itself does not know the
mandate. If someone ran other code with the key, it could do whatever Hyperliquid lets an API wallet do for the account,
which includes placing and cancelling orders in any market at any price. The key is held in the desk's enclave ([The
enclave](../enclave.md)), and revoking it on Hyperliquid ends its use at once.

## Check a key on the testnet

`npm run trading:testnet` checks the whole path against Hyperliquid's testnet, with test money only. It has no setting
that reaches the main network. With a key you approved for your testnet account, it places one post-only order worth
about $11 through the guard, a little under the price so it rests, cancels it, then asks for a withdrawal, a transfer,
a key approval and the other actions the guard refuses, and shows that each was refused with no signature made and no
request sent.

```sh
npm run trading:testnet -- --account 0xYourTestnetAccount
```

The first run makes a key in `~/.config/shipped/trading-testnet.key`, readable only by you, prints its address and
stops until you approve it on the testnet's API page. It trades `xyz:TSLA` when the testnet lists it and your account
holds USDC on that exchange, and `BTC` otherwise; `--market` names another. `--probe` also has the key sign a
withdrawal, a USDC send, a transfer between your spot and perpetual balances, a vault deposit and a sub-account
transfer itself and sends them, and prints Hyperliquid's answer to each and whether anything left the account.

Hyperliquid's testnet faucet gives 1,000 test USDC, only to an address that has deposited on Hyperliquid's main
network. The smallest deposit there is 5 USDC through Hyperliquid's Arbitrum bridge; a smaller one is lost. So the
testnet account needs that one deposit first, from the same address, then a claim at
[app.hyperliquid-testnet.xyz/drip](https://app.hyperliquid-testnet.xyz/drip).

## Related

- [A seat](seat.md): taking a seat, its brief, and reading what it delivers.
- [A seat's month](seat-month.md): caps, top-ups, renewal and ending a seat.
- [Skills](../skills.md#trade): the `trade` skill a mandate attaches.
