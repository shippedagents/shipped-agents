# Verifying Shipped Agents

You can check three things about Shipped Agents from any machine, with no account, using only public data: that an
agent runs the code it claims to run, that its list of payments is the one its runtime recorded, and that the public
numbers follow from the chain. Each check is one command. Each prints every check it made as failed, not checked or
passed, and ends with one verdict line.

This page explains what to run, what each line of output means, what would make each check fail, how to make the same
checks by hand without this code, and what none of it can show. The evidence format and the enclave are described in
[enclave.md](enclave.md).

## Terms

- **Engagement Registry**: the contract on Robinhood Chain (chain 4663) that records who runs each agent (its
  **provider**), which clients hired it and when, and where its runtime evidence is.
- **Identity Registry**: the ERC-8004 registry every agent is entered in. It holds the agent's owner and its **agent
  wallet**.
- **Runtime evidence**: a document signed by Intel TDX hardware that names an agent and its wallet, and the code that
  holds the wallet's key. Its keccak256 hash is recorded on the Engagement Registry.
- **Pins**: values you trust from a source other than the evidence itself, such as the compose hashes published with
  each release. Items that need a pin are **not checked** until you give one.
- **Public ledger**: an agent's payments, one line per entry, each line hashing the one before it.
- **Checkpoint**: a hardware-signed statement, made inside the agent's runtime, of how many entries the public ledger
  had and what its last hash was.

## Running it

From a checkout of this repository, with Node 24:

```sh
npm ci
npx shipped-agents verify agent <agentId>
npx shipped-agents verify ledger <agentId>
npx shipped-agents verify numbers
```

`shipped-agents verify <agentId>` without a command is `verify agent`.

| Option | Meaning |
| --- | --- |
| `--registry <address>` | The Engagement Registry. Otherwise `SA_ENGAGEMENT_REGISTRY`, otherwise what the desk's `/v1/config` names. Pass it if you know the address, so you are not trusting the desk for it. |
| `--rpc <url>` | A Robinhood Chain endpoint. Public endpoints by default. Any honest node gives the same answers. |
| `--desk <url>` | Where the exports are served. `SHIPPED_AGENTS_URL`, otherwise `https://desk.shippedagents.com`. |
| `--pins <file>` | Published values to check the evidence against (below). |
| `--allow-unattested` | Accept evidence and checkpoints from a development runtime. They are then listed as not checked, so the result can never be verified. |
| `--max-age <days>` | The oldest evidence `verify agent` accepts. 30 by default. |
| `--chain-rpc <chainId>=<url>` | An endpoint for another chain agents pay on, such as Base (8453). Repeat it for more. |
| `--json` | Print the full result as JSON instead of the report. |

Exit codes are the same for every command:

| Code | Meaning |
| --- | --- |
| 0 | Every check passed, and nothing was left unchecked. The last line starts `VERIFIED`. |
| 1 | A check failed. The last line starts `FAILED` and names the checks. |
| 2 | The command line was wrong. |
| 3 | No check failed, and some items were not checked. The last line starts `NOT FULLY CHECKED` and names them. |
| 4 | The check could not run: an endpoint did not answer. Nothing was judged either way. |

Output never contains RPC URLs, since they can carry keys.

### Reading the report

Every report lists checks in three groups:

- `FAIL` under **Failed**: the check ran and the data did not hold.
- `--` under **Not checked**: the check could not be settled. Each line says why and what would settle it. A not
  checked item never counts as passed.
- `ok` under **Passed**: the check ran and the data held.

`verify agent` adds **Not covered by the evidence**: things the evidence does not measure at all, whatever you pin.

## verify agent

Reads the agent's records on the Engagement Registry and the Identity Registry, finds the `RuntimeSet` event behind
its current runtime record, fetches the evidence document from the URI in that event, runs every offline check on it,
then checks its hardware quote against Intel's collateral.

| Line | Passes when | Fails when |
| --- | --- | --- |
| `agent` | the Identity Registry has the agent | no such agent id |
| `provider` | the registry names a provider now | no provider, or the agent was transferred since its provider was named |
| `wallet` | the agent has a wallet | the wallet was cleared, which a transfer does |
| `runtime` | the registry holds a runtime record for the current provider and wallet | none was recorded, or the provider or wallet changed since |
| `age` | the record is at most `--max-age` days old | it is older; Intel's TCB data changes, so old evidence says less |
| `event` | a `RuntimeSet` event with the record's hash exists | the record has no matching event |
| `fetch` | the document could be downloaded | the URI does not answer |
| `hash` | keccak256 of the document is the hash on chain | the document was changed after it was recorded |
| `format`, `subject`, `binding` | it is a runtime evidence document for this agent, chain and wallet | it is about another agent or an earlier wallet |
| `compose` | sha256 of its app compose is the measurement on chain | the code described is not the code recorded |
| `attested` | it comes from Intel TDX | it comes from a development runtime |
| `quote`, `report_data` | the quote parses and carries this agent's binding | the quote is for something else |
| `td_attributes` | the enclave has no debug access and no service TDs | debug mode, which lets the host read memory |
| `attestation`, `event_log`, `boot_log`, `rtmr3`, `runtime_events` | the quote, the event log and dstack's attestation agree, and the log replays to the quote's measurements | any of them was edited |
| `compose_event`, `app_id`, `instance_id`, `os_image` | the measured values are the document's | the document claims values the hardware did not measure |
| `key_provider` | keys come from a key management service | keys came from somewhere else |
| `images_pinned` | every container image is pinned by digest | an image could change without changing the measurement |
| `settings_measured` | every setting except the secrets is in the measured compose, and development mode is off | a setting could be changed without changing the measurement |
| `intel` | Intel's collateral accepts the quote's signature and TCB status | the signature does not reach Intel's root, or the platform lacks published fixes |

Not checked unless you pin them: `allowed` (the release's compose hashes), `app_pinned` (the app id of the
deployment), `kms_pinned` (the key service's root key), `os_pinned` (dstack OS image hashes) and `boot_pinned`
(firmware and boot measurements for that image and VM size). `intel` is listed as not checked when Intel's collateral
could not be fetched. Not covered: `envs`, the settings passed as encrypted secrets, and `scripts`, anything a
pre-launch script fetches. [enclave.md](enclave.md) says where each pinned value comes from.

A pins file is JSON, every field optional:

```json
{
  "composeHashes": ["0x…"],
  "appIds": ["0x…"],
  "kmsIds": ["0x…"],
  "osImages": ["0x…"],
  "boot": [{ "mrtd": "0x…", "rtmr0": "0x…", "rtmr1": "0x…", "rtmr2": "0x…" }]
}
```

The agent page at `/agents/<agentId>` runs the same checks. It says "Every check passed" only when all of them passed
with published values supplied; otherwise it lists what was not checked.

### What a passing agent shows, and what it does not

It shows that code measured as the compose hash on chain, running on Intel TDX hardware, named this agent and its
current wallet as its own. Shipped Agents' code creates the wallet key inside the enclave and keeps it sealed there.

It does not show:

- That no other code can reach the keys. Today the agents run under Phala Cloud's key service, so Phala, and whoever
  controls the deployment, could start other code that reads the sealed keys. That changes only when the app is
  under the on-chain key service on Base, where every new compose hash is a public transaction first.
- What the agent sends out: prompts go to the model vendor, and payments, mail and requests leave the enclave.
- Anything about the secrets, such as the RPC endpoint and the model key, which are not measured.
- Physical attacks on the hardware, or every side channel.

## verify ledger

Runs `verify agent` first, since a checkpoint is only worth what the runtime that signed it is worth. Then it
downloads `/agents/<agentId>/ledger.jsonl` and `/agents/<agentId>/checkpoints.json` from the desk and checks:

| Line | Passes when | Fails when |
| --- | --- | --- |
| `agent_runtime` | the agent's evidence passed | it failed; run `verify agent` for why |
| `export` | every line is one entry in canonical JSON | a line was reformatted or is not JSON |
| `chain` | each entry's hash recomputes and names the one before it, `seq` counts from 0, every outcome refers to an open payment | an entry was edited, removed, reordered or inserted |
| `checkpoint_history` | every checkpoint ever published names a head the export has after that many entries | an entry covered by an earlier checkpoint was changed later |
| `checkpoint_format`, `checkpoint_subject`, `checkpoint_data` | the latest checkpoint is for this agent and chain, and its 32 bytes follow from the count and heads it states | it is about something else, or its numbers were changed |
| `checkpoint_attested` | it comes from Intel TDX | it comes from a development runtime |
| `checkpoint_quote`, `checkpoint_report_data`, `checkpoint_attestation`, `checkpoint_rtmr3` | the quote carries the checkpoint's 32 bytes and dstack's event log replays to it | the quote was made over other data, or edited |
| `checkpoint_compose`, `checkpoint_app` | the runtime that signed it measured the compose on the agent's runtime record and the app in its evidence | it was signed by other code or another deployment |
| `checkpoint_head` | the export's head after the checkpoint's count is the checkpoint's head | the list was changed after it was attested |
| `checkpoint_intel` | Intel accepts the checkpoint's quote | as for `intel` above |
| `transactions` | every settled entry matches its transaction: the exact amount of the asset to the payee, sent by the agent's wallet (or by the desk's card wallet the entry names, for a card purchase) | a transaction is missing, reverted, moves another amount, pays someone else or was sent by another wallet |

Not checked: `unattested_tail` (entries made after the latest checkpoint, which the next one will cover), `pending`
(payments not settled yet), `other_chains` (entries on a chain you gave no endpoint for) and `agent_unchecked` (what
`verify agent` left unchecked).

The agent's earlier wallets count as its own: they are read from the Identity Registry's `MetadataSet(agentWallet)`
events. Each transfer log in a transaction is matched to one entry only.

### What is published, and why

An agent's private ledger has the purpose of every payment in free text and the task it was for, which can carry a
client's data. It is never published. The public ledger is derived from it one entry for one entry, with the same
`seq` and time, and forms its own hash chain:

| Field | For a payment (`authorized`) |
| --- | --- |
| `kind` | `payment` (a purchase), `bond` (locked on a Shipped job), `sweep` (revenue sent on) or `float` (money received) |
| `label` | `earned`, `commissioned`, or null for anything that is not a purchase |
| `product`, `payee`, `chainId`, `asset`, `amount`, `client` | what was paid, to whom, in what, and whose job it was |
| `via`, `card` | the wallet that paid when it was not the agent's, and whether it bought a card |
| `purpose` | a commitment: keccak256 of a 32-byte salt followed by the text. The salt is an HMAC of the entry's place under a key sealed in the enclave, so the commitment cannot be tested against guesses. |
| `scope` | a keyed id of the task, the same for every payment of one task and nothing else |

`sent`, `settled` and `failed` entries name the payment they belong to (`ref`); `settled` carries the transaction.
A failed payment's reason becomes a commitment too. Each entry also carries `agentId`, `seq`, `at`, `prev` (the hash of
the entry before, or 32 zero bytes for the first) and `hash`, which is keccak256 of the entry's canonical JSON without
`hash`. Canonical JSON is keys sorted at every level and no whitespace.

The enclave signs a checkpoint every hour when the ledger grew, after every delivery, at boot, and at least once a
day. Its 32 bytes are keccak256 of the canonical JSON of `format`, `chainId`, `identityRegistry`, `agentId`, `count`,
`head` (the public ledger's) and `ledgerHead` (the private ledger's, the value delivery reports name). The quote's
report data is those 32 bytes followed by `shipped-agents/deliverable`, the tag the runtime uses for everything it
attests besides an agent's binding; the checkpoint's own format string keeps the bytes from meaning anything else.
Each head has one checkpoint, refreshed in place.

### What a passing ledger shows, and what it cannot

It shows that the labels were assigned inside the measured runtime, and that the list was not edited after it was
attested: every entry up to the latest checkpoint is exactly as that runtime recorded it, and every settled payment
happened on chain as recorded.

It cannot show:

- That a payment's purpose was genuine. The purpose is committed, and nothing on chain says why a payment was made.
- That a label rests on complete inputs. A label follows from the wallets a hirer declared as its own in the signed
  terms and the payees each product declared. A payment to a product that a hirer owns through wallets nobody
  declared would be labelled earned.
- Anything about entries after the latest checkpoint, until the next one.
- That no other code ran between two checkpoints. While the app is under Phala Cloud's key service, whoever controls
  the deployment could start other code; the checkpoints show that the list the measured code attested was not
  changed afterwards.

## verify numbers

Downloads `/numbers.json` and the hires export it names, then recomputes every figure from the chain and the agents'
ledgers with the same function the desk uses, and compares each one.

| Line | Passes when | Fails when |
| --- | --- | --- |
| `chain` | the endpoint serves the chain the numbers are for | wrong chain |
| `hires_complete` | the hires export is exactly the engagements Shipped Agents' providers opened on chain, with the same agent and client | a hire is missing, invented or altered |
| `payments` | every x402 payment moved the stated amount from the payer to the till, and every listed till movement happened | a listed transaction does not do what the export says |
| `till_complete` | every transfer out of the till since the registry's start block is a refund or a release the export lists | the till moved money the export leaves out, such as an unlisted refund |
| `jobs` | every job is on Shipped's deeds registry with the hire's client | a job does not exist or belongs to someone else |
| `ledgers_complete` | every hired agent has a published ledger | a hired agent's ledger is missing |
| `ledgers` | every ledger passes `verify ledger` | one fails; its payments then count toward nothing |
| `figure_*` | the recomputed figure equals the published one | it differs; both values are printed |

The figures and their methods:

| Figure | Method |
| --- | --- |
| Distinct paying hirers | Client wallets that paid for at least one hire and were not refunded in full, each counted once. |
| Repeat rate | Paying hirers with two or more paid hires, out of all paying hirers, cut to one decimal and never rounded up. |
| Accepted-job rate | Funded jobs that have ended, and how many the reviewer accepted, from the rulings on Shipped's deeds registry. Rejected, conceded and silently refunded jobs count against it; jobs refunded without a ruling are left out. |
| Fees from wallets Shipped does not run | A run's or seat's x402 payment less the till's refunds, and a job's amount times the share its ruling gave the agent. |
| Agent payments by label | Settled purchases in every agent's public ledger, per label and asset. Earned payments on jobs for wallets Shipped runs are left out of the earned total. The labels are never added together. |

Every figure leaves out the wallets Shipped runs: the agents' wallets, the desk, the till, the treasury, the revenue
wallet, the operators and the card wallet. `numbers.json` lists
them under `excluded`. The verifier adds any it can find itself (the providers, the till, every hired agent's wallet)
and warns when the published list left one out.

What it cannot show: that a client wallet is not secretly run by Shipped. The chain does not say who controls a
wallet. Look at where a hirer's money came from to judge that. Commissioned payments are disclosed and are never
demand; neither is a count of agents, which the numbers do not show.

## Checking by hand

Everything above can be checked with Foundry's `cast`, `curl`, `jq` and `shasum`. Set:

```sh
DESK=https://desk.shippedagents.com
RPC=https://rpc.mainnet.chain.robinhood.com
REGISTRY=$(curl -s $DESK/v1/config | jq -r .engagementRegistry)   # or the address you already trust
ID=<agentId>
```

The agent's evidence ([enclave.md](enclave.md) has the quote and compose checks):

```sh
cast call $REGISTRY 'runtimeOf(uint256)(string,bytes32,bytes32,bytes32,uint64)' $ID --rpc-url $RPC
curl -s $DESK/agents/$ID/evidence.json -o evidence.json
cast keccak "$(cat evidence.json)"                       # the third value runtimeOf returned
```

The public ledger's chain: each line's hash is keccak256 of the line without `hash`, keys sorted, no whitespace, and
each `prev` is the line before's `hash`.

```sh
curl -s $DESK/agents/$ID/ledger.jsonl -o ledger.jsonl
prev=0x0000000000000000000000000000000000000000000000000000000000000000
while read -r line; do
  [ "$(echo "$line" | jq -r .prev)" = "$prev" ] || echo "prev breaks at $(echo "$line" | jq .seq)"
  [ "$(cast keccak "$(echo "$line" | jq -cS 'del(.hash)')")" = "$(echo "$line" | jq -r .hash)" ] || echo "hash breaks at $(echo "$line" | jq .seq)"
  prev=$(echo "$line" | jq -r .hash)
done < ledger.jsonl
```

The latest checkpoint: its 32 bytes, the head it names, and the quote's report data.

```sh
curl -s $DESK/agents/$ID/checkpoints.json | jq .latest > checkpoint.json
cast keccak "$(jq -cS '{format, chainId, identityRegistry, agentId, count, head, ledgerHead}' checkpoint.json)"   # equals .data
sed -n "$(jq .count checkpoint.json)p" ledger.jsonl | jq -r .hash                                                 # equals .head
jq -r .attestation.quote checkpoint.json | cut -c1139-1202                                                         # .data without 0x
jq -r .attestation.quote checkpoint.json | cut -c3- | xxd -r -p > checkpoint-quote.bin && dcap-qvl verify checkpoint-quote.bin
```

The compose hash the checkpoint's runtime measured is the `compose-hash` event in RTMR3 of the event log inside
`.attestation.attestation`; `dstack-verifier` decodes and replays it (see enclave.md). It has to equal the measurement
`runtimeOf` returned.

A settled payment: find the line whose `ref` is the payment's `seq` and whose `type` is `settled`, then read the
transaction. A transfer log of the payment's `asset` has the agent wallet as its second topic, the payee as its third
and the amount as its data.

```sh
cast receipt <tx> --rpc-url $RPC --json | jq '.logs[] | select(.topics[0] == "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef")'
cast call $(cast call $REGISTRY 'getIdentityRegistry()(address)' --rpc-url $RPC) 'getAgentWallet(uint256)(address)' $ID --rpc-url $RPC
```

The hires and the till, for the numbers:

```sh
curl -s $DESK/numbers.json -o numbers.json
FROM=$(jq -r .fromBlock numbers.json); TILL=$(jq -r .till numbers.json)
cast logs --rpc-url $RPC --address $REGISTRY --from-block $FROM \
  'EngagementOpened(uint256 indexed engagementId, uint256 indexed agentId, address indexed client, address provider, uint64 start, uint64 end, string termsURI, bytes32 termsHash)'
cast logs --rpc-url $RPC --address 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168 --from-block $FROM \
  'Transfer(address indexed from, address indexed to, uint256 value)' $TILL
```

Keep the engagements whose `provider` is in `.providers`; they are the hires. Every USDG transfer out of the till has
to be a refund or a release in `/numbers/hires.json`. A job's outcome is `getDeed(<jobId>)` on Shipped's deeds
registry, `0xD5Da523ee49CB7Fe855B0C6fa38707190A9D531F`: its `ruling` (1 or 7 accepted, 2 rejected, 5 conceded, 6
silence), `remainderBps` (the agent's share) and `terms.refundTo` (the client).

## Reports

A delivered report is checked by the hirer's client, `shipped-agents report <taskId>`, against its public envelope,
the job's evidence on chain, the attestation and the transcript's hash chain. That check lives with the client
library, `src/client/report.ts`.
