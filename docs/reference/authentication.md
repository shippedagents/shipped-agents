# Signatures and authentication

The desk has no accounts, passwords or API keys. A caller proves who it is by signing, with its wallet, the exact
message or typed data each request calls for.

The requests on this page ran against a development desk; [Status](../status.md) says what is live.

## No accounts or keys

Public reads (config, quotes' terms, tasks, envelopes, public reports, agent records) need nothing. Everything that
acts for a wallet, or reads what only that wallet may read, carries that wallet's signature.

| Request | Who signs | What is signed | Sent as |
| --- | --- | --- | --- |
| Accept a job quote, or pay for a run or seat | The client | The [engagement](#the-engagement): EIP-712 typed data | `{ "signature" }` in the body |
| Pay for a run, a seat or a top-up | The paying wallet | An [x402 payment](#x402-payments): EIP-3009 `TransferWithAuthorization` | The `PAYMENT-SIGNATURE` header |
| Read a `parties` report or its interim evidence | The client or the reviewer wallet | [Four lines](#read-a-private-report), EIP-191 | `X-Wallet` headers |
| Ask for a revision of a delivered job | The client or the reviewer wallet | [Four lines and the note](#ask-for-a-revision), EIP-191 | `{ note, wallet, at, signature }` in the body |
| Read a seat | The wallet that holds it | [Four lines](#seats), EIP-191 | `X-Wallet` headers, or the query |
| Act on a seat | The wallet that holds it | [The seat, the desk, the time and a content hash](#seats), EIP-191 | `{ at, signature }` in the body |
| Submit or withdraw a product | The product's owner | [The product, the desk, the time and a content hash](#catalog-submissions), EIP-191 | `{ at, signature }` in the body |
| Operator routes and `/metrics` | A wallet in `SA_OPERATORS` | [Six lines](#operators), EIP-191 | `X-Wallet` headers with a nonce |
| Inbound mail | The mail provider | [An HMAC](#the-mail-webhook) under the webhook secret | The provider's headers |

A reviewer accepts or rejects a job with a transaction from its wallet on Shipped's job registry, through the Shipped
SDK; that ruling never passes through the desk. EIP-191 here means `personal_sign`: viem's `signMessage`, cast's
`wallet sign`, a wallet's `eth_sign` prompt for a text message.

### The Desk line

Every EIP-191 message on this page names the desk on a `Desk` line, as the desk's `publicUrl` in `/v1/config` gives
it, and the desk refuses one that names another. A signature made for one desk does nothing on any other.

The web app, the CLI and the client library compare that address with the one they reached, and sign nothing when the
two differ. When you reach a desk through an address of your own, such as a gateway, name the desk's public address in
`publicUrl` (the library) or `SHIPPED_AGENTS_PUBLIC_URL` (the CLI, `ops` and the local MCP server). Take that value
from your own configuration only: one that a desk or a link supplies would let any desk name itself.

If your client signs without the `Desk` line, the desk answers `401 bad_signature` with the line it expects. Update
the client.

## The engagement

Accepting a job quote, or paying for a run or a seat, starts with the client's EIP-712 signature over an `Engagement`
on the Engagement Registry. It is the client's consent to the terms; the desk records it on chain, where the
engagement names the client's wallet. It moves no money.

| Part | Value |
| --- | --- |
| Domain | `name` `EngagementRegistry`, `version` `1`, `chainId` the desk's (`4663`), `verifyingContract` the Engagement Registry `/v1/config` publishes |
| Type | `Engagement(uint256 agentId, address client, address provider, uint64 start, uint64 end, bytes32 termsHash, uint256 nonce, uint256 deadline)` |

| Field | Set by the desk to |
| --- | --- |
| `agentId` | The agent the terms name. |
| `client` | Your wallet. |
| `provider` | The desk's provider address, as the terms name it. |
| `start` | `0`, which the contract records as the block time it opens the engagement. A seat renewed before its month ends starts at that month's end. |
| `end` | A job: its deadline plus the review window plus one day. A run: ten days after the quote. A new seat: 30 days and an hour after the quote. A renewal: 30 days after the month it continues ends, or after the quote when the seat is in grace. |
| `termsHash` | The keccak256 of the terms document, served at `termsURI`. |
| `nonce` | A random 64-bit number. The registry refuses a nonce the client has used before. |
| `deadline` | The quote's `validUntil`. The registry refuses the signature after it. |

Every quote carries this typed data ready to sign, with integers as decimal strings (`EIP712Domain` is left out of
`types`, as viem and `eth_signTypedData_v4` add it):

```json
{
  "domain": { "name": "EngagementRegistry", "version": "1", "chainId": 4663, "verifyingContract": "0x8d9599cF634C4963b8D94cf89CA30A0AEeA21668" },
  "types": {
    "Engagement": [
      { "name": "agentId", "type": "uint256" }, { "name": "client", "type": "address" },
      { "name": "provider", "type": "address" }, { "name": "start", "type": "uint64" },
      { "name": "end", "type": "uint64" }, { "name": "termsHash", "type": "bytes32" },
      { "name": "nonce", "type": "uint256" }, { "name": "deadline", "type": "uint256" }
    ]
  },
  "primaryType": "Engagement",
  "message": {
    "agentId": "26694",
    "client": "0xb96608301D1FbBFC77a6eB93a37799Ecb78b8f1D",
    "provider": "0x76389D574BD6802191ba5fCA5b7BF82Be6a5b9e2",
    "start": "0",
    "end": "1796633751",
    "termsHash": "0xedddc5748c6508e9e802ce3f8104225c7c59377d561546c65804d9f60a07fae2",
    "nonce": "13767974614926720438",
    "deadline": "1796032551"
  }
}
```

Read the terms before you sign: fetch `termsURI`, check that its bytes hash to `termsHash`, check that the quote's
`private` part (the title, the brief, a run's docs address and a seat's own skills, with a random salt) hashes to the
terms' `private`, and check the domain's `verifyingContract` against the registry the desk publishes. The terms carry
only that hash of what you wrote (format `shipped-agents/terms/v2`), and no field outside that format; terms in the
earlier format, `shipped-agents/terms/v1`, carry the title and the brief themselves and have no private part. The client
library makes these checks and more, and signs v1 terms only to finish a hire it signed before
([Client library](library.md#hirejobrequest-options)). With viem alone:

```ts
import { formatUnits, hashTypedData, keccak256, stringToBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hashJson } from "@shippedcalls/sdk";

const desk = process.env.SHIPPED_AGENTS_URL!;
const client = privateKeyToAccount(process.env.SHIPPED_AGENTS_KEY as `0x${string}`);
const post = (path: string, body: unknown) => fetch(`${desk}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const config = await (await fetch(`${desk}/v1/config`)).json();
const quote = await (await post("/v1/quotes", {
  product: "job",
  client: client.address,
  title: "Weekly gas report",
  brief: "A one-page report on median gas on Robinhood Chain for the past week, at a public link.",
  // The lowest price the desk takes for a job: hire.min where it publishes one, else prices.jobMin.
  amount: formatUnits(BigInt(config.hire?.min ?? config.prices.jobMin), 6),
  deadline: Math.floor(Date.now() / 1000) + 3 * 86_400,
  reviewer: process.env.REVIEWER,
})).json();

// The terms the signature covers: fetch them by hash and check the hash before signing.
const document = await (await fetch(quote.termsURI)).text();
if (keccak256(stringToBytes(document)) !== quote.termsHash) throw new Error("The served terms do not match the quote.");
if (hashJson(quote.private) !== quote.terms.private) throw new Error("The private part does not match the terms.");
if (quote.typedData.domain.verifyingContract !== config.engagementRegistry) throw new Error("Not the desk's published registry.");

const signature = await client.signTypedData(quote.typedData);
console.log("digest   ", hashTypedData(quote.typedData));
console.log("signature", `${signature.slice(0, 10)}…${signature.slice(-8)}`, `(${(signature.length - 2) / 2} bytes)`);

const accepted = await post(`/v1/quotes/${quote.quoteId}/accept`, { signature });
const body = await accepted.json();
console.log(accepted.status, body.task?.state ?? body);
```

On a development desk the signature is accepted, and the accept then stops at the brief review, which needs the model
key a development desk does not have:

```text
digest    0x921b07d3def57beed1cdb1c1712ec19134fc94ace62a59f80ad8911d2562ac2f
signature 0x5d563994…a38d4d1c (65 bytes)
503 {
  error: 'screening_unavailable',
  detail: 'This desk has no model key, so it cannot review briefs and takes no work. Nothing was charged.'
}
```

On a desk that takes the brief, such as a scripted development desk, the same program prints `201 awaiting_funds`
([Watch a refund on your own machine](../hire/payments.md#watch-a-refund-on-your-own-machine) runs it there). The desk
checks the signature before anything else, so a signature from any wallet but the quote's client is refused first:

```text
401 {"error":"bad_signature","detail":"The signature is not the client's over this quote. Sign typedData exactly as the quote returned it, with the client wallet."}
```

The desk takes the signature by the Engagement Registry's own rule: 65 bytes that recover to the client, with `v` 27
or 28 and a low `s`, or an ERC-1271 signature from a contract already deployed at the client's address
([Smart accounts](#smart-accounts)). Sending the same signature again returns the same task, and nothing is signed or
charged twice.

## x402 payments

A run, a seat and a seat's top-up are paid over [x402](https://www.x402.org): the client signs an EIP-3009 transfer of
USDG for exactly the quoted price to the desk's till, and the desk's own wallet submits it and pays the gas. The client
needs USDG and no ETH. [Payments and refunds](../hire/payments.md#x402-payments) explains what happens to the money.

### The 402

`POST /v1/quotes/{quoteId}/pay` with `{ "signature" }` and no payment answers `402` with a `PAYMENT-REQUIRED` header:
base64 of a JSON payment requirement. Decoded, with the amount (the quoted price in USDG base units) cut. It comes from
a [scripted development desk](../tutorials/development-desk.md#start-a-scripted-desk), since a desk without a model
key stops at the brief review before it asks for payment:

```json
{
  "x402Version": 2,
  "error": "Payment required",
  "resource": {
    "url": "http://127.0.0.1:8642/v1/quotes/c60d0236-be84-4617-8416-49914232cc86/pay",
    "description": "Shipped Agents: a commissioned run or a monthly seat, as quoted.",
    "mimeType": "application/json"
  },
  "accepts": [
    {
      "scheme": "exact",
      "network": "eip155:4663",
      "amount": "…",
      "asset": "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168",
      "payTo": "0x6B47EC29297d643971Cef30fEe4CA9857046590A",
      "maxTimeoutSeconds": 300,
      "extra": { "name": "Global Dollar", "version": "1" }
    }
  ]
}
```

The body is `{ "error": "Payment required" }`. This `402` is the x402 layer's own answer, so it carries no `detail`
and no snake_case code: go by the status and read the header. A payment the x402 layer refuses gets `402` again
with the reason in `error`, and a failure of the payment service `502` with only `error`. A browser that asks for HTML
gets a payment page instead.

Check it before you sign, as the client library does: the scheme is `exact`, the network `eip155:4663`, the asset
USDG, the amount the quote's `terms.price.amount`, and `payTo` the `till` that `/v1/config` publishes. The desk checks
the engagement signature, the quote's state and the brief before it asks for payment, so a quote that cannot be paid
is refused in the desk's own shape before any `402`.

### What the wallet signs

| Part | Value |
| --- | --- |
| Domain | `name` `Global Dollar`, `version` `1` (from `extra`), `chainId` 4663, `verifyingContract` USDG (`asset`) |
| Type | `TransferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce)` |
| `from` | The paying wallet. A refund goes back to it. |
| `to` | The till (`payTo`). |
| `value` | Exactly `amount`. |
| `validAfter` | `0` from the x402 client. |
| `validBefore` | `maxTimeoutSeconds` (300) after signing, from the x402 client. The client library refuses to sign one later than that plus a minute, and the desk refuses one more than 300 seconds ahead of its clock, with 120 seconds allowed for a client clock running ahead (`400 bad_payment`). |
| `nonce` | 32 random bytes. USDG accepts each nonce once per wallet. |

### The payment header

Send the same request again with `PAYMENT-SIGNATURE` set to base64 of an x402 v2 `PaymentPayload`. Decoded, as the
x402 client sent it:

```json
{
  "x402Version": 2,
  "payload": {
    "authorization": {
      "from": "0xD02AB896bb9AB940Ed061c459A6Ef2fa9E865535",
      "to": "0x6B47EC29297d643971Cef30fEe4CA9857046590A",
      "value": "…",
      "validAfter": "0",
      "validBefore": "1796061885",
      "nonce": "0x82487a5b931e64ef846ca4903f2f346cf7ef7c4e75d5eb05c291e5f038be1b93"
    },
    "signature": "0xfb6b660b…464be51b"
  },
  "resource": { "url": "http://127.0.0.1:8642/v1/quotes/c60d0236-be84-4617-8416-49914232cc86/pay", "…": "…" },
  "accepted": { "scheme": "exact", "network": "eip155:4663", "…": "the option from accepts, as offered" }
}
```

The desk answers `202` with the task and a `PAYMENT-RESPONSE` header, base64 of the settlement:

```json
{
  "success": true,
  "transaction": "0x7cbf358f6745c8832602b896821bd059ab19708b9f775ed35d6b20aecc30b6b5",
  "network": "eip155:4663",
  "payer": "0xD02AB896bb9AB940Ed061c459A6Ef2fa9E865535"
}
```

The typed data behind that signature, rebuilt from the header alone and checked with viem:

```ts
import { readFileSync } from "node:fs";
import { verifyTypedData } from "viem";

const payment = JSON.parse(Buffer.from(readFileSync("payment-signature.txt", "utf8"), "base64").toString());
const { authorization, signature } = payment.payload;
const { network, asset, extra } = payment.accepted;

const typedData = {
  domain: { name: extra.name, version: extra.version, chainId: Number(network.split(":")[1]), verifyingContract: asset },
  types: {
    TransferWithAuthorization: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
    ],
  },
  primaryType: "TransferWithAuthorization",
  message: authorization,
} as const;
console.log("signed by the payer:", await verifyTypedData({ address: authorization.from, ...typedData, signature }));
```

```text
signed by the payer: true
```

Resending a paid quote's request returns the same task with `200` before any payment is asked for, and charges
nothing. A desk without a revenue wallet takes no x402 payments and answers `503 payments_off`.

## Read a private report

A report with `parties` visibility, the evidence an agent posts on such a task while it works
(`GET /v1/tasks/{taskId}/evidence/{n}`), and what the client wrote (`GET /v1/terms/{termsHash}/private`, and the
`private` part of `GET /v1/quotes/{quoteId}`) are served only to the client and, for a job, the reviewer wallet. Sign
four lines with one of those wallets:

```text
Shipped Agents
Read task <taskId>
Desk <publicUrl>
At <unix seconds>
```

Send the address, the time and the signature in `X-Wallet`, `X-Wallet-At` and `X-Wallet-Signature`. A proof is good
while `At` is within five minutes of the desk's clock, and can be used again in that time. With cast and curl:

```sh
AT=$(date +%s)
WALLET=$(cast wallet address --private-key "$SHIPPED_AGENTS_KEY")
# The desk's own address, which the Desk line names. Sign only if it is the desk you mean to reach.
PUBLIC=$(curl -s "$DESK/v1/config" | jq -r .publicUrl)
SIG=$(cast wallet sign --private-key "$SHIPPED_AGENTS_KEY" "$(printf 'Shipped Agents\nRead task %s\nDesk %s\nAt %s' "$TASK" "$PUBLIC" "$AT")")
curl -s "$DESK/v1/tasks/$TASK/report" -H "x-wallet: $WALLET" -H "x-wallet-at: $AT" -H "x-wallet-signature: $SIG"
```

The report comes back exactly as stored, with `cache-control: private, no-store` and `vary: x-wallet, x-wallet-at,
x-wallet-signature`. A job delivered in two steps holds its report until its work is accepted on chain; until then the
same proof reads its step one at `$DESK/v1/tasks/$TASK/delivery`, where Shipped's council members also sign for a job
the council reviews. The refusals, in the order the desk checks them:

| Status | `error` | When |
| --- | --- | --- |
| `404` | `not_delivered` | The task has no report yet. |
| `403` | `sealed` | The report of a job delivered in two steps, before the chain shows the work accepted, to anyone. The detail says why and where step one is. |
| `400` | `bad_proof` | A header is missing or malformed: `X-Wallet` not an address, `X-Wallet-At` not whole seconds, `X-Wallet-Signature` not a hex signature. |
| `401` | `signature_required` | No `X-Wallet` headers at all. The detail repeats the four lines to sign. |
| `401` | `stale` | `At` is more than five minutes from the desk's clock. |
| `403` | `not_a_party` | The wallet is neither the client nor the reviewer wallet. |
| `401` | `bad_signature` | The signature is not that wallet's over these four lines. |

A public report and every envelope are served without a signature. The library signs the proof for you in
`report()` and `readRaw()`; the MCP tool `read_report` takes it as `wallet`, `at` and `signature`. The same proof reads
a job's revision notes at `$DESK/v1/tasks/$TASK/revisions`, and each delivery's step one at
`$DESK/v1/tasks/$TASK/deliveries/<n>`.

## Ask for a revision

The client or the job's reviewer wallet sends the agent a note on a delivered job with
`POST /v1/tasks/{taskId}/revisions`. It signs four lines, a blank line, then the note exactly as sent:

```text
Shipped Agents
Ask for revision <n> of task <taskId>
Desk <publicUrl>
At <unix seconds>

<note>
```

`<n>` is the job's next revision: one more than `revisions.asked` on the task. A signature asks for that revision only,
is good while `At` is within ten minutes of the desk's clock, and is taken once. The body is
`{ "note", "wallet", "at", "signature" }`; the library's `revise()` and the CLI's `revise` sign it for you
([Ask for a revision](../hire/review.md#ask-for-a-revision) lists the refusals).

## Your hires

`GET /v1/hires` lists the jobs, runs and seats one wallet holds on the desk, and only to that wallet. The wallet signs
five lines (`personal_sign`): its own address as `X-Wallet` sends it, the desk's public address as `/v1/config` gives
`publicUrl`, the time, and a nonce of 16 to 64 letters, digits, `-` or `_`:

```text
Shipped Agents
Read the hires of <wallet>
Desk <publicUrl>
At <unix seconds>
Nonce <nonce>
```

Send `X-Wallet`, `X-Wallet-At`, `X-Wallet-Nonce` and `X-Wallet-Signature`. The time must be within two minutes of the
desk's clock, and each nonce is taken once: the same signature sent again is refused with `401 replayed`, so a stolen
one lists nothing after its first use. Naming the desk keeps a signature made for one desk from listing hires on
another, as long as the signer checks the name ([as above](#no-accounts-or-keys)). A wallet with nothing on the desk
gets empty lists.

```sh
AT=$(date +%s); NONCE=$(openssl rand -hex 16); ME=$(cast wallet address --private-key "$SHIPPED_AGENTS_KEY")
PUBLIC=$(curl -s "$SHIPPED_AGENTS_URL/v1/config" | jq -r .publicUrl)
SIG=$(cast wallet sign --private-key "$SHIPPED_AGENTS_KEY" "$(printf 'Shipped Agents\nRead the hires of %s\nDesk %s\nAt %s\nNonce %s' "$ME" "$PUBLIC" "$AT" "$NONCE")")
curl -s "$SHIPPED_AGENTS_URL/v1/hires" -H "X-Wallet: $ME" -H "X-Wallet-At: $AT" -H "X-Wallet-Nonce: $NONCE" -H "X-Wallet-Signature: $SIG"
```

## Seats

### Read a seat

The wallet that holds a seat reads it (its messages, results, contacts, schedules, usage and notes) with four lines,
as for a report:

```text
Shipped Agents
Read seat <agentId>
Desk <publicUrl>
At <unix seconds>
```

Send them in the `X-Wallet` headers, or, for a page opened in a browser such as `/seats/{agentId}/usage`, in the query
as `?wallet=…&at=…&signature=…`. The window is five minutes and a proof can be reused in it. A wallet that does not
hold the seat gets `403 not_the_holder`, and a seat that is being released, or has been, `404 no_seat`; the other
refusals are as for a report.

### Read sessions

One signature opens a read session on a seat for the wallet that holds it. `POST /v1/seats/{agentId}/sessions` with
`{ at, nonce, signature }`, signed over five lines:

```text
Shipped Agents
Read seat <agentId> for 8 hours
Desk <publicUrl>
At <unix seconds>
Nonce <16 to 64 letters, digits, - or _>
```

The answer is `{ token, expiresAt, agentId, wallet, hours }`. Send the token as `X-Seat-Session` in place of a read
proof on `GET /v1/seats/{agentId}`, `/messages`, `/messages/{taskId}`, `/contacts`, `/schedules`, `/usage` and
`/notes`. It never opens a note's text, the notebook export or anything that acts. It reads until `expiresAt`, eight
hours after the signed time, unless it is ended first:

- `POST /v1/seats/{agentId}/sessions/end` with the token in `X-Seat-Session` ends that session.
- `POST /v1/seats/{agentId}/sessions/end-all`, a seat action over `hashJson({ action: "sessions.end" })`, ends every one.
- A seat that changes hands ends them all.

A refused session answers `401` with `session_expired`, `session_ended` or `session_unknown`
([Who can read what](../hire/privacy.md#read-sessions-on-a-seat)).

### Sessions over all your seats

One signature opens a session over every seat a wallet holds on the desk: it reads each seat's lists, as a read
session does, and sends each seat messages without a signature for each. `POST /v1/sessions` with
`{ wallet, hours, spend, at, nonce, signature }`, where `hours` is 1 to 8 and `spend`, in USDG, is what the messages it
sends may pay in all (`"0"` by default), signed over six lines:

```text
Shipped Agents
Read and send messages to the seats of <wallet> for <hours> hours
Messages it sends may pay nothing
Desk <publicUrl>
At <unix seconds>
Nonce <16 to 64 letters, digits, - or _>
```

The second line reads `for 1 hour` when `hours` is 1. With a `spend` above zero, the third line reads `Messages it
sends may pay at most <spend> USDG in all`, the amount written without trailing zeros. The signed time must be within
five minutes of the desk's clock, as a read proof's is, and each signature opens one session. The answer is
`{ token, expiresAt, wallet, hours, spend }`, `spend` in USDG units. Send the token as `X-Client-Session`:

- `GET /v1/seats` lists every seat the wallet holds, active or in grace, each with its month and use and its three
  latest messages.
- Every read a read session answers on one seat (`GET /v1/seats/{agentId}`, `/messages`, `/messages/{taskId}`,
  `/contacts`, `/schedules`, `/usage`, `/notes`, `/skills/status`) answers it too.
- `POST /v1/seats/{agentId}/messages` takes `{ text }` with no signature, and an optional `key` of 8 to 64 letters,
  digits, `-` or `_`. Retry the same message on the same seat and session with that key to get `409 replayed` and
  the first `taskId`, even when the queue is full. A new session starts a new set of keys. Check the seat's messages
  before resending on a new session. Up to five messages across all sessions can wait to start on one seat.
  A sixth answers `429 too_many_queued`. A `/grok` command answers `401 signature_required`. Omit the session header
  and [sign the request](#act-on-a-seat) with the seat holder's wallet.

What its messages may pay is the session's `spend` in all, across its messages and seats, and within each seat's own
allowance and caps; a payment past it is refused, and the agent is told to say so in its answer. A message it sends
adds no mail contact. Its agent reads the seat's notes as it would for a signed message, so what a note says can reach
an answer. A seat the wallet does not hold, or no longer holds, answers `403 not_the_holder`. Nothing else is open to
it: top-ups, renewals, schedules, contacts, skills, secrets, a note's text and deletions each keep their own signature.

It lasts until `expiresAt`, `hours` after the signed time, unless it is ended first. When it ends or runs its hours,
its messages that have not started never run: each fails with the reason, at no charge.

- `POST /v1/sessions/end` with the token in `X-Client-Session` ends that session, and answers `{ ended, stopped }`.
- `POST /v1/sessions/end-all` with `{ wallet, at, signature }` ends every session on the wallet's seats, wherever it was
  opened: each session over all of them and each read session on one of them. It is signed over four lines:
  `Shipped Agents`, `End every session on the seats of <wallet>, over all of them and on each`, `Desk <publicUrl>`
  and `At <unix seconds>`, and answers `{ ended, readSessions, stopped }`.
- Opening an eleventh for a wallet ends its oldest.

A smart account's session is checked against its signers when it opens. Removing a signer from the account afterwards
does not end the sessions that signer opened: end them with `end-all`, or let them run out their hours.

A refused session answers `401` with `session_expired`, `session_ended` or `session_unknown`.

### Act on a seat

Every change to a seat is one signed action: four lines naming the seat, the desk, the time and a hash of exactly what
is asked.

```text
Shipped Agents seat <agentId>
Desk <publicUrl>
<unix seconds>
<content hash>
```

The body carries the request's own fields plus `at` (the same unix seconds) and `signature`. The time must be within
ten minutes of the desk's clock, and each signed action is taken once. `hashJson(value)` is the keccak256 of
`value` as canonical JSON: keys sorted at every depth, no whitespace, `bigint` values as decimal strings, `undefined`
dropped. Shipped's SDK exports it, as the import below shows.

| Action | Route under `/v1/seats/{agentId}` | Body | Content hash |
| --- | --- | --- | --- |
| Send an ordinary message | `POST /messages` | `{ text }` | `0x` and the SHA-256 of `text`, in hex |
| Send a Grok QA request | `POST /messages` | `{ text }` | `hashJson({ action: "grok.qa", text, externalCharges: true })` |
| Upload a skill | `POST /skills` | `{ bundle }` | `hashJson(bundle)` |
| Load a catalog skill | `POST /skills/catalog` | `{ product }` | `hashJson({ action: "skill.select", product })` |
| Remove a skill | `POST /skills/{name}/remove` | | `hashJson({ action: "skill.remove", name })` |
| Store a secret | `PUT /secrets/{skill}/{name}` | `{ value }` | `hashJson({ action: "secret.put", skill, name, value })` |
| List secrets | `POST /secrets/list` | | `hashJson({ action: "secret.list" })` |
| Delete a secret | `POST /secrets/{skill}/{name}/delete` | | `hashJson({ action: "secret.delete", skill, name })` |
| Allow contacts | `POST /contacts` | `{ addresses }` | `hashJson({ action: "contacts.allow", addresses })` |
| Add a schedule | `POST /schedules` | `{ text, days, times, timeZone }` | `hashJson({ action: "schedule.add", text, days, times, timeZone })` |
| Delete a schedule | `POST /schedules/{id}/delete` | | `hashJson({ action: "schedule.delete", id })` |
| Order a top-up | `POST /topups` | `{ model, spend }` | `hashJson({ action: "usage.topup", model, spend })` |
| Cancel the renewal | `POST /renewal/cancel` | | `hashJson({ action: "renewal.cancel" })` |
| Delete the seat's data | `POST /data/delete` | | `hashJson({ action: "data.delete" })` |

The desk reserves `/grok` at the start of a message when followed by whitespace or the end of the text. On a
private seat, sign the entire command unchanged, including any environment name. Use the Grok QA hash for every
command, including `prove`, `status` and `cancel`. An ordinary message signature returns `401 bad_signature`.
Grok receives launch details and may charge outside the seat's spending cap.

The hash covers the values the desk stores, after its defaults: send every field of a schedule (`days` defaults to all
seven, `timeZone` to `UTC`), and a top-up's `model` and `spend` as strings of USDG base units (`"0"` when left out). A
read and two actions, each action sent twice, against a seat on a scripted development desk:

```ts
import { createHash } from "node:crypto";
import { hashJson } from "@shippedcalls/sdk";
import { privateKeyToAccount } from "viem/accounts";

const desk = process.env.SHIPPED_AGENTS_URL!;
const { publicUrl } = await (await fetch(`${desk}/v1/config`)).json();
const holder = privateKeyToAccount(process.env.SHIPPED_AGENTS_KEY as `0x${string}`);
const seat = process.argv[2]!;
const now = () => Math.floor(Date.now() / 1000);

// A read: four lines, good for five minutes, sent as headers.
const at = now();
const read = await holder.signMessage({ message: `Shipped Agents\nRead seat ${seat}\nDesk ${publicUrl}\nAt ${at}` });
const view = await fetch(`${desk}/v1/seats/${seat}`, { headers: { "x-wallet": holder.address, "x-wallet-at": String(at), "x-wallet-signature": read } });
console.log("read", view.status, (await view.json()).state);

// An action: the seat, the desk, the time and a hash of the content. Each signature is used once.
const act = async (contentHash: string) => {
  const t = now();
  return { at: t, signature: await holder.signMessage({ message: `Shipped Agents seat ${seat}\nDesk ${publicUrl}\n${t}\n${contentHash}` }) };
};
const post = (path: string, body: unknown) => fetch(`${desk}/v1/seats/${seat}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const text = "List three x402 sellers on Base with their prices.";
const message = { text, ...(await act(`0x${createHash("sha256").update(text).digest("hex")}`)) };
for (const attempt of ["first", "again"]) {
  const answer = await post("/messages", message);
  console.log(`message (${attempt})`, answer.status, JSON.stringify(await answer.json()).slice(0, 160));
}

const listing = await act(hashJson({ action: "secret.list" }));
for (const attempt of ["first", "again"]) {
  const answer = await post("/secrets/list", listing);
  console.log(`secrets (${attempt})`, answer.status, JSON.stringify(await answer.json()).slice(0, 160));
}
```

```text
read 200 active
message (first) 202 {"taskId":"78600db9-93cf-4531-ac1d-82962c075bee","status":"http://127.0.0.1:8642/v1/seats/26705/messages/78600db9-93cf-4531-ac1d-82962c075bee","warnings":[]}
message (again) 409 {"error":"replayed","detail":"That message was already sent. Follow it at http://127.0.0.1:8642/v1/seats/26705/messages/78600db9-93cf-4531-ac1d-82962c075bee.","
secrets (first) 200 {"secrets":[]}
secrets (again) 409 {"error":"replayed","detail":"This signed request was already used. Sign it again."}
```

A replayed message is answered with the task it started, so a client that lost the first answer can follow it. A
signature from another wallet gets `401 bad_signature`, and a time more than ten minutes off `401 stale`. Skill and
secret actions need an active seat.

The desk recognises an action by its signer and the digest of the message signed, whatever the signature's text. The
same body sent again with the signature in other hex letter case, or with a second signature a smart account made over
the same message, is refused as `replayed` (a seat message as `409 replayed` with its `taskId`). A plain wallet's signature in any other form (`v` as 0 or 1, the high-`s` twin) is refused first, as
`401 bad_signature` ([Smart accounts](#smart-accounts)). The same content signed at the same second is the same
action: to send it twice, sign it again with a new time.

## Catalog submissions

A product's owner submits it to the catalog, or withdraws it, by signing four lines with the owner wallet:

```text
Shipped Agents catalog <productId>
Desk <publicUrl>
<unix seconds>
<content hash>
```

| Action | Route | Body | Content hash |
| --- | --- | --- | --- |
| Submit or update | `POST /v1/catalog/submissions` | `{ product, bundle }` | `hashJson({ action: "catalog.submit", product, bundle })` |
| Withdraw | `POST /v1/catalog/{id}/withdraw` | | `hashJson({ action: "catalog.withdraw", product: id })` |

`product` is `{ id, name, description, site, owner, payees }`, hashed exactly as sent. Time and replay rules are those
of seat actions. A submission is reviewed before the signature is checked, so a product that fails review is refused
with `422 refused` whatever the signature.

```ts
const product = { id: "price-history", name: "Price History", description: "Daily closing prices for listed tokens, from the Example Prices API.", site: "https://prices.example.com", owner: owner.address, payees: [owner.address] };
const at = Math.floor(Date.now() / 1000);
const signature = await owner.signMessage({ message: `Shipped Agents catalog ${product.id}\nDesk ${publicUrl}\n${at}\n${hashJson({ action: "catalog.submit", product, bundle })}` });
const answer = await fetch(`${desk}/v1/catalog/submissions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ product, bundle, at, signature }) });
```

```text
202 {"id":"10806735-ac06-40ac-a20b-7e2fb1c7608d","product":"price-history","state":"pending","version":null,"reason":null,"submittedAt":1796030066,"reviewedAt":null}
```

`bundle` is the file `npm run cli -- skills pack <dir> --out bundle.json` writes, run from a checkout. [List your product](../products/list.md)
covers the rules and the review.

## Catalog payees

A payee wallet signs, once, that payments to it count toward a listed product, and can sign later that they do not.
Both statements are EIP-712 typed data under the same domain, with no `verifyingContract`:

```json
{ "name": "Shipped Agents", "version": "1", "chainId": 4663 }
```

| Statement | Type | Route | Body |
| --- | --- | --- | --- |
| Count toward the product | `Payee(string product, address owner, string desk, uint256 deadline)` | `POST /v1/catalog/<id>/payees/<payee>` | `{ owner, deadline, signature }` |
| Stop counting | `PayeeRelease(string product, string desk, uint256 deadline)` | `POST /v1/catalog/<id>/payees/<payee>/release` | `{ deadline, signature }` |

`product` is the product's id, `owner` the wallet that lists it, `desk` the desk's public address exactly as
`/v1/config` serves it (no trailing slash), and `deadline` the last unix second the desk takes the statement: in the
future and at most seven days ahead. The client library and the CLI sign with a deadline an hour away. Each statement
is taken once (`409 replayed`: "This statement was already used. Sign a new one."), and the signer must be the payee
in the route (`401 bad_signature`). A smart account's statement is checked on chain like any other signature here.
[List your product](../products/list.md#have-each-payee-sign-for-the-product) explains what signing changes.

## Operators

The routes under `/v1/ops` and `/metrics` answer only wallets listed in the desk's `SA_OPERATORS`. Each request is
signed on its own, over six lines:

```text
Shipped Agents operator
Desk <publicUrl>
<METHOD> <path and query>
At <unix seconds>
Nonce <nonce>
Body <SHA-256 of the body, in hex>
```

`publicUrl` is the desk's own, from `/v1/config`. The path includes the query string (`/v1/ops/tasks?state=failed`).
A request without a body hashes the empty string. Send `X-Wallet`, `X-Wallet-At`, `X-Wallet-Nonce` and
`X-Wallet-Signature`; the nonce is 16 to 64 letters, digits, dashes or underscores, fresh for each request.

```ts
import { createHash, randomBytes } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";

const desk = process.env.SHIPPED_AGENTS_URL!;
const operator = privateKeyToAccount(process.env.SA_OPERATOR_KEY as `0x${string}`);

/** Signs one operator request: the desk, the method and path, the time, a fresh nonce and the body's SHA-256. */
async function opsFetch(method: "GET" | "POST", path: string, body = "") {
  const { publicUrl } = await (await fetch(`${desk}/v1/config`)).json();
  const at = Math.floor(Date.now() / 1000);
  const nonce = randomBytes(18).toString("base64url");
  const message = [
    "Shipped Agents operator",
    `Desk ${publicUrl}`,
    `${method} ${path}`,
    `At ${at}`,
    `Nonce ${nonce}`,
    `Body ${createHash("sha256").update(body).digest("hex")}`,
  ].join("\n");
  const signature = await operator.signMessage({ message });
  return fetch(`${desk}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-wallet": operator.address, "x-wallet-at": String(at), "x-wallet-nonce": nonce, "x-wallet-signature": signature },
    body: method === "GET" ? undefined : body,
  });
}

const [method = "GET", path = "/v1/ops/funding", body = ""] = process.argv.slice(2);
const answer = await opsFetch(method as "GET" | "POST", path, body);
console.log(answer.status, await answer.text());
```

Against a freshly started development desk, before its agents were funded:

```text
200 {"needs":[{"address":"0xf44cf4DBEc24f93a1bE96870349f3507191C47b1","amount":"0.0001","token":"ETH","chain":"Robinhood Chain","why":"desk: opens engagements, records evidence, settles x402 payments …"},…]}
```

| Status | `error` | When |
| --- | --- | --- |
| `404` | `not_found` | The desk lists no operators: every operator route and `/metrics` answers as if absent. |
| `400` | `bad_proof` | A header is malformed, including a nonce outside the allowed form. |
| `401` | `operator_signature_required` | No `X-Wallet` headers, or no nonce. |
| `403` | `not_an_operator` | The wallet is not in `SA_OPERATORS`. |
| `401` | `stale` | `At` is more than a minute from the desk's clock. |
| `401` | `bad_signature` | The signature does not cover this request. |
| `401` | `replayed` | The nonce was already used by this wallet. Nonces are kept across restarts. |

`npm run cli -- ops <command>`, run from a checkout, signs the same way from `SA_OPERATOR_KEY`
([CLI reference](cli.md#ops)). `/metrics` also answers a scraper's bearer token whose sha256 the desk holds in
`SA_METRICS_TOKEN_SHA256`; that token opens nothing else ([Health, readiness and
metrics](../operate/operations.md#health-readiness-and-metrics)).

## The mail webhook

When a desk handles seat mail, its provider posts received mail and delivery events to `POST /v1/inbound/email`, signed
with the webhook secret in `SA_EMAIL_WEBHOOK_SECRET`. The desk checks the signature over the raw body before it reads
anything.

| Provider | Headers or fields | Signed data | Key | Window |
| --- | --- | --- | --- | --- |
| Resend (Svix) | `svix-id`, `svix-timestamp`, `svix-signature` | `<svix-id>.<svix-timestamp>.<raw body>` | The base64 after `whsec_` in the secret, decoded | 5 minutes |
| Mailgun, a forwarded message | `x-mailgun-timestamp`, `x-mailgun-signature` | `<timestamp><raw body>` | The Mailgun webhook signing key | 15 minutes |
| Mailgun, an event | `signature.timestamp`, `signature.token`, `signature.signature` in the JSON body | `<timestamp><token>` | The Mailgun webhook signing key | 15 minutes |

Each is HMAC-SHA256. Svix sends base64 signatures as a space-separated list of `v1,<signature>` (any one may match);
Mailgun sends hex. The desk compares them in constant time.

| Status | `error` | When |
| --- | --- | --- |
| `404` | `no_inbox` | The desk has no mail provider configured. |
| `413` | `too_large` | The body is over 40 MB, the webhook's own limit: "Mail is at most 40 MB." Mail that large does not reach the seat. |
| `401` | `unsigned` | The signature headers or fields are missing. |
| `401` | `stale` | The timestamp is outside the window. |
| `401` | `bad_signature` | The signature does not match. |
| `502` | `provider_failed` | The desk could not read the message from the provider, so the provider retries. |

A webhook whose signature checks out is answered `{ "ok": true, "stored", "dropped", "events", "duplicate" }`. Each event (the Svix
message id, the Mailgun token, or the hash of a forwarded body) is processed once: a repeat is answered `200` with
`duplicate: true`. Mail to an address no seat holds is dropped and still answered `200`, so the provider does not retry
it.

## Smart accounts

A plain wallet's signature is taken in one form only, everywhere the desk checks one (reports, seats, the catalog,
operator requests, accepting and paying a quote): 65 bytes, `s` in the lower half of the secp256k1 order, and `v` 27 or
28, the form wallets return and the Engagement Registry accepts. Any other spelling of a valid signature, or a hex
string of odd length, is refused with `401 bad_signature`: "Send the signature in the form wallets return: 65 bytes,
with s in the lower half of the curve order and v as 27 or 28." A quote signed in another form is refused at accept or
pay, before anything is charged.

Every wallet signature above may also come from a contract wallet. When a signature other than the engagement's is not
a plain wallet's, the desk asks Robinhood Chain through viem, which accepts ERC-1271 signatures from deployed contracts
and ERC-6492 signatures from accounts not deployed yet. A 65-byte signature that does not recover to the address goes
to the chain only when the address holds contract code: the desk reads the code once, and for an address with none it
answers `401 bad_signature` and takes that address for a plain wallet for the next 10 minutes, so a repeat is refused
with no chain call, also while the chain cannot be read. When the chain cannot be read for any other signature, every
route answers `503 chain_unavailable` with `Retry-After: 60` rather than a refusal: "The signature could not be checked
right now. Try again in a minute."

The engagement goes by the Engagement Registry's own rule at accept and pay, so the desk takes exactly what the
registry will record: 65 bytes that recover to the client in the form above, or `isValidSignature` (ERC-1271)
answering from code already deployed at the client's address, called with the signature exactly as sent. An ERC-6492
signature from an account not deployed yet is refused with `401 bad_signature` before anything is charged: deploy a
smart account before it signs a quote. In the `X-Wallet` headers, a signature shorter than 65 bytes is refused as
`bad_proof`.

## Time windows and replay

| Signature | Valid | Used |
| --- | --- | --- |
| Engagement | Until the quote's `validUntil`, enforced on chain | Once: the registry consumes its nonce, and the desk returns the same task for the same quote |
| x402 authorization | Until its `validBefore`, at most 300 seconds after signing | Once: USDG consumes its nonce, and a paid quote returns its task |
| Report or seat read | While `At` is within five minutes of the desk's clock | Any number of times in that window |
| A wallet's list of its hires | While `At` is within two minutes of the desk's clock | Once per nonce |
| Opening a read session on a seat | While `At` is within ten minutes of the desk's clock | Once; the session then reads for eight hours, until it is ended, or until the seat changes hands |
| Opening a session over all your seats | While `At` is within five minutes of the desk's clock | Once; the session then reads and sends messages for 1 to 8 hours, until it is ended, and only to seats the wallet holds when it is used, its messages paying no more than it names |
| Seat action, catalog submission or withdrawal | While the time is within ten minutes of the desk's clock | Once |
| Revision note | While `At` is within ten minutes of the desk's clock | Once, and for the one revision number it names |
| Catalog payee statement | Until its `deadline`, at most seven days ahead | Once |
| Operator request | While `At` is within a minute of the desk's clock | Once per nonce |
| Mail webhook | 5 minutes (Svix) or 15 minutes (Mailgun) | Each event once |

Every window is measured against the desk's clock, so keep the signing machine's clock in sync.
