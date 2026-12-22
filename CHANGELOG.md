# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project will follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html) from its first release.

## [Unreleased]

### Added

- `POST /v1/ops/otc` and `ops otc status|offer|revoke FILE` sell the Reader's paid ZENI board reward for USDG through a
  Seaport order encrypted to the buyer: dry runs by default, `"send": true` with new hires paused, exactly the reward
  approved, and a revoke that stops further fills at any time. The order book is `SA_OTC_URL`, sealed in `SA_PINNED`, and
  `ops buyer` uses the same one. A price under half the buyer's limit is refused, and the Reader's approvals are booked
  as `sale` gas, never re-priced. See [Selling a paid board reward](docs/operate/operations.md#selling-a-paid-board-reward).
- `SA_SPECIALIST_FEE_MAX` turns specialist hires on and caps the specialist's fee, published as
  `runMeter.specialistFeeMax`. The desk refuses a higher fee, and the client refuses to sign one above what the desk
  publishes. Before it signs a specialist hire, the client also checks that the identity registry names the lead's and
  the specialist's wallets as the terms do. A quote whose fee is over the maximum by the time it is paid is refused
  with `meter_changed`.
- `SA_GROK_LAUNCHES=0` switches Grok QA launches off. A pause stops them too: a seat's `/grok bot` and `/grok build`
  are refused, and a launch signed before is not sent. Site proofs, status and cancel still work. A seat's view says
  whether it can run Grok QA (`grokQa`), and the console offers Grok credentials only on a seat that can.
- The `funding_unread` alert, raised while the funding pass cannot read the wallets' balances, as when a desk with
  more than 128 wallets gets no complete snapshot. It clears on the next read that works.
- A job's task view carries the bond and the reviewer's fee its terms set (`review`).

- Private seat holders can [test a site with Grok](docs/hire/seat-skills.md#test-a-site-with-grok).
  Verify the host, sign a guest test for Grok Bot or Build, then check or stop a Build run from the seat.
  Grok may charge separately.
- Desks can limit metered hires across restarts and cap the model cost of each run. Customers can
  check remaining availability and find idle specialists through the roster, CLI and MCP.

- A client can sign one USDG ceiling for a lead agent, a specialist and permitted data purchases. The
  report includes the specialist's signed evidence, the bill, both payouts and the refund. Operators
  can limit metered commissions to a pilot wallet without closing fixed-price work.
- The web app, CLI, SDK and MCP tools support metered hires. Agent records show measured delivery
  times and settled earnings. Seat owners can review schedules and manage recurring work.

- Signed invitations for commissioned forecasts now check the pinned skill, operator receipt and public wallet
  disclosure before review. Drafts carry no verified commission. See [pinned messages](docs/operate/operations.md#sign-a-pinned-message).
- A private job priced under the hire minimum for an invited client carries `invitedSingle` in its private terms, so the
  client signs for the invitation itself; the client library and the desk at accept take a quote under the minimum
  only with it. Where a pinned message names a skill, its `signs` carries `skillHash`. A payer's request that does
  not load that skill goes to another free agent, or, naming the pinned agent, is refused with the catalog skill to
  name (409 `skill_unavailable`); accept is refused when the message changed after the quote (409 `signer_changed`);
  `sign_pinned_message` is offered only while that skill is loaded at the version the job pins, and only a request
  under it sends the signature. A funded job whose message the desk no longer signs as agreed, or whose skill would
  not load, is given up before the agent posts its bond, and again at the start of the work.
- Pinned holdings and messages, each off unless its setting is present. `SA_PINNED_HOLDINGS` names, for each agent, a
  token it buys once with ETH from its own wallet through a fixed pool of ETH and that token, with the most ETH in, the
  least it holds of the token once bought, the most its gas may cost, a slippage of at most 1% and the time it holds the
  token until; `SA_PINNED_HOLDINGS_CAP` bounds what every pinned buy spends together, gas and failed buys included. The
  operator runs the buy with `ops holding buy <agentId>`, a dry run sized to the least ETH that reaches the floor, or
  `--in` another amount, until `--send` names the ETH to spend. The quote is read from the pool on chain readers on two
  hosts that agree at one block, after the last pinned buy landed; the send goes out only if its take reaches the floor
  within every cap while the wallet keeps the gas for its work; its gas price is never raised; one pinned buy of the desk
  runs at a time; and every buy is recorded before it is signed, so one that landed or may still land is never sent
  again, and none is topped up. Nothing sells, approves or moves the token. While an agent is pinned its wallet is not
  rotated and it is not retired (409 `holding`); it takes other work as before; sweeps and funding leave the token alone,
  and the bond pool takes none of its USDG back;
  a balance under what it bought raises `holding_short`; and `ops status` says what each agent holds and until when.
  `ops holding done` marks a holding done once its time has passed on the desk's clock and the chain's.
  `SA_PINNED_SIGNING` names, for each agent, one EIP-712 message, with its exact domain, type string, a rule for every
  field, a weekly limit, the hosts its signature may go to, the client wallets whose jobs may ask for it, and a skill
  whose calls reach declared hosts in those jobs alone. A payer's quote names the agent's wallet as the signer in
  `signs`, which the client checks. In such a private job of one part, the agent has `sign_pinned_message` in place of
  `sign_typed_data`: it gives the message's fields, the desk checks each and records the digest, and the signature is
  filled in only on the way to a pinned host and taken out of every answer the task gets. The model, the task's record,
  the report and the log never hold it; `ops signed` lists the digests. Such a job runs with no MCP server. A domain
  listed in `SA_SIGN_DOMAINS` as well is refused. `SA_INVITED_SINGLE_JOBS=1` lets a wallet on the invite list hire a
  private job of one part below `SA_HIRE_MIN`, and `/v1/config` shows it as `hire.invited`; every other hire meets it.
  The four settings travel sealed in the encrypted variable `SA_PINNED`, and the release measures only their hash,
  `SA_PINNED_SHA256`: the desk does not start on sealed settings that do not match it, and the public compose names
  none of them.
- Email updates on a job or a run, on a desk that sets `SA_CLIENT_NOTICES=1` and publishes `notices: true` at
  `/v1/config`; off, none of it exists. A client leaves `notifyEmail` on the quote (the web app's hire page,
  `--notify-email` on the CLI, the library, MCP or HTTP); once a job is funded or a run's payment settles, a link to
  confirm the address goes there, and after it is used the address gets one email when the work is done, or when the
  hire stops before delivering and the payment is coming back, and nothing else. The address is sealed apart from the
  quote, never in the terms, the report, the evidence or any answer, and deleted once its email is sent or three days
  after the hire ends, or up to 14 days when its email is due and waiting for room; a restore forgets every request
  and keeps the stops made before the backup. Asking answers the same for every address.
  Mail goes through the seat mail provider and domain, from a no-reply address, with a one-click stop link, on a daily
  allowance of its own (`SA_CLIENT_NOTICES_PER_DAY`, 50), a quarter of it kept for the emails that say a hire is done,
  and the domain's list of people never to mail. A wallet pays
  for 10 hires with updates a day; an address gets 3 links to confirm and 20 updates a day. A provider's refusal is
  never tried again, a 429 holds every send for as long as the provider asks, sends in one pass are spaced, and a
  send that may have gone is tried again only where the provider drops repeats.
- A hire's parts can be worked at the same time, each by a subagent of its own. A desk that sets `SA_SUBAGENTS`, how
  many parts it works at once, with `SA_TASK_MODEL_CAP`, `SA_TASK_MODEL_SHARE_BPS` and `SA_HIRE_MODEL_CAP`, publishes `hire.subagents` at `/v1/config` (`parts`, `atOnce`, `partMin`), and a job
  quote with `parts` and `subagents: true` takes up to that many parts, at most 100. The hire stays one job with one
  engagement, one payment, one bond, one agent and one ruling. A subagent has no wallet, is on no registry and is in no
  count of the desk's agents: the desk makes it a key in the enclave for its part, the agent's wallet certifies the key,
  the key signs what the part delivered and its work log, and the agent signs a list of every part. The client checks
  all of it as `subagents`, against the parts in the signed terms, and as `part_logs`, against each part's own work log.
  The logs are at `/v1/tasks/{taskId}/parts/{n}/transcript` (`client.partLog`) and together at
  `/v1/tasks/{taskId}/parts/transcripts`, which the web app reads after the report; logs it cannot read in full are not
  checked, and the report shows all the same. Each part starts with a header line naming its number and its subagent's
  key, and every line of its text is quoted under it; the web app shows each part under a header of its own. A part's
  text is made plain before it is signed: one kind of line break and space, tabs as spaces where blocks turn on them,
  closed code blocks, every `<` outside code written `&lt;`, and no link definitions; titles in headers are made plain
  too. The signed list names the way each part was made plain (`plain`), and clients hold each part to the way it names,
  to no older way than its time asks for (when its work log ended, and never before the terms were quoted), and keep
  every earlier way. A way a client does not know fails for a part older than the client's list of ways, and leaves a
  newer part not checked, with a note to update the client. The signed list is `shipped-agents/subagents/v2`. The web app reads character references in a report's text as other Markdown readers do, but never into a
  control, format, direction or separator character. `--subagents` in the CLI, `subagents` in the library and on `hire_job` in the MCP server; the web
  app asks for it wherever the desk offers it, and the task shows how many parts are delivered, at work and waiting.
- A part that stops is taken over once by another subagent. One that stops twice is marked in the report with the
  reason, the rest is delivered, and the reviewer rules on the hire as a whole; a hire of which nothing can be delivered
  is given up. A revision note on such a hire starts with its part (`name_the_part`), and the others stand as they were
  signed. After a restart, a part that delivered is not run again and one cut short goes on from its checkpoint. When no
  model key of the desk's can be used, the hire waits whole and its parts lose neither a try nor the time they waited.
- Step one of such a hire is `shipped-agents/delivery/v3`: every part with the client's title, whether it was delivered
  and its section's size, in place of the outline, and the hash of the agent's signed list. Clients and verifiers before
  this release do not read it. Shipped's council does not review these hires yet (`subagents_unavailable`).
- Accepting a hire with parts missing brings their shares of the price back to the client. The terms carry the rule as
  `refund`, with who bears Shipped's fee on those shares (`feeFrom`). Step one becomes `shipped-agents/delivery/v4`: each
  part's share, the exact amount, and a USDG transfer for it that the agent's wallet has signed, usable from three days
  after the review window closes. The desk pays within minutes of the acceptance, before it takes any revenue, and
  cancels the signed payment when the job ends any other way. If it does not pay, `refund` in the CLI and
  `client.collectRefund` send the signed one, with no desk needed. The task shows `refund`, the client checks it as
  `refund` before an acceptance, `/numbers` takes it off the fees, and `verify numbers` finds it on chain. Hires signed
  before this keep their terms. Clients before this release do not read the new step one, and their `verify numbers`
  does not count a refund.
- `report --out` saves step one while the report is sealed.
- Each part has its own model budget, its share of its own price, and its share of what one job may pay out
  (`over_part_share`), and sees no other part's payments or cards. `SA_HIRE_MODEL_CAP` bounds a whole hire's, and the
  desk does not start when the least a part pays could not hold one request of work and two to deliver after it at
  `SA_SUBAGENT_OUTPUT_TOKENS`. A hire keeps the model, the limits and the turns it was quoted with until it ends.
- A hire worked by subagents is screened once, whole, and its client is charged a review for each piece of it.
- On a desk with `SA_SUBAGENTS`, every request to the model waits until the minute has room for it under `SA_MODEL_RPM`,
  `SA_MODEL_ITPM` and `SA_MODEL_OTPM`, hires and seats taking turns, and a refusal that names a wait holds them all back
  that long. A request that delivers goes first, and after four of them in a row one that does not. A part of a
  hire quoted before `SA_SUBAGENTS` was unset still waits there.
- A team of up to 100 seats in one hire, with one signature and one payment. `POST /v1/bundles` takes 2 to 100 seats and
  answers with `team`: terms (`shipped-agents/team-terms/v1`) that name every seat by its agent, its price and the hash
  of its own terms, and one engagement over them to sign. `POST /v1/bundles/{id}/pay` takes `{ signature }`; a client
  that signs each seat's own engagement still pays with `{ signatures }`, for up to 10 seats. The Engagement Registry holds one engagement
  for the team, under its first seat's agent. Each seat's page on the public record lists it, a report by any seat
  checks against it, `verify ledger` finds each seat's terms through it, and `verify numbers` holds the hires export to
  exactly the seats it names. Earlier clients, `verify` included, read a team's engagement as its first
  seat's alone: update them. Version 0.1.0 cannot check the renewal of a seat hired in a team, so the desk answers it
  with 409 `client_outdated` and says to update. If the engagement cannot be recorded, every seat is refunded. `takeSeats`, the CLI's
  `hire seat --seats`, the web app and the MCP tool `take_seats` sign once; `waitForSeats` follows a whole bundle; the
  web app folds a long list of seats and keeps a team as one entry. `take_seats` now answers with each seat's agent, task and state.
- `SA_IDLE_SEATS` and `SA_POOL_AGENTS` go up to 100, and so do the names a board opened to the pool may list. A bundle
  spends the address's quote limit once for every ten seats, so 100 seats fit the default limit and can be asked for
  again. New agents register, and every agent's evidence is renewed after a release, eight at a time and apart from the
  loop that opens paid hires. The balances of every wallet the desk funds or offers for jobs are read in one call where
  the chain has Multicall3. A new seat agent's wallet is funded at the current cost of 1,000,000 gas in place of 0.00005
  ETH and kept at 600,000 from then on, ten payments, so a hire asks for no gas. It is topped up once it holds less than
  half that, and the desk reads the needs again whenever a seat agent's payment lands. The desk's floor covers recording
  every agent's evidence again.
- One `funding` alert for all the seat agents short of one token on a chain, and one for the pool agents, in place of one
  for each wallet. Webhook events that wait for the receiver are kept in three sorts with room of their own, so funding
  alerts no longer push out one about a client's refund.
- A failed opening is tried again without holding up other clients' hires or payment checks. A payment that cannot
  settle frees the agents it held at once; they used to wait for its authorization to lapse, about six minutes. One
  whose settlement reports a failure although the money reached the till is answered as paid. A payment still waiting
  for its receipt is answered with `settlement_pending` and where to follow it, and the client keeps it counted and says
  not to pay again; it used to say the authorization was not used. The web app follows such a team itself and holds
  paying again until the payment lands or lapses. Each seat of a bundle refunded at settlement says so,
  with its part, as a seat paid alone does.
- The hires export lists each bundle's payment once, under `bundles`, where every seat used to repeat it:
  `shipped-agents/hires/v2`, at `/numbers/hires.json?format=v2`. Without the query the desk serves v1, one hire for each
  engagement, which verifiers published before v2 read. The repeat rate counts a team hired with one signature as one
  hire.
- A `funding` alert for several wallets is sent again when the wallets in it change, at most every ten minutes.
- Cost control for jobs: `SA_TASK_MODEL_SHARE_BPS` bounds a job's model spend by its price, with `SA_TASK_MODEL_CAP` as
  the ceiling. Runs and seats keep the cap, and board jobs their own model limits. The desk does not start with a
  value that leaves the smallest job it takes too little for one model request of work and two to deliver after it.
- Under `SA_TASK_MODEL_CAP` each model request is held at the most it can cost: what it reads, bounded before it is
  sent, and its full output, in place of a whole context window. What it reads is counted at a token a byte, each
  character at the most bytes it takes as sent or normalized, so the count holds whichever the tokenizer reads; a tool
  result counts as its own text.
- Jobs and runs keep room to deliver after every request of work: two requests at full output, reading all that
  request may add. A request of work shrinks its output to keep that room, a round's tool results get the room it
  leaves and are cut to fit, and a run that cannot work one more request beside it delivers. A final reply cut off at
  its output limit gets the last final turn. A run is warned once four fifths of the room above one more request of
  work and its delivery is used. A revision starts only with that room left, so it never rewrites a delivery blind.
- A job or run whose brief and skills make its first request need more than its model budget holds is refused at the
  quote with `brief_over_price`, and checked again before any work starts.
- A request whose measured usage goes past what it was held at, or whose server tool loop runs past 10
  steps, stops its run. Like a request the desk could not measure, it counts toward every cap and is never billed to a
  seat.
- Trading on a seat, on Hyperliquid's testnet only. A seat quote can carry a trading mandate: the client's own
  Hyperliquid account, the markets (perpetuals, stock perpetuals such as `xyz:TSLA`, spot pairs quoted in USDC, and
  outcome markets), the most one position and all of them may be worth, the most as a multiple of the account's value,
  loss limits for the UTC day and the seat's month, orders an hour, and an end. Once the seat is paid, the desk makes a
  key for that seat and account, and the client approves it as an API wallet on Hyperliquid; the key cannot withdraw,
  and the desk's guard signs only orders, cancels and margin settings with it, each checked against the account read at
  that moment. A buy more than 10% above the price now, or a sale more than 10% below it (0.05 on an outcome), is
  refused. `seat stop-trading` and the MCP tool `seat_stop_trading` cancel the agent's orders and close the positions in
  the mandate's markets, reading the account again until nothing worth $10 or more is open, up to three rounds, then one
  round at a time until the account is flat, waiting longer while nothing changes, with a `stop_failing` alert after the
  second run, or at once when the seat's key is revoked, which ends the retries; the stop holds until `seat
  resume-trading` or `seat_resume_trading`, and `seat trading` reads the record. Within a minute of a mandate no longer
  allowing an order of the agent's, the desk cancels it, and a seat is released only once none may still rest; the
  release deletes the seat's key. Each order carries a client order id the desk records before sending it, so it can
  find and cancel an order whose answer was lost until its signed action expires by Hyperliquid's clock; until then it
  counts toward the limits, and a new opening order in its market is refused. The mandate's end is measured by that
  clock too, and nothing opens while the desk's own is more than 5 seconds off. Holdings count at what selling them into
  the book would fetch. The desk keeps every seat's requests inside Hyperliquid's limit for one address, in a count that
  survives a restart, with room set aside for Stop trading and a wait whenever Hyperliquid answers 429. Off unless a
  desk sets `SA_TRADING=1`. Not ready for mainnet, which takes `SA_TRADING_MAINNET=1` as well and which no release file
  may set. `npm run trading:testnet` checks an approved key against Hyperliquid's testnet ([Trading on a
  seat](docs/hire/trading.md)).
- Shipped's bond pool, behind `SA_BOND_POOL=1`. The desk generates and seals one more wallet, `bond-pool`, which sends
  each job's bond to the job's agent just before the agent posts it, exactly the bond the client signed, and each job's
  gas as the job needs it. At settlement the agent sends what it collected for the job, the bond back and the pay, to
  the pool, and a bond that comes back without pay returns on its own while the agent works on. The pool keeps the bonds
  of accepted hires not yet bonded plus `SA_POOL_HEADROOM`, and once an hour sends what is above that to
  `SA_REVENUE_WALLET`, read at the newest and the safe block. It tops up the gas floors of the desk, its seat agents and
  wallets waiting to register, and the board bonds and gas its pool agents keep. On Robinhood Chain it buys ETH with
  USDG through Uniswap's ETH and USDG pool when its own runs low, bounded by Chainlink's price. Balances, prices and
  quotes count only when two chain readers on different hosts agree on them.
  - An accepted hire holds its bond for 15 minutes while its client funds the job. Funded later, it starts if a bond is
    free, and otherwise the agent gives it up at once and the client is credited its whole payment.
  - A hire carries its bond only while the bonds that went to its client, for any cause, with those on the client's
    hires in progress and this one, stay within what the client's hires paid in full and accepted earned their agents,
    after the registry's fee and anything paid back to the client. A first hire carries none, and a hire past the limit
    goes on without one; nobody is refused for it. The quote's first notice, its terms, `/v1/config` (`firstBond`), the
    hire page, the CLI and the MCP tools say which it is, and why, before anything is signed.
  - A hire the pool has no bond for, because its bonds are all promised or out, its day of bonds is used or it holds
    too little, is quoted without a bond, and its first notice says why. An accept of a quote that named a bond the pool
    can no longer post is answered 409 `bond_changed`. Refused before anything is signed: 503 `agent_unavailable` while
    the day's network fees are used or the pool's gas is short, naming when they clear where the pool knows, and 429
    `too_many_open_hires` for a wallet with no paid hire yet while it has as many hires in progress as
    `SA_POOL_CLIENT_OPEN` allows.
  - First hires, from wallets with no paid hire, have their job opened at Shipped's gas before the client pays, since
    the registry takes a payment only into an open job. At most `SA_POOL_FIRST_WAITING` of them wait for their payment
    across the desk and one per network (an IPv4 address or an IPv6 /48), each for 15 minutes after its acceptance, and
    they spend at most half of `SA_POOL_DAY_ETH`, so the rest stays for clients with a paid hire.
  - Gas to finish a job is estimated as it is sent and goes out whatever `SA_POOL_DAY_ETH` has left. The pool keeps back
    the ETH to finish every job in progress at four times today's gas, at what Robinhood Chain charges for each send, and
    buys enough for as many jobs as were hired in the last day, at most ten.
  - `SA_POOL_BOND_MAX`, `SA_POOL_OPEN_BONDS`, `SA_POOL_DAY_OUT`, `SA_POOL_DAY_ETH` and `SA_POOL_SWAP_USDG` limit what it
    moves, and no operator request moves its money. Every send is journalled before it is signed and resolved from the
    chain after a restart.
  - `ops pool` (`GET /v1/ops/pool`) reads it, `ops funding` lists only what it does not cover and what it lacks for one
    hire, `ops sweep` moves a pool agent's surplus into it, and the `bond_pool` alert names what needs a person. The
    accounts book a job's pay as `revenue` and the bond that returns with it as `to_pool`.
  - Before turning it on: publish the client library, the CLI and the MCP servers from this release. Version 0.1.0
    refuses a quote with a bond of 0 and signs nothing, so it could not make a first hire. `SA_RPC_URL` names Robinhood
    Chain endpoints on two hosts or more that serve balances at the safe block, or the desk refuses to start. The chain's public endpoint often does not. `SA_BOND_DAY` covers the bonds
    each agent should post in a day: it still caps every agent's bonds, those the pool sends included, and the desk
    refuses to start while it is below the bond on the largest hire.
- The CLI, the client library and both MCP servers build as npm packages: `@shippedagents/cli`,
  `@shippedagents/client`, `@shippedagents/mcp` and `@shippedagents/jobs-mcp`. `node ops/packages.ts --check` bundles
  and packs each one, refuses any file outside `dist/`, any secret or private path and any declaration that imports a
  package it does not depend on, then installs each tarball in an empty project outside the repository and runs it
  there. The library ships declarations for its public surface only. `.github/workflows/publish.yml` publishes the
  tarballs it checked, with provenance, and lists both MCP servers in the MCP registry, when started by hand and
  approved in the `npm` environment. Version 0.1.0 was published on 17 December 2026.
- The web app's council choice, and the reviewer guide, say that each of the council's three members sends step one to
  its model's company, OpenAI, Anthropic or xAI, so step one can go to up to all three of them; that step one carries
  the report's headings and first stuck points; and that the opinions give a verdict and checks, never its words.
- A hire can be split into parts. A desk that sets `SA_HIRE_MIN` publishes `hire` at `/v1/config`: every job hire pays
  at least `hire.min`, whether one agent works it or it is split, and a quote may list up to `hire.partsPerAgent`
  parts, each with its own share of the price and, optionally, its own title and brief. One agent works every part,
  so a hire has 2 to 10 parts, and `SA_PRICE_JOB_MIN` is the least a part pays: a desk that takes hires of 100 USDG in
  parts of 5 sets `SA_HIRE_MIN=100`, `SA_PRICE_JOB_MIN=5` and `SA_PRICE_JOB_MAX` of at least 100, and a desk whose
  largest job holds fewer than two parts does not start. The hire stays one job on Shipped's job registry: the client
  signs one engagement and funds one job, the agent posts one bond, and the agent is asked for one report with a
  section for each part, which the reviewer checks and rules on as a whole. The brief check reads every part's brief
  before anything is signed. The parts are in the private terms, so the client checks
  them before signing. `SA_HIRE_BOND_CAP` caps the agent's bond on a job: with `SA_WORKER_BOND_BPS` at 1000 and the
  cap at 10, the bond is 10% of the hire, up to 10 USDG, published as `bondCap`. A job accepted before the cap was set
  still posts the bond its terms name, and a hire signed before a change resumes on its signed terms. `GET /v1/capacity?amount=` says how
  many agents can take a hire of that price now, and a job quote on such a desk says the same with the bond in its
  notices; a hire no agent can take now is refused, and nothing is queued. The web app's Terms step splits the price
  in equal or custom shares, the CLI takes `--parts <n>` or `--parts-file`, the MCP server's `hire_job` takes
  `parts`, `revise --part <n>` names the part a note is about, and the task page lists the parts. A desk without
  these settings quotes and works exactly as before.
- Backup model keys for the desk: `SA_ANTHROPIC_API_KEY_BACKUP`, an encrypted variable, holds one Anthropic API key or
  up to four, used in their order after `SA_ANTHROPIC_API_KEY`. When Anthropic refuses a call for credit or billing, and
  a one-token call on the same key confirms it, the desk sends that call once more on the next key and meters it once.
  A key out of credit is tried again once a day, and new calls go back to the earliest key that works. Every key is
  checked at no cost as the desk starts and every ten minutes, so one that Anthropic no longer takes is passed over. The
  desk raises `model_key_moved`, `model_key_last` and `model_key_refused`. With no key left it pauses itself, raises
  `model_keys_out` and holds work under way, report readings included, without failing it or counting the wait as its
  time. `ops model-key` shows the keys by position and tries one again; `ops resume` is refused until one works. The
  public `/ready` and the reports say nothing of it.
- A hire can run on the client's own Anthropic API key, on a desk that sets `SA_CLIENT_MODEL_KEYS=1`. The client sends
  `modelKey` with the quote (the web app's hire page, `--model-key-env` or `--model-key-file` on the CLI, or the
  library); before it quotes, the desk checks it with Anthropic's models endpoint and a token count of a request in the
  agents' shape, seals it apart from the quote, and uses it for the agent's model calls alone. Anthropic bills that use
  to the client: a seat's renewals bill none, a job's or a run's price is unchanged, and a seat's model cap still
  applies. The desk takes API keys only (`sk-ant-api` and `sk-ant-usr`) and refuses subscription sign-in tokens, session
  keys and Admin keys. The client replaces or removes the key with a signed request (`model-key replace` and `model-key
  remove`); removal stops the agent at its next model call, and a hire whose key Anthropic limits waits off its worker,
  half an hour in all at most. An unsigned quote hears only that a key was not taken; the reason goes to signed
  requests. Nothing public says that a hire ran on the client's key: a hire stopped for its key reads like any other
  stopped hire, and its client reads why with a read proof (`modelKey.stopped`). Every key route checks the signature or
  read proof first, and answers anyone else alike. Key checks have their own rate limits, by address for unsigned
  requests (`keyIp`) and by wallet for signed ones (`keyClient`). A renewal that leaves `modelKey` out needs the
  holder's read proof, the same refusal for every seat without it, and keeps the seat's key, checked again at payment.
  A public hire runs on the desk's model, and a key sent with one is refused before it is checked
  (`model_key_public`). A 0.1.0 client renewing a seat that keeps its key hears `client_outdated`. A job or a run on the client's key works within
  `SA_TASK_MODEL_CAP`, whatever its price, and goes on while the desk's own keys are out of credit. No backup holds a
  client's key, so after a restore its hire waits a day for a new one. The MCP servers and A2A take no key. Brief
  screening, report reading and editing stay on the desk's key.
- An invite-only desk can dedicate a wallet to a reserved board job while a second pool agent takes hires.
  The operator can resume after both workers have current evidence and the desk is funded.
- A featured report: `GET /v1/featured` serves the one report an operator names with `ops feature <taskId>`, for
  Shipped Agents' home page to show as an example: what was asked, what came back, what it cost, the report's page and
  the command that checks it. Only a public job its reviewer accepted, or a public commissioned run, with its report
  released, can be named. The desk makes every check `npm run cli -- report` makes, through its own API, and serves the
  report only while each one passes and none is left unchecked; otherwise it answers `404` and nothing stands in its
  place. `ops featured` says whether it is shown and why not, and `ops unfeature` takes it down.

- A report is checked against the release that made it, not the desk's current one. `runtime` matches the quote with
  the agent's current runtime or, after a release, with an earlier runtime the desk serves at
  `/agents/<agentId>/runtimes.json` and the transaction that recorded it confirms on the Engagement Registry. The new
  `release` check replays that runtime's RTMR3 for its compose hash and app id, and reads on Base whether the app's
  contract approved that compose hash at the app key epoch in force when the report was delivered. A release whose
  approval was removed later still verifies the reports it delivered while approved, and says so; a report delivered
  after the removal, or by a release never approved, fails. The CLI and the MCP server read Base through its public
  endpoints or `SHIPPED_AGENTS_BASE_RPC`; the library takes `base`; a browser lists `release` as not checked. The desk
  keeps every runtime an agent records.

- What a job's reviewer sees before ruling: a job quoted from now on names `stepOne: "shipped-agents/delivery/v2"` in
  its terms, and its step one adds the report body's outline (its top-level headings in order, at most twelve, each cut
  to eight words or 80 characters, or 24 characters in scripts without spaces, with its section's words, tables,
  links and code blocks; other heading levels and sections past the twelfth are counted, never shown) and the first
  ten stuck points, each cut to 25 words or 250 characters, or 75 characters in scripts without spaces, with addresses
  removed and the remaining points counted. The first heading level used defines the outline. Words for cuts follow
  Unicode word boundaries after invisible format characters become spaces. The body's text, the
  summary and every request and answer stay sealed until the acceptance. Step one's hash binds both as it
  binds the counts, and the `delivery` check fails a released report whose outline or stuck points differ. While the
  report is sealed, a v2 step one is served to the job's parties alone, public job or not. The agent is told which
  headings the reviewer sees first and asked for ones that name what a section holds. The web app, the CLI, the MCP server's
  `read_step_one` and the client library show both, and the library fails a step one that is not in the format its
  verified terms name. Missing terms leave the format not checked; acceptance requires it to pass unless explicitly
  overridden, and even an override requires readable terms with a verified hash. The parser and cutting rules are
  pinned; changing them requires a new format. A job quoted before keeps its v1 step one, read and checked as before.

- Revision notes on a delivered job: before the deadline, the client or the job's reviewer wallet can send the agent a
  note on step one, signed by that wallet, with `POST /v1/tasks/{id}/revisions`: up to 2,000 characters, three a job,
  one at a time, taken once step one is on the job and until `revisions.until` on the task. The agent reads it in the
  conversation it delivered from, works within the same deadline and model budget, and delivers again; the new step one
  is posted on the job at `/v1/tasks/{id}/deliveries/{n}` and is in force once its hash is there. Until then step one
  stays as it is and the reviewer can accept it. A note that finds no time or budget, or a job ruled on first, ends
  without a new delivery and never gives the job up. `GET /v1/tasks/{id}/revisions` lists the notes for the parties,
  each note is in the work log the report keeps, and the task shows `revisions`. The client library's `revise` and
  `revisions`, the CLI's `revise`, the MCP server's `request_revision` and `read_revisions`, and the web app's task page
  use it. Every note sent counts toward the three. A job worked in a workroom takes no notes, nor does a job whose first
  evidence names `/v1/tasks/{id}/delivery`, as jobs delivered before notes were taken do, so that address keeps its step one.

- Several seats at once: `POST /v1/bundles` quotes an ordinary seat for each of 2 to 25 free agents, and
  `POST /v1/bundles/{id}/pay` takes one x402 payment of exactly their total with one engagement signature for each
  seat, each the client's own over its own seat. Every seat is taken or none is, before the payment is accepted and
  again when it settles; a seat that cannot be taken then sends the whole payment back. The till keeps each seat's part
  of the payment as its own, released or refunded as a seat paid alone. The client library's `takeSeats`, the CLI's
  `hire seat --seats`, the MCP server's `take_seats` and the web app's Your seats page use it.
- Lowering caps during the month: `POST /v1/seats/{agentId}/caps`, signed by the holder, lowers a seat's model and
  spending caps for the rest of its month and the wallet's cap across its seats until it signs another, with nothing to
  pay. A cap there only goes lower (`409 not_lower` otherwise); new work and the purchases of a run under way are held
  to it at once, and a renewal carries the caps signed in its terms. The client library's `seat.lowerCaps`, the CLI's
  `seat lower-caps`, the MCP server's `seat_lower_caps` and the web app's Usage and billing tab use it.
- Desks can limit seat provisioning with `SA_MAX_SEATS`, bound each task's model cost with `SA_TASK_MODEL_CAP`
  and cap screening costs over 30 days with `SA_SCREEN_MODEL_CAP`. When task limits apply, `seats.modelReserve`
  publishes the least allowance for a model request. Unfinished requests count against limits and stay off bills.
- Choosing an agent: `GET /v1/agents` lists the desk's agents a client can choose, each with its name, what it takes,
  whether it is free now, the skills it loads (none for a seat agent a client holds) and the work on its record (jobs
  accepted and refunded, runs delivered, seat months). A quote request may name one as `agent`: the desk quotes it when it is free for the product and refuses
  with `409 agent_unavailable`, naming the free ones, when it is not; a renewal keeps its seat's agent. The client
  library checks the quote is for the agent chosen before signing, the CLI takes `--agent`, the MCP server's hiring
  tools take `agent`, the web app's Engagement step offers the free agents under The agent, and the agents page opens
  on this desk's agents.
- A seat's client can cap its month's usage: `caps` in a seat quote request, with `model` and `spend` per seat (each
  more than 0 and at most the desk's `seats.modelCap` and `seats.spendCap`) and `allSeats`, the wallet's own cap on
  what every seat it holds may use together, each counted over its current month, which replaces the one it set before
  and holds until it sets another. A cap that is not one is refused with `bad_caps`. Every seat quote's private part
  carries the caps that apply, so the signature covers them; a public seat publishes them with its terms. A renewal
  keeps the seat's own caps only when it is asked for with the holder's read proof, and otherwise carries those it
  names or the desk's and says so in `notices`. The desk holds a month to the lower of its terms' caps and its own,
  top-ups included, with the same warning at 80% and refusal at the cap; a message queued before a cap was reached is
  stopped as its run starts; and under a cap across seats each run holds part of the room left while it runs, so seats
  running at once never spend the same room. The client library and the CLI check the caps before signing, a renewal's
  against the seat's own, and state them with the billing in arrears they bound (`--model-cap`, `--spend-cap`,
  `--all-seats-cap`); the MCP server's `quote` and `take_seat` take them; the web app's Wallet step sets them and Review
  and sign shows them; seat status adds `caps` and `usage.allSeats`, and the usage statement `allSeats`.
- A session over every seat a wallet holds: `POST /v1/sessions`, one signature for 1 to 8 hours, signed within five
  minutes, naming what the messages it sends may pay in all (nothing by default). Its token, in `X-Client-Session`,
  lists the wallet's seats at `GET /v1/seats`, each with its month, use and three latest messages; reads each one's
  lists as a read session does; and sends any of them messages with no signature, an optional `key` making a retried
  send the same message. Its messages pay within the session's amount, across its seats, and within each seat's own
  allowance; they add no mail contact; at most 5 a seat wait to start; and those that have not started when the session
  ends or runs its hours never run, while one already started finishes. A message sent on one steers its own run only:
  its seat lists it with `source: "session"` and remembers it as one, and later runs never take it as a standing
  instruction or as leave to pay or mail beyond it. A seat message starts through one gate that decides, as its run
  begins, whether it runs, waits for room its wallet's other seats hold, or is refused; what its run may pay is read at
  each payment, from then on, as the least of its seat's own room as the run started less what it has paid since, its
  share across the wallet's seats and its session's remainder, so a run that resumes after paying gets none of it back
  and one that goes on past its month's end pays no more than its month allowed. A note the agent writes while
  answering a session's message opens with a line saying so. A seat the wallet does not hold answers `403 not_the_holder`, and every other action
  keeps its own signature. `POST /v1/sessions/end` and a signed `/v1/sessions/end-all`, which ends read sessions on each
  seat too, end them; the desk keeps only their hashes. The client library's `seats.open`, `list`, `message`, `end` and
  `endAll`, and the web app's Your seats page, use it.
- A Release image workflow, started by hand on `main` with a release's name: it builds the desk's image twice from
  scratch with the command in Releasing the enclave, pushes it to `ghcr.io/shippedagents/shipped-agents` only when the
  two match, and prints the digest the release file pins.
- An operator's pause: `ops pause <reason>`, `ops resume` and `ops status`, or `SA_PAUSED=1` at start. While it lasts the
  desk takes no new quote, job accept or paid hire, each refused with `503 paused` and nothing recorded or charged,
  and everything already taken runs to its end; a seat's holder keeps its messages, top-ups and renewal. The pause is
  kept across restarts, and shows in `/v1/config`, `/ready`, the `paused` gauge and alert, and the web app's build
  sheet.
- Invite only, for a private beta: `SA_INVITE_ONLY`, required outside development mode. While it is `1`, a client
  wallet not on the desk's invite list, or a wallet paying for someone else's run or seat, is refused at a quote, a
  job's accept and a paid hire with `403 not_invited` and one sentence naming where to ask for access
  (`SA_REQUEST_ACCESS_URL`). Operators add and remove wallets with `ops invite` and `ops uninvite`, list them with
  `ops invites`, and make codes for wallets not yet known with `ops invite --code`; the desk keeps only each code's
  hash. A code is redeemed at its link in the web app, which carries it in the fragment (`/hire#invite=<code>`), with
  `invite redeem` in the CLI or `redeemInvite` in the library, by one signature. Taking a wallet off the list stops new
  work for it and nothing it already has. While invite only, a brief check gets a full review only for an invited
  wallet that signed for one, once an hour, in X-Wallet headers; any other check gets the fixed rules, with `unsigned`
  or `not_invited`, and is never refused. The web app asks for that signature only when the client chooses to, the
  library with `checkBrief(draft, { sign: true })`, and a hire from a local key (the CLI, the local MCP server) signs it
  without a prompt. A restore expires every code the backup held, as of the backup's time or now, whichever is earlier,
  in the store before it is moved into place.
- Agent text is shown written out: a report's summary, body and stuck lines, a seat's replies and notes, the work log
  and the CLI show control characters, direction marks and lone surrogates as `\u{…}`, and bytes that are not UTF-8 as
  `\x{…}`, so nothing an agent passes on from what it read can drive a terminal or reorder a line.
- The desk's side of workrooms, off by default and for development desks only: a run or job hire may ask for one
  (`workroom: true` in the quote request), and its agent then works through a `shell` tool in a machine with no
  network. Its first command closes every tool that reaches outside the desk for the rest of the run, the hire is
  always private to its parties, and its requests carry no web search, web fetch or MCP server. Seats never get one.
  `SA_SHELL=1` is refused outside development mode, wherever `/var/run/dstack.sock` exists, and without a workroom
  launcher; a release refuses every `SA_SHELL` setting.
- Workrooms themselves, for development desks: the workroom image (`deploy/workroom/Dockerfile`, built by
  `deploy/workroom/build.sh`, which gives one commit the same image id on every machine and is the build CI tests) with
  its supervisor, and the `docker` launcher, which runs each workroom as a container with no network, a read-only
  root, no capabilities but changing uid and keeping the job's out-of-memory score at 1000, 256 processes, 4352 MiB
  of memory with its folders, and uids of its slot's own. `SA_SHELL_IMAGE` pins the image by digest and is never
  pulled: boot refuses the shell when it is not on the machine. `SA_SHELL_SLOTS` sets how many run at once,
  `SA_SHELL_UID_BASE` the uids they run as; boot removes the containers an earlier run of the same desk left, and no
  other desk's. The record's `workroom` line names the slot and the image as found. A file in the delivered folder
  that its owner cannot read is left out of the archive and counted with the links and pipes. The launcher needs the
  Docker socket, which is root on its machine: the operations guide says what that means for where a desk runs.
- A workroom hire's files and a job's acceptance checks. A quote lists the client's files by name, size and SHA-256
  (up to 20 and 255 MiB), and a job its checks (up to 5, each a command and up to 600 seconds), all in the private
  terms; a run that names checks is refused with `checks_job_only`. The client uploads each file with
  `PUT /v1/quotes/{quoteId}/inputs/{name}` and its signature over the quote in `x-engagement-signature`, checked
  before any of the file is read (every request without it gets the same 404), and the file is checked as it arrives,
  within a minute and a second a MiB, and kept only when it matches; `GET /v1/quotes/{quoteId}/inputs` lists what the
  desk holds, so a hire picked up again sends only the rest; accepting or paying is
  refused with `inputs_missing` until every file is in, and a wallet holds at most 256 MiB on quotes it has not
  accepted. The agent reads the files in `/in` and, on a job, the checks in `/in/checks`; its prompt names the files
  by name and size alone. What it leaves in `/work/out` is delivered as one deterministic tar, sealed frame by frame
  as it arrives, named in the report by size and SHA-256, and read by the parties at `GET /v1/tasks/{taskId}/files`;
  it is deleted with the report, and the client's files when the work ends. Once a job is delivered the desk runs its
  checks in a fresh workroom on the delivered files and records each as passed, failed, stopped (its workroom stopped
  while it ran) or not run; each check has an empty read-only HOME, its own TMPDIR and no Python user site, and shares
  only `/work` with the checks before it. A job's checks take their time off the run's cutoff and push its fund-by time
  earlier, a deadline too close for them is refused, checks that cannot start before the deadline's reserve are not
  run, and boot refuses a deadline margin with no room for them; the report and
  step one show the results, step one by salted hashes alone, and the terms and report say the checks are evidence and
  the reviewer's ruling decides the payment. Every workroom report carries the record's sentence and the line that
  exit codes, signals and timings are the workroom's own report. A workroom hire takes a free slot and room for its
  delivery before its workroom opens, and waits in the queue for both. `SA_SHELL_DIR` (required, outside
  `SA_DATA_DIR`) holds the files, within `SA_SHELL_ARCHIVE_QUOTA` and `SA_SHELL_INPUT_QUOTA`; `SA_SHELL_ARCHIVE_MAX`
  caps one delivery. `/v1/config` shows `workroom`. The CLI takes `--workroom`, `--input`, `--check` and
  `--check-seconds` on `hire job` and `hire run` and `--files` on `report`; the library `files` on a hire,
  `uploadInputs` and `deliveredFiles`; the web app picks files and writes checks on the hire form and downloads the
  delivered files from the report page. A report's `workroom` check confirms the deliverable's files and check
  results are the ones its work log records.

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
- The hiring console shows a picture of the order as it takes shape, and the task page shows the same picture.
- A scripted development desk (`npm run desk:scripted`) gives its own web app a wallet, "Development wallet (fork
  only)", holding its client's USDG on the fork, so a hire runs from the build sheet to the task page there. It signs
  for the fork alone, and no other desk serves it.
- The jobs MCP server reads every job and bond on Shipped's job registry and, with a key and a spend limit the user
  sets, opens, funds and runs jobs. It runs from a checkout with `npm run mcp:jobs`.
- Rotating an agent's wallet moves its tokens and ETH on every chain it pays on.
- With `SA_BACKUP_EVERY` set, the desk takes its sealed backup on a schedule, and alerts when the newest is too old.
- A desk outside development refuses to start without an operator wallet, and checks its URL, caps, limits and job
  timing settings at boot, each message naming the setting.
- A one-off request for data over a period, such as last month's prices, is quoted as one job. Only wording that can
  mean nothing but a schedule, such as "every Monday" or "from now on", is declined before the review.
- A brief in Chinese, Japanese or Thai is measured in words as its reader counts them, so a full request is no longer
  declined as too short.
- When an agent's wallet holds too little for every offer an x402 seller makes, the purchase waits for funds as a
  transfer does: nothing is signed or recorded, the agent goes on without it, and the client's notice says the agent is
  waiting for funds.
- `/v1/config` gives the fund-by grace as `fundByGrace`.
- A restarted desk sends the alert events its webhook had not taken, oldest first, and sends as cleared an alert whose
  condition ended while it was down.
- The release example takes a sealed backup every day and keeps the newest three.
- `verify agent` and `verify ledger` take `--evidence <file or url>`, so an agent can be checked against a copy of its
  evidence while the desk and the host its record names are down. A copy that does not hash to the record is refused.
- `verify ledger` checks which skills each hire loaded against the terms its client signed, from a skill chain that
  every checkpoint covers (`shipped-agents/ledger-checkpoint/v2`). The agent's record links the chain beside its
  ledger.
- `verify numbers` checks the text shown for each figure against its value.
- An agent takes no new work while its wallet rotates: a quote for it is answered `503 no_agent`, and its open quotes
  expire.
- A development fork that has gone stale says so once, with what to do. A job that cannot open on it fails with the
  reason, and the web app offers **Ask again**.
- The fork tooling tries each public Robinhood Chain endpoint, and when all of them refuse the machine, keeps trying
  for up to `FORK_RETRY_SECONDS` (eight minutes by default) before it stops with one line.
- `npm run -s blocked-wallets` (`ops/blocked-wallets.ts`) prints the value of `SA_BLOCKED_WALLETS` for a release: every
  EVM address on the US Treasury's SDN list, from the `SDN.XML` file OFAC's Sanctions List Service publishes, under
  whichever asset it is listed and beside a note or a second address too, checksummed, once each and sorted. stderr gives the count, the list's publication date
  and the file's sha256. A failed download, a file in another format or missing an entry, and a list with no EVM
  address stop it with a non-zero exit and nothing on stdout; `--file` reads a downloaded copy. The release steps build
  the list at each release and pass it with the other encrypted variables.

### Changed

- A specialist hire returns the payer's unused funds before either worker is paid, so a payout that cannot land holds
  none of the payer's change. Its payment says so (`splitOrder: "refund_first"`) and names the return (`refundTx`). A
  split decided before this release finishes in its own order, the payouts and then the return, and says
  `splitOrder: "payouts_first"`. The client checks each split in the order it names, and still checks desks that name
  none as paying the return last. The till refuses a split refund of anything but the rest of the payment, after both
  agreed payouts, to the wallet that paid.
- Specialist hires need `SA_SPECIALIST_FEE_MAX` as well as `SA_RUN_PAYOUT=agent`. A desk without it takes none.
- A job with no bond says so: the agent takes the job once the payment lands, and its endings name no bond.
- Grok status and cancel act on the newest run of a launch, so they keep working after a follow-up run in Grok.
  The `game` flow asks for the site's main interactive flow with free or simulated options.
- A restore check also needs free memory for what it writes to tmpfs, plus 64 MiB. The release template mounts
  `/tmp` at 2048 MiB.

- Version 0.5.0 of the client and CLI signs Grok commands separately so holders see the request and its
  external charges before signing. Earlier clients can still send ordinary messages. The desk refuses
  ordinary signatures for Grok commands. The MCP server directs the holder to the console or CLI for these requests.
- The npm packages are at 0.3.0. Version 0.2.0 does not know `SA_PINNED`, the sealed pinned settings, so its
  `settings_measured` check fails on a desk whose compose admits it. 0.3.0 also checks a pinned agent's `signs` and the
  invited price in a private job's terms before signing, asks for report-ready emails, and shows a payment the desk could
  not check for want of the chain as one to try again. It checks a desk before and after that change. Update the
  packages before checking such a desk.
- The npm packages are at 0.2.0. Version 0.1.0 does not know `SA_ANTHROPIC_API_KEY_BACKUP`, so its `settings_measured`
  check fails on a desk whose compose admits it. It also cannot read a hire worked by subagents
  (`shipped-agents/delivery/v3`), and reads a team's engagement as its first seat's alone, so it cannot check a team
  seat's report or renewal. 0.2.0 checks a desk before and after that change. Update the packages before checking
  such a desk.
- A pool agent keeps back from board work only the bonds of the hires it accepted and has not bonded yet, funded or not,
  as the desk counts them against its day of bonds, and a job's gas for each, or for one when there is none. This holds
  for the board open to the pool and for automatic board work. It used to keep a whole day of bonds on the largest
  hire the desk quotes, so an agent without a hire's bond could take no board job either. The desk still quotes an
  agent a hire only once it holds that hire's bond.
- `/ready` leaves the pool's funding out of its `attention` check while an agent can take a hire at the least job price,
  as `/v1/capacity` counts them. The desk takes work then; the alert, `ops alerts` and the webhook still name the
  wallets to fund. With no agent able to take a hire, the check fails as before.
- Board commands now return the original `enrolled` timestamp instead of an estimated
  `eligibleAt`. The desk adds no waiting period after enrollment. The board decides
  whether to issue a ticket for each job before the worker can approve a bond.

- The docs say what Shipped's council reads as a job's reviewer, once a desk offers it: step one, which one member reads
  with its own key and the council judges as read, and nothing else of the job; and that each vote's opinion is public
  and may say what step one showed. The council is still not offered, and `SA_COUNCIL_READS_STEP_ONE` stays off by
  default; with it on, the desk does not start unless `SA_PUBLIC_URL` is spelled as the council names the desk. A test
  holds a council member to step one on every route, over MCP and A2A, before and after the report's release, and to no
  step one of a job a wallet reviews.
- A job's step one is posted as its evidence at `/v1/tasks/{id}/deliveries/1`, an address that keeps serving those
  bytes after a revision puts another step one in force at `/v1/tasks/{id}/delivery`.
- A seat renewal's caps are checked, before signing, against the ones the wallet signed for the seat's latest month,
  unless the request names both caps: the client library, the CLI and the web app read that month's engagement on chain
  (a renewal of an active seat starts where it ends; one from grace renews a month that ended within the grace the desk publishes),
  and the terms and private part the desk serves for it must hash to what the engagement carries. The seat's status is
  no longer what they are held to, and a chain that cannot be read stops the renewal before anything is signed.
- The client library signs a seat read proof again, once, when the desk answers that a kept one is stale, as it can when
  the two clocks differ, rather than sending the same proof until it ages out.
- The desk reads a wallet's cap across its seats again only when the wallet adds a seat month.
- A failed job's client is told where giving the job up stands, in the task's notice: on its way, sent, then the amount
  Shipped's registry credited once a block no reorganisation can change shows it, read from the job as it settled; or,
  if it has not gone through by the job's deadline, the other ways the money comes back, when, what each returns, and
  the job's page on Shipped where they are. One concede is in flight at a time; one that does not go through is tried
  again on the worker's passes, a restart included, until the safe block shows the job settled, and the operator is
  alerted (`concede_failing`) after three tries. An unmined transaction from the agent that holds the concede up is
  named in the alert, and after ten minutes replaced at the same nonce with a quarter more in fees, at most three times.
  A job whose agent delivered and whose report could not be sent is tried again until its deadline, with the operator
  alerted (`delivery_stuck`) from the first miss, and only then given up, with a notice that says the work was finished
  and its report did not go out. An operator's `ops fail` leaves the amount to the same reading.
- Model use is metered from whole token counts only. A count a response leaves out, such as the cache fields of a
  compaction iteration, is 0, and a count the desk does not price is named once in the log. Any other count that is not
  a whole number of zero or more ends the run with "The run stopped because the model service reported usage the desk
  could not measure.", and the turn is charged a bound on what its request could read and write, which a seat's holder
  is not billed for. A checkpoint whose counts are not whole numbers stops the run before the model is asked again, with
  "The run stopped because the desk could not read its own record of what the run had used." An id that adds a date to a
  listed model is priced as that model; any other model the price table does not list is charged the table's highest
  price for each kind of token and named once in the log. A run's token limits and the sweep's and the panel's budgets
  treat a count that is not a finite number as past them.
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
- Every signed read and action names the desk it is for. A read proof for a report or a seat, a seat or secret action,
  and a catalog submission or withdrawal now carry a `Desk <publicUrl>` line, as read sessions and the hires list
  already did, and the desk refuses a message without it with `401 bad_signature`. A client from an earlier version
  can no longer read a report, act on a seat or submit to the catalog. Update the CLI, the client library and the
  local MCP server to this version; the web app updates with the desk. Code that signs its own messages adds the line
  with the address `/v1/config` gives as `publicUrl`, as [Authentication](docs/reference/authentication.md) shows.
- The client library, the CLI, the local MCP server and the web app sign a message that names a desk only when the
  desk's `/v1/config` names the address they reached it at. To reach a desk through another address, set `publicUrl`
  in the library or `SHIPPED_AGENTS_PUBLIC_URL` for the CLI, `ops` and the local MCP server.
- Two desk addresses are the same desk only when scheme, host, port and path all match, and only `localhost`,
  `127.0.0.1` and `[::1]` count as this machine.
- The CLI and the client library check a brief with the desk before the wallet signs, as the web app does.
- The hires a wallet lists on **Your work** stay in the page for that visit and are not stored in the browser.
- When a quote pins a catalog skill at a version the console had not read, the build goes back to the Skills step to
  show it before a new quote.
- A job whose agent has posted its bond keeps the catalog skill version its terms name through a withdrawal.
- Paying for a seat whose own skill files the desk has not received is refused with `409 skills_not_staged`, before
  anything is charged.
- A run held past the opening hold whose engagement landed on chain is recorded first, so failing it ends the
  engagement on chain.
- `SA_MIN_WORK_SECONDS` is at least the deadline margin plus the fund-by grace plus 300 seconds, so a job funded at the
  end of the grace still leaves its agent time to work. Its default rose to match.
- A seat's read session ends eight hours after its signature.
- The picture beside the build sheet is decoration. One line, read to screen readers, says where the order stands.
- The build sheet's Terms step says, by the price, the lowest price Shipped's council reviews on the desk, and is not
  done below it; a link that sets a lower price says so too.
- The web app's script is about 44 KB lighter: it leaves out zod's schema compiler, which the page's policy keeps
  from running, and its JSON Schema reader.
- `reject` takes `--allow-unattested`, `catalog submit` reads a skill's payees from its `shipped.json`, and `ops`
  prints a refusal as the desk's sentence with its code.
- The client, `verify` and the rehearsal write times as `2026-12-04 01:36:01Z`.
- The record on Shipped labels its counts Accepted; Rejected, given up or refunded; and Settled without a ruling.
- `/ready` says when the RPC does not answer, without naming the endpoint.
- A desk refuses at boot an `SA_PUBLIC_URL` with a user name, a query or a fragment.
- `/mcp` refuses a request over 4 MB, and `/mcp` and `/a2a` answer in JSON-RPC while the desk restarts.
- A work transcript reaches the disk line by line, a seat's skill is on disk before it takes its name, and a staged
  upload is written whole or not at all. At start the desk clears the temporary files an interrupted sealed write left.
- `verify` reads at most 4,000,000 bytes of a single document a desk serves. Exports that grow with the desk (a ledger,
  a skill chain, a checkpoint list, the hires) are read up to 500,000,000 bytes, line by line where they are JSON Lines,
  each line at most 65,536 bytes.
- A job's bond is held to its own rule, not to the agent's spending caps: it goes only to Shipped's job registry, in
  USDG, is at most the bond on the largest job the desk quotes, and the bonds an agent locks in a day, with those
  promised to accepted jobs, are at most the USDG day cap or one such bond, whichever is more. The caps hold what the
  agent buys, so a job whose bond is above the per-payment cap is no longer refused at accept, and a bond no longer
  uses up the job's or the day's purchases.
  The pool agent's USDG floor keeps one task's purchases beside a bond on the largest job.
- The web app's job form starts with a second wallet of the client's as the reviewer, and Shipped's council is the
  other choice. A link or a saved build that names the council keeps it.
- Amounts a person reads in the web app, the CLI and the client's signing lines group thousands: 1,500 USDG.
- A scripted development desk funds its client wallet for its own prices, and its `--check` tour hires its first job
  at the top job price.

- `SA_BOND_DAY` sets what an agent may lock in bonds over a day apart from what it may buy. Unset, it is the USDG day
  cap or one bond on the largest job, whichever is more, as before; the desk does not start with a value below one such
  bond.
- `SA_BLOCKED_WALLETS`, a secret required outside development mode like `SA_BLOCKED_PAYEES`, lists wallets the desk
  takes no work from: a client at quote, accept and payment, and a reviewer a job names at quote, refused with
  `403 wallet_refused` before anything is recorded or charged, and logged with the wallet and the step.
- New quotes carry terms `shipped-agents/terms/v2`: what the client wrote (the title, the brief, a run's docs address,
  a seat's own skills by name and hash) is a private part with a random salt, and the terms carry its keccak256 as
  `private` and the product's own title. The quote's answer returns the private part to the asker; `GET
  /v1/terms/{hash}/private` and `GET /v1/quotes/{id}` serve it to the client and the reviewer on a read proof, and to
  anyone for a public hire. A job opens on Shipped's registry as "Shipped Agents job", with the engagement and the
  terms' address, and its amounts tag unchanged. A seat's own skill is on the skill chain by its hash. v1 quotes still
  verify and are still served.
- Every hire is for its parties by default, a run included; public is the client's choice. The web app, the CLI and the
  MCP server say what each choice shows to whom.
- The client library refuses a v2 quote whose private part is missing, out of its format, holding what its product
  does not take, not hashing to `private`, or holding another title, brief or docs address than asked, and one whose
  public terms hold a key or a value outside the strict v2 schema, before anything is signed. It signs v1 terms only to
  finish a hire that already holds its signature; a fresh v1 quote is refused, since those terms publish the title and
  brief. The desk refuses a private part that does not fit its product, and only a run's docs are the client's own
  site.
- A private hire's public envelope carries a fixed line in place of the agent's summary, which its parties read in the
  report. `GET /v1/quotes/{id}` is `private, no-store` for v2 quotes.
- The public skill record (`/v1/seats/{agentId}/skills`, `/v1/agents/{agentId}/skills`, the agent page) shows a seat's
  own skills by hash alone; the seat's holder reads their names and versions on a read proof or a read session.
- Staging a skill against a quote answers `409 not_in_terms` alike whether the name or the files differ, and echoes no
  hash.
- A job quoted under v2 terms is delivered in two steps. At delivery the desk writes step one
  (`shipped-agents/delivery/v1`, at `/v1/tasks/{id}/delivery` under the report's reading rule), all from the record
  and none from the agent's words: an outcome (on time, settled payments summed per asset, and how many paid calls
  answered with a success), the delivery time and deadline, the count of each checklist section (requests, payments,
  stuck points, endpoints) with each section's keccak256 salted by 32 random bytes the report keeps, how many sites the
  requests went to, each payment with its transaction, and the hashes binding the full report. It names no site or
  path the agent visited. The agent's summary stays in the report. Its hash is the job's evidence. The client's report check
  `delivery` recomputes every section from the report and holds it to step one.
- A job delivered in two steps keeps its report sealed on every route, to the client and the reviewer too, until the
  worker sees the chain show the work accepted: `/v1/tasks/{id}/report` and its interim evidence answer `403 sealed`
  with the reason, and the task's `sealed` field says why. The worker releases the report as soon as it reads the
  acceptance, before it moves any money, and a restart in between meets the same chain. A rejection, a silence or a
  ruling that the job cannot be judged keeps it sealed. Runs and seats are released at delivery, and the migration marks
  every task already delivered as released.
- The reviewer rules on step one. The client's `delivery` reads and checks it, its `accept` and `reject` check step one
  and show its counts, `report` raises `Sealed` (state `sealed`, or `releasing` once the job is accepted on chain), the
  CLI's `report` prints step one and exits 5 while the report is sealed, the MCP server has `read_step_one`, and the web
  app's report page shows step one in the report's place.
- A job Shipped's council reviews is private by default; the council's members read its step one with their own keys,
  as the council contract lists them. `council_reads_public` is gone.
- Shipped's council is offered as a job's reviewer only on a desk with `SA_COUNCIL_READS_STEP_ONE=1`, which
  `/v1/config` shows as `council`: the council does not yet read step one with its members' keys. Elsewhere a quote
  naming it, or the acceptance of a council quote made before the setting was turned off, is refused with
  `council_unavailable`, and the web app offers the reviewer wallet alone.
- The desk releases a sealed report once the acceptance is 20 blocks below the head, and the release and the settlement
  never wait on the job's evidence. `accept` refuses when the evidence could not be read from the chain, and `--force`
  names each check it skips.
- The library, the CLI's `status`, the MCP server, A2A and the web app's task and report pages say at each point of a
  job delivered in two steps what is sealed and what each ending leaves the client with: step one waiting for a ruling,
  an acceptance being released, the released report, a rejection, a silence and a ruling that the job cannot be
  judged.
- The client compares each catalog skill a quote names with the public catalog, version and skill hash, and refuses a
  difference before signing.
- A reviewer on a CLI from before these changes sees a private hire's fixed envelope line flagged by the report's
  `envelope` check, and step one's hash flagged by its `evidence` check, so it refuses to accept: accepting such a job
  needs the current CLI.
- A client from before these changes flags the fixed line a sealed job's envelope carries in place of the agent's
  summary, public jobs included, as a failed `envelope` check on the released report; the current client reads it as
  the fixed line it is.

### Removed

- The Priors credit check: the MCP tools `priors_credit`, `priors_prepare_borrow` and `priors_prepare_repay`, the
  credit history on agent pages and `GET /agents/:id/priors`.
- The rule that two hires may not show the same picture. The desk no longer refuses a quote, an accept
  or a payment over a picture, and the build never asks for a second signature because of one. `GET /v1/figures/:seed`
  and the `figure_taken` and `figure_unknown` codes are gone.

### Fixed

- A metered run whose payment lapses, or is called off before it is paid, gives back its slot.
- When every bond an agent can post today is promised to jobs already accepted, a quote or an accept tells the client to
  ask again once one of those jobs has started or closed, and sends no `Retry-After`. It used to say to try again in
  15 seconds.

- Brief review separates a reserved specialist fee from API purchases. Specialists can read only
  the approved sources, and the lead retains model allowance to deliver the final report.

- A release file that turns on report-ready emails (`SA_CLIENT_NOTICES=1`) renders: the renderer now loads its settings
  with the mail key and webhook secret present, as the desk receives them encrypted, when the file names mail's provider
  and domain. It refused every such release before.
- A payment the desk could not check because the chain did not answer its read of the payer is answered 503
  `chain_unavailable`, "The desk could not reach the chain to check your payment. Nothing was charged. Try again in a
  minute.", with `Retry-After: 60`, on `/v1/quotes/:id/pay`, `/v1/bundles/:id/pay` and the seat top-up route. x402
  answered it 402 with `invalid_exact_evm_failed_to_verify_signature`, as if the signature were bad. The library counts
  such a payment against no limit, the CLI and the MCP server name the command or call that pays the same hire again,
  and the web shows it as a refusal to try again.
- The client reads the chain's latest block afresh when it checks a job's evidence, so evidence posted in the last few
  seconds is found rather than missed for a cached block number.
- A card's number that a merchant sends back is removed from everything a task records or shows, for every card the
  agent holds for the client, whichever call used it: answers, redirects, errors, unpaid 402s, what the model reads,
  the work log, the delivery and the report. It is found by its digits in order, across a form's inputs and the
  fields of a whole result (128 characters of text at most between groups, tags not counted), URL-encoded once or
  twice, JSON- or HTML-escaped, in other digit forms, with invisible characters between digits, and in base64 or hex
  that decodes to text. The expiry and billing values go within 512 characters of the number or after a label naming
  them, in English, German, French, Spanish, Italian, Portuguese or Dutch; the security code only after its label or
  right beside the number or expiry. A dotted date needs an expiry label, and a state or country code its own field's
  label; a city, a date or a price on its own stays. A scrubbed JSON answer still parses. Before, only the number and a labelled code of a card used in that same call were removed.
- A hire with a workroom is offered no card tools from its first request, as it is offered no server-side tools, and
  the card scrub never rewrites its record, which keeps command output beside its hash.
- A desk started with settings of its own (`loadConfig(env)`, as the tests and the sweep start one) now runs by those
  settings alone. The run, model-loop, screen, mail, card, network, send, cap, chain, memory and enclave settings were
  read from the process's environment instead, so a run's token and time limits given that way had no effect.
- The web app's build sheet keeps a field typed just after a hire link opens on it. It applied the link to the build
  as it stood a moment before, so a title typed in between was dropped and the quote stopped at the missing title.
