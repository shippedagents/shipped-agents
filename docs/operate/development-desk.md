# Run a desk with your own settings

Start the desk yourself with `npm run desk` on a local fork of Robinhood Chain, with your own settings and an operator
wallet you hold.

[Run a development desk](../tutorials/development-desk.md) starts the same desk from a script that picks every setting
for you. Use this page when you want to hold the operator key, change a setting, or keep a desk running between
sessions. Every setting is in [Configuration](../reference/configuration.md).

## Before you start

You need the setup from [Run a development desk](../tutorials/development-desk.md#before-you-start): Node 24, anvil
1.5.1 in `~/foundry-1.5.1`, and a checkout with `npm ci` and `npm run build:web` done. You also need Foundry's `forge`
1.8.1, the version CI builds the contract with, to build the Engagement Registry, and `cast`, which makes wallets and
talks to the fork. `foundryup --install v1.8.1` installs both and makes 1.8.1 your active Foundry, while the anvil the
fork needs stays in its own folder. `forge build` prints lint notes about the contract's style, which change nothing in
the build.

The commands below run from the checkout, where `npm run cli --` runs the command line and `-s` keeps npm's own lines
out of output you pipe.

## Start a fork

In a terminal of its own:

```sh
~/foundry-1.5.1/anvil --fork-url https://rpc.mainnet.chain.robinhood.com \
  --port 8641 --chain-id 4663 --block-time 2 --silent
```

`--block-time 2` mines a block every two seconds. The desk's indexer reads the registry 20 blocks behind the head, and
without the flag a fork mines only when a transaction arrives.

The fork takes port 8641 and the desk 8642, the pair every page of these docs uses. The scripts move both with
`FORK_PORT`; here you start each one yourself, so to use other ports, change both numbers in every command below.

## Deploy the Engagement Registry

Make a throwaway deployer wallet with `cast wallet new`, give it ETH on the fork, build the contract and deploy it:

```sh
cast wallet new
cast rpc anvil_setBalance <deployer address> 0xde0b6b3a7640000 --rpc-url http://127.0.0.1:8641
(cd contracts && forge build)
DEPLOY_RPC_URL=http://127.0.0.1:8641 DEPLOYER_KEY=0x... node ops/deploy-registry.ts
```

```json
{
  "chainId": 4663,
  "address": "0x1447d9aba03a3a5c6d14a80108d8600705a9964d",
  "identityRegistry": "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
  "deployer": "0xD9aeAE1aa0C46DdFd0119BA23d4b3Df7F8E3e598",
  "tx": "0xb8e164d209fe8f6d43ae386f91c8591a74288b620da7d3a7b2935d46b0526d2d",
  "block": "126538987",
  "codeHash": "0x1aa950e2a8b8b2399d52a43367bf8472e439de2e99edcc68623ad5fb43918748",
  "compiler": "0.8.28+commit.7893614a",
  "evmVersion": "prague",
  "local": true
}
```

The script refuses to deploy bytecode that differs from the build in `contracts/out`, and checks the code on chain
afterwards. It writes the record to `contracts/deployments/local-4663.json`, which git ignores. The address and the
block are the desk's `SA_ENGAGEMENT_REGISTRY` and `SA_REGISTRY_FROM_BLOCK`. [The Engagement
Registry](../../contracts/README.md) describes the contract and a mainnet deploy.

## Choose an operator wallet and a revenue wallet

Run `cast wallet new` twice more. The first wallet is your operator: the desk lets it sign requests to `/v1/ops` and
`/metrics`. The second is the revenue wallet, where released payments go; the desk only needs its address, and x402
payments stay off without one.

## Start the desk

Set the desk's environment and start it:

```sh
export SA_DEV=1
export SA_PORT=8642
export SA_PUBLIC_URL=http://127.0.0.1:8642
export SA_RPC_URL=http://127.0.0.1:8641
export SA_ENGAGEMENT_REGISTRY=$(jq -r .address contracts/deployments/local-4663.json)
export SA_REGISTRY_FROM_BLOCK=$(jq -r .block contracts/deployments/local-4663.json)
export SA_REVENUE_WALLET=<revenue address>
export SA_OPERATORS=<operator address>
export SA_PAY_CHAINS=
npm run desk
```

The desk logs one JSON line per event to stdout. The first is `listening`, with the public settings and the tree hash
of the web app it serves (trimmed here):

```json
{"time":"2026-11-30T13:06:01.408Z","level":"info","msg":"listening","service":"shipped-agents","port":8642,"config":{"chainId":4663,"publicUrl":"http://[redacted]","runtime":"dev","engagementRegistry":"0x1447d9aBa03a3A5c6D14A80108d8600705A9964d",…},"web":"ca47e31ab131e3c63a4eeecb371d06a37a6ea22bb8dadc5a27e685728eba045a"}
```

Every URL in a log line is cut to its scheme, because RPC URLs can carry keys.

The desk keeps its data in `./data` in the checkout, which git ignores. In development mode it listens on 127.0.0.1
only, at `SA_PORT`; to reach it from another machine, or from outside a container through a published port, set
`SA_HOST=0.0.0.0`.

## Fund the agents

When it starts, the desk creates its own wallet and the till's; on its first pass it creates a wallet for each agent it
keeps. An agent's wallet waits until it holds gas, then registers the agent. In a deployment, the treasury's Safe sends
what is needed, from the batch file `ops funding --batch` writes ([Fund from the Safe](operations.md#fund-from-the-safe));
on a fork you send it yourself. In a second terminal, with the operator's key:

```sh
export SA_OPERATOR_KEY=0x...
export SHIPPED_AGENTS_URL=http://127.0.0.1:8642
npm run cli -- ops funding
```

```json
{
  "needs": [
    {
      "address": "0x19Abddfbf64A83dE3838d5E40Aed5Bd6B1D6aC91",
      "amount": "0.0001",
      "token": "ETH",
      "chain": "Robinhood Chain",
      "why": "desk: opens engagements, records evidence, settles x402 payments and moves them out of the till"
    },
    {
      "address": "0x5F0f09a4Df9b0373f92b616D1750dB1Cf7D3bb67",
      "amount": "0.00005",
      "token": "ETH",
      "chain": "Robinhood Chain",
      "why": "new pool agent: registers itself on ERC-8004"
    },
    {
      "address": "0x460892CdA8f48FcE851a4A997c3cc479AE74106d",
      "amount": "0.00005",
      "token": "ETH",
      "chain": "Robinhood Chain",
      "why": "new seat agent: registers itself on ERC-8004"
    }
  ]
}
```

Until these needs are met, `/ready` also fails its `attention` check, "Needs a person: funding.", and
`npm run cli -- ops alerts` lists one `funding` alert per need ([Alerts](operations.md#alerts)). Give each of those
wallets 0.01 ETH on the fork:

```sh
npm run -s cli -- ops funding | jq -r '.needs[] | select(.token == "ETH") | .address' | while read address; do
  cast rpc anvil_setBalance "$address" 0x2386f26fc10000 --rpc-url http://127.0.0.1:8641
done
```

Within one pass of the desk's 15-second loop the agents register. Ask again, and the pool agent now needs USDG for its
worker bonds:

```json
{
  "needs": [
    {
      "address": "0x5F0f09a4Df9b0373f92b616D1750dB1Cf7D3bb67",
      "amount": "50",
      "token": "USDG",
      "chain": "Robinhood Chain",
      "why": "agent 26702: worker bonds on 50 jobs of 10 USDG, as many as it may bond in a day"
    }
  ]
}
```

The pool agent posts a bond on every job once its client has funded it. Its floor is the bond on the largest job the desk quotes
(`SA_PRICE_JOB_MAX` times `SA_WORKER_BOND_BPS`), times the number of such bonds its daily USDG cap in `SA_CAPS` lets it
post (at least one). The figures here come from the development desk's test prices and default caps.

On the fork, send that USDG from an account that holds it on mainnet; the fork lets you send as any account. The
repository's fork scripts use `0x8366…0951`. The last command sends each wallet the amount `ops funding` lists, in
USDG's 6 decimals:

```sh
WHALE=0x8366a39cc670b4001a1121b8f6a443a643e40951
USDG=0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168
cast rpc anvil_impersonateAccount $WHALE --rpc-url http://127.0.0.1:8641
cast rpc anvil_setBalance $WHALE 0xde0b6b3a7640000 --rpc-url http://127.0.0.1:8641
npm run -s cli -- ops funding | jq -r '.needs[] | select(.token == "USDG") | "\(.address) \(.amount)"' |
  while read address amount; do
    cast send $USDG "transfer(address,uint256)" "$address" "$(cast parse-units "$amount" 6)" \
      --from $WHALE --unlocked --rpc-url http://127.0.0.1:8641
  done
```

`ops funding` then answers `{"needs": []}`, the funding alerts clear within a pass, and `/ready` fails only the model
check:

```sh
curl -s http://127.0.0.1:8642/ready | jq -c '.checks | map_values(.ok)'
```

```json
{"blocked_payees":true,"operators":true,"proxies":true,"agent":true,"model":false,"payments":true,"rpc":true,"registry":true,"indexer":true,"attention":true}
```

[Operate a desk](operations.md) covers every operator command from here.

## Stop and restart

Press Ctrl-C. The desk stops taking requests, lets the requests and the loop pass in flight finish for up to
`SA_SHUTDOWN_GRACE` seconds (30 by default), closes its database and exits:

```json
{"time":"2026-11-30T13:07:20.327Z","level":"info","msg":"shutting down","service":"shipped-agents","signal":"SIGINT","inflight":0}
{"time":"2026-11-30T13:07:20.330Z","level":"info","msg":"stopped","service":"shipped-agents","loopFinished":true,"inflight":0}
```

Start it again with the same settings and the same fork, and it carries on with the same wallets, agents and data.

## Reset

A fork lives only as long as its anvil process. Start a new fork and the registry and the agents are gone from the
chain, while the desk's data folder still names them. The desk starts, and `/ready` shows it:

```sh
curl -s http://127.0.0.1:8642/ready | jq -c '.checks | {agent: .agent.detail, registry: .registry.detail}'
```

```json
{"agent":"pool agent 26702","registry":"No contract at the configured Engagement Registry."}
```

To start clean, stop the desk, delete its data and the local deployment record, then deploy, start and fund again:

```sh
rm -rf data contracts/deployments/local-4663.json
```

> [!CAUTION]
> The data folder holds the desk's and the agents' wallet keys. Delete it only for a development desk on a fork.

## Reference

### The settings this page uses

| Setting | Here | What it does |
| --- | --- | --- |
| `SA_DEV` | `1` | Development mode, below. Never set in a release. |
| `SA_PORT` | `8642` | The port the desk listens on. Default 8080. |
| `SA_PUBLIC_URL` | `http://127.0.0.1:8642` | The desk's address in links, records and operator signatures. Default `http://localhost:8080`. |
| `SA_RPC_URL` | the fork | Robinhood Chain RPC endpoints, comma-separated. Public endpoints when unset. A secret in a release. |
| `SA_ENGAGEMENT_REGISTRY` | the deployed address | Required: the desk does not start without it. |
| `SA_REGISTRY_FROM_BLOCK` | the deploy block | Where the indexer starts reading the registry's events. Default 0. |
| `SA_REVENUE_WALLET` | any address you hold | Where released payments and swept revenue go. x402 payments are off without it. |
| `SA_OPERATORS` | your operator's address | Wallets whose signatures open `/v1/ops` and `/metrics`, comma-separated. Without it both answer 404. |
| `SA_PAY_CHAINS` | empty | Chains agents pay on besides Robinhood Chain. Empty keeps their payments on the fork, and `/v1/config` lists only Robinhood Chain's caps; unset adds Base. |

Settings left unset here keep their defaults: the chain id (4663), the data folder (`./data`), one idle seat agent,
the treasury (none), the caps and the seat settings. [Configuration](../reference/configuration.md) lists every one.

### What development mode changes

`SA_DEV=1` runs the same code with these differences:

- **Keys.** The desk seals keys with a random local key, `dev-seal.key` in the data folder, instead of a key from
  dstack's key service. (dstack is the open-source software Phala Cloud uses to run a container in a confidential VM
  and give it keys and quotes.) Anyone who can read the data folder can open the sealed keys.
- **Evidence.** Agents record runtime evidence of type `dev`, with no hardware quote. Reports are attested as `dev`.
  `verify` fails that evidence unless given `--allow-unattested`.
- **The runtime check.** Outside development mode the desk refuses to start unless every setting comes from the
  measured compose file (the release's compose file, which dstack measures). In development mode nothing is measured.
- **Prices.** Without `SA_PRICE_JOB_MIN`, `SA_PRICE_JOB_MAX`, `SA_PRICE_RUN` and `SA_PRICE_SEAT` the desk uses small
  test prices. Outside development mode all four are required.
- **What it tells readers.** `/v1/config` says `"runtime": "dev"`, the web app's top line says "Development desk:
  reports are not attested", and `llms.txt`, the agent card and every agent page say the desk runs outside an enclave.

Quotes, signatures, x402 payments, the till, the agents' spend policy and the ledger run unchanged.

### The model key

Without `SA_ANTHROPIC_API_KEY` the desk serves every page and answers quotes, and says it takes no work. `/v1/config`
has `"takesWork": false`, and `/ready` fails `model` with "SA_ANTHROPIC_API_KEY is not set: the desk cannot review
briefs or run agents, so it takes no work." Accepting a job or paying for a run or a seat is refused with 503
`screening_unavailable`, since every brief is reviewed by the model first:

```json
{"error":"screening_unavailable","detail":"This desk has no model key, so it cannot review briefs and takes no work. Nothing was charged."}
```

The answer carries no `Retry-After`, because asking again changes nothing. Only the brief rules, which decline what
never fits, run before it; the per-wallet review limits come after.
[Rehearse a whole hire](../tutorials/rehearse-a-hire.md) shows work without a key.

### Mail

Seats get an inbox only when `SA_EMAIL_PROVIDER` is `resend` or `mailgun`, with `SA_EMAIL_API_KEY`,
`SA_EMAIL_WEBHOOK_SECRET` and `SA_EMAIL_DOMAIN`. Without a provider, `/v1/config` says `"email": false` and seats have
no mail. The sending and waking limits are in [Configuration](../reference/configuration.md#mail-for-seats).

Every request to the provider goes through the network guard: https only, public addresses only, one request, 20
seconds and at most 8 MB for an API answer, 256 KB for an attachment. A provider address set in `SA_EMAIL_API_BASE`
(Mailgun's EU region, for example) has to meet the same rule. With Resend, a sender passes the checks on its API's
SPF, DKIM and DMARC verdicts. With Mailgun, it passes only on Mailgun's own `X-Mailgun-Spf` and
`X-Mailgun-Dkim-Check-Result` headers, each counted when it appears exactly once. Mailgun adds them only when the
domain's spam filter is set to "Mark spam with MIME headers". Set it: otherwise no Mailgun mail passes the sender
checks, and none wakes a seat.

### The web app

The desk serves the build in `SA_WEB_DIR` (default `web/dist`) whenever one is there, and logs its tree hash in the
`listening` line (`null` without a build). In development mode the page reads the chain through the entries of
`SA_RPC_URL` that point at the local machine, so with the settings above it reads your fork:

```sh
curl -s http://127.0.0.1:8642/web/settings.json
```

```json
{"rpc":["http://127.0.0.1:8641"]}
```

A remote `SA_RPC_URL` is never handed to the page, since it can carry a key; on chain 4663 the page then reads
Robinhood Chain's public endpoints. [The web app: build and tests](../web.md) covers the build and the headers.

### The data folder

| Path | What it holds |
| --- | --- |
| `desk.sqlite` (with `-wal` and `-shm`) | The store: agents, quotes, tasks, the till's payments, seats, the catalog. Not sealed. |
| `dev-seal.key` | Development mode only: the local sealing key, not sealed. |
| `keys/` | Sealed wallet keys: the desk, the till and each agent. `keys/retired/` holds keys replaced by a rotation. |
| `ledgers/<agentId>.jsonl` | Each agent's private payment ledger. |
| `record/commit.sealed` | The sealed key behind the public ledger's commitments. |
| `catalog/<productId>/v<n>/` | The skill files of each approved version of a catalog product. |
| `notes/`, `seats/`, `secrets/`, `transcripts/` | Agents' notes, seat data, sealed seat secrets and work transcripts, as work happens. |
| `cards/` | Sealed card records, only on a desk with `SA_CARD_SELLER` set. The card wallet's key is `keys/cards.sealed`. |

Sealed: `keys/`, `record/`, `notes/`, `secrets/`, `seats/` and `cards/`. Not sealed: `desk.sqlite`, `ledgers/`,
`transcripts/` and the approved catalog files under `catalog/`. Seat secrets are scrubbed from transcripts before they
are written. Directories are created with mode 0700 and sealed files with 0600.

### Health and readiness

`GET /health` answers `{"ok":true}` while the process runs. `GET /ready` answers 200 when every check passes and 503
otherwise, with each check's result:

| Check | Passes when |
| --- | --- |
| `blocked_payees` | `SA_BLOCKED_PAYEES` is set (to a list, or empty to block none). In development mode it passes unset |
| `blocked_wallets` | `SA_BLOCKED_WALLETS` is set (to a list, or empty to block none). In development mode it passes unset |
| `operators` | always; its detail says whether operator wallets are set, since without one `/v1/ops` and `/metrics` are closed |
| `proxies` | `SA_TRUSTED_PROXIES` is set; its detail says whether client addresses come from the PROXY protocol header or a forwarded header. In development mode it passes unset |
| `rpc` | the chain answers with its block number within 5 seconds; otherwise its detail says the desk could not read the chain through `SA_RPC_URL` |
| `registry` | there is contract code at `SA_ENGAGEMENT_REGISTRY`; when the RPC does not answer, its detail says that instead |
| `agent` | a pool agent that is not retired has recorded evidence |
| `model` | `SA_ANTHROPIC_API_KEY` is set, and a desk key has credit; its detail names the model, and says when the desk is on its backup key ([The desk's model keys](operations.md#the-desks-model-keys)) |
| `payments` | always; its detail says whether x402 is on and names the till |
| `indexer` | the indexer is at most 600 blocks behind the head; its detail reads "N blocks behind the head." |
| `attention` | nothing needs a person: "Nothing needs a person.", or "Not checked yet." before the alerts loop's first pass. Otherwise it fails with the kinds only, such as "Needs a person: funding."; `ops alerts` has the details ([Alerts](operations.md#alerts)) |
| `shutdown` | listed only while the desk shuts down, and failing |
| `restore` | listed only while a desk started with `SA_RESTORE=1` waits for a backup, and failing ([Restore a backup](operations.md#restore-a-backup)) |

Neither route is rate limited or logged per request.

### Common failures

| What you see | Why | What to do |
| --- | --- | --- |
| `No build at <path>. Run forge build in contracts/ first.` from the deploy script | The contract is not built | `(cd contracts && forge build)` |
| `src/abi/engagement-registry.bytecode.ts is not the bytecode of the current build. Run npm run abi.` from the deploy script | Your `forge` built other bytecode than the committed one | Build with `forge` 1.8.1, as CI does. Run `npm run abi` only when you changed the contract |
| `Chain <id> is not an anvil node, so the deploy spends real gas …` from the deploy script | `DEPLOY_RPC_URL` is not your fork | Point it at the fork's port |
| `Error: SA_ENGAGEMENT_REGISTRY is not set.` when the desk starts | No registry address | Deploy the registry and set it |
| `Error: Set SA_PRICE_JOB_MIN, SA_PRICE_JOB_MAX, SA_PRICE_RUN, SA_PRICE_SEAT (in USDG). Prices have defaults only in development mode (SA_DEV=1).` | `SA_DEV` is not `1` | Set `SA_DEV=1` |
| `Error: No dstack guest agent with the v1 API answers at /var/run/dstack.sock. In a CVM the desk needs a dstack 0.6 OS image; outside one, development runs with SA_DEV=1. …` | Outside development mode the desk asks dstack for its keys | Set `SA_DEV=1` on your machine |
| The desk answers on its own machine, but not from another one or from outside its container | In development mode the desk listens on 127.0.0.1 only | Set `SA_HOST=0.0.0.0` |
| `/ready`: `registry` "No contract at the configured Engagement Registry." | The fork was restarted | [Reset](#reset) |
| `/ready`: `agent` "No pool agent is registered and attested yet." | The agents' wallets wait for gas | Send what `ops funding` lists |
| `/ready`: `indexer` far behind the head | The fork mines only on demand, or `SA_REGISTRY_FROM_BLOCK` is 0 | Start anvil with `--block-time`, and set the deploy block |
| `ops` exits 2: "SA_OPERATOR_KEY must hold the operator wallet's private key" | No operator key in the environment | `export SA_OPERATOR_KEY=0x...` |
| `ops`: `not_an_operator` | The key is not one the desk lists | Add its address to `SA_OPERATORS` and restart |
| `ops`: `not_found`, "Not found." | `SA_OPERATORS` is empty | Set it and restart |
| `No anvil runs at <path> (<source>). Set ANVIL_BIN to an anvil binary; 1.5.1 is the version tested.` from `npm run smoke:desk` or `npm run rehearse:fork` | `ANVIL_BIN`, or `~/.foundry/versions/stable/anvil` while it is unset, is not an anvil that runs. Both scripts print the anvil they start before the fork | `export ANVIL_BIN=$HOME/foundry-1.5.1/anvil` |
| Calls on the fork fail with "Excess blob gas not set" | anvil 1.8.1 answers calls on the forked block that way until it mines a block of its own | Wait for a block (`--block-time 2` mines one every two seconds), or use anvil 1.5.1, the version CI runs |

Outside development mode the desk checks its configuration and its enclave before it starts. [When the desk does not
start](operations.md#when-the-desk-does-not-start) lists those messages.
