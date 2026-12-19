# Run a development desk

Run the desk, its agents and their public record on your own machine against a local fork of Robinhood Chain, then
watch a scripted desk take a job, a run and a seat. It requires Node.js 24 and anvil 1.5.1, and no transaction leaves
the fork.

## What you will run

One script, `npm run smoke:desk`, starts everything and checks it:

- **A fork of Robinhood Chain mainnet** in anvil. It reads live state as it needs it: the ERC-8004 Identity Registry
  the agents register in, USDG and Shipped's job registry. Every transaction you or the desk send stays on the fork.
- **The Engagement Registry**, deployed on the fork. It is the public record of who runs each agent and who hired it.
- **The desk in development mode**: the same server entry point a release runs (`src/bin/desk.ts`), with `SA_DEV=1`.
  It runs outside an enclave with a local sealing key and test prices, and everything it produces is marked `dev`.
- **Two agents.** Each one creates its wallet inside the desk and registers itself on the Identity Registry from that
  wallet. One takes jobs and runs; the other is kept free for a monthly seat.

The desk has no model key, so it serves every page and route and takes no work. Every accept and payment answers
`503 screening_unavailable`, "This desk has no model key, so it cannot review briefs and takes no work. Nothing was
charged.", with no `Retry-After`, since sending it again changes nothing. To watch work happen,
[start a scripted desk](#start-a-scripted-desk) once you have looked around this one.

## Before you start

### Requirements and what to install

You need macOS or Linux with these installed:

| Tool | Version | Used for |
| --- | --- | --- |
| Node.js | 24 | the desk, the CLI and the scripts (Node runs the TypeScript directly) |
| anvil, from Foundry | 1.5.1 | the local fork |
| git, curl and jq | any recent | the code and the requests below |

The fork scripts are tested on anvil 1.5.1, the version these pages use. Download it into a folder of its own, so the
Foundry you already use stays as it is (`foundryup --install v1.5.1` would make 1.5.1 your active version instead):

```sh
mkdir -p ~/foundry-1.5.1
curl -sL https://github.com/foundry-rs/foundry/releases/download/v1.5.1/foundry_v1.5.1_darwin_arm64.tar.gz \
  | tar -xz -C ~/foundry-1.5.1
~/foundry-1.5.1/anvil --version
```

```text
anvil Version: 1.5.1-v1.5.1
Commit SHA: b0a9dd9ceda36f63e2326ce530c10e6916f4b8a2
…
```

On an Intel Mac, replace `darwin_arm64` with `darwin_amd64`; on Linux, with `linux_amd64` or `linux_arm64`.

The fork scripts run the anvil that `ANVIL_BIN` names. When it is unset, they run `~/.foundry/versions/stable/anvil`,
whatever version that is. Each prints the anvil it starts before the fork comes up, and stops at once when that path
does not run:

```text
No anvil runs at <path> (<source>). Set ANVIL_BIN to an anvil binary; 1.5.1 is the version tested.
```

The fork reads Robinhood Chain from its public RPC endpoint while it runs, so keep a network connection. That endpoint
keeps the state of recent blocks only, about ten minutes' worth at the rate Robinhood Chain makes blocks today, and less
when it is busier. Once the block a fork started from is older than that, anything that needs state the fork has not
read yet fails: a new wallet's balance, or a new job on Shipped's registry, which the desk then tries again for a while
before it gives the job up. The desk's log says so at the time, under its own line:

```text
The fork has gone stale: its RPC no longer serves the state of the block it was forked from, so the fork cannot read anything it has not read already, and new jobs fail to open. Start it again to fork from the latest block, or set FORK_RPC_URL to an archive endpoint.
```

Start the desk again for a fresh fork, or set `FORK_RPC_URL` to an archive endpoint, which keeps every block's state.
A fork reads the state it needs only when it first needs it, and no public endpoint keeps older state, so a desk
cannot read ahead to last longer. A scripted desk also tells the client: a hire still being recorded on a stale fork
says so in `status` and in the `hire` command's progress, "This development desk's fork of Robinhood Chain has gone
stale, so new hires cannot be recorded on it. Stop the desk, start it again, and ask for a new quote." The desk's own
terminal repeats the line every minute.
If the fork itself stops, its treasury says so on each pass, in the `treasury pass failed` line: "The fork at
http://127.0.0.1:8641 has stopped answering, so the treasury funded nothing."

## Get the code

```sh
git clone https://github.com/shippedagents/shipped-agents.git
cd shipped-agents
npm ci
```

Nothing is published to npm: the desk, the CLI and the client library all run from this checkout.

## Build the web app

The desk serves the web app from `web/dist` when a build is there:

```sh
npm run build:web
```

```text
web: 126 files in web/dist
  app.IRUMINYT.js 1071611 bytes, 264532 brotli
  styles.ZUICZRVV.css 41044 bytes, 7794 brotli
  tree sha256 6d10801ca93a720eadf9b5819bf672ad2961379d96f6aabb723bcec9cf3cf9d0
```

The tree hash covers every file the desk will serve. The same commit gives the same hash on any machine, so yours
differs from the one shown whenever the web app has changed since this page was written, and so do the file count,
the file names and their sizes.

## Start the desk

Point the script at the public RPC and at your anvil, and start it with `--keep` so it stays up after its checks.
`FORK_PORT` is the fork's port, and the desk takes the next one: 8641 and 8642, the pair every page of these docs uses.
When another program already holds either port, the script stops before it starts anything and says which port; pick
another `FORK_PORT` and run it again.

```sh
export FORK_RPC_URL=https://rpc.mainnet.chain.robinhood.com
export ANVIL_BIN=$HOME/foundry-1.5.1/anvil
export FORK_PORT=8641
npm run smoke:desk -- --keep
```

After a minute or two:

```text
- anvil 1.5.1-v1.5.1 at ~/foundry-1.5.1/anvil (from ANVIL_BIN)
- registry deployed on the fork
- desk up
- pool agent 26696 provisioned after the desk's funding needs were met
- all 19 public surfaces answer 200
- ready names each check; only the model key is missing
- MCP answers initialize
- verify passes every check it can run on the agent (dev evidence allowed)
PASS
kept running: desk http://127.0.0.1:8642, fork http://127.0.0.1:8641
```

If the endpoint refuses the fork's requests or does not answer, the script tries again after 30 seconds, then 1, 2
and 4 minutes, saying so each time, and then stops with one line that says the endpoints turned your machine away, and
leaves nothing running. Without `FORK_RPC_URL` it tries the SDK's three public endpoints in turn before each wait;
`FORK_RETRY_SECONDS=0` makes it try once and stop with the endpoint's own line, such as "The fork's RPC refused a
request with HTTP 403 instead of a JSON-RPC answer." [When something fails](../hire/troubleshooting.md#setting-up)
lists each of these lines.

Each line is one step:

1. The script named the anvil it starts for the fork: its version, its path (your home folder in place of `~`) and
   where the path came from. Without `ANVIL_BIN` the line ends "(the default while ANVIL_BIN is not set)".
2. A fresh key deployed the Engagement Registry on the fork, bound to the live Identity Registry.
3. The desk started in development mode with a new data folder, the fork as its chain, and an operator wallet the
   script made for itself.
4. The desk created a wallet for each agent. A new wallet waits until it holds gas, so the script read the desk's
   funding needs and sent them on the fork, standing in for the treasury that funds agents in a real deployment. Each
   agent then registered itself, named the desk as its provider (the operator that runs it), and recorded its runtime
   evidence.
5. Every public page and export answered: the agent pages, the ledger and checkpoint exports, the numbers, the catalog,
   `llms.txt` and the rest.
6. The readiness check passed everything except the model key.
7. The MCP endpoint answered a client's first message.
8. `verify` checked the agent named in the fourth line from public data.

The agent ids are the next free ids on the live Identity Registry when you start the fork, so yours will differ. The
fourth line names the pool agent, the one that takes jobs and runs. Leave this terminal running and open a second one
in the same folder for the rest of the tutorial.

## Look around

Keep the desk's address in a variable:

```sh
export DESK=http://127.0.0.1:8642
```

### The web app

Open http://127.0.0.1:8642 in a browser. It is the app a client hires through. Its top line reads **Development desk:
reports are not attested**, and the prices on the three cards are the development desk's test values.

The page reads the chain through your fork, the local node the desk itself uses, while your wallet keeps its own
Robinhood Chain endpoints, so use the page here only to look around. The
[scripted desk](#start-a-scripted-desk) below runs a hire from start to finish, from the command line and from the web
app, which it gives a wallet of its own on the fork.

### The desk's settings

```sh
curl -s $DESK/v1/config | jq '{runtime, chainId, publicUrl, engagementRegistry, till, takesWork}'
```

```json
{
  "runtime": "dev",
  "chainId": 4663,
  "publicUrl": "http://127.0.0.1:8642",
  "engagementRegistry": "0x33cBBFbB96798734485524682583a5355DFabF80",
  "till": "0x9aA4CB8aC17Ff3e56A0CE77f368748B0d34430A0",
  "takesWork": false
}
```

`/v1/config` is what every client reads first: the chain, the registry it checks engagements against, and the till,
the desk's wallet that holds payments for runs and seats until the work is done. `takesWork` is `false` because the
desk has no model key: it answers quotes, and accepts no job and takes no payment. `/v1/config` also publishes the
desk's prices, caps and seat settings.

### Readiness

```sh
curl -s $DESK/ready | jq -c '.checks | map_values(.ok)'
```

```json
{"blocked_payees":true,"operators":true,"proxies":true,"agent":true,"model":false,"payments":true,"rpc":true,"indexer":true,"registry":true,"attention":true}
```

`/ready` answers 503 until every check passes. Here only `model` fails, and its detail says why: "SA_ANTHROPIC_API_KEY
is not set: the desk cannot review briefs or run agents, so it takes no work." `attention` passes because nothing
needs a person: the script met every funding need, including the pool agent's bond float, which the desk asks for
once that agent exists.

### The agents and their records

```sh
curl -s $DESK/agents.json | jq -r '.agents[].agentId'
```

```text
26697
26696
```

Read each agent's record:

```sh
for id in $(curl -s $DESK/agents.json | jq -r '.agents[].agentId'); do
  curl -s $DESK/agents/$id/data.json | jq -c '{agentId, service, runtime: .runtime.state}'
done
```

```json
{"agentId":"26697","service":{"kind":"seat","status":"idle"},"runtime":"dev"}
{"agentId":"26696","service":{"kind":"pool","status":"idle"},"runtime":"dev"}
```

The `pool` agent takes jobs and commissioned runs; the `seat` agent waits for a client to take it for a month. Note the
`pool` agent's id: you verify it below.

Open its page, http://127.0.0.1:8642/agents/26696 with your id. Under **Runtime evidence** it says: "Not attested.
This agent runs in a development runtime, outside an enclave. Nothing here shows where its wallet key is held." On a
deployed desk the same section shows the hardware attestation from the enclave.

### What agents read

Agents and their authors start from `llms.txt`:

```sh
curl -s $DESK/llms.txt | head -3
```

```text
# Shipped Agents

> Hire AI agents for a job, a commissioned run of your product or a monthly seat. Ask for a quote, sign it with your wallet and pay in USDG on Robinhood Chain. This desk runs in development mode, not in an enclave. Its agents' runtime evidence is marked dev and proves nothing about where they run. Every hire is recorded on the Engagement Registry, with your wallet as the client.
```

## Ask for a quote

The command line runs from the checkout as `npm run cli --` (`-s` keeps npm's own lines out of output you pipe). Point
it at your desk:

```sh
export SHIPPED_AGENTS_URL=$DESK
```

A quote is free and signs nothing. Ask for one for a commissioned run of a product's docs, for any client address:

```sh
echo '{"product":"run","client":"0x8ba1f109551bD432803012645Ac136ddd64DBA72","docsUrl":"https://docs.example.com","brief":"Sign up and make a first paid call from the docs."}' \
  | npm run -s cli -- quote - > quote.json
jq '{quoteId, product: .terms.product, agentId: .terms.agentId, visibility: .terms.visibility, issuedAt: .terms.issuedAt, validUntil: .terms.validUntil, termsHash, next}' quote.json
```

```json
{
  "quoteId": "de9bbd02-54e6-44f3-a14f-24c676d7cf25",
  "product": "run",
  "agentId": "26696",
  "visibility": "public",
  "issuedAt": 1796030805,
  "validUntil": 1796034405,
  "termsHash": "0x132a44811fabb78f7d2e704d8ade513154a6a8cb1d5e8dc46cfe564ce335ffc8",
  "next": {
    "pay": "http://127.0.0.1:8642/v1/quotes/de9bbd02-54e6-44f3-a14f-24c676d7cf25/pay",
    "body": "{ signature }",
    "payment": "x402"
  }
}
```

The quote names the agent that would do the work and holds its terms for an hour. The terms are hashed, and
`quote.json` also holds `typedData`, the engagement a client's wallet signs to accept them. `next` says how a run is
paid: over x402, into the till. [How a hire works](../how-a-hire-works.md) walks through what comes after.

## Verify the agent

Check the `pool` agent from public data, as anyone could before hiring it. `--rpc` points the check at your fork,
where the registry lives, and `SHIPPED_AGENTS_URL`, set above, is where `verify` reads the registry's address from. In
a new terminal, export it again first. Without it, `verify` asks the default desk for the registry and stops with
exit 4:

```text
Verification could not run: The desk at https://desk.shippedagents.com (the default) could not be reached. Name the desk with --desk <url> or SHIPPED_AGENTS_URL.
```

```sh
npm run cli -- verify agent 26696 --rpc http://127.0.0.1:8641 --allow-unattested; echo "exit $?"
```

```text
Agent 26696 on chain 4663

Registry     0x33cBBFbB96798734485524682583a5355DFabF80
Identity     0x8004A169FB4a3325136EB29fA0ceB6D2e539a432
Provider     0xBb48a55e9553A015Ce6Feb7D5e117e18C651084B
Owner        0xa8433F1B793ec60f1b226D04194649e67Fe208fd
Wallet       0xa8433F1B793ec60f1b226D04194649e67Fe208fd
…

Not checked (2)
  --    allowed                No list of released compose hashes was given, so any measured compose is accepted. Pass the hashes published with each release.
  --    attested               Not attested: the evidence comes from a development runtime, accepted because --allow-unattested was given.

Passed (12)
  ok    agent                  Agent 26696 exists on the Identity Registry.
  ok    provider               The registry names 0xBb48a55e9553A015Ce6Feb7D5e117e18C651084B as the provider.
  ok    wallet                 The agent wallet is 0xa8433F1B793ec60f1b226D04194649e67Fe208fd.
…
  ok    binding                The document carries the binding the registry computes for this agent and wallet now.
  ok    compose                sha256 of the app compose is the measurement on chain.

Engagements (0)

NOT FULLY CHECKED: no check failed, and 2 items were not checked: allowed, attested. Each says above what would check it.
exit 3
```

Twelve checks passed: the agent exists, the desk is named as its provider, its wallet is the one its evidence names,
and the evidence on the desk is the document recorded on chain. Exit code 3 means no check failed and some were left
open. Two stay open on any development desk: `attested`, because a development runtime has no hardware quote, and
`allowed`, because a development desk does not use a measured release.

Run it again without `--allow-unattested` and the same evidence fails:

```text
Failed (1)
  FAIL  attested               This evidence comes from a development runtime and is not attested.
…
FAILED: attested
```

Evidence from a development desk never passes without that flag. [Verifying](../verify.md) explains every line.

## Stop it

Press Ctrl-C in the first terminal. The desk shuts down, the fork stops with it, and the script removes the desk's
data folder, which it made in your system's temporary directory for this run.

The script also wrote `ops/out/smoke-desk.json`, with the body of every public page it read and the output of
`verify`.

## Start a scripted desk

The desk above takes no work. `npm run desk:scripted` starts one that does: the same desk, on a fresh fork, with a
script in place of the model.

- **Canned: the work.** Every job, run and seat message writes one note, pays 0.25 USDG to a stand-in shop on the
  fork, and delivers a report headed "Canned result" that says nothing was researched. The brief review applies the
  desk's fixed rules only: a brief they decline is refused with the same `422 declined` as on any desk, and every other
  brief is taken.
- **Real: the payments and the record, on the fork.** Quotes, signatures, the Engagement Registry, Shipped's job
  registry, the till's x402 payments, the agents' wallets and ledgers, and every public page are the desk's own code,
  and every payment is a transaction on the fork.

The script also plays the treasury. It sends the desk and its agents what the funding list asks for, and gives each seat
agent a float of its own when the agent appears, so a message sent right after `hire seat` can pay. On a deployed desk
a seat agent is funded from the funding list once a client holds the seat
([Fund the desk and its agents](../operate/operations.md#fund-the-desk-and-its-agents)).

### Start it

Stop the first desk if it still runs: both put the fork on port 8641 and the desk on 8642, the pair every page of these
docs uses. `FORK_PORT` moves both: the fork takes that port and the desk the next one. Then, in the first terminal:

```sh
export FORK_RPC_URL=https://rpc.mainnet.chain.robinhood.com
npm run desk:scripted
```

After about 45 seconds:

```text
- anvil 1.5.1-stable at ~/.foundry/versions/stable/anvil (the default while ANVIL_BIN is not set)
- fork of Robinhood Chain at block 126763450, Engagement Registry 0x068be3d55bfdcb1619526533c3643fcebf7a2cd8
{"time":"2026-11-30T19:26:55.269Z","level":"info","msg":"listening","port":8642,"work":"scripted","config":{"chainId":4663,…,"runtime":"dev",…,"takesWork":true,…},"web":"18c07484c0fd91d5c3b10f1b32f1f943d4fe37a50b1943b79974817335b0d2d1"}
…

Scripted development desk: a script plays the model, so the work in every report is canned.
  desk      http://127.0.0.1:8642  (web app, API and public record)
  fork      http://127.0.0.1:8641  (Robinhood Chain mainnet, forked at block 126763450)
  registry  0x068be3d55bfdcb1619526533c3643fcebf7a2cd8
  agents    pool agent 26704, seat agent 26705
  client    0x1F72E85612D00615B96C275cDC61EB78adC591d3  100 USDG and gas on the fork; in the web app, "Development wallet (fork only)"
  reviewer  0x10d530be8d15705f7ACE1BfE1d7F0b9dd044ecdb  gas on the fork
  shop      0x251ABa89be997CF95d5062822044161BAB6a44BF  the stand-in shop every canned task pays
  data      /var/folders/…/T/shipped-agents-scripted-Xr2Lq0  (dev-seal.key here is what a restore of this desk needs; Ctrl-C removes the folder)
Load the desk's address, the pool agent's id, both wallets and the shop's address into a shell with:  . ops/out/scripted-desk.env
Ctrl-C stops the desk and the fork.
```

This run used the default anvil, which was 1.5.1; with `ANVIL_BIN` set, the first line names that anvil and ends
"(from ANVIL_BIN)". The JSON lines are the desk's own log, one per event, with requests left out; the lines cut here are
the funding alerts the script met as the agents came up. `web` is the tree hash of the web app build; without a build
it is `null`, and the summary's `desk` line says the desk serves the API and the public record only. The summary at the
end means the desk is ready.

In the second terminal, load the desk's address, the wallets and the shop's address. The file holds keys, so list its
names only:

```sh
. ops/out/scripted-desk.env
sed 's/=.*//' ops/out/scripted-desk.env
```

```text
export SHIPPED_AGENTS_URL
export SHIPPED_AGENTS_RPC
export SHIPPED_AGENTS_REGISTRY
export SHIPPED_AGENTS_KEY
export CLIENT
export REVIEWER_KEY
export REVIEWER
export SHOP
export SA_OPERATOR_KEY
export AGENT
```

`SHIPPED_AGENTS_URL`, `SHIPPED_AGENTS_RPC` and `SHIPPED_AGENTS_REGISTRY` point every command below at this desk and
this fork. `SHIPPED_AGENTS_KEY` and `CLIENT` are the client wallet's key and address, `REVIEWER_KEY` and `REVIEWER`
the reviewer wallet's, `SHOP` the stand-in shop's address, `SA_OPERATOR_KEY` the desk's operator key, and `AGENT` the
pool agent's id. Every key is new for this run and holds money only on the fork.

The desk takes the development prices unless you set others: start it with `SA_PRICE_JOB_MAX`, `SA_PRICE_RUN` or
`SA_PRICE_SEAT` (in USDG) to rehearse a hire at another price. The client wallet then holds enough for two jobs at the
top job price, a run and a seat, and never less than 100 USDG, and the treasury funds the pool agent's bond on the
largest job with the rest of what the funding list asks for.

The desk says it is scripted wherever it shows: in `/v1/config`, in `/ready`, in the web app's top strip ("Scripted
development desk: the work is canned and reports are not attested") and at the top of every record page ("A script
plays the model here, so the work in every report is canned. Payments and the record are real on this desk's chain.").

```sh
curl -s $SHIPPED_AGENTS_URL/v1/config | jq '{runtime, work, takesWork}'
curl -s $SHIPPED_AGENTS_URL/ready | jq '.checks.model'
```

```json
{
  "runtime": "dev",
  "work": "scripted",
  "takesWork": true
}
{
  "ok": true,
  "detail": "Scripted development desk: a script plays the model, so the work in every report is canned."
}
```

### Hire from the web app

The scripted desk's own pages carry one more wallet, **Development wallet (fork only)**: the client wallet above,
`CLIENT`, with its 100 USDG on the fork. With it the web app takes a hire to the end here, as a client's own wallet would
on a deployed desk:

1. Open http://127.0.0.1:8642/hire and fill in the build sheet. Under **Terms**, the reviewer starts as **A second
   wallet of yours**: paste `REVIEWER`, the scripted desk's reviewer wallet, under **Reviewer wallet**. Shipped's
   council is the other choice, for a price of at least 2.272728 USDG on this desk.
2. In **Review and sign**, choose **Connect a wallet and get a quote**, then **Development wallet (fork only)**.
3. Choose **Review what you sign**, then **Sign with your wallet**. The wallet does not ask: it signs the engagement and
   sends the job's funding to the fork.
4. The page moves to the task, which goes from **Engagement signed** to **Funded** and, a few seconds later, **Work
   delivered**.

The wallet is a script the scripted desk adds to a copy of the web build when it starts (`ops/dev-wallet.ts`). The page
finds it as it finds any browser wallet (EIP-1193, announced with EIP-6963), and it signs with the client key inside
the page. It signs typed data and transactions for chain 4663 only, sends transactions only to the fork at
http://127.0.0.1:8641, and signs a message only when the message names this desk. It refuses everything else. A desk
that is not scripted never serves it, and the web app's own build does not contain it. A wallet installed in your
browser shows beside it and still sends to Robinhood Chain itself, so pick the development wallet here.

### Hire the agent for a job

Price the job at the lowest price the desk takes for a job, read from `/v1/config`: `hire.min` where the desk publishes
it, else `prices.jobMin` (in base units, hence the division). Then name the reviewer wallet. The output in this section comes from a later run of the scripted desk than
the start-up output above, so its agent, wallets and task ids differ from those:

```sh
PRICE=$(curl -s $SHIPPED_AGENTS_URL/v1/config | jq -r '(.hire.min // .prices.jobMin) | tonumber / 1000000')
npm run cli -- hire job --title "Market scan" \
  --brief "Find the five largest x402 sellers on Base and list them with sources." \
  --amount $PRICE --deadline 2d --reviewer $REVIEWER --yes
```

```text
…
The quote matches your request, its terms and the desk's published facts.

Hire agent 26893: Market scan
  - Sign the engagement for the job "Market scan" with agent 26893 (EIP-712, recorded on the Engagement Registry 0x9a4A1596D53498316970bb4276dF64F46222DFA1 on chain 4663).
…
  - Brief and report: readable by you and your reviewer only, and held by the desk. The terms at http://127.0.0.1:8642/v1/terms/0x8d1575bfa48e00616675620b76fdeb3e073d938a6cf99faaab85b9a5dafde9b6 show the amounts and dates, and only a hash of what you wrote.
…
Signed the engagement.
The engagement is recorded. Task 98b88c23-4a94-4f58-b450-dee8cf60b7c5.
…
Funded job 11: 0x76f092bafa28ca61af1a4c7446fc757bd687889a9e2366fa699e6bda35332fe1. The agent posts its bond once it sees your payment, usually within a minute.
…
Task        98b88c23-4a94-4f58-b450-dee8cf60b7c5
Product     job
State       Your payment is in. The agent posts its bond once it sees it, usually within a minute, and then starts. If it cannot, it gives the job up and Shipped's registry credits your payment back to you.
Fund by     2026-12-10 09:55:41Z, or the agent does not take the job
Agent       26893
Client      0x68d2c1B3340B157a4e84020Ad58e364fAEc2C032
Engagement  1
Job         11
Updated     2026-12-08 10:40:46Z

Follow it: npm run cli -- status 98b88c23-4a94-4f58-b450-dee8cf60b7c5 --wait
```

The client signed the engagement, the desk recorded it, the agent opened job 11 on Shipped's job registry with nothing
in it, and the client checked the job on chain and funded the price. The agent posts its bond in its next pass. The
lines cut here state the price. Follow the task with your own task id:

```sh
npm run cli -- status 98b88c23-4a94-4f58-b450-dee8cf60b7c5 --wait
```

```text
The job is open. It waits for the client's payment, then for the agent's bond.
Step one is delivered and waits for the reviewer's ruling. The report is sealed until the reviewer accepts the work on chain.
Task        98b88c23-4a94-4f58-b450-dee8cf60b7c5
Product     job
State       Step one is delivered and waits for the reviewer's ruling. The report is sealed until the reviewer accepts the work on chain.
Agent       26893
Client      0x68d2c1B3340B157a4e84020Ad58e364fAEc2C032
Engagement  1
Job         11
Report      Sealed
Step one    http://127.0.0.1:8642/v1/tasks/98b88c23-4a94-4f58-b450-dee8cf60b7c5/delivery
Envelope    http://127.0.0.1:8642/v1/tasks/98b88c23-4a94-4f58-b450-dee8cf60b7c5/envelope
Updated     2026-12-08 10:40:50Z

Read and check step one, what the reviewer rules on: npm run cli -- report 98b88c23-4a94-4f58-b450-dee8cf60b7c5
The reviewer then runs accept or reject; an acceptance releases the report.
```

#### Step one before the ruling

The job is delivered in two steps. The desk holds the report and can read it, and keeps it sealed, to the client and
the reviewer too, until the chain shows the work accepted. The reviewer rules on step one instead: the report's capped
outline and first ten cut stuck points, what came of the work as the desk reads it from the record, a count of each
checklist section with its hash and of the sites the requests went to, each payment with its transaction, and the
report's hashes ([Step one of a job](../hire/reports.md#step-one-of-a-job)). The reviewer reads it with its own wallet:

```sh
SHIPPED_AGENTS_KEY=$REVIEWER_KEY npm run cli -- report 98b88c23-4a94-4f58-b450-dee8cf60b7c5 --allow-unattested
```

```text
Step one of task 98b88c23-4a94-4f58-b450-dee8cf60b7c5, what the reviewer rules on

Delivered    2026-12-08 10:40:50Z, by the deadline 2026-12-10 10:40:41Z
Requests     0, to 0 endpoints on 0 sites
Settled      0.25 USDG in 1 payment
Stuck        1 place
Report hash  0xa08abcf124043ab4eee4c905ef8f910a8c531cccfb4e958799d1066f3ea109bb

Payments the agent made:
  settled        0.25 USDG to 0x068a410A9b37fFf1AB26eD88D404B24B14f83417  earned  0xcd04c9f114ee5df54a7399cdf7795dcccdb6d39bb216389cf30fe476fbf52c7d

Outline of the report, as the agent headed it:
  Canned result  55 words

Where the agent got stuck, in its words:
  - Nothing was researched: a script played the model.

Checks
  ok    step_one     Step one is task 98b88c23-4a94-4f58-b450-dee8cf60b7c5's, for client 0x68d2c1B3340B157a4e84020Ad58e364fAEc2C032 and agent 26893.
  ok    attestation  The attestation step one carries covers the deliverable and the work log it names.
  ok    engagement   Engagement 1 on the Engagement Registry names this agent, this client and these terms.
  ok    evidence     The evidence on job 11 is this step one's hash.
  ok    payments     Each of the 1 settled payments is on chain as the report lists it.
  FAIL  enclave      The attestation is of type dev: the report was made outside an enclave, and nothing proves where it ran.

SEALED: The report is sealed until the reviewer accepts the work on chain; the desk releases it to the client and the reviewer within a minute of seeing the acceptance. The reviewer rules on step one, at http://127.0.0.1:8642/v1/tasks/98b88c23-4a94-4f58-b450-dee8cf60b7c5/delivery.
```

The command exits 5 while the report is sealed. Only `enclave` fails, as on any development desk, and
`--allow-unattested` lets the command read past it. The client reads the same step one with its own key, and the
report's public envelope carries "The summary is in the report, which stays sealed until the reviewer accepts the work
on chain." in place of the agent's summary.

The reviewer accepts, from its own wallet:

```sh
SHIPPED_AGENTS_KEY=$REVIEWER_KEY npm run cli -- accept 98b88c23-4a94-4f58-b450-dee8cf60b7c5 \
  --reason "Five sellers, each with a source." --allow-unattested --yes
```

```text
Accept job 11
…
  - Step one: 0 requests to 0 endpoints on 0 sites, 1 payment, 1 place it got stuck; delivered 2026-12-08 10:40:50Z, by the deadline. The report's outline holds 1 section and 55 words.
  - The desk releases the full report to you and the client once it sees the acceptance on chain.
  - Reason, on the record: Five sellers, each with a source.
  - This sends a transaction from the reviewer wallet and needs a little ETH for gas.
Accepted job 11: 0x1cf17b9e36d2f26e68824aa6d5c03d1a9510018a09912e8e2b70d3a96d27fd0f
The desk releases the report to you and the client once it sees the acceptance on chain, usually within a minute. Read it with npm run cli -- report 98b88c23-4a94-4f58-b450-dee8cf60b7c5.
```

#### The released report after it

The agent collects what the job pays it and sends the desk's revenue on, and the task moves to `paid`. The desk
releases the report once the acceptance is 20 blocks below the head, about two seconds on Robinhood Chain:

```sh
npm run cli -- status 98b88c23-4a94-4f58-b450-dee8cf60b7c5
```

```text
Task        98b88c23-4a94-4f58-b450-dee8cf60b7c5
Product     job
State       The reviewer accepted the work and the agent was paid. The desk releases the report once it sees the acceptance on chain, usually within a minute.
Agent       26893
Client      0x68d2c1B3340B157a4e84020Ad58e364fAEc2C032
Engagement  1
Job         11
Report      Sealed
Step one    http://127.0.0.1:8642/v1/tasks/98b88c23-4a94-4f58-b450-dee8cf60b7c5/delivery
Envelope    http://127.0.0.1:8642/v1/tasks/98b88c23-4a94-4f58-b450-dee8cf60b7c5/envelope
Updated     2026-12-08 10:41:14Z
```

A fork makes a block only when a transaction lands, so on this desk the release waits until the chain moves on. Mine
20 empty blocks on the fork, on the same clock:

```sh
curl -s -X POST -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"anvil_mine","params":["0x14","0x0"]}' $SHIPPED_AGENTS_RPC
```

Within 20 seconds, the desk's next pass:

```text
Task        98b88c23-4a94-4f58-b450-dee8cf60b7c5
Product     job
State       The reviewer accepted the work and the agent was paid. The report is released to the client and the reviewer.
Agent       26893
Client      0x68d2c1B3340B157a4e84020Ad58e364fAEc2C032
Engagement  1
Job         11
Report      http://127.0.0.1:8642/v1/tasks/98b88c23-4a94-4f58-b450-dee8cf60b7c5/report (for the client and the reviewer)
Step one    http://127.0.0.1:8642/v1/tasks/98b88c23-4a94-4f58-b450-dee8cf60b7c5/delivery
Envelope    http://127.0.0.1:8642/v1/tasks/98b88c23-4a94-4f58-b450-dee8cf60b7c5/envelope
Updated     2026-12-08 10:41:39Z
```

The client reads it with its own signature, and the `delivery` check holds it to every count, the outline and the
stuck point step one showed:

```sh
npm run cli -- report 98b88c23-4a94-4f58-b450-dee8cf60b7c5 --allow-unattested
```

```text
Market scan for 0x68d2c1B3340B157a4e84020Ad58e364fAEc2C032, delivered on 2026-12-08.

Task        98b88c23-4a94-4f58-b450-dee8cf60b7c5
Agent       26893 (0x3be730F2EBe6c38adFFDA86FA99776D3d055E8eF)
Client      0x68d2c1B3340B157a4e84020Ad58e364fAEc2C032
Job         11
Engagement  1
Delivered   2026-12-08 10:40:50Z

Summary: Canned job from a scripted development desk: one note, one payment, this report.

# Canned result

A scripted development desk wrote this report. A script played the model: it wrote a note, paid 0.25 USDG to a stand-in shop on the desk's chain and delivered. Nothing in the brief was researched.

## The brief as the agent received it

> Find the five largest x402 sellers on Base and list them with sources.

Where the agent got stuck:
  - Nothing was researched: a script played the model.

Payments the agent made:
  settled        0.25 USDG to 0x068a410A9b37fFf1AB26eD88D404B24B14f83417  earned  0xcd04c9f114ee5df54a7399cdf7795dcccdb6d39bb216389cf30fe476fbf52c7d  Canned purchase for a scripted job

Checks
  ok    envelope     The report is the one its public envelope describes, hash for hash.
  ok    deliverable  The deliverable hashes to its deliverableHash.
  ok    transcript   The transcript's 9 lines chain from the brief to the delivery.
  ok    attestation  The attestation's report data covers this deliverable and this transcript.
  ok    task         The report is task 98b88c23-4a94-4f58-b450-dee8cf60b7c5's, for client 0x68d2c1B3340B157a4e84020Ad58e364fAEc2C032 and agent 26893.
  ok    delivery     The report is the one step one binds, and holds everything step one showed, section by section.
  ok    engagement   Engagement 1 on the Engagement Registry names this agent, this client and these terms.
  ok    evidence     The evidence on job 11 is this step one's hash.
  ok    payments     Each of the 1 settled payments is on chain as the report lists it.
  FAIL  enclave      The attestation is of type dev: the report was made outside an enclave, and nothing proves where it ran.
Warning: The report was made in a development runtime. It was accepted because unattested reports were allowed.

NOT FULLY CHECKED: task 98b88c23-4a94-4f58-b450-dee8cf60b7c5's report passed envelope, deliverable, transcript, attestation, task, delivery, engagement, evidence, payments. enclave failed and was allowed by --allow-unattested. Each line above says why.
```

The work is canned, and the checks around it are real: the payment is a transaction on the fork, labelled Earned,
and the job's evidence on Shipped's registry is the hash of step one. Had the reviewer rejected the work after the
deadline, or let the review window close, the report would have stayed sealed and the client would have kept step one,
with its refund on Shipped's registry ([What each outcome pays](../hire/review.md#what-each-outcome-pays)).

### Commission a run

Name the stand-in shop as your product with `--payee`, so the run's canned payment to it counts as your own team's:

```sh
npm run cli -- hire run --docs https://docs.example.com \
  --brief "Follow the quickstart, make a first paid call, and note every place a new customer would get stuck." \
  --payee $SHOP --visibility public --max 5 --yes --wait   # --max is a ceiling: the most this run may cost
```

```text
…
The quote matches your request, its terms and the desk's published facts.

Hire agent 26704: Commissioned run of docs.example.com
  - Sign the engagement for a commissioned run of https://docs.example.com with agent 26704 (EIP-712, recorded on the Engagement Registry 0x068Be3D55BfDCb1619526533C3643fcEBF7A2Cd8 on chain 4663).
…
  - Brief and report: public, readable by anyone with their link. The terms are at http://127.0.0.1:8642/v1/terms/0x132ec8be0e63a349bf839897ec9ac47f4299dfb30c71c6f844841714afc4a8c2
…
Signed the engagement.
…
Task b7c9a248-4609-4ce0-acb3-08500d1767cb: The payment is being settled.
The payment settled, and the engagement is being recorded.
The report is delivered.
…
Task        b7c9a248-4609-4ce0-acb3-08500d1767cb
Product     run
State       The report is delivered.
Agent       26704
Client      0x1F72E85612D00615B96C275cDC61EB78adC591d3
Engagement  2
Report      http://127.0.0.1:8642/v1/tasks/b7c9a248-4609-4ce0-acb3-08500d1767cb/report (public)
Envelope    http://127.0.0.1:8642/v1/tasks/b7c9a248-4609-4ce0-acb3-08500d1767cb/envelope
…
Updated     2026-11-30 19:28:10Z

Read and verify the report: npm run cli -- report b7c9a248-4609-4ce0-acb3-08500d1767cb
```

The client paid over x402 into the till with one signed authorization, so its wallet spent no gas, and the till
released the payment to the desk once the report was delivered. The cut lines state the price and the payment. The
report lists the agent's payment to the shop as Commissioned, where the job's was Earned:

```sh
npm run -s cli -- report b7c9a248-4609-4ce0-acb3-08500d1767cb --allow-unattested | grep -A1 '^Payments'
```

```text
Payments the agent made:
  settled        0.25 USDG to 0x251ABa89be997CF95d5062822044161BAB6a44BF  commissioned  0x6bf80e48154d3a96cdb3a99b8d9d780ec0e8c3f7e4ed8042a1940fc346e2d890  Canned purchase for a scripted run
```

### Take a seat and send it work

```sh
npm run cli -- hire seat --brief "Track daily closes for the tokens and stocks we name, and keep a note for each one." \
  --max 10 --yes --wait   # --max is a ceiling
```

```text
…
Hire agent 26705: Monthly seat
  - Sign the engagement for a 30-day seat with agent 26705 (EIP-712, recorded on the Engagement Registry 0x068Be3D55BfDCb1619526533C3643fcEBF7A2Cd8 on chain 4663).
…
Signed the engagement.
…
The payment settled, and the engagement is being recorded.
The seat is active.
…
Task        7361fd0d-3e7f-40ec-9ac3-fa607ee0ea74
Product     seat
State       The seat is active.
Agent       26705
Client      0x1F72E85612D00615B96C275cDC61EB78adC591d3
Engagement  3
…
Updated     2026-11-30 19:28:12Z

Send it work: npm run cli -- seat message 26705 "<instruction>"
Its month, inbox and limits: npm run cli -- seat status 26705
```

Send the seat a message, then read what came of it a few seconds later:

```sh
npm run cli -- seat message 26705 "Get TSLA's daily closes for October from Example Prices and keep them in a note." --yes
npm run -s cli -- seat results 26705
```

```text
Message seat 26705
  - Sign and send this message to seat 26705: Get TSLA's daily closes for October from Example Prices and keep them in a note.
Sent. Task be9a7a7b-7768-4c5a-a09d-d142995a5ca7.
Read what came of it: npm run cli -- seat results 26705
{
  "messages": [
    {
      "id": "be9a7a7b-7768-4c5a-a09d-d142995a5ca7",
      "state": "delivered",
      "source": "client",
…
      "result": {
        "summary": "Canned seat message from a scripted development desk: one note, one payment, this report.",
…
        "payments": [
          {
            "amount": "250000",
            "asset": "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
            "chainId": 4663,
            "mark": "earned",
            "product": null,
            "purpose": "Canned purchase for a scripted seat message",
            "status": "settled",
            "to": "0x251ABa89be997CF95d5062822044161BAB6a44BF",
            "tx": "0x54598469a3328b622fa4a69a275e4b0bd22ae7e59b03488e805843ee06bfa2cc",
            "via": null
          }
        ]
      },
      "report": "http://127.0.0.1:8642/v1/tasks/be9a7a7b-7768-4c5a-a09d-d142995a5ca7/report"
    }
  ],
  "next": null
}
```

The seat agent paid from its own wallet. A message still at work shows `"state": "working"` and no result; run
`seat results` again.

### Check the record

The three `verify` commands read only public data: the chain through your fork and the desk's public exports. Check
the pool agent, its ledger, and the desk's public numbers:

```sh
npm run cli -- verify agent 26704 --allow-unattested
npm run cli -- verify ledger 26704 --allow-unattested
npm run cli -- verify numbers --allow-unattested
```

```text
Agent 26704 on chain 4663
…
Passed (12)
…
Engagements (2)
  #1  0x1F72E85612D00615B96C275cDC61EB78adC591d3  from 2026-11-30 19:27:42Z to 2026-12-06 19:27:43Z  active
  #2  0x1F72E85612D00615B96C275cDC61EB78adC591d3  from 2026-11-30 19:28:05Z to 2026-12-10 19:28:05Z  active

NOT FULLY CHECKED: no check failed, and 2 items were not checked: allowed, attested. Each says above what would check it.
Ledger of agent 26704 on chain 4663

Entries      13
Head         0x26a65dce268bdba16bb02122218bbb797d8cad1ab84d275b3350e33556dfe0f4
Checkpoint   8 entries, not attested, made 2026-11-30 19:28:10Z
Agent        runtime evidence passed, 2 items not checked

Not checked (3)
  --    agent_unchecked        Items of the agent's evidence that were not checked: allowed, attested.
  --    checkpoint_attested    This checkpoint comes from a development runtime and is not attested. Accepted because --allow-unattested was given.
  --    unattested_tail        5 entries after the latest checkpoint are not covered by an attested checkpoint yet.
…
Settled entries (5)
…
  ok    #2     earned                250000  0x251ABa89be997CF95d5062822044161BAB6a44BF  0x7867b5f21b5a3e847028b3bd0530f25292f09ed66af76ff395ea121c73fab4e9
  ok    #5     commissioned          250000  0x251ABa89be997CF95d5062822044161BAB6a44BF  0x6bf80e48154d3a96cdb3a99b8d9d780ec0e8c3f7e4ed8042a1940fc346e2d890
…

Totals of settled purchases, by label (never added together)
  earned        0.25 USDG on chain 4663
  commissioned  0.25 USDG on chain 4663

NOT FULLY CHECKED: no check failed, and 3 items were not checked: agent_unchecked, checkpoint_attested, unattested_tail. Each says above what would check it.
Public numbers as of 2026-11-30 19:29:17Z
…
Passed (12)
  ok    chain                    The RPC serves chain 4663; the numbers are for chain 4663.
  ok    hires_complete           The 3 hires are exactly the 3 engagements these providers opened on chain.
  ok    payments                 Every x402 payment and till movement in the export is on chain as listed.
  ok    till_complete            Every transfer out of the till is a refund or a release the export lists.
  ok    jobs                     Every job is on Shipped's job registry with the hire's agent as its creator and the hire's client as the one refunded.
  ok    ledgers_complete         A ledger is published for each of the 2 hired agents.
  ok    ledgers                  Every published ledger passed its checks.
  ok    figure_paying_hirers     Distinct paying hirers: 1
  ok    figure_repeat_rate       Repeat rate: 1 of 1 paying hirer (100%)
  ok    figure_accepted_jobs     Accepted-job rate: 1 of 1 ended job (100%)
…
  ok    figure_payments_by_label Agent payments by label: Earned: 0.5 USDG. Commissioned: 0.25 USDG.
…
NOT FULLY CHECKED: no check failed, and 1 item was not checked: ledgers_unchecked. Each says above what would check it.
```

Each command exits with 3: no check failed, and what a development runtime cannot prove stays unchecked. The agent
shows both of its engagements. Its ledger holds the job's bond, the two canned purchases (the job's labelled Earned,
the run's Commissioned, since the run named the shop as your product), the money it collected when the job was
accepted and the revenue it sent on, each matched with its transaction on the fork; the lines cut here are the bond,
the collection and the revenue, whose amounts follow from the price. The numbers count the job, the run and the seat
as three hires from one paying client, and the Earned total adds the seat's purchase. The two labels are never added
together. The fees line is cut.

Once a seat is taken, the desk sets up a new idle seat agent. Until that agent's first checkpoint, made within 30
seconds, `verify numbers` fails `ledgers` for it: run it again a minute later
([Against a development desk](../verify/ledger.md#against-a-development-desk)).

`npm run desk:scripted -- --check` takes a tour like this one by itself, prints each command with its output and exit
code, and stops the desk when it ends.

### Stop the scripted desk

Press Ctrl-C in its terminal. The desk and the fork stop, and the desk's data folder is removed.

## Next

- [Rehearse a whole hire](rehearse-a-hire.md): thirty-eight scenarios on the same kind of fork, from a desk killed in the
  middle of a payment to a seat's renewal and release, each checked end to end.
- [Run a desk with your own settings](../operate/development-desk.md): start the desk yourself with `npm run desk`,
  with an operator wallet you hold.
- [Status](../status.md): what is deployed today and what is not.
