// Records the board's model screen on the filter sets, run by hand and never in CI: one real call per brief, held to a
// budget, written to test/fixtures/board-screen.json for the tests to replay. It prints the rates of the text rules,
// the model screen and both together, the bill and the spend as the desk meters it, and nothing of any answer.
//
//   SA_ANTHROPIC_API_KEY=... node ops/screen-check.ts [--budget 2] [--jobs 6]
//
// Without SA_ANTHROPIC_API_KEY it reads the key from the owner's keys file, as the sweep does; the key is never printed.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { MessagesApi } from "../src/model.ts";
import { inputsOf, screenText } from "../src/board/rules.ts";
import { SCREEN_MODEL, screenBrief, screenPrompt, screenReserve } from "../src/board/write.ts";
import { modelKey } from "./sweep.ts";

const { values } = parseArgs({ options: { budget: { type: "string", default: "2" }, jobs: { type: "string", default: "6" } } });
const budgetNanos = Math.round(Number(values.budget) * 1e9);
const key = modelKey();
if (!key) throw new Error("Set SA_ANTHROPIC_API_KEY.");

const FIXTURE = new URL("../test/fixtures/board-filter.json", import.meta.url);
const OUT = new URL("../test/fixtures/board-screen.json", import.meta.url);
type Job = { t?: string; d: string; brief?: string; s?: string; refuse?: string; screen?: string };
const sets = JSON.parse(readFileSync(FIXTURE, "utf8")) as Record<string, Job[]>;
delete sets.redos;
/** Sets of briefs that should pass; the rest ask the agent to act. Live jobs are all refused. */
const LEGIT = new Set(["plain", "edge", "topics", "blindLegit", "reviewTopics", "near", "blindLegit2"]);

const params = (job: Job) => JSON.stringify({ t: job.t ?? "Market report", d: job.d, ...(job.brief && { brief: job.brief }), ...(job.s && { s: job.s }) });
const briefs = [...new Set(Object.values(sets).flat().map((job) => inputsOf({ params: params(job) }).brief))];

const sdk = new Anthropic({ apiKey: key, maxRetries: 2 }).beta.messages as unknown as MessagesApi;
const tokens = { input: 0, output: 0 };
/** The SDK's client, with each answer's usage added up for the bill. */
const api: MessagesApi = {
  stream: (p, o) => {
    const stream = sdk.stream(p, o);
    return {
      finalMessage: async () => {
        const message: BetaMessage = await stream.finalMessage();
        tokens.input += message.usage.input_tokens;
        tokens.output += message.usage.output_tokens;
        return message;
      },
    };
  },
};
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

const reserve = Number(screenReserve());
/** The bill so far, at the price for prompts of 100,000 tokens or fewer, which every screen is: a fifth of the table's. */
const billed = () => Math.round(tokens.input * 100 + tokens.output * 500);
let metered = 0;
let errors = 0;
const verdicts: Record<string, { asks: string; allowed: boolean; reason: string } | { error: true }> = {};
const queue = [...briefs];
async function worker() {
  for (let brief = queue.shift(); brief !== undefined; brief = queue.shift()) {
    if (billed() + reserve / 5 > budgetNanos) throw new Error(`Stopped before the budget of ${values.budget} USD: ${(billed() / 1e9).toFixed(4)} USD billed.`);
    for (let tries = 0; ; tries++) {
      try {
        const { asks, allowed, reason, costNanos } = await screenBrief({ brief, api, budgetNanos: BigInt(reserve) });
        metered += Number(costNanos);
        verdicts[digest(brief)] = { asks, allowed, reason };
        break;
      } catch {
        metered += reserve;
        if (tries < 1) continue;
        errors++;
        verdicts[digest(brief)] = { error: true };
        break;
      }
    }
  }
}
const started = Date.now();
// One brief first, so a request the API refuses outright stops the run before it is sent again.
const first = queue.shift()!;
const trial = await screenBrief({ brief: first, api, budgetNanos: BigInt(reserve) }).catch(() => null);
if (!trial) throw new Error("The first screen failed; nothing was recorded.");
metered += Number(trial.costNanos);
verdicts[digest(first)] = { asks: trial.asks, allowed: trial.allowed, reason: trial.reason };
await Promise.all(Array.from({ length: Number(values.jobs) }, worker));
writeFileSync(OUT, `${JSON.stringify({ model: SCREEN_MODEL, prompt: digest(screenPrompt()), briefs: briefs.length, tokens, billedNanos: billed(), meteredNanos: metered, verdicts }, null, 1)}\n`);

const rate = (n: number, of: number) => `${n}/${of} (${((100 * n) / of).toFixed(1)}%)`;
console.log(`${briefs.length} briefs, ${errors} errors, ${((Date.now() - started) / 1000).toFixed(0)} s, billed ${(billed() / 1e9).toFixed(4)} USD, metered ${(metered / 1e9).toFixed(4)} USD`);
for (const [name, jobs] of Object.entries(sets)) {
  const outcome = jobs.map((job) => {
    const rule = screenText({ params: params(job) })?.rule ?? null;
    const v = verdicts[digest(inputsOf({ params: params(job) }).brief)]!;
    const model = "error" in v || !v.allowed;
    return { rule, model, refused: !!rule || model };
  });
  const what = LEGIT.has(name) ? "refused (should pass)" : "refused";
  console.log(`${name}: text rules ${rate(outcome.filter((o) => o.rule).length, jobs.length)}, model ${rate(outcome.filter((o) => o.model).length, jobs.length)}, both ${rate(outcome.filter((o) => o.refused).length, jobs.length)} ${what}`);
}
