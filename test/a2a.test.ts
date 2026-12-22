import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { x402Client } from "@x402/core/client";
import { toClientEvmSigner } from "@x402/evm";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { A2A_PATH, mountA2a } from "../src/a2a.ts";
import { remoteHiring, type Hiring } from "../src/hiring.ts";
import { engagementTypedData } from "../src/registry.ts";
import { fakeDesk, REGISTRY } from "./fake-desk.ts";
import { hireWorld } from "./hire-world.ts";

const buyer = privateKeyToAccount(generatePrivateKey());
const job = () => ({ product: "job", client: buyer.address, title: "Weekly gas report", brief: "A one-page report on median gas for the past week.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 2 * 86_400, reviewer: "council" });
const run = () => ({ product: "run", client: buyer.address, docsUrl: "https://docs.example.com", brief: "Sign up and make a first paid call from the docs.", visibility: "public" });

const BOOM = "00000000-0000-4000-8000-00000000b00b";

function setup(env: Record<string, string> = {}) {
  const desk = fakeDesk({ env });
  const remote = remoteHiring("https://desk.test", desk.fetch);
  const hiring: Omit<Hiring, "quote"> = {
    ...remote,
    async acceptJob(quoteId, signature) {
      if (quoteId === BOOM) throw new Error("request to https://rpc.example/secret-key failed");
      return remote.acceptJob(quoteId, signature);
    },
  };
  const app = new Hono();
  app.post("/v1/quotes", async (c) => {
    const { product } = (await c.req.raw.clone().json()) as { product?: string };
    if (product === "seat") return c.json({ error: "no_agent", detail: "No seat is free right now. Ask again in a few minutes." }, 503);
    return desk.fetch(c.req.raw);
  });
  app.all("/v1/*", (c) => desk.fetch(c.req.raw));
  mountA2a(app, { hiring, publicUrl: "https://desk.test" });
  const rpc = async (body: unknown) => {
    const response = await app.request(A2A_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
    assert.equal(response.status, 200);
    return (await response.json()) as { id: unknown; result?: any; error?: { code: number; message: string } };
  };
  const send = (method: string, parts: unknown[], extra: Record<string, unknown> = {}) => rpc({ jsonrpc: "2.0", id: 7, method, params: { message: { messageId: crypto.randomUUID(), role: method === "SendMessage" ? "ROLE_USER" : "user", parts, ...extra } } });
  return { desk, rpc, send };
}

const sign = (quote: { typedData: { message: Record<string, string> } }) => {
  const m = quote.typedData.message;
  return buyer.signTypedData(engagementTypedData(4663, REGISTRY, { agentId: BigInt(m.agentId!), client: m.client as Hex, provider: m.provider as Hex, start: BigInt(m.start!), end: BigInt(m.end!), termsHash: m.termsHash as Hex, nonce: BigInt(m.nonce!), deadline: BigInt(m.deadline!) }));
};

test("a quote request starts a task whose first artifact is the quote (A2A 1.0)", async () => {
  const { send } = setup();
  const { id, result } = await send("SendMessage", [{ data: job(), mediaType: "application/json" }], { contextId: "c1" });
  assert.equal(id, 7);
  const task = result.task;
  assert.equal(task.contextId, "c1");
  assert.equal(task.status.state, "TASK_STATE_INPUT_REQUIRED");
  assert.equal("kind" in task, false);
  const quote = task.artifacts[0].parts[0].data;
  assert.equal(task.id, quote.quoteId);
  assert.equal(task.artifacts[0].parts[0].mediaType, "application/json");
  assert.equal(quote.typedData.primaryType, "Engagement");
  assert.match(task.status.message.parts[0].text, /data part \{ "signature": "0x…" \}/);
  assert.equal(task.status.message.role, "ROLE_AGENT");
});

test("a signed acceptance continues the job: the task waits for funding and carries the agreement", async () => {
  const { send, rpc } = setup();
  const started = (await send("SendMessage", [{ data: job() }], { contextId: "c2" })).result.task;
  const quote = started.artifacts[0].parts[0].data;
  const signature = await sign(quote);
  const { result } = await send("SendMessage", [{ data: { signature } }], { taskId: started.id, contextId: "c2" });
  assert.equal(result.task.id, started.id, "the same task");
  assert.equal(result.task.status.state, "TASK_STATE_INPUT_REQUIRED");
  assert.match(result.task.status.message.parts[0].text, /Job 77 is open/);
  const funding = result.task.artifacts.find((a: { artifactId: string }) => a.artifactId === "funding").parts[0].data;
  assert.equal(funding.jobId, "77");
  assert.equal(funding.agreement.amount, "10000000");
  assert.match(result.task.metadata.shippedTaskId, /^[0-9a-f-]{36}$/);

  const again = await send("SendMessage", [{ data: { signature } }], { taskId: started.id });
  assert.equal(again.result.task.metadata.shippedTaskId, result.task.metadata.shippedTaskId, "a replayed acceptance is the same hire");

  const got = await rpc({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: started.id } });
  assert.equal(got.result.task.status.state, "TASK_STATE_INPUT_REQUIRED");
  const byDeskId = await rpc({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: result.task.metadata.shippedTaskId } });
  assert.equal(byDeskId.result.task.metadata.shippedTaskId, result.task.metadata.shippedTaskId, "readable by its desk id after a restart");

  const stranger = await send("SendMessage", [{ data: { signature: await privateKeyToAccount(generatePrivateKey()).signMessage({ message: "no" }) } }], { taskId: started.id });
  assert.equal(stranger.result.task.status.state, "TASK_STATE_INPUT_REQUIRED");
  assert.match(stranger.result.task.status.message.parts[0].text, /not the client's/);
});

test("a job with no bond says the agent takes it once the payment lands, at signing and while it waits for funding", async () => {
  for (const [env, bond] of [[{ SA_WORKER_BOND_BPS: "0" }, /The agent takes the job once your payment lands; it posts no bond\./], [{}, /The agent posts its bond once your payment lands\./]] as const) {
    const { send } = setup(env);
    const started = (await send("SendMessage", [{ data: job() }])).result.task;
    assert.match(started.status.message.parts[0].text, bond);
    const quote = started.artifacts[0].parts[0].data;
    const { result } = await send("SendMessage", [{ data: { signature: await sign(quote) } }], { taskId: started.id });
    assert.match(result.task.status.message.parts[0].text, /Job 77 is open/);
    assert.match(result.task.status.message.parts[0].text, bond);
    if (env.SA_WORKER_BOND_BPS) assert.doesNotMatch(JSON.stringify([started.status, result.task.status]), /posts its bond/);
  }
});

test("a run is paid through the task: the requirement comes back as an artifact, the payment in a data part (A2A 0.3)", async () => {
  const { send, rpc, desk } = setup();
  const started = (await send("message/send", [{ kind: "data", data: run() }])).result;
  assert.equal(started.kind, "task");
  assert.equal(started.status.state, "input-required");
  const quote = started.artifacts[0].parts[0].data;
  const signature = await sign(quote);

  const asked = (await send("message/send", [{ kind: "data", data: { signature } }], { taskId: started.id })).result;
  assert.equal(asked.status.state, "input-required");
  assert.match(asked.status.message.parts[0].text, /^Pay over x402: /, "nothing was sent, so nothing was refused");
  const required = asked.artifacts.find((a: { artifactId: string }) => a.artifactId === "payment").parts[0].data;
  assert.equal(required.x402Version, 2);
  assert.equal(required.accepts[0].amount, "2000000");

  const payer = new x402Client();
  registerExactEvmScheme(payer, { signer: toClientEvmSigner(buyer as never), networks: ["eip155:4663"] });
  payer.setSpendControls({ maxAmountPerPayment: false, allowedAssets: [{ network: "eip155:4663", asset: required.accepts[0].asset, maxAmountPerPayment: "2000000" }] });
  const payment = await payer.createPaymentPayload(required);
  const paid = (await send("message/send", [{ kind: "data", data: { signature, payment } }], { taskId: started.id })).result;
  assert.equal(paid.status.state, "working");
  assert.equal(desk.payments.length, 1);
  assert.equal(desk.payments[0]!.authorization.value, "2000000");

  const deskId = paid.metadata.shippedTaskId as string;
  const view = desk.tasks.get(deskId)!;
  Object.assign(view, { state: "delivered", report: `https://desk.test/v1/tasks/${deskId}/report`, envelope: `https://desk.test/v1/tasks/${deskId}/envelope` });
  desk.envelopes.set(deskId, JSON.stringify({ format: "shipped-agents/report-envelope/v1", taskId: deskId, summary: "Signed up and paid once." }));
  const delivered = (await rpc({ jsonrpc: "2.0", id: 2, method: "tasks/get", params: { id: started.id } })).result;
  assert.equal(delivered.status.state, "completed");
  const envelope = delivered.artifacts.find((a: { artifactId: string }) => a.artifactId === "envelope");
  assert.equal(envelope.parts[0].kind, "data");
  assert.equal(envelope.parts[0].data.summary, "Signed up and paid once.");
  assert.match(envelope.parts[1].text, /\/report$/);
});

test("anything else gets told how to ask for a quote", async () => {
  const { send } = setup();
  for (const parts of [[{ text: "Can you build me a website?" }], [{ data: { hello: "world" } }], []]) {
    const { result } = await send("SendMessage", parts);
    assert.equal(result.message.parts.length, 1);
    assert.match(result.message.parts[0].text, /^To get a quote, send a data part/);
    assert.match(result.message.parts[0].text, /https:\/\/desk\.test\/llms\.txt/);
    assert.match(result.message.parts[0].text, /"amount":"<USDG>"/, "the example amount is a placeholder");
  }
});

test("a message that carries a model key is refused, and the key goes no further", async () => {
  const { send, desk } = setup();
  const key = `sk-ant-api03-${"k".repeat(90)}`;
  const { result } = await send("SendMessage", [{ data: { ...job(), modelKey: key } }]);
  assert.match(result.message.parts[0].text, /^A message takes no model key: .* ask for its quote from the web app, the CLI or the client library\./);
  assert.equal(JSON.stringify(result).includes(key), false);
  assert.equal(desk.quotes.size, 0, "nothing was quoted");
  assert.match(result.message.parts[0].text, /A seat renewal may set modelKey to null to run the next month on the desk's key\./);
  // null names no key: a seat renewal that asks for the desk's key goes on to the desk.
  const renewal = await send("SendMessage", [{ data: { product: "seat", client: buyer.address, brief: "Keep notes on new x402 sellers.", agentId: "12", modelKey: null } }]);
  assert.doesNotMatch(JSON.stringify(renewal.result), /takes no model key/);
});

test("a refused quote request says why", async () => {
  const { send } = setup();
  const bad = await send("SendMessage", [{ data: { ...job(), amount: "ten" } }]);
  assert.match(bad.result.message.parts[0].text, /^amount: /);
  assert.match(bad.result.message.parts[0].text, /To get a quote/);
  const busy = await send("SendMessage", [{ data: { product: "seat", client: buyer.address, brief: "Keep notes on new x402 sellers." } }]);
  assert.equal(busy.result.message.parts[0].text, "No seat is free right now. Ask again in a few minutes.");
});

test("malformed calls, unknown methods and unknown tasks get JSON-RPC errors, and a task cannot be cancelled", async () => {
  const { rpc, send } = setup();
  assert.equal((await rpc("{not json")).error?.code, -32700);
  assert.equal((await rpc({ id: 1, method: "SendMessage" })).error?.code, -32600);
  for (const method of ["tasks/resubscribe", "constructor", "__proto__"]) assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method, params: {} })).error?.code, -32601);
  const noParts = await rpc({ jsonrpc: "2.0", id: "x", method: "SendMessage", params: { message: { role: "ROLE_USER" } } });
  assert.deepEqual([noParts.id, noParts.error?.code], ["x", -32602]);
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: crypto.randomUUID() } })).error?.code, -32001);
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: { id: "nope" } })).error?.code, -32001);
  assert.equal((await send("SendMessage", [{ data: { signature: "0x12" } }], { taskId: crypto.randomUUID() })).error?.code, -32001);
  const started = (await send("SendMessage", [{ data: job() }])).result.task;
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "CancelTask", params: { id: started.id } })).error?.code, -32002);

  const original = console.error;
  console.error = () => {};
  try {
    const boom = await send("SendMessage", [{ data: { signature: "0x12" } }], { taskId: BOOM });
    assert.equal(boom.error?.code, -32603);
    assert.doesNotMatch(JSON.stringify(boom), /secret-key/);
  } finally {
    console.error = original;
  }
});

test("a payment the desk could not check because the chain did not answer leaves the task waiting, told to try again, not that the payment was refused", async () => {
  const h = await hireWorld();
  try {
    mountA2a(h.app, { hiring: remoteHiring(h.config.publicUrl, h.fetcher()), publicUrl: h.config.publicUrl });
    const client = await h.client(10_000_000n);
    const before = await h.balance(client.address);
    const send = async (parts: unknown[], extra: Record<string, unknown> = {}) => {
      const response = await h.request(A2A_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "message/send", params: { message: { messageId: crypto.randomUUID(), role: "user", kind: "message", parts, ...extra } } }) });
      return ((await response.json()) as { result: any }).result;
    };
    const started = await send([{ kind: "data", data: { ...run(), client: client.address } }]);
    const signature = await h.sign(client, started.artifacts[0].parts[0].data);
    const asked = await send([{ kind: "data", data: { signature } }], { taskId: started.id });
    const required = asked.artifacts.find((a: { artifactId: string }) => a.artifactId === "payment").parts[0].data;
    const payer = new x402Client();
    registerExactEvmScheme(payer, { signer: toClientEvmSigner(client as never), networks: ["eip155:31337"] });
    payer.setSpendControls({ maxAmountPerPayment: false, allowedAssets: [{ network: "eip155:31337", asset: required.accepts[0].asset, maxAmountPerPayment: "2000000" }] });

    h.chainDown.payer = true;
    let waiting: any;
    try {
      waiting = await send([{ kind: "data", data: { signature, payment: await payer.createPaymentPayload(required) } }], { taskId: started.id });
    } finally {
      h.chainDown.payer = false;
    }
    assert.equal(waiting.status.state, "input-required");
    assert.equal(waiting.status.message.parts[0].text, "The desk could not reach the chain to check your payment. Nothing was charged. Try again in a minute.");
    assert.equal(await h.balance(client.address), before);

    const paid = await send([{ kind: "data", data: { signature, payment: await payer.createPaymentPayload(required) } }], { taskId: started.id });
    assert.equal(paid.status.state, "working");
    assert.equal(before - (await h.balance(client.address)), 2_000_000n);
  } finally {
    await h.stop();
  }
});
