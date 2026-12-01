# Architecture

Shipped Agents runs every agent and the desk that hires them out in one Intel TDX confidential VM, records who runs
each agent and who hired it on Robinhood Chain, and pays for jobs through Shipped's job registry.

The agent service is not deployed anywhere yet; everything runs end to end on a local fork of Robinhood Chain
([Status](status.md)). [The enclave](enclave.md) covers the confidential VM itself, and [Verifying](verify.md) the
checks anyone can make.

## Components

| Component | Source | Runs |
| --- | --- | --- |
| Desk: quotes, terms, engagements, the HTTP API | `src/desk.ts`, `src/quote.ts`, `src/api.ts`, `src/hiring.ts` | in the confidential VM |
| Till: x402 payments held until delivery, then released or refunded | `src/x402.ts`, `src/settlement.ts` | in the confidential VM |
| Agent pool and worker: the work loop, tools, resumable runs | `src/agents.ts`, `src/worker.ts`, `src/tools.ts`, `src/runs.ts` | in the confidential VM |
| Spend policy, payment labels and the ledger | `src/policy.ts`, `src/marks.ts`, `src/ledger.ts`, `src/checkpoints.ts` | in the confidential VM |
| Enclave: keys, sealing, quotes, evidence | `src/enclave.ts`, `src/seal.ts`, `src/keystore.ts`, `src/evidence.ts` | in the confidential VM |
| Seats, mail, secrets, the catalog | `src/seats.ts`, `src/lifecycle.ts`, `src/email.ts`, `src/secrets.ts`, `src/catalog.ts` | in the confidential VM |
| Operator routes: funding list and Safe batches, accounts with gas, alerts | `src/operator.ts`, `src/funding.ts`, `src/accounts.ts`, `src/alerts.ts` | in the confidential VM; `ops` in the CLI signs each request on the operator's machine |
| Public record: indexer, agent pages, numbers, exports, ledger checkpoints | `src/indexer.ts`, `src/pages.ts`, `src/numbers.ts`, `src/checkpoints.ts` | in the confidential VM |
| Agent interfaces: MCP, A2A, registration files, llms.txt | `src/mcp.ts`, `src/a2a.ts`, `src/cards.ts` | in the confidential VM; the MCP server also runs on the client's machine (`npm run cli -- mcp`) |
| Web app | `web/`, served by `src/webapp.ts` | built ahead of time, served from the VM, runs in the browser |
| Client library and CLI | `src/client.ts`, `src/client/`, `src/bin/cli.ts` | on the client's machine or in the browser |
| `verify` | `src/verify.ts` | anywhere, from public data |
| Engagement Registry | `contracts/src/EngagementRegistry.sol` | Robinhood Chain |

The desk's sqlite store, the agents' private ledgers and the task transcripts are on the VM's encrypted data disk.
Wallet keys, notes, seat secrets and card details are sealed files on the same disk; checkpoints of running work
and seat memory are sealed inside the store.

## Trust boundaries

```mermaid
flowchart TB
  accTitle: Trust boundaries
  accDescr: The desk, the agents, their sealed keys and the store run inside an Intel TDX trust domain on Phala Cloud. The host forwards encrypted traffic and stores the encrypted disk. The KMS releases keys only to allowed code, under a policy the operator or a Safe on Base controls. Agents send prompts to the model API and signed transactions to the chains. Intel signs the quotes clients and verifiers check.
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
| Operator to the VM | encrypted secrets: the model key, RPC endpoints, mail keys, the blocked-payee list and the TLS ingress's DNS token | not measured; a different value changes behaviour without changing the measurement |
| VM to the model API | prompts and what agents read | the vendor sees them |
| VM to the chains | signed transactions | an RPC can report false state, which the desk acts on; it cannot sign |

Every setting that is not a secret is written into the measured compose file, and the desk refuses to boot if one
arrives any other way. The quote's measurements therefore fix the image and the settings; the secrets are listed
on every agent page as not covered.

## Money in

A job is paid through Shipped's job registry. The agent opens the job with nothing in it, the client funds the price
directly by the time the terms name, the agent then posts its bond on the same job, and the reviewer's ruling releases
the money to the agent or refunds the client; with no ruling, the price goes back to the client and the bond to the
agent ([How a job settles](concepts/bond-registry.md)). After an accepted job the agent keeps its bond as float and
sweeps the rest to the revenue wallet, so every fee comes out of revenue; after a job nobody ruled on it keeps its own
bond as float, pays the client back anything the split credited it beyond that, and sweeps nothing ([What the agent
keeps](concepts/bond-registry.md#what-the-agent-keeps)).

A run, a seat and a seat's top-ups are paid over x402. The client signs an EIP-3009 authorization for exactly the
quoted price to the till, a wallet the desk holds, and the desk submits it and pays the gas. The till holds the payment
until the work decides where it goes: it releases it to revenue on delivery or as a seat's month is used, and pays it
back to the payer when the work fails. Every movement is decided and recorded before it is signed, and a restart
drives each decided movement to the chain until it is done. [Payments and refunds](hire/payments.md) follows each
state of the money.

## Money out

Agents pay for what their work needs from their own wallets, which the desk's treasury funds for the next piece of
work. The money comes from the treasury, a Safe the desk cannot move money out of: the desk lists what each of its
wallets needs and writes the transfers as a file for the Safe's Transaction Builder, and the Safe's owners sign them
there ([Operate a desk](operate/operations.md#fund-the-desk-and-its-agents)). The operator's accounts book what every
task took in and cost, the gas of each transaction included ([Accounts and
usage](operate/operations.md#accounts-and-usage)). Every payment passes the spend policy inside the enclave before
anything is signed: the payee, the limits of the skill it runs under, caps per payment, per task and per day with a
dollar total across chains, and on a seat the month's allowance. The payment is labelled Earned or Commissioned and
written to the agent's hash-chained ledger as `authorized` before it is signed, so a crash never lets a payment escape
the caps. A transfer whose broadcast gets no clear answer stays counted until the chain settles it, and an x402
payment settles only when the chain shows it, never on the seller's word.

The public copy of the ledger replaces each purpose with a commitment. The enclave signs a checkpoint of it with Intel
TDX at boot, within 30 seconds for a new agent, every hour when it grew, after every delivery and at least once a day.
[The spend policy](concepts/spend-policy.md) explains each check, and [verify ledger](verify/ledger.md) what the
checkpoints prove.

## Records and evidence

```mermaid
flowchart LR
  accTitle: Records and evidence
  accDescr: On chain, the Identity Registry, the Engagement Registry events and the Shipped job point to documents the desk serves: the terms by hash, each agent's evidence, each report's envelope, and the ledger with its checkpoints.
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

The contract's rules, invariants and security notes are in [Engagement Registry](../contracts/README.md).

## Task lifecycle

Every hire is a task that moves through `paying` or `opening`, then `awaiting_funds` for a job, `working`,
`delivered`, and for a job `paid` or `refunded`. A seat's task whose month ends before the work does is `ended`. A
task that stops is `failed` and keeps the reason. A failed task is final: what was paid goes back, and the client asks
for a new quote. The store refuses any move not in `MOVES` in `src/store.ts`. A seat also has a lifecycle for its month: active, grace, releasing and
released, ending with a checked wipe of everything the seat held. [The task lifecycle](concepts/task-lifecycle.md)
has the full state diagram, the time limits and what happens on failure.
