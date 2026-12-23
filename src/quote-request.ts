import { getAddress } from "viem";
import { z } from "zod";
import { checksSchema, inputsSchema } from "./terms-shape.ts";
import { mandateRequest } from "./trading/mandate.ts";

// What a client sends for a quote and for a draft's review, with no Node-only or server import, so the library's
// declarations carry them to a browser project without the desk's own modules.

export const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "Expected an address: 0x and 40 hex characters.").transform((v) => getAddress(v));

/** Who may read the delivered report: anyone with its address, or only the client and the reviewer. */
export type Visibility = "public" | "parties";
const visibility = z.enum(["public", "parties"]).optional();
const brief = z.string().min(20, "Write the brief in 20 to 1,500 characters.").max(1500, "Write the brief in 20 to 1,500 characters.");
const ownPayees = z.array(address).max(20, "List at most 20 payees.").default([]);
/** Catalog products by id. The quote names each at the version listed when it is issued, with its skill hash. */
const skills = z
  .array(z.string().max(64))
  .max(20, "Pick at most 20 skills.")
  .refine((list) => new Set(list).size === list.length, "Pick each skill once.")
  .default([]);
/** The picture of the order the client's build drew: the draft's id and the version it is pinned to, carried into the terms unchanged. */
const figure = z
  .strictObject({
    seed: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "Give the figure's seed as a lowercase UUID."),
    version: z.number().int().min(1).max(65_535),
  })
  .optional()
  .describe("The picture of the order the client's build drew: the draft's id that seeds it, as a lowercase UUID, and the version of the picture the order is pinned to. Copied into the terms unchanged, so the web app shows the same picture on the hire's task page. Any number of hires may show one picture.");

/** The agent the client chose, by its id: quoted if it is free for the product, refused otherwise. */
const agent = z
  .string()
  .regex(/^\d{1,20}$/, "Give the agent as its decimal id.")
  .optional()
  .describe("The agent you choose, by its id, from GET /v1/agents: the desk quotes it if it is free for this product and refuses the quote with agent_unavailable otherwise. Left out, the desk picks one. Not with agentId, a renewal, which keeps its seat's agent.");

const capAmount = z.string().regex(/^\d{1,12}(\.\d{1,6})?$/, 'Give a cap in USDG as a decimal string, such as "20" or "12.5".');
/** A seat client's own caps on what its usage may come to in a month, in USDG: never above the desk's. */
const caps = z
  .strictObject({
    model: capAmount.optional().describe("The most this seat's model use may come to in a month, at most the desk's seats.modelCap."),
    spend: capAmount.optional().describe("The most this seat's spending may come to in a month, at most the desk's seats.spendCap."),
    allSeats: capAmount.optional().describe("The most every seat this wallet holds on the desk may use together, model use and spending, each seat counted over its current month. It is the wallet's: it replaces the one it set before and holds until it sets another."),
  })
  .optional()
  .describe("Caps of your own, in USDG, on what the seat's usage may come to. Usage is billed on your next renewal at cost plus the desk's handling fee, so these bound that bill. The terms' private part carries the caps that apply, yours or the desk's, so your signature covers them and the public terms do not show them. A renewal keeps the seat's caps unless it names new ones.");

/** Terminal work on the client's files, in a workroom with no network: private to the parties, and offered only where the desk runs one. */
const workroom = z
  .literal(true)
  .optional()
  .describe("Ask for a workroom: the agent works in a shell with no network, and from its first command every tool that reaches outside the desk is closed, so it can call out only before then. Web search, web fetch and connectors are off for the whole hire, which is private to its parties. A desk that offers no workroom refuses the quote.");
/** The client's files for the workroom: listed in the private terms, uploaded before the accept. */
const inputs = inputsSchema
  .optional()
  .describe("Files for the workroom, each by name, size in bytes and sha256, at most 20 and 255 MiB in all. The private terms list them; upload each with PUT /v1/quotes/{quoteId}/inputs/{name}, with your signature over the quote in x-engagement-signature, before you accept or pay, and the agent finds them read-only in /in. Only with workroom: true.");
/**
 * A runner hire: the workroom runs on Shipped's test machine, with a browser on the client's own sites, the hosts the
 * pages and commands need, and the client's sealed test secrets. The exact limits are the desk's (`/v1/config` runner);
 * these bounds only keep the request small.
 */
const runner = z
  .strictObject({
    sites: z.array(z.string().max(253)).max(50).default([]).describe("Hosts the agent opens as pages and tests, at most runner.sitesMax, such as app.example.com. Each must serve https://<site>/.well-known/shipped-agents.txt with your wallet's address on a line of its own: the desk reads it before it quotes."),
    hosts: z.array(z.string().max(253)).max(50).default([]).describe("Other hosts the pages or the commands need, such as an API or an RPC endpoint, at most runner.hostsMax. Never opened as pages. The public code hosts in runner.codeHosts are always reachable."),
    browser: z.boolean().default(false).describe("Give the agent a browser, at desktop and phone sizes, on your sites. Needs at least one site."),
    secrets: z.array(z.string().max(64)).max(50).default([]).describe("Names of test credentials you send sealed once you sign, at most runner.secretsMax, each capital letters, digits and underscores, such as DEPLOYER_KEY. Send each with PUT /v1/quotes/{quoteId}/secrets/{name} before you accept or pay. Commands see each as an environment variable of that name; the agent sees the name only."),
  })
  .optional()
  .describe("Run the workroom on Shipped's test machine, with network to your sites and hosts and the public code hosts, a browser on your sites, background commands and your sealed test secrets, if the desk's config shows runner. Only with workroom: true. The test machine is outside the attested enclave, and the report says so.");
/** A job's acceptance checks: run by the desk on the delivered files, evidence for the reviewer. */
const checks = checksSchema
  .optional()
  .describe("A job's acceptance checks, at most 5, each a command and the seconds it may run (at most 600). Once the agent delivers, the desk runs each in a fresh workroom, from /work, with the delivered files read-only in /work/out and your files in /in; a check passes when it exits 0 in time. The checks share /work, so name paths in full. The checks are evidence for the reviewer, and the reviewer's ruling decides the payment. Kept in the private terms; the agent can read them only once its workroom is in use. Only on a job with workroom: true.");

/** The caps a seat client asks for, as sent. */
export type AskedCaps = z.infer<typeof caps>;

/**
 * A job hire in parts: each part a share of the price with its own brief, or the hire's. Offered only where the desk
 * sets a minimum for a hire (SA_HIRE_MIN). The hire stays one job on Shipped's job registry, with one engagement, one
 * payment, one reviewer and one bond; the agent works each part and delivers one report with a section for each.
 */
const parts = z
  .array(
    z.strictObject({
      amount: z.string().regex(/^\d+(\.\d{1,6})?$/, 'Give each part\'s share in USDG as a decimal string, such as "20" or "12.5".').describe("The part's share of the price, in USDG, at least prices.jobMin. The parts' shares add up to amount."),
      title: z.string().min(3, "Write a part's title in 3 to 96 characters.").max(96, "Write a part's title in 3 to 96 characters.").optional().describe("The part's own title. Left out, the part takes the hire's."),
      brief: z.string().min(20, "Write a part's brief in 20 to 1,500 characters.").max(1500, "Write a part's brief in 20 to 1,500 characters.").optional().describe("What this part delivers. Left out, the part works from the hire's brief."),
    }),
  )
  .min(2, "A hire in parts has 2 parts or more. For one part, leave parts out.")
  .optional()
  .describe("Split the hire into parts, each with its share of amount and its own brief, or the hire's. Only on a desk that publishes hire in /v1/config.");

const KEY_DESCRIPTION = "Your own Anthropic API key, from the Claude Console, if the desk's config shows modelKeys: true. The agent's model calls for this hire then go to Anthropic on your key, and Anthropic bills them to your account. A seat's renewals then bill no model use; a job's or a run's price is the same either way. The desk checks the key with Anthropic before it quotes, seals it, and sends it only to Anthropic's API. It is never in the terms, the report or any response. Only API keys are taken: a Claude subscription's sign-in token is refused.";
/** The client's own Anthropic API key. Never stored with the quote or echoed: sealed apart, by the quote's id. */
const modelKey = z.string().max(512, "Paste the API key alone.").optional().describe(KEY_DESCRIPTION);
/**
 * Where to send email updates on a job or a run. Never in the terms or any answer: sealed apart, by the quote's id, and
 * deleted soon after the hire ends (src/notices.ts).
 */
const notifyEmail = z
  .string()
  .max(254, "Give one email address.")
  .regex(/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/, "Give one email address, such as you@example.com.")
  .optional()
  .describe("An email address for updates on this hire, if the desk's config shows notices: true. A link to confirm it goes there once the job is funded or the run's payment settles; after you confirm, it gets one email when the work is done, or when the hire stops before delivering and your payment comes back, and nothing else. The address is never in the terms, the report or any answer, and is deleted soon after the hire ends.");

export const seatQuoteRequest = z.strictObject({
  product: z.literal("seat"),
  client: address,
  brief,
  skills,
  visibility,
  ownPayees,
  /** The seat's own skills, each by name and skill hash: staged on the desk before the seat is recorded, loaded when it is. */
  uploads: z
    .array(z.strictObject({ name: z.string().max(64).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Name each skill as its manifest does."), hash: z.string().regex(/^0x[0-9a-fA-F]{64}$/, "Give each skill's hash as 0x and 64 hex characters.") }))
    .max(20, "Bring at most 20 skills of your own.")
    .refine((list) => new Set(list.map((u) => u.name)).size === list.length, "Name each skill of your own once.")
    .default([]),
  /** Renews a seat the client already holds. */
  agentId: z.string().regex(/^\d+$/, "Give the seat as its decimal agent id.").optional(),
  agent,
  caps,
  /** Attaches the trade skill: the agent trades the client's own account within this mandate. */
  trading: mandateRequest.optional(),
  figure,
  modelKey: z
    .string()
    .max(512, "Paste the API key alone.")
    .nullable()
    .optional()
    .describe(`${KEY_DESCRIPTION} On a renewal, null moves the next month to the desk's key, and leaving it out keeps the seat as it is: on the key it holds, if its month runs on one. Where the desk's config shows modelKeys: true, a renewal that leaves it out is quoted only with the read proof of the wallet that holds the seat.`),
});

const specialist = z.strictObject({
  agent: z.string().regex(/^[1-9]\d{0,19}$/),
  fee: capAmount.refine((value) => /[1-9]/.test(value), "Give a positive fee in USDG."),
  brief: brief.refine((value) => value.trim().length >= 20, "Describe the specialist's work in at least 20 characters."),
}).optional().describe("Allow the lead to hire this other agent once for this private brief. The fee and API allowance are added to the time ceiling. Unused funds are refunded.");

function validRun(run: { specialist?: z.infer<typeof specialist>; agent?: string; workroom?: true; mode?: "task"; minutes?: number; docsUrl?: string; skills?: string[]; apiBudget?: string }, ctx: z.RefinementCtx) {
  if (run.mode === "task") {
    if (run.specialist && (run.workroom || run.agent?.replace(/^0+(?=\d)/, "") === run.specialist.agent)) ctx.addIssue({ code: "custom", message: "Choose a different specialist and leave out the workroom." });
    if (!run.minutes || run.docsUrl !== undefined) ctx.addIssue({ code: "custom", message: "Give a task a minute limit and leave out docsUrl." });
    return;
  }
  if (!run.docsUrl || run.skills !== undefined || run.apiBudget !== undefined || run.specialist !== undefined) ctx.addIssue({ code: "custom", message: "Give a commissioned run a docsUrl. Only a task takes skills, a specialist or an API budget." });
}

/** A run request's fields, before the rules that tie them together, so a desk without the test machine can drop runner. */
const runRequest = z.strictObject({
  product: z.literal("run"),
  client: address,
  /** The product's public docs: the agent starts from here and nowhere else. */
  docsUrl: z.url({ protocol: /^https$/, error: "Give the docs as an https URL." }).optional(),
  mode: z.literal("task").optional().describe("For a one-off task, give minutes and omit docsUrl. Otherwise supply the product's docsUrl."),
  skills: skills.removeDefault().optional(),
  specialist,
  apiBudget: capAmount.optional().describe("Maximum USDG a task may spend on its selected APIs. Included in the minute rate unless a specialist is authorized. Defaults to zero."),
  minutes: z.number().int().min(1).max(1440).optional().describe("Prepay at most this many minutes at runMeter.perMinute. The desk charges each started minute on delivery and refunds the rest. Omit for a fixed-price run."),
  brief,
  agent,
  visibility,
  ownPayees,
  figure,
  workroom,
  inputs,
  // Named here only to be refused with the reason: a run has no reviewer to weigh them.
  checks,
  runner,
  modelKey,
  notifyEmail,
});

export const quoteRequest = z.discriminatedUnion("product", [
  z.strictObject({
    product: z.literal("job"),
    client: address,
    title: z.string().min(3, "Write the title in 3 to 96 characters.").max(96, "Write the title in 3 to 96 characters."),
    brief,
    /** USDG, as a decimal string. */
    amount: z.string().regex(/^\d+(\.\d{1,6})?$/, 'Give the price in USDG as a decimal string, such as "10" or "12.5".'),
    deadline: z.number().int("Give the deadline in whole unix seconds."),
    /** Who accepts or rejects the work: a wallet other than the client, or Shipped's council. */
    reviewer: z.union([z.literal("council"), address], 'Name "council" or a reviewer wallet other than the client.'),
    agent,
    visibility,
    ownPayees,
    skills,
    figure,
    workroom,
    inputs,
    checks,
    runner,
    parts,
    notifyEmail,
    subagents: z.literal(true, 'Say subagents: true, or leave it out.').optional().describe("With parts: work them at the same time, each by a subagent of its own under the hire's one agent. Only on a desk that publishes hire.subagents in /v1/config, which takes more parts this way."),
    modelKey,
  }),
  runRequest.superRefine(validRun),
  seatQuoteRequest,
], { error: (issue) => (issue.code === "invalid_union" ? 'Set product to "job", "run" or "seat".' : undefined) });

export type QuoteRequest = z.infer<typeof quoteRequest>;

const [job, run, seat] = quoteRequest.options;

/**
 * The quote request on a desk whose workrooms do not run on Shipped's test machine: the same fields less runner, so a
 * request that names one is refused as an unknown field, word for word as before the test machine existed.
 */
export const quoteRequestWithoutRunner = z.discriminatedUnion("product", [job.omit({ runner: true }), runRequest.omit({ runner: true }).superRefine(validRun), seat], { error: (issue) => (issue.code === "invalid_union" ? 'Set product to "job", "run" or "seat".' : undefined) });

const client = address.optional().describe("The wallet that will sign, when it is known. Its own limit applies on top of the address's.");

/** A brief as the client has written it before asking for a quote: the same fields, and the same limits, as a quote. */
export const draftRequest = z.discriminatedUnion(
  "product",
  [
    z.strictObject({ product: z.literal("job"), title: job.shape.title, brief: job.shape.brief, amount: job.shape.amount.optional().describe("The job's price, when it is set. Money the brief names at this price or at the job's bond is what the client pays or the agent locks, never a purchase."), parts: job.shape.parts.describe("A hire's parts, as the quote request will list them: each part's brief is read with the hire's, as the agent will read them."), client }),
    z.strictObject({ product: z.literal("run"), mode: run.shape.mode, specialist, skills: run.shape.skills, apiBudget: run.shape.apiBudget, docsUrl: run.shape.docsUrl, minutes: run.shape.minutes, brief: run.shape.brief, ownPayees: run.shape.ownPayees, client }).superRefine(validRun),
    z.strictObject({ product: z.literal("seat"), brief: seat.shape.brief, client }),
  ],
  { error: (issue) => (issue.code === "invalid_union" ? 'Set product to "job", "run" or "seat".' : undefined) },
);

export type DraftRequest = z.infer<typeof draftRequest>;
export type DraftInput = z.input<typeof draftRequest>;
