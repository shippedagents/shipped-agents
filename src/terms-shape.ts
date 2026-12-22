import { z } from "zod";
import { CHECK_SECONDS_MAX, CHECKS_MAX, EVIDENCE, INPUT_BYTES_MAX, INPUT_FILES_MAX } from "./workroom/wording.ts";
import { mandateSchema } from "./trading/mandate.ts";

/**
 * The terms' shapes, apart from the rest of the API's so the clients' quote check, which runs in a browser too, loads
 * only these. src/shapes.ts re-exports them.
 */

/** An agent's bond on a job of `price`: `bps` of the price, at most `cap` when the desk sets one. */
export const bondOf = (price: bigint, bps: number, cap: bigint | null = null) => {
  const share = (price * BigInt(bps)) / 10_000n;
  return cap !== null && share > cap ? cap : share;
};

/** The protocol limit per bundle. A desk may publish a smaller limit. */
export const BUNDLE_MAX = 100;
/** The request header by which a client says it reads a team's terms, sent with a renewal quote: its value is TEAM_TERMS. */
export const TEAM_TERMS_HEADER = "x-team-terms";
/** The most seats of a bundle signed seat by seat. Each has an engagement of its own, whose gas the desk pays. */
export const SEAT_BY_SEAT_MAX = 10;

const text = z.string();
const nullable = <T extends z.ZodType>(schema: T) => schema.nullable();
const units = z.string().regex(/^\d+$/).describe("USDG in base units: 6 decimals, so 1 USDG is 1000000.");

export const billSchema = z.strictObject({ fee: units, usage: nullable(z.strictObject({ due: units })).describe("For a renewal: the usage since the last bill, after top-up credit. The holder's usage statement itemises it."), total: units }).describe("A seat's price: the month's fee and the usage it bills.");

// The formats the terms' fields take. Every field of the public terms is held to one, so no free text rides in them.
const wallet = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const hash32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const decimal = z.string().regex(/^\d{1,78}$/);
const skillId = z.string().max(64).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);

const termsFields = {
  quoteId: uuid,
  product: z.enum(["job", "run", "seat"]),
  provider: wallet,
  agentId: decimal,
  agentWallet: wallet,
  client: wallet,
  price: z.strictObject({ amount: units, asset: z.string().regex(/^eip155:\d{1,12}:0x[0-9a-fA-F]{40}$/), symbol: z.literal("USDG"), decimals: z.literal(6) }),
  payment: z.enum(["shipped-job", "x402"]),
  mode: z.literal("task").optional().describe("A one-off task charged by the minute without a starting docs URL."),
  meter: z.strictObject({
    minutes: z.number().int().min(1).max(1440), perMinute: units,
    payout: z.literal("agent").optional().describe("Release the charge to the agent wallet in these terms."),
    specialist: z.strictObject({ agentId: decimal, wallet, fee: units }).optional().describe("Signed reservation for one other agent, payable only on delivery of its work."),
    apiBudget: units.optional().describe("The total USDG an agent may pay for x402 calls on a one-off task. Included in the price."),
  }).optional().describe("A run charged by the started minute. The price is the prepaid ceiling. Unused minutes return to the payer on delivery, with a full refund on failure."),
  skills: z.array(skillId),
  catalog: z
    .array(z.strictObject({ id: skillId, version: z.number().int(), skillVersion: z.string().regex(/^[0-9][0-9A-Za-z.+-]{0,31}$/), hash: hash32 }))
    .optional()
    .describe("The selected catalog skills, each at the catalog version the desk loads and with that version's skill hash. The desk refuses the hire when one is no longer offered at that version."),
  deadline: nullable(z.number().int()),
  seatDays: nullable(z.number().int()),
  review: nullable(z.strictObject({
    reviewer: z.union([wallet, z.literal("council")]),
    reviewerFee: units,
    window: z.number().int(),
    workerBond: units,
    bondAfterFunding: z.boolean().optional().describe("The agent posts its bond once the client has funded the price."),
    silenceSplitBps: z.number().int().optional().describe("The agent's share of the job, in basis points, if the reviewer stays silent: the largest whose share is no more than the bond. The agent keeps only the bond it posted and pays back anything beyond it."),
    fundBy: z.number().int().optional().describe("Unix seconds by which the client's payment has to land for the agent to take the job. A job funded later is given up, with nothing posted and the whole payment credited back."),
  })),
  stepOne: z.enum(["shipped-agents/delivery/v2", "shipped-agents/delivery/v3", "shipped-agents/delivery/v4"]).optional().describe("A job's step one, what its reviewer reads before ruling. v3 and v4, for a hire worked by subagents, show each part in place of the outline: whether it was delivered and the size of its section. v4 adds each part's share and what comes back to the client on an acceptance. v2 adds the report's outline (headings at the first level used, at most twelve, each cut to eight words or 80 characters, or 24 characters in scripts without spaces, with its section's size) and the first ten stuck points, each cut to 25 words or 250 characters, or 75 characters in scripts without spaces, with addresses removed and the rest counted. A job quoted before it carries none, and its step one is v1."),
  refund: z.strictObject({ rule: z.literal("shipped-agents/part-refund/v1"), from: z.number().int().describe("Unix seconds from which anyone can send the refund's order: three days after the last moment the reviewer can rule."), feeFrom: z.enum(["shipped", "client"]).describe("Who bears Shipped's fee on what comes back: shipped brings back the parts' whole shares, client those shares less the fee.") }).optional().describe("A hire worked by subagents: on an acceptance, the shares of the parts that were not delivered come back to the client. Step one gives the amount and the agent's signed order for it. A hire signed without it pays the whole price on an acceptance."),
  visibility: z.enum(["public", "parties"]),
  ownPayees: z.array(wallet),
  bill: nullable(billSchema).optional(),
  renews: nullable(decimal).optional().describe("For a renewal: the engagement of the seat month it continues."),
  figure: z.strictObject({ seed: uuid, version: z.number().int() }).optional().describe("The picture of the order as the client's build drew it: the draft's id that seeds it and the version of the picture the order is pinned to. The web app draws the same picture from these on the task page."),
  workroom: z.literal(true).optional().describe("The agent works in a workroom with no network, and every tool that reaches outside the desk closes at its first command. Always private to the parties."),
  runner: z.literal(true).optional().describe("With workroom: the workroom runs on Shipped's test machine, outside the attested enclave, with the network, browser and test secrets the private part names."),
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

/** The title v2 terms show for each product, in place of the one the client wrote. */
export const PUBLIC_TITLES = { job: "Shipped Agents job", run: "Commissioned run", seat: "Monthly seat" } as const;

/**
 * v2 terms, field by field: unknown keys are refused and every value is held to its format, so the client's words
 * cannot ride in the public terms under any key. The title is the product's own.
 */
export const termsV2Schema = z
  .strictObject({
    format: z.literal("shipped-agents/terms/v2"),
    private: hash32.describe("keccak256 of the private part's canonical JSON: the title, brief, docs address and a seat's own skills the client wrote, which the terms commit to without holding them."),
    title: z.enum([PUBLIC_TITLES.job, PUBLIC_TITLES.run, PUBLIC_TITLES.seat]).describe("The product's own title: Shipped Agents job, Commissioned run or Monthly seat."),
    ...termsFields,
  })
  .refine((t) => t.title === PUBLIC_TITLES[t.product], { message: "The title is not the product's own.", path: ["title"] })
  .describe("Terms that keep the client's words in a private part, committed to by hash.");

export const termsSchema = z.discriminatedUnion("format", [termsV1Schema, termsV2Schema]);

export const TEAM_TERMS = "shipped-agents/team-terms/v1";

/**
 * What one signature for a whole bundle covers. The registry records one engagement for the team, under the first
 * seat's agent, with this document's hash as its terms; the document names every seat by its agent and the hash of its
 * own terms, so each seat's hire is bound to the client's one signature.
 */
export const teamTermsSchema = z
  .strictObject({
    format: z.literal(TEAM_TERMS),
    bundleId: uuid,
    provider: wallet,
    client: wallet,
    agentId: decimal.describe("The agent the engagement names on the Engagement Registry: the first seat's."),
    total: units.describe("What the bundle's one payment comes to: every seat's price added."),
    seats: z.array(z.strictObject({ quoteId: uuid, agentId: decimal, termsHash: hash32.describe("keccak256 of the seat's own terms, served at /v1/terms/{hash}."), price: units })).min(2).max(BUNDLE_MAX),
    issuedAt: z.number().int(),
    validUntil: z.number().int(),
  })
  .refine((t) => t.seats[0]!.agentId === t.agentId, { message: "The engagement names the first seat's agent.", path: ["agentId"] })
  .refine((t) => new Set(t.seats.map((s) => s.agentId)).size === t.seats.length, { message: "Each seat has an agent of its own.", path: ["seats"] })
  .describe("The terms of a team of seats hired with one signature.");
export type TeamTerms = z.infer<typeof teamTermsSchema>;

/** A file's name in a workroom's /in: letters, digits, dots, dashes and underscores, never `..`, and never `checks`, where the checks go. */
export const inputName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, "Name each file with letters, digits, dots, dashes and underscores, starting with a letter or digit, in at most 100 characters.")
  .refine((name) => !name.includes("..") && name !== "checks", "A file's name cannot hold two dots in a row, or be checks.");

/** The client's files for a workroom, each by name, size in bytes and sha256: the agent finds them in /in. */
export const inputsSchema = z
  .array(z.strictObject({ name: inputName, size: z.number().int().min(0).max(INPUT_BYTES_MAX), sha256: z.string().regex(/^[0-9a-f]{64}$/, "Give each file's sha256 as 64 lowercase hex characters.") }))
  .max(INPUT_FILES_MAX, `Bring at most ${INPUT_FILES_MAX} files.`)
  .refine((list) => new Set(list.map((f) => f.name)).size === list.length, "Name each file once.")
  .refine((list) => list.reduce((sum, f) => sum + f.size, 0) <= INPUT_BYTES_MAX, "The files come to more than 255 MiB in all.");

/** A job's acceptance checks: each a command run on the delivered files, and the seconds it may take. */
export const checksSchema = z
  .array(z.strictObject({ command: z.string().min(1).max(16_000), timeoutSeconds: z.number().int().min(1).max(CHECK_SECONDS_MAX) }))
  .min(1)
  .max(CHECKS_MAX, `Name at most ${CHECKS_MAX} checks.`);

export const privateTermsSchema = z
  .strictObject({
    format: z.literal("shipped-agents/terms-private/v1"),
    salt: z.string().regex(/^0x[0-9a-f]{64}$/).describe("32 random bytes, so nobody can find the words by hashing guesses."),
    title: z.string().min(3).max(300),
    brief: z.string().min(1).max(1_500),
    specialistBrief: z.string().min(20).max(1_500).optional(),
    docsUrl: nullable(z.url({ protocol: /^https$/ })).describe("A commissioned product run's docs address. Null for other hires."),
    uploads: z.array(z.strictObject({ name: skillId, hash: hash32 })).max(20).describe("A seat's own skills by name and hash; empty for a job or a run."),
    inputs: inputsSchema.optional().describe("A workroom hire's files, each by name, size and sha256: the client uploads each before accepting, and the agent reads them in /in. Absent when it brings none."),
    checks: checksSchema.optional().describe("A workroom job's acceptance checks, each a command and its timeout: once the agent delivers, the desk runs each on the delivered files in a fresh workroom, and records whether it passed. Absent when the job names none."),
    evidence: z.literal(EVIDENCE).optional().describe("With checks, and only then: what they decide."),
    runner: z
      .strictObject({
        sites: z.array(z.string().max(253)).max(50).describe("Hosts the agent opens as pages and tests, each proven by its proof file."),
        hosts: z.array(z.string().max(253)).max(50).describe("Other hosts the pages or the commands may reach."),
        browser: z.boolean().describe("Whether the agent has a browser on the sites."),
        secrets: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/)).max(50).describe("The names of the client's sealed test secrets: never a value, nor a hash of one."),
        wait: z.number().int().min(1).max(3_600).describe("Seconds each of the hire's workrooms may wait for the test machine to open it, as the desk offered when it quoted. The timings in the terms allow for it."),
      })
      .optional()
      .describe("A runner hire's test machine: the sites and hosts it may reach, its browser and the names of its test secrets. Absent from every other hire."),
    parts: z
      .array(z.strictObject({
        amount: units.describe("The part's share of the price."),
        title: nullable(z.string().min(3).max(96)).describe("The part's own title, or null for the hire's."),
        brief: nullable(z.string().min(20).max(1_500)).describe("The part's own brief, or null for the hire's."),
      }))
      .min(2)
      .optional()
      .describe("A job hire in parts: each part's share of the price, which add up to it, and its own title and brief where it has them. The agent works each part from its own brief and delivers one report with a section for each part, in this order. Absent from a hire of one part."),
    subagents: z.literal(true).optional().describe("With parts: each part is worked by a subagent of its own, at the same time as the others, under the hire's one agent. The report carries a manifest the agent signed, with each part's subagent, its certificate and the hash of its part. Absent from a hire one agent works in turn."),
    caps: z
      .strictObject({
        model: units.describe("The most the month's model use may come to, at cost plus the handling fee."),
        spend: units.describe("The most the month's spending may come to, at cost plus the handling fee."),
        allSeats: nullable(units).describe("A new cap on what every seat the client holds on the desk may use together, each counted over its current month. It replaces the one the client set before; null leaves that one as it is."),
      })
      .optional()
      .describe("A seat month's caps on usage: the client's own, or the desk's where it set none. Usage is billed on the next renewal, so these bound that bill. Top-ups paid in the month raise them; the desk applies its own caps too, whichever is lower. Absent from every other hire."),
    trading: mandateSchema.optional().describe("A seat month's trading mandate, with the trade skill it attaches: the agent trades the client's own account on the venue within it, and the desk signs nothing outside it. Absent from every other hire, and from seats that do not trade."),
    invitedSingle: z.literal(true).optional().describe("Priced under hire.min for an invited client."),
    signs: z
      .strictObject({ signer: wallet, domain: hash32, type: hash32, perWeek: z.number().int().min(1).max(7), skillHash: hash32.optional() })
      .optional()
      .describe("The one EIP-712 message the agent's wallet signs for the client here, and its weekly limit."),
    model: z
      .strictObject({ provider: z.literal("anthropic"), key: z.literal("client"), name: z.string().min(1).max(100) })
      .optional()
      .describe("The hire runs on the client's own Anthropic API key, with the model named: Anthropic bills its model use to the client, and the desk charges nothing for it. A seat's model cap still holds as a limit. The key itself is never in the terms. Absent when the hire runs on the desk's key."),
  })
  .describe("What the client wrote, kept off the public terms: the title, the brief, a run's docs address, a seat's own skills, caps and trading mandate, a workroom hire's files and a job's acceptance checks, a job hire's parts, and whether the hire runs on the client's own model key. Its keccak256, as canonical JSON, is the terms' private.");

/**
 * Whether a private part holds only what its hire takes: a docs address for a run alone, own skills, caps and a trading
 * mandate for a seat alone, parts for a job alone, files for a workroom hire alone, acceptance checks, with what
 * they decide, for a workroom job alone, and a test machine for a runner hire alone, which is a workroom hire.
 */
export const privateFits = (product: "job" | "run" | "seat", part: { specialistBrief?: string; docsUrl: string | null; uploads: unknown[]; inputs?: unknown[]; checks?: unknown[]; evidence?: string; caps?: unknown; trading?: unknown; parts?: unknown[]; subagents?: boolean; signs?: unknown; invitedSingle?: true; runner?: unknown }, workroom = false, mode?: "task", delegated = false, runner = false) =>
  (part.specialistBrief !== undefined) === delegated &&
  (!delegated || (mode === "task" && !workroom)) &&
  runner === (part.runner !== undefined) &&
  (!runner || (workroom && product !== "seat")) &&
  (part.subagents === undefined || part.parts !== undefined) &&
  (part.signs === undefined || (product === "job" && part.parts === undefined)) &&
  (part.invitedSingle === undefined || (product === "job" && part.parts === undefined)) &&
  (mode === undefined || product === "run") &&
  (product === "run" && mode !== "task") === (part.docsUrl !== null) &&
  (product === "job" || part.parts === undefined) &&
  (product === "seat" || (part.uploads.length === 0 && part.caps === undefined && part.trading === undefined)) &&
  (workroom || part.inputs === undefined) &&
  ((product === "job" && workroom) || part.checks === undefined) &&
  (part.checks !== undefined) === (part.evidence !== undefined);
