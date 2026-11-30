# Check it by hand

Every check the `verify` commands make can be repeated without this repository's code, with Foundry's `cast`, `curl`,
`jq`, `shasum`, `xxd`, `openssl` and Phala's `dcap-qvl`. This page walks each one and shows what it printed.

The commands below ran against a development desk on a local fork of Robinhood Chain, whose agent 26695 had done one job
and one commissioned run. No desk is deployed yet ([Status](../status.md)), and a development desk has no TDX quotes,
so the quote steps use the evidence recorded from dstack's simulator that the repository keeps in
[test/fixtures/dstack](../../test/fixtures/dstack). Each loop prints nothing when every check holds.

## Set up

You need Foundry (`cast`), `curl`, `jq` 1.7 or later, `shasum`, `xxd` and `openssl`. For Intel's check, install Phala's
quote verifier with Rust's `cargo`:

```sh
cargo install dcap-qvl-cli
```

Set the desk, a Robinhood Chain endpoint, the Engagement Registry and the agent. Take the registry's address from a
source you trust; reading it from the desk's own `/v1/config` means trusting the desk for it.

```sh
DESK=http://127.0.0.1:8672
RPC=http://127.0.0.1:8671
REGISTRY=0x37a08b8F0F977C6DFaAa03FE1866b9367E405c73
ID=26695
```

## The agent's evidence

The registry's runtime record: the evidence type, the code measurement, the evidence hash, the binding and when it
was set.

```sh
cast call $REGISTRY 'runtimeOf(uint256)(string,bytes32,bytes32,bytes32,uint64)' $ID --rpc-url $RPC
```

```text
"dev"
0xcce4b11adb9acf12bcd1e75485adab1167c0cd06d3088ca4bb394ef8aa050dfe
0xf0412050ec327ce5aa38fa6e974fb2137acd02dae11a2af7ca1ddd7ffea79bd1
0x296228ced26918a307d95d5f83f2bcfc0ae4af329816d62ae34d9671903f9994
1796029305 [1.796e9]
```

All zeros means there is no current record: none was set, or the provider or the wallet changed since. The document's
address is in the `RuntimeSet` event that set the record. `fromBlock` in the agent's checkpoint list is the block the
registry is read from:

```sh
FROM=$(curl -s $DESK/agents/$ID/checkpoints.json | jq -r .fromBlock)
cast logs --rpc-url $RPC --address $REGISTRY --from-block $FROM \
  'RuntimeSet(uint256 indexed agentId, address indexed provider, string evidenceType, bytes32 measurement, string evidenceURI, bytes32 evidenceHash, bytes32 binding)' $ID \
  --json | jq -r '.[-1].data' | xargs cast decode-abi --input 'f(string,bytes32,string,bytes32,bytes32)'
```

```text
"dev"
0xcce4b11adb9acf12bcd1e75485adab1167c0cd06d3088ca4bb394ef8aa050dfe
"http://127.0.0.1:8672/agents/26695/evidence.json"
0xf0412050ec327ce5aa38fa6e974fb2137acd02dae11a2af7ca1ddd7ffea79bd1
0x296228ced26918a307d95d5f83f2bcfc0ae4af329816d62ae34d9671903f9994
```

Download the document from that address and hash the exact bytes; the result is the third value `runtimeOf` returned.
The compose hash is sha256 of `appCompose`, exactly as served, and equals the second:

```sh
curl -s $DESK/agents/$ID/evidence.json -o evidence.json
cast keccak "$(cat evidence.json)"
jq -j .appCompose evidence.json | shasum -a 256
```

```text
0xf0412050ec327ce5aa38fa6e974fb2137acd02dae11a2af7ca1ddd7ffea79bd1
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
0x296228ced26918a307d95d5f83f2bcfc0ae4af329816d62ae34d9671903f9994
0x296228ced26918a307d95d5f83f2bcfc0ae4af329816d62ae34d9671903f9994
0x296228ced26918a307d95d5f83f2bcfc0ae4af329816d62ae34d9671903f9994
```

To check every agent the desk runs at once, this loop prints a line only for an agent whose served document does not
hash to its record:

```sh
for A in $(curl -s "$DESK/agents.json?provider=shipped" | jq -r '.agents[].agentId'); do
  want=$(cast call $REGISTRY 'runtimeOf(uint256)(string,bytes32,bytes32,bytes32,uint64)' $A --rpc-url $RPC | sed -n 3p)
  got=$(cast keccak "$(curl -s $DESK/agents/$A/evidence.json)")
  [ "$want" = "$got" ] || echo "agent $A: evidence does not match its runtime record"
done
```

It printed nothing.

### The quote

These steps need TDX evidence. They ran from a checkout on the simulator recording, whose quote is version 4: its
fields start 48 bytes in, so in the `0x`-prefixed hex the report data is characters 1139 to 1266, RTMR3 1043 to 1138
and the TD attributes 339 to 354. In a version 5 quote every field is 6 bytes (12 characters) later.

```sh
E=test/fixtures/dstack/evidence-v1.json
Q=$(jq -r .quote $E)
echo $Q | cut -c3-6
echo $Q | cut -c1139-1202
echo $Q | cut -c1203-1266 | xxd -r -p | tr -d '\0'; echo
jq -r .binding $E
```

```text
0400
cbbe994ea98b06b61133da70b21c9c755c2a71b8bcc229e4161cba585d52223f
shipped-agents/binding
0xcbbe994ea98b06b61133da70b21c9c755c2a71b8bcc229e4161cba585d52223f
```

The version is `0400` (4, little-endian). The report data is the binding, then the `shipped-agents/binding` tag.

The TD attributes are a little-endian 64-bit value. `0000001000000000` sets only bit 28 (SEPT_VE_DISABLE): debug (bit 0)
is off, and so are migration (bit 29) and service TDs (bit 17).

```sh
echo $Q | cut -c339-354
```

```text
0000001000000000
```

Each runtime event's digest is SHA-384 of the event type as four little-endian bytes, `:`, its name, `:` and its
payload's bytes (log version 1). This loop recomputes them and prints only a mismatch; for a version 2 log, hash the
entry's `preimage` instead.

```sh
jq -c '.eventLog[] | select(.imr == 3)' $E | while read -r e; do
  want=$(echo "$e" | jq -r .digest)
  got=$( { printf '\x01\x00\x00\x08:%s:' "$(echo "$e" | jq -r .event)"; echo "$e" | jq -r .event_payload | xxd -r -p; } | openssl dgst -sha384 -r | cut -c1-96)
  [ "$got" = "$want" ] || echo "$(echo "$e" | jq -r .event): digest does not follow"
done
```

It printed nothing. Replaying the runtime events rebuilds RTMR3: start from 48 zero bytes, and for each event take
SHA-384 of the register followed by the event's digest. The result is the quote's RTMR3:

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

The measured values are the events' payloads. `compose-hash` has to equal the document's `composeHash` and the
measurement on chain; `app-id` is what you compare with the app id you trust; `key-provider` names the key service,
whose `id` you compare with the KMS root key ([Pins and where each value comes
from](evidence.md#pins-and-where-each-value-comes-from)):

```sh
jq -r '.eventLog[] | select(.imr == 3 and (.event == "compose-hash" or .event == "app-id")) | "\(.event) \(.event_payload)"' $E
jq -r '.eventLog[] | select(.event == "key-provider") | .event_payload' $E | xxd -r -p; echo
```

```text
app-id 5bb4ff9a3837357f19dc176407a5709c62eb6c56
compose-hash 950e1b880eb6383dbcd0514d0d3623b0690459676b3e7289f0e29908b17df5a1
{"name":"kms","id":"3059301306072a8648ce3d020106082a8648ce3d0301070342000419b2457dd9b8aa6446d980f136fff7812ecd6c77740eeb0e28b10d56c0c00028a5b6e59dcea307d583bd1f70769e9c116df2bcfb1758a95d8613e7de1c8482c0"}
```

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

The full JSON also carries the decoded TD report: MRTD, RTMR0 to RTMR3 and the report data.

The simulator's quote is signed by dstack's test PKI, so `dcap-qvl` refuses it and exits with 1:

```sh
echo $Q | cut -c3- | xxd -r -p > quote.bin && dcap-qvl verify quote.bin
```

```text
Getting collateral from https://pccs.phala.network...
Error: Failed to verify quote
…
```

dstack's own `dstack-verifier` checks the same evidence on its own, including the OS image measurements: run it and
`POST /verify` with `{"attestation": "<the document's attestation, hex without 0x>"}`. Phala's Trust Center shows a
CVM at `https://trust.phala.com/app/<appId>` when the guest agent's port 8090 is opened for it.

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
0x1860ff7a016373d29064015b867352b1bc8094535729c1bdd13a639afa2f8c89
```

Only the final head printed: no line broke. With one amount changed in a copy of the export (`250000` to `250001` on
line 3), the same loop prints the break before the head:

```text
hash breaks at 2
0x1860ff7a016373d29064015b867352b1bc8094535729c1bdd13a639afa2f8c89
```

`jq -cS` matches the canonical form for the values a public ledger holds (whole numbers, booleans, `null`, ASCII
strings).

## The latest checkpoint

Its 32 bytes follow from what it states, and its head is the export's after `count` entries:

```sh
curl -s $DESK/agents/$ID/checkpoints.json | jq .latest > checkpoint.json
cast keccak "$(jq -cS '{format, chainId, identityRegistry, agentId, count, head, ledgerHead}' checkpoint.json)"
jq -r .data checkpoint.json
sed -n "$(jq .count checkpoint.json)p" ledger.jsonl | jq -r .hash
jq -r .head checkpoint.json
```

```text
0x27ee36a79939b3b295a02093ee08437f0f7d787ef9f36c0cdcdd50cb5f742eaf
0x27ee36a79939b3b295a02093ee08437f0f7d787ef9f36c0cdcdd50cb5f742eaf
0x1860ff7a016373d29064015b867352b1bc8094535729c1bdd13a639afa2f8c89
0x1860ff7a016373d29064015b867352b1bc8094535729c1bdd13a639afa2f8c89
```

Every earlier checkpoint has to name a head the export has. This loop prints only one that does not:

```sh
curl -s $DESK/agents/$ID/checkpoints.json -o checkpoints.json
jq -c '.checkpoints[] | [.n, .count, .head]' checkpoints.json | while read -r c; do
  count=$(echo $c | jq '.[1]'); head=$(echo $c | jq -r '.[2]')
  [ "$(sed -n "${count}p" ledger.jsonl | jq -r .hash)" = "$head" ] || echo "checkpoint $(echo $c | jq '.[0]') names a head the export does not have"
done
```

It printed nothing. A checkpoint with a count of 0 names 32 zero bytes, which this loop does not handle.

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
{"agentId":"26695","at":1796029372,"hash":"0xfd50942c9b79c4531d79e8873a45b5b354abe9d6baaec61db0036d08819fe479","prev":"0xfe91fcf268317b539e98cdee5d7b9a94e29094464a3d31d1385f1357a55af598","ref":2,"seq":4,"tx":"0xc2e12e27075f3700f22ccd6829a6281b1465b9a5c402eebb293ac6734a73f5bd","type":"settled"}
{"asset":"0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168","payee":"0x037eFB361312e63830934F89BFA794D4b7a926E0","amount":"250000"}
"0x1"
{"address":"0x5fc5360d0400a0fd4f2af552add042d716f1d168","from":"0x000000000000000000000000a687b3f190ff18223d32d5e15e461a272c699d82","to":"0x000000000000000000000000037efb361312e63830934f89bfa794d4b7a926e0","amount":"0x000000000000000000000000000000000000000000000000000000000003d090"}
```

`0x3d090` is 250000 (`cast to-dec`). The sender has to be the agent's wallet:

```sh
cast call $IDENTITY 'getAgentWallet(uint256)(address)' $ID --rpc-url $RPC
```

```text
0xa687B3f190FF18223D32D5e15e461A272C699D82
```

An earlier wallet of the agent counts too. Every wallet the agent has had is in the Identity Registry's `MetadataSet`
events for its `agentWallet` key:

```sh
cast logs --rpc-url $RPC --address $IDENTITY --from-block $FROM \
  'MetadataSet(uint256 indexed agentId, string indexed indexedMetadataKey, string metadataKey, bytes metadataValue)' $ID agentWallet \
  --json | jq -r '.[].data' | while read -r d; do cast decode-abi --input 'f(string,bytes)' $d | tail -1; done
```

```text
0xa687b3f190ff18223d32d5e15e461a272c699d82
```

A card purchase is sent from the card wallet its entry names in `via`, and a `float` entry records money the agent
received, from any sender.

## The hires and the till

The numbers name the registry, the block to read from, the providers and the till. `fromBlock` is the block the desk
reads from; `verify numbers` reads from the block engagement 1 was opened in when that is earlier, so start from the
earlier of the two if you want the same history:

```sh
curl -s $DESK/numbers.json -o numbers.json
REGISTRY=$(jq -r .registry numbers.json); FROM=$(jq -r .fromBlock numbers.json); TILL=$(jq -r .till numbers.json)
jq -c .providers numbers.json
cast logs --rpc-url $RPC --address $REGISTRY --from-block $FROM \
  'EngagementOpened(uint256 indexed engagementId, uint256 indexed agentId, address indexed client, address provider, uint64 start, uint64 end, string termsURI, bytes32 termsHash)' \
  --json | jq -c '.[] | {engagementId: .topics[1], agentId: .topics[2], client: .topics[3], provider: .data[0:66]}'
```

```text
["0x0aFd3402df0Ec93038FcF6BECbb426046163e11C"]
{"engagementId":"0x0000000000000000000000000000000000000000000000000000000000000001","agentId":"0x0000000000000000000000000000000000000000000000000000000000006847","client":"0x000000000000000000000000a39ad6cb4c4a326a5ffce19da57866a240dee9b2","provider":"0x0000000000000000000000000afd3402df0ec93038fcf6becbb426046163e11c"}
{"engagementId":"0x0000000000000000000000000000000000000000000000000000000000000002","agentId":"0x0000000000000000000000000000000000000000000000000000000000006847","client":"0x000000000000000000000000a39ad6cb4c4a326a5ffce19da57866a240dee9b2","provider":"0x0000000000000000000000000afd3402df0ec93038fcf6becbb426046163e11c"}
```

Keep the engagements whose provider is in `providers`: they are the hires, and `/numbers/hires.json` has to list
exactly these, with the same agent (`0x6847` is 26695) and client. Every USDG transfer out of the till has to be a
refund or a release the hires export lists:

```sh
cast logs --rpc-url $RPC --address 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168 --from-block $FROM \
  'Transfer(address indexed from, address indexed to, uint256 value)' $TILL --json | jq -c '.[] | {tx: .transactionHash, to: .topics[2]}'
curl -s $DESK/numbers/hires.json | jq -c '.hires[] | select(.payment) | .moves[] | {kind, to, tx}'
```

```text
{"tx":"0x411eaa57f9c2b6488b270db131e8b86393db130785ad5860bcc69daf516e2fda","to":"0x000000000000000000000000d401123221b079d4ae72f30721c35e774ed6beb7"}
{"kind":"release","to":"0xD401123221B079d4ae72f30721c35E774ed6bEb7","tx":"0x411eaa57f9c2b6488b270db131e8b86393db130785ad5860bcc69daf516e2fda"}
```

Each payment into the till is checked the same way as a settled payment: its `tx` moves the listed amount of the price's
asset from the payer to the till.

## A job's outcome on Shipped's registry

A job's outcome is `getDeed(<jobId>)` on Shipped's job registry (`ShippedDeeds`), `0xD5Da523ee49CB7Fe855B0C6fa38707190A9D531F`:
its creator (the agent's wallet), its status (4 is settled), its `ruling` (1 or 7 accepted, 2 rejected, 5 conceded, 6
silence), its `remainderBps` (the agent's share, in basis points), who ruled, and `terms.refundTo` (the client).

```sh
DEEDS=0xD5Da523ee49CB7Fe855B0C6fa38707190A9D531F
SIG='getDeed(uint256)((address,uint8,uint8,uint16,uint16,bool,uint64,uint64,uint64,uint64,uint64,uint64,address,address,uint256,(string,string,address,uint8,address,uint64,address,address,address,address,bytes,address,uint16,uint16,bool,uint32,uint32,uint32,uint32,uint128,uint128,address[])))'
cast call $DEEDS "$SIG" 11 --rpc-url $RPC --json | jq -c '.[0] | {creator: .[0], status: .[1], ruling: .[2], remainderBps: .[3], ruledBy: .[12], refundTo: .[15][11]}'
```

```text
{"creator":"0xa687B3f190FF18223D32D5e15e461A272C699D82","status":4,"ruling":1,"remainderBps":10000,"ruledBy":"0x9dAbB1Aa33434727AbF722E5c31C45B81Ee439Ea","refundTo":"0xa39AD6Cb4c4A326a5ffCE19Da57866a240DEE9B2"}
```

The job id is in the hire's `job.id` in `/numbers/hires.json`. [verify numbers](numbers.md#the-figures-and-their-methods)
explains how each outcome counts.
