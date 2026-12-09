import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BetaMessage, MessageCreateParamsBase } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { zeroAddress, type Address } from "viem";
import { rulesOnly } from "../ops/scripted.ts";
import { openDesk } from "../src/bin/desk.ts";
import { USDG } from "../src/chain.ts";
import { BASE, chainRegistry } from "../src/chains.ts";
import { configWith, DEV_PRICES, loadConfig, type Config } from "../src/config.ts";
import { silent } from "../src/log.ts";
import { loopDriver, type MessagesApi } from "../src/model.ts";
import { check } from "../src/policy.ts";
import { workerSettings } from "../src/worker.ts";
import { world, type World } from "./anvil.ts";

/** Every setting a desk reads past its config: the run's, the model loop's, the screen's, mail, cards, nets, sends, caps and chains. */
const READ_PAST_CONFIG = [
  "SA_TASK_MAX_INPUT_TOKENS",
  "SA_TASK_MAX_OUTPUT_TOKENS",
  "SA_TASK_MAX_SECONDS",
  "SA_MAX_TOKENS_PER_TURN",
  "SA_COMPACT_AT",
  "SA_METER",
  "SA_WORKERS",
  "SA_DEADLINE_MARGIN_SECONDS",
  "SA_WORK_ATTEMPTS",
  "SA_SEAT_MEMORY_CHARS",
  "SA_NET_MAX_BYTES",
  "SA_NET_TIMEOUT_MS",
  "SA_NET_IDLE_MS",
  "SA_NET_REQUESTS",
  "SA_RECEIPT_TIMEOUT_MS",
  "SA_TX_STUCK_MS",
  "SA_CAPS_TOTAL",
  "SA_DOLLAR_ASSETS",
  "SA_PAY_CHAINS",
  "SA_CHAINS",
];

const client: Address = "0x00000000000000000000000000000000000000c1";
let w: World;
let dir: string;

before(async () => {
  w = await world();
  dir = mkdtempSync(join(tmpdir(), "sa-desk-settings-"));
});

after(() => {
  w?.stop();
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Starts a desk on the config `start` makes of one loaded with settings of its own, none of them in the process, and
 * shows it runs by them: a run stops at their input tokens and time, payments meet their dollar cap, and agents pay
 * on their chains only.
 */
async function runsBySettings(name: string, start: (loaded: Config) => Config) {
  const kept = Object.fromEntries(READ_PAST_CONFIG.map((key) => [key, process.env[key]]));
  for (const key of READ_PAST_CONFIG) delete process.env[key];
  let desk: Awaited<ReturnType<typeof openDesk>> | null = null;
  try {
    const loaded = loadConfig({
      ...DEV_PRICES,
      SA_DEV: "1",
      SA_PAY_CHAINS: "",
      SA_DATA_DIR: join(dir, name),
      SA_CHAIN_ID: "31337",
      SA_RPC_URL: w.url,
      SA_ENGAGEMENT_REGISTRY: w.registry,
      SA_PUBLIC_URL: "http://desk.test",
      SA_IDLE_SEATS: "0",
      // The defaults are 4,000,000 input tokens and two hours: a run held to them would go on past these.
      SA_TASK_MAX_INPUT_TOKENS: "100000",
      SA_TASK_MAX_SECONDS: "600",
      SA_WORK_ATTEMPTS: "1",
      // Five USDG a payment by the asset's own rule, and half a dollar across every stablecoin.
      SA_CAPS: JSON.stringify([{ chainId: 31337, asset: USDG, symbol: "USDG", decimals: 6, perPayment: "5000000", perJob: "20000000", perDay: "50000000" }]),
      SA_DOLLAR_ASSETS: `31337:${USDG}`,
      SA_CAPS_TOTAL: JSON.stringify({ perPayment: "0.5", perJob: "1", perDay: "2" }),
    });
    const config = start(loaded);
    // Every turn reads 60,000 input tokens and takes another note, and never delivers.
    const requests: MessageCreateParamsBase[] = [];
    let turn = 0;
    const api: MessagesApi = {
      stream(params) {
        requests.push(structuredClone(params));
        const id = `toolu_${turn++}`;
        return {
          finalMessage: async () =>
            ({ id: "m", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "tool_use", stop_sequence: null, stop_details: null, container: null, context_management: null, diagnostics: null, usage: { input_tokens: 60_000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null, server_tool_use: null, iterations: null }, content: [{ type: "tool_use", id, name: "notes_write", input: { name: "plan", text: `step ${turn}` } }] }) as unknown as BetaMessage,
        };
      },
    };
    const driver = loopDriver(api, { model: "claude-opus-5-5", effort: "high", maxTokens: 64_000, compactAt: 150_000 });
    desk = await openDesk(config, { webDir: join(dir, "no-web"), logger: silent, scripted: { driver, screen: ({ policy, config }) => rulesOnly(policy, config.env) } });
    const { keys, store, worker } = desk.booted;

    // One agent of the desk's own and one paid run for it, as the worker finds them after a hire.
    const account = keys.loadOrCreate("agent-1");
    store.agents.add({ agent_id: "1", wallet: account.address, key_name: "agent-1", kind: "pool", status: "active" });
    const taskId = randomUUID();
    const quoteId = randomUUID();
    const terms = { format: "shipped-agents/terms/v1", quoteId, product: "run", provider: zeroAddress, agentId: "1", agentWallet: account.address, client, price: { amount: "2000000", asset: USDG, symbol: "USDG", decimals: 6 }, payment: "x402", title: "Run", brief: "Sign up from the docs and make one paid call.", docsUrl: "https://docs.product.test/start", skills: [], deadline: null, seatDays: null, review: null, ownPayees: [], issuedAt: 0, validUntil: 0 };
    store.quotes.add({ id: quoteId, product: "run", agent_id: "1", client, caller: null, terms: JSON.stringify(terms), terms_hash: `0x${randomUUID().replace(/-/g, "").padEnd(64, "0")}`, message: "{}", price: "2000000", expires_at: 0 });
    store.tasks.add({ id: taskId, product: "run", quote_id: quoteId, engagement_id: "1", agent_id: "1", client, job_id: null, payment_key: null, signature: null, parent: null, brief: null, state: "working" });

    const started = Math.floor(Date.now() / 1000);
    await worker.tick();
    await worker.stop();

    // Two turns reach 120,000 input tokens, past the 100,000 the settings allow; the final turns follow, and the run stops.
    assert.equal(requests.length, 4, "two turns to the limit and the two final turns; held to the defaults it runs to its 40-turn limit");
    assert.ok(JSON.stringify(requests[2]).includes("This task has used its 100,000 input tokens."), "the model is told the settings' limit");
    const cutoff = /This run is cut off at (\S+?);/.exec(JSON.stringify(requests[0]))?.[1];
    assert.ok(cutoff, "the prompt names the cutoff");
    const seconds = Date.parse(cutoff!) / 1000 - started;
    assert.ok(seconds >= 595 && seconds <= 610, `cut off 600 seconds in, as the settings say, not the default two hours: ${seconds}`);
    assert.equal(store.tasks.get(taskId)!.state, "failed", "nothing was delivered");
    const end = readFileSync(join(config.dataDir, "transcripts", `${taskId}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { type: string; stop?: string }).find((l) => l.type === "end");
    assert.equal(end?.stop, "budget");

    // The payment cap and the pay chains came from the settings too.
    const { policy, chains, app } = desk.booted;
    const usdg = config.caps.find((r) => r.chainId === 31337 && r.symbol === "USDG")!;
    const dollar = { chainId: 31337, asset: usdg.asset, amount: 1_000_000n, to: client };
    assert.ok(usdg.perPayment >= dollar.amount, "the asset's own rule lets a dollar through");
    assert.throws(() => check(policy, dollar, { job: 0n, day: 0n }, account.address), (e: Error & { code?: string }) => e.code === "over_total_payment_cap", "the settings' half-dollar cap stops it");
    assert.ok(chainRegistry({}).pay.includes(BASE), "unset, agents would pay on Base too");
    assert.ok(!chains.registry!.pay.includes(BASE), "the settings say the home chain only");
    const listed = (await (await app.request("/v1/config")).json()) as { caps: { chainId: number }[] };
    assert.deepEqual([...new Set(listed.caps.map((c) => c.chainId))], [31337], "and the desk offers caps on the home chain only");
  } finally {
    await desk?.booted.worker.stop().catch(() => {});
    desk?.booted.store.close();
    for (const [key, value] of Object.entries(kept)) if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test("a desk started with settings of its own runs by them alone: with none in the process, a run stops at the input tokens and the time its settings allow, payments meet its dollar cap, and agents pay on its chains only", () =>
  runsBySettings("loaded", (config) => config));

test("a desk started from a copy of its config with changes runs by the same settings, which a spread would leave behind", () =>
  runsBySettings("copied", (loaded) => {
    assert.equal(workerSettings({ ...loaded }.env).maxSeconds, 7_200, "a spread runs by the process's settings, here the two-hour default");
    return configWith(loaded, { publicUrl: "http://copy.desk.test" });
  }));
