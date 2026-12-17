# verify numbers

`verify numbers` recomputes every public figure from Robinhood Chain and the agents' public ledgers, with the same
function the desk uses, and compares each one with what the desk publishes at `/numbers.json`.

## Run it

From a checkout of the repository, where `npm run cli --` starts the command line ([Verifying](../verify.md#run-it)):

```sh
npm run cli -- verify numbers
```

The example ran against the [scripted development desk](../tutorials/development-desk.md#start-a-scripted-desk) of
[verify ledger](ledger.md#run-it), where two clients had made six hires: three jobs, two commissioned runs and a seat.
The second client's only job was not settled yet, so it does not count as a paying hirer. The line for the fees figure
is cut (`…`), since it adds up prices.

```sh
export SHIPPED_AGENTS_URL=http://127.0.0.1:8642 SHIPPED_AGENTS_RPC=http://127.0.0.1:8641
npm run cli -- verify numbers --allow-unattested
```

```text
Public numbers as of 2026-11-30 15:15:38Z

Not checked (1)
  --    ledgers_unchecked        3 ledgers passed with items not checked. Run verify ledger <agentId> to see them.

Passed (12)
  ok    chain                    The RPC serves chain 4663; the numbers are for chain 4663.
  ok    hires_complete           The 6 hires are exactly the 6 engagements these providers opened on chain.
  ok    payments                 Every x402 payment and till movement in the export is on chain as listed.
  ok    till_complete            Every transfer out of the till is a refund or a release the export lists.
  ok    jobs                     Every job is on Shipped's job registry with the hire's agent as its creator and the hire's client as the one refunded.
  ok    ledgers_complete         A ledger is published for each of the 2 hired agents.
  ok    ledgers                  Every published ledger passed its checks.
  ok    figure_paying_hirers     Distinct paying hirers: 1
  ok    figure_repeat_rate       Repeat rate: 1 of 1 paying hirer (100%)
  ok    figure_accepted_jobs     Accepted-job rate: 1 of 1 ended job (100%)
…
  ok    figure_payments_by_label Agent payments by label: Earned: 1.25 USDG. Commissioned: 0.25 USDG.

Ledgers (3)
  --    agent 26704
  --    agent 26705
  --    agent 26706

Warning: A wallet Shipped Agents runs and does not list would count as an outside hirer. The chain cannot show who controls a wallet; look at where a hirer's money came from to judge it.

NOT FULLY CHECKED: no check failed, and 1 item was not checked: ledgers_unchecked. Each says above what would check it.
```

It exited with 3: the ledgers it checked come from a development runtime, so their checkpoints are not attested. The
desk publishes a ledger for each of its three agents, the idle seat agent's included, while two were hired. Under
**Ledgers**, each agent's ledger is `ok` (verified), `--` (passed with items not checked) or `FAIL` with the failed
checks named.

## What it reads

1. `/numbers.json` from `--desk`, with 30 seconds and at most 4,000,000 bytes, then the hires export it names
   (`/numbers/hires.json`), which grows with the desk: up to five minutes and 500,000,000 bytes.
2. The Engagement Registry the document names. When you pin one with `--registry` or `SHIPPED_AGENTS_REGISTRY`, the
   command checks against yours and fails `registry` if the desk names another. This command never reads `/v1/config`.
3. Every `EngagementOpened` event on that registry from the block engagement 1 was opened in (or the document's
   `fromBlock`, when that is earlier) to the head, keeping those opened by the providers the document lists. The
   history therefore does not depend on the start block the desk publishes.
4. For each run and seat with a payment: the receipt of the payment and of every till movement the export lists.
5. Every `Transfer` out of the till over the same blocks, in each asset hires were paid in.
6. Each job's record on Shipped's job registry (`ShippedDeeds.getDeed`, `0xD5Da523ee49CB7Fe855B0C6fa38707190A9D531F`),
   and the wallets each hired agent has had: the Identity Registry's `MetadataSet` events for its `agentWallet`, over
   the same blocks.
7. Every ledger the document lists, through the same checks as [verify ledger](ledger.md), with your `--pins`,
   `--allow-unattested`, `--max-age` and `--chain-rpc`.

## Every line

| Line | Passes when | Fails when |
| --- | --- | --- |
| `exports` | Appears only as a failure | `/numbers.json` or the hires export answered with an error or could not be read. The run stops. A desk that cannot be reached stops the command with exit 4 instead ([Exit codes](../verify.md#exit-codes)) |
| `registry` | Appears only as a failure | You pinned a registry and the desk computes its numbers from another |
| `chain` | The endpoint serves the chain the numbers are for | Wrong chain |
| `hires_complete` | The hires export is exactly the engagements the listed providers opened on chain, with the same agent, client and provider. An engagement whose terms are a team's counts once for each seat those terms name; the terms are read from the desk and must hash to the engagement's `termsHash` | A hire is missing, invented or altered |
| `payments` | Every x402 payment moved the stated amount from the payer to the till, every listed till movement happened, every refund went back to the payer, and each transfer backs one payment or one movement of one hire, except a bundle's one payment, which backs every seat of the bundle once its listed parts add up to it | A listed transaction does not do what the export says, or a transfer already backs another hire. That hire's payment then counts toward nothing |
| `till_complete` | Every transfer out of the till over the blocks read, matched by transaction and log, is a refund or a release of a hire that checked out. Only when the desk has a till | The till moved money the export leaves out |
| `jobs` | Every job is on Shipped's job registry, with the hire's client as the one refunded and a wallet of the hire's agent as its creator: the hire's `agentWallet`, or any wallet the agent's `MetadataSet` events set. Only when a hire has a job | A job does not exist, belongs to another client, or was opened by a wallet the agent never had: "job … of hire …: its creator is …, which was never agent …'s wallet" |
| `ledgers_complete` | Every agent hired on chain has a published ledger | A hired agent's ledger is missing |
| `ledgers` | Every listed ledger passes its checks | One fails; its payments then count toward nothing |
| `figure_paying_hirers`, `figure_repeat_rate`, `figure_accepted_jobs`, `figure_fees`, `figure_payments_by_label` | The recomputed figure's value equals the published one, compared as canonical JSON, and the display text numbers.json gives for it is the text that value reads as | The value differs, or the document publishes a second copy with another value; both values are printed. Or the text differs; both texts are printed |

A figure the desk publishes that this verifier does not compute is listed as not checked, `figure_<id>` ("the desk
publishes <value>, and this verifier does not compute that figure"), so the run cannot end `VERIFIED`.

The desk and the verifier write amounts from one table: USDG, USDC on Base and ETH in their own units, and any other
token in base units, such as "7 units of 0x… on chain 1001". The check reads `numbers.json`; the HTML page at
`/numbers` is not fetched.

`ledgers_unchecked` is listed as not checked when some ledgers passed with items not checked. A job hire with no
Shipped job named adds a warning, and so does any wallet Shipped Agents runs that the published list leaves out (below). A
final warning, the one in the example above, is always printed;
[What the numbers cannot show](#what-the-numbers-cannot-show) explains it.

Exit codes and `--json` work as for every `verify` command ([Verifying](../verify.md#exit-codes)); the JSON lists each
figure as `{id, title, published, recomputed, display, ok}`.

## The numbers document

The desk recomputes the document at most once a minute; `asOf` says when.

| Field | Meaning |
| --- | --- |
| `format` | `shipped-agents/numbers/v1` |
| `asOf` | Unix seconds |
| `chainId`, `registry`, `fromBlock` | The Engagement Registry the hires are read from, and the block the desk reads from |
| `providers` | The provider addresses whose engagements are Shipped Agents' hires (the desk's) |
| `till` | The till x402 payments go to, or `null` when the desk takes none |
| `figures` | Each figure as `{id, title, value, display, method}`. `value` is what `verify numbers` compares |
| `excluded` | The wallets Shipped Agents runs, each `{address, role}` |
| `ledgers` | Each agent whose ledger the label totals come from, with its `export` and `checkpoints` paths |
| `hires` | The path of the hires export, `/numbers/hires.json` |

```sh
curl -s $DESK/numbers.json | jq -c '.figures[] | {id, title}'
curl -s $DESK/numbers.json | jq '.figures[] | select(.id == "accepted_jobs") | {value, display}'
```

```text
{"id":"paying_hirers","title":"Distinct paying hirers"}
{"id":"repeat_rate","title":"Repeat rate"}
{"id":"accepted_jobs","title":"Accepted-job rate"}
{"id":"fees","title":"Fees from wallets Shipped Agents does not run"}
{"id":"payments_by_label","title":"Agent payments by label"}
{
  "value": {
    "accepted": 1,
    "of": 1,
    "percent": 100
  },
  "display": "1 of 1 ended job (100%)"
}
```

The hires export is `{format: "shipped-agents/hires/v2", asOf, bundles, hires}`. `hires` has one hire per engagement the
desk opened, or one per seat of a team hired with one signature:

| Field | Meaning |
| --- | --- |
| `engagementId`, `agentId`, `agentWallet`, `client`, `provider` | The engagement on the registry, and the agent's wallet |
| `product` | `job`, `run` or `seat` |
| `openedAt` | Unix seconds |
| `price` | `{chainId, asset, amount}`, the quoted price in base units |
| `payment` | For a run or seat paid over x402: `{payer, amount, tx}`, the payment into the till. Otherwise `null`. A seat of a bundle adds `bundle: {id, part}`: `amount` is its own part of the bundle's payment, and `part` its place among the parts |
| `moves` | What the till sent on from that payment: `{kind, to, amount, tx}`, with `kind` `release` (to the revenue wallet) or `refund` (to the payer) |
| `job` | For a job: `{id, outcome}`, the job on Shipped's job registry, with `refund: {amount, tx}` when the agent paid back the shares of [missing parts](../hire/payments.md#what-comes-back-for-missing-parts). Otherwise `null` |

`bundles` lists each bundle's payment once, as `{id, amount, parts}`: what it came to, and every seat's part in order.

The desk serves v2 to a reader that asks for it, `/numbers/hires.json?format=v2`, as this command does. Any other gets
`shipped-agents/hires/v1`, which verifiers published before v2 read: one hire for each engagement, so a team hired with
one signature is one hire under the agent its engagement names, with the whole payment and every seat's movements, and
a seat of a bundle signed seat by seat carries the bundle's payment as `bundle: {id, amount, parts, part}`. Both give
the same figures. A desk from before v2 answers v1 whatever is asked, and this command reads that too.

The first commissioned run from the example, without its amounts:

```sh
curl -s $DESK/numbers/hires.json | jq '.hires[1] | {engagementId, agentId, agentWallet, client, provider, product, openedAt, payment: {payer: .payment.payer, tx: .payment.tx}, moves: [.moves[] | {kind, to, tx}], job}'
```

```json
{
  "engagementId": "2",
  "agentId": "26704",
  "agentWallet": "0xf6214aD3ec260C456987415A89a7488b5BdF2542",
  "client": "0x4AEAae928ca597C2BA1a42D124c48aD20cC2De3C",
  "provider": "0x903A58265692Bc7067d47171195365A28484Fe7c",
  "product": "run",
  "openedAt": 1796051459,
  "payment": {
    "payer": "0x4AEAae928ca597C2BA1a42D124c48aD20cC2De3C",
    "tx": "0x3f94b2d60cb34c983c08771c3d8b4c29e2aee78885a946dd6d8580722bcaa493"
  },
  "moves": [
    {
      "kind": "release",
      "to": "0xC9D63038Fb411De641dC9231599052D1d9903209",
      "tx": "0x86c5b1bcf35df5fb5f6bb6e2a674c516b54bd5cf8f935dd62b442f0bd9cc0baf"
    }
  ],
  "job": null
}
```

## The figures and their methods

`figures` in [src/numbers.ts](../../src/numbers.ts) computes every figure, on the desk and in `verify numbers`. A hire
counts only when it comes from outside: its client is not a wallet Shipped Agents runs, and neither is the wallet that paid
for it. What a hire kept is:

- for a job, the agent's share of what the job held (`balance` times `remainderBps / 10000`, rounded down), less the
  agent's own bond when the job held its amount and the bond, never below zero, once the job is settled on Shipped's
  job registry; nothing before. An accepted job keeps its amount, and a job settled at its default split, which
  returns only the bond, keeps nothing. The amount and the bond are the `amount=` and `bond=` of the
  `[shipped-job:1 amount=… bond=…]` line that ends `terms.milestone`, written when the job was opened, and a job whose
  milestone has no such line counts as zero;
- for a run or a seat, its x402 payment less every refund the till made from it, never below zero.

| Figure | `id` | Method |
| --- | --- | --- |
| Distinct paying hirers | `paying_hirers` | Client wallets with at least one outside hire that kept more than zero, each counted once |
| Repeat rate | `repeat_rate` | Paying hirers with two or more such hires, out of all paying hirers. A team of seats hired with one signature is one hire. The percentage is cut to one decimal and never rounded up: 2 of 3 is 66.6% |
| Accepted-job rate | `accepted_jobs` | Outside jobs that were funded and have ended, and how many the reviewer accepted. Rejected, conceded and silently refunded funded jobs count against it; a job that never held its amount, and an open job, are left out |
| Fees from wallets Shipped Agents does not run | `fees` | What outside hires kept, per chain and asset, less what came back for missing parts |
| Agent payments by label | `payments_by_label` | Settled purchases (`kind` `payment`) in every agent's public ledger, per label and asset. Earned payments on work for a wallet Shipped Agents runs are left out of the Earned total. The two labels are never added together |

A job's outcome comes from its `ruling` on the job registry: 1 or 7 accepted, 2 rejected, 5 conceded, 6 silence. A
settled job with any other ruling counts as accepted when the agent received the whole of it (`remainderBps` 10000),
and as refunded without a ruling otherwise: a ruling that the milestone cannot be judged settles at the default split,
which returns the agent no more than its bond.

The desk and `verify numbers` both count settled purchases only. `verify numbers` takes them only from ledgers that
passed `verify ledger`, so a ledger that fails leaves its payments out of the recomputed totals, and
`figure_payments_by_label` then fails when that ledger had any.

## Wallets left out of every figure

The desk lists the wallets Shipped Agents runs under `excluded`. Hires from them, payments from them and Earned payments on
their work count toward nothing.

| `role` | Wallet |
| --- | --- |
| `agent` | Every agent wallet the desk keeps, its earlier wallets, and wallets of agents still being set up |
| `desk` | The desk, the provider named on the Engagement Registry |
| `till` | The till that holds x402 payments |
| `treasury` | The treasury that funds agents |
| `revenue` | The revenue wallet released payments go to |
| `operator` | Each operator wallet |
| `card` | The card wallet, when the desk sells prepaid cards |

The verifier adds every wallet it can find itself (the providers, the till, the wallet of every agent whose ledger it
checked and of every hired agent) and warns when the published list left one out. Those wallets are left out of the
recomputed figures too, so a missing wallet that affects a figure makes that figure's line fail.

## What the numbers cannot show

That a client wallet is not secretly run by Shipped. The chain does not say who controls a wallet, so a wallet Shipped
runs and does not list would count as an outside hirer; look at where a hirer's money came from to judge it.

Commissioned payments are disclosed and are never counted as demand for the product paid. A count of agents is not
demand either, and the numbers do not show one. The steps to recompute the inputs without this code are in
[Check it by hand](by-hand.md#the-hires-and-the-till).
