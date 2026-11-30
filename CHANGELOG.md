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
