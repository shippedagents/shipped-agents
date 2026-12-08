import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { serve, type ServerType } from "@hono/node-server";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { tool } from "./anvil.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";

/**
 * The authentication reference's shell examples, run as a reader would run them, against a desk reached at an address
 * other than its public one, as through a gateway: each signs the Desk line the desk checks, or the desk refuses it.
 */
const page = readFileSync(join(import.meta.dirname, "..", "docs", "reference", "authentication.md"), "utf8");
const signing = [...page.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((block) => block.includes("cast wallet sign"));

let h: HireWorld;
let server: ServerType;
let reached = "";

before(async () => {
  h = await hireWorld();
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch: h.app.fetch, hostname: "127.0.0.1", port: 0 }, (info) => resolve(info.port));
  });
  reached = `http://127.0.0.1:${port}`;
});
after(() => {
  server?.close();
  h?.stop();
});

// Not execFileSync: the desk answering curl runs in this process, so the shell must not block it.
const run = async (block: string, env: Record<string, string>) => (await promisify(execFile)("sh", ["-c", block], { env: { PATH: `${dirname(tool("cast"))}:${process.env.PATH}`, ...env }, encoding: "utf8", timeout: 60_000 })).stdout;

test("the documented cast and curl examples sign what the desk checks, through an address other than its public one", async () => {
  assert.equal(signing.length, 2, "the report read and the hires list");
  assert.notEqual(reached, h.config.publicUrl);
  const key = generatePrivateKey();
  const client = privateKeyToAccount(key);
  const reviewer = privateKeyToAccount(generatePrivateKey());
  const q = await h.quote({ product: "job", client: client.address, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 3 * 86_400, reviewer: reviewer.address });
  const id = randomUUID();
  h.store.tasks.add({ id, product: "job", quote_id: q.quoteId, engagement_id: "1", agent_id: h.agentId, client: client.address, job_id: "42", payment_key: null, signature: null, parent: null, brief: null, state: "working" });
  await h.deliver(id);
  // The job's acceptance is on chain and the worker has released its report, as it does when it reads one.
  h.store.tasks.update(id, { released_at: Math.floor(Date.now() / 1000) });

  const report = JSON.parse(await run(signing[0]!, { SHIPPED_AGENTS_KEY: key, TASK: id, DESK: reached })) as { format?: string; deliverable?: { taskId: string } };
  assert.deepEqual([report.format, report.deliverable?.taskId], ["shipped-agents/report/v1", id], "the desk accepted the read proof");
  const hires = JSON.parse(await run(signing[1]!, { SHIPPED_AGENTS_KEY: key, SHIPPED_AGENTS_URL: reached })) as { error?: string };
  assert.equal(hires.error, undefined, JSON.stringify(hires));

  // A client built before the Desk line signs the read proof without it. The changelog states what the desk answers.
  const at = Math.floor(Date.now() / 1000);
  const old = await fetch(`${reached}/v1/tasks/${id}/report`, { headers: { "x-wallet": client.address, "x-wallet-at": String(at), "x-wallet-signature": await client.signMessage({ message: `Shipped Agents\nRead task ${id}\nAt ${at}` }) } });
  const refused = `${old.status} ${((await old.json()) as { error: string }).error}`;
  assert.equal(refused, "401 bad_signature");
  const changelog = readFileSync(join(import.meta.dirname, "..", "CHANGELOG.md"), "utf8").replace(/\s+/g, " ");
  assert.ok(changelog.includes(`refuses a message without it with \`${refused}\`. A client from an earlier version`), "the changelog says how a client from before the Desk line is refused");
  assert.ok(changelog.includes("(docs/reference/authentication.md)"), "and where the formats to sign are");
});
