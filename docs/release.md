# Releasing the enclave

A release puts a new image of the desk into the one Phala Cloud CVM that runs every agent. The image is built and
pinned by its digest; the compose file that names it is generated, measured by dstack and approved on chain before
the CVM may receive its keys; every agent then records fresh evidence for the new code. This page also covers the
one-time setup, rollback, key and wallet rotation, and backups, and says who signs what at each step.

No release has been made yet. Everything below is the procedure for the first one and every one after it.

Terms are defined in [enclave.md](enclave.md#terms). Two more:

- **Release file**: `deploy/releases/<release>/release.json`, the image digest and every non-secret setting for one
  release. `ops/release-compose.ts` turns it and `deploy/docker-compose.template.yml` into that release's
  `docker-compose.yml`.
- **Safe**: a multisig contract wallet. Here, a Safe on Base that owns the app's `DstackApp` contract.

## Who signs what

The **operator** is whoever runs the deployment: the Phala Cloud workspace, the image registry and the DNS zone. The
**Safe** owns the app's `DstackApp` contract on Base, so its signers decide which code may receive the app's keys.

| Step | Who | What |
| --- | --- | --- |
| One-time setup | operator, Safe | the Safe on Base; the `DstackApp` deployment (one transaction, gas a fraction of a cent); the Phala account and the CVM; DNS for the desk's domain; a scoped Cloudflare token |
| Each release | operator, Safe | the image push, by digest (operator); `addComposeHash(<hash>)` on `DstackApp` (Safe); `phala deploy --commit` (operator) |
| After a release | Safe | optionally `removeComposeHash(<old hash>)`, which ends rollback to it |
| Key epoch rotation | Safe, operator | `addComposeHashAtEpoch(N+1, <hash>)`, then `advanceAppEpoch(N)` (Safe); a CVM restart (operator) |
| Wallet rotation | operator | the gas each rotation spends (four transactions from agent wallets) |
| Backup | operator | where the sealed archive is kept |
| Secrets | operator, Safe | the encrypted variables (operator); changing their *names* changes the compose hash and needs the Safe's approval |

Nothing in this procedure moves funds except a wallet rotation, which moves an agent's own balances to its new key.

## One-time setup

1. **Safe on Base.** The app contract lives on Base, whatever chain the agents work on, so the Safe that owns it is
   on Base too. Do not transfer the app contract to an address nobody controls: the CVM would be frozen on its current
   code.
2. **CVM on the on-chain KMS.** Deploy the first release (below) with:

   ```sh
   phala deploy -c deploy/releases/<release>/docker-compose.yml -n shipped-agents \
     --kms base --image dstack-0.6.5 -t tdx.medium --node <node> \
     --no-public-logs --no-public-sysinfo --no-pre-launch-script \
     -e SA_ANTHROPIC_API_KEY=... -e SA_RPC_URL=... -e SA_RPC_URL_8453=... -e SA_EMAIL_API_KEY= -e SA_EMAIL_WEBHOOK_SECRET= \
     -e SA_BLOCKED_PAYEES=... -e CLOUDFLARE_API_TOKEN=... --prepare-only
   ```

   - `--kms base`: key release is governed by the app's own `DstackApp` on Base, not by Phala's backend.
   - `--image dstack-0.6.5`: the code needs dstack's v1 guest API (0.6.0 or later); 0.6.5 is the newest image Phala
     Cloud offers and both on-chain KMS contracts allow (0.6.6 is not allowed yet). Never let the image be chosen
     automatically, and never move to a 0.5.x image: v1 keys do not exist there and the sealed wallets would not open.
   - `--no-pre-launch-script`: Phala's default script logs in to registries, runs `docker compose pull` and prunes
     images and volumes on every boot. The desk pulls public images by digest and needs none of it.
   - `--no-public-logs`, `--no-public-sysinfo`: the workspace gets no container logs. The desk does not log prompts or
     keys, but nothing gains from exposing its logs. `public_tcbinfo` stays on so the Trust Center and outside
     verifiers can read the attestation.
   - Keep `--fs` at its default (zfs) and never use `--ephemeral-data-disk`, which wipes the data disk on every boot.
   - Exactly one instance: the desk keeps state in sqlite on the data disk and the gateway has no session affinity.

   `--prepare-only` prints the compose hash and a commit token. The Safe executes
   `KmsAuth.deployAndRegisterApp(...)` with that hash (Phala's "Multisig and Governance" page has the exact calldata),
   then `phala deploy --commit --token <token> --transaction-hash <tx>`. The app id is the new contract's address.
3. **DNS for the desk's domain** (the release file's `domain`, `desk.shippedagents.com` here), in Cloudflare with the
   proxy off:
   - `CNAME desk.shippedagents.com -> gateway.<gateway domain>`
   - `TXT _dstack-app-address.desk.shippedagents.com -> <app_id>:443`

   `dstack-ingress` sets a CAA record that only its own Let's Encrypt account (created inside the CVM) may issue for the
   name. The Cloudflare token needs Zone:Read and DNS:Edit on that zone only.
4. **Guest agent port 8090** (Phala dashboard, Domains): open it if outside verifiers and Phala's Trust Center should
   read the attestation directly. The evidence documents carry everything without it.
5. **Pins to publish** once the CVM runs: the app id, the Base KMS `ca_pubkey` (in enclave.md), the OS image hash, and
   the MRTD and RTMR0-2 the first agent's quote shows, checked against `dstack-mr measure -c 2 -m 4G` for dstack 0.6.5's
   `metadata.json`. Readers pass them to `verifyAgent({ pins })`.

## Each release

### 1. Build the image by digest

```sh
git status --short                        # clean tree; build from a fresh worktree of the release commit
export SOURCE_DATE_EPOCH=$(git log -1 --format=%ct)
docker buildx build --platform linux/amd64 --build-arg SOURCE_DATE_EPOCH \
  --output type=image,name=<registry>/shipped-agents:<release>,rewrite-timestamp=true,push=true .
docker buildx imagetools inspect <registry>/shipped-agents:<release>     # the digest to pin
```

Build twice from the same commit and compare the digests; if they differ, compare the two images with `diffoci` before
trusting either. Check the runtime before pinning it:

```sh
docker run --rm --read-only --entrypoint /nodejs/bin/node <image>@sha256:<digest> --version     # v24
docker run --rm --read-only --tmpfs /tmp -e SA_DEV=1 -e SA_DATA_DIR=/tmp/data -e SA_ENGAGEMENT_REGISTRY=<registry> -p 8080:8080 <image>@sha256:<digest> &
curl -s localhost:8080/health                                          # {"ok":true}
```

### 2. Write the release compose

```sh
mkdir -p deploy/releases/<release>
cp deploy/release.example.json deploy/releases/<release>/release.json    # fill in the digest and settings
node ops/release-compose.ts deploy/releases/<release>/release.json
```

The script refuses an image without a digest, any secret, `SA_DEV`, values the desk's config loader rejects, and
anything it would leave as `${...}` other than the secrets. Commit the release file and the generated compose.

### 3. Get the compose hash and approve it

```sh
phala deploy --cvm-id <id> -c deploy/releases/<release>/docker-compose.yml --prepare-only
```

It prints the compose hash (sha256 of the `app-compose.json` Phala will boot) and a commit token valid for 14 days.
Save the hash as `deploy/releases/<release>/compose-hash.txt` and commit it. The Safe then calls
`addComposeHash(0x<hash>)` on the app's `DstackApp` (on Base, address = app id). Until it does, the KMS gives the new
code no keys.

### 4. Deploy

```sh
phala deploy --cvm-id <id> --commit --token <token> --transaction-hash <safe tx>
```

The CVM restarts on the new compose with the same app id, data disk and keys. At boot the desk checks that the compose
hash dstack reports is sha256 of the app compose, refuses to start if any setting arrives from the environment instead
of the measured file, and re-seals anything sealed under older key epochs.

### 5. Re-attest every agent

Each agent's evidence names the compose hash it was produced under, so after an upgrade every agent needs fresh
evidence and a new `setRuntime` from the desk (gas only, paid by the desk). Then check:

```sh
shipped-agents verify <agentId>     # for each agent: PASS, measurement = the new compose hash
```

The agent pool does this on its own: it renews evidence that is older than 20 days or that names another compose hash
than the one running (`staleEvidence` in `src/agents.ts`).

### 6. Retire the old hash

Once every agent verifies, the Safe may call `removeComposeHash(0x<old hash>)`. That blocks a rollback to the old code
and stops it from ever receiving keys again. Keep it allowed for as long as a rollback should stay possible.

## Rollback

While the old hash is still allowed: `phala deploy --cvm-id <id> -c deploy/releases/<old>/docker-compose.yml`, then
re-attest every agent. If the old hash was removed, the Safe adds it again first. Sealed files keep their format across
releases, so the old code opens what the new one sealed, unless the new one also moved the keys to a newer epoch: the
old code then asks for the new epoch's key, which works as long as the old hash is allowed at that epoch.

## Key epoch rotation

Rotate the app's key epoch after a suspected leak of a derived key, or on a schedule. Rotation protects what is sealed
afterwards; anything an attacker already copied stays readable with the old key, so a suspected leak of wallet keys
also needs a wallet rotation.

1. The Safe allows the running compose hash at the next epoch: `addComposeHashAtEpoch(N + 1, 0x<hash>)`. It stays
   allowed at epoch N, which the desk needs once to open what was sealed there.
2. The Safe calls `advanceAppEpoch(N)` (the argument is the current epoch, so a repeated transaction cannot advance
   twice).
3. Restart the CVM (`phala cvms restart <id>`). The desk asks for the new epoch's key, re-seals every file and logs how
   many it moved.
4. Optionally the Safe removes the hash from epoch N: `removeComposeHashAtEpoch(N, 0x<hash>)`.

Phala rotates the KMS root epoch itself (it did on 20 November 2026). The desk handles a root rotation the same way at
its next boot, as long as the KMS still serves the old root epoch for this app.

## Wallet rotation

Rotate an agent's wallet when its key may have leaked or when its sealing key was rotated after a leak.
`rotateWallet` in `src/wallets.ts`:

1. creates a new sealed key;
2. transfers the agent's ERC-8004 identity from the old key to the new one (the transfer clears the agent wallet);
3. moves every listed token balance (USDG) and the gas to the new key;
4. sets the new key as agent wallet with `setAgentWallet`, signed by the new key itself (EIP-712, domain
   `ERC8004IdentityRegistry` version 1 on chain 4663, deadline within 5 minutes);
5. names the desk as provider again with the desk's signature (an owner change clears it);
6. records fresh evidence for the new wallet;
7. retires the old key, which stays sealed under `keys/retired/` in case funds arrive later.

Every step reads the chain first, so a rotation cut short finishes when run again. After it, the agent's row in the
store must name the new key and address. It was rehearsed against the live Identity Registry on a fork of Robinhood
Chain (`SA_FORK_TEST=1 npm test`).

## Backup and restore

The data volume holds the sealed keys and notes and the sqlite store. dstack's disk encryption is bound to the instance,
so a copy of the raw disk is useless elsewhere; Phala does not document what happens to the disk if the node fails.

`backup(dataDir, sealer)` in `src/seal.ts` returns one archive sealed under the app's key: sealed files as they are, the
store encrypted inside the archive. It opens in any CVM of the same app whose compose hash the KMS allows, so it can be
kept anywhere, including off Phala. Take it from a consistent copy of the store (`VACUUM INTO` a file in the data
directory first). `restore(archive, emptyDir, sealer, keyFor)` writes it back and re-seals under the current epochs.

To restore after losing the CVM: deploy the same release to a new CVM **of the same app** (`--cvm-id` of a replacement
instance under the same `DstackApp`, never a new app, whose keys differ), restore the archive into the empty data
volume before the desk first starts, then start it.

## Before the first release

The image has not been built and booted on a real CVM yet. Continuous integration builds it for linux/amd64 on every
change and checks the runtime and the web build inside it; the first manual check is step 1's local commands (a build
without `push=true`, `--version`, the development boot and `/health`). The measurements of the image on a real CVM can
be checked only after the first deploy, and the pins in the one-time setup are published from that deploy.
