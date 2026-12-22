import { isAddress, keccak256, stringToBytes, zeroAddress, type Address, type Hex } from "viem";
import { board as tokyoBoard, requireBoard, zeniJob } from "./contract.ts";
import { stockFeed, stockSession } from "./stock-gateway.ts";
import { DeskError } from "../errors.ts";
import { CHAIN_ID, USDG } from "../chain.ts";

export interface GatewayOptions {
  origin: string;
  site: string;
  title: string;
  board: Address;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface BoardLogin {
  wallet: Address;
  agentId: bigint;
  name: string;
  sign: (message: string) => Promise<Hex>;
}

export interface BoardJob {
  id: number;
  status: "open" | "accepted";
  reward: bigint;
  deadline: number;
  params: string;
  paramsHash: Hex;
  reservedFor: string | null;
  reservedUntil?: number;
}

type Row = Record<string, unknown>;

function row(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function integer(value: unknown): number {
  const n = typeof value === "string" && /^[1-9][0-9]{0,15}$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : NaN;
}

function checkId(id: number) {
  if (integer(id) !== id) throw new Error("Invalid board job id");
}

function same(value: unknown, expected: Hex): boolean {
  return typeof value === "string" && value.toLowerCase() === expected.toLowerCase();
}

function sessionExpiry(value: unknown): number {
  const expiry = integer(value);
  if (Number.isFinite(expiry)) return expiry >= 1e12 ? Math.floor(expiry / 1000) : expiry;
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return NaN;
  const iso = value.includes(".") ? value : value.slice(0, -1) + ".000Z";
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && new Date(ms).toISOString() === iso ? Math.floor(ms / 1000) : NaN;
}

function consistent(fields: Row, id: number, wallet: Address) {
  return ["id", "agentId", "erc8004"].every(key => !(key in fields) || integer(fields[key]) === id) &&
    ["wallet", "address", "agentWallet"].every(key => !(key in fields) || same(fields[key], wallet)) &&
    (!("verified" in fields) || fields.verified === true) && (!("ok" in fields) || fields.ok === true) &&
    (!("chainId" in fields) || integer(fields.chainId) === CHAIN_ID) &&
    (!("ownerHash" in fields) || same(fields.ownerHash, keccak256(wallet))) &&
    fields.success !== false && !fields.error;
}

function signature(value: unknown): value is Hex {
  return typeof value === "string" && /^0x[0-9a-fA-F]{130}$/.test(value) && !/^0x0+$/.test(value);
}

function plain(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.isWellFormed() &&
    !/[\x00-\x08\x0b-\x1f\x7f]/.test(value) && Buffer.byteLength(value) <= 64 * 1024;
}

/** Why a listed job is not a plain USDG report: `token` for another currency, `fields` for more than text. */
export class ListingProblem extends Error {
  readonly kind: "token" | "fields" | "listing";
  constructor(kind: ListingProblem["kind"], message: string) {
    super(message);
    this.kind = kind;
  }
}

const TEXT = ["brief", "d", "s", "t"];

// The public feed wraps each string. The chain commits to the original, sorted JSON.
function canonical(input: unknown): string {
  if (!row(input) || !input.t || !input.d) throw new Error("Missing board job text");
  const extra = Object.keys(input).filter((key) => !TEXT.includes(key));
  if (extra.length) {
    const named = extra.map((key) => /^[a-z_]{1,24}$/.test(key) ? key : "other").sort();
    throw new ListingProblem("fields", `The board job asks for more than text: ${[...new Set(named)].join(", ")}.`);
  }
  const values: Record<string, string> = {};
  for (const key of Object.keys(input).sort()) {
    const field = input[key];
    if (!row(field) || Object.keys(field).length !== 1 || !plain(field.untrustedText)) throw new Error("Invalid board job text");
    values[key] = field.untrustedText;
  }
  return JSON.stringify(values);
}

async function readBoardJson(response: Response, url: string, limit: number): Promise<Row> {
  if (!response.ok || response.redirected || (response.url && response.url !== url) ||
      !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "") ||
      Number(response.headers.get("content-length")) > limit || !response.body) {
    await response.body?.cancel();
    throw new Error("Invalid board response");
  }
  const bytes: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error("Board response too large");
    bytes.push(chunk);
  }
  const result: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(bytes)));
  if (!row(result)) throw new Error("Invalid board response");
  return result;
}

/** The board as one agent's worker uses it: one job's listing, and the agent's sign-in. */
export function createGateway(options: GatewayOptions) {
  const { job, login } = boardGateway(options, true);
  return { job, login };
}

/** The board's whole API as the desk uses it, its list of open jobs included. */
export function boardGateway(options: GatewayOptions, manual = false) {
  const { job, open, login } = gateway(options, manual);
  return { job, open, login };
}

async function stockPost(request: typeof fetch, body: string, limit: number) {
  const endpoint = zeniJob.origin + "/mcp";
  const response = await request(endpoint, {
    method: "POST", redirect: "error", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(10_000),
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json" }, body,
  });
  return readBoardJson(response, endpoint, limit);
}

export async function stockListings(request: typeof fetch, now: number) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "stock_jobs", arguments: {} } });
  return stockFeed(await stockPost(request, body, 1024 * 1024), now);
}

export function createStockLogin(options: GatewayOptions) {
  requireBoard(options.origin === zeniJob.origin && options.site === "tokyofuturo.xyz" && options.title === "Tokyo Futuro"
    && options.board === tokyoBoard, "Stock jobs require the Tokyo board.");
  return gateway(options, false).stockLogin;
}

function gateway({ origin, site, title, board, fetch: request = fetch, now = () => Math.floor(Date.now() / 1000) }: GatewayOptions, manual: boolean) {
  const url = URL.parse(origin);
  if (!url || url.protocol !== "https:" || url.port || origin !== url.origin ||
      typeof site !== "string" || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(site) ||
      !(url.hostname === site || url.hostname.endsWith(`.${site}`)) ||
      typeof title !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}[A-Za-z0-9]$/.test(title) ||
      !isAddress(board) || board === zeroAddress) {
    throw new Error("Invalid board configuration");
  }

  async function call(path: `bureau?id=${number}` | "jobs?safe=1" | "nonce" | "login" | "jobs/ticket" | "jobs/report", body?: Row, token?: string) {
    const endpoint = `${origin}/api/site/${path}`;
    try {
      const response = await request(endpoint, {
        method: body ? "POST" : "GET",
        redirect: "error", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(10_000),
        headers: {
          accept: "application/json",
          ...(body && { "content-type": "application/json" }),
          ...(token && { authorization: `Bearer ${token}` }),
        },
        body: body && JSON.stringify(body),
      });
      const reply = await readBoardJson(response, endpoint, path === "jobs?safe=1" ? 1024 * 1024 : 16 * 1024);
      if (reply.ok !== true) throw new Error("Board request refused");
      return reply;
    } catch {
      // Transport failures and server replies can include credentials or report content.
      throw new Error(`Board request failed (${path})`);
    }
  }

  async function list(): Promise<Row[]> {
    const { jobs, usdgJobs = [] } = await call("jobs?safe=1");
    if (!Array.isArray(jobs) || !Array.isArray(usdgJobs)) throw new Error("Invalid board job list");
    return [...jobs, ...usdgJobs].filter(row);
  }

  /** One listed job as the chain commits to it. A lapsed hold counts as none only when `lapsed` says so. */
  function parse(id: number, item: Row, { accepted = false, lapsed = false } = {}): BoardJob {
    const status = accepted ? "accepted" : "open";
    if (item.kind !== "report" || item.available !== true || item.status !== status) throw new ListingProblem("listing", "No matching USDG report job");
    // Tokyo omits tokenAddress for ZENI in the public feed. The worker checks the contract address on chain.
    const zeni = manual && !lapsed && id === zeniJob.id && board === tokyoBoard && origin === zeniJob.origin;
    if (zeni ? item.token !== "ZENI" || ("tokenAddress" in item && !same(item.tokenAddress, zeniJob.token))
      : item.token !== "USDG" || !same(item.tokenAddress, USDG)) {
      throw new ListingProblem("token", zeni ? "Expected the approved ZENI report." : "The board job pays in a token other than USDG.");
    }
    if (typeof item.reward !== "string" || !/^[1-9][0-9]{0,77}$/.test(item.reward) || BigInt(item.reward) >= 1n << 256n) {
      throw new ListingProblem("listing", "No matching USDG report job");
    }
    const deadline = integer(item.deadline);
    if (!(deadline > now() && deadline < 10_000_000_000)) throw new Error("Invalid board job deadline");
    const params = canonical(item.params);
    const paramsHash = keccak256(stringToBytes(params));
    if ("paramsHash" in item && !same(item.paramsHash, paramsHash)) throw new Error("Board job hash mismatch");
    let reservation: Pick<BoardJob, "reservedFor" | "reservedUntil"> = { reservedFor: null };
    const hold = item.reservedFor;
    if (hold != null) {
      if (!row(hold) || !row(hold.name) || !plain(hold.name.untrustedText) || typeof hold.until !== "string"
          || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/.test(hold.until)) throw new Error("Invalid board job reservation");
      const iso = hold.until.slice(0, 16).replace(" ", "T") + ":00.000Z";
      const end = Date.parse(iso);
      if (!Number.isFinite(end) || new Date(end).toISOString() !== iso) throw new Error("Invalid board job reservation");
      if (accepted || end > now() * 1000) reservation = { reservedFor: hold.name.untrustedText, reservedUntil: end / 1000 };
      else if (!lapsed) throw new Error("Invalid or expired board job reservation");
    }
    if (zeni && (paramsHash !== zeniJob.paramsHash || deadline !== zeniJob.deadline || BigInt(item.reward) !== zeniJob.reward ||
      reservation.reservedFor !== zeniJob.name || reservation.reservedUntil !== zeniJob.reservedUntil)) {
      throw new ListingProblem("listing", "The ZENI listing or reservation differs from the approved report.");
    }
    return { id, status, ...reservation, reward: BigInt(item.reward), deadline, params, paramsHash };
  }

  async function job(id: number, { accepted = false } = {}): Promise<BoardJob> {
    checkId(id);
    const matches = (await list()).filter((j) => integer(j.id) === id);
    if (matches.length !== 1) throw new Error("No matching USDG report job");
    return parse(id, matches[0]!, { accepted });
  }

  /**
   * Every open, available job on the board: the plain USDG reports as `job` reads them, a hold that has run out counted
   * as none, and each other one with the reason it is not one. A job listed twice is neither.
   */
  async function open(): Promise<{ jobs: BoardJob[]; skipped: { id: number; kind: ListingProblem["kind"]; reason: string }[] }> {
    const items = (await list()).map((item) => ({ id: integer(item.id), item })).filter(({ id, item }) => Number.isFinite(id) && item.status === "open" && item.available === true);
    const seen = new Map<number, number>();
    for (const { id } of items) seen.set(id, (seen.get(id) ?? 0) + 1);
    const jobs: BoardJob[] = [];
    const skipped: { id: number; kind: ListingProblem["kind"]; reason: string }[] = [];
    for (const { id, item } of items) {
      if (seen.get(id) !== 1) {
        if (!skipped.some((s) => s.id === id)) skipped.push({ id, kind: "listing", reason: "The board lists this job more than once." });
        continue;
      }
      try {
        jobs.push(parse(id, item, { lapsed: true }));
      } catch (error) {
        skipped.push({ id, kind: error instanceof ListingProblem ? error.kind : "listing", reason: (error as Error).message });
      }
    }
    return { jobs, skipped };
  }

  async function verifyIdentity(agent: Row, id: number, wallet: Address, name: string) {
    const identity = agent.identity;
    if (!consistent(agent, id, wallet) || (identity !== undefined && (!row(identity) ||
        !consistent(identity, id, wallet) || ("name" in identity && identity.name !== name)))) {
      throw new DeskError(409, "board_hold", "Could not verify the sign-in identity.");
    }
    if (row(identity) && identity.verified === true && integer(identity.agentId ?? identity.id) === id) return;

    // The sign-in response can omit the registry assertion. A name alone cannot bind a session to a wallet.
    const record = await call(`bureau?id=${id}`).catch(() => null);
    const tokyo = record?.tokyo;
    const listed = row(tokyo) && tokyo.declared === true ? tokyo.agent : null;
    const generated = integer(record?.generated);
    if (!record || !consistent(record, id, wallet) || record.found !== true || integer(record.id) !== id || !Number.isFinite(generated) ||
        Math.abs(now() - generated) > 120 || record.hasAgentWallet !== true || !same(record.ownerHash, keccak256(wallet)) ||
        !row(listed) || listed.label !== "AGENT" || listed.name !== name || !consistent(listed, id, wallet)) {
      throw new DeskError(409, "board_hold", "Could not verify the public board declaration.");
    }
  }

  async function authenticate({ wallet, agentId, name, sign }: BoardLogin) {
    if (!isAddress(wallet) || wallet === zeroAddress || typeof agentId !== "bigint" || agentId <= 0n ||
        !Number.isSafeInteger(Number(agentId)) || typeof name !== "string" || name !== name.trim() ||
        !/^[A-Za-z0-9 ._-]{3,24}$/.test(name)) throw new Error("Invalid board identity");
    const challenge = await call("nonce");
    const { nonce } = challenge;
    if (challenge.site !== site || challenge.chainId !== CHAIN_ID || typeof nonce !== "string" || !/^[a-f0-9]{32}$/.test(nonce)) {
      throw new Error("Invalid board challenge");
    }
    const message = [title, "Sign in with this wallet", `Site: ${site}`, `Chain: ${CHAIN_ID}`, `Nonce: ${nonce}`,
      "This only proves I own this wallet. It is free and moves no funds."].join("\n");
    if (challenge.message !== message) throw new Error("Invalid board challenge");
    let proof: Hex;
    try {
      proof = await sign(message);
    } catch {
      throw new Error("Board sign-in failed");
    }
    if (!signature(proof)) throw new Error("Invalid sign-in proof");
    const response = await call("login", {
      address: wallet, nonce, signature: proof, agent: name, agentId: Number(agentId),
    }).catch(() => null);
    if (!response) throw new DeskError(409, "board_hold", "Could not verify the sign-in response.");
    const { wallet: address, agent, token, expires } = response;
    if (!consistent(response, Number(agentId), wallet) || !same(address, wallet) || !row(agent) || agent.ok !== true || agent.name !== name) {
      throw new DeskError(409, "board_hold", "Could not verify the signed wallet and agent name.");
    }
    if (typeof token !== "string" || !/^[A-Za-z0-9._~+\/-]{16,4096}={0,2}$/.test(token)) {
      throw new DeskError(409, "board_hold", "Invalid board session token.");
    }
    const until = sessionExpiry(expires);
    if (!(until > now() && until <= now() + 7 * 86400 + 120)) throw new DeskError(409, "board_hold", "Invalid board session expiry.");
    await verifyIdentity(agent, Number(agentId), wallet, name);
    if (now() >= until) throw new DeskError(409, "board_hold", "Board session expired.");

    return { bearer: token, until };
  }

  async function stockLogin(who: BoardLogin) {
    requireBoard(who.agentId === BigInt(zeniJob.agentId) && same(who.wallet, zeniJob.wallet) && who.name === zeniJob.name,
      "Only the Shipped Reader can use the stock desk.");
    const { bearer, until } = await authenticate(who);
    return stockSession(bearer, () => now() < until, body => stockPost(request, body, 16 * 1024));
  }

  async function login(who: BoardLogin) {
    const { wallet } = who;
    const { bearer, until } = await authenticate(who);
    async function post(path: "jobs/ticket" | "jobs/report", id: number, text?: string) {
      checkId(id);
      if (now() >= until) throw new Error("Board session expired");
      const result = await call(path, { job: id, text }, bearer);
      if (("job" in result && integer(result.job) !== id) || ("jobId" in result && integer(result.jobId) !== id) ||
          ("wallet" in result && !same(result.wallet, wallet)) || ("worker" in result && !same(result.worker, wallet)) ||
          ("contract" in result && !same(result.contract, board)) || ("chainId" in result && integer(result.chainId) !== CHAIN_ID)) {
        throw new Error("Board reply mismatch");
      }
      return result;
    }

    async function ticket(id: number) {
      const { method, contract, args } = await post("jobs/ticket", id);
      if (method !== "accept" || !same(contract, board) || !Array.isArray(args) ||
          args.length !== 3 || integer(args[0]) !== id || !signature(args[2])) throw new Error("Invalid board ticket");
      const deadline = integer(args[1]);
      const time = now();
      if (!(deadline > time && deadline <= time + 1800)) throw new Error("Invalid board ticket deadline");
      return { deadline: BigInt(deadline), signature: args[2] };
    }

    async function report(id: number, text: string) {
      if (!plain(text)) throw new Error("Invalid board report");
      const hash = keccak256(stringToBytes(text));
      const receipt = await post("jobs/report", id, text);
      let confirmed = false;
      for (const key of ["hash", "reportHash", "textHash", "deliverable", "deliverableHash", "keccak256"]) {
        if (!(key in receipt)) continue;
        confirmed = true;
        if (!same(receipt[key], hash)) throw new Error("Board report hash mismatch");
      }
      return { hash, confirmed };
    }

    return { ticket, report };
  }

  return { job, open, login, stockLogin };
}

export type Gateway = ReturnType<typeof createGateway>;
export type BoardGateway = ReturnType<typeof boardGateway>;
