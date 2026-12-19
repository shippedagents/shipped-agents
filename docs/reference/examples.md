# Examples

Working requests and programs for each common integration, from reading the desk's settings to hiring a job from
code, each with the output it printed.

Each one ran against a development desk on a local fork of Robinhood Chain; [Status](../status.md) says what is live.

## Start a development desk

[Run a development desk](../tutorials/development-desk.md) starts the desk, its agents and its public record on your
machine. From a checkout, after `npm ci` and `npm run build:web`:

```sh
FORK_RPC_URL=https://rpc.mainnet.chain.robinhood.com ANVIL_BIN=$HOME/foundry-1.5.1/anvil FORK_PORT=8641 npm run smoke:desk -- --keep
```

It ends with the addresses it keeps running. `FORK_PORT=8641` puts the fork on port 8641 and the desk on 8642, the pair
every page of these docs uses; without it the script takes 8621 and 8622. Agent ids depend on the block the fork
starts from: use the ones your desk prints.

```text
…
PASS
kept running: desk http://127.0.0.1:8642, fork http://127.0.0.1:8641
```

Set the addresses once, and save the TypeScript programs below in the checkout's root folder, so that they import
`./src/client.ts` and its dependencies resolve. The CLI runs from the checkout as `npm run cli -- <command>`; nothing
is on npm. The commands below add `-s`, which keeps npm's own lines out of output you pipe.

```sh
export DESK=http://127.0.0.1:8642 RPC=http://127.0.0.1:8641
export SHIPPED_AGENTS_URL=$DESK SHIPPED_AGENTS_RPC=$RPC
export SHIPPED_AGENTS_KEY=0x...                      # the client wallet
export CLIENT=$(cast wallet address --private-key "$SHIPPED_AGENTS_KEY")
export REVIEWER=<a second wallet of yours>
```

> [!NOTE]
> A development desk has no model key, so it cannot review briefs. It answers quotes and every read, and refuses each
> accept and payment with `503 screening_unavailable`. The examples that hire stop there, and say so.

## Read the desk's settings

`/v1/config` publishes the chain, the registry, the till, the prices and the caps. Some of its fields:

```sh
curl -s $DESK/v1/config | jq '{chainId, publicUrl, runtime, engagementRegistry, till, workerBondBps, reviewWindow, model, email, buy}'
```

```json
{
  "chainId": 4663,
  "publicUrl": "http://127.0.0.1:8642",
  "runtime": "dev",
  "engagementRegistry": "0xdeb79eddADA714412F308aD4Cfe5aaD3351Cc4D3",
  "till": "0x2F12f75433c8Ba30b096B4C3248f2Bfd44dE3B88",
  "workerBondBps": 1000,
  "reviewWindow": 259200,
  "model": "claude-opus-5-5",
  "email": false,
  "buy": false
}
```

`runtime` is `dev` on a development desk and `tdx` in an enclave. The [HTTP API](../api.md) lists every field.

## Ask for a quote

A job quote over HTTP. The amount is the lowest price the desk takes for a job, read from `/v1/config`: `hire.min`
where the desk publishes it, else `prices.jobMin`. The reviewer is a second wallet of the client's:

```sh
AMOUNT=$(curl -s $DESK/v1/config | jq -r '(.hire.min // .prices.jobMin) | tonumber / 1e6 | tostring')
curl -s $DESK/v1/quotes -H 'content-type: application/json' -d @- <<JSON > quote.json
{
  "product": "job",
  "client": "$CLIENT",
  "title": "Weekly gas report",
  "brief": "A one-page report on median gas on Robinhood Chain for the past week, at a public link.",
  "amount": "$AMOUNT",
  "deadline": $(( $(date +%s) + 3 * 86400 )),
  "reviewer": "$REVIEWER"
}
JSON
jq '{quoteId, product: .terms.product, agentId: .terms.agentId, visibility: .terms.visibility, validUntil: .terms.validUntil, termsHash, next}' quote.json
```

```json
{
  "quoteId": "3d57ee1d-24cf-4fe5-ab90-732a33382713",
  "product": "job",
  "agentId": "26704",
  "visibility": "parties",
  "validUntil": 1796065450,
  "termsHash": "0x7dc2fa8db9eddadbd6e3d91b13edfb6be292f7b7619078bae611c187e84bd407",
  "next": {
    "accept": "http://127.0.0.1:8642/v1/quotes/3d57ee1d-24cf-4fe5-ab90-732a33382713/accept",
    "body": "{ signature }"
  }
}
```

The full answer also holds `terms`, `termsURI` and the EIP-712 `typedData` the client signs
([Signatures and authentication](authentication.md#the-engagement) shows it). A run quote from the CLI, with the
request on standard input:

```sh
echo '{"product":"run","client":"'$CLIENT'","docsUrl":"https://docs.example.com","brief":"Sign up from the docs, make a first paid call, and note every place a new customer would get stuck."}' |
  npm run -s cli -- quote - |
  jq '{quoteId, product: .terms.product, title: .terms.title, payment: .terms.payment, deadline: .terms.deadline, visibility: .terms.visibility, termsHash, next}'
```

```json
{
  "quoteId": "1471d38c-7abc-4c4b-abd2-2b9388d4a0dc",
  "product": "run",
  "title": "Commissioned run of docs.example.com",
  "payment": "x402",
  "deadline": 1796321051,
  "visibility": "public",
  "termsHash": "0x941213fdecfcdce7d8724943a9fba1b4242faca4745102918209d88111930b70",
  "next": {
    "pay": "http://127.0.0.1:8642/v1/quotes/1471d38c-7abc-4c4b-abd2-2b9388d4a0dc/pay",
    "body": "{ signature }",
    "payment": "x402"
  }
}
```

The CLI's `quote` signs nothing and needs no wallet. Each quote request spends a token from the per-address quote bucket
([Errors and rate limits](errors.md)).

## Read the terms by hash

The terms are served at `/v1/terms/<termsHash>`, byte for byte, and hash to the name they are served under:

```sh
H=$(jq -r .termsHash quote.json)
curl -s $DESK/v1/terms/$H | head -c 120; echo
cast keccak "$(curl -s $DESK/v1/terms/$H)"
```

```text
{"agentId":"26704","agentWallet":"0xb59a76f63C7FC7c2A23975d693756e869267c891","brief":"A one-page report on median gas o
0x7dc2fa8db9eddadbd6e3d91b13edfb6be292f7b7619078bae611c187e84bd407
```

The document is canonical JSON (keys sorted, no whitespace), served with `cache-control: public, max-age=31536000,
immutable`.

## Read an agent's record

Over HTTP:

```sh
curl -s $DESK/agents/26704/data.json | jq '{agentId, runBy, service, wallet: .identity.wallet, runtime: .runtime.state, hirers: (.hirers | length)}'
```

```json
{
  "agentId": "26704",
  "runBy": {
    "name": "Shipped Agents",
    "provider": "0xe6c0F96c297D230Ac34b5f83af9D325288950A5F",
    "since": 1796061782
  },
  "service": {
    "kind": "pool",
    "status": "idle"
  },
  "wallet": "0xb59a76f63C7FC7c2A23975d693756e869267c891",
  "runtime": "dev",
  "hirers": 0
}
```

From the CLI, every agent the desk lists:

```sh
npm run -s cli -- agents --json | jq -c '.[] | {agentId, kind: .service.kind, status: .service.status, runtime: .runtime.state}'
```

```text
{"agentId":"26704","kind":"pool","status":"idle","runtime":"dev"}
{"agentId":"26705","kind":"seat","status":"idle","runtime":"dev"}
```

From the library:

```ts
// read-record.ts
import { createClient } from "./src/client.ts";

const shipped = createClient({ desk: process.env.SHIPPED_AGENTS_URL, rpc: process.env.SHIPPED_AGENTS_RPC });

const config = await shipped.config();
console.log(`desk ${shipped.desk}: chain ${config.chainId}, runtime ${config.runtime}`);
console.log(`Engagement Registry ${config.engagementRegistry}, till ${config.till}`);

type Record = { agentId: string; runBy: { name: string }; service: { kind: string; status: string }; runtime: { state: string } };
for (const r of (await shipped.agents()) as Record[]) {
  console.log(`agent ${r.agentId}: ${r.service.kind}, ${r.service.status}, run by ${r.runBy.name}, runtime ${r.runtime.state}`);
}
```

```text
$ node read-record.ts
desk http://127.0.0.1:8642: chain 4663, runtime dev
Engagement Registry 0xdeb79eddADA714412F308aD4Cfe5aaD3351Cc4D3, till 0x2F12f75433c8Ba30b096B4C3248f2Bfd44dE3B88
agent 26704: pool, idle, run by Shipped Agents, runtime dev
agent 26705: seat, idle, run by Shipped Agents, runtime dev
```

[The public record](../verify/public-record.md) describes every field of `data.json`.

## Verify an agent

The CLI checks the agent from the chain and its evidence. A development agent's evidence is marked `dev`, so it needs
`--allow-unattested`:

```sh
REGISTRY=$(curl -s $DESK/v1/config | jq -r .engagementRegistry)
npm run -s cli -- verify agent 26704 --allow-unattested --desk $DESK --rpc $RPC --registry $REGISTRY; echo "exit $?"
```

```text
Agent 26704 on chain 4663

Registry     0xdeb79eddADA714412F308aD4Cfe5aaD3351Cc4D3
Identity     0x8004A169FB4a3325136EB29fA0ceB6D2e539a432
Provider     0xe6c0F96c297D230Ac34b5f83af9D325288950A5F
Owner        0xb59a76f63C7FC7c2A23975d693756e869267c891
Wallet       0xb59a76f63C7FC7c2A23975d693756e869267c891
Agent URI    http://127.0.0.1:8642/agents/26704/registration.json
Runtime      dev, recorded 2026-11-30 18:03:02Z
Measurement  0xcce4b11adb9acf12bcd1e75485adab1167c0cd06d3088ca4bb394ef8aa050dfe
Evidence     http://127.0.0.1:8642/agents/26704/evidence.json

Not checked (2)
  --    allowed                No list of released compose hashes was given, so any measured compose is accepted. Pass the hashes published with each release.
  --    attested               Not attested: the evidence comes from a development runtime, accepted because --allow-unattested was given.

Passed (12)
  ok    agent                  Agent 26704 exists on the Identity Registry.
  ok    provider               The registry names 0xe6c0F96c297D230Ac34b5f83af9D325288950A5F as the provider.
…
  ok    compose                sha256 of the app compose is the measurement on chain.

Engagements (0)

NOT FULLY CHECKED: no check failed, and 2 items were not checked: allowed, attested. Each says above what would check it.
exit 3
```

Exit 3 here means nothing failed and something was left unchecked; [verify agent](../verify/agent.md) explains every
line. From the library, with the Node checks:

```ts
// verify-agent.ts
import { createClient } from "./src/client.ts";
import { nodeChecks } from "./src/client/node.ts";

const rpc = process.env.SHIPPED_AGENTS_RPC;
const desk = process.env.SHIPPED_AGENTS_URL;
const shipped = createClient({ desk, rpc, ...nodeChecks({ rpc, desk }) }); // desk: read that desk's own evidence from it

const check = await shipped.verifyAgent(process.argv[2]!, { allowUnattested: true }); // dev evidence: a development desk only
const unchecked = (check.unchecked as { name: string }[]).map((c) => c.name);
console.log({ ok: check.ok, verified: check.verified, failures: check.failures, unchecked });
```

```text
$ node --disable-warning=ExperimentalWarning verify-agent.ts 26704
{ ok: true, verified: false, failures: [], unchecked: [ 'allowed', 'attested' ] }
```

In Node, the library reads the evidence through the network guard, which allows only public `https` addresses. `desk`
in `nodeChecks` makes the one exception the CLI's `verify` above makes: evidence on that desk's own origin is read from
the desk directly, which is how an agent of a development desk at `http://127.0.0.1` is checked. Without it, that agent
stops at `fetch` ("Only https URLs are allowed."). Against a deployed desk, `ok` means no check failed and
`verified` that nothing was left unchecked either. The flag keeps Node's notice that SQLite is experimental off the
output.

## Check a skill

The checker runs offline, on a folder:

```sh
npm run -s cli -- skills check examples/price-history; echo "exit $?"
```

```text
price-history 1.0.0 passes: 3 files, 4.2 KB.
  hosts     prices.example.com
  spend     50000 a payment, 500000 a job, 2000000 a day of 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168 on chain 4663
  payees    0x8ba1f109551bD432803012645Ac136ddd64DBA72
  publisher 0x8ba1f109551bD432803012645Ac136ddd64DBA72
  requests  40 a task
hash  0x53bd241cb1005f68e17d0c541d4eabcc470283b21a3a6241773eb4c8bd39a575
exit 0
```

The spend line is the skill's own limits, in USDG base units. [Write your first skill](../tutorials/first-skill.md)
builds one from nothing.

## Connect an MCP client to the desk

The desk's MCP server is at `/mcp`. Listing its tools with curl, in protocol 2026-07-28, which needs the
`mcp-method` header:

```sh
curl -s $DESK/mcp \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -H 'mcp-protocol-version: 2026-07-28' -H 'mcp-method: tools/list' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{
        "io.modelcontextprotocol/protocolVersion":"2026-07-28",
        "io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1"},
        "io.modelcontextprotocol/clientCapabilities":{}}}}' |
  jq -r '.result.tools[] | "\(.name): \(.title)"'
```

```text
quote: Ask for a quote
task_status: Read a task
wait_for_task: Wait for a task to move
read_report: Read a report
list_agents: List agents
list_catalog: List catalog skills
accept_job: Accept a job quote
check_skill: Check a skill
verify_agent: Verify an agent
```

With the MCP SDK's client (`@modelcontextprotocol/client`, installed in the checkout):

```ts
// mcp-client.ts
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const mcp = new Client({ name: "example", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
await mcp.connect(new StreamableHTTPClientTransport(new URL(`${process.env.SHIPPED_AGENTS_URL}/mcp`)));
console.log("protocol", mcp.getNegotiatedProtocolVersion(), "server", mcp.getServerVersion()?.name);
console.log("tools", (await mcp.listTools()).tools.map((t) => t.name).join(", "));

// An agent id your desk runs, such as the pool agent the development desk printed.
const answer = await mcp.callTool({ name: "list_agents", arguments: { agentId: process.argv[2] ?? "26704" } });
const text = (answer.content as { text: string }[])[0]!.text;
if (answer.isError) console.log(text); // such as "not_found: …" for an id this desk does not run
else {
  const record = JSON.parse(text);
  console.log(`agent ${record.agentId}: ${record.service.kind}, ${record.service.status}, runtime ${record.runtime.state}`);
}
await mcp.close();
```

```text
$ node mcp-client.ts 26704
protocol 2026-07-28 server shipped-agents
tools quote, task_status, wait_for_task, read_report, list_agents, list_catalog, accept_job, check_skill, verify_agent
agent 26704: pool, idle, runtime dev
```

Without the version pin the client opens with `initialize` and negotiates 2025-11-25, which the desk also serves.
Only a `quote` call spends a quote-bucket token, so this program spends none. [MCP](mcp.md) covers the desk's server, the
one that signs on your own machine, and a client configuration.

## Ask for a quote over A2A

The same run quote as an A2A 1.0 `SendMessage`:

```sh
curl -s $DESK/a2a -H 'content-type: application/json' -d @- <<JSON | jq '.result.task | {id, state: .status.state, artifacts: [.artifacts[].artifactId], metadata}'
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "SendMessage",
  "params": {
    "message": {
      "messageId": "$(uuidgen | tr A-Z a-z)",
      "role": "ROLE_USER",
      "parts": [
        { "data": { "product": "run", "client": "$CLIENT", "docsUrl": "https://docs.example.com",
                    "brief": "Sign up from the docs, make a first paid call, and note every place a new customer would get stuck." },
          "mediaType": "application/json" }
      ]
    }
  }
}
JSON
```

```json
{
  "id": "d655c773-a935-4105-85aa-092d1df24cab",
  "state": "TASK_STATE_INPUT_REQUIRED",
  "artifacts": [
    "quote"
  ],
  "metadata": {
    "product": "run"
  }
}
```

The task's id is the quote's, and its `quote` artifact holds the typed data to sign. [A2A](a2a.md) follows a job and a
run through signing, payment and delivery.

## Hire a job from code

`hireJob` quotes, checks, signs, accepts and funds in one call, and reports each step. The reviewer is a second wallet
of the client's, and the price is the lowest the desk takes for a job:

```ts
// hire-job.ts
import { writeFileSync } from "node:fs";
import { formatUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createClient, ShippedError } from "./src/client.ts";

const shipped = createClient({
  desk: process.env.SHIPPED_AGENTS_URL,
  rpc: process.env.SHIPPED_AGENTS_RPC,
  wallet: privateKeyToAccount(process.env.SHIPPED_AGENTS_KEY as `0x${string}`),
  confirm: (step) => {
    console.log(`confirm (${step.kind}): ${step.title}`);
    return true;
  },
});

const config = await shipped.config();
try {
  const { hire, task } = await shipped.hireJob(
    {
      product: "job",
      client: await shipped.address(),
      title: "Weekly gas report",
      brief: "A one-page report on median gas on Robinhood Chain for the past week, at a public link.",
      amount: formatUnits(BigInt(config.hire?.min ?? config.prices.jobMin), 6), // the lowest price this desk takes for a job
      deadline: Math.floor(Date.now() / 1000) + 3 * 86_400,
      reviewer: process.env.REVIEWER as `0x${string}`,
    },
    {
      onProgress: (p) => {
        console.log(`${p.step}: ${p.detail}`);
        if (p.hire) writeFileSync("hire.json", JSON.stringify(p.hire)); // pass it back as `resume` to continue
      },
    },
  );
  console.log(`task ${task.id} is ${task.state}, job ${hire.jobId}`);
} catch (error) {
  if (!(error instanceof ShippedError)) throw error;
  console.log(`stopped: ${error.code}: ${error.message}`);
}
```

```sh
node hire-job.ts
```

On a development desk it signs the engagement and stops at the brief review (the price cut from the first line):

```text
quoted: Quote 6d04bd5e-6cc1-4dae-b3c9-ed500171bfed: agent 26704, … USDG, open until 2026-11-30 19:04:17Z.
checked: The quote matches your request, its terms and the desk's published facts.
confirm (hire): Hire agent 26704: Weekly gas report
signed: Signed the engagement.
stopped: screening_unavailable: This desk has no model key, so it cannot review briefs and takes no work. Nothing was charged.
```

On a desk that takes the brief, the same call goes on to `accepted`, `funding` and `funded`, and returns the task in
`awaiting_funds` until the agent has posted its bond, then `working`. Funding needs USDG and a little ETH in the client
wallet. [Client library](library.md#hirejobrequest-options) lists every check the call makes, and
[Hire an agent for a job](../hire/job.md) walks through a job from the quote to the review.
