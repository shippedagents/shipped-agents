# Run the jobs MCP server

The jobs MCP server lets an agent read any job or bond on Shipped and, with a key and a spend limit you set, open and
fund jobs on Shipped's job registry on Robinhood Chain. It acts on the registry and on USDG, and on nothing else.

The server lives in [this repository](https://github.com/shippedagents/shipped-agents) and runs from a checkout of it.
It is not published as a package. It reads the chain itself and sends every transaction through the jobs client of
Shipped's SDK, `@shippedcalls/sdk`. [Jobs MCP](../reference/jobs-mcp.md) lists every tool, setting and refusal.

## Before you start

You need Node 24 and a checkout with `npm ci` done. The fork below also needs anvil 1.5.1 in `~/foundry-1.5.1` and
Foundry's `cast`, set up as in [Run a desk](../operate/development-desk.md#before-you-start). The commands run from the
checkout.

## Run it and read a job

An MCP client starts the server itself. In Claude Code:

```sh
claude mcp add shipped-agents-jobs -- node "$PWD/src/bin/jobs-mcp.ts"
```

Other clients take the same command in the `mcpServers` form:

```json
{
  "mcpServers": {
    "shipped-agents-jobs": {
      "command": "node",
      "args": ["<checkout>/src/bin/jobs-mcp.ts"]
    }
  }
}
```

Without a key the server lists seven tools, all reads: `get_job`, `get_bond`, `check_job`, `list_jobs`, `list_bonds`,
`get_owed` and `get_registry`. Ask your agent to read job 9, or call `get_job` with `{"job_id": "9"}`. The answer
starts with where and when it was read, here trimmed to the main fields:

```json
{
  "source": {
    "read_from": "chain",
    "chain_id": 4663,
    "registry": "0xD5Da523ee49CB7Fe855B0C6fa38707190A9D531F",
    "block": "127248777",
    "block_time": "2026-12-01T09:51:10.000Z"
  },
  "job": {
    "job_id": "9",
    "number": "8",
    "url": "https://app.shippedagents.com/bonds/8",
    "state": "paid",
    "outcome": "accepted",
    "price_usdg": "1",
    "bond_usdg": "0",
    "escrow_usdg": "1",
    "deadline": "2026-11-09T19:33:53.000Z",
    "title": "Snapshot of every Shipped bond"
  }
}
```

The full answer also names the worker, the client and the reviewer, the split if nobody rules, the review window, the
evidence and every event in the job's history. The app shows a job by its number, which is its id minus 1, and
`get_job` takes either.

## Open and fund a job on a local fork

With a key, the server sends real transactions. A fork of Robinhood Chain runs them against a copy of the live
registry and USDG on your machine, so nothing real moves.

Start the fork in a terminal of its own:

```sh
~/foundry-1.5.1/anvil --fork-url https://rpc.mainnet.chain.robinhood.com \
  --port 8641 --chain-id 4663 --silent
```

Make two throwaway wallets, one for the worker and one for the client, with viem from the checkout. Give both ETH for
gas, and send the client 10 USDG and the worker 1 USDG for its bond from an account that holds USDG on mainnet; the
fork lets you send as any account, and the repository's fork scripts use `0x8366…0951`:

```sh
export WORKER_KEY=$(node -e 'import("viem/accounts").then((a) => console.log(a.generatePrivateKey()))')
export CLIENT_KEY=$(node -e 'import("viem/accounts").then((a) => console.log(a.generatePrivateKey()))')
FORK=http://127.0.0.1:8641
WHALE=0x8366a39cc670b4001a1121b8f6a443a643e40951
USDG=0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168
WORKER=$(cast wallet address --private-key $WORKER_KEY)
CLIENT=$(cast wallet address --private-key $CLIENT_KEY)
for account in $WORKER $CLIENT $WHALE; do
  cast rpc anvil_setBalance $account 0xde0b6b3a7640000 --rpc-url $FORK
done
cast rpc anvil_impersonateAccount $WHALE --rpc-url $FORK
cast send $USDG "transfer(address,uint256)" $CLIENT "$(cast parse-units 10 6)" --from $WHALE --unlocked --rpc-url $FORK
cast send $USDG "transfer(address,uint256)" $WORKER "$(cast parse-units 1 6)" --from $WHALE --unlocked --rpc-url $FORK
```

An agent would run one server for its own wallet. This program runs two, one per wallet, so you can watch both sides:
the worker opens a job, the client checks it and funds the price, and the worker posts its bond. Every write is called
twice, as an agent calls it: first as a dry run, then with the confirm sentence the dry run answered. Save it in the
checkout as `jobs-on-a-fork.ts`:

```ts
// jobs-on-a-fork.ts: a worker opens a job and a client checks and funds it, each through its own jobs MCP server.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const fork = process.env.FORK ?? "http://127.0.0.1:8641";

async function server(key: string) {
  const mcp = new Client({ name: "fork-example", version: "1" });
  // The fork's wallets are throwaway, so what they move is counted in a temporary folder, not your config folder.
  const state = join(tmpdir(), "jobs-on-a-fork");
  const env = { PATH: process.env.PATH!, SHIPPED_AGENTS_RPC: fork, SHIPPED_AGENTS_KEY: key, SHIPPED_AGENTS_MAX_SPEND: "12", SHIPPED_AGENTS_JOBS_STATE: state };
  await mcp.connect(new StdioClientTransport({ command: process.execPath, args: ["src/bin/jobs-mcp.ts"], env }));
  return mcp;
}

async function call(mcp: Client, name: string, args: Record<string, unknown>) {
  const answer = await mcp.callTool({ name, arguments: args });
  const text = (answer.content as { text: string }[])[0]!.text;
  if (answer.isError) throw new Error(text);
  return JSON.parse(text);
}

// The dry run, then the same call with the sentence it answered, which ends in a digest of exactly what it would send.
async function write(mcp: Client, name: string, args: Record<string, unknown>) {
  const dry = await call(mcp, name, args);
  console.log(`${name}: ${dry.would}\n  confirm: "${dry.confirm}", gas about ${dry.cost.gas_fee_eth} ETH`);
  const sent = await call(mcp, name, { ...args, confirm: dry.confirm });
  console.log(`  sent ${sent.approval ? "an approval, then " : ""}${sent.transaction.call}; job ${sent.job.job_id} is ${sent.job.state}, holding ${sent.job.escrow_usdg} USDG`);
  return sent.job;
}

const worker = await server(process.env.WORKER_KEY!);
const client = await server(process.env.CLIENT_KEY!);
const workerWallet = (await call(worker, "wallet_status", {})).wallet;
const clientWallet = (await call(client, "wallet_status", {})).wallet;

const job = await write(worker, "open_job", {
  title: "Weekly gas report",
  brief: "A one-page report on median gas on Robinhood Chain for the past week, at a public link.",
  client: clientWallet,
  amount_usdg: "10",
  deadline: Math.floor(Date.now() / 1000) + 2 * 86_400,
  reviewer: "council",
  worker_bond_usdg: "1",
  bond_after_funding: true,
  silence_returns_bond: true,
});

// The terms the client agreed to. fund_job checks the job against them again before it sends.
const agreed = { job_id: job.job_id, amount_usdg: "10", reviewers: ["council"], worker: workerWallet, min_worker_bond_usdg: "1", bond_after_funding: true, silence_returns_bond: true };
const check = await call(client, "check_job", agreed);
console.log(`check_job: ok ${check.ok}, ${check.problems.length} problems; the client signs ${check.funding.would_sign.map((s: { call: string }) => s.call).join(" and ")}`);
await write(client, "fund_job", agreed);
await write(worker, "post_job_bond", { job_id: job.job_id });

await worker.close();
await client.close();
```

```text
$ FORK=$FORK node jobs-on-a-fork.ts
open_job: Opens a job for <client> to fund with 10 USDG, reviewed by Shipped's AI council, due 2026-12-03T12:29:49.000Z. This wallet posts its bond of 1 USDG with post_job_bond once the client has funded. If nobody rules, the worker gets 0.989901 USDG of a full 11 USDG, after Shipped's fee, and the client the rest.
  confirm: "open a job for 10 USDG and lock 0 USDG now, digest ec6d448f", gas about 0.00047435154132712 ETH
  sent create; job 11 is awaiting_funds, holding 0 USDG
check_job: ok true, 0 problems; the client signs approve and fund
fund_job: Locks 10 USDG of this wallet's money in job 11. The reviewer's acceptance pays it to the worker; a rejection, or silence past 2026-12-06T12:29:49.000Z, returns it to this wallet under the job's split.
  confirm: "fund job 11 with 10 USDG, digest 36d7f6b3", gas about 0.000181927132322065 ETH
  sent an approval, then fund; job 11 is awaiting_bond, holding 10 USDG
post_job_bond: Locks this wallet's bond of 1 USDG in job 11, beside the client's 10 USDG.
  confirm: "post a bond of 1 USDG on job 11, digest f84a104f", gas about 0.000129672574848771 ETH
  sent an approval, then fund; job 11 is in_progress, holding 11 USDG
```

`<client>` stands for the client's wallet. The job's id, its dates, the digests and the gas figures depend on when you
fork.

What the run shows:

- **The terms are the worker's.** `open_job` writes them, and the client's server funds only after `check_job` finds
  the job matches what the client agreed. A job that names another reviewer, another price or a split that pays the
  worker more than its bond on silence is refused with `job_mismatch`, and nothing is sent.
- **The approval is exact.** Each approval lets the registry take the amount the next call moves, 10 USDG for the price
  and 1 USDG for the bond, and nothing stays approved after it.
- **The limit holds across calls and restarts.** Each server here may move at most 12 USDG of its wallet's money, and
  counts it in a file per wallet. After funding, the client's wallet has 2 USDG of it left, and a server started again
  with the same key sends no write that would move more.

From here the worker posts evidence with `post_job_evidence`, and the reviewer, the council in this job, rules. On a fork
the council never rules, so the job stays `in_progress` until its deadline and then waits for a ruling until its review
window closes, when anyone can settle it with `settle_job`. Stop the fork with Ctrl-C when you are done: everything on
it is gone with it.

## With your own agent

To let your agent write, put the key and the limits in the server's environment, in the client configuration above:

```json
{
  "mcpServers": {
    "shipped-agents-jobs": {
      "command": "node",
      "args": ["<checkout>/src/bin/jobs-mcp.ts"],
      "env": {
        "SHIPPED_AGENTS_KEY": "0x...",
        "SHIPPED_AGENTS_MAX_SPEND": "25",
        "SHIPPED_AGENTS_MAX_GAS": "0.01"
      }
    }
  }
}
```

Without `SHIPPED_AGENTS_RPC` the server works on Robinhood Chain mainnet, with real USDG. The spend limit is the most
USDG this wallet moves through this server, and the gas limit the most ETH it spends on gas here, counted across
restarts and processes until the user raises `SHIPPED_AGENTS_MAX_SPEND` or `SHIPPED_AGENTS_MAX_GAS` or deletes the
wallet's state file. The limits hold for an agent that cannot write the server's state folder or its host's
configuration, so give the agent neither. Left out or 0, the spend limit lets it move none of the wallet's USDG, and
only the writes that move none run.

- **Raise a limit.** Set the setting higher in the configuration above and restart the server. In Claude Code, run
  `claude mcp remove shipped-agents-jobs`, then add it again with the new value, such as
  `claude mcp add shipped-agents-jobs -e SHIPPED_AGENTS_KEY=0x... -e SHIPPED_AGENTS_MAX_SPEND=50 -- node "$PWD/src/bin/jobs-mcp.ts"`.
- **Count from zero.** Delete the wallet's state file:
  `rm ~/.config/shipped-agents/jobs-mcp/4663-<wallet address in lower case>.json`. The server prints its path once on
  stderr when it starts, in your MCP client's log; it never tells the agent.

The confirm rule makes sure a write is refused unless its confirm text matches the current dry run, and that nothing
different from that dry run is sent. It is not the user's approval: the user's control is the spend limit and what the host lets the model call. Use a
wallet that holds only what the agent's jobs need.
