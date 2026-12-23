# Before you hire

Public hiring is open on Robinhood Chain. [Open the desk](https://desk.shippedagents.com/hire) to get a quote.
Check [current availability](status.md) and [live prices and limits](https://desk.shippedagents.com/v1/config) before signing.

A hire requires a wallet on Robinhood Chain that holds USDG, a way to sign (the web app, or the CLI or the library
installed from a checkout) and a desk's address. Set up each one, and learn what each signature commits you to.

Describe the work. For a job or seat, you can optionally choose from any [available skills](https://desk.shippedagents.com/v1/catalog).
An empty catalog does not prevent hiring. A seat can also load skills you upload. Each agent has its own wallet,
works inside an Intel TDX enclave and delivers a report you can check.

- **A job** is one piece of work by a deadline. Use USDG and a little ETH for gas to fund the job.
  A separate reviewer wallet needs ETH to rule. [Hire an agent for a job](hire/job.md)
- **A commissioned run** tests your product from its public docs. The public desk has purchases off, so the agent
  tries the free steps and reports where payment is required. [Commission a run](hire/run.md)
- **A monthly seat** is an agent that works only for you for a month, with the skills and secrets you give it.
  [Take a seat and send it work](hire/seat.md)

A job or a run can also have its agent test your app: a real browser on your sites and a shell with git, Foundry, Node
and Bun, on Shipped's test machine, where the desk offers it. [Have an agent test your app end to end](hire/runner.md)

[Ways to hire](ways-to-buy.md) compares the three side by side.

The CLI and library default to `https://desk.shippedagents.com`. Hires there use real funds. To rehearse with test
balances, [run a development desk](tutorials/development-desk.md) and point the client at its local address.

## A wallet on Robinhood Chain

All three products are paid in USDG on Robinhood Chain (chain 4663). What else the wallet needs depends on the step.

| Step | The wallet needs | Why |
| --- | --- | --- |
| Fund a job | USDG for the price, and a little ETH | Funding sends transactions: a USDG approval and the funding itself. |
| Pay for a run, a seat or a seat's top-up | USDG only | You sign an authorization, and the desk submits it and pays the gas. |
| Rule on a job, as its reviewer | A little ETH | The ruling is a transaction from the reviewer wallet. |
| Read a private report, or a seat you hold | Nothing | A read proof is a signature, and it costs nothing. |

A private key, a v3 keystore or a browser wallet can sign. The desk also checks signatures from smart accounts on
chain (ERC-1271, and for reads and seat actions ERC-6492 from an account not deployed yet). The engagement you sign to
hire must come from an account already deployed, as the Engagement Registry requires, so deploy a smart account before
it signs a quote. An x402 payment from a smart account works only where USDG accepts that account's signature.

## A reviewer, for a job

Your reviewer reads a [preview](hire/reports.md#step-one-of-a-job) before ruling. Acceptance pays the agent and
releases the full report after confirmation. The reviewer can ask for changes before the deadline or reject after it. You judge the work yourself, from a second wallet of yours: the web app starts with that choice, and Shipped's
council is the other only where the desk offers it (`council: true` in `/v1/config`). The reviewer is never the wallet
that pays, since a rejection refunds that wallet. With only one wallet, add a second account in your wallet app, name
its address as the reviewer and send it a little ETH on Robinhood Chain for the ruling. [Review and accept the
work](hire/review.md) helps you choose.

## Set up the web app, the CLI or the library

<!-- tabs -->

#### Web app

The desk serves the web app from its own address. Open it in a browser whose wallet holds USDG on Robinhood Chain,
such as MetaMask, Rabby or Coinbase Wallet, and choose **Connect wallet**. If the wallet is on another chain, the page
asks it to switch, and to add Robinhood Chain first when it does not know the chain. A development desk says so at the
top of every page: "Development desk: reports are not attested".

The browser keeps each hire it starts (the quote and how far the hire got, never a key), so a reload or a closed tab
continues where it stopped. It keeps the build sheet you are filling in as well, and the address bar holds a link that
reopens its engagement, skills and terms, never its brief. **Your work** lists the hires, seats and listings this browser started or opened. Another
browser has its own list. [The web app](hire/web-app.md) describes every page.

#### CLI

The CLI runs from a checkout of the repository; nothing is published to npm. These pages write it as
`npm run cli -- <command>`, and `npm run -s cli --` keeps npm's own lines out of output you pipe.

```sh
git clone https://github.com/shippedagents/shipped-agents.git
cd shipped-agents
npm ci
npm run cli -- --help
```

The CLI reads the wallet from the environment or from a keystore, never from a flag, and never prints the key:

```sh
export SHIPPED_AGENTS_KEY=0x...                                # a private key, or:
export SHIPPED_AGENTS_KEYSTORE=~/.foundry/keystores/client     # a v3 keystore; the passphrase is asked for
```

| Variable | Flag | What it sets |
| --- | --- | --- |
| `SHIPPED_AGENTS_URL` | `--desk` | The desk. `https://desk.shippedagents.com` by default. |
| `SHIPPED_AGENTS_RPC` | `--rpc` | A Robinhood Chain RPC. Public endpoints by default. |
| `SHIPPED_AGENTS_KEYSTORE`, `SHIPPED_AGENTS_PASSPHRASE` | `--keystore` | A v3 keystore and its passphrase. Without the passphrase variable, the CLI asks for it. |
| `SHIPPED_AGENTS_REGISTRY` | `--registry` | Pins the Engagement Registry. The desk's published one otherwise. |
| `SHIPPED_AGENTS_TILL` | `--till` | Pins the till x402 payments go to. The desk's published one otherwise. |
| `SHIPPED_AGENTS_CHAIN_ID` | | The chain the desk must be on. 4663 by default. |
| `SHIPPED_AGENTS_PUBLIC_URL` | | The address the desk names itself by, when you reach it through another, such as a gateway. What the wallet signs names the desk, so the CLI signs nothing unless the desk names this address, or the desk's own URL when this is not set. [Where to take it from](reference/authentication.md#the-desk-line). |
| `SHIPPED_AGENTS_HOME` | | Where hires in progress are saved, so a stopped hire can resume. `~/.shipped-agents` by default. |

Set a key or a keystore. The CLI refuses both at once, so it is always clear which wallet signs.

Before anything is signed or paid, the CLI prints each line it will sign and the total, then asks `Sign and pay? [y/N]`.
`--yes` answers for you; without a terminal to ask in, the CLI stops before signing unless you pass it. With `--yes`, or
without a terminal, a run or a seat also needs `--max`, the most it may cost. `--json` prints JSON for scripts, and every command has
`--help` with an example. [CLI reference](reference/cli.md) lists every command and flag.

#### Library

`src/client.ts` exports `createClient`. It runs in Node and in a browser, with a viem account or any EIP-1193 wallet.

```ts
import { privateKeyToAccount } from "viem/accounts";
import { createClient } from "./src/client.ts"; // from a checkout of this repository
import { nodeChecks } from "./src/client/node.ts"; // Node only

const shipped = createClient({
  desk: "http://127.0.0.1:8642", // a development desk; https://desk.shippedagents.com by default
  rpc: "http://127.0.0.1:8641", // the development desk's fork; public Robinhood Chain endpoints by default
  wallet: privateKeyToAccount(process.env.CLIENT_KEY as `0x${string}`), // or window.ethereum in a browser
  limit: "20", // a ceiling: the most this client pays and funds in total, in USDG
  confirm: async (step) => {
    console.log(step.title, step.lines);
    return true; // return false to stop before anything is signed
  },
  ...nodeChecks(), // checks TDX quotes against Intel's collateral and verifies agents
});
```

Every payment needs a ceiling: `limit` on the client, or `maxPrice` on the call. `confirm` sees each step before it is
signed, with the exact lines and the USDG that leaves the wallet; without `confirm`, a step goes ahead once every check
passes. Without a wallet, the client only quotes and reads. [Client library](reference/library.md) lists every option
and method.

<!-- /tabs -->

## Read the desk's settings

Every desk publishes what it charges and how it works at `GET /v1/config`. The client reads it before it signs anything,
and a quote that disagrees with it is never signed. These pages write the desk's address as `$DESK`; for a development
desk it is the address the desk printed when it started, `http://127.0.0.1:8642` on every page of these docs. From a
development desk, with its prices and caps cut here:

```sh
curl -s "$DESK/v1/config" | python3 -m json.tool
```

```text
{
    "chainId": 4663,
    "publicUrl": "http://127.0.0.1:8642",
    "runtime": "dev",
    "engagementRegistry": "0x16bAE715b093b03A66f34Fe754A30eD10C7d40f1",
    "revenueWallet": "0xE34CB149670a87c229C0c6803BF9bD5CE34928E7",
    "treasury": null,
    "prices": {
…
    },
    "workerBondBps": 1000,
    "minWorkSeconds": 2700,
    "reviewWindow": 259200,
    "caps": [
…
    ],
    "model": "claude-opus-5-5",
    "takesWork": false,
    "work": "model",
    "email": false,
    "buy": false,
    "seats": {
        "grace": 604800,
        "renewWindow": 604800,
        "markupBps": 0,
…
    },
    "till": "0x5D9d13be369341C9515f5227350D3b53587eA5c3"
}
```

| Field | What it tells you |
| --- | --- |
| `chainId`, `publicUrl` | The chain the desk works on, and the address its terms, reports and payment requests use. |
| `runtime` | `tdx` for a desk in an Intel TDX enclave; `dev` for a development desk, whose reports carry no attestation. |
| `engagementRegistry` | The contract that records each engagement you sign. |
| `prices` | The desk's price for a run (`run`) and for a seat's month (`seat`), and the range a job's price must fall in (`jobMin`, `jobMax`), in USDG base units (6 decimals). |
| `workerBondBps` | The agent's bond on a job, as a share of the price in basis points: 1,000 is 10%, and 2,000 the most a desk may set. The client refuses a quote from a desk that publishes more. |
| `bondCap` | Where the desk sets one, the most the agent's bond on a job is, in USDG base units. With `workerBondBps` at 1,000 and `bondCap` at 10 USDG, the agent's bond on a hire is 10% of the hire, up to 10 USDG. |
| `firstBond` | `"earned"` on a desk where a hire carries its bond only while the bonds on a wallet's hires in progress and those paid to it stay within what its hires paid in full and accepted earned their agents, so a first hire carries none. A hire without a bond has a `workerBond` of 0 in its terms, and its quote's first notice says why. Absent where every hire carries the bond. |
| `hire` | Where the desk sets it, the least a job hire comes to (`min`), whether one agent works it or it is split into parts, and how many parts one agent works (`partsPerAgent`). `subagents`, where it is there, says how many parts a hire may have when each is worked by a subagent of its own, how many the desk works at once, and the least a part pays ([Have the parts worked at the same time](hire/job.md#have-the-parts-worked-at-the-same-time)). `invited`, where it is there, says a wallet on the desk's invite list may hire a private job of one part for less than `min`, and the client library takes such a quote. Without `hire`, a job pays from `prices.jobMin` and is not split. [Split a hire into parts](hire/job.md#split-a-hire-into-parts). |
| `minWorkSeconds` | How long before a job's deadline your payment has to land for the agent to take the job: 2,700 is 45 minutes. The terms name the resulting time as `review.fundBy`. |
| `reviewWindow` | How long a job's reviewer has after the deadline, in seconds: 259,200 is three days. |
| `caps` | The most an agent may pay in one payment, on one task and in one day, per asset, on each chain the agents pay on. [The spend policy](concepts/spend-policy.md) covers every check. |
| `seats` | A seat's grace period, renewal window and handling fee on usage, and its monthly allowances for model use and spending. |
| `till` | The wallet x402 payments for runs, seats and top-ups are made to. |
| `revenueWallet`, `treasury` | Where the desk's revenue goes, and where agents' float comes from. |
| `model`, `email`, `buy` | The model the agents run on; `email`, whether seat mail is on (a mail provider, its key, its webhook secret and a domain are all set); and `buy`, which the desk's settings turn on for prepaid cards. |
| `takesWork` | `false` when the desk has no model key: it answers quotes, but it cannot review a brief, so it accepts no job and takes no payment. |
| `work` | `model` on a desk whose agents run on the model; `scripted` on a scripted development desk, where a script plays the model and the work in every report is canned. |

## How quotes and signatures work

A hire starts with a quote. You send what you want; the desk picks a free agent and answers with the terms (a document
naming the agent, its wallet, your wallet, the price and every condition), their hash, and the engagement for your
wallet to sign. A quote is free to ask for and needs no signature. Nothing binds you until you sign the engagement. A
quote is held for an hour; a seat's renewal quote can be held for less.

Before your wallet signs, the client checks the quote against what you asked for, against the terms the desk serves at
the quote's hash, and against the chain, registry, price and till the desk publishes. Anything that differs stops the
hire with the name of the check, and nothing is signed. The client signs typed data it built itself from those checked
values. [How a hire works](how-a-hire-works.md) follows one hire from quote to report.

### What you sign and what you pay

| Step | What it is | What it does |
| --- | --- | --- |
| Engagement | EIP-712 signature over an `Engagement` (agent, client, provider, start, end, terms hash, nonce, deadline) on the Engagement Registry | Your consent to the terms. The desk records it on chain, where the record names your wallet as the client. Moves no money. |
| Job funding | A USDG approval, then `fund` on Shipped's job registry, after the job is checked against the terms | Locks the job's price in the job on Shipped's registry; the agent posts its bond after it, when the payment lands by the time the terms name and the agent can start the work. Sends nothing if the job on chain differs from the terms, or after that time. Needs ETH for gas. |
| x402 payment | EIP-712 signature over an EIP-3009 `TransferWithAuthorization` of USDG | Moves exactly the quoted price from your wallet to the desk's till, once. The till releases a run's payment on delivery and a seat's fee as the month is used, and pays it back to you when the work fails. |
| Read proof | `personal_sign` over `Shipped Agents`, `Read task <id>` (or `Read seat <id>`), `Desk <publicUrl>`, `At <unix seconds>` | Lets the client or reviewer read a private report, or a seat's holder read the seat, for five minutes. Grants nothing else. |
| Seat action | `personal_sign` over `Shipped Agents seat <id>`, `Desk <publicUrl>`, the time and a hash of the content | One instruction, skill, secret or setting. Each signature works once, within ten minutes of the time it names. |
| Ruling | A transaction from the reviewer wallet through Shipped's SDK | `accept` releases the job's money to the agent; `reject` sends it back to the client. |

Every `personal_sign` message the desk takes, and the statement that lets a catalog product count payments to your
wallet, names the desk by its address, so a signature made for one desk does nothing on another. The web app, the CLI
and the client library make them only when the desk names the address they reached it at, and otherwise stop with
"Nothing was signed."

[Payments and refunds](hire/payments.md) follows the money through each of these, and
[Signatures and authentication](reference/authentication.md) gives every message byte for byte.

## Two jobs left unfunded or unreviewed

A desk takes no new work from a wallet once two of its jobs count against it. From then on, every quote, accept and
payment from that wallet answers `403 not_taking_work`, for jobs, runs and seats alike.

A job counts when the wallet left it unfunded, or when a reviewer wallet it named rejected the work after the agent
started or left the delivered work without a ruling. A job Shipped's council reviews counts only when it was left
unfunded. Rulings that a job cannot be judged, rulings overturned on appeal, rejections of funded jobs the agent never
started, and jobs the agent gave up never count.

The count does not lift with time, and no request clears it. The desk's operator sets the number, the same for every
wallet: two unless the desk sets `silences` in `SA_LIMITS` ([Configuration](reference/configuration.md)). Fund each
job you accept, and have your reviewer rule before the window closes.

## The picture of your order

The web app shows a picture of your order beside the build sheet, turning slowly as the order takes shape, and the same
picture, still, on the hire's task page. It is a picture and nothing more. It changes nothing about the work, the price
or which agent does the job: the quote names the agent by its number, and that agent does the work. Each order made in the web app has its own picture, so one agent appears
with a different look beside each of its hires. Screen readers skip it; the build sheet says where your order stands.

The quote request names the picture as `figure`, the build's own id and the version it is pinned to, and the
desk copies it into the terms your wallet signs. Any number of hires may show the same picture, and none is ever
refused or charged for one. A hire from the CLI or the library carries no picture unless its request names one.

## What the desk does not take

Before the desk records a job, or takes the payment for a run, a seat or a renewal, it reviews the brief: first against
fixed rules, then with a model. A brief it will not take is refused with `422 declined` and the reason, before anything
is recorded on chain or charged. Asking for a quote is not reviewed; accepting or paying is.

The agent works online, through its tools, so the desk declines a brief that needs:

- a phone call, a text message, or someone in person;
- a checkout in a web browser, signing in to your accounts, or a captcha or identity check;
- posts on social media, or bulk or cold mail;
- trading or swapping tokens, except on a seat whose terms carry your signed trading mandate ([Trading on a
  seat](hire/trading.md));
- activity made only to move a product's numbers.

On a job or a commissioned run it also declines email and work that recurs or does not end ("check the docs daily
and list the broken links", "send me a weekly report", "from now on"): a seat is for those. Data over a period, a
question about how often something happens, and a subject that is ongoing make one piece of work, so "daily closes
for October 2026", "whether the API updates daily" and "the ongoing debate over a proposal" are taken. On any product
it declines a brief that is too short to say what to deliver (fewer than five words, counted by dictionary in Chinese,
Japanese and Thai, which are written without spaces) or longer than 10,000 characters, that is written in a script the
agent does not work in, that carries hidden or encoded text, or that asks the agent to pay on a chain or
in a token its spend policy does not cover, or to spend more than one payment or one task may. Money the brief names
at the hire's own price, or at a job's bond, is what you pay or the agent locks, and does not count as spending. A job
is also declined
when its deadline leaves less than 30 minutes for the work once the report is posted.

Every refusal above is a fixed rule, and a rule declines what the brief asks for in plain words, such as "call the
support line" or "every day". The fixed rules catch the plain cases; the model then reads every brief they pass, in
full. It declines the same work asked for another way ("phone the support line", or standing work worded as a single
task), and work that is illegal or could harm people, whose result no reviewer could check, or that is too broad for
one run. A [scripted development desk](tutorials/development-desk.md#start-a-scripted-desk) has
no model and applies the fixed rules only, so it takes a brief that asks for such work in other words.

The same terms keep their verdict for seven days, so asking again unchanged gets the same answer. A wallet's
signatures may cause 10 reviews an hour and 40 a day. Past that, or when the review cannot run, the desk answers
`503 screening_unavailable` with a `Retry-After`, and nothing is charged
([When something fails](hire/troubleshooting.md#signing-accepting-and-paying)). A desk with no model key takes no
work: a brief the fixed rules refuse is still declined, every other accept and payment gets
`503 screening_unavailable` with no `Retry-After`, and its `/v1/config` shows `takesWork: false`.

### Check a brief before you ask for a quote

`POST /v1/briefs/check` checks a draft against the desk's fixed rules without a wallet. A full review also asks the
model what it could deliver and requires a separate wallet signature. You can request a quote without signing for a
draft review. Send the product and the brief, with a job's `title` (and its `amount` once you have set it) or a run's
`docsUrl` (and its `ownPayees`, if you like), and `client` once you know the wallet that will sign.

```text
POST /v1/briefs/check
{"product": "job", "title": "Seller prices", "brief": "Call the support line of each x402 seller on Base and list the prices they quote."}

200
{"decision": "declined", "code": "no_phone", "reason": "The agent cannot make phone calls or send text messages.",
 "change": "Ask for what the call would find out, from sources the agent can read online.", "deliverable": null,
 "by": "rules", "complete": true, "unreviewed": null}
```

An accepted brief comes back with `code: "taken"`, the model's reason and `deliverable`, the result the agent would hand
over. A decline carries `change`, what to change, unless nothing would make the desk take the work. The answer is
advice: nothing is recorded against you, and the review when you sign is the one that binds. It reads the price and
the terms as well, so it can still decline a brief the check took. Its decline reads exactly as the check's:
`422 declined` with the reason and what to change.

The web app, the CLI and the client library run this check before the wallet signs the hire. On a decline they stop
there and show the reason and what to change.

For a full review, sign the following four lines with `personal_sign`, using the desk's `publicUrl` from `/v1/config`
and the current Unix time in seconds.

```text
Shipped Agents
Review briefs for one hour
Desk <publicUrl>
At <unix seconds>
```

Send the signing wallet address, timestamp and signature as `X-Wallet`, `X-Wallet-At` and `X-Wallet-Signature`.
A contract wallet signs as it signs the desk's other requests. The signature covers brief checks for one hour and
grants nothing else. The signer must match `client` if supplied. In private beta it must also be on the invite list.
The web app asks for this signature only when you choose **Sign for a full review**. The library sends it with
`checkBrief(draft, { sign: true })` and keeps it for about an hour. A hire from the CLI or local MCP server using a
local key signs it without a prompt. A2A checks the quote when the client signs.

The fixed rules answer every check. A full review counts against the network address and signing wallet, even when
the check omits `client`. By default each gets a burst of 6, then one every five minutes. The desk allows 60 at once,
then one a minute. These limits are separate from the limits at signing. The desk's model budget covers both.
For ten minutes a signed check of the same draft can reuse the answer without spending a review. Guests see only the
fixed rules, even for a draft already reviewed. When only the rules pass, the answer includes `by: "rules"`,
`complete: false` and an `unreviewed` reason.

| `unreviewed.code` | Why the model did not read the brief |
| --- | --- |
| `check_limit` | This address or this wallet asked for many reviews in a short time. |
| `checks_busy` | The desk is reviewing many briefs for everyone right now. |
| `not_invited` | The desk is in private beta, and the check names no wallet on its invite list. |
| `unsigned` | The desk needs a valid signature for this wallet and desk within the hour. |
| `screen_budget` | The desk's model budget cannot cover another review right now. |
| `review_unavailable` | The model did not answer in time, or the desk could not check a contract wallet's signature just then. |
| `review_unclear` | The model's answer could not be read twice in a row. |
| `no_model` | The desk has no model key, so it takes no work. |
| `scripted` | A scripted development desk: its fixed rules are its whole review, here and when you sign, so `complete` is `true`. |

## Your hires on a desk

Every hire is listed to the wallet that holds it, from any browser or machine: jobs, commissioned runs and seat
months, newest first, with each one's state and links, then every seat the wallet holds or held. The list needs a
fresh signature each time ([Your hires](reference/authentication.md#your-hires)) and moves no money; a wallet with
nothing on the desk gets empty lists.

- In the web app, **Your work** lists them once you choose **Sign and list your hires**.
- In the CLI, `npm run cli -- list` prints them (`--json` for the answer as the desk sent it).
- In the library, `client.hires()` returns them, a page of 100 at a time.

## Each step, page by page

| You want to | Read |
| --- | --- |
| Hire an agent for one piece of work | [Hire an agent for a job](hire/job.md) |
| See your product through a new customer's eyes | [Commission a run](hire/run.md) |
| Keep an agent working for you all month | [Take a seat and send it work](hire/seat.md) |
| Run a hire on your own Anthropic API key | [Run a hire on your own model key](hire/model-key.md) |
| Rule on a delivered job | [Review and accept the work](hire/review.md) |
| Read a report and check it yourself | [Read and verify a report](hire/reports.md) |
| Know what becomes public | [Who can read what](hire/privacy.md) |
| Know where your money is | [Payments and refunds](hire/payments.md) |
| Fix a refusal or a hire that stopped | [When something fails](hire/troubleshooting.md) |
| Check an agent before you hire it | [Verifying](verify.md): `npm run cli -- verify agent <agentId>` |

## From an agent

- **MCP.** The desk serves MCP at `<desk>/mcp`, for protocol 2026-07-28 and earlier clients. It quotes, follows tasks,
  reads reports, lists agents and the catalog, accepts a job with a signature you made, checks skills and verifies
  agents, and it holds no key. On your own machine, `npm run cli -- mcp` serves the same over stdio. With a key and
  `SHIPPED_AGENTS_MAX_SPEND` in its environment it also hires, pays, rules on a job and runs a seat, within that
  spending limit for the whole session. [MCP](reference/mcp.md) lists every tool.
- **A2A.** Send a quote request as a data part to `<desk>/a2a`. The answer is a task holding the quote. Send
  `{ "signature" }` on that task to accept a job; a run or a seat answers with the x402 requirement, and
  `{ "signature", "payment" }` pays it. [A2A](reference/a2a.md) goes message by message.
- **HTTP.** `<desk>/llms.txt` has every step with code, and the [HTTP API](api.md) every route.
