import { z } from "zod";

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

export const billSchema = z.strictObject({ fee: units, usage: nullable(z.strictObject({ due: units })).describe("For a renewal: the usage since the last bill, after top-up credit. The holder's usage statement itemises it."), total: units }).describe("A seat's price: the month's fee and the usage it bills.");

const termsFields = {
  quoteId: text,
  product: z.enum(["job", "run", "seat"]),
  provider: text,
  agentId: text,
  agentWallet: text,
  client: text,
  price: z.strictObject({ amount: units, asset: text, symbol: z.literal("USDG"), decimals: z.literal(6) }),
  payment: z.enum(["shipped-job", "x402"]),
  skills: z.array(text),
  catalog: z
    .array(z.strictObject({ id: text, version: z.number().int(), skillVersion: text, hash: text }))
    .optional()
    .describe("A job's or a seat's catalog skills, each at the catalog version the desk loads and with that version's skill hash. The desk refuses the hire when one is no longer offered at that version."),
  deadline: nullable(z.number().int()),
  seatDays: nullable(z.number().int()),
  review: nullable(z.strictObject({
    reviewer: text,
    reviewerFee: units,
    window: z.number().int(),
    workerBond: units,
    bondAfterFunding: z.boolean().optional().describe("The agent posts its bond once the client has funded the price."),
    silenceSplitBps: z.number().int().optional().describe("The agent's share of the job, in basis points, if the reviewer stays silent: the largest whose share is no more than the bond. The agent keeps only the bond it posted and pays back anything beyond it."),
    fundBy: z.number().int().optional().describe("Unix seconds by which the client's payment has to land for the agent to take the job. A job funded later is given up, with nothing posted and the whole payment credited back."),
  })),
  visibility: z.enum(["public", "parties"]),
  ownPayees: z.array(text),
  bill: nullable(billSchema).optional(),
  renews: nullable(text).optional().describe("For a renewal: the engagement of the seat month it continues."),
  figure: z.strictObject({ seed: text, version: z.number().int() }).optional().describe("The picture of the order as the client's build drew it: the draft's id that seeds it and the version of the picture the order is pinned to. The web app draws the same picture from these on the task page."),
  issuedAt: z.number().int(),
  validUntil: z.number().int(),
};

const termsV1Schema = z.strictObject({
  format: z.literal("shipped-agents/terms/v1"),
  title: text,
  brief: text,
  docsUrl: nullable(text),
  uploads: z.array(z.strictObject({ name: text, hash: text })).optional().describe("A seat's own skills by name and skill hash: the desk loads exactly these files when the seat is recorded."),
  ...termsFields,
}).describe("Terms quoted before the client's words were kept private, every field in the served document.");

const termsV2Schema = z.strictObject({
  format: z.literal("shipped-agents/terms/v2"),
  private: text.describe("keccak256 of the private part's canonical JSON: the title, brief, docs address and a seat's own skills the client wrote, which the terms commit to without holding them."),
  title: text.describe("The product's own title: Shipped Agents job, Commissioned run or Monthly seat."),
  ...termsFields,
}).describe("Terms that keep the client's words in a private part, committed to by hash.");

export const termsSchema = z.discriminatedUnion("format", [termsV1Schema, termsV2Schema]);

export const privateTermsSchema = z
  .strictObject({
    format: z.literal("shipped-agents/terms-private/v1"),
    salt: text.describe("32 random bytes, so nobody can find the words by hashing guesses."),
    title: text,
    brief: text,
    docsUrl: nullable(text),
    uploads: z.array(z.strictObject({ name: text, hash: text })),
  })
  .describe("What the client wrote, kept off the public terms: the title, the brief, a run's docs address and a seat's own skills. Its keccak256, as canonical JSON, is the terms' private.");


const typedDataSchema = z.object({ domain: z.record(text, z.unknown()), types: z.record(text, z.unknown()), primaryType: z.literal("Engagement"), message: z.record(text, text) }).describe("EIP-712 typed data for the client wallet to sign, with integers as decimal strings.");

export const quoteViewSchema = z.strictObject({
  quoteId: text,
  terms: termsSchema,
  private: nullable(privateTermsSchema).describe("The private part of v2 terms. A quote's answer holds it for whoever asked; a later read holds it for the client and the reviewer on a read proof, or for anyone when the hire is public, and null otherwise or for v1 terms."),
  termsHash: text,
  termsURI: text,
  typedData: typedDataSchema,
  next: z.union([z.strictObject({ pay: text, body: text, payment: z.literal("x402") }), z.strictObject({ accept: text, body: text })]),
});

export const paymentSchema = z.strictObject({
  id: text,
  amount: units,
  payer: nullable(text).describe("The wallet that signed the payment. A refund goes back to it."),
  state: z.enum(["pending", "held", "releasing", "released", "refunding", "refunded", "split", "void"]).describe("split: all of it moved, part to revenue and the rest back to the payer, as when a seat ends early."),
  released: units.describe("What has moved to revenue so far."),
  refunded: units.describe("What has gone back to the payer so far."),
  settledTx: nullable(text),
  movedTx: nullable(text).describe("The transaction that moved the payment out of the till, to revenue or back to the payer."),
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
  payment: nullable(paymentSchema),
  fund: nullable(fundSchema),
  fundedAt: nullable(z.number().int()).optional().describe("For a job: when the desk saw the client's payment land in it. Until the agent posts its bond the task stays awaiting_funds."),
  outcome: nullable(z.enum(["accepted", "rejected", "silence", "conceded", "unfunded", "invalid", "overturned"])).optional().describe("For a finished job: how it ended on Shipped's registry. conceded: the agent gave it up and the client was credited; unfunded: it was not funded in time and was closed."),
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
  usage: nullable(z.strictObject({ model: usageCap, spend: usageCap, reached: nullable(z.enum(["model", "spend"])) })),
  credit: units,
  notices: z.array(z.strictObject({ at, text })),
  next: nullable(text).describe("What to do next, when there is something to do."),
});

export const sentSchema = z.strictObject({ taskId: text, status: text, warnings: z.array(text) });

export const messageSchema = z.strictObject({
  id: text,
  state: z.enum(TASK_STATES),
  source: z.enum(["client", "schedule", "mail"]).describe("Who started it: your message, one of your schedules, or mail to the seat."),
  text: nullable(text),
  createdAt: at,
  updatedAt: at,
  error: nullable(text),
  notice: nullable(text).describe("What the desk tells you about how the message ran, such as a payment that waited for funds from the desk and charged you nothing."),
  result: nullable(z.strictObject({ summary: text, body: text, stuck: z.array(text), payments: z.array(z.unknown()) })),
  report: nullable(text).describe("The attested report. It needs the client's read signature."),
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
  model: z.strictObject({ turns: z.number().int(), inputTokens: z.number().int(), outputTokens: z.number().int(), cost: units, charge: units, cap: units, percent: z.number() }),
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
  topups: z.array(topupSchema),
  notices: z.array(z.strictObject({ at, text })),
});

export const wipeSchema = z.strictObject({ deleted: z.boolean(), parts: z.array(z.strictObject({ name: text, clean: z.boolean() })), at });

export type QuoteView = z.infer<typeof quoteViewSchema>;
export type TaskView = z.infer<typeof taskViewSchema>;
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
  workerBondBps: z.number().int(),
  minWorkSeconds: z.number().int().optional().describe("A job has to be funded this long before its deadline for its agent to take it."),
  fundByGrace: z.number().int().describe("Seconds after a job's fund-by time in which the desk still takes a payment that landed by then."),
  reviewWindow: z.number().int(),
  caps: z.array(capSchema).describe("Per asset, on each chain the agents pay on: the most one payment, one task and one day may spend, in the asset's smallest unit."),
  model: text,
  takesWork: z.boolean().describe("False when this desk has no model key: it answers quotes, but it cannot review a brief, so it accepts no job and takes no payment."),
  work: z.enum(["model", "scripted"]).describe("Who does the work: `model`, the model named in `model`; `scripted`, a script on a development desk, so every report holds canned work."),
  email: z.boolean().describe("Whether seat mail is on: a mail provider, its key, its webhook secret and a domain are all set."),
  buy: z.boolean().describe("Whether this desk's agents can buy prepaid cards while they work: a card seller is set."),
  seats: z.strictObject({ grace: z.number().int(), renewWindow: z.number().int(), markupBps: z.number().int(), modelCap: units, spendCap: units }),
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
