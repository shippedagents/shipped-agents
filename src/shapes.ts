import { z } from "zod";
import type { Problem } from "./skills/check.ts";
import { privateTermsSchema, teamTermsSchema, termsSchema } from "./terms-shape.ts";
import { NETWORKS, TRADE_SKILL, VENUES } from "./trading/mandate.ts";
import { tradingRecordSchema } from "./trading/shape.ts";

export { billSchema, PUBLIC_TITLES, privateFits, privateTermsSchema, termsSchema, termsV2Schema } from "./terms-shape.ts";

/**
 * Every response body the API sends, once, with no Node-only import, so a browser client checks answers with the same
 * schemas. The routes build their answers with the functions in src/hiring.ts, whose return types are these schemas,
 * and the OpenAPI document is generated from the same schemas, so the three cannot drift.
 */

/** A task's states, in the order src/store.ts moves them. */
export const TASK_STATES = ["paying", "opening", "awaiting_funds", "working", "delivered", "paid", "refunded", "ended", "failed"] as const;
export type TaskState = (typeof TASK_STATES)[number];

const text = z.string();
const nullable = <T extends z.ZodType>(schema: T) => schema.nullable();
const units = z.string().regex(/^\d+$/).describe("USDG in base units: 6 decimals, so 1 USDG is 1000000.");

export const errorSchema = z.strictObject({ error: text.describe("A stable code to branch on."), detail: text.describe("What happened and what to do next.") });

const usageBillSchema = z.strictObject({
  from: z.number().int(),
  to: z.number().int(),
  model: z.strictObject({ turns: z.number().int(), inputTokens: z.number().int(), outputTokens: z.number().int(), cost: units }),
  spend: z.array(z.strictObject({ label: text, chainId: z.number().int(), asset: text, symbol: text, amount: units.describe("In the asset's own smallest unit."), cost: nullable(units).describe("In USDG units. Null for an asset that is not a dollar stablecoin, which is not billed.") })),
  cost: units,
  markupBps: z.number().int(),
  markup: units,
  charge: units,
  credit: units.describe("Paid already by top-ups."),
  due: units,
});

const typedDataSchema = z.object({ domain: z.record(text, z.unknown()), types: z.record(text, z.unknown()), primaryType: z.literal("Engagement"), message: z.record(text, text) }).describe("EIP-712 typed data for the client wallet to sign, with integers as decimal strings.");

export const quoteViewSchema = z.strictObject({
  quoteId: text,
  terms: termsSchema,
  private: nullable(privateTermsSchema).describe("The private part of v2 terms. A quote's answer holds it for whoever asked; a later read holds it for the client and the reviewer on a read proof, or for anyone when the hire is public, and null otherwise or for v1 terms."),
  termsHash: text,
  termsURI: text,
  typedData: typedDataSchema,
  next: z.union([z.strictObject({ pay: text, body: text, payment: z.literal("x402") }), z.strictObject({ accept: text, body: text })]),
  notices: z.array(text).optional().describe("What to know before signing, such as a renewal asked for without the holder's read proof, which carries the caps the request sent or the desk's."),
});

export const paymentSchema = z.strictObject({
  id: text,
  amount: units,
  payer: nullable(text).describe("The wallet that signed the payment. A refund goes back to it."),
  state: z.enum(["pending", "held", "releasing", "released", "refunding", "refunded", "split", "void"]).describe("split: all of it moved, part to revenue and the rest back to the payer, as when a seat ends early."),
  released: units.describe("What has reached the desk or the designated agent wallet so far."),
  agentWallet: text.optional().describe("For direct payouts, the agent wallet in the signed terms."),
  specialist: z.strictObject({ agentId: text, wallet: text, fee: units, paid: units, tx: nullable(text) }).optional().describe("The reserved fee and confirmed transfer to the second agent. Included in released."),
  agentTx: nullable(text).optional().describe("The initial transfer to the agent wallet, once confirmed. The desk controls the wallet."),
  refunded: units.describe("What has gone back to the payer so far."),
  settledTx: nullable(text),
  movedTx: nullable(text).describe("The latest transfer out of the till, including a refund."),
  splitOrder: z.enum(["refund_first", "payouts_first"]).optional().describe("With a specialist, once the split is decided: refund_first returns the payer's unused funds before either payout; payouts_first, on a split decided before that order, returns them last as movedTx."),
  refundTx: nullable(text).optional().describe("In a refund_first split: the return of the payer's unused funds, which goes before either payout, once confirmed."),
});

export const fundSchema = z.strictObject({
  jobId: nullable(text),
  agreement: z.strictObject({
    amount: units,
    reviewers: z.array(text),
    worker: text,
    notAfter: z.number().int(),
    maxReviewerFee: units,
    minWorkerBond: units,
    bondAfterFunding: z.boolean().optional().describe("Fund the price alone; the agent's bond follows it."),
    silenceReturnsBond: z.boolean().optional().describe("A silent reviewer returns the agent's bond to it: the job may pay the agent the bond's share of what it holds."),
    fundBy: z.number().int().optional().describe("Unix seconds by which the payment has to land for the agent to take the job."),
  }),
  how: text,
});

/** What a task shows of its revisions: enough to offer a note, and where the notes are read. */
export const revisionsSummarySchema = z
  .strictObject({
    url: text.describe("The notes and what came of each, read like the report: on a read proof unless the job is public. POST a note here."),
    asked: z.number().int().describe("Notes sent so far, by the client and the reviewer together."),
    left: z.number().int().describe("Notes the job still takes, of three."),
    until: z.number().int().describe("The last moment the desk takes a note, in unix seconds: the job's deadline less the time the agent needs to work on it."),
    working: z.boolean().describe("The agent is working on a note. Step one stays as it is until the new delivery's hash is on the job, and the reviewer can accept it meanwhile."),
    parts: z.number().int().min(2).optional().describe("For a hire in parts, how many it has: a note can name the part it is about."),
  })
  .describe("For a job delivered in two steps without a workroom: its revision notes. Null for any other task, and for a job delivered before the desk took notes.");

/** One revision note and what came of it. */
export const revisionSchema = z.strictObject({
  n: z.number().int().describe("Its place on the job, from 1. Delivery n + 1 is the one it brings."),
  by: z.enum(["client", "reviewer"]),
  wallet: text.describe("The wallet that signed the note."),
  note: text,
  askedAt: z.number().int(),
  state: z.enum(["asked", "working", "delivered", "lapsed"]).describe("asked: waiting for the agent. working: the agent is on it, or its new delivery is being posted. delivered: the new delivery is on the job and in force. lapsed: it ended without one, and why says why."),
  deliveredAt: nullable(z.number().int()).describe("When the agent delivered again, once the new delivery is in force."),
  evidenceTx: nullable(text).describe("The transaction that posted the new step one's hash on the job."),
  why: nullable(text).describe("Why the note ended without a new delivery. The delivery before it stands."),
});

export const revisionsSchema = z.strictObject({
  max: z.number().int(),
  asked: z.number().int(),
  until: z.number().int(),
  revisions: z.array(revisionSchema),
});

export const taskViewSchema = z.strictObject({
  id: text,
  product: z.enum(["job", "run", "seat"]),
  state: z.enum(TASK_STATES),
  agentId: text,
  client: text,
  engagementId: nullable(text),
  jobId: nullable(text),
  error: nullable(text),
  notice: nullable(text).describe("What the desk tells the client about how the task ran, such as a payment that waited for funds from the desk and charged nothing."),
  visibility: z.enum(["public", "parties"]),
  status: text,
  report: nullable(text).describe("Where the report is, once delivered. A parties report needs the client's or reviewer's signature."),
  envelope: nullable(text).describe("The report's public envelope: its hashes and attestation, without the body."),
  sealed: nullable(text).optional().describe("Why the report is held, for a job delivered in two steps, until the chain shows the work accepted; null once it is released, and for a run, a seat or an earlier job, released at delivery."),
  delivery: nullable(text).optional().describe("For a job delivered in two steps: step one, what the reviewer rules on, whose hash is the job's evidence. Read on a read proof from the client or the reviewer. A public job's step one is anyone's: a v1 step one from delivery, a v2 step one once the report is released."),
  payment: nullable(paymentSchema),
  fund: nullable(fundSchema),
  parts: z.strictObject({
    total: z.number().int(),
    delivered: z.number().int(),
    notDelivered: z.number().int(),
    working: z.number().int(),
    queued: z.number().int().describe("Waiting to start: the desk works a set number of parts at once."),
    parts: z.array(z.enum(["queued", "working", "delivered", "not_delivered"])).describe("Each part's state, in the hire's order."),
  }).optional().describe("A hire worked by subagents, once its work has begun: how many parts stand where."),
  refund: z.strictObject({
    amount: units,
    parts: z.array(z.number().int()).describe("The parts that were not delivered, by number."),
    state: z.enum(["offered", "owed", "paid", "cancelled"]).describe("offered: what comes back if the reviewer accepts. owed: accepted, and on its way. paid: in the client's wallet. cancelled: the job ended another way, so nothing is owed here."),
    tx: nullable(text).describe("The USDG transfer that paid it."),
    from: z.number().int().describe("Unix seconds from which anyone can send its order, which step one holds."),
  }).optional().describe("A hire worked by subagents whose terms carry the refund rule, delivered with parts missing: those parts' shares of the price."),
  fundedAt: nullable(z.number().int()).optional().describe("For a job: when the desk saw the client's payment land in it. Until the agent posts its bond the task stays awaiting_funds."),
  review: z.strictObject({ workerBond: units, reviewerFee: units }).optional().describe("For a job: the agent's bond and the reviewer's fee its signed terms name. A bond of 0 means the agent posts none."),
  outcome: nullable(z.enum(["accepted", "rejected", "silence", "conceded", "unfunded", "invalid", "overturned"])).optional().describe("For a finished job: how it ended on Shipped's registry. conceded: the agent gave it up and the client was credited; unfunded: it was not funded in time and was closed."),
  revisions: nullable(revisionsSummarySchema).optional(),
  updatedAt: z.number().int(),
});

export const acceptedSchema = z.strictObject({ task: taskViewSchema, fund: nullable(fundSchema) });
export const paidSchema = z.strictObject({ task: taskViewSchema });

const at = z.number().int();
const usageCap = z.strictObject({ used: units, cap: units, percent: z.number() });

export const seatViewSchema = z.strictObject({
  agentId: text,
  client: text,
  state: z.enum(["active", "grace", "releasing", "released"]).describe("grace: the month ended; new messages are refused, schedules pause, the data is kept and the seat can still be renewed."),
  since: at,
  endsAt: at,
  graceUntil: nullable(at),
  renews: z.boolean().describe("True while a paid month follows the current one. Nothing renews by itself: a seat continues only when its holder pays a renewal quote."),
  endedBy: nullable(z.enum(["expiry", "operator", "client"])),
  inbox: nullable(text),
  periods: z.array(z.strictObject({ taskId: text, engagementId: nullable(text), start: at, end: at, endedAt: nullable(at), fee: units, usage: units, paid: nullable(units), released: units, refunded: units })),
  usage: nullable(z.strictObject({ model: usageCap, spend: usageCap, allSeats: nullable(usageCap).describe("Every seat this wallet holds together, each over its current month, against the cap across them its terms carry; null when none carries one."), reached: nullable(z.enum(["model", "spend", "allSeats"])) })),
  credit: units,
  caps: nullable(z.strictObject({ model: units, spend: units, allSeats: nullable(units) })).describe("The caps the seat's month runs under before top-ups: its terms', held to the desk's own, and the cap across every seat this wallet holds, the one it set last; a renewal that names none keeps them."),
  modelKey: z
    .strictObject({
      month: z.enum(["own", "desk"]).describe("Whose key this month runs on: own, your Anthropic API key; desk, the desk's, when only a month paid ahead runs on yours."),
      storedAt: nullable(at).describe("When the key the seat holds was stored; null when it holds none, and takes no message until you store one."),
      checkedAt: nullable(at).describe("When Anthropic last accepted the key."),
      waitsUntil: nullable(at).describe("After the desk was restored from a backup, which holds no key: until when the seat waits for you to store one before its messages stop. Null otherwise."),
      stopped: nullable(z.enum(["removed", "refused", "limited", "lost"])).describe("Why a message last stopped for the key: you removed it, Anthropic refused it or kept limiting it, or the desk lost it in a restore and no new one came. Null when none did. Only you read this: what a stopped message says anywhere else names no key."),
    })
    .optional()
    .describe("Present while this month or one paid ahead runs on your own Anthropic API key. Never the key itself."),
  notices: z.array(z.strictObject({ at, text })),
  grokQa: z.boolean().optional().describe("Whether the seat can run Grok QA: only a private seat can."),
  next: nullable(text).describe("What to do next, when there is something to do."),
});

export const sentSchema = z.strictObject({ taskId: text, status: text, warnings: z.array(text) });

export const messageSchema = z.strictObject({
  id: text,
  state: z.enum(TASK_STATES),
  source: z.enum(["client", "session", "schedule", "mail"]).describe("Who started it: your signed message, your message sent on a session (it steers its own run only), one of your schedules, or mail to the seat."),
  text: nullable(text),
  createdAt: at,
  updatedAt: at,
  error: nullable(text),
  notice: nullable(text).describe("What the desk tells you about how the message ran, such as a payment that waited for funds from the desk and charged you nothing."),
  result: nullable(z.strictObject({ summary: text, body: text, stuck: z.array(text), payments: z.array(z.unknown()) })),
  report: nullable(text).describe("The attested report. It needs the client's read signature."),
});

export const seatListSchema = z.strictObject({
  wallet: text,
  expiresAt: at.describe("When the session these were read on ends."),
  seats: z.array(z.strictObject({ seat: seatViewSchema, messages: z.array(messageSchema).describe("The seat's three latest messages, newest first.") })),
});

export const messagesSchema = z.strictObject({ messages: z.array(messageSchema), next: nullable(text).describe("Pass as before for the next page.") });
export const contactsSchema = z.strictObject({ contacts: z.array(z.strictObject({ address: text, source: z.enum(["client", "named", "sent", "wrote"]).describe("client: you added it; named: it was in one of your messages; sent: the seat wrote to it; wrote: it wrote first and is not yet allowed to wake the seat."), at })) });

export const scheduleSchema = z.strictObject({
  id: text,
  text,
  days: z.array(text),
  times: z.array(text),
  timeZone: text,
  nextAt: nullable(at),
  fired: z.number().int(),
  missed: z.number().int(),
  recent: z.array(z.strictObject({ dueAt: at, at, outcome: z.enum(["fired", "missed", "busy", "cap", "paused"]), taskId: nullable(text) })),
});
export const schedulesSchema = z.strictObject({ schedules: z.array(scheduleSchema), limits: z.strictObject({ max: z.number().int(), perDay: z.number().int(), gap: z.number().int(), late: z.number().int() }) });

export const topupSchema = z.strictObject({
  id: text,
  state: z.enum(["open", "paying", "paid", "void", "expired"]),
  model: units,
  spend: units,
  amount: units,
  applied: units.describe("Credit used against a bill."),
  createdAt: at,
  expiresAt: at,
  paidAt: nullable(at),
  pay: nullable(text).describe("Pay over x402 here within the hour."),
});

const meteredMonth = z.strictObject({
  taskId: text,
  start: at,
  end: at,
  endedAt: nullable(at),
  model: z.strictObject({
    turns: z.number().int(),
    inputTokens: z.number().int(),
    outputTokens: z.number().int(),
    cost: units,
    charge: units,
    cap: units,
    percent: z.number(),
    ownKey: z.strictObject({ turns: z.number().int(), cost: units }).optional().describe("Model use on your own key this month: Anthropic bills it to your account, so it is not in cost or charge. It counts against the cap at the same rate as billed use, and is in percent. Absent when there was none."),
  }),
  spend: z.strictObject({ items: z.array(z.strictObject({ label: text, chainId: z.number().int(), asset: text, symbol: text, amount: units, cost: nullable(units) })), cost: units, charge: units, cap: units, percent: z.number() }),
});

export const statementSchema = z.strictObject({
  agentId: text,
  client: text,
  asOf: at,
  markupBps: z.number().int(),
  months: z.array(meteredMonth),
  bills: z.array(z.strictObject({ taskId: text, fee: units, usage: nullable(usageBillSchema), total: units })),
  unbilled: z.strictObject({ from: at, to: at, cost: units, charge: units }),
  credit: units,
  allSeats: nullable(usageCap).describe("Every seat this wallet holds together now, each over its current month, against the cap across them its terms carry; null when none carries one."),
  topups: z.array(topupSchema),
  notices: z.array(z.strictObject({ at, text })),
  trading: nullable(tradingRecordSchema).optional().describe("On a desk that trades: the seat's trading, when its month carries a mandate or it has traded. Absent on a desk that does not trade."),
});

export const wipeSchema = z.strictObject({ deleted: z.boolean(), parts: z.array(z.strictObject({ name: text, clean: z.boolean() })), at });

export type QuoteView = z.infer<typeof quoteViewSchema>;
export type TaskView = z.infer<typeof taskViewSchema>;
export type RevisionsView = z.infer<typeof revisionsSchema>;
export type AcceptedView = z.infer<typeof acceptedSchema>;

const capSchema = z.strictObject({ chainId: z.number().int(), asset: text, symbol: text, decimals: z.number().int(), perPayment: units, perJob: units, perDay: units });

export const configSchema = z.strictObject({
  chainId: z.number().int(),
  publicUrl: text,
  runtime: z.enum(["dev", "tdx"]),
  engagementRegistry: nullable(text),
  revenueWallet: nullable(text),
  treasury: nullable(text),
  prices: z.strictObject({ jobMin: units, jobMax: units, run: units, seat: units }),
  runMeter: z.strictObject({
    remaining: z.int().nonnegative().optional().describe("Remaining metered admissions, when limited. A quote does not reserve a place."),
    pilot: z.literal(true).optional().describe("Only the designated pilot wallet can commission and pay for metered work."),
    perMinute: units, minMinutes: z.number().int().positive(), maxMinutes: z.number().int().positive(),
    tasks: z.literal(true).optional().describe("Supports one-off tasks with mode set to task, a minute ceiling and no docs URL."),
    specialists: z.literal(true).optional().describe("A task may authorize one fixed-fee specialist under the same payment."),
    specialistFeeMax: units.optional().describe("The most a specialist's fee may be. Present exactly when specialists is."),
    apiMax: units.optional().describe("Maximum USDG budget for a task's x402 API calls. Included in the rate unless a specialist is authorized. Zero if absent."),
    payout: z.literal("agent").optional().describe("The agent wallet receives the charge for metered runs. If absent the desk receives it."),
  }).optional().describe("Prepay a time limit and get unused minutes back on delivery."),
  workerBondBps: z.number().int(),
  bondCap: units.optional().describe("The most an agent's bond on one job hire comes to. The bond is workerBondBps of the price, up to this. Absent when the desk sets no cap."),
  firstBond: z.literal("earned").optional().describe("Where set, a hire carries its bond only while the bonds on a wallet's hires in progress and those paid to it stay within what its hires paid in full and accepted earned their agents, so a first hire carries none. A hire without one names a bond of 0, and its quote's first notice says why. Absent when every hire carries the bond."),
  hire: z.strictObject({
    min: units.describe("The least a job hire comes to. A single job is a hire of one part, so it pays at least this too."),
    partsPerAgent: z.number().int().positive().describe("The most parts a hire has. One agent works every part, each from its own brief and for its share of the price."),
    subagents: z.strictObject({
      atOnce: z.number().int().positive().describe("The most parts the desk works at once, every hire's together. The rest wait their turn."),
      parts: z.number().int().positive().describe("The most parts one hire has when each is worked by a subagent of its own."),
      partMin: units.describe("The least one part pays."),
    }).optional().describe("Hires whose parts are worked at the same time: ask with subagents: true beside parts. The hire still has one agent on the registry, one bond and one payment; a subagent works one part and is no agent of its own. Absent when the desk works every part in turn."),
    invited: z.literal(true).optional().describe("A wallet on the invite list may hire a private job of one part below min. Absent when every job hire meets min."),
  }).optional().describe("Job hires in parts: one job on Shipped's job registry, one engagement for the client to sign and one payment, split into parts. Absent when the desk sets no minimum for a hire, and then a job takes no parts."),
  minWorkSeconds: z.number().int().optional().describe("A job has to be funded this long before its deadline for its agent to take it."),
  fundByGrace: z.number().int().describe("Seconds after a job's fund-by time in which the desk still takes a payment that landed by then."),
  reviewWindow: z.number().int(),
  council: z.boolean().optional().describe("Whether a job may name Shipped's council as its reviewer. False until the council reads step one with its members' keys: name a reviewer wallet instead."),
  caps: z.array(capSchema).describe("Per asset, on each chain the agents pay on: the most one payment, one task and one day may spend, in the asset's smallest unit."),
  model: text,
  notices: z.boolean().optional().describe("Whether a client may ask for one email when a job or a run is done, sent as notifyEmail in the quote request. The address is confirmed first, by a link sent to it."),
  modelKeys: z.boolean().optional().describe("Whether a hire can run on the client's own Anthropic API key, sent as modelKey in the quote request. Its model use is then billed by Anthropic to the client: a seat's renewals bill none, and a job's or a run's price is the same. The agent runs on `model`."),
  paused: z.boolean().optional().describe("True while the desk's operator has paused it: it takes no new quote, accept or paid hire, and answers 503 paused. Work already accepted goes on, and a seat's holder keeps its messages, top-ups and renewal."),
  inviteOnly: z.boolean().optional().describe("True while the desk is in private beta: only an invited client wallet gets a quote, an accept or a paid hire, and a run's or a seat's payer has to be invited too; any other answers 403 not_invited. A seat's holder keeps its renewal."),
  requestAccessUrl: z.url().optional().describe("Where a wallet that is not invited asks for access."),
  takesWork: z.boolean().describe("False when this desk has no model key: it answers quotes, but it cannot review a brief, so it accepts no job and takes no payment."),
  team: z.strictObject({
    bundleMax: z.number().int().nonnegative().describe("The most new seats allowed per bundle. Below two, bundles are unavailable. This is a limit, not a count of available seats. A quote also requires enough free agents."),
    hire: text.optional(),
    caps: text.optional(),
    dashboard: text,
    bundles: text,
    sessions: text,
    seats: text,
    sessionHoursMax: z.number().int().positive(),
  }).optional().describe("Bulk hire, per-seat and wallet-wide usage caps, and messaging on one wallet session. One signature and one payment cover the bundle."),
  work: z.enum(["model", "scripted"]).describe("Who does the work: `model`, the model named in `model`; `scripted`, a script on a development desk, so every report holds canned work."),
  email: z.boolean().describe("Whether seat mail is on: a mail provider, its key, its webhook secret and a domain are all set."),
  buy: z.boolean().describe("Whether this desk's agents can buy prepaid cards while they work: a card seller is set."),
  workroom: z.boolean().optional().describe("Whether this desk offers workrooms now: a job or run with workroom: true, the client's files and a job's acceptance checks. A desk without them refuses such a quote. On a desk whose workrooms run on its test machine, true only while that machine is checked in."),
  runner: z
    .strictObject({
      live: z.boolean().describe("Whether the test machine checked in lately. While it is offline, a quote with runner is refused with runner_unavailable."),
      browser: z.boolean().describe("Whether a hire may ask for the browser."),
      network: z.boolean().describe("Whether a hire may name sites and hosts of its own."),
      secrets: z.boolean().describe("Whether a hire may name test secrets."),
      steps: z.number().int().describe("The most browser steps one run may take."),
      waitSeconds: z.number().int().describe("The longest a workroom waits for the test machine to open it, in seconds. A runner job's fund-by time comes that much earlier, and a job's acceptance checks allow it again for their own workroom."),
      sitesMax: z.number().int(),
      hostsMax: z.number().int(),
      secretsMax: z.number().int(),
      codeHosts: z.array(z.string()).describe("The public code hosts every runner workroom may reach, whatever the hire names."),
    })
    .optional()
    .describe("On a desk whose workrooms run on Shipped's test machine: what a hire may ask of it with runner. The machine is outside the attested enclave. Each site a hire names must serve /.well-known/shipped-agents.txt with the client's wallet on a line of its own, read when the hire is quoted and again when its workroom opens."),
  workroomArchiveMax: z.number().int().optional().describe("On a desk that offers workrooms, the most one delivery's files may be, in bytes. A job's acceptance checks run after its work and before its deadline: the sum of their timeouts, a minute to open their workroom and a second a MiB of the client's files and of this, which moves the job's fund-by time that much earlier."),
  seats: z.strictObject({ grace: z.number().int(), renewWindow: z.number().int(), markupBps: z.number().int(), modelCap: units, spendCap: units, modelReserve: units.optional().describe("The least allowance left under a seat's model cap and any cap across seats to start one model request, including the handling fee. Only metered use is billed.") }),
  trading: z
    .strictObject({
      venues: z.array(z.strictObject({ name: z.enum(VENUES), network: z.enum(NETWORKS) })),
      skill: z.strictObject({ name: z.literal(TRADE_SKILL), version: text, hash: text }),
    })
    .optional()
    .describe("On a desk whose seats may trade: the venues and networks a mandate may name, and the trade skill a mandate attaches, at the version and hash the desk ships. Absent when the desk does not trade."),
  till: text.describe("The wallet x402 payments are made to. A run's payment moves to the desk when the report is delivered. A seat's fee for the month moves to the desk in steps as the month passes. If the run fails or the seat does not open, the payment goes back to the wallet that paid; if a seat ends early, the unused part of its fee does."),
});

export const quoteLookupSchema = z.strictObject({
  quote: quoteViewSchema,
  status: z.enum(["open", "accepted", "expired"]),
  task: nullable(taskViewSchema).describe("The task the quote became, once accepted or paid."),
});

export const unavailableSchema = errorSchema.extend({
  earliestDeadline: z.number().int().optional().describe("agent_unavailable, when work the agent already took on keeps it busy: the earliest deadline, in unix seconds, it could take this job with."),
  startBy: z.number().int().optional().describe("agent_unavailable, with earliestDeadline: the latest time, in unix seconds, the agent would have had to start this job."),
});
export const replayedSchema = errorSchema.extend({ taskId: text.optional().describe("The task the first sending of this message made.") });

export interface UsageBill {
  from: number;
  to: number;
  model: { turns: number; inputTokens: number; outputTokens: number; cost: string };
  spend: { label: string; chainId: number; asset: string; symbol: string; amount: string; cost: string | null }[];
  cost: string;
  markupBps: number;
  markup: string;
  charge: string;
  credit: string;
  due: string;
}

/** What a seat quote charges, itemised. Only its holder reads the usage: the signed terms carry `TermsBill`. */
export interface Bill {
  fee: string;
  usage: UsageBill | null;
  total: string;
}

/** A seat's bill as its public terms carry it: the fee, the usage due and the total. */
export interface TermsBill {
  fee: string;
  usage: { due: string } | null;
  total: string;
}

export const rosterSchema = z.strictObject({
  agents: z.array(
    z.strictObject({
      agentId: text,
      name: text.describe("The agent's name, as its registration file gives it."),
      takes: z.array(z.enum(["job", "run", "seat"])).describe("Products available for this agent. A pool agent may take only runs while its job bond limit is reached."),
      free: z.boolean().describe("Whether it can be quoted for what it takes now: a seat agent nobody holds or is paying for, or the pool agent while it takes work."),
      specialistFree: z.boolean().optional().describe("Whether this pool agent is free of live assignments and can be chosen as a specialist where runMeter.specialists is enabled."),
      skills: z.array(z.strictObject({ name: text, source: text, version: text })).describe("What it loads now. Empty for a seat agent a client holds: what a client chose for its seat is not listed here."),
      record: z.strictObject({
        since: at.describe("When the desk made it."),
        jobsAccepted: z.number().int().describe("Jobs whose reviewer accepted the work."),
        jobsRefunded: z.number().int().describe("Jobs that ended refunded: rejected, given up or left without a ruling."),
        runsDelivered: z.number().int().describe("Lead runs whose report was delivered."),
        runs: z.strictObject({
          open: z.int().nonnegative().describe("Current lead runs in payment, opening or working."),
          timed: z.int().nonnegative().describe("Settled, delivered lead runs with both start and delivery times."),
          medianStartSeconds: z.number().nonnegative().nullable().describe("Median time from task creation to the first recorded model turn, including payment, opening and queue time."),
          medianDeliverySeconds: z.number().nonnegative().nullable().describe("Median time from task creation to delivery, including the wait to start."),
          paidLeads: z.int().nonnegative().describe("Delivered runs with a confirmed payout to the lead wallet and an itemized fee."),
          paidSpecialistCalls: z.int().nonnegative().describe("Specialist assignments with a confirmed fee transfer."),
          leadPaid: units.describe("Lead payouts in USDG base units, excluding specialist fees and separately billed API costs."),
          specialistPaid: units.describe("Confirmed specialist fees in USDG base units."),
        }).optional().describe("This desk's observations. Absent when there are none. Timing medians are null without timed runs."),
        seatMonths: z.number().int().describe("Seat months clients paid for, renewals included."),
      }),
    }),
  ),
});

/** The report the desk features, as /v1/featured serves it while the report stands as an example. */
export const featuredSchema = z.strictObject({
  taskId: text,
  product: z.enum(["job", "run"]),
  agentId: text,
  jobId: nullable(text).describe("The job on Shipped's job registry. Null for a run."),
  title: text.describe("The title the client gave the work."),
  brief: text.describe("The brief, as the agent received it."),
  docsUrl: nullable(text).describe("A run's docs address. Null for a job."),
  heading: text.describe("The report's heading."),
  summary: text.describe("The agent's one-line summary of what it delivered."),
  deliveredAt: at,
  price: units.describe("What the client paid, in USDG base units."),
  spent: z
    .array(z.strictObject({ chainId: z.number().int(), asset: text, symbol: nullable(text), decimals: nullable(z.number().int()), amount: text.describe("In the asset's own smallest unit."), payments: z.number().int() }))
    .describe("The agent's own settled payments for the work, summed per asset. Empty when it paid for nothing."),
  report: text.describe("The report's page, which checks it in the browser."),
  check: text.describe("The command that runs every check on it from a checkout of the repository."),
  checkedAt: at.describe("When the desk last ran every check on it, as a reader would, and each one passed."),
  checks: z.array(text).describe("The checks it passed."),
});
export type FeaturedView = z.infer<typeof featuredSchema>;

/** A bundle as quoted: its total and every seat's quote, in the order their signatures are sent. */
export const bundleQuoteSchema = z.strictObject({
  bundleId: text,
  total: units,
  expiresAt: at,
  quotes: z.array(quoteViewSchema),
  team: z.strictObject({ terms: teamTermsSchema, termsHash: text, termsURI: text, typedData: typedDataSchema }).describe("What the client signs once for every seat: an engagement under the first seat's agent, whose terms name each seat's agent and the hash of that seat's own terms."),
});
/** A bundle as its client follows it: each seat's quote, and its task once taken. */
export const bundleViewSchema = z.strictObject({ bundleId: text, client: text, total: units, expiresAt: at, paid: z.boolean(), engagementId: nullable(text).describe("The team's engagement on the registry, for a bundle signed for once; null until it is recorded, and for a bundle signed seat by seat."), seats: z.array(z.strictObject({ quoteId: text, task: z.union([taskViewSchema, z.null()]) })) });

/** Why the model did not read a brief the fixed rules passed, and when asking again is worth it. */
export interface Unreviewed {
  code: string;
  reason: string;
  retryAfter: number | null;
}

/**
 * The desk's answer on a draft, before any signature. Advice only: nothing is recorded, and the review when the client
 * signs is the one that binds.
 */
export interface Advice {
  decision: "accepted" | "declined";
  /** `taken`, `rules_passed`, or the rule or model category that declined. */
  code: string;
  reason: string;
  /** For a decline, what the client can change; null when nothing would make the desk take it. */
  change: string | null;
  /** For an acceptance by the model, the checkable result the agent would hand over. */
  deliverable: string | null;
  by: "rules" | "model";
  /** True when the brief went through every check the desk runs at signing. */
  complete: boolean;
  unreviewed: Unreviewed | null;
}

/**
 * Where each of a seat's own skills stands, in turn:
 * - `missing`: named in the terms, its files not on the desk;
 * - `staged`: on the desk, the quote not paid yet;
 * - `loading`: the quote is paid and the seat is being recorded;
 * - `loaded`: installed on the seat, as its record shows;
 * - `refused`: it could not be loaded, with the reason.
 */
export type StagedState = "missing" | "staged" | "loading" | "loaded" | "refused";

export interface SkillState {
  name: string;
  source: "upload" | "catalog";
  hash: string | null;
  state: StagedState;
  reason: string | null;
  problems: Problem[];
}

export interface RosterEntry {
  agentId: string;
  name: string;
  takes: readonly ("job" | "run" | "seat")[];
  /** A seat agent no client holds or is paying for, or the pool agent while it takes work. */
  free: boolean;
  /** Pool agents need no live assignments to take a specialist brief. */
  specialistFree?: boolean;
  /** What it loads now; none for a seat agent a client holds, whose skills are that client's choice and not shown here. */
  skills: { name: string; source: string; version: string }[];
  record: {
    /** When the desk made the agent, in unix seconds. */
    since: number;
    /** Jobs whose reviewer accepted the work, so the agent was paid. */
    jobsAccepted: number;
    /** Jobs that ended refunded: rejected, given up, or left without a ruling. */
    jobsRefunded: number;
    /** Lead runs whose report was delivered. */
    runsDelivered: number;
    runs?: z.infer<typeof rosterSchema>["agents"][number]["record"]["runs"];
    /** Seat months clients paid for, renewals included. */
    seatMonths: number;
  };
}

/** How many agents can take a job hire of a given price now, with the bond on it and the desk's hire settings. */
export const capacitySchema = z.strictObject({
  amount: units.describe("The hire's price this answer is for."),
  bond: units.describe("The agent's bond on a hire of that price: workerBondBps of it, up to bondCap where the desk sets one. Where /v1/config names firstBond, a hire may carry none, and its quote says so."),
  agents: z.number().int().nonnegative().describe("How many agents can take a hire of that price now: free for a job, with room for its bond in their rolling day of bonds, and holding the bond and the gas. Where /v1/config names firstBond, a first hire needs no bond, so agents are counted without one, and a quote checks its own. A quote goes to one of them."),
  of: z.number().int().nonnegative().describe("How many agents take jobs on this desk, whatever they hold now."),
  min: nullable(units).describe("The least a job hire comes to, or null where the desk sets no minimum."),
  partsPerAgent: nullable(z.number().int().positive()).describe("The most parts a hire has, since one agent works every part, or null where the desk does not split hires into parts."),
});
export type Capacity = z.infer<typeof capacitySchema>;
