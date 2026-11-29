# The enclave

Shipped Agents is built to run every agent inside one confidential virtual machine on Phala Cloud. Each agent's
wallet key is created at random inside that machine and is written to disk only in sealed (encrypted) form. For each
agent the machine publishes an evidence document: a hardware-signed statement that this wallet belongs to an agent
running this exact code, on Intel's confidential hardware. Anyone can check it from public data with `shipped-agents
verify <agentId>`.

No release has been deployed yet. The TDX path has run end to end against dstack's simulator, and quote verification
has been tested on real Intel-signed quotes; [The simulator](#the-simulator) below says what that does and does not
show.

This page covers what runs where, what the enclave protects and what it does not, how keys are sealed, what the
evidence document contains, what `verify` checks, and how to check an agent by hand. The release procedure is in
[release.md](release.md).

## Terms

- **TEE** (trusted execution environment): hardware that runs code so the machine's owner cannot read or change it.
- **Intel TDX** (Trust Domain Extensions): Intel's TEE for whole virtual machines. A protected VM is a **TD** (trust
  domain); Phala calls it a **CVM** (confidential VM).
- **dstack**: the open-source OS and services Phala Cloud runs CVMs on. Its **guest agent** answers the app over the
  socket `/var/run/dstack.sock`. dstack 0.6 added a versioned **v1 API**, which this code uses.
- **KMS** (key management service): dstack's service that gives each app its keys, after checking the CVM's attestation
  and asking an authorization policy whether that code may have them.
- **Quote**: a report signed by the CPU's quoting enclave, carrying the TD's measurements and 64 bytes of **report
  data** chosen by the app.
- **MRTD, RTMR0-3**: measurement registers in the quote. MRTD holds the firmware; RTMR0-2 the VM configuration, the
  kernel and its command line; RTMR3 holds dstack's runtime events (app id, compose hash, instance id, OS image, key
  provider).
- **Event log**: the list of everything extended into the registers. Replaying it must give the registers in the quote.
- **App compose**: dstack's `app-compose.json`, which embeds the docker compose file and the CVM's settings. Its sha256
  is the **compose hash**, measured into RTMR3.
- **App id**: the 20-byte identity of a dstack app. With an on-chain KMS it is the address of the app's `DstackApp`
  contract.
- **Collateral**: Intel's signed certificates, revocation lists and TCB data needed to check a quote. Served by Intel's
  **PCS** (Provisioning Certification Service) or a cache of it, a **PCCS**; Phala runs one at `pccs.phala.network`.
- **TCB status**: Intel's verdict on the platform's firmware and microcode, such as `UpToDate` or `OutOfDate`.

## What runs where

| Place | What | Trusted for |
| --- | --- | --- |
| Phala Cloud CVM (`tdx.medium`, dstack OS 0.6.5) | the desk, the agent pool, the worker and the HTTP API (`shipped-agents` service); `dstack-ingress` for TLS on the desk's domain (the release file's `domain`) | keys, sealed notes and the code that uses them |
| dstack KMS | derives the app's keys from its app id and key epochs | releasing keys only to allowed code |
| Base (chain 8453) | the app's `DstackApp` contract: which compose hashes may receive keys | the code allow-list, once on-chain KMS is in use |
| Robinhood Chain (4663) | ERC-8004 identities, the Engagement Registry with each agent's runtime record | the public record |
| Anthropic's API | the model | nothing secret beyond what the task needs |
| Intel | the root of trust for quotes | that the hardware is genuine |

Phala's gateway forwards encrypted traffic for the desk's domain to the CVM; `dstack-ingress` obtains the TLS
certificate inside the CVM with a DNS-01 challenge, so the private key never leaves it.

## What the enclave protects, and what it does not

**It protects:**

- The agents' wallet keys and the desk's key. They are generated inside the CVM, sealed under a key only this app's
  CVMs can obtain from the KMS, and never leave the CVM in the clear. Nobody with access to the host, the disk or the
  network can read them.
- Sealed notes and anything else the agents seal.
- The binding between an agent's wallet and the code it runs: the quote's report data names the agent and its wallet,
  and the measurements name the code.

**It does not protect:**

- **Prompts and what the agent reads.** They go to Anthropic's API over TLS. The model vendor sees them.
- **Anything the agent sends out**: payments, mail, requests to other services.
- **Physical and side-channel attacks on the hardware.** Intel TDX does not defend against an attacker with physical
  access to the machine or against every side channel. Intel publishes advisories for known ones; see the TCB status
  section below.
- **Availability.** The host can stop or delete the CVM. Keys survive only as sealed copies (see backups in
  release.md).
- **Unmeasured inputs.** The encrypted secrets (`SA_ANTHROPIC_API_KEY`, `SA_RPC_URL` and `SA_RPC_URL_<id>`,
  `SA_EMAIL_API_KEY`, `SA_EMAIL_WEBHOOK_SECRET`, `SA_BLOCKED_PAYEES`, `CLOUDFLARE_API_TOKEN`) are not in the compose
  hash. Whoever deploys can replace them. A different RPC can lie about chain state, though it cannot sign or spend; a
  different model key changes who is billed; a different payee list changes which payments are refused.
  Every other setting is written into the measured compose and the desk refuses to boot if it arrives any other way.

Nothing here is unbreakable. Intel's hardware, dstack's code and the KMS are each part of what is trusted.

### Who can run other code against the keys

This decides whether "the operator is kept out" is true.

**With Phala Cloud's KMS (the default, and the mode this code has been tested in).** Phala's backend decides which
compose hashes receive the app's keys, and the workspace that deploys the CVM can push a new compose. So Phala, and
whoever controls the Phala Cloud workspace (the operator), could start code that reads the sealed wallet keys. Phala's notice of 1 June 2026 describes an API
flaw that let an attacker change some CVMs' pre-launch scripts; CVMs on on-chain KMS were outside its scope. In this
mode the evidence still shows exactly which code produced it, but it does not keep the operator out.

**After moving to the on-chain KMS on Base.** Keys go only to compose hashes the app's `DstackApp` contract allows,
and only its owner can add one. With the owner a Safe on Base, every code change is a public Safe transaction calling
`addComposeHash` before the new code can get keys, and anyone can read the allow-list. What stays trusted: the Safe's
signers, who can approve new code (so the operator is constrained only as far as every approval is public and
visible before it takes effect); Phala's 2-of-3 Safe that owns the shared KMS contract and its list of allowed OS
images; and the KMS itself, which runs in its own TEE. Until a deployment has made that move, nothing about it keeps
the operator out. The setup is in release.md.

## Keys and sealing

Each agent's wallet key and the desk's key are random secp256k1 keys from `generatePrivateKey()`. The SDK warns not to
hold assets in keys derived by the KMS, so the derived key is used only to seal.

The sealing key is `getKey("shipped-agents/seal/v1", "secp256k1")` on dstack's v1 API, put through HKDF-SHA256 to an
AES-256-GCM key. dstack's KMS derives it from:

- the KMS root key of a **root epoch**, which Phala rotates (it did on 20 November 2026);
- the **app id**;
- the app's **app epoch**, which the `DstackApp` owner can advance with `advanceAppEpoch`.

The compose hash is not an input. So an upgrade of the same app keeps every sealed file readable, provided the KMS
lets the new compose hash have keys. A new app id (a fresh deployment instead of an update) cannot read anything the
old one sealed.

Every sealed file starts with a header: format version `2`, the root epoch and app epoch (u32, big endian), and a label
such as `key:agent-3` or `note:seat-1:plan`. The whole header is AES-GCM associated data, so a file moved to another
slot, relabelled or given other epochs fails to open. At every boot the enclave walks the data directory, finds files
sealed under older epochs, asks the KMS for those epochs' key explicitly (`getKey(domain, alg, rootEpoch, appEpoch)`)
and re-seals them under the current one. The KMS answers that only while the running compose hash is allowed at the
old epoch too, which release.md covers.

Files are written atomically (temporary file, fsync, rename, fsync of the directory) with mode 0600 in 0700
directories. Decrypted key buffers and the derived AES key are overwritten after use. Node keeps private keys as
strings, which cannot be wiped, so a key loaded for signing stays in the process's memory until it is collected; that
memory is inside the TD.

The data volume also holds the sqlite store (agents, tasks, quotes, ledgers) in the clear. dstack encrypts the whole
data disk with a key bound to the app id and instance, so it is unreadable outside this CVM. Backups seal it (see
release.md).

## Report data

The quote's 64 bytes of report data are the 32-byte value, then the ASCII tag `shipped-agents/<purpose>`, zero-padded:

- `binding`: an agent's `bindingOf(agentId)` from the Engagement Registry, `keccak256(abi.encode(chainId,
  identityRegistry, agentId, agentWallet))`. This is the quote in each evidence document.
- `deliverable`: `keccak256` of a delivered run's deliverable hash and transcript head, in the report a run returns.

The tag keeps a quote made for a deliverable from being presented as an agent's evidence.

## The evidence document

Served at `/agents/<agentId>/evidence.json`. The registry's `runtimeOf(agentId).evidenceHash` is the keccak256 of these
exact bytes; the document is canonical JSON (sorted keys, no whitespace) and is never re-serialized.

| Field | Meaning |
| --- | --- |
| `format` | `shipped-agents/runtime-evidence/v1` |
| `type` | `tdx`, or `dev` for a development runtime with no TEE |
| `chainId`, `identityRegistry`, `agentId`, `agentWallet` | the agent this document is about |
| `binding` | `bindingOf(agentId)` for that wallet |
| `composeHash` | sha256 of `appCompose`; the `measurement` on chain |
| `appId`, `instanceId`, `osImageHash` | what dstack reports, each also measured in RTMR3 |
| `appCompose` | dstack's app compose, verbatim: the image digest, every setting, the CVM flags |
| `vmConfig` | the VM configuration dstack booted with (CPU count, memory, OS image), needed to recompute RTMR0 |
| `quote` | the raw TDX quote, hex |
| `eventLog` | the full event log: boot events for RTMR0-2 and dstack's runtime events for RTMR3, in dstack's JSON form (`imr`, `event_type`, `digest`, `event`, `event_payload`, and for log version 2 `version` and `preimage`) |
| `attestation` | dstack's v1 attestation (MessagePack) that `quote` and `eventLog` were taken from |
| `createdAt` | Unix seconds |

## What `verify` checks

`checkEvidence` in `src/evidence.ts` runs every check that needs no network; `verifyQuote` then checks the quote
against Intel's collateral. Each check passes or fails. What cannot be settled without values the reader supplies is
listed separately as **not checked**, never as passed.

| Check | What it establishes |
| --- | --- |
| `hash` | the document is the one recorded on chain |
| `format`, `subject`, `binding` | it is about this agent and its current wallet |
| `compose` | the app compose hashes to the measurement on chain |
| `quote` | a TDX v4 or v5 quote (TD 1.0, 1.5 or 1.5ex report) signed with ECDSA P-256 |
| `report_data` | the quote carries the binding with the `binding` tag |
| `td_attributes` | no debug mode, no profiling, not migratable, no service TDs, SEPT_VE_DISABLE set |
| `attestation` | the quote, event log and report data equal those inside dstack's attestation |
| `event_log` | every runtime event's digest recomputes from its name and payload (v1: type, name and payload joined by colons, with colons refused in names; v2: SHA-384 of RFC 8785 JSON, with the preimage present and canonical) |
| `boot_log`, `rtmr3` | replaying the log gives RTMR0-2 and RTMR3 in the quote |
| `runtime_events` | RTMR3 logs dstack's boot steps (`app-id`, `compose-hash`, `instance-id`, `os-image-hash`, `key-provider`, `boot-mr-done`, `system-ready`) exactly once each |
| `compose_event`, `app_id`, `instance_id`, `os_image` | the measured values equal the document's |
| `key_provider` | the keys came from a KMS and the compose enables it |
| `images_pinned` | every image in the compose is pinned by `@sha256:` digest |
| `settings_measured` | every desk setting but the secrets is written into the measured compose, and development mode is off |
| `intel` | the quote's signature chain reaches Intel's root, the QE identity holds, the TCB status is accepted |

**Not checked unless the reader pins it** (`Pins` in `src/evidence.ts`, `verifyAgent({ pins })`):

| Item | What to pin |
| --- | --- |
| `allowed` | the compose hashes published with each release, or the `DstackApp` allow-list on Base |
| `app_pinned` | the app id the desk's domain publishes in its `_dstack-app-address` TXT record |
| `kms_pinned` | the KMS's `ca_pubkey` (hex DER), as `GET https://cloud-api.phala.com/api/v1/kms` lists it; for the Base KMS today `3059301306072a8648ce3d020106082a8648ce3d030107034200048bf84f52911056474c207cb50b4e8010d984f8975ea57b8f0c8b17502181c283e93a68a9864ad19f629508cc699f125be3871ec2e26ab0597e5bca4e29b7425f` |
| `os_pinned` | dstack OS image hashes from dstack's releases (0.6.5: `4771a29e03e93f0e2d5e37174cd8bb1112942c9689deb36b16c5df9e183d8623`) |
| `boot_pinned` | MRTD and RTMR0-2 for that image and VM size, computed with `dstack-mr` (RTMR0 depends on CPU count and memory) |

Two more items are always listed: `envs` names the encrypted variables, which are not measured, and `scripts` appears
when the compose carries a pre-launch or init script, whose effects are not measured.

What verification cannot show at all: that the hardware has no undisclosed flaw, that dstack's OS image does what its
source says (it is reproducible from source; building it is the check), and that the model vendor handles prompts as
it says.

### TCB status

| Status | Meaning | Default |
| --- | --- | --- |
| `UpToDate` | the platform has every TCB update Intel has released | accepted |
| `SWHardeningNeeded` | current, with advisories that need software mitigation | accepted, advisories shown |
| `ConfigurationNeeded`, `ConfigurationAndSWHardeningNeeded` | current, but a platform configuration Intel flags | refused |
| `OutOfDate`, `OutOfDateConfigurationNeeded` | a TCB update exists that this platform lacks | refused |
| `TDRelaunchAdvised`, `TDRelaunchAdvisedConfigurationNeeded` | the TD started on an out-of-date TCB; the module was updated since | refused |
| `Revoked` | the platform's keys are revoked | always refused (dcap-qvl throws) |

A reader can widen the list with `verifyQuote(quote, { accept })`. Phala's Trust Center accepts only `UpToDate`.
Phala's TDX nodes report `UpToDate` today under Intel's standard collateral (TCB evaluation 20). Under Intel's early
collateral (evaluation 22) the same nodes are `OutOfDate` (INTEL-SA-01404, -01439, -01442 for the platform; -01314,
-01397, -01419, -01436 for the TDX module), so once evaluation 22 becomes the standard, verification fails until Phala
updates its hosts. That failure is correct: the platform then lacks published fixes.

### Collateral

`verifyQuote` fetches collateral from Phala's PCCS by default, from Intel's PCS with `{ intel: true }`, or from any PCCS
with `{ pccsUrl }`, under one deadline for the whole fetch (20 seconds by default). Intel's TCB info and QE identity are
valid for 30 days from issue (`nextUpdate`); the revocation lists carry their own `nextUpdate`. `fetchCollateral` saves
collateral so a quote can be checked later without the network (`{ collateral, now }`). When the collateral cannot be
fetched, or is outside its validity window, `verifyQuote` throws `CollateralError`: the quote was not judged either
way, and the agent page shows the check as pending. A quote that fails its signature, its QE identity, the debug or
service-TD rules, or the accepted statuses returns `ok: false` with a reason.

Debug TDs are always refused, since the host can read their memory. TDs bound to service TDs are refused too: dstack
uses none, and a migration TD could export the TD's state.

## Verifying an agent by hand

```sh
# The record and the document.
shipped-agents verify <agentId>                         # all checks, with the not-checked list
curl -s https://desk.shippedagents.com/agents/<agentId>/evidence.json -o evidence.json
cast keccak "$(cat evidence.json)"                      # equals runtimeOf(agentId).evidenceHash on 4663

# The quote against Intel's collateral, without this repository's code: dcap-qvl's CLI.
jq -r .quote evidence.json | cut -c3- | xxd -r -p > quote.bin
cargo install dcap-qvl-cli && dcap-qvl verify quote.bin

# The compose hash: sha256 of appCompose exactly as served.
jq -j .appCompose evidence.json | shasum -a 256        # equals composeHash and the RTMR3 compose-hash event

# Report data: the first 32 bytes are bindingOf(agentId) on the Engagement Registry.
```

dstack's own `dstack-verifier` checks the same evidence on its own, including the OS image measurements: run it and
`POST /verify` with `{"attestation": "<the document's attestation, hex without 0x>"}`. Phala's Trust Center
shows the CVM at `https://trust.phala.com/app/<appId>` when the guest agent's port 8090 is opened for it.

## The simulator

dstack's guest-agent simulator answers the guest API from a recorded attestation of a real TDX CVM. Two exist:

- `phala simulator start` downloads simulator 0.5.3 (July 2025). It has no v1 API, so this code cannot run against it.
- The 0.6 simulator is built from dstack's source. It has no macOS build upstream; on a Mac its Linux-only SEV-SNP code
  needs stubbing. The run behind this page used tag v0.6.6 (commit `c87303818753`), built with Rust 1.96.1.

```sh
git clone --depth 1 --branch v0.6.6 https://github.com/Dstack-TEE/dstack.git && cd dstack
# macOS only: gate sev-snp-attest's Firmware and ioctl code behind #[cfg(target_os = "linux")] with stubs that bail.
cargo build --release --manifest-path dstack/Cargo.toml -p dstack-guest-agent-simulator -p mock-attestation
cd sdk/simulator && ../../dstack/target/release/dstack-simulator -c dstack.toml &
DSTACK_SIMULATOR_ENDPOINT=$PWD/dstack.sock npm test     # runs test/enclave.test.ts's simulator test
```

The stock fixture measures a compose other than the `app-compose.json` the simulator serves, so `openEnclave` correctly
refuses it (`dstack's compose hash is not sha256 of the app compose it serves`). To run the whole path:

1. Render a release compose (`ops/release-compose.ts`) and wrap it in an `app-compose.json` (as
   `test/fixtures/dstack/app-compose.json`).
2. `node test/simulator/attestation.ts <stock v1 Attest output> app-compose.json attestation.bin [1|2]` rewrites the
   fixture so RTMR3 measures that compose, in event log version 1 or 2.
3. `dstack-mock-attestation generate --output roots`, then `dstack-mock-attestation serve --config
   roots/tee-simulator.json --output active` for a mock PCCS on port 8088, and set `mock_attestation_seed` from
   `roots/tee-simulator.json` in the simulator's `dstack.toml`. The simulator then signs a fresh quote over the
   rewritten measurements and the requested report data with dstack's mock PKI.

What the simulator run showed: v1 `Attest` returns a MessagePack attestation whose quote and event log equal v0
`GetQuote`'s byte for byte; the event log replays to all four RTMRs; every runtime digest recomputes, for log versions 1
and 2 (version 2 preimages written by dstack itself); the derived key is the same across restarts and for explicit
epochs; `openEnclave({ dev: false })` boots, seals and re-opens keys and serves evidence that passes every check; the
seeded quote verifies against the mock PKI and is refused against Intel's root. `test/fixtures/dstack/` keeps that
evidence.

What it does not show: anything about real hardware. The simulator's measurements come from a recording and its
quotes are signed by a test PKI. Quote verification against Intel was tested separately on two real quotes: Phala's
published production quote (`GET https://cloud-api.phala.com/api/v1/attestations/raw/b920…d6f6`) and the original
quote inside dstack's fixture. Both verify `UpToDate` with collateral from Phala's PCCS and from Intel's PCS, and the
fixture's quote with its report data patched fails its signature, as it should. The measurements of this image on a real
CVM can be checked only after a first deploy (release.md).
