import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { erc20Abi, formatUnits, getAddress, isAddress, type Address, type LocalAccount } from "viem";
import { cardScrubber } from "./card-scrub.ts";
import { on, type Chains } from "./chain.ts";
import { BASE, chainRegistry, domainOf, USDC_BASE, type Registry } from "./chains.ts";
import { DAY, type Authorized, type Ledger } from "./ledger.ts";
import type { Mark } from "./marks.ts";
import type { Net } from "./net.ts";
import { chainOfOffer, PaymentError, payFetch, shapeProblem, type Offer } from "./payments.ts";
import { checkCard, DOLLAR_DECIMALS, parseDollars, PolicyError, usd, type CardLimits, type Policy } from "./policy.ts";
import { writeAtomic, type Sealer } from "./seal.ts";

export type Verdict = "accepted" | "not_accepted" | "unknown";

/**
 * A card's number, expiry, code and billing address: never shown to the model, never written anywhere but its sealed
 * file.
 */
export interface CardSecret {
  number: string;
  expMonth: string;
  expYear: string;
  cvv: string;
  billing: Record<string, string> | null;
}

/** A seller's login for its free follow-up calls, held for the card wallet's account there. */
export interface Session {
  token: string;
  refresh: string | null;
  expiresAt: number;
}

/** A card as the seller reports it. Amounts are dollars at 18 decimals. */
export interface Issued {
  sellerCardId: string | null;
  status: "pending" | "ready" | "failed";
  secret: CardSecret | null;
  balance: bigint | null;
  balanceAt: number | null;
  session: Session | null;
}

/**
 * A seller of prepaid cards over x402. Free calls only, except `order`, which the card buyer pays through the runtime's
 * x402 client, inside the card limits and the ledger.
 */
export interface CardSeller {
  id: string;
  name: string;
  /** The seller's API origin; the card wallet pays nothing reached elsewhere. */
  origin: string;
  /** The tokens it takes, by chain; the card wallet pays nothing else. */
  pays: readonly { chainId: number; asset: Address; decimals: number }[];
  /** The address its 402 names as payee, when it is pinned; an offer to anyone else is refused. */
  payTo: Address | null;
  /** The face values it sells, dollars at 18 decimals. The buyer takes whole cents only, from every seller. */
  range: { min: bigint; max: bigint };
  /** The most it may ask, in the paying token's units, for a card of `face`. */
  price(face: bigint, decimals: number): bigint;
  /** Where the card works, for the model: one sentence. */
  where: string;
  /** What becomes of money left on a card. */
  leftover: string;
  /** How long a card works after it is issued, in seconds. */
  validFor: number | null;
  accepts(merchant: string, net: Net, session: () => Promise<Session | null>): Promise<Verdict>;
  order(face: bigint): { url: URL; init: RequestInit };
  /** Reads the seller's answer to the paid order. */
  receive(res: Response, now: number): Promise<Issued>;
  /** The card's state now: a pending card's details, or its balance. */
  refresh(sellerCardId: string, net: Net, session: () => Promise<Session | null>, now: number): Promise<Issued>;
  /** A new session from the refresh token, without paying, or null. */
  renew(session: Session, net: Net, now: number): Promise<Session | null>;
}

const dollarsToUnits = (amount: bigint, decimals: number) => amount / 10n ** BigInt(DOLLAR_DECIMALS - decimals);
const twoDecimals = (face: bigint) => {
  const cents = face / 10n ** 16n;
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
};

const record = (value: unknown): Record<string, unknown> | null => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null);
const text = (value: unknown) => (typeof value === "string" ? value : typeof value === "number" ? String(value) : null);

/** A seller's dollar figure ("50", 49.99) in dollars at 18 decimals, or null. */
function dollarsOf(value: unknown): bigint | null {
  const raw = text(value);
  if (raw === null || !/^\d+(\.\d+)?$/.test(raw)) return null;
  const [whole, fraction = ""] = raw.split(".");
  return parseDollars(`${whole}${fraction ? `.${fraction.slice(0, 18)}` : ""}`, "balance");
}

function secretOf(details: Record<string, unknown> | null): CardSecret | null {
  if (!details) return null;
  const number = text(details.card_number)?.replace(/[\s-]/g, "") ?? "";
  const month = text(details.exp_month) ?? "";
  const year = text(details.exp_year) ?? "";
  const cvv = text(details.cvv) ?? "";
  if (!/^\d{12,19}$/.test(number) || !/^(0?[1-9]|1[0-2])$/.test(month) || !/^(\d{2}|\d{4})$/.test(year) || !/^\d{3,4}$/.test(cvv)) return null;
  const address = record(details.billing_address);
  const billing = address ? Object.fromEntries(Object.entries(address).filter(([, v]) => typeof v === "string").map(([k, v]) => [k, v as string])) : null;
  return { number, expMonth: month.padStart(2, "0"), expYear: year.length === 2 ? `20${year}` : year, cvv, billing };
}

/** Laso's `CardOrder | CardData`, on its own or under `card`. */
function issuedOf(body: unknown, now: number): Issued {
  const root = record(body);
  const card = record(root?.card) ?? root;
  const id = text(card?.card_id);
  const details = record(card?.card_details);
  const secret = card?.status === "ready" ? secretOf(details) : null;
  const balance = dollarsOf(details?.available_balance);
  const status = secret ? "ready" : id && (card?.status === "pending" || card?.status === "ready") ? "pending" : "failed";
  return { sellerCardId: id, status, secret, balance, balanceAt: balance === null ? null : now, session: sessionOf(root?.auth, now) };
}

function sessionOf(raw: unknown, now: number): Session | null {
  const auth = record(raw);
  const token = text(auth?.id_token);
  if (!token) return null;
  const seconds = Number(text(auth?.expires_in) ?? "3600");
  return { token, refresh: text(auth?.refresh_token), expiresAt: now + (Number.isFinite(seconds) && seconds > 60 ? seconds - 60 : 0) };
}

/** Pinned from Laso's live 402s on 2026-11-29: the same Base address on every route probed. */
export const LASO_PAY_TO: Address = "0x3291e96b3bff7ed56e3ca8364273c5b4654b2b37";

/**
 * Laso Finance's USA prepaid card: `GET /get-card?amount=` paid over x402 in USDC on Base, for its face value and no
 * fee, $5 to $1,000 in cents. The order goes out without `wait`, so the paid call returns at once with a pending card,
 * which is then polled at `GET /get-card-data`: holding the paid call open for Laso's 40 s would outlast the outbound
 * guard's timeout and lose the card id with the money spent.
 */
export function laso({ origin = "https://laso.finance", payTo = LASO_PAY_TO }: { origin?: string; payTo?: Address | null } = {}): CardSeller {
  const base = new URL(origin);
  const url = (path: string, query: Record<string, string> = {}) => {
    const u = new URL(path, base);
    for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
    return u;
  };
  const bearer = (session: Session) => ({ authorization: `Bearer ${session.token}`, accept: "application/json" });
  const json = async (res: Response) => (await res.json().catch(() => null)) as unknown;

  async function authed(net: Net, session: () => Promise<Session | null>, make: (s: Session) => [URL, RequestInit]): Promise<Response | null> {
    const s = await session();
    if (!s) return null;
    const [target, init] = make(s);
    return net.fetch(target, { ...init, redirect: "manual" });
  }

  return {
    id: "laso",
    name: "Laso Finance",
    origin: base.origin,
    pays: [{ chainId: BASE, asset: USDC_BASE, decimals: 6 }],
    payTo: payTo ? getAddress(payTo) : null,
    range: { min: parseDollars("5", "min"), max: parseDollars("1000", "max") },
    price: (face, decimals) => dollarsToUnits(face, decimals),
    where: "A Laso USA prepaid card works at merchants in the United States only; some merchants refuse prepaid cards.",
    leftover: "Laso cards cannot be refunded or reloaded; money left on one is forfeited when it expires, six months after issue.",
    validFor: 183 * DAY,
    async accepts(merchant, net, session) {
      const res = await authed(net, session, (s) => [url("/search-merchants", { q: merchant, card_type: "Non-Reloadable U.S." }), { headers: bearer(s) }]);
      if (!res?.ok) return "unknown";
      const merchants = (record(await json(res))?.merchants as unknown[] | undefined) ?? [];
      const rows = merchants.map(record).filter((m): m is Record<string, unknown> => m !== null);
      const wanted = merchant.trim().toLowerCase();
      const match = rows.find((m) => text(m.name)?.trim().toLowerCase() === wanted) ?? rows[0];
      return match?.status === "accepted" || match?.status === "not_accepted" ? match.status : "unknown";
    },
    order: (face) => ({ url: url("/get-card", { amount: twoDecimals(face), format: "json" }), init: { method: "GET", headers: { accept: "application/json" } } }),
    async receive(res, now) {
      if (!res.ok) return { sellerCardId: null, status: "failed", secret: null, balance: null, balanceAt: null, session: null };
      return issuedOf(await json(res), now);
    },
    async refresh(id, net, session, now) {
      // Queues a fresh read from the issuer; the balance it brings shows on a later read, so a failure here is no loss.
      await authed(net, session, (s) => [url("/refresh-card-data"), { method: "POST", headers: { ...bearer(s), "content-type": "application/json" }, body: JSON.stringify({ card_id: id }) }]).catch(() => null);
      const res = await authed(net, session, (s) => [url("/get-card-data", { card_id: id }), { headers: bearer(s) }]);
      if (!res) throw new PaymentError("card_unreadable", "There is no Laso session to read the card with; it opens again with the next card bought.");
      if (!res.ok) throw new PaymentError("card_unreadable", `Laso answered ${res.status} when the card was read.`);
      const issued = issuedOf(await json(res), now);
      return { ...issued, sellerCardId: issued.sellerCardId ?? id };
    },
    async renew(session, net, now) {
      if (!session.refresh) return null;
      const res = await net.fetch(url("/auth"), { method: "POST", redirect: "manual", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ grant_type: "refresh_token", refresh_token: session.refresh }) });
      if (!res.ok) return null;
      const body = record(await json(res));
      return sessionOf(body?.auth ?? body, now);
    },
  };
}

/**
 * Env: `SA_CARD_SELLER` (`laso`; unset, no cards are sold), `SA_CARD_LASO_URL` (https://laso.finance),
 * `SA_CARD_LASO_PAY_TO` (Laso's pinned payee; `any` to take whatever its 402 names), and in dollars `SA_CARD_MAX` (25)
 * a card, `SA_CARD_PER_JOB` (50) and `SA_CARD_PER_DAY` (100) per agent, `SA_CARD_DESK_PER_DAY` (200) for every agent
 * together; `SA_CARD_WAIT_SECONDS` (45) how long a pending card is polled before it is left pending.
 */
export function cardSettings(env: NodeJS.ProcessEnv = process.env) {
  const seller = env.SA_CARD_SELLER ?? null;
  if (seller !== null && seller !== "laso") throw new Error("SA_CARD_SELLER supports laso only.");
  const dollars = (key: string, fallback: string) => parseDollars(env[key] ?? fallback, key);
  const limits: CardLimits = { perCard: dollars("SA_CARD_MAX", "25"), perJob: dollars("SA_CARD_PER_JOB", "50"), perDay: dollars("SA_CARD_PER_DAY", "100") };
  const deskPerDay = dollars("SA_CARD_DESK_PER_DAY", "200");
  const wait = Number(env.SA_CARD_WAIT_SECONDS ?? 45);
  if (!Number.isInteger(wait) || wait < 0 || wait > 600) throw new Error("SA_CARD_WAIT_SECONDS is a whole number from 0 to 600.");
  const origin = env.SA_CARD_LASO_URL ?? "https://laso.finance";
  if (!origin.startsWith("https://")) throw new Error("SA_CARD_LASO_URL is an https URL.");
  const pin = env.SA_CARD_LASO_PAY_TO ?? LASO_PAY_TO;
  if (pin !== "any" && !isAddress(pin, { strict: false })) throw new Error("SA_CARD_LASO_PAY_TO is an address, or any.");
  if (limits.perCard > limits.perJob || limits.perJob > limits.perDay || limits.perDay > deskPerDay) throw new Error("The card limits have to grow from a card to a job to an agent's day to the desk's day.");
  return { seller, origin, payTo: pin === "any" ? null : getAddress(pin), limits, deskPerDay, waitSeconds: wait, pollMs: 2_500 };
}

export type CardSettings = ReturnType<typeof cardSettings>;

/**
 * `buying` while the payment is made; `pending` paid and not ready; `ready` usable; `unpaid` nothing was paid;
 * `no_card` paid and the seller issued no card; `unknown` the payment's outcome could not be read.
 */
export type CardStatus = "buying" | "pending" | "ready" | "unpaid" | "no_card" | "unknown";

export interface CardRecord {
  id: string;
  seller: string;
  sellerCardId: string | null;
  agentId: string;
  client: Address;
  scope: string;
  /** The part of a hire worked by subagents it was bought for: no other part uses it or sees it. */
  part?: string;
  ledgerSeq: number | null;
  merchant: string;
  host: string;
  purpose: string;
  /** Dollars at 18 decimals, as strings. */
  face: string;
  balance: string | null;
  balanceAt: number | null;
  status: CardStatus;
  last4: string | null;
  expires: string | null;
  uses: number;
  createdAt: number;
  note: string | null;
}

interface Stored {
  record: CardRecord;
  secret: CardSecret | null;
}

/** One card as the model and reports see it: its id and last four digits, never its number, code or printed expiry. */
export function cardView(card: CardRecord, seller?: Pick<CardSeller, "leftover" | "validFor">) {
  const balance = card.balance === null ? null : BigInt(card.balance);
  return {
    cardId: card.id,
    merchant: card.merchant,
    host: card.host,
    status: card.status,
    last4: card.last4,
    ...(seller?.validFor ? { worksUntil: new Date((card.createdAt + seller.validFor) * 1000).toISOString().slice(0, 10) } : {}),
    faceValue: usd(BigInt(card.face)),
    balance: balance === null ? null : usd(balance),
    balanceAt: card.balanceAt === null ? null : new Date(card.balanceAt * 1000).toISOString(),
    unused: balance !== null && balance > 0n ? usd(balance) : null,
    uses: card.uses,
    ...(card.note ? { note: card.note } : {}),
    ...(seller && balance !== null && balance > 0n ? { leftover: seller.leftover } : {}),
  };
}

/** Who holds a card: one agent for one client, and within a hire worked by subagents, one part of it. */
export interface CardHolder {
  agentId: string;
  client: Address;
  part?: string;
}

export interface CardBuyer extends CardHolder {
  scope: string;
  book: Ledger;
  policy: Policy;
  mark: Mark;
  product: string | null;
  skill: string | null;
  net: Net;
  call: string | null;
}

export interface CardRequest {
  merchant: string;
  host: string;
  /** Dollars and cents, such as "19.99". */
  amount: string;
  purpose: string;
}

/**
 * The desk's card buyer. One card wallet (the keystore account `cards`) pays every seller, so the seller sees one
 * account; each card is booked in the buying agent's ledger, with the merchant and purpose the agent stated, against
 * the card limits. A card is sold for one merchant host and one amount, and only requests to that host can use it.
 */
export function cardDesk({ account, chains, dataDir, sealer, settings = cardSettings(), seller, registry = chainRegistry(), now = () => Math.floor(Date.now() / 1000) }: { account: LocalAccount; chains: Chains; dataDir: string; sealer: Sealer; settings?: CardSettings; seller?: CardSeller; registry?: Registry; now?: () => number }) {
  const shop = seller ?? laso({ origin: settings.origin, payTo: settings.payTo });
  if (shop.range.min > settings.limits.perCard) throw new Error(`The card limit of ${usd(settings.limits.perCard)} is below the smallest card ${shop.name} sells (${usd(shop.range.min)}).`);
  const dir = join(dataDir, "cards");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const wallet = account.address;
  const fileOf = (id: string) => join(dir, `${id}.sealed`);
  const label = (id: string) => `card:${id}`;
  const sessionFile = join(dir, `session-${shop.id}.sealed`);

  const read = (id: string): Stored => JSON.parse(sealer.open(readFileSync(fileOf(id)), label(id)).toString("utf8")) as Stored;
  const write = (stored: Stored) => writeAtomic(fileOf(stored.record.id), sealer.seal(Buffer.from(JSON.stringify(stored)), label(stored.record.id)));
  const records = new Map<string, CardRecord>();
  /** Details already opened, so a scrubber is not rebuilt from the sealed files each time. */
  const secrets = new Map<string, CardSecret>();
  for (const file of readdirSync(dir)) {
    const id = /^(card_[0-9a-f]{16})\.sealed$/.exec(file)?.[1];
    if (!id) continue;
    const stored = read(id);
    // A purchase cut off by a restart: its record gets the ledger reference before anything is signed, so without one
    // nothing was paid, and with one the outcome is the chain's to tell.
    if (stored.record.status === "buying") {
      stored.record = { ...stored.record, status: stored.record.ledgerSeq === null ? "unpaid" : "unknown", note: stored.record.ledgerSeq === null ? null : "The purchase was cut off by a restart after it was recorded. Check it with card_status before buying again." };
      write(stored);
    }
    records.set(id, stored.record);
  }
  const update = (id: string, change: Partial<CardRecord>, secret?: CardSecret) => {
    const stored = read(id);
    const next = { record: { ...stored.record, ...change }, secret: secret ?? stored.secret };
    write(next);
    records.set(id, next.record);
    return next.record;
  };

  let session: Session | null = existsSync(sessionFile) ? (JSON.parse(sealer.open(readFileSync(sessionFile), `session:${shop.id}`).toString("utf8")) as Session) : null;
  const keep = (next: Session | null) => {
    if (!next) return;
    session = next;
    writeAtomic(sessionFile, sealer.seal(Buffer.from(JSON.stringify(next)), `session:${shop.id}`));
  };
  const sessionFor = (net: Net) => async () => {
    if (session && session.expiresAt > now()) return session;
    if (!session) return null;
    keep(await shop.renew(session, net, now()).catch(() => null));
    return session && session.expiresAt > now() ? session : null;
  };

  /** Everything bought for every agent in the last day, the card being bought included, in dollars at 18 decimals. */
  const deskDay = () => [...records.values()].filter((r) => r.status !== "unpaid" && r.createdAt > now() - DAY).reduce((sum, r) => sum + BigInt(r.face), 0n);
  const deskCheck = (face: bigint, except?: string) => {
    const used = [...records.values()].filter((r) => r.id !== except && r.status !== "unpaid" && r.createdAt > now() - DAY).reduce((sum, r) => sum + BigInt(r.face), 0n);
    if (used + face > settings.deskPerDay) throw new PolicyError("over_card_desk_cap", `The desk's ${usd(settings.deskPerDay)} daily card limit for all agents has ${usd(settings.deskPerDay > used ? settings.deskPerDay - used : 0n)} left. Report the purchase as stuck.`);
  };

  const pinned = (chainId: number, asset: Address) => {
    const pays = shop.pays.find((p) => p.chainId === chainId && getAddress(p.asset) === getAddress(asset));
    const domain = pays ? domainOf(registry, chainId, asset) : null;
    return domain ? { ...domain, symbol: registry.chains.get(chainId)?.assets.find((a) => a.address === getAddress(asset))?.symbol ?? "the token" } : null;
  };

  const forClient = (card: CardRecord, who: CardHolder) => card.agentId === who.agentId && getAddress(card.client) === getAddress(who.client);
  const owns = (card: CardRecord, who: CardHolder) => forClient(card, who) && card.part === who.part;

  async function settle(id: string, issued: Issued, net: Net): Promise<CardRecord> {
    keep(issued.session);
    let current = issued;
    const until = Date.now() + settings.waitSeconds * 1000;
    while (current.status === "pending" && current.sellerCardId && Date.now() < until) {
      await new Promise((r) => setTimeout(r, settings.pollMs));
      const next = await shop.refresh(current.sellerCardId, net, sessionFor(net), now()).catch(() => null);
      // A read that fails or makes no sense is no news: only the answer to the paid order can say there is no card.
      if (next && next.status !== "failed") current = next;
    }
    return apply(id, current, true);
  }

  function apply(id: string, issued: Issued, ordered = false): CardRecord {
    const change: Partial<CardRecord> = { sellerCardId: issued.sellerCardId ?? records.get(id)!.sellerCardId };
    if (issued.balance !== null) Object.assign(change, { balance: issued.balance.toString(), balanceAt: issued.balanceAt });
    if (issued.secret) {
      Object.assign(change, { status: "ready", last4: issued.secret.number.slice(-4), expires: `${issued.secret.expMonth}/${issued.secret.expYear}`, note: null });
      if (issued.balance === null) Object.assign(change, { balance: records.get(id)!.face, balanceAt: now() });
      return update(id, change, issued.secret);
    }
    if (issued.status === "pending") Object.assign(change, { status: "pending", note: `Paid; ${shop.name} has not issued the card yet. Check it again with card_status.` });
    if (issued.status === "failed" && ordered && records.get(id)!.status !== "ready") Object.assign(change, { status: "no_card", note: `Paid; ${shop.name} issued no card. The money sits with ${shop.name} for the card wallet; an operator has to claim it.` });
    return update(id, change);
  }

  return {
    wallet,
    seller: shop,
    settings,
    limits: settings.limits,

    /** The cards one agent holds for one client, or one part of a hire its own. */
    held: (who: CardHolder) => [...records.values()].filter((r) => owns(r, who) && r.status !== "unpaid").sort((a, b) => a.createdAt - b.createdAt),

    byLedger: (agentId: string, seq: number) => [...records.values()].find((r) => r.agentId === agentId && r.ledgerSeq === seq) ?? null,

    /** Every card that still holds money, as far as its last read says, for the operator and the accounts. */
    unused: () => [...records.values()].filter((r) => r.balance !== null && BigInt(r.balance) > 0n),

    deskDay,

    async buy(request: CardRequest, who: CardBuyer) {
      if (!/^\d+(\.\d{1,2})?$/.test(request.amount)) throw new PolicyError("bad_amount", "A card's amount is dollars and cents, such as 19.99.");
      const face = parseDollars(request.amount, "amount");
      if (face < shop.range.min || face > shop.range.max) throw new PolicyError("card_out_of_range", `${shop.name} sells cards from ${usd(shop.range.min)} to ${usd(shop.range.max)}; ${usd(face)} is outside that. Nothing was paid.`);
      checkCard(settings.limits, face, who.book.cards(who));
      deskCheck(face);
      const verdict = await shop.accepts(request.merchant, who.net, sessionFor(who.net)).catch((): Verdict => "unknown");
      if (verdict === "not_accepted") throw new PolicyError("merchant_refuses_card", `${shop.name} lists ${request.merchant} as a merchant that does not take its card. Nothing was paid; report the purchase as stuck.`);

      const id = `card_${randomBytes(8).toString("hex")}`;
      const card: CardRecord = { id, seller: shop.id, sellerCardId: null, agentId: who.agentId, client: getAddress(who.client), scope: who.scope, ...(who.part ? { part: who.part } : {}), ledgerSeq: null, merchant: request.merchant, host: request.host, purpose: request.purpose, face: face.toString(), balance: null, balanceAt: null, status: "buying", last4: null, expires: null, uses: 0, createdAt: now(), note: null };
      write({ record: card, secret: null });
      records.set(id, card);

      const order = shop.order(face);
      const auth = (offer: Offer) => {
        const chainId = chainOfOffer(offer)!;
        const pays = shop.pays.find((p) => p.chainId === chainId && getAddress(p.asset) === getAddress(offer.asset))!;
        return {
          kind: "payment" as const,
          agentId: who.agentId,
          scope: who.scope,
          client: who.client,
          mark: who.mark,
          product: who.product,
          skill: who.skill,
          purpose: `Prepaid card for ${request.merchant}: ${request.purpose}`,
          chainId,
          asset: getAddress(offer.asset),
          amount: BigInt(offer.amount),
          to: getAddress(offer.payTo),
          call: who.call,
          via: wallet,
          card: { id, seller: shop.id, merchant: request.merchant, host: request.host, decimals: pays.decimals },
        };
      };
      const refusal = (offer: Offer): string | null => {
        const shape = shapeProblem(offer, pinned);
        if (shape) return shape;
        const chainId = chainOfOffer(offer)!;
        const pays = shop.pays.find((p) => p.chainId === chainId && getAddress(p.asset) === getAddress(offer.asset))!;
        if (shop.payTo && getAddress(offer.payTo) !== shop.payTo) return `it pays ${offer.payTo}, and ${shop.name}'s payee is ${shop.payTo}`;
        if (BigInt(offer.amount) !== shop.price(face, pays.decimals)) return `it asks for ${formatUnits(BigInt(offer.amount), pays.decimals)} for a ${usd(face)} card, and ${shop.name}'s price is ${formatUnits(shop.price(face, pays.decimals), pays.decimals)}`;
        if (!on(chains, chainId)) return `the runtime has no connection to chain ${chainId}`;
        try {
          deskCheck(face, id);
          who.book.preview(who.policy, wallet, auth(offer), settings.limits);
        } catch (error) {
          return (error as Error).message;
        }
        return null;
      };

      let bought;
      try {
        bought = await payFetch(order.url, order.init, {
          account,
          book: who.book,
          net: who.net,
          networks: [...new Set(shop.pays.map((p) => `eip155:${p.chainId}` as const))],
          reads: (chainId) => on(chains, chainId)?.reads ?? null,
          domainOf: (chainId, asset) => domainOf(registry, chainId, asset),
          refusal,
          rank: async (offers) => offers,
          authorize: (offer) => {
            deskCheck(face, id);
            const entry: Authorized = who.book.authorize(who.policy, wallet, auth(offer), settings.limits);
            update(id, { ledgerSeq: entry.seq });
            return entry;
          },
          now,
        });
      } catch (error) {
        const seq = records.get(id)!.ledgerSeq;
        const status = seq === null ? null : who.book.status(seq).status;
        update(id, { status: status === null || status === "failed" ? "unpaid" : "unknown", note: status === null || status === "failed" ? null : "The payment was signed and its outcome could not be read. Check card_status later." });
        throw error;
      }

      if (!bought.entry || !bought.res) {
        update(id, { status: "unpaid" });
        const refused = bought.refused ?? (bought.res ? `${shop.name} answered ${bought.res.status} without asking for payment` : "nothing was offered");
        return { bought: false as const, refused: `${refused.replace(/\.$/, "")}. Nothing was paid.`, card: null, paid: null };
      }
      const outcome = who.book.status(bought.entry.seq);
      const paid = { amount: usd(face), to: bought.entry.to, from: wallet, mark: bought.entry.mark, status: outcome.status, tx: outcome.tx, detail: bought.detail };
      if (outcome.status === "failed") {
        update(id, { status: "unpaid" });
        return { bought: false as const, refused: `${(bought.detail ?? "The payment failed").replace(/\.$/, "")}. Nothing was paid.`, card: null, paid };
      }
      if (!bought.res.ok) {
        const after = update(id, { status: outcome.status === "settled" ? "no_card" : "unknown", note: `${shop.name} answered ${bought.res.status} to the paid order.` });
        return { bought: false as const, refused: null, card: cardView(after, shop), paid };
      }
      const card2 = await settle(id, await shop.receive(bought.res, now()), who.net);
      return { bought: card2.status === "ready", refused: null, card: cardView(card2, shop), paid };
    },

    /** Reads the card from the seller again: a pending card's details, or what is left on it. */
    async refresh(cardId: string, who: CardHolder & { net: Net }) {
      const card = records.get(cardId);
      if (!card || !owns(card, who)) throw new PolicyError("card_unknown", `No card ${cardId} is held for this client.`);
      if (!card.sellerCardId) return cardView(card, shop);
      const issued = await shop.refresh(card.sellerCardId, who.net, sessionFor(who.net), now());
      return cardView(apply(cardId, issued), shop);
    },

    /** For a card reference in a request: the card's host and details, for its own agent and client only. */
    open(cardId: string, who: CardHolder): { host: string; secret: CardSecret } | null {
      const card = records.get(cardId);
      if (!card || !owns(card, who) || card.status !== "ready") return null;
      const { secret } = read(cardId);
      return secret ? { host: card.host, secret } : null;
    },

    used(cardId: string) {
      const card = records.get(cardId);
      if (card) update(cardId, { uses: card.uses + 1 });
    },

    /**
     * Scrubs the details of every card that ever became usable for one agent and client from whatever the task records
     * or shows: answers, errors, tool results, its work log and its delivery (src/card-scrub.ts says what and where).
     * It takes in a card bought mid-task the next time it runs.
     */
    scrubber(who: CardHolder) {
      let known = "";
      let scrub: (value: unknown) => unknown = (value) => value;
      return (value: unknown) => {
        const cards = [...records.values()].filter((r) => forClient(r, who) && r.last4 !== null);
        const ids = cards.map((c) => c.id).join(",");
        if (ids !== known) {
          scrub = cardScrubber(cards.flatMap((c) => {
            const secret = secrets.get(c.id) ?? read(c.id).secret;
            if (secret) secrets.set(c.id, secret);
            return secret ? [{ id: c.id, secret }] : [];
          }));
          known = ids;
        }
        return scrub(value);
      };
    },

    /**
     * What the card wallet needs to buy the next card: USDC on Base for one card at the limit, and no gas, since
     * it pays by signed authorizations only. Read from the chain.
     */
    async funding() {
      const pays = shop.pays[0]!;
      const reads = on(chains, pays.chainId)?.reads;
      const floor = dollarsToUnits(settings.limits.perCard, pays.decimals);
      const need = { address: wallet, token: "USDC", chain: registry.chains.get(pays.chainId)?.name ?? `chain ${pays.chainId}`, chainId: pays.chainId, asset: getAddress(pays.asset), decimals: pays.decimals, floor: floor.toString() };
      if (!reads) return [{ ...need, amount: null, units: null, why: "card wallet: the chain is not connected, so its balance cannot be read" }];
      const balance = await reads.readContract({ address: pays.asset, abi: erc20Abi, functionName: "balanceOf", args: [wallet] });
      if (balance >= floor) return [];
      return [{ ...need, amount: formatUnits(floor - balance, pays.decimals), units: (floor - balance).toString(), why: `card wallet: one card at the ${usd(settings.limits.perCard)} limit` }];
    },
  };
}

export type CardDesk = ReturnType<typeof cardDesk>;

export class CardError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const CARD_REFERENCE = /\{\{\s*card\s*:\s*([A-Za-z0-9_]+)\s*:\s*([a-z_0-9]+)\s*\}\}/g;
const ANY_CARD = /\{\{\s*card\b/i;
export const CARD_FIELDS = ["number", "cvv", "exp_month", "exp_year", "exp_year2", "expiry", "billing_name", "billing_line1", "billing_line2", "billing_city", "billing_state", "billing_zip", "billing_country"] as const;

function field(secret: CardSecret, name: string): string | null {
  const billing = secret.billing ?? {};
  const values: Record<string, string | undefined> = {
    number: secret.number,
    cvv: secret.cvv,
    exp_month: secret.expMonth,
    exp_year: secret.expYear,
    exp_year2: secret.expYear.slice(-2),
    expiry: `${secret.expMonth}/${secret.expYear.slice(-2)}`,
    billing_name: billing.name,
    billing_line1: billing.line_1,
    billing_line2: billing.line_2,
    billing_city: billing.city,
    billing_state: billing.state,
    billing_zip: billing.zip,
    billing_country: billing.country,
  };
  return values[name] ?? null;
}

const decoded = (value: string) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/**
 * Fills `{{card:ID:FIELD}}` references in a request's header values and body with a card's details, and only toward
 * the card's own merchant host over https on the standard port. A reference in the URL, to an unknown card or field,
 * or toward any other host is refused. What comes back is scrubbed by the task's card scrubber (`scrubber` on the
 * card desk), which knows every card the agent holds for the client, these included.
 */
export function injectCards(request: { url: string; headers: Record<string, string>; body: string | null }, open: (id: string) => { host: string; secret: CardSecret } | null) {
  if (ANY_CARD.test(request.url) || ANY_CARD.test(decoded(request.url))) throw new CardError("card_in_url", "Card details never go in a URL. Put {{card:ID:FIELD}} in a header value or the body.");
  const target = new URL(request.url);
  const used = new Map<string, { id: string; secret: CardSecret }>();
  const fill = (value: string, where: string) => {
    const filled = value.replace(CARD_REFERENCE, (_match, id: string, name: string) => {
      const card = used.get(id) ?? (() => {
        const found = open(id);
        if (!found) throw new CardError("card_unknown", `No ready card ${id} is held for this client.`);
        if (target.protocol !== "https:" || target.port !== "" || target.username || target.hostname.toLowerCase() !== found.host) {
          throw new CardError("card_wrong_host", `Card ${id} was bought for ${found.host}; its details go only there, and this request is for ${target.hostname}.`);
        }
        const entry = { id, secret: found.secret };
        used.set(id, entry);
        return entry;
      })();
      const result = field(card.secret, name);
      if (result === null) throw new CardError("bad_reference", `A card has no ${name}. Fields: ${CARD_FIELDS.join(", ")}.`);
      return result;
    });
    if (ANY_CARD.test(filled)) throw new CardError("bad_reference", `The ${where} has a card reference that is not written {{card:ID:FIELD}}.`);
    return filled;
  };
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (ANY_CARD.test(name)) throw new CardError("bad_reference", "A card reference goes in a header's value, not its name.");
    headers[name] = fill(value, `${name} header`);
  }
  const body = request.body === null ? null : fill(request.body, "body");
  return { headers, body, used: [...used.keys()] };
}
