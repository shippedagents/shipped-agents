# Usage, top-ups, renewal and ending a seat

Manage a seat's month: see what it has used, pay for more in advance, renew it or take back a renewal, and wipe its
data when you choose.

Every action here is signed by the wallet that holds the seat. Commands run from a checkout of the repository
([Before you hire](../hiring.md)). The output on this page comes from a
[scripted development desk](../tutorials/development-desk.md#start-a-scripted-desk), where a script plays the model and
`26705` is the seat's agent id; [Status](../status.md) says what is live.

## The month

A month runs 30 days. The first one starts when the seat's engagement is recorded and ends 30 days after its quote's
hour ran out, so it is 30 days plus whatever was left of that hour. A renewal paid while the seat is active starts
exactly when the current month ends, so the months join without a gap. A renewal paid in grace starts when it is
recorded, and the gap between the months shows on the record.

You pay each month up front, over x402, into the desk's till. The till releases the fee to Shipped as the month is
used, in arrears, a week at a time by default; at the end of the month the rest is released. When a month is cut
short, the fee for the time it ran is released to the second and the rest goes back to the wallet that paid, rounded
in the payer's favour. [Payments and refunds](payments.md) follows every movement.

## Usage and allowances

A seat's usage is what its work cost: the model's cost for the seat's runs, and what the agent paid from its wallet,
which the desk's treasury funds. Spending is counted in dollar stablecoins at one dollar a token; anything else the
agent pays is listed and not billed. A charge is the cost plus the desk's handling fee, published in basis points at
`/v1/config` as `seats.markupBps` and rounded up to a whole unit.

Each month has two allowances, published at `/v1/config` as `seats.modelCap` and `seats.spendCap` in USDG units, and
raised by the top-ups paid during that month:

- **At 80% of an allowance**, every message's answer carries a warning that names the share used, and the seat's
  notices keep one copy.
- **At the allowance**, new messages are refused with 409 `usage_cap`, scheduled runs are skipped with the outcome
  `cap`, and mail does not wake the seat. A top-up raises the allowance at once; otherwise the next month resets it.
- **During a run**, spending is held to what is left of the month's spending allowance. A desk that publishes
  `seats.modelReserve` also checks the model allowance before each request.

`seats.modelReserve` is the least unused allowance, in USDG units, the desk needs for one model request. The desk
holds room for the request's maximum cost before sending it, then replaces the hold with the measured cost in the
month the request started. If you send another message or a schedule falls due while a request is running, the desk
can queue it and check the available allowance again before starting it. A request can still be refused with some
allowance left. If the service never returns a usable count, the hold stays against that month's allowance even after
a restart. You pay only for measured use.
With these limits the agent can use the desk's own tools, including `http_request`. The model service's web search,
fetch and remote MCP connectors are off.

Usage is billed in arrears: each renewal quote bills the usage since the last bill, less any top-up credit, and the
usage statement below itemises it. Nothing is taken from your wallet without your signature on a quote or a top-up.

### Your own caps

Because usage is billed on the next renewal, the allowances are also the most one month can add to that bill. You can
set lower ones when you take or renew a seat, and one across all your seats:

| Cap | What it holds | Without it |
| --- | --- | --- |
| `model` | This seat's model use in a month. At most the desk's `seats.modelCap`. | The desk's cap. |
| `spend` | What this seat's agent spends in a month. At most the desk's `seats.spendCap`. | The desk's cap. |
| `allSeats` | Model use and spending of every seat your wallet holds on the desk, each counted over its current month. It is your wallet's: it replaces the one you set before, whichever seat carried it, and holds until you set another. | The one you set last, if any. |

If the desk publishes `seats.modelReserve`, both `model` and any `allSeats` cap you sign for a hire or renewal must
leave at least that much in the budget. Lowering a cap during a month can stop subsequent model requests.

The caps that apply go into the terms you sign, in their private part: your signature covers them. On a seat you keep
to its parties, the public terms do not show what you budget; on a seat with `visibility` `public`, anyone with the
terms' hash reads the private part, caps included. The quote, the CLI's confirmation and the web app's review step
show them before your wallet signs.

The desk holds a month to them exactly as to its own: the warning at 80%, new messages refused at the cap, scheduled
runs skipped and mail not waking the seat. A message queued before a cap was reached is checked again as its run
starts, and is stopped with the cap's own words if the cap is reached by then, at no charge. If the desk
lowers its own caps, the lower of the two applies. A top-up raises a seat's allowances and the cap across your seats by
what it pays for.

Under a cap across your seats, each run holds part of the allowance left across them. A desk that publishes
`seats.modelReserve` grants up to the seat's own remaining allowances. Other desks grant half the room left when
your wallet has several active seats, all of it otherwise. Purchases and model use count against that grant. Unused
room goes back when the run ends. A queued message waits if your other seats hold the room it needs.

A renewal keeps the seat's own caps unless its request names new ones, and only when it is asked for with the read
proof of the wallet that holds the seat: the caps say what you budget, and a quote's answer goes to whoever asked. The
CLI, the web app and the library send the proof, and check that the renewal's caps are the ones you named or, where
you named none, the ones you signed for the seat's latest month. They read that month's engagement on chain: a renewal
of an active seat must start where it ends, and one from grace must renew a month that ended within the grace the desk
publishes in `/v1/config`. The terms and private part the desk serves for it must hash to what the engagement carries.
A renewal cannot raise a cap you did not ask to raise, whatever the seat's status says. Asked for without the proof, a
renewal quote carries the caps its request names, or the desk's, and says so in `notices`.

Version 0.1.0 of the packages on npm cannot check the renewal of a seat hired in a team, so the desk answers it with 409
`client_outdated`. Update the package, or name both `caps.model` and `caps.spend` in the request. A client of your own
that reads a [team's terms](seat.md#several-seats-at-once) says so with the header
`X-Team-Terms: shipped-agents/team-terms/v1` and gets the quote.

### Lower a cap during the month

You can lower a seat's caps for the rest of its month, and your wallet's cap across its seats, with one signature and
nothing to pay: `POST /v1/seats/{agentId}/caps` with any of `model`, `spend` and `allSeats`, in USDG units, signed over
`hashJson({ action: "caps.lower", model, spend, allSeats })`, `null` for a cap left as it is.

- A cap here only goes lower, to more than 0. One at or above the cap in force is refused with 409 `not_lower`, and
  nothing changes, the other caps in the request included. A top-up raises a cap; so do the terms of a renewal or a new
  seat.
- `model` and `spend` replace the seat's caps before top-ups for the rest of the month it is in. New messages,
  scheduled runs and mail are held to them at once. A run under way is held too: its purchases to the lower spending
  cap at its next payment, and it is asked to deliver at its next turn once the lower model cap is reached. The seat's
  next month runs under the caps its renewal's terms carry, which are the ones you signed, not the ones you lowered.
- `allSeats` replaces your wallet's cap across its seats, or sets one if you had none, until you sign another in the
  terms of a seat or a renewal. Runs under way on any of your seats are held to the room left under it at once, those
  that began before you had any cap across seats included. A
  cap across seats signed in a quote issued before you lowered it does not raise it again when that quote is paid: the
  lower of the two holds. One signed in a quote issued afterwards takes its place.
- Lowerings sent at the same moment are each checked again as they are written, so the lowest of them is the one in
  force, whatever order they arrive in.

The answer is the seat as it stands, with `caps` as they are now.

<!-- tabs -->

#### Web app

On **Usage and billing**, under **Lower a cap**, type the lower amounts under **Lower model use to**, **Lower spending
to** or **Lower your seats together to**, then **Sign and lower**. An amount at or above the cap in force says so
before anything is signed.

#### CLI

```sh
npm run cli -- seat lower-caps 26705 --model-cap 20 --all-seats-cap 120 --yes
```

#### Library

```ts
const { seat } = await shipped.seat.lowerCaps(seatId, { model: "20", allSeats: "120" });
```

A cap that is not lower throws a `DeskRefusal` with the code `not_lower`.

#### MCP

The `seat_lower_caps` tool takes `agentId` and any of `model`, `spend` and `allSeats`, in USDG.

<!-- /tabs -->

`seat status` shows `caps`, the caps the seat's month runs under and your wallet's cap across seats, and its `usage`
against them, with `allSeats` beside them when you set a cap across your seats. The usage statement adds `allSeats`
for all of them together.

<!-- tabs -->

#### Web app

The console's header shows **Model use this month** and **Spending this month** against their allowances. The **Usage
and billing** tab adds the **Statement**: each month's model use and spending by label, the bills paid with each
renewal (**Month's fee**, **Usage**, **Total**), and every top-up with its state.

#### CLI

```sh
npm run -s cli -- seat usage 26705 | jq '{months: [.months[] | {start, end, model: .model.percent, spend: .spend.percent, items: [.spend.items[] | {label, symbol, amount}]}], unbilled: {from: .unbilled.from, to: .unbilled.to}, topups: [.topups[] | .state]}'
```

```json
{
  "months": [
    {
      "start": 1796051469,
      "end": 1798647070,
      "model": 0,
      "spend": 0.5,
      "items": [
        {
          "label": "earned",
          "symbol": "USDG",
          "amount": "250000"
        }
      ]
    }
  ],
  "unbilled": {
    "from": 1796051469,
    "to": 1796051696
  },
  "topups": [
    "paid"
  ]
}
```

The full statement gives, for each month, the model's `turns`, `inputTokens`, `outputTokens`, `cost`, `charge`, `cap`
and `percent`, and the spending `items`, `cost`, `charge`, `cap` and `percent`; then the `bills` paid with each month,
each with its itemised `usage`; what is `unbilled` since the last bill, the `credit` left from top-ups, every top-up,
and the `notices`. Only the seat's holder reads it. Amounts are USDG units: 1 USDG is `1000000`. A month on your own
Anthropic API key adds `model.ownKey`: the turns on your key and their cost at list prices, which Anthropic bills you
and no bill here includes ([Run a hire on your own model key](model-key.md#what-you-pay)).

#### Library

```ts
const statement = await shipped.seat.usage(seatId);
```

<!-- /tabs -->

## Top up

A top-up pays in advance for more model use, more spending, or both. It raises the allowances of the month it is paid
in at once, and counts as credit against your next bill: usage is paid from it first, and credit still unused when
the seat is released goes back to the wallet that paid. The CLI has no top-up command; use the web app or the
library.

- The total is between the desk's smallest and largest top-up; a request outside them is refused with `bad_topup`,
  naming the limit.
- The desk prices a top-up at exactly what you order, with no handling fee. The client checks that, and checks the
  x402 request against the till the desk publishes, before your wallet signs.
- An order is open for an hour, and a seat has at most three unpaid orders (429 `too_many_topups`).
- Only an active seat can be topped up.

The raised allowances apply as soon as the top-up is paid. Spending also needs money in the seat agent's own wallet,
which the desk's operator tops up from the funding list; a settled top-up raises the agent's entry on that list and
alerts the operator at once ([Fund the desk and its agents](../operate/operations.md#fund-the-desk-and-its-agents)).
Until the money arrives, a payment larger than the agent's wallet holds is not made. Nothing is paid or charged, and the
message carries a `notice`, shown in the console and in `seat results`: "The seat is waiting for funds from the desk: a
payment of … could not be made, because its wallet holds …. Nothing was paid, and nothing was charged to you." Send that
work again later.

<!-- tabs -->

#### Web app

On **Usage and billing**, under **Pay for more use in advance**, enter amounts in USDG for **Model use** and
**Spending**, and choose **Sign and pay**. Your wallet signs the order, then a payment authorization to the till: no
transaction and no gas.

#### Library

```ts
const { topup } = await shipped.seat.topup(
  seatId,
  { model: "<amount>" }, // what you add to this month's model allowance, in USDG
  { maxPrice: "5" }, // a ceiling: the most this call may pay
);
console.log(topup);
```

```text
{
  id: 'ca58efec-b395-4fc9-95a6-10b55e677f62',
  state: 'paying',
…
  spend: '0',
…
  applied: '0',
  createdAt: 1796051684,
  expiresAt: 1796055284,
  paidAt: null,
  pay: null
}
```

`state` moves from `open` (waiting for payment) to `paying` (settling) to `paid`, or to `expired` or `void` when it
was never paid. The cut lines are `model` and `amount`, what the order adds and costs, in USDG units. `applied` is how
much of it has been used against usage.

<!-- /tabs -->

## Renew

Nothing renews by itself: a seat renews when you pay a renewal quote. Ask for one with the seat's agent id, from the
wallet that holds the seat.

- **When.** The quote opens when the month has seven days or less to run, unless the desk publishes another
  `seats.renewWindow` in `/v1/config`. Earlier, it is refused with 409 `renewal_not_open` and a `Retry-After` for when
  it opens. In the last 25 minutes of the month it is refused with `renewal_closing`: ask again once the month has
  ended, during grace.
- **How long the quote lasts.** An hour, or until 15 minutes before the month ends if that comes first. Several
  renewal quotes can be open at once, and paying one makes the others stale: paying a quote the seat has outgrown is
  refused with `renewal_stale`.
- **What it bills.** The quote's terms, titled "Monthly seat, renewed", carry the bill as totals:
  `bill: { fee, usage: { due }, total }`, where `due` is the usage since the last bill after top-up credit. The total
  is the fee plus what is due, and you sign it with the terms. Only your usage statement itemises the usage: each paid
  bill's `usage` there lists model turns, tokens and cost, spending by label and asset, the handling fee and the
  credit applied. The terms' `renews` names the engagement of the month it continues.
- **Skills.** Catalog products named in the renewal's `skills` are added, or moved to their listed version, when the
  new month opens.

A seat an operator ended early cannot be renewed (409 `seat_closed`), and a wallet that does not hold the seat gets 404
`no_seat`.

<!-- tabs -->

#### Web app

On **Usage and billing**, under **Renewal**, choose **Renew seat 26705**, or open `/hire?renew=26705`. The button
shows while the seat is active or in grace, unless it was ended early. The build sheet opens on the renewal; write the
**Brief** and choose **Get a quote** under **Review and sign**. The quote's **Bill** gives the fee and the usage after
top-up credit; your usage statement itemises the usage.

#### CLI

```sh
npm run cli -- hire seat --renew 26705 --brief "Track daily closes for the tokens and stocks we name, and keep a note for each one." --max 10 --yes
```

```text
This seat runs until 2026-12-30. Renewal opens 7 days before that.
```

Inside the renewal window the command quotes, checks, signs and pays as it does for a new seat. `--max` is the
ceiling for the whole bill, usage included.

#### Library

```ts
const { task } = await shipped.takeSeat(
  {
    product: "seat",
    client: await shipped.address(),
    brief: "Track daily closes for the tokens and stocks we name, and keep a note for each one.",
    agentId: seatId,
  },
  { maxPrice: "10" }, // the ceiling for the whole bill, usage included
);
```

<!-- /tabs -->

## Cancel the renewal

Cancelling takes back a renewal you paid for whose month has not started: that month is cut at its start, its fee
comes back in full (usage it paid for stays paid), its engagement ends, and its task ends with "Renewal cancelled by
the client before the month started." The seat then ends with the month it is in, and `renews` reads false. You can
still ask for a renewal quote afterwards.

Nothing renews by itself, so without such a renewal there is nothing to take back, and the desk answers 409
`no_renewal`. While a renewal payment is still being recorded it answers 409 `busy` ("A renewal of this seat is being
recorded. Try again in a minute.") with a `Retry-After` of a minute.

<!-- tabs -->

#### Web app

On **Usage and billing**, under **Renewal**, choose **Cancel renewal**. It shows only while `renews` is true, that is,
while a renewal you paid for waits to start.

#### CLI

```sh
npm run cli -- seat cancel-renewal 26705 --yes
```

```text
Take back seat 26705's renewal
  - Sign to take back the renewal you paid for seat 26705. Its month has not started, so its fee comes back in full and the seat ends with the month it is in.
This seat has no paid renewal to take back. Nothing renews by itself: a seat continues only when you pay a renewal quote.
```

This seat had no renewal paid, so the desk answered `no_renewal` and the CLI exited with code 1. After a paid renewal,
the answer is `{ seat, refunded }`: the seat as it stands, and in `refunded` the task of each month refunded.

#### Library

```ts
const { seat, refunded } = await shipped.seat.cancelRenewal(seatId);
```

With no paid renewal waiting to start, it throws a `DeskRefusal` with the code `no_renewal`.

<!-- /tabs -->

## Grace and release

When the last paid month ends, the seat goes into grace: seven days by default, published at `/v1/config` as
`seats.grace` in seconds. In grace:

- **Refused:** messages (410 `seat_ended`, with the date your data is kept until), new contacts, new schedules,
  top-ups, and every skill and secret change.
- **Paused:** schedules do not run, and mail is kept without waking the seat.
- **Still works:** reading everything, exporting notes, deleting schedules, deleting the seat's data, and asking for a
  renewal quote.

When grace ends, the seat is released, unless a payment for it is still being recorded. The release:

1. waits until no message is running;
2. pays the usage since the last bill from the top-up credit left, and closes every top-up so unused credit goes back;
3. wipes the notebook, the uploaded and picked skills, the secrets, the mail and its contacts, the contents of every
   message (text, results, reports, run checkpoints and transcripts), the schedules and the seat's memory;
4. checks each of those is gone, on disk and in the desk's database;
5. ends the seat's engagements on chain and closes its months;
6. offers the agent to the next client.

If any step fails, the release is tried again after one minute, five, fifteen, then every hour, and the agent is
offered to nobody until it succeeds. A month and its grace take weeks on a desk, so this line comes from
[Rehearse a whole hire](../tutorials/rehearse-a-hire.md), which moves the clocks forward: its `seat-lapsed` scenario
runs a seat through grace and release, and checks that nothing of its client's is left.

```text
…
PASS seat-lapsed (1 s): seat 26705 picked a catalog skill and uploaded one whose sealed key went only into its request header, then ran out: grace refused messages and kept the data, and the release wiped notes, memory, skills, the key and message contents (checked on disk and in sqlite); its … USDG reached revenue in 1 step
…
```

What stays is the public record: the engagements on chain, the agent's public ledger of payments, and its skill
record.

## Delete the seat's data now

You can wipe everything the seat holds at any time while it is active or in grace. The wipe covers what a release
does: notes, memory, mail and contacts, skills and secrets, schedules and the contents of messages. The seat then runs
on, empty, until its month ends. Your messages stay listed, without their text or results. The catalog products named
in the seat's quote were picked once, when it opened, so the next message does not bring them back; a renewal quote
that names products adds them when its month opens. A seat that trades keeps its trading record until it is released,
because its limits and a stop depend on it ([When your seat ends](trading.md#when-your-seat-ends)).

> [!CAUTION]
> Deleting a seat's data cannot be undone. Export the notes first if you want them.

The wipe waits for running messages: while one runs it is refused with 409 `busy`, "A message is still running.
Delete the data once it finishes.", as it is while another wipe is under way, each time with a `Retry-After` of a
minute. The answer names each part and whether it is clean; if any is not, the answer is 500 with `deleted: false`,
and the desk logs which part kept data.

<!-- tabs -->

#### Web app

On the **Delete data** tab, under **Delete everything the seat holds**, type the seat's number in **Type 26705 to
confirm** and choose **Sign and delete the seat's data**.

#### CLI

```sh
npm run cli -- seat delete-data 26705 --yes
```

```text
Delete seat 26705's data
  - Sign to wipe what seat 26705 holds now: its notes, memory, mail and mail contacts, skills, secrets, schedules, and the text and results of its messages. The seat keeps running, empty, until its month ends. This cannot be undone.
{
  "deleted": true,
  "parts": [
    {
      "name": "notebook",
      "clean": true
    },
    {
      "name": "skills",
      "clean": true
    },
    {
      "name": "secrets",
      "clean": true
    },
    {
      "name": "mail",
      "clean": true
    },
    {
      "name": "messages",
      "clean": true
    },
    {
      "name": "schedules",
      "clean": true
    },
    {
      "name": "memory",
      "clean": true
    }
  ],
  "at": 1796051805
}
```

#### Library

```ts
const { deleted, parts } = await shipped.seat.deleteData(seatId);
```

<!-- /tabs -->

## If an operator ends the seat early

An operator can end a seat before its month runs out, with a reason. Every month still to run is cut at that moment,
and a month not yet started is cut at its start. Each month's task ends with the reason, and the till releases the fee
for the seconds the month ran and sends the rest back to the wallet that paid. The engagements end on chain. The seat
goes into grace for seven days, so you can read and export your data, or straight to release. A seat ended this way
cannot be renewed, and in grace a message gets 410 `seat_ended`: "This seat was ended early on … and cannot be
renewed. Its data is kept until …, then wiped. To continue, take a new seat."

```sh
npm run -s cli -- status 86be4524-9b02-4bec-9071-010a49f389f8 --json | jq '{state, error, payment: .payment.state}'
```

```json
{
  "state": "ended",
  "error": "The seat was ended early on 2026-11-30: The client asked to stop. The unused part of its payment goes back to the wallet that paid.",
  "payment": "split"
}
```

`split` means the till released part of the month's payment and refunded the rest.

## Related

- [Take a seat and send it work](seat.md): messages, schedules, mail and notes.
- [Skills and secrets on a seat](seat-skills.md).
- [Payments and refunds](payments.md): the till and every movement of the money.
