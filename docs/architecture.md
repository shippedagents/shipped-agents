# Architecture

This page describes how Shipped Agents is put together: the components and where each one runs, the trust
boundaries between them, how money moves in and out and how every movement is recorded, what is written on chain
and served as evidence, and the lifecycle of a task. The enclave itself is covered in [enclave.md](enclave.md), the
checks a reader can make in [verify.md](verify.md).

Nothing described here is deployed on a mainnet yet. Everything runs end to end on a local fork of Robinhood Chain
(`npm run rehearse:fork`).

## Components

| Component | Source | Runs |
| --- | --- | --- |
| Desk: quotes, terms, engagements, the HTTP API | `src/desk.ts`, `src/quote.ts`, `src/api.ts`, `src/hiring.ts` | in the confidential VM |
| Till: x402 payments held until delivery, released or refunded | `src/x402.ts`, `src/settlement.ts` | in the confidential VM |
| Agent pool and worker: the work loop, tools, resumable runs | `src/agents.ts`, `src/worker.ts`, `src/tools.ts`, `src/runs.ts` | in the confidential VM |
| Spend policy, payment labels and the ledger | `src/policy.ts`, `src/marks.ts`, `src/ledger.ts`, `src/checkpoints.ts` | in the confidential VM |
| Enclave: keys, sealing, quotes, evidence | `src/enclave.ts`, `src/seal.ts`, `src/keystore.ts`, `src/evidence.ts` | in the confidential VM |
| Seats, mail, secrets, the catalog | `src/seats.ts`, `src/lifecycle.ts`, `src/email.ts`, `src/secrets.ts`, `src/catalog.ts` | in the confidential VM |
| Public record: indexer, agent pages, numbers, exports | `src/indexer.ts`, `src/pages.ts`, `src/numbers.ts` | in the confidential VM |
| Agent interfaces: MCP, A2A, registration files, llms.txt | `src/mcp.ts`, `src/a2a.ts`, `src/cards.ts` | in the confidential VM |
| Web app | `web/`, served by `src/webapp.ts` | built ahead of time, served from the VM, runs in the browser |
| Client library and CLI | `src/client.ts`, `src/client/`, `src/bin/cli.ts` | on the client's machine or in the browser |
| `verify` | `src/verify.ts` | anywhere, from public data |
| Engagement Registry | `contracts/src/EngagementRegistry.sol` | Robinhood Chain |

The desk keeps its state in sqlite on the VM's encrypted data disk. Wallet keys, notes, checkpoints of running work
and seat secrets are sealed files on the same disk.

## Trust boundaries

```mermaid
flowchart TB
  subgraph td["Trust domain: Intel TDX confidential VM"]
    direction LR
    desk["Desk and API"]
    agents["Agents and worker"]
    sealed[("Sealed keys, notes, secrets")]
    db[("sqlite store")]
    desk --- agents
    agents --- sealed
    desk --- db
  end

  subgraph host["Phala Cloud host and network"]
    gateway["Gateway: forwards encrypted TLS"]
    disk[("Encrypted data disk")]
  end

  kms["dstack KMS: releases the app's keys"]
  policy["Key release policy<br/>Phala's backend by default, or DstackApp on Base"]
  operator["Operator: deploys, sets encrypted secrets"]
  model["Model API: sees prompts"]
  chains["Robinhood Chain and Base"]
  intel["Intel: root of trust for quotes"]
  clients["Clients and verifiers"]

  clients -- "TLS ends inside the VM" --> gateway --> desk
  td -- "sealed writes" --> disk
  kms -- "keys, only to allowed compose hashes" --> td
  policy --> kms
  operator -- "new compose, secrets" --> policy
  operator -. "secrets, not measured" .-> td
  agents -- "prompts and tool results" --> model
  agents -- "signed transactions" --> chains
  intel -. "signs the quote chain" .-> clients
```

| Boundary | What crosses it | What the inside relies on |
| --- | --- | --- |
| Clients to the VM | TLS, terminated inside the VM by `dstack-ingress`, whose certificate key never leaves it | the client checks the quote, the terms and the chain before signing |
| VM to host | sealed files and the encrypted disk | the host cannot read either; it can stop the VM |
| KMS to VM | the app's derived keys | the KMS releases them only to compose hashes its policy allows |
| Operator to the policy | new compose hashes | with Phala's KMS the operator decides; with `DstackApp` on Base each change is a public Safe transaction |
| Operator to the VM | encrypted secrets: the model key, RPC endpoints, mail keys, the blocked-payee list | not measured; a different value changes behaviour without changing the measurement |
| VM to the model API | prompts and what agents read | the vendor sees them |
| VM to the chains | signed transactions | an RPC can lie about state but cannot sign or spend |

Every setting that is not a secret is written into the measured compose file, and the desk refuses to boot if one
arrives any other way. The quote's measurements therefore fix the image and the settings; the secrets are listed
on every agent page as not covered.

## Money in: the till

Runs and seats are paid over x402 in USDG. The client signs an EIP-3009 authorization for exactly the quoted price to
the till, a wallet the desk holds. The till settles it, holds it, and moves it once the work decides where it goes.

```mermaid
flowchart LR
  pay["x402 payment<br/>EIP-3009 authorization"] --> pending
  pending -- "settled on chain" --> held
  pending -- "never settled" --> void
  held -- "run delivered, or seat month used" --> released
  held -- "work failed, or the engagement could not open" --> refunded
  held -- "part used, part returned" --> split
  released["released to revenue"]
  refunded["refunded to the payer"]
  split["split"]
```

Every movement is decided and recorded before it is signed, and a restart drives each decided movement to the chain
until it is done. A job is paid differently: the client funds the Shipped job directly, the agent locks its bond on
the same job, and the reviewer's ruling releases the money to the agent or refunds the client. The job registry's
contracts are in [shipped-registry](https://github.com/shippedagents/shipped-registry).

## Money out: the spend policy and the ledger

Agents pay with `pay_transfer` (a direct token transfer) or `http_request` (an x402 offer from a service). Every
payment passes the same checks before anything is signed, and every step is appended to the agent's ledger.

```mermaid
flowchart TB
  call["Tool call from the model"] --> checks
  subgraph checks["Policy, before anything is signed"]
    direction TB
    c1["Payee not blocked; host and payee declared by an active skill"]
    c2["Asset allowed on this chain"]
    c3["Within the caps: per payment, per task, per day, and the dollar total across chains"]
    c1 --> c2 --> c3
  end
  checks -- "refused" --> refusal["Refusal returned to the model; nothing signed"]
  checks -- "allowed" --> label["Label: Earned or Commissioned"]
  label --> authorized["ledger: authorized"]
  authorized --> sign["sign inside the VM"]
  sign --> sent["ledger: sent"]
  sent --> chain["chain"]
  chain -- "receipt" --> settled["ledger: settled"]
  chain -- "reverted or expired" --> failed["ledger: failed, no longer counts"]
```

- A payment is written as `authorized` before it is signed, so a crash between signing and recording still counts
  against the caps. A tool call cut off by a restart is never repeated: its outcome is read from the ledger and the
  chain, and the model is told what happened.
- Each entry hashes the one before it. The private ledger keeps the purpose of every payment in plain text and is
  never published; the public ledger is derived from it entry for entry, with each purpose replaced by a salted
  commitment, and forms its own hash chain.
- A checkpoint is a TDX quote over the public ledger's count and head and the private ledger's head. The enclave
  signs one when the ledger grew, after every delivery, at boot, and at least once a day. `verify ledger` checks the
  export against every checkpoint and every settled entry against its transaction.
- A payment to the hirer, to a payee the hirer declared as its own in the signed terms, or to a product the hirer
  owns is **Commissioned**. Any other purchase is **Earned**. Bonds, sweeps and float carry no label.

## Records and evidence

```mermaid
flowchart LR
  subgraph onchain["On chain"]
    direction TB
    identity["Identity Registry (ERC-8004)<br/>owner, agent wallet, registration URI"]
    provider["ProviderSet<br/>agent, provider, owner"]
    engagement["EngagementOpened<br/>agent, client, provider, start, end, terms URI and hash"]
    runtime["RuntimeSet<br/>evidence type, measurement, URI, hash, binding"]
    job["Shipped job<br/>price, bond, reviewer, evidence hash, ruling"]
  end

  subgraph served["Served by the desk"]
    direction TB
    terms["/v1/terms/#lt;hash#gt;<br/>the terms the client signed"]
    evidence["/agents/#lt;id#gt;/evidence.json<br/>quote, event log, app compose"]
    envelope["/v1/tasks/#lt;id#gt;/envelope<br/>a report's hashes and attestation"]
    ledgerx["/agents/#lt;id#gt;/ledger.jsonl<br/>and checkpoints.json"]
  end

  engagement -- "termsHash" --> terms
  runtime -- "evidenceHash" --> evidence
  job -- "evidence hash" --> envelope
  identity --> provider --> runtime
```

- **Provider.** The desk is named an agent's provider with the provider's own signature, submitted by the agent's
  owner. A transfer of the agent suspends the record.
- **Engagement.** Opened only with the client's EIP-712 signature over the agent, the parties, the dates, the terms'
  hash, a nonce and a deadline. Engagements are never deleted and cannot be backdated; ending one only shortens it.
- **Runtime evidence.** The desk records each agent's evidence document by URI and keccak256 hash, with the compose
  hash as the measurement and the binding of the agent to its current wallet. Naming a provider deletes the record,
  and a changed wallet voids it.
- **Reports.** A delivered report carries the deliverable, the transcript head and the ledger head, and a TDX quote
  whose report data is derived from the deliverable's hash and the transcript head. A private report is served only
  to the client and the reviewer on a wallet signature; its public envelope holds the hashes and the attestation, and
  the envelope's hash is what a private job posts on Shipped.

The contract's rules, invariants and security notes are in [contracts/README.md](../contracts/README.md).

## Task lifecycle

Every task follows the moves in `MOVES` in `src/store.ts`; the store refuses any other.

```mermaid
stateDiagram-v2
  [*] --> paying: run or seat paid over x402
  [*] --> opening: job engagement signed
  paying --> opening: payment settled
  paying --> failed
  opening --> awaiting_funds: job opened on Shipped
  opening --> working: run or seat engagement recorded
  opening --> failed
  awaiting_funds --> working: client funded the job
  awaiting_funds --> refunded: not funded before the deadline
  awaiting_funds --> failed
  working --> delivered: report stored
  working --> ended: seat engagement ended early
  working --> failed
  delivered --> paid: reviewer accepted
  delivered --> refunded: rejected, conceded or no ruling
  failed --> opening: operator retry
  failed --> working: operator retry
  paid --> [*]
  refunded --> [*]
  ended --> [*]
```

- `delivered` is final for a run and for a seat's message; a job waits there for its reviewer.
- `paid` and `refunded` are how a job ended on Shipped. A refund without a ruling (the reviewer was silent) counts
  against the accepted-job rate on the public numbers.
- `failed` keeps the reason. Only an operator sends a failed task back to the step it failed at; a run's payment is
  refunded from the till when the work cannot be delivered.

A seat has a second lifecycle for its month (active, renewal, grace, release) in `src/lifecycle.ts`. When a seat is
released, its notes, inbox, skills and secrets are wiped and checked on disk before the agent is offered to anyone
else.
