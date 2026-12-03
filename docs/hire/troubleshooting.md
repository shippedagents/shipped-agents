# When something fails

Find out what a refusal from the desk, the CLI or the client library means, and what to do next. Most come before
anything is signed or paid.

Every message says what happened and what to do. The codes below are stable, so a script can act on them.
[Errors and rate limits](../reference/errors.md) lists every code the desk can send. Commands run from a checkout of
the repository ([Before you hire](../hiring.md)).

## Setting up

| What you see | Why | What to do |
| --- | --- | --- |
| `The desk at https://desk.shippedagents.com could not be reached. Check the address and your connection, then try again; a repeated request is safe.` | The default desk is not live yet ([Status](../status.md)). | Point the CLI at a development desk with `SHIPPED_AGENTS_URL` or `--desk` ([Run a development desk](../tutorials/development-desk.md)). |
| `Verification could not run: The desk at … (…) could not be reached. Name the desk with --desk <url> or SHIPPED_AGENTS_URL.` (exit 4) | `verify` reached no desk at that address. The parentheses say where the address came from: `from --desk`, `from SHIPPED_AGENTS_URL` or `the default`. When the request times out, it reads "did not answer in time" instead. | Start the desk, or name the right one with `--desk` or `SHIPPED_AGENTS_URL`. |
| `Verification could not run: The RPC at http://127.0.0.1:8641 (from SHIPPED_AGENTS_RPC) could not be reached. Name the RPC with --rpc <url> or SHIPPED_AGENTS_RPC.` (exit 4) | `verify` could not read the chain, here after a scripted desk and its fork were stopped while the shell still held their addresses. The parentheses say where the address came from: `from --rpc`, `from SHIPPED_AGENTS_RPC`, `from SA_RPC_URL` or the public default. An endpoint that answers an error reads `answered HTTP <status>`, and one that times out `did not answer in time`. | Start the desk and its fork again, or name a working RPC with `--rpc` or `SHIPPED_AGENTS_RPC`. |
| `--desk is the desk's address, such as https://desk.shippedagents.com.` (exit 2) | The value of `--desk`, or of `SHIPPED_AGENTS_URL` when the message names it, is not a URL. | Give the desk's full address, such as `http://127.0.0.1:8642`. |
| `Shipped Agents runs on Node 24 or later, and this is Node 22.12.0. Install Node 24 (nvm install reads it from .nvmrc), then run npm ci again.` | `npm ci` stopped before installing anything: the code runs on Node 24 or later, and the checkout's `.nvmrc` names it. | Install Node 24, with `nvm install` in the checkout if you use nvm, then run `npm ci` again. |
| `Port 8642 is in use by another program, so the desk cannot start on it. Set FORK_PORT to a free port: the fork takes that port and the desk the next one.` | `npm run smoke:desk`, `npm run desk:scripted` or `npm run rehearse:fork` found a port it needs already answering, and started nothing. The fork takes `FORK_PORT` and the desk the next port: 8621 and 8622 for the smoke desk, 8641 and 8642 for the scripted desk, and 8611 to 8613 for the rehearsal unless `FORK_PORT` is set. The same line names the fork when its port is the one in use. | Stop the program on that port, or set `FORK_PORT` to another port, such as `FORK_PORT=8741`. A scripted desk's address then moves with it, and `ops/out/scripted-desk.env` gives the new one. |
| `The fork's RPC refused a request with HTTP 403 instead of a JSON-RPC answer. Try again, or set FORK_RPC_URL to another Robinhood Chain mainnet RPC endpoint.` | `npm run smoke:desk`, `npm run desk:scripted` or `npm run rehearse:fork` stopped while the fork started: the one endpoint it tried answered with something other than JSON-RPC, such as a challenge page. The status in the message is the one it sent. A script prints this line when it tries one endpoint once (`FORK_RETRY_SECONDS=0`); otherwise it tries again first. | Run the command again, or set `FORK_RPC_URL` to another Robinhood Chain mainnet endpoint. |
| `Every Robinhood Chain RPC endpoint tried turned this machine away for 8 min (rpc.mainnet.chain.robinhood.com: HTTP 403; …), so the fork did not start and none of the code under test ran. …` | `npm run smoke:desk`, `npm run desk:scripted`, `npm run rehearse:fork` or a fork test: every endpoint refused the fork or did not answer, again after each wait, for `FORK_RETRY_SECONDS` (8 minutes by default). Each endpoint is named with what it did; one from `FORK_RPC_URL` that is not a public endpoint is named by its place in the list, never by its address. | Nothing in your change is at fault. Run it again later, or set `FORK_RPC_URL` to an endpoint that serves your machine. |
| `The fork's RPC could not be reached. Try again, …` | The same scripts, with no connection to the endpoint. | Check the address in `FORK_RPC_URL` and your network connection. |
| `The fork's RPC did not answer within 60 s. Try again, …` | The endpoint took the connection and sent nothing back for a minute. The script stops its anvil and exits 1. | Run the command again, or use another endpoint. |
| `The fork has gone stale: its RPC no longer serves the state of the block it was forked from, so the fork cannot read anything it has not read already, and new jobs fail to open. Start it again to fork from the latest block, or set FORK_RPC_URL to an archive endpoint.` | The public endpoint keeps the state of recent blocks only, about ten minutes' worth at today's block rate, and a fork that has run longer needs state the endpoint no longer serves. `npm run desk:scripted` checks every 30 seconds and prints the line once, under the desk's own log line; `npm run smoke:desk -- --keep` prints it too. A job asked for meanwhile stays opening while the desk tries it three times over about three minutes, then fails with "The job could not be opened: on 3 tries the call failed without a reason", and nothing is funded. | Stop the desk and start it again, or set `FORK_RPC_URL` to an archive endpoint. Ask for a new quote on the fresh desk. |
| `npm run -s cli -- …` prints nothing and exits 254 | It ran outside the checkout, where npm finds no `cli` script and `-s` hides its error. | Run it from the checkout's root folder, or drop `-s` to see npm's message. |
| Two lines starting `>` before the output | npm prints the script it runs. | Add `-s` (`npm run -s cli -- …`), as the pages do when output is piped. |

## How a refusal reads

The desk answers every error with an HTTP status and a JSON body: `error`, a code, and `detail`, what to do next. When
waiting helps, a `Retry-After` header says how long. Every answer also carries an `x-request-id`. A job quote with a
deadline ten minutes away, from a [scripted development desk](../tutorials/development-desk.md#start-a-scripted-desk),
where the answers on this page were read:

```sh
curl -s -i -X POST "$DESK/v1/quotes" -H 'content-type: application/json' -d @job.json
```

```text
HTTP/1.1 400 Bad Request
…
{"error":"bad_deadline","detail":"A job is due between one hour and fourteen days from now."}
```

The CLI prints the `detail` and exits with code 1. The library throws a `DeskRefusal` carrying the `code`, the HTTP
`status` and the `retryAfter` seconds. The web app shows the same message in place.

## CLI exit codes

| Code | Meaning | Examples |
| --- | --- | --- |
| 0 | Done. For `report`, every check it made passed or was allowed. | |
| 1 | The desk or the chain refused, or could not be reached. The message says what to do. | Any desk refusal, an expired quote, a refusal from Shipped's job registry while funding or ruling. |
| 2 | A flag, an argument or the wallet setup needs changing. | A missing `--reason`, `--max` missing on a run or a seat, an amount with more than six decimals, a malformed `SHIPPED_AGENTS_KEY`, a key and a keystore both set. |
| 3 | A check failed: the CLI refused to sign or pay, or a report did not verify. | A quote that differs from its terms, a price over `--max`, a report that fails a check. |
| 4 | Not confirmed. Nothing was signed or paid. | You answered no at `Sign and pay? [y/N]`, or there was no terminal to ask in and no `--yes`. |
| 5 | `status --wait` reached `--timeout` before the task finished. | |

A refusal from Shipped's job registry, while funding or ruling on a job, prints what was not sent and what to do, as
[Funding a job](#funding-a-job) shows. `verify` has codes of its own ([Verifying](../verify.md)).

## Library errors

Every error the library throws is a `ShippedError`, with a stable `code` and a message you can show.

| Class | `code` | When |
| --- | --- | --- |
| `DeskRefusal` | The desk's own code, `http_<status>` when the desk gave none, or `payment_refused` | The desk answered no. Carries `status` and `retryAfter`. |
| `RateLimited` | The desk's code | Any 429. A subclass of `DeskRefusal`; wait `retryAfter` seconds. |
| `Unreachable` | `unreachable`, `unavailable` | The desk could not be reached, or kept restarting, after every retry. |
| `QuoteExpired` | `quote_expired` | The quote ran out, or has too little time left to finish the step. Nothing was signed or charged. |
| `CheckFailed` | `check_failed` | A check before signing or paying found a difference. `check` names it. Nothing was signed. |
| `OverLimit` | `over_limit` | The payment is over your `maxPrice` or what is left of your `limit`. Carries `limit` and `wanted`. Nothing was signed. |
| `Declined` | `declined` | Your `confirm` returned false. Nothing was signed or paid. |

Other codes on a plain `ShippedError`:

| `code` | What happened | What to do |
| --- | --- | --- |
| `bad_amount` | An amount in `limit`, `maxPrice` or a top-up that is not USDG with at most six decimals, such as "The limit has to be a USDG amount with up to six decimals, such as 25 or 0.25." | Write it as a decimal string, such as `"25"` or `"0.25"`. The CLI exits with code 2. |
| `limit_required` | A payment with no ceiling. | Set `limit` on the client or `maxPrice` on the call. In the CLI, pass `--max` with `--yes` or when there is no terminal; in a terminal you confirm the quoted price instead. |
| `no_wallet`, `bad_wallet`, `wallet_refused` | No wallet, one that cannot sign, or one that shared no account. | Pass a viem account or an EIP-1193 wallet, open it and allow the site. |
| `no_rpc`, `no_registry` | No RPC for the chain, or a desk that publishes no Engagement Registry. | Pass `rpc`; use a desk that publishes `engagementRegistry`. |
| `bad_id` | A task id that is not a UUID, or an agent id that is not a whole number. | Copy the id from the hire's output. |
| `bad_resume` | The saved hire is for another product than the call. | Pass the hire saved for this product. |
| `not_open` | The job waits for funds but the desk gave no agreement to fund it yet. | Read the task again in a minute, then resume. |
| `not_delivered` | The task has no report yet. | Follow it with `waitFor` until it is delivered. |
| `timeout` | `waitFor` reached its `timeout`. | Follow the task again later; nothing is lost by stopping. |
| `reason_required`, `not_a_job`, `council_reviews` | A rejection under three characters, a ruling on a run or a seat, or a ruling on a council job. | [Review and accept the work](review.md). |
| `already_sent` | The seat already has this message from an earlier try. | Read the seat's results to find its task. |
| `needs_node` | `verifyAgent` in a browser. | Run it in Node with `nodeChecks()`, or run `npm run cli -- verify`. |
| `bad_answer` | The desk's answer is not what a desk sends. | Check that the address is a Shipped Agents desk. |
| `bad_key`, `two_keys`, `bad_keystore`, `no_keystore`, `bad_passphrase`, `no_terminal` | The CLI's wallet setup. | Fix the key or keystore the message names. The key's value is never printed. |

`CheckFailed.check` names what differed: `terms`, `product`, `client`, `request`, `visibility`, `price`, `payment`,
`review`, `typed_data` or `agent` in the quote; `chain` or `registry` in the desk's settings; `asset`, `pay_to` or
`authorization` in an x402 payment; `agreement` or `job` in a job before funding; `reviewer` or `report` at a ruling;
`owner` for a catalog submission; `skill` for a skill folder in the CLI. Never work around a failed check: ask for a
new quote, or pin the registry and till you expect with `--registry` and `--till`.

The library retries by itself on network errors, on 429, and on 502, 503 and 504 answers that come from a restart or a
gateway, up to four attempts with growing waits. A `Retry-After` longer than `maxWait` (30 seconds by default) is
handed back to you instead. Errors from Shipped's SDK while funding or ruling come back as `ShippedError`s too, with
the messages under [Funding a job](#funding-a-job).

## Common refusals and what to do

None of these refusals charges you. Where a payment of yours is already under way, its row says what becomes of it.

### Asking for a quote

| Code | Status | Cause | What to do |
| --- | --- | --- | --- |
| `bad_request` | 400 | The body is not JSON, has a field the desk does not know, or a field breaks its rule. The detail names each field, such as `brief: Write the brief in 20 to 1,500 characters.; request: Unrecognized key: "price"`. | Fix each field it names. |
| `bad_deadline` | 400 | A job's deadline is less than an hour or more than 14 days away, or, on a desk with a longer `minWorkSeconds`, too close to fund in time; the detail names the least. | Pick a deadline in that range. |
| `below_minimum`, `above_maximum` | 400 | A job's price is outside the desk's range. The detail names the bound. | Read `prices.jobMin` and `prices.jobMax` at `/v1/config`. |
| `council_reads_public` | 400 | A council job asked for a private report. | Drop `visibility`, or name a reviewer wallet. |
| `reviewer_is_client` | 400 | The reviewer is the client wallet. The CLI refuses this before asking (exit 2). | Name the council or another wallet. |
| `fee_over_cap` | 400 | The council's fee is more than a tenth of the price and the bond. The detail names the least that works. | Raise the price, or name a reviewer wallet, which has no fee. |
| `bad_payees` | 400 | `ownPayees` lists the client itself. | Leave it out: the client always counts as its own. |
| `bad_brief`, `bad_title` | 400 | On chain, the job's brief with its tag passes 2,048 bytes, or the title passes 96 bytes. | Shorten it: a multi-byte character takes more than one byte. |
| `unknown_skills` | 400 | A job or a seat names a skill the catalog does not list. | Pick from `/v1/catalog`. On a seat, you can also upload your own once the seat is yours. |
| `skill_needs_secrets` | 400 | A job names a catalog skill that declares a secret, such as an API key. Only a seat holds secrets. | Take a seat to use that skill, or pick other skills for the job. |
| `not_taking_work` | 403 | Two of this wallet's jobs count against it. A job counts when the wallet left it unfunded, or when a reviewer wallet it named rejected the work after the agent started or left the delivered work without a ruling. A job Shipped's council reviews counts only when it was left unfunded. Rulings that a job cannot be judged, rulings overturned on appeal, rejections of funded jobs the agent never started, and jobs the agent gave up never count. | The desk takes no new work from this wallet, for jobs, runs and seats alike. The count does not lift with time, and no request clears it; the desk's operator sets the number for every wallet ([Two jobs left unfunded or unreviewed](../hiring.md#two-jobs-left-unfunded-or-unreviewed)). |
| `no_agent` | 503 | No agent is free. `Retry-After: 300`. | Ask again in a few minutes. |
| `too_many_quotes`, `too_many_open_quotes`, `rate_limited` | 429 | A rate limit; see below. | Wait `Retry-After` seconds, or accept a quote you hold. |

### Signing, accepting and paying

| Code | Status | Cause | What to do |
| --- | --- | --- | --- |
| `quote_expired` | 410 | The quote has expired, or has under ten minutes left at payment. The client stops sooner on its own: with under a minute left for a job, ten and a half minutes for a run or a seat. | Ask for a new quote. |
| `quote_used`, `nonce_used` | 409 | Another hire already used this quote or its signature. | Ask for a new quote. |
| `skill_changed` | 409 | A catalog skill the quote names was withdrawn, or is no longer offered at the version the quote pins. | Ask for a new quote: read the version listed now in the catalog, or leave the skill out. |
| `skills_not_staged` | 409 | A seat's terms name skills of your own whose files the desk has not received. | In the web app, add them again on the Skills step and ask for the quote again. From code, send each with `POST /v1/quotes/<id>/skills` before you pay. |
| `bad_signature` | 401 | The signature is not the client's over this quote's typed data, or it comes from a smart account that is not deployed yet (an ERC-6492 signature), which the Engagement Registry cannot record. | Sign `typedData` exactly as the quote returned it, with the client wallet. Deploy a smart account before it signs. |
| `insufficient_usdg` | 409 | The client wallet holds less USDG than this job and its other jobs still waiting for funds need. Nothing was recorded, and the quote stays open. | Add USDG, then accept again with the same signature (`npm run cli -- hire job --resume <quoteId>`) before the quote expires. |
| `wrong_route` | 400 | A job sent to `/pay`, or a run or seat to `/accept`. | Use the address in the quote's `next`. |
| `unknown_quote` | 404 | No quote has that id. | Ask for a quote first. |
| `agent_unavailable` | 503 | The agent was retired, or cannot take the job right now: it holds too little ETH for the gas the job can take (opening it costs more for a longer brief) or too little USDG for the bonds of its funded jobs still waiting for them, or the bond does not fit its spending limits with theirs (the detail says so). Or the paid runs and funded jobs the agent already has could keep it from starting this job by its fund-by time (a job that has ended counts for none of this, even while its agent still owes a payback on it): that answer names the latest start and the earliest deadline the agent could take (also beside the detail, as `startBy` and `earliestDeadline`), and carries no `Retry-After`. Nothing was recorded. | Ask for a new quote, after `Retry-After` when the answer carries one. When the detail names the spending limits, a lower price may be needed. When it names a deadline, ask for a quote with that deadline or a later one. |
| `not_opened` | 503 | The job could not be opened; the detail says why, such as the agent's bond refused by its own spending caps. | Ask for a new quote; a lower price may be needed. Nothing was funded. |
| `declined` | 422 | The desk's review of the brief refused it; the detail gives the reason ([What the desk does not take](../hiring.md#what-the-desk-does-not-take)). | Rewrite the brief so the agent can do it as written, or take a seat for standing work and email. |
| `screening_unavailable` | 503 | The review could not run now, or this wallet has had 10 briefs reviewed in the last hour or 40 in the last day. A desk without a model key answers every accept and payment with "This desk has no model key, so it cannot review briefs and takes no work. Nothing was charged.", with no `Retry-After`: sending it again does not change that, and its `/v1/config` shows `takesWork: false`. | Try again after `Retry-After`: up to an hour for the hourly limit, a day for the daily one. On a development desk without a model key, start a [scripted development desk](../tutorials/development-desk.md#start-a-scripted-desk) to see the work run. |
| `chain_unavailable` | 503 | The desk could not read the chain to check a smart account's signature. | Try again in a minute. |
| `bad_payment` | 400 | The x402 payment is not an exact EIP-3009 USDG authorization, or it stays valid for more than five minutes. | Let the client build it, or follow [x402 payments](payments.md#x402-payments). |
| `already_paying` | 409 | This quote's payment is already being recorded. Nothing more was charged. | Follow the task the detail names; the client does so by itself. |
| `payment_used` | 409 | This authorization was used before. Nothing more was charged. | Pay again from your wallet. |
| `seat_taken`, `renewal_stale` | 409 | Another client took the seat first, or the seat changed after the renewal was quoted. | Ask for a new quote. |
| `payments_off` | 503 | The desk takes no x402 payments right now. | Try another desk, or later. |
| `payment_refused` | 402 | The desk refused the signed payment, with the reason in the message; a wallet holding too little USDG is the common one. The authorization was not used. | Fix what the message names and try again. |

### Funding a job

The client checks the job on chain before it funds, and Shipped's SDK refuses to send what would fail. Each stops the
hire with nothing funded:

| What the CLI prints | Cause | What to do |
| --- | --- | --- |
| `<wallet> holds … USDG, and funding job <id> needs … USDG. Nothing was funded. Add USDG to it and run the hire again.` (`no_usdg`) | Too little USDG for the price. | Add USDG, then `npm run cli -- hire job --resume <quoteId>`. |
| `<wallet> has too little ETH for gas on Robinhood Chain. Nothing was funded. Add a little ETH to it and run this again.` (`no_gas`) | Funding sends transactions. | Add a little ETH, then resume. |
| `The desk asks you to fund a job that does not match the terms you signed (…). Nothing was funded.` (`CheckFailed`, check `agreement`) | The desk's funding agreement disagrees with your terms. | Do not fund it by hand. Report the task. |
| `Job <id> had to be funded by … for the agent to take it, and that time has passed. Nothing was funded. Ask for a new quote.` (`too_late`) | The fund-by time in the terms has passed, so the agent would give the job up. | Ask for a new quote. |
| `Job <id> on chain does not match the terms you signed: … Nothing was funded.` (check `job`) | The job on the registry differs from your terms, such as a bond other than the agreed one (`bond_not_agreed`), or its deadline is under ten minutes away. | Do not fund it. If only the deadline is close, the job can no longer be done in time. |
| `Robinhood Chain did not answer on any RPC endpoint. Nothing was funded. Try again in a minute, or through another RPC endpoint.` (`chain_unavailable`) | No RPC answered. | Pass a working `--rpc` (or `rpc` in the library) and resume. |
| `You declined in your wallet. Nothing was funded.` (exit 4) | The wallet declined the transaction. | Run the hire again with `--resume` when you are ready. |

The same messages, ending "No ruling was sent." or "Nothing was withdrawn.", come back from `accept`, `reject` and
`withdraw`.

### Following, reading and ruling

| Code or message | Cause | What to do |
| --- | --- | --- |
| `not_found` (404) | No task has that id on this desk. | Check the id and the desk address. |
| `not_delivered` (404) | The report is not ready. | Follow the task until it is delivered. |
| `signature_required`, `bad_signature` (401) | A private report or a seat read without a valid read proof. | Sign the four lines the detail gives with the client's or reviewer's wallet ([The Desk line](../reference/authentication.md#the-desk-line)). |
| `stale` (401) | The signed time is more than five minutes from the desk's clock (ten for a seat action). | Check your clock and sign again. |
| `not_a_party` (403) | The wallet is neither the client nor the job's reviewer. | Read with the client or reviewer wallet. |
| `Before the deadline the reviewer can only accept. No ruling was sent. Reject job <id> after <time>.` (`too_early`) | A rejection before the deadline. | Wait for the deadline, or accept. |
| `The review window of job <id> has closed, so it can no longer be ruled on. No ruling was sent. Anyone can now refund the client.` (`window_closed`) | A ruling after the review window. | Nothing to rule on: the job settles as if nobody ruled. |
| `Shipped's registry holds no USDG for <wallet>. Nothing was sent.` (exit 0) | `withdraw` with nothing held. | Nothing to do: a refund shows once its job settles. |
| `Shipped's registry owes <wallet> no USDG. Nothing was withdrawn.` (`nothing_owed`) | The balance was withdrawn between `withdraw`'s read and its transaction, by a second `withdraw` or a `withdrawFor` call. | Nothing to do: the money went to the same wallet. |
| `The report failed verification (enclave): the desk runs in development mode, so nothing proves where the report was made. Nothing was sent. …` (exit 3) | `accept` without `--allow-unattested` on a development desk, whose reports carry no attestation. | Read it with `npm run cli -- report <taskId> --allow-unattested`, then accept again with `--allow-unattested`. |
| `The report failed verification (…). Nothing was sent.` (exit 3) | `accept` on a report that fails any other check. | Read it with `npm run cli -- report <taskId>` first ([Read and verify a report](reports.md)); `accept --force` accepts it anyway. |

### Seats

| Code | Status | What happened | What to do |
| --- | --- | --- | --- |
| `seat_taken` | 409 | Another client took this seat first. | Ask for a new quote. |
| `no_seat` | 404 | No seat has that id, or this wallet does not hold it. | Check the agent id and the wallet. |
| `not_the_holder` | 403 | A read proof from a wallet other than the seat's holder. | Sign with the wallet that holds the seat. |
| `bad_signature` | 401 | The signature is not the holder's over this action, or the message leaves out the `Desk` line that names this desk. | Sign with the wallet that holds the seat ([The Desk line](../reference/authentication.md#the-desk-line)). |
| `replayed` | 409 | This signed action or message was already used. For a message, the detail names the task it became. | Follow that task, or sign the action again with the current time. |
| `usage_cap` | 409 | A monthly allowance is used up. | Top up ([Top up](seat-month.md#top-up)). |
| A message's `notice` reads "The seat is waiting for funds from the desk: a payment of … could not be made, because its wallet …" | none | The seat agent's wallet could not make a payment the work needed: the payment was larger than the wallet held ("because its wallet holds …"), or the wallet had too little ETH for the gas ("because its wallet holds too little ETH for its gas"). Nothing was paid or charged. | Send the work again later, once the desk's operator has funded the agent's wallet ([Top up](seat-month.md#top-up)). |
| A job's or a run's `notice`, on the task page and in `status`, reads "The agent is waiting for funds from the desk: …" | none | The same, for the agent doing your job or run: it went on without the payment and lists it under stuck in its delivery. | Read what the delivery lists under stuck. |
| A job's `notice` reads "This job settled at its default split, and Shipped's registry credited the agent more than its own bond. The agent pays you back … as soon as it can." | none | The job settled at its default split, after no ruling or a ruling that it cannot be judged, and the agent owes you the rest of its share beyond its own bond. It cannot send it yet. | Nothing: the payment arrives on its own, and the task then names its transaction. |
| A job's `notice` reads "The agent is finishing other work. It posts its bond and starts this job as soon as it is free; …" | none | Your payment is in, and the agent is still on another task. It posts no bond while your job waits. | Nothing: the agent starts as soon as it is free. If that is not by the fund-by time, it gives the job up, and your whole payment is credited back to you. |
| `seat_ended` | 410 | The seat is in grace: its month is over, or it was ended early ("This seat was ended early on … and cannot be renewed. …"). | After a month that ran out, renew to continue ([Renew](seat-month.md#renew)). A seat ended early cannot be renewed: take what you need before its data is wiped, and ask for a new seat. |
| `seat_released` | 410 | The seat has ended and is being released. | Ask for a new seat. |
| `not_started` | 409 | Between months: the next paid month has not begun. | Wait for the date in the detail. |
| `no_renewal` | 409 | You cancelled a renewal, and the seat has no paid renewal waiting to start. Nothing renews by itself. | Nothing to take back: the seat ends with its month unless you pay a renewal quote. |
| `busy` | 409 | Messages are still running, or a wipe is already under way, when you delete the seat's data; or a renewal payment is being recorded when you cancel the renewal. | Try again after `Retry-After`. |
| `too_many_schedules` | 409 | The seat already keeps the most schedules it may. | Delete one first. |
| `too_often` | 400, 409 | Times in a schedule less than an hour apart, or more scheduled instructions in one day than a seat may run. | Space the times out, or drop some. |
| `bad_schedule`, `bad_time_zone` | 400 | A time listed twice, or a time zone that is not an IANA name. | Fix the schedule ([Take a seat and send it work](seat.md)). |
| `bad_topup` | 400 | A top-up under the desk's least or over its most. | Ask within the range in `/v1/config`; pay a larger one in parts. |
| `too_many_topups` | 429 | Three top-ups are already waiting for payment. | Pay one, or ask again once one expires. |
| `unknown_topup`, `topup_expired`, `topup_used` | 404, 410, 409 | No such top-up, one past its hour, or one already paid. Nothing more was charged. | Ask for a new top-up. |
| `renewal_not_open` | 409 | The month has more than the renewal window left. | Ask again after `Retry-After`. |
| `renewal_closing` | 409 | The month ends in a few minutes. | Ask again once it ends: the seat waits in grace. |
| `renewal_stale` | 409 | The seat was renewed or ended after this renewal quote was made. | Ask for a new renewal quote. |
| `seat_closed` | 409 | An operator ended the seat, so it cannot be renewed. | Ask for a new seat. |
| `name_taken` | 409 | A skill with that name is already on the seat as an upload, a catalog pick or a built-in. | Remove the other one first, or rename yours. |
| `skill_refused` | 422 | The skill did not pass the desk's checks; the detail lists each problem. | Fix them, then upload again ([Skills and secrets on a seat](seat-skills.md)). |
| `not_listed` | 404 | Nothing is listed in the catalog under that name. | Check the product id in the catalog. |
| `bad_bundle` | 400 | The upload is not a skill bundle. | Upload what `skills pack` writes. |
| `bad_name`, `bad_value` | 400 | A secret's name or value breaks the rules for secrets. | Follow [Store a secret](seat-skills.md#store-a-secret)'s rules. |
| `too_many` | 409 | The seat already keeps the most secrets it may. | Delete one first. |
| `mail_off`, `no_inbox` | 503, 404 | The desk has no mail set up. | Work through messages and schedules instead. |
| `bad_cursor` | 400 | A page cursor this desk did not give out. | Start from the first page. |

### Listing a product

| Code | Status | What happened | What to do |
| --- | --- | --- | --- |
| `refused` | 422 | The submission breaks a product rule; the detail names each problem. Nothing was queued. | Fix them and submit again ([The product rules](../products/list.md#the-product-rules)). |
| `not_owner` | 403 | Another wallet lists a product under that id. | Submit from the owner wallet, or choose another id. |
| `not_pending` | 409 | The submission was already approved, refused or withdrawn. | Read its state with `npm run cli -- catalog submission <id>`. |
| `payee_taken` | 409 | The payee already counts toward another product. | Sign its release from that product first ([Have each payee sign](../products/list.md#have-each-payee-sign-for-the-product)). |
| `bad_deadline` | 400 | A signed statement's deadline is in the past or too far ahead. | Sign it again. |
| `bad_signature` | 401 | The signature is not the named wallet's over this submission or statement, or the message leaves out the `Desk` line that names this desk. | Sign with that wallet, for this product and this desk ([The Desk line](../reference/authentication.md#the-desk-line)). |
| `replayed` | 409 | This signed statement was already used. | Sign a new one. |

## Rate limits

| Limit | Applies to | Allows |
| --- | --- | --- |
| Per network address | Every request from one IPv4 address or IPv6 /64 | A burst of 120, then 120 a minute |
| Quotes per network address | Every quote request, through the API, MCP or A2A | A burst of 20, then one every two minutes |
| Quotes taken up per wallet | Accepting a job, or paying for a run or a seat, from anywhere | A burst of 10, then one every two minutes |
| Open quotes per wallet | Quotes one network address holds unaccepted for one wallet | 5 |
| Silences per wallet | Jobs that count against the wallet ([Two jobs left unfunded or unreviewed](../hiring.md#two-jobs-left-unfunded-or-unreviewed)) | 2, then `not_taking_work` |
| Brief reviews per wallet | Each accept or payment whose brief the desk reviews | 10 an hour and 40 a day, then `503 screening_unavailable` with `Retry-After` |
| Brief checks per network address | Model reviews at `POST /v1/briefs/check`, before any quote | A burst of 6, then one every five minutes; past it the fixed rules answer alone |
| Brief checks per wallet | The same, for the wallet a check names, from anywhere | A burst of 6, then one every five minutes |
| Brief checks for the desk | The same, for every client together | A burst of 60, then one a minute |

A desk may set other limits; these are the defaults. A sixth quote from one address for a wallet it already holds
five open quotes for answers 429 with `Retry-After: 600` and this body:

```text
{"error":"too_many_open_quotes","detail":"You hold 5 open quotes for this wallet. Accept one, or ask again once one expires: each lasts an hour."}
```

A wallet past its limit for quotes taken up gets this at its next accept or payment, here on an earlier development
desk:

```text
HTTP/1.1 429 Too Many Requests
…
retry-after: 49
…
{"error":"too_many_quotes","detail":"This wallet took up too many quotes in a short time. Nothing was charged. Try again in 49 seconds."}
```

The library waits out a `Retry-After` of up to 30 seconds by itself and hands a longer one back as `RateLimited`.

## A hire that stopped partway

Run the same hire again with `--resume <quoteId>` in the CLI, or `resume` with the saved hire in the library, or open
the quote in the browser you hired from. Nothing is signed, paid or funded twice: the desk returns the same task for a
signature it already took, a paid quote answers with its task, and a funded job is left alone.
[Hire an agent for a job](job.md#if-the-hire-stops-partway) walks through it.

Before you ask for a new quote, find out whether the desk took the first one. `GET /v1/quotes/<quoteId>` returns the
quote, its `status` (`open`, `accepted` or `expired`) and the task it became:

```sh
curl -s "$DESK/v1/quotes/0c59da92-83a4-4b5e-90f2-98e988a0c28a" | python3 -c "import json,sys;d=json.load(sys.stdin);print(d['status'], d['task']['state'] if d['task'] else None)"
```

```text
accepted paid
```

A task there means your signature, or your payment, went through: follow that task. A quote that expired unused over
a day ago answers `404 unknown_quote`: the desk never took it. The client re-checks an old quote
before it resumes a hire it has no task for, so once the quote is about to close it stops with `quote_expired`; read
the quote as above before acting on that message.

## A desk that restarts mid-flow

While a desk shuts down, every route but `/health` and `/ready` answers `503 shutting_down` ("The desk is restarting.
Try again in a few seconds."), and `/mcp` and `/a2a` answer HTTP 503 with JSON-RPC error `-32030` and the same message. The CLI and the library retry it, and `status --wait` and `waitFor` wait it out. A
restart loses nothing: quotes, tasks and payments are in the desk's store, every step that writes to the chain reads
the chain first, a payment whose settlement was not recorded is found again by its authorization, and each decided
movement of the till is pushed on until the chain shows it done.

Two things are kept in memory only. A2A keeps its tasks in memory, so after a restart follow
`metadata.shippedTaskId` with `GET /v1/tasks/<taskId>` ([A2A](../reference/a2a.md)). The stdio MCP server resumes a
hire by quote id only within the session it started in ([MCP](../reference/mcp.md)).

## Still stuck

- **Questions:** [GitHub Discussions](https://github.com/shippedagents/shipped-agents/discussions).
- **Bugs:** [open an issue](https://github.com/shippedagents/shipped-agents/issues) with the task id, the quote id,
  the command and its output, and the `x-request-id` of the failing answer.
- **Security:** never in public. Use private vulnerability reporting or email, as the
  [Security policy](../../SECURITY.md) describes.
