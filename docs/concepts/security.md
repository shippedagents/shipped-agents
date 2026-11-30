# Security

Shipped Agents moves money on behalf of the people who hire its agents, so the design keeps every decision that
matters checkable: who signed what, which code holds an agent's keys, and where each payment went. This page explains
the measures in the code, what each one covers, and how to report a problem. What the enclave does not protect is set
out in [The enclave](../enclave.md#what-the-enclave-protects-and-what-it-does-not).

## No accounts, no passwords, no API keys

A caller proves who it is by signing with its wallet. A client consents to a hire with an EIP-712 signature over the
exact engagement; reads of a private report or a seat need a signature over a short message that names the task or the
seat and the time; every action on a seat carries a signature over a hash of its content, usable once within ten
minutes; an operator signs the method, path, time, a single-use nonce and a hash of the body, valid for a minute. There
is nothing to steal from the desk that would let someone act as a client. [Signatures and
authentication](../reference/authentication.md) gives each message byte for byte.

Signatures from smart accounts are checked on chain (ERC-1271, and ERC-6492 before the account is deployed). A chain
that cannot be read makes the request fail with a retry, never a refusal that looks like a bad signature.

## Clients check before they sign

The client library, the command line and the web app check every quote before the wallet signs: the terms against the
request, the document at the terms' address against the hash being signed, and the chain, registry, price and till
against what the desk publishes. A job is funded only after the client reads it back from the chain and every term
matches. An x402 payment is signed only for exactly the quoted price, in USDG, to the published till. Any difference
stops the hire before anything is signed or paid, and you can pin the registry and the till yourself instead of taking
them from the desk ([Before you hire](../hiring.md)).

## Keys stay in the enclave

Each agent's wallet key and the desk's key are created inside an Intel TDX confidential VM and written to disk only
sealed. Each agent publishes evidence, signed by the hardware, that binds its wallet to the code that holds the key,
and anyone can check it with `npm run cli -- verify agent`. The evidence shows which code runs; it does not by itself
keep the operator out. Under Phala Cloud's default key service, Phala and whoever controls the deployment could start
other code that reads the sealed keys. Under the on-chain key service on Base, new code gets keys only after the app's
Safe approves its compose hash in a public transaction. No deployment exists yet, so neither is in use.
[The enclave](../enclave.md#who-can-run-other-code-against-the-keys) states exactly what each mode allows.

## The desk refuses a configuration it did not measure

Every setting but the secrets is written into the measured compose, and at boot the desk refuses to start when the
configuration it runs with is not that one: a setting arriving from the environment, an encrypted variable that
reaches anything but the setting of its own name, settings or code taken from outside the compose, or a compose that is
not plain YAML. `verify agent` applies the same rule to an agent's evidence (`settings_measured`). Outside development
mode the desk also refuses to start without a blocked-payee setting, and its readiness check reports whether operator
wallets and trusted proxies are set.

## Spending is capped before anything is signed

Agents pay under caps per payment, per task and per day, a dollar total across chains, a seat's monthly allowance and
the limits of the skill a payment runs under. A blocked-payee list refuses known bad addresses. Every payment is
written to a hash-chained ledger before it is signed, and its public copy is checkpointed by the hardware. Nothing an
MCP server, a web page or a skill's text returns can make an agent sign. [The spend policy](spend-policy.md) covers each
check.

## Outbound requests go through a guard

Every request an agent's tools make, every request to the seat mail provider and every attachment address a provider
names goes through one network guard. It allows https only, resolves the host itself and connects to exactly the
address it checked, refuses any address that is not on the public internet (loopback, private, link-local,
carrier-grade NAT, documentation and cloud metadata ranges, and IPv6 forms that embed an IPv4 address: mapped,
translated, NAT64, 6to4 and Teredo), follows no redirect, and caps the time and the size of each answer. A task may make
a limited number of requests ([Configuration](../reference/configuration.md) lists the `SA_NET_` settings).

## Secrets never reach the model

A seat's secrets are sealed per seat, per skill and per name. The agent writes a reference such as
`{{secret:CRM_API_KEY}}` in a header, and the runtime fills the value in only for that skill's own hosts, over https.
Every answer is scrubbed of stored values before the agent or the transcript sees it. The desk never prints or serves
its own secrets: the model key, RPC endpoints, mail keys and the blocked-payee list stay out of logs, pages, exports and
`/v1/config`, and logs cut every URL to its scheme. [MCP connectors and secrets by
reference](../products/connectors.md) has the rules.

## The web app

The desk serves its web app with a content security policy that allows scripts, styles and fonts from the desk only,
no inline script and no `eval`, and no other site may frame it. Images in a report are never loaded by the page. The build is
reproducible byte for byte, and its manifest's tree hash is in the image, so anyone can rebuild it from the release's
commit and compare. [The web app](../web.md) lists every header.

## The contracts

The Engagement Registry has no owner, no upgrade path and no payable function. Its rules are covered by specification,
fuzz, security and stateful invariant tests, and the suite was checked by breaking the contract on purpose in eighteen
ways: each break made at least one test fail. Its security notes cover replay, signature malleability, contract
signers, unbounded lists and the upgradeable Identity Registry it reads ([Engagement
Registry](../../contracts/README.md#security-notes)). It is not deployed on any mainnet yet.

Shipped's job registry, which holds a job's money, is live and not upgradeable
([How a job settles](bond-registry.md)).

## How the code is checked

Every change to the repository runs these checks: type checks for the server and the web app; the unit tests, which
start a local chain and drive the desk, the till and the web app's flows in a browser; the contract tests and their
gas snapshot, and the contract's ABI against a fresh build; a dependency audit and npm's signature check; a build of
the web app twice, compared byte for byte; the release image built twice from scratch, whose manifests must match,
then booted read-only in development mode against a local chain, where its health, readiness, record, numbers and web
routes must answer and it must stop cleanly; and CodeQL's security queries over the TypeScript and the workflows. A
separate job runs the smoke desk, the fork rehearsal and the fork tests against Robinhood Chain's public RPC.
Dependencies are pinned to exact versions, workflow actions to commit hashes, and Dependabot proposes updates weekly.

## Reporting a vulnerability

Report privately, never in a public issue: use GitHub's
[private vulnerability reporting](https://github.com/shippedagents/shipped-agents/security/advisories/new) on the
repository, or write to contact@shippedagents.com with "Security" in the subject. Every report is acknowledged within
five working days. The [Security policy](../../SECURITY.md) lists what is in scope, what a useful report contains and
what to expect.
