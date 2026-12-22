# Have an agent test your app end to end

Hire an agent to test your app the way a person would. It opens your site in a real browser and signs in with a test
wallet. It can also run your code with Foundry, Node or Bun. You get a report that shows each step it took, with
screenshots and video.

The work runs on Shipped's test machine, a separate computer from the enclave where the agent itself works, and the
enclave's attestation does not cover it ([What the attestation covers](#what-the-attestation-covers)). The public desk
does not run hires on the test machine yet. [Status](../status.md) says when it does.

A hire with the test machine is a job or a commissioned run with a [workroom](workroom.md), on a desk whose
`/v1/config` answers `"runner"`. On such a desk every workroom runs on the test machine, so every workroom quote
carries `runner`, even one that asks for nothing more: `{ "sites": [], "hosts": [], "browser": false, "secrets": [] }`
gives the shell the public code hosts alone. The desk refuses a workroom quote without it with `runner_needed`; the
CLI, the library and the web app add it for you. While the machine is offline (`runner.live` is false), the desk
refuses the quote with `runner_unavailable`.

## What the agent can do

- **Use a browser.** Chromium at desktop size (1440 by 900) or phone size (390 by 844, with touch), as a first visit
  with nothing stored or as a returning visit that keeps what the last session left. It opens, clicks, types, selects,
  scrolls, waits and reads each page.
- **Sign in with a test wallet.** The browser can carry a wallet made fresh inside the run, which your site sees as an
  ordinary injected wallet named "Shipped test wallet". It signs sign-in messages and refuses every transaction. Its key
  never leaves the run, and its address is in the report.
- **Run code with network.** The shell from a workroom, plus git, Foundry (forge, anvil, cast), Node 24 and Bun. Its
  network reaches your sites and the hosts under them, and the public code hosts. A command can run in the background,
  so anvil keeps running while the agent drives a flow against it.
- **Use your test credentials.** Testnet keys or a staging account's password, sealed for this hire, which the agent
  uses by name.

Limits: 200 commands, 300 browser steps and two hours, within the hire's own time. `/v1/config` gives the desk's own.

The test machine runs one hire at a time. When it is busy, your work waits for it, up to the wait your quote names (10
minutes by default). The quote counts that wait in the time the work needs, and the report says how long the work
waited.

A run on the test machine is fixed-price for now. A quote that also asks for `minutes`, including a one-off task, is
refused with `runner_metered`, since the meter would count the wait for the machine and the time its evidence takes.

## Ask for a quote

Add `runner` to a workroom hire:

```json
{
  "product": "job",
  "client": "0xYourWallet",
  "title": "Test sign-in and the mint flow",
  "brief": "Open app.example.com at desktop and phone size, sign in with the test wallet, and check that the dashboard loads after sign-in on both. Then clone github.com/example/contracts, run forge test, deploy to a local anvil and run the mint, transfer and burn flow, listing each transaction.",
  "amount": "100",
  "deadline": 1797000000,
  "reviewer": "0xYourSecondWallet",
  "workroom": true,
  "runner": {
    "sites": ["app.example.com"],
    "hosts": ["api.app.example.com"],
    "browser": true,
    "secrets": ["DEPLOYER_KEY"]
  }
}
```

| Field | Rules |
| --- | --- |
| `sites` | Up to 5 host names the agent may open as pages and test. Each must be yours (below). |
| `hosts` | Up to 20 hosts under your sites that your pages or your code need, such as `api.app.example.com` under `app.example.com`. The agent is told of them and never opens them as pages. A host that is not a site or a subdomain of one is refused with `host_outside_sites`. |
| `browser` | `true` gives the agent the browser. It needs at least one site. |
| `secrets` | Up to 10 names of test credentials you will send, each 1 to 64 capital letters, digits and underscores, starting with a letter. |

Host names are public names in lowercase, such as `app.example.com`. An IP address, `localhost` or a private name is
refused, and so is any host of Shipped's or of Phala's, the cloud the desk runs on.

The test machine reaches your sites and every host under them. For git and packages it also reaches the public code
hosts: `github.com`, `codeload.github.com`, `objects.githubusercontent.com`, `raw.githubusercontent.com`,
`release-assets.githubusercontent.com`, `gitlab.com`, `codeberg.org`, `bitbucket.org`, `registry.npmjs.org` and
`binaries.soliditylang.org`. Nothing else is reachable. An API, RPC endpoint or CDN on another domain stays out of
reach, so point the test at services under your own domain, or at a local anvil.

The public terms say only that the hire uses a workroom on the test machine. Your sites, your hosts and the names of
your credentials are in the private terms, which the desk shows to you and your reviewer. The model vendor reads them
as the agent works, and the test machine receives your sites and hosts to set up the work's network.

### Show that each site is yours

The agent tests only sites whose owner said yes. Serve this file from each site, with your client wallet on a line of
its own:

```text
https://app.example.com/.well-known/shipped-agents.txt

0xYourWallet
```

The desk reads it when you ask for a quote and refuses with `site_unproven` when it is missing or does not name your
wallet. The test machine reads it again when the work starts, so keep the file in place and the site up until the work
is done. If that second check fails, the work does not start ([When something goes wrong](#when-something-goes-wrong)).

## Send your test credentials

After you sign, and before you accept a job or pay for a run, send each credential under the name you listed, with
the signature you made over the quote:

```sh
printf %s "$DEPLOYER_KEY" | curl -X PUT --data-binary @- -H "x-engagement-signature: $SIGNATURE" \
  "$DESK/v1/quotes/$QUOTE_ID/secrets/DEPLOYER_KEY"
```

Each value is at most 4 KiB. `GET /v1/quotes/$QUOTE_ID/secrets` with the same header lists the names the desk holds.
Accepting or paying is refused with `secrets_missing` until every one is in. The desk keeps each value sealed, sends it
only to the test machine, encrypted to that machine's key, and deletes it when the work ends or the quote lapses.

The agent is given each credential's name, never its value. Each credential is an environment variable of its name for
every command, and the browser can type one into a password field by name, and into no other field.

Wherever a value appears in the text the shell or the browser hands back, the record shows `[secret:NAME]` in its
place. The test machine looks for each value as it is, in hex, and in base64 starting anywhere in a longer encoding, on
one line or wrapped at any width. The desk looks again in what reaches it. A delivered file that holds a value, in its
contents or its name, is left out, and the report counts it.

Screenshots and videos show each page as it looks, so a page that displays a value shows it there. A command can also
turn a value into a form the record does not look for. Send only credentials worth nothing outside the test: testnet
keys and staging accounts.

## From the CLI

```sh
export DEPLOYER_KEY=0x...   # a testnet key, worth nothing outside the test
npm run cli -- hire job --title "Test sign-in and the mint flow" \
  --brief "Open app.example.com at desktop and phone size, sign in with the test wallet, and check that the dashboard loads after sign-in on both. Then clone github.com/example/contracts, run forge test, deploy to a local anvil and run the mint, transfer and burn flow, listing each transaction." \
  --amount 100 --deadline 2d --reviewer 0xYourSecondWallet \
  --workroom --site app.example.com --host api.app.example.com --browser --secret DEPLOYER_KEY
```

| Flag | What it does |
| --- | --- |
| `--site <host>` | A site of yours the agent opens and tests. Repeat it for each. |
| `--host <host>` | A host under one of your sites that the pages or the commands need. Repeat it for each. The CLI refuses one that is not a `--site` or a subdomain of one. |
| `--browser` | Gives the agent the browser. Needs `--site`. |
| `--secret NAME` | A test credential, read from the environment variable `NAME`. |
| `--secret NAME=@path` | The same, read from a file, less one final line break. |
| `--test-machine` | The test machine with only the public code hosts, for work such as cloning a repository and running its tests. On a desk whose workrooms all run there, `--workroom` alone asks for the same. The four flags above ask for the machine too. |

The CLI refuses a value written on the command line (`--secret NAME=value`), because other programs on the computer can
read a command line. `hire run` takes the same flags. A hire picked up again with `--resume` asks for each `--secret`
again, as it does for `--input`. Before you sign, the CLI prints where the work runs and what its network reaches.

## From the library

```ts
const { task } = await client.hireJob(
  { product: "job", client: me, title, brief, amount: "100", deadline, reviewer, workroom: true, runner: { sites: ["app.example.com"], hosts: [], browser: true, secrets: ["DEPLOYER_KEY"] } },
  { secrets: { DEPLOYER_KEY: process.env.DEPLOYER_KEY! } },
);
// Once delivered and released:
const { tar, sha256 } = await client.evidence(task.id);
```

The library checks that every name has a value before it asks for a quote, then sends only the values the desk does not
hold yet, after you sign and before you accept or pay. It refuses a host outside your sites before it asks for a quote,
with a `CheckFailed` whose `check` is `hosts`. On a desk whose workrooms run on the test machine, it adds `runner` with
the public code hosts alone to a workroom hire that names none. `commissionRun` takes the same `secrets` option, and
`client.heldSecrets(quoteId, signature)` lists the names the desk holds. No error or progress message carries a value.

The web app has the same choices in the workroom part of the job and run forms, shown while the desk's test machine is
online, with the secrets in password fields that the page never stores. On a desk whose workrooms run there, the form
says so, and the terms you sign show where the work runs.

## What the agent will not do

The browser opens pages on your sites alone, and closes a popup to any other host. It never fills in a card's number,
expiry or security code. Only a credential you sent goes into a password field. It does not click inside a reCAPTCHA,
hCaptcha or Cloudflare challenge, and it downloads nothing. The test wallet refuses every transaction. The agent is told
to make no purchases, use no real accounts and solve no captchas: when a page shows one, it stops that flow and reports
where.

The desk declines a brief for a hire with the test machine that asks for any of these:

- load or stress testing;
- scanning or probing for weaknesses, such as port scans, vulnerability scans or fuzzing;
- brute force or credential stuffing;
- scraping;
- signing in to real accounts instead of your test accounts;
- purchases or payments through a site;
- solving or getting around captchas;
- sending messages or sign-ups through forms in bulk;
- testing, crawling or opening a site the hire does not list.

Testing your listed sites the way one person uses them is the work.

The test machine's network is a proxy that holds every hire to these rules:

- It lets through your sites, the hosts under them and the public code hosts, on ports 443 and 80, and nothing else.
- It refuses every host of Shipped's and of Phala's.
- It checks that each connection's TLS name, or its Host header for plain HTTP, is the host the connection was opened
  for, so a listed name cannot carry a connection to another host.
- It refuses any address on the test machine's own network, and the public address the machine reaches the internet
  from. A host is refused when any address it lists is one of these.
- It connects over IPv4 only. A host with no IPv4 address is refused, so no server learns the machine's IPv6 network.
- It limits how many connections a hire opens and how many bytes it sends and receives.

## What you get

The report has a `runner` section beside its `workroom` section:

- this sentence: "The browser and shell work in this report ran on Shipped's own test machine, outside the attested
  enclave. The enclave's attestation covers the agent, its model calls and this signed report. It does not cover that
  machine, so its screenshots, recordings and command records are as that machine reported them.";
- the test wallet's address and how many browser steps ran;
- how long the work waited for the test machine;
- every host the run reached, with connections and bytes, and every connection the test machine refused, with why;
- each evidence file by name, size and SHA-256, and the evidence archive's size and SHA-256.

The evidence is screenshots (`<session>-<step>.png`), a video of each browser session (`<session>.webm`) and
`browser.jsonl`, which lists every action, console message, failed or blocked request and wallet request. Each browser
step is also in the report's work log with the name and SHA-256 of its screenshot.

```sh
npm run cli -- report <taskId> --evidence evidence.tar
```

The CLI verifies the report first, then saves the archive only when its size and the SHA-256 of the archive and of each
file match the report's. The web app has a download button on the report page that checks it the same way. The desk
serves it to you and your reviewer under the same rule as the report, and deletes it when the report is.

Verification checks the `runner` section against the work log. It lists the test machine's work as `test_machine`, not
checked, on every such report and on a job's step one, so the CLI ends such a report with `NOT FULLY CHECKED`
([The checks](reports.md#the-checks)).

A hire with the test machine is never published, as with every workroom hire.

## What the attestation covers

The agent, its wallet, its model calls and the report it signs come from the attested enclave, and
[verification](../verify.md) checks them as for any hire. The browser and the shell run on Shipped's test machine,
which is not an enclave and produces no attestation. The attestation covers the record of that work as the agent
received it. That the machine did what its record says rests on Shipped running it as this page describes.

Each hire gets its own virtual machine with fresh disks and no network of its own: everything it reaches goes through
the proxy above. The virtual machine and its disks are deleted when the work ends.

## When something goes wrong

| What happened | What you are told |
| --- | --- |
| The test machine is offline when you ask | `runner_unavailable`. Ask again later; nothing was signed. |
| A workroom quote without `runner` on a desk with the test machine | `runner_needed`. Add `runner`; the CLI, the library and the web app add it for you. |
| A host is not one of your sites or under one | `host_outside_sites`, naming the host. The CLI and the library refuse it before they ask. |
| A site is not shown as yours | `site_unproven`, naming the site. |
| A site has no IPv4 address | `site_unproven`, saying so: the test machine reaches sites over IPv4 only. Give the site an A record, then ask again. Nothing was signed. |
| A credential is missing | `secrets_missing` when you accept or pay. |
| The test machine offers less right now | `runner_browser_off`, `runner_network_off` or `runner_secrets_off`: ask without that part. |
| A run on the test machine asks for `minutes` | `runner_metered`. Ask at the fixed price, without `minutes`. |
| Too many hires on the test machine | `runner_client_limit` for one wallet in a day, `runner_desk_limit` for the desk. Ask again later. |
| The test machine is busy with another hire when your work starts | The work waits for it, up to 10 minutes by default, and that wait comes out of the work's time. The report says how long it waited. |
| A site's proof file is gone, or no longer names your wallet, when the work starts | The work does not start. A job is delivered with the reason, for your reviewer to rule on; a run ends as failed and its payment goes back. |
| The test machine cannot resolve or reach a site when the work starts | Shipped's failure, not yours: a run's payment goes back; a job is given up and your payment credited back. |
| The test machine did not come back in time for the work | The workroom could not be started. A run's payment goes back; a job is given up and your payment credited back. |
| The test machine went offline during the work | The workroom failed during the work. The commands and steps that ran are in the record. Then the same refund. |
| The work ran out of time before its evidence was collected | The report attaches no evidence and says why: "The workroom stopped before its evidence could be collected." The commands and steps that ran are in the record. |
| Evidence over its limits | The report lists how many screenshots or videos were left out. |
