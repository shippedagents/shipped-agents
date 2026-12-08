# Contributing

Thank you for taking the time to improve Shipped Agents.

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md). Security issues never go in a public issue or
pull request: see [SECURITY.md](SECURITY.md).

## Before you write code

Open an issue first for anything larger than a small fix: a new feature, a change to a public interface, the API, an
on-chain format or the spend policy. Agreeing on the approach before the work starts saves everyone a rewrite. A
small bug fix with a test that shows it can go straight to a pull request.

The project is pre-release. Interfaces can still change, but a change that breaks the API, the client library, a
signed message or a document format needs a reason in the issue and a line in [CHANGELOG.md](CHANGELOG.md).

## Setup

You need:

- Node 24 (the code is TypeScript that Node runs directly; there is no build step for the server);
- [Foundry](https://getfoundry.sh): `forge` for the contracts and `anvil` for the unit tests, which start a local
  chain. CI runs both on Foundry 1.8.1. The fork tooling is tested on anvil 1.5.1, which the Fork rehearsal job pins.
  anvil 1.8.1 runs it too, except that a call made before the fork mines its first block fails there;
- for the web app's browser tests, the Chromium build that `playwright-core` 1.65.1 expects:
  `npx playwright-core install chromium`. Without it those tests are skipped. `WEB_BROWSER=webkit` or `firefox` runs
  them in that engine instead, after `npx playwright-core install webkit` or `firefox`; CI runs all three.

```sh
git clone https://github.com/shippedagents/shipped-agents.git
cd shipped-agents
npm ci
```

## Checks

Every pull request runs these in CI, and all of them must pass:

```sh
npm run typecheck            # the server, tests and tooling
npm run typecheck:web        # the web app under the browser's types
npm test                     # unit tests, including the web app's build, mount and browser tests
npm run contracts:test       # forge tests: spec, fuzz, security and invariants
(cd contracts && forge fmt --check)   # the contracts' formatting
npm audit --audit-level=moderate
```

CI also builds the web app twice and compares the output byte for byte, checks the contract gas snapshot, checks that
`src/abi` is the contract it tested, builds the Docker image, checks that it holds no TypeScript compiler, boots it in
development mode, rebuilds it from scratch to compare the image digest, and runs CodeQL.

### The gas snapshot

CI checks `contracts/.gas-snapshot` against the figures its own runner produces (Ubuntu, Foundry 1.8.1). After a change
to a contract or to its tests, renamed tests included, update the file with CI's command and commit it:

```sh
cd contracts
forge snapshot --no-match-path test/EngagementRegistry.invariant.t.sol --fuzz-seed 0x5a -j 1
```

On another platform the fuzz figures can come out slightly different, so the Contracts job's Gas snapshot step may
still fail. Its log lists each entry that differs, with the figures CI measured as `consumed`: put those into
`.gas-snapshot` and push again.

A separate job, Fork rehearsal, runs the smoke desk, the fork rehearsal and the fork tests on an anvil fork of
Robinhood Chain through its public RPC. It is not a required check, so an outage or a rate limit there does not block
a merge; read its result before merging a change to the desk, payments, seats or the worker.

Some tests need things that are not always available, and skip with the reason when they are missing:

| Test | Needs |
| --- | --- |
| The hire and the wallet rotation on a fork | `SA_FORK_TEST=1`; `FORK_RPC_URL` names the Robinhood Chain mainnet endpoints, the SDK's public ones when unset (the Fork rehearsal job sets `SA_FORK_TEST` and uses those) |
| The TDX path against dstack's simulator | `DSTACK_SIMULATOR_ENDPOINT`, a dstack 0.6 simulator socket ([docs/enclave.md](docs/enclave.md#the-simulator)) |

Run them when your change touches what they cover. Before a change to the desk, payments, seats or the worker,
also run the fork rehearsal and the smoke desk locally:

```sh
export FORK_RPC_URL=https://rpc.mainnet.chain.robinhood.com
export ANVIL_BIN=<path to anvil 1.5.1>
npm run rehearse:fork
npm run smoke:desk
```

The rehearsal runs its scenarios in groups, each on a fresh fork, because the public endpoint serves a forked block's
state for only about ten minutes; a group that fails on fork trouble alone runs once more.

When a route or its schema changes, regenerate the API reference with `npm run api-docs` (a test fails while
`docs/api.md` is stale). When a setting, a command's help, an error code or an MCP tool changes, regenerate the
references taken from the code with `node --disable-warning=ExperimentalWarning ops/docs-reference.ts`: it reads
`.env.example` and scans `src/`, `ops/` and `test/`, stops when the code reads a setting `.env.example` does not list or
the other way round, and CI runs it with `--check`. When the contract changes, regenerate the ABI and bytecode with
`npm run abi`.

## Sensitive areas

Some code decides where money goes or what a reader can trust. Changes there get a closer review and need more
evidence. [.github/CODEOWNERS](.github/CODEOWNERS) routes them to the maintainers.

**The Engagement Registry (`contracts/`).** The contract has no owner and no upgrade path, so a deployed mistake is
permanent. A change to `contracts/src/` needs:

- a test for every rule it adds or changes, in the spec suite, and fuzz or invariant coverage where it applies;
- `FOUNDRY_PROFILE=deep forge test` run locally, with the result in the pull request;
- the gas snapshot updated ([The gas snapshot](#the-gas-snapshot));
- `npm run abi`, so `src/abi/` stays byte for byte what `forge build` produces;
- an update to `contracts/README.md` when a rule, an invariant or a security note changes.

**The spend policy and the ledger** (`src/policy.ts`, `src/marks.ts`, `src/ledger.ts`, `src/payments.ts`,
`src/tools.ts`, `src/settlement.ts`, `src/buy.ts`, `src/skills/limits.ts`). A change must not let any payment be
signed before the policy has allowed it and the ledger has recorded it. Every new refusal needs a test that shows
nothing was signed. A change that raises a default cap, adds a payment path or changes how a payment is labelled
needs an issue first, and the pull request says so in its first line.

**The enclave and the evidence** (`src/enclave.ts`, `src/evidence.ts`, `src/seal.ts`, `src/keystore.ts`, `deploy/`,
`Dockerfile`). Anything that changes what is measured, what `verify` checks or how keys are sealed must keep every
existing check passing on the recorded fixtures in `test/fixtures/dstack/`, and must update
[docs/enclave.md](docs/enclave.md) and [docs/verify.md](docs/verify.md). A check is never weakened to make a test
pass.

## Style

- Match the code around you. Keep functions small, prefer early returns, and add a dependency only after an issue
  agrees on it. Dependencies are pinned to exact versions.
- Comments explain why, not what.
- Text a customer reads (pages, errors, the CLI, the web app) is plain and specific: what happened and what to do
  next. Tests in `test/cards.test.ts`, `test/pages.test.ts` and `test/web-state.test.ts` check some of it.
- Never log or print a key, an RPC URL, a secret or a private report.

## Commits and pull requests

- Commit messages are short, lowercase and in the imperative: `refuse a seat quote whose skills are withdrawn`.
- Keep a pull request to one change. Describe what changed and why, link the issue, and list the checks you ran,
  including any of the optional ones above.
- Pull requests are squash-merged once CI passes and a maintainer has approved.

## Licence

By contributing, you agree that your contribution is licensed under the [MIT License](LICENSE), and that
contributions to the Solidity sources and tests in `contracts/` are dedicated to the public domain under CC0-1.0,
like the files they change.
