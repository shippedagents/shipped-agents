# Rehearse a whole hire

Run thirty-nine scenarios of jobs, runs, seats, a hire of 100 parts, wallet rotations and an invite-only desk on a
local fork of Robinhood Chain, with a script in place of the model, and see each one checked end to end. The whole
rehearsal takes eight to twelve minutes.

## What the rehearsal does

`npm run rehearse:fork` opens the desk a release runs, in development mode, inside one script: the till, the agent
pool, the worker, the spend policy, the ledger and the public record. It forks Robinhood Chain mainnet and works against
the live ERC-8004 Identity Registry, Shipped's live job registry and live USDG. Every sender is a fresh key or an
account the fork impersonates, so nothing reaches the real network.

Each scenario uses wallets of its own, checks money and state end to end (balances before and after, Shipped's
registry, the Engagement Registry, the till, the agent's ledger and its public ledger) and prints one line. The
scenarios run in seventeen groups, each in a process of its own on a fresh fork at the latest block, because a public
endpoint serves a forked block's state for only about ten minutes and the whole list can take longer than that. Within
a group a scenario that fails does not stop the others. A group whose failures all come from the fork (state the
endpoint no longer serves, an endpoint turning the machine away, a request to the fork timing out) runs once more on a
fresh fork; any other failure stops the run after its group, and the script exits with 1. The scenarios run in a fixed order:
the crash and the rotation on Base come first, since each runs a second desk process on the chain's own clock; the
seats' months come after the jobs; and the rotation on the working desk comes last, since it changes the pool agent's
wallet.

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
  seat's fee daily, and its agents pay on Robinhood Chain only. The rotation on Base starts a second desk whose agents
  pay on Base too, where "Base" is a local chain with Base's chain id and a stand-in for USDC at USDC's address that
  signs under USDC's own domain: a rotation only reads balances and sends transfers there.
- **The script runs the desk's loops.** The desk has no web app and runs nothing in the background: the script moves
  each task, payment and seat forward itself, then checks the result. The crash scenario and the rotation on Base each
  start a second desk process, the scripted desk of
  [Run a development desk](development-desk.md#start-a-scripted-desk), which runs as any desk does.

Amounts in the output that would read as the desk's prices or fees are cut (`…`): they are the rehearsal's own test
values. Check the target desk at `/v1/config` for current prices.

## Run it

You need the setup from [Run a development desk](development-desk.md#before-you-start): Node 24, anvil 1.5.1 and a
checkout with `npm ci` done. The web app build is not needed. From the checkout:

```sh
export FORK_RPC_URL=https://rpc.mainnet.chain.robinhood.com
npm run rehearse:fork
```

If you downloaded anvil 1.5.1 into a folder of its own, also set `ANVIL_BIN=~/foundry-1.5.1/anvil`; the first line
then names that path and ends "(from ANVIL_BIN)". The rehearsal keeps to ports of its own, so it can run while a
scripted desk holds 8641 and 8642: the fork listens on 8611, the desk on 8612, the crash scenario's second desk on 8613,
the rotation on Base its local chain on 8614 and its desk on 8615, the invite-only desk on 8616, and the desk for the hire
of 100 parts on 8617. `FORK_PORT` moves them all.

```text
# Group 1 of 17: crash-mid-payment, rotation-on-base, invite-only
- anvil 1.5.1-stable at ~/.foundry/versions/stable/anvil (the default while ANVIL_BIN is not set)
- fork up at block 128051754
- Engagement Registry deployed on the fork against the live Identity Registry
- pool agent 26748 registered on ERC-8004 from its own wallet, with the desk as its provider and dev evidence recorded; its float is … USDG, what the funding list asks for
PASS crash-mid-payment (22 s): killed a desk between agent 26750's signed 0.25 USDG payment (…x909b0a71…) and its receipt; restarted, it settled that payment from the chain once, delivered the run and released its … USDG from the till to revenue
…
PASS rotation-on-base (18 s): agent 26751 on a second desk that also pays on Base held … USDG here and … USDC on Base; the rotation first stopped with nothing moved and asked for 0.0004234283009742 ETH on Base, then, once that was sent, moved every unit of both floats and its gas to the new wallet, which the identity, the provider record and fresh evidence now name; the retired key holds no token on either chain
…
PASS invite-only (22 s): a desk started invite only refused an uninvited wallet's quote with the private-beta sentence; a one-use code let it in, a wallet not on the list paying its run was refused with nothing charged, and the run it paid itself, once taken off the list, was delivered and its … USDG released to revenue
…
PASS run-paid (2 s): paid … USDG over x402 into the till, a retry charged nothing, the engagement opened after settlement, the public report was delivered and the payment released to revenue (…x0e22b29b…)
…
PASS run-refunded (1 s): a run that ended without a delivery failed, and its … USDG went back from the till to the wallet that paid (…x123a6480…); nothing reached revenue
…
PASS job-accepted (9 s): job 11 opened empty; the client checked it and funded … USDG by hand as llms.txt shows, and the agent posted its … USDG bond in the next pass; the over-cap payment was refused; the reviewer read the private report on a signature and accepted; the agent collected … USDG (price and bond less Shipped's …% fee), kept its bond, swept … USDG to revenue and is down only the … USDG dataset; all four entries on the public ledger (10 entries). Client … USDG, agent … USDG, reviewer 0 USDG, treasury … USDG
…
PASS jobs-at-once (12 s): two jobs opened on agent 26748 at once with nothing locked; once both were funded, the agent bonded the first and the second waited unbonded until the first was delivered, then took its bond (… USDG each from one float, the funding list asking for the locked one back); both delivered and accepted; one withdrawal from Shipped and one sweep each, … USDG to revenue, no transaction reverted
…
PASS agents-at-once (8 s): pool agent 26748 bonded job 14 and was held mid-run while seat agent 26749 answered its holder and paid 0.85 USDG from its own float; once let go, the job was delivered and accepted. Pool agent … USDG (the dataset; its bond came back whole), seat agent -0.85 USDG, shop … USDG, revenue … USDG (the job's sweep); the till holds the seat's month and nothing of the job
…
PASS job-council (6 s): the council accepted job 15 and the registry credited it … USDG from the job; the agent collected … USDG, kept its bond, swept … USDG to revenue and is down only the … USDG dataset
…
PASS job-rejected-late (6 s): the reviewer wallet the client named rejected job 16 after its deadline; the registry credited the client … USDG (price and bond), the client withdrew it, the agent is down … USDG (bond and dataset), nothing reached revenue, and the wallet's limit counts it
…
PASS job-council-rejected (6 s): Shipped's council rejected job 17 after its deadline: client … USDG (price and bond back, less the council's … USDG), agent … USDG (bond and dataset), council … USDG, treasury 0 USDG, revenue 0 USDG; the wallet's limit does not count it
…
PASS job-invalid (6 s): the client's reviewer ruled that job 18 cannot be judged; it settled at its 909 bps split: client … USDG (its price back), agent … USDG (dataset, Shipped's fee and the rounding on its bond), reviewer 0 USDG, treasury … USDG, revenue 0 USDG; the wallet's limit does not count it
…
PASS job-silence (6 s): nobody ruled on job 19; past the review window the desk settled it at its 909 bps default split: client … USDG (its price back, … USDG), agent … USDG (the dataset, and … USDG of its bond: Shipped's … USDG fee and the rounding), reviewer 0 USDG, treasury … USDG, revenue 0 USDG; the wallet's limit counts it
…
PASS job-silence-stranger (7 s): a stranger settled job 20 (price 7.777777 USDG, bond 0.777777 USDG) after its windows at 909 bps; the desk then collected the bond and recorded silence: client … USDG, agent … USDG (dataset … USDG, Shipped's fee … USDG, rounding … USDG), reviewer 0 USDG, treasury … USDG, stranger 0, revenue 0
…
PASS job-never-funded (16 s): three jobs were never funded and held nothing: the agent closed 21 once its time to fund had passed, the client's reviewer rejected 22 after the deadline, and a stranger settled 23 after the review window; client, agent, reviewer and treasury each moved 0 USDG in all three, no bond was ever locked, and the wallet's limit counts all three
…
PASS job-bond-refused (7 s): the client funded job 24 with … USDG and the agent held no USDG for its bond; it conceded in the same pass, the registry credited the client the whole … USDG, the client withdrew it, and client, agent, reviewer and treasury each moved 0 USDG; the wallet's limit does not count it
…
PASS job-queued (13 s): the agent was busy with a run when jobs 25 and 26 were funded on time; neither got a bond while it waited. Job 26's fund-by time passed first and it was given up with only its … USDG price moving back (client 0 USDG); once the run ended, job 25 was bonded, delivered and accepted: client … USDG, agent … USDG (the dataset), treasury … USDG
…
PASS job-not-overtaken (7 s): job 27's first attempt failed with its bond posted, and while it waited out the retry a commissioned run was paid; the run waited, the job was delivered on its second attempt and accepted, and the run started after it. Client … USDG, agent … USDG (the dataset), runner … USDG, treasury … USDG
…
PASS jobs-never-funded-many (49 s): 8 jobs accepted from fresh wallets and never funded reserved nothing: a job due in an hour was accepted after them, funded, bonded, delivered and paid (client … USDG, agent … USDG, treasury … USDG). The 8 unfunded jobs cost the agent 5281568 gas in 16 transactions to open and close (0.005281568036970976 ETH at the fork's price, 0.00010563136 ETH at 0.02 gwei); their engagements cost the desk 2113809 gas
…
PASS job-funded-late (6 s): job 37 had to be funded by 2027-01-04 12:39:15Z (its deadline less 2700 s); the client funded … USDG 30 s later, in a block stamped after that time; the agent posted nothing and conceded, and client, agent, reviewer and treasury each moved 0 USDG
…
PASS job-overfunded (6 s): the client funded job 38 with … USDG, … USDG over the price; the agent posted its bond, delivered, and nobody ruled: the split credited the agent … USDG, and the agent paid the client back … USDG: its share of the … USDG less Shipped's … USDG fee on it. Client … USDG (that fee, less the split's rounding in its favour), agent … USDG (dataset and … USDG of its bond), reviewer 0 USDG, treasury … USDG, revenue 0 USDG
…
PASS job-overfunded-far (6 s): the client funded job 39 with … USDG against a … USDG price while the agent held … USDG; nobody ruled, the split credited the agent … USDG, and it paid the client back … USDG out of that: client … USDG (Shipped's fee on the share of the 1,000), agent … USDG (dataset and … USDG, Shipped's fee on the price's share), reviewer 0 USDG, treasury … USDG, revenue 0 USDG
…
PASS job-overfunded-dry (6 s): with … USDG paid beyond the price and the agent holding … USDG, the settlement credited the agent … USDG and it paid the client back … USDG from that; the agent ends with … USDG, down Shipped's … USDG fee on the price's share, and the client gets … USDG of its … USDG
…
PASS job-invalid-early (6 s): the client funded job 41 with … USDG and the desk did not run; after the deadline its reviewer ruled that the job cannot be judged, which settled it at 909 bps; the agent paid the client back … USDG: client 0 USDG, agent … USDG, reviewer 0 USDG, treasury … USDG, revenue 0 USDG; booked among the settlements, not counted against the client
…
PASS job-third-party-bond (7 s): a stranger added … USDG to job 42 before the client funded its price; the job held both, so the work started with no bond posted and nothing given up; accepted, the agent swept … USDG: client … USDG, agent … USDG (the dataset), stranger … USDG, treasury … USDG
…
PASS job-accepted-early (6 s): the reviewer accepted job 43 before the agent posted its bond; the desk recorded it as paid and swept the payout: client … USDG, agent 0 USDG, treasury … USDG, revenue … USDG
…
PASS job-council-silence (6 s): Shipped's council left job 44 unreviewed past its window; it settled at its default split and the wallet's limit does not count it
…
PASS job-made-good (6 s): the client funded job 45 with … USDG and the desk did not run; a stranger settled it after its window at 909 bps, crediting the client … USDG, the agent … USDG and Shipped … USDG; when the desk ran again the agent paid the client back … USDG once (a payback booked before the stop was failed from the chain first): client 0 USDG, agent … USDG, reviewer 0 USDG, treasury … USDG, revenue 0 USDG; the accounts show the payback as its own line and the operator was alerted
…
PASS silence-splits (53 s): default splits, settled by a stranger after the review window:
    2.27 USDG/0.227 USDG funded and bonded: 909 bps, client gets 2.270023 USDG back (0.000023 USDG over its price), agent 0.224708 USDG (-0.002292 USDG on its bond), treasury 0.002269 USDG
    7.777777 USDG/0.777777 USDG funded and bonded: 909 bps, client gets 7.777855 USDG back (0.000078 USDG over its price), agent 0.769923 USDG (-0.007854 USDG on its bond), treasury 0.007776 USDG
    1.000001 USDG/0.1 USDG funded and bonded: 909 bps, client gets 1.000011 USDG back (0.00001 USDG over its price), agent 0.098991 USDG (-0.001009 USDG on its bond), treasury 0.000999 USDG
    3.333333 USDG/0.333333 USDG funded and bonded: 909 bps, client gets 3.333367 USDG back (0.000034 USDG over its price), agent 0.329967 USDG (-0.003366 USDG on its bond), treasury 0.003332 USDG
    13.1 USDG/1.31 USDG funded and bonded: 909 bps, client gets 13.100131 USDG back (0.000131 USDG over its price), agent 1.296771 USDG (-0.013229 USDG on its bond), treasury 0.013098 USDG
    25 USDG/2.5 USDG funded and bonded: 909 bps, client gets 25.00025 USDG back (0.00025 USDG over its price), agent 2.474753 USDG (-0.025247 USDG on its bond), treasury 0.024997 USDG
    10 USDG/1 USDG funded and bonded: 909 bps, client gets 10.0001 USDG back (0.0001 USDG over its price), agent 0.989901 USDG (-0.010099 USDG on its bond), treasury 0.009999 USDG
    10 USDG/1 USDG never funded: 909 bps, client gets 0 USDG back (0 USDG over its price), agent 0 USDG (0 USDG on its bond), treasury 0 USDG
    10 USDG/1 USDG funded, no bond posted: 909 bps, client gets 9.091 USDG back (-0.909 USDG over its price), agent 0.89991 USDG (0.89991 USDG on its bond), treasury 0.00909 USDG, before the agent pays its whole share back (job-made-good)
PASS job-conceded (6 s): the agent could not deliver job 55 and conceded it at once; the client withdrew … USDG (price and bond) and the agent is down … USDG
…
PASS seat-race (3 s): two clients paid for seat 26752 at once; one holds it with its … USDG held in the till, the other was refused before settlement and kept its … USDG
…
PASS seat-topup (3 s): seat 26753's agent raised the funding alert the moment the seat started; it spent 0.85 USDG of its … USDG allowance and the next payment was refused; a … USDG top-up raised the allowance and the alert at once, a payment before the treasury sent the float told the holder the seat was waiting for funds and charged nothing, and after it the payment settled
…
PASS seat-renewed (4 s): seat 26754 was renewed in its last week for … USDG (the month and … USDG of usage, itemised in the holder's statement) held in the till; the renewal's engagement starts where the first month ends, and the seat took a message in its second month
…
PASS seat-renewal-cancelled (2 s): seat 26749's holder paid a … USDG renewal and cancelled it before its month began; the till refunded all of it (…x2ac4b5cd…), the seat ends with its first month, and a second cancel had nothing to take back
…
PASS seat-lapsed (2 s): seat 26752 picked a catalog skill and uploaded one whose sealed key went only into its request header, then ran out: grace refused messages and kept the data, and the release wiped notes, memory, skills, the key and message contents (checked on disk and in sqlite); its … USDG reached revenue in 1 step
…
PASS rotation-while-hired (4 s): agent 26748's rotation was refused while a run was at work, and that run was delivered and paid out; while the rotation then ran, the desk refused a quote asked meanwhile (no agent free) and a quote made before it (expired), with nothing signed or paid; afterwards a quote named the new wallet 0xb901F9A7…, which holds the whole … USDG float, and its run was delivered. Clients … USDG, … USDG and 0 USDG, revenue … USDG
39 of 39 scenarios passed in … s, in 17 of 17 groups, each on a fresh fork.
No group ran twice.
```

Lines starting with `#` name each group, and the lines starting with `-` after them set up its fork, the registry and
the pool agent; the first names the anvil, with your home folder in place of `~`. Each scenario then prints `PASS` or `FAIL`, its name, how long it took and what happened. The
desk's own log lines, which start with `[desk]` (a delivery, a release from the till, a funding alert, a seat going
into grace), are cut here (`…`). Agent ids, job ids and hashes depend on the live chain when you start the fork, so yours will differ.

To see the names, or to run some scenarios only (in the order above, on one fork):

```sh
npm run rehearse:fork -- --list
npm run rehearse:fork -- --only seat-topup,seat-lapsed
```

`npm run rehearse:fork -- --one-fork` runs them all on one fork, which suits an archive endpoint in `FORK_RPC_URL`: it
serves old state for as long as the run takes.

## The thirty-nine scenarios

| Scenario | What it asserts |
| --- | --- |
| `crash-mid-payment` | A desk killed after its agent sent a payment, before the receipt, settles that payment from the chain once when restarted, never pays it again, lists it once in the report, delivers the run and releases its payment to revenue. |
| `rotation-on-base` | A second desk's pool agent holds a float on Robinhood Chain and USDC on Base, and no ETH on Base. A rotation through the operator route stops before anything moves, asks for the ETH to send on Base, and leaves the agent taking work; once that ETH is sent, the rotation moves every unit of both floats and the gas to the new wallet, which the identity, the provider record and fresh evidence then name. The retired key holds no token on either chain, and the ETH it keeps is checked to the wei against the fees it paid. |
| `invite-only` | A second desk started with `SA_INVITE_ONLY=1`, as a first release is, refuses a quote for a wallet not on its list with `403 not_invited` and the private-beta sentence. A one-use code an operator made, redeemed with the wallet's signature, puts it on the list and never appears in the desk's log. A wallet not on the list paying the invited client's run is refused before the payment settles, and is charged nothing. Taken off the list after paying, the client gets no new quote, and its paid run is delivered and its payment released to revenue. |
| `run-paid` | A run's x402 payment waits in the till; paying the same quote again returns the same task and charges nothing; the engagement opens after settlement; the public report is delivered and the till releases the payment to revenue. |
| `run-refunded` | A run that ends without a delivery fails, and the till sends its payment back to the wallet that paid; nothing reaches revenue. |
| `job-accepted` | The job opens with nothing locked; the client checks it and funds the price by hand, with viem and the SDK's `checkJob` as llms.txt shows; within one pass the agent posts its bond and the job holds the price and the bond; the over-cap payment is refused; the job's evidence is the hash of the report's public envelope, and the reviewer reads the report on a signature; after the accept, what the agent collected, swept and kept matches [the settlement](../concepts/bond-registry.md#outcomes) to the unit, and every entry is on its public ledger. |
| `jobs-at-once` | Two jobs open on the one pool agent at once with nothing locked; once both are funded, the agent bonds the one it can start at once and the other waits with no bond posted, its client told why, while the funding list asks for the locked bond back; one job is at work at a time, each bonded as it starts, and both settle accepted, with one withdrawal from Shipped and one sweep per job, and none of the agent's transactions reverts. |
| `agents-at-once` | The pool agent bonds a job and is held mid-run while a seat agent answers its holder and pays from its own float; the seat's message is delivered while the job is still at work. Each agent's books hold only its own payments, the till holds the seat's month and nothing of the job, and every wallet moves what it should, to the unit. |
| `job-council` | With Shipped's council as the reviewer, the council's acceptance settles the job: the registry credits the council its fee out of what the job holds, the agent collects the rest less Shipped's fee and sweeps the revenue, each matching [the settlement](../concepts/bond-registry.md#outcomes) to the unit, and the council's fee never comes out of the agent's float. |
| `job-rejected-late` | A rejection after the deadline by the reviewer wallet the client named credits the client the price and the bond, which the client withdraws; the agent loses its bond and what it spent; nothing reaches revenue; the wallet's limit counts it. |
| `job-council-rejected` | Shipped's council rejects the work after the deadline: the client gets the price and the bond less the council's fee, and the wallet's limit does not count it. |
| `job-invalid` | The client's reviewer wallet rules after the deadline that the job cannot be judged: it settles at the default split, the client gets its whole price back and the agent its bond less Shipped's fee, and the wallet's limit does not count it. |
| `job-silence` | With no ruling past the review window, the desk settles the job at its default split: the client withdraws its whole price, the agent collects its bond less Shipped's fee as float and books none of it as revenue, and the wallet's limit counts it. |
| `job-silence-stranger` | A third party settles a delivered job at an awkward price after its windows; the desk then collects the bond and records the silence, every wallet moves what the split says, and the stranger moves nothing. |
| `job-never-funded` | Three jobs never funded hold nothing, and none of their endings moves money: the agent closing one once its fund-by time has passed, the client's reviewer rejecting one after the deadline, and a stranger settling one after the review window. No bond is ever locked, and the wallet's limit counts all three. |
| `job-bond-refused` | The client funds the price and the agent holds nothing for its bond: the agent concedes in the same pass, the client withdraws its whole price, nothing else moves, and the wallet's limit does not count it. |
| `job-queued` | With the agent busy on a long run, two jobs are funded on time and neither gets a bond while it waits; the one whose fund-by time passes first is given up with only its price moving back, and the other is bonded once the agent is free, delivered and accepted. |
| `job-not-overtaken` | A bonded job's first attempt fails and it waits out its retry while a commissioned run is paid; the run waits, and starts only after the job is delivered and paid. |
| `jobs-never-funded-many` | Eight fresh wallets accept jobs and never fund them; none of them reserves the agent, so a job due in an hour is accepted after them, funded, bonded, delivered and paid. Reports what the unfunded jobs cost in gas to open and close. |
| `job-funded-late` | The terms' `fundBy` is the deadline less the desk's `minWorkSeconds`; the client funds 30 s after it, in a block stamped after that time, and the agent posts no bond and concedes: every wallet ends where it started, no bond is booked, and the wallet's limit does not count it. |
| `job-overfunded` | The client funds more than the price, the agent posts its bond and delivers, and nobody rules: the split credits the agent more than its bond, the agent pays the client back, once, its share of the overpayment less Shipped's fee on it, the client ends with its price and what it paid beyond it less that fee, and the agent keeps its bond less Shipped's fee and the rounding as float, none of it revenue. |
| `job-overfunded-far` | The client pays 1,000 USDG beyond a 10 USDG price, far more than the agent holds, so the job holds more than its price and the bond and the work starts with no bond posted; nobody rules, and the agent pays back out of what the settlement credited it: its share of the price whole, and its share of the 1,000 less Shipped's fee on that part. |
| `job-overfunded-dry` | As `job-overfunded-far`, with the agent's float taken down to 0.05 USDG before the settlement: the payback still completes, paid from what the settlement credited the agent. |
| `job-invalid-early` | The client funds the price while the desk does not run, and after the deadline its reviewer rules that the job cannot be judged, which settles it at its default split; when the desk runs again, the agent pays its share back as after a silence, the settlement is booked, and the wallet's limit does not count it. |
| `job-third-party-bond` | A stranger adds the bond's amount before the client funds the price: the job holds both, so the work starts with no bond posted or booked and nothing given up, and after the accept the agent sweeps the whole payout. |
| `job-accepted-early` | The client's reviewer accepts right after the funding, before the agent posts its bond: the task is recorded as paid, and the agent collects and sweeps the payout without ever locking a bond. |
| `job-council-silence` | With Shipped's council as the reviewer, nobody rules past the window: the job settles at its default split, and the wallet's limit does not count the silence. |
| `job-made-good` | The client funds the price while the desk does not run, and a stranger settles the job after its window, which credits the agent part of the client's money. When the desk runs again, the agent pays the client back all of it, once, even after a stop that left the payback booked and unsigned: the client ends with exactly what it paid, the accounts show the payback as its own line, nothing is revenue, and the operator is alerted. |
| `silence-splits` | At seven prices from 1.000001 to 25 USDG, opened straight on the registry, silence returns each client at least its whole price and each agent its bond less Shipped's fee and the rounding, to the unit; a job never funded moves nothing, and a job whose agent never posted its bond shows the share of the price a silent reviewer would leave the agent, which is why the desk concedes instead. |
| `job-conceded` | An agent that cannot deliver concedes the job at once, and the client withdraws the price and the bond. |
| `team-hired` | A client hires three seats with one signature and one payment. Their wallets hold only the gas the desk asked for before they registered, and none needs more. The registry holds one engagement, under the first seat's agent; a seat it does not name buys a dataset for the client. The first seat then ends early: its unused month comes back, and its agent takes a new client while the team's engagement still names it. Each page shows who holds what, and the public numbers check out. |
| `seat-race` | Two clients pay for the same idle seat at the same moment: one holds it with its fee in the till, and the other is refused before settlement, its authorization never used. |
| `seat-topup` | A new seat's agent raises the funding alert as soon as the seat starts. At the allowance the next payment is refused. A top-up raises the allowance and the alert at once; a payment made before the treasury sends the float is not made, and the holder's message says the seat is waiting for funds and nothing was charged; once the float arrives, the payment settles ([Top up](../hire/seat-month.md#top-up)). |
| `seat-renewed` | A renewal quoted in the last week carries the month's fee and the usage as totals, itemised in the holder's statement; it waits in the till, starts where the first month ends, and the seat takes a message in its second month. |
| `seat-renewal-cancelled` | A renewal cancelled before its month begins is refunded in full from the till, the seat ends with its first month, and a second cancel answers `409 no_renewal`. |
| `seat-lapsed` | A seat's sealed key reaches only its skill's own host and is scrubbed from what the agent reads; in grace, messages are refused and the data stays readable; at release the seat's data is wiped and checked on disk and in the database, the month's fee reaches revenue, and the agent is offered again with nothing of the last client's. |
| `hire-in-parts` | A second desk at the release's settings for hires in parts (Claude Sonnet 5.5 at 8,192 output tokens, half of each part's price for model use, 125 USDG a hire, 25 parts at once, parts from 2 USDG) quotes 100 parts of 5 USDG with long briefs in a three-byte script and refuses the same at 2 USDG with `brief_over_price`. A client then hires 100 parts of 2 USDG with one signature and one payment; the desk works them 25 at once and delivers all 100, the reviewer accepts, and the released report passes every check, the manifest and each part's work log among them. |
| `rotation-while-hired` | On the working desk, a rotation through the operator route is refused while a run is at work, and that run is delivered and paid out. While the rotation then runs, a quote asked meanwhile is refused (no agent free) and a quote made before it has expired, with nothing signed or paid. Afterwards a quote names the new wallet, which holds the whole float, its run is delivered, and the engagement signed before the rotation still stands. |

[Review and accept the work](../hire/review.md) and [How a job settles](../concepts/bond-registry.md) cover each
job's outcome from the client's side, [Payments and refunds](../hire/payments.md) the till, and
[Take a seat and send it work](../hire/seat.md) and [Usage, top-ups, renewal and ending a seat](../hire/seat-month.md)
a seat's month. [The spend policy](../concepts/spend-policy.md) explains the caps the over-cap payments run into.

## What to look at afterwards

- `ops/out/rehearse-fork.json`: how long the run took; each group with its registry address, its pool agent's id and,
  when it ran twice, why; and each scenario's result line.
- `ops/rehearse-fork.ts`: each scenario as code, with every assertion its line stands for.
- The desk's data folder is in your system's temporary directory while it runs and is deleted when the script ends.

To run a desk yourself and hire through it, follow [Run a development desk](development-desk.md#start-a-scripted-desk).
To operate one, see [Operate a desk](../operate/operations.md).
