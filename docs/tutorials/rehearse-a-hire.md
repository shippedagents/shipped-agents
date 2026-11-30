# Rehearse a whole hire

Run fifteen scenarios of jobs, runs and seats on a local fork of Robinhood Chain, with a script in place of the model,
and see each one checked end to end. The whole rehearsal takes about two minutes.

## What the rehearsal does

`npm run rehearse:fork` opens the desk a release runs, in development mode, inside one script: the till, the agent
pool, the worker, the spend policy, the ledger and the public record. It forks Robinhood Chain mainnet and works against
the live ERC-8004 Identity Registry, Shipped's live job registry and live USDG. Every sender is a fresh key or an
account the fork impersonates, so nothing reaches the real network.

Each scenario uses wallets of its own, checks money and state end to end (balances before and after, Shipped's
registry, the Engagement Registry, the till, the agent's ledger and its public ledger) and prints one line. A scenario
that fails does not stop the others, and the script exits with 1 when any failed. The scenarios run in a fixed order:
the crash comes first, since it runs a second desk process on the chain's own clock, and the seats' months come last.

These things differ from a deployed desk:

- **The model is scripted.** Each agent's turns are fixed in advance: on a job it writes a note, pays for a dataset,
  tries a payment over its cap and delivers; on a seat it acts on the message. Every one of those tool calls still runs
  through the agent's real tools, the spend policy and the ledger. No model key is needed.
- **The brief review applies the rules only.** A brief the desk's fixed rules decline is refused as on any desk; every
  other brief is taken without a model's review, which has its own tests.
- **The seat's partner API is a mock host** inside the script, which answers only when the right key arrives in the
  request.
- **Time is moved.** The desk's clock and the chain's move forward together, so a deadline, a review window, a seat's
  month and its grace period pass in seconds.
- **Every outbound request goes to the mock.** The agents' network guard is replaced by one that sends any host to the
  mock, so the guard's address checks are not part of the rehearsal; they have their own tests.
- **The settings are small and fast.** The desk uses test prices and a small seat spending allowance, releases a
  seat's fee daily, and its agents pay on Robinhood Chain only.
- **The script runs the desk's loops.** The desk has no web app and runs nothing in the background: the script moves
  each task, payment and seat forward itself, then checks the result. The crash scenario starts a second desk process,
  the scripted desk of [Run a development desk](development-desk.md#start-a-scripted-desk), which runs as any desk does.

Amounts in the output that would read as the desk's prices or fees are cut (`…`): they are the rehearsal's own test
values, and no desk publishes prices before hiring opens.

## Run it

You need the setup from [Run a development desk](development-desk.md#before-you-start): Node 24, anvil 1.5.1 and a
checkout with `npm ci` done. The web app build is not needed. From the checkout:

```sh
export FORK_RPC_URL=https://rpc.mainnet.chain.robinhood.com
npm run rehearse:fork
```

If you downloaded anvil 1.5.1 into a folder of its own, also set `ANVIL_BIN=~/foundry-1.5.1/anvil`; the first line
then names that path and ends "(from ANVIL_BIN)". The rehearsal keeps to ports of its own, so it can run while a
scripted desk holds 8641 and 8642: the fork listens on 8611, the desk on 8612 and the crash scenario's second desk on
8613. `FORK_PORT` moves all three.

```text
- anvil 1.5.1-stable at ~/.foundry/versions/stable/anvil (the default while ANVIL_BIN is not set)
- fork up at block 126761782
- Engagement Registry deployed on the fork against the live Identity Registry
- pool agent 26704 registered on ERC-8004 from its own wallet, with the desk as its provider and dev evidence recorded; its float is … USDG, what the funding list asks for
PASS crash-mid-payment (22 s): killed a desk between agent 26706's signed 0.25 USDG payment (0x0cd63415…) and its receipt; restarted, it settled that payment from the chain once, delivered the run and released its … USDG from the till to revenue
…
PASS run-paid (2 s): paid … USDG over x402 into the till, a retry charged nothing, the engagement opened after settlement, the public report was delivered and the payment released to revenue (0x87967bf6…)
…
PASS run-refunded (1 s): a run that ended without a delivery failed, and its … USDG went back from the till to the wallet that paid (0xcad28c00…); nothing reached revenue
…
PASS job-accepted (9 s): the client funded job 11 with … USDG; the over-cap payment was refused; the reviewer read the private report on a signature and accepted; the agent collected … USDG (price and bond less Shipped's …% fee), kept its bond, swept … USDG to revenue and is down only the … USDG dataset; all four entries on the public ledger (10 entries)
…
PASS jobs-at-once (12 s): two jobs opened on agent 26704 at once, both bonds (… USDG) out of one float and the funding list asking for them back; both funded, in flight together, delivered and accepted; one withdrawal from Shipped and one sweep each, … USDG to revenue, no transaction reverted
…
PASS job-council (6 s): the council accepted job 14 and the registry credited it … USDG from the job; the agent collected … USDG, kept its bond, swept … USDG to revenue and is down only the … USDG dataset
…
PASS job-rejected-late (6 s): the reviewer rejected job 15 after its deadline; the registry credited the client … USDG (price and bond), the client withdrew it, the agent is down … USDG (bond and dataset) and nothing reached revenue
…
PASS job-silence (6 s): nobody ruled on job 16; past the review window the desk settled it by default, the registry credited the client … USDG (price and bond), the client withdrew it, and the wallet's silences now count 1
PASS job-unfunded (5 s): job 17 was never funded; at the run's cutoff the agent conceded it, the registry credited its … USDG bond to the client, who withdrew it, and the wallet's silences now count 1
…
PASS job-conceded (6 s): the agent could not deliver job 18 and conceded it at once; the client withdrew … USDG (price and bond) and the agent is down … USDG
…
PASS seat-race (1 s): two clients paid for seat 26705 at once; one holds it with its … USDG held in the till, the other was refused before settlement and kept its … USDG
…
PASS seat-topup (3 s): seat 26707's agent raised the funding alert the moment the seat started; it spent 0.85 USDG of its … USDG allowance and the next payment was refused; a … USDG top-up raised the allowance and the alert at once, a payment before the treasury sent the float told the holder the seat was waiting for funds and charged nothing, and after it the payment settled
…
PASS seat-renewed (4 s): seat 26708 was renewed in its last week for … USDG (the month and … USDG of usage, itemised in the holder's statement) held in the till; the renewal's engagement starts where the first month ends, and the seat took a message in its second month
…
PASS seat-renewal-cancelled (3 s): seat 26709's holder paid a … USDG renewal and cancelled it before its month began; the till refunded all of it (0x44935a81…), the seat ends with its first month, and a second cancel had nothing to take back
…
PASS seat-lapsed (1 s): seat 26705 picked a catalog skill and uploaded one whose sealed key went only into its request header, then ran out: grace refused messages and kept the data, and the release wiped notes, memory, skills, the key and message contents (checked on disk and in sqlite); its … USDG reached revenue in 1 step

15 of 15 scenarios passed in 91 s
```

Lines starting with `-` set up the fork, the registry and the pool agent; the first names the anvil, with your home
folder in place of `~`. Each scenario then prints `PASS` or `FAIL`, its name, how long it took and what happened. The
desk's own log lines, which start with `[desk]` (a delivery, a release from the till, a funding alert, a seat going
into grace), are cut here (`…`). Agent ids, job ids and hashes depend on the live chain when you start the fork, so yours will differ.

To see the names, or to run some scenarios only (in the order above):

```sh
npm run rehearse:fork -- --list
npm run rehearse:fork -- --only seat-topup,seat-lapsed
```

## The fifteen scenarios

| Scenario | What it asserts |
| --- | --- |
| `crash-mid-payment` | A desk killed after its agent sent a payment, before the receipt, settles that payment from the chain once when restarted, never pays it again, lists it once in the report, delivers the run and releases its payment to revenue. |
| `run-paid` | A run's x402 payment waits in the till; paying the same quote again returns the same task and charges nothing; the engagement opens after settlement; the public report is delivered and the till releases the payment to revenue. |
| `run-refunded` | A run that ends without a delivery fails, and the till sends its payment back to the wallet that paid; nothing reaches revenue. |
| `job-accepted` | The job holds the price and the agent's bond; the over-cap payment is refused; the job's evidence is the hash of the report's public envelope, and the reviewer reads the report on a signature; after the accept, what the agent collected, swept and kept matches [the settlement](../concepts/bond-registry.md#outcomes) to the unit, and every entry is on its public ledger. |
| `jobs-at-once` | Two jobs open on the one pool agent at once: both bonds come out of one float and the funding list asks for them back; both are in flight together and settle accepted, with one withdrawal from Shipped and one sweep per job, and none of the agent's transactions reverts. |
| `job-council` | With Shipped's council as the reviewer, the council's acceptance settles the job: the registry credits the council its fee out of what the job holds, the agent collects the rest less Shipped's fee and sweeps the revenue, each matching [the settlement](../concepts/bond-registry.md#outcomes) to the unit, and the council's fee never comes out of the agent's float. |
| `job-rejected-late` | A rejection after the deadline credits the client the price and the bond, which the client withdraws; the agent loses its bond and what it spent; nothing reaches revenue. |
| `job-silence` | With no ruling past the review window, the desk settles the job by default, the client withdraws the price and the bond, and the wallet's silences count it. |
| `job-unfunded` | A job never funded waits while there is time for the work; at the cutoff the agent concedes it, the client withdraws the bond, and the wallet's lapses count it. |
| `job-conceded` | An agent that cannot deliver concedes the job at once, and the client withdraws the price and the bond. |
| `seat-race` | Two clients pay for the same idle seat at the same moment: one holds it with its fee in the till, and the other is refused before settlement, its authorization never used. |
| `seat-topup` | A new seat's agent raises the funding alert as soon as the seat starts. At the allowance the next payment is refused. A top-up raises the allowance and the alert at once; a payment made before the treasury sends the float is not made, and the holder's message says the seat is waiting for funds and nothing was charged; once the float arrives, the payment settles ([Top up](../hire/seat-month.md#top-up)). |
| `seat-renewed` | A renewal quoted in the last week carries the month's fee and the usage as totals, itemised in the holder's statement; it waits in the till, starts where the first month ends, and the seat takes a message in its second month. |
| `seat-renewal-cancelled` | A renewal cancelled before its month begins is refunded in full from the till, the seat ends with its first month, and a second cancel answers `409 no_renewal`. |
| `seat-lapsed` | A seat's sealed key reaches only its skill's own host and is scrubbed from what the agent reads; in grace, messages are refused and the data stays readable; at release the seat's data is wiped and checked on disk and in the database, the month's fee reaches revenue, and the agent is offered again with nothing of the last client's. |

[Review and accept the work](../hire/review.md) and [How a job settles](../concepts/bond-registry.md) cover each
job's outcome from the client's side, [Payments and refunds](../hire/payments.md) the till, and
[Take a seat and send it work](../hire/seat.md) and [Usage, top-ups, renewal and ending a seat](../hire/seat-month.md)
a seat's month. [The spend policy](../concepts/spend-policy.md) explains the caps the over-cap payments run into.

## What to look at afterwards

- `ops/out/rehearse-fork.json`: the registry address, the pool agent's id, how long the run took and each scenario's
  result line.
- `ops/rehearse-fork.ts`: each scenario as code, with every assertion its line stands for.
- The desk's data folder is in your system's temporary directory while it runs and is deleted when the script ends.

To run a desk yourself and hire through it, follow [Run a development desk](development-desk.md#start-a-scripted-desk).
To operate one, see [Operate a desk](../operate/operations.md).
