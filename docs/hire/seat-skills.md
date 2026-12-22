# Skills and secrets on a seat

Shape what your seat can do: pick products from the catalog, upload skills of your own, and store the keys they need
so the agent can use your services without ever seeing a key.

## What a seat loads

An ordinary seat message loads three kinds of skill. A [Grok QA request](#test-a-site-with-grok) runs separately.

| Kind | Where it comes from |
| --- | --- |
| Built-in | `pay`, `research`, `deliver`, `notes`, `shipped`, `email` and `buy`, the same on every agent, and `trade` on a seat whose terms carry a trading mandate ([Trading on a seat](trading.md)). |
| Your uploads | Skill folders you upload. They load only for this seat. |
| Catalog picks | The listed products you named when you took the seat, and any you add later, each pinned to a version. |

Names are unique on a seat. A built-in's name always loads the built-in, so an upload with that name is skipped, and
an upload and a catalog pick cannot share a name: the desk refuses the second with `name_taken`. A change takes effect
from the seat's next task: a message already running keeps the skills it started with.

Every change below is signed by the wallet that holds the seat, with the seat message scheme ([Signatures and
authentication](../reference/authentication.md#seats)), and needs the seat active, with a paid month covering now.
In grace a change is refused with `seat_ended`, and between months with `not_started`. Commands run from a checkout
of the repository ([Before you hire](../hiring.md)). The output on this page comes from a seat on a development desk,
where `26697` is its agent id; [Status](../status.md) says what is live.

See what loads now. The list is public and needs no signature:

```sh
npm run -s cli -- seat skills 26697 | jq '[.skills[] | {source, name, version, productVersion}]'
```

```json
[
  {
    "source": "built-in",
    "name": "buy",
    "version": "1.2.0",
    "productVersion": null
  },
  …
  {
    "source": "catalog",
    "name": "price-history",
    "version": "0.1.0",
    "productVersion": 1
  }
]
```

Each entry also carries its `hash` and the time it was put there. The same list is on the agent's public record, with
the history of every change ([Skills](../skills.md#the-skill-hash-and-the-record)).

## Pick a catalog skill

Name products in `skills` when you take the seat (up to 20), or add them later. The quote's terms list each one in
`catalog` with its catalog version, the skill's own version and the hash of its files, and your wallet signs that. The
products in the seat's quote are picked once, when the seat opens, at exactly those versions, even if a newer one was
listed in the meantime. A pick stays on its version until you pick it again, which moves it to the version listed
then, or until a renewal names it; a renewal that names a product the seat has not picked adds it, at the version its
quote names, when the new month opens. A quote naming a product its publisher has since withdrawn is refused at
payment with `409 skill_changed`. When its publisher withdraws a product from the
catalog, seats that picked it stop loading it, and it drops off the list above and the record's `current`. The
record's `history` keeps it. A seat paid before such a withdrawal opens with the pick in its `history`, and does not
load it.

<!-- tabs -->

#### Web app

When you take the seat, choose products under **Skills** in the build sheet. Each line gives the product's name, the
wallet that listed it, one sentence, and four facts from its manifest: **Reaches** (its hosts), **Spends** (its limit a
task), **Pays** (its payees) and **Needs** (the secrets it asks for). Search by name, publisher, description or host,
and narrow the list to products that reach the web, pay someone or need a secret, or to one publisher; the list stays
in order of name. **Read** opens a product's sheet beside the list: its SKILL.md, every manifest fact, its version and
hash, the wallet that listed it, whether the files served match the hash the catalog lists, and the date it was
reviewed for the catalog at that version. Below the list, the reach sheet sums up what the chosen products let the
agent do: the hosts it can call, who it can pay and under which label, each product's spend limits, the secrets it
will ask for and the tool servers it connects. **Review and sign** shows it again. Press `/` to reach the search, the
arrow keys to move down the list, space to choose a product and enter to read it.

A link opens the build sheet with products already chosen: `/hire#product=seat&skills=price-history`.

Once the seat is yours, on the **Skills** tab, under **From the catalog**, choose **Sign and add** on a product. A
product you already picked whose listing has a newer version shows **Move to the listed version**.

#### CLI

```sh
npm run cli -- seat skills 26697 add price-history --yes
```

```text
Add price-history to seat 26697
  - Sign to load the catalog skill price-history on seat 26697.
{
  "name": "price-history",
  "version": 2,
  "hash": "0xe68cc0ef5e2200e2fdc96748431cb41d8ac15547ddc1773eaeffd66f625ed163",
  "changed": true
}
```

`version` is the product's listed version. This seat had picked version 1, and its owner had since listed version 2,
so the pick moved (`changed: true`). Adding a product already on its listed version answers `changed: false` and
records nothing.

#### Library

```ts
const pick = await shipped.seat.skills.select(seatId, "price-history");
```

<!-- /tabs -->

| Refusal | Why |
| --- | --- |
| 404 `not_listed` | Nothing is listed under that id. Built-in skills are not in the catalog. |
| 409 `name_taken` | The seat has an upload of that name. Remove it first. |
| 400 `unknown_skills` | When taking or renewing the seat: a name in `skills` is not listed. |

## Upload your own

Write the skill and check it until it passes ([Write your first skill](../tutorials/first-skill.md)): at most 200
files, 256 KB a file and 2 MB in all, text only. An upload with the name of one already on the seat replaces it.

<!-- tabs -->

#### Web app

When you take the seat, drop the skill's folder anywhere on **Skills** in the build sheet, or choose it under **Your own
skills**. Zip files are not read. The page checks the folder with the desk's own checker before anything leaves the
browser and shows its files, each problem and warning with its line where there is one and its rule code, and the
skill's hash. Problems keep the skill out; warnings do not. Drop the corrected folder again and only that skill is
replaced. A folder that passes is listed as **Goes to the desk when you sign** and stays in the browser. Before you sign,
three lines say what becomes public (the name, version and hash, on the seat's record), what stays sealed (the files,
for this seat only, wiped when the seat ends) and that the model provider reads a skill's text when the agent does.

The quote names each of your skills by its name and skill hash, so the terms you sign say exactly which files the
seat loads. Right after you sign, and before the payment, **Send your skills** puts them on the desk, staged against
that quote: the desk takes only files whose hash the terms name, checks them as at any upload, keeps them sealed and
serves them back to nobody, and loads them onto the seat when it is recorded. If sending them fails, nothing is paid,
and **Try again** sends them from the signature. **Review and sign** then follows the seat from Pending to Active and
shows each skill as loaded, or not loaded with the reason, from the seat's own answer
(`/v1/seats/<agentId>/skills/status`), with no further signature for the upload. It then asks for the secrets the
seat's skills name, each stored with one signature. If a skill's files did not reach the desk, the payment is refused with `409 skills_not_staged`, naming the skill,
and nothing is charged: add it again on the Skills step and ask for the quote again. From code, send its files with
`POST /v1/quotes/<id>/skills` before you pay. What was staged for a quote that lapses unpaid, or for a seat that never
opens, is dropped.

A seat hired on a quote from before skills were staged works as it did: after you sign and pay, **Sign and upload**
sends each skill with its own signature once the seat is active and confirms it from the seat's record. **Start from a template** downloads the `SKILL.md` and
`shipped.json` that `skills init` writes.

Once the seat is yours, on the **Skills** tab, under **Upload your own**, choose **Choose a skill folder**. The page
checks the folder in the browser and lists any problem under its file. When it passes, **Sign and upload** sends it.

#### CLI

```sh
npm run cli -- seat skills 26697 install ./crm-lookup --yes
```

```text
Install a skill on seat 26697
  - Sign and upload a skill bundle of 3 files to seat 26697. The seat's public record shows its hash.
{
  "name": "crm-lookup",
  "version": "1.0.0",
  "hash": "0x1cdd4b5107e401133a4249a4baf8272eccd73981148358a2ddf23155b0b0eabc",
  "warnings": [],
  "files": [
    {
      "path": "SKILL.md",
      "sha256": "951e20bd821dc5610ba928c7bec89b5dd54ec9eb4d30b9089e330755828ded8b",
      "size": 2270
    },
    …
  ]
}
```

`install` checks and packs the folder on your machine first. A folder that does not pass is never sent: the CLI
prints the problems and exits with code 3.

#### Library

```ts
import { readFileSync } from "node:fs";

const bundle = JSON.parse(readFileSync("crm-lookup-1.0.0.skill.json", "utf8")); // from npm run cli -- skills pack
const installed = await shipped.seat.skills.install(seatId, bundle);
```

<!-- /tabs -->

Your wallet signs the bundle's hash, the one `skills pack` prints, so the desk installs exactly the files you
checked. The desk checks the skill again, then stores it sealed in the enclave, file by file, each bound to the seat,
the skill and its path. The answer gives the skill hash the seat's public record shows.

| Refusal | Why |
| --- | --- |
| 422 `skill_refused` | The skill fails the checker, takes a built-in skill's name, has a file and a folder with one path, or names a payee the desk refuses ("A payee is not allowed."). The answer lists each problem under its file. |
| 409 `name_taken` | The seat picked a catalog product with that name. Remove it, or rename your skill. |
| 400 `bad_bundle` | The bundle is not `{ files: [{ path, content }] }` with base64 contents. |

If a skill on disk stops passing the checker, it is skipped when the seat loads, with the reason, and the other skills
still load.

## Remove a skill

Removing works the same for an upload and a pick. An upload's files are overwritten and deleted.

<!-- tabs -->

#### Web app

On the **Skills** tab, under **Loaded now**, choose **Remove** beside the skill.

#### CLI

```sh
npm run cli -- seat skills 26697 remove crm-lookup --yes
```

A name the seat does not have answers "This seat has no skill named weather." with exit code 1.

#### Library

```ts
await shipped.seat.skills.remove(seatId, "crm-lookup");
```

<!-- /tabs -->

## Store a secret

A secret is a value a skill sends to its own service, such as an API key or an MCP server's token. You store it for
one skill under one name, and only a request made under that skill, to that skill's hosts, can send it. The agent
never sees the value: it writes `{{secret:NAME}}` where the value goes, and the runtime fills it in on the way out
([MCP connectors and secrets by reference](../products/connectors.md)).

| Rule | What it allows |
| --- | --- |
| Name | Capital letters, digits and underscores, starting with a letter, at most 64 characters, as the skill's `shipped.json` lists it under `secrets`. |
| Skill | A skill name: lowercase letters, digits and single hyphens, at most 64. The skill need not be installed yet, so you can store its keys first. |
| Value | 8 to 4,096 characters of printable ASCII on one line, with no space at either end. |
| How many | At most 50 a seat. Replacing a stored secret does not count again. |

The value goes to the desk once, inside your signed request, and is sealed there under the enclave's key, bound to
the seat, the skill and the name, so a sealed file copied anywhere else does not open. No page or API shows it again:
listing returns names and times, storing a secret again replaces it in one step (the old value or the new one is
stored, never neither), and deleting one overwrites its sealed file before removing it. Who could start other code
inside the enclave, and so read what it seals, is in [Who can read
what](privacy.md#who-else-can-reach-the-agents-keys).

A secret whose sealed copy no longer opens, for example one cut short by a power loss, is listed with `unreadable:
true`, and the web app's secrets tab marks it with **Store it again**. A request that needs it is refused with
`secret_unreadable` and the agent reports the task as stuck; runs that do not use it are unaffected. Storing it again
fixes it, also when the seat already holds 50 secrets.

<!-- tabs -->

#### Web app

On the **Secrets** tab, under **Set a secret**, choose the **Skill**, write the **Name** and the **Value**, and choose
**Sign and store**. Under **Stored**, **Sign and show the names** lists what is stored, with **Delete** beside each.

#### CLI

The value is never a flag. Without `--file`, the CLI asks at a hidden prompt, `Value for CRM_API_KEY (not shown):`;
with `--file <path>` it reads a file, and with `--file -` standard input. One trailing line break is dropped.

```sh
printf '%s\n' "$CRM_API_KEY" | npm run -s cli -- seat secrets 26697 set crm-lookup CRM_API_KEY --file - --yes
npm run cli -- seat secrets 26697 list
npm run cli -- seat secrets 26697 delete crm-lookup CRM_API_KEY --yes
```

```text
Store CRM_API_KEY for crm-lookup on seat 26697
  - Sign and send the secret CRM_API_KEY for the skill crm-lookup to seat 26697. The desk seals it; the agent's model never sees it.
Stored CRM_API_KEY for crm-lookup on seat 26697. The value is not shown again.
{
  "secrets": [
    {
      "skill": "crm-lookup",
      "name": "CRM_API_KEY",
      "createdAt": 1796030711,
      "updatedAt": 1796030711
    }
  ]
}

Delete CRM_API_KEY from seat 26697
  - Sign to delete the secret CRM_API_KEY for crm-lookup on seat 26697.
{
  "deleted": {
    "skill": "crm-lookup",
    "name": "CRM_API_KEY"
  }
}
```

A value that breaks the rules is refused before it is stored, with what to change:

```text
A secret is at least 8 characters.
A secret is printable ASCII on one line, with no spaces at either end, as an API key is.
A secret's name is capital letters, digits and underscores, starts with a letter and is at most 64 characters, such as ACME_API_KEY.
```

#### Library

```ts
await shipped.seat.secrets.put(seatId, "crm-lookup", "CRM_API_KEY", process.env.CRM_API_KEY!);
const { secrets } = await shipped.seat.secrets.list(seatId);
await shipped.seat.secrets.delete(seatId, "crm-lookup", "CRM_API_KEY");
```

<!-- /tabs -->

| Refusal | Why |
| --- | --- |
| 400 `bad_name` | The skill or the secret's name breaks the rules. |
| 400 `bad_value` | The value is too short, too long, not printable ASCII on one line, or has a space at either end. |
| 409 `too_many` | The seat already keeps 50 secrets. Delete one first. |
| 404 `not_found` | Deleting a secret the seat does not hold for that skill. |

## Test a site with Grok

Use a private seat to ask Grok to try your public site as a guest. **Grok bills each test to your own Grok
account, outside the seat's spending cap. Set any spending limit in Grok.** Each request needs its own signature
in **Messages**, the CLI or the client library. A session, schedule or mail message cannot start a test.

1. Sign `/grok prove play.example.com` with your own host. Copy the returned `shipped-grok=…` line into
   `https://play.example.com/.well-known/shipped-agents.txt` on your site. The code only works for that host
   and seat holding. It keeps your wallet address private. Serve the file directly over HTTPS with no redirect,
   one code per line, up to 64 KB. The desk checks it before each launch.
2. Choose one of the two setups below. In **Secrets**, select **Grok QA** and store each value separately.
   Enter keys without the word `Bearer`. Keep keys and webhook URLs out of messages.
3. Sign one of the example messages with your own host. Use a lowercase host without a scheme, port or path.
   The desk sends the host and a fixed test plan to Grok. The seat's other tools and memory stay out of the run.

| Setup | What to store under `shipped-grok` | Example message |
| --- | --- | --- |
| [Grok Bot routine](https://docs.grok.com/grok-bot/routine-triggers) | The routine's webhook URL in `BOT_URL` and its token in `BOT_KEY`. Configure the routine to follow the incoming `text` and report in its chat. | `/grok bot visit play.example.com` |
| [Grok Build cloud agent](https://docs.grok.com/build/agents-window/cloud-agent/api/endpoints) | A dedicated API key with permission to run agents in `BUILD_KEY`. | `/grok build game play.example.com` |

By default the desk requests a Build run without a repository. Enable this in Grok or add the name of a
disposable cloud environment, as in `/grok build game play.example.com qa-mac`. The environment determines
the operating system. Keep wallets, credentials, connected accounts and production repositories out of it.
The desk disables automatic pull requests. The instructions to stay on the site and avoid purchases and
changes are requests to Grok. Limit what the environment can reach in Grok itself.

Both setups accept `visit` for guest onboarding or `game` to play through the site's main interactive flow with
free or simulated options and check what persisted. Both ask for fresh and returning visits on desktop (1440 by 900) and touch phone
(390 by 844), screenshots, video, console errors and failed requests. Check the report for skipped steps.

The CLI prompts for the secret without showing it. Set `PROOF_TASK_ID`, `LAUNCH_TASK_ID` and
`STATUS_TASK_ID` to the `taskId` returned by each corresponding message.

```sh
npm run cli -- seat message 26697 "/grok prove play.example.com"
npm run cli -- seat results 26697 "$PROOF_TASK_ID"
# Serve the proof line on the host before launching.
npm run cli -- seat secrets 26697 set shipped-grok BUILD_KEY
npm run cli -- seat message 26697 "/grok build game play.example.com"
npm run cli -- seat message 26697 "/grok status $LAUNCH_TASK_ID"
npm run cli -- seat results 26697 "$STATUS_TASK_ID"
```

**Bot** returns a receipt. A routine can filter an accepted request. Open the Bot chat to check what ran.
**Build** returns a run status. Sign `/grok status <launch-task-id>` to check again or
`/grok cancel <launch-task-id>` to stop an active run. Use the original launch task ID on the same seat. If you
add a follow-up to the run in Grok, status and cancel act on the newest run of that launch.
Replacing a key or webhook while a launch waits in the queue stops that launch. So does a pause of the desk, which
sends nothing to Grok; sign the launch again once the desk takes work. A desk restored
from backup cannot start a queued launch. Store your Grok credentials again after a restore.
A request already sent to Grok can keep running.
If delivery was uncertain, check Grok before signing another launch: each new message starts a new run.

A finished run can contain failures. The desk confirms the run belongs to your launch on this seat, reports Grok's
findings with links and keys removed, and lists each artifact's name and size. Open the screenshots and video in
Grok. Ending the seat or wiping its data leaves external runs and files in Grok. If the seat expires or you reach
its limits, stop the run in Grok.

## When the seat ends

A released seat's uploads, picks and secrets are wiped, and checked gone, before the agent works for anyone else.
Deleting the seat's data wipes them as soon as no message is running, and leaves the seat running empty
([Delete the seat's data now](seat-month.md#delete-the-seats-data-now)). The picks from the seat's quote were made
once, when it opened, so the next message does not bring them back; only a renewal quote that names products adds them
again, when its month opens.

## The routes

For integrators. Each signed route takes `at` (unix seconds, within ten minutes) and `signature` over the seat message
`Shipped Agents seat <agentId>`, `Desk <publicUrl>`, `at` and the content hash, on four lines. `hashJson` is keccak256 of the canonical
JSON (keys sorted, no whitespace).

| Route | Signed content |
| --- | --- |
| `POST /v1/seats/:agentId/skills` `{ bundle, at, signature }` | `hashJson(bundle)`: install or replace an upload |
| `POST /v1/seats/:agentId/skills/catalog` `{ product, at, signature }` | `hashJson({ action: "skill.select", product })` |
| `POST /v1/seats/:agentId/skills/:name/remove` `{ at, signature }` | `hashJson({ action: "skill.remove", name })` |
| `PUT /v1/seats/:agentId/secrets/:skill/:name` `{ value, at, signature }` | `hashJson({ action: "secret.put", skill, name, value })` |
| `POST /v1/seats/:agentId/secrets/list` `{ at, signature }` | `hashJson({ action: "secret.list" })` |
| `POST /v1/seats/:agentId/secrets/:skill/:name/delete` `{ at, signature }` | `hashJson({ action: "secret.delete", skill, name })` |

Two routes are public and unsigned: `GET /v1/seats/:agentId/skills` (the skills the seat's record lists now) and
`GET /v1/agents/:agentId/skills` (the agent's whole skill record). The [HTTP API](../api.md) gives every answer.

Skills staged at hire take no signature of their own: the quote names each by its skill hash, and your signature on
the terms covers it.

| Route | What it does |
| --- | --- |
| `POST /v1/quotes/:id/skills` `{ bundle }` | Stages one skill against an unpaid seat quote that names it, checked as at any upload. Refused with `409 not_in_terms` for files the terms do not name by both name and hash, the same answer either way and naming neither, `409 quote_paid` once the quote is paid, `410 quote_expired` once it lapsed, and `422 skill_refused` with each problem when the check refuses it. |
| `GET /v1/seats/:agentId/skills/status` | Each of the seat's skills (its own, those staged at hire and its catalog picks), `loaded`, `staged`, `loading`, `missing` or `refused` with the reason, to the wallet that holds the seat, on a read proof or a read session. |
