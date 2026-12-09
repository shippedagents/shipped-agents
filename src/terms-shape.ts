import { z } from "zod";

/**
 * The terms' shapes, apart from the rest of the API's so the clients' quote check, which runs in a browser too, loads
 * only these. src/shapes.ts re-exports them.
 */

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
  skills: z.array(skillId),
  catalog: z
    .array(z.strictObject({ id: skillId, version: z.number().int(), skillVersion: z.string().regex(/^[0-9][0-9A-Za-z.+-]{0,31}$/), hash: hash32 }))
    .optional()
    .describe("A job's or a seat's catalog skills, each at the catalog version the desk loads and with that version's skill hash. The desk refuses the hire when one is no longer offered at that version."),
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
  visibility: z.enum(["public", "parties"]),
  ownPayees: z.array(wallet),
  bill: nullable(billSchema).optional(),
  renews: nullable(decimal).optional().describe("For a renewal: the engagement of the seat month it continues."),
  figure: z.strictObject({ seed: uuid, version: z.number().int() }).optional().describe("The picture of the order as the client's build drew it: the draft's id that seeds it and the version of the picture the order is pinned to. The web app draws the same picture from these on the task page."),
  workroom: z.literal(true).optional().describe("The agent works in a workroom with no network, and every tool that reaches outside the desk closes at its first command. Always private to the parties."),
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

export const privateTermsSchema = z
  .strictObject({
    format: z.literal("shipped-agents/terms-private/v1"),
    salt: z.string().regex(/^0x[0-9a-f]{64}$/).describe("32 random bytes, so nobody can find the words by hashing guesses."),
    title: z.string().min(3).max(300),
    brief: z.string().min(1).max(1_500),
    docsUrl: nullable(z.url({ protocol: /^https$/ })).describe("A run's docs address; null for a job or a seat."),
    uploads: z.array(z.strictObject({ name: skillId, hash: hash32 })).max(20).describe("A seat's own skills by name and hash; empty for a job or a run."),
  })
  .describe("What the client wrote, kept off the public terms: the title, the brief, a run's docs address and a seat's own skills. Its keccak256, as canonical JSON, is the terms' private.");

/** Whether a private part holds only what its product takes: a docs address for a run alone, own skills for a seat alone. */
export const privateFits = (product: "job" | "run" | "seat", part: { docsUrl: string | null; uploads: unknown[] }) => (product === "run") === (part.docsUrl !== null) && (product === "seat" || part.uploads.length === 0);
