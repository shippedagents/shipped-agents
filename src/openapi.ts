import { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import { BACKUP_CHECK_MIB, BACKUP_UPLOAD_SECONDS, backupReceipt } from "./backup-check.ts";
import { autoJobsQuery, autoRefusalsQuery } from "./board/auto.ts";
import { buyerRequest } from "./board/buyer.ts";
import { otcRequest } from "./board/otc.ts";
import { stockRequest } from "./board/stock.ts";
import { boardRequest } from "./board/worker.ts";
import type { Config } from "./config.ts";
import { adviceSchema, draftRequest } from "./briefs.ts";
import { skillStateSchema } from "./skills/staged.ts";
import { hiresQuery, hiresSchema } from "./hires.ts";
import { payeeBody, releaseBody, submitBody } from "./catalog.ts";
import { acceptedSchema, bundleQuoteSchema, capacitySchema, bundleViewSchema, configSchema, contactsSchema, errorSchema, featuredSchema, quoteLookupSchema, replayedSchema, messageSchema, messagesSchema, paidSchema, paymentSchema, quoteViewSchema, scheduleSchema, schedulesSchema, rosterSchema, seatListSchema, seatViewSchema, sentSchema, statementSchema, taskViewSchema, termsSchema, privateTermsSchema, topupSchema, unavailableSchema, wipeSchema } from "./hiring.ts";
import { accountsQuery, endSeatBody, exportQuery, holdingBuyBody, reasonBody, sweepBody, taskQuery, usageQuery } from "./operator.ts";
import { quoteRequest, seatQuoteRequest } from "./quote.ts";
import { BUNDLE_MAX, bundleRequest, SEAT_BY_SEAT_MAX } from "./bundles.ts";
import { clientSessionBody, contactsBody, endSessionsBody, lowerCapsBody, pageQuery, scheduleBody, seatMessageBody, sessionBody, sessionMessageBody, signedOnly, topupBody } from "./seats.ts";
import { signedBody } from "./skills/signed.ts";
import { revisionBody } from "./revisions.ts";
import { keyRemovalBody, modelKeyBody } from "./modelkeys.ts";
import { revisionsSchema } from "./shapes.ts";
import { tradingRecordSchema } from "./trading/shape.ts";

/** The body of accept and pay. Like every request schema in this document, it is the one the handler parses with. */
export const signatureBody = z.strictObject({ signature: z.string().regex(/^0x[0-9a-fA-F]{130,}$/, "Send { signature }: the client's EIP-712 signature over the quote's typedData.") });
/**
 * A bundle's consent: one signature over the team's typedData, which covers every seat, or one for each seat's own
 * engagement, in the bundle's order, for a bundle of SEAT_BY_SEAT_MAX seats or fewer.
 */
export const bundleSignatures = z.union([
  z.strictObject({ signature: z.string().regex(/^0x[0-9a-fA-F]{130,}$/, "Send { signature }: the client's EIP-712 signature over the bundle's team.typedData.").describe("The client's EIP-712 signature over team.typedData. It covers every seat.") }),
  z.strictObject({ signatures: z.array(z.string().regex(/^0x[0-9a-fA-F]{130,}$/)).min(2).max(SEAT_BY_SEAT_MAX).describe(`In place of signature, for a bundle of ${SEAT_BY_SEAT_MAX} seats or fewer: the client's EIP-712 signature over each seat's own typedData, in the order of the bundle's quotes. Each seat then has an engagement of its own on the registry.`) }),
], {
  error: ({ input }) => {
    const { signatures } = (input ?? {}) as { signatures?: unknown };
    return Array.isArray(signatures) && signatures.length > SEAT_BY_SEAT_MAX
      ? `signatures covers a bundle of ${SEAT_BY_SEAT_MAX} seats or fewer, and this has ${signatures.length}. For a larger bundle, sign team.typedData once and send it as { signature }; an up-to-date Shipped Agents package does. Nothing was charged.`
      : "Send { signature }, over the bundle's team.typedData, or { signatures }, one over each seat's own typedData.";
  },
});

const uuid = z.uuid();
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);
const agentId = z.string().regex(/^\d+$/);
const partNumber = z.string().regex(/^[1-9]\d{0,2}$/);
const boardJob = z.string().regex(/^[1-9][0-9]{0,15}$/);

const readySchema = z.strictObject({ ok: z.boolean(), checks: z.record(z.string(), z.strictObject({ ok: z.boolean(), detail: z.string() })) });
const opsAny = z.looseObject({}).describe("Operator view. Shapes may grow; fields are not removed.");
const owned = z.looseObject({}).describe("The fields are listed in the skills reference and on the catalog and seat pages of the documentation.");
const name = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);
const secretName = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);
const wallet = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
// The bodies the skills, secrets and catalog modules parse, each with the seat's or owner's EIP-191 signature.
const skillUpload = signedBody.extend({ bundle: z.unknown().describe("{ files: [{ path, content }] } with each file in base64, as npm run cli -- skills pack writes it. Sign hashJson(bundle).") });
const skillPick = signedBody.extend({ product: z.string().min(1).max(64).describe('Sign hashJson({ action: "skill.select", product }).') });
const secretInfo = z.strictObject({
  skill: name,
  name: secretName,
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  unreadable: z.literal(true).optional().describe("The sealed copy no longer opens: nothing can send it, and a run that needs it stops as stuck, until the holder stores it again. Both times are then the file's last modification time."),
});
const storedKey = z.strictObject({ modelKey: z.strictObject({ provider: z.literal("anthropic"), storedAt: z.number().int(), checkedAt: z.number().int() }) });
const removedKey = z.strictObject({ removed: z.literal(true), detail: z.string() });
const secretPut = signedBody.extend({ value: z.string().max(8_192).describe('Sign hashJson({ action: "secret.put", skill, name, value }).') });

type Media = "json" | "text" | "html" | "markdown" | "prometheus" | "binary";
interface Response {
  description: string;
  schema?: z.ZodType;
  media?: Media;
}
export interface Route {
  method: "get" | "post" | "put" | "delete";
  /** In Hono's form, with :params. */
  path: string;
  summary: string;
  tag: "hire" | "tasks" | "seats" | "catalog" | "record" | "operations" | "operator";
  /** `seat`: the holder's read proof. Actions on a seat carry their signature in the body instead. */
  auth?: "wallet" | "seat" | "operator" | "x402" | "webhook" | "engagement" | "session" | "seatSession";
  /** The signature covers an X-Wallet-Nonce, which the desk takes once. */
  nonce?: true;
  /** A seat read that an open read session (X-Seat-Session), or a session over the holder's seats (X-Client-Session), answers in place of a read proof. */
  session?: true;
  /** A seat action a session over the holder's seats (X-Client-Session) takes in place of the body's signature. */
  client?: true;
  params?: Record<string, z.ZodType>;
  query?: z.ZodObject;
  body?: z.ZodType;
  /** A body of raw bytes, not JSON: what it holds. */
  bytes?: string;
  responses: Record<number, Response>;
}

const problem = (description: string): Response => ({ description, schema: errorSchema });
const limited = { 429: problem("Too many requests. Wait for Retry-After seconds.") };
const takenUp = { 429: problem("This wallet took up too many quotes in a short time, or this address made too many requests. Wait for Retry-After seconds.") };
const unchecked = { 503: problem("A smart account's signature could not be checked against the chain now. Try again after Retry-After.") };
const holderRead = { 400: problem("The read proof is malformed."), 401: problem("Sign the read with the wallet that holds the seat. A read session does not open this."), 403: problem("That wallet does not hold the seat."), 404: problem("No client holds that seat."), ...unchecked };
const sessionRead = { ...holderRead, 401: problem("Sign the read with the wallet that holds the seat, or send an open read session in X-Seat-Session, or a session over your seats in X-Client-Session. A session that expired (session_expired), was ended or outlived the holding it was opened in (session_ended), or that this desk never opened (session_unknown) reads nothing."), 403: problem("That wallet, or the session's, does not hold the seat.") };
const clientOpened = z.strictObject({ token: z.string().describe("Send it as X-Client-Session. The desk keeps only its hash."), expiresAt: z.number().int(), wallet: z.string(), hours: z.number().int(), spend: z.string().describe("What its messages may pay in all, in USDG units.") });
const sessionOpened = z.strictObject({ token: z.string().describe("Send it as X-Seat-Session. The desk keeps only its hash."), expiresAt: z.number().int(), agentId: z.string(), wallet: z.string(), hours: z.number().int() });
const holderAct = { 400: problem("A field needs changing; detail names it."), 401: problem("Not the holder's signature, or the signed time is off."), 404: problem("No client holds that seat."), 409: problem("That signature was already used."), 410: problem("The seat's month ended or the seat was ended early; detail says whether it can still be renewed."), ...unchecked };

export const ROUTES: Route[] = [
  { method: "get", path: "/health", summary: "Liveness: the process answers.", tag: "operations", responses: { 200: { description: "Up.", schema: z.strictObject({ ok: z.literal(true) }) } } },
  { method: "get", path: "/ready", summary: "Readiness: each dependency the desk needs, as a named check.", tag: "operations", responses: { 200: { description: "Every check passes.", schema: readySchema }, 503: { description: "At least one check fails.", schema: readySchema } } },
  { method: "get", path: "/metrics", summary: "Prometheus metrics. An operator signature, or the scraper's bearer token whose sha256 is SA_METRICS_TOKEN_SHA256.", tag: "operator", auth: "operator", responses: { 200: { description: "Text exposition format.", media: "prometheus" }, 401: problem("Not signed by an operator, and no valid scraper token."), 403: problem("Not an operator wallet.") } },
  { method: "get", path: "/openapi.json", summary: "This document.", tag: "operations", responses: { 200: { description: "OpenAPI 3.1." } } },
  { method: "get", path: "/v1/capacity", summary: "How many agents can take a job hire of a given price now, with the agent's bond on it. Read it before splitting a hire: a hire goes to one agent, which works every part.", tag: "hire", query: z.strictObject({ amount: z.string().regex(/^\d{1,12}(\.\d{1,6})?$/).optional().describe("The hire's price in USDG. The desk's minimum for a hire, or its job minimum, when left out.") }), responses: { 200: { description: "The agents that can take it now, and the desk's hire settings.", schema: capacitySchema }, 400: { description: "amount is not a USDG amount.", schema: errorSchema } } },
  { method: "get", path: "/v1/config", summary: "Prices, caps and addresses the desk works with, and the till x402 payments go to.", tag: "hire", responses: { 200: { description: "The public configuration.", schema: configSchema } } },
  {
    method: "post",
    path: "/v1/quotes",
    summary: "Ask for a job, a product test, a one-off task by the minute or a monthly seat. With modelKey, on a desk whose config shows modelKeys: true, the hire runs on your own Anthropic API key: the desk checks it with Anthropic first, at no cost to you, and seals it apart from the quote.",
    tag: "hire",
    body: quoteRequest,
    responses: { 201: { description: "The terms and the typed data the client wallet signs.", schema: quoteViewSchema }, 400: problem("A field needs changing; detail names it. A model key that is not an Anthropic API key, or that Anthropic refused (model_key_refused), or a desk that takes no clients' keys (model_keys_off), or a key sent with a public hire, which runs on the desk's model (model_key_public), or notifyEmail on a desk that sends no email updates (bad_request). With runner: a test machine the desk does not offer as asked (bad_runner, runner_browser_off, runner_network_off, runner_secrets_off), a host that is not one of the sites or a subdomain of one (host_outside_sites), or a site whose proof file does not name the client (site_unproven). On a desk whose workrooms run on the test machine, a workroom quote without runner (runner_needed). On a desk without one, a request naming runner is refused as an unknown field (bad_request)."), 401: problem("A seat renewal's read proof does not hold, or a renewal that leaves modelKey out, on a desk whose config shows modelKeys: true, came without one (signature_required, the same answer for every seat)."), 403: problem("This wallet gets no new quotes."), 404: problem("A renewal for a seat this wallet does not hold."), 409: problem("The chosen agent is unavailable or the seat cannot be renewed now, or a renewal keeps the seat's own key and the seat holds none (model_key_missing). A client that sends a read proof and no X-Team-Terms header is told to update (client_outdated) when it renews a seat hired in a team and names no caps, or a seat whose renewal keeps its own model key. See detail."), 429: problem("Too many requests: wait for Retry-After seconds. Or this wallet asked for email updates on as many hires as a day allows (notice_limit): ask again without notifyEmail, or the next day. Or this wallet had as many hires on the test machine in the last day as the desk takes from one wallet (runner_client_limit)."), 503: problem("No agent is free (no_agent), the agent cannot take the job (agent_unavailable), the desk is paused (paused), or Anthropic could not be reached to check the model key (model_key_unchecked). Follow Retry-After when present. With runner: the test machine is offline (runner_unavailable, with Retry-After) or took all the hires it takes in a day (runner_desk_limit).") },
  },
  {
    method: "post",
    path: "/v1/briefs/check",
    summary: "Check a draft before a quote. The fixed rules need no wallet. For optional model review sign the four lines \"Shipped Agents\", \"Review briefs for one hour\", \"Desk <publicUrl>\" and \"At <unix seconds>\" (personal_sign) and send X-Wallet, X-Wallet-At and X-Wallet-Signature for up to an hour. The signer must match client if supplied and must be invited in private beta. Guests get the rules alone, with unsigned or not_invited when the rules pass. No hire or charge is made. The review at signing decides.",
    tag: "hire",
    body: draftRequest,
    responses: { 200: { description: "Accepted or declined, with the reason, what to change, and what the agent would deliver.", schema: adviceSchema }, 400: problem("A field needs changing; detail names it."), ...limited },
  },
  {
    method: "post",
    path: "/v1/invites/redeem",
    summary: "Redeem an invite code, on a desk in private beta: the wallet signs the four lines \"Shipped Agents\", \"Redeem invite <code>\", \"Desk <publicUrl>\" and \"At <unix seconds>\" (personal_sign), and the desk puts it on its invite list and spends one of the code's uses. A wallet redeeming the same code again spends nothing more. Every code that cannot be used, unknown, malformed, expired or spent, gets the same 403 invite_refused.",
    tag: "hire",
    body: z.object({ code: z.string(), wallet: z.string(), at: z.number().int(), signature: z.string() }),
    responses: { 200: { description: "The wallet is invited.", schema: z.object({ invited: z.literal(true), wallet: z.string() }) }, 400: problem("A field is missing."), 401: problem("The signature is not the wallet's, or not within five minutes of the desk's clock."), 403: problem("The code cannot be used (invite_refused)."), ...limited },
  },
  {
    method: "get",
    path: "/v1/invites/check",
    summary: "Whether a wallet may hire here: false only while the desk is invite only and the wallet is not on its list. It tells no more than a quote naming the wallet would.",
    tag: "hire",
    query: z.object({ wallet: z.string() }),
    responses: { 200: { description: "Whether the desk is invite only, and whether the wallet may hire.", schema: z.object({ inviteOnly: z.boolean(), invited: z.boolean() }) }, 400: problem("wallet is not an address.") },
  },
  {
    method: "get",
    path: "/v1/hires",
    summary: "The jobs, runs and seats the signing wallet holds on this desk, to that wallet alone. Sign the five lines of the hires message, with a nonce, in X-Wallet headers; the signed time must be within two minutes, and each nonce is taken once.",
    tag: "hire",
    auth: "wallet",
    nonce: true,
    query: hiresQuery,
    responses: { 200: { description: "The wallet's hires, newest first, and its seats. Empty lists for a wallet with none.", schema: hiresSchema }, 400: problem("The cursor or the read proof is malformed."), 401: problem("Not signed, signed at a time more than two minutes off, not the wallet's signature over this list, or a nonce already used."), ...limited, ...unchecked },
  },
  { method: "get", path: "/v1/quotes/:id", summary: "A quote as it was issued, where it stands, and the task it became, for picking up a hire after a restart. Its private part is null unless the hire is public, or the request carries the client's or the reviewer's read proof for that task in X-Wallet headers.", tag: "hire", params: { id: uuid }, responses: { 200: { description: "The quote.", schema: quoteLookupSchema }, 400: problem("The read proof is malformed."), 401: problem("The read proof is stale or not the wallet's signature."), 403: problem("The read proof is not the client's or the reviewer's."), 404: problem("No quote has that id."), ...unchecked } },
  { method: "get", path: "/v1/terms/:hash", summary: "A quote's terms, byte for byte as hashed into its engagement. v2 terms hold only a hash of what the client wrote.", tag: "hire", params: { hash }, responses: { 200: { description: "The terms document.", schema: termsSchema }, 404: problem("No terms have that hash.") } },
  {
    method: "get",
    path: "/v1/terms/:hash/private",
    summary: "What the client of v2 terms wrote: to anyone when the hire is public, and otherwise to the client and the reviewer on a read proof for the task the quote became, in X-Wallet headers.",
    tag: "hire",
    auth: "wallet",
    params: { hash },
    responses: { 200: { description: "The private part; its keccak256, as canonical JSON, is the terms' private.", schema: privateTermsSchema }, 400: problem("The read proof is malformed."), 401: problem("Sign the read request for the task."), 403: problem("Only the client and the reviewer read it; before the hire is recorded, only the wallet that asked for the quote has it."), 404: problem("No terms have that hash, or they are v1 terms, which keep nothing private."), ...unchecked },
  },
  {
    method: "post",
    path: "/v1/quotes/:id/accept",
    summary: "Accept a job quote with the client's signature. Sending it again returns the same task.",
    tag: "hire",
    params: { id: uuid },
    body: signatureBody,
    responses: { 201: { description: "The engagement is recorded and the job is open to fund. A repeated request gets the same task.", schema: acceptedSchema }, 202: { description: "The job is still being opened. Follow the task.", schema: acceptedSchema }, 400: problem("Not a job quote, or a bad body."), 401: problem("Not the client's signature."), 403: problem("This wallet gets no new work."), 404: problem("No quote has that id."), 409: problem("The quote was used, a catalog skill it names is no longer offered at its version, the client's wallet holds less USDG than this job and its other unfunded jobs need, or a workroom job's files were not all uploaded first (inputs_missing), or a runner job's test secrets were not all sent first (secrets_missing). Nothing was recorded."), 410: problem("The quote expired."), 422: problem("The brief was declined. Nothing was recorded or charged."), ...takenUp, 503: { description: "The desk is paused and takes no new work (paused), the agent cannot take the job right now, the brief could not be reviewed now, or the chain could not be read. When work the agent already took on keeps it busy, earliestDeadline names the earliest deadline it could take. A runner job: the test machine is offline (runner_unavailable) or took all the hires it takes in a day (runner_desk_limit).", schema: unavailableSchema } },
  },
  {
    method: "post",
    path: "/v1/quotes/:id/pay",
    summary: "Pay a run or seat quote over x402, with the client's signature. A refusal charges nothing, and sending it again returns the same task.",
    tag: "hire",
    auth: "x402",
    params: { id: uuid },
    body: signatureBody,
    responses: {
      202: { description: "Paid. The engagement opens once the payment settles.", schema: paidSchema },
      200: { description: "This quote was already paid: the same task, nothing charged.", schema: paidSchema },
      400: problem("Not a run or seat quote, or a bad body."),
      401: problem("Not the client's signature."),
      402: { description: "The x402 layer's answer: { \"error\": \"Payment required\" } with the requirements in the PAYMENT-REQUIRED header, or the reason a payment was refused in error. A payment taken that did not settle answers with error settlement_pending (it may still land, so do not pay again) or payment_not_settled (the chain shows no payment), and detail says what to do." },
      403: problem("This wallet gets no new work."),
      404: problem("No quote has that id."),
      409: problem("The quote was used, a catalog skill it names is no longer offered at its version, another client took the seat first, a seat's own skills its terms name were not sent first (skills_not_staged), a workroom run's files were not all uploaded first (inputs_missing), or a runner run's test secrets were not all sent first (secrets_missing)."),
      410: problem("The quote expired."),
      ...takenUp,
      422: problem("The brief was declined."),
      502: { description: "The x402 payment service failed; error says how." },
      503: problem("Payments are off, the desk is paused and takes no new work (paused), the agent cannot take the work, the brief could not be reviewed now, or the chain could not be read, the payment's check included (chain_unavailable: the payment was not taken, so send it again after Retry-After). A runner run: the test machine is offline (runner_unavailable) or took all the hires it takes in a day (runner_desk_limit)."),
    },
  },
  {
    method: "post",
    path: "/v1/bundles",
    summary: `Hire a team in one bundle. The protocol allows 2 to ${BUNDLE_MAX} seats. Check team.bundleMax in GET /v1/config when present. Below two, the desk declines new bundles. Availability can be lower. Set request.caps.model and request.caps.spend per seat and request.caps.allSeats across every seat the wallet holds. The desk picks free agents. Check each seat's terms, sign team.typedData once for all of them, then pay the total once.`,
    tag: "hire",
    body: bundleRequest.extend({ request: seatQuoteRequest.omit({ agentId: true, agent: true }) }),
    responses: { 201: { description: "The bundle: its total, when its first quote expires, every seat's quote, and the team's engagement to sign.", schema: bundleQuoteSchema }, 400: problem("A field needs changing; detail names it."), 403: problem("This wallet gets no new quotes."), 409: problem("The desk has fewer seats free than asked (not_enough_seats); detail says how many."), ...limited, 503: problem("The desk is paused and takes no new work, or Anthropic could not be reached to check the model key (model_key_unchecked).") },
  },
  { method: "get", path: "/v1/bundles/:id", summary: "A bundle and each seat's task once taken.", tag: "hire", params: { id: uuid }, responses: { 200: { description: "The bundle.", schema: bundleViewSchema }, 404: problem("No bundle has that id.") } },
  {
    method: "post",
    path: "/v1/bundles/:id/pay",
    summary: `Pay a bundle over x402, with the client's one signature over team.typedData, or, for a bundle of ${SEAT_BY_SEAT_MAX} seats or fewer, one for each seat's engagement, in the bundle's order, each over that seat's own typedData. The payment is exactly the bundle's total. Every seat is taken or none is, before the payment is accepted and again when it settles; if a seat cannot be taken when it settles, none is and the whole payment goes back. Sending it again returns the same tasks.`,
    tag: "hire",
    auth: "x402",
    params: { id: uuid },
    body: bundleSignatures,
    responses: {
      202: { description: "Paid. The seats open once the payment settles and the engagement is recorded.", schema: z.strictObject({ tasks: z.array(taskViewSchema) }) },
      200: { description: "This bundle was already paid: the same tasks, nothing charged.", schema: z.strictObject({ tasks: z.array(taskViewSchema) }) },
      400: problem("Neither one signature nor one for each seat, a payment that is not exactly the total, or a bad body."),
      401: problem("A signature is not the client's over the engagement it is sent for."),
      402: { description: "The x402 layer's answer: { \"error\": \"Payment required\" } with the requirements in the PAYMENT-REQUIRED header, or the reason a payment was refused in error. A payment taken that did not settle answers with error settlement_pending (it may still land, so do not pay again) or payment_not_settled (the chain shows no payment), and detail says what to do." },
      403: problem("This wallet gets no new work."),
      404: problem("No bundle has that id."),
      409: problem("A seat was taken by another client or paid on its own, or the bundle's total is not its seats' (bundle_changed): nothing was charged."),
      410: problem("A quote of the bundle expired."),
      ...takenUp,
      502: { description: "The x402 payment service failed; error says how." },
      503: problem("Payments are off, the desk is paused and takes no new work, or the chain could not be read to check the payment (chain_unavailable: the payment was not taken, so send it again after Retry-After)."),
    },
  },
  { method: "get", path: "/v1/tasks/:id", summary: "A task's state, links and payment.", tag: "tasks", params: { id: uuid }, responses: { 200: { description: "The task.", schema: taskViewSchema }, 404: problem("No task has that id.") } },
  {
    method: "get",
    path: "/v1/tasks/:id/report",
    summary: "The attested report. The desk holds it and can read it. A job delivered in two steps keeps it sealed until the chain shows the work accepted, and answers 403 sealed to everyone until then. A parties report needs the client's or reviewer's signature in X-Wallet headers.",
    tag: "tasks",
    auth: "wallet",
    params: { id: uuid },
    responses: { 200: { description: "The report, exactly as hashed." }, 400: problem("The read proof is malformed."), 401: problem("Sign the read request."), 403: problem("Only the client and the reviewer read this report (not_a_party); or, for a job delivered in two steps, the report is sealed until the chain shows the work accepted (sealed), with the reason."), 404: problem("No report yet."), ...unchecked },
  },
  {
    method: "get",
    path: "/v1/tasks/:id/parts/transcripts",
    summary: "Every delivered part's work log in one answer, for a hire worked by subagents: an object from each part's number to its lines, as /v1/tasks/{id}/parts/{part}/transcript serves them. A client that checks the report recounts the parts' requests and paid calls from it. Same reading rule as the report.",
    tag: "tasks",
    auth: "wallet",
    params: { id: uuid },
    responses: { 200: { description: "The parts' lines, by part.", media: "json" }, 400: problem("The read proof is malformed."), 401: problem("Sign the read request."), 403: problem("Only the client and the reviewer read them (not_a_party), or the report they come with is sealed until the chain shows the work accepted (sealed)."), 404: problem("No report yet, or a hire no subagent worked (no_part)."), ...unchecked },
  },
  {
    method: "get",
    path: "/v1/tasks/:id/parts/:part/transcript",
    summary: "One part's own work log, for a hire worked by subagents: every line of that subagent's work in order, as a JSON array. Its lines chain to the transcript head the report's manifest names for the part, which its subagent signed. Same reading rule as the report.",
    tag: "tasks",
    auth: "wallet",
    params: { id: uuid, part: partNumber },
    responses: { 200: { description: "The part's lines.", media: "json" }, 400: problem("The read proof is malformed."), 401: problem("Sign the read request."), 403: problem("Only the client and the reviewer read it (not_a_party), or the report it comes with is sealed until the chain shows the work accepted (sealed)."), 404: problem("No report yet, or the report lists no delivered part with that number (no_part)."), ...unchecked },
  },
  {
    method: "get",
    path: "/v1/tasks/:id/evidence",
    summary: "A runner hire's evidence from Shipped's test machine, as one tar: each browser step's screenshot, each session's video, the browser's log and its manifest. Its size and sha256 are the ones the report's runner.evidence names, and each file's too. The test machine is outside the attested enclave, so these files are as it reported them. Same reading rule as the report, and deleted with it.",
    tag: "tasks",
    auth: "wallet",
    params: { id: uuid },
    responses: { 200: { description: "The tar, streamed.", media: "binary" }, 400: problem("The read proof is malformed."), 401: problem("Sign the read request."), 403: problem("Only the client and the reviewer read the evidence (not_a_party), or the report it comes with is sealed until the chain shows the work accepted (sealed)."), 404: problem("No report yet, or this task has no evidence from the test machine (no_evidence)."), ...unchecked },
  },
  {
    method: "get",
    path: "/v1/tasks/:id/files",
    summary: "The files a workroom hire delivered from /work/out, as one tar: regular files and folders, sorted by name, owner 0 and time 0. Its sha256 is the one the report's workroom.files names. Same reading rule as the report, and deleted with it.",
    tag: "tasks",
    auth: "wallet",
    params: { id: uuid },
    responses: { 200: { description: "The tar, streamed.", media: "binary" }, 400: problem("The read proof is malformed."), 401: problem("Sign the read request."), 403: problem("Only the client and the reviewer read these files (not_a_party), or the report they come with is sealed until the chain shows the work accepted (sealed)."), 404: problem("No report yet, or this task delivered no files (no_files)."), ...unchecked },
  },
  {
    method: "get",
    path: "/v1/tasks/:id/evidence/:n",
    summary: "Interim evidence the agent posted on its job, numbered from 1, exactly as hashed on chain. Same reading rule as the report.",
    tag: "tasks",
    auth: "wallet",
    params: { id: uuid, n: z.string().regex(/^[1-9]\d{0,5}$/) },
    responses: { 200: { description: "The evidence document." }, 400: problem("The read proof is malformed."), 401: problem("Sign the read request."), 403: problem("Only the client and the reviewer read this task's evidence (not_a_party); or it is sealed with the report (sealed)."), 404: problem("No evidence with that number."), ...unchecked },
  },
  {
    method: "get",
    path: "/v1/tasks/:id/delivery",
    summary: "Step one of a job delivered in two steps, what its reviewer rules on: an outcome the desk reads from the record (on time, settled payments per asset, paid calls that answered with a success), the delivery time and deadline, each checklist section's count and salted keccak256 and how many sites the requests went to, as the desk took them from the report, no site or path named, each payment with its transaction, and the hashes that bind the full report. In shipped-agents/delivery/v2, the format a job's terms name in stepOne, it adds the report body's outline (headings at the first level used, at most twelve, each cut to eight words or 80 characters, or 24 characters in scripts without spaces, with its section's words, tables, links and code blocks; other heading levels are counted, never shown) and the first ten stuck points, each cut to 25 words or 250 characters, or 75 characters in scripts without spaces, with addresses removed and the rest counted; a job quoted before it has shipped-agents/delivery/v1, with neither. Its keccak256 is the job's evidence. A parties job needs the client's or reviewer's signature in X-Wallet headers, and so does a v2 step one while its report is sealed, public job or not.",
    tag: "tasks",
    auth: "wallet",
    params: { id: uuid },
    responses: { 200: { description: "Step one, exactly as hashed on the job's evidence." }, 400: problem("The read proof is malformed."), 401: problem("Sign the read request."), 403: problem("Only the client and the reviewer read step one of this delivery, and for a job Shipped's council reviews, the council's members with their own keys."), 404: problem("Not delivered yet, or a report delivered whole with no step one."), ...unchecked },
  },
  {
    method: "get",
    path: "/v1/tasks/:id/deliveries/:n",
    summary: "Step one of one delivery of a job, numbered from 1, exactly as its evidence on the job was posted: the first delivery, then the one each revision brought. /v1/tasks/{id}/delivery serves the one in force. Same reading rule as step one.",
    tag: "tasks",
    auth: "wallet",
    params: { id: uuid, n: z.string().regex(/^[1-9]$/) },
    responses: { 200: { description: "That delivery's step one, exactly as hashed on the job's evidence." }, 400: problem("The read proof is malformed."), 401: problem("Sign the read request."), 403: problem("Only the client and the reviewer read step one of this delivery, and for a job Shipped's council reviews, the council's members with their own keys."), 404: problem("No delivery with that number."), ...unchecked },
  },
  {
    method: "get",
    path: "/v1/tasks/:id/model-key",
    summary: 'The key a job or a run on your own key runs on, for its client alone, with a read proof as for the report: when it was stored and Anthropic last accepted it, whether you removed it, and, after the desk was restored from a backup, which holds no key, until when the hire waits for you to store one, and why its run last stopped for the key. What the task says anywhere else names no key. Never the key.',
    tag: "tasks",
    auth: "wallet",
    params: { id: uuid },
    responses: {
      200: { description: "The key's state.", schema: z.strictObject({ modelKey: z.strictObject({ storedAt: z.number().int().nullable(), checkedAt: z.number().int().nullable(), removed: z.boolean(), waitsUntil: z.number().int().nullable(), stopped: z.enum(["removed", "refused", "limited", "lost"]).nullable() }) }) },
      400: problem("A seat's task (wrong_route), or the read proof is malformed."),
      401: problem("Sign the read request. Asked first, so the answer says nothing of the hire until it is signed."),
      403: problem("Not the client's wallet (not_a_party)."),
      404: problem("No task has that id."),
      409: problem("The hire runs on the desk's key (not_on_own_key)."),
    },
  },
  {
    method: "put",
    path: "/v1/tasks/:id/model-key",
    summary: 'Replace the Anthropic API key a job or a run on your own key runs on: a run until it ends, a job until it is ruled on. Signed by the client over the lines "Shipped Agents task <id>", "Desk <publicUrl>", the unix time and hashJson({ action: "model-key.put", key }). The desk checks the key with Anthropic, seals it, and uses it from the agent\'s next model call. It is never shown again.',
    tag: "tasks",
    params: { id: uuid },
    body: modelKeyBody,
    responses: {
      200: { description: "Stored: when, and when Anthropic last accepted it. Never the key.", schema: storedKey },
      400: problem("Not an Anthropic API key, or Anthropic refused it (model_key_refused); a seat's task (wrong_route); or a field needs changing."),
      401: problem("Not the client's signature (bad_signature), or the signed time is more than ten minutes off (stale)."),
      404: problem("No task has that id."),
      409: problem("The hire runs on the desk's key (not_on_own_key), makes no more model calls (hire_ended), or the signature was already used (replayed)."),
      ...unchecked,
      503: problem("Anthropic could not be reached to check the key (model_key_unchecked), or the chain could not be read to check a smart-account signature. Try again in a minute."),
    },
  },
  {
    method: "post",
    path: "/v1/tasks/:id/model-key/delete",
    summary: 'Remove the Anthropic API key a job or a run on your own key runs on, signed by the client over hashJson({ action: "model-key.delete" }) as for replacing it. A working agent stops at its next model call: a run fails and its payment goes back; a job is delivered as stopped, for its reviewer to rule on, or, before its agent posts a bond, given up with the client\'s payment credited back.',
    tag: "tasks",
    params: { id: uuid },
    body: keyRemovalBody,
    responses: {
      200: { description: "Deleted, and what happens to the hire.", schema: removedKey },
      400: problem("A seat's task (wrong_route), or a field needs changing."),
      401: problem("Not the client's signature (bad_signature), or the signed time is more than ten minutes off (stale)."),
      404: problem("No task has that id, or it holds no key (no_model_key)."),
      409: problem("The hire runs on the desk's key (not_on_own_key), makes no more model calls (hire_ended), or the signature was already used (replayed)."),
      ...unchecked,
    },
  },
  {
    method: "get",
    path: "/v1/tasks/:id/revisions",
    summary: "A job's revision notes, in order, with who sent each, what came of it, and until when the desk takes another. Read like the report: a parties job needs the client's or reviewer's signature in X-Wallet headers.",
    tag: "tasks",
    auth: "wallet",
    params: { id: uuid },
    responses: { 200: { description: "The notes.", schema: revisionsSchema }, 400: problem("The read proof is malformed."), 401: problem("Sign the read request."), 403: problem("Only the client and the reviewer read this job's notes."), 409: problem("The task is not a job that can be revised (not_revisable)."), ...unchecked },
  },
  {
    method: "post",
    path: "/v1/tasks/:id/revisions",
    summary: "Ask the agent to revise a delivered job: a note of 1 to 2,000 characters from the client or the job's reviewer wallet, signed by it. Taken once step one is on the job and until the job's revisions.until, at most three a job and one at a time. The agent works on it within the same price, deadline and model budget and delivers again; its new step one is posted on the job and is in force once its hash is there. Until then step one stays as it is, and the reviewer can accept it. A revision the agent cannot work before the deadline or within what is left of the job's model budget, or a job already ruled on, ends without a new delivery, and the job is as it was.",
    tag: "tasks",
    params: { id: uuid },
    body: revisionBody,
    responses: {
      201: { description: "The job's notes, the new one last.", schema: revisionsSchema },
      400: problem("A field needs changing, or the note is empty or longer than 2,000 characters."),
      401: problem("Not the wallet's signature over the note's lines (bad_signature), or the signed time is more than ten minutes off (stale)."),
      403: problem("The wallet is neither the client nor the job's reviewer wallet (not_a_party)."),
      409: problem("Step one is not on the job yet (not_delivered); the job was ruled on or ended (job_ended); the deadline has passed (past_deadline) or is too close for the agent to work (too_late); the job had its three revisions (revisions_used); the agent is on another (revision_under_way); not a job that takes notes, such as one worked in a workroom or delivered before the desk took notes (not_revisable); or the signature was already used (replayed)."),
      ...unchecked,
    },
  },
  { method: "get", path: "/v1/tasks/:id/envelope", summary: "The report's public envelope: its hashes and attestation without the body. A private hire's envelope, and one first served while a job's report is sealed, carries a fixed line in place of the agent's summary.", tag: "tasks", params: { id: uuid }, responses: { 200: { description: "The envelope, exactly as first served. For a report delivered whole, its hash is the job's evidence; for a job delivered in two steps, step one's is." }, 404: problem("No report yet.") } },
  {
    method: "post",
    path: "/v1/sessions",
    summary: "Open a session over every seat your wallet holds: one signature over the lines \"Shipped Agents\", \"Read and send messages to the seats of <wallet> for <hours> hours\" (\"1 hour\" for one), \"Messages it sends may pay nothing\" or \"Messages it sends may pay at most <spend> USDG in all\", \"Desk <publicUrl>\", \"At <unix seconds>\" and \"Nonce <nonce>\", signed within five minutes. For 1 to 8 hours, or until it is ended, X-Client-Session lists your seats, reads each one's lists as a read session does, and sends messages to them, which pay no more than spend in all, across its seats and within each seat's own allowance, and add no mail contact. A seat that changes hands drops out of it. It never tops up, renews, schedules, adds contacts, skills or secrets, opens a note or deletes anything; messages it sent that have not started when it ends never run.",
    tag: "seats",
    body: clientSessionBody,
    responses: { 201: { description: "The session. At most 10 are open for one wallet; opening another ends the oldest.", schema: clientOpened }, 400: problem("A field needs changing; detail names it."), 401: problem("Not the wallet's signature over the session's lines, or the signed time is more than five minutes off."), 404: problem("The wallet holds no seat on this desk."), 409: problem("That signature was already used."), ...unchecked },
  },
  { method: "post", path: "/v1/sessions/end", summary: "End the session sent in X-Client-Session. Anyone holding the token may end it. Messages it sent that have not started fail and never run.", tag: "seats", auth: "session", responses: { 200: { description: "Whether a session was ended, and how many of its messages were stopped before they started.", schema: z.strictObject({ ended: z.boolean(), stopped: z.number().int() }) }, 400: problem("No X-Client-Session header.") } },
  { method: "post", path: "/v1/sessions/end-all", summary: "End every session on your seats, wherever it was opened: each session over all of them and each read session on one of them. One signature over \"Shipped Agents\", \"End every session on the seats of <wallet>, over all of them and on each\", \"Desk <publicUrl>\" and \"At <unix seconds>\". Messages those sessions sent that have not started never run.", tag: "seats", body: endSessionsBody, responses: { 200: { description: "How many sessions over the seats and read sessions on them were ended, and how many messages were stopped before they started.", schema: z.strictObject({ ended: z.number().int(), readSessions: z.number().int(), stopped: z.number().int() }) }, 400: problem("A field needs changing; detail names it."), 401: problem("Not the wallet's signature, or the signed time is more than five minutes off."), 409: problem("That signature was already used."), ...unchecked } },
  { method: "get", path: "/v1/seats", summary: "Every seat the session's wallet holds, active or in grace: each one's month, what it used against its allowances, and its three latest messages.", tag: "seats", auth: "session", responses: { 200: { description: "Your seats.", schema: seatListSchema }, 401: problem("Open a session with POST /v1/sessions and send it in X-Client-Session. One that expired (session_expired), was ended (session_ended) or that this desk never opened (session_unknown) lists nothing.") } },
  {
    method: "post",
    path: "/v1/seats/:agentId/sessions",
    summary: "Open a read session on your seat: one signature over the lines \"Shipped Agents\", \"Read seat <agentId> for 8 hours\", \"Desk <publicUrl>\", \"At <unix seconds>\" and \"Nonce <nonce>\". For 8 hours, or until it is ended or the seat changes hands, X-Seat-Session reads the seat, its messages and results, contacts, schedules, usage and notes by name. It never acts, never reads a note's text or the notebook export, and never shows a secret.",
    tag: "seats",
    params: { agentId },
    body: sessionBody,
    responses: { 201: { description: "The session. At most 10 are open on one holding; opening another ends the oldest.", schema: sessionOpened }, ...holderAct },
  },
  { method: "post", path: "/v1/seats/:agentId/sessions/end", summary: "End the read session sent in X-Seat-Session. Anyone holding the token may end it.", tag: "seats", auth: "seatSession", params: { agentId }, responses: { 200: { description: "Whether a session was ended.", schema: z.strictObject({ ended: z.boolean() }) }, 400: problem("No X-Seat-Session header.") } },
  { method: "post", path: "/v1/seats/:agentId/sessions/end-all", summary: 'End every read session open on your seat, wherever it was opened. Sign hashJson({ action: "sessions.end" }).', tag: "seats", params: { agentId }, body: signedOnly, responses: { 200: { description: "How many were ended.", schema: z.strictObject({ ended: z.number().int() }) }, ...holderAct } },
  { method: "get", path: "/v1/seats/:agentId", summary: "Your seat: its months, what it used against this month's allowance, notices and what to do next.", tag: "seats", auth: "seat", session: true, params: { agentId }, responses: { 200: { description: "The seat.", schema: seatViewSchema }, ...sessionRead } },
  {
    method: "post",
    path: "/v1/seats/:agentId/messages",
    summary: "Instruct a seat you hold. Send { text, key? } with X-Client-Session to skip signing each message, or omit the header and sign the seat message over sha256 of the text. Grok commands require a private seat and an individual signature over hashJson({ action: \"grok.qa\", text, externalCharges: true }). Reuse a key only to retry the same send on the same seat and session. A seat can have five messages from sessions waiting to start.",
    tag: "seats",
    client: true,
    params: { agentId },
    body: z.union([seatMessageBody.describe("With a wallet signature in the body"), sessionMessageBody.describe("With X-Client-Session")]),
    responses: { 202: { description: "Queued as a task. Warnings say when an allowance is nearly used.", schema: sentSchema }, ...holderAct, 401: problem("A Grok command requires a signature, the signature is invalid or stale, or the session is unknown, expired or ended."), 403: problem("The session's wallet does not hold this seat."), 409: { description: "That message was already sent (taskId names its task), or the month's allowance is used: top up to continue.", schema: replayedSchema }, 429: problem("This seat already has five messages from sessions waiting to start (too_many_queued), or this address made too many requests. Wait for Retry-After seconds.") },
  },
  { method: "get", path: "/v1/seats/:agentId/messages", summary: "Your messages and their results, newest first.", tag: "seats", auth: "seat", session: true, params: { agentId }, query: pageQuery, responses: { 200: { description: "One page.", schema: messagesSchema }, ...sessionRead } },
  { method: "get", path: "/v1/seats/:agentId/messages/:taskId", summary: "One message and its result.", tag: "seats", auth: "seat", session: true, params: { agentId, taskId: uuid }, responses: { 200: { description: "The message.", schema: messageSchema }, ...sessionRead } },
  { method: "get", path: "/v1/seats/:agentId/contacts", summary: "Who the seat may write to and be woken by, and how each came to be allowed.", tag: "seats", auth: "seat", session: true, params: { agentId }, responses: { 200: { description: "The contacts.", schema: contactsSchema }, ...sessionRead } },
  {
    method: "post",
    path: "/v1/seats/:agentId/contacts",
    summary: 'Allow addresses the seat may write to and be woken by. Sign hashJson({ action: "contacts.allow", addresses }).',
    tag: "seats",
    params: { agentId },
    body: contactsBody,
    responses: { 200: { description: "How many were added, and the contacts now.", schema: contactsSchema.extend({ added: z.number().int() }) }, ...holderAct, 503: problem("This desk has no mail.") },
  },
  { method: "get", path: "/v1/seats/:agentId/schedules", summary: "Recurring instructions and when each runs next.", tag: "seats", auth: "seat", session: true, params: { agentId }, responses: { 200: { description: "Schedules and their limits.", schema: schedulesSchema }, ...sessionRead } },
  {
    method: "post",
    path: "/v1/seats/:agentId/schedules",
    summary: 'Add a recurring instruction. Sign hashJson({ action: "schedule.add", text, days, times, timeZone }). Each run is a message and counts against the allowance.',
    tag: "seats",
    params: { agentId },
    body: scheduleBody,
    responses: { 201: { description: "Added.", schema: z.strictObject({ schedule: scheduleSchema }) }, ...holderAct, 409: problem("Over the limit on schedules or on runs a day.") },
  },
  { method: "post", path: "/v1/seats/:agentId/schedules/:id/delete", summary: 'Delete a schedule. Sign hashJson({ action: "schedule.delete", id }).', tag: "seats", params: { agentId, id: uuid }, body: signedOnly, responses: { 200: { description: "Deleted.", schema: z.strictObject({ deleted: z.string() }) }, ...holderAct } },
  { method: "get", path: "/v1/seats/:agentId/usage", summary: "The usage statement: each month's model cost and spending against its allowance, bills, what is not billed yet, and credit.", tag: "seats", auth: "seat", session: true, params: { agentId }, responses: { 200: { description: "The statement. The same as a page at /seats/{agentId}/usage.", schema: statementSchema }, ...sessionRead } },
  { method: "post", path: "/v1/seats/:agentId/topups", summary: 'Ask to raise this month\'s allowance, paid in advance over x402. Sign hashJson({ action: "usage.topup", model, spend }).', tag: "seats", params: { agentId }, body: topupBody, responses: { 201: { description: "The top-up to pay within the hour.", schema: z.strictObject({ topup: topupSchema }) }, ...holderAct, 429: problem("Three top-ups already wait for payment.") } },
  {
    method: "post",
    path: "/v1/seats/:agentId/topups/:id/pay",
    summary: "Pay a top-up over x402. Paying again charges nothing.",
    tag: "seats",
    auth: "x402",
    params: { agentId, id: uuid },
    responses: { 202: { description: "Paid. The allowance rises once it settles.", schema: z.strictObject({ topup: topupSchema }) }, 200: { description: "Already paid.", schema: z.strictObject({ topup: topupSchema }) }, 400: problem("The payment is not an exact USDG authorization for this top-up."), 402: { description: "The x402 layer's answer: { \"error\": \"Payment required\" } with the requirements in the PAYMENT-REQUIRED header, or the reason a payment was refused in error." }, 404: problem("No such top-up."), 409: problem("The top-up or this authorization was already used. Nothing more was charged."), 410: problem("The top-up expired or the seat is not active."), 502: { description: "The x402 payment service failed; error says how." }, 503: problem("This desk does not take x402 payments right now, or the chain could not be read to check the payment (chain_unavailable: the payment was not taken, so send it again after Retry-After).") },
  },
  { method: "post", path: "/v1/seats/:agentId/caps", summary: 'Lower this seat\'s caps for the rest of its month, or the wallet\'s cap across its seats, any of the three, in USDG units. A cap here only goes lower, to more than 0; a top-up raises one. A renewal carries the caps signed in its terms. Sign hashJson({ action: "caps.lower", model, spend, allSeats }), null for a cap left as it is.', tag: "seats", params: { agentId }, body: lowerCapsBody, responses: { 200: { description: "The seat, with its caps as they are now.", schema: z.strictObject({ seat: seatViewSchema }) }, ...holderAct, 400: problem("No cap named, or one at 0."), 409: problem("A cap that is not lower than the one in force (`not_lower`), or that signature was already used.") } },
  { method: "get", path: "/v1/seats/:agentId/trading", summary: "The seat's trading: its mandate in words, every order, cancel and refusal, the agent's fills with links, and the account read now with what the mandate leaves and the account's change over the day and the month. Only the holder reads it.", tag: "seats", auth: "seat", session: true, params: { agentId }, responses: { 200: { description: "The trading record.", schema: tradingRecordSchema }, ...sessionRead, 404: problem("No client holds that seat, or this desk does not trade.") } },
  { method: "post", path: "/v1/seats/:agentId/trading/stop", summary: 'Stop the seat\'s trading until the holder resumes it, renewals included: the desk cancels the orders the agent placed, closes every position in the markets the seat\'s mandates on that account have named with immediate orders, the holder\'s own there included, and leaves spot balances as they are. From then on the agent can only cancel its own orders. Works through the seat\'s grace, on its latest mandate. It stops this seat only: another seat trading the same account carries on. Sign hashJson({ action: "trading.stop" }).', tag: "seats", params: { agentId }, body: signedOnly, responses: { 200: { description: "When trading stopped, every cancel and close sent in each round, how many rounds it took, whether a fresh read of the account showed nothing left open, what is still open, and the record after.", schema: z.strictObject({ stopped: z.strictObject({ at: z.number().int(), by: z.enum(["agent", "client", "desk"]) }), cancelled: z.array(z.strictObject({ market: z.string(), oid: z.number().int(), ok: z.boolean(), error: z.string().nullable() })), closed: z.array(z.strictObject({ market: z.string(), size: z.string(), ok: z.boolean(), error: z.string().nullable() })), rounds: z.number().int().describe("Rounds of reading the account and sending what was left, at most 3."), flat: z.boolean().describe("True when a read of the account after the last round showed none of the agent's orders resting and no position worth $10 or more in the mandate's markets."), open: z.array(z.strictObject({ kind: z.enum(["order", "unanswered", "position"]).describe("order: one of the agent's orders still resting; unanswered: an order of the agent's whose answer was lost and that may still land until its action expires, about a minute after it was signed; position: a position in the mandate's markets."), market: z.string(), oid: z.number().int().nullable().describe("The resting order's id; null for the others."), cloid: z.string().nullable().describe("The client order id an order of the agent's was placed with."), size: z.string().nullable(), value: z.string().nullable(), small: z.boolean().describe("Worth under $10 at the market's price, which Hyperliquid takes no order for.") })).describe("What that read showed still open."), error: z.string().nullable().describe("Why it is not flat, when it is not. The desk runs the stop again until it is, unless the seat's key is no longer approved."), record: tradingRecordSchema }) }, ...holderAct, 409: problem("The seat has carried no trading mandate, or that signature was already used.") } },
  { method: "post", path: "/v1/seats/:agentId/trading/resume", summary: 'Lift the seat\'s stop: the agent may trade again within its mandate. Nothing else lifts a stop. Sign hashJson({ action: "trading.resume" }).', tag: "seats", params: { agentId }, body: signedOnly, responses: { 200: { description: "When trading resumed, when it had stopped, and the record after.", schema: z.strictObject({ resumed: z.number().int(), stoppedAt: z.number().int(), record: tradingRecordSchema }) }, ...holderAct, 409: problem("The seat has carried no trading mandate, its trading is not stopped (`not_stopped`), or that signature was already used.") } },
  { method: "post", path: "/v1/seats/:agentId/renewal/cancel", summary: 'Take back a paid renewal whose month has not started; its fee is refunded in full. Nothing renews by itself. Sign hashJson({ action: "renewal.cancel" }).', tag: "seats", params: { agentId }, body: signedOnly, responses: { 200: { description: "The seat, and the renewals refunded.", schema: z.strictObject({ seat: seatViewSchema, refunded: z.array(z.string()) }) }, ...holderAct, 409: problem("No paid renewal to take back, one is being recorded, or that signature was already used.") } },
  { method: "post", path: "/v1/seats/:agentId/data/delete", summary: 'Delete the seat\'s data now: notes, memory, mail, skills, secrets, schedules and message contents. The seat runs on, empty. Sign hashJson({ action: "data.delete" }).', tag: "seats", params: { agentId }, body: signedOnly, responses: { 200: { description: "Every part is clean.", schema: wipeSchema }, ...holderAct, 409: problem("A message is still running. Try again once it finishes."), 500: { description: "A part could not be wiped. The desk logs it for its operator, and releasing the seat wipes it again.", schema: wipeSchema } } },
  { method: "get", path: "/v1/seats/:agentId/notes", summary: "The seat's notebook: each note and where to download it.", tag: "seats", auth: "seat", session: true, params: { agentId }, responses: { 200: { description: "The notes.", schema: z.strictObject({ notes: z.array(z.strictObject({ name: z.string(), bytes: z.number().int().nullable().describe("Null for a note that cannot be opened."), unreadable: z.literal(true).optional().describe("The note's stored copy can no longer be opened: it is left out of the notebook export until it is removed or written again."), url: z.string().describe("Where to download the note as Markdown.") })), notebook: z.string() }) }, ...sessionRead } },
  { method: "get", path: "/v1/seats/:agentId/notes/:name", summary: "One note as Markdown.", tag: "seats", auth: "seat", params: { agentId, name: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/) }, responses: { 200: { description: "The note.", media: "markdown" }, ...holderRead, 409: problem("The note's stored copy can no longer be opened (note_unreadable). Remove it; the agent can write it again.") } },
  { method: "post", path: "/v1/seats/:agentId/notes/:name/delete", summary: 'Remove one note from the notebook, such as one that can no longer be opened. Sign hashJson({ action: "note.delete", name }).', tag: "seats", params: { agentId, name: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/) }, body: signedOnly, responses: { 200: { description: "Removed.", schema: z.strictObject({ deleted: z.string() }) }, ...holderAct } },
  { method: "get", path: "/v1/seats/:agentId/notebook", summary: "The whole notebook as one Markdown document.", tag: "seats", auth: "seat", params: { agentId }, responses: { 200: { description: "Every note.", media: "markdown" }, ...holderRead } },
  {
    method: "put",
    path: "/v1/quotes/:id/inputs/:name",
    summary: "Upload one of the files a workroom quote's private terms list, by the name they give it, before you accept or pay, with the signature you made over the quote. The desk checks the signature before it reads any of the body, reads no more than the size the terms name, checks the size and sha256 as it reads, and keeps the file sealed until the hire's work is over; a quote that lapses unaccepted loses its files. A file has a minute, and a second a MiB, to arrive. A file already stored answers at once. A wallet holds at most 256 MiB of files across its quotes not yet accepted.",
    tag: "hire",
    auth: "engagement",
    params: { id: uuid, name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/) },
    bytes: "The file's bytes, exactly; Content-Length, when sent, must be the size the terms name.",
    responses: {
      201: { description: "Stored, or stored already.", schema: z.strictObject({ name: z.string(), size: z.number().int(), sha256: z.string(), stored: z.literal(true) }) },
      400: problem("The quote's terms name no files (no_inputs)."),
      404: problem("On a desk that offers no workroom, no_workrooms. Otherwise, without the client's signature over the quote, the same not_found for every request; with it, the terms name no file by that name (not_in_terms)."),
      408: problem("The file did not arrive in its time, a minute and a second a MiB (upload_too_slow). Nothing was kept; upload it again."),
      409: problem("The hire is accepted, so its files are fixed (quote_used), or this file is being uploaded already (uploading)."),
      410: problem("The quote expired."),
      422: problem("The bytes are not the file the terms name: another size, or another sha256 (file_mismatch); nothing was kept. Or this wallet already has 256 MiB of files on quotes not yet accepted (wallet_files_full), or the quotes asked from your network address have 512 MiB (caller_files_full)."),
      507: problem("No room for this file now (no_room). Nothing was kept; try again later."),
    },
  },
  {
    method: "get",
    path: "/v1/quotes/:id/inputs",
    summary: "Which of a workroom quote's files the desk holds, asked with the signature the client made over the quote: a hire picked up again sends only the rest.",
    tag: "hire",
    auth: "engagement",
    params: { id: uuid },
    responses: {
      200: { description: "Each file the terms list, and whether the desk holds it.", schema: z.strictObject({ inputs: z.array(z.strictObject({ name: z.string(), size: z.number().int(), sha256: z.string(), received: z.boolean() })) }) },
      404: problem("On a desk that offers no workroom, no_workrooms. Otherwise, without the client's signature over the quote, the same not_found for every request."),
    },
  },
  {
    method: "put",
    path: "/v1/quotes/:id/secrets/:name",
    summary: "Send one of the test secrets a runner quote's private terms name, by that name, before you accept or pay, with the signature you made over the quote. The value is the request's body, UTF-8, at most 4,096 bytes. The desk seals it, never logs or answers it, hands it to the test machine only inside the hire's workroom, sealed to that machine's own key, and deletes it when the workroom closes, the quote lapses or the work fails. Sending it again before you accept replaces it.",
    tag: "hire",
    auth: "engagement",
    params: { id: uuid, name: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/) },
    bytes: "The secret's value, as UTF-8 text.",
    responses: {
      201: { description: "Sealed and kept.", schema: z.strictObject({ name: z.string(), stored: z.literal(true) }) },
      400: problem("The quote's terms name no test secrets (no_secrets)."),
      404: problem("Without the client's signature over the quote, the same not_found for every request; with it, the terms name no secret by that name (not_in_terms). A desk without a test machine serves no such route, so it answers not_found as for any path it does not serve."),
      409: problem("The hire is accepted, so its secrets are fixed (quote_used)."),
      410: problem("The quote expired."),
      413: problem("The value is over 4,096 bytes (secret_too_large). Nothing was kept."),
      422: problem("The value is empty (empty_secret) or not UTF-8 text (bad_secret). Nothing was kept."),
    },
  },
  {
    method: "get",
    path: "/v1/quotes/:id/secrets",
    summary: "Which of a runner quote's test secrets the desk holds, by name, asked with the signature the client made over the quote. Never a value.",
    tag: "hire",
    auth: "engagement",
    params: { id: uuid },
    responses: {
      200: { description: "Each secret the terms name, and whether the desk holds it.", schema: z.strictObject({ secrets: z.array(z.strictObject({ name: z.string(), received: z.boolean() })) }) },
      404: problem("Without the client's signature over the quote, the same not_found for every request. A desk without a test machine serves no such route, so it answers not_found as for any path it does not serve."),
    },
  },
  {
    method: "post",
    path: "/v1/quotes/:id/skills",
    summary: "Stage one of a seat's own skills against the unpaid seat quote whose terms name it by its skill hash, before the seat exists. The desk takes only those exact files, checks them as at any upload (200 files, 256 KB a file, 2 MB in all, text only, paths of at most 512 characters), keeps them sealed, serves them back to nobody, loads them when the seat is recorded, and drops them if the quote lapses or the seat never opens. No signature of its own: the client's signature on the terms covers the hash.",
    tag: "hire",
    params: { id: uuid },
    body: z.strictObject({ bundle: z.unknown().describe("{ files: [{ path, content }] } with each file in base64, as npm run cli -- skills pack writes it.") }),
    responses: { 201: { description: "Staged.", schema: z.strictObject({ name: z.string(), hash: z.string(), state: z.literal("staged") }) }, 400: problem("Not a seat quote, or the bundle is not one the desk reads."), 404: problem("No quote has that id."), 409: problem("The terms name no skill of your own with this name and these files' hash (not_in_terms, the same answer either way), or the quote is paid (quote_paid)."), 410: problem("The quote lapsed."), 413: problem("The request is over 3 MB."), 422: problem("The skill check refused the bundle; problems lists each one.") },
  },
  { method: "get", path: "/v1/seats/:agentId/skills/status", summary: "Each of your seat's skills, loaded or not and why: its own, those staged at hire, and its catalog picks.", tag: "seats", auth: "seat", session: true, params: { agentId }, responses: { 200: { description: "One entry per skill.", schema: z.strictObject({ skills: z.array(skillStateSchema) }) }, ...sessionRead } },
  { method: "get", path: "/v1/seats/:agentId/skills", summary: "The skills the seat loads now, with their hashes.", tag: "seats", params: { agentId }, responses: { 200: { description: "Current skills.", schema: owned } } },
  { method: "post", path: "/v1/seats/:agentId/skills", summary: "Install or replace one of your seat's own skills.", tag: "seats", params: { agentId }, body: skillUpload, responses: { 201: { description: "Installed, with its hash.", schema: owned }, ...holderAct, 422: problem("The skill check refused the bundle; problems lists each one.") } },
  { method: "post", path: "/v1/seats/:agentId/skills/catalog", summary: "Pick a catalog skill for your seat, or move a pick to the version listed now.", tag: "seats", params: { agentId }, body: skillPick, responses: { 200: { description: "Picked.", schema: owned }, ...holderAct } },
  { method: "post", path: "/v1/seats/:agentId/skills/:name/remove", summary: 'Remove one of your skills or a catalog pick. Sign hashJson({ action: "skill.remove", name }).', tag: "seats", params: { agentId, name }, body: signedBody, responses: { 200: { description: "Removed.", schema: owned }, ...holderAct } },
  {
    method: "put",
    path: "/v1/seats/:agentId/model-key",
    summary: 'Replace the Anthropic API key a seat on your own key runs on, while this month or one paid ahead runs on it. Sign hashJson({ action: "model-key.put", key }). The desk checks the key with Anthropic, seals it, and uses it from the agent\'s next model call. It is never shown again.',
    tag: "seats",
    params: { agentId },
    body: modelKeyBody,
    responses: {
      200: { description: "Stored: when, and when Anthropic last accepted it. Never the key.", schema: storedKey },
      ...holderAct,
      400: problem("Not an Anthropic API key, such as a Claude subscription's sign-in token, or Anthropic refused it (model_key_refused). detail says which."),
      409: problem("The seat runs on the desk's key (not_on_own_key), or the signature was already used (replayed)."),
      503: problem("Anthropic could not be reached to check the key (model_key_unchecked), or the chain could not be read to check a smart-account signature. Try again in a minute."),
    },
  },
  {
    method: "post",
    path: "/v1/seats/:agentId/model-key/delete",
    summary: 'Remove the seat\'s Anthropic API key. Sign hashJson({ action: "model-key.delete" }). A message under way stops at the agent\'s next model call, and the seat takes no message until a key is stored again.',
    tag: "seats",
    params: { agentId },
    body: keyRemovalBody,
    responses: { 200: { description: "Deleted.", schema: removedKey }, ...holderAct, 404: problem("No client holds that seat, or it holds no key (no_model_key)."), 409: problem("The seat runs on the desk's key (not_on_own_key), or the signature was already used (replayed).") },
  },
  { method: "put", path: "/v1/seats/:agentId/secrets/:skill/:name", summary: "Store a secret for one of the seat's skills. The agent never sees it.", tag: "seats", params: { agentId, skill: name, name: secretName }, body: secretPut, responses: { 201: { description: "Stored: its name and times.", schema: owned }, ...holderAct } },
  { method: "post", path: "/v1/seats/:agentId/secrets/list", summary: 'The seat\'s secrets, names and times only. Sign hashJson({ action: "secret.list" }).', tag: "seats", params: { agentId }, body: signedBody, responses: { 200: { description: "Names and times, never values.", schema: z.strictObject({ secrets: z.array(secretInfo) }) }, ...holderAct } },
  { method: "post", path: "/v1/seats/:agentId/secrets/:skill/:name/delete", summary: 'Delete a secret. Sign hashJson({ action: "secret.delete", skill, name }).', tag: "seats", params: { agentId, skill: name, name: secretName }, body: signedBody, responses: { 200: { description: "Deleted.", schema: owned }, ...holderAct } },
  { method: "get", path: "/v1/agents", summary: "The desk's agents a client can choose from when quoting: each one's name, what it takes, whether it is free for that now, the skills it loads and the work its record shows. Name one as agent in a quote request.", tag: "record", responses: { 200: { description: "The agents, by id. Retired agents are left out.", schema: rosterSchema } } },
  { method: "get", path: "/v1/featured", summary: "The report this desk features as an example of finished work: a public job its reviewer accepted, or a public commissioned run, with what was asked, what came back, what it cost and where to check it. Served only while the report passes every check a reader makes with npm run cli -- report, which the desk runs again every few minutes through its own API; nothing is served in its place.", tag: "record", responses: { 200: { description: "The featured report.", schema: featuredSchema }, 404: problem("No report is featured, or the one named does not pass every check right now.") } },
  { method: "get", path: "/v1/agents/:agentId/skills", summary: "An agent's skill record: what it loads now and every change, with hashes.", tag: "record", params: { agentId }, responses: { 200: { description: "The record.", schema: owned } } },
  { method: "post", path: "/v1/inbound/email", summary: "The mail provider's webhook for seat inboxes: Resend (Svix signatures) or Mailgun.", tag: "seats", auth: "webhook", responses: { 200: { description: "Received. Mail to an address nobody holds is dropped and still acknowledged.", schema: z.strictObject({ ok: z.literal(true), stored: z.number().int(), dropped: z.number().int(), events: z.number().int(), duplicate: z.boolean() }) }, 400: problem("Not an event or message the desk reads."), 401: problem("Not signed by the provider."), 404: problem("No inbox is configured."), 413: problem("The body is over 40 MB, the limit on this webhook."), 502: problem("The message could not be read from the provider, so the provider retries.") } },
  { method: "post", path: "/v1/mail/unsubscribe/:token", summary: "One-click unsubscribe from a seat's mail (RFC 8058). The address is never mailed by that seat again.", tag: "seats", params: { token: z.string().min(16).max(2_048) }, responses: { 200: { description: "Unsubscribed.", schema: z.strictObject({ unsubscribed: z.literal(true) }) }, 404: problem("Not a link this desk sent.") } },
  { method: "get", path: "/v1/catalog", summary: "Listed products, in order of name. Placement is never sold.", tag: "catalog", responses: { 200: { description: "The catalog.", schema: owned } } },
  { method: "post", path: "/v1/catalog/submissions", summary: "Submit a product, or an update, signed by its owner wallet: personal_sign over \"Shipped Agents catalog {id}\\nDesk {publicUrl}\\n{at}\\n{content hash}\". Every submission is reviewed.", tag: "catalog", body: submitBody, responses: { 202: { description: "Queued for review.", schema: owned }, 400: problem("A field needs changing."), 401: problem("Not the owner's signature."), 403: problem("Another wallet lists a product under that id."), 409: problem("The statement was already used."), 422: problem("The product or its skill was refused; problems lists each reason.") } },
  { method: "get", path: "/v1/catalog/submissions/:id", summary: "A submission's review state, and the reason when it was rejected.", tag: "catalog", params: { id: uuid }, responses: { 200: { description: "The submission.", schema: owned }, 404: problem("No submission has that id.") } },
  { method: "get", path: "/v1/catalog/:id", summary: "A listed product with every version and its hash, and the payees whose payments count toward it.", tag: "catalog", params: { id: name }, responses: { 200: { description: "The product.", schema: owned }, 404: problem("Nothing is listed under that id.") } },
  { method: "get", path: "/v1/catalog/:id/bundle", summary: "A listed version's files, to check against its hash.", tag: "catalog", params: { id: name }, query: z.object({ version: z.string().regex(/^\d+$/).optional() }), responses: { 200: { description: "The bundle.", schema: owned }, 404: problem("No listed version.") } },
  { method: "post", path: "/v1/catalog/:id/withdraw", summary: 'Withdraw a product, signed by its owner as a submission is, over hashJson({ action: "catalog.withdraw", product }).', tag: "catalog", params: { id: name }, body: signedBody, responses: { 200: { description: "Withdrawn.", schema: owned }, 400: problem("A field needs changing."), 401: problem("Not the owner's signature."), 403: problem("Another wallet owns the product."), 404: problem("Nothing is listed under that id."), 409: problem("The statement was already used.") } },
  { method: "post", path: "/v1/catalog/:id/payees/:payee", summary: "As a payee wallet, sign that payments to it count toward the product its owner lists. EIP-712 Payee { product, owner, desk, deadline }, domain { name: \"Shipped Agents\", version: \"1\", chainId }; the deadline is at most 7 days ahead.", tag: "catalog", params: { id: name, payee: wallet }, body: payeeBody, responses: { 200: { description: "Payments to the wallet count toward the product.", schema: owned }, 400: problem("A field needs changing, or the deadline is past or too far ahead."), 401: problem("Not the payee wallet's signature over this statement."), 404: problem("No submission of the product by that owner names the wallet."), 409: problem("The statement was already used, or payments to the wallet count toward another product: release it there first.") } },
  { method: "post", path: "/v1/catalog/:id/payees/:payee/release", summary: "As a payee wallet, sign that payments to it do not count toward the product. EIP-712 PayeeRelease { product, desk, deadline }.", tag: "catalog", params: { id: name, payee: wallet }, body: releaseBody, responses: { 200: { description: "Payments to the wallet no longer count toward the product.", schema: owned }, 400: problem("A field needs changing, or the deadline is past or too far ahead."), 401: problem("Not the payee wallet's signature over this statement."), 404: problem("No submission of the product names the wallet."), 409: problem("The statement was already used.") } },
  { method: "get", path: "/v1/ops/catalog/queue", summary: "Submissions waiting for review, with every file and the checker's warnings.", tag: "operator", auth: "operator", responses: { 200: { description: "The queue.", schema: opsAny } } },
  { method: "post", path: "/v1/ops/catalog/submissions/:id/approve", summary: "List a submission as its product's next version.", tag: "operator", auth: "operator", params: { id: uuid }, responses: { 200: { description: "The product.", schema: opsAny }, 409: problem("Not pending."), 422: problem("The submission no longer passes review.") } },
  { method: "post", path: "/v1/ops/catalog/submissions/:id/reject", summary: "Reject a submission with a reason the publisher can act on.", tag: "operator", auth: "operator", params: { id: uuid }, body: z.object({ reason: z.string() }), responses: { 200: { description: "Rejected.", schema: opsAny }, 409: problem("Not pending.") } },
  { method: "get", path: "/v1/ops/tasks", summary: "List tasks, newest first.", tag: "operator", auth: "operator", query: taskQuery, responses: { 200: { description: "Tasks and the cursor for the next page: pass next as before.", schema: z.strictObject({ tasks: z.array(taskViewSchema), next: z.string().nullable() }) } } },
  { method: "get", path: "/v1/ops/tasks/:id", summary: "One task with its terms, events, payments, ledger and report.", tag: "operator", auth: "operator", params: { id: uuid }, responses: { 200: { description: "The task in full.", schema: opsAny } } },
  { method: "post", path: "/v1/ops/tasks/:id/retry", summary: "Try a stuck step again now.", tag: "operator", auth: "operator", params: { id: uuid }, responses: { 200: { description: "What was retried.", schema: opsAny }, 409: problem("Nothing to retry.") } },
  { method: "post", path: "/v1/ops/tasks/:id/fail", summary: "Fail a task with a reason; a job is conceded, a paid run refunded.", tag: "operator", auth: "operator", params: { id: uuid }, body: reasonBody, responses: { 200: { description: "The failed task.", schema: opsAny }, 409: problem("The task is finished or still settling.") } },
  { method: "post", path: "/v1/ops/tasks/:id/refund", summary: "Refund a task's payment from the till to its payer.", tag: "operator", auth: "operator", params: { id: uuid }, body: reasonBody, responses: { 200: { description: "The payment.", schema: z.strictObject({ payment: paymentSchema }) }, 409: problem("The money is no longer in the till.") } },
  { method: "get", path: "/v1/ops/agents", summary: "Agents with balances and work.", tag: "operator", auth: "operator", responses: { 200: { description: "Agents and wallets waiting for gas.", schema: opsAny } } },
  { method: "post", path: "/v1/ops/agents/:id/retire", summary: "Retire an agent and end its engagements as its work finishes.", tag: "operator", auth: "operator", params: { id: agentId }, body: reasonBody, responses: { 200: { description: "What ended and what is still in flight.", schema: opsAny }, 409: problem("The desk has a dedicated board worker, or the agent is pinned to a holding (holding).") } },
  { method: "post", path: "/v1/ops/agents/:id/attest", summary: "Record fresh runtime evidence for an agent now.", tag: "operator", auth: "operator", params: { id: agentId }, responses: { 200: { description: "The new evidence hash.", schema: opsAny }, 409: problem("The desk has a dedicated board worker.") } },
  { method: "post", path: "/v1/ops/agents/:id/rotate", summary: "Move an agent to a fresh enclave key: identity, balances on every chain it pays on, agent wallet, provider and evidence. A rotation cut short carries on when asked again.", tag: "operator", auth: "operator", params: { id: agentId }, body: reasonBody, responses: { 200: { description: "The old and new wallets and the steps taken.", schema: opsAny }, 409: problem("The agent has work in flight (busy), is pinned to a holding (holding), or its wallet holds tokens on another chain and too little ETH there to send them (needs_gas): detail says what is where and what to send. Nothing was moved."), 502: problem("A step failed; run it again.") } },
  { method: "post", path: "/v1/ops/agents/:id/sweep", summary: "Move a pool agent's USDG above its floors to the Safe, or to the bond pool when it is on. Without an amount it only shows the surplus; with the amount shown it sends it.", tag: "operator", auth: "operator", params: { id: agentId }, body: sweepBody, responses: { 200: { description: "The agent, wallet, Safe, balance, floor and surplus, with the transfer once sent.", schema: opsAny }, 404: problem("No agent has that id."), 409: problem("The desk is not paused, the agent is busy or not a pool agent, the surplus changed or there is none."), 502: problem("The transfer was not confirmed. Read the balance before trying again.") } },
  { method: "get", path: "/v1/ops/holdings", summary: "Each agent SA_PINNED_HOLDINGS names, and any that held a pinned token on this desk: the token, its state (pinned, buying, held or done), what it bought and in which transaction, what its wallet holds now, until when it holds it, and every buy it sent.", tag: "operator", auth: "operator", responses: { 200: { description: "The holdings.", schema: z.strictObject({ holdings: z.array(opsAny) }) }, 404: problem("No holding is pinned on this desk.") } },
  { method: "post", path: "/v1/ops/holdings/:id/buy", summary: "The agent's one pinned buy. Without amount it reads the pinned pool on two chain readers that agree at one block and shows the buy for input ETH, or sized to the least ETH whose take after slippage reaches the holding's floor: the quote, the least take, the gas, what the wallet still needs, and what every pinned buy of the desk has spent against its cap. With amount, it buys once with exactly that ETH, journalled before it is signed, only if the fresh quote reaches the floor within every cap. A buy that landed, or one that may still land, answers instead; nothing is sent twice or topped up.", tag: "operator", auth: "operator", params: { id: agentId }, body: holdingBuyBody, responses: { 200: { description: "The plan, or the holding once bought.", schema: opsAny }, 404: problem("No agent has that id, or it has no pinned holding."), 409: problem("The plan changed, the wallet is not ready, the readers disagree or a buy may still land."), 502: problem("The buy was not sent, reverted or has no receipt yet. Run it again to read where it stands.") } },
  { method: "post", path: "/v1/ops/holdings/:id/done", summary: "Mark a holding done once its time has passed on the desk's clock and the chain's, or a pin that never bought. Nothing is sold or moved: the agent's wallet can be rotated and the agent retired again.", tag: "operator", auth: "operator", params: { id: agentId }, body: reasonBody, responses: { 200: { description: "The holding.", schema: opsAny }, 404: problem("The agent has no pinned holding."), 409: problem("The holding's time has not passed, a buy has no outcome yet, or it is done already.") } },
  { method: "get", path: "/v1/ops/signed", summary: "The digests of the pinned messages agents signed, with the task and UTC week of each. Never a signature.", tag: "operator", auth: "operator", query: z.strictObject({ agent: agentId.optional() }), responses: { 200: { description: "What was signed.", schema: z.strictObject({ signed: z.array(opsAny) }) }, 404: problem("No message is pinned on this desk.") } },
  { method: "post", path: "/v1/ops/backup", summary: "A sealed archive of the data directory, streamed: the store and every file as they were at one moment. It opens only in a CVM of the same app.", tag: "operator", auth: "operator", responses: { 200: { description: "The archive. A stream that stops before its end frame is not a backup.", media: "binary" } } },
  {
    method: "post", path: "/v1/ops/backup/verify", tag: "operator", auth: "operator",
    summary: "Check an isolated restore in the running enclave. Sign the archive SHA-256 as the body digest with the operator wallet and send it as X-Body-Sha256. Verify the returned quote against independent release pins.",
    bytes: `The unmodified sealed backup, up to ${BACKUP_CHECK_MIB} MiB.`,
    responses: {
      200: { description: "A TDX quote over the backup digest, operator nonce, backup time and counts.", schema: backupReceipt },
      400: problem("Invalid request or restore check failed."), 408: problem(`Upload exceeded ${BACKUP_UPLOAD_SECONDS} seconds.`), 409: problem("A check is running."),
      413: problem(`Archive exceeds ${BACKUP_CHECK_MIB} MiB.`), 503: problem("The attested restore check is unavailable."),
    },
  },
  { method: "post", path: "/v1/ops/restore", summary: "Restore a backup. Only a desk started with SA_RESTORE=1 on an empty data directory takes one, before it makes any key; the body is the archive, and X-Body-Sha256 its sha256, which the operator signs in place of the body.", tag: "operator", auth: "operator", responses: { 200: { description: "Restored; the desk starts from it.", schema: z.strictObject({ restored: z.strictObject({ at: z.number().int(), files: z.number().int() }) }) }, 400: problem("Not a whole backup this desk can open; nothing was written."), 409: problem("This desk runs from its own data.") } },
  { method: "get", path: "/v1/ops/seats", summary: "Every seat held, in grace or being released, with stuck releases.", tag: "operator", auth: "operator", responses: { 200: { description: "Seats.", schema: opsAny } } },
  { method: "get", path: "/v1/ops/seats/:agentId", summary: "One seat with its months, the till's plan for each payment, and top-ups.", tag: "operator", auth: "operator", params: { agentId }, responses: { 200: { description: "The seat.", schema: opsAny }, 404: problem("No client holds that seat.") } },
  { method: "post", path: "/v1/ops/seats/:agentId/end", summary: "End a seat early: its months are cut, the till refunds the unused part to the second, its engagements end on chain.", tag: "operator", auth: "operator", params: { agentId }, body: endSeatBody, responses: { 200: { description: "The seat.", schema: opsAny }, 409: problem("Already being released.") } },
  { method: "post", path: "/v1/ops/seats/:agentId/mail/resume", summary: "Let a seat send mail again after its sending was paused for bounces or a complaint, with the reason the pause was reviewed and lifted.", tag: "operator", auth: "operator", params: { agentId }, body: reasonBody, responses: { 200: { description: "Sending is resumed.", schema: z.strictObject({ resumed: z.literal(true) }) }, 404: problem("No client holds that seat."), 409: problem("Sending from the seat is not paused.") } },
  { method: "post", path: "/v1/ops/seats/:agentId/release", summary: "Try a stuck release again now.", tag: "operator", auth: "operator", params: { agentId }, responses: { 200: { description: "The seat and its wipe state.", schema: opsAny }, 409: problem("Not being released.") } },
  { method: "get", path: "/v1/ops/usage", summary: "Model cost and spend of every task created in a window, by product.", tag: "operator", auth: "operator", query: usageQuery, responses: { 200: { description: "Usage.", schema: opsAny } } },
  { method: "get", path: "/v1/ops/status", summary: "Whether the desk takes new work, first, then the kinds of what needs a person. paused holds when the pause began and the operator's reason, which no client sees.", tag: "operator", auth: "operator", responses: { 200: { description: "The pause, or null, and the open alerts.", schema: opsAny } } },
  { method: "get", path: "/v1/ops/featured", summary: "The report featured, since when, and the last run of the checks on it: shown or not, each check passed, failed or not made, and why it is not shown.", tag: "operator", auth: "operator", responses: { 200: { description: "The featured report, or null.", schema: opsAny } } },
  { method: "post", path: "/v1/ops/featured", summary: "Feature a report: taskId names a public job its reviewer accepted, or a public commissioned run, whose report is released. The checks run before the answer, which says how they went; /v1/featured serves it only while they pass.", tag: "operator", auth: "operator", responses: { 200: { description: "The featured report and the first run of the checks on it.", schema: opsAny }, 400: problem("taskId is missing or is not a task id."), 404: problem("No task has that id."), 409: problem("The task could never be featured: a seat's work, a private report, a sealed report or a job not accepted.") } },
  { method: "delete", path: "/v1/ops/featured", summary: "Feature no report.", tag: "operator", auth: "operator", responses: { 200: { description: "The report that was featured, or null.", schema: opsAny } } },
  { method: "post", path: "/v1/ops/buyer", summary: "Activate one AMZN purchase, review and post a request, fill a verified order, reconcile receipts, revoke USDG allowance or report a confirmed fill. Sending requires an explicit instruction on the paused manual desk.", tag: "operator", auth: "operator", body: buyerRequest, responses: { 200: { description: "Buyer status, plan or action result.", schema: opsAny }, 400: problem("Invalid buyer request."), 404: problem("No manual stock buyer is enabled."), 409: problem("Check the purchase terms, settlement and allowance.") } },
  { method: "post", path: "/v1/ops/stock", summary: "Check eligibility or manage a stock job without staking on the manual desk.", tag: "operator", auth: "operator", body: stockRequest, responses: { 200: { description: "Stock job status or action result.", schema: opsAny }, 400: problem("Invalid stock request."), 404: problem("No manual stock desk is enabled."), 409: problem("Check eligibility and the current job state.") } },
  { method: "post", path: "/v1/ops/otc", summary: "Check a paid board reward, preview a sealed sale or revoke the remaining allowance. Sending requires an explicit instruction on the paused manual desk.", tag: "operator", auth: "operator", body: otcRequest, responses: { 200: { description: "Seller status, preview or result.", schema: opsAny }, 400: problem("Invalid seller request."), 404: problem("No manual seller is enabled."), 409: problem("Check settlement, buyer, price or allowance.") } },
  { method: "post", path: "/v1/ops/board", summary: "On a paused desk, identity mode permits only status and enroll. A release with agreed terms permits one report. Review the report before approving acceptance and delivery separately. The claim and appeal actions sign from the agent's own wallet: the payout claim after the poster's 72-hour silence, and the appeal of a rejection within 48 hours. They work for jobs taken by hand or by SA_BOARD_AUTO, and each is sent once; asked again, it reports the transaction already sent.", tag: "operator", auth: "operator", body: boardRequest, responses: { 200: { description: "Board state, a private report for review or confirmed action.", schema: opsAny }, 400: problem("The request must be JSON matching the selected board action."), 404: problem("No board is configured."), 409: problem("Check the board state, terms or allowance.") } },
  { method: "get", path: "/v1/ops/board-auto", summary: "Whether the pool agents named in SA_BOARD_AUTO take board jobs by themselves, the settings, and for each agent its jobs, model spend and outstanding bonds today. earnedMicro counts only rewards the board has paid.", tag: "operator", auth: "operator", responses: { 200: { description: "The state of automatic board work.", schema: opsAny }, 404: problem("SA_BOARD_AUTO is unset.") } },
  { method: "post", path: "/v1/ops/board-auto/start", summary: "Let the agents take board jobs. Kept across restarts.", tag: "operator", auth: "operator", body: z.strictObject({}), responses: { 200: { description: "The state of automatic board work.", schema: opsAny }, 404: problem("SA_BOARD_AUTO is unset.") } },
  { method: "post", path: "/v1/ops/board-auto/stop", summary: "Stop all automatic taking at once. A job whose bond is posted is still delivered; one with a ticket or a draft is given up for good, and an allowance it set is cleared. Kept across restarts. The reason goes to the log, the alert and the status.", tag: "operator", auth: "operator", body: reasonBody, responses: { 200: { description: "The state of automatic board work.", schema: opsAny }, 404: problem("SA_BOARD_AUTO is unset.") } },
  { method: "get", path: "/v1/ops/board-auto/jobs", summary: "The board jobs the agents claimed, newest first, with their transactions, model spend and payout.", tag: "operator", auth: "operator", query: autoJobsQuery, responses: { 200: { description: "Jobs.", schema: z.strictObject({ jobs: z.array(opsAny) }) }, 404: problem("SA_BOARD_AUTO is unset.") } },
  { method: "get", path: "/v1/ops/board-auto/jobs/:job", summary: "One board job with its report, attested statement and source, in the shape ops/verify-board.ts checks.", tag: "operator", auth: "operator", params: { job: boardJob }, responses: { 200: { description: "The job.", schema: opsAny }, 404: problem("No automatic board job has that number.") } },
  { method: "post", path: "/v1/ops/board-auto/jobs/:job/close", summary: "Record how a job that needed the operator ended. Its bond stops counting toward the caps. Refused while the board shows the job at a status where it can still hold the bond, or while the agent's wallet has a board allowance set.", tag: "operator", auth: "operator", params: { job: boardJob }, body: reasonBody, responses: { 200: { description: "The job.", schema: opsAny }, 409: problem("The job does not need the operator, the board has not settled it, or an allowance is set.") } },
  { method: "post", path: "/v1/ops/board-auto/jobs/:job/retry", summary: "Hand a job held before its delivery back to the loop at the step it was held at, once the operator has dealt with the cause, such as a transaction that has since reached a block.", tag: "operator", auth: "operator", params: { job: boardJob }, body: z.strictObject({}), responses: { 200: { description: "The job.", schema: opsAny }, 409: problem("The job was not held before its delivery, or the agent is busy.") } },
  { method: "post", path: "/v1/ops/board-auto/jobs/:job/revoke", summary: "Clear the board allowance a job that needs the operator left on its agent's wallet.", tag: "operator", auth: "operator", params: { job: boardJob }, body: z.strictObject({}), responses: { 200: { description: "The job.", schema: opsAny }, 409: problem("The job does not need the operator, the agent is busy, or no allowance is set.") } },
  { method: "get", path: "/v1/ops/board-auto/refusals", summary: "The jobs the agents did not take, newest first, each with the rule that refused it and why.", tag: "operator", auth: "operator", query: autoRefusalsQuery, responses: { 200: { description: "Refusals.", schema: z.strictObject({ refusals: z.array(opsAny) }) }, 404: problem("SA_BOARD_AUTO is unset.") } },
  { method: "post", path: "/v1/ops/renew-proofs", summary: "Start the measured fleet renewal after checking a fresh sealed backup during this pause. After a restart it carries on from where it stopped, and a proof already on chain is never sent again. Each proof bids twice the base fee within the release's per-transaction and total caps.", tag: "operator", auth: "operator", body: z.strictObject({ sha256: z.string().regex(/^[0-9a-f]{64}$/) }), responses: { 200: { description: "Renewal started.", schema: opsAny }, 409: problem("The desk must be paused with a verified backup and a configured renewal.") } },
  { method: "get", path: "/v1/ops/renewal", summary: "The measured fleet renewal's state without reading the chain: its first nonce, the measurement, what it has committed and spent against its cap, the open nonces, the agents whose proof reverted, and whether it was handed back.", tag: "operator", auth: "operator", responses: { 200: { description: "The renewal's state.", schema: opsAny }, 404: problem("No fleet renewal is configured.") } },
  { method: "post", path: "/v1/ops/renewal/reconcile", summary: "Settle the renewal's open proof nonces on two chain readers: a version that landed is booked at its cost, a nonce used by a transaction the renewal did not sign is dropped, and a nonce no reader shows used or held is freed once the receipt wait has passed. Sends nothing; works while paused and before the renewal starts.", tag: "operator", auth: "operator", body: z.strictObject({}), responses: { 200: { description: "The desk's mined and pending nonce, what was settled, freed, dropped or left held, and the renewal's state.", schema: opsAny }, 404: problem("No fleet renewal is configured."), 409: problem("Two current chain readers on different hosts did not agree.") } },
  { method: "post", path: "/v1/ops/pause", summary: "Pause the desk: no new quote, job accept or paid hire is taken, each answered 503 paused; work already accepted goes on, and a seat's holder keeps its messages, top-ups and renewal. Kept across restarts. The reason goes to the log, the alert and the status, never to clients.", tag: "operator", auth: "operator", body: reasonBody, responses: { 200: { description: "The pause in force.", schema: opsAny }, 400: problem("The reason is missing or too long.") } },
  { method: "post", path: "/v1/ops/resume", summary: "Lift the pause: the desk takes new work again.", tag: "operator", auth: "operator", responses: { 200: { description: "The pause it lifted, or null when the desk was not paused.", schema: opsAny }, 409: problem("The desk has a dedicated board worker (board_hold), or no Anthropic API key of the desk can be used (model_keys_out).") } },
  { method: "get", path: "/v1/ops/model-key", summary: "The desk's own Anthropic API keys by position, SA_ANTHROPIC_API_KEY first and then those of SA_ANTHROPIC_API_KEY_BACKUP: which one its model calls go out on, and which Anthropic refused, when and why. Never any part of a key.", tag: "operator", auth: "operator", responses: { 200: { description: "The keys' state.", schema: opsAny }, 503: problem("The desk has no model key.") } },
  { method: "post", path: "/v1/ops/model-key", summary: "Try one key again now, with a one-token call when it ran out of credit. If it answers, new model calls go out on the earliest key that can be used, and work held for a key starts again. A desk that paused itself for want of keys stays paused until ops resume.", tag: "operator", auth: "operator", body: z.strictObject({ key: z.number().int().min(1) }), responses: { 200: { description: "The keys' state after the try.", schema: opsAny }, 400: problem("key is not a position."), 409: problem("The desk has no key at that position (no_such_key)."), 503: problem("The desk has no model key.") } },
  { method: "get", path: "/v1/ops/invites", summary: "The invite list: each wallet with its note, how it was added (by an operator, or by a code, named by the code's note) and when; and the codes made, each named by the first 8 hex digits of its hash, with its uses and expiry. No code is ever shown again.", tag: "operator", auth: "operator", responses: { 200: { description: "Whether the desk is invite only, the invited wallets and the codes.", schema: opsAny } } },
  { method: "post", path: "/v1/ops/invites", summary: "Invite a wallet directly, with an optional note on who it is.", tag: "operator", auth: "operator", responses: { 201: { description: "The wallet as the list holds it.", schema: opsAny } } },
  { method: "delete", path: "/v1/ops/invites/:wallet", summary: "Take a wallet off the invite list: it gets no new quote, accept or paid hire while the desk is invite only. Work it already has goes on.", tag: "operator", auth: "operator", responses: { 200: { description: "The entry it removed.", schema: opsAny }, 404: problem("The wallet is not on the list.") } },
  { method: "post", path: "/v1/ops/invites/codes", summary: "Make an invite code for someone whose wallet is not known yet: uses (1), expiresIn seconds (14 days) and a note. The answer holds the code and its link, the only time they are shown; the desk keeps the code's sha256 alone.", tag: "operator", auth: "operator", responses: { 201: { description: "The code, its link, and the code's id, uses and expiry.", schema: opsAny } } },
  { method: "get", path: "/v1/ops/funding", summary: "What each wallet needs to reach its floor.", tag: "operator", auth: "operator", responses: { 200: { description: "Funding needs.", schema: opsAny } } },
  { method: "get", path: "/v1/ops/pool", summary: "Shipped's bond pool: what it holds, its target, the bonds it holds for which hires, the day's outflow and its limits.", tag: "operator", auth: "operator", responses: { 200: { description: "The bond pool.", schema: opsAny }, 404: problem("This desk runs no bond pool.") } },
  { method: "get", path: "/v1/ops/funding/batch", summary: "One Safe Transaction Builder batch per chain that tops every wallet up to its floor, for the Safe in SA_TREASURY to sign. Nothing is sent. A chain whose needs fail a check (a recipient the desk does not run, an amount past its floor, a balance that could not be read, no Safe on that chain) gets no batch and a reason.", tag: "operator", auth: "operator", responses: { 200: { description: "Each chain's batch file with what it moves, and the chains refused.", schema: opsAny }, 409: problem("SA_TREASURY is not set."), 503: problem("Funding batches are not available on this desk.") } },
  { method: "get", path: "/v1/ops/alerts", summary: "What needs a person, as the alerts pass last found it: stuck seat releases, loops that keep failing, till movements that have not reached the chain, paused seat mail, funding floors not met, indexer lag, attestations and checkpoints that keep failing, scheduled backups that stopped, and the desk's model on its backup key or out of keys with credit.", tag: "operator", auth: "operator", responses: { 200: { description: "Each condition with its kind, key, what it means and since when.", schema: z.strictObject({ alerts: z.array(z.strictObject({ kind: z.string(), key: z.string(), detail: z.string(), since: z.number().int() })), checkedAt: z.number().int().nullable() }) } } },
  { method: "get", path: "/v1/ops/accounts", summary: "What a period or a task took, refunded, earned and cost, each in its own asset: revenue by product, agent spending by label, model cost, gas by purpose and chain, worker bonds, and the margin, with the newest tasks.", tag: "operator", auth: "operator", query: accountsQuery, responses: { 200: { description: "Accounts, with the revenue wallet's and the till's balances.", schema: opsAny }, 400: problem("The period, prices or filters do not parse.") } },
  { method: "get", path: "/v1/ops/accounts/export", summary: "The accounts of a period with every task, as JSON or, with format=csv, as text/csv: one row per task, figure and asset, then the costs that belong to no task.", tag: "operator", auth: "operator", query: exportQuery, responses: { 200: { description: "The accounts.", schema: opsAny }, 400: problem("The period, prices or filters do not parse.") } },
];

const MEDIA: Record<Media, string> = { json: "application/json", text: "text/plain", html: "text/html", markdown: "text/markdown", prometheus: "text/plain; version=0.0.4", binary: "application/octet-stream" };

const schemaOf = (schema: z.ZodType, io: "input" | "output") => {
  const { $schema: _, ...rest } = z.toJSONSchema(schema, { io, unrepresentable: "any" }) as Record<string, unknown>;
  return rest;
};

export const openapiPath = (path: string) => path.replace(/:(\w+)/g, "{$1}");

const SECURITY = {
  wallet: { type: "apiKey", in: "header", name: "X-Wallet-Signature", description: "personal_sign by the client or reviewer over \"Shipped Agents\\nRead task {id}\\nDesk {publicUrl}\\nAt {unix seconds}\", with X-Wallet and X-Wallet-At. publicUrl is the desk's, from /v1/config." },
  seatSession: { type: "apiKey", in: "header", name: "X-Seat-Session", description: "A read session on one seat from POST /v1/seats/{agentId}/sessions. It reads lists for up to eight hours. It cannot send messages or read note text." },
  session: { type: "apiKey", in: "header", name: "X-Client-Session", description: "A session over every seat a wallet holds, from POST /v1/sessions: one signature for 1 to 8 hours." },
  seat: { type: "apiKey", in: "header", name: "X-Wallet-Signature", description: "personal_sign by the wallet that holds the seat over \"Shipped Agents\\nRead seat {agentId}\\nDesk {publicUrl}\\nAt {unix seconds}\", with X-Wallet and X-Wallet-At, or as wallet, at and signature in the query. Good for five minutes. Actions on a seat are signed in the body instead: personal_sign over \"Shipped Agents seat {agentId}\\nDesk {publicUrl}\\n{at}\\n{content hash}\", each signature used once." },
  operator: { type: "apiKey", in: "header", name: "X-Wallet-Signature", description: "personal_sign by a wallet in SA_OPERATORS over six lines: \"Shipped Agents operator\", the desk, the method and path, the time, a nonce and the body's SHA-256, as the authentication reference gives them. Each signature works once, within a minute." },
  x402: { type: "apiKey", in: "header", name: "PAYMENT-SIGNATURE", description: "An x402 v2 exact payment in USDG." },
  engagement: { type: "apiKey", in: "header", name: "x-engagement-signature", description: "The client's EIP-712 engagement signature over a workroom quote, the one it sends to accept or pay. Without it, or with any other, every request gets the same 404 not_found." },
  webhook: { type: "apiKey", in: "header", name: "svix-signature", description: "The mail provider's signature, HMAC-SHA256 under SA_EMAIL_WEBHOOK_SECRET. Resend signs with Svix (svix-id, svix-timestamp, svix-signature); Mailgun with x-mailgun-timestamp and x-mailgun-signature on a forwarded message, or signature in the JSON body of an event." },
};

/** The production desk's address, where it will be served once it is live. */
export const PRODUCTION_DESK = "https://desk.shippedagents.com";

/**
 * Answers any route can give besides its own: the rate limit, a body over its size, a restart and an unexpected fault.
 * A route that names one of these statuses itself keeps its own description. Operator routes also answer when the
 * request is not an operator's.
 */
function shared(route: Route): Record<number, Response> {
  const probe = route.path === "/health" || route.path === "/ready";
  const out: Record<number, Response> = { 500: problem("Something went wrong on the desk's side. Try again in a minute.") };
  if (!probe) out[429] = problem("Too many requests from this address. Wait for Retry-After seconds.");
  if (!probe) out[503] = problem("The desk is restarting. Try again in a few seconds.");
  if (route.body && route.path.startsWith("/v1/")) out[413] = problem("The body is over the size this route reads.");
  if (route.auth === "operator") {
    out[401] = problem("Not signed by an operator, or the signature is stale or used.");
    out[403] = problem("Not an operator.");
    out[404] = problem("No operator is set on this desk.");
  }
  return out;
}

/** OpenAPI 3.1, built from ROUTES and the zod schemas the handlers parse with. */
export function openapi(config: Pick<Config, "publicUrl">) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of ROUTES) {
    const responses = { ...shared(route), ...route.responses };
    const parameters = [
      ...(route.bytes && route.auth === "operator" ? [{ name: "X-Body-Sha256", in: "header", required: true, schema: { type: "string", pattern: "^[0-9a-f]{64}$" } }] : []),
      ...Object.entries(route.params ?? {}).map(([name, schema]) => ({ name, in: "path", required: true, schema: schemaOf(schema, "input") })),
      // A query parameter is required when the route refuses a request without it.
      ...Object.entries(route.query?.shape ?? {}).map(([name, schema]) => ({ name, in: "query", required: !(schema as z.ZodType).safeParse(undefined).success, schema: schemaOf(schema as z.ZodType, "input") })),
      ...(route.auth === "wallet" || route.auth === "seat" || route.auth === "operator" ? ["X-Wallet", "X-Wallet-At", ...(route.auth === "operator" || route.nonce ? ["X-Wallet-Nonce"] : [])].map((name) => ({ name, in: "header", required: route.auth === "operator" || route.nonce === true, schema: { type: "string" } })) : []),
    ];
    paths[openapiPath(route.path)] = {
      ...paths[openapiPath(route.path)],
      [route.method]: {
        summary: route.summary,
        tags: [route.tag],
        ...(route.auth ? { security: [{ [route.auth]: [] }, ...(route.session ? [{ seatSession: [] }, { session: [] }] : [])] } : {}),
        // The second option needs no header because the wallet signs the request body.
        ...(route.client ? { security: [{ session: [] }, {}] } : {}),
        ...(parameters.length ? { parameters } : {}),
        ...(route.body ? { requestBody: { required: true, content: { "application/json": { schema: schemaOf(route.body, "input") } } } } : {}),
        ...(route.bytes ? { requestBody: { required: true, description: route.bytes, content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } } } : {}),
        responses: Object.fromEntries(
          Object.entries(responses).map(([status, r]) => [status, { description: r.description, ...(r.schema || r.media ? { content: { [MEDIA[r.media ?? "json"]]: r.schema ? { schema: r.schema === errorSchema ? { $ref: "#/components/schemas/Error" } : schemaOf(r.schema, "output") } : {} } } : {}) }]),
        ),
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: "Shipped Agents", version: pkg.version, description: "Hire Shipped agents for a job, a commissioned run of your product or a monthly seat, paid in USDG on Robinhood Chain. Errors are { error, detail }: detail says what to change. Amounts are strings of USDG units: 6 decimals, so 1 USDG is \"1000000\"." },
    servers: [config.publicUrl === PRODUCTION_DESK ? { url: config.publicUrl, description: "The production desk will be served here and does not answer yet. A development desk serves the same routes." } : { url: config.publicUrl }],
    paths,
    components: { securitySchemes: SECURITY, schemas: { Error: schemaOf(errorSchema, "output"), Task: schemaOf(taskViewSchema, "output"), Quote: schemaOf(quoteViewSchema, "output"), QuoteRequest: schemaOf(quoteRequest, "input"), Seat: schemaOf(seatViewSchema, "output"), UsageStatement: schemaOf(statementSchema, "output") } },
  };
}
