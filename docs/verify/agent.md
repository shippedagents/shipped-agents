# verify agent

`verify agent` checks from public data that an agent's wallet belongs to the code its runtime record names, running on
Intel TDX hardware, and prints every check as failed, not checked or passed.

## Run it

From a checkout of the repository with Node 24, where `npm run cli --` starts the command line
([Verifying](../verify.md#run-it) has the setup):

```sh
npm run cli -- verify agent <agentId>
```

`npm run cli -- verify <agentId>` is the same command. For [agent 26970](https://desk.shippedagents.com/agents/26970),
use a clean shell without local desk, registry or RPC overrides. Run this from the repository root with r1 active.

```sh
npm run cli -- verify agent 26970 --pins deploy/releases/r1/pins.json
```

The pins identify the approved compose, app, key service, operating system and boot measurements.
Compare the [runtime transaction](https://robinhoodchain.blockscout.com/tx/0x03f07e3093fa0ab576e8579bcd85dc76a1ac4324c5c74908004c5ec5130982cd)
with the [evidence](https://desk.shippedagents.com/agents/26970/evidence.json). On a later release use
its reviewed pins. Stop on a mismatch. Encrypted settings remain outside the measurement.

The remaining examples on this page ran against a [scripted development desk](../tutorials/development-desk.md#start-a-scripted-desk)
on a local fork of Robinhood Chain, after the hires that page walks through and a few more. Its
`ops/out/scripted-desk.env` sets these variables, which point `verify` at that desk, its fork and its registry:

```sh
export SHIPPED_AGENTS_URL=http://127.0.0.1:8642 SHIPPED_AGENTS_RPC=http://127.0.0.1:8641
export SHIPPED_AGENTS_REGISTRY=0xf25cd8e23a70ad0c2c0eed6ae440e2aab94b4d4f
npm run cli -- verify agent 26704 --allow-unattested
```

```text
Agent 26704 on chain 4663

Registry     0xF25CD8e23A70AD0c2c0EEd6ae440E2aAb94B4D4F
Identity     0x8004A169FB4a3325136EB29fA0ceB6D2e539a432
Provider     0x903A58265692Bc7067d47171195365A28484Fe7c
Owner        0xf6214aD3ec260C456987415A89a7488b5BdF2542
Wallet       0xf6214aD3ec260C456987415A89a7488b5BdF2542
Agent URI    http://127.0.0.1:8642/agents/26704/registration.json
Runtime      dev, recorded 2026-11-30 15:08:46Z
Measurement  0xcce4b11adb9acf12bcd1e75485adab1167c0cd06d3088ca4bb394ef8aa050dfe
Evidence     http://127.0.0.1:8642/agents/26704/evidence.json

Not checked (2)
  --    allowed                No list of released compose hashes was given, so any measured compose is accepted. Pass the hashes published with each release.
  --    attested               Not attested: the evidence comes from a development runtime, accepted because --allow-unattested was given.

Passed (12)
  ok    agent                  Agent 26704 exists on the Identity Registry.
  ok    provider               The registry names 0x903A58265692Bc7067d47171195365A28484Fe7c as the provider.
  ok    wallet                 The agent wallet is 0xf6214aD3ec260C456987415A89a7488b5BdF2542.
  ok    runtime                The registry holds a current runtime record.
  ok    age                    The evidence was recorded 0 days ago; the limit is 30.
  ok    event                  Found the RuntimeSet event that published the record.
  ok    fetch                  Fetched the evidence from http://127.0.0.1:8642/agents/26704/evidence.json.
  ok    hash                   The document hashes to the evidenceHash on chain.
  ok    format                 Format shipped-agents/runtime-evidence/v1.
  ok    subject                Agent 26704 on chain 4663, wallet 0xf6214aD3ec260C456987415A89a7488b5BdF2542.
  ok    binding                The document carries the binding the registry computes for this agent and wallet now.
  ok    compose                sha256 of the app compose is the measurement on chain.

Engagements (5)
  #1  0x4AEAae928ca597C2BA1a42D124c48aD20cC2De3C  from 2026-11-30 15:09:48Z to 2026-12-06 15:09:49Z  active
  #2  0x4AEAae928ca597C2BA1a42D124c48aD20cC2De3C  from 2026-11-30 15:10:59Z to 2026-12-10 15:10:59Z  active
  #4  0x4AEAae928ca597C2BA1a42D124c48aD20cC2De3C  from 2026-11-30 15:12:31Z to 2026-12-04 16:17:32Z  active
  #5  0x4AEAae928ca597C2BA1a42D124c48aD20cC2De3C  from 2026-11-30 15:12:41Z to 2026-12-10 15:12:42Z  active
  #6  0x1683F8960E02D927978D10a6aFB02540B32DFBFA  from 2026-11-30 15:13:25Z to 2026-12-06 15:13:18Z  active

NOT FULLY CHECKED: no check failed, and 2 items were not checked: allowed, attested. Each says above what would check it.
```

The command exited with 3. The list skips engagement 3, which hired the desk's seat agent. The header names what was
read: the Engagement Registry, the Identity Registry it is bound
to, the provider, the agent's owner and wallet, its `tokenURI`, and the runtime record. Then come the checks, grouped
as failed, not checked and passed, then every engagement on the registry with its client and period, any warnings, and
one verdict line.

The registry lists a team of seats hired with one signature under the first seat's agent alone; every seat's page on the
[public record](public-record.md#agent-pages) lists it. The first agent stays engaged on chain until the team's month
ends, or until the team's last seat is ended, even when its own seat ended earlier or was refunded before it started. It
can work for a new client in that time, and `verify agent` then shows both engagements as active. The agent's page shows
when its seat in the team ended and who holds it now.

## What it reads

1. The Identity Registry, which the Engagement Registry names (`getIdentityRegistry`): the agent's `ownerOf`,
   `getAgentWallet` and `tokenURI`.
2. The Engagement Registry: `providerOf`, `runtimeOf`, `bindingOf`, `getAgentEngagements` and each `getEngagement`.
3. The latest block's timestamp. Ages and periods are measured against the chain's clock, so your clock does not matter.
4. The `RuntimeSet` event behind the current record, found by a binary search for the blocks whose timestamp equals the
   record's `setAt`, then one log query over them. Its `evidenceURI` is where the document is.
5. The evidence document, fetched from that URI with a 15-second limit and a 4,000,000-byte cap. An address on another
   origin goes through the network guard (below); an address on the origin of `--desk` is read from that desk
   directly. `--desk` is also where the registry address is read from `/v1/config` when you give none.
6. Intel's collateral for the quote, from Phala's PCCS unless `SA_PCCS_URL` names another.

Pass `--registry` (or set `SHIPPED_AGENTS_REGISTRY`) with an address you trust from elsewhere, so the desk does not
choose the registry you check against. `--registry` comes first; a variable that is not an address stops the command
with exit 2 before anything is read. `--rpc` (or `SHIPPED_AGENTS_RPC`) is any Robinhood Chain endpoint; public
endpoints are used when you give none, and any honest node gives the same answers.

When no registry is given and the desk cannot be reached, the command stops with exit 4 and names the desk it tried:
"Verification could not run: The desk at … (…) could not be reached. Name the desk with --desk <url> or
SHIPPED_AGENTS_URL." ([Exit codes](../verify.md#exit-codes) has an example.)

## Check against evidence you hold

`--evidence <file or url>` checks the agent against a copy of its evidence document that you keep, or that another
host serves, so the check still runs when the desk and the host its runtime record names are both down. With
`REGISTRY` set to the Engagement Registry's address:

```sh
npm run cli -- verify agent 26704 --registry "$REGISTRY" --evidence ./evidence-26704.json --pins pins.json
```

The document has to hash to the `evidenceHash` the agent's runtime record holds on chain. A copy that does not is
refused before anything in it is read: the run ends with `hash` failed, "The document in … hashes to …, not to …, the
evidenceHash on chain, so nothing else in it was read." A copy that does hash to it goes through the same checks, in
the same order and with the same results, as the document at the recorded address. The `fetch` line and the report's
`Read from` line name where it was read. A URL is read the way the recorded address would be, through the network
guard and with the same size and time limits.

With the desk down, pass `--registry` too, so the registry is not read from the desk's `/v1/config`. `verify ledger`
takes `--evidence` for its agent check; it still reads the ledger and its checkpoints from the desk.

## Every line

Lines run in this order. Where a line says the run stops, the lines after it do not appear.

| Line | Passes when | Fails when |
| --- | --- | --- |
| `agent` | The Identity Registry has an owner for the id | No such agent: the registry reverts the read. The run stops. An RPC that fails ends the run as `Verification could not run` (exit 4) instead |
| `provider` | The Engagement Registry names a provider now | No provider on this Engagement Registry: the agent was never set up on it, as with an id from another desk, or it was transferred since. The detail reads "Agent … is on the Identity Registry but not on this Engagement Registry, so no desk that uses this registry runs it. Check the agent id, or the desk you verify against." The run stops, so this is the one failed line |
| `wallet` | The agent has a wallet on the Identity Registry | The wallet was cleared, which a transfer does |
| `runtime` | The registry holds a runtime record for the current provider and wallet | None was recorded, or the provider or wallet changed since. If `wallet` or `runtime` fails, the run stops here |
| `age` | The record is at most `--max-age` days old by the chain's clock (30 by default) | It is older. Intel's TCB data changes, so old evidence says less |
| `event` | A `RuntimeSet` event with the record's hash exists | The record has no matching event. The run stops |
| `fetch` | The document could be downloaded from the event's URI, or read from the file or URL given with `--evidence` | The URI did not answer, answered with an error, or was refused by the network guard, or the file could not be read. The run stops |
| `hash`, `format`, `subject`, `binding`, `compose` | As in [What the checks establish](evidence.md#what-the-checks-establish) | The document was changed after it was recorded, is about another agent or an earlier wallet, or describes other code |
| `attested` | Appears only as a failure | The evidence comes from a development runtime. The evidence checks stop here |
| `quote`, `report_data`, `td_attributes` | The quote parses, carries this agent's binding, and the TD runs without debug, profiling, migration or service TDs and with SEPT_VE_DISABLE | The quote is for something else, or the TD's attributes let the host read or move it |
| `attestation`, `event_log`, `boot_log`, `rtmr3`, `runtime_events` | The quote, the event log, the VM configuration and dstack's attestation agree, and the log replays to the quote's measurements | Any of them was edited |
| `compose_event`, `app_id`, `instance_id`, `os_image` | The measured values are the document's | The document claims values the hardware did not measure |
| `key_provider` | Keys come from a key management service | Keys came from somewhere else |
| `images_pinned` | Every container image is pinned by digest | An image could change without changing the measurement |
| `settings_measured` | Every desk setting but the secrets is in the measured compose, and development mode is off | A setting could change without changing the measurement |
| `intel` | Intel's collateral accepts the quote's signature and TCB status | The signature does not reach Intel's root, or the platform lacks published fixes. Not checked when the collateral could not be fetched |

The evidence address is chosen by whoever registers the agent, so it is fetched through a network guard, on your own
machine too: https only, a host that resolves to a public internet address (loopback, private, link-local, carrier-grade
NAT and cloud metadata addresses are refused, as are names such as `localhost` and `.internal`), no redirects followed,
one 15-second deadline, and a document over 4,000,000 bytes refused unread. A refused fetch fails `fetch` with the
reason, such as "Only https URLs are allowed." One exception: evidence on the origin of the desk you name (`--desk`,
`SHIPPED_AGENTS_URL` or the default desk) is read from that desk directly, with the same size and time limits and no
redirects, which is how `verify agent <id> --desk http://127.0.0.1:<port>` checks an agent of a local development desk.

`intel` runs only when every evidence check before it passed. [Runtime evidence, field by field](evidence.md) explains
how each evidence check is computed.

## Items that need your pins

Five items are not checked until you pin values you trust from a source other than the evidence: `allowed` (the
release's compose hashes), `app_pinned` (the deployment's app id), `kms_pinned` (the key service's root key),
`os_pinned` (dstack OS image hashes) and `boot_pinned` (firmware and boot measurements for that image and VM size).
[Pins and where each value comes from](evidence.md#pins-and-where-each-value-comes-from) says where to get each one.

A pins file is JSON. Every field is optional, and a field the file does not know is refused:

```json
{
  "composeHashes": ["0x…"],
  "appIds": ["0x…"],
  "kmsIds": ["0x…"],
  "osImages": ["0x…"],
  "boot": [{ "mrtd": "0x…", "rtmr0": "0x…", "rtmr1": "0x…", "rtmr2": "0x…" }]
}
```

Compose hashes and OS images are 32 bytes, app ids 20 bytes, each boot value 48 bytes, all as `0x` hex; a KMS id is
hex of any length. A pinned item passes when the measured value is in your list and fails when it is not. With the
development desk's compose hash pinned, `allowed` moves from not checked to passed:

```sh
echo '{"composeHashes":["0xcce4b11adb9acf12bcd1e75485adab1167c0cd06d3088ca4bb394ef8aa050dfe"]}' > pins.json
npm run cli -- verify agent 26704 --allow-unattested --pins pins.json
```

```text
…
  ok    allowed                The measured compose is on the reader's list of released compose hashes.
…
NOT FULLY CHECKED: no check failed, and 1 item was not checked: attested. Each says above what would check it.
```

A file that is not a pins file stops the command with exit 2 before anything is read:

```sh
echo '{"composeHashes":["0x12"],"extra":1}' > pins.json
npm run cli -- verify agent 26704 --pins pins.json
```

```text
pins.json is not a pins file: composeHashes.0 Too small: expected string to have exactly 66 characters; file Unrecognized key: "extra".
```

On development evidence only `allowed` can be pinned: the other four items read the quote, and a development document
has none.

## Not covered by the evidence

Two items are listed under **Not covered by the evidence** whatever you pin, each only when it applies: `envs`, when
the compose takes encrypted variables, whose values are not measured; and `scripts`, when the compose runs a pre-launch
or init script, whose downloads are not measured. They never change the exit code.

## Warnings

When the agent's ERC-8004 owner is not its agent wallet, the report adds a warning: a Shipped Agents agent's enclave key
is both. A warning never changes the exit code.

## JSON output

`--json` prints the result instead of the report, with the same exit code. Its fields: `ok` (no check failed),
`verified` (no check failed and nothing was left unchecked), `agentId`, `chainId`, `registry`, `identity`, `provider`,
`owner`, `wallet`, `agentURI`, `runtime` (`evidenceType`, `measurement`, `evidenceHash`, `binding`, `setAt`,
`evidenceURI`, `appId`), `checks`, `unchecked` and `uncovered` (each a list of `{name, ok, detail}`), `quote` (Intel's
verdict, or null), `engagements`, `failures` and `warnings`.

## What a passing agent shows, and what it does not

A pass shows that code measured as the compose hash on chain, running on Intel TDX hardware, named this agent and its
current wallet as its own. With `allowed` pinned to a published release, that code is a release of Shipped Agents, which
creates the wallet key inside the enclave and keeps it sealed there.

It does not show:

- That no other code can reach the keys. Under Phala Cloud's default key service, Phala and whoever controls the
  deployment could start other code that reads the sealed keys; under the on-chain key service on Base, new code gets
  keys only after a public approval. No deployment exists yet
  ([The enclave](../enclave.md#who-can-run-other-code-against-the-keys)).
- What the agent sends out: prompts go to the model vendor, and payments, mail and requests leave the enclave.
- Anything about the settings passed as encrypted secrets, such as the RPC endpoint and the model key, which are not
  measured.
- Physical attacks on the hardware, or every side channel.

## Against a development desk

A development desk runs outside any TEE. Its evidence is of type `dev`, with
`{"runner":"dev","note":"not a trusted execution environment"}` as its `appCompose` and no quote, event log or
attestation. Twelve lines can run on it, as above; none of the quote's checks appear, and neither does `intel`. Without
`--allow-unattested`, `attested` fails and the command exits with 1:

```text
Failed (1)
  FAIL  attested               This evidence comes from a development runtime and is not attested.
…
FAILED: attested
```

With it, `attested` is listed as not checked, so a development desk reaches exit 3 at best and never `VERIFIED`.

When the document the runtime record points to does not answer, the run stops at `fetch`. A scripted desk serves
every agent it registered, so this example comes from a development desk on a fork that was restarted with a new data
folder: agent 26704, registered by the desk before, points at an address the new desk does not serve:

```text
Failed (1)
  FAIL  fetch                  Could not fetch the evidence from http://127.0.0.1:8642/agents/26704/evidence.json: The server answered 404.

Passed (6)
  ok    agent                  Agent 26704 exists on the Identity Registry.
  ok    provider               The registry names 0xe6c0F96c297D230Ac34b5f83af9D325288950A5F as the provider.
  ok    wallet                 The agent wallet is 0xb59a76f63C7FC7c2A23975d693756e869267c891.
  ok    runtime                The registry holds a current runtime record.
  ok    age                    The evidence was recorded 0 days ago; the limit is 30.
  ok    event                  Found the RuntimeSet event that published the record.

Engagements (0)

FAILED: fetch
```

The agent page at `/agents/<agentId>` shows the evidence checks too, without pins ([The public
record](public-record.md#runtime-states)).
