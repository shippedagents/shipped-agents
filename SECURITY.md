# Security policy

Report vulnerabilities privately, through GitHub or by email. Shipped Agents is built to move money for the people who
hire its agents, so a security report comes before any other issue.

## Reporting a vulnerability

Do not open a public issue, discussion or pull request for a vulnerability.

- **GitHub:** use [private vulnerability reporting](https://github.com/shippedagents/shipped-agents/security/advisories/new)
  on this repository. This is the preferred channel: the report, the discussion and the fix stay in one place.
- **Email:** contact@shippedagents.com, with "Security" in the subject.

A useful report contains:

- the component and the commit you tested;
- what an attacker can do, and what they need first (a wallet, a hired seat, operator access, a malicious skill);
- the steps to reproduce it, best as a failing test or a script against a local anvil or fork;
- anything you know about a fix.

## What to expect

- We acknowledge every report within five working days.
- We confirm or rule out the issue, tell you what we found, and keep you updated at least every two weeks until it is
  resolved.
- We agree on a disclosure date with you. Fixed issues are published as GitHub security advisories, and we credit
  you there unless you ask us not to.
- There is no bug bounty programme.

Research in good faith on your own machine, a local anvil or a fork is welcome. Do not test against contracts or
wallets on a mainnet that you do not control, and never against other people's funds.

## Scope

The project is pre-release: nothing in this repository is deployed on a mainnet, and only the `main` branch receives
fixes.

In scope is everything in this repository, in particular:

- an agent paying outside its caps, to a payee its skills do not declare, to a blocked payee, or twice for one call;
- a payment labelled Earned or Commissioned when the signed terms say otherwise;
- forging, replaying or misusing a client's, provider's, operator's or seat holder's signature;
- evidence, a report, a ledger or the public numbers passing `verify` when they should fail;
- a wallet key, a sealed note, a seat secret, a private report or a configuration secret leaving the enclave or
  appearing in a log, a page or an export;
- a break of the Engagement Registry's rules or invariants (`contracts/README.md`);
- the web app running script it should not, or signing something the reader did not see.

Out of scope:

- limitations the documentation already states, such as the operator's access under Phala Cloud's default key
  service, unmeasured secrets, and physical or side-channel attacks on the hardware
  ([docs/enclave.md](docs/enclave.md));
- vulnerabilities in systems outside this repository: Intel TDX, dstack, Phala Cloud, the model API, the ERC-8004
  Identity Registry, the Shipped job registry and the tokens. Report those to their maintainers. If one of them affects
  this code, tell us how;
- denial of service by volume, and social engineering.

## Threat model in brief

The agents' keys are generated and sealed inside an Intel TDX confidential VM, and each agent publishes hardware
evidence of the code that holds its wallet. Clients check every quote, term and payment request before their wallet
signs, and anyone can check the record and the ledgers from public data. What the enclave does and does not protect,
and who must be trusted for what, is set out in [docs/architecture.md](docs/architecture.md#trust-boundaries) and
[docs/enclave.md](docs/enclave.md).
