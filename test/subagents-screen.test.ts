import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { Hash } from "viem";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { equalParts } from "../src/bin/cli.ts";
import type { Terms } from "../src/quote.ts";
import { createScreen, screenSettings, type Screen } from "../src/screen.ts";
import { deskWorld } from "./desk-world.ts";

const take = { decision: "take", category: "fits", reason: "The work is narrow and checkable.", deliverable: "A profile of each seller with its source.", caps: "cover" };

test("one wallet's unpaid hires of a hundred parts use up its own reviews, and the desk goes on taking other clients' work", async (t) => {
  let screen: Screen;
  let reviews = 0;
  const asked: { pieces: number | null }[] = [];
  const d = await deskWorld({
    env: { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000", SA_HIRE_MIN: "100", SA_HIRE_BOND_CAP: "10", SA_SUBAGENTS: "50", SA_TASK_MODEL_CAP: "40", SA_TASK_MODEL_SHARE_BPS: "5000", SA_HIRE_MODEL_CAP: "250", SA_REPORT_READING: "0", SA_REPORT_EDIT: "0", SA_LIMITS: JSON.stringify({ quoteIp: { burst: 500, perMinute: 500 }, quoteClient: { burst: 500, perMinute: 500 }, openQuotes: 40 }) },
    screen: (terms: Terms, pieces?: readonly Terms[]) => (asked.push({ pieces: pieces?.length ?? null }), screen.screen(terms, pieces)),
  });
  t.after(() => d.stop());
  screen = createScreen({ verifyForecast: null, db: new DatabaseSync(":memory:"), api: { create: async () => (reviews++, { content: [{ type: "text", text: JSON.stringify(take) }], stop_reason: "end_turn" } as unknown as BetaMessage) }, policy: d.policy, settings: screenSettings({}) });
  const agentId = await d.addAgent("pool");
  await d.mint(d.store.agents.get(agentId)!.wallet as `0x${string}`, 500_000_000n);
  let jobs = 0;
  d.jobs.set(agentId, { open: async () => ({ id: String(700 + ++jobs), tx: { hash: `0x${String(jobs).padStart(64, "0")}` as Hash } }) });
  const reviewer = await d.client();
  const brief = (hire: string, n: number) => `${`Profile seller ${n} of ${hire}: what it sells, what it charges, who stands behind it and where each of these is stated. `.repeat(14)}`.slice(0, 1_500);
  const accept = async (who: Awaited<ReturnType<typeof d.client>>, hire: string, subagents: boolean) => {
    const parts = equalParts(subagents ? "500" : "100", subagents ? 100 : 10).map((amount, n) => ({ amount, brief: brief(hire, n) }));
    const q = await d.quote({ product: "job", client: who.address, title: "Seller profiles", brief: "Profile the sellers listed in the parts, each with its sources.", amount: subagents ? "500" : "100", deadline: Math.floor(Date.now() / 1000) + 86_400, reviewer: reviewer.address, parts, ...(subagents ? { subagents: true } : {}) });
    const res = await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(who, q) });
    return [res.status, ((await res.json()) as { error?: string }).error ?? null] as const;
  };

  const one = await d.client(1_000_000_000n);
  const outcomes = [];
  for (let n = 0; n < 8; n++) outcomes.push((await accept(one, `hire ${n}`, true))[0]);
  assert.ok(outcomes[0] === 201 && outcomes.at(-1) === 503, outcomes.join(" "));
  assert.ok(reviews <= 10, `the wallet's ten reviews an hour hold, and it had ${reviews}`);
  assert.ok(asked.every((a) => a.pieces !== null && a.pieces > 1 && a.pieces <= 5), "a hire of a hundred full briefs is read in a handful of pieces");
  assert.equal((await accept(await d.client(1_000_000_000n), "another hire", true))[0], 201, "another client is not held up by it");

  // A hire one agent works in turn is screened piece by piece, as on a desk without subagents.
  asked.length = 0;
  await accept(await d.client(1_000_000_000n), "a hire worked in turn", false);
  assert.ok(asked.length > 1 && asked.every((a) => a.pieces === null), JSON.stringify(asked));
});
