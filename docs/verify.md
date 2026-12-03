# Verifying Shipped Agents

Shipped Agents is in pre-release: nothing is deployed, so these commands check a development desk until agents go live. [Status](status.md) says what is live.

Anyone can check from public data, with no account, which code holds an agent's wallet, whether its payments are the
ones its runtime recorded, and whether the public numbers follow from the chain.

Each of these takes one command, which prints every check it made as failed, not checked or passed and ends with one
verdict line. No agent is deployed yet and no attested evidence exists ([Status](status.md)), so today the commands run
against a [development desk](tutorials/development-desk.md), which can show every check except the hardware's.

## What you can check

| You want to know | Run | Read |
| --- | --- | --- |
| That an agent's wallet belongs to the code its record names, on Intel TDX hardware | `npm run cli -- verify agent <agentId>` | [verify agent](verify/agent.md) |
| That an agent's payments are the ones its runtime recorded, and happened on chain | `npm run cli -- verify ledger <agentId>` | [verify ledger](verify/ledger.md) |
| That the public numbers follow from the chain and the agents' ledgers | `npm run cli -- verify numbers` | [verify numbers](verify/numbers.md) |
| That a delivered report is the one the enclave attested | `npm run cli -- report <taskId>` | [Read and verify a report](hire/reports.md) |
| What the agent, product and numbers pages publish, and in which format | `curl` | [The public record](verify/public-record.md) |
| What each field of the evidence document means, and which values to pin | | [Runtime evidence, field by field](verify/evidence.md) |
| The same checks without this repository's code | `cast`, `curl`, `jq`, `shasum`, `xxd`, `openssl`, `dcap-qvl` | [Check it by hand](verify/by-hand.md) |

The commands sign nothing and need no wallet. They read Robinhood Chain, the Engagement Registry, Intel's collateral
for each quote, and the desk's public exports.

## Terms

- **Engagement Registry**: the contract on Robinhood Chain (chain 4663) that records who runs each agent (its
  **provider**), which clients hired it and when, and where its runtime evidence is.
- **Identity Registry**: the ERC-8004 registry every agent is entered in. It holds the agent's owner and its **agent
  wallet**.
- **Runtime evidence**: a document with an Intel TDX quote that names an agent, its wallet, and the code that holds the
  wallet's key. Its keccak256 hash is recorded on the Engagement Registry.
- **Pins**: values you trust from a source other than the evidence itself, such as the compose hashes published with
  each release. Items that need a pin are **not checked** until you give one.
- **Public ledger**: an agent's payments, one line per entry, each line hashing the one before it.
- **Checkpoint**: a statement, attested inside the agent's runtime, of how many entries the public ledger had and what
  its last hash was.

## Run it

The commands run from a checkout of the repository with Node 24;
[Before you hire](hiring.md#set-up-the-web-app-the-cli-or-the-library) shows how to get one. In the checkout,
`npm run cli --` starts the command line, and `-s` keeps npm's own lines out of the output.

```sh
npm run cli -- verify agent <agentId>
npm run cli -- verify ledger <agentId>
npm run cli -- verify numbers
```

`npm run cli -- verify <agentId>` without a command is `verify agent`. Each command reads these environment variables
when the matching option is not given:

| Variable | Option | What it sets |
| --- | --- | --- |
| `SHIPPED_AGENTS_URL` | `--desk` | The desk whose exports are read |
| `SHIPPED_AGENTS_RPC` | `--rpc` | The Robinhood Chain endpoint |
| `SHIPPED_AGENTS_REGISTRY` | `--registry` | The Engagement Registry |
| `SA_PCCS_URL` | | The PCCS Intel's collateral is fetched from. Phala's by default |

The rest of the command line reads the same names. When they are unset, `SA_RPC_URL` and `SA_ENGAGEMENT_REGISTRY` are
read instead. `--registry` comes first, and refuses a malformed address with exit 2. Without it, a registry variable
that is not an address stops the command with exit 2 before anything is read:

```text
SHIPPED_AGENTS_REGISTRY is not an address. Set it to the Engagement Registry's address, or unset it to read the registry from the desk.
```

A `--desk` or `SHIPPED_AGENTS_URL` that is not a URL stops it the same way: "--desk is the desk's address, such as
https://desk.shippedagents.com."

### Options

| Option | Meaning |
| --- | --- |
| `--registry <address>` | The Engagement Registry. For `verify agent` and `verify ledger`, without it the desk's `/v1/config` names one. For `verify numbers`, the registry is the one `/numbers.json` names, and a registry you give is compared with it. Pass an address you trust from elsewhere, so you are not trusting the desk for it |
| `--rpc <url>` | A Robinhood Chain endpoint. Public endpoints when none is given. Any honest node gives the same answers |
| `--desk <url>` | Where `/v1/config` and the exports are read. `https://desk.shippedagents.com` by default. `verify agent` fetches the evidence from the address recorded on chain; when that address is on this desk's origin it is read from the desk directly, which is how a local development desk's agents are checked. Pass the address of the desk you are checking |
| `--evidence <file or url>` | For `verify agent` and `verify ledger`: read the agent's evidence document from a copy you hold, or from another host, instead of the address its runtime record points to ([Check against evidence you hold](verify/agent.md#check-against-evidence-you-hold)) |
| `--pins <file>` | Values to check the evidence against ([Items that need your pins](verify/agent.md#items-that-need-your-pins)) |
| `--allow-unattested` | Accept evidence and checkpoints from a development runtime. They are listed as not checked, so the result is never `VERIFIED` |
| `--max-age <days>` | The oldest evidence accepted, by the chain's clock. 30 by default. It applies to every command: `verify ledger` and `verify numbers` pass it to the agent checks they run |
| `--chain-rpc <chainId>=<url>` | An endpoint for another chain agents pay on. Repeat it for more. Without it, `SA_RPC_URL_<chainId>` from your environment is used, then a chain's `rpc` in `SA_CHAINS`, then the public endpoints built in for Base (8453) |
| `--json` | Print the result as JSON instead of the report, with the same exit code |
| `-h`, `--help` | Print the usage and exit with 0 |

The report never prints the RPC endpoint you gave, since one can carry a key.

### Exit codes

Every command uses the same codes:

| Code | Meaning |
| --- | --- |
| 0 | Every check passed, and nothing was left unchecked. The last line starts `VERIFIED` |
| 1 | A check failed. The last line starts `FAILED` and names the checks. A desk export that answers with an error is a failed check (`export`, `exports`), and so is an evidence address that does not answer or that the network guard refuses (`fetch`) |
| 2 | The command line was wrong: an unknown option, a missing or malformed agent id, a bad `--registry`, `--desk`, `--max-age`, `--chain-rpc` or pins file, or a `SHIPPED_AGENTS_URL` or registry variable that is not a URL or an address. Nothing was checked. A desk whose `/v1/config` names a registry that is not an address ends here too |
| 3 | No check failed, and some items were not checked. The last line starts `NOT FULLY CHECKED` and names them. Intel's collateral that could not be fetched leaves `intel` here |
| 4 | The check could not run: the desk could not be reached or did not answer in time, the RPC failed (a timeout, a 429, a 503), or no registry was given and the desk's `/v1/config` answered with an error or names none. The command prints `Verification could not run: …` and judges nothing. Only a contract revert means an agent does not exist |

A desk that cannot be reached stops `verify ledger` and `verify numbers` at exit 4, and `verify agent` too when the
registry has to be read from it. The message names the address and where it came from (`from --desk`,
`from SHIPPED_AGENTS_URL` or `the default`):

```sh
npm run cli -- verify agent 1 --desk http://127.0.0.1:9
```

```text
Verification could not run: The desk at http://127.0.0.1:9 (from --desk) could not be reached. Name the desk with --desk <url> or SHIPPED_AGENTS_URL.
```

A desk that does not answer within 30 seconds reads "did not answer in time" instead.

## Reading the report

Every report lists its checks in up to three groups, each check on one line with its name and what it found:

- `FAIL` under **Failed**: the check ran and the data did not hold.
- `--` under **Not checked**: the check could not be settled. Each line says why and what would settle it. A not
  checked item never counts as passed.
- `ok` under **Passed**: the check ran and the data held.

`verify agent` adds **Not covered by the evidence**: what the evidence does not measure at all, whatever you pin. The
last line is the verdict: `VERIFIED: every check passed, and nothing was left unchecked.`, `FAILED: <checks>`, or
`NOT FULLY CHECKED: no check failed, and N items were not checked: <items>. Each says above what would check it.`
Warnings come just before it and never change the exit code.

## What a development desk can show

A development desk runs outside any TEE, and everything it attests says `dev`. Against one:

- `verify agent` runs twelve checks on the chain records and the document, and `attested` fails unless you pass
  `--allow-unattested`.
- `verify ledger` checks the export, the hash chain, every checkpoint's numbers and every settled transaction; the
  checkpoint's quote cannot be checked.
- `verify numbers` recomputes every figure, and lists the ledgers it rests on as not fully checked.

With `--allow-unattested`, a correct development desk ends at exit 3 on all three commands. A development desk without
a model key takes no work, so its ledgers stay empty. The filled-in ledgers on these pages come from one whose scripted
model did one job and one run; no single script in the repository sets that up. A new agent gets its first checkpoint
within 30 seconds of being provisioned.

The agent ids, addresses and ports on these pages come from the development desks the examples ran on. The same ids
belong to other agents on the live Identity Registry, so checking one of them against another Engagement Registry
fails one check, `provider`: "Agent … is on the Identity Registry but not on this Engagement Registry, so no desk that
uses this registry runs it. Check the agent id, or the desk you verify against." Use the ids, registry and address your
own desk prints, and pass its address with `--desk` or `SHIPPED_AGENTS_URL`: `verify agent` reads the registry from the
desk when you name none.

Each command's page states what it cannot show on any desk:
[verify agent](verify/agent.md#what-a-passing-agent-shows-and-what-it-does-not),
[verify ledger](verify/ledger.md#what-a-passing-ledger-shows-and-what-it-cannot) and
[verify numbers](verify/numbers.md#what-the-numbers-cannot-show).

## Reports

A delivered report is checked by the client that reads it: `npm run cli -- report <taskId>` checks it against its
public envelope, the job's evidence on chain, the attestation and the transcript's hash chain.
[Read and verify a report](hire/reports.md) lists each check.
