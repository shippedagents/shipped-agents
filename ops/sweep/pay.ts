// The sweep's second phase: the desk's agent pays real sellers on Base from the sweep's own wallet. The caps live at
// the key, below the desk and the x402 library, so no path through either can sign past them: USDC on Base only, by
// the exact scheme's transfer authorization only, at most 0.10 a call and 3 in total across the sweep, and only to a
// payee and amount a 402 from the product's own site named. Every signature goes into a ledger before it exists, and
// the ledger takes each payment's transaction from the chain. A panel (ops/sweep/panel.ts) pays through the same key
// with its own caps: a payment, a start and the whole panel, and only to the payees its schedule names.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { getDomain } from "tldts";
import { formatUnits, getAddress, isAddress, parseAbi, parseAbiItem, type Address, type Hash, type PublicClient } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import { BASE, USDC_BASE } from "../../src/chains.ts";
import { firstLog, safeBlock } from "../../src/payments.ts";
import type { Net } from "../../src/net.ts";
import { writeAtomic } from "../../src/seal.ts";

/** In USDC's smallest unit, six decimals. */
export const PAY_CAPS = { perCall: 100_000n, total: 3_000_000n };
/** The most any panel's caps may be, whoever sets them: 5 USDC a payment, 20 a start and 100 a panel. */
export const PANEL_CEILINGS = { perPayment: 5_000_000n, perStart: 20_000_000n, perPanel: 100_000_000n } as const;
/** The longest a signed authorization stays valid, so one that was never used stops counting soon after. */
export const PAY_WINDOW_SECONDS = 900;
const USDC_DOMAIN = { name: "USD Coin", version: "2" };
const BASE_NETWORK = `eip155:${BASE}`;

export class PayRefused extends Error {
  readonly code = "sweep_pay_refused";
}

const usdc = (units: bigint) => `${formatUnits(units, 6)} USDC`;

export interface Paid {
  at: string;
  product: string;
  model: string;
  /** The request whose 402 named the payee. */
  url: string;
  payee: Address;
  amount: string;
  nonce: Hash;
  validBefore: number;
  /** Base's block when the run began: the payment's transaction, if any, comes in a later one. */
  block: string;
  /** signed: the signature exists and counts; settled: the chain used it; unused: it expired and the chain never did. */
  status: "signed" | "settled" | "unused";
  tx: Hash | null;
  /** A panel's payment: the panel and the start that signed it. */
  panel?: string;
  start?: number;
}

/** The ledger of every payment the sweep's wallet signed, one JSON line each, kept beside the wallet. */
export function payLedger(file: string) {
  const entries = (): Paid[] =>
    existsSync(file)
      ? readFileSync(file, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Paid)
      : [];
  const write = (all: Paid[]) => writeAtomic(file, Buffer.from(all.map((e) => `${JSON.stringify(e)}\n`).join("")), 0o600);
  return {
    file,
    entries,
    /** Everything signed that the chain has not shown to be unused, of the entries `of` picks: a signature counts from the moment it exists. */
    committed: (of: (e: Paid) => boolean = () => true) => entries().filter((e) => e.status !== "unused" && of(e)).reduce((sum, e) => sum + BigInt(e.amount), 0n),
    add: (entry: Paid) => write([...entries(), entry]),
    update: (nonce: Hash, patch: Partial<Paid>) => write(entries().map((e) => (e.nonce === nonce ? { ...e, ...patch } : e))),
  };
}
export type PayLedger = ReturnType<typeof payLedger>;

/**
 * Holds the ledger for one paid run: a second run at the same time would read the same totals and pay twice. The lock
 * is a file made with the exclusive flag beside the ledger; the release removes it.
 */
export function lockLedger(file: string, now = () => new Date().toISOString()): () => void {
  const lock = `${file}.lock`;
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(lock, `${process.pid} ${now()}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new PayRefused(`Another paid run holds the ledger (${readFileSync(lock, "utf8").trim()}: process and start). If none is running, remove ${lock} and run again.`);
  }
  // The lock goes with the run however it ends: returned, thrown, an uncaught error, or Ctrl-C.
  const drop = () => rmSync(lock, { force: true });
  const onSignal = (signal: NodeJS.Signals) => {
    drop();
    if (process.listenerCount(signal) <= 1) process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.on("exit", drop);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return () => {
    drop();
    process.off("exit", drop);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };
}

export interface Named {
  url: string;
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
}

const siteOf = (url: string) => {
  const { hostname } = new URL(url);
  return getDomain(hostname, { allowPrivateDomains: true }) ?? hostname;
};

/**
 * The terms the product's own 402s named, read off the agent's requests as they come back. A 402 from any other site
 * names nothing the sweep's wallet will pay.
 */
export function termsSeen(productUrls: string[]) {
  const sites = new Set(productUrls.map(siteOf));
  const named: Named[] = [];
  const note = (url: string, res: Response) => {
    if (res.status !== 402 || !sites.has(siteOf(url))) return;
    const header = res.headers.get("PAYMENT-REQUIRED");
    if (!header) return;
    try {
      const accepts = (decodePaymentRequiredHeader(header) as unknown as { accepts?: Record<string, unknown>[] }).accepts ?? [];
      for (const o of accepts) named.push({ url, scheme: String(o.scheme), network: String(o.network), asset: String(o.asset), amount: String(o.amount), payTo: String(o.payTo) });
    } catch {
      // Terms that do not decode name nothing.
    }
  };
  const watch = (net: () => Net) => () => {
    const inner = net();
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await inner.fetch(input, init);
      note(input instanceof Request ? input.url : String(input), res);
      return res;
    }) as typeof globalThis.fetch;
    return { ...inner, fetch };
  };
  return { named, note, watch };
}
export type Terms = ReturnType<typeof termsSeen>;

interface Typed {
  domain?: { name?: unknown; version?: unknown; chainId?: unknown; verifyingContract?: unknown };
  types?: Record<string, unknown>;
  primaryType?: unknown;
  message?: Record<string, unknown>;
}

/** EIP-3009's transfer authorization, field for field: the only shape the key signs, so the digest is what it reads. */
const TRANSFER_WITH_AUTHORIZATION = [
  { name: "from", type: "address" },
  { name: "to", type: "address" },
  { name: "value", type: "uint256" },
  { name: "validAfter", type: "uint256" },
  { name: "validBefore", type: "uint256" },
  { name: "nonce", type: "bytes32" },
];

// viem lets an EIP712Domain entry in `types` change how the domain is encoded, so one there is refused too.
const shapeOf = (types: Record<string, unknown> | undefined) => {
  if (!types) return false;
  const named = Object.keys(types);
  const fields = types.TransferWithAuthorization;
  return named.length === 1 && Array.isArray(fields) && JSON.stringify(fields.map((f: { name?: unknown; type?: unknown }) => ({ name: f.name, type: f.type }))) === JSON.stringify(TRANSFER_WITH_AUTHORIZATION);
};

/**
 * What a panel's start may sign besides the caps of a call and of the whole panel, which come in `caps`: what this start
 * may sign for in all, and the payees the schedule names, the only ones it pays.
 */
export interface PanelStart {
  panel: string;
  start: number;
  perStart: bigint;
  payees: readonly Address[];
}

/**
 * The wallet a paid run pays from, as the desk holds it for Base. It signs the exact scheme's USDC transfer
 * authorization on Base within the caps, recording it first, and nothing else: no transaction on any chain, no raw
 * hash, message, delegation or other typed data. The desk's agent keeps its own key for what it sends. With `panel`,
 * `caps.total` is the panel's own and counts only its payments, and each start and payee is held as the panel says.
 */
export function payingAccount(account: PrivateKeyAccount, { ledger, terms, product, model, caps = PAY_CAPS, fromBlock, limit, payee, panel, now = () => Math.floor(Date.now() / 1000) }: { ledger: PayLedger; terms: Pick<Terms, "named">; product: string; model: string; caps?: typeof PAY_CAPS; fromBlock: bigint; limit?: bigint; payee?: string | null; panel?: PanelStart; now?: () => number }): PrivateKeyAccount {
  const refuse = (why: string): never => {
    throw new PayRefused(`The ${panel ? "panel" : "sweep"}'s wallet refused to sign: ${why}.`);
  };
  // A panel's caps are held under the ceilings here, at the key, whatever its caller passes.
  if (panel) {
    const over = [caps.perCall > PANEL_CEILINGS.perPayment && `${usdc(caps.perCall)} a payment`, panel.perStart > PANEL_CEILINGS.perStart && `${usdc(panel.perStart)} a start`, caps.total > PANEL_CEILINGS.perPanel && `${usdc(caps.total)} a panel`].filter(Boolean);
    if (over.length) throw new PayRefused(`The panel's wallet takes no caps over its ceilings of ${usdc(PANEL_CEILINGS.perPayment)} a payment, ${usdc(PANEL_CEILINGS.perStart)} a start and ${usdc(PANEL_CEILINGS.perPanel)} a panel: it was given ${over.join(" and ")}.`);
  }
  const whole = (value: unknown) => (typeof value === "bigint" ? value : /^\d+$/.test(String(value)) ? BigInt(String(value)) : refuse("an amount in it is not a whole number"));
  const address = (value: unknown) => (isAddress(String(value)) ? getAddress(String(value)) : refuse("an address in it is not one"));

  async function signTypedData(typed: Typed) {
    if (typed.primaryType !== "TransferWithAuthorization") refuse("it signs only the exact scheme's transfer authorization");
    if (!shapeOf(typed.types)) refuse("its types are not EIP-3009's transfer authorization, field for field");
    const d = typed.domain ?? {};
    const m = typed.message ?? {};
    if (Number(d.chainId) !== BASE) refuse("it pays on Base only");
    if (address(d.verifyingContract) !== USDC_BASE || d.name !== USDC_DOMAIN.name || d.version !== USDC_DOMAIN.version) refuse("it pays in Base's USDC only");
    if (address(m.from) !== account.address) refuse("it moves money from another wallet");
    const to = address(m.to);
    const value = whole(m.value);
    if (value > caps.perCall) refuse(`${usdc(value)} is more than the ${usdc(caps.perCall)} a call may pay`);
    const at = now();
    const before = whole(m.validBefore);
    if (before > BigInt(at + PAY_WINDOW_SECONDS)) refuse(`it would stay valid past ${PAY_WINDOW_SECONDS} s`);
    if (typeof m.nonce !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(m.nonce)) refuse("its nonce is not 32 bytes");
    const asked = terms.named.find((o) => o.scheme === "exact" && o.network === BASE_NETWORK && isAddress(o.asset) && getAddress(o.asset) === USDC_BASE && isAddress(o.payTo) && getAddress(o.payTo) === to && o.amount === value.toString());
    if (!asked) refuse(`no 402 from the product's own site asked for ${usdc(value)} to ${to} by the exact scheme`);
    // A paid run on Base pays each product once, and no more than the price the sweep recorded, which the owner saw.
    if (limit !== undefined) {
      if (ledger.entries().some((e) => e.product === product && e.status !== "unused")) refuse(`${product} was paid once already`);
      if (value > limit) refuse(`${usdc(value)} is more than the ${usdc(limit)} its 402 asked when the sweep recorded it`);
    }
    // And only to the payee the sweep recorded, when it kept one, which the owner saw in the plan.
    if (payee && to !== getAddress(payee)) refuse(`it pays ${to}, and the sweep recorded ${getAddress(payee)} as this product's payee`);
    // A panel pays only the payees its schedule names, and each start no more than its share.
    if (panel) {
      if (!panel.payees.some((p) => getAddress(p) === to)) refuse(`it pays ${to}, which the panel's schedule does not name as one of the product's payees`);
      const started = ledger.committed((e) => e.panel === panel.panel && e.start === panel.start);
      if (started + value > panel.perStart) refuse(`it would take what start ${panel.start} has signed for to ${usdc(started + value)}, past the ${usdc(panel.perStart)} a start may pay`);
    }
    const committed = panel ? ledger.committed((e) => e.panel === panel.panel) : ledger.committed();
    if (committed + value > caps.total) refuse(panel ? `it would take what the panel has signed for to ${usdc(committed + value)}, past the ${usdc(caps.total)} a panel may pay` : `it would take what the sweep has signed for to ${usdc(committed + value)}, past the ${usdc(caps.total)} total`);
    if (ledger.entries().some((e) => e.nonce === m.nonce)) refuse("its nonce was signed for before");
    ledger.add({ at: new Date(at * 1000).toISOString(), product, model, url: asked!.url, payee: to, amount: value.toString(), nonce: m.nonce as Hash, validBefore: Number(before), block: fromBlock.toString(), status: "signed", tx: null, ...(panel ? { panel: panel.panel, start: panel.start } : {}) });
    return account.signTypedData(typed as never);
  }

  return {
    ...account,
    sign: async () => refuse("it signs no raw hashes"),
    signAuthorization: async () => refuse("it signs no delegations"),
    signMessage: async () => refuse("it signs no messages"),
    signTransaction: async () => refuse("it sends no transactions on any chain: the sellers settle its payments"),
    signTypedData: signTypedData as PrivateKeyAccount["signTypedData"],
  };
}

const AUTHORIZATION_USED = parseAbiItem("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)");
const AUTHORIZATION_STATE = parseAbi(["function authorizationState(address authorizer, bytes32 nonce) view returns (bool)"]);

/** Blocks searched for a payment's transaction: its authorization expires within 900 s, 4,500 of Base's 0.2 s blocks. */
const SETTLE_SPAN = 6_000n;
/**
 * How long after an authorization expires before the ledger frees it: this machine's clock may run ahead of the chain,
 * and a public node may lag behind it.
 */
export const EXPIRY_MARGIN = 120;

/**
 * What became of each signed payment, from Base itself, read at a block no reorganisation will change (read once for
 * the pass). Used there: the payment is settled, with the transaction that used it when a search of the logs up to that
 * block finds it. Unused there: it stays signed until this clock is past its expiry by the margin and that block is past
 * it too, and from there on it can never be used. A use only the latest block shows stays signed, and counts. A log
 * search the endpoint refuses decides nothing.
 */
export async function settle(ledger: PayLedger, reads: Pick<PublicClient, "getLogs" | "readContract" | "getBlock">, payer: Address, now = Math.floor(Date.now() / 1000)): Promise<Paid[]> {
  const open = ledger.entries().filter((e) => e.status === "signed");
  if (!open.length) return ledger.entries();
  const safe = await safeBlock(reads, await reads.getBlock({ blockTag: "latest" }));
  for (const entry of open) {
    const spent = await reads.readContract({ address: USDC_BASE, abi: AUTHORIZATION_STATE, functionName: "authorizationState", args: [payer, entry.nonce], blockNumber: safe.number });
    if (spent) {
      const tx = await usedIn(reads, payer, entry, safe.number).catch(() => null);
      ledger.update(entry.nonce, tx ? { status: "settled", tx } : { status: "settled" });
      continue;
    }
    if (now <= entry.validBefore + EXPIRY_MARGIN || safe.timestamp < BigInt(entry.validBefore)) continue;
    ledger.update(entry.nonce, { status: "unused" });
  }
  return ledger.entries();
}

/** The transaction that used a payment's authorization, from the block before it was signed up to `head`, read in spans the endpoint takes. */
async function usedIn(reads: Pick<PublicClient, "getLogs">, payer: Address, entry: Paid, head: bigint): Promise<Hash | null> {
  // The block was read before the payment was signed, so its transaction can only come after it.
  const from = BigInt(entry.block) + 1n;
  const to = from + SETTLE_SPAN < head ? from + SETTLE_SPAN : head;
  const found = await firstLog(from, to, (a, b) => reads.getLogs({ address: USDC_BASE, event: AUTHORIZATION_USED, args: { authorizer: payer, nonce: entry.nonce }, fromBlock: a, toBlock: b }), { start: 500n });
  return found?.transactionHash ?? null;
}
