# Client library

`createClient` in `src/client.ts` quotes, hires, pays, follows and verifies from TypeScript, in Node or a browser. It
checks every quote against the desk's published facts before a wallet signs, and refuses any payment over the ceiling
you set.

## Use it from a checkout

The library is not on npm. Clone the repository, run `npm ci` with Node 24, and save your script inside the checkout.
Node runs the TypeScript files directly, and the checkout's dependencies (viem among them) resolve for your script too.

```ts
// read-record.ts, in the checkout's root folder
import { createClient } from "./src/client.ts";

const shipped = createClient({ desk: process.env.SHIPPED_AGENTS_URL, rpc: process.env.SHIPPED_AGENTS_RPC });

const config = await shipped.config();
console.log(`desk ${shipped.desk}: chain ${config.chainId}, runtime ${config.runtime}`);
console.log(`Engagement Registry ${config.engagementRegistry}, till ${config.till}`);

type Record = { agentId: string; runBy: { name: string }; service: { kind: string; status: string }; runtime: { state: string } };
for (const r of (await shipped.agents()) as Record[]) {
  console.log(`agent ${r.agentId}: ${r.service.kind}, ${r.service.status}, run by ${r.runBy.name}, runtime ${r.runtime.state}`);
}
```

Against a development desk:

```sh
SHIPPED_AGENTS_URL=http://127.0.0.1:8642 node read-record.ts   # the address your development desk printed
```

```text
desk http://127.0.0.1:8642: chain 4663, runtime dev
Engagement Registry 0xdeb79eddADA714412F308aD4Cfe5aaD3351Cc4D3, till 0x2F12f75433c8Ba30b096B4C3248f2Bfd44dE3B88
agent 26704: pool, idle, run by Shipped Agents, runtime dev
agent 26705: seat, idle, run by Shipped Agents, runtime dev
```

A script elsewhere can import `src/client.ts` by its path; the library's own imports still resolve from the checkout,
and your script's imports (such as `viem/accounts`) need those packages in your project. The default desk,
`https://desk.shippedagents.com`, publishes its [hiring status](../status.md). Pass `desk` to test hires locally.
[Examples](examples.md) has complete programs for each integration.

## `createClient(options)`

`createClient(options?)` returns the client, typed `ShippedAgents`. Every option is optional.

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `desk` | `string` | `https://desk.shippedagents.com` | The desk's URL. Trailing slashes are dropped. |
| `wallet` | viem `Account` or EIP-1193 provider | none | Signs and pays. A viem account must be a local one (`privateKeyToAccount`, a keystore account); without a wallet the client only quotes and reads. |
| `rpc` | `string` or `string[]` | Robinhood Chain's public endpoints | Reads the chain and sends job transactions. Several URLs are tried in order. On a chain other than 4663 there is no default, and reading the chain throws `no_rpc`. |
| `transport` | viem `Transport` | none | Used in place of `rpc`. |
| `chainId` | `number` | `4663` | The chain the desk must publish. Any other stops the call with `CheckFailed` (`chain`). |
| `registry` | address | the desk's | Pins the Engagement Registry. A desk that publishes another stops the call with `CheckFailed` (`registry`). |
| `till` | address | the desk's | Pins the till x402 payments go to. A desk that publishes another stops the payment with `CheckFailed` (`pay_to`). |
| `publicUrl` | `string` | `desk` | The address the desk names itself by in `/v1/config`, for a caller who reaches it through another, such as a gateway or a tunnel. What the client signs to read or act names the desk by this address, so it signs nothing unless the desk names it; otherwise every call that signs stops with `CheckFailed` (`desk`). The scheme, host, port and path must match, so two desks behind one gateway under different paths are two desks. Every name of this machine (`localhost`, `127.0.0.1`, `[::1]`) counts as one host. [Where to take it from](authentication.md#the-desk-line). |
| `limit` | USDG string, such as `"50"` | none | The most this client signs to pay or fund in total, across every call. |
| `confirm` | `(step) => boolean \| Promise<boolean>` | none | Return `false` to stop before signing. Without it, Grok launches are refused and other steps proceed once their checks pass. |
| `fetch` | `typeof fetch` | `globalThis.fetch` | The fetch every desk request goes through. |
| `attempts` | `number` | `4` | Attempts per request, the first included. |
| `maxWait` | `number` (seconds) | `30` | The longest the client waits on its own before a retry. |
| `timeout` | `number` (ms) | `30000` | Per attempt. |
| `onRetry` | `({ path, attempt, waitMs, reason }) => void` | none | Called before each retry. `reason` is `no answer`, `unreachable`, `rate limited` or `restarting`. |
| `jobs` | `(signer, maxFund) => jobs client` | the one from Shipped's SDK | The jobs client used to read, check, fund and rule on Shipped jobs (`get`, `check`, `fund`, `accept`, `reject`). |
| `verifyQuote` | `(quote) => Promise<verdict>` | none | Checks a TDX quote against Intel's collateral. Needs Node: `nodeChecks()` supplies it. |
| `verifyAgent` | `(agentId, options) => Promise<AgentCheck>` | none | Verifies an agent from public data. Needs Node: `nodeChecks()` supplies it. |
| `deeds` | address | Shipped's job registry | The contract Shipped jobs live on, read by the report's `evidence` check. |
| `runCheck` | `() => Promise<RunCheck>` | imports `checkRun` from `src/runreport.ts` | Loads the check of a run's report, the first time a report with a run part is read. The web app passes one that fetches it as a module of its own. |
| `now` | `() => number` | the system clock | Unix seconds, for signed times and quote margins. |

An amount in `limit`, `maxPrice` or a top-up that is not a USDG decimal with at most six decimals throws a
`ShippedError` with code `bad_amount`, such as "The limit has to be a USDG amount with up to six decimals, such as 25
or 0.25."

### `nodeChecks(options)`

`nodeChecks({ rpc?, pccsUrl?, desk? })` from `src/client/node.ts` returns `{ verifyQuote, verifyAgent }` for Node.
Spread it into the options:

```ts
import { createClient } from "./src/client.ts";
import { nodeChecks } from "./src/client/node.ts";

const rpc = process.env.SHIPPED_AGENTS_RPC;
const shipped = createClient({ rpc, ...nodeChecks({ rpc }) });
```

`pccsUrl` names the collateral service Intel's quote checks read (`SA_PCCS_URL` in the CLI). Without `nodeChecks`, a
report's `intel` check is listed as not checked and `verifyAgent` throws `needs_node`. `verifyAgent` reads the agent's
evidence through the network guard, which allows only public `https` addresses. `desk` names a desk whose own
evidence addresses are read from it directly, with the same size and time limits and no redirects, as
`npm run cli -- verify agent --desk` does: that is how an agent of a development desk at `http://127.0.0.1` is checked.
Without `desk`, such an agent fails `fetch` ("Only https URLs are allowed.").

## The client

`createClient` returns these members. Ids are checked before anything is sent: task, quote, top-up and submission ids
are UUIDs and agent ids are whole numbers, and anything else throws `bad_id`.

| Member | Returns |
| --- | --- |
| `desk` | The desk's URL, as a string. |
| `config()` | The desk's `/v1/config`, after checking its chain and registry against `chainId` and `registry`. |
| `address()` | The wallet's checksummed address. Throws `no_wallet` without one. |
| `spent()` | USDG base units (a `bigint`) this client has signed to pay or fund so far. A payment the desk refuses is given back. |

## The confirm step

`confirm` receives a `Step` before each signature that commits to something.

| Field | Type | What it holds |
| --- | --- | --- |
| `kind` | `hire`, `review`, `seat`, `secret`, `catalog` or `withdraw` | What the step is. |
| `title` | `string` | One line, such as `Hire agent 26696: Weekly gas report`. |
| `lines` | `string[]` | Exactly what will be signed and sent, one line each, with amounts. |
| `pays` | `bigint` | USDG base units that leave the wallet in this step. |
| `details` | `object` | The machine-readable facts behind the lines: for a hire, the quote id, terms, terms hash and till. |

A hire shows one `hire` step before the engagement is signed. Its `pays` is the price; for a job, the lines say the
funding follows once the agent opens the job. `accept` and `reject` show a `review` step. Each seat action shows a
`seat` step, and storing or deleting a secret a `secret` step; a top-up's step names the payment in its lines and has
`pays` 0. Catalog submissions and withdrawals show a `catalog` step. Read signatures (`report`, `readRaw` and every
seat read) and `seat.secrets.list` sign without a step. Returning `false` throws `Declined`; nothing is signed.

For a [Grok request](../hire/seat-skills.md#test-a-site-with-grok), the `seat` step includes
`details.action === "grok.qa"`, `details.externalCharges === true`, the full command in `details.text`
and the operation in `details.operation`. A `bot` or `build` launch requires `confirm` to return `true`.
You can still prove a site, check a run or cancel it without a callback. Each request needs its own signature.

The wallet pays `0n` USDG for the message. A callback that approves every step with `pays === 0n`
also approves Grok launches. Check `details.externalCharges` before applying that rule.
Grok can bill its own account outside the seat caps, shared budget and client `limit`.
Set a separate limit in Grok. The CLI always shows the warning. A script running `seat message`
must pass `--yes` to sign without a prompt. That command does not accept `--max`.

## Spending limits

Every payment needs a ceiling: `limit` on the client, `maxPrice` on the call, or both. `commissionRun`, `takeSeat`, `takeSeats` and
`seat.topup` without either throw `limit_required` before anything is signed. A job's price is the amount you set, so
`hireJob` needs neither; with a `limit`, the job's funding counts against it.

A payment over `maxPrice`, or over what is left of `limit`, throws `OverLimit` with `limit` and `wanted` in base units.
The amount is counted before the wallet signs and given back if the desk refuses the payment (any refusal under 500
other than a rate limit), so `spent()` shows only what was signed and may have been taken.

## Hiring

### `quote(request, signal?)`

Asks for a quote with `POST /v1/quotes` and returns it unchecked: `{ quoteId, terms, termsHash, termsURI, typedData,
next }`. It needs no wallet. `request` is the quote request:

| Field | Products | Rule |
| --- | --- | --- |
| `product` | all | `job`, `run` or `seat`. |
| `client` | all | The wallet that signs and pays. |
| `brief` | all | 20 to 1,500 characters. |
| `visibility` | all | `public` or `parties`, the default for every product, a council-reviewed job included. |
| `ownPayees` | all | Up to 20 addresses where your own products are paid. |
| `title` | job | 3 to 96 characters. |
| `amount` | job | The price in USDG as a decimal string, within the desk's job range at `/v1/config`, and at least its `hire.min` where it publishes one. |
| `parts` | job | Two or more `{ amount, title?, brief? }` whose amounts add up to `amount`, on a desk that publishes `hire`. The hire stays one job ([Split a hire into parts](../hire/job.md#split-a-hire-into-parts)). |
| `subagents` | job | `true` has the parts worked at the same time, each by a subagent of its own, on a desk that publishes `hire.subagents` ([Have the parts worked at the same time](../hire/job.md#have-the-parts-worked-at-the-same-time)). |
| `deadline` | job | Whole unix seconds, one hour to 14 days ahead. |
| `reviewer` | job | `"council"` or a wallet other than the client. |
| `docsUrl` | run | The product's public docs, `https` only. |
| `agent` | all | Choose one available agent by id from `/v1/agents`. Omit on renewals and bundles. |
| `caps` | seat | Decimal USDG strings. `model` and `spend` apply per seat. `allSeats` replaces the usage cap across every seat this wallet holds on this desk, including seats it already holds. |
| `skills` | seat | Up to 20 catalog skill names. |
| `agentId` | seat | A seat you hold, to renew it. |

### `checkBrief(draft, signal?)`

Asks the desk about a brief before any quote with `POST /v1/briefs/check`. The fixed rules need no wallet.
Pass `{ sign: true, signal }` in place of the optional signal to sign for a full review. The client reuses this
signature for about an hour. In private beta the wallet must also be invited. `draft` is the product,
the brief and a job's `title` or a run's `docsUrl` (with its `ownPayees`, if you like), plus `client` when you know the
wallet that will sign. It returns `{ decision, code, reason, change, deliverable, by, complete, unreviewed }`: accepted or
declined, why, what to change, and what the agent would deliver. Nothing is recorded or charged, and the review when
you sign binds ([Check a brief before you ask for a quote](../hiring.md#check-a-brief-before-you-ask-for-a-quote)).

### `hires(options?)`

The jobs, runs and seats this client's wallet holds on the desk, with `GET /v1/hires`. Each call signs the list
message afresh with a new nonce, which the desk takes once. It returns `{ wallet, hires, seats, next }`: hires newest
first, 100 at a time, each with `taskId`, `product`, `title`, `state`, `agentId`, `quoteId`, `createdAt`, `updatedAt`
and `links`; seats with their months. Pass `{ before: next }` for the next page. A wallet with nothing on the desk
gets empty lists.

### `hireJob(request, options?)`

Hires an agent for a job and funds it. In order: check the brief with the desk, quote, check the quote, `confirm`, sign
the engagement, accept, wait while the agent opens the Shipped job, compare the job the desk asks you to fund with the
terms, read the job on chain and check it with Shipped's SDK, fund it. Returns `{ hire, task }`.

The brief goes to `checkBrief` before anything is signed, and again when a saved hire with no signature is resumed. A
brief the desk declines throws `DeskRefusal` with code `declined`: the desk's reason, what to change, and "Nothing was
signed." A desk that answers the check with `404` has none, and the review when the hire is accepted decides.

| Option | What it does |
| --- | --- |
| `resume` | A saved `Hire`. The call continues from it without signing or funding twice. |
| `onProgress(p)` | Called at each step with `{ step, detail, hire?, task? }`. Save `p.hire` to resume later. |
| `signal` | An `AbortSignal` for the desk requests. |

The checks before signing compare the quote with your request and with the terms the desk serves at `termsHash`
(which must hash to it), and the typed data with the desk's chain, registry and terms. The reviewer fee must be the
council's fee as Shipped's SDK states it (zero for a reviewer wallet), the agent's bond exactly the share of the
price the desk publishes as `workerBondBps`, which may be at most 2,000 basis points (a fifth of the price) whatever
the desk publishes, the default split on silence exactly the one that returns the price to
you and the bond to the agent (`silenceSplitBps`), the time to fund by (`fundBy`) before the deadline and, when the
desk publishes `minWorkSeconds`, exactly that long before it, and the review window the desk's `reviewWindow`. Anything that differs throws `CheckFailed` naming the check, and nothing is signed. A quote with less than 60
seconds left throws `QuoteExpired`.

Before funding, a job whose amount, reviewer, worker, deadline, reviewer fee, bond, bond timing, split on silence or
time to fund by differs from the signed terms throws `CheckFailed` (`agreement`), and a job on chain that the check
refuses throws `CheckFailed` (`job`). The check is the SDK's `checkJob` with the bond timing and the split on silence in
the agreement: a job without the agent's bond yet passes, as long as it names exactly the agreed bond (`bond_not_agreed`
otherwise), and so does a default split up to the agreed bond's share. Past the agreement's `fundBy` the call funds nothing and throws
`ShippedError` with code `too_late`: the agent no longer takes the job. The client funds the price alone; the agent
posts its bond once the payment lands and it can start the work. A job that already holds the price on chain is left alone. If the task leaves `opening` for any state other than `awaiting_funds`, the call
returns it as it is.

Funding sends transactions, the USDG approval and the funding, so the wallet needs USDG and a little ETH on Robinhood
Chain. If the funding fails after the approval, one more transaction sets the approval back to zero. Errors from the chain or the
SDK while funding come back as this client's own, such as `no_usdg`, `no_gas` or `chain_unavailable`, and the amount is
given back to `limit`.

### `commissionRun(request, options?)` and `takeSeat(request, options?)`

Commission a run, or take or renew a seat: check the brief, quote, check the quote, `confirm`, sign the engagement, pay
over x402. The brief is checked as for `hireJob`, and a decline throws before anything is signed. Both take the
`hireJob` options and `maxPrice`, the most this payment may be in USDG. They return `{ hire, task }`: the task
is in `paying` after a new payment, and as it stands when a hire is resumed.

Beyond the quote checks, a run's price must be the desk's published run price. A seat's terms carry its bill as
totals, `bill: { fee, usage: { due } | null, total }`: the fee must be the published one, the total the fee plus
`usage.due`, and only a renewal may bill usage. The payment is checked before the wallet signs it:

- the desk's `402` must offer an x402 v2 `exact` payment of exactly the quoted price, in USDG on the desk's chain, to
  the till (published or pinned), for this resource, with the USDG token domain;
- the authorization the wallet signs must be one EIP-3009 transfer of that amount from the client to that till,
  valid for at most the offered timeout plus a minute.

Anything else throws `CheckFailed` (`payment`, `asset`, `price`, `pay_to` or `authorization`) and nothing is paid. A
desk that refuses the signed payment throws `DeskRefusal` with code `payment_refused`, and the authorization is not
used. A quote with less than 630 seconds left throws `QuoteExpired`: the desk itself refuses a payment in a quote's last ten
minutes.

### `takeSeats(request, count, options?)`

[Hire a team](../hire/seat.md#several-seats-at-once) of 2 to 100 new seats with the same seat request.
Omit `agent` and `agentId`. The desk picks free agents. `maxPrice` in the options limits the whole payment.
Use `request.caps` to limit the usage billed on renewal separately. The client checks every quote and confirms once.
The wallet signs one engagement for the team, whose terms the client checks against every quote, and one payment. This
returns `{ bundleId, quotes, tasks }`. Record the bundle id and check `GET /v1/bundles/{id}` before retrying a payment.
A bundle has no `resume` option.

### `waitForSeats(bundleId, options?)`

Follows a paid bundle with one request at a time until every seat has opened or stopped, and returns their tasks in the
bundle's order.

### Resume a hire

Save `p.hire` from `onProgress` (it holds no key) and pass it back as `resume` with the same request. The call skips
what is done: a signed engagement is not signed again, a paid quote returns its task, and a funded job is left alone.
A saved hire that has a signature and no task id first reads `GET /v1/quotes/{quoteId}`: when the desk holds a task
for the quote, the hire continues from it (progress `accepted`, "The desk already holds task <id> for this quote."),
however little time the quote has left. A saved hire of another product throws `bad_resume`.

```ts
const { task } = await shipped.hireJob(request, { resume: saved, onProgress: (p) => p.hire && save(p.hire) });
```

`Hire` holds `product`, `request`, `quote`, `signature`, `taskId`, `jobId` and `funded` (the funding transaction).
`Progress.step` is one of `quoted`, `checked`, `signed`, `accepted`, `opening`, `funding`, `funded`, `paying`, `paid`,
`state` or `retry`.

## Tasks and reports

### `task(taskId)`

Reads `GET /v1/tasks/{taskId}`: `{ id, product, state, agentId, client, engagementId, jobId, error, visibility, status,
report, envelope, payment, fund, updatedAt }`. `describeState(task)`, exported from `src/client.ts`, says the state in
one sentence, with the error for a failed task.

### `waitFor(taskId, options?)`

Reads the task until `until(task)` holds, and returns it. By default it stops at `delivered`, `paid`, `refunded`,
`ended` or `failed`.

| Option | Default | What it does |
| --- | --- | --- |
| `until` | the states above | Stop when this returns true. |
| `interval` | `4000` ms | Time between reads, growing by half up to 15 seconds while nothing changes. |
| `timeout` | none | Seconds before it throws `timeout`. Nothing is lost by stopping. |
| `onProgress` | none | Called with `state` on each change of state, and `retry` while the desk cannot be reached. |
| `signal` | none | Stops waiting. |

A desk that restarts while you wait is waited out.

### `report(taskId, options?)`

Fetches the report and its envelope exactly as served and verifies them. Returns `{ verdict, report, raw, envelope,
envelopeRaw, task }`, where `raw` is the report's bytes, the bytes its hash covers. A `parties` report is read with a
read signature from the wallet (`no_wallet` without one).

`verdict` is `{ ok, checks, failures, notChecked, warnings }`. `ok` is true when no check failed, or when the only
failure is the `enclave` check on a development runtime's report and `allowUnattested` allowed it; that check stays
failed in `checks`, is left out of `failures`, and `warnings` says it was allowed. What could not be checked is listed
in `notChecked`, never as passed. The checks are `envelope`, `deliverable`, `transcript`,
`attestation`, `task`, `terms` (when you pass the `termsHash` you signed), `engagement`, `evidence` (a job),
`payments` (when the report lists settled payments), `enclave`, `runtime` and `intel`.
[Read and verify a report](../hire/reports.md) says what each establishes.

| Option | What it does |
| --- | --- |
| `allowUnattested` | Accepts a report from a development runtime: `enclave` fails, is excused, and a warning says so. |
| `termsHash` | Adds the `terms` check against the hash you signed. |

Without an RPC (another chain and no `rpc`), the chain checks are listed as not checked under `chain`. Settled
payments on another chain are listed under `other_chains`: `npm run cli -- verify ledger <agentId>` checks them.

### `readRaw(taskId, headers?)`

The report and envelope exactly as served, unverified: `{ task, raw, envelopeRaw, report, envelope }`. Pass `headers`
holding a read proof, or let the client sign one for a `parties` report. A task with no report throws
`not_delivered`.

### `accept(taskId, reason?, options?)` and `reject(taskId, reason, options?)`

Rule on a delivered job as its reviewer wallet. Each verifies the report first, reads the terms by the envelope's hash,
shows a `review` step and sends the ruling through Shipped's SDK. They return `{ jobId, state, tx, verdict }`, with
`state` `paid` (accepted) or `refunded` (rejected).

- A task that is not a job throws `not_a_job`; a council job throws `council_reviews`, since the council rules on its
  own.
- A wallet other than the terms' reviewer throws `CheckFailed` (`reviewer`).
- `accept` refuses a report that fails verification with `CheckFailed` (`report`): "The report failed verification
  (<checks>). Nothing was sent. Read it with report; to accept it anyway, call accept again with force: true in its
  options."
- A rejection credits the client on Shipped's registry with the price and the agent's bond, less the reviewer's fee,
  for the client to withdraw ([`owed()` and `withdraw()`](#owed-and-withdraw)).
- `reject` needs a reason of at least 3 characters (`reason_required`); the agent and the record see it.
- A job already ruled on, paid or refunded is left as it is: the call returns its state with `tx: null`.

Both take `allowUnattested`; `accept` also takes `force`. Ruling sends a transaction, so the reviewer wallet needs a
little ETH. Errors from the chain come back as this client's own: `no_gas`, `chain_unavailable`, `receipt_unknown`,
`wrong_chain`, `job_closed`, `too_early`, `window_closed`, `not_reviewer`, `chain_refused`, or `Declined` when the
wallet declines, each saying what was not sent and what to do.

### `revise(taskId, note, { part? })` and `revisions(taskId, options?)`

`revise` asks the agent to revise a delivered job, from the client's or the reviewer's wallet. On a hire in parts,
`part` names the part the note is about, by its number: the note then starts with `Part n:`. A hire worked by subagents
needs one. It checks the task
(`not_revisable` for a workroom job or one delivered before the desk took notes, `not_delivered`, `revisions_used`, `revision_under_way`, `too_late`) and the note (1 to 2,000
characters, `bad_note`), shows a `review` step with the note, signs it and sends it. It returns the job's notes,
`{ max, asked, until, revisions }`, the new one last. The agent works on it before the deadline and delivers again; step
one stays as it is until the new one is on the job. Signing sends no transaction.

`revisions` reads the notes and what came of each: `asked`, `working`, `delivered` (its step one is on the job and in
force, with `evidenceTx`) or `lapsed` (with `why`; the delivery before it stands). A `parties` job's notes need
`headers` holding a read proof, or this client's wallet to sign one ([Ask for a
revision](../hire/review.md#ask-for-a-revision)).

### `owed()` and `withdraw()`

`owed()` returns, in USDG base units, what Shipped's job registry holds for the client's wallet from jobs that
settled, such as a refund. `withdraw()` reads it again and, when something is held, shows a `withdraw` step ("Withdraw
<amount> USDG from Shipped's registry") and sends it all to the wallet in one transaction, which needs a little ETH. It
returns `{ amount, tx }`, with `tx` null when nothing was held.

### `collectRefund(taskId, { stepOne? })`

Sends the payment step one holds for an accepted hire's missing parts, when the desk has not paid it
([What comes back for missing parts](../hire/payments.md#what-comes-back-for-missing-parts)). `stepOne` is step one's
JSON as you saved it, and with it the call needs no desk. The client reads the job and the payment's number from the
chain, shows a `withdraw` step, and sends at most two transactions from its wallet, which need a little ETH. It returns
`{ amount, to, state, tx }`. `state` is `sent` when this call sent it, `paid` when it was paid before, `cancelled` when
the agent's wallet cancelled its number, and `spent` when the number was used without paying the client or the
transaction that spent it was not found. `tx` is the transaction that sent, paid, cancelled or spent it, and null when
none was found.

## Seats

### Dashboard and messages across seats

Use [a session over all your seats](authentication.md#sessions-over-all-your-seats) to read the dashboard and
send messages without signing each one. The client keeps the token in memory unless you supply a
`clientSessions` store. Anyone with the token can do the same work until it expires or you revoke it.

| Method | Effect |
| --- | --- |
| `seats.open({ hours, spend })` | Sign once for 1 to 8 hours, default 1. `spend` is the purchase limit in USDG across this session's messages. The default `"0"` blocks purchases. Model use still counts against usage caps. |
| `seats.session()` | Get the current session or `null` if missing or about to expire. Keep its token private. |
| `seats.list()` | Get `{ wallet, expiresAt, seats }` with usage and the three latest messages per seat. |
| `seats.message(agentId, text, { key })` | Send on the session. Repeating the optional key on that seat and session throws `already_sent`. |
| `seats.end()` | End this session and cancel its messages that have yet to start. |
| `seats.endAll()` | Sign to revoke all sessions over this wallet's seats, including read sessions. |

### One seat

Create the client with `seatSessions`, a store with `get(key)` and `set(key, session)`, and it reads a seat's lists on
one read session: the first read signs once, and the client opens a new session when the kept one ends or is about to.
Without it, every read signs a proof of its own. `seat.sessions.open(agentId)` opens one now, `seat.sessions.end(agentId)`
ends the kept one, and `seat.sessions.endAll(agentId)` ends every session on the seat with one signed action.

Every seat method takes the seat's agent id. Reads sign a read proof with the wallet that holds the seat; actions sign
a seat message over the content's hash, each signature usable once. [Signatures and authentication](authentication.md#seats)
gives the exact messages and hashes.

| Method | Route | Returns |
| --- | --- | --- |
| `seat.status(agentId)` | `GET /v1/seats/{id}` | The seat: state, month, periods, usage, credit, notices, inbox. |
| `seat.message(agentId, text)` | `POST /v1/seats/{id}/messages` | `{ taskId, status, warnings }`. A message the desk already has throws `already_sent`. |
| `seat.results(agentId, { before?, limit? })` | `GET /v1/seats/{id}/messages` | `{ messages, next }`, newest first; `limit` 1 to 100, 20 by default; pass `next` as `before`. |
| `seat.result(agentId, taskId)` | `GET /v1/seats/{id}/messages/{taskId}` | One message and what came of it. |
| `seat.lowerCaps(agentId, caps)` | `POST /v1/seats/{id}/caps` | `{ seat }` with lower caps. Pass one or more of `model`, `spend` and `allSeats` as decimal strings in USDG. |
| `seat.usage(agentId)` | `GET /v1/seats/{id}/usage` | Usage by month, bills and caps. Each paid bill's `usage` itemises what the renewal billed; the renewal's terms carry only the usage due. |
| `seat.notes.list(agentId)` | `GET /v1/seats/{id}/notes` | `{ notes: [{ name, bytes, url }], notebook }`. `url` is each note's download address. A note whose stored copy cannot be opened is listed with `bytes: null` and `unreadable: true`. |
| `seat.notes.read(agentId, name)` | `GET /v1/seats/{id}/notes/{name}` | One note, as Markdown text. An unreadable note answers `409 note_unreadable`. |
| `seat.notes.export(agentId)` | `GET /v1/seats/{id}/notebook` | Every readable note in one Markdown file, which names any it left out. |
| `seat.notes.remove(agentId, name)` | `POST /v1/seats/{id}/notes/{name}/delete` | Signs a seat action and removes the note, `{ deleted }`. The agent can write it again. |
| `seat.contacts.list(agentId)` | `GET /v1/seats/{id}/contacts` | `{ contacts }`. |
| `seat.contacts.allow(agentId, addresses)` | `POST /v1/seats/{id}/contacts` | `{ added, contacts }`: the addresses the seat may write to and be woken by. |
| `seat.schedules.list(agentId)` | `GET /v1/seats/{id}/schedules` | `{ schedules }`. |
| `seat.schedules.add(agentId, { text, days?, times, timeZone? })` | `POST /v1/seats/{id}/schedules` | `{ schedule }`. `days` defaults to all seven (`sun` to `sat`), `timeZone` to `UTC`; every field is sent and signed. |
| `seat.schedules.delete(agentId, scheduleId)` | `POST /v1/seats/{id}/schedules/{scheduleId}/delete` | `{ deleted }`. |
| `seat.topup(agentId, { model?, spend? }, { maxPrice? })` | `POST /v1/seats/{id}/topups`, then its `pay` | `{ topup }`. Orders model use and spending in USDG with a signed request, checks the desk priced it at exactly the sum (`CheckFailed` `price`), then pays over x402 under the checks a hire's payment gets. |
| `seat.cancelRenewal(agentId)` | `POST /v1/seats/{id}/renewal/cancel` | `{ seat, refunded }`: the seat, and the renewals refunded. Takes back a paid renewal whose month has not started; with none, throws `DeskRefusal` `no_renewal`. |
| `seat.deleteData(agentId)` | `POST /v1/seats/{id}/data/delete` | `{ deleted, parts: [{ name, clean }], at }`. It cannot be undone. |
| `seat.skills.list(agentId)` | `GET /v1/seats/{id}/skills` | `{ skills }`. Public, unsigned. |
| `seat.skills.install(agentId, bundle)` | `POST /v1/seats/{id}/skills` | `{ name, version, hash, warnings, files }`. `bundle` is `{ files: [{ path, content }] }` with base64 content, as `npm run cli -- skills pack` writes it from a checkout. |
| `seat.skills.select(agentId, product)` | `POST /v1/seats/{id}/skills/catalog` | Loads a catalog skill by its product id. |
| `seat.skills.remove(agentId, name)` | `POST /v1/seats/{id}/skills/{name}/remove` | Removes an upload or a catalog pick. |
| `seat.secrets.put(agentId, skill, name, value)` | `PUT /v1/seats/{id}/secrets/{skill}/{name}` | `{ secret }`. The value goes to the desk once and is never shown again. |
| `seat.secrets.list(agentId)` | `POST /v1/seats/{id}/secrets/list` | `{ secrets: [{ skill, name, createdAt, updatedAt, unreadable? }] }`: names and times, never values. `unreadable: true` marks a secret whose sealed copy no longer opens: nothing can send it, and a run that needs it stops as stuck, until you store it again with `seat.secrets.put`. |
| `seat.secrets.delete(agentId, skill, name)` | `POST /v1/seats/{id}/secrets/{skill}/{name}/delete` | `{ deleted: { skill, name } }`. |

[Take a seat and send it work](../hire/seat.md) and [Skills and secrets on a seat](../hire/seat-skills.md) show them in
use.

## Catalog

| Method | Route | Returns |
| --- | --- | --- |
| `catalog.list()` | `GET /v1/catalog` | `{ order, products }`, ordered by name. |
| `catalog.get(productId)` | `GET /v1/catalog/{id}` | One listed product with its approved `versions` and `updatePending`. |
| `catalog.submission(submissionId)` | `GET /v1/catalog/submissions/{id}` | A submission's state and reason. |
| `catalog.submit(product, bundle)` | `POST /v1/catalog/submissions` | The queued submission. `product` is `{ id, name, description, site, owner, payees }`; a wallet other than `owner` throws `CheckFailed` (`owner`). |
| `catalog.withdraw(productId)` | `POST /v1/catalog/{id}/withdraw` | `{ withdrawn }`. |
| `catalog.signPayee(productId, owner)` | `POST /v1/catalog/{id}/payees/{payee}` | `{ product, payee, state: "signed" }`. Signs, as this client's wallet, that payments to it count toward the product `owner` lists. A one-hour deadline; moves no money. |
| `catalog.releasePayee(productId)` | `POST /v1/catalog/{id}/payees/{payee}/release` | `{ product, payee, state: "released" }`. Signs that payments to this wallet stop counting toward the product. |

Both writes show a `catalog` step and sign the catalog message in
[Signatures and authentication](authentication.md#catalog-submissions). [List your product](../products/list.md)
covers review.

## The record

| Method | What it does |
| --- | --- |
| `agents()` | Reads `/.well-known/agent-registration.json`, then each agent's `/agents/{id}/data.json`. Returns the records in that order. |
| `capacity(amount?)` | `GET /v1/capacity`: how many of the desk's agents can take a job hire of `amount` USDG now (`agents` of `of`), the agent's bond on it, and the desk's `min` and `partsPerAgent`, null where it does not split hires. Without `amount`, the desk's minimum. |
| `agent(agentId)` | One agent's `/agents/{id}/data.json`: who runs it, its service, identity, runtime and checks, hirers, record and payments. |
| `verifyAgent(agentId, { allowUnattested? })` | Checks the agent from public data with the `verifyAgent` option, against the desk's published registry. Returns `{ ok, verified, failures, warnings, report, … }`: `ok` means no check failed, `verified` that nothing was left unchecked either. Throws `needs_node` without the option. |

[The public record](../verify/public-record.md) describes `data.json` field by field, and
[verify agent](../verify/agent.md) every check.

## Errors

Every error the client throws is a `ShippedError` with a stable `code` and a message that says what to do; an error
from Shipped's job SDK comes back as one too. The classes are exported from `src/client.ts`.

| Class | `code` | Extra fields | When |
| --- | --- | --- | --- |
| `CheckFailed` | `check_failed` | `check` | A check before signing or paying found a difference. Nothing was signed. |
| `OverLimit` | `over_limit` | `limit`, `wanted` | A payment over `maxPrice` or what is left of `limit`. |
| `Declined` | `declined` | | `confirm` returned false or a Grok launch had no callback. |
| `QuoteExpired` | `quote_expired` | | The quote ran out, or is too close to its end for the next step. Ask for a new one. |
| `DeskRefusal` | the desk's code | `status`, `retryAfter`, `facts` | The desk answered with an error. `code` and the message are the desk's own, or `http_<status>` when the answer had no JSON error (a proxy's page, for example); [Errors and rate limits](errors.md) lists them. `facts` holds any figures the desk sent beside the message, such as `earliestDeadline` on `agent_unavailable`. |
| `RateLimited` | the desk's code | `status` 429, `retryAfter` | A rate limit whose wait is longer than `maxWait`, or one still in force after every attempt. |
| `Unreachable` | `unreachable` or `unavailable` | | No answer after every attempt, or a desk still restarting (502, 504, or a 503 without its own reason). |
| `ShippedError` | see below | | Everything else. |

`check` is one of `terms`, `product`, `client`, `request`, `visibility`, `price`, `payment`, `review`, `typed_data`,
`agent`, `asset`, `pay_to`, `authorization`, `chain`, `registry`, `agreement`, `job`, `reviewer`, `report` or `owner`.

| `ShippedError` code | Meaning |
| --- | --- |
| `bad_id` | A task, quote, top-up, submission or agent id in the wrong form. |
| `no_wallet` | The call signs, and the client has no wallet. |
| `bad_wallet` | The viem account cannot sign locally. |
| `wallet_refused` | The EIP-1193 wallet shared no address. |
| `no_rpc` | No RPC for a chain other than 4663. |
| `no_registry` | The desk publishes no Engagement Registry. |
| `bad_amount` | An amount in `limit`, `maxPrice` or a top-up that is not USDG with at most six decimals. |
| `limit_required` | A payment with neither `limit` nor `maxPrice`. |
| `bad_resume` | The saved hire is of another product. |
| `not_open` | The desk gave no job to fund yet. Run the hire again. |
| `too_late` | The job's fund-by time has passed, so the agent no longer takes it. Nothing was funded. Ask for a new quote. |
| `bad_answer` | The desk's answer is not JSON, or a 402 has no `PAYMENT-REQUIRED` header. |
| `timeout` | `waitFor` reached its `timeout`. |
| `not_delivered` | The task has no report yet. |
| `reason_required` | A rejection without a reason. |
| `no_refund` | `collectRefund` on a step one that carries no refund. |
| `not_accepted` | `collectRefund` on a job that is not accepted on chain. |
| `too_early` | A rejection before the deadline, or `collectRefund` before the date in the terms. |
| `no_gas` | The wallet has too little ETH for gas. |
| `not_a_job` | Only a job is accepted or rejected. |
| `council_reviews` | The council rules on this job. |
| `already_sent` | The desk already has this seat message. |
| `needs_node` | `verifyAgent` without the Node checks. |

`src/client/node.ts` adds `bad_key`, `two_keys`, `no_keystore`, `bad_keystore`, `bad_passphrase`, `no_terminal` and
`cancelled` when it loads a wallet.

## Retries

The client retries network errors and timeouts, `429`, `502`, `504`, and a `503` whose body is not JSON or says
`shutting_down`. A `503` with a reason of its own (`no_agent`, `screening_unavailable`) is thrown at once.

It waits what the desk's `Retry-After` asks, or `min(maxWait, 0.5 s × 2^(attempt − 1))` with 25% jitter either way. A
`Retry-After` longer than `maxWait` is thrown at once as `RateLimited` with `retryAfter`, so the caller decides.
Retrying never pays or signs twice: a paid quote, an accepted job and a sent seat message return the same task when
repeated, and a repeated quote request only makes another quote.

## In the browser

Pass an EIP-1193 provider (`window.ethereum` or any wallet bridge) as `wallet`; the client asks it for an address and
sends job transactions through it, so the wallet signs them. Leave out `nodeChecks`: a report's `intel` check is then
listed as not checked, and `verifyAgent` throws `needs_node`. The hiring web app is built this way
([web/desk.ts](../../web/desk.ts)); its build ([ops/build-web.ts](../../ops/build-web.ts)) bundles the library with
esbuild and maps `node:crypto`, `node:fs` and `node:path` to the small shims in [web/shims](../../web/shims).

From a page on another origin, the desk answers its public routes and the seat routes cross-origin, from the origins
it allows (`SA_CORS_ORIGINS`; any by default), and exposes `PAYMENT-REQUIRED`, `PAYMENT-RESPONSE`, `X-Request-Id` and
`Retry-After` to your script. Operator routes, `/metrics` and the mail webhook do not answer cross-origin.

## Lower-level modules

These are exported for tools built on the client. Most callers need only `createClient`.

| Module | Exports |
| --- | --- |
| `src/client/checks.ts` | `checkQuote`, `checkRequirement`, `checkAuthorization` (the checks above, throwing `CheckFailed`), `defaultVisibility(request)`, `formatUsdg(units)`, `MARGIN` (seconds a quote must still be open: job 60, run and seat 630), `USDG_DOMAIN`; types `QuoteInput`, `Product`, `DeskConfig`, `Facts`, `Requirement`. |
| `src/client/report.ts` | `offlineChecks(raw, envelopeRaw, expected, runCheck?)` (without `runCheck`, a run's report lists `run` as not checked), `chainChecks`, `enclaveChecks`, `verdictOf`, `parseReport`, `attestedData(deliverableHash, transcriptHead)`, `deliverableReportData(data)`, `quoteFields(quote)`; types `Check`, `Report`, `Verdict`, `QuoteVerifier`, `RunCheck`, `Expected`, `ChainContext`, `EnclaveContext`. |
| `src/client/deskcheck.ts` | `deskCheckRows(check)`, how the desk checked a run's report, as the CLI and the web app word it, and `restsOn(requests)`. |
| `src/client/messages.ts` | `contentHash`: the hash each seat and catalog action signs (`message`, `grok`, `bundle`, `selectSkill`, `removeSkill`, `putSecret`, `deleteSecret`, `listSecrets`, `submitProduct`, `withdrawProduct`). |
| `src/client/wallet.ts` | `signerOf(wallet)`; types `Wallet`, `Eip1193`, `Signer`. |
| `src/client/http.ts` | `http(options)` (the retrying requester above), `sleep(ms, signal?)`; types `HttpOptions`, `Call`, `Answer`, `Http`. |
| `src/client/errors.ts` | The error classes. |
| `src/client/node.ts` | `nodeChecks`, `loadAccount({ env?, keystore?, ask? })` (the CLI's wallet: `SHIPPED_AGENTS_KEY`, or a v3 keystore with `SHIPPED_AGENTS_PASSPHRASE` or a prompt), `openKeystore(json, passphrase)`, `askSecret(prompt)`, `KEY_ENV`, `KEYSTORE_ENV`, `PASSPHRASE_ENV`. |
| `src/client/terminal.ts` | The CLI's terminal helpers: `processIo()`, `askUntil`, `parseWhen(value)` (`3d`, `48h`, `90m`, a date or unix seconds), `rows`, `time`. |

`src/client.ts` also exports `DEFAULT_DESK`, `describeState`, and the types `Step`, `Hire`, `Progress`, `ClientOptions`,
`ReportResult`, `AgentCheck`, `ShippedAgents`, `QuoteView`, `TaskView` and `AcceptedView`.
