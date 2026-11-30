# Operate a desk

The operator keeps a desk funded, watches its health, reviews catalog listings and steps in when a task, a seat or an
agent needs a person. Every operator action is a request signed by an operator wallet.

This page covers each of those jobs with the operator command that does it. The output below comes from a development
desk on a fork, so its figures are test values; [Run a desk with your own settings](development-desk.md) sets one up
with an operator wallet you hold. Releasing new code, rotating key epochs and the measured settings are in
[Releasing the enclave](../release.md).

## Operator wallets and signatures

A desk has no operator accounts or passwords. It lists the wallets that may operate it in `SA_OPERATORS`, and every
request to `/v1/ops/*` or `/metrics` carries a signature from one of them over the request itself:

```text
Shipped Agents operator
Desk <the desk's publicUrl>
<METHOD> <path and query>
At <unix seconds>
Nonce <a fresh random string>
Body <sha256 of the body, hex>
```

The wallet signs that text with `personal_sign` and sends it in the `X-Wallet`, `X-Wallet-At`, `X-Wallet-Nonce` and
`X-Wallet-Signature` headers. The desk accepts a signature for 60 seconds and each nonce once; it keeps the nonces it
has seen in its database, so a restart does not reopen them. [Signatures and
authentication](../reference/authentication.md#operators) has the details.

The CLI does the signing. Give it the operator's key and the desk:

```sh
export SA_OPERATOR_KEY=0x...
export SHIPPED_AGENTS_URL=http://127.0.0.1:8642
npm run cli -- ops agents
```

The commands run from a checkout of the repository, where `npm run cli --` starts the command line (`-s` keeps npm's own lines out of the output). The CLI reads
the desk's `publicUrl` from `/v1/config` and signs for that address. It prints the desk's JSON answer and exits 0 when
the desk accepts, 1 when it refuses or cannot be reached, and 2 when the command or the key is wrong. With no key set:

```text
SA_OPERATOR_KEY must hold the operator wallet's private key: 0x and 64 hex characters.
```

A wallet the desk does not list is refused:

```sh
SA_OPERATOR_KEY=<a key the desk does not list> npm run -s cli -- ops agents
```

```json
{
  "error": "not_an_operator",
  "detail": "That wallet is not an operator of this desk."
}
```

So is a request without a signature, before anything is read:

```sh
curl -s http://127.0.0.1:8642/v1/ops/agents
```

```json
{"error":"operator_signature_required","detail":"Sign the request from an operator wallet: X-Wallet, X-Wallet-At, X-Wallet-Nonce and X-Wallet-Signature."}
```

With `SA_OPERATORS` empty, `/v1/ops/*` and `/metrics` answer 404 to everyone. Where a command takes a reason, it is 3
to 300 characters: the rest of the command line after the id.

## Health, readiness and metrics

| Route | Who | Answers |
| --- | --- | --- |
| `GET /health` | anyone | `{"ok":true}` while the process runs |
| `GET /ready` | anyone | 200 or 503, with the result of each check |
| `GET /metrics` | an operator | Prometheus text |

`/ready` checks the blocked-payee setting, the operator wallets and the trusted proxies first (it never names who is
blocked), then the RPC, the Engagement Registry's code, a job agent with recorded evidence, the model key, x402 and
the indexer's lag. While the desk shuts down it answers 503 with a single failing `shutdown` check. [The readiness
checks](development-desk.md#health-and-readiness) lists each one. The release compose's container health check calls
`/health`.

`/metrics` needs an operator signature, like every operator route, and each read needs its own: the signature holds
for 60 seconds and its nonce is accepted once. A scraper has to sign every request the way the CLI does, so poll
`ops metrics` from a host that holds an operator key, or watch `/ready`, which needs no signature. The CLI reads it:

```sh
npm run cli -- ops metrics
```

```text
# HELP shipped_agents_http_requests_total HTTP requests by route and status.
# TYPE shipped_agents_http_requests_total counter
shipped_agents_http_requests_total{method="GET",route="/v1/config",status="200"} 19
shipped_agents_http_requests_total{method="GET",route="/v1/ops/funding",status="200"} 4
…
shipped_agents_http_requests_total{method="POST",route="/v1/ops/backup",status="200"} 1
…
shipped_agents_agents{kind="pool",status="idle"} 1
shipped_agents_agents{kind="seat",status="idle"} 1
…
shipped_agents_seats{state="active"} 0
shipped_agents_seats{state="grace"} 0
shipped_agents_seats{state="releasing"} 0
…
shipped_agents_seat_releases_stuck 0
…
```

| Metric | Type | What it counts |
| --- | --- | --- |
| `shipped_agents_http_requests_total{method,route,status}` | counter | Requests by route and status |
| `shipped_agents_http_request_duration_seconds{method,route}` | histogram | Request time, in buckets from 0.01 to 30 seconds |
| `shipped_agents_rate_limited_total{rule}` | counter | Requests refused by a rate limit: `ip`, `ops` (signed operator routes, counted apart) or `quote-ip` |
| `shipped_agents_loop_errors_total{loop}` | counter | Failed passes of the `desk`, `seats` and `pool` loops |
| `shipped_agents_tasks{product,state}` | gauge | Tasks by product and state |
| `shipped_agents_quotes_open` | gauge | Quotes open now |
| `shipped_agents_till_payments{state}` | gauge | The till's payments by state |
| `shipped_agents_till_usdg_units{state}` | gauge | USDG base units of the till's payments by state |
| `shipped_agents_agents{kind,status}` | gauge | Agents by kind and status |
| `shipped_agents_seats{state}` | gauge | Seats active, in grace and being released |
| `shipped_agents_seat_releases_stuck` | gauge | Seat releases that failed three times or more: a person has to look |
| `shipped_agents_draining` | gauge | 1 while the desk shuts down |
| `shipped_agents_uptime_seconds` | gauge | Seconds since the process started |

## Fund the desk and its agents

The desk never moves money out of the treasury. It works out the least each of its wallets needs for the next piece
of work, and whoever holds the treasury sends it:

```sh
npm run cli -- ops funding
```

```json
{
  "needs": [
    {
      "address": "0x729f24D2e7b2aB27eabA18848E54AD6b234C2060",
      "amount": "0.0001",
      "token": "ETH",
      "chain": "Robinhood Chain",
      "why": "desk: opens engagements, records evidence, settles x402 payments and moves them out of the till"
    },
    {
      "address": "0xe94f930C6ac63331c40c545c16bD9e59663b769C",
      "amount": "0.00005",
      "token": "ETH",
      "chain": "Robinhood Chain",
      "why": "new pool agent: registers itself on ERC-8004"
    },
…
  ]
}
```

What each wallet needs:

| Wallet | Needs |
| --- | --- |
| The desk | Gas, to open engagements, record evidence and submit the till's payments |
| A new agent's wallet | Gas, before it can register itself; until then it waits under `waiting` in `ops agents` |
| Every agent | Gas on Robinhood Chain, and on any other chain where it sends its own transactions |
| The job agent | USDG for the bonds on as many of the largest jobs the desk quotes as its daily USDG cap lets it open, at least one; purchases inside a job come out of what is left |
| A seat agent a client holds | USDG for what the seat may still spend this month, at cost, and never more than one day of its caps |

An empty list, `{"needs": []}`, means every wallet holds enough. The till needs nothing: the desk submits its payments
and pays their gas.

## Agents

### List agents

```sh
npm run cli -- ops agents
```

```json
{
  "agents": [
    {
      "agentId": "26694",
      "wallet": "0xe94f930C6ac63331c40c545c16bD9e59663b769C",
      "kind": "pool",
      "status": "idle",
      "evidenceAt": 1796029403,
      "eth": "0.009666776680844476",
      "usdg": "0",
      "openQuotes": 0,
      "tasks": {
        "total": 0,
        "live": 0
      }
    }
  ],
  "waiting": [
    {
      "wallet": "0xA4917D72C5990Bdaa3b7A54D01448F6D6a3B7976",
      "kind": "seat"
    }
  ]
}
```

`kind` is `pool` for the agent that takes jobs and runs, and `seat` for an agent kept for monthly seats. `waiting`
lists new wallets that have no gas yet. The desk keeps one job agent and `SA_IDLE_SEATS` free seat agents (one by
default), and starts a new wallet whenever one is missing.

### Renew an agent's evidence

The desk renews an agent's runtime evidence by itself when it is older than 20 days or names other code than the
enclave runs now, such as after a release; readers refuse evidence older than 30 days. To renew it now:

```sh
npm run cli -- ops attest 26694
```

```json
{
  "agentId": "26694",
  "evidenceHash": "0x39bdcfd0c0fdcd6642a0b7f064bbd45d7ccce8c8583376acf7d80eae20f3e8bb"
}
```

The desk writes a fresh evidence document and records its hash on the Engagement Registry, paying the gas.

### Rotate an agent's wallet

Move an agent to a new wallet key when its key may have leaked:

```sh
npm run cli -- ops rotate 26695 Rehearsing a wallet rotation on the development desk.
```

```json
{
  "agentId": "26695",
  "from": "0xA4917D72C5990Bdaa3b7A54D01448F6D6a3B7976",
  "to": "0x8459a22F6460f3Bf80D1D4cff8F7A92a76E32Df2",
  "keyName": "agent-mx31ihs4-t15o81-r1796029468",
  "steps": [
    "identity transferred",
    "moved 9519305806427111 wei of gas",
    "agent wallet set",
    "provider named",
    "evidence recorded",
    "old key retired"
  ]
}
```

The new key is created inside the desk. The agent's identity, its USDG and its gas on Robinhood Chain move to it, the
new key becomes the agent's wallet, the desk is named its provider again, and fresh evidence is recorded. Balances on
any other chain, such as USDC on Base, stay at the old address. The old key stays sealed under `keys/retired/`, and no
operator command spends from it. That is up to five transactions from the agents' wallets and one from the desk.

The desk refuses a rotation while the agent has work in flight or a delivered job waiting for its reviewer (409
`busy`), and for a retired agent (409 `retired`). If a rotation stops partway it answers 502 `rotation_incomplete`;
run the same command again and it carries on from the step it reached. [Wallet rotation](../release.md#wallet-rotation)
lists every step.

### Retire an agent

A retired agent takes no new work, for good:

```sh
npm run cli -- ops retire 26695 Retired on the development desk to show the command.
```

```json
{
  "agentId": "26695",
  "inFlight": [],
  "ended": [],
  "waiting": []
}
```

Its open quotes expire, a seat it holds ends now with the client's grace period, and the engagements of finished work
end on chain. Work in flight finishes first: `inFlight` lists those tasks, and `waiting` the engagements that end after
them. The desk then starts a new wallet to replace the agent, which waits for gas like any other. A retired agent is
not attested or rotated again:

```json
{
  "error": "retired",
  "detail": "A retired agent is not attested again."
}
```

## Tasks

### List and inspect tasks

```sh
npm run cli -- ops tasks --product run --limit 2
```

```json
{
  "tasks": [
    {
      "id": "afed686c-0f59-471b-90e5-712478add796",
      "product": "run",
      "state": "working",
      "agentId": "26698",
      "client": "0x3115336ED879118342D188A82286c38DF3A932e4",
      "engagementId": "2",
      "jobId": null,
      "error": null,
      "visibility": "public",
      "status": "http://127.0.0.1:8642/v1/tasks/afed686c-0f59-471b-90e5-712478add796",
      "report": null,
      "envelope": null,
      "payment": {
        "id": "0xcb8d39861fe671d49820f68e124d34b297c5b86d35a7c157bc505b69fcdc99dd",
…
        "state": "held",
…
      },
      "fund": null,
      "updatedAt": 1796029787
    },
…
  ],
  "next": 1796029776
}
```

Filters: `--state`, `--product` (`job`, `run` or `seat`), `--client`, `--agent` and `--limit` (1 to 200, default 50).
Newest first. When a page is full, `next` is the creation time to pass as `--before` for the next page.

`ops task <taskId>` returns one task with everything the desk holds on it: the task, its signed terms, every state
change with its time, the till's payments and each movement of them, the agent's ledger entries for the task, a seat's
messages and the report:

```sh
npm run cli -- ops task ef82a9dc-279c-48f3-8d36-3922f43c7ad6
```

```json
{
  "task": {
…
  },
  "terms": {
…
  },
  "events": [
    { "task_id": "ef82a9dc-279c-48f3-8d36-3922f43c7ad6", "at": 1796029776, "from_state": null, "to_state": "paying", "note": null },
    { "task_id": "ef82a9dc-279c-48f3-8d36-3922f43c7ad6", "at": 1796029780, "from_state": "paying", "to_state": "opening", "note": null },
    { "task_id": "ef82a9dc-279c-48f3-8d36-3922f43c7ad6", "at": 1796029781, "from_state": "opening", "to_state": "working", "note": null }
  ],
  "payments": [
…
  ],
  "ledger": [],
  "children": [],
  "report": null
}
```

[The task lifecycle](../concepts/task-lifecycle.md) explains each state.

### Fail a task

`ops fail` stops a task and undoes what it holds:

```sh
npm run cli -- ops fail ef82a9dc-279c-48f3-8d36-3922f43c7ad6 The docs site was down for the whole run.
```

```json
{
  "task": {
    "id": "ef82a9dc-279c-48f3-8d36-3922f43c7ad6",
    "product": "run",
    "state": "failed",
…
    "error": "The docs site was down for the whole run. Your payment of … goes back to 0x3115336ED879118342D188A82286c38DF3A932e4.",
…
    "payment": {
…
      "state": "refunding",
…
    },
…
  }
}
```

| The task | What `fail` does |
| --- | --- |
| A run | Fails it; the till sends the payment back to the wallet that paid |
| A job opened on Shipped's job registry | Concedes the job, which pays the client back on chain, then fails the task |
| A seat's month | Ends the seat as `end-seat` does, with the client's grace period |
| A task still opening | Fails the opening; a run's or seat's payment goes back, and an engagement already recorded ends |

The desk refuses while the payment is still settling (409 `paying`) and for a task that has already finished (409
`finished`). The reason is written into the task, and the client sees it. A run of the task stops at once: every tool
call after that answers `stopped`, and the run ends before its next model turn. Failing a seat's month also fails its
messages still running, with the seat's end message.

### Refund a payment

`ops refund` sends a task's payment back from the till to the wallet that paid it, while the money is still in the
till. A payment that is still settling can be refunded too, and the refund is made once it settles:

```sh
npm run cli -- ops refund afed686c-0f59-471b-90e5-712478add796 The client asked to cancel before work began.
```

```json
{
  "payment": {
    "id": "0xcb8d39861fe671d49820f68e124d34b297c5b86d35a7c157bc505b69fcdc99dd",
…
    "state": "refunding",
    "released": "0",
    "refunded": "0",
    "settledTx": "0x85c55f80b4ed8d3a02f92b7173cddb1b426e85c4fe26ed39c25d1c377c548af0",
    "movedTx": null
  }
}
```

It moves only the money: the task keeps its state. To stop the work as well, use `ops fail`, which refunds a run for
you. A payment already released or refunded is refused with 409 `not_held`, and a job, which is paid through Shipped's
job registry instead of the till, with 404 `no_payment`.

### Retry a stuck step

```sh
npm run cli -- ops retry afed686c-0f59-471b-90e5-712478add796
```

```json
{
  "task": {
…
  },
  "did": "pushed the refund"
}
```

`retry` does the first of these that applies, and says which in `did`:

1. A payment in the till has a decided release or refund that has not reached the chain: the desk submits it now
   (`pushed the release` or `pushed the refund`).
2. The task is opening: the desk runs the opening step now, with its attempts reset (`ran the opening step`).

Anything else is refused:

```json
{
  "error": "nothing_to_retry",
  "detail": "Nothing to retry: the task is failed (failed while working). A failed task is final: the client asks for a new quote."
}
```

A failed task is final, whatever step it failed at.

## Seats

```sh
npm run cli -- ops seats
```

```json
{
  "seats": [
    {
      "agentId": "26699",
      "client": "0x3115336ED879118342D188A82286c38DF3A932e4",
      "state": "active",
      "since": 1796029792,
      "endsAt": 1798625387,
      "graceUntil": null,
      "renews": true,
…
      "wipe": {
        "attempts": 0,
        "error": null,
        "next": null
      },
      "reason": null,
      "retire": false
    }
  ]
}
```

`ops seats` lists every seat that is active, in grace or being released. `ops seat <agentId>` adds each month's
payment plan (what the till has released and will release), the seat's top-ups and the state of its wipe.

### End a seat early

```sh
npm run cli -- ops end-seat 26699 The client asked to stop the seat.
```

```json
{
  "seat": {
    "agentId": "26699",
…
    "state": "grace",
    "since": 1796029792,
    "endsAt": 1796029827,
    "graceUntil": 1796634627,
    "renews": false,
    "endedBy": "operator",
…
    "periods": [
      {
…
        "released": "40",
        "refunded": "2999960"
      }
    ],
…
    "next": "Renew before 2026-12-07 to keep this seat and its data."
  }
}
```

The seat's months are cut now: the till releases the fee for the time the seat ran and refunds the rest to the wallet
that paid, and the seat's engagements end on chain. The client keeps reading the seat's data through the grace period
(7 days by default), then the desk wipes it. Add `--now` to skip the grace period and start the wipe at once.

### Retry a release

A release wipes the seat's notes, memory, skills, secrets, schedules, mail contacts and message contents, checks that
nothing is left, and offers the agent to the next client. When a step fails the desk tries again later; after three
failures `shipped_agents_seat_releases_stuck` counts it and `ops seat` shows the error. To try again now:

```sh
npm run cli -- ops release 26699
```

```json
{
  "seat": {
    "agentId": "26699",
    "state": "released",
…
  },
  "wipe": {
    "attempts": 0,
    "error": null
  }
}
```

`release` works only on a seat being released; for any other it answers 409 `not_releasing`.

## The catalog review queue

Product owners submit skills to the catalog; an operator approves or rejects each one before agents can load it.

```sh
npm run cli -- ops catalog
```

```json
{
  "submissions": [
    {
      "id": "a26d0b66-01d7-4703-b80e-70ff1cda3a8c",
      "product": {
        "id": "price-history",
        "name": "Example Prices",
        "description": "Daily closes for tokens on Robinhood Chain.",
        "site": "https://prices.example.com/",
        "owner": "0x9c6877f44c42fDB9910F3A5e5C507Eb5F7Fb2938",
        "payees": [
          "0x8ba1f109551bD432803012645Ac136ddd64DBA72"
        ]
      },
      "state": "pending",
…
      "skill": {
        "version": "1.0.0",
        "hash": "0xf423924afa74c46f2594608f9acd26e339eda2136b0e96fd1a3dc80fc455bb29",
        "manifest": {
…
        },
        "warnings": []
      },
      "files": [
…
      ]
    },
…
  ]
}
```

Each submission carries the product, the skill's checked manifest and the text of every file, so the review happens
on what agents would load. Approve one by its id:

```sh
npm run cli -- ops approve a26d0b66-01d7-4703-b80e-70ff1cda3a8c
```

```json
{
  "id": "price-history",
  "name": "Example Prices",
…
  "version": 1,
  "skill": {
    "name": "price-history",
    "version": "1.0.0",
    "hash": "0xf423924afa74c46f2594608f9acd26e339eda2136b0e96fd1a3dc80fc455bb29",
    "hosts": [
      "prices.example.com"
    ]
  },
  "listedAt": 1796029457,
…
}
```

Or reject it with a reason the owner reads:

```sh
npm run cli -- ops reject 5fb7fe1e-3aab-4da0-ad1e-b77e3bbb1152 The site is the API host, not a page a client can read.
```

```json
{
  "id": "5fb7fe1e-3aab-4da0-ad1e-b77e3bbb1152",
  "product": {
…
  },
  "state": "rejected",
…
  "reason": "The site is the API host, not a page a client can read."
}
```

[List your product](../products/list.md) is the owner's side.

## Accounts and usage

`ops accounts` shows the revenue wallet's and the till's USDG, the till's payments by state, and recent tasks with what
each agent spent on them by label:

```sh
npm run cli -- ops accounts
```

```json
{
  "revenue": {
    "address": "0xc7A63c097Cbf9bdcbCD956C783fE99581f334f04",
    "usdg": "0"
  },
  "till": {
    "address": "0xf20b815B8f042B12Cd24497720Ada8C2a45B4195",
…
    "payments": [
      {
        "state": "held",
        "n": 1,
…
      },
      {
        "state": "refunded",
        "n": 2,
…
      }
    ]
  },
  "tasks": [
    {
      "taskId": "6a865e74-61f7-4bcd-a1b7-9db3d06aa859",
      "product": "seat",
      "state": "working",
…
      "spend": {},
      "model": "0"
    },
…
  ]
}
```

`--task <taskId>` narrows it to one task, and `--limit` (1 to 500, default 100) sets how many recent tasks it lists.

`ops usage` adds up model cost and agent spending for every task created in a window, by product, with each task's
own figures. It covers the last 30 days unless you pass `--from` and `--to` in unix seconds:

```sh
npm run cli -- ops usage
```

```json
{
  "from": 1793437854,
  "to": 1796029854,
  "products": {
    "job": {
      "tasks": 0,
      "model": "0",
      "spend": {}
    },
    "run": {
      "tasks": 2,
…
    },
    "seat": {
      "tasks": 1,
…
    }
  },
  "tasks": [
…
  ]
}
```

## Backups

```sh
npm run cli -- ops backup --out desk-backup.sealed
```

```text
Wrote a sealed backup of 744087 bytes to desk-backup.sealed.
```

The desk copies its data folder to a staging folder in the system's temporary directory, takes a consistent copy of
its database there with sqlite's `VACUUM INTO`, seals the whole folder as one archive under the enclave's key, deletes
the staging folder and returns the archive. In a release that directory is the CVM's `/tmp`, which the release compose
sizes at 64 MB, so a backup needs the staging copy of the data folder, database included, to fit in 64 MB. The CLI
writes the archive with mode 0600, and the desk logs `ops: backup taken` with its size.

The archive opens only inside a CVM of the same app whose code the key service allows, so it can be kept anywhere.
Restoring it is a function in the code today, `restore` in `src/seal.ts`, with no command, route or script around it.
It needs the sealing key, which exists only inside the enclave, and it writes into an empty data folder before the
desk first starts. [Backup and restore](../release.md#backup-and-restore) covers when to take one and where to keep
it.

## Logs

The desk writes one JSON object per line to stdout, starting with `time`, `level` and `msg`, plus `service` and the
event's own fields. Every URL is cut to `scheme://[redacted]` and every hex string of 80 or more characters (a
signature, calldata) to `0x[redacted]`, because RPC URLs can carry keys:

```json
{"time":"2026-11-30T09:04:22.270Z","level":"info","msg":"ops: backup taken","service":"shipped-agents","bytes":744087}
{"time":"2026-11-30T09:04:51.970Z","level":"info","msg":"desk: agent retired","service":"shipped-agents","agent":"26695","reason":"Retired on the development desk to show the command."}
```

Every request except `/health` and `/ready` gets a `request` line with its request id, method, path, status, time in
milliseconds and client address, and every operator request also gets an `ops: request` line naming the operator
wallet. A client can send its own `x-request-id` (8 to 64 letters, digits, dots, dashes or underscores); the desk uses
it and returns it on the answer, so one id follows a request through the logs.

These lines need a person. The worker writes its own lines at level `info`, each starting `task <id>:`; the last two
rows are among them, so an alert on `warn` and `error` alone does not see them:

| Line | What it means |
| --- | --- |
| `no operator wallet is set (SA_OPERATORS)…` (warn, at boot) | Outside development mode, no wallet may use `/v1/ops` or `/metrics`. Set `SA_OPERATORS` in the release's settings and release again. |
| `no trusted proxy is set (SA_TRUSTED_PROXIES)…` (warn, at boot) | Every client would count as the ingress's address. A compose written from the template sets it; release from the template. |
| `desk loop failed`, `seats loop failed`, `pool loop failed` (error) | One pass of a background loop failed; the next pass runs 15 seconds later. Also counted in `shipped_agents_loop_errors_total`. |
| `indexer sync failed` (warn) | The indexer could not read the registry's events; `/ready` fails once it falls 600 blocks behind. |
| `request failed` (error) | A request ended in a 500; the client was told to try again. |
| `desk: agent cannot take a job` (warn) | The job agent lacks the gas or the bond to open a job, and clients are told to ask again in a few minutes (503 `agent_unavailable`). Run `ops funding` and send what it lists. |
| `desk: advance failed` (error) | An opening step stopped on an error; the desk loop runs it again. If it repeats, read the task with `ops task`. |
| `desk: job outcome not read` (warn) | The desk could not read how a job ended on Shipped's registry; the next pass reads it again. |
| `till: release not decided`, `till: refund not decided` (error) | A payment's movement could not be decided; read the task with `ops task`. |
| `till: movement will be retried`, `till: movement not done yet`, `seats: till movement will be retried`, `usage: top-up movement will be retried` (warn) | A release or refund the till decided has not reached the chain yet; the next pass tries again. If it repeats, `ops retry <taskId>` pushes it. |
| `till: payment not checked against the chain yet` (warn) | The till could not read whether a payment settled. The payment stays pending and is read again on the next pass. |
| `till: settlement payer differs from the authorization's signer` (warn) | The settlement names another payer than the wallet that signed, and the till records the settlement's payer. Read the task with `ops task` before you refund it. |
| `seats: release step failed`, `seats: expiry step failed` (error) | A seat's release or month end failed; the desk retries, and `ops seat` shows the error. |
| `seats: release not done; the agent stays held back` (warn) | A seat's release has not finished, and `why` says what is left; the desk tries again with a growing wait. |
| `seats: a client's delete left data behind` (error) | A client's data deletion found something left; read it with `ops seat`. |
| `desk: the bond is refused by the agent's policy` (error) | The job agent's caps do not allow the bond a job needs. |
| `ops: rotating an agent's wallet` (warn) | An operator started a rotation, with the reason. |
| `task <id>: concede failed: …` (info) | A failed job's concession did not reach the chain. The job's terms still refund the client, by a rejection or once the review window closes; read the task with `ops task`. |
| `task <id>: dropped a torn final line of <n> bytes from <path>` (info) | A transcript whose last line was cut short by a stop was repaired when it was opened again. No action unless it repeats. |
| `task <id>: transcript: …` (info) | A failed task's last transcript line could not be written. Its money path does not depend on it: the job is still conceded and a run still refunded. Read the task with `ops task`. |

In the release compose, Docker keeps the desk's logs in up to five files of 10 MB each. The release deploys the CVM
with `--no-public-logs`, so its container logs are not published
([Releasing the enclave](../release.md#one-time-setup)), and the image has no shell to read them from inside the
container.

## When the desk does not start

The desk checks its configuration before it serves anything, and stops with one of these messages when a check
fails. The measured configuration, the blocked-payee list and the dstack image are checked outside development mode
only.

| Message | Cause | What to do |
| --- | --- | --- |
| `The runtime configuration is not the measured one: …` | A setting differs from the measured compose (`<name> differs from the measured value`), is set outside it (`<name> is set but not in the measured compose`), a secret does not come from an encrypted variable (`<name> must come from an encrypted variable`), or `DSTACK_SIMULATOR_ENDPOINT` is set | Correct the release's settings, write the compose again and release it; pass secrets only as encrypted variables |
| `SA_BLOCKED_PAYEES is not set. …` | The blocked-payee list is missing | Set it as an encrypted variable, empty to block none |
| `<token> on <chain> signs under another domain than …` | The token the chain registry pins answers with another signing domain | Point the chain's RPC at the right chain, or correct the token's domain in `SA_CHAINS` |
| `Two spending rules cover …`, `…'s caps have to grow from a payment to a job to a day.`, `A dollar total is set, and no spending rule is for a dollar stablecoin.`, and the other messages about spending rules | `SA_CAPS`, `SA_CAPS_TOTAL`, `SA_DOLLAR_ASSETS` and `SA_CHAINS` do not agree | Correct the settings the message names |
| `The card limits have to grow from a card to a job to an agent's day to the desk's day.` | `SA_CARD_MAX`, `SA_CARD_PER_JOB`, `SA_CARD_PER_DAY` and `SA_CARD_DESK_PER_DAY` are out of order | Set them in that order, each no larger than the next |
| `The dstack guest agent at … does not serve the v1 API, which needs a dstack 0.6 OS image: …` | The CVM runs an older dstack OS image | Deploy on the image [Releasing the enclave](../release.md#one-time-setup) names |

## What needs a person

| When | What to do |
| --- | --- |
| `ops funding` lists a need | Send it from the treasury. Nothing else funds the desk or its agents. |
| A submission is in `ops catalog` | Approve or reject it. |
| `shipped_agents_seat_releases_stuck` is above 0 | Read `ops seat <agentId>`, fix the cause, then `ops release <agentId>`. |
| A task stays in `opening` or failed while opening | `ops task`, then `ops retry`. |
| A client asks to stop a run or a seat | `ops fail` or `ops end-seat`, with the reason. |
| An agent's key may have leaked | `ops rotate`, and rotate the key epoch ([Key epoch rotation](../release.md#key-epoch-rotation)). |
| An agent should take no more work | `ops retire`. |
| Before and after every release | `ops backup`, kept off the machine. |

The blocked-payee list, `SA_BLOCKED_PAYEES`, also needs a person: it changes only when a deployment's encrypted
variables do. [Releasing the enclave](../release.md#secrets) describes it.

## Every operator command

| Command | Route |
| --- | --- |
| `tasks [--state] [--product] [--client] [--agent] [--limit] [--before]` | `GET /v1/ops/tasks` |
| `task <taskId>` | `GET /v1/ops/tasks/<taskId>` |
| `retry <taskId>` | `POST /v1/ops/tasks/<taskId>/retry` |
| `fail <taskId> <reason>` | `POST /v1/ops/tasks/<taskId>/fail` |
| `refund <taskId> <reason>` | `POST /v1/ops/tasks/<taskId>/refund` |
| `agents` | `GET /v1/ops/agents` |
| `retire <agentId> <reason>` | `POST /v1/ops/agents/<agentId>/retire` |
| `attest <agentId>` | `POST /v1/ops/agents/<agentId>/attest` |
| `rotate <agentId> <reason>` | `POST /v1/ops/agents/<agentId>/rotate` |
| `funding` | `GET /v1/ops/funding` |
| `accounts [--task] [--limit]` | `GET /v1/ops/accounts` |
| `usage [--from] [--to]` | `GET /v1/ops/usage` |
| `seats` | `GET /v1/ops/seats` |
| `seat <agentId>` | `GET /v1/ops/seats/<agentId>` |
| `end-seat <agentId> <reason> [--now]` | `POST /v1/ops/seats/<agentId>/end` |
| `release <agentId>` | `POST /v1/ops/seats/<agentId>/release` |
| `backup --out <file>` | `POST /v1/ops/backup` |
| `catalog` | `GET /v1/ops/catalog/queue` |
| `approve <submissionId>` | `POST /v1/ops/catalog/submissions/<submissionId>/approve` |
| `reject <submissionId> <reason>` | `POST /v1/ops/catalog/submissions/<submissionId>/reject` |
| `metrics` | `GET /metrics` |

The [CLI reference](../reference/cli.md) prints the command's own help, and the [HTTP API](../api.md) describes each
route.
