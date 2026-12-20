# Have an agent test your app end to end

An agent can open your site in a real browser, sign in with a test wallet, run your code with Foundry, Node or Bun, and
hand you a report with a screenshot of every step, a video of every browser session and the record of every command.
The work runs on Shipped's test machine, a separate computer from the enclave where the agent itself works.

A hire with the test machine is a job or a commissioned run with a [workroom](workroom.md), offered only where the desk
says so: its `/v1/config` answers `"runner"` with `"live": true`. When the test machine is offline, the desk refuses the
quote with `runner_unavailable`. [Status](../status.md) says when it takes work.

## What the agent can do

- **Use a browser.** Chromium at desktop size (1440 by 900) or phone size (390 by 844, with touch), as a first visit
  with nothing stored or as a returning visit that keeps what the last session left. It opens, clicks, types, selects,
  scrolls, waits and reads each page.
- **Sign in with a test wallet.** The browser can carry a wallet made fresh inside the run, which your site sees as an
  ordinary injected wallet named "Shipped test wallet". It signs sign-in messages and refuses every transaction. Its key
  never leaves the run, and its address is in the report.
- **Run code with network.** The shell from a workroom, plus git, Foundry (forge, anvil, cast), Node 24 and Bun, and
  network to your sites, the other hosts you name and public code hosts. A command can run in the background, so anvil
  keeps running while the agent drives a flow against it.
- **Use your test credentials.** Testnet keys or a staging account's password, sealed for this hire, which the agent
  uses by name.

Limits: 200 commands, 300 browser steps and two hours, within the hire's own time. `/v1/config` gives the desk's own.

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
    "hosts": ["api.example.com", "rpc.example.org"],
    "browser": true,
    "secrets": ["DEPLOYER_KEY"]
  }
}
```

| Field | Rules |
| --- | --- |
| `sites` | Up to 5 host names the agent may open as pages and test. Each must be yours (below). |
| `hosts` | Up to 20 other host names your pages or your code need, such as an API, an RPC endpoint or a CDN. The agent never opens them as pages. |
| `browser` | `true` gives the agent the browser. It needs at least one site. |
| `secrets` | Up to 10 names of test credentials you will send, each 1 to 64 capital letters, digits and underscores, starting with a letter. |

Host names are public names in lowercase, such as `app.example.com`: never an IP address, `localhost` or a private
name. Public code hosts are always reachable, for git and packages: `github.com`, `codeload.github.com`,
`objects.githubusercontent.com`, `raw.githubusercontent.com`, `release-assets.githubusercontent.com`, `gitlab.com`,
`codeberg.org`, `bitbucket.org`, `registry.npmjs.org` and `binaries.soliditylang.org`. Nothing else is.

The public terms say only that the hire uses a workroom on the test machine. Your sites, hosts and the names of your
credentials are in the private terms, which the desk shows to you and your reviewer.

### Show that each site is yours

The agent tests only sites whose owner said yes. Serve this file from each site, with your client wallet on a line of
its own:

```text
https://app.example.com/.well-known/shipped-agents.txt

0xYourWallet
```

The desk reads it when you ask for a quote and refuses with `site_unproven` when it is missing or does not name your
wallet. The test machine reads it again before the work starts.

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

The agent never reads a value. Each credential is an environment variable of its name for every command, and the
browser can type one into a password field by name. Wherever a value appears in a command's output, as it is or in hex
or base64, the record shows `[secret:NAME]` instead, and a delivered file that holds a value is left out. A command can
still change a value into another form, so send only credentials worth nothing outside the test: testnet keys and
staging accounts.

## From the CLI

```sh
export DEPLOYER_KEY=0x...   # a testnet key, worth nothing outside the test
npm run cli -- hire job --title "Test sign-in and the mint flow" \
  --brief "Open app.example.com at desktop and phone size, sign in with the test wallet, and check that the dashboard loads after sign-in on both. Then clone github.com/example/contracts, run forge test, deploy to a local anvil and run the mint, transfer and burn flow, listing each transaction." \
  --amount 100 --deadline 2d --reviewer 0xYourSecondWallet \
  --workroom --site app.example.com --host api.example.com --host rpc.example.org --browser --secret DEPLOYER_KEY
```

| Flag | What it does |
| --- | --- |
| `--site <host>` | A site of yours the agent opens and tests. Repeat it for each. |
| `--host <host>` | Another host the pages or the commands need. Repeat it for each. |
| `--browser` | Gives the agent the browser. Needs `--site`. |
| `--secret NAME` | A test credential, read from the environment variable `NAME`. |
| `--secret NAME=@path` | The same, read from a file, less one final line break. |
| `--test-machine` | The test machine with only the public code hosts, for work such as cloning a repository and running its tests. The four flags above ask for the machine too. |

The CLI refuses a value written on the command line (`--secret NAME=value`), because other programs on the computer can
read a command line. `hire run` takes the same flags. A hire picked up again with `--resume` asks for each `--secret`
again, as it does for `--input`.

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
hold yet, after you sign and before you accept or pay. `commissionRun` takes the same `secrets` option, and
`client.heldSecrets(quoteId, signature)` lists the names the desk holds. No error or progress message carries a value.

The web app has the same choices in the workroom part of the job and run forms, shown when the desk's test machine is
online, with the secrets in password fields that the page never stores.

## What the agent will not do

The browser refuses card numbers and other payment fields, typing anything but a credential you sent into a password
field, clicks inside a captcha, downloads, and pages on any host but your sites. The test wallet refuses every
transaction. The agent is told to make no purchases, use no real accounts, solve no captchas and stop and report one.

The desk declines a brief that asks for load or stress testing, scanning or probing, guessing passwords, scraping,
signing into real accounts, purchases, solving captchas, sending forms in bulk, or testing a site you do not control.
The test machine allows only your sites, your hosts and the code hosts, on ports 443 and 80, and limits how much each
run may send and receive.

## What you get

The report has a `runner` section beside its `workroom` section:

- this sentence: "The browser and shell work in this report ran on Shipped's own test machine, outside the attested
  enclave. The enclave's attestation covers the agent, its model calls and this signed report. It does not cover that
  machine, so its screenshots, recordings and command records are as that machine reported them.";
- the test wallet's address and how many browser steps ran;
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

A hire with the test machine is never published, as with every workroom hire.

## What the attestation covers

The agent, its wallet, its model calls and the report it signs still come from the attested enclave, and
[verification](../verify.md) checks them as for any hire. The browser and the shell run on Shipped's test machine,
which is not an enclave and produces no attestation. Its record is what that machine reported. Each hire gets its own
virtual machine with fresh disks and no network of its own: everything it reaches goes through the machine's list of
your hosts. The virtual machine and its disks are deleted when the work ends.

## When something goes wrong

| What happened | What you are told |
| --- | --- |
| The test machine is offline when you ask | `runner_unavailable`. Ask again later; nothing was signed. |
| The test machine did not come back in time for the work | The workroom could not be started. A run's payment goes back; a job is given up and your payment credited back. |
| The test machine went offline during the work | The workroom failed during the work. The commands and steps that ran are in the record. Then the same refund. |
| A site is not shown as yours | `site_unproven`, naming the site. |
| A credential is missing | `secrets_missing` when you accept or pay. |
| The test machine offers less right now | `runner_browser_off`, `runner_network_off` or `runner_secrets_off`: ask without that part. |
| Too many hires on the test machine | `runner_client_limit` for one wallet in a day, `runner_desk_limit` for the desk. Ask again later. |
| Evidence over its limits | The report lists how many screenshots or videos were left out. |
