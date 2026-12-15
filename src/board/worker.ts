import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isAddressEqual, keccak256, stringToBytes, zeroAddress, zeroHash, type Hash } from "viem";
import { z } from "zod";
import type { Agent, AgentPool } from "../agents.ts";
import { CHAIN_ID, type Chains } from "../chain.ts";
import type { Config } from "../config.ts";
import type { Enclave } from "../enclave.ts";
import { DeskError } from "../errors.ts";
import { poolFloor } from "../funding.ts";
import { claudeMessages, type MessagesApi } from "../model.ts";
import type { Pause } from "../pause.ts";
import { writeAtomic } from "../seal.ts";
import { LIVE, type Store } from "../store.ts";
import { boardChain, boardIdentity, boardSettings, dedicatedBoard, requireBoard, type BoardChain, type BoardIdentity, type BoardSettings, type Call, type Operation } from "./chain.ts";
import { readBoardState } from "./file.ts";
import { createGateway, type Gateway } from "./gateway.ts";
import { reportReserve, validateReportInput, writeReport } from "./write.ts";

const digest = (text: string) => keccak256(stringToBytes(text));
const hash = z.string().regex(/^0x[0-9a-f]{64}$/);
const job = z.int().positive();
export const boardRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("status") }),
  z.strictObject({ action: z.literal("enroll") }),
  z.strictObject({ action: z.literal("revoke"), wallet: z.string().regex(/^0x[0-9a-fA-F]{40}$/) }),
  z.strictObject({ action: z.literal("inspect"), job }),
  z.strictObject({ action: z.literal("draft"), job, paramsHash: hash, source: z.string().max(12_000) }),
  z.strictObject({ action: z.enum(["accept", "deliver"]), job, reviewHash: hash }),
]);
type Request = z.infer<typeof boardRequest>;
type Report = {
  text: string;
  statement: {
    format: string; chainId: number; board: string; job: number; poster: string; houseFunded: boolean; agentId: number; wallet: string;
    measurement: Hash; evidenceHash: Hash; paramsHash: Hash; deadline: number; rewardMicro: number; bondMicro: number;
    feeMicro: number; totalMicro: number; sourceHash: Hash; reportHash: Hash; model: string; costNanos: number;
  };
  reviewHash: Hash;
  proof: Awaited<ReturnType<Enclave["attest"]>>;
};

interface Journal {
  enrolled?: number;
  reservation?: { job: number; paramsHash: Hash; modelNanos: number };
  report?: Report;
  transactions: { operation: Operation; wei: string; hash?: Hash }[];
  uploaded?: { hash: Hash; confirmed: boolean };
}

type Context = { config: Config; enclave: Enclave; pool: AgentPool; store: Store; pause: Pause };
export type BoardWorker = { agentId: string; run: (request: Request) => Promise<object>; canResume?: (funded: () => Promise<boolean>) => Promise<boolean> };

export function boardFloor(config: Config) {
  const floor = poolFloor(config);
  const dedicated = dedicatedBoard(config.env ?? process.env);
  return dedicated && dedicated.reserve > floor.bondFloor ? { ...floor, bondFloor: dedicated.reserve } : floor;
}

export function openBoard(ctx: Context, chains: Chains): BoardWorker | undefined {
  const { config, pool, enclave } = ctx;
  const raw = (config.env ?? process.env).SA_REPORT_BOARD;
  if (raw === undefined) return;
  const s = boardSettings(raw);
  if ("mode" in s) return enrollmentWorker(ctx, s, boardIdentity(chains, pool, s, enclave.composeHash), createGateway(s).login);
  const chain = boardChain(chains, pool, s, enclave.composeHash, boardFloor(config));
  return boardWorker(ctx, s, chain, createGateway(s), claudeMessages(config));
}

function exclusive(agentId: string, run: BoardWorker["run"]): BoardWorker {
  let busy = false;
  return {
    agentId,
    async run(req) {
      requireBoard(!busy, "Another board operation is in progress.");
      busy = true;
      try {
        return await run(boardRequest.parse(req));
      } catch (error) {
        if (error instanceof DeskError) throw error;
        throw new DeskError(409, "board_hold", "Board operation stopped. Check status and any outstanding allowance before proceeding.");
      } finally {
        busy = false;
      }
    },
  };
}

function checkRelease({ config, enclave, pool, store }: Context, s: BoardSettings | BoardIdentity) {
  requireBoard(!config.dev && config.operators.length === 1 && config.inviteOnly && config.paused && config.chainId === CHAIN_ID
    && enclave.mode === "tdx" && enclave.composeHash !== zeroHash,
    "The board needs a single operator and a paused invite-only measured desk.");
  const worker = dedicatedBoard(config.env ?? process.env);
  if (worker || pool.dedicated) {
    requireBoard(worker && !("mode" in s) && s.reservedOnly && worker.agentId === String(s.agentId) && isAddressEqual(worker.wallet, s.wallet)
      && pool.dedicated?.agentId === worker.agentId && isAddressEqual(pool.dedicated.wallet, worker.wallet), "Check the dedicated board assignment.");
    const agent = boardAgent(pool, s);
    requireBoard(agent.row.status === "idle" && !pool.rotating(worker.agentId) && !pool.ready(agent.row)
      && !store.agents.list().some((row) => row.agent_id !== worker.agentId
        && (BigInt(row.agent_id) === agent.id || row.wallet.toLowerCase() === worker.wallet.toLowerCase()))
      && !hasDeskWork(store, worker.agentId), "Finish the board wallet's outstanding desk work or rotation before assigning it.");
  }
  for (const address of [s.wallet, s.board, ...("poster" in s ? [s.poster] : [])]) {
    requireBoard(config.blockedWallets && config.blocked && ![...config.blockedWallets, ...config.blocked].some((w) => isAddressEqual(w, address)),
      "Check the board wallet policy.");
  }
}

function boardAgent(pool: AgentPool, s: BoardSettings | BoardIdentity) {
  const agentId = String(s.agentId);
  const agent = pool.get(agentId);
  requireBoard(agent && agent.id === BigInt(agentId) && isAddressEqual(agent.account.address, s.wallet)
    && agent.row.kind === "pool", "Check the dedicated board wallet.");
  return agent;
}

function hasDeskWork(store: Store, id: string) {
  return store.tasks.forAgent(id).some((t) => LIVE.includes(t.state)
    || (t.job_id !== null && (t.outcome === null || (t.state === "paid" && t.released_at === null)))
    || (t.state === "failed" && t.parent === null && t.engagement_id !== null && t.engagement_ended_at === null));
}

function idleAgent({ pool, pause, store }: Context, agent: Agent) {
  const ready = pool.dedicated ? pool.boardReady(agent.row) && !pool.ready(agent.row) : pool.ready(agent.row) && pause.state();
  requireBoard(agent.row.status === "idle" && ready && !hasDeskWork(store, String(agent.id)),
    "The board wallet must be ready and idle. Keep the desk paused unless it has a separate worker.");
}

const receiptSchema = z.strictObject({ enrolled: z.int().positive(), claimed: z.boolean() });

function identityReceipt({ config, enclave }: Context, s: BoardSettings | BoardIdentity, now: () => number) {
  const path = join(config.dataDir, "board-identity.sealed");
  const { agentId, wallet, board, name, origin, site, title } = s;
  const label = "board/identity/v1/" + digest(JSON.stringify({ chainId: CHAIN_ID, agentId, wallet, board, name, origin, site, title }));
  return {
    read() {
      const sealed = readBoardState(path);
      if (sealed === null) return null;
      const receipt = receiptSchema.parse(JSON.parse(enclave.sealer.open(sealed, label).toString()));
      requireBoard(!receipt.claimed && receipt.enrolled <= now(), "Check the enrollment receipt and its terms journal.");
      return receipt.enrolled;
    },
    save(enrolled: number, claimed: boolean) {
      const row = receiptSchema.parse({ enrolled, claimed });
      writeAtomic(path, enclave.sealer.seal(Buffer.from(JSON.stringify(row)), label));
    },
  };
}

export function enrollmentWorker(ctx: Context, s: BoardIdentity, chain: ReturnType<typeof boardIdentity>, login: Gateway["login"],
  now = () => Math.floor(Date.now() / 1000)): BoardWorker {
  checkRelease(ctx, s);
  const agentId = String(s.agentId);
  const receipt = identityReceipt(ctx, s, now);
  return exclusive(agentId, async (req) => {
    requireBoard(req.action === "status" || req.action === "enroll", "This release permits only board status and enrollment.");
    requireBoard(!lstatSync(join(ctx.config.dataDir, "board.sealed"), { throwIfNoEntry: false }), "An existing board journal needs its original release.");
    const agent = boardAgent(ctx.pool, s);
    await chain.checkChain();
    let enrolled = receipt.read();
    const verified = await chain.identity(agent).then(() => true, () => false);
    if (req.action === "enroll") {
      requireBoard(verified, "Check the board wallet and measured runtime.");
      idleAgent(ctx, agent);
      if (enrolled === null) {
        await login({ wallet: s.wallet, agentId: agent.id, name: s.name, sign: (message) => agent.account.signMessage({ message }) });
        enrolled = now();
        receipt.save(enrolled, false);
      }
    }
    return { mode: s.mode, agentId, wallet: s.wallet, name: s.name, verified, enrolled };
  });
}

export function boardWorker(ctx: Context, s: BoardSettings, chain: BoardChain,
  gateway: Gateway, api: MessagesApi, now = () => Math.floor(Date.now() / 1000)): BoardWorker {
  checkRelease(ctx, s);
  const { config, enclave, pool } = ctx;
  const agentId = String(s.agentId);
  const model = config.model.name;
  const reserve = reportReserve(model);
  requireBoard(config.model.apiKey && reserve <= BigInt(s.modelNanos), "Board work needs one metered report in budget.");
  const path = join(config.dataDir, "board.sealed");
  const label = "board/" + digest(JSON.stringify(s));
  function read(): Journal | null {
    const sealed = readBoardState(path);
    if (sealed === null) return null;
    return JSON.parse(enclave.sealer.open(sealed, label).toString());
  }
  const save = (journal: Journal) => writeAtomic(path, enclave.sealer.seal(Buffer.from(JSON.stringify(journal)), label));
  const bond = s.rewardMicro / 20;
  const receipt = identityReceipt(ctx, s, now);

  async function run(req: Request) {
    const existing = read();
    const journal: Journal = existing ?? { transactions: [] };
    const enrolled = journal.enrolled ?? null;
    const invalidTime = enrolled !== null && (!Number.isSafeInteger(enrolled) || enrolled <= 0 || enrolled > now());
    const agent = boardAgent(pool, s);
    await chain.checkChain();
    if (req.action === "status") {
      const row = journal.reservation ? await chain.job(journal.reservation.job).catch(() => null) : null;
      const verified = await chain.identity(agent).then(() => true, () => false);
      const paymentConfirmed = verified && !!row && row.status === 3 && row.worker === s.wallet
        && row.paramsHash === journal.report?.statement.paramsHash && row.deliverable === journal.report?.statement.reportHash;
      return {
        ...journal, enrolled, row, verified, paymentConfirmed, allowance: String(await chain.allowance()),
        settings: s, model, reserve: Number(reserve),
        ...(invalidTime && { enrollmentError: "Check the sealed enrollment time." }),
      };
    }

    async function send(call: Call) {
      const tx: Journal["transactions"][number] = { operation: call.operation, wei: "0" };
      await chain.send(agent!, call, (wei) => {
        const used = journal.transactions.reduce((sum, item) => sum + BigInt(item.wei), 0n);
        const limit = BigInt(s.gasWei);
        const keep = call.operation === "approve" ? limit * 2n / 3n : call.operation === "accept" ? limit / 3n : 0n;
        requireBoard(wei > 0n && used + wei + keep <= limit, "The board gas budget is too low for this transaction.");
        tx.wei = String(wei);
        journal.transactions.push(tx);
        save(journal);
      }, (hash) => {
        tx.hash = hash;
        save(journal);
      });
    }

    if (req.action === "revoke") {
      requireBoard(req.wallet === s.wallet && await chain.allowance() > 0n, "Check the wallet and outstanding board allowance.");
      await send({ operation: "revoke" });
      requireBoard(await chain.allowance() === 0n, "Verify outstanding allowance.");
      return { revoked: true, transactions: journal.transactions };
    }

    requireBoard(!invalidTime, "Check the sealed enrollment time.");
    idleAgent(ctx, agent);
    const evidenceHash = await chain.identity(agent);
    const login = () => gateway.login({ wallet: s.wallet, agentId: agent.id, name: s.name, sign: (message) => agent.account.signMessage({ message }) });
    if (req.action === "enroll") {
      if (enrolled === null) {
        // An existing journal always wins, including after an interrupted or failed job.
        const original = existing ? null : receipt.read();
        if (original === null) await login();
        journal.enrolled = original ?? now();
        save(journal);
        if (original !== null) receipt.save(original, true);
      }
      return { agentId, wallet: s.wallet, enrolled: journal.enrolled };
    }

    const report = journal.report;
    if ("reviewHash" in req) {
      requireBoard(report && req.reviewHash === report.reviewHash && req.job === report.statement.job
        && report.reviewHash === digest(JSON.stringify(report.statement)) && report.statement.reportHash === digest(report.text),
        "Review the complete report and approve its exact digest.");
    }

    const row = await chain.job(req.job);
    const same = () => report && report.statement.paramsHash === row.paramsHash && report.statement.deadline === row.deadline
      && report.statement.measurement === enclave.composeHash;
    requireBoard(!row.paused && row.deliverable === zeroHash, "The board is paused or work was already delivered.");
    if (req.action === "deliver") {
      requireBoard(report && same() && row.status === 1 && row.worker === s.wallet && row.locked === String(bond)
        && row.deadline > now() + 120 && await chain.allowance() === 0n, "Check acceptance, bond, allowance and time left.");
      const reportHash = report.statement.reportHash;
      const previous = journal.transactions.findLast((t) => t.operation === "deliver" && t.hash);
      requireBoard(!previous?.hash || await chain.reverted(previous.hash), "Check the existing delivery on chain.");
      if (!journal.uploaded) {
        const session = await login();
        requireBoard(row.deadline > now() + 120, "Time ran out before upload.");
        const upload = await session.report(req.job, report.text);
        requireBoard(upload.hash === reportHash, "The upload digest differs.");
        journal.uploaded = upload;
        save(journal);
      }
      requireBoard(journal.uploaded.hash === reportHash && row.deadline > now() + 60, "Check the upload and deadline.");
      await send({ operation: "deliver", job: req.job, reportHash });
      const result = await chain.job(req.job);
      requireBoard(result.worker === s.wallet && [2, 3].includes(result.status) && result.deliverable === reportHash, "Delivery has not been confirmed.");
      return { row: result, paymentConfirmed: result.status === 3, transactions: journal.transactions };
    }

    requireBoard(row.termsMatch, "The board fee or bond changed.");
    requireBoard(row.status === 0 && row.worker === zeroAddress && row.locked === "0" && row.deadline > now() + 1800,
      "Only open reports with at least half an hour left qualify.");
    if (req.action === "draft") await chain.funded();
    const info = await gateway.job(req.job);
    requireBoard(!info.reservedFor || info.reservedFor === s.name, "The job is reserved for another agent.");
    if (s.reservedOnly) {
      requireBoard(info.reservedFor === s.name && info.reservedUntil && info.reservedUntil > now() + 120,
        "Check the reservation name and remaining time.");
      requireBoard(row.deadline > now() + 48 * 3600, "A reserved report needs more than 48 hours left.");
    }
    requireBoard(info.paramsHash === row.paramsHash && info.deadline === row.deadline && info.reward === BigInt(s.rewardMicro),
      "The published brief and the on-chain job differ.");
    const fields = JSON.parse(info.params) as Record<string, string>;
    if (req.action === "inspect") return { row, untrusted: fields, enrolled, settings: s, model, reserve: Number(reserve) };
    requireBoard(enrolled !== null, "Confirm board enrollment before drafting or accepting work.");
    if (s.reservedOnly) {
      requireBoard(row.created >= enrolled && row.created <= now(), "Check the reserved job posting time against enrollment.");
    }

    if (req.action === "draft") {
      requireBoard(!journal.reservation && req.paramsHash === row.paramsHash, "Check the brief hash and the one-report reservation.");
      const brief = [fields.t, fields.d, fields.brief, fields.s].filter(Boolean).join("\n");
      validateReportInput(brief, req.source);
      journal.reservation = { job: req.job, paramsHash: row.paramsHash, modelNanos: Number(reserve) };
      save(journal);
      const { text, costNanos } = await writeReport({ brief, source: req.source, api, model, budgetNanos: reserve });
      const statement = {
        format: "shipped-agents/board/v1", chainId: CHAIN_ID, board: s.board, job: req.job, poster: s.poster, houseFunded: row.houseFunded,
        agentId: s.agentId, wallet: s.wallet, measurement: enclave.composeHash, evidenceHash, paramsHash: row.paramsHash,
        deadline: row.deadline, rewardMicro: s.rewardMicro, bondMicro: bond, feeMicro: bond, totalMicro: s.rewardMicro + bond,
        sourceHash: digest(req.source), reportHash: digest(text), model, costNanos: Number(costNanos),
      };
      const reviewHash = digest(JSON.stringify(statement));
      const proof = await enclave.attest(reviewHash);
      requireBoard(proof.type === "tdx" && proof.quote && proof.attestation, "Missing report attestation.");
      journal.report = { text, statement, reviewHash, proof };
      save(journal);
      return journal.report;
    }

    requireBoard(report && same() && row.houseFunded === report.statement.houseFunded && report.statement.evidenceHash === evidenceHash && journal.transactions.length === 0,
      "Check the reviewed runtime and any existing transactions.");
    await chain.funded();
    const session = await login();
    const ticket = await session.ticket(req.job);
    requireBoard(ticket.deadline > BigInt(now() + 120) && ticket.deadline <= BigInt(row.deadline), "Ticket window too short or invalid.");
    await chain.funded();
    const reservationCurrent = async () => {
      if (!s.reservedOnly) return true;
      const latest = await gateway.job(req.job).catch(() => null);
      return latest?.reservedFor === s.name && latest.reservedUntil === info.reservedUntil
        && (latest.reservedUntil ?? 0) > now() + 120 && latest.deadline === row.deadline
        && row.deadline > now() + 48 * 3600 && latest.paramsHash === row.paramsHash && latest.reward === info.reward;
    };
    const jobCurrent = async () => {
      const latest = await chain.job(req.job);
      return !latest.paused && latest.termsMatch && latest.houseFunded === row.houseFunded && latest.paramsHash === row.paramsHash
        && latest.status === 0 && latest.worker === zeroAddress && latest.locked === "0" && latest.deliverable === zeroHash
        && latest.created === row.created && latest.deadline === row.deadline;
    };
    requireBoard(await jobCurrent() && await reservationCurrent() && ticket.deadline > BigInt(now() + 120),
      "Check the job, reservation and ticket before approving the bond.");
    await send({ operation: "approve" });
    requireBoard(await chain.allowance() === BigInt(bond) && ticket.deadline > BigInt(now() + 30),
      "Check the bond allowance and ticket expiry. Revoke any residual approval.");
    requireBoard(await jobCurrent() && await reservationCurrent() && ticket.deadline > BigInt(now() + 30),
      "Terms or reservation changed. Revoke the allowance.");
    await send({ operation: "accept", job: req.job, ticket });
    const result = await chain.job(req.job);
    requireBoard(result.status === 1 && result.worker === s.wallet && result.locked === String(bond)
      && await chain.allowance() === 0n, "Check acceptance and remaining allowance on chain.");
    return { row: result, transactions: journal.transactions };
  }

  const worker = exclusive(agentId, run);
  if (pool.dedicated) {
    const target = () => {
      const agent = boardAgent(pool, s);
      const other = pool.pick("pool");
      if (!pool.boardReady(agent.row) || pool.ready(agent.row) || hasDeskWork(ctx.store, agentId)
        || !other || other.id === agent.id || isAddressEqual(other.account.address, s.wallet) || !pool.ready(other.row)) return null;
      return `${other.id}:${other.account.address}`;
    };
    worker.canResume = async (funded) => {
      try {
        const selected = target();
        const journal = read();
        const enrolled = journal?.enrolled;
        if (!selected || !enrolled || !Number.isSafeInteger(enrolled) || enrolled < 1 || enrolled > now()) return false;
        await chain.identity(boardAgent(pool, s));
        if (journal.reservation) {
          const job = await chain.job(journal.reservation.job);
          if (job.paramsHash !== journal.reservation.paramsHash || job.paused || !job.termsMatch) return false;
          if (job.status === 0) await chain.funded();
          else if (job.worker !== s.wallet || ![1, 2, 3].includes(job.status) || await chain.allowance() !== 0n) return false;
        } else await chain.funded();
        return await funded() && selected === target() && JSON.stringify(journal) === JSON.stringify(read());
      } catch {
        throw new DeskError(409, "board_hold", "Verify the board journal, identity, balances and allowance before resuming.");
      }
    };
  }
  return worker;
}
