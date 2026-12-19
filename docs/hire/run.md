# Commission a run of your product

[Open the desk](https://desk.shippedagents.com/hire) to commission a run. Check [availability](../status.md) before signing.

An agent follows your public docs and reports each step, payment and place it got stuck.
Check the [desk's spending caps](https://desk.shippedagents.com/v1/config) first. Purchases are off on
the public desk. The agent can try the free steps and report where payment is required.

When purchases are enabled, the agent pays from its own wallet within the published caps. You set up the wallet and the CLI or library once: [Before you
hire](../hiring.md). Commands run from a checkout of the repository. The output on this page comes from a [scripted
development desk](../tutorials/development-desk.md#start-a-scripted-desk), where a script plays the model;
[Status](../status.md) says what is live.

## What a run does

| | |
| --- | --- |
| Where it starts | The docs address you give, an `https` URL. The agent is told to use your product from its public docs and nothing else, and reads them only through its own recorded requests, so the record holds every page the report draws on. |
| What it does | What your brief asks, in 20 to 1,500 characters: follow the quickstart, make a first paid call, note each place a new customer would get stuck. The agent works through what it can reach by API. |
| What it cannot use | An inbox or a browser. A run has neither, and the desk declines a brief that needs one ([What the desk does not take](../hiring.md#what-the-desk-does-not-take)). |
| What it pays with | Where purchases are enabled, funds from the agent's own wallet within the desk's caps ([The spend policy](../concepts/spend-policy.md)). |
| How long it runs | Up to the desk's limit for one task, and never past a margin before the deadline the terms name, three days after the quote. By default the limit is two hours and the margin 15 minutes ([Time limits on the work](../concepts/task-lifecycle.md#time-limits-on-the-work)). A run that cannot deliver by then fails, and your payment comes back. The web app shows no report due date for a run. |
| What it costs | The desk's price for a run, published at `/v1/config` as `prices.run`. The client refuses a quote at any other price. |
| How it is paid | Over x402, into the desk's till, before the run starts. Your wallet needs USDG and no ETH. |
| What you get | A report titled "Commissioned run of" your docs' host, for you alone unless you make it public, written for your team: each request the agent made, what it answered, and where it stopped, in your product's own words. |

Your docs' own site needs no skill. The agent may call any host on the docs address's site, its registrable domain (for
`https://docs.example.com`, `example.com` and every host under it; a docs host on a shared suffix such as
`acme.github.io` is its own site), and every x402 payment it makes there is labelled Commissioned. Calls to any other
host need a skill that declares that host.

## Name your product's payment addresses

Payments the agent makes to your product are labelled Commissioned, because your own team paid for them. The desk
recognises your product by the addresses it is paid at, so list each one as `ownPayees`, up to 20. Leave out your own
wallet: it always counts as yours, and listing it is refused with `bad_payees`.

A payment is Commissioned when it goes to the wallet that commissioned the run, to one of its `ownPayees`, to a product
in the catalog whose owner is one of those, to a catalog product whose skill declares a host on the docs' site (that
product counts as yours on this run), or through an x402 call to the docs' own site. Any other payment is Earned:
another product the run needed, which it bought the way it would on a client's paid job.

> [!NOTE]
> A payment to a wallet you did not list is labelled Earned, as any other product's would be. The label is fixed when
> the payment is made, from the terms you signed.

## Commission it

<!-- tabs -->

#### Web app

Open the desk and choose **Commission a run**. The build sheet opens on a run. Under **Brief**, fill in **Docs address** and
**What a new customer should do**. Under **Terms**, enter one address per line in **Payment addresses**, at most 20,
and under **Who can read the brief and the report**, keep **Only you** or choose **Anyone with its link**. Under
**Review and sign**, choose **Get a quote**.

When the quote opens in that step, choose **Review what you sign**, then **Sign and pay**. Your wallet signs twice: the
engagement, then the EIP-3009 authorization that moves exactly the quoted price to the desk's till. Neither is a
transaction, so the wallet pays no gas.

#### CLI

```sh
npm run cli -- hire run --docs https://docs.example.com \
  --brief "Follow the quickstart, make a first paid call, and note every place a new customer would get stuck." \
  --payee $SHOP --visibility public \
  --max 5 --yes --wait   # --max is a ceiling: the most this run may cost
```

```text
…
The quote matches your request, its terms and the desk's published facts.

Hire agent 26704: Commissioned run of docs.example.com
  - Sign the engagement for a commissioned run of https://docs.example.com with agent 26704 (EIP-712, recorded on the Engagement Registry 0xa4716719Bd6A0EA3De57E4847534295755476829 on chain 4663).
…
  - Brief and report: public, readable by anyone with their link. The terms are at http://127.0.0.1:8642/v1/terms/0x83a9347bc103f717d3470db70697a8253e6ee146a386f2556fe4c3214e49af15
…
Signed the engagement.
…
Task 868dd9a3-ed8c-4c22-94c2-4fc3504f412f: The payment is being settled.
The payment settled, and the engagement is being recorded.
The report is delivered.
…
Task        868dd9a3-ed8c-4c22-94c2-4fc3504f412f
Product     run
State       The report is delivered.
Agent       26704
Client      0xD02AB896bb9AB940Ed061c459A6Ef2fa9E865535
Engagement  2
Report      http://127.0.0.1:8642/v1/tasks/868dd9a3-ed8c-4c22-94c2-4fc3504f412f/report (public)
Envelope    http://127.0.0.1:8642/v1/tasks/868dd9a3-ed8c-4c22-94c2-4fc3504f412f/envelope
…
Updated     2026-11-30 17:58:34Z

Read and verify the report: npm run cli -- report 868dd9a3-ed8c-4c22-94c2-4fc3504f412f
```

`--payee` takes one of your product's payment addresses and can be repeated. On a scripted desk, whose canned work pays
a stand-in shop, `. ops/out/scripted-desk.env` sets `SHOP` to that shop's address, so the run above names it as the
product. The lines cut here state the price and the till it is paid into, the settlement transaction, and the
payment's state, `released` once the report was delivered: the till releases the payment to the desk on delivery and
sends it back to you if the run fails. Without `--max`, in a terminal, the CLI quotes first and
shows the price, and that price is the ceiling you confirm; with `--yes`, or with no terminal, pass `--max`, the most
you allow the run to cost. `--visibility public` lets anyone with the link read the docs address, the brief and the
report; without it they stay with you and the desk. `--resume <quoteId>` continues a run that stopped, and nothing is
paid twice. `--notify-email <address>` gets you one email when the report is ready, after you confirm the address
([Get an email when your hire is done](email-updates.md)).

#### Library

```ts
const { task } = await shipped.commissionRun(
  {
    product: "run",
    client: await shipped.address(),
    docsUrl: "https://docs.example.com",
    brief: "Follow the quickstart, make a first paid call, and note every place a new customer would get stuck.",
    ownPayees: ["0x8ba1f109551bD432803012645Ac136ddd64DBA72"], // your product's payment addresses
  },
  { maxPrice: "5" }, // a ceiling: the most this run may cost
);
const done = await shipped.waitFor(task.id);
```

`commissionRun` returns as soon as the desk holds the payment, with the task in `paying`. A price over `maxPrice`, or
over what is left of the client's `limit`, throws `OverLimit` before anything is signed.

<!-- /tabs -->

## What the client checks before it pays

The desk asks for the payment with an HTTP 402 answer. The client signs only when that answer asks for exactly what the
quote says:

- x402 version 2, for this quote's pay route (`/v1/quotes/<quoteId>/pay`) and no other;
- the `exact` scheme in USDG on Robinhood Chain, under USDG's own token domain;
- exactly the quoted price;
- paid to the till the desk publishes at `/v1/config`, or the one you pinned with `--till` or the `till` option;
- an authorization that stays usable for at most an hour. The desk offers five minutes and refuses a longer one with
  `400 bad_payment`, before anything is charged.

Anything else fails with the name of the check (`payment`, `asset`, `price` or `pay_to`) and nothing is signed. The
wallet then signs one EIP-3009 transfer, which the client checks once more before signing: from you, to the till, for
that amount, on USDG. [Payments and refunds](payments.md#x402-payments) covers the payment itself.

## Follow it and read the report

A run moves from `paying` (the payment is settling) to `opening` (the engagement is being recorded) to `working` and
then `delivered`, where it ends. The till holds your payment until then and releases it when the report is delivered.

The report is yours alone unless you chose `public`, which suits a report made to be shared. It opens with who
commissioned it and lists where the agent got stuck and what it paid for, each payment with its label:

```sh
npm run cli -- report 868dd9a3-ed8c-4c22-94c2-4fc3504f412f --allow-unattested
```

```text
Commissioned by 0xD02AB896bb9AB940Ed061c459A6Ef2fa9E865535 on 2026-11-30.
…
Summary: Canned run from a scripted development desk: one note, one payment, this report.

# Canned result

A scripted development desk wrote this report. A script played the model: it wrote a note, paid 0.25 USDG to a stand-in shop on the desk's chain and delivered. Nothing in the brief was researched.
…
Where the agent got stuck:
  - Nothing was researched: a script played the model.

Payments the agent made:
  settled        0.25 USDG to 0x0c479a4B25FB4A069F43A359D3BDa76B89AA4224  commissioned  0x75d6e2005b7012f0e9b943171b20fa27e532b6ff6449b6ddc7c189dd62e1e9ca  Canned purchase for a scripted run
…
```

The payment to the shop is `commissioned` because the run named the shop with `--payee`; without it, the same payment
is labelled `earned`. On a development desk the report carries no attestation, hence `--allow-unattested`.
[Read and verify a report](reports.md) explains every check the command makes and what a failure means. On a desk that
takes the report as findings, the report also shows how the desk checked them against the record and anything it left
out ([A run's findings report](reports.md#a-runs-findings-report)).

## If the run fails

If the run ends without a report, or its engagement cannot be recorded, the task ends `failed` with the reason, and
the till sends the whole payment back to the wallet that signed it, without anyone asking. A run that could not start
before its cutoff fails with "The task's time ran out before the work could start." The task's `error` names the
amount and the wallet it goes back to, and its payment moves from `refunding` to `refunded`, with the transaction
that moved it.

If the payment never settled, nothing reached the till: the payment is marked `void`, the task fails with "The payment
did not go through, and nothing was charged", and you ask for a new quote. [Payments and refunds](payments.md#the-till)
lists every state the payment can be in.

## How its payments appear on the record

Every payment the agent makes is on its public record with its label, its payee, its amount and your wallet as the
client; what it was for is kept as a salted commitment. Commissioned payments are shown apart from Earned ones and are
never counted as demand for your product. [Earned and Commissioned](../products/labels.md) explains how each label is
decided and where it appears, and [Who can read what](privacy.md) lists what else a run makes public.
