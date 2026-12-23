# Releasing the enclave

A release puts a new image of the desk into the one Phala Cloud CVM that runs every agent. The image is pinned by its
digest, the compose file that names it is measured by dstack and approved on chain before the CVM may receive its keys,
and every agent then records fresh evidence for the new code.

The r1 private desk started on 13 December 2026 with hiring paused and invitations required.
[Verify agent 26970](verify/agent.md) against the r1 measurements. See [Status](status.md).

The r1 compose records `gateway.dstack-prod9.phala.network`. The Base deployment uses the provider's
`gateway.dstack-base-prod9.phala.network` CNAME and a binding for `desk.shippedagents.com`.
Keep the measured r1 file unchanged. Check the domain binding, DNS and TLS after every restart.

Terms are defined in [The enclave](enclave.md#terms). Two more:

- **Release file**: `deploy/releases/<release>/release.json`, the image digest and every non-secret setting for one
  release. `ops/release-compose.ts` turns it and `deploy/docker-compose.template.yml` into that release's
  `docker-compose.yml`.
- **Safe**: a multisig contract wallet. Here, a Safe on Base that owns the app's `DstackApp` contract.

## Who signs what

The **operator** is whoever runs the deployment: the Phala Cloud workspace, the image registry and the DNS zone. The
**Safe** owns the app's `DstackApp` contract on Base, so its signers decide which code may receive the app's keys.

| Step | Who | What |
| --- | --- | --- |
| One-time setup | operator, Safe | the Safe on Base; the `DstackApp` deployment (one transaction); the Phala account and the CVM; DNS for the desk's domain; a scoped Cloudflare token |
| Each release | operator, Safe | the image push, by digest, and the blocked-wallet list (operator); `addComposeHashAtEpoch(N, <hash>)` on `DstackApp` (Safe); `phala deploy --commit` (operator) |
| After a release | Safe | optionally `removeComposeHashAtEpoch(N, <old hash>)` to end rollback at epoch N |
| Key epoch rotation | Safe, operator | `addComposeHashAtEpoch(N+1, <hash>)`, then `advanceAppEpoch(N)` (Safe); a CVM restart (operator) |
| Wallet rotation | operator | `ops rotate`, and the gas it spends: up to five transactions from the agent's wallets and one from the desk |
| Backup | operator | `ops backup`, and where the sealed archive is kept |
| Restore onto a replacement CVM | operator, Safe | a release with `SA_RESTORE=1` (operator); `addComposeHashAtEpoch(N, <hash>)` for it (Safe); `ops restore` (operator) |
| Secrets | operator, Safe | the encrypted variables (operator); changing their *names* changes the compose hash and needs the Safe's approval |

Here N is the current app key epoch. Budget separately for hosting, transaction fees and any wallet funding.
A wallet rotation moves an agent's own balances to its new key.

## The image and the compose file

The `Dockerfile` builds the image in three stages:

| Stage | Base | What it does |
| --- | --- | --- |
| `web` | `node:24.23.0-bookworm-slim`, pinned by digest | installs every dependency from the lockfile with install scripts off, and builds the web app |
| `build` | the same image | installs the production dependencies only, without optional ones and with install scripts off, and copies `src/`, `skills/` and the web build |
| runtime | `gcr.io/distroless/nodejs24-debian12:nonroot`, pinned by digest | the result: no shell and no package manager, running as user 65532, `/data` writable by that user, port 8080, `src/bin/desk.ts` as the command |

`.dockerignore` lets only the package files, `src/`, `skills/`, `catalog/`, `web/` and `ops/build-web.ts` into the
build, and keeps a local `web/dist` out, so the web app in the image is always the one built inside it.

`deploy/docker-compose.template.yml` describes the CVM's two services. It is a template: only the compose file
`ops/release-compose.ts` writes from it is ever deployed.

- **`shipped-agents`**, the desk: the image by digest; a read-only root filesystem; every Linux capability dropped and
  no privilege escalation; a 64 MB `/tmp`; dstack's socket; the `shipped-agents-data` volume at `/data`; a 30-second
  stop grace; a health check on `/health` every 30 seconds after a 120-second start period; and Docker's log files,
  up to five of 10 MB. Its environment holds every setting from the release file as a literal value, and the secrets
  as `${NAME}`, filled from encrypted variables.
- **`dstack-ingress`**, pinned by digest: it answers on port 443 for the release's domain, obtains the TLS certificate
  inside the CVM through a Cloudflare DNS challenge, sets a CAA record for it, and forwards to the desk on port 8080.

Each client's address travels in a PROXY protocol header from the gateway to the ingress and on to the desk, which
reads it only from the network the two services share, so rate limits apply to each client's own address. The
template writes the settings that go with this, `SA_PROXY_PROTOCOL` and `SA_TRUSTED_PROXIES`, itself.

## Secrets

These values are secret, so they reach the CVM as encrypted variables, outside the measured compose:

| Variable | What it is |
| --- | --- |
| `SA_ANTHROPIC_API_KEY` | the model key the agents and the brief review use |
| `SA_ANTHROPIC_API_KEY_BACKUP` | the model keys after the first: one, or up to four separated by commas, used in their order when Anthropic refuses an earlier one ([The desk's model keys](operate/operations.md#the-desks-model-keys)); empty for none. More or fewer keys change the value alone, never the compose hash |
| `SA_RPC_URL` | Robinhood Chain RPC endpoints, which can carry an API key |
| `SA_RPC_URL_<chainId>` | RPC endpoints for each other chain agents pay on, such as `SA_RPC_URL_8453` for Base |
| `SA_EMAIL_API_KEY`, `SA_EMAIL_WEBHOOK_SECRET` | the mail provider's key and webhook secret; empty when the desk has no mail |
| `SA_ALERT_WEBHOOK_SECRET` | the secret, at least 32 characters, that signs each event sent to `SA_ALERT_WEBHOOK_URL`; empty when no alert webhook is set ([Alerts](operate/operations.md#the-alert-webhook)) |
| `SA_BLOCKED_PAYEES` | the payees agents may never pay |
| `SA_BLOCKED_WALLETS` | the wallets the desk takes no work from: the EVM addresses on the US Treasury's SDN list |
| `SA_PINNED` | the sealed pinned settings, in a release that pins holdings or messages or sells a board reward: the release file names their hash, `SA_PINNED_SHA256`, the compose admits `SA_PINNED` only then, and the desk does not start on a value that does not match it ([Pinned holdings and messages](operate/operations.md#pinned-holdings-and-messages)). Such a release adds it to the allowed names and to the prepare command below |
| `SA_RUNNER_SECRET` | the 32 bytes in hex, also held by the test machine, that key the desk's answers to it, in a release that runs workrooms on the test machine (`SA_SHELL_LAUNCHER=runner`): the compose admits it only then. Such a release adds it to the allowed names and to the prepare command below |
| `CLOUDFLARE_API_TOKEN` | `dstack-ingress`'s token for the DNS challenge |

Every deployment sets `SA_BLOCKED_PAYEES`, a comma-separated list of addresses agents may never pay. It may be empty: an
agent may then pay any payee its caps allow. An agent's payment to one of them is refused before anything is signed
(`payee_not_allowed`), a skill that names one as a payee is not loaded or installed, and the catalog refuses a product
that names one. Outside development mode the setting is required: the release compose stops the whole app when the
encrypted variable is not set at all, and the desk refuses to start without it. The list is never written to the compose
file, the logs or any public output.

Every deployment also sets `SA_BLOCKED_WALLETS`, a comma-separated list of wallets the desk takes no work from. A
release sets it to every EVM address on the US Treasury's list of Specially Designated Nationals and Blocked Persons
(the SDN list, which OFAC, the Treasury's Office of Foreign Assets Control, publishes), built again at each release
([Build the blocked-wallet list](#build-the-blocked-wallet-list)). A client on it is refused at quote, at accept and
before a run's or a seat's payment is taken, and a reviewer a job names is refused at quote, each with
`403 wallet_refused` and "This desk does not take work from this wallet" (or "reviewed by this wallet"), before
anything is recorded on chain or charged. The answer names no list and no reason. The desk's log records each refusal
as `desk: refused a wallet` with the wallet, its role and the step, and never prints the list. It is required outside
development mode, as the payee list is, and changes only with the deployment's encrypted variables.

No other encrypted variable may be added. The measured compose admits the secrets in this table and nothing else, each
only on the line of its own name, and the desk refuses to boot on a compose that admits more
([The enclave](enclave.md#what-the-enclave-protects-and-what-it-does-not)).

None of these is in the compose hash, so whoever deploys can change them without the Safe. What that allows is in
[The enclave](enclave.md#what-the-enclave-protects-and-what-it-does-not). At boot the desk refuses to start if any
other setting arrives as an environment variable instead of in the measured compose.

## One-time setup

These steps set up the on-chain key service on Base, where new code gets keys only after the app's Safe approves its
compose hash; [The enclave](enclave.md#who-can-run-other-code-against-the-keys) compares it with Phala Cloud's default
key service.

1. **Safe on Base.** The app contract lives on Base, whatever chain the agents work on, so the Safe that owns it is
   on Base too. Do not transfer the app contract to an address nobody controls: the CVM would be frozen on its current
   code.
2. **First CVM on the on-chain KMS.** Start with a reviewed [release compose](#write-the-release-compose)
   with `SA_PAUSED=1` and `SA_INVITE_ONLY=1`. Build the [blocked-wallet list](#build-the-blocked-wallet-list)
   and prepare all [encrypted variables](#secrets). Keep their values and commit tokens out of logs and Git.

   For a new CVM the pinned CLI (1.3.0) requires a two-stage API request. Its `deploy --prepare-only` switch
   works only with an existing CVM. Prepare with `POST /cvms` without a commit token. Include the allowed
   variable names in `compose_file.allowed_envs`. For the example compose the list is

   ```json
   [
     "SA_ANTHROPIC_API_KEY", "SA_ANTHROPIC_API_KEY_BACKUP", "SA_RPC_URL", "SA_EMAIL_API_KEY",
     "SA_EMAIL_WEBHOOK_SECRET", "SA_ALERT_WEBHOOK_SECRET", "SA_BLOCKED_PAYEES", "SA_BLOCKED_WALLETS",
     "SA_RPC_URL_8453", "CLOUDFLARE_API_TOKEN"
   ]
   ```

   Keep values local until encryption. Require `SA_BLOCKED_WALLETS="${blocked:?}"` and include each listed
   variable exactly once, including empty optional values. Check the following settings during preparation.

   - `--kms base`: key release is governed by the app's own `DstackApp` on Base, not by Phala's backend.
   - `--image dstack-0.6.5`: the code needs dstack's v1 guest API (0.6.0 or later), and 0.6.5 is the image both
     on-chain KMS contracts allow. Never let the image be chosen automatically, and never move to a 0.5.x image: v1
     keys do not exist there and the sealed wallets would not open.
   - `--no-pre-launch-script`: Phala's default script logs in to registries, runs `docker compose pull` and prunes
     images and volumes on every boot. The desk pulls public images by digest and needs none of it.
   - `--no-public-logs`, `--no-public-sysinfo`: the CVM's container logs and system information are not published.
     `public_tcbinfo` stays on so Phala's Trust Center and outside verifiers can read the attestation.
   - Turn on PROXY protocol for port 443: `"port_policy": {"ports": [{"port": 443, "pp": true}]}` in the app compose,
     which is Phala Cloud's "Proxy protocol (pp)" switch on that port (dstack-gateway and guest 0.5.9 or later, which
     dstack-0.6.5 is). It is part of the app compose, so the compose hash covers it. The ingress takes each client's
     address from it and refuses a connection without it.
   - Keep `--fs` at its default (zfs) and never use `--ephemeral-data-disk`, which wipes the data disk on every boot.
   - Exactly one instance: the desk keeps state in sqlite on the data disk and the gateway has no session affinity.

   Verify the returned app compose, its SHA-256 hash, OS image, device, key service and port policy.
   The Safe registers the app with `KmsAuth.deployAndRegisterApp(...)` using the approved hash and device.
   The new contract address is the app ID. At a finalized Base block, check the Safe owns the app,
   the epoch is zero, `allowAnyDevice` is false and the approved hash and device are allowed at that epoch.

   Prepare again with the app ID. Stop on any drift. Verify the app's environment encryption key against
   the trusted KMS signer, then encrypt the variables. Confirm there is no existing instance or pending
   creation for the app. After billing approval, commit once with `POST /cvms` using the exact token,
   app ID and compose hash from that preparation and the encrypted variables. If the result is uncertain,
   check the instance inventory and pending operations before any retry.
3. **DNS for the desk's domain** (the release file's `domain`, `desk.shippedagents.com` here), in Cloudflare with the
   proxy off:
   - `CNAME desk.shippedagents.com -> gateway.<gateway domain>`
   - `TXT _dstack-app-address.desk.shippedagents.com -> <app_id>:443`

   `dstack-ingress` sets a CAA record that only its own Let's Encrypt account (created inside the CVM) may issue for the
   name. The Cloudflare token needs Zone:Read and DNS:Edit on that zone only.
4. **Guest agent port 8090** (Phala dashboard, Domains): open it if outside verifiers and Phala's Trust Center should
   read the attestation directly. The evidence documents carry everything without it.
5. **Pins to publish** once the CVM runs: the app id, the Base KMS's id, the OS image hash, and the MRTD and RTMR0-2
   the first agent's quote shows, checked against `dstack-mr measure -c 2 -m 4G` for dstack 0.6.5's `metadata.json`.
   Readers pass them to `npm run cli -- verify agent <agentId> --pins <file>` or `verifyAgent({ pins })`; [Runtime
   evidence, field by field](verify/evidence.md) says where each value comes from.

## Each release

### The order

Every release goes in one order: pause the desk, publish the packages, deploy the desk, resume.

1. Pause new work: `npm run cli -- ops pause "<reason>"`. Work under way goes on.
2. Publish the npm packages, under a new version, when the release changes anything the CLI, the client library or an
   MCP server ships: run the Publish workflow on `main` with `publish` on, and approve it.
3. Deploy the desk, as the steps below say, and check it with the published CLI: `verify agent` passes every check.
4. Take new work again: `npm run cli -- ops resume`.

The packages go before the desk because they carry the checks a reader runs on its evidence. A published version that
does not know a setting the new compose admits as an encrypted variable fails `settings_measured` on a desk that is in
order, as 0.1.0 does with `SA_ANTHROPIC_API_KEY_BACKUP` and 0.2.0 with `SA_PINNED`. 0.3.0, the first version that
knows both, passes on the desk before the release and after it. It can also offer what the desk still running does not take yet, so the desk is paused
until both are out.

The first desk with Grok commands also needs the 0.5.0 client and CLI. Earlier versions sign ordinary seat
messages only. Check a private seat with `/grok prove` and your own host after deployment. This request returns
a site verification code without contacting Grok. Launch a test only with permission to charge the Grok account.

### Build the image

```sh
git status --short                        # clean tree; build from a fresh worktree of the release commit
export SOURCE_DATE_EPOCH=$(git log -1 --format=%ct)
docker buildx build --platform linux/amd64 --build-arg SOURCE_DATE_EPOCH --provenance=false --sbom=false \
  --output type=image,name=<registry>/shipped-agents:<release>,rewrite-timestamp=true,push=true .
docker buildx imagetools inspect <registry>/shipped-agents:<release>     # the digest to pin
```

`--provenance=false` and `--sbom=false` keep Docker from attaching attestations to the pushed image, so the digest
names the image alone. Build twice from the same commit and compare the digests; if they differ, compare the two
images with `diffoci` before trusting either. CI makes the same check on every change: it builds the image twice from
scratch with these flags, `SOURCE_DATE_EPOCH` and `rewrite-timestamp`, and fails when the two image manifests differ.
Check the runtime before pinning it:

```sh
docker run --rm --read-only --entrypoint /nodejs/bin/node <image>@sha256:<digest> --version     # v24
docker run --rm --read-only --tmpfs /tmp -e SA_DEV=1 -e SA_HOST=0.0.0.0 -e SA_DATA_DIR=/tmp/data -e SA_ENGAGEMENT_REGISTRY=<registry> -p 8080:8080 <image>@sha256:<digest> &
curl -s localhost:8080/health                                          # {"ok":true}
```

In development mode the desk listens on 127.0.0.1 only, so a desk in a container reached through a published port
needs `SA_HOST=0.0.0.0`.

CI builds the image for linux/amd64 on every push to `main` and every pull request. It checks that the image runs Node
and holds the web build, and boots the desk from it read-only in development mode against a local chain: the health,
readiness, record and web routes have to answer, and the desk has to stop cleanly. It does not push the image.

The Release image workflow (`.github/workflows/release-image.yml`) runs the build command above in GitHub Actions, for
a machine without Docker. Start it by hand on `main` with the release's name. It builds the image twice from scratch and
stops, pushing nothing, when the two digests differ. Otherwise it pushes the image to
`ghcr.io/shippedagents/shipped-agents:<release>`, checks that the registry lists the digest it built, and prints
`ghcr.io/shippedagents/shipped-agents:<release>@sha256:<digest>` in its summary: the release file's `image`. The CVM
pulls the image without credentials, so the package has to be public.

### Write the release compose

```sh
mkdir -p deploy/releases/<release>
cp deploy/release.example.json deploy/releases/<release>/release.json    # fill in the digest and settings
node ops/release-compose.ts deploy/releases/<release>/release.json
```

It prints the path of the compose file it wrote and the file's sha256.

The release file names the release, the image by digest, the desk's domain, the gateway's domain and the settings:
`SA_PUBLIC_URL`, `SA_CHAIN_ID`, `SA_ENGAGEMENT_REGISTRY`, `SA_REGISTRY_FROM_BLOCK`, `SA_REVENUE_WALLET`,
`SA_TREASURY`, `SA_OPERATORS`, `SA_DATA_DIR` and `SA_INVITE_ONLY` are required, and so are the four prices,
`SA_PRICE_JOB_MIN`, `SA_PRICE_JOB_MAX`, `SA_PRICE_RUN` and `SA_PRICE_SEAT`, because a release never runs in development
mode. The script writes every setting into the compose as a literal value, adds an `SA_RPC_URL_<chainId>` secret for
each chain the desk knows besides its own (Base, unless `SA_CHAINS` adds more), and refuses:

- an image not pinned by digest, in the release file or anywhere in the template;
- a secret in the release file (it says to pass it as an encrypted variable);
- `SA_DEV`, and an `SA_PUBLIC_URL` that is not https;
- a missing required setting, and any value the desk's own configuration loader rejects;
- a setting the desk does not read ("NAME is not a setting the desk reads.");
- caps, a dollar total, dollar assets or chains the desk's spend policy would refuse at boot, with the policy's own
  message;
- an `SA_DATA_DIR` outside the volume mounted at `/data`, where the sealed keys and the store would not survive a
  restart, and an `SA_PORT` other than 8080, the port the template routes to and checks;
- a setting the template writes itself, such as `SA_TRUSTED_PROXIES`;
- `SA_HOST`: a release leaves it out, so the desk listens on every interface and the ingress reaches it;
- a value with a single quote, a dollar sign, a backslash or a character outside printable ASCII, and any setting the
  compose would read from the environment.

`SA_INVITE_ONLY` says who the release takes new work from: `1`, invited wallets only; `0`, any wallet. A first release
sets `1`. A client wallet not on the desk's invite list then gets `403 not_invited` at a quote, a job's accept and a
paid run or seat, and so does a wallet paying for someone else's run or seat. With it the desk can be open, unpaused,
for an invited client while every other wallet is turned away: invite the client's wallet with `ops invite`, or send a
code made with `ops invite --code`, before `ops resume`. The list is kept in the store, so a release that keeps
`SA_INVITE_ONLY=1` keeps it too; a release with `0` takes work from any wallet and leaves the list as it is for later
([Invite only](operate/operations.md#invite-only)).

Six optional settings decide how a release opens and which jobs it takes:

- `SA_PAUSED`: `1` starts the desk paused. It takes no new quote, accept or paid hire, and work already accepted runs
  to its end. This is how the first release starts closed: check it, then open it with `npm run cli -- ops resume`.
  Leave the setting out of the next release, because with it every start pauses the desk again
  ([Pause new work](operate/operations.md#pause-new-work)).
- `SA_BOND_DAY` sets a rolling 24-hour limit on each agent's job bonds in USDG. The [bond rule](concepts/spend-policy.md)
  frees room early for a confirmed full return on a paid job. The limit must cover at least one bond on the largest
  job the desk quotes, `SA_PRICE_JOB_MAX` times `SA_WORKER_BOND_BPS`, up to `SA_HIRE_BOND_CAP`.
- `SA_HIRE_MIN`: the least a job hire comes to, in USDG, and with it a client may split a hire into parts. One agent
  works every part, so a hire has at most `SA_HIRE_PARTS_PER_AGENT` parts, from 2 to 10 (unset, 10, or as many parts
  at `SA_PRICE_JOB_MIN` as fit in `SA_PRICE_JOB_MAX` if fewer). `SA_PRICE_JOB_MIN` becomes the least a part pays. The
  desk does not start when `SA_HIRE_MIN` is above `SA_PRICE_JOB_MAX`, or when `SA_PRICE_JOB_MAX` holds fewer than two
  parts at `SA_PRICE_JOB_MIN`. Each agent then needs the bond on such a hire in USDG, and `SA_BOND_DAY` room for it.

  A desk that takes hires of 100 USDG or more sets `SA_HIRE_MIN=100` and `SA_PRICE_JOB_MAX` of at least 100. A fixed
  job price, `SA_PRICE_JOB_MIN` and `SA_PRICE_JOB_MAX` both 100, leaves no room for a second part, and the desk does
  not start with it.
- `SA_SUBAGENTS`: how many parts of hires the desk works at once, each by a subagent of its hire's agent, from 1 to 100.
  Unset, one agent works a hire's parts in turn. With it, `SA_SUBAGENT_PARTS` is the most parts one hire has, up to 100,
  and `SA_PRICE_JOB_MIN` is what a part pays at least. The desk does not start without `SA_TASK_MODEL_CAP`,
  `SA_TASK_MODEL_SHARE_BPS` and `SA_HIRE_MODEL_CAP`, the most one hire may use in model, or unless the smallest part's
  share of the price holds one model request of work and two to deliver after it at `SA_SUBAGENT_OUTPUT_TOKENS`. Open
  hires keep what they were quoted with, so these settings can change with such hires open.

  **This release's hires in parts.** It runs Claude Sonnet 5.5 at 8,192 output tokens a request:

  ```sh
  SA_MODEL=claude-sonnet-5-5
  SA_MAX_TOKENS_PER_TURN=8192
  SA_SUBAGENT_OUTPUT_TOKENS=8192
  SA_TASK_MODEL_SHARE_BPS=5000
  SA_HIRE_MODEL_CAP=125
  SA_SUBAGENTS=25
  SA_SUBAGENT_PARTS=100
  ```

  `SA_SUBAGENT_OUTPUT_TOKENS` is at most `SA_MAX_TOKENS_PER_TURN` and is 16,000 when unset, so the desk starts only with
  both at 8192. A part then needs at least 0.97368 USDG of model use (1.94736 on Claude Opus 5.5), and 125 USDG holds 128
  such parts. Half of each part's price goes to model use; on a hire whose parts would take more than 125 USDG together,
  each part keeps the least it needs and they share the rest. The smallest part is `SA_PRICE_JOB_MIN`, which is also the
  least any job costs. Set one of the two:

  - `SA_PRICE_JOB_MIN=5`: a part has 2.50 USDG of model use, and 1.25 on a hire of 100 parts. Briefs are quoted at their
    full 1,500 characters, the hire's and each part's own, in any script. Only characters that each count for many bytes,
    such as ﷺ, can run past it: about 1,190 of them in a brief on a hire of 100 parts, and none on 75 parts or fewer.
  - `SA_PRICE_JOB_MIN=2`: a part has 1.00 USDG of model use, 0.03 above the least it needs. Briefs in plain Latin text are
    quoted at their full length, the hire's and each part's own. In scripts that take more bytes a character, such as
    Chinese, Japanese or accented letters, the hire's brief and a part's own brief together can come to about 1,950
    characters. A longer one is refused at the quote with `brief_over_price`, which tells the client to shorten the
    brief or raise the part's share.

  The fork rehearsal (`npm run rehearse:fork`, scenario `hire-in-parts`) runs a desk at these settings with parts from
  2 USDG: it quotes and refuses the long briefs above, and hires, works, delivers and accepts 100 parts.
  A task's agent counts as one of `SA_WORKERS` however many subagents work for it. Set `SA_MODEL_RPM`, `SA_MODEL_ITPM`
  and `SA_MODEL_OTPM` to what the provider's Console shows for the desk's model: every model request waits until the
  minute has room for it. [Work a hire's parts at the same time](operate/operations.md#work-a-hires-parts-at-the-same-time)
  has the sums and the measurements.

  Accepted with parts missing, such a hire pays the client back their shares of the price. Step one of a hire quoted
  from this release on is in a new format, so tell reviewers who use the CLI or the library to update first.
- `SA_HIRE_BOND_CAP`: the most the agent's bond on one job is, in USDG. With `SA_WORKER_BOND_BPS` at 1000 and this at
  10, the agent's bond on a hire is 10% of the hire, up to 10 USDG. A job accepted before the cap was set or lowered
  posts the bond its terms name, and `SA_BOND_DAY` stretches to hold that one bond.
- `SA_TASK_MODEL_SHARE_BPS`: cost control for jobs. It bounds each job's model spend by the job's price, with
  `SA_TASK_MODEL_CAP` as the ceiling; runs, seats and jobs on a client's own model key keep the cap, and board jobs
  their own model limits. The desk does not start with a value that leaves the smallest job it takes too little for one model request of work and two to
  deliver after it, and does not quote a job whose brief and skills need more than its model budget.

  A job's model budget comes from the settings the desk runs with, not from the terms the client signed. Release a
  change to `SA_TASK_MODEL_CAP` or `SA_TASK_MODEL_SHARE_BPS` with no job open that was accepted under the settings
  before it: pause new work with `npm run cli -- ops pause "<reason>"`, let the open jobs end, release, then
  `npm run cli -- ops resume`.
- `SA_COUNCIL_READS_STEP_ONE`: `1` offers Shipped's council as a job's reviewer, and `/v1/config` then shows
  `council: true`. Set it only once Shipped's council reads step one on this desk: a member signs its read for the
  desk's public address, the one `SA_PUBLIC_URL` names. A council that does not would rule on nothing, and the agent
  would lose its bond to a silence. With it set, the desk does not start unless `SA_PUBLIC_URL` is spelled as the
  council names the desk: a lower-case host, the `xn--` form of a Unicode domain, no default port, no trailing dot and
  no `.` or `..` in the path. The error gives that spelling. Left out, a job names a second wallet of the client's as
  its reviewer.

Spaces and double quotes are allowed, so JSON settings such as `SA_CAPS` and `SA_LIMITS` can be released; a value that
holds a double quote is written single-quoted. Commit the release file and the generated compose.

### Build the blocked-wallet list

```sh
blocked=$(npm run -s blocked-wallets)
```

`ops/blocked-wallets.ts` downloads `SDN.XML`, the SDN list as OFAC publishes it through its Sanctions List Service at
`https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML` (the older address under
`www.treasury.gov/ofac/downloads` redirects there). It takes every EVM address the list's digital currency entries hold,
one followed by a note or a second address included, whichever asset OFAC files it under (ETH, USDT, USDC, ARB, BSC, ETC
and others), since a wallet's key gives it the same address on every EVM chain. It prints them checksummed, once each
and sorted, comma-separated: the value `SA_BLOCKED_WALLETS` takes. The list goes into the shell variable `blocked` and
from there into the CVM's encrypted variables. It is not written to the release file, the compose or the repository.

On stderr it says how many addresses it found, the publication date the file gives, and the file's sha256. The lines
below are an example from one day's list, published 8 December 2026. A later list has its own count, date and hash, so
never compare a run with them:

```text
127 addresses from the SDN list published 12/08/2026.
sha256 cd4d46bc9ffb5a989591ab870a7ffb2a76bab840d8d4d8e7a471a63a475ac3c8  https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML
```

Compare the sha256 of each run with the one the [SDN List page](https://sanctionslist.ofac.treas.gov/Home/SdnList) of
the Sanctions List Service shows for `SDN.XML` that day. The script prints nothing on stdout and exits non-zero, with
one sentence saying why, when the download fails, when the file is not in the format it reads or does not hold the
number of entries its header counts, and when the list has no EVM address. A digital currency entry that holds a `0x`
value and no EVM address, such as one with 39 or 41 hex digits, is left out, and stderr names it. To read a copy
downloaded before, run `npm run -s blocked-wallets -- --file SDN.XML`.

### Approve the compose hash

Use this procedure for an existing CVM. For the first instance, follow [One-time setup](#one-time-setup).

```sh
phala deploy --cvm-id <id> -c deploy/releases/<release>/docker-compose.yml \
  -e SA_ANTHROPIC_API_KEY=... -e SA_ANTHROPIC_API_KEY_BACKUP=... -e SA_RPC_URL=... -e SA_RPC_URL_8453=... \
  -e SA_EMAIL_API_KEY= -e SA_EMAIL_WEBHOOK_SECRET= \
  -e SA_ALERT_WEBHOOK_SECRET= -e SA_BLOCKED_PAYEES=... -e SA_BLOCKED_WALLETS="${blocked:?}" \
  -e CLOUDFLARE_API_TOKEN=... --prepare-only
```

Phala replaces a CVM's encrypted variables as a set, so the command passes every one, as the first deploy does, with the
blocked-wallet list just built. They reach the CVM with the new compose at the commit below.

The command prints the compose hash (sha256 of the `app-compose.json` Phala will boot) and a commit token valid for 14
days. Check the prepared app compose against the reviewed YAML and confirm the app ID, device and key service.
Save the hash as `deploy/releases/<release>/compose-hash.txt`. Read `currentAppEpoch()` on the app's `DstackApp`
on Base. The Safe calls `addComposeHashAtEpoch(N, 0x<hash>)` for that epoch. Before committing the upgrade,
verify the Safe, epoch, hash and device at a finalized block. Keep the token private.

### Deploy

```sh
phala deploy --cvm-id <id> --commit --token <token> --transaction-hash <safe tx>
```

The CVM restarts on the new compose with the same app id, data disk and keys. At boot the desk checks that the compose
hash dstack reports is the sha256 of the app compose it serves, refuses to start if any setting differs from the
measured compose or arrives from the environment instead, and re-seals anything sealed under older key epochs.

### Re-attest every agent

Each agent's evidence names the compose hash it was produced under, so after an upgrade every agent needs fresh
evidence and a new runtime record from the desk (gas only, paid by the desk). The agent pool does this on its own: on
every pass of its loop it renews evidence that names another compose hash than the one running, that is older than 20
days, or whose hash the Engagement Registry does not hold because recording it did not go through. Each agent is
handled on its own: a failure is logged as `pool: agent not attested` and retried on the next pass, and ten minutes of
it raise the `attestation_failing` alert. `npm run cli -- ops attest <agentId>` renews one agent's evidence at once
([Operate a desk](operate/operations.md#renew-an-agents-evidence)). Then check each agent:

```sh
npm run -s cli -- verify agent <agentId> --pins pins.json     # Measurement shows the new compose hash
```

### What earlier packages can check

Packages published before a release keep working with its desk, and the desk serves them the hires export in the
version they read. They take a team hired with one signature for its first seat's hire alone, so they cannot check a
team seat's report or renewal, and `verify ledger` cannot match a team seat's skill loads to its hire. The desk tells
them to update when they renew a team seat. This is why the packages go out first.

### Retire the old hash

Once every agent verifies, the Safe may call `removeComposeHashAtEpoch(N, 0x<old hash>)` to revoke approval
at epoch N. Keep the old hash allowed while rollback is needed. Reports the
old code delivered while it was approved still verify: their `release` check reads the approval at the block of each
report's delivery and says it was removed since. A report it delivered after the removal fails that check.

## Rollback

While the old hash is still allowed: `phala deploy --cvm-id <id> -c deploy/releases/<old>/docker-compose.yml`, then
re-attest every agent. If the old hash was removed, the Safe adds it again first. Sealed files keep their format across
releases, so the old code opens what the new one sealed, unless the new one also moved the keys to a newer epoch: the
old code then asks for the new epoch's key, which works as long as the old hash is allowed at that epoch.

## Key epoch rotation

Rotate the app's key epoch after a suspected leak of a derived key, or on a schedule. Rotation protects what is sealed
afterwards; anything already copied stays readable with the old key, so a suspected leak of wallet keys
also needs a wallet rotation.

1. The Safe allows the running compose hash at the next epoch: `addComposeHashAtEpoch(N + 1, 0x<hash>)`. It stays
   allowed at epoch N, which the desk needs once to open what was sealed there.
2. The Safe calls `advanceAppEpoch(N)` (the argument is the current epoch, so a repeated transaction cannot advance
   twice).
3. Restart the CVM (`phala cvms restart <id>`). At boot the desk asks for the new epoch's key and re-seals every file
   sealed under an older epoch.
4. Optionally the Safe removes the hash from epoch N: `removeComposeHashAtEpoch(N, 0x<hash>)`.

Phala rotates the KMS root epoch itself (it did on 20 November 2026). The desk handles a root rotation the same way at
its next boot, as long as the KMS still serves the old root epoch for this app.

## Wallet rotation

Rotate an agent's wallet when its key may have leaked, or when its sealing key was rotated after a leak:

```sh
npm run -s cli -- ops rotate <agentId> <reason>
```

The desk refuses while the agent has tasks in flight or a delivered job waiting for its reviewer, because those are
bound to the old wallet (409 `busy`), and for a retired agent (409 `retired`). Otherwise it records the new key's name
first, so a rotation cut short finishes with the same key, and expires the agent's open quotes, which name the old
wallet; the agent takes no new work until the rotation is done. Then, reading the chain before each step:

1. creates the new key, sealed, inside the CVM;
2. reads the old key's tokens and ETH on every other chain agents pay on, and stops before anything moves when it
   holds tokens there and too little ETH to send them (409 `needs_gas`, naming the chain, the balances and the ETH to
   send to the old address);
3. transfers the agent's ERC-8004 identity from the old key to the new one (the transfer clears the agent wallet);
4. moves the old key's tokens on Robinhood Chain (USDG, and any other its spending caps cover) to the new key;
5. moves its gas, less the fee for that transfer, when the balance is more than twice that fee;
6. on every other chain agents pay on, moves its tokens and then its ETH the same way (on Base the fee includes the
   L1 data fee);
7. sets the new key as the agent wallet with `setAgentWallet`, signed by the new key itself (EIP-712, domain
   `ERC8004IdentityRegistry` version 1 on chain 4663, valid until 240 seconds after the latest block's time);
8. names the desk as provider again, with the desk's signature, sent from the new key (an owner change clears it);
9. records fresh evidence for the new wallet, which the desk sends;
10. retires the old key, which stays sealed under `keys/retired/` in case funds arrive later.

That is up to five transactions from the agent's wallets on Robinhood Chain, one for each token and one for the ETH on
each other chain where the old key holds them, and one from the desk. The answer lists the steps taken;
[Operate a desk](operate/operations.md#rotate-an-agents-wallet) shows one.

If a step fails, the desk answers 502 `rotation_incomplete` with the reason; run the same command again and it carries
on from the step it reached. Rotation is rehearsed against the live Identity Registry on a fork of Robinhood Chain
(`SA_FORK_TEST=1 npm test`), with a local chain under Base's chain id holding the agent's USDC, and through the
operator route in `npm run rehearse:fork`: on a desk whose agents pay on Base too, and on a working desk while
clients hire the agent.

## Backup and restore

The data volume holds the sealed keys and notes and the sqlite store. dstack's disk encryption is bound to the
instance, so a copy of the raw disk is useless elsewhere; Phala does not document what happens to the disk if the node
fails. Take a backup before and after every release:

```sh
npm run cli -- ops backup --out desk-backup.sealed
```

```text
Wrote a sealed backup of 571195 bytes to desk-backup.sealed.
```

The desk stages the backup on the data volume itself: a `.backup-<random>` folder of hard links to its files, and a
copy of the store from a sqlite read snapshot taken in the same step, so the store and the ledgers are from one
moment. It streams the archive as it seals it under the app's key (format `shipped-agents/backup/v2`: a start frame,
the files in sealed chunks of at most 1 MiB, an end frame) and removes the staging folder when the stream ends. Sealed
files go in as they are; the store and the ledgers are encrypted by the archive itself. The CLI writes the stream to
`<file>.part` with mode 0600 and keeps the file only once the end frame has arrived. The archive opens in any CVM of
the same app whose compose hash the KMS allows at the archive's epochs, so it can be kept anywhere, including off
Phala. [Backups](operate/operations.md#backups) has the details and the log lines.

The release example sets `SA_BACKUP_EVERY` to `86400` (seconds, at least 3600), so the desk takes such an archive every
day and keeps the newest three in `SA_BACKUP_DIR`, which defaults to `backups` in the data directory and has to be on the
`/data` volume. A release that leaves the setting out takes none. The alerts loop raises `backup_stale` when the newest
is older than twice the interval
([Scheduled backups](operate/operations.md#scheduled-backups)). Those copies live on the same volume, so the backups
taken with `ops backup` and kept off the machine are still the ones a lost volume is restored from.

### Restore onto a replacement CVM

A backup is restored into a CVM **of the same app**: a replacement instance under the same `DstackApp`, never a new
app, whose keys differ. The desk restores only when it starts with `SA_RESTORE=1` on an empty data volume, and it then
waits for the backup before it creates any key. `SA_RESTORE` is a measured setting, so the release that sets it is a
release like any other, approved by the Safe.

1. **Write the restore release.** Copy the release file of the code to run, set `"SA_RESTORE": "1"` in its settings
   with `SA_OPERATORS` naming at least one operator wallet (the desk refuses to start without one), and write the
   compose with `node ops/release-compose.ts`.
2. **Approve its compose hash.** Prepare the replacement with the existing app ID. The Safe calls
   `addComposeHashAtEpoch(N, 0x<hash>)` for the current epoch and any earlier app epoch the backup needs.
   Verify the replacement device and compose are allowed at each required epoch before proceeding.
3. **Deploy it to the replacement CVM** with the same [encrypted variables](#secrets), including
   `SA_BLOCKED_PAYEES` and `SA_BLOCKED_WALLETS`. Keep the original instance offline during recovery. The
   desk starts on the empty data volume and waits: `/ready` answers 503 with one failing check, `restore`, and every
   other route answers 503 `restoring`.
4. **Send the backup** from a machine that holds an operator key:

   ```sh
   SHIPPED_AGENTS_URL=https://<the desk's domain> npm run cli -- ops restore desk-backup.sealed
   ```

   The answer is `{"restored": {"at": <when the backup was taken>, "files": <n>}}`. A refused archive answers 400
   `bad_backup` with the reason and leaves the data volume empty, so the desk keeps waiting for a whole one. The desk
   re-seals an archive from older epochs under the current ones, then starts from the restored data with the same
   wallets and agents.
5. **Verify.** `/ready` reports the desk's own checks again, `npm run cli -- ops agents` lists the agents, and
   `ops alerts` shows anything that needs a person. The restore release has its own compose hash, so the pool renews
   every agent's evidence as after any release; then run `npm run -s cli -- verify agent <agentId> --pins pins.json`
   for each agent ([Re-attest every agent](#re-attest-every-agent)).

On a data volume that holds a desk, `SA_RESTORE=1` does nothing and the desk starts as it is. Whether later releases
keep it is the owner's decision; the code allows both:

- **Kept at `1`:** a desk whose data volume is lost waits for a backup instead of starting a fresh desk with new keys,
  wallets and agents.
- **Set back to `0`:** an empty data volume starts a fresh desk. Restoring then needs a release with `SA_RESTORE=1`
  first.

Either change is a release whose compose hash the Safe approves. In development mode, copy `dev-seal.key` into the
new data directory before the desk starts: it is the key that opens the archive, and the archive leaves it out
([Restore a backup](operate/operations.md#restore-a-backup)).
