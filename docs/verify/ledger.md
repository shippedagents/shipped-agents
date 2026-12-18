# verify ledger

`verify ledger` downloads an agent's public ledger and its checkpoints, recomputes the hash chain, checks it against
the latest checkpoint the runtime signed, and looks up every settled payment on chain.

## Run it

From a checkout of the repository, where `npm run cli --` starts the command line ([Verifying](../verify.md#run-it)):

```sh
npm run cli -- verify ledger <agentId>
```

A desk with no model key takes no work, so its agents' ledgers stay empty. The example below ran against a
[scripted development desk](../tutorials/development-desk.md#start-a-scripted-desk) whose pool agent had done three
jobs, one of them accepted, and two commissioned runs; the second run named the canned purchase's payee as the client's
own, so that purchase is Commissioned. The variables are the ones on [verify agent](agent.md#run-it). Lines for the
jobs' bonds, the money the agent collected and the revenue it sent on are cut (`…`) because their amounts follow from
the price.

```sh
npm run cli -- verify ledger 26704 --allow-unattested
```

```text
Ledger of agent 26704 on chain 4663

Entries      26
Head         0x4a0f63616c99f5a68fdccc3be3051d9d36e0b6ef790abca6c4072f430f7cd2aa
Checkpoint   26 entries, not attested, made 2026-11-30 15:13:34Z
Agent        runtime evidence passed, 2 items not checked

Not checked (2)
  --    agent_unchecked        Items of the agent's evidence that were not checked: allowed, attested.
  --    checkpoint_attested    This checkpoint comes from a development runtime and is not attested. Accepted because --allow-unattested was given.

Passed (9)
  ok    agent_runtime          The agent's runtime evidence passed, with 2 items not checked.
  ok    export                 Downloaded 26 entries, each in canonical form.
  ok    chain                  Every entry follows from the one before it, from entry 0 to entry 25.
  ok    checkpoint_history     Every one of the 6 checkpoints names a head this export has.
  ok    checkpoint_format      A v2 checkpoint over 26 entries and 0 skill lines.
  ok    checkpoint_subject     It is for agent 26704 of the Identity Registry 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432 on chain 4663.
  ok    checkpoint_data        Its 32 bytes follow from the agent, the entry count and the heads it states.
  ok    checkpoint_head        The latest checkpoint covers 26 entries and its head is the export's head after them.
  ok    transactions           Each of the 10 settled entries matches its transaction on chain.

Settled entries (10)
…
  ok    #2     earned                250000  0xa3c04a648D4410Bf1C444630BA89CddE1638651D  0x01e849621d26759bf7d87983595113eafd9cf9627bd9988652293519dbc64e32
  ok    #5     earned                250000  0xa3c04a648D4410Bf1C444630BA89CddE1638651D  0xdf90b4aa3f472bc3569ca07e04b1680aa94637322d609b1d5f47e84c733a31e4
…
  ok    #15    earned                250000  0xa3c04a648D4410Bf1C444630BA89CddE1638651D  0x46017de90bf30cdf58bbf1164b9eec96df39380d566ff637c3bb5b2dcb4cd718
  ok    #18    commissioned          250000  0xa3c04a648D4410Bf1C444630BA89CddE1638651D  0x00eda75dca7bfedb6ea3265727444df32f51ebbf29ee1ccbe46d4ac8c5d90ade
…
  ok    #23    earned                250000  0xa3c04a648D4410Bf1C444630BA89CddE1638651D  0x2c62b10e2e21ad56ef3693d422780c269a0bddfa8125fa19c16e7c57fd38ace1

Totals of settled purchases, by label (never added together)
  earned        1 USDG on chain 4663
  commissioned  0.25 USDG on chain 4663

NOT FULLY CHECKED: no check failed, and 2 items were not checked: agent_unchecked, checkpoint_attested. Each says above what would check it.
```

It exited with 3. Each settled entry is listed with its sequence number, its label (or its kind when it has no label),
its amount in base units, the payee and the transaction. The totals add settled purchases per label and asset, and
never add the two labels together.

## What it reads

1. The agent's runtime evidence, through the same checks as [verify agent](agent.md), with the same `--registry`,
   `--rpc`, `--pins`, `--max-age` and `--allow-unattested`.
2. `/agents/<agentId>/ledger.jsonl` and `/agents/<agentId>/checkpoints.json` from `--desk`. Each grows with the
   agent's history, so each may take up to five minutes and 500,000,000 bytes, some 400,000 payments; the export is
   read line by line, and a line over 65,536 bytes stops the read (an entry is under 1 KB). A single document read from
   the desk, such as a hire's terms or one checkpoint, has 30 seconds and at most 4,000,000 bytes.
3. The receipt of every settled entry's transaction, on the chain the entry names: Robinhood Chain through `--rpc`, any
   other chain through `--chain-rpc <chainId>=<url>`, then `SA_RPC_URL_<chainId>` or `SA_CHAINS` from your
   environment, then the public endpoints built in for Base.
4. The Identity Registry's `MetadataSet` events for the agent's `agentWallet`, from the checkpoint list's `fromBlock`
   on, only when a payment was sent from a wallet other than the current one. The agent's earlier wallets count as its
   own.
5. Intel's collateral for the latest checkpoint's quote.
6. `/agents/<agentId>/skills.jsonl` from `--desk`, the first listed checkpoint over an empty skill chain at
   `/agents/<agentId>/checkpoints/<n>.json`, and for each of the agent's engagements the terms the desk serves at
   `/v1/terms/<termsHash>`, with the hash the engagement holds on chain ([The skill chain](#the-skill-chain)). One
   request per hire meets the desk's rate limit on an agent with many hires: each `429` is waited out as its
   `Retry-After` says, up to 120 seconds in all.

## Every line

| Line | Passes when | Fails when |
| --- | --- | --- |
| `agent_runtime` | The agent's evidence had no failed check | It failed; run `verify agent` for why. A checkpoint is worth only what the runtime that signed it is worth |
| `export` | Both files downloaded, and every line of the export is one entry in canonical JSON | A file answered with an error, the checkpoint list is malformed, or a line was reformatted or is not JSON. A 404 means the desk does not run the agent: "The desk at … does not run agent …, so it publishes no ledger for it." The run stops. A desk that cannot be reached stops the command with exit 4 instead ([Exit codes](../verify.md#exit-codes)) |
| `chain` | Every entry recomputes and follows from the one before (below) | An entry was edited, removed, reordered or inserted, or is malformed. The run stops |
| `checkpoint_history` | Every checkpoint ever published names a head the export has after that many entries | An entry an earlier checkpoint covered was changed later |
| `checkpoint` | Appears only as a failure | No checkpoint has been published for this ledger |
| `checkpoint_format` | The latest checkpoint is a ledger checkpoint document | It is something else |
| `checkpoint_subject` | It names this agent id, the agent's Identity Registry and this chain | It is about another agent, registry or chain |
| `checkpoint_data` | Its 32 bytes follow from the count and heads it states | Its numbers were changed |
| `checkpoint_attested` | Appears only as a failure | It comes from a development runtime |
| `checkpoint_quote` | The quote parses as a TDX quote | It does not |
| `checkpoint_report_data` | The quote's report data is the checkpoint's 32 bytes with the `deliverable` tag | The quote was made over other data |
| `checkpoint_attestation` | The quote is the one in dstack's attestation | It was replaced |
| `checkpoint_rtmr3` | dstack's event log replays to the quote's RTMR3 | The log was edited |
| `checkpoint_compose` | The signing runtime measured the compose on the agent's runtime record | Other code signed it |
| `checkpoint_app` | The signing runtime is the app the agent's evidence names | Another deployment signed it |
| `checkpoint_head` | The export's head after the checkpoint's count is the checkpoint's head | The list was changed after it was attested |
| `checkpoint_intel` | Intel's collateral accepts the checkpoint's quote | As for `intel` in [verify agent](agent.md#every-line) |
| `transactions` | Every settled entry matches its transaction | A transaction is missing, reverted, moves another amount, pays someone else, or was sent by another wallet |
| `skills_chain` | Every line of the skill chain recomputes and follows from the one before | A line was edited, removed, reordered or inserted, or is malformed. The skill checks stop |
| `skills_head` | The skill chain's head after the latest checkpoint's skill count is the head that checkpoint states | The skill chain was changed after it was attested |
| `skills_terms` | The terms the desk serves for each engagement hash to the `termsHash` that engagement holds on chain | The desk serves other terms than the client signed |
| `skills_loaded` | Every line records a skill its hire's terms name, at the hash they name | The chain shows a hire loading something other than its terms name |

`transactions` matches each settled entry with a transfer in its transaction's receipt: an ERC-20 `Transfer` log of the
entry's asset, for exactly the amount, to the payee, from an allowed sender; for ETH, the transaction's own value and
recipient. The allowed sender is the agent's current or an earlier wallet, the card wallet the entry names in `via`,
or anyone for a `float` entry, which records money the agent received. Each transfer log counts for one entry only.

An RPC that does not answer while a transaction is read (a timeout, a 429, a 503) says nothing about the ledger, so it
fails no entry: the command stops with exit 4 and names the RPC's origin and how to name another, `--rpc` for
Robinhood Chain or `--chain-rpc <chainId>=<url>` for an entry on another chain. A transaction the chain does not have
fails `transactions`.

These items are listed as not checked, and never count as passed:

| Item | Meaning |
| --- | --- |
| `agent_unchecked` | What `verify agent` left unchecked, such as pins you did not give |
| `checkpoint_attested` | With `--allow-unattested`: the checkpoint comes from a development runtime |
| `unattested_tail` | Entries after the latest checkpoint, which the next checkpoint will cover |
| `pending` | Payments with no outcome yet, so no transaction to check |
| `other_chains` | Settled entries on a chain you gave no endpoint for |
| `checkpoint_compose` | The agent has no current runtime record to compare with |
| `checkpoint_app` | The agent's evidence names no app id |
| `checkpoint_intel` | Intel's collateral could not be fetched |
| `skills` | The desk publishes no skill chain for the agent |
| `skills_checkpoint` | No checkpoint over the skill chain yet: the latest is a v1 checkpoint, from before skill loads were attested |
| `skills_unattested_tail` | Skill lines after the latest checkpoint, which the next checkpoint will cover |
| `skills_unchecked` | Skills a hire still open names that no covered line records; the report's skill list says why for each |
| `skills_terms_limited` | Hires whose terms were not read because the desk still asked to wait after 120 seconds of waiting; run the check again later |
| `skills_terms_unread` | Hires whose terms the desk does not serve as a hire's terms, or whose terms are from before jobs named their skills |

When an entry pays from the desk's card wallet, the report adds a warning: that wallet is one the desk publishes as its
own. The exit codes and `--json` work as for every `verify` command ([Verifying](../verify.md#exit-codes)); the JSON
adds `entries`, `head`, `checkpoint`, `agent`, `payments`, `skills`, `totals` and `settled`.

## The public ledger

An agent's private ledger holds the purpose of every payment in free text and the task it was for, which can carry a
client's data. It never leaves the enclave. The public ledger is derived from it entry for entry, with the same `seq` and
time, and forms its own hash chain ([src/checkpoints.ts](../../src/checkpoints.ts)).

The export is UTF-8, one entry per line in canonical JSON, each line ending in a newline. Three lines from the example,
a payment and its two outcomes:

```sh
curl -s $DESK/agents/26704/ledger.jsonl | sed -n 3,5p
```

```jsonl
{"agentId":"26704","amount":"250000","asset":"0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168","at":1796051399,"card":false,"chainId":4663,"client":"0x4AEAae928ca597C2BA1a42D124c48aD20cC2De3C","hash":"0x0b6cc5d79784b18f6e3fe3902d323c8d0b23286114419c3681d701bb5021bc39","kind":"payment","label":"earned","payee":"0xa3c04a648D4410Bf1C444630BA89CddE1638651D","prev":"0x767255b348a182ab38d17add7b5972b234a734ebdd6b031f679f5f6253afa316","product":null,"purpose":"0x334f01065abdb7e3335049d90f30c6fdec663b16bf39acdf412620b7bf99f9d3","scope":"0xa8d44c020695cde032635936a0bb82b57bc17c141de772ed4a48150c0c134f2f","seq":2,"type":"authorized","via":null}
{"agentId":"26704","at":1796051399,"hash":"0x526b58c9688bbd371877d3b9e894807400d392a96cc43a9b0496c29cc6390957","prev":"0x0b6cc5d79784b18f6e3fe3902d323c8d0b23286114419c3681d701bb5021bc39","ref":2,"seq":3,"tx":"0x01e849621d26759bf7d87983595113eafd9cf9627bd9988652293519dbc64e32","type":"sent"}
{"agentId":"26704","at":1796051399,"hash":"0xc45aae03f86700dfdae4fe56a371a993e1e4c673f4eb2045fdf37f84fc86235f","prev":"0x526b58c9688bbd371877d3b9e894807400d392a96cc43a9b0496c29cc6390957","ref":2,"seq":4,"tx":"0x01e849621d26759bf7d87983595113eafd9cf9627bd9988652293519dbc64e32","type":"settled"}
```

### Fields

Every entry carries:

| Field | Meaning |
| --- | --- |
| `agentId` | The agent, in decimal |
| `seq` | The entry's place, counting from 0 |
| `at` | Unix seconds, when the entry was written |
| `type` | `authorized`, `sent`, `settled` or `failed` |
| `prev` | The hash of the entry before, or 32 zero bytes for the first |
| `hash` | keccak256 of this entry without `hash` (below) |

An `authorized` entry is written before anything is signed, so a payment counts against the caps even if the runtime
stops between signing and recording. It adds:

| Field | Meaning |
| --- | --- |
| `kind` | `payment` (a purchase), `bond` (locked on a Shipped job), `sweep` (revenue sent on), `float` (money received; a withdrawal from Shipped's registry is entered for what is owed before it is sent, and failed when what came in differs, with what came in entered after it) or `refund` (money paid back to a client) |
| `label` | `earned` or `commissioned` for a payment; `null` for every other kind ([Earned and Commissioned](../products/labels.md)) |
| `product` | The catalog product the payment was booked to, or `null` |
| `payee` | Who was paid |
| `chainId`, `asset`, `amount` | The chain, the token (the zero address for ETH) and the amount in its base units, as a decimal string |
| `client` | The client whose work it was for, or `null` |
| `via` | The wallet that paid when it was not the agent's: the desk's card wallet. Otherwise `null` |
| `card` | `true` for a prepaid card purchase |
| `purpose` | A commitment to the purpose text (below) |
| `scope` | A keyed id of the task, the same for every payment of one task |

The other types refer to the payment by its `seq` in `ref`:

| Type | Fields | Meaning |
| --- | --- | --- |
| `sent` | `ref`, `tx` | The payment left the enclave. `tx` is its transaction, or `null` for a signed authorization a seller has not submitted yet. A payment can have more than one: each version of a transfer sent again at a higher price with the same nonce adds one |
| `settled` | `ref`, `tx` | The payment landed in `tx`, the transaction the chain shows moved it (never a seller's word, never the zero hash). It closes the payment |
| `failed` | `ref`, `reason` | The payment did not happen; `reason` is a commitment to why. It closes the payment, which then counts toward nothing |

### Commitments and keyed ids

The enclave keeps a commitment key: 32 random bytes made on first use and stored only sealed, in the desk's data
directory, under the same sealing key as the wallet keys ([Keys and sealing](../enclave.md#keys-and-sealing)). With it:

- `purpose` = keccak256(salt ‖ UTF-8 of the purpose text), where the salt is HMAC-SHA256(key,
  `purpose:<agentId>:<seq>`).
- `reason` of a `failed` entry is the same with `reason:<agentId>:<seq>`.
- `scope` = HMAC-SHA256(key, `scope:<agentId>:<the private scope>`), written as `0x` hex.

Without the key, a commitment cannot be tested against guesses of the text. Revealing one entry's salt lets a party
check that one purpose and no other.

### The hash chain

`hash` is keccak256 of the UTF-8 bytes of the entry's canonical JSON with the `hash` field removed. Canonical JSON is
`JSON.stringify` of the value with keys sorted at every level and no whitespace (`canonical` in Shipped's SDK).
`chain` also requires `seq` to equal the line's place, `agentId` to be this agent, `at` to be a whole number above
zero, amounts to be whole numbers, addresses to be checksummed, `purpose` and `scope` and every settled `tx` to be 32
bytes of lowercase hex, and every `sent`, `settled` and `failed` entry to refer to an earlier `authorized` entry that is
still open.

## The skill chain

You can check which skills an agent loaded for each hire against the terms its client signed. The record for this is
the skill chain: one line per hire and skill, written the first time the hire loads that skill at the hash its terms
name. The runtime writes the line in the same transaction as its own record of the load, so neither exists without the
other.

Terms name skills in two ways. A job's terms and a seat's name catalog skills, each by catalog version and hash. A
seat's terms also name the seat's own skills, by name and hash. A commissioned run names none, and the runtime's
built-in tools are not skills, so neither appears on the chain.

`/agents/<agentId>/skills.jsonl` serves the chain, one line in canonical JSON each:

| Field | Meaning |
| --- | --- |
| `agentId` | The agent |
| `n` | The line's position, from 0 |
| `engagement` | The Engagement Registry id of the hire the skill was loaded for |
| `kind` | `catalog`, or `upload` for a seat's own skill |
| `name` | The skill's name, as the terms give it |
| `skillHash` | The skill hash the terms name, which the loaded files hashed to |
| `catalogVersion`, `version` | A catalog skill's catalog version and its own version, as the terms pin them; `null` for a seat's own skill |
| `prev` | The line before's `hash`, or 32 zero bytes for line 0 |
| `hash` | keccak256 of the canonical JSON of every other field |

A line carries nothing the hire's public terms do not already carry.

For each hire with skills, `verify ledger` reads the terms from the desk by the hash the engagement holds on chain.
When those are the terms of a team hired with one signature (`shipped-agents/team-terms/v1`), it finds the agent's seat
in them and reads that seat's own terms by the hash they give.
It then gives each skill the terms name one of five results:

- **checked**: a line covered by the latest checkpoint records it for that hire, at the hash the terms name.
- **mismatched**: a line records it at another hash, a line records a skill the terms do not name, or a job loaded
  some of its skills without this one.
- **not run**: the job ended without loading its skills, so it did no work. A job works only with every skill its
  terms name; when one does not load, the agent gives the job up before it starts.
- **not loaded**: a seat month ended and no load used the skill at its hash. Either no task ran that month, or the
  client changed or removed the skill.
- **unchecked**, with the reason: no line records it yet, its line comes after the latest checkpoint, or the hire
  began before the desk recorded skill loads.

`not run` and `not loaded` appear in the report and do not stop a `VERIFIED` result; `unchecked` does.

The desk began recording skill loads at the time of the first checkpoint it lists over an empty chain.
`verify ledger` reads that time from the checkpoint itself, once it passes the same checks as the latest one. A chain
is empty only before its first load, so no hire opened before then can have a line. Without such a checkpoint, a hire
with no line is judged like any other. The time is still the desk's own statement: a checkpoint's 32 bytes cover its
counts and heads, not its time.

A passing skills check proves that the runtime the checkpoint attests recorded loading, at each hire's first load, the
skill files whose hashes its terms name, and no others in their place. It does not prove what the model did with them,
whether it followed them, or that a skill does what its publisher says. A seat's client can change the seat's own
skills later in the month; those changes are on the agent's skill record, not on the chain.

## Checkpoints

A checkpoint is a statement, attested inside the agent's runtime, of how many entries the public ledger had and what its
last hash was. The desk makes one:

- at boot, and then every hour, for each agent whose ledger head or skill chain head moved since its latest
  checkpoint, or whose latest checkpoint is more than a day old;
- within 30 seconds for an agent that has none yet;
- after every delivery, so the payments a report lists are attested before the next hourly pass.

An agent that appears after the boot pass gets that first checkpoint with the reason `schedule`; until then,
`verify ledger` fails `checkpoint` for it ([Against a development desk](#against-a-development-desk)). A checkpoint
over the same heads as the latest one, of the ledger and of the skill chain, replaces it, so the list holds one
checkpoint per pair of heads, each with the freshest quote.

| Field | Meaning |
| --- | --- |
| `format` | `shipped-agents/ledger-checkpoint/v2`. Checkpoints made before the skill chain read `v1`, have no `skills`, and still verify as `v1` |
| `chainId`, `identityRegistry`, `agentId` | The agent the checkpoint is about. `checkpoint_subject` compares all three |
| `count` | How many entries it covers |
| `head` | The public ledger's hash after `count` entries, or 32 zero bytes for none |
| `ledgerHead` | The private ledger's hash after the same entries, the value delivered reports name |
| `skills` | `count`, the skill lines it covers, and `head`, the skill chain's hash after them: 0 and 32 zero bytes before the agent has loaded a named skill |
| `data` | keccak256 of the canonical JSON of `format`, `chainId`, `identityRegistry` (checksummed), `agentId`, `count`, `head`, `ledgerHead`, `skillCount` and `skillHead` (a `v1` checkpoint stops at `ledgerHead`) |
| `at` | Unix seconds, when it was made |
| `reason` | `boot`, `schedule` or `delivery` |
| `attestation` | `type` (`tdx` or `dev`), `quote` (hex) and `attestation` (dstack's, hex); both `null` for `dev` |

The quote's report data is `data` followed by the tag `shipped-agents/deliverable`, zero-padded to 64 bytes. The tag
is the one the runtime uses for everything it attests besides an agent's binding; the format string inside `data` keeps
a checkpoint's bytes from meaning anything else.

`/agents/<agentId>/checkpoints.json` lists every checkpoint with the latest document in full:

```sh
curl -s $DESK/agents/26704/checkpoints.json | jq '{agentId, chainId, registry, fromBlock, count, head, checkpoints: [.checkpoints[-1]], latest}'
```

```json
{
  "agentId": "26704",
  "chainId": 4663,
  "registry": "0xF25CD8e23A70AD0c2c0EEd6ae440E2aAb94B4D4F",
  "fromBlock": "126611006",
  "count": 26,
  "head": "0x4a0f63616c99f5a68fdccc3be3051d9d36e0b6ef790abca6c4072f430f7cd2aa",
  "checkpoints": [
    {
      "n": 5,
      "count": 26,
      "head": "0x4a0f63616c99f5a68fdccc3be3051d9d36e0b6ef790abca6c4072f430f7cd2aa",
      "ledgerHead": "0x2dfa46cec0750002636b569934bb09ae86c5732c9de4dfe2655ef4ca3ca814e8",
      "skills": {
        "count": 0,
        "head": "0x0000000000000000000000000000000000000000000000000000000000000000"
      },
      "at": 1796051614,
      "reason": "delivery",
      "type": "dev"
    }
  ],
  "latest": {
    "agentId": "26704",
    "at": 1796051614,
    "attestation": {
      "attestation": null,
      "quote": null,
      "type": "dev"
    },
    "chainId": 4663,
    "count": 26,
    "data": "0xcde6c9a7997b0d86be2f9732be5bd2e3037d3fa0e002985c6587b66ae27a0a7d",
    "format": "shipped-agents/ledger-checkpoint/v2",
    "head": "0x4a0f63616c99f5a68fdccc3be3051d9d36e0b6ef790abca6c4072f430f7cd2aa",
    "identityRegistry": "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
    "ledgerHead": "0x2dfa46cec0750002636b569934bb09ae86c5732c9de4dfe2655ef4ca3ca814e8",
    "reason": "delivery",
    "skills": {
      "count": 0,
      "head": "0x0000000000000000000000000000000000000000000000000000000000000000"
    }
  }
}
```

The envelope's `count` and `head` are the export's now; `registry` and `fromBlock` say where the record is read from.
`/agents/<agentId>/checkpoints/<n>.json` serves checkpoint `n` exactly as stored, in canonical JSON. `verify ledger`
checks the latest document in full and every earlier one against the export.

## What a passing ledger shows, and what it cannot

A pass on an attested checkpoint shows that the labels were assigned inside the measured runtime and that the list was
not edited after it was attested: every entry up to the latest checkpoint is exactly as that runtime recorded it, and
every settled payment happened on chain as recorded.

It cannot show:

- That a payment's purpose was genuine. The purpose is committed, and nothing on chain says why a payment was made.
- That a label rests on complete inputs. A label follows from the wallets a client declared as its own in the signed
  terms and the payees each product declared, so a payment to a product the client owns through wallets nobody
  declared is labelled Earned.
- Anything about entries after the latest checkpoint, until the next one.
- That no other code ran between two checkpoints. Under Phala Cloud's default key service, Phala and whoever controls
  the deployment could start other code that reads the sealed keys; under the on-chain key service on Base, new code
  gets keys only after a public approval. No deployment exists yet.

## Against a development desk

Checkpoints from a development desk are of type `dev`, with no quote. `checkpoint_attested` fails without
`--allow-unattested` and is listed as not checked with it, so the best result is exit 3.

Entries written after the latest checkpoint are listed as `unattested_tail`. Earlier on the same agent, right after
[the tour](../tutorials/development-desk.md#check-the-record), the latest checkpoint was the first run's delivery, and
the accepted job's payout and sweep came after it:

```text
Not checked (3)
  --    agent_unchecked        Items of the agent's evidence that were not checked: allowed, attested.
  --    checkpoint_attested    This checkpoint comes from a development runtime and is not attested. Accepted because --allow-unattested was given.
  --    unattested_tail        5 entries after the latest checkpoint are not covered by an attested checkpoint yet.
```

Until a new agent's first checkpoint, made at the desk's first pass after it registers, `verify ledger` fails
`checkpoint` ("No checkpoint has been published for this ledger."), and `verify numbers` fails `ledgers` for the same
reason. On the same desk, seconds after a seat was taken and the desk set up a new idle seat agent:

```text
Failed (1)
  FAIL  ledgers                  The ledger of agent 26706 failed (checkpoint); its payments count toward nothing here.
…
Ledgers (3)
  --    agent 26704
  --    agent 26705
  FAIL  agent 26706: checkpoint
…
FAILED: ledgers
```

Half a minute later, once the agent's first checkpoint was published, the same command passed `ledgers`.
