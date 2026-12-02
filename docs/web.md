# The web app

The desk serves a web app where a person hires an agent for a job, commissions a run, takes and runs a seat,
follows a task, reads and checks a report, and lists a product. It is built ahead of time into static files, served
by the desk from inside the enclave, and signs and pays only through the client library in `src/client.ts`, with
the reader's own wallet.

## Pages

| Path | Page |
| --- | --- |
| `/` | Hire an agent: the three ways to hire, how a hire goes, the two payment labels |
| `/hire` (`#product=job`, `run` or `seat`, `&skills=<id>,<id>`; `?renew=<agentId>`) | The build sheet: six steps (Engagement, Brief, Skills, Terms, Wallet, Review and sign), one open at a time, each closed one a line of summary, with the order line held at the foot of the page. The last step asks for the quote and runs the hire from it, as the quote page does |
| `/hire/job`, `/hire/run`, `/hire/seat` (`?renew=<agentId>`) | The earlier forms' addresses: each opens the build sheet on its product, or on the seat's renewal, and the address bar then shows the build sheet's own |
| `/quotes/<id>` | The quote's terms, the review of what the wallet signs and pays, signing, paying and funding a job |
| `/tasks/<id>` | The hire's agent, as its build drew it, its core gold while the money is in; state, what happens next and who acts, the deadline, the reviewer's ruling; finishing a job's funding that stopped, in the browser that hired; a job's payment in while the agent posts its bond (`fundedAt`), asking nothing more of the client and read from the task's own agreement in a browser that did not hire; a job the agent gave up (`outcome` `conceded`) or closed unfunded, with the desk's reason; **Your refund**, which withdraws what Shipped's registry holds for the client's wallet after a refunded or stopped job |
| `/tasks/<id>/report` | The report, rendered safely, with the verification panel |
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
  sign, and that reading decides.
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
and once the build holds anything, the agent drawn for it (`figure`, the draft's id, and `kit`, its parts kit version),
so whoever opens the link sees the same agent.
It never carries the brief, a job's title or a run's docs address, which stay in the browser that wrote them.
**Copy the link to this build** copies it. A link sets only what belongs to its product: a job's terms with
`product=job`, a run's with `product=run`, catalog skills with `product=seat`; a date past next year, a price no job
has, or more skills or payees than a hire takes are dropped. Opened on an empty build, a link is applied and the page
lists what it set. Opened on a build with anything in it, the page lists what the link would change, field by field,
beside what the build holds now, and changes nothing until you choose **Use this link** (**Keep my build** leaves it).
A build with a quote or a seat is never changed by a link. A skill's own page in the catalog sheet shows its links into
this site as plain text. A seat's own skill whose files are not in the tab any more (another tab, or a browser
that kept the build but not the files) stops the quote until its folder is dropped again or it is removed.

Beside the build sheet, from the top of the page (on a phone, beside the title), the agent this build orders is drawn
as it is built: each part appears when its step is answered. The brief brings the head and the torso, the skills the
arms and the shoulder guards, the terms the hips and the legs, and money lights the core. A part forms from light that
lifts off the field just answered and gathers into it over about 600 ms; it then seats a few pixels along its own axis
and stops. With reduced motion it fades in. Each chosen skill adds a fitting at one of the agent's mounts,
up to three; the rest are counted under Skills. Where the drawing is large enough to read, the words that ordered each
part are written along it as it seats: the brief's first words across the collar, the first two skills down the arms,
the deadline (or the month, for a seat) down a leg. A blocked step leaves its parts hollow, a declined brief strikes the
head and the torso, and the core stays dark until the money is in: gold is drawn only then. Before anything is written
there is only the empty place where the agent will stand.

Every build draws its own agent, and no two recorded hires show the same body. Its seed is the draft's id, a random
UUID the build takes on its first visit, kept with the build in the browser and pinned to the parts kit version of that
moment (`figure` in `sa:build:console`). The quote request carries both, the desk copies them into the terms, whose hash
the engagement signs, and the task page and the agent's record page draw the hire's agent from the terms. When a hire
is recorded, the desk stores the hash of the body its agent shows (the build and the seven body parts, by part id), in
the same transaction that records the hire. The fittings stay out of it, since a hire with no skills shows none, and so
does the kit version, since a part keeps its id across versions. A hire whose engagement was never recorded frees its
body; one whose engagement is on the record keeps it, refunded or not, since the record page draws it beside the hire.
A quote whose figure draws a body already held is
refused with `figure_taken`, and so is the second of two quotes racing for one body when it is recorded; the build sheet
then draws a new agent for the order, its parts forming again, says beside it "Another order already has an agent with
this look, so yours got a new one. Your brief, skills and terms are unchanged.", and asks again. When the refusal came
at the signature, the desk recorded nothing, and the new quote says at its button "Your first signature was not used:
another order took that look first, and nothing was charged. Sign this quote for the same brief, skills and terms with
a new look." A build opened from a link shows the sender's agent while no hire holds it
(`GET /v1/figures/<seed>?kit=<version>` answers whether one does), and a new one once a hire does. A renewal keeps the
agent of the seat it renews: the desk copies the seat's figure into the renewal's terms, whatever the request names.
**Start a new build** draws a new agent. Every agent wears shoulder guards: where the kit's draw has none, the seed picks
a pair.

The drawing is a 2D canvas, hidden from screen readers, drawn by `web/compositor.ts` from the layout in `src/figure/`
(the parts kit's assembler, layout and rules, ported from the kit). Its images are the kit's own image files under
`/web/kit/`, loaded once anything of the agent shows and decoded off the first paint; the core's gold layer loads only
once money is in. One agent is at most about 225 KB of images. With no seed, a kit version the page does not hold, a
screen under 300 by 440 pixels, or an image that does not load, nothing is drawn and the strip below says everything.

A strip shows the same in words, and is always in the accessibility tree (on a phone it is visually hidden while the
drawing shows): seven parts, each fitted or not and solid, hollow or struck, the fittings, the labels pinned to the
agent (the engagement, skills chosen and uploaded, the wallet's caps, the network, what it delivers) and the hire's
state (not signed, Pending or Active). A part shows no more than the form: the head and torso stay hollow until the desk
accepts the brief (solid once the check before signing accepts it after every check, struck when it declines), a skill
of your own stays hollow until it is uploaded, a refused folder's fitting is struck. A polite live line says what
changed, such as "Head and torso solid: the desk accepted the brief". The figure is a pure function of the build,
`web/figure.ts`; the form never waits on it.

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
and the x402 libraries. Output: `app.<hash>.js`, `styles.<hash>.css`, the five fonts and the icon under content
hashes, the parts kit's images under `kit/` with their content hash in their names and `kit/kit.json` naming them,
`index.html` with subresource integrity on the script and the stylesheet, a brotli and a gzip copy of each text file,
and `manifest.json`: every file with its sha256, the routes, and `tree`, the sha256 of that list.

The same sources and the same dependency versions give the same bytes: no timestamps, no source maps, no absolute
paths, gzip without a file time or operating system byte, content-hashed names. `test/webapp.test.ts` builds twice and compares every byte.
To check a running desk against a source checkout, build at the release's commit and compare `tree` with the one
the image's manifest holds; esbuild gives the same output on every platform for one version, and the image builds
with the same Node.

The skill checker in `src/skills/check.ts` runs in the page unchanged, through three small shims (`web/shims/`) for
the parts of `node:crypto`, `node:path` and `node:fs` it touches. `test/web-state.test.ts` holds each shim to Node's
own answers and the packed bundle to the CLI's.

The script is about 1.26 MB minified and 290 KB with brotli; zod (pulled in by `@x402/core`) and viem are the largest
parts, and `node ops/build-web.ts --audit` lists the bytes each package adds. The agent's drawing adds about 27 KB of
it (10 KB brotli). The styles are 41 KB (7.7 KB brotli) and the fonts 450 KB (190 KB brotli). The parts kit is 80
images, 2 MB in all, of which one agent loads about 180 KB (225 KB at most) after `kit/kit.json` (57 KB, 13 KB brotli).

The parts kit lives in `web/kit/`: `kit.json` lists every part with its file, slot, build, sockets, side, silhouette and
sha256, and the kit version each part arrived in. `node ops/figure-kit.ts --lab <the kit's folder>` rebuilds it from the
parts kit's own folder, the one holding its `manifest.json`, `assemble.js` and `parts/`. It copies only parts drawn from
text alone (`source: "original"`) and refuses to copy any other part; it writes each torso's gold core layer smaller
through `cwebp`; and it refuses any change to a part an issued kit version can pick. Each issued version also has a
frozen digest in `kit.json`: 20,000 agents drawn from fixed draft ids by the code as it is, one sha256 per thousand
(`src/figure/frozen.ts`). The tool refuses a rebuild that changes it, and `test/figure-kit.test.ts` holds the code to
it, so neither a new part nor a new rule alters an agent already hired. A refusal writes nothing and leaves no staging
folder. The tool also writes `src/figure/version.ts`, the version new builds are pinned to and the versions that hold
agents (a figure at any other version is refused, and the build sheet draws a new agent), and
`test/fixtures/kit-recipes.json`, the kit's own choices for 500 seeds, which the port is held to.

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
([The public record](verify/public-record.md#caching-cors-and-limits)). An agent's page also allows `img-src 'self'`:
beside each of its twelve most recent hires whose terms carry a figure, it draws that hire's agent small, as inline
SVG of the web build's own images placed by attributes alone (`src/figure/svg.ts`), its core gold while the hire's money
is in. A desk without the web build draws none.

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
  skills, and the draft id and kit version its agent is drawn from. Every value read back is held to what the page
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
`--with-deps` on Linux). Without it every flow is skipped and the command still passes.

```sh
node ops/build-web.ts
node --test test/web-browser.test.ts            # the flows, headless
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
- `test/web-figure.test.ts`: the figure's parts, fittings, labels and state for each kind of build and hire, every
  step's state mapped to its parts, the core lit only when the money is in, a blocked step left hollow, the live line,
  the link (what goes into it, what comes back from it, and that the brief, a job's title and a run's docs address
  never do), and the draft id and kit version that seed the agent, kept through a reload, a link, the quote request
  and back.
- `test/figure-kit.test.ts`: the kit in the repository (original parts only, every file at its hash), the assembler's
  port making the kit's own choices and layouts for 500 seeds (and for 2,000 against the kit's own code with `KIT_LAB`
  set), the kit's rules (hands, hips, proportions, fit, fittings on their mounts) on the first 2,000 orders and on 2,000
  draft ids, the same agent for the same draft at a later kit version, no two of 10,000 pairs of drafts alike and every
  build drawn, each agent under 250 KB, the canvas placing each part where the layout puts it with gold only once the
  money is in, and the record pages' drawing; every agent wearing shoulder guards; and 100 drawn agents kept exactly,
  with the body hash each one's hire claims.
- `test/figures.test.ts`: two hires from one shared link get different agents, two quotes racing for one agent record
  one hire and charge the other nothing, two seeds that draw the same body count as one agent whatever their fittings
  or kit version, a kit version the desk never issued is refused, a seat paid over x402 takes its agent as it is
  recorded, and a hire whose engagement was never recorded frees its agent while one on the record keeps it.
  `test/kit-tool.test.ts` runs `ops/figure-kit.ts` on a stand-in kit and holds it to its refusals, leaving nothing
  behind. `test/seats.test.ts` holds a
  renewal to its seat's agent.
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
- `test/web-browser.test.ts`: the flows in Chromium against the desk on anvil, each hire started from the build sheet.
  Skipped when Playwright's Chromium is not in the local cache; `playwright-core` 1.65.1 uses Chromium 1255.
