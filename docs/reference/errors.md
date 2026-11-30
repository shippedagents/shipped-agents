# Errors and rate limits

Every refusal from the desk is an HTTP status with a short code to branch on and a sentence that says what to do next.
This page gives the shape, when to try again, the rate limits, and every code the desk's routes answer with.

## The error shape

```sh
curl -s -D - $DESK/v1/nope -H 'x-request-id: docs-example-0001'
```

```http
HTTP/1.1 404 Not Found
content-type: application/json
x-request-id: docs-example-0001

{"error":"not_found","detail":"Nothing is at GET /v1/nope. The API is described at http://127.0.0.1:8632/openapi.json."}
```

`error` is stable: branch on it. `detail` is written for the person or agent reading it and may change. A few answers
add a field, such as the `taskId` of a seat message the desk already has (`409 replayed`). Every answer carries
`x-request-id`: the desk uses yours when it is 8 to 64 letters, digits, dots, dashes or underscores, and makes one
otherwise. Quote it when you report a problem.

The desk's other interfaces carry the same codes. The client library throws them as `DeskRefusal` with `code` and
`status` ([Client library](library.md#errors)); the CLI prints the detail and exits 1; an MCP tool returns
`isError` with the text `<code>: <detail>`; A2A puts the detail in the task's status ([A2A](a2a.md#errors)).

## When to try again

| Answer | What to do |
| --- | --- |
| `429` | Wait the seconds in `Retry-After`, then send the same request. |
| `503` with `Retry-After` (`no_agent`, `agent_unavailable`, `screening_unavailable`, `chain_unavailable`) | Wait that long and try again. Nothing was charged. |
| `503 shutting_down`, `502`, `504` | The desk is restarting or behind a failing gateway. Try again in a few seconds. |
| `500 internal` | Try again in a minute. If it repeats, report it with the `x-request-id`. |
| `410 quote_expired`, `409 quote_used` | Ask for a new quote. |
| Any other `4xx` | Change what the detail names. Sending it again unchanged gets the same answer. |

You can send a request again. Accepting a quote, paying for one and sending a seat message return the same task when
sent again, and charge or sign nothing twice. A repeated quote request makes a new quote, which counts toward the
quotes a wallet may hold open. The client library retries `429`, `502`, `504`, `503 shutting_down` and network errors
by itself ([Retries](library.md#retries)).

## Rate limits

Each limit is a token bucket: a burst that refills at a steady rate. A request that finds its bucket empty gets `429`
with `Retry-After`, the whole seconds until the next token.

- **Every request** spends from the `ip` bucket of its network address: one IPv4 address, or one IPv6 /64.
  `/health`, `/ready` and every `OPTIONS` request are not counted.
- **Quotes, MCP and A2A** spend from the `quoteIp` bucket too: every `POST /v1/quotes`, every `POST /mcp` and every
  `POST /a2a`, whatever the method inside. An MCP client spends one per request it sends, connecting and listing tools
  included, and an A2A client one per `GetTask` it polls with. Follow a task with `GET /v1/tasks/{taskId}`, which only
  the `ip` bucket counts.
- **Quotes naming one wallet** spend from that wallet's `quoteClient` bucket, wherever they come from
  (`429 too_many_quotes`).
- **Open quotes**: a wallet holding as many unaccepted, unexpired quotes as `openQuotes` gets
  `429 too_many_open_quotes`, with `Retry-After: 600`. Accept one or let one expire; each lasts an hour.
- **Silences**: a wallet whose delivered jobs reached `silences` refunds without a ruling gets
  `403 not_taking_work` at quote, accept and pay.

```json
{ "error": "rate_limited", "detail": "Too many requests from this address. Try again in 40 seconds." }
```

Buckets are kept in the desk's database, so they survive a restart. Behind a proxy, the desk reads the client's
address from the forwarding header only when the request comes from a proxy it trusts; otherwise it counts the
connection's own address. Operators set the limits with `SA_LIMITS`
([Configuration](configuration.md)). The defaults:

<!-- generated:errors -->

| Limit | Applies to | Burst | Refill |
| --- | --- | --- | --- |
| `ip` | Every request from one network address (one IPv4 address, or one IPv6 /64); signed operator routes count apart, with the same numbers | 120 | 120 a minute |
| `quoteIp` | Quotes from one network address, on top of `ip` | 20 | 0.5 a minute |
| `quoteClient` | Quotes one client wallet takes up, accepting a job or paying for a run or seat, from anywhere | 10 | 0.5 a minute |
| `openQuotes` | Quotes for one client wallet that one network address may hold open at once | 5 | |
| `silences` | Jobs a wallet left unfunded, or left unreviewed after delivery, after which it gets no new quotes | 2 | |

On `/mcp` and `/a2a` a request over the `ip` limit is answered in JSON-RPC instead: HTTP 429 with `Retry-After` and `{"jsonrpc": "2.0", "id": null, "error": {"code": -32029, "message": "Too many requests from this address. Try again in … seconds.", "data": {"retryAfter": …}}}`.

## Every error code

### 400 Bad request

| `error` | Example `detail` | Thrown in |
| --- | --- | --- |
| `above_maximum` | A job pays at most … USDG for now. | `src/quote.ts` |
| `bad_amount` | A job's amount is USDG units, as a bigint above zero. (and 2 more) | Shipped's SDK, job terms |
| `bad_brief` | Say what will be delivered and how anyone can tell. (and 1 more) | Shipped's SDK, job terms |
| `bad_bundle` | The bundle is { files: [{ path, content }] } with each file's content in base64. skills pack writes it. (and 1 more) | `src/catalog.ts`, `src/skills/seat.ts` |
| `bad_cursor` | That page cursor is not one this desk gave out. Start from the first page. | `src/seats.ts` |
| `bad_deadline` | The deadline is the last unix second the desk takes the statement: in the future and at most … days ahead. Sign again with a new one. (and 2 more) | `src/catalog.ts`, `src/quote.ts`, Shipped's SDK, job terms |
| `bad_event` | The webhook body is not a Resend event. (and 1 more) | `src/email.ts` |
| `bad_header` | The … header has a line break in it. | `src/secrets.ts` |
| `bad_name` | Varies. | `src/secrets.ts` |
| `bad_payees` | List payees other than the client; the client itself is always its own. | `src/quote.ts` |
| `bad_payment` | The x402 payment is not an exact EIP-3009 USDG authorization. (and 1 more) | `src/desk.ts`, `src/settlement.ts` |
| `bad_proof` | X-Wallet must be the signing address. (and 3 more) | `src/access.ts` |
| `bad_reason` | Give the publisher a reason of 3 to 500 characters they can act on. | `src/catalog.ts` |
| `bad_reference` | The … header has a secret reference that is not written {{secret:NAME}}. (and 1 more) | `src/secrets.ts` |
| `bad_request` | The body is not JSON. (and 14 more) | `src/api.ts`, `src/catalog.ts`, `src/desk.ts`, `src/email.ts`, `src/operator.ts`, `src/seats.ts`, `src/secrets.ts`, `src/skills/seat.ts`, `src/skills/signed.ts` |
| `bad_schedule` | List each time once. | `src/seats.ts` |
| `bad_seat` | The seat's … folder is a link or a file. (and 2 more) | `src/secrets.ts` |
| `bad_time_zone` | … is not a time zone. Use an IANA name such as Europe/Berlin or America/New_York. | `src/seats.ts` |
| `bad_title` | A job's title is 1 to … bytes. | Shipped's SDK, job terms |
| `bad_topup` | A top-up is at least … in all. (and 1 more) | `src/usage.ts` |
| `bad_value` | Varies. | `src/secrets.ts` |
| `bad_window` | The review window is between one hour and 60 days, in seconds. | Shipped's SDK, job terms |
| `below_minimum` | A job pays at least … USDG. | `src/quote.ts` |
| `client_is_worker` | The client has to be a different wallet from the worker. | Shipped's SDK, job terms |
| `council_reads_public` | Shipped's council reads the report without signing in, so a job it reviews has a public report. To keep the report to you and your reviewer, name a reviewer wallet instead. | `src/quote.ts` |
| `fee_over_cap` | The registry pays a reviewer at most a tenth of the job, so a … fee needs a job of … or more. | Shipped's SDK, job terms |
| `fee_too_low` | The council's fee is at least …. | Shipped's SDK, job terms |
| `headers_too_large` | Headers are at most … KB in all. | `src/secrets.ts` |
| `reviewer_is_client` | The reviewer has to be a different wallet from the client, who gets the money back on a rejection. | Shipped's SDK, job terms |
| `reviewer_is_worker` | The reviewer has to be a different wallet from the worker. | Shipped's SDK, job terms |
| `secret_in_body` | A secret never goes in a request body. Put {{secret:NAME}} in a header value, such as authorization. | `src/secrets.ts` |
| `secret_in_header_name` | A secret goes in a header's value, not its name. | `src/secrets.ts` |
| `secret_in_url` | A secret never goes in a URL. Put {{secret:NAME}} in a header value, such as authorization. | `src/secrets.ts` |
| `secret_missing` | The client has not stored … for … yet. Report it as stuck. | `src/secrets.ts` |
| `secret_needs_skill` | Set skill to the skill that lists …, so the runtime knows where the secret may go. | `src/secrets.ts` |
| `secret_not_declared` | … does not list … under secrets, so it cannot send it. | `src/secrets.ts` |
| `secret_unreadable` | The stored … for … cannot be opened, so the client has to store it again. Report it as stuck. | `src/secrets.ts` |
| `secret_wrong_host` | Secrets go only over https, to a skill's host on the standard port. (and 1 more) | `src/secrets.ts` |
| `too_often` | Times in a schedule are at least an hour apart. | `src/seats.ts` |
| `unknown_skills` | Nothing is listed in the catalog as …. Pick skills from …/v1/catalog, or upload your own once the seat is yours. | `src/desk.ts` |
| `wrong_route` | A … is paid over x402: POST …/v1/quotes/…/pay. (and 1 more) | `src/desk.ts` |

### 401 Unauthorized

| `error` | Example `detail` | Thrown in |
| --- | --- | --- |
| `bad_signature` | Send the signature in the form wallets return: 65 bytes, with s in the lower half of the curve order and v as 27 or 28. (and 8 more) | `src/access.ts`, `src/catalog.ts`, `src/desk.ts`, `src/email.ts`, `src/seats.ts`, `src/skills/signed.ts` |
| `operator_signature_required` | Sign the request from an operator wallet: X-Wallet, X-Wallet-At, X-Wallet-Nonce and X-Wallet-Signature. | `src/access.ts` |
| `replayed` | That signature was already used. | `src/access.ts` |
| `signature_required` | Only the client and the reviewer can read this report. … (and 1 more) | `src/access.ts` |
| `stale` | The signed time is more than five minutes off. … (and 3 more) | `src/access.ts`, `src/email.ts`, `src/seats.ts`, `src/skills/signed.ts` |
| `unsigned` | The webhook is not signed. | `src/email.ts` |

### 402 Payment required

| `error` | Example `detail` | Thrown in |
| --- | --- | --- |
| `payment_required` | Pay over x402. | `src/api.ts` |

### 403 Forbidden

| `error` | Example `detail` | Thrown in |
| --- | --- | --- |
| `not_a_party` | Only the client and the reviewer can read this report. | `src/access.ts` |
| `not_an_operator` | That wallet is not an operator of this desk. | `src/access.ts` |
| `not_owner` | … is listed by another wallet. Only … can update it. | `src/catalog.ts` |
| `not_taking_work` | … jobs for this wallet were left unfunded, or left unreviewed after delivery, so the desk takes no new work from it. | `src/desk.ts` |
| `not_the_holder` | Only the client who holds this seat can read it. | `src/access.ts` |

### 404 Not found

| `error` | Example `detail` | Thrown in |
| --- | --- | --- |
| `no_inbox` | No inbox is configured. | `src/api.ts`, `src/email.ts` |
| `no_payment` | That task has no x402 payment. | `src/desk.ts` |
| `no_seat` | This wallet does not hold that seat, so it cannot renew it. (and 3 more) | `src/desk.ts`, `src/lifecycle.ts`, `src/seats.ts`, `src/secrets.ts`, `src/skills/seat.ts` |
| `not_delivered` | The report is not ready yet. Follow the task until it is delivered. | `src/api.ts` |
| `not_found` | Not found. (and 19 more) | `src/access.ts`, `src/api.ts`, `src/catalog.ts`, `src/desk.ts`, `src/hiring.ts`, `src/operator.ts`, `src/seats.ts`, `src/secrets.ts`, `src/skills/seat.ts` |
| `not_listed` | Nothing is listed in the catalog as …. | `src/skills/seat.ts` |
| `unknown_quote` | No quote has that id. Ask for a quote first. (and 1 more) | `src/api.ts`, `src/desk.ts` |
| `unknown_topup` | This seat has no top-up with that id. Ask for one first. (and 2 more) | `src/api.ts`, `src/usage.ts` |

### 409 Conflict

| `error` | Example `detail` | Thrown in |
| --- | --- | --- |
| `already_paying` | This quote is already paid for. Nothing more was charged. Follow the task at …/v1/tasks/…. | `src/desk.ts` |
| `busy` | … messages are still running. Delete the data once they finish. (and 1 more) | `src/lifecycle.ts`, `src/operator.ts` |
| `changed` | The stored bundle does not match its hash. | `src/catalog.ts` |
| `conflict` | The task moved on while this request ran. Read it again. | `src/api.ts` |
| `finished` | The task is already …. | `src/desk.ts` |
| `insufficient_usdg` | This wallet holds …. Funding this job takes ……. Nothing was recorded: add USDG to the wallet and accept again before the quote expires. | `src/desk.ts` |
| `movement_under_way` | Varies. | `src/desk.ts` |
| `name_taken` | This seat uses the catalog skill …. Remove it first, or give your skill another name. (and 2 more) | `src/skills/seat.ts` |
| `nonce_used` | That signature was already used on chain. Ask for a new quote. | `src/desk.ts` |
| `not_held` | The payment is …; only money still in the till can be refunded. | `src/desk.ts` |
| `not_pending` | This submission is …. | `src/catalog.ts` |
| `not_releasing` | This seat is …, not being released. | `src/lifecycle.ts` |
| `not_started` | This seat's next month starts on …. | `src/lifecycle.ts` |
| `nothing_to_retry` | Nothing to retry: the task is …${task.failed_from ? | `src/desk.ts` |
| `payee_taken` | Payments to … count toward …. Sign its release from … with that wallet first. | `src/catalog.ts` |
| `paying` | The payment is still settling. Wait for it to settle or lapse. | `src/desk.ts` |
| `payment_used` | That payment authorization was already used. Nothing more was charged. Pay again from your wallet. | `src/desk.ts`, `src/usage.ts` |
| `quote_used` | That quote has already been used. Ask for a new one. (and 1 more) | `src/desk.ts` |
| `releasing` | This seat is already being released. | `src/lifecycle.ts` |
| `renewal_closing` | This month ends in a few minutes, too soon to record a renewal before it ends. Ask again once it has ended: the seat waits for you. | `src/desk.ts` |
| `renewal_not_open` | This seat runs until …. Renewal opens … days before that. | `src/desk.ts` |
| `renewal_stale` | … Nothing was charged. Ask for a new renewal quote. | `src/desk.ts` |
| `replayed` | This statement was already used. Sign a new one. (and 2 more) | `src/catalog.ts`, `src/seats.ts`, `src/skills/signed.ts` |
| `retired` | A retired agent's wallet is not rotated. (and 1 more) | `src/operator.ts` |
| `seat_closed` | This seat was ended and cannot be renewed. Ask for a new seat. (and 1 more) | `src/desk.ts` |
| `seat_taken` | Another client took this seat first. Nothing was charged. Ask for a new quote. | `src/desk.ts` |
| `too_many` | A seat keeps at most … secrets. Delete one first. | `src/secrets.ts` |
| `too_many_schedules` | A seat keeps at most … schedules. Delete one first. | `src/seats.ts` |
| `too_often` | A seat runs at most … scheduled instructions a day, and this would make … on …. | `src/seats.ts` |
| `topup_used` | Varies. | `src/usage.ts` |
| `usage_cap` | … Top up with POST …/v1/seats/…/topups. | `src/seats.ts` |

### 410 Gone

| `error` | Example `detail` | Thrown in |
| --- | --- | --- |
| `quote_expired` | That quote has expired. Ask for a new one. (and 1 more) | `src/desk.ts` |
| `seat_ended` | This seat's month ended on …. Messages wait and your data is kept until …. To continue, ask for a renewal quote with product "seat" and agentId …. (and 1 more) | `src/lifecycle.ts`, `src/usage.ts` |
| `seat_released` | This seat has ended and its data is being wiped. (and 1 more) | `src/lifecycle.ts` |
| `topup_expired` | This top-up can no longer be paid. Ask for a new one. Nothing was charged. (and 1 more) | `src/api.ts`, `src/usage.ts` |

### 413 Too large

| `error` | Example `detail` | Thrown in |
| --- | --- | --- |
| `too_large` | Operator requests are at most 64 KB. (and 3 more) | `src/api.ts`, `src/email.ts`, `src/mcp.ts` |

### 422 Unprocessable

| `error` | Example `detail` | Thrown in |
| --- | --- | --- |
| `declined` | … Nothing was charged. | `src/desk.ts` |
| `refused` | The product was not queued: … …. …: … (and 1 more) | `src/catalog.ts` |
| `skill_refused` | The skill was not installed: 1 problem. (and 1 more) | `src/skills/seat.ts` |

### 429 Too many requests

| `error` | Example `detail` | Thrown in |
| --- | --- | --- |
| `rate_limited` | Too many requests from this address. Try again in … seconds. | `src/api.ts` |
| `too_many_open_quotes` | You hold … open quotes for this wallet. Accept one, or ask again once one expires: each lasts an hour. | `src/desk.ts` |
| `too_many_quotes` | This wallet took up too many quotes in a short time. Nothing was charged. Try again in … seconds. | `src/desk.ts` |
| `too_many_topups` | This seat has three top-ups waiting for payment. Pay one, or ask again once one expires: each lasts an hour. | `src/usage.ts` |

### 500 Server error

| `error` | Example `detail` | Thrown in |
| --- | --- | --- |
| `internal` | Something went wrong on our side. Try again in a minute. | `src/api.ts` |

### 502 Upstream failure

| `error` | Example `detail` | Thrown in |
| --- | --- | --- |
| `concede_failed` | The job could not be conceded: … | `src/desk.ts` |
| `provider_failed` | Varies. | `src/email.ts` |
| `rotation_incomplete` | The rotation stopped: … Run it again: it carries on from the step it reached. | `src/operator.ts` |
| `verify_failed` | Verification could not run: … | `src/mcp.ts` |

### 503 Unavailable

| `error` | Example `detail` | Thrown in |
| --- | --- | --- |
| `agent_unavailable` | The agent on this quote no longer takes work. Ask for a new quote. (and 1 more) | `src/desk.ts` |
| `chain_unavailable` | The signature could not be checked right now. Try again in a minute. | `src/access.ts` |
| `mail_off` | This desk does not send or receive mail yet, so a seat keeps no contacts. | `src/seats.ts` |
| `no_agent` | No seat is free right now. Ask again in a few minutes. (and 1 more) | `src/desk.ts` |
| `no_registry` | No Engagement Registry address: set SHIPPED_AGENTS_REGISTRY. (and 1 more) | `src/bin/mcp.ts`, `src/mcp.ts` |
| `not_opened` | … Ask for a new quote. | `src/api.ts` |
| `payments_off` | This desk does not take x402 payments right now. | `src/api.ts` |
| `screening_unavailable` | … Nothing was charged. | `src/desk.ts` |
| `shutting_down` | The desk is restarting. Try again in a few seconds. | `src/api.ts` |
| `unavailable` | Wallet rotation is not available on this desk. (and 1 more) | `src/operator.ts` |

<!-- /generated:errors -->
