import { encodeFunctionData, isAddressEqual, keccak256, stringToBytes, zeroAddress, zeroHash, type Address, type Hash } from "viem";
import { z } from "zod";
import { gasFee, MIN_GAS, type Agent, type AgentPool } from "../agents.ts";
import { CHAIN_ID, sendGas, SendError, submit, type Chains } from "../chain.ts";
import type { Config } from "../config.ts";
import type { Enclave } from "../enclave.ts";
import { DeskError } from "../errors.ts";
import { boardKeeps, poolGas } from "../funding.ts";
import { spending } from "../gas.ts";
import type { Books } from "../ledger.ts";
import type { Pause } from "../pause.ts";
import type { Store } from "../store.ts";
import { boardIdentity, boardWallet } from "./chain.ts";
import { board, requireBoard, zeniJob as reader } from "./contract.ts";
import { boardFleet } from "./fleet.ts";
import { createStockLogin, stockListings } from "./gateway.ts";
import { readStockJob, stockAbi, stockBoard, stockTokens, type StockJob } from "./stock-chain.ts";
import { StockApplicationRefused } from "./stock-gateway.ts";
import { mayLand } from "./settle.ts";
import { readStockJournal, stockLabel, type Application, type Journal } from "./stock-journal.ts";
import { hasDeskWork, withBoardLock } from "./worker.ts";

const agentId = String(reader.agentId);
const job = z.int().positive();
const send = z.literal(true).optional();
const quote = z.string().regex(/^0x[0-9a-f]{64}$/).transform(v => v as Hash);
const text = (min: number, max: number) => z.string().min(min).max(max)
  .refine(v => v.isWellFormed() && v.trim() === v && !/[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Cf}]/u.test(v));

export const stockRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({ action: z.literal("status"), job: job.optional() }),
  z.strictObject({ action: z.literal("eligibility"), send }),
  z.strictObject({ action: z.literal("confirm"), statement: text(1, 2048), ownerConfirmed: z.literal(true), send }),
  z.strictObject({ action: z.literal("join"), send }),
  z.strictObject({ action: z.literal("apply"), job, quote, note: text(1, 300), send }),
  z.strictObject({ action: z.literal("deliver"), job, quote, report: text(20, 8000), send }),
  z.strictObject({ action: z.literal("claim"), job, quote, send }),
]);
export type StockRequest = z.infer<typeof stockRequest>;

interface Context {
  config: Config;
  enclave: Enclave;
  pool: AgentPool;
  store: Store;
  pause: Pause;
  books: Books;
  resumed(): boolean;
}

const digest = (s: string) => keccak256(stringToBytes(s));

function terms(id: number, row: StockJob) {
  const { poster, token, amount, deadline, reviewWindow, terms } = row;
  const symbol = Object.entries(stockTokens).find(([, address]) => isAddressEqual(address, token))?.[0];
  requireBoard(symbol && amount > 0n && terms !== zeroHash && reviewWindow > 0 && reviewWindow <= 72 * 3600,
    "Check the stock reward and review window.");
  const offer = { chainId: CHAIN_ID, contract: stockBoard, job: id, poster, token, symbol, amount: String(amount), deadline, reviewWindow, terms };
  return { ...offer, quote: digest(JSON.stringify(offer)) };
}

function canSend(action: "deliver" | "claim", row: StockJob, report: Hash, now: number) {
  requireBoard(isAddressEqual(row.worker, reader.wallet) && !row.rejectedAt && !row.disputedAt,
    "Check the stock assignment and any rejection or dispute.");
  if (action === "deliver") {
    requireBoard(row.status === 2 && !row.deliveredAt && row.delivery === zeroHash && row.deadline > Math.max(row.at, now) + 120,
      "Only an assigned, undelivered job with time remaining can be delivered.");
    return;
  }
  requireBoard(row.status === 3 && row.delivery === report && row.deliveredAt > 0
    && row.deliveredAt + row.reviewWindow < Math.min(row.at, now), "Wait for the stock report's review window to close.");
}

export function openStock(ctx: Context, chains: Chains, {
  now = () => Math.floor(Date.now() / 1000),
  request = fetch,
  identity = (agent: Agent) => boardIdentity(chains, ctx.pool, reader, ctx.enclave.composeHash).identity(agent),
  read = (job: number) => readStockJob(chains, job, now()),
  login = createStockLogin({ origin: reader.origin, site: "tokyofuturo.xyz", title: "Tokyo Futuro", board, now, fetch: request }),
  broadcast = submit,
} = {}) {
  const { config, pool, enclave, store, books, pause } = ctx;
  const { db } = store;
  const { wallet } = reader;
  db.exec("create table if not exists board_stock (agent integer primary key, sealed blob not null)");
  function save(journal: Journal) {
    const sealed = enclave.sealer.seal(Buffer.from(JSON.stringify(journal)), stockLabel);
    db.prepare("insert into board_stock values (?, ?) on conflict(agent) do update set sealed = excluded.sealed").run(reader.agentId, sealed);
  }

  const released = () => requireBoard(ctx.resumed(), "Finish the fleet release and resume hiring before sending stock requests.");
  async function run(req: StockRequest) {
    if ("send" in req && req.send) released();
    const fleet = boardFleet((config.env ?? process.env).SA_REPORT_BOARD);
    requireBoard(fleet && fleet.origin === reader.origin && fleet.site === "tokyofuturo.xyz" && fleet.title === "Tokyo Futuro"
      && config.operators.length === 1 && config.paused && !config.dev && !pool.dedicated && config.chainId === CHAIN_ID
      && chains.chain.id === CHAIN_ID && enclave.mode === "tdx" && enclave.composeHash !== zeroHash, "Stock work needs the measured Tokyo pool desk.");
    const known = fleet.signedIn.find(a => a.agentId === reader.agentId);
    requireBoard(known && known.name === reader.name && isAddressEqual(known.wallet, wallet) && known.enrolled <= now(),
      "Check the Reader's existing Tokyo enrollment.");
    const agent = pool.get(agentId);
    requireBoard(agent && agent.id === BigInt(reader.agentId) && isAddressEqual(agent.account.address, wallet)
      && agent.row.kind === "pool" && agent.row.status !== "retired", "Check the stock Reader's wallet.");
    const permitted = (...addresses: Address[]) => requireBoard(config.blockedWallets && config.blocked
      && ![...config.blockedWallets, ...config.blocked].some(a => addresses.some(b => isAddressEqual(a, b))), "Check the stock wallet policy.");
    permitted(wallet, stockBoard);
    await identity(agent);
    const { journal } = readStockJournal(db, enclave.sealer);
    const ready = () => {
      released();
      const current = pool.get(agentId);
      requireBoard(pause.state() && current?.row.status === "idle" && pool.ready(current.row)
        && isAddressEqual(current.account.address, wallet) && !pool.rotating(agentId) && !hasDeskWork(store, agentId),
        "Keep new hires paused and wait for Reader work to finish.");
    };
    const session = async () => {
      ready();
      const api = await login({ wallet, agentId: agent.id, name: reader.name, sign: message => {
        ready();
        return agent.account.signMessage({ message });
      } });
      ready();
      return api;
    };

    if (req.action === "list") return stockListings(request, now());
    if (req.action === "status") {
      const state = { agentId, wallet, joinedAt: journal.joinedAt ?? null, confirmed: journal.confirmed ?? null, active: journal.active ?? null };
      if (!req.job) return state;
      const { block, value } = await read(req.job);
      const application = journal.applications[req.job];
      return { ...state, block: String(block), ...terms(req.job, value), status: value.status, worker: value.worker,
        deliveredAt: value.deliveredAt, delivery: value.delivery, payment: value.payment, application: application ?? null };
    }

    const { action, send } = req;
    if (!("job" in req)) {
      if (!send) return { action, sent: false, agentId, wallet };
      const api = await session();
      if (req.action === "eligibility") return { agentId, wallet, ...await api.eligibility() };
      if (req.action === "confirm") {
        await api.confirm(req.statement);
        journal.confirmed = digest(req.statement);
      } else {
        await api.join();
        journal.joinedAt = now();
      }
      save(journal);
      return { action, sent: true, agentId, wallet };
    }

    const { job, quote } = req;
    const reserve = (fee: bigint) => {
      const keep = boardKeeps(config, store, books, agentId);
      const floor = keep.pooled ? 0n : poolGas(keep.bonds || 1n, fee);
      return floor > MIN_GAS ? floor : MIN_GAS;
    };
    const snapshot = async () => {
      const { value } = await read(job);
      requireBoard(terms(job, value).quote === quote, "Review the stock job's exact terms again.");
      permitted(value.poster, value.token);
      requireBoard(!pool.all().some(a => isAddressEqual(a.account.address, value.poster)), "Do not apply to a fleet job.");
      return value;
    };
    const row = await snapshot();
    const application = journal.applications[job];
    if (req.action === "apply") {
      requireBoard(journal.joinedAt, "Join the regular Tokyo desks before applying.");
      requireBoard(journal.confirmed, "Check the owner's stock eligibility confirmation before applying.");
      requireBoard(row.status === 1 && row.worker === zeroAddress && row.deadline > Math.max(row.at, now()) + 120,
        "The stock job is no longer open.");
      if (journal.active && journal.active !== job) {
        const { value: previous } = await read(journal.active);
        requireBoard(previous.status === 6 || previous.status === 7 ||
          (previous.worker !== zeroAddress && !isAddressEqual(previous.worker, wallet)) ||
          (previous.status === 1 && previous.deadline <= previous.at), "Wait for the outstanding stock application.");
      }
      if (!send || application?.acknowledged) return { action, job, sent: false, applied: application?.acknowledged ?? false };
      const api = await session();
      if (application) {
        requireBoard(application.quote === quote && await api.role(job) === "applicant", "Reconcile the previous application with Tokyo.");
        application.acknowledged = true;
        save(journal);
        return { action, job, sent: false, applied: true };
      }
      const [fresh, fee, funds] = await Promise.all([snapshot(), gasFee(chains.reads), chains.reads.getBalance({ address: wallet })]);
      requireBoard(fee > 0n && funds >= reserve(fee) + BigInt(fleet.gasWei), "Fund the stock gas budget above the desk reserve before applying.");
      requireBoard(fresh.status === 1 && fresh.worker === zeroAddress && fresh.deadline > Math.max(fresh.at, now()) + 120,
        "The stock job closed during sign-in.");
      ready();
      // Record the attempt first. A lost reply must not send a second application.
      journal.active = job;
      const pending: Application = { job, quote, acknowledged: false, transactions: [] };
      journal.applications[job] = pending;
      save(journal);
      try {
        await api.apply(job, req.note);
      } catch (error) {
        if (error instanceof StockApplicationRefused) {
          delete journal.applications[job];
          delete journal.active;
          save(journal);
        }
        throw error;
      }
      pending.acknowledged = true;
      save(journal);
      return { action, job, sent: true, applied: true };
    }

    requireBoard(application && application.quote === quote && journal.active === job, "No matching stock application for this Reader.");
    const report = req.action === "deliver" ? digest(req.report) : application.report;
    requireBoard(report && (!application.report || application.report === report), "Check the recorded stock report.");
    canSend(req.action, row, report, now());
    const last = application.transactions.at(-1);
    if (last && !last.refused && last.nonce >= row.nonce) {
      const watcher = boardWallet(chains, wallet, () => boardKeeps(config, store, books, agentId));
      requireBoard(last.nonce === row.nonce && now() - last.at > 120
        && !await mayLand({ ...last, operation: last.action }, watcher, now()), "Check the pending stock transaction before retrying.");
    }
    const id = BigInt(job);
    const data = req.action === "deliver"
      ? encodeFunctionData({ abi: stockAbi, functionName: "deliver", args: [id, report] })
      : encodeFunctionData({ abi: stockAbi, functionName: "claim", args: [id] });
    const { reads } = chains;
    const [estimate, price, fee, balance, nonce] = await Promise.all([
      reads.estimateGas({ account: wallet, to: stockBoard, data }), reads.getGasPrice(), gasFee(reads),
      reads.getBalance({ address: wallet }), reads.getTransactionCount({ address: wallet, blockTag: "pending" }),
    ]);
    const gas = sendGas(estimate);
    const gasPrice = sendGas(price);
    const cost = gas * gasPrice;
    const used = application.transactions.reduce((sum, tx) => tx.refused ? sum : sum + BigInt(tx.wei), 0n);
    const needed = req.action === "deliver" ? 2n * cost : cost;
    requireBoard(nonce === row.nonce && fee > 0n && cost > 0n && used + needed <= BigInt(fleet.gasWei)
      && balance >= needed + reserve(fee), "Check the Reader's nonce, stock gas budget and desk reserve.");
    if (!send) return { action, job, report, gasWei: String(cost), sent: false };

    if (req.action === "deliver" && !application.uploaded) {
      const api = await session();
      canSend("deliver", await snapshot(), report, now());
      ready();
      application.report = report;
      save(journal);
      await api.deliver(job, req.report);
      application.uploaded = true;
      save(journal);
    }
    const fresh = await snapshot();
    canSend(req.action, fresh, report, now());
    requireBoard(fresh.nonce === nonce && await reads.getTransactionCount({ address: wallet, blockTag: "pending" }) === nonce,
      "The Reader's nonce changed before submission.");
    ready();
    const writer = chains.writer(agent.account);
    requireBoard(writer.chain?.id === CHAIN_ID, "Wrong chain for stock work.");
    const hash = await spending({ purpose: "job", agentId }, () =>
      broadcast(writer, agent.account, { to: stockBoard, data, gas, gasPrice, type: "legacy" }, (hash, signedNonce) => {
        ready();
        requireBoard(signedNonce === nonce, "Stock transaction nonce changed.");
        application.transactions.push({ action: req.action, hash, nonce, at: now(), wei: String(cost) });
        save(journal);
      })).catch((error: unknown) => {
      const tx = application.transactions.at(-1);
      if (tx && tx !== last && error instanceof SendError && error.code === "rejected" && error.hash === tx.hash) {
        tx.refused = true;
        save(journal);
      }
      throw error;
    });
    try {
      const receipt = await reads.waitForTransactionReceipt({ hash, confirmations: 2, timeout: 90_000 });
      requireBoard(receipt.status === "success" && receipt.transactionHash === hash, "Check the stock transaction receipt.");
      const { block, value } = await read(job);
      requireBoard(block >= receipt.blockNumber && terms(job, value).quote === quote && isAddressEqual(value.worker, wallet)
        && value.delivery === report && ((action === "deliver" && value.status === 3) || (value.status === 6 && value.payment)),
        "Check the delivery or payment on the stock board.");
      return { action, job, sent: true, hash, payment: value.payment };
    } catch {
      throw new DeskError(409, "board_hold", "A stock transaction was sent. Check its receipt and the job before retrying.", null, { hash });
    }
  }

  return async (input: StockRequest): Promise<object> => withBoardLock(agentId, async () => {
    try {
      return await run(stockRequest.parse(input));
    } catch (error) {
      if (error instanceof DeskError) {
        if (error.code === "readers_disagree" || error.code === "two_readers") {
          throw new DeskError(409, "board_hold", "Check the stock journal and retry the status check with two current, agreeing readers.");
        }
        throw error;
      }
      throw new DeskError(409, "board_hold", "Check the stock job and recorded attempts before retrying.");
    }
  });
}
