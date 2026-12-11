// The editing pass: once the code rules and the reading have taken a run's findings report, one call to the model
// rewrites the summary and each finding's text for how the report reads, and nothing else. It may delete and reorder
// freely; it may replace words only to take out a claim the record does not show or a sentence about the sender, and
// then only with words that part or the record already has, or put a noun phrase from the same part in place of a
// pronoun a reader cannot place. The desk keeps the edit only when it brings in no fact
// and no word from outside, and the code rules find nothing in it they did not find before; otherwise, or when the
// call fails, the report goes out as the run delivered it. One summary over the rules' length gets one more try. The
// parts go to the model masked as the report masks them, so a kept edit is already masked.
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { BetaMessage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { z } from "zod";
import { exchangesOf } from "./exchanges.ts";
import type { Line, Step } from "./lines.ts";
import type { MessagesApi } from "./model.ts";
import { chargedAt, usageOf, type TurnUsage } from "./prices.ts";
import { holdToRecord, paidWords, saidAgain, sentencesOf, type PaidWord, type Problem, type SaidAgain } from "./runcheck.ts";
import type { RunDelivery } from "./runpart.ts";
import { maskerFor, requestList, type ReportEdit } from "./runreport.ts";

type Lines = readonly (Step | Line)[];

export const EDITOR = `You edit a report about a product before it goes to the product's team. Its facts have been checked against the record of the run, and you change how it reads. The team has never heard of the sender: after one reading they should know what was tried, what happened and where it stopped.

What you may change: the summary, and the text of each finding. Each finding's title, the requests it rests on and the passages it quotes stay as they are, and so does the desk's part of the report, which you are given only so you know the result.

Make it read plainly:
- Lead the summary with the result as the desk's part shows it.
- Take out what is about the sender's brief or request, or the run's own wallet, tools or instructions, the reason the run did not or could not pay among them (the desk's part gives that reason): the whole clause it is in, or the whole sentence when nothing else in it is about the product. Keep what the rest says about the product.
- The summary may not state as fact what a finding marks as a guess.
- Say each thing once: leave out a sentence that repeats another part, and delete each sentence the desk lists as said again in its finding.
- Where the desk lists a word that says a payment was made though the record shows none settled, put "asked" in its place where that reads right, or delete its clause.
- Leave out a summary sentence about a problem that no finding in the report gives. Keep what the summary says was tried and what came of it.
- Keep the summary to two sentences and 60 words at most.

How you may change it:
- Delete words and sentences, and put a part's sentences in another order, as you need. Delete a whole clause, never part of one: what is left may not say anything the delivered text did not.
- Never delete a word between "only", "every", "all", "no", "none" or "just" and the end of its clause, nor that word itself while keeping its clause: either changes what the clause claims. Delete the whole clause, or keep it as it is.
- Replace words only to take out a claim the record does not show or a sentence about the sender, and then only with words that part already has or the desk's part shows. Otherwise keep each sentence's own words.
- One more replacement: where a reader cannot place an "it", "they" or "this", or a sentence has no subject, you may put in a noun phrase copied word for word from the same part, its title or its text. "If it takes the first offer" may become "If the client takes the first offer" only when that part says "the client". Never a noun phrase the part does not have.
- Add nothing: no fact, number, name, quote, page, endpoint, price, cause or claim that the same part does not already give. Every number, name, quoted passage and code span you keep is copied exactly from that part.
- A part that already reads plainly comes back as it was.

Answer with the JSON only: the summary, and each finding by its number with its text.`;

/** Output tokens an edit may write, its thinking included: the parts back, and room to think at medium effort. */
export const EDIT_OUTPUT = 16_000;
/** The most input tokens one edit may send, counted high: the parts and the desk's part, cut to fit. */
export const EDIT_INPUT = 20_000;
/** An edit, and one more try when the summary it gave broke the summary's length (S1). */
export const EDIT_CALLS = 2;
const EDIT_EFFORT = "medium";

const answer = z.object({ summary: z.string(), findings: z.array(z.object({ n: z.number().int(), text: z.string() })) });
export type Edited = z.infer<typeof answer>;
const FORMAT = (({ type, schema }) => ({ type, schema }))(zodOutputFormat(answer));

/** The most one edit call is metered at, when it does not come back with its counts. */
export function editBound(model: string): TurnUsage {
  const price = chargedAt(model);
  const costNanos = Math.round((EDIT_INPUT * Math.max(price.input, price.write5m) + EDIT_OUTPUT * price.output) * 1000);
  return { model, input: EDIT_INPUT, output: EDIT_OUTPUT, cacheRead: 0, write5m: 0, write1h: 0, webSearches: 0, webFetches: 0, costNanos, estimated: true };
}

/** An edit call that did not come back as an edit, with what it used. */
export class EditFailed extends Error {
  readonly used: TurnUsage;
  constructor(why: string, used: TurnUsage) {
    super(why);
    this.used = used;
  }
}

const cut = (text: string, bytes: number) => (Buffer.byteLength(text, "utf8") <= bytes ? text : `${Buffer.from(text, "utf8").subarray(0, bytes).toString("utf8").replace(/�+$/, "")}\n[cut]`);

/** The findings as the edit numbers them: the stops' own first, then the rest, as the code rules take them. */
const partsOf = (delivery: { summary: string; run: RunDelivery }) => ({
  summary: delivery.summary,
  findings: delivery.run.findings.map((f, i) => ({ n: i + 1, title: f.title, text: f.text, ...(delivery.run.stops.some((s) => s.finding === i + 1) ? { explains_a_stop: true } : {}), ...(f.guess ? { marked_as_a_guess: true } : {}) })),
});

/** One edit call's request: the rules, the desk's part for the result, the parts, and the rule a last try broke. */
export function editRequest({ model, lines, delivery, deletions = [], unpaid = [], broke }: { model: string; lines: Lines; delivery: { summary: string; run: RunDelivery }; deletions?: readonly SaidAgain[]; unpaid?: readonly PaidWord[]; broke?: string }) {
  const desk = `The desk's part of the report, for the result only (do not edit it; take nothing from it but the result):\n\n${requestList(lines, delivery.run.result)}\n\nThe result as the run gave it: ${delivery.run.result.reached}.`;
  const parts = `The parts to edit:\n${JSON.stringify(partsOf(delivery), null, 2)}`;
  const toDelete = deletions.length ? [{ type: "text" as const, text: `Sentences the desk found said again, each copied exactly from its finding. Delete each one:\n${deletions.map((d) => `- finding ${d.finding} (${d.of} says it): ${JSON.stringify(d.sentence)}`).join("\n")}` }] : [];
  const notPaid = unpaid.length ? [{ type: "text" as const, text: `Words that say a payment was made, where the record shows none settled. In each sentence, put "asked" in the word's place where that reads right, or delete its clause:\n${unpaid.map((u) => `- ${u.part}, "${u.word}": ${JSON.stringify(u.sentence)}`).join("\n")}` }] : [];
  const again = broke ? [{ type: "text" as const, text: `Your last edit broke this rule of the desk's, so it was not kept: ${broke} Edit the parts again as they are above, keeping to it.` }] : [];
  // Two bytes of UTF-8 a token, counted high: the parts are kept whole, the desk's part is cut to what is left.
  const room = (EDIT_INPUT - 1_500) * 2 - Buffer.byteLength(EDITOR + parts, "utf8");
  return {
    model,
    max_tokens: EDIT_OUTPUT,
    system: EDITOR,
    thinking: { type: "adaptive" as const },
    output_config: { effort: EDIT_EFFORT, format: FORMAT },
    messages: [{ role: "user" as const, content: [{ type: "text" as const, text: cut(desk, Math.max(2_000, room)) }, { type: "text" as const, text: parts }, ...toDelete, ...notPaid, ...again] }],
  };
}

/** One edit call: the edit, and what it used. Anything but an answer that ends its turn as the edit's JSON throws. */
export async function editCall(api: MessagesApi, request: ReturnType<typeof editRequest>, signal: AbortSignal): Promise<{ edited: Edited; used: TurnUsage }> {
  const message: BetaMessage = await api.stream(request as never, { signal }).finalMessage();
  const used = usageOf(message, request.model);
  if (message.stop_reason !== "end_turn") throw new EditFailed(`it stopped with ${message.stop_reason}`, used);
  let json: unknown;
  try {
    json = JSON.parse(message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(""));
  } catch {
    throw new EditFailed("its answer was not JSON", used);
  }
  const parsed = answer.safeParse(json);
  if (!parsed.success) throw new EditFailed("its answer was not in the edit's shape", used);
  return { edited: parsed.data, used };
}

// What a part names as fact: numbers, quoted passages, code spans, addresses and paths, and capitalised words that do
// not open a sentence. An edit may keep these or drop them, never bring in one its part does not give.
const NAMED = /"[^"\n]+"|“[^”\n]+”|`[^`\n]+`|https?:\/\/\S+|\/[\w./?=&%-]+|0x[0-9a-fA-F]+|\d[\d.,]*%?|(?<=[^.!?:]\s)[A-Z][\w-]*/g;
const named = (text: string) => [...new Set([...text.matchAll(NAMED)].map((m) => m[0].replace(/[.,;:]+$/, "")))];
// Words any sentence may take to stay a sentence once others are dropped or reordered.
const FUNCTION = new Set(
  "a an the and or but nor so yet of to in on at by for with from into onto over under about as than then there here this that these those it its which who whom whose what when where while if because since after before also only both each either neither not no is are was were be been being has have had does do did can could may might will would shall should must one any all some such same other".split(" "),
);
// A possessive is its word: "endpoint's" is "endpoint".
const wordsOf = (text: string) => (text.toLowerCase().replace(/\u2019/g, "'").match(/[a-z][a-z'-]*[a-z]|[a-z]/g) ?? []).map((w) => w.replace(/'s$/, ""));

/** The words the record holds: every answer's text, the desk's request list, and the URLs called. */
export function recordWords(lines: Lines): Set<string> {
  const xs = exchangesOf(lines);
  return new Set(wordsOf([requestList(lines), ...xs.map((x) => `${x.url} ${x.body ?? ""} ${x.contentType ?? ""}`)].join("\n")));
}

/**
 * What an edited part brings in that it may not: a fact its delivered text does not name, or a word that neither the
 * delivered part nor the record holds, function words aside. Empty when it brings in nothing.
 */
export function broughtIn(before: string, after: string, record: Set<string>): string[] {
  const facts = named(after).filter((t) => !named(before).includes(t) && !before.includes(t));
  const own = new Set(wordsOf(before));
  const words = [...new Set(wordsOf(after))].filter((w) => !own.has(w) && !FUNCTION.has(w) && !record.has(w));
  return [...facts.map((t) => `the fact ${JSON.stringify(t)}`), ...words.map((w) => `the word "${w}"`)];
}

/** Words that set how far a clause's claim reaches: cutting into what follows one, or the word alone, changes the claim. */
const QUANTIFIERS = new Set(["only", "every", "all", "no", "none", "just"]);
const tokens = (text: string) => text.match(/[\w$.'/-]+|[,;:.!?]/g)?.map((t) => (/^[,;:.!?]$/.test(t) ? t : t.toLowerCase().replace(/[.]+$/, ""))) ?? [];
/** The words of `a` that `b` keeps in order, by a longest common subsequence: true where kept. */
function kept(a: string[], b: string[]): boolean[] {
  const n = a.length;
  const m = b.length;
  const lcs = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) for (let j = m - 1; j >= 0; j -= 1) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const out = new Array<boolean>(n).fill(false);
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (a[i] === b[j]) {
      out[i] = true;
      i += 1;
      j += 1;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) i += 1;
    else j += 1;
  }
  return out;
}

/**
 * Where an edit cut into a clause that "only", "every", "all", "no", "none" or "just" governs: a word deleted between
 * the quantifier and the end of its clause, or the quantifier deleted while its clause stays. Each delivered sentence is
 * held to the edited sentence that keeps most of its words, so sentences may move; a sentence or clause deleted whole is
 * no cut.
 */
export function quantifiedCuts(before: string, after: string): string[] {
  const edited = sentencesOf(after).map(tokens);
  return sentencesOf(before).flatMap((sentence) => {
    const words = tokens(sentence);
    if (!words.some((w) => QUANTIFIERS.has(w))) return [];
    const best = edited.map((e) => kept(words, e)).sort((x, y) => y.filter(Boolean).length - x.filter(Boolean).length)[0];
    // A sentence no edited sentence keeps half of was deleted whole.
    if (!best || best.filter(Boolean).length * 2 < words.length) return [];
    const cuts: string[] = [];
    let start = 0;
    for (let i = 0; i <= words.length; i += 1) {
      if (i < words.length && !/^[,;:.!?]$/.test(words[i]!)) continue;
      const clause = words.slice(start, i).map((w, k) => ({ w, keep: best[start + k]! }));
      const q = clause.findIndex((c) => QUANTIFIERS.has(c.w));
      // A clause stays when a word of its own, not a function word, stays.
      if (q >= 0 && clause.some((c) => c.keep && !FUNCTION.has(c.w)) && clause.slice(q).some((c) => !c.keep)) cuts.push(`"${clause.slice(q).map((c) => c.w).join(" ")}" lost ${clause.slice(q).filter((c) => !c.keep).map((c) => `"${c.w}"`).join(", ")}`);
      start = i + 1;
    }
    return cuts;
  });
}

const key = (p: Problem) => `${p.rule} ${p.part}: ${p.text}`;

/**
 * The editing pass on a report the desk has taken: the edit, its checks, one more try when only the summary's length
 * (S1) failed, and the report with the edit applied when it holds, else as delivered. `call` makes one edit call and
 * meters it; a call that throws ends the pass with the delivered report. What went in and came out is in `run.edit`.
 */
export async function editReport({ delivery, lines, model, call }: { delivery: { summary: string; run: RunDelivery }; lines: Lines; model: string; call: (request: ReturnType<typeof editRequest>) => Promise<Edited> }): Promise<{ summary: string; run: RunDelivery & { edit: ReportEdit } }> {
  const mask = maskerFor(lines);
  const masked = { summary: mask(delivery.summary), run: { ...delivery.run, findings: delivery.run.findings.map((f) => ({ ...f, title: mask(f.title), text: mask(f.text) })) } };
  const before = { summary: masked.summary, findings: masked.run.findings.map((f) => f.text) };
  const own = !delivery.run.summaryFromRecord;
  const record = recordWords(lines);
  const delivered = new Set(holdToRecord(masked, lines).map(key));
  const deletions = saidAgain(masked.run, lines);
  const unpaid = paidWords(masked, lines);
  // "asked" is the 402's word for what it wanted: the word that may take the place of a payment the record does not show.
  if (unpaid.length) record.add("asked");
  const note = (after: ReportEdit["after"], kept: boolean, why: string | null, tries: number): ReportEdit => ({ model, before, after, kept, why, tries });
  const notKept = (after: ReportEdit["after"], why: string, tries: number) => ({ ...delivery, run: { ...delivery.run, edit: note(after, false, why, tries) } });
  // An edit that holds but left a sentence it was to delete: kept if one more try does not hold.
  let held: { summary: string; run: RunDelivery & { edit: ReportEdit } } | null = null;
  let broke: string | undefined;
  let after: ReportEdit["after"] = null;
  for (let tries = 1; tries <= EDIT_CALLS; tries += 1) {
    let edited: Edited;
    try {
      edited = await call(editRequest({ model, lines, delivery: masked, deletions, unpaid, ...(broke ? { broke } : {}) }));
    } catch (e) {
      return held ?? notKept(after, `The edit did not come back: ${(e as Error).message}`, tries);
    }
    const texts = new Map(edited.findings.map((f) => [f.n, f.text]));
    after = { summary: own ? edited.summary : delivery.summary, findings: before.findings.map((t, i) => texts.get(i + 1) ?? t) };
    const numbers = edited.findings.map((f) => f.n).sort((a, b) => a - b).join(",");
    if (numbers !== before.findings.map((_, i) => i + 1).join(",")) return held ?? notKept(after, `The edit gave back findings ${numbers || "none"}, not each of the report's.`, tries);
    const brought = [...(own ? broughtIn(before.summary, after.summary, record).map((b) => `the summary, ${b}`) : []), ...before.findings.flatMap((t, i) => broughtIn(`${masked.run.findings[i]!.title}\n${t}`, after!.findings[i]!, record).map((b) => `finding ${i + 1}, ${b}`))];
    if (brought.length) return held ?? notKept(after, `The edit brought in what neither the report nor its record has: ${brought.join("; ")}.`, tries);
    const narrowed = [...(own ? quantifiedCuts(before.summary, after.summary).map((c) => `the summary, ${c}`) : []), ...before.findings.flatMap((t, i) => quantifiedCuts(t, after!.findings[i]!).map((c) => `finding ${i + 1}, ${c}`))];
    if (narrowed.length) return held ?? notKept(after, `The edit cut into a clause a word like "only" governs: ${narrowed.join("; ")}.`, tries);
    const run = { ...delivery.run, findings: delivery.run.findings.map((f, i) => ({ ...f, text: after!.findings[i]! })) };
    const result = { summary: after.summary, run };
    const found = holdToRecord(result, lines).filter((p) => !delivered.has(key(p)));
    const left = deletions.filter((d) => after!.findings[d.finding - 1]!.includes(d.sentence));
    const stillPaid = paidWords({ summary: own ? after.summary : "", run: { findings: after.findings.map((text) => ({ text })) as never } }, lines);
    if (!found.length && !left.length && !stillPaid.length) return { ...result, run: { ...run, edit: note(after, true, null, tries) } };
    if (!found.length) held = { ...result, run: { ...run, edit: note(after, true, null, tries) } };
    // A summary over the rules' length, or a sentence left that was to go, gets one more try with the rule stated; any
    // other rule broken keeps the delivered text.
    if (tries < EDIT_CALLS && found.every((p) => p.rule === "S1")) {
      broke = [...found.map((p) => p.text), ...(left.length ? [`It kept sentences it was to delete: ${left.map((d) => `finding ${d.finding}, "${d.sentence}"`).join("; ")}.`] : []), ...(stillPaid.length ? [`It kept words that say a payment was made: ${stillPaid.map((u) => `${u.part}, "${u.word}"`).join("; ")}.`] : [])].join(" ");
      continue;
    }
    return held ?? notKept(after, `The code rules found in the edit what they had not found in the report: ${found.map((p) => p.text).join(" ")}`, tries);
  }
  return held ?? notKept(after, "No edit held.", EDIT_CALLS);
}
