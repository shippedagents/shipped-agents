# The web app: build and tests

This page is for contributors: how the desk's web app is put together, built, served, budgeted and tested. What it does
for a hirer is in [The web app](hire/web-app.md). It is built ahead of time into static files, served by the desk from
inside the enclave, and signs and pays only through the client library in `src/client.ts`, with the reader's own
wallet.

## Routes

| Path | Page |
| --- | --- |
| `/` | Hire an agent: the three ways to hire, how a hire goes, the two payment labels |
| `/hire` (`#product=job`, `run` or `seat`, `&skills=<id>,<id>`; `?renew=<agentId>`) | The build sheet: six steps (Engagement, Brief, Skills, Terms, Wallet, Review and sign), one open at a time, each closed one a line of summary, with the order line held at the foot of the page. The last step asks for the quote and runs the hire from it, as the quote page does |
| `/hire/job`, `/hire/run`, `/hire/seat` (`?renew=<agentId>`) | The earlier forms' addresses: each opens the build sheet on its product, or on the seat's renewal, and the address bar then shows the build sheet's own |
| `/quotes/<id>` | The quote's terms, the review of what the wallet signs and pays, signing, paying and funding a job |
| `/tasks/<id>` | The picture of the hire's order, still, lit at its centre while the money is in; state, what happens next and who acts, the deadline, the reviewer's ruling; **Ask for a revision**, a signed note to the agent on step one from the client or the reviewer before the deadline, and the notes so far on a read signature; finishing a job's funding that stopped, in the browser that hired; a job's payment in while the agent posts its bond (`fundedAt`), asking nothing more of the client and read from the task's own agreement in a browser that did not hire; a job the agent gave up (`outcome` `conceded`) or closed unfunded, with the desk's reason; **Your refund**, which withdraws what Shipped's registry holds for the client's wallet after a refunded or stopped job |
| `/tasks/<id>/report` | The report, rendered safely, with the verification panel; for a run's findings report, how the desk checked it and what it left out, as text, under the panel |
| `/seats`, `/seats/<agentId>` | Open a seat by its number; the seat console, which opens on its messages |
| `/seats/<agentId>/<tab>` | The console's other tabs: `skills`, `secrets` (a secret whose stored value no longer opens is marked, with **Store it again**), `contacts` (mail contacts), `schedules`, `billing` (usage and billing), `notes` (each note opens to its text), `settings` (delete data) |
| `/list`, `/list/<submissionId>` | List your product, withdraw a listing, follow a review; a submission closed before review says why (replaced, withdrawn or not listed) |
| `/work` | What the connected wallet holds on the desk, read with one signature when you ask (`GET /v1/hires`), then the hires, seats and listings this browser remembers that the desk did not list. The desk's list is kept for that visit only, in the page, never in the browser's lasting storage, so the next visit asks for a signature again |

## The build sheet

`/hire` is where a hire starts. Its six steps can be filled in any order, and changing one never resets another: each
product keeps its own terms, so choosing another engagement and coming back finds them as they were. A step shows its
problems once you choose **Continue** on it, or ask for the quote, and each problem sits under the field it is about.
The build's state, its checks, the request it becomes and the order line's figures are one pure module,
`web/console.ts`.

- **Engagement**: a job, a commissioned run or a monthly seat, each with the desk's published price. A product the desk
  cannot take says why, and a renewal fixes the seat.
- **Brief**: the brief, with a job's title or a run's docs address. **Continue** or **Check the brief** sends what is
  written to `POST /v1/briefs/check` (with the wallet, once one is connected), and the step shows the desk's answer: a
  decline under the brief with what to change, an acceptance with what the agent would deliver, or the fixed rules'
  answer when the model did not read it, with why. The answer holds only for the brief as it was checked: a new word in
  the brief, the title or the docs address sets it aside until the next check. **Get a quote** checks the brief first
  when it has not been, and a brief the desk declines stops the quote here. The desk reads the brief again when you
  sign, and that reading decides. On a desk in private beta an invited wallet's first answer comes from the fixed
  rules, with **Sign for a full review** under it: the wallet is asked only then, and its one signature serves the
  checks of about the next hour while the page stays open.
- **Skills**: a job's or a seat's catalog picks, up to 20, from one line per product (name, publisher, description, and what it
  reaches, spends, pays and needs), with search over name, publisher, description and hosts, filters that keep the
  catalog's name order, a sheet per product read from its public bundle (`/v1/catalog/<id>/bundle`, read once per
  version and kept while the page is open, checked in the page with the desk's own checker, its hash compared with
  the listing's) and its review date from `/v1/catalog/<id>`. The loadout lists the chosen products in name order; the
  reach sheet sums up their hosts, payees and labels, spend limits, secrets and tool servers, and is repeated under
  Review and sign. Over 20 products, a product no longer listed, or two products asking for the same secret name are
  said at the products that cause them. A seat also takes skills of the client's own: a folder dropped on the step or
  chosen, checked in the page with the desk's checker (each finding with its rule and line), staged in the build, its
  files kept in memory and in the tab's storage while they fit (`sessionStorage` `sa:upload:<hash>`), and sent to the
  desk with the hire, after the signature and before the payment. An upload named like a built-in skill or like a
  chosen catalog product stops the quote. A job takes catalog skills only: one that asks for a secret stops the quote
  at its line, since only a seat holds secrets. Each pick keeps the catalog version and skill hash it was chosen at
  (`versions` in the build). **Get a quote** reads the listing again first; a pick listed at a newer version since it
  was chosen stops the quote at the Skills step, which names both versions and offers to read the new one and **Keep
  the new version**. A quote that pins a version listed after that read, before the quote was made, is set aside
  unsigned and the build goes back to the Skills step the same way. The quote's terms list each skill with its version
  and hash, and the task page repeats them. A run says why it takes none.
- **Terms**: a job's price, deadline, reviewer and who reads the report; a run's payment addresses and who reads the
  report; a seat's month. Under a job's deadline the step gives the fund-by time it sets (the deadline less the desk's
  `minWorkSeconds`): the agent takes the job only if the payment lands by then, and posts its bond when it starts. The
  quote's terms carry the exact time, and the review lists it as **Fund by**.
- **Wallet**: what the agent may spend from its own wallet, per payment, per task and per day on each chain, from the
  desk's `caps`; a seat's month allowances and handling fee from `seats`; the two payment labels.
- **Review and sign**: the problems still in the way, each a link to its field, then **Get a quote**. The quote opens in
  the step, its terms in the order the wallet asks for them (the engagement's typed data, then the money, then the rest
  of the terms), and the hire runs from there exactly as on the quote page. A build changed after its quote says so and
  asks for a new one; a signed build is fixed until its hire finishes. When the agent's work already taken on could keep
  it from starting a job by its fund-by time, the desk refuses the accept with the earliest deadline it could take
  (`earliestDeadline` beside the refusal's detail); in place of the desk's message the step offers **Set the deadline
  to …**, which drops the quote and sets that deadline, ready for a new quote, or **Try again** with the same signature,
  which works once the agent is free in time. A brief the desk declines when you sign drops
  the quote and opens the Brief step, where the reason and what to change read exactly as the check before signing
  words them. A seat with skills of the client's own stays on
  the step after signing: Pending until the chain records the seat, then Active, then each skill signed, uploaded and
  confirmed from the seat's record, then a form for the secrets its skills name.

The order line shows what is due now (the quote's price, else the desk's published price, else the price you typed) and
what the agent may spend later (its caps, or a seat's month allowances) as two separate figures, never added, with
"Nothing is charged until you sign in your wallet." A desk whose `/v1/config` says `takesWork: false` says "Hiring opens
when the first agents go live" on entry and asks for no quote.

Each tab keeps its own build as you go (`sessionStorage`), so two tabs never write over each other, and a copy is kept
in the browser for coming back later (`localStorage`), written from the tab in use. A copy holding a quote or a seat is
never replaced there by a build with neither. The address bar always holds the link that reopens the build: `/hire#product=job&amount=7&due=<unix time>&reviewer=council`, or for a seat
`#product=seat&skills=price-history,crm-lookup`. The link carries the engagement, the catalog skills and the terms
(price, deadline, reviewer and who reads the report for a job; payment addresses and who reads the report for a run),
and once the build holds anything, its picture (`figure`: the draft's id and the version of the picture it is pinned
to), so whoever opens the link sees the same picture.
It never carries the brief, a job's title or a run's docs address, which stay in the browser that wrote them.
**Copy the link to this build** copies it. A link sets only what belongs to its product: a job's terms with
`product=job`, a run's with `product=run`, catalog skills with `product=seat`; a date past next year, a price no job
has, or more skills or payees than a hire takes are dropped. Opened on an empty build, a link is applied and the page
lists what it set. Opened on a build with anything in it, the page lists what the link would change, field by field,
beside what the build holds now, and changes nothing until you choose **Use this link** (**Keep my build** leaves it).
A build with a quote or a seat is never changed by a link. A skill's own page in the catalog sheet shows its links into
this site as plain text. A seat's own skill whose files are not in the tab any more (another tab, or a browser
that kept the build but not the files) stops the quote until its folder is dropped again or it is removed.

Beside the build sheet, in the column from the top of the page, the order is shown as a figure turning slowly, drawn
from the build's own seed. It is a picture of the order and nothing more. The whole figure is there from the first
frame, faint; the order fills it with light as it takes shape (the brief written and then accepted by the desk, skills
chosen, terms set, each bringing its share), and its core lights once the money is in. A declined brief or a step with a
problem adds nothing. It runs in the module's calm: dimmed, turning once in 32 seconds. It is hidden from screen
readers, and the form never waits on it. It takes no pointer events and carries no text. It takes the
column's height between the header and the order line: at 1440 by 900 its box is 636 px high and the answered figure
about 550 px, some 61% of the window, and the empty order's figure is no brighter than the page's secondary text. With
reduced motion it holds one three-quarter view still. On a screen narrower than 960 pixels there is none: beside the
title on a phone it pushed the first field below the order line (at 360 by 800, the field ended at 673 px against a
line at 625; without it, at 588), and the column it stands in is not there.

The build sheet says where the order stands: each step's heading carries its summary and its state, and a declined
brief is explained under the field. For a screen reader, one polite line says each change once the build has been still
for a moment, in the build sheet's words: "Engagement: a job", "Brief accepted by the desk", "Brief declined by the
desk" with the reason, "2 skills chosen", "Skill loaded" with its name, "Terms set", "Terms need a fix", "Signed,
pending until the hire is recorded", "Payment in" and "Seat active". What the client types is not read back: a field
cleared and filled again says nothing. The open step speaks for itself where it changes, its fields, its errors and the
desk's answer on the brief, and a hire's signing and payment are read in its own progress, so the line leaves those out
and nothing is said twice. The line is `progressOf` and `progressLine` in `web/console.ts`.

Every step works from the keyboard alone, in the order the page reads, with a visible focus ring that the sticky header
and the order line never cover (the page scrolls a focused field clear of both). Each field's error is read with the
field (`aria-describedby`, `aria-invalid`). The wallet prompt is a modal dialog that holds focus until it closes, and
Escape closes it. With reduced motion the page moves nothing for longer than a frame.

The picture's seed is the draft's id, a random UUID the build takes on its first visit, kept with the build in the
browser and pinned to the figure version of that moment (`figure` in `sa:build:console`, `src/figure/version.ts`). The quote request carries
both, the desk copies them into the terms, whose hash the engagement signs, and the task page draws the same figure from
the terms. Any number of hires may show one picture: the seed makes each build's its own,
and nothing enforces it. A renewal keeps the picture of the seat it renews. **Start a new build** draws a new one.

The figure is `web/figure3d/`, one ES module on three.js 0.186.1 from the figure lab (its README there says which
commit), built on its own as `figure3d.<hash>.js`: 617 KB, 136 KB with brotli. Nothing of it is in the first load. The
page asks for it once it has loaded and the browser is idle, and draws it only where WebGL 2 does. Beside the build
sheet it is built a part at a time in idle slices of a few milliseconds (the module's `deferBuild`), each part showing
when it is ready, so typing is never held up: with a GPU, no task of more than 50 ms runs between the form becoming
usable and the figure being whole. A device that reports fewer than four cores or under 4 GB of memory, asks for
reduced data, or draws WebGL in software does without it. The last is asked once, of a throwaway canvas whose context
is released at once: a WebGL 2 context refused with `failIfMajorPerformanceCaveat`, or a renderer that names
SwiftShader, llvmpipe or another software rasteriser. Virtual desktops, remote sessions and locked-down machines draw
that way, and there a part's first draw holds the page for up to a second and the figure takes up to a minute. The
same rule covers the task page's still. `sa:figure:software` set to `draw` in the browser's storage draws it anyway;
the browser tests set it where they exercise the figure on CI's software renderer. The page preloads the module with its sha384, which the build writes into the app, so
the browser checks it as it checks the app's own script. It runs
under the same policy as the rest of the page: no eval, no inline code, no workers, no network calls. A module that
does not load, or does not match its hash, leaves an empty box and nothing else, and the page is whole without it. The
task page shows the hire's figure the same way, whole and still, its core lit while the money is in. The agent's record
page shows none.

**Start a new build**, at the top of the page, clears this tab's build after one more click. A hire signed in this
browser and not recorded yet, from any tab, is listed at the top as "Signed and not finished" with a link to its quote,
where it finishes without signing or paying twice; a seat whose own skills wait to upload is listed too. **Get a quote**
refuses a build this wallet already signed and has not finished ("You signed this build already"), and asks before
quoting one it already hired ("You hired this build already", with **Hire it again**). The steps are fixed while the
quote is checked or the wallet is asked. A chosen catalog skill the page has not read (the catalog or its files did not
arrive, or its files do not parse) is listed as not read yet, each row of the reach sheet says what it knows only once
every skill is read, and **Get a quote** waits for them, with **Read them again**. Catalog names and descriptions are
shown without direction control characters.

A seat's own skills go into its quote by name and skill hash. Once the wallet signs the engagement, and before the
payment, the page sends each skill's kept files to the desk, staged against the quote (`POST /v1/quotes/<id>/skills`);
a failure stops the payment and **Try again** resumes from the signature. After the seat is recorded, the step reads
`GET /v1/seats/<agentId>/skills/status` and shows each skill as loaded, or not loaded with the reason, with no further
signature for the upload. A seat hired on a quote from before skills were staged uploads them after signing, as
below.

After signing a seat with skills of its own on such a quote, the page checks the connected account is the seat's before it asks for a
signature, keeps a skill waiting when the network, the desk or the wallet stopped its upload (and **Try again** sends it),
and first reads the seat's record so a skill already installed is shown loaded. Each upload states the hash the wallet
signs: the hash of exactly the files as sent, recomputed from the kept files before signing. Each secret field names the
hosts it can be sent to, and a skill the page has not read is named where its secrets would be. A seat that did not
open offers **Start a new build**. Anything the page cannot draw shows "This page stopped" with **Start a new build**,
which clears the kept builds and nothing else, and **Reload**, in place of a blank page.

`web/routes.ts` is the one table of these paths. The router uses it, and the build writes its Hono patterns into
the build's manifest, so the desk answers exactly these paths with the app and nothing else: `/v1/*`, `/agents`,
`/catalog`, `/products`, `/numbers` and `/seats/<id>/usage` stay the desk's. Links to the record pages are plain
links.

## Design

The app and every page the desk renders itself (the agents index, agent and product pages, `/numbers`, `/catalog`,
their 404 pages and the usage statement) share the documentation's black design, dark only, with no theme switch.
`index.html` declares `color-scheme: dark` and `theme-color: #050506`. The app's icon is the documentation's favicon,
the mark on a black tile, and the badge image in each agent's ERC-8004 registration file is drawn on black.

The record pages draw their own header in `src/pages.ts`: the mark and the name Shipped Agents, linking to `/`, then
Agents, Catalog and Numbers. The usage statement carries the mark and the name alone. The mark's drawing is in
`src/mark.ts`, which `web/chrome.ts` re-exports for the app, so every page shows the same mark.

A raw block (the typed data and the terms on the review step, a report's work log and envelope), or a code block or
table in a report, is a keyboard stop named for screen readers when it scrolls (`tabindex="0"`, `role="region"`, an
`aria-label`). One that fits stays out of the tab order.

## Build

```sh
node ops/build-web.ts              # writes web/dist/
node ops/build-web.ts --out <dir>  # elsewhere
node ops/build-web.ts --audit      # bundle bytes by package
```

The build is esbuild 0.28.2 bundling `web/main.tsx` (Preact 11.2.0, JSX) and `web/styles.css` with the client, viem
and the x402 libraries, `web/figure3d/` with three.js as a module of its own, the workroom's parts
(`web/pages/workroom-parts.tsx`) as another, the skill checker as a third and the run check as a fourth. Output:
`app.<hash>.js`, `styles.<hash>.css`, `figure3d.<hash>.js`, `workroom.<hash>.js`, `checker.<hash>.js`,
`run-check.<hash>.js`, the five fonts and the icon under content hashes,
`index.html` with subresource integrity on the script and the stylesheet, a brotli and a gzip copy of each text file,
and `manifest.json`: every file with its sha256, the routes, and `tree`, the sha256 of that list.

The same sources and the same dependency versions give the same bytes: no timestamps, no source maps, no absolute
paths, gzip without a file time or operating system byte, content-hashed names. `test/webapp.test.ts` builds twice and compares every byte.
To check a running desk against a source checkout, build at the release's commit and compare `tree` with the one
the image's manifest holds; esbuild gives the same output on every platform for one version, and the image builds
with the same Node.

The skill checker in `src/skills/check.ts` runs in the page unchanged, through three small shims (`web/shims/`) for
the parts of `node:crypto`, `node:path` and `node:fs` it touches. `test/web-state.test.ts` holds each shim to Node's
own answers and the packed bundle to the CLI's. The page fetches it the first time it checks a skill (a folder picked
or dropped, or a catalog bundle): `checker.<hash>.js`, about 21 KB, 8 KB with brotli, loaded with its sha384 through `web/checker.ts`.
It carries the checker's own files alone (`check.ts`, `yaml.ts`, `rules.ts`) and takes the shims, zod and the manifest's parser
from the app, which puts them where the checker reads them as it loads (`web/checker-host.ts`): the checker builds
schemas from them on load, so they cannot be handed over after it, as the workroom's are.

The check of a run's report (`checkRun` in `src/runreport.ts`) re-renders the desk's parts of a findings report with
the renderer version that wrote them. The page fetches it the first time it reads a report with a run part:
`run-check.<hash>.js`, about 18 KB, 7 KB with brotli, loaded with its sha384 through `web/runcheck.ts`, which hands it
to the client as `runCheck`. It carries the check and the renderer's own files and imports nothing, and the build
stops on any other import. A report without a run part, and every other page, never fetches it.

The first load is the script and the stylesheet: about 1,080,800 and 41,700 bytes, 262,900 and 7,900 with brotli.
`test/webapp.test.ts` holds them to a budget of 1,123,328 bytes, 271,360 with brotli, the next KiB above what it
measures, and fails the build past it; the figure, the workroom's parts, the skill checker and the run check load
later, so they may grow without moving these. zod (pulled in by `@x402/core`) and viem are the script's
largest parts, and `node ops/build-web.ts --audit` lists the bytes each package adds. zod re-exports its error messages
in some fifty languages; the build answers that re-export with English alone, the language the app speaks, which keeps
about 190 KB out of the script. Two more parts of zod are left out, with stand-ins that throw if called, which keeps
another 44 KB out: its schema compiler, which needs eval (the page's policy refuses it, and `web/zod.ts` sets
`jitless`), and its JSON Schema reader, which nothing in the app calls. The pages are not split out of the script, with one
exception: the browser checks the script the page names against its hash, and a page split off into a file of its own
would load unchecked unless the app names its hash. The workroom's parts (the files and checks form, re-picking files
after a reload, the report's workroom section and step one's) are that exception: `workroom.<hash>.js`, about 9 KB,
3 KB with brotli, loaded with its sha384 the first time a page shows one of them, as the figure is. It imports nothing:
the app hands it Preact and the helpers it uses, so it carries no second copy of either. The fonts are 450 KB (190 KB brotli).

Fonts: Newsreader 300, Geist 400 and 500, Geist Mono 400 and 500, each under the SIL Open Font License 1.1. The
copyright notices and the licence are in `web/fonts/OFL.txt`.

## Serving

`src/webapp.ts` exports `mountWebapp(app, { dir, rpc, publicUrl })`. It reads the build into memory, answers the
manifest's routes with `index.html`, serves the hashed files under `/web/*` with a year's immutable caching (brotli or
gzip when the browser asks), and `/web/settings.json` with the RPC endpoints the page reads the chain through
([below](#run-it-against-a-development-desk)). Without a build it mounts nothing and returns false.

Each font is also served under its name without the hash, `/web/fonts/<name>.ttf` (`newsreader-300`, `geist-400`,
`geist-500`, `geist-mono-400`, `geist-mono-500`), with `cache-control: public, max-age=86400`. The record pages'
stylesheet loads the fonts by those names. A desk without the web build serves neither, and the record pages fall back
to system fonts.

Every page carries:

- `Content-Security-Policy`: `default-src 'none'`, scripts, styles, fonts and the manifest from the desk only, images
  from the desk and `data:` (wallet icons), `connect-src` the desk and the RPC endpoints' origins, `frame-ancestors
  'none'`, `base-uri 'none'`, `form-action 'self'`, `object-src 'none'`, trusted types required with no policy, and
  `upgrade-insecure-requests` on an https desk. No inline script, no eval: zod's compiled parsers are switched off
  (`web/zod.ts`) before any schema exists.
- `Strict-Transport-Security` on an https desk, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
  `X-Content-Type-Options: nosniff`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy:
  same-origin`, a `Permissions-Policy` that turns off the accelerometer, camera, location, gyroscope, magnetometer,
  microphone, payment, USB and interest cohorts, and `Cache-Control: no-cache`.

Images in a report are never loaded by the page: the policy forbids them, and the page shows where each one is with
a link the reader opens on purpose. A bare web address longer than 2,048 characters stays text.

The record pages the desk renders itself (`/agents`, `/agents/<id>`, `/products/<id>`, `/numbers`, `/catalog` and their
JSON) share the web app's origin and carry their own policy: `default-src 'none'`, the one inline stylesheet by its
hash, `font-src 'self'` for the web app's fonts, `base-uri 'none'`, `form-action 'none'` and `frame-ancestors 'none'`,
with `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`
([The public record](verify/public-record.md#caching-cors-and-limits)). An agent's page shows no picture beside its
hires: the figure is drawn only in the browser, and the page runs no script.

## Wallets

Wallets are found with EIP-6963, with `window.ethereum` as the fallback, and the one used last reconnects without a
prompt. The page handles no wallet (it says what is needed), a declined request (nothing signed, the way back
offered), a request already waiting, and the wrong chain: it asks the wallet to switch, and to add the chain first
with the desk's public RPC when the wallet does not know it. A wallet that locks shows no message: the header offers
**Connect wallet** again. A change of account or chain in the middle of a hire stops it before the next signature,
with a notice saying which changed; what was signed is kept, and once the wallet is back on the quote's account and
chain, **Continue** picks the hire up where it stopped. Signatures are checked by the desk, which verifies
smart-account signatures on chain (ERC-1271); an x402 payment from a smart account works only where USDG accepts the
account's signature.

WalletConnect is not included: it needs a WalletConnect project id that allows the desk's domain. It plugs in as one
more entry in `web/wallet.ts` with its own EIP-1193 provider.

## What the browser keeps

- `localStorage` `sa:hire:<quoteId>`: the quote, the request and the progress of a hire (the engagement signature,
  the task and job ids), so a reload or a closed tab resumes from the quote or the task. Nothing secret: no key, no
  report, no secret value. Unsigned quotes are dropped an hour after they expire. Funding a job checks the job on
  chain against this saved quote, so a job whose funding stopped can be funded only from the browser that hired;
  another browser's task page says so.
- `localStorage` `sa:work` (the list on Your work, up to 100 items) and `sa:wallet` (the wallet used last).
- `sessionStorage` `sa:build:console` (and `sa:build:console:renew:<agentId>` for a renewal): this tab's build sheet,
  with the id of its quote, the desk's last answer on the brief, the names, versions and hashes of a seat's own
  skills, and the draft id and version its figure is drawn at. Every value read back is held to what the page
  can show; one out of range is dropped.
- `localStorage` under the same keys: the copy for coming back later, from the tab in use. Both are dropped once the
  hire has its task, or, for a seat with skills of its own, once the client opens the seat console.
- `sessionStorage` `sa:upload:<hash>`: a checked skill folder's files until they are uploaded, while they fit in the
  tab's storage. Never sent anywhere before the seat is signed.

Reports and seat data are held in memory only. The seat console opens a read session with one signature and keeps
its token in the tab (`sessionStorage` `sa:seat-session:<agentId>:<wallet>`): for eight hours the seat's lists are
read without a wallet prompt, and the head of the console says until when, with **End reading on this seat** and **End
every read session on this seat**. A note's text and the notebook export still sign a read proof each, reused for 270
seconds of its five. Background refreshes never open the wallet: they wait for a session or a fresh proof.

## Run it against a development desk

The quickest full setup is the test world: anvil, the desk with the till and x402, a wallet injected into the page.
The flows drive Playwright's Chromium, so install it once with `npx playwright-core install chromium` (add
`--with-deps` on Linux). Without it every flow is skipped and the command still passes. `WEB_BROWSER=webkit` or
`WEB_BROWSER=firefox` runs the same flows in that engine, installed the same way (`npx playwright-core install webkit`);
CI runs all three.

```sh
node ops/build-web.ts
node --test test/web-browser.test.ts            # the flows, headless
WEB_BROWSER=webkit node --test test/web-browser.test.ts
node test/web-screens.ts ../web-screens         # every screen at 1440 and 390 px, with its words
```

Against a desk you run yourself: build, start the desk (`src/bin/desk.ts` mounts `web/dist`, or the directory in
`SA_WEB_DIR`, whenever it holds a build), and open its address in a browser with a wallet on the desk's chain. The page
reads the chain through the endpoints in `/web/settings.json`:

- in development mode, the entries of the desk's own `SA_RPC_URL` that point at the local machine (`127.0.0.1`,
  `localhost` or `[::1]`), on any chain. On a development desk that forks Robinhood Chain, the page reads the fork:
  `{"rpc":["http://127.0.0.1:8641"]}`;
- otherwise, on chain 4663, the SDK's public `RPC_URLS`;
- otherwise, none.

The desk never hands the page a remote `SA_RPC_URL`, which can carry a key, in development mode or outside it.

The browser tests reach anvil through a stand-in host, because Chromium keeps a page on a public origin from calling
a loopback address; a page on `localhost` may call anvil directly.

A scripted desk (`npm run desk:scripted`) gives its pages a wallet as well: `ops/dev-wallet.ts` copies the build and
adds one same-origin script, `ops/dev-wallet-page.ts`, before the app's. It announces itself as **Development wallet
(fork only)** and signs with the desk's throwaway client key, for the fork's chain and to the fork's endpoint only, so
the page's policy stays as it is (`script-src 'self'`). The product's build never contains it:
`test/webapp.test.ts` checks the build, the sources and a desk that is not scripted for any trace of it, and
`test/web-dev-wallet.test.ts` hires with it and checks what it refuses.

## In the image

The Dockerfile builds the app in its own stage (`web`) and copies the output into the measured image, so the image
holds the exact files the desk serves and `manifest.json` names their tree hash. `.dockerignore` lets `web/` and
`ops/build-web.ts` into the build context and keeps a local `web/dist` out of it. At boot the desk logs the tree hash
of the build it serves.

## Tests

- `test/web-state.test.ts`: routes, forms and the requests they become, saved hires, task phases, the verification panel,
  error wording, the Markdown reader, the shims and the skill folder check.
- `test/web-uploads.test.ts`: a folder staged or not, a corrected folder replacing only its skill, built-in and
  catalog name clashes, findings with the checker's rule and line, a dropped folder read in batches, the secrets asked
  for after signing, and the template passing the check.
- `test/web-figure.test.ts`: the figure's pose for each kind of build and hire, each step bringing its parts only once
  it is answered without a problem and the core lit only once the money is in; the live line, each change once in the build sheet's words and nothing for what was only typed; the link (what goes into it, what comes back from it, and that the brief, a job's title and a run's docs address
  never do), and the draft id and version that pin the figure, kept through a reload, a link, the quote request
  and back.
- `test/web-figure3d.test.ts`: the figure fetched only after the page has loaded and gone idle, by the name and hash
  the build gave it, with the form in use while it is on its way; the accessibility tree the same with it and without
  it; reduced motion holding one view still (two frames a second apart the same) and the figure turning without it; a
  blocked or altered module leaving the page whole with nothing drawn; twenty visits to the build sheet and away leaving
  no WebGL context alive; and, at 1440 by 900, the figure's box between the header and the order line, the whole
  figure faint before anything is answered and no brighter than the secondary text, and the answered figure at least
  58% of the window's height; a device with two cores or 2 GB of memory fetching and drawing none of it; and, where
  a GPU draws WebGL, no task of more than 50 ms between the form becoming usable and the figure being whole (skipped
  where WebGL is drawn in software, as on CI); and a software renderer, or a context refused for a major performance
  caveat, leaving the figure out. These tests, and three of `test/web-browser.test.ts` (a job from the form to funded,
  the figure in the column, a link naming an earlier version), open their pages with the figure drawn on a software
  renderer too.
- `test/figures.test.ts`: hires from one shared link, two racing for one picture, and two seats paid over x402 with one
  picture are all recorded with the picture they asked for; a picture at a version the web app no longer draws is quoted
  as asked. `test/seats.test.ts` holds a renewal to its seat's picture.
- `test/web-boundary.test.ts`: in Chromium, a child that throws while it renders shows "This page stopped", and
  starting again clears the kept builds and keeps every saved hire.
- `test/web-drafts.test.ts`: links read per product and held to range, an empty build told what a link set and a
  full one asked, a stored build held to what the page can show, each tab's own build and the copy kept for later,
  a signed or hired build never quoted twice, and starting again keeping every saved hire.
- `test/web-console.test.ts`: the build sheet: where each check lands, when a step shows its problems, the request a
  build becomes, a quote going stale, engagements that keep each other's answers, the desk's answer on the brief
  holding only while the brief is unchanged, a decline at signing read as the one before it, and the order line's two
  figures.
- `test/webapp.test.ts`: the build is byte for byte reproducible and carries nothing from the machine that built it,
  `index.html` has no inline code and pins its files, the policy forbids inline script, eval and foreign origins, the
  mount serves the right paths with the right headers and leaves the desk's own alone.
- `test/web-types.test.ts`: `tsc -p web` passes for every file in `web/`.
- `test/web-browser.test.ts`: the flows in Chromium, WebKit and Firefox against the desk on anvil, each hire started
  from the build sheet.
- `test/web-a11y.test.ts`: axe's WCAG 2.2 A and AA rules over the start page, every step of the build sheet for each
  engagement, each with its problems shown, the wallet prompt, the quote, the task page and Your work, at 1440 and
  390 px; a job hired with the keyboard alone, each stop with a ring nothing covers, and Tab and Shift+Tab running out
  of the page; every invalid field described by its error; the build sheet's accessibility tree; and reduced motion.
- `test/web-phone.test.ts`: every step of the build sheet for each engagement, the wallet prompt, the quote and the task
  page at 390 by 844 and 360 by 800 px, measured: nothing wider than the screen, every tap target at least 44 by 44 px
  (a link in running text excepted), the first field above the order line, and the wallet's button on the screen.
  Skipped when Playwright's Chromium is not in the local cache; `playwright-core` 1.65.1 uses Chromium 1255.
