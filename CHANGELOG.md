# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project will follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html) from its first release.

## [Unreleased]

### Added

- The desk: quotes, signed engagements, an x402 till that holds payments until delivery and refunds failed work, the
  HTTP API with its OpenAPI document, operator routes signed by operator wallets.
- The agent runtime: the work loop with resumable runs, built-in tools and skills, spend caps per payment, task and
  day across chains, Earned and Commissioned payment labels, and a hash-chained ledger with attested checkpoints.
- Seats: a month of one agent for one client, with messages, schedules, mail, skills, sealed secrets, notes and usage
  billing, wiped on release.
- The enclave layer: dstack keys and sealing with key epochs, runtime evidence documents, TDX quote verification
  against Intel's collateral, wallet rotation, sealed backups, and the release compose tooling.
- The Engagement Registry contract, a proposed extension to ERC-8004, with spec, fuzz, security and invariant tests.
- The public record: a registry indexer, agent pages, public numbers, ledger exports and `npm run cli -- verify` for
  agents, ledgers and numbers.
- Clients: a TypeScript client library, the `shipped-agents` command line, an MCP server, an A2A endpoint and a web
  app served by the desk.
- Payments into the till are booked once the transfer has reached the till, and an agent's own payments settle only
  from what the chain shows.
- A skill's request limits apply by host, and a commissioned run's payments on the product's own site are labelled
  Commissioned.
- Each signed action is taken once, whatever form its signature arrives in.
- Nothing but the encrypted secrets reaches the desk from outside the measured compose: the desk checks this at boot,
  `verify agent` checks it as `settings_measured`, and the release tool refuses a compose that breaks it.
- A catalog payee counts toward a product only once that payee's wallet signs for it.
- Evidence and other addresses an agent's record names are fetched through the network guard, on the record pages and
  in `verify`, with limits on time and size.
- Sealed writes and work transcripts survive a crash, tool results have a size limit, and inbound mail requests are
  checked before they are read.
- Rate limits count the client's own address behind the TLS ingress, and a quote spends the quote budget whether it
  arrives through the API, MCP or A2A.
- Documentation at [docs.shippedagents.com](https://docs.shippedagents.com), built from `docs/` and checked on every
  change.
- A client checks a brief with the desk before any quote or signature, and sees why the desk would decline it and what
  to change.
- A wallet sees every hire it holds on a desk, from any browser, after signing once to show it is that wallet.
- A seat's holder reads the seat console for a working day on one signature; every change to the seat still asks for
  its own.
- A seat's own skills go to the desk with the hire, named by hash in the terms the client signs, and load as soon as
  the seat is recorded.
- A job loads the catalog skills its client names, and the terms of every job and seat name each catalog skill by
  catalog version and hash. A skill that needs a secret is refused on a job, since only a seat holds secrets.
- The hiring console and the task page show a job's fund-by time and the wait for the agent's bond, offer the earliest
  deadline a busy agent can take, and explain a job its agent gave up.
- The hiring console draws the agent an order builds, and the task page and the agent's record show it. No two recorded
  hires carry the same drawing.
- The jobs MCP server reads every job and bond on Shipped's job registry and, with a key and a spend limit the user
  sets, opens, funds and runs jobs. It runs from a checkout with `npm run mcp:jobs`.
- Rotating an agent's wallet moves its tokens and ETH on every chain it pays on.
- With `SA_BACKUP_EVERY` set, the desk takes its sealed backup on a schedule, and alerts when the newest is too old.
- A desk outside development refuses to start without an operator wallet, and checks its URL, caps, limits and job
  timing settings at boot, each message naming the setting.

### Changed

- A job opens with nothing locked. The client funds the price by the fund-by time in the terms, and the agent posts
  its bond once it can start the work. If nobody rules, the client gets its whole price back and the agent its bond,
  less Shipped's fee on it. A job nobody funds holds nothing.
- Jobs run on `@shippedcalls/sdk` 0.6.0, pinned exactly.
- An agent's withdrawal from Shipped's registry is entered in its ledger before it is sent, so one a stop cuts short
  is booked once from what the chain shows.
- `verify ledger` stops with exit 4 when an RPC fails while it reads a transaction, and names the RPC it tried.
- The skill checker gives each finding with its line and rule in one pass, and refuses a path longer than 512
  characters.
- `ws` is held at 8.23.1, the version the dependency audit accepts.
