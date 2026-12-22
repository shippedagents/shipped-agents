# Configuration

Look up any setting the desk, the CLI or the repository's tooling reads: where it comes from in a release, its default,
what it does and the code that reads it. The tables are generated from the code, so they list exactly what it reads.

## How settings reach the desk

Every setting is an environment variable. The desk reads no configuration file: `.env.example` lists every setting
with its default and marks the secrets, but nothing loads it for you. [Run a desk with your own
settings](../operate/development-desk.md) shows a working set for a development desk.

The **Kind** column says where a setting comes from in a release:

| Kind | Meaning |
| --- | --- |
| Desk, measured | Written as a literal value into the release's compose file, which dstack measures. Inside an enclave the desk refuses to start if one arrives any other way or with another value. |
| Desk, secret | Passed only as an encrypted variable, outside the measured compose. [Releasing the enclave](../release.md#secrets) lists them and what each can change. |
| Desk, sealed | Passed inside `SA_PINNED`, an encrypted variable whose sha256 the compose measures as `SA_PINNED_SHA256`. A development desk may set it on its own. |
| Development only | `SA_DEV` and the docker launcher's settings, which a release never sets. |
| Client | Read by the CLI, the client library or the local MCP server, on the user's own machine. |
| Tooling | Read by the repository's scripts and tests. |

## What a deployment must set

- Outside development mode the desk does not start without the four prices: `SA_PRICE_JOB_MIN`, `SA_PRICE_JOB_MAX`,
  `SA_PRICE_RUN` and `SA_PRICE_SEAT`. In development mode they have test values.
- It never starts without `SA_ENGAGEMENT_REGISTRY`.
- `ops/release-compose.ts` also requires `SA_PUBLIC_URL` (https), `SA_CHAIN_ID`, `SA_REGISTRY_FROM_BLOCK`,
  `SA_REVENUE_WALLET`, `SA_TREASURY`, `SA_OPERATORS` and `SA_DATA_DIR` (on the `/data` volume) in the release file,
  keeps `SA_PORT` at 8080, and refuses `SA_DEV`, any secret, and any name the desk does not read.
- Outside development mode the desk does not start without `SA_BLOCKED_PAYEES` among its encrypted variables: the
  payees agents may never pay, comma-separated. It may be empty: an agent may then pay any payee its caps allow.
- Outside development mode the desk does not start without `SA_BLOCKED_WALLETS` among its encrypted variables: the
  wallets it takes no work from, as client or reviewer, comma-separated, or empty to block none. A release sets it to
  the EVM addresses on the US Treasury's SDN list, which `ops/blocked-wallets.ts` prints
  ([Releasing the enclave](../release.md#build-the-blocked-wallet-list)).
- The desk does not start with `SA_BOND_DAY` below one bond on the largest job it quotes (`SA_PRICE_JOB_MAX` times
  `SA_WORKER_BOND_BPS`): the agent could never take that job.
- Outside development mode the desk does not start without at least one operator wallet in `SA_OPERATORS`: nobody
  could refund, back up or rotate otherwise. A development desk starts without one and logs a warning.
- Outside development mode the desk does not start without `SA_PUBLIC_URL` set to its https address. Plain http is
  taken in development mode only.
- Outside development mode it logs a warning when no trusted proxy (`SA_TRUSTED_PROXIES`) is set; `/ready` reports
  the operators and the proxies.
- At any time the desk does not start when a setting has a value it does not take, and the message names the setting:
  `SA_CAPS`, `SA_LIMITS` and `SA_SIGN_DOMAINS` that are not JSON of their shape, or that have a field they do not know, `SA_TOPUP_MIN`
  above `SA_TOPUP_MAX`, `SA_IDLE_SEATS` above 1,000 or `SA_POOL_AGENTS` above 200, among others.

## What the desk publishes

`GET /v1/config` serves the settings clients rely on: the chain, the public address, the runtime (`dev` or `tdx`), the
Engagement Registry, the revenue wallet, the treasury, the till, the prices, the bond, the review window, the caps on
each chain the agents pay on, the model, whether the desk takes work (`takesWork`, false when it has no model key),
whether seat mail is on, `buy` (true when `SA_CARD_SELLER` names a card seller, so agents can buy prepaid cards), and
the seat settings. Mail shows as on only when its provider, key, webhook secret and
domain are all set. The desk logs the same view when it starts. Keys, RPC URLs,
webhook secrets and the blocked payees are never served or logged.

## Units

Each row gives its unit. Durations are in seconds unless the name ends in `_MS`, `_DAYS` or `_MINUTES`. Prices, top-ups
and the seat allowances are in USDG. `SA_CAPS` takes token base units, and `SA_CAPS_TOTAL` and the card limits take
dollars.

<!-- generated:configuration -->

### Runtime

| Setting | Kind | Default | What it does | Read in |
| --- | --- | --- | --- | --- |
| `SA_DEV` | Development only | none | 1 runs outside a TEE with a local sealing key. Everything it produces is marked dev, and verify refuses dev evidence unless given --allow-unattested. Never set it in a release. | `src/config.ts`, `src/evidence.ts`, `ops/release-compose.ts`, `ops/scripted-desk.ts` |
| `SA_DATA_DIR` | Desk, measured | `./data` | Where the desk keeps its store, its sealed keys and its notes. | `src/config.ts`, `ops/release-compose.ts` |
| `SA_HOST` | Desk, measured | none | The address the desk listens on: 127.0.0.1 in development, every interface otherwise. Set 0.0.0.0 to reach a development desk in a container through a published port. | `src/config.ts` |
| `SA_PORT` | Desk, measured | `8080` | The port the desk listens on, from 1 to 65535. | `src/config.ts` |
| `SA_PUBLIC_URL` | Desk, measured | `http://localhost:8080` | The desk's own address, which every signed message names, and the one in links, terms URIs and evidence URIs: an origin with an optional path, and no user name, query or fragment. Outside development mode it is required and https. | `src/config.ts`, `src/email.ts`, `ops/release-compose.ts` |
| `SA_CHAIN_ID` | Desk, measured | `4663` | The chain the desk works on: 4663 is Robinhood Chain. | `src/config.ts`, `ops/release-compose.ts` |
| `SA_RPC_URL` | Desk, secret | none | Robinhood Chain RPC endpoints, comma-separated. Never printed or served. Public endpoints when unset. | `src/config.ts`, `src/evidence.ts`, `src/verify.ts`, `ops/scripted-desk.ts` |
| `SA_PCCS_URL` | Desk, measured | none | The PCCS (Intel's provisioning certificate caching service) that TDX quote checks read Intel's collateral from. Phala's when unset. | `src/bin/cli.ts`, `src/bin/mcp.ts`, `src/config.ts`, `src/verify.ts`, `ops/specialist-canary.ts` |
| `SA_WEB_DIR` | Desk, measured | `web/dist` | Where the desk finds the web app build (node ops/build-web.ts). | `src/bin/desk.ts`, `ops/scripted-desk.ts` |

### Record and money

| Setting | Kind | Default | What it does | Read in |
| --- | --- | --- | --- | --- |
| `SA_ENGAGEMENT_REGISTRY` | Desk, measured | none | The Engagement Registry's address (contracts/deployments/<chain>.json). | `src/config.ts`, `src/verify.ts`, `ops/release-compose.ts` |
| `SA_REGISTRY_FROM_BLOCK` | Desk, measured | `0` | The block the Engagement Registry was deployed in; the indexer reads its events from there. | `src/config.ts`, `ops/release-compose.ts` |
| `SA_REVENUE_WALLET` | Desk, measured | none | Where revenue goes. x402 payments are off without it. | `src/config.ts`, `ops/release-compose.ts` |
| `SA_TREASURY` | Desk, measured | none | The Safe that funds agents and the desk, at the same address on every chain. `ops funding --batch` writes its transfers for the Safe's owners to sign. | `src/config.ts`, `ops/release-compose.ts` |
| `SA_PRICE_JOB_MIN` | Desk, measured | Set per desk, published in `/v1/config` as `prices.jobMin` | The lowest price a job may be quoted at, in USDG. Required outside development mode. | `src/config.ts` |
| `SA_PRICE_JOB_MAX` | Desk, measured | Set per desk, published in `/v1/config` as `prices.jobMax` | The highest price a job may be quoted at, in USDG. Required outside development mode. | `src/config.ts` |
| `SA_PRICE_RUN` | Desk, measured | Set per desk, published in `/v1/config` as `prices.run` | The price of a commissioned run, in USDG. Required outside development mode. | `src/config.ts` |
| `SA_PRICE_RUN_MINUTE` | Desk, measured | Set per desk, published in `/v1/config` as `runMeter` | Optional USDG per started minute for a product run or one-off task. Unset keeps fixed pricing only. | `src/config.ts` |
| `SA_RUN_PAYOUT` | Desk, measured | Set per desk, published in `/v1/config` as `runMeter.payout` | Use desk by default or set agent to pay the signed worker wallets directly. | `src/config.ts` |
| `SA_SPECIALIST_FEE_MAX` | Desk, measured | Set per desk, published in `/v1/config` as `runMeter.specialistFeeMax` | The most a specialist's fee may be, in USDG, published as `runMeter.specialistFeeMax`. Setting it lets a one-off task authorize one specialist; unset, the desk takes no specialist hire. Needs SA_RUN_PAYOUT=agent. | `src/config.ts` |
| `SA_RUN_PILOT` | Desk, measured | Set per desk, published in `/v1/config` as `runMeter.pilot` | Optional public pilot wallet. Limits metered quotes and payment to that client and payer for one attempt. Fixed-price work is unaffected. | `src/config.ts` |
| `SA_RUN_LIMIT` | Desk, measured | Set per desk, published in `/v1/config` as `runMeter.remaining` | Maximum metered admissions across restarts. A refund does not restore a slot. Incompatible with SA_RUN_PILOT. | `src/config.ts` |
| `SA_RUN_MODEL_CAP` | Desk, measured | Set per desk | Optional dollar limit on model use per metered run, shared by both agents. Requires a minute rate and cannot exceed SA_TASK_MODEL_CAP. | `src/config.ts` |
| `SA_RELEASE_GAS` | Desk, measured | none | A measured fleet proof renewal, as JSON: firstNonce, wallet, registry, previous measurements, agents, wallets, capWei and txWei (docs/operate/operations.md, Capped fleet renewal). Leave unset for normal operation. | `src/release-gas.ts` |
| `SA_PRICE_SEAT` | Desk, measured | Set per desk, published in `/v1/config` as `prices.seat` | The price of a month of a seat, in USDG. Required outside development mode. | `src/config.ts` |
| `SA_WORKER_BOND_BPS` | Desk, measured | `1000` | The agent's bond on a job, in basis points of its price. At most 2000, a fifth of the price. A bond is not held to SA_CAPS: it goes only to Shipped's job registry, in USDG, is at most this share of SA_PRICE_JOB_MAX, and counts against SA_BOND_DAY. | `src/config.ts` |
| `SA_HIRE_BOND_CAP` | Desk, measured | none | The most the agent's bond on one job is, in USDG: the bond is SA_WORKER_BOND_BPS of the price, up to this. Unset, the bond is that share of the price whatever the price. | `src/config.ts` |
| `SA_HIRE_MIN` | Desk, measured | none | The least a job hire comes to, in USDG, whether one agent works it or it is split into parts. Setting it lets a client split a hire into parts, each with its own brief and share of the price, within one job. SA_PRICE_JOB_MIN is then the least a part pays, and SA_PRICE_JOB_MAX is at least SA_HIRE_MIN and holds at least two parts. Unset, a job pays from SA_PRICE_JOB_MIN and is not split. | `src/config.ts` |
| `SA_HIRE_PARTS_PER_AGENT` | Desk, measured | none | How many parts one agent works in a hire, from 2 to 10, with SA_HIRE_MIN only. One agent works every part, so this is the most parts a hire has. Each part pays at least SA_PRICE_JOB_MIN, so this many parts at that price fit in SA_PRICE_JOB_MAX. Unset, 10, or as many as fit if fewer. | `src/config.ts` |
| `SA_SUBAGENTS` | Desk, measured | `0` | How many parts of hires the desk works at once, from 0 to 100, each by a subagent of its hire's agent, with SA_HIRE_MIN only. The rest wait to start. 0, the default, has one agent work a hire's parts in turn. Set it from the desk's own model limits and memory. The desk does not start with it unless SA_TASK_MODEL_CAP, SA_TASK_MODEL_SHARE_BPS and SA_HIRE_MODEL_CAP are set too. A hire keeps what it was quoted with until it ends. | `src/config.ts` |
| `SA_SUBAGENT_PARTS` | Desk, measured | none | The most parts a hire has when subagents work them, from 2 to 100. Each part pays at least SA_PRICE_JOB_MIN. Unset, 100, or as many as fit in SA_PRICE_JOB_MAX or SA_HIRE_MODEL_CAP if fewer. | `src/config.ts` |
| `SA_SUBAGENT_OUTPUT_TOKENS` | Desk, measured | `16000` | The most output tokens one of a subagent's model requests may produce, from 4096 and at most SA_MAX_TOKENS_PER_TURN. A part's share of its price has to hold one request of work and two to deliver after it at this size, so a smaller value lets a part pay less. | `src/config.ts` |
| `SA_HIRE_MODEL_CAP` | Desk, measured | none | The most one hire's parts may use in model together, in USDG, required with SA_SUBAGENTS. Each part has its own share of its own price, up to SA_TASK_MODEL_CAP. When they come to more than this, every part keeps what it needs to work and deliver, and what each has beyond that is cut alike. | `src/config.ts` |
| `SA_BOND_DAY` | Desk, measured | none | The rolling 24-hour limit on an agent's job bonds in USDG, including promises to accepted jobs. A full return confirmed on a paid job frees room early. Unset, the limit is the larger of the USDG perDay in SA_CAPS and one bond on the largest job. The desk requires at least one such bond. | `src/config.ts` |
| `SA_MIN_WORK_SECONDS` | Desk, measured | `2700` | The least time to a job's deadline at which its agent still takes it, in seconds: a job funded later is given up with nothing posted. By default the shortest deadline the desk quotes, an hour, less SA_DEADLINE_MARGIN_SECONDS, or the least it may be if that is more. At least SA_DEADLINE_MARGIN_SECONDS plus SA_FUND_BY_GRACE_SECONDS plus 300, and at most 604800, seven days. | `src/config.ts` |
| `SA_REVIEW_WINDOW` | Desk, measured | `259200` | How long a reviewer has after a job's deadline, in seconds: from 3600, an hour, to 2592000, thirty days. | `src/config.ts` |
| `SA_COUNCIL_READS_STEP_ONE` | Desk, measured | `0` | 1 offers Shipped's council as a job's reviewer. Every job is delivered in two steps, and the council would have to read step one with its members' keys, which it does not do yet; so this is off, and a quote naming the council is refused. The fork rehearsal turns it on for its council scenarios. | `src/config.ts` |
| `SA_PAUSED` | Desk, measured | `0` | 1 starts the desk paused: it takes no new quote, accept or paid hire, and everything already accepted runs to its end. The pause is kept in the data directory, so a desk paused with ops pause stays paused across restarts whatever this says; with 1 it is paused again at every start. ops resume lifts it. | `src/config.ts` |
| `SA_GROK_LAUNCHES` | Desk, measured | `1` | 0 switches Grok QA launches off: a seat's /grok bot and /grok build are refused, and a launch already queued is not sent. Status, cancel and site proofs still work. While the desk is paused, no launch is sent either. | `src/config.ts` |
| `SA_REPORT_BOARD` | Desk, measured | none | Leave unset to disable external reports. A measured JSON object with mode "identity", origin, site, title, agentId, wallet and name permits only status and enrollment. A paid release omits mode and adds the agreed poster, reservation policy and caps for reward, total, bond, gas and model. These settings are public. Requires an invite-only TDX desk that starts paused with exactly one operator. By default, remove the setting after settlement and allowance checks in a new release before resuming the desk. With "names" instead of agentId, wallet and name, every pool agent may sign in beside its desk work, on an open desk too: each takes the first free name at its first enroll, and agents listed under "signedIn" with their agentId, wallet, name and sign-in time keep them without signing in again. Each request names its agentId. With the bond pool off, ops funding adds a board bond and gas budget only for agents assigned a board name, including interrupted sign-ins. With the bond pool on, it keeps this reserve for every pool agent. | `src/board/auto.ts`, `src/board/buyer.ts`, `src/board/chain.ts`, `src/board/fleet.ts`, `src/board/otc.ts`, `src/board/stock.ts`, `src/board/worker.ts` |
| `SA_BOARD_PARALLEL` | Desk, measured | none | Set to 1 to dedicate the reserved board agent and its wallet to the board. The operator can resume invited hires only after another pool worker is ready and the desk is funded. | `src/board/chain.ts`, `src/pool/settings.ts` |
| `SA_BOARD_RESERVE_USDG` | Desk, measured | none | Positive USDG reserve for the dedicated wallet, required only with SA_BOARD_PARALLEL=1. The larger of this amount and the pool floor stays separate from the board bond. | `src/board/chain.ts` |
| `SA_BOARD_AUTO` | Desk, measured | none | Leave unset to keep board work by hand. A measured JSON object lets the pool agents it names take report jobs on the board by themselves: origin, site and title as in SA_REPORT_BOARD, and agents, a list of agentId, wallet and name. Optional limits, with their defaults: houseFunded false, maxRewardMicro 5000000, maxBondMicro 250000, minHours 24, jobsPerDay 1, agentBondMicro 500000, totalBondMicro 1250000, jobModelNanos 500000000, agentModelNanos 1000000000, totalModelNanos 5000000000 and gasWei 100000000000000. Agents take jobs only after ops board-auto start. Cannot be set beside SA_REPORT_BOARD, and stays set until every job it took is paid, dropped or closed. These settings are public. | `src/board/auto.ts` |
| `SA_BOND_POOL` | Desk, measured | none | 1 runs Shipped's bond pool: one wallet the desk generates and seals like the agents' keys. It sends each job's bond to the job's agent just before the agent posts it and each job's gas as the job needs it, and takes back returned bonds and pay until it holds its target, the bonds of open hires plus SA_POOL_HEADROOM. Only what is above the target goes on to SA_REVENUE_WALLET, which it needs. Its sends wait for two chain readers on different hosts to agree, so SA_RPC_URL names two hosts or more that serve balances at the safe block, and the desk does not start without them. With it on, a wallet's hires carry no bond until one was paid and accepted, unless Shipped's council reviews them, and /v1/config publishes firstBond. Not with SA_BOARD_PARALLEL. Unset or 0, each agent holds its own bonds. | `src/config.ts`, `src/funding.ts`, `src/pool/settings.ts` |
| `SA_POOL_BOND_MAX` | Desk, measured | none | The most one bond from the pool comes to, in USDG. At least the bond on SA_PRICE_JOB_MAX. Unset, 10. | `src/pool/settings.ts` |
| `SA_POOL_OPEN_BONDS` | Desk, measured | none | The most bonds the pool promises or has out at once, from 1 to 1000. Unset, 10. | `src/pool/settings.ts` |
| `SA_POOL_DAY_OUT` | Desk, measured | none | The most USDG that leaves the pool in a rolling day for bonds, board bonds and gas, in USDG. At least SA_POOL_BOND_MAX. Unset, 100. | `src/pool/settings.ts` |
| `SA_POOL_DAY_ETH` | Desk, measured | none | The most ETH that leaves the pool in a rolling day, as gas for the desk and its agents and for the pool's own transactions, up to 0.05. Unset, 0.001. | `src/pool/settings.ts` |
| `SA_POOL_HEADROOM` | Desk, measured | none | What the pool keeps beyond the bonds of open hires, in USDG: its target is those bonds plus this. At least SA_POOL_BOND_MAX. Unset, 30. | `src/pool/settings.ts` |
| `SA_POOL_SWAP_USDG` | Desk, measured | none | The most USDG one swap to ETH spends when the pool's gas runs low, from 0.5 to 25. On Robinhood Chain only, through Uniswap's ETH and USDG pool, bounded by Chainlink's price. Unset, 5. | `src/pool/settings.ts` |
| `SA_POOL_CLIENT_OPEN` | Desk, measured | none | The most hires in progress at once for a client wallet with no hire paid in full and accepted yet, bonded or not, from acceptance until the job ends, from 1 to SA_POOL_OPEN_BONDS. A wallet with such a hire has no such limit. Unset, the default in src/pool/settings.ts. | `src/pool/settings.ts` |
| `SA_POOL_FIRST_WAITING` | Desk, measured | none | The most first hires, from wallets with no hire paid in full and accepted, that wait for their payment at once across the desk, from 1 to 1000. Each holds its place for 15 minutes after its acceptance, and one network (an IPv4 address or an IPv6 /48) has at most one. Unset, the default in src/pool/settings.ts. | `src/pool/settings.ts` |
| `SA_INVITE_ONLY` | Desk, measured | none | 1 takes work from invited wallets only: a client wallet not on the desk's invite list gets 403 not_invited at quote, accept and a paid hire, and so does a run's or a seat's payer; a seat's holder keeps its renewal. Operators invite wallets with ops invite, or make codes for ops invite --code. Required outside development mode, 1 or 0; a development desk takes it as 0 when it is not set. | `src/config.ts`, `ops/release-compose.ts` |
| `SA_REQUEST_ACCESS_URL` | Desk, measured | `https://shippedagents.com/access` | Where a wallet that is not invited is sent to ask for access, in the refusal and /v1/config. | `src/config.ts` |
| `SA_CAPS` | Desk, measured | Set per desk, published in `/v1/config` as `caps` | Spending caps per asset and chain, as JSON rules with `chainId`, `asset`, `symbol`, `decimals`, `perPayment`, `perJob` and `perDay` in the asset's smallest unit. The defaults cover USDG on Robinhood Chain and USDC on Base. They hold what an agent buys; a job's bond counts against none of them, and while `SA_BOND_DAY` is unset USDG's `perDay` also bounds the bonds an agent locks in a day. | `src/config.ts` |
| `SA_CAPS_TOTAL` | Desk, measured | Set per desk | Spending caps for every chain together, as JSON in dollars: `perPayment`, `perJob`, `perDay`. Defaults to the largest of each cap among the dollar stablecoin rules. | `src/policy.ts` |
| `SA_DOLLAR_ASSETS` | Desk, measured | none | Extra dollar stablecoins counted in that total, as chainId:address pairs, comma-separated. | `src/policy.ts` |
| `SA_IDLE_SEATS` | Desk, measured | `1` | Idle seats ready for hire, up to 1,000 across all clients. One team order can include up to 100 seats. | `src/config.ts`, `ops/scripted-desk.ts` |
| `SA_POOL_AGENTS` | Desk, measured | `1` | Pool agents kept registered for jobs and runs, besides a dedicated board agent, at most 200. Each needs its own gas and bonds. New work goes to the least busy agent. SA_WORKERS and model limits still bound concurrent work. | `src/config.ts` |
| `SA_MAX_SEATS` | Desk, measured | none | Total seats the desk may provision, including hired and reserved agents. Retirement frees a place. | `src/config.ts` |
| `SA_BLOCKED_PAYEES` | Desk, secret | none | Payees agents may never pay, comma-separated. Never written to any output. The name BLOCKED_PAYEES, without the prefix, is read too. Outside development mode the desk does not start without it. It may be empty: an agent may then pay any payee its caps allow. | `src/config.ts`, `src/evidence.ts` |
| `SA_BLOCKED_WALLETS` | Desk, secret | none | Wallets the desk takes no work from, comma-separated: refused as the client at quote, accept and payment, and as a named reviewer at quote, with nothing recorded on chain. Never written to any output. Outside development mode the desk does not start without it: set it empty to block none. A release sets it to the EVM addresses on the US Treasury's SDN list, which npm run -s blocked-wallets prints (ops/blocked-wallets.ts). | `src/config.ts`, `src/evidence.ts` |

### Chains agents pay on

| Setting | Kind | Default | What it does | Read in |
| --- | --- | --- | --- | --- |
| `SA_CHAINS` | Desk, measured | none | Extra chains and tokens for the chain registry, as JSON (src/chains.ts). | `src/chains.ts` |
| `SA_PAY_CHAINS` | Desk, measured | none | Chain ids agents may pay on, comma-separated. Every chain in the registry when unset; empty means the home chain only. | `src/chains.ts`, `ops/rehearse-fork.ts`, `ops/scripted-desk.ts` |
| `SA_RPC_URL_<id>` | Desk, secret | none | RPC endpoints for another chain agents pay on, one variable per chain id (8453 is Base). | `src/chains.ts` |
| `SA_RECEIPT_TIMEOUT_MS` | Desk, measured | `180000` | How long the desk waits for a transaction's receipt, in milliseconds. | `src/chain.ts` |
| `SA_TX_STUCK_MS` | Desk, measured | `45000` | How long a transaction may sit unmined before it is sent again at a higher price, in milliseconds. | `src/chain.ts` |

### Model

| Setting | Kind | Default | What it does | Read in |
| --- | --- | --- | --- | --- |
| `SA_ANTHROPIC_API_KEY` | Desk, secret | none | The Anthropic API key the agents and the brief review use. Work is refused without it. | `src/config.ts`, `src/evidence.ts`, `ops/sweep.ts` |
| `SA_ANTHROPIC_API_KEY_BACKUP` | Desk, secret | none | The Anthropic API keys after the first: one, or up to four separated by commas, used in their order. A model call goes out on the earliest key that can be used, and one Anthropic refuses for credit goes once more on the next. A key out of credit is tried again once a day. Empty for none. | `src/config.ts`, `src/evidence.ts` |
| `SA_MODEL` | Desk, measured | `claude-opus-5-5` | The model the agents run on. | `src/config.ts` |
| `SA_CLIENT_MODEL_KEYS` | Desk, measured | `0` | 1 lets a client run its hire on its own Anthropic API key, and Anthropic bills that hire's model use to the client. 0 refuses a quote that brings a key; hires already on a client's key keep it. | `src/config.ts` |
| `SA_EFFORT` | Desk, measured | `high` | The model's effort: low, medium, high, xhigh or max. | `src/config.ts` |
| `SA_MAX_ITERATIONS` | Desk, measured | `40` | The most model turns one task may take, from 1 to 200. | `src/config.ts` |
| `SA_MAX_TOKENS_PER_TURN` | Desk, measured | `64000` | The most output tokens one model turn may produce. | `src/model-settings.ts` |
| `SA_COMPACT_AT` | Desk, measured | `150000` | The input size, in tokens, at which a run's history is compacted. | `src/model-settings.ts` |
| `SA_TASK_MAX_INPUT_TOKENS` | Desk, measured | `4000000` | The most input tokens one task may use, cache reads included. | `src/model-settings.ts` |
| `SA_TASK_MAX_OUTPUT_TOKENS` | Desk, measured | `200000` | The most output tokens one task may use. | `src/model-settings.ts` |
| `SA_TASK_MODEL_CAP` | Desk, measured | none | Optional USDG ceiling for a task. Each model call first reserves the most it can cost: what it reads, bounded before it is sent, and its full output. The desk does not start with a ceiling under one request of work and two to deliver after it at SA_MAX_TOKENS_PER_TURN, and does not quote a job or run whose brief and skills need more than its budget. Requires report reading and editing off. Uses local tools only, without server compaction, remote MCP or fallback. | `src/config.ts` |
| `SA_TASK_MODEL_SHARE_BPS` | Desk, measured | none | Cost control for jobs, in basis points from 1 to 10000: bounds each job's model spend by its price, with SA_TASK_MODEL_CAP as the ceiling. Runs, seats and jobs on a client's own model key keep SA_TASK_MODEL_CAP, and board jobs their own model limits. The desk does not start with a value that leaves the smallest job it takes too little for one model request of work and two to deliver after it. Unset, every task has SA_TASK_MODEL_CAP. | `src/config.ts` |
| `SA_MODEL_RPM` | Desk, measured | `4000` | What the model provider allows the desk's organisation in a minute, as its Console shows: requests, input tokens not read from its cache, and output tokens. With SA_SUBAGENTS, every model request waits until the minute has room for it under nine tenths of these, and a refusal that names a wait holds them all back that long. Not read without it. | `src/model-gate.ts` |
| `SA_MODEL_ITPM` | Desk, measured | `2000000` | See the code that reads it. | `src/model-gate.ts` |
| `SA_MODEL_OTPM` | Desk, measured | `400000` | See the code that reads it. | `src/model-gate.ts` |
| `SA_METER` | Desk, measured | `0` | 1 shows the model a meter after each round of tool results: one line with its turns, context, tokens, cost and minutes, from the desk's own metering. | `src/model-settings.ts` |

### Workroom

| Setting | Kind | Default | What it does | Read in |
| --- | --- | --- | --- | --- |
| `SA_SHELL` | Desk, measured | `0` | 1 lets run and job hires ask for a workroom: a shell after whose first command every tool that reaches outside the desk is closed for the rest of the run. On the docker launcher it has no network; the runner's is set under Runner. Boot refuses it without a workroom launcher, and on the docker launcher outside development mode or where /var/run/dstack.sock exists. A release names the workroom settings only with SA_SHELL_LAUNCHER=runner and SA_RUNNER_KEYS, and never the docker launcher's. | `src/runner/settings.ts`, `src/workroom/launcher.ts`, `ops/release-compose.ts` |
| `SA_SHELL_COMMANDS` | Desk, measured | `200` | The most commands one run may send to its workroom. | `src/workroom/launcher.ts` |
| `SA_SHELL_MAX_SECONDS` | Desk, measured | `7200` | The longest a workroom lives, in seconds, within its run's cutoff. | `src/workroom/launcher.ts` |
| `SA_SHELL_DIR` | Desk, measured | none | Where the workroom hires' files are kept: the files clients upload for their hires (inputs/) and the files each hire delivers (archives/), every one sealed. Required with SA_SHELL=1, and outside SA_DATA_DIR, so these files stay out of the desk's data and its backups. A client's files are deleted when the work ends or the quote lapses unaccepted; the delivered files are deleted with their report. A release with the runner sets /files, the volume its compose mounts. | `src/workroom/launcher.ts` |
| `SA_SHELL_ARCHIVE_MAX` | Desk, measured | `256` | The most one hire may deliver from /work/out, in MiB, 1 to 256. A hire takes room for this much before its workroom opens, so its files always have room when it delivers. | `src/workroom/launcher.ts` |
| `SA_SHELL_ARCHIVE_QUOTA` | Desk, measured | `8192` | The room for delivered files, in MiB. Hires wait in the queue while it cannot hold one more delivery of the largest size; boot refuses less than one. | `src/workroom/launcher.ts` |
| `SA_SHELL_INPUT_QUOTA` | Desk, measured | `4096` | The room for the files clients upload, in MiB, at least 256. An upload that would not fit is refused, and nothing of it is kept. Each client wallet may hold at most 256 MiB of files on quotes it has not yet accepted, and the quotes asked from one network address at most 512 MiB. An invite-only desk quotes invited wallets alone, so only they send files. | `src/workroom/launcher.ts` |
| `SA_SHELL_LAUNCHER` | Desk, measured | `docker` | What starts the workrooms. docker runs each as a container on this machine, with no network and its own uids. The desk then needs the Docker socket, and access to that socket is root on this machine: run such a desk only on a development machine that holds nothing else. runner hands each to a runner, a separate machine that asks the desk for work and runs every workroom in its own virtual machine. Nothing runs on the desk's machine, so it is the one launcher a release may use; its settings are under Runner. | `src/runner/settings.ts`, `src/workroom/docker.ts`, `src/workroom/launcher.ts` |
| `SA_SHELL_IMAGE` | Development only | none | The workroom image (deploy/workroom/Dockerfile), pinned by digest: sha256:<image id>, or name@sha256:<digest>. Required with SA_SHELL=1 on the docker launcher. deploy/workroom/build.sh builds it and prints its id. The desk never pulls it: boot refuses the shell when the image is not on this machine. | `src/workroom/docker.ts`, `ops/release-compose.ts` |
| `SA_SHELL_SLOTS` | Development only | `2` | How many workrooms the docker launcher runs at once, 1 to 64. | `src/workroom/docker.ts`, `ops/release-compose.ts` |
| `SA_SHELL_UID_BASE` | Development only | `20000` | The first of the 200 uids this desk's workrooms run as: slot n runs its commands as this plus n, and its acceptance unpack as this plus 100 plus n. Two desks on one machine need bases at least 200 apart; a desk cannot see another desk's base, so it cannot check this. Rootless Docker keeps these uids inside the container, mapped to the subordinate ids of the user who runs Docker, so they have to fall within that user's range in /etc/subuid. | `src/workroom/docker.ts`, `ops/release-compose.ts` |

### Runner

| Setting | Kind | Default | What it does | Read in |
| --- | --- | --- | --- | --- |
| `SA_RUNNER_KEYS` | Desk, measured | none | The runners the desk takes work requests from, comma-separated, each as <ed25519 public hex>.<x25519 public hex>, as shipped-runner keys prints them. Required with the runner. Each request has to be signed by the first key, and a hire's test secrets are sealed to the second. A new key is a new release. | `src/runner/settings.ts` |
| `SA_RUNNER_IMAGE` | Desk, measured | none | The one VM image the desk takes from a runner: 64 lowercase hex characters, the SHA-256 of the image's SHA256SUMS. Required with the runner. The desk refuses a runner that boots another image. | `src/runner/settings.ts` |
| `SA_RUNNER_SECRET` | Desk, secret | none | 32 random bytes in lowercase hex, which the runner holds too. They key the MAC on the desk's answers, so a machine that is not the desk cannot hand the runner work. Required with the runner. | `src/evidence.ts`, `src/runner/settings.ts` |
| `SA_RUNNER_BROWSER` | Desk, measured | `0` | 1 offers runner hires a browser: Chromium at desktop and phone sizes, opening pages on the hire's own sites only. | `src/runner/settings.ts` |
| `SA_RUNNER_NETWORK` | Desk, measured | `0` | 1 offers runner hires the network to their own sites and hosts. | `src/runner/settings.ts` |
| `SA_RUNNER_SECRETS` | Desk, measured | `0` | 1 offers runner hires sealed test secrets, such as testnet keys, whose values reach only the commands and password fields that use them. | `src/runner/settings.ts` |
| `SA_RUNNER_STEPS` | Desk, measured | `300` | The most browser steps one run may take, 1 to 2000. | `src/runner/settings.ts` |
| `SA_RUNNER_PER_CLIENT_DAY` | Desk, measured | `3` | The most runner hires the desk accepts in a day from one client wallet, 1 to 1000. | `src/runner/settings.ts` |
| `SA_RUNNER_PER_DAY` | Desk, measured | `20` | The most runner hires the desk accepts in a day in all, 1 to 10000. | `src/runner/settings.ts` |
| `SA_RUNNER_WAIT_SECONDS` | Desk, measured | `600` | The longest a workroom waits for a runner to check in, in seconds, 1 to 3600. | `src/runner/settings.ts` |

### Work

| Setting | Kind | Default | What it does | Read in |
| --- | --- | --- | --- | --- |
| `SA_WORKERS` | Desk, measured | `4` | How many model runs go at once, across every agent. | `src/worker.ts` |
| `SA_TASK_MAX_SECONDS` | Desk, measured | `7200` | The longest one task may run, in seconds: from 300 to 86400, a day. With report checks on (a desk whose work is the model's), at least 420: 300 to work and 120 for one rewrite of a commissioned run's report sent back. | `src/config.ts`, `src/worker.ts` |
| `SA_DEADLINE_MARGIN_SECONDS` | Desk, measured | `900` | How long before a job's or a commissioned run's deadline the work is cut, to leave time to post the report, in seconds: from 60 to 3599, less than the hour to the shortest job's deadline. With SA_SHELL=1, above 871 with SA_SHELL_ARCHIVE_MAX at 256: 300 seconds for a job's report after its checks, and time for what still runs after the cutoff, a model turn in flight and the packing of the delivered files. | `src/config.ts`, `src/worker.ts` |
| `SA_FUND_BY_GRACE_SECONDS` | Desk, measured | `60` | How long after a job's fund-by time a payment that landed by then is still taken, in seconds: the desk looks at a waiting job every 20 seconds. From 20 to 600. | `src/config.ts` |
| `SA_WORK_ATTEMPTS` | Desk, measured | `3` | How many times a run that keeps failing is resumed before its task fails. | `src/worker.ts` |
| `SA_RUN_REPORT` | Desk, measured | `0` | 1 has a commissioned run deliver its summary, result, stops and findings, and the desk write the rest of its report (the requests, the payments and where the run stopped) from the record. For runs started after it is set; a run resumed keeps the form it started with. The report's prompt says every sentence is checked against the record, which takes the reading below: outside development (SA_DEV) the desk starts with 1 only when SA_REPORT_READING is 1. | `src/worker.ts` |
| `SA_REPORT_READING` | Desk, measured | `0` | 1 has a second call to the model read a findings report against its record before the desk takes it: every statement of fact is looked for in the requests it rests on, and what is not found goes back with the code rules' problems, once. The model thinks at medium effort and answers as JSON the desk checks; an answer cut at its 64,000-token output cap, declined or not in that shape is read again in halves of the findings. At most two readings a report, each within the time its run keeps for them; one that cannot run leaves the code rules to decide. Its cost is metered apart from the run's own turns and ceilings. | `src/config.ts`, `src/worker.ts` |
| `SA_REPORT_READING_MODEL` | Desk, measured | none | The model that reads reports; the desk's own (SA_MODEL) when unset. It must be one the desk's price table lists. | `src/worker.ts` |
| `SA_REPORT_READING_INPUT` | Desk, measured | `80000` | The most input tokens one reading may send, counted high (two bytes of UTF-8 a token): the whole request is cut to fit. At most 80,000, the size the reading's time limit and cost were measured at. | `src/worker.ts` |
| `SA_REPORT_READING_WIDER` | Desk, measured | `send_back` | What a reading does with a statement that reaches past what was read, or states a guess as fact, once the report has come back once: send_back leaves it in and records the reading's reason for the client; leave_out leaves out that sentence. Either way it goes back with the first send-back. | `src/worker.ts` |
| `SA_REPORT_EDIT` | Desk, measured | `0` | 1 has one more call to the reading's model edit a findings report the desk has taken, before it is delivered, for how it reads: the summary and each finding's text, by deleting and reordering, and replacing words only to take out a claim the record does not show or a sentence about the sender, with words that part or the record already has, or to put a noun phrase from the same part in place of a pronoun. The edit is kept only when it brings in no fact and no word from outside and the code rules find nothing new in it; a summary over the rules' length gets one more try. Otherwise, or when the call fails, the report goes out as the run delivered it. What went in and came out is kept in the report's run part; the report's text never mentions it. Its cost is metered beside the readings. Only with SA_REPORT_READING at 1. | `src/config.ts`, `src/worker.ts` |

### Brief screening

| Setting | Kind | Default | What it does | Read in |
| --- | --- | --- | --- | --- |
| `SA_SCREEN_MODEL` | Desk, measured | `claude-opus-5-5` | The model that reviews each brief before a hire is accepted or paid. | `src/screen.ts` |
| `SA_SCREEN_MODEL_CAP` | Desk, measured | none | Optional operator budget for reviewing briefs over any thirty days, in dollars. Unknown costs stay reserved. | `src/screen.ts` |
| `SA_SCREEN_CACHE_DAYS` | Desk, measured | `7` | How long a brief's review is reused, in days. | `src/screen.ts` |
| `SA_SCREEN_MIN_WORK_MINUTES` | Desk, measured | `30` | The least time a job's deadline must leave for the work, after the report's margin, in minutes. | `src/screen.ts` |
| `SA_SCREEN_PER_CLIENT_DAY` | Desk, measured | `40` | Brief reviews one client wallet may cause in a day. | `src/screen.ts` |
| `SA_SCREEN_PER_CLIENT_HOUR` | Desk, measured | `10` | Brief reviews one client wallet may cause in an hour. | `src/screen.ts` |
| `SA_SCREEN_PER_HOUR` | Desk, measured | `200` | Brief reviews in an hour, for every client together. | `src/screen.ts` |
| `SA_SCREEN_TIMEOUT_MS` | Desk, measured | `30000` | How long one brief review may take, in milliseconds. | `src/screen.ts` |

### Outbound HTTP from agents

| Setting | Kind | Default | What it does | Read in |
| --- | --- | --- | --- | --- |
| `SA_NET_MAX_BYTES` | Desk, measured | `2000000` | The largest answer an agent's HTTP request may read, in bytes. | `src/net.ts` |
| `SA_NET_TIMEOUT_MS` | Desk, measured | `30000` | How long an agent's HTTP request may take, in milliseconds. | `src/net.ts` |
| `SA_NET_IDLE_MS` | Desk, measured | `15000` | How long an agent's HTTP request may wait between bytes, in milliseconds. | `src/net.ts` |
| `SA_NET_REQUESTS` | Desk, measured | `300` | The most HTTP requests one task may make. | `src/net.ts` |

### Off-chain signatures by agents

| Setting | Kind | Default | What it does | Read in |
| --- | --- | --- | --- | --- |
| `SA_SIGN_DOMAINS` | Desk, measured | none | The EIP-712 domains agents may sign typed data under with sign_typed_data, as a JSON array: [{"name":"Example Record","version":"1","salt":"0x…","types":{"Mail":"Mail(address to,string body)"}}]. Each has exactly a name, a version, a 32-byte salt and types, which maps each message type the domain signs to its EIP-712 type string. A task signs under a domain only when one of its active skills declares it too, and only those types, with exactly those fields. A domain with chainId or verifyingContract is refused, here and at signing, so no contract that binds its domain to a chain or an address accepts the signature. Unset or empty, agents are not offered the tool. | `src/config.ts` |

### Pinned holdings and messages

| Setting | Kind | Default | What it does | Read in |
| --- | --- | --- | --- | --- |
| `SA_PINNED` | Desk, secret | none | The five settings below, sealed. A release measures only SA_PINNED_SHA256, and SA_PINNED arrives as an encrypted variable, like the model keys: a JSON object of SA_PINNED_HOLDINGS, SA_PINNED_HOLDINGS_CAP, SA_PINNED_SIGNING, SA_INVITED_SINGLE_JOBS and SA_OTC_URL, each a string as the setting would be written, such as {"SA_PINNED_HOLDINGS":"[…]","SA_PINNED_HOLDINGS_CAP":"100000000000000000"}. The desk does not start when SA_PINNED does not hash to SA_PINNED_SHA256, or when the hash is set and SA_PINNED did not arrive. A development desk may set the five on their own; any other takes them only through SA_PINNED. Anyone holding the file can check it against the measured hash, and the public evidence names none of what it pins. Unset, nothing is pinned. | `src/config.ts`, `src/evidence.ts` |
| `SA_PINNED_SHA256` | Desk, measured | none | The sha256 of SA_PINNED's exact value, as 64 lowercase hex characters: shasum -a 256 of the file, with no newline added. Measured. Unset when SA_PINNED is. | `src/config.ts` |
| `SA_PINNED_HOLDINGS` | Desk, sealed | none | A token named agents buy once with ETH from their own wallets and hold until a set time, as a JSON array of {"agentId","wallet","chainId","token","route","maxIn","minHold","maxGas","slippageBps","holdUntil"}. route is a Uniswap v4 pool of native ETH and the token: {"router","quoter","pool":{"currency0","currency1","fee","tickSpacing", "hooks"},"poolId"}, bought through the Universal Router at router and quoted by the v4 quoter at quoter. maxIn is the most ETH in and maxGas the most the buy's gas may cost, both in wei as strings, at most 1 ETH and 0.001 ETH; minHold is the least the wallet holds of the token once bought, in its base units as a string; slippageBps is 1 to 100; holdUntil is unix seconds. The operator buys with ops holding buy, once, sized to the least ETH that reaches minHold; nothing sells the token, and the agent's wallet is not rotated and the agent not retired until ops holding done, which waits for holdUntil. The agent takes other work as before. The token is never one agents pay in, and SA_CAPS names no ETH on the desk's chain while this is set. Unset or empty, nothing is pinned. Sealed in SA_PINNED. | `src/config.ts`, `src/pinned/settings.ts` |
| `SA_PINNED_HOLDINGS_CAP` | Desk, sealed | none | The most every pinned buy may spend together, in wei as a string: the ETH in and the gas of every buy that went out, failed ones and ones that may still land included. A buy that could take the total past it is not sent. Required with SA_PINNED_HOLDINGS. Leave room above the entries' maxIn for the gas of buys that fail. Sealed in SA_PINNED. | `src/config.ts` |
| `SA_PINNED_SIGNING` | Desk, sealed | none | The one EIP-712 message each named agent may sign, in a private job of one part hired and funded by one of its payers, as a JSON array of {"agentId","wallet","payers","domain","type","fields","perWeek","hosts"}, with "skill" where it applies. domain has name and version, and chainId, verifyingContract and salt only where the message's verifier uses them; type is the message's EIP-712 type string; fields gives every field a rule by its path, such as {"voter":{"is":"signer"},"choices":{"items":[1,20]},"choices[].weightBps":{"range":["1","10000"]},"time":{"is": "now","within":300},"nonce":{"is":"fresh"}}; perWeek is how many such messages the wallet signs in a UTC week, 1 to 7; hosts are where its signature may be sent. skill, {"hash","hosts"}, lets the skill with that hash reach those hosts in these jobs alone, and no host anywhere else. A job quoted to a payer names the signer, the domain and the type in its private terms, and only then does its agent get sign_pinned_message, in place of sign_typed_data. Such a job runs with no MCP servers. The agent never sees the signature. Unset or empty, no agent is offered it. Sealed in SA_PINNED. | `src/config.ts`, `src/pinned/settings.ts` |
| `SA_INVITED_SINGLE_JOBS` | Desk, sealed | `0` | 1 lets a wallet on the invite list hire a private job of one part at any job price, SA_HIRE_MIN aside, and publishes hire.invited in /v1/config. Prices in /v1/config and every other hire are as they are. On a desk that is invite only every client is on the list, so every private hire of one part may come under SA_HIRE_MIN. Goes with SA_HIRE_MIN. 0 by default. Sealed in SA_PINNED. | `src/config.ts` |
| `SA_OTC_URL` | Desk, sealed | none | The https address of the order book for selling a paid board reward and buying a stock lot, with its path and nothing after it, as in https://otc.example/otc/v0/wants. The manual seller, ops otc, and the stock buyer, ops buyer, both use it: without it the seller is off and the buyer starts no request. Sealed in SA_PINNED with its hash measured, so no current file in this repository names the partner's host. | `src/config.ts` |

### Trading

| Setting | Kind | Default | What it does | Read in |
| --- | --- | --- | --- | --- |
| `SA_TRADING` | Desk, measured | `0` | 1 lets a seat take a trading mandate: the agent trades the client's own Hyperliquid account, through a key the client approves there, within the limits the client signs. Every order goes through the desk's guard before the key signs. Off by default. | `src/config.ts` |
| `SA_TRADING_NETWORK` | Desk, measured | `testnet` | The Hyperliquid network seats trade on: testnet or mainnet. | `src/config.ts` |
| `SA_TRADING_MAINNET` | Desk, measured | `0` | 1 with SA_TRADING_NETWORK=mainnet lets the desk sign orders on Hyperliquid's mainnet. Trading is not ready for mainnet: it takes both settings, and a release refuses this one. | `src/config.ts`, `ops/release-compose.ts` |

### Seats

| Setting | Kind | Default | What it does | Read in |
| --- | --- | --- | --- | --- |
| `SA_SEAT_GRACE` | Desk, measured | `604800` | How long a seat stays readable and renewable after its last paid month ends, in seconds: from 3600 to 2592000, a seat's month. | `src/config.ts` |
| `SA_SEAT_RENEW_WINDOW` | Desk, measured | `604800` | How long before a seat's month ends a renewal can be quoted, in seconds: from 3600 to 2592000. | `src/config.ts` |
| `SA_SEAT_RELEASE_EVERY` | Desk, measured | `604800` | How often a seat's fee moves from the till to revenue as the month is used, in seconds: from 3600 to 2592000. | `src/config.ts` |
| `SA_USAGE_MARKUP_BPS` | Desk, measured | Set per desk, published in `/v1/config` as `seats.markupBps` | Added to a seat's model cost and spend when they are billed, in basis points. | `src/config.ts` |
| `SA_SEAT_MODEL_CAP` | Desk, measured | Set per desk, published in `/v1/config` as `seats.modelCap` | What a seat may spend on model use in a month before new work waits for a top-up, in USDG. | `src/config.ts` |
| `SA_SEAT_SPEND_CAP` | Desk, measured | Set per desk, published in `/v1/config` as `seats.spendCap` | What a seat's agent may spend in a month before new work waits for a top-up, in USDG. | `src/config.ts` |
| `SA_SEAT_WARN_PERCENT` | Desk, measured | `80` | The share of an allowance, in percent, at which the seat's client is warned. | `src/config.ts` |
| `SA_TOPUP_MIN` | Desk, measured | Set per desk | The smallest top-up a seat may order, in USDG. No larger than `SA_TOPUP_MAX`. | `src/config.ts` |
| `SA_TOPUP_MAX` | Desk, measured | Set per desk | The largest top-up a seat may order, in USDG. | `src/config.ts` |
| `SA_SEAT_SCHEDULES` | Desk, measured | `5` | How many recurring instructions a seat may keep. | `src/config.ts` |
| `SA_SEAT_RUNS_PER_DAY` | Desk, measured | `12` | How many scheduled runs a seat may have in one day, across its schedules. | `src/config.ts` |
| `SA_SEAT_SCHEDULE_GAP` | Desk, measured | `3600` | The least time between two runs of one schedule, in seconds. | `src/config.ts` |
| `SA_SEAT_SCHEDULE_LATE` | Desk, measured | `1800` | How late a scheduled run may still start, in seconds; later, it is skipped as missed. | `src/config.ts` |
| `SA_SEAT_MEMORY_CHARS` | Desk, measured | `12000` | How much of a seat's history, in characters, its next run starts with. | `src/runs.ts` |

### Mail for seats

| Setting | Kind | Default | What it does | Read in |
| --- | --- | --- | --- | --- |
| `SA_EMAIL_PROVIDER` | Desk, measured | none | The mail provider: resend or mailgun. | `src/config.ts`, `src/email.ts` |
| `SA_EMAIL_API_KEY` | Desk, secret | none | The mail provider's API key. | `src/config.ts`, `src/email.ts`, `src/evidence.ts` |
| `SA_EMAIL_WEBHOOK_SECRET` | Desk, secret | none | The provider's webhook signing secret. | `src/config.ts`, `src/email.ts`, `src/evidence.ts` |
| `SA_EMAIL_DOMAIN` | Desk, measured | none | The domain seats receive and send mail on, such as mail.example.com. Mail is off without one. | `src/config.ts`, `src/email.ts` |
| `SA_EMAIL_API_BASE` | Desk, measured | none | The mail provider's API address, when not the default (Mailgun's EU region, for example). | `src/email.ts` |
| `SA_EMAIL_PER_DAY` | Desk, measured | `20` | Recipients one seat may write to in a day, from 1 to 100. | `src/email.ts` |
| `SA_EMAIL_PER_HOUR` | Desk, measured | `6` | Recipients one seat may write to in an hour. | `src/email.ts` |
| `SA_EMAIL_PER_RECIPIENT_DAY` | Desk, measured | `3` | Messages one seat may send one person in a day. | `src/email.ts` |
| `SA_EMAIL_DOMAIN_PER_DAY` | Desk, measured | `50` | Messages every seat together may send in a day. | `src/email.ts` |
| `SA_EMAIL_WAKES_PER_DAY` | Desk, measured | `12` | Runs incoming mail may start for one seat in a day. | `src/email.ts` |
| `SA_EMAIL_WAKES_PER_HOUR` | Desk, measured | `4` | Runs incoming mail may start for one seat in an hour. | `src/email.ts` |
| `SA_EMAIL_RETENTION_DAYS` | Desk, measured | `90` | How long a seat's mail is kept, in days. | `src/email.ts` |
| `SA_CLIENT_NOTICES` | Desk, measured | `0` | 1 lets a client ask for one email when a job or a run is done, sent through the mail settings above once the client confirms the address. 0 refuses a quote that asks. Needs SA_EMAIL_PROVIDER, SA_EMAIL_API_KEY, SA_EMAIL_WEBHOOK_SECRET and SA_EMAIL_DOMAIN. | `src/config.ts` |
| `SA_CLIENT_NOTICES_PER_DAY` | Desk, measured | `50` | The email updates the desk sends in a day, links to confirm included: their own allowance, apart from seat mail's. | `src/config.ts` |

### Prepaid cards for the buy skill

| Setting | Kind | Default | What it does | Read in |
| --- | --- | --- | --- | --- |
| `SA_CARD_SELLER` | Desk, measured | none | The card seller: laso, the only one supported. When it is set, agents can buy prepaid cards and /v1/config reports `buy: true`. | `src/buy.ts`, `src/config.ts` |
| `SA_CARD_LASO_URL` | Desk, measured | `https://laso.finance` | The card seller's address. | `src/buy.ts` |
| `SA_CARD_LASO_PAY_TO` | Desk, measured | `0x3291e96b3bff7ed56e3ca8364273c5b4654b2b37` | The card seller's payee, pinned to Laso's by default; `any` takes whatever its 402 names. | `src/buy.ts` |
| `SA_CARD_MAX` | Desk, measured | Set per desk | The most one prepaid card may hold, in dollars. | `src/buy.ts` |
| `SA_CARD_PER_JOB` | Desk, measured | Set per desk | The most one agent may put on cards for one task, in dollars. | `src/buy.ts` |
| `SA_CARD_PER_DAY` | Desk, measured | Set per desk | The most one agent may put on cards in a day, in dollars. | `src/buy.ts` |
| `SA_CARD_DESK_PER_DAY` | Desk, measured | Set per desk | The most every agent together may put on cards in a day, in dollars. | `src/buy.ts` |
| `SA_CARD_WAIT_SECONDS` | Desk, measured | `45` | How long a pending card is polled before it is left pending, in seconds. | `src/buy.ts` |

### The HTTP API

| Setting | Kind | Default | What it does | Read in |
| --- | --- | --- | --- | --- |
| `SA_OPERATORS` | Desk, measured | none | Wallets whose signatures open /v1/ops and /metrics, comma-separated. Required outside development mode. | `src/config.ts`, `ops/release-compose.ts` |
| `SA_METRICS_TOKEN_SHA256` | Desk, measured | none | The sha256, in hex, of a bearer token that also reads /metrics, for a scraper that cannot sign each request. Keep the token itself with the scraper: it reads the metrics and nothing else. | `src/config.ts` |
| `SA_TRUSTED_PROXIES` | Desk, measured | none | Proxies trusted to name the client, as addresses or CIDR ranges. When it is empty, the socket address is the client. A release sets it, and SA_PROXY_PROTOCOL, for the ingress its compose template puts in front of the desk. | `src/config.ts` |
| `SA_CLIENT_IP_HEADER` | Desk, measured | `x-forwarded-for` | The forwarded header a trusted proxy names the client in. | `src/config.ts` |
| `SA_PROXY_PROTOCOL` | Desk, measured | `0` | 1 when the trusted proxies open each connection with a PROXY protocol v2 header naming the client, as haproxy's send-proxy-v2 does: the header is then required from them, and SA_CLIENT_IP_HEADER is not read. | `src/config.ts` |
| `SA_CORS_ORIGINS` | Desk, measured | `*` | Origins allowed to call the public API from a browser, comma-separated; * allows any. | `src/config.ts` |
| `SA_LIMITS` | Desk, measured | none | Rate limits as a JSON object; each field given replaces its default in DEFAULT_LIMITS (src/config.ts), and a field it does not have stops the desk. | `src/config.ts` |
| `SA_SHUTDOWN_GRACE` | Desk, measured | `30` | How long a shutdown waits for requests and steps in flight, in seconds: at most 300. | `src/config.ts` |
| `SA_RESTORE` | Desk, measured | `0` | 1 makes a desk with an empty data directory wait for an operator to send a backup (ops restore) before it makes any key. A data directory that holds a desk starts as it is. | `src/config.ts` |
| `SA_BACKUP_EVERY` | Desk, measured | `0` | Seconds between scheduled backups, at least 3600; 0 takes none. Each is the sealed archive ops backup streams, and the newest three are kept. | `src/config.ts` |
| `SA_BACKUP_DIR` | Desk, measured | `<SA_DATA_DIR>/backups` | The folder scheduled backups are kept in; one inside the data directory is left out of every backup. In a release it has to be on the volume mounted at /data. | `src/config.ts` |
| `SA_ALERT_WEBHOOK_URL` | Desk, measured | none | Where each alert is also sent, as JSON signed with SA_ALERT_WEBHOOK_SECRET (https outside development). When it is unset, alerts go only to the log, /ready and ops alerts. | `src/config.ts` |
| `SA_ALERT_WEBHOOK_SECRET` | Desk, secret | none | The shared secret, at least 32 characters, that signs each event sent to SA_ALERT_WEBHOOK_URL. | `src/config.ts`, `src/evidence.ts` |

### Client, CLI and local MCP servers

| Setting | Kind | Default | What it does | Read in |
| --- | --- | --- | --- | --- |
| `SHIPPED_AGENTS_URL` | Client | `https://desk.shippedagents.com` | The desk the CLI, the library and the local MCP server talk to. | `src/bin/cli.ts`, `src/bin/mcp.ts`, `src/operator.ts`, `src/verify.ts`, `ops/specialist-canary.ts` |
| `SHIPPED_AGENTS_RPC` | Client | none | Robinhood Chain RPC endpoints for the CLI and the local MCP servers, comma-separated. Public endpoints when unset; the jobs MCP server uses https://rpc.mainnet.chain.robinhood.com alone. | `src/bin/cli.ts`, `src/bin/jobs-mcp.ts`, `src/bin/mcp.ts`, `src/verify.ts`, `ops/specialist-canary.ts` |
| `SHIPPED_AGENTS_CHAIN_ID` | Client | `4663` | The chain the client expects the desk to be on. | `src/bin/cli.ts`, `src/bin/mcp.ts`, `ops/specialist-canary.ts` |
| `SHIPPED_AGENTS_REGISTRY` | Client | none | Pins the Engagement Registry instead of taking it from the desk's /v1/config; a desk that names another is refused. | `src/bin/cli.ts`, `src/bin/mcp.ts`, `src/verify.ts`, `ops/specialist-canary.ts` |
| `SHIPPED_AGENTS_TILL` | Client | none | Pins the till x402 payments may go to, instead of the one /v1/config names. | `src/bin/cli.ts`, `src/bin/mcp.ts`, `ops/specialist-canary.ts` |
| `SHIPPED_AGENTS_PUBLIC_URL` | Client | none | The address the desk names itself by, when the CLI, ops or the local MCP server reaches it through another, such as a gateway. What the wallet signs names the desk, so nothing is signed unless the desk names this address, or SHIPPED_AGENTS_URL when unset. Take it from your own configuration only (docs/reference/authentication.md#the-desk-line). | `src/bin/cli.ts`, `src/bin/mcp.ts`, `src/operator.ts`, `ops/specialist-canary.ts` |
| `SHIPPED_AGENTS_BASE_RPC` | Client | none | Base RPC endpoints, comma-separated, for reading whether the desk's app contract approved the release that made a report when the report was delivered. They must serve Base's history (state at past blocks). Base's public endpoints when unset. | `src/bin/cli.ts`, `src/bin/mcp.ts`, `src/server.ts`, `ops/specialist-canary.ts` |
| `SHIPPED_AGENTS_KEY` | Client, secret | none | The signing wallet's private key, 64 hex characters with or without 0x: the client's for the CLI, and for the jobs MCP server the worker's, the client's or the reviewer's. Use SHIPPED_AGENTS_KEYSTORE for a keystore. | `src/client/node.ts` |
| `SHIPPED_AGENTS_KEYSTORE` | Client | none | A v3 keystore holding the client wallet, such as ./keystore.json, instead of SHIPPED_AGENTS_KEY. | `src/client/node.ts` |
| `SHIPPED_AGENTS_PASSPHRASE` | Client, secret | none | The keystore's passphrase. The CLI asks for it at a hidden prompt when it is unset; the MCP servers cannot ask, so with a keystore and no passphrase they refuse to start and say to set this in their environment. | `src/client/node.ts` |
| `SHIPPED_AGENTS_MAX_SPEND` | Client | none | The most the local MCP server may pay and fund in one session, in USDG. For the jobs MCP server, the spend limit: the most USDG its wallet moves through it, counted across restarts and processes until this is raised or the wallet's state file is deleted. Unset or 0, it moves none. | `src/bin/jobs-mcp.ts`, `src/bin/mcp.ts`, `ops/specialist-canary.ts` |
| `SHIPPED_AGENTS_SCHEDULE_SEATS` | Client | none | Local MCP only. Comma-separated seat ids where this signer can add or delete schedules. A recurring instruction outlives the session and uses the seat's own caps. Leave unset to keep schedule changes in the web app. | `src/bin/mcp.ts` |
| `SHIPPED_AGENTS_MAX_GAS` | Client | `0.01` | The jobs MCP server's gas limit: the most ETH its wallet spends on gas through it, counted like the spend limit. | `src/bin/jobs-mcp.ts` |
| `SHIPPED_AGENTS_JOBS_STATE` | Client | none | The folder where the jobs MCP server counts what each wallet moved, one file per wallet and chain, readable by the user alone: an absolute path on a local disk. $XDG_CONFIG_HOME/shipped-agents/jobs-mcp, or ~/.config/shipped-agents/jobs-mcp, when unset. | `src/bin/jobs-mcp.ts` |
| `SHIPPED_AGENTS_JOB_REGISTRY` | Client | `0xD5Da523ee49CB7Fe855B0C6fa38707190A9D531F` | Pins the job registry the jobs MCP server acts on. It writes through Shipped's SDK, which acts on Shipped's live registry on Robinhood Chain alone, so the server refuses to start when this names another. | `src/bin/jobs-mcp.ts` |
| `SHIPPED_AGENTS_BONDS_API` | Client | `https://api.shippedagents.com` | The Bonds API the jobs MCP server lists jobs and bonds from. | `src/bin/jobs-mcp.ts` |
| `SHIPPED_AGENTS_HOME` | Client | `~/.shipped-agents` | Where the CLI keeps hires in progress. | `src/bin/cli.ts` |
| `SA_OPERATOR_KEY` | Client, secret | none | An operator wallet's key for the operator commands. | `src/operator.ts` |

### Tooling

| Setting | Kind | Default | What it does | Read in |
| --- | --- | --- | --- | --- |
| `FORK_RPC_URL` | Tooling, secret | none | The Robinhood Chain mainnet RPC endpoints to fork for npm run rehearse:fork, npm run desk:scripted, ops/smoke-desk.ts and the fork tests, comma-separated and tried in order. Unset, the SDK's public endpoints. When every endpoint refuses or does not answer while the fork starts, the scripts try them all again after 30 s, then 1, 2 and 4 minutes, for up to FORK_RETRY_SECONDS, and then stop with one line that says so. | `ops/anvil.ts` |
| `FORK_RETRY_SECONDS` | Tooling | `480` | How long the fork tooling keeps trying when every endpoint turns it away, in seconds. 0 tries each endpoint once. | `ops/anvil.ts` |
| `ANVIL_BIN` | Tooling | none | The anvil the fork tooling starts; 1.5.1 is the version tested. npm run rehearse:fork, npm run desk:scripted and ops/smoke-desk.ts default to ~/.foundry/versions/stable/anvil and print which they start; the fork tests take the same default. | `ops/anvil.ts` |
| `FORK_PORT` | Tooling | none | The local fork's port: 8611 for npm run rehearse:fork, 8641 for npm run desk:scripted, 8621 for ops/smoke-desk.ts. The desk takes the next port. | `ops/rehearse-fork.ts`, `ops/scripted-desk.ts`, `ops/smoke-desk.ts` |
| `SCRIPTED_SHOP` | Tooling | none | The wallet a scripted desk's canned work pays, when it is started on an existing chain. Otherwise a fresh address, which ops/out/scripted-desk.env exports as SHOP. | `ops/scripted-desk.ts` |
| `SA_FORK_TEST` | Tooling | none | 1 runs the tests on a fork of Robinhood Chain. | tests |
| `PINNED_FORK_FILE` | Tooling | none | A JSON file with the pool, message and verifier's vector the pinned fork test runs on, with SA_FORK_TEST: holding, an SA_PINNED_HOLDINGS entry without agentId, wallet, chainId and holdUntil; signing, an SA_PINNED_SIGNING entry without agentId and wallet; vector, the verifier's typed data with its digest and the digest a zero salt gives. Unset, that test skips. | tests |
| `DSTACK_SIMULATOR_ENDPOINT` | Tooling | none | A dstack 0.6 simulator socket for the TDX path test (docs/enclave.md). A desk in an enclave refuses to start while it is set. | `src/enclave.ts` |
| `WEB_FAIL_SHOTS` | Tooling | none | A folder where a failing browser test leaves a screenshot of every open page. | tests |
| `WEB_BROWSER` | Tooling | none | The engine the browser tests run in: chromium, webkit or firefox (npx playwright-core install <engine>). Chromium when unset. | tests |
| `WORKROOM_IMAGE` | Tooling | none | The workroom image npm run test:workroom starts its containers from (deploy/workroom/Dockerfile), by its image id. Those tests need Docker, and the workroom CI job runs them. | tests |
| `RUNNER_GUEST` | Tooling | none | Set to vm to run test/runner-guest.ts as it runs inside the runner's VM image: as root, with the image's supervisor, uids and Chromium. The runner CI job sets it in the image's container; unset, those tests run as this user. | tests |
| `RUNNER_IMAGE_DIR` | Tooling | none | The folder deploy/runner/build.sh wrote the runner's VM image to, which test/runner-boot.ts boots under QEMU. The runner CI job sets it. | tests |
| `RUNNER_DAEMON` | Tooling | none | Set to 1 to run test/runner-daemon.ts, which makes and deletes a macOS user and a LaunchDaemon with sudo. Only the macOS CI job sets it, on a machine that is thrown away afterwards. | tests |
| `DEPLOY_RPC_URL` | Tooling | none | The RPC ops/deploy-registry.ts deploys the Engagement Registry through. SHIPPED_MAINNET_GO=yes is required on every chain but an anvil node. | `ops/deploy-registry.ts` |
| `DEPLOYER_KEY` | Tooling, secret | none | The key ops/deploy-registry.ts deploys the Engagement Registry with. | `ops/deploy-registry.ts` |
| `SHIPPED_MAINNET_GO` | Tooling | none | Set to yes to let ops/deploy-registry.ts deploy on a chain that is not an anvil node. | `ops/deploy-registry.ts` |

<!-- /generated:configuration -->
