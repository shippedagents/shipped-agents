import { randomUUID } from "node:crypto";
import { BaseError, ContractFunctionRevertedError, domainSeparator, erc20Abi, formatUnits, getAddress, hexToBytes, isAddressEqual, keccak256, parseAbi, parseAbiItem, stringToBytes, zeroAddress, zeroHash, type Address, type Hash, type Hex, type PublicClient } from "viem";
import { CallsError, canonical, hashJson, jobMilestone } from "@shippedcalls/sdk";
import { signedEngagement } from "./access.ts";
import { balancesOf } from "./balances.ts";
import { byLoad, CONCEDE_GAS, gasFee, JOB_GAS, openGas, type Agent, type AgentPool } from "./agents.ts";
import { DEEDS, LOG_SPAN, USDG, type Chains } from "./chain.ts";
import { spending, type GasPurpose } from "./gas.ts";
import type { PilotGas } from "./pilot-gas.ts";
import { jobModelBudget, taskModelNanos, type Config } from "./config.ts";
import { DELIVERY_V1, deliveryOf } from "./delivery.ts";
import { offlineChecks } from "./client/report.ts";
import { decodeAttestation, parseQuote as parseTdx, reportDataOf } from "./evidence.ts";
import { checkRun } from "./runreport.ts";
import { envelopeOf, type Deliverable } from "./envelope.ts";
import { verifiesSpecialist } from "./specialist-proof.ts";
import { matchesRunBill, runSeconds } from "./meter.ts";
import { admitRun, releaseRun, runCount, runLimitReached } from "./metered-limit.ts";
import { DeskError } from "./errors.ts";
import { fundedUnbonded, promisedJobs } from "./funding.ts";
import type { TaskHooks } from "./hooks.ts";
import type { Books } from "./ledger.ts";
import { seconds, type Limiter } from "./limits.ts";
import { scrub, silent, type Logger } from "./log.ts";
import { plural } from "./plural.ts";
import type { Catalog } from "./catalog.ts";
import { PolicyError, type Policy } from "./policy.ts";
import { closed, type Holdings } from "./lifecycle.ts";
import { freeFor } from "./roster.ts";
import { NOTICE_ASKED, NOTICES_OFF, type Notices } from "./notices.ts";
import { buildQuote, checkRunner, meteredRunner, RUNNER_METERED, type ClientModel, type RunnerOffers, COUNCIL_UNAVAILABLE, visibilityOf, jobBond, screenPieces, messageFromJson, messageToJson, onChainJob, partTerms, priceOf, privateHire, publicTermsOf, QUOTE_TTL, twoStep, QuoteError, quoteRequest, quoteRequestWithoutRunner, SEAT_DAYS, TERMS_V2, termsOf as termsOfRow, type CatalogPin, type Quote, type QuoteRequest, type SeatTerms, type Terms } from "./quote.ts";
import { keyProblem, MODEL_PROVIDER, takeKeyCheck, type KeyCheck, type KeyVerdict, type ModelKeys } from "./modelkeys.ts";
import type { Pause } from "./pause.ts";
import { changeFor, type Verdict } from "./screen.ts";
import { engagementRegistryAbi, engagementTypedData, freshNonce, type Engagement, type EngagementMessage } from "./registry.ts";
import { teamDocument } from "./team.ts";
import { bundlePartId, exactPayload, PAY_WINDOW, paymentIdOf, type PaymentRow, type Till } from "./settlement.ts";
import { bundleLimit, bundleRequest, bundleSeat, openBundles, type BundleRow } from "./bundles.ts";
import { LAPSE_RULE, LIVE, outcomeOf, type AgentRow, type HoldingRow, type QuoteRow, type Store, type TaskRow } from "./store.ts";
import { hasDelivery } from "./runs.ts";
import { sizeHire, type Sized } from "./subagents/sized.ts";
import { firstStart } from "./subagents/table.ts";
import { PUBLIC_TITLES, type TeamTerms } from "./terms-shape.ts";
import { HIRE_POOL_GAS, type BondPool, type Room } from "./pool/pool.ts";
import { quotedInput, sent, workerSettings } from "./worker.ts";
import { modelSettings } from "./model-settings.ts";
import { leastBudget, priceOf as modelPrice } from "./prices.ts";
import { shellSettings } from "./workroom/launcher.ts";
import { MandateError, TradingOff, type Mandate, type MandateRequest } from "./trading/mandate.ts";
import type { Trading } from "./trading/seat.ts";
import type { SeatUsage } from "./usage.ts";

export { DeskError };

/**
 * Why a renewal that leaves modelKey out is not quoted without the holder's read proof, on a desk that takes clients'
 * keys. Every seat gets it, so it says nothing of which seats run on a key of their own.
 */
export const RENEWAL_PROOF = "A renewal that leaves modelKey out keeps the seat on the model key it runs on, so on this desk it needs the read proof of the wallet that holds the seat, in X-Wallet headers. Ask again with the proof, or send modelKey: a key to renew on it, or null to renew on the desk's key. Nothing was quoted.";
/** Why a public hire takes no model key of its client's: its terms, which anyone reads, would say it runs on one. */
export const PUBLIC_DESK_MODEL = "A public hire runs on the desk's model. To use your own Anthropic API key, ask again with visibility parties, or leave visibility out: the brief and the report are then for the hire's parties alone. Nothing was quoted.";
/** Why a renewal quote asked for without the holder's read proof carries the desk's caps, or those the request sent. */
export const RENEWAL_CAPS = "This renewal quote carries the caps the request sent, or the desk's: your seat's own caps travel only with the read proof of the wallet that holds it, in X-Wallet headers. Send them in caps, or ask again with the proof.";

/** Why a team seat's renewal is not quoted to a client that cannot check it: `outdated` says which those are. */
/** Why a renewal that keeps the seat's own key is not quoted to a client that cannot check it: the 0.1.0 packages. */
export const KEY_OUTDATED = "This seat runs on your own model key, and version 0.1.0 of the Shipped Agents packages on npm cannot check a renewal that keeps it. Update yours and ask again, or renew on the desk's key with modelKey set to null. Nothing was signed.";
export const CLIENT_OUTDATED = "This seat was hired in a team, and version 0.1.0 of the Shipped Agents packages on npm cannot check its renewal. Update yours and ask again, or set the seat's caps yourself, with both caps.model and caps.spend in the request. Nothing was signed.";

/** Whether x402 reports a settlement whose transaction was sent and has no receipt yet: it can still land. */
export const pendingSettlement = (reason: string | undefined) => /^settlement_pending\b/.test(reason ?? "");

/** How a quote was asked: with the seat holder's read proof, by a client that reads team terms, admitted already, and when. */
type QuoteOptions = { holder?: boolean; readsTeams?: boolean; admitted?: boolean; at?: number };

/** What a bundle's client signed: one signature over the team's engagement, or one over each seat's own. */
export type Consent = Hex | Hex[];

/** What the desk uses of the agent pool; tests stand in for it with the real registry and plain accounts. */
export type Pool = Pick<AgentPool, "get" | "pick" | "registry" | "reader" | "deskWrites" | "attest" | "ready">;

/**
 * A paid quote needs this long left: its engagement is opened with the client's signature after the payment settles,
 * which can be as late as the payment's authorization stays valid.
 */
const PAY_MARGIN = PAY_WINDOW + 180;
const MAX_ATTEMPTS = 8;
/**
 * Tries for opening a job whose call fails with no reason given, about three minutes with the backoff: an RPC that
 * answers with an error passes, and a refusal the SDK cannot name (from USDG, a library check, running out of gas)
 * does not, so it is not kept waiting for the long count a network fault gets.
 */
const UNNAMED_TRIES = 3;
/** The job is not opened this close to its fund-by time, or later: its client could not fund it, and it would only close as unfunded. */
const FUND_MARGIN = 120;
/**
 * How long after it was paid a run may still be opening while a funded job waits for the same agent: a run that holds
 * the agent keeps the job from its bond, so past this it is failed and refunded and the agent moves on to the job.
 */
export const OPENING_HOLD = 600;

/** What a quote on the client's own key says, beside its terms, so nobody signs it thinking the desk pays the model. */
export const OWN_KEY = "Model use is on your own key: the agent's model calls go to Anthropic on the key you sent, and Anthropic bills them to your account.";
export const OWN_KEY_SEAT = `${OWN_KEY} Your renewals bill no model use. The seat's model cap still holds, as a limit on that use.`;
export const OWN_KEY_TASK = `${OWN_KEY} The price is the same as on the desk's key.`;
/** The same on a desk that caps a task's model use. The cap's figure stays the desk's, as everywhere a client reads. */
export const OWN_KEY_CAPPED = `${OWN_KEY_TASK} The desk limits the model use of each hire, on your key as on its own.`;
const backoff = (attempts: number) => Math.min(30 * 2 ** attempts, 600);
/**
 * How long a pass waits for the engagements and jobs it opens or ends. A transaction can wait minutes for its receipt,
 * and what takes longer than this goes on by itself, so the next pass checks payments and opens other hires on time.
 */
const OPENING_WAIT = 10_000;
const DAY = 86_400;
/**
 * A renewal before the end is signed to start at the current end, so it has to be recorded before then. It is not
 * quoted in the last few minutes, when it might be paid too late; after the end, a renewal starts when it is recorded.
 */
const RENEW_CLOSE = 900;

const deedAbi = parseAbi([
  "struct Terms { string title; string milestone; address project; uint8 projectKind; address asset; uint64 deadline; address verifier; address backupVerifier; address appealPanel; address check; bytes checkData; address refundTo; uint16 defaultRemainderBps; uint16 refundCapBps; bool allowPartial; uint32 verifierGrace; uint32 backupGrace; uint32 appealWindow; uint32 panelWindow; uint128 appealBond; uint128 verifierFee; address[] refundExcluded; }",
  "struct Deed { address creator; uint8 status; uint8 ruling; uint16 remainderBps; uint16 feeBps; bool overturned; uint64 createdAt; uint64 ruledAt; uint64 appealedAt; uint64 settledAt; uint64 checkMetAt; uint64 windowEnd; address ruledBy; address appellant; uint256 balance; Terms terms; }",
  "function getDeed(uint256 deedId) view returns (Deed)",
]);
const minted = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)");

/** A step that will never succeed as it stands: the task fails now instead of after its retries. */
class Permanent extends Error {}
/** The agent holds too little to open the job yet: the step waits for float, and says so if none comes. */
class Unfunded extends Error {}

const revertOf = (error: unknown) => (error instanceof BaseError ? (error.walk((e) => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null) : null);
const usdg = (units: string | bigint) => `${formatUnits(BigInt(units), 6)} USDG`;
const now = () => Math.floor(Date.now() / 1000);

const paymentKeyOf = (payload: unknown) => {
  const parsed = exactPayload.safeParse(payload);
  return parsed.success ? paymentIdOf(parsed.data.authorization) : hashJson(payload);
};

/**
 * Brief screening, awaited before a job is accepted and before a run or seat is paid for, so nothing goes on chain and
 * nothing is charged for a brief the desk does not take. A hire worked by subagents comes with all its `pieces`, which
 * are read as one hire.
 */
export type Screening = (terms: Terms, pieces?: readonly Terms[]) => Promise<Pick<Verdict, "decision" | "code" | "reason" | "retryAfter" | "next">>;

export interface DeskDeps {
  pilot?: PilotGas;
  config: Config;
  chains: Chains;
  store: Store;
  pool: Pool;
  books: Books;
  policy: Policy;
  provider: Address;
  till: Till;
  limits: Limiter;
  holdings: Holdings;
  usage: SeatUsage;
  catalog?: Pick<Catalog, "resolve" | "skillAt" | "secretsOf" | "live">;
  screen?: Screening;
  log?: Logger;
  /** A seat started or a top-up settled, so the seat's agent needs float from the treasury now. */
  needsFunds?: () => void;
  /** What bounds a run: `SA_TASK_MAX_SECONDS` and `SA_DEADLINE_MARGIN_SECONDS`, as the worker reads them. */
  run?: { maxSeconds: number; margin: number };
  /** The client's own skills a seat quote names whose files the desk has not been sent. */
  unstaged?: (quoteId: string) => string[];
  /** Why a workroom quote cannot be accepted or paid yet: files its terms name that the desk has not received. */
  inputsUnsent?: (quoteId: string, route: "accept" | "pay") => string | null;
  /** The test machine, on a desk whose workrooms run on the runner's machine. Without it, a runner hire is refused. */
  runner?: RunnerDesk | null;
  /** The operator's pause (src/pause.ts): while it is on, no new quote, accept or paid hire is taken. */
  pause?: Pick<Pause, "refuse">;
  /** Invite only (src/invites.ts): refuses a wallet not on the list while SA_INVITE_ONLY is on. */
  invited?: (wallet: string) => void;
  /** The system-prompt text of the skills a job or a run with these terms loads, to size its first request. */
  skillsPrompt?: (terms: Terms) => string;
  /** Whether a job with these catalog skills loads, in full, the skill with this hash (src/skills/seat.ts). */
  jobSkill?: (pins: readonly CatalogPin[], hash: Hash) => boolean;
  /** Trading (src/trading/seat.ts): the mandate a seat quote carries. Without it, a quote with a mandate is refused. */
  trading?: Pick<Trading, "mandateFor"> | null;
  /** Shipped's bond pool (src/pool/pool.ts): when it is on, job bonds come from it, and an agent needs only its gas. */
  bondPool?: Pick<BondPool, "room" | "networkFee" | "promised" | "fuel" | "bonding"> | null;
  /** Reads for the agents' balances quotes count on, which no single endpoint can hold up (`quickReads`). */
  quick?: PublicClient;
  /** Clients' own model keys, sealed (src/modelkeys.ts), and the check Anthropic answers on one. */
  modelKeys?: { keys: ModelKeys; check: KeyCheck };
  /** Whether a wallet is on the invite list (src/invites.ts), whether or not the desk is invite only. */
  listed?: (wallet: string) => boolean;
  /** Email updates a client asks for on a job or a run (src/notices.ts). Without it, a quote that asks is refused. */
  notices?: Pick<Notices, "check" | "ask"> | null;
}

/** What the desk knows of its test machine when it quotes, accepts or takes payment for a runner hire. */
export interface RunnerDesk {
  offers: RunnerOffers & { perClientDay: number; perDay: number };
  /** Whether a runner checked in lately, with the image the desk takes. */
  live: () => boolean;
  /** Why the client may not have these sites tested, or null when each site's proof file names its wallet. */
  proof: (sites: readonly string[], client: string) => Promise<string | null>;
  /** Why a runner quote cannot be accepted or paid yet: test secrets its terms name that the desk has not received. */
  unsent: (quoteId: string, route: "accept" | "pay") => string | null;
}

/** How long a refusal for an offline test machine asks the client to wait before asking again, in seconds. */
const RUNNER_RETRY = 300;
const RUNNER_OFFLINE = "The desk's test machine, where its workrooms run, is offline right now. Nothing was quoted or charged. Ask again in a few minutes.";

/** How long Anthropic's last acceptance of a seat's key holds for its renewal's payment, in seconds. */
const KEY_FRESH = 600;

export function createDesk({ config, pilot, chains, store, pool, books, policy, provider, till, limits, holdings, usage, catalog, screen, log = silent, needsFunds = () => {}, run = workerSettings(config.env), unstaged = () => [], inputsUnsent = () => null, runner = null, pause = { refuse: () => {} }, invited = () => {}, trading = null, skillsPrompt, jobSkill, modelKeys, listed = () => false, notices = null, bondPool = null, quick = chains.reads }: DeskDeps) {
  const reads = chains.reads as PublicClient;
  const termsURI = (quote: Pick<QuoteRow, "terms_hash">) => `${config.publicUrl}/v1/terms/${quote.terms_hash}`;
  const baseOf = (task: TaskRow) => (task.parent ? (store.tasks.get(task.parent) ?? task) : task);
  const termsOf = (task: TaskRow) => termsOfRow(store.quotes.get(baseOf(task).quote_id)!);
  const busy = new Set<string>();
  /**
   * The settlements and openings a payment started without a caller waiting on them, so a stopping desk can let them
   * finish.
   */
  const going = new Set<Promise<unknown>>();
  const background = (work: Promise<unknown>) => {
    const tracked: Promise<unknown> = work.finally(() => going.delete(tracked));
    going.add(tracked);
    return tracked;
  };
  const shellSet = shellSettings(config.env);
  const bundles = openBundles(store.db);
  const shell = shellSet.on;
  const sends = <T>(purpose: GasPurpose, task: TaskRow, work: () => Promise<T>) => spending({ purpose, taskId: task.id, agentId: task.agent_id }, work);

  /** The paid month a seat agent works in now, if a client holds it. */
  const seatOf = (agentId: string): TaskRow | null => {
    const h = holdings.live(agentId);
    const period = h && holdings.covering(h, now());
    return period ? (store.tasks.get(period.task_id) ?? null) : null;
  };

  /** A seat the client holds and may renew: active or in grace, not ended by an operator and not retiring. */
  function renewable(agentId: string, client: string): HoldingRow {
    const h = holdings.live(agentId);
    if (!h || h.client !== client.toLowerCase() || (h.state !== "active" && h.state !== "grace")) throw new DeskError(404, "no_seat", "This wallet does not hold that seat, so it cannot renew it.");
    if (closed(h)) throw new DeskError(409, "seat_closed", "This seat was ended and cannot be renewed. Ask for a new seat.");
    return h;
  }

  /** When a renewal quoted now starts and ends, until when it can be paid, and what it bills. */
  function renewalTerms(h: HoldingRow): SeatTerms {
    const at = now();
    const last = store.seats.periods(h.id).at(-1);
    const renews = last ? store.tasks.get(last.task_id)!.engagement_id : null;
    if (!renews) throw new DeskError(409, "seat_closed", "This seat has no month to renew. Ask for a new seat.");
    const bill = usage.bill(h, config.prices.seat, at);
    if (h.state === "grace") return { start: 0n, end: BigInt(at + QUOTE_TTL + SEAT_DAYS * DAY), validUntil: at + QUOTE_TTL, bill, renews };
    const left = h.ends_at - at;
    if (left > config.seats.renewWindow) throw new DeskError(409, "renewal_not_open", `This seat runs until ${new Date(h.ends_at * 1000).toISOString().slice(0, 10)}. Renewal opens ${Math.round(config.seats.renewWindow / DAY)} days before that.`, left - config.seats.renewWindow);
    if (left < RENEW_CLOSE + PAY_MARGIN) throw new DeskError(409, "renewal_closing", "This month ends in a few minutes, too soon to record a renewal before it ends. Ask again once it has ended: the seat waits for you.", left + 5);
    return { start: BigInt(h.ends_at), end: BigInt(h.ends_at + SEAT_DAYS * DAY), validUntil: h.ends_at - RENEW_CLOSE, bill, renews };
  }

  /** A paid renewal still fits the seat as it is now: nothing else renewed it, and it starts where it should. */
  function renewalFits(row: QuoteRow): string | null {
    const message = messageFromJson(row.message);
    const h = store.seats.live(row.agent_id);
    if (!h || h.client !== row.client.toLowerCase() || closed(h)) return "The seat this renews is no longer held by this wallet.";
    if (store.tasks.forAgent(row.agent_id).some((t) => t.product === "seat" && t.parent === null && (t.state === "paying" || t.state === "opening"))) return "Another payment for this seat is being recorded.";
    if (message.start === 0n ? h.state !== "grace" : h.state !== "active" || BigInt(h.ends_at) !== message.start) return "The seat was renewed or ended after this quote was made.";
    return null;
  }

  /**
   * Screens what the agent will work from. A hire in parts is screened as the brief the agent reads, in pieces no longer
   * than the screen reads at once: the hire's brief with as many whole parts as fit, then the rest, so every part's own
   * brief is reviewed before anything is recorded or charged. One worked by subagents is screened once, whole.
   */
  async function screened(terms: Terms) {
    if (!screen) return;
    const pieces = screenPieces(terms);
    for (const piece of terms.subagents ? pieces.slice(0, 1) : pieces) {
      const verdict = await (terms.subagents ? screen(piece, pieces) : screen(piece));
      if (verdict.decision === "take") continue;
      const next = verdict.decision === "retry" ? verdict.next : changeFor(verdict.code);
      const detail = `${verdict.reason} Nothing was charged.${next ? ` ${next}` : ""}`;
      if (verdict.decision === "retry") throw new DeskError(verdict.code === "screen_wait" ? 429 : 503, "screening_unavailable", detail, verdict.retryAfter);
      throw new DeskError(422, "declined", detail);
    }
  }

  function admit(client: Address) {
    const lapsed = store.tasks.lapsed(client);
    if (lapsed >= config.limits.silences) throw new DeskError(403, "not_taking_work", `This wallet has ${plural(lapsed, "job")} that count against it, and the desk takes no new work from a wallet with ${plural(config.limits.silences, "such job")}. ${LAPSE_RULE} The count does not lift with time. Nothing was charged.`);
  }

  /**
   * A wallet the desk takes no work from (SA_BLOCKED_WALLETS), as the client or a named reviewer, is refused before
   * anything is recorded or charged. The refusal names neither the list nor a reason; the log keeps the decision.
   */
  function refuseWallet(wallet: string, role: "client" | "reviewer", step: "quote" | "accept" | "pay") {
    if (!(config.blockedWallets ?? []).some((a) => a.toLowerCase() === wallet.toLowerCase())) return;
    log.warn("desk: refused a wallet", { wallet: getAddress(wallet), role, step });
    throw new DeskError(403, "wallet_refused", role === "client" ? "This desk does not take work from this wallet. Nothing was recorded or charged." : "This desk does not take work reviewed by this wallet. Nothing was recorded or charged.");
  }

  /** A quote request names its client without proof, so open quotes are counted per client and asking address. */
  function admitQuote(client: Address, caller: string) {
    admit(client);
    // A bundle is quoted, paid and refunded as one, so its seats' open quotes count once.
    const bundled = bundles.open(client, caller, now());
    const open = store.quotes.openCount(client, caller) - bundled.quotes + bundled.bundles;
    if (open >= config.limits.openQuotes) throw new DeskError(429, "too_many_open_quotes", `You hold ${open} open quotes for this wallet. Accept one, or ask again once one expires: each lasts an hour.`, 600);
  }

  /** A wallet's own limit: the quotes it takes up, which its signature proves, never quotes asked for in its name. */
  function takeUp(client: string) {
    const take = limits.take(`quote-client:${client.toLowerCase()}`, config.limits.quoteClient);
    if (!take.ok) throw new DeskError(429, "too_many_quotes", `This wallet took up too many quotes in a short time. Nothing was charged. Try again in ${seconds(take.retryAfter)}.`, take.retryAfter);
  }

  /**
   * Jobs and runs go to the least busy pool agent free for them. A seat goes to the idle seat agent with the fewest
   * open quotes on it. A client that chose an agent gets that one if it is free for the product, and is told which are
   * otherwise.
   */
  function agentFor(request: QuoteRequest, caller?: string, pins: readonly CatalogPin[] = []): Agent {
    const price = request.product === "job" ? priceOf(request, config, singleJob(request)) : null;
    const bond = request.product === "job" ? bondFor(request, price!) : 0n;
    // The pool is one for every agent: a hire it cannot bond is refused before any agent is looked at.
    const full = price !== null && bondPool ? bondPool.room(bond, { client: request.client, caller }) : null;
    if (full) poolRefuses(full, "signed");
    const blocked: (number | null)[] = [];
    // An agent whose message for this client goes out through a skill the request does not load is passed over.
    let unsendable: string | null = null;
    const available = (row: AgentRow) => {
      if (!freeFor(row, request.product, pool.ready) || till?.specialistBusy(row.agent_id)) return false;
      if (request.product === "run" && request.specialist?.agent === row.agent_id) return false;
      const missing = signingSkillMissing(row, request, pins);
      if (missing) {
        unsendable = missing;
        return false;
      }
      if (price === null) return true;
      const retryAt = jobBlocked(row, price, bond);
      if (retryAt === undefined) return true;
      blocked.push(retryAt);
      return false;
    };
    if (request.agent !== undefined) {
      if (request.product === "seat" && request.agentId) throw new DeskError(400, "bad_request", "A renewal keeps its seat's agent. Leave agent out.");
      const chosen = pool.get(request.agent);
      if (chosen && available(chosen.row)) return chosen;
      if (unsendable) throw new DeskError(409, "skill_unavailable", unsendable);
      const refusal = blocked[0];
      const free = store.agents.list().filter((row) => row.agent_id !== request.agent && available(row)).map((row) => row.agent_id);
      if (refusal !== undefined && !free.length) refuseJob([refusal]);
      const which = free.length ? ` Free for a ${request.product} now: ${free.join(", ")}.` : ` No agent is free for a ${request.product} now. Ask again in a few minutes.`;
      throw new DeskError(409, "agent_unavailable", `${chosen ? `Agent ${request.agent} is not free for a ${request.product} now.` : `This desk has no agent ${request.agent}.`}${which} Nothing was signed.`, free.length ? null : 300);
    }
    if (request.product === "seat" && request.agentId) {
      const agent = pool.get(request.agentId);
      if (!agent || agent.row.kind !== "seat") throw new DeskError(404, "no_seat", "This wallet does not hold that seat, so it cannot renew it.");
      renewable(request.agentId, request.client);
      if (!pool.ready(agent.row)) throw new DeskError(503, "no_agent", "This seat's agent is busy for a few minutes. Nothing was signed. Ask for the renewal quote again then.", 300);
      return agent;
    }
    if (request.product === "seat") {
      const rows = store.agents.idle("seat").filter((row) => freeFor(row, "seat", pool.ready)).map((row) => ({ row, open: store.quotes.openFor(row.agent_id).length })).sort((a, b) => a.open - b.open);
      const agent = rows[0] ? pool.get(rows[0].row.agent_id) : null;
      if (!agent) throw new DeskError(503, "no_agent", "No seat is free right now. Ask again in a few minutes.", 300);
      return agent;
    }
    const row = byLoad(store, store.agents.list().filter(available))[0];
    if (!row && blocked.length) refuseJob(blocked);
    if (!row && unsendable) throw new DeskError(409, "skill_unavailable", unsendable);
    const agent = row && pool.get(row.agent_id);
    if (!agent) throw new DeskError(503, "no_agent", "No agent is free for this right now. Ask again in a few minutes.", 300);
    return agent;
  }

  /**
   * A quote for `input`. A renewal carries its seat's own caps only when `holder` says the request came with the read
   * proof of the wallet that holds the seat: the caps say what that client budgets, and the answer holds the private
   * part for whoever asked.
   */
  async function quote(input: unknown, caller: string, options: QuoteOptions = {}): Promise<Quote> {
    const request = parseQuote(input);
    // A renewal that leaves modelKey out keeps a seat on its holder's own key, which only the holder may learn of. So on
    // a desk that takes clients' keys it needs the holder's read proof, whatever the seat, and every seat answers alike.
    if (config.clientKeys && request.product === "seat" && request.agentId && request.modelKey === undefined && !options.holder) throw new DeskError(401, "signature_required", RENEWAL_PROOF);
    refuseQuote(request, caller, options);
    // On a desk whose workrooms run on the test machine, every workroom says so in its terms, and needs the machine checked in.
    if (request.product !== "seat" && request.workroom === true && runner && !request.runner) throw new DeskError(400, "runner_needed", `Workrooms on this desk run on Shipped's test machine, outside the attested enclave. Nothing was quoted. Ask again with runner in the request: {"sites": [], "hosts": [], "browser": false, "secrets": []} asks for a workroom that reaches only the public code hosts.`);
    if (request.product !== "seat" && request.workroom === true && runner && !runner.live()) throw new DeskError(503, "runner_unavailable", RUNNER_OFFLINE, RUNNER_RETRY);
    if (meteredRunner(request)) throw new DeskError(400, "runner_metered", RUNNER_METERED);
    if (request.product !== "seat" && request.runner) await runnerReady(request.runner, request.workroom === true, request.client);
    const email = request.product !== "seat" && request.notifyEmail !== undefined ? noticeAddress(request.notifyEmail, request.client) : null;
    const q = quoteChecked(request, caller, options, await clientModel(request, caller, options.holder === true, options.readsTeams !== false));
    if (email === null) return q;
    // Kept apart from the quote, never in its terms: the quote stands only once the address is kept.
    try {
      notices!.ask(q.terms.quoteId, request.client, email, q.terms.validUntil);
    } catch (error) {
      store.quotes.drop(q.terms.quoteId);
      throw error;
    }
    return { ...q, notices: [...(q.notices ?? []), NOTICE_ASKED] };
  }

  function noticeAddress(address: string, wallet: string): string {
    if (!notices) throw new DeskError(400, "bad_request", NOTICES_OFF);
    return notices.check(address, wallet);
  }

  function parseQuote(input: unknown): QuoteRequest {
    const parsed = (runner ? quoteRequest : quoteRequestWithoutRunner).safeParse(input);
    if (!parsed.success) {
      const caps = parsed.error.issues.some((i) => i.path[0] === "caps");
      const mandate = parsed.error.issues.some((i) => i.path[0] === "trading");
      throw new DeskError(400, caps ? "bad_caps" : mandate ? "bad_mandate" : "bad_request", parsed.error.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join("; "));
    }
    return parsed.data;
  }

  /**
   * Whether a runner hire can be quoted now: its test machine as the desk offers it, a runner checked in, the day's
   * limits, and each site's proof file naming the client, read last, once nothing else refuses.
   */
  async function runnerReady(asked: NonNullable<Extract<QuoteRequest, { product: "job" | "run" }>["runner"]>, workroom: boolean, client: string) {
    try {
      checkRunner(asked, workroom, runner?.offers ?? null);
    } catch (error) {
      if (error instanceof QuoteError) throw new DeskError(400, error.code, error.message);
      throw error;
    }
    runnerTakes(client, "Nothing was quoted.");
    if (!asked.sites.length) return;
    const why = await runner!.proof(asked.sites, client);
    if (why) throw new DeskError(400, "site_unproven", `${why} Nothing was quoted.`);
  }

  /** Why the test machine takes no more work from this client now: it is offline, or the day's limits are reached. */
  function runnerTakes(client: string, after: string) {
    if (!runner) throw new DeskError(400, "runner_unavailable", `This desk does not run hires on a test machine. ${after} Ask without runner.`);
    if (!runner.live()) throw new DeskError(503, "runner_unavailable", RUNNER_OFFLINE.replace("Nothing was quoted or charged.", after), RUNNER_RETRY);
    const since = now() - DAY;
    const own = store.tasks.runnerSince(since, client);
    if (own >= runner.offers.perClientDay) throw new DeskError(429, "runner_client_limit", `This wallet has had ${own} hires on the test machine in the last day, the most this desk takes from one wallet. ${after} Ask again tomorrow.`, 3_600);
    if (store.tasks.runnerSince(since) >= runner.offers.perDay) throw new DeskError(503, "runner_desk_limit", `The desk's test machine has taken all the hires it takes in a day. ${after} Ask again later.`, 3_600);
  }

  function checkMeter(wallet: string) {
    if (config.runPilot && !isAddressEqual(config.runPilot, getAddress(wallet))) {
      throw new DeskError(403, "not_invited", "Only the pilot wallet can request and pay for metered work. Fixed-price runs are still available.");
    }
    pilot?.available();
    if (config.runLimit !== undefined && runCount(store) >= config.runLimit) throw runLimitReached();
  }

  /** What refuses a quote before anything is looked up for it, the client's key included. */
  function refuseQuote(request: QuoteRequest, caller: string, { admitted = false }: { admitted?: boolean }) {
    // The holder of a seat renews it while the desk is paused: the pause stops new work, not a month already held.
    const renewing = request.product === "seat" && Boolean(request.agentId);
    if (!renewing) pause.refuse();
    refuseWallet(request.client, "client", "quote");
    if (request.product === "job" && request.reviewer !== "council") refuseWallet(request.reviewer, "reviewer", "quote");
    // Invite only gates the client, after the blocked list; the reviewer is not gated, and a seat's holder renews.
    if (!renewing) invited(request.client);
    if (request.product === "run" && request.minutes !== undefined) checkMeter(request.client);
    if (!admitted) admitQuote(request.client, caller);
  }

  /**
   * The model a quote runs on when it is the client's own key, checked with Anthropic first: null for the desk's key.
   * `key` is the key sent, or null when a renewal keeps the key its seat holds.
   *
   * A quote request names its client without a signature, so what Anthropic says of a key reaches only a signed holder,
   * and so does whether a seat runs on its own: a renewal that leaves modelKey out keeps the seat's key only with the
   * holder's read proof, and without it is quoted on the desk's, as for any seat. A key a request brings is checked
   * within the key-check limits, and an unsigned request hears only that it was not taken.
   */
  async function clientModel(request: QuoteRequest, caller: string, holder: boolean, current = true): Promise<{ model: ClientModel; key: string | null } | null> {
    const renewal = request.product === "seat" && request.agentId ? request.agentId : null;
    const keeps = holder && renewal !== null && request.modelKey === undefined && latestTerms(renewal)?.model !== undefined;
    if (typeof request.modelKey !== "string" && !keeps) return null;
    // A hire's parts at once share the desk's one gate to the model, and their budgets are their shares of the price.
    if (request.product === "job" && request.subagents) throw new DeskError(400, "subagents_unavailable", "A hire worked by subagents runs on the desk's model key. Leave modelKey out, or leave subagents out to have one agent work the parts in turn. Nothing was quoted.");
    // Anyone reads a public hire's terms, so they would show that it runs on its client's key: it runs on the desk's.
    if (visibilityOf(request) === "public") throw new DeskError(400, "model_key_public", PUBLIC_DESK_MODEL);
    // A client that sends no X-Team-Terms is 0.1.0, which cannot check a quote that keeps the seat's key: it says so.
    if (keeps && !current) throw new DeskError(409, "client_outdated", KEY_OUTDATED);
    if (renewal !== null) renewable(renewal, request.client);
    if (!config.clientKeys || !modelKeys) throw new DeskError(400, "model_keys_off", keeps ? `Seat ${renewal} runs on your own model key, and this desk no longer takes clients' keys. Renew with modelKey set to null to run the next month on the desk's key.` : "This desk does not take clients' own model keys now. Ask again without modelKey, or for a seat renewal with modelKey set to null: the hire runs on the desk's key.");
    const model: ClientModel = { provider: MODEL_PROVIDER, key: "client", name: config.model.name };
    const key = typeof request.modelKey === "string" ? request.modelKey : modelKeys.keys.reveal({ kind: "seat", id: renewal! });
    if (key === null) throw new DeskError(409, "model_key_missing", `Seat ${renewal} runs on your own model key, and it holds none now. Send a key in modelKey, or set modelKey to null to renew on the desk's key.`);
    const problem = keyProblem(key);
    if (problem) throw new DeskError(400, "model_key_refused", `${problem} Nothing was quoted.`);
    takeKeyCheck(limits, config.limits, holder ? { wallet: request.client } : { address: caller }, "Nothing was quoted.");
    const verdict = await modelKeys.check(key, config.model.name);
    if (!verdict.ok) throw keyRefusal(verdict, holder, "Nothing was quoted.");
    if (keeps) modelKeys.keys.checked({ kind: "seat", id: renewal! });
    return { model, key: keeps ? null : key };
  }

  /** Anthropic's verdict on a key, said in full to a signed holder and as no more than not taken to anyone else. */
  function keyRefusal(verdict: Exclude<KeyVerdict, { ok: true }>, signed: boolean, after: string) {
    const status = verdict.code === "model_key_unchecked" ? 503 : 400;
    if (signed) return new DeskError(status, verdict.code, `${verdict.detail} ${after}`, verdict.retryAfter);
    return verdict.code === "model_key_unchecked"
      ? new DeskError(503, verdict.code, `The desk could not check this model key just now. ${after} Try again in a minute.`, verdict.retryAfter ?? 60)
      : new DeskError(400, verdict.code, `The desk did not take this model key. ${after} Check the key in the Claude Console: it must be an active API key whose organization has credit and can use ${config.model.name}.`);
  }

  /** A hire quoted on the client's key is taken only while the desk holds that key: a restore leaves it behind. */
  function keyHeld(row: QuoteRow) {
    const terms = termsOfRow(row);
    if (!terms.model || terms.renews || modelKeys?.keys.info({ kind: "quote", id: row.id })) return;
    throw new DeskError(409, "model_key_missing", "The desk no longer holds the model key this quote was asked with. Nothing was charged. Ask for a new quote with modelKey.");
  }

  /**
   * At a renewal's payment, signed by the seat's holder: the seat's own key, which the quote kept, is checked again when
   * Anthropic last took it a while ago, and what Anthropic says is told in full.
   */
  async function keptKeyPayable(row: QuoteRow) {
    const terms = termsOfRow(row);
    if (!terms.renews || !terms.model || !modelKeys || modelKeys.keys.info({ kind: "quote", id: row.id })) return;
    if (!config.clientKeys) throw new DeskError(400, "model_keys_off", `Seat ${row.agent_id} runs on your own model key, and this desk no longer takes clients' keys. Nothing was charged. Ask for a renewal quote with modelKey set to null to run the next month on the desk's key.`);
    const scope = { kind: "seat" as const, id: row.agent_id };
    const key = modelKeys.keys.reveal(scope);
    if (key === null) throw new DeskError(409, "model_key_missing", `Seat ${row.agent_id} runs on your own model key, and it holds none now. Nothing was charged. Store a key for the seat, or ask for a renewal quote with modelKey set to null.`);
    if (now() - (modelKeys.keys.info(scope)?.checkedAt ?? 0) < KEY_FRESH) return;
    takeKeyCheck(limits, config.limits, { wallet: row.client }, "Nothing was charged.");
    const verdict = await modelKeys.check(key, config.model.name);
    if (!verdict.ok) throw keyRefusal(verdict, true, "Nothing was charged.");
    modelKeys.keys.checked(scope);
  }

  function quoteChecked(request: QuoteRequest, caller: string, { holder = false, readsTeams = true, at = now() }: QuoteOptions, own: { model: ClientModel; key: string | null } | null): Quote {
    store.quotes.expire();
    const pins: CatalogPin[] = [];
    if (request.skills?.length) {
      const { found, missing } = catalog?.resolve(request.skills) ?? { found: [], missing: [...request.skills] };
      if (missing.length) throw new DeskError(400, "unknown_skills", `Nothing is listed in the catalog as ${missing.join(", ")}. Pick skills from ${config.publicUrl}/v1/catalog${request.product === "seat" ? ", or upload your own once the seat is yours" : ""}.`);
      if (request.product !== "seat") {
        const keyed = found.filter((l) => catalog!.secretsOf(l.id, l.version).length > 0).map((l) => l.id);
        if (keyed.length) throw new DeskError(400, "skill_needs_secrets", `${keyed.join(", ")} ${keyed.length === 1 ? "needs a secret, such as an API key," : "need secrets, such as API keys,"} which only a monthly seat can hold. Take a seat to use ${keyed.length === 1 ? "it" : "them"}, or pick other skills for the job.`);
      }
      for (const l of found) pins.push({ id: l.id, version: l.version, skillVersion: l.skill.version, hash: l.skill.hash });
    }
    try {
      const specialistWallet = request.product === "run" && request.specialist ? specialistFor(request.specialist.agent).account.address : undefined;
      const agent = agentFor(request, caller, pins);
      const seat = request.product === "seat" && request.agentId ? renewalTerms(renewable(request.agentId, request.client)) : undefined;
      const figure = seat ? seatFigure(agent.row.agent_id) : null;
      const caps = seat && holder ? (latestTerms(agent.row.agent_id)?.caps ?? null) : null;
      if (request.product === "seat" && seat && holder && !readsTeams && outdated(request, seat.renews!, agent.row.agent_id, caps)) throw new DeskError(409, "client_outdated", CLIENT_OUTDATED);
      const mandate = request.product === "seat" && request.trading ? mandateOf(request.trading) : null;
      const q = buildQuote(request, { config, specialistWallet, provider, shell, archiveMax: shellSet.archiveMax, runner: runner?.offers ?? null, agentId: agent.id, agentWallet: agent.account.address, now: at, registry: pool.registry, seat, pins, caps, trading: mandate, model: own?.model ?? null, single: singleJob(request), signs: signsFor(request, agent, pins), ...(figure ? { figure } : {}), ...(request.product === "job" ? { bond: bondFor(request, priceOf(request, config, singleJob(request))) } : {}) });
      const sized = q.private.subagents ? sizeHire(config, q.private.parts!) : null;
      if (request.product !== "seat") refuseOversized(termsOfRow({ terms: q.document, private: canonical(q.private) }), sized);
      store.quotes.add({ id: q.terms.quoteId, product: request.product, agent_id: agent.row.agent_id, client: request.client, caller, terms: q.document, terms_hash: q.termsHash.toLowerCase(), message: messageToJson(q.message), price: q.terms.price.amount, bill: q.bill ? JSON.stringify(q.bill) : null, private: canonical(q.private), sized: sized && JSON.stringify(sized), expires_at: q.terms.validUntil });
      // The key is sealed under the quote, never with it: the seat takes it when its month is recorded, a job or a run
      // reads it from here, and it is shredded once the hire can make no more model calls.
      if (own?.key) {
        try {
          modelKeys!.keys.put({ kind: "quote", id: q.terms.quoteId }, own.key);
        } catch (error) {
          store.quotes.drop(q.terms.quoteId);
          throw error;
        }
      }
      const notices = [
        ...(seat && !holder ? [RENEWAL_CAPS] : []),
        ...(own ? [request.product === "seat" ? OWN_KEY_SEAT : config.taskCostNanos === null ? OWN_KEY_TASK : OWN_KEY_CAPPED] : []),
        ...(request.product === "job" ? hireNotices(BigInt(q.terms.price.amount), agent.row.agent_id, q.terms.review!, request.client, request.subagents ? request.parts!.length : 0) : []),
      ];
      return notices.length ? { ...q, notices } : q;
    } catch (error) {
      if (error instanceof QuoteError) throw new DeskError(400, error.code, error.message);
      throw error;
    }
  }

  /**
   * Whether the 0.1.0 client, which sends no TEAM_TERMS_HEADER, would refuse this renewal quote and give a wrong reason.
   * It holds a renewal to the month it renews, and takes a team's engagement and terms for its first seat's own: so it
   * passes only that seat, under the desk's own caps. A request that names both caps is held to those alone.
   */
  function outdated(request: Extract<QuoteRequest, { product: "seat" }>, renews: string, agentId: string, caps: { model: string; spend: string } | null): boolean {
    if (request.caps?.model !== undefined && request.caps.spend !== undefined) return false;
    const team = bundles.byEngagement(renews);
    if (!team) return false;
    const standard = caps === null || (BigInt(caps.model) === config.seats.modelCap && BigInt(caps.spend) === config.seats.spendCap);
    return teamOf(team)!.terms.agentId !== agentId || !standard;
  }

  /**
   * A job or a run whose first request, with its brief and the skills it loads, needs more than its model budget holds
   * to work one request and deliver after it is not quoted. The client is told what to change, never the budget.
   */
  function refuseOversized(terms: Terms, sized: Sized | null) {
    const budget = taskModelNanos(config, terms);
    if (budget === null || !skillsPrompt || !modelPrice(config.model.name)) return;
    const model = modelSettings(config.env);
    if (sized) {
      // Each part is a run of its own, held to its own share of the price.
      const output = Math.min(128_000, sized.outputTokens, sized.taskOutputTokens);
      const prompt = skillsPrompt(terms);
      for (const [i, room] of sized.budgets.entries()) {
        const input = quotedInput(partTerms(terms, i + 1), prompt, { model: config.model.name, effort: config.model.effort, maxTokens: output, compactAt: model.compactAt, meter: model.meter }, config.signDomains);
        const least = leastBudget(config.model.name, output, input);
        if (room >= least) continue;
        // What one hire may use in all is shared out over its parts, so a share that would hold it alone can still fall short.
        if (jobModelBudget(config, BigInt(terms.parts![i]!.amount))! >= least) throw new DeskError(400, "brief_over_price", `This hire's ${terms.parts!.length} parts together need more model use than this desk gives one hire, which leaves part ${i + 1} too little for its brief and the skills it names. Shorten the briefs, name fewer skills, or split the work into fewer parts. Nothing was quoted.`);
        throw new DeskError(400, "brief_over_price", `Part ${i + 1}'s brief and the skills it names are more than its share of the price covers. Raise its share, split the hire into fewer parts, or shorten the brief. Nothing was quoted.`);
      }
      return;
    }
    const input = quotedInput(terms, skillsPrompt(terms), { model: config.model.name, effort: config.model.effort, maxTokens: model.maxTokens, compactAt: model.compactAt, meter: model.meter }, config.signDomains, terms.product === "job" ? config.pinnedSigning : []);
    if (budget >= leastBudget(config.model.name, Math.min(128_000, model.maxTokens, model.taskOutputTokens), input)) return;
    if (terms.model) throw new DeskError(400, "brief_over_price", terms.product === "job" ? "This job's brief and the skills it names are more than this desk lets one hire use on your own model key. Shorten the brief or name fewer skills. Nothing was quoted." : "This run's brief is more than this desk lets one hire use on your own model key. Shorten the brief. Nothing was quoted.");
    if (terms.product === "job") throw new DeskError(400, "brief_over_price", "This job's brief and the skills it names are more than its price covers. Raise the price, or shorten the brief or name fewer skills. Nothing was quoted.");
    throw new DeskError(400, "brief_over_price", "This run's brief is more than the run price covers. Shorten the brief. Nothing was quoted.");
  }

  /**
   * The mandate a seat quote carries for what the client asked: refused on a desk that does not trade, and for an
   * account the desk or its agents hold, since an agent only ever trades the client's own funds. A quote is unsigned,
   * so it makes no key: the seat's key is made once it is paid, and only that account's own approval of it lets the
   * agent trade there.
   */
  function mandateOf(asked: MandateRequest): Mandate {
    if (!trading) throw new DeskError(400, "trading_off", "This desk does not take trading mandates. Ask without trading.");
    const own = [provider, till.address, config.revenueWallet, config.treasury, ...store.agents.list().map((a) => a.wallet)].filter((a): a is string => typeof a === "string");
    if (own.some((a) => a.toLowerCase() === asked.account.toLowerCase())) throw new DeskError(400, "bad_mandate", "The account is a wallet of this desk or one of its agents. An agent only trades its client's own account.");
    try {
      return trading.mandateFor(asked);
    } catch (error) {
      if (error instanceof MandateError) throw new DeskError(400, "bad_mandate", error.message);
      if (error instanceof TradingOff) throw new DeskError(400, "trading_off", error.message);
      throw error;
    }
  }

  /** The terms of the latest month of the seat an agent works now, or null when nobody holds it. */
  function latestTerms(agentId: string): Terms | null {
    const h = holdings.live(agentId);
    const last = h ? store.seats.periods(h.id).at(-1) : undefined;
    const task = last ? store.tasks.get(last.task_id) : undefined;
    const row = task ? store.quotes.get(task.quote_id) : undefined;
    return row ? termsOfRow(row) : null;
  }

  /** The figure of the seat an agent works now, from its latest month's terms; null for a seat hired without one. */
  const seatFigure = (agentId: string): Terms["figure"] | null => latestTerms(agentId)?.figure ?? null;

  /**
   * The quote, checked against the client's signature over its engagement. A quote that already has a task returns it
   * as `prior`: a retried accept or pay gets the same task back and is never charged again.
   */
  async function signedQuote(quoteId: string, signature: Hex, route: "accept" | "pay") {
    const row = store.quotes.get(quoteId);
    if (!row) throw new DeskError(404, "unknown_quote", "No quote has that id. Ask for a quote first.");
    if (route === "accept" && row.product !== "job") throw new DeskError(400, "wrong_route", `A ${row.product} is paid over x402: POST ${config.publicUrl}/v1/quotes/${quoteId}/pay.`);
    if (route === "pay" && row.product === "job") throw new DeskError(400, "wrong_route", `A job is funded through Shipped: POST ${config.publicUrl}/v1/quotes/${quoteId}/accept.`);
    const message = messageFromJson(row.message);
    if (!(await signedEngagement(reads, message.client, engagementTypedData(config.chainId, pool.registry, message), signature))) {
      throw new DeskError(401, "bad_signature", "The signature is not the client's over this quote. Sign typedData exactly as the quote returned it, with the client wallet.");
    }
    const prior = store.tasks.forQuote(quoteId) ?? null;
    if (prior) return { row, message, prior };
    stands(row, route);
    if (await pool.reader.nonceUsed(message.client, message.nonce)) throw new DeskError(409, "nonce_used", "That signature was already used on chain. Ask for a new quote.");
    return { row, message, prior: null };
  }

  /** Why a quote whose signature is good cannot be accepted or paid for now, thrown before anything is recorded or charged. */
  function stands(row: QuoteRow, route: "accept" | "pay") {
    const client = messageFromJson(row.message).client;
    if (!renewal(row)) pause.refuse();
    if (row.status === "expired" || row.expires_at < now()) throw new DeskError(410, "quote_expired", "That quote has expired. Ask for a new one.");
    if (row.status !== "open") throw new DeskError(409, "quote_used", "That quote has already been used. Ask for a new one.");
    // A council quote made while the desk offered the council is not taken after it stops: nothing is signed or recorded.
    if (termsOfRow(row).review?.reviewer === "council" && !config.councilReadsStepOne) throw new DeskError(400, "council_unavailable", COUNCIL_UNAVAILABLE);
    refuseWallet(client, "client", route);
    if (!renewal(row)) invited(client);
    if (row.product === "run" && publicTermsOf(row).meter) checkMeter(client);
    admit(client);
    // A job under the hire minimum is taken only when its signed terms carry the invitation, the invited route is still
    // on and its client is still on the list.
    if (row.product === "job" && config.hire && BigInt(row.price) < config.hire.min && !(termsOfRow(row).invitedSingle && config.invitedSingleJobs && listed(client))) throw new DeskError(400, "below_hire_minimum", `A job hire on this desk is at least ${usdg(config.hire.min)}. This quote is under it. Nothing was recorded or charged. Ask for a new quote.`);
    stillOffered(termsOfRow(row));
    // A workroom hire starts with every file its terms name, so none is accepted or paid for with some missing.
    const unsent = inputsUnsent(row.id, route);
    if (unsent) throw new DeskError(409, "inputs_missing", unsent);
    // A runner hire starts only with its test machine there, within the day's limits, and every secret its terms name in.
    if (termsOfRow(row).runner) {
      const missing = runner?.unsent(row.id, route) ?? null;
      if (missing) throw new DeskError(409, "secrets_missing", missing);
      runnerTakes(client, route === "pay" ? "Nothing was charged." : "Nothing was signed or recorded.");
    }
  }

  function stillOffered(terms: Terms) {
    const meter = terms.meter;
    const offer = config.runMeter;
    if (terms.product === "run" && meter && (
      !offer || meter.perMinute !== offer.perMinute || meter.minutes < offer.minMinutes || meter.minutes > offer.maxMinutes ||
      meter.payout !== offer.payout || (meter.specialist && (!offer.specialists || BigInt(meter.specialist.fee) > BigInt(offer.specialistFeeMax ?? "0"))) ||
      (terms.mode === "task" && (!offer.tasks || BigInt(meter.apiBudget ?? "0") > BigInt(offer.apiMax ?? "0")))
    )) {
      throw new DeskError(409, "meter_changed", "The desk no longer offers the metered terms on this quote. Nothing was charged. Ask for a new quote.");
    }
    for (const pin of terms.catalog ?? []) {
      const at = catalog?.skillAt(pin.id, pin.version);
      if (at && at.hash.toLowerCase() === pin.hash.toLowerCase()) continue;
      const now = catalog?.resolve([pin.id]).found[0];
      if (!now) throw new DeskError(409, "skill_changed", `This quote names the catalog skill ${pin.id}, which the desk no longer offers. Nothing was recorded or charged. Ask for a new quote without it.`);
      throw new DeskError(409, "skill_changed", `This quote names the catalog skill ${pin.id} at version ${pin.version}, which is no longer offered. Version ${now.version} is listed now. Nothing was recorded or charged. Read version ${now.version} in the catalog, then ask for a new quote.`);
    }
  }

  function specialistFor(id: string): Agent {
    const agent = pool.get(id);
    const busy = store.db.prepare(`select 1 from tasks where agent_id = ? and state in (${LIVE.map(() => "?").join(",")}) limit 1`).get(id, ...LIVE);
    if (!agent || agent.row.agent_id !== id || !freeFor(agent.row, "run", pool.ready) || busy || till.specialistBusy(id) || !isAddressEqual(agent.row.wallet as Address, agent.account.address)) {
      throw new DeskError(409, "agent_unavailable", "This specialist is unavailable. Choose a free pool agent.");
    }
    return agent;
  }

  function usable(agentId: string): Agent {
    const agent = pool.get(agentId);
    if (!agent || agent.row.status === "retired" || !pool.ready(agent.row) || till.specialistBusy(agentId)) throw new DeskError(503, "agent_unavailable", "The agent on this quote no longer takes work. Ask for a new quote.");
    return agent;
  }

  /** What the agent holds to take jobs with: ETH for gas at what gas costs now, and USDG for the bonds. */
  async function balances(address: Address, bond: bigint) {
    const [gas, held, fee] = await Promise.all([
      reads.getBalance({ address }),
      bond > 0n ? reads.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [address] }) : Promise.resolve(0n),
      gasFee(reads),
    ]);
    return { gas, held, fee };
  }

  type Funds = Awaited<ReturnType<typeof balances>>;
  let jobFunds: { at: number; wallets: Map<Address, Funds> } | null = null;

  // One background pass for the whole desk, and one read for every agent. Neither a roster read nor a quote triggers RPC
  // traffic. A pass that fails leaves the one before standing until it is too old to count on.
  async function refreshJobFunds() {
    const next = { at: now(), wallets: new Map<Address, Funds>() };
    const poolRows = store.agents.list().filter((row) => freeFor(row, "job", pool.ready));
    if (!poolRows.length) {
      jobFunds = next;
      return;
    }
    const wallets = poolRows.map((row) => getAddress(row.wallet));
    // The pool sends each bond as it is posted, so its agents hold no USDG to read.
    const [held, fee] = await Promise.all([balancesOf(quick, wallets, own(jobBond(config.prices.jobMax, config)) > 0n ? USDG : null), gasFee(quick)]);
    for (const wallet of wallets) next.wallets.set(wallet, { gas: held.get(wallet)!.eth, held: held.get(wallet)!.token, fee });
    jobFunds = next;
  }

  /** The ETH an agent's wallet lacks for these jobs, in wei: what the bond pool sends it as they need it. */
  const lacks = ({ gas, fee }: Funds, jobs: { gas: bigint }[]) => {
    const needed = jobs.reduce((sum, j) => sum + j.gas, 0n) * fee;
    return needed > gas ? needed - gas : 0n;
  };

  /**
   * Why the agent cannot take on these jobs from what it holds, or null when it can: the gas each can still take of it
   * (`jobGas`), and their bonds.
   */
  function short(agentId: string, { gas, held, fee }: Funds, jobs: { bond: bigint; gas: bigint }[]): string | null {
    const units = jobs.reduce((sum, j) => sum + j.gas, 0n);
    const total = jobs.reduce((sum, j) => sum + j.bond, 0n);
    if (gas < units * fee) return `agent ${agentId} holds ${gas} wei of ETH for the ${units * fee} its jobs can take in gas`;
    if (held < total) return `agent ${agentId} holds ${usdg(held)} for ${usdg(total)} in bonds`;
    return null;
  }

  // Every new quote has v2 terms. Its public title and the lengths of its hash and longest engagement id
  // are known before choosing an agent. Signed jobs still use the actual terms, including older formats.
  const longestId = "9".repeat(20);
  const quotedJob = onChainJob({ format: TERMS_V2, title: PUBLIC_TITLES.job }, longestId, termsURI({ terms_hash: zeroHash }));
  function jobGas(price: bigint, bond: bigint, job = quotedJob) {
    const milestone = jobMilestone(job.brief, price, bond);
    return JOB_GAS + openGas(Buffer.byteLength(job.title) + Buffer.byteLength(milestone));
  }

  function owed(agentId: string) {
    return fundedUnbonded(store, books, agentId).map((t) => ({ bond: own(BigInt(termsOf(t).review!.workerBond)), gas: JOB_GAS }));
  }

  /**
   * The bond on a hire: the desk's share of its price. Where the bond pool posts it, a hire carries its bond only while
   * the bonds that went to its client and those on its hires in progress, with this one, stay within what the client's
   * hires paid in full and accepted brought in (`BondPool.bonding`). Others carry none.
   */
  const bondFor = (hire: { client: string }, price: bigint) =>
    config.firstBond && bondPool && !bondPool.bonding(hire.client, jobBond(price, config)).bonds ? 0n : jobBond(price, config);

  /** The least bond a hire of `price` may carry, for saying whether an agent is free before a client is known. */
  const leastBond = (price: bigint) => (config.firstBond && bondPool ? 0n : jobBond(price, config));

  /** The part of a bond the agent has to hold itself: none of it while the bond pool sends each bond as it is posted. */
  const own = (bond: bigint) => (bondPool ? 0n : bond);

  /** The refusal a client reads when Shipped's bond pool cannot promise this hire's bond now. */
  function poolRefuses(room: Room, nothing: "signed" | "recorded"): never {
    const when = (at: number) => new Date(at * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    log.warn("desk: the bond pool refuses a hire", { why: room.code });
    switch (room.code) {
      case "client_open":
        throw new DeskError(429, "too_many_open_hires", `This wallet has no hire that was paid in full and accepted yet, so Shipped takes on no more for it until the one in progress settles. Nothing was ${nothing}. The limit ends with its first such hire.`);
      case "first_open":
        throw new DeskError(503, "agent_unavailable", `Shipped is holding as many first hires waiting for their payment as it takes at once. Nothing was ${nothing}. Ask again after ${when(room.at)}.`, Math.max(1, room.at - now()));
      case "first_address":
        throw new DeskError(429, "too_many_open_hires", `A first hire asked for from this network address is waiting for its payment. Fund that job, or ask again after ${when(room.at)}. Nothing was ${nothing}.`, Math.max(1, room.at - now()));
      case "no_bond":
        // The quote named a bond the desk no longer posts on this hire: a new quote says what it carries now.
        throw new DeskError(409, "bond_changed", `This hire no longer carries the bond its quote names. Nothing was ${nothing}. Ask for a new quote, which says what it carries.`);
      case "gas_day":
        throw new DeskError(503, "agent_unavailable", `Shipped has paid all the network fees it pays for hires in a day. Nothing was ${nothing}. Ask again after ${when(room.at)}.`, Math.max(1, room.at - now()));
      case "gas":
        throw new DeskError(503, "agent_unavailable", `Shipped cannot cover the network fees of a new hire right now. Nothing was ${nothing}.`);
      default:
        throw new DeskError(503, "agent_unavailable", `Shipped cannot post a bond for this hire right now. Nothing was ${nothing}. Ask again in a few minutes.`, 300);
    }
  }

  /**
   * How long the work the agent already took on can still keep it from a new job, in seconds: the rest of the run in
   * progress, and a whole run for every paid run and every funded job it has not finished. A job reserves the agent only
   * once it holds its price. A run lasts at most `SA_TASK_MAX_SECONDS` from its start and ends
   * `SA_DEADLINE_MARGIN_SECONDS` before its deadline.
   */
  function workAhead(agentId: string, at: number) {
    const firstTurn = store.db.prepare("select min(at) as at from run_usage where task_id = ?");
    let total = 0;
    for (const t of store.tasks.forAgent(agentId)) {
      if (!holds(t)) continue;
      const terms = termsOf(t);
      const started = (terms.subagents ? firstStart(store.db, t.id) : (firstTurn.get(t.id) as { at: number | null }).at) ?? at;
      const deadline = terms.deadline;
      // A hire worked by subagents takes as many rounds of runs as its parts need of the desk's turns.
      const rounds = terms.subagents ? Math.ceil(terms.parts!.length / (JSON.parse(store.quotes.get(t.quote_id)!.sized!) as Sized).atOnce) : 1;
      const end = Math.min(started + runSeconds(terms, run.maxSeconds) * rounds, deadline ? deadline - run.margin : Infinity);
      total += Math.max(0, end - at);
    }
    return total;
  }

  /** Whether the task holds its agent: a run paid for, or a job funded, and not finished. */
  const holds = (t: TaskRow) => t.product !== "seat" && (t.state === "working" || (t.state === "opening" && t.product !== "job") || (t.state === "awaiting_funds" && t.funded_at !== null && t.job_ended_at === null));

  /**
   * A job its client never funds still costs the agent the gas to open and close it, so the client's wallet has to hold
   * the price of this job and of every other job of its that is not funded yet.
   */
  function canFund(client: string, price: bigint, held: bigint) {
    const waiting = store.tasks.unfunded(client).reduce((sum, t) => sum + BigInt(termsOf(t).price.amount), 0n);
    if (held >= price + waiting) return;
    const others = waiting > 0n ? `, plus ${usdg(waiting)} for its jobs still waiting to be funded` : "";
    throw new DeskError(409, "insufficient_usdg", `This wallet holds ${usdg(held)}. Funding this job takes ${usdg(price)}${others}. Nothing was recorded: add USDG to the wallet and accept again before the quote expires.`);
  }

  /** The bond a job's agent posts, as its ledger authorizes it. */
  const bondAuth = (agentId: string, bond: bigint, task?: Pick<TaskRow, "id" | "client">) => ({ kind: "bond" as const, agentId, scope: task ? `task:${task.id}` : "quote", client: task ? getAddress(task.client) : null, mark: null, product: null, skill: null, purpose: "Worker bond on the job", chainId: config.chainId, asset: USDG, amount: bond, to: DEEDS });

  /**
   * The bonds promised to the agent's jobs that are accepted and not bonded yet, funded or not: each counts against the
   * agent's day of bonds from its accept, so two accepts cannot share one day's room.
   */
  const promised = (agentId: string) =>
    promisedJobs(store, books, agentId)
      // An accept the bond pool no longer holds a bond for, because nobody funded it, takes no room in the agent's day.
      .filter((t) => bondPool?.promised(t) ?? true)
      .reduce((sum, t) => sum + BigInt(termsOf(t).review?.workerBond ?? 0), 0n);

  // A verified return can free the bond before its rolling deadline. Recheck on the next funds refresh. A day full of
  // bonds still only promised frees none with time: it waits for those jobs to start or close.
  const fundsRefresh = 15;
  const bondRecheck = (expires: number) => Math.min(expires, now() + fundsRefresh);

  /** Undefined when available, null for a full book with no known release time, otherwise the next check. */
  function jobBlocked(row: AgentRow, price: bigint, bond = jobBond(price, config)): number | null | undefined {
    const address = getAddress(row.wallet);
    if (bond > 0n) {
      try {
        books(row.agent_id).previewBond(policy, address, bondAuth(row.agent_id, bond), promised(row.agent_id));
      } catch (error) {
        if (error instanceof PolicyError) return error.code === "over_bond_day_cap" && error.at !== null ? bondRecheck(error.at) : error.at;
        throw error;
      }
    }
    // A standalone dev desk can run without the server loops. A live desk waits for a successful pass.
    if (!jobFunds && config.dev) return undefined;
    const available = jobFunds?.wallets.get(address);
    if (!jobFunds || !available || now() - jobFunds.at >= 45) return now() + fundsRefresh;
    const jobs = [{ bond: own(bond), gas: jobGas(price, bond) }, ...owed(row.agent_id)];
    if (bondPool) {
      const full = bondPool.room(bond, { gas: lacks(available, jobs) });
      return full ? ("at" in full ? full.at : full.code === "over_bond_max" || full.code === "gas" ? null : now() + 60) : undefined;
    }
    return short(row.agent_id, available, jobs) ? now() + fundsRefresh : undefined;
  }

  function refuseJob(blocked: (number | null)[]): never {
    const at = Math.min(...blocked.filter((time) => time !== null));
    const retry = Number.isFinite(at) ? Math.max(1, at - now()) : null;
    const when = retry ? ` Ask again after ${new Date(at * 1000).toISOString().replace(/\.\d{3}Z$/, "Z")}.` : " Ask for a new quote later.";
    // On a desk that takes hires, the refusal says how many agents it has, so a client knows nothing is queued for it.
    const staff = config.hire ? ` ${noneOf(jobAgents().length)} can take it now, and nothing is queued for you.` : "";
    throw new DeskError(503, "agent_unavailable", `No available agent can cover this job's bond and gas right now.${staff} Nothing was signed.${when}`, retry);
  }

  const noneOf = (of: number) => (of === 0 ? "No agent on this desk" : of === 1 ? "This desk's one agent" : `None of this desk's ${of} agents`);

  /** The agents that take jobs: free for one by kind and runtime, whatever they hold now. */
  const jobAgents = () => store.agents.list().filter((row) => freeFor(row, "job", pool.ready));

  /**
   * How many agents can take a job hire of `price`, the least job price unless given, now: each free for a job, its bond within its rolling day of bonds
   * and its wallet holding the bond and the gas, as a quote checks the one it picks. `of` is how many agents take jobs.
   */
  function capacity(price: bigint = leastJob, bond = leastBond(price)) {
    const all = jobAgents();
    const ready = all.filter((row) => jobBlocked(row, price, bond) === undefined);
    return { agents: ready.length, of: all.length, ids: ready.map((row) => row.agent_id) };
  }

  /** What a job quote on a desk that takes hires says before signing: the bond, and how many agents can take it now. */
  function hireNotices(price: bigint, agentId: string, review: NonNullable<Terms["review"]>, client: string, subagents: number): string[] {
    const bond = BigInt(review.workerBond);
    if (!config.hire && bond > 0n) return [];
    const council = review.reviewer === "council";
    const fee = BigInt(review.reviewerFee);
    const rate = `${config.workerBondBps / 100}% of the hire${config.bondCap !== null ? `, up to ${usdg(config.bondCap)}` : ""}`;
    const { agents, of } = capacity(price, bond);
    const able = of === 1 ? "This desk's one agent can" : `${agents} of this desk's ${of} agents can`;
    const fees = bondPool?.networkFee(jobGas(price, bond) + HIRE_POOL_GAS) ?? null;
    return [
      bond > 0n
        ? `The agent's bond on this hire is ${usdg(bond)}: ${rate}.${bondPool ? " Shipped posts it from its bond pool." : ""} If your reviewer rejects the work, your whole payment comes back to you, and the bond with it${council ? `, less the council's ${usdg(fee)} fee` : ""}.`
        : `This hire carries no bond. ${council ? `If the council rejects the work or rules that it cannot be judged, your payment comes back to you, less its ${usdg(fee)} fee.` : "If your reviewer rejects the work, your whole payment comes back to you."} ${unbonded(client, price)}`.trimEnd(),
      ...(bondPool && bond > 0n ? ["Shipped holds the bond for 15 minutes after you accept. Fund the job in that time: funded later, it starts only if a bond is free, and otherwise your whole payment is credited back to you."] : []),
      ...(bondPool ? [fees === null ? "The price includes the hire's network fees." : `The price includes the hire's network fees, at most ${usdg(fees)} at today's gas price.`] : []),
      ...(config.hire
        ? [
            subagents
              ? `${able} take a hire of ${usdg(price)} now. This quote is for agent ${agentId}. It answers for the whole hire, and each of the ${subagents} parts is worked by a subagent it certifies. The desk works up to ${plural(config.hire.subagents!.atOnce, "part")} at once, every hire's together, and the rest wait their turn.`
              : `${able} take a hire of ${usdg(price)} now. One agent works every part, so a hire has at most ${plural(config.hire.partsPerAgent, "part")}. This quote is for agent ${agentId}.`,
          ]
        : []),
      ...(subagents ? ["If a part cannot be delivered after a second try, step one says which, why and what it was worth. Accepting the rest brings the share of the parts you did not get back to you, and rejecting brings back everything. If no part can be, the agent gives the job up and you get everything back."] : []),
    ];
  }

  /**
   * Why a hire of `price` carries no bond, for its quote: its client has no paid hire yet, its bonds would pass what
   * those brought in, or Shipped has no bond free for it now.
   */
  function unbonded(client: string, price: bigint): string {
    if (!bondPool) return "";
    const bond = jobBond(price, config);
    const { earned, held, full } = bondPool.bonding(client, bond);
    if (earned > 0n && held + bond <= earned && full !== null) {
      return {
        empty: "Shipped has no bond to post for a hire of this size right now, so this one goes on without one.",
        busy: "Every bond Shipped can post right now is committed to hires in progress, so this one goes on without one.",
        day: "Shipped has posted all the bonds it posts in a day, so this one goes on without one.",
        over_bond_max: `This hire's ${usdg(bond)} bond is more than Shipped posts for one hire, so it goes on without one.`,
        stale: "Shipped could not read its bond pool just now, so this hire goes on without a bond.",
      }[full];
    }
    if (earned > 0n) return `Your hires paid in full and accepted earned their agents ${usdg(earned)} after fees, and the bonds on your hires in progress and those paid to you come to ${usdg(held)}, so this hire's ${usdg(bond)} bond would go past it.`;
    return "From your first hire that was paid in full and accepted, your hires carry a bond while the bonds in progress and those paid to you stay within what your paid hires earned their agents.";
  }

  // The least a job on this desk pays: an agent that cannot take it is not ready for a job, as /v1/capacity counts it.
  const leastJob = config.hire && config.hire.min > config.prices.jobMin ? config.hire.min : config.prices.jobMin;
  function agentReady(row: AgentRow, product?: QuoteRequest["product"]) {
    return pool.ready(row) && !till.specialistBusy(row.agent_id) && (product !== "job" || jobBlocked(row, leastJob, leastBond(leastJob)) === undefined);
  }

  /** An invited wallet's private job of one part, which SA_INVITED_SINGLE_JOBS lets it hire below the hire minimum. */
  function singleJob(request: QuoteRequest) {
    return config.invitedSingleJobs && request.product === "job" && request.parts === undefined && request.subagents !== true && visibilityOf(request) === "parties" && listed(request.client);
  }

  /**
   * Why `row` cannot take this job request: it signs a message for this client that goes out through a skill the
   * request does not load. Null when it signs nothing for the client, or the request loads the skill.
   */
  function signingSkillMissing(row: AgentRow, request: QuoteRequest, pins: readonly CatalogPin[]) {
    if (request.product !== "job" || request.parts !== undefined || visibilityOf(request) !== "parties") return null;
    const pin = config.pinnedSigning.find((p) => p.agentId === row.agent_id && isAddressEqual(p.wallet, row.wallet as Address) && p.payers.some((payer) => isAddressEqual(payer, request.client)));
    if (!pin?.skill || jobSkill?.(pins, pin.skill.hash)) return null;
    return sendingSkill(row.agent_id, pin.skill.hash);
  }

  /** What a client's job request has to name for agent `agentId` to send its signed message through the skill with `hash`. */
  function sendingSkill(agentId: string, hash: Hash) {
    const listed = catalog?.live().find((s) => s.hash.toLowerCase() === hash.toLowerCase());
    if (!listed) return `Agent ${agentId} sends the message it signs for this wallet through a skill the catalog does not list now, so it cannot take the job. Nothing was signed.`;
    return `Agent ${agentId} sends the message it signs for this wallet through the catalog skill ${listed.product.id}. Name ${listed.product.id} in skills and ask again. Nothing was signed.`;
  }

  /** What a job's terms say the agent signs for its client: its pinned message, when the client is one of its payers. */
  function signsFor(job: { product: string; client: Address; parts?: unknown; visibility?: "public" | "parties" }, agent: Agent, pins: readonly CatalogPin[]) {
    if (job.product !== "job" || job.parts !== undefined || (job.visibility ?? "parties") !== "parties") return null;
    const pin = config.pinnedSigning.find((p) => p.agentId === agent.row.agent_id && isAddressEqual(p.wallet, agent.account.address) && p.payers.some((payer) => isAddressEqual(payer, job.client)));
    if (!pin) return null;
    // The skill that sends the signature is part of what the client signs for, and the job has to load it.
    if (pin.skill && !jobSkill?.(pins, pin.skill.hash)) throw new DeskError(409, "skill_unavailable", sendingSkill(agent.row.agent_id, pin.skill.hash));
    return { signer: agent.account.address, domain: domainSeparator({ domain: pin.domain }), type: keccak256(stringToBytes(pin.encodeType)), perWeek: pin.perWeek, ...(pin.skill ? { skillHash: pin.skill.hash } : {}) };
  }

  /** Whether one of the agent's jobs holds its price and waits for the agent to post its bond. */
  const fundedWaiting = (agentId: string) => fundedUnbonded(store, books, agentId).length > 0;

  /**
   * A job is paid through Shipped: the engagement opens, then the agent opens the job for the client to fund, and posts
   * its bond once the client has.
   */
  async function acceptJob(quoteId: string, signature: Hex): Promise<TaskRow> {
    const { row, prior } = await signedQuote(quoteId, signature, "accept");
    if (prior) return prior;
    const agent = usable(row.agent_id);
    const terms = termsOfRow(row);
    keyHeld(row);
    function checkSigner(current: Agent) {
      if (terms.signs && canonical(terms.signs) !== canonical(signsFor(terms, current, terms.catalog ?? []))) throw new DeskError(409, "signer_changed", "The agent no longer signs the message this quote names. Nothing was recorded or charged. Ask for a new quote.");
    }
    checkSigner(agent);
    await screened(terms);
    const bond = BigInt(terms.review!.workerBond);
    const [held, wallet] = await Promise.all([balances(agent.account.address, own(bond)), reads.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [getAddress(row.client)] })]);
    const id = randomUUID();
    const won = store.tx(() => {
      if (!store.quotes.accept(quoteId)) return false;
      const current = usable(row.agent_id);
      // The message the client signed for is still the one the agent's wallet signs, with the same skill to send it.
      checkSigner(current);
      canFund(row.client, BigInt(terms.price.amount), wallet);
      // The bond meets the policy's bond rule when it is posted, so it is checked now, with the bonds still promised to
      // the agent's other accepted jobs, and a client is never asked to fund a job its agent cannot bond. A returned
      // bond frees capacity, but a bond over the desk's maximum still needs a new quote.
      if (bond > 0n) {
        try {
          books(agent.id).previewBond(policy, agent.account.address, bondAuth(row.agent_id, bond, { id, client: row.client }), promised(row.agent_id));
        } catch (error) {
          if (error instanceof PolicyError && error.code === "over_bond_day_cap") {
            log.warn("desk: the agent's bonds for the day are taken", { agent: agent.row.agent_id, error });
            if (error.at === null) throw new DeskError(503, "agent_unavailable", `${error.message} Nothing was recorded. Ask again once the agent's other accepted jobs have started or closed.`, null);
            const retry = Math.max(1, bondRecheck(error.at) - now());
            throw new DeskError(503, "agent_unavailable", `${error.message} Nothing was recorded. Check availability again in ${seconds(retry)}.`, retry);
          }
          log.warn("desk: the policy refuses a job's bond", { agent: agent.row.agent_id, error });
          throw new DeskError(503, "agent_unavailable", `The agent cannot post this job's ${usdg(bond)} bond under the desk's settings now: ${(error as Error).message} Nothing was recorded. Ask for a new quote.`);
        }
      }
      if (bondPool) {
        // Read with the bonds promised to every accepted hire, and promised by this task once it is added below, in the
        // same transaction, so two accepts cannot count on the same USDG in the pool.
        const full = bondPool.room(bond, { client: row.client, caller: row.caller ?? undefined, gas: lacks(held, [{ gas: jobGas(BigInt(terms.price.amount), bond) }, ...owed(row.agent_id)]) });
        if (full) poolRefuses(full, "recorded");
      }
      // The agent posts a job's bond only when it can start the job at once, and gives up one it cannot start by the
      // time the terms name; so it takes no job that the work it already took on could keep waiting past that time.
      // Only paid runs and funded jobs count: a job accepted and never funded reserves nothing.
      const at = now();
      const startBy = terms.review?.fundBy ?? terms.deadline! - run.margin;
      const free = at + workAhead(row.agent_id, at);
      if (free > startBy) {
        const earliest = Math.ceil((free + terms.deadline! - startBy) / 60) * 60;
        throw new DeskError(503, "agent_unavailable", `The agent has work it already took on that can last until ${new Date(free * 1000).toISOString()}, so it could not start this job by ${new Date(startBy * 1000).toISOString()}, the latest time it can. Nothing was recorded. Ask for a new quote with a deadline at ${new Date(earliest * 1000).toISOString()} or later.`, null, { earliestDeadline: earliest, startBy });
      }
      // This job and the agent's funded jobs still waiting for their bond each need the bond and its gas, so accepts at
      // the same moment do not count the same money twice. A job accepted and not funded reserves nothing: the worker
      // posts a bond only when the agent can, and gives up unbonded a funded job it cannot start.
      const gas = jobGas(BigInt(terms.price.amount), bond, onChainJob(terms, longestId, termsURI(row)));
      const why = bondPool ? null : short(row.agent_id, held, [{ bond: own(bond), gas }, ...owed(row.agent_id)]);
      if (why) {
        log.warn("desk: agent cannot take a job", { agent: agent.row.agent_id, why });
        throw new DeskError(503, "agent_unavailable", "The agent cannot open this job right now. Ask again in a few minutes.", 300);
      }
      takeUp(row.client);
      store.tasks.add({ id, product: "job", quote_id: quoteId, engagement_id: null, agent_id: row.agent_id, client: row.client, job_id: null, payment_key: null, signature, parent: null, brief: null, state: "opening" });
      return true;
    });
    if (!won) {
      const other = store.tasks.forQuote(quoteId);
      if (other) return other;
      throw new DeskError(409, "quote_used", "That quote has already been used. Ask for a new one.");
    }
    return advance(store.tasks.get(id)!);
  }

  /** What /pay checks before any payment is asked for. Returns the existing task when the quote was already paid. */
  async function payable(quoteId: string, signature: Hex): Promise<TaskRow | null> {
    const { row, prior } = await signedQuote(quoteId, signature, "pay");
    if (prior) return prior;
    await ready(row);
    return null;
  }

  /** What has to hold for a paid quote that `stands` before its payment is asked for. */
  async function ready(row: QuoteRow) {
    if (row.expires_at - now() < PAY_MARGIN) throw new DeskError(410, "quote_expired", `That quote expires in under ${PAY_MARGIN / 60} minutes, too soon to record it after payment. Ask for a new one.`);
    const agent = usable(row.agent_id);
    if (renewal(row)) {
      const stale = renewalFits(row);
      if (stale) throw new DeskError(409, "renewal_stale", `${stale} Nothing was charged. Ask for a new renewal quote.`);
    } else if (row.product === "seat" && agent.row.status !== "idle") throw new DeskError(409, "seat_taken", "Another client took this seat first. Nothing was charged. Ask for a new quote.");
    keyHeld(row);
    await keptKeyPayable(row);
    // The terms name exactly the files the seat loads, so it is never paid for with some of them missing.
    const unsent = row.product === "seat" ? unstaged(row.id) : [];
    if (unsent.length) {
      const one = unsent.length === 1;
      const names = one ? unsent[0] : `${unsent.slice(0, -1).join(", ")} and ${unsent.at(-1)}`;
      throw new DeskError(409, "skills_not_staged", `The desk has not received the files of your ${one ? "skill" : "skills"} ${names}, which this seat's terms name. Nothing was charged. Send ${one ? "its" : "their"} files, then pay again.`);
    }
    await screened(termsOfRow(row));
  }

  const renewal = (row: QuoteRow) => row.product === "seat" && Boolean(termsOfRow(row).renews);

  /**
   * Runs and seats are paid over x402. This runs once the payment is verified and before it settles: it takes the
   * quote, and for a seat the agent, in one transaction. Whoever loses either race is refused here, so x402 never
   * settles their payment.
   */
  async function holdPaid(quoteId: string, signature: Hex, payload: unknown): Promise<TaskRow> {
    const prior = await payable(quoteId, signature);
    if (prior) throw new DeskError(409, "already_paying", `This quote is already paid for. Nothing more was charged. Follow the task at ${config.publicUrl}/v1/tasks/${prior.id}.`);
    const row = store.quotes.get(quoteId)!;
    const parsed = exactPayload.safeParse(payload);
    if (!parsed.success) throw new DeskError(400, "bad_payment", "The x402 payment is not an exact EIP-3009 USDG authorization.");
    // A paid hire is gated by its payer as well as its client, before the payment settles.
    if (!renewal(row)) invited(parsed.data.authorization.from);
    if (row.product === "run" && publicTermsOf(row).meter) {
      checkMeter(parsed.data.authorization.from);
      if (config.runPilot && !pilot) throw new DeskError(503, "pilot_gas", "The pilot fee allowance is unavailable.");
      await pilot?.checkFunds();
    }
    const block = await reads.getBlockNumber();
    const id = randomUUID();
    const payment = paymentIdOf(parsed.data.authorization);
    const renewing = renewal(row);
    const seat = row.product === "seat" && !renewing;
    store.tx(() => {
      if (!store.quotes.accept(quoteId)) throw new DeskError(409, "quote_used", "That quote has already been used. Nothing was charged. Ask for a new one.");
      const agent = usable(row.agent_id);
      const terms = row.product === "run" ? publicTermsOf(row) : null;
      if (terms?.meter) pilot?.admit(id, payment);
      const direct = terms?.meter?.payout === "agent";
      const specialist = terms?.meter?.specialist;
      if (specialist && (!direct || terms.mode !== "task" || specialist.agentId === row.agent_id || specialistFor(specialist.agentId).account.address !== specialist.wallet)) {
        throw new DeskError(409, "agent_unavailable", "The specialist no longer matches the signed task. Nothing was charged.");
      }
      if (direct) {
        const signed = terms.product === "run" && terms.quoteId === quoteId && row.terms_hash === messageFromJson(row.message).termsHash && keccak256(stringToBytes(row.terms)) === row.terms_hash;
        const named = terms.agentId === row.agent_id && terms.agentWallet === agent.account.address && isAddressEqual(terms.agentWallet, agent.row.wallet as Address);
        if (!signed || !named || terms.price.amount !== parsed.data.authorization.value) {
          throw new DeskError(409, "bad_payment", "The worker or payment no longer matches the signed run. Nothing was charged. Ask for a new quote.");
        }
      }
      if (seat && !store.agents.swap(row.agent_id, "idle", "reserved")) throw new DeskError(409, "seat_taken", "Another client took this seat first. Nothing was charged. Ask for a new quote.");
      const stale = renewing ? renewalFits(row) : null;
      if (stale) throw new DeskError(409, "renewal_stale", `${stale} Nothing was charged. Ask for a new renewal quote.`);
      takeUp(row.client);
      try {
        if (terms?.meter && config.runLimit !== undefined) admitRun(store, config.runLimit, id, payment, taskModelNanos(config, terms));
        store.tasks.add({ id, product: row.product, quote_id: quoteId, engagement_id: null, agent_id: row.agent_id, client: row.client, job_id: null, payment_key: payment, signature, parent: null, brief: null, state: "paying" });
        till.hold({ taskId: id, quoteId, payload: parsed.data, block, ...(direct ? { agentWallet: terms.agentWallet, specialist } : {}) });
      } catch (error) {
        if (/UNIQUE/.test((error as Error).message)) throw new DeskError(409, "payment_used", "That payment authorization was already used. Nothing more was charged. Pay again from your wallet.");
        throw error;
      }
    });
    return store.tasks.get(id)!;
  }

  /**
   * A bundle request as it stands before anything is quoted or counted: its seat request, how many seats, and the free
   * seat agents with the fewest open quotes first. A request that is not a bundle the desk can quote is refused here.
   */
  function bundleAsked(input: unknown) {
    const parsed = bundleRequest.safeParse(input);
    if (!parsed.success) throw new DeskError(400, "bad_request", parsed.error.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join("; "));
    const seat = bundleSeat(parsed.data.request);
    if ("error" in seat) throw new DeskError(400, "bad_request", seat.error!);
    const { seats } = parsed.data;
    const limit = bundleLimit(config.maxSeats);
    if (seats > limit) throw new DeskError(409, "not_enough_seats", limit < 2 ? "This desk does not offer bundles right now." : `This desk allows at most ${limit} seats in a bundle. Ask for fewer seats.`);
    store.quotes.expire();
    // The agents with the fewest open quotes on them, as a seat quoted alone gets.
    const free = store.agents
      .idle("seat")
      .filter((r) => freeFor(r, "seat", pool.ready))
      .map((row) => ({ row, open: store.quotes.openFor(row.agent_id).length }))
      .sort((a, b) => a.open - b.open)
      .map((r) => r.row);
    if (seats > free.length) throw new DeskError(409, "not_enough_seats", `This desk has ${free.length} ${free.length === 1 ? "seat" : "seats"} free now, so a bundle takes at most ${free.length}. Nothing was quoted. Ask for fewer, or again later.`, 300);
    return { request: seat.request, seats, free };
  }

  /**
   * A bundle of new seats for one client: an ordinary seat quote for each of `seats` free seat agents, paid for with one
   * payment of exactly their total, and one engagement for the client to sign for all of them. At most as many seats as
   * the desk has free, and at most BUNDLE_MAX.
   */
  async function quoteBundle(input: unknown, caller: string) {
    const { request, seats } = bundleAsked(input);
    admitQuote(request.client, caller);
    refuseQuote(request, caller, { admitted: true });
    // The key is checked once for the bundle, and each seat seals its own copy. The free agents are read after it.
    const own = await clientModel(request, caller, false);
    const { free } = bundleAsked(input);
    const quotes: Quote[] = [];
    try {
      const at = now();
      for (const row of free.slice(0, seats)) quotes.push(quoteChecked(parseQuote({ ...request, agent: row.agent_id }), caller, { at }, own));
    } catch (error) {
      // A seat that cannot be quoted leaves none of the bundle's quotes open behind it.
      for (const q of quotes) store.quotes.drop(q.terms.quoteId);
      throw error;
    }
    const id = randomUUID();
    const { terms, document, termsHash } = teamDocument(quotes, id);
    const message: EngagementMessage = { ...quotes[0]!.message, termsHash, nonce: freshNonce(), deadline: BigInt(terms.validUntil) };
    const bundle = bundles.add({ id, client: request.client.toLowerCase(), quotes: JSON.stringify(terms.seats.map((s) => s.quoteId)), total: terms.total, expires_at: terms.validUntil, terms: document, terms_hash: termsHash, message: messageToJson(message) });
    return { bundle, quotes, team: teamOf(bundle)! };
  }

  /** What the client signs once for a whole bundle, or null for one quoted before bundles had it. */
  function teamOf(bundle: BundleRow) {
    if (!bundle.terms || !bundle.message) return null;
    const message = messageFromJson(bundle.message);
    return { terms: JSON.parse(bundle.terms) as TeamTerms, termsHash: bundle.terms_hash as Hash, termsURI: termsURI({ terms_hash: bundle.terms_hash! }), message, typedData: engagementTypedData(config.chainId, pool.registry, message) };
  }

  const bundleOf = (bundleId: string) => {
    const bundle = bundles.get(bundleId);
    if (!bundle) throw new DeskError(404, "unknown_bundle", "No bundle has that id. Ask for one first.");
    return { bundle, quotes: bundles.quotesOf(bundle) };
  };

  /**
   * What /v1/bundles/{id}/pay checks before any payment is asked for: the client's one signature over the team's
   * engagement, or one for each seat over that seat's own, every seat payable as a seat paid alone is, and the bundle's
   * total exactly the sum of its quotes. Returns the tasks when the bundle was already paid, so a retry never pays twice.
   */
  async function bundlePayable(bundleId: string, consent: Consent): Promise<TaskRow[] | null> {
    const { bundle, quotes } = bundleOf(bundleId);
    const priors: (TaskRow | null)[] = [];
    if (typeof consent === "string") priors.push(...(await teamPayable(bundle, quotes, consent)));
    else {
      if (consent.length !== quotes.length) throw new DeskError(400, "bad_request", `Send one signature over the team's engagement in signature, or one for each seat's engagement in signatures, in the bundle's order: ${quotes.length}.`);
      for (const [n, quoteId] of quotes.entries()) priors.push(await payable(quoteId, consent[n]!));
    }
    if (priors.every((t) => t !== null)) return priors as TaskRow[];
    if (priors.some((t) => t !== null)) throw new DeskError(409, "quote_used", "A seat of this bundle was already paid for on its own. Nothing was charged. Ask for a new bundle.");
    const sum = quotes.reduce((total, id) => total + BigInt(store.quotes.get(id)!.price), 0n);
    if (sum !== BigInt(bundle.total)) throw new DeskError(409, "bundle_changed", `The bundle's total is ${bundle.total} USDG units and its seats come to ${sum}. Nothing was charged. Ask for a new bundle.`);
    return null;
  }

  /** The seats of a bundle signed for once: the signature is checked over the team's engagement, then each seat as if paid alone. */
  async function teamPayable(bundle: BundleRow, quotes: string[], signature: Hex): Promise<(TaskRow | null)[]> {
    const team = teamOf(bundle);
    if (!team) throw new DeskError(409, "no_team_terms", `This bundle was quoted without terms for one signature. Nothing was charged. Ask for a new bundle.`);
    if (!(await signedEngagement(reads, team.message.client, team.typedData, signature))) throw new DeskError(401, "bad_signature", "The signature is not the client's over this bundle's engagement. Sign team.typedData exactly as the bundle returned it, with the client wallet.");
    const rows = quotes.map((id) => store.quotes.get(id)!);
    const priors = rows.map((row) => store.tasks.forQuote(row.id) ?? null);
    if (priors.some((t) => t !== null)) return priors;
    for (const row of rows) stands(row, "pay");
    if (await pool.reader.nonceUsed(team.message.client, team.message.nonce)) throw new DeskError(409, "nonce_used", "That signature was already used on chain. Ask for a new bundle.");
    for (const row of rows) await ready(row);
    return priors;
  }

  /**
   * A bundle's one payment, verified and before it settles: every seat's quote and agent are taken in one transaction,
   * or none is and the payment never settles. Each seat is its own task, paying from its own part of the payment.
   */
  async function holdBundle(bundleId: string, consent: Consent, payload: unknown): Promise<TaskRow[]> {
    const prior = await bundlePayable(bundleId, consent);
    if (prior) throw new DeskError(409, "already_paying", `This bundle is already paid for. Nothing more was charged. Follow its seats at ${config.publicUrl}/v1/bundles/${bundleId}.`);
    const { bundle, quotes } = bundleOf(bundleId);
    const parsed = exactPayload.safeParse(payload);
    if (!parsed.success) throw new DeskError(400, "bad_payment", "The x402 payment is not an exact EIP-3009 USDG authorization.");
    if (BigInt(parsed.data.authorization.value) !== BigInt(bundle.total)) throw new DeskError(400, "bad_payment", `The payment is for ${parsed.data.authorization.value} USDG units, not the bundle's total of ${bundle.total}. Nothing was charged.`);
    invited(parsed.data.authorization.from);
    const block = await reads.getBlockNumber();
    const rows = quotes.map((id) => store.quotes.get(id)!);
    const ids = rows.map(() => randomUUID());
    const payment = paymentIdOf(parsed.data.authorization);
    store.tx(() => {
      if (!bundles.paid(bundleId, payment)) throw new DeskError(409, "already_paying", "This bundle is already being paid for. Nothing more was charged.");
      // A bundle is taken up once, as one hire: its seats would otherwise outrun the wallet's own limit before it pays.
      takeUp(rows[0]!.client);
      if (typeof consent === "string") bundles.sign(bundleId, consent);
      for (const [n, row] of rows.entries()) {
        if (!store.quotes.accept(row.id)) throw new DeskError(409, "quote_used", "A seat of this bundle was already taken. Nothing was charged. Ask for a new bundle.");
        usable(row.agent_id);
        if (!store.agents.swap(row.agent_id, "idle", "reserved")) throw new DeskError(409, "seat_taken", `Another client took seat ${row.agent_id} of this bundle first, so none was taken. Nothing was charged. Ask for a new bundle.`);
        store.tasks.add({ id: ids[n]!, product: "seat", quote_id: row.id, engagement_id: null, agent_id: row.agent_id, client: row.client, job_id: null, payment_key: bundlePartId(payment, n), signature: typeof consent === "string" ? consent : consent[n]!, parent: null, brief: null, state: "paying" });
      }
      try {
        till.holdBundle({ items: rows.map((row, n) => ({ taskId: ids[n]!, quoteId: row.id, amount: BigInt(row.price) })), payload: parsed.data, block });
      } catch (error) {
        if (/UNIQUE/.test((error as Error).message)) throw new DeskError(409, "payment_used", "That payment authorization was already used. Nothing more was charged. Pay again from your wallet.");
        throw error;
      }
    });
    return ids.map((id) => store.tasks.get(id)!);
  }

  /** The tasks of a bundle's seats, in its order; null for a seat not taken. */
  const bundleTasks = (bundleId: string) => bundleOf(bundleId).quotes.map((id) => store.tasks.forQuote(id) ?? null);

  /**
   * A bundle's payment arrived: every seat is taken, or none is. A seat whose task has left paying, or whose agent is
   * no longer held for it, takes every seat down with it, and each seat's part of the payment goes back to the wallet
   * that paid through the till's refund, so the whole payment comes back. Each seat then says so, with its own part, as a
   * seat paid alone does. Runs inside the transaction that marked the parts settled.
   */
  function takeBundle(parts: PaymentRow[]) {
    const tasks = parts.map((p) => store.tasks.get(p.task_id)!);
    const blocked = tasks
      .map((t) => (t.state !== "paying" ? `seat ${t.agent_id} is no longer waiting for its payment` : store.agents.get(t.agent_id)?.status !== "reserved" ? `seat ${t.agent_id}'s agent is no longer held for it` : null))
      .find((why) => why !== null);
    if (!blocked) {
      for (const t of tasks) store.tasks.move(t.id, "paying", "opening");
      return true;
    }
    // A bundle called off before its money arrived is answered as a seat paid alone is (`returnLate`).
    const late = tasks.every((t) => t.state !== "paying");
    const reason = late ? "The payment settled after its request had ended." : `One seat of this bundle could not be taken when its payment arrived (${blocked}), so none was.`;
    for (const t of tasks) {
      if (store.tasks.move(t.id, "paying", "failed", { error: reason })) releaseSeat(t);
      const decided = till.decide(t.id, "refund", reason);
      if (decided) store.tasks.update(t.id, { error: `${reason}${refundLine(decided)}` });
    }
    log.warn("desk: a bundle was refused at settlement", { bundle: parts[0]?.bundle, why: blocked });
    return false;
  }

  /** A first payment for a seat that did not go through frees the agent again. A renewal's leaves the holding as it is. */
  function releaseSeat(task: TaskRow) {
    if (task.product !== "seat" || task.parent || store.seats.live(task.agent_id)) return;
    const others = store.tasks.forAgent(task.agent_id).some((t) => t.id !== task.id && t.product === "seat" && t.parent === null && (t.state === "paying" || t.state === "opening"));
    if (!others) store.agents.swap(task.agent_id, "reserved", "idle");
  }

  function unpaid(task: TaskRow) {
    if (!store.tasks.move(task.id, "paying", "failed", { error: "The payment did not go through, and nothing was charged. Ask for a new quote." })) return;
    releaseRun(store, task.id);
    releaseSeat(task);
  }

  const topupOf = (payment: PaymentRow) => (payment.task_id.startsWith("topup:") ? payment.task_id.slice(6) : null);

  /** The payment settled into the till: the task moves on to opening its engagement, or a top-up raises the caps. */
  function settled(payload: unknown, result: { payer?: string; transaction: string }) {
    const key = paymentKeyOf(payload);
    const payment = till.get(key);
    if (!payment) {
      const parts = till.bundle(key);
      if (!parts.length) return;
      const taken = store.tx(() => {
        const held = parts.filter((p) => till.settled(p.id, { payer: result.payer, tx: result.transaction }));
        return held.length ? takeBundle(held.map((p) => till.get(p.id)!)) : null;
      });
      if (taken) for (const p of parts) kick(p.task_id);
      else if (taken === false) for (const p of parts) void till.drive(p.id).catch((error: Error) => log.warn("till: refund not done yet", { payment: p.id, error }));
      return;
    }
    const topup = topupOf(payment);
    const raised = store.tx(() => {
      if (!till.settled(payment.id, { payer: result.payer, tx: result.transaction })) return false;
      if (topup) return usage.paid(topup);
      store.tasks.move(payment.task_id, "paying", "opening");
      return false;
    });
    if (raised) needsFunds();
    if (!topup) kick(payment.task_id);
  }

  /** The payments one authorization made: one, or a part for each seat of a bundle. */
  const paymentsOf = (key: string) => {
    const payment = till.get(key);
    return payment ? [payment] : till.bundle(key);
  };

  /**
   * Calls off the work of an authorization that has paid for nothing yet: its agents are free again at once. The payment
   * stays pending: the signed authorization can still be submitted until it lapses, so only the chain says whether money
   * arrived, and money that does goes back (`returnLate`, `takeBundle`).
   */
  function callOff(key: string) {
    const pending = paymentsOf(key).filter((p) => p.state === "pending");
    store.tx(() => {
      for (const payment of pending) {
        const topup = topupOf(payment);
        if (topup) usage.voided(topup);
        else unpaid(store.tasks.get(payment.task_id)!);
      }
    });
    return pending.length;
  }

  /**
   * Settlement failed. While x402 still waits for its transaction's receipt (`settlement_pending`) the money may be on
   * its way, so the hire waits for the chain. After any other failure the chain is asked once: a payment that did arrive
   * goes on, and its transaction is returned, so the client is told it paid; otherwise the work is called off now, so a
   * payment that cannot settle holds no agent.
   */
  async function settleFailed(payload: unknown, reason: string): Promise<Hash | null> {
    const key = paymentKeyOf(payload);
    const payments = paymentsOf(key);
    if (!payments.length) return null;
    const why = scrub(reason).slice(0, 200);
    store.tx(() => {
      for (const payment of payments) store.tasks.note(payment.task_id, `Settlement not confirmed: ${why}`);
    });
    if (pendingSettlement(reason)) {
      log.warn("desk: settlement not confirmed; the chain decides", { payment: key, reason: why });
      return null;
    }
    const transaction = await till.arrived(payments[0]!.id).catch((error: Error) => (log.warn("till: payment not checked against the chain yet", { payment: key, error }), null));
    if (transaction) {
      settled(payload, { transaction });
      return transaction;
    }
    log.warn("desk: a payment did not settle, so its work is called off", { payment: key, reason: why });
    callOff(key);
    return null;
  }

  /** The request ended before settlement was attempted, so its work is called off now. */
  function canceled(payload: unknown, reason: string) {
    const key = paymentKeyOf(payload);
    if (callOff(key)) log.warn("desk: the payment's request ended before settlement", { payment: key, reason });
  }

  /** A payment that reached the till after its work was called off goes back to the wallet that paid. */
  function returnLate(payment: PaymentRow) {
    const reason = "The payment settled after its request had ended.";
    const decided = till.decide(payment.task_id, "refund", reason);
    if (decided && !topupOf(payment)) store.tasks.update(payment.task_id, { error: `${reason}${refundLine(decided)}` });
  }

  /** A seat's holder pays a top-up over x402: verified here, before it settles. */
  async function holdTopup(topupId: string, payload: unknown) {
    const parsed = exactPayload.safeParse(payload);
    if (!parsed.success) throw new DeskError(400, "bad_payment", "The x402 payment is not an exact EIP-3009 USDG authorization.");
    return usage.hold(topupId, parsed.data, await reads.getBlockNumber());
  }

  async function findEngagement(message: EngagementMessage, termsHash: string): Promise<bigint | null> {
    const ids = (await reads.readContract({ address: pool.registry, abi: engagementRegistryAbi, functionName: "getClientEngagements", args: [message.client] } as never)) as readonly bigint[];
    for (const id of [...ids].reverse()) {
      const e = await pool.reader.engagement(id);
      if (e.agentId === message.agentId && e.termsHash.toLowerCase() === termsHash.toLowerCase()) return id;
    }
    return null;
  }

  /** Opens an engagement once. A crash after it landed is found by the signature's nonce, never sent again. */
  async function openOnce(task: TaskRow, { message, termsHash, signature }: { message: EngagementMessage; termsHash: string; signature: Hex }): Promise<bigint> {
    if (await pool.reader.nonceUsed(message.client, message.nonce)) {
      const id = await findEngagement(message, termsHash);
      if (id === null) throw new Permanent("The quote's signature was used for another engagement.");
      return id;
    }
    const at = (await reads.getBlock({ blockTag: "latest" })).timestamp;
    if (at >= message.deadline) throw new Permanent("The quote's signature expired before its engagement could be recorded.");
    try {
      return (await sends("engagement", task, () => pool.deskWrites.openEngagement(message, termsURI({ terms_hash: termsHash }), signature))).id;
    } catch (error) {
      // An earlier try that timed out may have landed in the meantime; the nonce says so.
      if (!(await pool.reader.nonceUsed(message.client, message.nonce))) throw error;
      const id = await findEngagement(message, termsHash);
      if (id === null) throw error;
      return id;
    }
  }

  async function ensureEngagement(task: TaskRow) {
    if (task.engagement_id) return;
    const quote = store.quotes.get(task.quote_id)!;
    const id = await openOnce(task, { message: messageFromJson(quote.message), termsHash: quote.terms_hash, signature: task.signature as Hex });
    store.tasks.update(task.id, { engagement_id: id.toString() });
  }

  /** The job the agent opened for this task, found from the job tokens minted to the agent when a crash lost its id. */
  async function findJob(agent: Agent, milestone: string, fromBlock: bigint): Promise<{ id: string; tx: Hash } | null> {
    // A fresh head: viem's getBlockNumber may answer from a cache older than the job's block, and a job not found is
    // opened again.
    const head = (await reads.getBlock({ blockTag: "latest" })).number;
    for (let from = fromBlock; from <= head; from += LOG_SPAN) {
      const to = from + LOG_SPAN - 1n < head ? from + LOG_SPAN - 1n : head;
      const logs = await reads.getLogs({ address: DEEDS, event: minted, args: { from: zeroAddress, to: agent.account.address }, fromBlock: from, toBlock: to });
      for (const entry of logs) {
        const token = entry.args.tokenId!;
        if (token % 2n !== 0n) continue;
        const deed = await reads.readContract({ address: DEEDS, abi: deedAbi, functionName: "getDeed", args: [token / 2n] });
        if (deed.terms.milestone === milestone) return { id: (token / 2n).toString(), tx: entry.transactionHash! };
      }
    }
    return null;
  }

  async function ensureJob(task: TaskRow) {
    if (task.job_id) return;
    const quote = store.quotes.get(task.quote_id)!;
    const terms = termsOfRow(quote);
    const agent = pool.get(task.agent_id)!;
    const book = books(agent.id);
    const { title, brief } = onChainJob(terms, task.engagement_id!, termsURI(quote));
    const bond = BigInt(terms.review!.workerBond);
    if (task.intent_block !== null) {
      const found = await findJob(agent, jobMilestone(brief, BigInt(terms.price.amount), bond), BigInt(task.intent_block));
      if (found) {
        if (task.bond_seq !== null) book.settle(task.bond_seq, found.tx);
        store.tasks.move(task.id, "opening", "awaiting_funds", { job_id: found.id, bond_seq: null, intent_block: null });
        return;
      }
      const [mined, pending] = await Promise.all([reads.getTransactionCount({ address: agent.account.address, blockTag: "latest" }), reads.getTransactionCount({ address: agent.account.address, blockTag: "pending" })]);
      if (pending > mined) throw new Error("An earlier transaction from the agent is still pending.");
      if (task.bond_seq !== null) book.fail(task.bond_seq, "The job did not open; it is opened again.");
      store.tasks.update(task.id, { bond_seq: null, intent_block: null });
    }
    const fundBy = terms.review!.fundBy;
    if (fundBy !== undefined && now() >= fundBy - FUND_MARGIN) throw new Permanent("The job could not be opened in time for you to fund it. Nothing was funded.");
    // The job opens on the terms the client signed. Under today's terms nothing is locked, and the agent posts its bond
    // once the client has funded (src/worker.ts), so it has to be able to then; terms signed before lock the bond now.
    const later = terms.review!.bondAfterFunding === true;
    const gas = jobGas(BigInt(terms.price.amount), bond, onChainJob(terms, task.engagement_id ?? longestId, termsURI(quote)));
    if (later && bondPool) {
      // The agent gets the gas to open the job and to give it up, so a job it opened can always be closed; the rest
      // comes with the bond, once the client has funded.
      const wei = (gas - JOB_GAS + CONCEDE_GAS) * (await gasFee(reads));
      if (!(await bondPool.fuel(agent, wei, `open the job of task ${task.id}`))) throw new Unfunded("The agent cannot open the job yet: the bond pool has not sent its gas.");
    } else {
      const why = short(task.agent_id, await balances(agent.account.address, bond), [{ bond, gas }]);
      if (why) throw new Unfunded(`The agent cannot open the job yet: ${why}.`);
    }
    const block = await reads.getBlockNumber();
    let seq: number | null = null;
    if (!later && bond > 0n) {
      try {
        seq = book.authorize(policy, agent.account.address, bondAuth(task.agent_id, bond, task)).seq;
      } catch (error) {
        log.error("desk: the bond is refused by the agent's policy", { task: task.id, error });
        throw new Permanent("The agent cannot post the bond for this job.");
      }
    }
    store.tasks.update(task.id, { intent_block: Number(block), bond_seq: seq });
    let opened;
    try {
      opened = await sends("job", task, () => agent.shipped.jobs.open({
        title,
        brief,
        client: task.client,
        amount: BigInt(terms.price.amount),
        deadline: terms.deadline!,
        reviewer: terms.review!.reviewer,
        reviewWindow: terms.review!.window,
        reviewerFee: BigInt(terms.review!.reviewerFee),
        workerBond: bond,
        bondAfterFunding: later,
        silenceReturnsBond: Boolean(terms.review!.silenceSplitBps),
      }));
    } catch (error) {
      // Refused before anything was sent, or failed on chain: the next try starts clean.
      if (error instanceof CallsError && !["receipt_unknown", "unknown", "rpc_unavailable"].includes(error.code)) {
        if (seq !== null) book.fail(seq, error.message.slice(0, 200));
        store.tasks.update(task.id, { bond_seq: null, intent_block: null });
        // A revert with no name may be an RPC that answered the call with an error, as a node does for state it no
        // longer keeps, or a refusal the SDK could not name: advance tries it again UNNAMED_TRIES times.
        if (!["insufficient_funds", "insufficient_usdg", "reverted"].includes(error.code)) throw new Permanent(`Shipped would not open the job: ${error.message}`);
      }
      throw error;
    }
    if (seq !== null) book.settle(seq, opened.tx.hash as Hash);
    store.tasks.move(task.id, "opening", "awaiting_funds", { job_id: opened.id, bond_seq: null, intent_block: null });
  }

  /**
   * A paid run or seat month starts once its engagement is on chain. A seat month joins its holding (src/lifecycle.ts),
   * and its payment stays in the till to move to revenue as the month is used.
   */
  async function activate(task: TaskRow) {
    if (task.product !== "seat") {
      store.tasks.move(task.id, "opening", "working");
      return;
    }
    if (begin(task, await pool.reader.engagement(BigInt(task.engagement_id!)))) needsFunds();
  }

  /** Starts a seat month under its engagement. False when the task is no longer opening. */
  const begin = (task: TaskRow, engagement: Engagement) =>
    store.tx(() => {
      if (!store.tasks.move(task.id, "opening", "working")) return false;
      const refused = holdings.opened(store.tasks.get(task.id)!, engagement);
      if (refused) throw new Permanent(refused);
      return true;
    });

  /** The teams a try is being made for now: however many of their seats ask, one try is for all of them. */
  const openingTeams = new Map<string, Promise<void>>();
  const seatsOpening = (bundle: BundleRow) => bundles.quotesOf(bundle).map((id) => store.tasks.forQuote(id)).filter((t) => t?.state === "opening") as TaskRow[];

  function openTeam(bundle: BundleRow): Promise<void> {
    const under = openingTeams.get(bundle.id);
    if (under) return under;
    const run = tryTeam(bundle).finally(() => openingTeams.delete(bundle.id));
    openingTeams.set(bundle.id, run);
    return run;
  }

  /** One try at opening a team hired with one signature: its one engagement, then every seat under it. */
  async function tryTeam(bundle: BundleRow) {
    const [first] = seatsOpening(bundle);
    if (!first) return;
    let engagement: Engagement;
    try {
      let id = bundle.engagement_id;
      if (id === null) {
        id = (await openOnce(first, { message: teamOf(bundle)!.message, termsHash: bundle.terms_hash!, signature: bundle.signature as Hex })).toString();
        const opened = id;
        store.tx(() => bundles.opened(bundle.id, opened));
      }
      engagement = await pool.reader.engagement(BigInt(id));
    } catch (error) {
      return tryFailed(seatsOpening(bundle), error);
    }
    let started = 0;
    for (const seat of seatsOpening(bundle)) {
      try {
        if (begin(seat, engagement)) started++;
      } catch (error) {
        await tryFailed([store.tasks.get(seat.id)!], error);
      }
    }
    if (started) needsFunds();
  }

  /** Engagements being ended now, so a pass does not send again for one that still waits for its receipt. */
  const ending = new Set<string>();

  async function endEngagement(task: TaskRow) {
    if (!task.engagement_id || task.engagement_ended_at || ending.has(task.engagement_id)) return;
    if (store.tasks.engagementShared(task)) {
      store.tasks.update(task.id, { engagement_ended_at: now() });
      return;
    }
    ending.add(task.engagement_id);
    try {
      const engagement = await pool.reader.engagement(BigInt(task.engagement_id));
      const at = (await reads.getBlock({ blockTag: "latest" })).timestamp;
      if (engagement.end === 0n || engagement.end > at) {
        await sends("engagement", task, () => pool.deskWrites.endEngagement(BigInt(task.engagement_id!))).catch((error: unknown) => {
          if (revertOf(error)?.data?.errorName !== "AlreadyEnded") throw error;
        });
      }
      store.tasks.update(task.id, { engagement_ended_at: now() });
    } catch (error) {
      log.warn("desk: engagement not ended yet", { task: task.id, error });
    } finally {
      ending.delete(task.engagement_id);
    }
  }

  const refundLine = (p: PaymentRow | null) => (p ? ` Your payment of ${usdg(p.amount)} goes back to ${p.payer ?? "the wallet that paid"}.` : "");

  /**
   * A task that cannot be opened fails: a paid one is refunded from the till, and a job's engagement is ended. Its error
   * says what happened, then where the payment goes, then to ask for a new quote.
   */
  async function failOpening(task: TaskRow, reason: string) {
    const next = " Ask for a new quote.";
    const refund = store.tx(() => {
      if (!store.tasks.move(task.id, "opening", "failed", { error: `${reason}${next}` })) return undefined;
      const decided = task.product === "job" ? null : till.decide(task.id, "refund", reason);
      if (decided) store.tasks.update(task.id, { error: `${reason}${refundLine(decided)}${next}` });
      return decided;
    });
    if (refund === undefined) return;
    releaseSeat(task);
    log.warn("desk: task failed while opening", { task: task.id, reason });
    if (refund) drive(refund.id);
    await endEngagement(store.tasks.get(task.id)!);
  }

  /**
   * Fails a run held past OPENING_HOLD, and says whether it did. An earlier try may have landed its engagement with no
   * id recorded: the nonce says so, and the id is recorded first so that failing ends it on chain. While the desk still
   * has a transaction pending, or the chain cannot be read, it does not fail the run, which takes its tries as usual.
   */
  async function holdUp(task: TaskRow): Promise<boolean> {
    if (!task.engagement_id) {
      const quote = store.quotes.get(task.quote_id)!;
      const message = messageFromJson(quote.message);
      try {
        const [mined, pending] = await Promise.all([reads.getTransactionCount({ address: provider, blockTag: "latest" }), reads.getTransactionCount({ address: provider, blockTag: "pending" })]);
        if (pending > mined) return false;
        const id = (await pool.reader.nonceUsed(message.client, message.nonce)) ? await findEngagement(message, quote.terms_hash) : null;
        if (id !== null) store.tasks.update(task.id, { engagement_id: id.toString() });
      } catch (error) {
        log.warn("desk: a held run's engagement could not be read; it takes its tries as usual", { task: task.id, error });
        return false;
      }
    }
    await failOpening(store.tasks.get(task.id)!, `The engagement could not be recorded on Robinhood Chain within ${OPENING_HOLD / 60} minutes of your payment.`);
    return true;
  }

  /** Why a try that failed is the last one, or null when the same step can still work later. */
  function lastTry(task: TaskRow, attempts: number, error: unknown): string | null {
    if (error instanceof Permanent) return error.message;
    const revert = revertOf(error);
    if (revert) return `Robinhood Chain refused to record this: ${revert.data?.errorName ?? "the contract reverted"}.`;
    if (error instanceof CallsError && error.code === "reverted" && attempts >= UNNAMED_TRIES) return `The job could not be opened: the call failed ${UNNAMED_TRIES} times without a reason. Nothing was funded.`;
    if (attempts < MAX_ATTEMPTS) return null;
    if (error instanceof Unfunded) return "The agent did not hold enough to open the job in time. Nothing was funded.";
    if (task.product === "job" && task.engagement_id) return "The job could not be opened on Shipped's registry after several tries: Robinhood Chain did not answer as expected. Nothing was funded.";
    return "The engagement could not be recorded on Robinhood Chain after several tries.";
  }

  /** A try failed for these tasks, one task or the seats of one team: they wait and try again together, or all fail. */
  async function tryFailed(tasks: TaskRow[], error: unknown) {
    const [first] = tasks;
    if (!first) return;
    const attempts = Math.max(...tasks.map((t) => t.attempts)) + 1;
    log.warn("desk: opening step failed", { task: first.id, ...(tasks.length > 1 ? { seats: tasks.length } : {}), attempts, error });
    const reason = lastTry(first, attempts, error);
    if (reason === null) {
      const next_at = now() + backoff(attempts);
      store.tx(() => {
        for (const task of tasks) store.tasks.update(task.id, { attempts, next_at });
      });
      return;
    }
    for (const task of tasks) await failOpening(task, reason);
  }

  /**
   * Moves an opening task as far as it can go now, and with it every seat of a team hired with one signature. Transient
   * failures wait and try again; others fail the task.
   */
  async function advance(task: TaskRow): Promise<TaskRow> {
    const latest = () => store.tasks.get(task.id) ?? task;
    if (task.state !== "opening" || busy.has(task.id)) return latest();
    const team = bundles.signedWith(task.quote_id);
    if (team) {
      await openTeam(team);
      return latest();
    }
    busy.add(task.id);
    try {
      await ensureEngagement(task);
      const current = latest();
      if (current.product === "job") await ensureJob(current);
      else await activate(current);
    } catch (error) {
      await tryFailed([latest()], error);
    } finally {
      busy.delete(task.id);
    }
    return latest();
  }

  function kick(taskId: string) {
    const task = store.tasks.get(taskId);
    if (task?.state !== "opening") return;
    void background(advance(task).catch((error: Error) => log.error("desk: advance failed", { task: taskId, error })));
  }

  /** Resolves once nothing a payment started is still going: its settlement, the opening after it, their sends and receipts. */
  async function idle(): Promise<void> {
    while (going.size > 0) await Promise.all(going);
  }

  function drive(paymentId: string) {
    void background(till.drive(paymentId).catch((error: Error) => log.warn("till: movement will be retried", { payment: paymentId, error })));
  }

  /**
   * Records how a job ended, and finalises a delivered job its reviewer left past the window so the client is refunded.
   */
  async function outcomes() {
    for (const task of store.tasks.openOutcomes()) {
      const jobId = task.job_id!;
      const agent = pool.get(task.agent_id);
      if (!agent) continue;
      try {
        if (task.state === "delivered") {
          const terms = termsOf(task);
          if ((terms.deadline ?? 0) + (terms.review?.window ?? 0) > now()) continue;
          const job = await agent.shipped.jobs.get(jobId);
          if (job.state === "refundable") await sends("job", task, () => agent.shipped.jobs.refund(jobId));
          continue;
        }
        const deed = await reads.readContract({ address: DEEDS, abi: deedAbi, functionName: "getDeed", args: [BigInt(jobId)] });
        store.tasks.update(task.id, { outcome: outcomeOf(deed) });
      } catch (error) {
        log.warn("desk: job outcome not read", { task: task.id, error });
      }
    }
  }

  /** A retired agent's engagements end as its work does. */
  async function endRetired(agentId?: string) {
    const retired = store.agents.list().filter((a) => a.status === "retired" && (!agentId || a.agent_id === agentId));
    for (const agent of retired) {
      for (const task of store.tasks.forAgent(agent.agent_id)) {
        if (task.parent || LIVE.includes(task.state) || task.engagement_ended_at || !task.engagement_id) continue;
        await endEngagement(task);
      }
    }
  }

  /** Openings a pass started and that are still under way, by the line each is in. */
  const lines = new Map<string, Promise<unknown>>();

  /**
   * Starts every opening that is due, each in its own line, so one that waits for the chain holds up no other client's.
   * A team goes as one; the jobs of one agent go one after another, since they spend from the same wallet.
   */
  function openDue(): Promise<unknown>[] {
    const due = new Map<string, TaskRow[]>();
    for (const task of store.tasks.inState("opening")) {
      const team = bundles.signedWith(task.quote_id);
      const line = team ? `team:${team.id}` : task.product === "job" ? `agent:${task.agent_id}` : `task:${task.id}`;
      const ahead = due.get(line);
      if (!ahead) due.set(line, [task]);
      else if (!team) ahead.push(task);
    }
    const started: Promise<unknown>[] = [];
    for (const [line, tasks] of due) {
      if (lines.has(line)) continue;
      const run = (async () => {
        for (const { id } of tasks) await openNext(id).catch((error: Error) => log.error("desk: advance failed", { task: id, error }));
      })().finally(() => lines.delete(line));
      lines.set(line, run);
      started.push(background(run));
    }
    return started;
  }

  async function openNext(taskId: string) {
    const task = store.tasks.get(taskId)!;
    if (task.state !== "opening") return;
    if (task.product === "run" && !busy.has(task.id) && now() - task.created_at > OPENING_HOLD && fundedWaiting(task.agent_id) && (await holdUp(task))) return;
    if (task.next_at <= now()) await advance(task);
  }

  /** Waits for all of `work`, or `most` milliseconds; what takes longer goes on by itself. */
  async function atMost(most: number, work: Promise<unknown>[]) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(work), new Promise((resolve) => (timer = setTimeout(resolve, most)))]).finally(() => clearTimeout(timer));
  }

  let pruned = 0;

  /** One pass of the desk's loop. Also the boot reconcile: every step reads the chain before it writes to it. */
  async function tick() {
    store.quotes.expire();
    if (now() - pruned > 3_600) {
      const quotes = store.quotes.prune(DAY) + bundles.prune(DAY);
      const buckets = limits.prune();
      pruned = now();
      if (quotes + buckets > 0) log.info("desk: pruned", { quotes, buckets });
    }
    await till.reconcile({
      onHeld: (p) => {
        const topup = topupOf(p);
        const taken = topup ? usage.paid(topup) : store.tasks.move(p.task_id, "paying", "opening");
        if (!taken) returnLate(p);
        else if (topup) needsFunds();
      },
      onVoid: (p) => {
        if (topupOf(p)) usage.voided(topupOf(p)!);
        else unpaid(store.tasks.get(p.task_id)!);
      },
      onBundle: (parts, held) => {
        if (!held) for (const p of parts) unpaid(store.tasks.get(p.task_id)!);
        else takeBundle(parts);
      },
    });
    // A partial release leaves the rest held. Recover that refund, and a crash between a run ending
    // and its payment decision. The till itself retries every movement already decided.
    const held = store.db.prepare(`select t.id from till_payments p join tasks t on t.id = p.task_id
      where p.state = 'held' and p.want is null and t.product = 'run' and t.state in ('delivered', 'failed')`).all();
    for (const row of held) {
      const task = store.tasks.get(String(row.id))!;
      if (task.state === "failed") await failed(task, task.error ?? "The run failed.");
      else await hooks.delivered(task);
    }
    await atMost(OPENING_WAIT, [...openDue(), ...store.tasks.unended().map((task) => background(endEngagement(task)))]);
    await outcomes();
    await endRetired();
  }

  /** Operator: fails a task and undoes what it holds. A job is conceded, which pays the client back on chain. */
  async function fail(taskId: string, reason: string): Promise<TaskRow> {
    const task = store.tasks.get(taskId);
    if (!task) throw new DeskError(404, "not_found", "No task has that id.");
    if (task.state === "paying") throw new DeskError(409, "paying", "The payment is still settling. Wait for it to settle or lapse.");
    if (!LIVE.includes(task.state)) throw new DeskError(409, "finished", `The task is already ${task.state}.`);
    if (task.state === "opening") {
      await failOpening(task, reason);
      return store.tasks.get(taskId)!;
    }
    // The task fails only once the concede is sent; the worker tells the client the amount once its block is final.
    if (task.job_id) {
      const agent = pool.get(task.agent_id)!;
      await sends("job", task, () => agent.shipped.jobs.concede(task.job_id!, reason.slice(0, 200))).catch((error: Error) => {
        throw new DeskError(502, "concede_failed", `The job could not be conceded: ${scrub(error.message).slice(0, 200)}`);
      });
    }
    if (task.product === "seat" && !task.parent) {
      // The seat's months end now and the till refunds what was not used; the data stays through grace, then is wiped.
      await holdings.end(task.agent_id, { reason, grace: true });
      return store.tasks.get(taskId)!;
    }
    store.tasks.move(taskId, task.state, "failed", { error: reason, ...(task.job_id ? { notice: sent(hasDelivery(store.db, taskId)), attempts: 0, next_at: 0 } : {}) });
    await failed(store.tasks.get(taskId)!, reason);
    await endEngagement(store.tasks.get(taskId)!);
    return store.tasks.get(taskId)!;
  }

  /**
   * Operator: tries a stuck step again now: a decided payment movement, or the opening step. A failed task stays failed:
   * its payment is refunded and its engagement ended as it fails, so the client asks for a new quote.
   */
  async function retry(taskId: string): Promise<{ task: TaskRow; did: string }> {
    const task = store.tasks.get(taskId);
    if (!task) throw new DeskError(404, "not_found", "No task has that id.");
    const payment = till.forTask(taskId).at(-1) ?? null;
    if (payment?.state === "held" && payment.want) {
      drive(payment.id);
      return { task: store.tasks.get(taskId)!, did: `pushing the ${payment.want}` };
    }
    if (task.state === "opening") {
      const team = bundles.signedWith(task.quote_id);
      for (const { id } of team ? seatsOpening(team) : [task]) store.tasks.update(id, { attempts: 0, next_at: 0 });
      return { task: await advance(store.tasks.get(taskId)!), did: "ran the opening step" };
    }
    const final = task.state === "failed" ? " A failed task is final: the client asks for a new quote." : "";
    throw new DeskError(409, "nothing_to_retry", `Nothing to retry: the task is ${task.state}${task.failed_from ? ` (failed while ${task.failed_from})` : ""}.${final}`);
  }

  /** Operator: refunds a task's held payment to its payer. */
  function refund(taskId: string, reason: string): PaymentRow {
    const payment = till.forTask(taskId).at(-1);
    if (!payment) throw new DeskError(404, "no_payment", "That task has no x402 payment.");
    if (payment.state !== "held" && payment.state !== "pending") throw new DeskError(409, "not_held", `The payment is ${payment.state}; only money still in the till can be refunded.`);
    let decided: PaymentRow | null;
    try {
      decided = till.decide(taskId, "refund", reason);
    } catch (error) {
      throw new DeskError(409, "movement_under_way", (error as Error).message);
    }
    if (decided) drive(decided.id);
    return till.get(payment.id)!;
  }

  /**
   * Operator: the agent takes no new work. Its open quotes expire, a seat it holds ends now, and the engagements of
   * finished work end; work in flight finishes first, and its engagement ends after it.
   */
  async function retire(agentId: string, reason: string) {
    const row = store.agents.get(agentId);
    if (!row) throw new DeskError(404, "not_found", "No agent has that id.");
    store.tx(() => {
      store.agents.setStatus(agentId, "retired");
      store.quotes.expireFor(agentId);
    });
    const held = store.seats.live(agentId);
    if (held && held.state !== "releasing") await holdings.end(agentId, { reason, grace: true, retire: true });
    else if (held) store.seats.set(held.id, { retire: 1 });
    await endRetired(agentId);
    log.info("desk: agent retired", { agent: agentId, reason });
    const tasks = store.tasks.forAgent(agentId);
    return {
      agentId,
      inFlight: tasks.filter((t) => LIVE.includes(t.state)).map((t) => t.id),
      ended: tasks.filter((t) => t.engagement_ended_at).map((t) => t.engagement_id),
      waiting: tasks.filter((t) => !LIVE.includes(t.state) && t.engagement_id && !t.engagement_ended_at).map((t) => t.engagement_id),
    };
  }

  async function failed(task: TaskRow, reason: string) {
    if (task.parent || task.product === "job") return;
    if (task.product === "seat") releaseSeat(task);
    let decided: PaymentRow | null = null;
    try {
      decided = till.decide(task.id, "refund", reason);
    } catch (error) {
      log.error("till: refund not decided", { task: task.id, error });
    }
    if (!decided) return;
    store.tasks.update(task.id, { error: `${reason}${refundLine(decided)}` });
    drive(decided.id);
  }

  async function payRun(task: TaskRow) {
    const quote = store.quotes.get(task.quote_id)!;
    const terms = publicTermsOf(quote);
    const payment = till.forTask(task.id).at(-1);
    if (!payment) return null;
    if (!terms.meter && !payment.agent_wallet) return till.decide(task.id, "release", "The run was delivered.");
    const recipient = terms.meter?.payout === "agent" ? terms.agentWallet : undefined;
    let charge: bigint;
    let hired = false;
    try {
      const delivery = JSON.parse(task.deliverable ?? "null") as Deliverable | null;
      if (!delivery?.meter || !matchesRunBill(terms, delivery.meter)) throw new Error("Invalid bill.");
      if (recipient || payment.agent_wallet) {
        if (!task.report) throw new Error("Missing agent report.");
        const { report, checks, notChecked } = offlineChecks(task.report, task.envelope ?? envelopeOf(task.report), {
          task: { id: task.id, product: task.product, client: getAddress(task.client), agentId: task.agent_id, engagementId: task.engagement_id, jobId: task.job_id },
          termsHash: quote.terms_hash,
        }, checkRun);
        if (!report || notChecked.length || checks.some((check) => !check.ok)) throw new Error("Invalid agent report.");
        if (!config.dev) {
          const proof = report.attestation;
          if (proof.type !== "tdx" || !proof.quote || !proof.attestation) throw new Error("Missing TDX evidence.");
          const decoded = decodeAttestation(hexToBytes(proof.attestation));
          const expected = Buffer.from(reportDataOf(proof.reportData, "deliverable"));
          if (!Buffer.from(decoded.quote).equals(hexToBytes(proof.quote)) || !expected.equals(decoded.reportData) ||
              !expected.equals(parseTdx(proof.quote).reportData)) throw new Error("Invalid TDX evidence.");
        }
        const held = payment.agent_wallet === recipient && payment.id === task.payment_key && payment.amount === terms.price.amount;
        const quoted = quote.terms_hash === keccak256(stringToBytes(quote.terms)) && delivery.termsHash === quote.terms_hash;
        const named = delivery.agentWallet === recipient && delivery.agentId === task.agent_id && delivery.taskId === task.id && delivery.product === "run";
        const matches = canonical(report.deliverable) === task.deliverable && report.deliverableHash === hashJson(delivery);
        if (!held || !quoted || !named || !matches) throw new Error("Invalid agent payout.");
      }
      const second = terms.meter?.specialist;
      if ((payment.specialist_id ?? undefined) !== second?.agentId || (payment.specialist_wallet ?? undefined) !== second?.wallet ||
          (second && (delivery.paymentId !== payment.id || payment.specialist_fee !== second.fee)) || !(await verifiesSpecialist(terms, delivery, config.chainId))) throw new Error("Invalid specialist payout.");
      if (second && delivery.meter.apiSpend !== "0") {
        const settled = books(task.agent_id).payments((entry) => entry.scope === `task:${task.id}` && entry.kind === "payment").filter((p) => p.status === "settled");
        for (const purchase of delivery.payments) {
          if (purchase.status !== "settled" || purchase.amount === "0") continue;
          const index = settled.findIndex((entry) => entry.agentId === task.agent_id && !entry.via && entry.skill && terms.skills.includes(entry.skill) &&
            entry.tx === purchase.tx && entry.chainId === purchase.chainId && entry.asset === purchase.asset && entry.amount === purchase.amount && entry.to === purchase.to);
          if (index < 0) throw new Error("Unverified API reimbursement.");
          settled.splice(index, 1);
        }
      }
      hired = !!delivery.specialist;
      charge = BigInt(delivery.meter.charge);
    } catch {
      log.error("till: run bill does not match the quote", { task: task.id });
      return till.toward(task.id, 0n, true, "The desk could not verify the run's charge.");
    }
    return till.toward(task.id, charge, true, "The run was delivered. Unused funds go back to the payer.", recipient, hired ? terms.meter?.specialist : undefined);
  }

  /** The worker's side of the contract in hooks.ts. None of these throw into the worker. */
  const hooks: Required<TaskHooks> = {
    evidenceFor(task, report) {
      const terms = termsOf(task);
      if (twoStep(terms)) {
        const delivery = canonical(deliveryOf(report, terms.deadline ?? null, terms.stepOne ?? DELIVERY_V1));
        store.tasks.update(task.id, { delivery });
        // Each delivery's step one has an address of its own, so the evidence keeps serving its bytes after a revision
        // puts another in force at /delivery.
        return { uri: `${config.publicUrl}/v1/tasks/${task.id}/deliveries/1`, hash: keccak256(stringToBytes(delivery)) };
      }
      if (terms.visibility === "public") return { uri: `${config.publicUrl}/v1/tasks/${task.id}/report`, hash: keccak256(stringToBytes(report)) };
      const envelope = envelopeOf(report, !privateHire(termsOf(task)));
      store.tasks.update(task.id, { envelope });
      return { uri: `${config.publicUrl}/v1/tasks/${task.id}/envelope`, hash: keccak256(stringToBytes(envelope)) };
    },
    async delivered(task) {
      if (task.product !== "run" || task.parent) return;
      try {
        const decided = await payRun(task);
        if (decided) drive(decided.id);
      } catch (error) {
        log.error("till: release not decided", { task: task.id, error });
      }
    },
    failed: (task, reason) => failed(task, reason),
  };

  /** Gas units the largest job the desk quotes can take of its agent. */
  const hireGas = () => jobGas(config.prices.jobMax, jobBond(config.prices.jobMax, config));
  /** The terms of a team hired with one signature, byte for byte as its engagement hashes them. */
  const teamTerms = (hash: string) => bundles.byTermsHash(hash)?.terms ?? null;

  return { registry: pool.registry, agentReady, hireGas, refreshJobFunds, capacity, quote, quoteBundle, teamTerms, bundleAsked, bundleOf, bundlePayable, holdBundle, bundleTasks, acceptJob, payable, holdPaid, holdTopup, settled, settleFailed, canceled, advance, tick, idle, fail, retry, refund, retire, hooks, termsOf, seatOf };
}

export type Desk = ReturnType<typeof createDesk>;
