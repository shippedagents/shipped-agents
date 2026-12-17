# Check it by hand

You can repeat every check the `verify` commands make without this repository's code, using Foundry's `cast`, `curl`,
`jq`, `shasum`, `xxd`, `openssl` and Phala's `dcap-qvl`.

Each step below runs one check that takes a computation, with the output it printed.
[The remaining checks](#the-remaining-checks) lists those that compare one value with another, and what to compare. One
check needs another tool: `attestation` reads dstack's MessagePack attestation, which dstack's own `dstack-verifier`
decodes.

The desk steps ran against a [scripted development desk](../tutorials/development-desk.md#start-a-scripted-desk) on a
local fork of Robinhood Chain (fork 8641, desk 8642), the one [verify ledger](ledger.md#run-it) reads, whose agent
26704 had done three jobs and two commissioned runs. A development desk has no TDX quotes, so the quote steps ran on the evidence recorded from dstack's simulator that the
repository keeps in [test/fixtures/dstack](../../test/fixtures/dstack). Each loop prints nothing when every check
holds.

## Set up

You need Foundry (`cast`), `curl`, `jq` 1.7 or later, `shasum`, `xxd` and `openssl`. The steps call `cast` by name. If
the only Foundry you have is the one [Run a development desk](../tutorials/development-desk.md#before-you-start)
downloads into `~/foundry-1.5.1`, which holds `cast` next to `anvil`, put that folder first on your path in the shell
you use here:

```sh
export PATH="$HOME/foundry-1.5.1:$PATH"
cast --version
```

```text
cast Version: 1.5.1-v1.5.1
Commit SHA: b0a9dd9ceda36f63e2326ce530c10e6916f4b8a2
…
```

For Intel's check, install Phala's quote verifier with Rust's `cargo`:

```sh
cargo install dcap-qvl-cli
```

Set the desk, a Robinhood Chain endpoint, the Engagement Registry and the agent. Take the registry's address from a
source you trust; reading it from the desk's own `/v1/config` means trusting the desk for it. Every step below reads
this address and never one the desk names. On a [scripted development desk](../tutorials/development-desk.md#start-a-scripted-desk)
your own run is that source: it deployed the registry, and its env file holds the address and the pool agent's id.

```sh
. ops/out/scripted-desk.env
DESK=$SHIPPED_AGENTS_URL
RPC=$SHIPPED_AGENTS_RPC
REGISTRY=$SHIPPED_AGENTS_REGISTRY
ID=$AGENT
```

The outputs below are from one such run; your addresses, ids and hashes differ.

`cast logs` sends one request for the whole block range it is given. If your endpoint refuses a range that wide, split
it with `--from-block` and `--to-block` into pieces it accepts.

## The agent's evidence

The registry's runtime record: the evidence type, the code measurement, the evidence hash, the binding and when it
was set.

```sh
cast call $REGISTRY 'runtimeOf(uint256)(string,bytes32,bytes32,bytes32,uint64)' $ID --rpc-url $RPC
```

```text
"dev"
0xcce4b11adb9acf12bcd1e75485adab1167c0cd06d3088ca4bb394ef8aa050dfe
0x48d855f8a92b3128df64d335a0d42d9681df6c2392ba356ddeef414efb295ec7
0xa9e5adb0311fc4a5a0d1df9ce8e8f349533d47154acbbc3bfecd9bd9340b72a7
1796051326 [1.796e9]
```

All zeros means there is no current record: none was set, or the provider or the wallet changed since. The document's
address is in the `RuntimeSet` event that set the record. The last value, `setAt`, is the time of the block the record
was set in; find the event from it as `verify agent` does. `cast find-block` gives a block with that time, and since
Robinhood Chain makes several blocks a second, the query covers 20 blocks either side of it.

```sh
SET=$(cast call $REGISTRY 'runtimeOf(uint256)(string,bytes32,bytes32,bytes32,uint64)' $ID --rpc-url $RPC | sed -n 5p | cut -d' ' -f1)
AT=$(cast find-block $SET --rpc-url $RPC)
cast logs --rpc-url $RPC --address $REGISTRY --from-block $((AT - 20)) --to-block $((AT + 20)) \
  'RuntimeSet(uint256 indexed agentId, address indexed provider, string evidenceType, bytes32 measurement, string evidenceURI, bytes32 evidenceHash, bytes32 binding)' $ID \
  --json | jq -r '.[-1].data' | xargs cast decode-abi --input 'f(string,bytes32,string,bytes32,bytes32)'
```

```text
"dev"
0xcce4b11adb9acf12bcd1e75485adab1167c0cd06d3088ca4bb394ef8aa050dfe
"http://127.0.0.1:8642/agents/26704/evidence.json"
0x48d855f8a92b3128df64d335a0d42d9681df6c2392ba356ddeef414efb295ec7
0xa9e5adb0311fc4a5a0d1df9ce8e8f349533d47154acbbc3bfecd9bd9340b72a7
```

Download the document from that address and hash the exact bytes; the result is the third value `runtimeOf` returned.
The compose hash is sha256 of `appCompose`, exactly as served, and equals both the document's `composeHash` and the
second value:

```sh
curl -s $DESK/agents/$ID/evidence.json -o evidence.json
cast keccak "$(cat evidence.json)"
jq -r .composeHash evidence.json
jq -j .appCompose evidence.json | shasum -a 256
```

```text
0x48d855f8a92b3128df64d335a0d42d9681df6c2392ba356ddeef414efb295ec7
0xcce4b11adb9acf12bcd1e75485adab1167c0cd06d3088ca4bb394ef8aa050dfe
cce4b11adb9acf12bcd1e75485adab1167c0cd06d3088ca4bb394ef8aa050dfe  -
```

The binding is `keccak256(abi.encode(chainId, identityRegistry, agentId, agentWallet))`. Computed by hand, read from the
registry, and read from the document, it is the same value:

```sh
IDENTITY=$(cast call $REGISTRY 'getIdentityRegistry()(address)' --rpc-url $RPC)
WALLET=$(cast call $IDENTITY 'getAgentWallet(uint256)(address)' $ID --rpc-url $RPC)
cast keccak $(cast abi-encode 'f(uint256,address,uint256,address)' 4663 $IDENTITY $ID $WALLET)
cast call $REGISTRY 'bindingOf(uint256)(bytes32)' $ID --rpc-url $RPC
jq -r .binding evidence.json
```

```text
0xa9e5adb0311fc4a5a0d1df9ce8e8f349533d47154acbbc3bfecd9bd9340b72a7
0xa9e5adb0311fc4a5a0d1df9ce8e8f349533d47154acbbc3bfecd9bd9340b72a7
0xa9e5adb0311fc4a5a0d1df9ce8e8f349533d47154acbbc3bfecd9bd9340b72a7
```

To check every agent the desk lists at once, this loop reads each page of the list (50 agents to a page) and prints a
line only for an agent whose served document does not hash to its record:

```sh
PAGES=$(curl -s "$DESK/agents.json?provider=shipped" | jq .pages)
for P in $(seq 1 $PAGES); do curl -s "$DESK/agents.json?provider=shipped&page=$P" | jq -r '.agents[].agentId'; done | while read -r A; do
  want=$(cast call $REGISTRY 'runtimeOf(uint256)(string,bytes32,bytes32,bytes32,uint64)' $A --rpc-url $RPC | sed -n 3p)
  got=$(cast keccak "$(curl -s $DESK/agents/$A/evidence.json)")
  [ "$want" = "$got" ] || echo "agent $A: evidence does not match its runtime record"
done
```

It printed nothing. If you do not rely on the desk's list, build your own from the registry: every agent the desk took
on has a `ProviderSet` event naming one of the providers in `/numbers.json`.

### The quote

These steps ran from a checkout on the simulator recording. Its quote is version 4, whose fields start 48 bytes in: in
the `0x`-prefixed hex the report data is characters 1139 to 1266, RTMR3 1043 to 1138, RTMR0 to RTMR2 755 to 1042 and
the TD attributes 339 to 354. In a version 5 quote every field is 6 bytes (12 characters) later.

```sh
E=test/fixtures/dstack/evidence-v1.json
Q=$(jq -r .quote $E)
echo $Q | cut -c3-18
echo $Q | cut -c1139-1202
echo $Q | cut -c1203-1266 | xxd -r -p | tr -d '\0'; echo
jq -r .binding $E
```

```text
0400020081000000
cbbe994ea98b06b61133da70b21c9c755c2a71b8bcc229e4161cba585d52223f
shipped-agents/binding
0xcbbe994ea98b06b61133da70b21c9c755c2a71b8bcc229e4161cba585d52223f
```

The header reads version `0400` (4, little-endian), attestation key type `0200` (ECDSA P-256) and TEE type `81000000`
(TDX); `quote` accepts version 4 or 5 with these two. The report data is the binding, then the `shipped-agents/binding`
tag.

The TD attributes are a little-endian 64-bit value. Bit 28 (SEPT_VE_DISABLE) has to be on; debug (bit 0), profiling
(bits 4 to 6), service TDs (bit 17) and migration (bit 29) have to be off. `0000001000000000` sets only bit 28:

```sh
echo $Q | cut -c339-354
```

```text
0000001000000000
```

A version 5 quote can carry a TD 1.5 report (body type `0300` or `0400` at characters 99 to 102). Its service-TD
measurement, characters 1311 to 1406, has to be all zeros.

Runtime events go only to RTMR3, and RTMR3 holds nothing else. This counts the entries that break that rule:

```sh
jq '[.eventLog[] | select((.imr == 3) != (.event_type == 134217729))] | length' $E
```

```text
0
```

Each runtime event's digest is SHA-384 of its preimage. In log version 1 (no `version` field) the preimage is the event
type as four little-endian bytes, `:`, its name, `:` and its payload's bytes, and a name with a colon in it fails. This
loop recomputes them and prints only a mismatch:

```sh
jq -c '.eventLog[] | select(.imr == 3 and .version != 2)' $E | while read -r e; do
  want=$(echo "$e" | jq -r .digest)
  got=$( { printf '\x01\x00\x00\x08:%s:' "$(echo "$e" | jq -r .event)"; echo "$e" | jq -r .event_payload | xxd -r -p; } | openssl dgst -sha384 -r | cut -c1-96)
  [ "$got" = "$want" ] || echo "$(echo "$e" | jq -r .event): digest does not follow"
done
```

It printed nothing. In log version 2 (`"version": 2`) the preimage is the canonical JSON of the name, the payload in
lowercase hex and the type, and the entry carries it in `preimage`. A stated preimage proves nothing until it is shown
to be built from the event, so build it yourself and compare before hashing:

```sh
jq -c '.eventLog[] | select(.imr == 3 and .version == 2)' $E | while read -r e; do
  built=$(echo "$e" | jq -j '{name: .event, payload: (.event_payload | ascii_downcase), type: 134217729} | tojson' | xxd -p | tr -d '\n')
  [ "$built" = "$(echo "$e" | jq -r .preimage)" ] || echo "$(echo "$e" | jq -r .event): preimage is not built from the event"
  [ "$(echo -n "$built" | xxd -r -p | openssl dgst -sha384 -r | cut -c1-96)" = "$(echo "$e" | jq -r .digest)" ] || echo "$(echo "$e" | jq -r .event): digest does not follow"
done
```

The version 1 recording has no such entries. With `E=test/fixtures/dstack/evidence-v2.json`, the recording of a
version 2 log, it printed nothing.

Replaying the runtime events rebuilds RTMR3: start from 48 zero bytes, and for each event take SHA-384 of the register
followed by the event's digest. The result is the quote's RTMR3:

```sh
mr=$(printf '%096d' 0)
for d in $(jq -r '.eventLog[] | select(.imr == 3) | .digest' $E); do
  mr=$(echo -n "$mr$d" | xxd -r -p | openssl dgst -sha384 -r | cut -c1-96)
done
echo $mr
echo $Q | cut -c1043-1138
```

```text
daaae44c8d27c920457ad32fc0eebc953b9e9faa3c970944c50cc307aedf6032bf18fc11c5a8925b07faf0096b106c5a
daaae44c8d27c920457ad32fc0eebc953b9e9faa3c970944c50cc307aedf6032bf18fc11c5a8925b07faf0096b106c5a
```

RTMR0 to RTMR2 replay the same way from the boot events, each taken at its stated digest. This loop prints only a
register that does not match the quote:

```sh
for N in 0 1 2; do
  mr=$(printf '%096d' 0)
  for d in $(jq -r ".eventLog[] | select(.imr == $N) | .digest" $E); do
    mr=$(echo -n "$mr$d" | xxd -r -p | openssl dgst -sha384 -r | cut -c1-96)
  done
  at=$((755 + 96 * N))
  [ "$mr" = "$(echo $Q | cut -c$at-$((at + 95)))" ] || echo "RTMR$N does not replay"
done
```

It printed nothing, on both recordings. dstack's boot sequence has to log `app-id`, `compose-hash`, `instance-id`,
`os-image-hash`, `key-provider`, `boot-mr-done` and `system-ready` in RTMR3 exactly once each; other events it logs,
here `storage-fs` and `system-preparing`, are not counted:

```sh
jq '[.eventLog[] | select(.imr == 3) | .event] | group_by(.) | map({(.[0]): length}) | add' $E
```

```json
{
  "app-id": 1,
  "boot-mr-done": 1,
  "compose-hash": 1,
  "instance-id": 1,
  "key-provider": 1,
  "os-image-hash": 1,
  "storage-fs": 1,
  "system-preparing": 1,
  "system-ready": 1
}
```

The measured values are the events' payloads, and each has to equal the document's own field: `compose-hash` its
`composeHash` (and so the measurement on chain), `app-id` its `appId`, `instance-id` its `instanceId` and
`os-image-hash` its `osImageHash`. `key-provider` names the key service, whose `id` you compare with the KMS root key
([Pins and where each value comes from](evidence.md#pins-and-where-each-value-comes-from)):

```sh
jq -r '.eventLog[] | select(.imr == 3 and (.event == "compose-hash" or .event == "app-id" or .event == "instance-id" or .event == "os-image-hash")) | "\(.event) \(.event_payload)"' $E
jq -c '{composeHash, appId, instanceId, osImageHash}' $E
jq -r '.eventLog[] | select(.event == "key-provider") | .event_payload' $E | xxd -r -p; echo
```

```text
app-id 5bb4ff9a3837357f19dc176407a5709c62eb6c56
compose-hash 950e1b880eb6383dbcd0514d0d3623b0690459676b3e7289f0e29908b17df5a1
instance-id 1691ed1b47506cad7d08834668691d88246f5b1f
os-image-hash e61be43dd1cc6a6f5edefd7c51b608983780839b0000ce60dd99737dcffe09b9
{"composeHash":"0x950e1b880eb6383dbcd0514d0d3623b0690459676b3e7289f0e29908b17df5a1","appId":"0x5bb4ff9a3837357f19dc176407a5709c62eb6c56","instanceId":"0x1691ed1b47506cad7d08834668691d88246f5b1f","osImageHash":"0xe61be43dd1cc6a6f5edefd7c51b608983780839b0000ce60dd99737dcffe09b9"}
{"name":"kms","id":"3059301306072a8648ce3d020106082a8648ce3d0301070342000419b2457dd9b8aa6446d980f136fff7812ecd6c77740eeb0e28b10d56c0c00028a5b6e59dcea307d583bd1f70769e9c116df2bcfb1758a95d8613e7de1c8482c0"}
```

### The compose

`appCompose` is the measured compose: dstack's flags and the docker compose file. `key_provider` also needs
`kms_enabled` to be `true`. A `pre_launch_script` or `init_script` is measured, but what it fetches is not, so read any
you find. The second command prints the lines of the compose file the two compose checks turn on, without comments:

```sh
jq -r .appCompose $E | jq -c '{kms_enabled, allowed_envs, pre_launch_script, init_script}'
jq -r .appCompose $E | jq -r .docker_compose_file | grep -nE 'image:|\$|env_file|extends|include|build|SA_DEV' | grep -vE '^[0-9]+: *#'
```

```text
{"kms_enabled":true,"allowed_envs":["CLOUDFLARE_API_TOKEN","SA_ANTHROPIC_API_KEY","SA_EMAIL_API_KEY","SA_EMAIL_WEBHOOK_SECRET","SA_RPC_URL"],"pre_launch_script":null,"init_script":null}
9:    image: shipped-agents.test/shipped-agents:simulator@sha256:08175a2573bef9538884be01d9b5c9a56f4af0724d40a7896c131bf6993f56bd
34:      SA_ANTHROPIC_API_KEY: ${SA_ANTHROPIC_API_KEY}
35:      SA_RPC_URL: ${SA_RPC_URL}
36:      SA_EMAIL_API_KEY: ${SA_EMAIL_API_KEY}
37:      SA_EMAIL_WEBHOOK_SECRET: ${SA_EMAIL_WEBHOOK_SECRET}
50:    image: ghcr.io/dstack-tee/dstack-ingress:2.8@sha256:60e682449534715a2f2e5b72326ca4229209c8e26c931c6f34d27e02200ac086
60:      CLOUDFLARE_API_TOKEN: ${CLOUDFLARE_API_TOKEN}
```

`images_pinned` passes when the file names at least one image and every `image:` is pinned as
`name@sha256:<64 hex>`. `settings_measured` passes when:

- the `shipped-agents` service has an `environment:` block, and `SA_DEV` is absent from it or `0`;
- `allowed_envs` names only secrets a service takes: `SA_ANTHROPIC_API_KEY`, `SA_ANTHROPIC_API_KEY_BACKUP`,
  `SA_RPC_URL`, `SA_RPC_URL_<chainId>`,
  `SA_EMAIL_API_KEY`, `SA_EMAIL_WEBHOOK_SECRET`, `SA_BLOCKED_PAYEES` (or its older name `BLOCKED_PAYEES`) and
  `SA_BLOCKED_WALLETS` for `shipped-agents`, and `CLOUDFLARE_API_TOKEN` for `dstack-ingress`;
- every line that holds `$` or a name `allowed_envs` lists is `NAME: ${NAME}` or `NAME: ${NAME?message}`, in the
  `environment:` of the service that takes that secret (the list form `- NAME=...` fails);
- no `env_file`, `extends`, `include` or `build` key appears anywhere;
- every line is plain YAML: printable ASCII, no `\`, no `&`, `*`, `!`, `|` or `>` outside quotes, no quote or bracket
  left open, and each line a key or a list item.

### Intel's check

Last, the quote against Intel's collateral, with `dcap-qvl` (version 0.7.1 here), which fetches collateral from
Phala's PCCS. Phala's published production quote, kept in the repository, verifies:

```sh
dcap-qvl verify --hex test/fixtures/dstack/phala-quote.hex | jq -c '{status, qe: .qe_status.status, platform: .platform_status.status}'
```

```text
Getting collateral from https://pccs.phala.network...
Quote verified
{"status":"UpToDate","qe":"UpToDate","platform":"UpToDate"}
```

`intel` passes only when `status` is `UpToDate` or `SWHardeningNeeded`. Any other status fails it, whatever `dcap-qvl`
prints on the line before ([TCB status](evidence.md#tcb-status)). A debug TD, or one bound to a service TD, fails too:
the TD attributes above show which. The full JSON also carries the decoded TD report: MRTD, RTMR0 to RTMR3 and the
report data.

The simulator's quote is signed by dstack's test PKI, so `dcap-qvl` refuses it and exits with 1:

```sh
echo $Q | cut -c3- | xxd -r -p > quote.bin && dcap-qvl verify quote.bin
```

```text
Getting collateral from https://pccs.phala.network...
Error: Failed to verify quote
…
```

dstack's own `dstack-verifier` checks the same evidence from the attestation, including the OS image measurements:
run it and `POST /verify` with `{"attestation": "<the document's attestation, hex without 0x>"}`.
Phala's Trust Center shows a CVM at `https://trust.phala.com/app/<appId>` when the guest agent's port 8090 is opened for
it.

## The public ledger's hash chain

Each line's `hash` is keccak256 of the line without `hash`, keys sorted, no whitespace; each `prev` is the line
before's `hash`; `seq` counts from 0; and each line is already in canonical form. This loop prints only a break:

```sh
curl -s $DESK/agents/$ID/ledger.jsonl -o ledger.jsonl
prev=0x0000000000000000000000000000000000000000000000000000000000000000
n=0
while read -r line; do
  [ "$(echo "$line" | jq .seq)" = "$n" ] || echo "seq breaks at line $n"
  [ "$(echo "$line" | jq -r .prev)" = "$prev" ] || echo "prev breaks at $n"
  [ "$(cast keccak "$(echo "$line" | jq -cS 'del(.hash)')")" = "$(echo "$line" | jq -r .hash)" ] || echo "hash breaks at $n"
  [ "$(echo "$line" | jq -cS .)" = "$line" ] || echo "line $n is not canonical"
  prev=$(echo "$line" | jq -r .hash); n=$((n + 1))
done < ledger.jsonl
echo $prev
```

```text
0x4a0f63616c99f5a68fdccc3be3051d9d36e0b6ef790abca6c4072f430f7cd2aa
```

Only the final head printed: no line broke. With one amount changed in a copy of the export (`250000` to `250001` on
line 3), the same loop prints the break before the head:

```text
hash breaks at 2
0x4a0f63616c99f5a68fdccc3be3051d9d36e0b6ef790abca6c4072f430f7cd2aa
```

`jq -cS` matches the canonical form for the values a public ledger holds (whole numbers, booleans, `null`, ASCII
strings).

`chain` also holds each entry to these rules: `agentId` is this agent, `type` is one of the four, and `at` is a whole
number above zero; an `authorized` entry's `amount` is a whole number, its `purpose` and `scope` are 32 bytes of
lowercase hex, as is a `settled` entry's `tx`, and its addresses are checksummed; and every `sent`, `settled` and
`failed` entry refers to an earlier `authorized` entry that no `settled` or `failed` entry has closed yet. These print
only an entry that breaks one:

```sh
jq -r --arg id "$ID" 'def hex32: type == "string" and test("^0x[0-9a-f]{64}$");
  select(.agentId != $id or (.type | IN("authorized", "sent", "settled", "failed") | not) or (.at | type != "number" or . != floor or . <= 0)
    or (.type == "authorized" and ((.amount | test("^[0-9]+$") | not) or (.purpose | hex32 | not) or (.scope | hex32 | not)))
    or (.type == "settled" and (.tx | hex32 | not)))
  | "entry \(.seq) breaks a rule"' ledger.jsonl
jq -rs 'reduce .[] as $e ({}; if $e.type == "authorized" then .[$e.seq | tostring] = "open"
    elif .[$e.ref | tostring] != "open" then .bad += ["entry \($e.seq) refers to \($e.ref), which is not an open payment"]
    elif $e.type == "sent" then . else .[$e.ref | tostring] = "closed" end)
  | .bad // [] | .[]' ledger.jsonl
jq -r 'select(.type == "authorized") | .payee, .asset, .client, .via | values' ledger.jsonl | sort -u | while read -r a; do
  [ "$(cast to-check-sum-address $a)" = "$a" ] || echo "$a is not checksummed"
done
```

They printed nothing.

## The latest checkpoint

Its 32 bytes follow from what it states, and its head is the export's after `count` entries:

```sh
curl -s $DESK/agents/$ID/checkpoints.json | jq .latest > checkpoint.json
cast keccak "$(jq -cS '{format, chainId, identityRegistry, agentId, count, head, ledgerHead, skillCount: .skills.count, skillHead: .skills.head}' checkpoint.json)"
jq -r .data checkpoint.json
sed -n "$(jq .count checkpoint.json)p" ledger.jsonl | jq -r .hash
jq -r .head checkpoint.json
```

```text
0xcde6c9a7997b0d86be2f9732be5bd2e3037d3fa0e002985c6587b66ae27a0a7d
0xcde6c9a7997b0d86be2f9732be5bd2e3037d3fa0e002985c6587b66ae27a0a7d
0x4a0f63616c99f5a68fdccc3be3051d9d36e0b6ef790abca6c4072f430f7cd2aa
0x4a0f63616c99f5a68fdccc3be3051d9d36e0b6ef790abca6c4072f430f7cd2aa
```

Every earlier checkpoint has to name a head the export has, and one over no entries names 32 zero bytes. This loop
prints only one that does not:

```sh
curl -s $DESK/agents/$ID/checkpoints.json -o checkpoints.json
jq -c '.checkpoints[] | [.n, .count, .head]' checkpoints.json | while read -r c; do
  count=$(echo $c | jq '.[1]'); head=$(echo $c | jq -r '.[2]')
  [ "$count" = 0 ] && want=0x0000000000000000000000000000000000000000000000000000000000000000 || want=$(sed -n "${count}p" ledger.jsonl | jq -r .hash)
  [ "$want" = "$head" ] || echo "checkpoint $(echo $c | jq '.[0]') names a head the export does not have"
done
```

It printed nothing, for six checkpoints: one over no entries, made when the agent was new, and one after each of its
five deliveries. A `v1` checkpoint, from before the skill chain, has no `skills`: drop `skillCount` and `skillHead` from
the first command to recompute its bytes.

The skill chain follows from itself the same way, and its head after the checkpoint's `skills.count` lines is the
checkpoint's `skills.head`, or 32 zero bytes for none. The loop prints only a line that breaks; the last two commands
print the chain's head after `skills.count` lines, then the checkpoint's:

```sh
curl -s $DESK/agents/$ID/skills.jsonl -o skills.jsonl
prev=0x0000000000000000000000000000000000000000000000000000000000000000
while read -r line; do
  [ "$(echo "$line" | jq -r .prev)" = "$prev" ] || echo "line $(echo "$line" | jq .n) does not follow"
  [ "$(cast keccak "$(echo "$line" | jq -cS 'del(.hash)')")" = "$(echo "$line" | jq -r .hash)" ] || echo "line $(echo "$line" | jq .n) does not hash to its hash"
  prev=$(echo "$line" | jq -r .hash)
done < skills.jsonl
count=$(jq .skills.count checkpoint.json)
[ "$count" = 0 ] && echo 0x0000000000000000000000000000000000000000000000000000000000000000 || sed -n "${count}p" skills.jsonl | jq -r .hash
jq -r .skills.head checkpoint.json
```

The two hashes are the same. Lines after the first `skills.count` are loads since the checkpoint, which the next one
covers.

Each line's `engagement`, `name` and `skillHash` are then compared with that engagement's terms at
`$DESK/v1/terms/<termsHash>`, as [The skill chain](ledger.md#the-skill-chain) describes.

On a TDX checkpoint, `.attestation.quote` is checked as the evidence's quote is above, with two differences: the
report data is the checkpoint's `data` followed by the `shipped-agents/deliverable` tag, and the event log to replay is
the one inside `.attestation.attestation` (dstack's MessagePack), which `dstack-verifier` decodes. Its `compose-hash`
event has to equal the measurement `runtimeOf` returned, and its `app-id` the evidence's `appId`. A development desk's
checkpoints carry no quote, so these steps did not run here.

## A settled payment

Find the `settled` line whose `ref` is the payment's `seq`, then read its transaction. An ERC-20 `Transfer` log of the
payment's asset has the agent's wallet as its second topic, the payee as its third and the amount as its data:

```sh
jq -c 'select(.type == "settled" and .ref == 2)' ledger.jsonl
jq -c 'select(.seq == 2) | {asset, payee, amount}' ledger.jsonl
TX=$(jq -r 'select(.type == "settled" and .ref == 2) | .tx' ledger.jsonl)
cast receipt $TX --rpc-url $RPC --json | jq -c '.status, (.logs[] | select(.topics[0] == "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef") | {address, from: .topics[1], to: .topics[2], amount: .data})'
```

```text
{"agentId":"26704","at":1796051399,"hash":"0xc45aae03f86700dfdae4fe56a371a993e1e4c673f4eb2045fdf37f84fc86235f","prev":"0x526b58c9688bbd371877d3b9e894807400d392a96cc43a9b0496c29cc6390957","ref":2,"seq":4,"tx":"0x01e849621d26759bf7d87983595113eafd9cf9627bd9988652293519dbc64e32","type":"settled"}
{"asset":"0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168","payee":"0xa3c04a648D4410Bf1C444630BA89CddE1638651D","amount":"250000"}
"0x1"
{"address":"0x5fc5360d0400a0fd4f2af552add042d716f1d168","from":"0x000000000000000000000000f6214ad3ec260c456987415a89a7488b5bdf2542","to":"0x000000000000000000000000a3c04a648d4410bf1c444630ba89cdde1638651d","amount":"0x000000000000000000000000000000000000000000000000000000000003d090"}
```

`0x3d090` is 250000 (`cast to-dec`). Each transfer log backs one entry only. For an ETH payment (`asset` is the zero
address) the transaction itself moves the money: `cast tx $TX from`, `cast tx $TX to` and `cast tx $TX value` give
the sender, the payee and the amount in wei.

The sender has to be the agent's wallet:

```sh
cast call $IDENTITY 'getAgentWallet(uint256)(address)' $ID --rpc-url $RPC
```

```text
0xf6214aD3ec260C456987415A89a7488b5BdF2542
```

An earlier wallet of the agent counts too. Every wallet the agent has had is in the Identity Registry's `MetadataSet`
events for its `agentWallet` key, read from the block the agent's checkpoint list names, as `verify ledger` reads them:

```sh
FROM=$(curl -s $DESK/agents/$ID/checkpoints.json | jq -r .fromBlock)
cast logs --rpc-url $RPC --address $IDENTITY --from-block $FROM \
  'MetadataSet(uint256 indexed agentId, string indexed indexedMetadataKey, string metadataKey, bytes metadataValue)' $ID agentWallet \
  --json | jq -r '.[].data' | while read -r d; do cast decode-abi --input 'f(string,bytes)' $d | tail -1; done
```

```text
0xf6214ad3ec260c456987415a89a7488b5bdf2542
```

A card purchase is sent from the card wallet its entry names in `via`, and a `float` entry records money the agent
received, from any sender.

## The hires and the till

The numbers name the registry they were computed from, the block the desk reads from, the providers and the till. The
first command checks the registry against the one you set at the start. If the numbers name another, the desk computes
its figures from a registry you did not choose, and `verify numbers --registry` fails `registry` for the same reason;
the steps keep yours either way. `verify numbers` reads the registry from the block engagement 1 was opened in when
that is earlier than the desk's block, since no hire can come before engagement 1. The commands below do the same,
starting 20 blocks early because several blocks can share one second:

```sh
curl -s $DESK/numbers.json -o numbers.json
[ "$(jq -r .registry numbers.json | tr A-F a-f)" = "$(echo $REGISTRY | tr A-F a-f)" ] || echo "the numbers are computed from another registry"
FROM=$(jq -r .fromBlock numbers.json); TILL=$(jq -r .till numbers.json)
OPENED=$(cast call $REGISTRY 'getEngagement(uint256)((uint256,address,address,uint64,uint64,uint64,bytes32))' 1 --rpc-url $RPC --json | jq -r '.[0][5]')
FIRST=$(( $(cast find-block $OPENED --rpc-url $RPC) - 20 ))
[ "$FIRST" -lt "$FROM" ] && FROM=$FIRST
jq -c .providers numbers.json
cast logs --rpc-url $RPC --address $REGISTRY --from-block $FROM \
  'EngagementOpened(uint256 indexed engagementId, uint256 indexed agentId, address indexed client, address provider, uint64 start, uint64 end, string termsURI, bytes32 termsHash)' \
  --json | jq -c '.[] | {engagementId: .topics[1], agentId: .topics[2], client: .topics[3], provider: .data[0:66]}'
```

```text
["0x903A58265692Bc7067d47171195365A28484Fe7c"]
{"engagementId":"0x0000000000000000000000000000000000000000000000000000000000000001","agentId":"0x0000000000000000000000000000000000000000000000000000000000006850","client":"0x0000000000000000000000004aeaae928ca597c2ba1a42d124c48ad20cc2de3c","provider":"0x000000000000000000000000903a58265692bc7067d47171195365a28484fe7c"}
{"engagementId":"0x0000000000000000000000000000000000000000000000000000000000000002","agentId":"0x0000000000000000000000000000000000000000000000000000000000006850","client":"0x0000000000000000000000004aeaae928ca597c2ba1a42d124c48ad20cc2de3c","provider":"0x000000000000000000000000903a58265692bc7067d47171195365a28484fe7c"}
{"engagementId":"0x0000000000000000000000000000000000000000000000000000000000000003","agentId":"0x0000000000000000000000000000000000000000000000000000000000006851","client":"0x0000000000000000000000004aeaae928ca597c2ba1a42d124c48ad20cc2de3c","provider":"0x000000000000000000000000903a58265692bc7067d47171195365a28484fe7c"}
…
{"engagementId":"0x0000000000000000000000000000000000000000000000000000000000000006","agentId":"0x0000000000000000000000000000000000000000000000000000000000006850","client":"0x0000000000000000000000001683f8960e02d927978d10a6afb02540b32dfbfa","provider":"0x000000000000000000000000903a58265692bc7067d47171195365a28484fe7c"}
```

The registry check printed nothing: the numbers name the registry set at the start. When `getEngagement(1)` reverts,
no engagement exists yet and there are no hires.

Keep the engagements whose provider is in `providers`: they are the hires, and `/numbers/hires.json` has to list exactly
these, with the same agent (`0x6850` is 26704, `0x6851` the seat agent 26705), client and provider. An engagement for a
team of seats is one hire for each seat: `$DESK/v1/terms/<termsHash>` serves its terms, which hash to the `termsHash` on
chain and list every seat under `seats` with its `agentId` and the hash of its own terms. Every USDG transfer
out of the till has to be a refund or a release the hires export lists:

```sh
cast logs --rpc-url $RPC --address 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168 --from-block $FROM \
  'Transfer(address indexed from, address indexed to, uint256 value)' $TILL --json | jq -c '.[] | {tx: .transactionHash, to: .topics[2]}'
curl -s "$DESK/numbers/hires.json?format=v2" | jq -c '.hires[] | select(.payment) | .moves[] | {kind, to, tx}'
```

```text
{"tx":"0x86c5b1bcf35df5fb5f6bb6e2a674c516b54bd5cf8f935dd62b442f0bd9cc0baf","to":"0x000000000000000000000000c9d63038fb411de641dc9231599052d1d9903209"}
{"tx":"0x7c88d2f4aa77cb75b35cbbc5c2ed67bad84e6a154335879bc355c1dd677a7ae1","to":"0x000000000000000000000000c9d63038fb411de641dc9231599052d1d9903209"}
{"kind":"release","to":"0xC9D63038Fb411De641dC9231599052D1d9903209","tx":"0x86c5b1bcf35df5fb5f6bb6e2a674c516b54bd5cf8f935dd62b442f0bd9cc0baf"}
{"kind":"release","to":"0xC9D63038Fb411De641dC9231599052D1d9903209","tx":"0x7c88d2f4aa77cb75b35cbbc5c2ed67bad84e6a154335879bc355c1dd677a7ae1"}
```

Each payment into the till is checked the same way as a settled payment: its `tx` moves the listed amount of the price's
asset from the payer to the till. Each listed move is a transfer of its amount from the till to its `to`, a refund
goes back to the wallet that paid, and one transfer backs one payment or one move of one hire. The one exception is a
seat taken in a bundle: its `payment.amount` is its own part, and `payment.bundle` gives the bundle's `id` and this
seat's place in it, `part`. The entry with that `id` under `bundles`, beside `hires`, has the bundle's whole payment,
`amount`, with every seat's part in `parts`. The parts add up to the amount; each seat claims exactly the part at its place, and no other seat claims it; every seat of the bundle is one
client's; and one transfer of the amount from the payer to the till backs them all. A part no seat claims is one whose
engagement was never recorded, and its money went back to the payer.

## A job's outcome on Shipped's registry

A job's outcome is `getDeed(<jobId>)` on Shipped's job registry (`ShippedDeeds`), `0xD5Da523ee49CB7Fe855B0C6fa38707190A9D531F`:
its creator, its status (4 is settled), its `ruling` (1 or 7 accepted, 2 rejected, 5 conceded, 6 silence), its
`remainderBps` (the agent's share, in basis points), who ruled, `terms.refundTo` (the client) and the job's amount. The
amount is the `amount=` in the line `[shipped-job:1 amount=… bond=…]` that ends the terms' milestone text, written when
the job was opened; a milestone without that line counts as zero.

```sh
DEEDS=0xD5Da523ee49CB7Fe855B0C6fa38707190A9D531F
SIG='getDeed(uint256)((address,uint8,uint8,uint16,uint16,bool,uint64,uint64,uint64,uint64,uint64,uint64,address,address,uint256,(string,string,address,uint8,address,uint64,address,address,address,address,bytes,address,uint16,uint16,bool,uint32,uint32,uint32,uint32,uint128,uint128,address[])))'
cast call $DEEDS "$SIG" 11 --rpc-url $RPC --json | jq -c '.[0] | {creator: .[0], status: .[1], ruling: .[2], remainderBps: .[3], ruledBy: .[12], refundTo: .[15][11], amount: (.[15][1] | capture("amount=(?<a>[0-9]+) bond=") | .a)}'
```

```text
{"creator":"0xf6214aD3ec260C456987415A89a7488b5BdF2542","status":4,"ruling":1,"remainderBps":10000,"ruledBy":"0xF40Ba87aAB94fA1210A881a8d35dD93eb4973597","refundTo":"0x4AEAae928ca597C2BA1a42D124c48aD20cC2De3C","amount":"…"}
```

The amount is cut here, since it is the job's price. The job id is the hire's `job.id` in `/numbers/hires.json`.
`verify numbers` checks that the deed exists, that `refundTo` is the hire's client, and that the creator is a wallet
the hire's agent had: the hire's `agentWallet` or one its `MetadataSet` events set (the `cast logs` query in
[A settled payment](#a-settled-payment), from the block the numbers start at). Here the creator is the hire's
`agentWallet`, `0xf6214aD3ec260C456987415A89a7488b5BdF2542`.
[verify numbers](numbers.md#the-figures-and-their-methods) explains how each outcome counts.

## The remaining checks

These checks compare one value with another, with the commands above or one `cast call`:

| Check | Passes when |
| --- | --- |
| `agent`, `provider`, `wallet` | `ownerOf(agentId)` and `getAgentWallet(agentId)` on the Identity Registry and `providerOf(agentId)` on the Engagement Registry are not the zero address |
| `age` | `setAt` is at most 30 days before the time of the latest block (`cast block latest -f timestamp`) |
| `format`, `subject` | The document's `format` is `shipped-agents/runtime-evidence/v1`, its `chainId` is 4663, and its `identityRegistry`, `agentId` and `agentWallet` are `$IDENTITY`, `$ID` and `$WALLET` |
| `attested` | `type` is `tdx` and the document has a quote |
| `allowed`, `app_pinned`, `kms_pinned`, `os_pinned`, `boot_pinned` | The measured compose hash, app id, key provider id, OS image and MRTD with RTMR0 to RTMR2 are among the values you trust ([Pins and where each value comes from](evidence.md#pins-and-where-each-value-comes-from)) |
| `checkpoint_format`, `checkpoint_subject` | The latest checkpoint's `format` is `shipped-agents/ledger-checkpoint/v2` (or `v1`, from before the skill chain, which has no `skills`), `count` is a whole number, `head` and `ledgerHead` are 32 bytes of lowercase hex, `chainId` is 4663, `identityRegistry` is `$IDENTITY` and `agentId` is `$ID` |
| `chain` (numbers) | `cast chain-id --rpc-url $RPC` is the numbers' `chainId` |
| `ledgers_complete`, `ledgers` | Every agent hired on chain has an entry in the numbers' `ledgers`, and each of those ledgers passes the ledger steps above |
| The figures | Recomputed from the hires, the jobs and the ledgers with the methods in [verify numbers](numbers.md#the-figures-and-their-methods), they equal each figure's `value` in `/numbers.json` |
