// What parts worked at once cost the desk in memory and processor time, measured on the worker itself: a hire whose parts
// all run together, against a stand-in for the model's API that streams each reply over HTTP from a process of its own.
//
//   node --disable-warning=ExperimentalWarning ops/measure-parts.ts [parts...] [--kb 600]
//
// Each part reads until its conversation holds `--kb` kilobytes, 600 by default: about 150,000 tokens, where the desk
// compacts a history. All of them then wait on their last request together, and the figures are taken there. Each count
// runs in a fresh process with the heap limit Node sets on a machine with 4 GB. The wait for the provider's rate limits
// is off, so the parts come at the desk as fast as they can. It needs anvil, as the tests do.
import { fork } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";
import Anthropic from "@anthropic-ai/sdk";
import type { Agent } from "../src/agents.ts";
import { claudeDriver } from "../src/model.ts";
import { progressOf } from "../src/subagents/table.ts";
import { createWorker } from "../src/worker.ts";
import { readsOf, withDeeds } from "../test/deeds.ts";
import { hireWorld } from "../test/hire-world.ts";
import { until } from "../test/desk-world.ts";

const flag = (name: string) => (process.argv.includes(name) ? Number(process.argv[process.argv.indexOf(name) + 1]) : null);
const kb = flag("--kb") ?? 600;
const NOTE_KB = 60;
/** What a part pays here: enough that its budget never cuts its conversation short. */
const SHARE = 1_000;
const READS = Math.max(1, Math.round(kb / NOTE_KB) - 1);
const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);

/** The model's stand-in: each part writes a long note, reads it back until its history is full, and delivers once every part is there. */
function serveModel(parts: number) {
  let arrived = 0;
  let open: () => void;
  const all = new Promise<void>((resolve) => (open = resolve));
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const { messages } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages: { role: string }[] };
    const turn = messages.filter((m) => m.role === "assistant").length;
    const last = turn > READS;
    if (last && ++arrived === parts) process.send!("peak");
    if (last) await all;
    const use = turn === 0 ? { name: "notes_write", input: { name: "found", text: "A seller, its price and its source. ".repeat((NOTE_KB * 1024) / 36) } } : last ? { name: "deliver", input: { summary: "Profiled the seller.", body: `${"The seller, what it charges and where that is stated.\n\n".repeat(120)}`, stuck: [] } } : { name: "notes_read", input: { name: "found" } };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (event: { type: string }) => void res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    // About five bytes of the request to a token, most of them read from the cache after the first.
    const read = Math.round(Buffer.concat(chunks).length / 5);
    const usage = { input_tokens: 100, output_tokens: 1, cache_creation_input_tokens: turn ? Math.round(read / 8) : read, cache_read_input_tokens: turn ? Math.round((read * 7) / 8) : 0 };
    send({ type: "message_start", message: { id: `msg_${turn}`, type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage } } as never);
    const block = async (index: number, start: object, kind: string, key: string, text: string) => {
      send({ type: "content_block_start", index, content_block: start } as never);
      const size = Math.max(16, Math.ceil(text.length / 400));
      for (let at = 0; at < text.length; at += size) {
        send({ type: "content_block_delta", index, delta: { type: kind, [key]: text.slice(at, at + size) } } as never);
        if ((at / size) % 20 === 0) await wait(50);
      }
      send({ type: "content_block_stop", index } as never);
    };
    const thought = "Weighing what the sources say about this seller. ".repeat(60);
    await block(0, { type: "thinking", thinking: "", signature: "" }, "thinking_delta", "thinking", thought);
    await block(1, { type: "tool_use", id: `toolu_${turn}_${Math.random().toString(36).slice(2)}`, name: use.name, input: {} }, "input_json_delta", "partial_json", JSON.stringify(use.input));
    send({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: Math.round((thought.length + JSON.stringify(use.input).length) / 5) + 200 } } as never);
    send({ type: "message_stop" });
    res.end();
  });
  process.on("message", (m) => m === "deliver" && open());
  // It ends with the run that started it, however that ends.
  process.on("disconnect", () => process.exit());
  server.listen(0, "127.0.0.1", () => process.send!((server.address() as { port: number }).port));
}

async function measure(parts: number) {
  const model = fork(import.meta.filename, ["--model", String(parts), "--kb", String(kb)], { execArgv: ["--disable-warning=ExperimentalWarning"] });
  const [port] = (await once(model, "message")) as [number];
  const h = await hireWorld({ env: { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000000", SA_HIRE_MIN: "10", SA_HIRE_BOND_CAP: "10", SA_SUBAGENTS: String(parts), SA_TASK_MODEL_CAP: "1000", SA_TASK_MODEL_SHARE_BPS: "10000", SA_HIRE_MODEL_CAP: "1000000", SA_REPORT_READING: "0", SA_REPORT_EDIT: "0", SA_MODEL_RPM: "1000000", SA_MODEL_ITPM: "1000000000", SA_MODEL_OTPM: "1000000000" } });
  const client = await h.client(1_000_000_000_000n);
  const q = await h.quote({ product: "job", client: client.address, title: "Seller scan", brief: "Profile the sellers, each with its price and its source.", amount: String(parts * SHARE), deadline: Math.floor(Date.now() / 1000) + 6 * 3600, reviewer: (await h.client()).address, parts: Array.from({ length: parts }, () => ({ amount: String(SHARE) })), subagents: true });
  const { task } = (await (await h.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await h.sign(client, q) })).json()) as { task: { id: string } };
  await until(() => h.store.tasks.get(task.id)!.state === "awaiting_funds", "the job to open");
  Object.assign(h.jobs.get(h.agentId)!, { get: async (id: string) => ({ id, state: "in_progress", funded: true, escrow: "0" }), owed: async () => "0", evidence: async (id: string) => ({ id, tx: { hash: `0x${"0".repeat(64)}` } }) });
  h.store.tasks.update(task.id, { state: "working" });
  const agent = { id: BigInt(h.agentId), row: h.store.agents.get(h.agentId)!, account: h.agent, shipped: { jobs: h.jobs.get(h.agentId) } } as unknown as Agent;
  const driver = claudeDriver(h.config, new Anthropic({ apiKey: "stand-in", baseURL: `http://127.0.0.1:${port}` }));
  const worker = createWorker({ pause: null, config: h.config, chains: { ...h.chains, reads: readsOf(withDeeds(h)) }, store: h.store, pool: { get: () => agent, all: () => [agent] }, books: h.books, policy: h.policy, enclave: h.enclave, driver, skills: () => ({ prompt: "", active: [] }), products: () => [], hooks: h.desk.hooks, seatGate: () => ({ left: () => 0n, stop: () => null, release: () => {} }) });

  global.gc!();
  const before = process.memoryUsage();
  const cpu = process.cpuUsage();
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  let most = 0;
  const sample = setInterval(() => (most = Math.max(most, process.memoryUsage.rss())), 100);
  const started = Date.now();
  const working = worker.tick();
  await once(model, "message");
  await wait(1_000);
  const peak = process.memoryUsage.rss();
  global.gc!();
  const live = process.memoryUsage();
  model.send("deliver");
  await working;
  clearInterval(sample);
  delay.disable();
  const spent = process.cpuUsage(cpu);
  const done = progressOf(h.store.db, task.id)!;
  const state = h.store.tasks.get(task.id)!.state;
  if (done.delivered !== parts || state !== "delivered") throw new Error(`${done.delivered} of ${parts} parts were delivered, and the task is ${state}.`);
  process.send!({ parts, before: mb(before.rss), peak: mb(Math.max(most, peak)), held: ((live.heapUsed + live.external - before.heapUsed - before.external) / 1024 / 1024 / parts).toFixed(1), cpu: ((spent.user + spent.system) / 1e6 / parts).toFixed(2), slowest: Math.round(delay.max / 1e6), p99: Math.round(delay.percentile(99) / 1e6), seconds: Math.round((Date.now() - started) / 1000) });
  await worker.stop();
  await h.stop();
  model.kill();
  process.exit(0);
}

if (flag("--model") !== null) serveModel(flag("--model")!);
else if (flag("--run") !== null) {
  process.on("disconnect", () => process.exit(1));
  await measure(flag("--run")!);
}
else {
  const counts = process.argv.slice(2).filter((a, i, all) => /^\d+$/.test(a) && all[i - 1] !== "--kb").map(Number);
  console.log(`Each part's conversation grows to about ${kb} KB.`);
  for (const parts of counts.length ? counts : [10, 25, 50, 100]) {
    const child = fork(import.meta.filename, ["--run", String(parts), "--kb", String(kb)], { execArgv: ["--disable-warning=ExperimentalWarning", "--expose-gc", "--max-old-space-size=2048"], env: { ...process.env, NODE_ENV: "production" } });
    const got = await Promise.race([once(child, "message").then(([m]) => m as Record<string, unknown>), once(child, "exit").then(([code]) => Promise.reject(new Error(`${parts} parts: the run ended with ${code}`)))]);
    console.log(`${parts} parts at once: ${got.peak} MB at most, ${got.before} MB before them; ${got.held} MB held for each; ${got.cpu} s of processor time each; event loop late by ${got.p99} ms at the 99th percentile and ${got.slowest} ms at worst; ${got.seconds} s in all.`);
    await once(child, "exit");
  }
}
