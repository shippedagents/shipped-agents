import { encodeFunctionData, erc20Abi, formatUnits, isAddressEqual, keccak256, parseAbi, zeroHash, type Address, type Hash, type PublicClient } from "viem";
import { gasFee, MIN_GAS, type Agent, type AgentPool } from "../agents.ts";
import { CHAIN_ID, SendError, sendGas, submit, USDG, type Chains } from "../chain.ts";
import type { Config } from "../config.ts";
import type { Enclave } from "../enclave.ts";
import { DeskError } from "../errors.ts";
import { boardKeeps, poolGas } from "../funding.ts";
import { spending } from "../gas.ts";
import type { Books } from "../ledger.ts";
import type { Pause } from "../pause.ts";
import { agreed } from "../pinned/holdings.ts";
import type { Store } from "../store.ts";
import { boardIdentity } from "./chain.ts";
import { abi, board, codeHash, requireBoard, zeniJob as job } from "./contract.ts";
import { boardFleet } from "./fleet.ts";
import { orderHash, otcRequest, postOffer, readWant, seaport, type OtcRequest } from "./otc-wire.ts";
import { readersOf } from "./witness.ts";
import { hasDeskWork, withBoardLock } from "./worker.ts";

export { otcRequest, type OtcRequest };

const agentId = String(job.agentId);
const label = "board/otc/v1/" + job.wallet + "/" + job.id;
const port = parseAbi([
  "function getCounter(address) view returns (uint256)",
  "function getOrderStatus(bytes32) view returns (bool,bool,uint256,uint256)",
]);
const seaportCode = "0x95809b70c9659c30188db5fdd87103e24b1a55379af8c851fca393aba0224a00";
/** The code hashes a reading must find: the board's, Seaport's and the token's. Tests stand in their own. */
const CODES = { board: codeHash, seaport: seaportCode, token: job.tokenCode } as { board: Hash; seaport: Hash; token: Hash };
const gasCap = 10_000_000_000_000n;

interface Offer {
  wantId: Hash;
  buyer: Address;
  price: string;
  totalMicro: string;
  expiry: number;
  hash: Hash;
  posted: boolean;
}

interface Journal {
  offer?: Offer;
  transactions: { action: "approve" | "revoke"; hash: Hash; nonce: number; gasCost: string; order?: Hash; refused?: true }[];
}

interface Context {
  config: Config;
  enclave: Enclave;
  pool: AgentPool;
  store: Store;
  pause: Pause;
  books: Books;
}

/** The job, Seaport and the Reader's balances as one reader sees them at one block, refused unless the contracts and job are the agreed ones. */
export async function sample(r: PublicClient, blockNumber: bigint, recorded?: Offer, codes = CODES) {
  const { wallet, token } = job;
  const zeni = { address: token, abi: erc20Abi, blockNumber } as const;
  const sp = { address: seaport, abi: port, blockNumber } as const;
  const [block, bc, sc, zc, row, counter, status, allowance, bondAllowance, balance, usdg, nonce] = await Promise.all([
    r.getBlock({ blockNumber }), r.getCode({ address: board, blockNumber }), r.getCode({ address: seaport, blockNumber }),
    r.getCode({ address: token, blockNumber }), r.readContract({ address: board, abi, functionName: "jobOf", args: [BigInt(job.id)], blockNumber }),
    r.readContract({ ...sp, functionName: "getCounter", args: [wallet] }),
    recorded ? r.readContract({ ...sp, functionName: "getOrderStatus", args: [recorded.hash] }) : null,
    r.readContract({ ...zeni, functionName: "allowance", args: [wallet, seaport] }),
    r.readContract({ ...zeni, functionName: "allowance", args: [wallet, board] }),
    r.readContract({ ...zeni, functionName: "balanceOf", args: [wallet] }),
    r.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [wallet], blockNumber }),
    r.getTransactionCount({ address: wallet, blockNumber }),
  ]);
  requireBoard(block.hash && block.number === blockNumber && bc && keccak256(bc) === codes.board &&
    sc && keccak256(sc) === codes.seaport && zc && keccak256(zc) === codes.token, "Unrecognized OTC contracts.");
  const [poster, worker, reward, , created, deadline, delivered, kind, state, params, report, asset] = row;
  requireBoard(isAddressEqual(poster, job.poster) && params === job.paramsHash && reward === job.reward
    && created === BigInt(job.created) && deadline === BigInt(job.deadline) && kind === 255 && isAddressEqual(asset, token),
    "The job differs from the agreed ZENI assignment.");
  const paid = state === 3 && delivered > 0n && report !== zeroHash && isAddressEqual(worker, wallet);
  return { hash: block.hash, at: Number(block.timestamp), paid, state, counter, status, allowance, bondAllowance, balance, usdg, nonce };
}
type Snapshot = Awaited<ReturnType<typeof sample>>;

function progress(at: Snapshot, offer?: Offer) {
  if (!offer) return null;
  requireBoard(at.status, "Missing Seaport order status.");
  const [, cancelled, filled, size] = at.status;
  requireBoard(filled <= size, "Check the Seaport fill fraction.");
  const sold = filled === 0n ? 0n : job.reward * filled / size;
  const paid = filled === 0n ? 0n : BigInt(offer.totalMicro) * filled / size;
  const expired = offer.expiry <= at.at;
  return {
    ...offer, cancelled, expired, soldZENI: formatUnits(sold, job.decimals), proceedsUSDG: formatUnits(paid, 6),
    state: sold === job.reward ? "filled" : sold > 0n ? "partial" : cancelled ? "cancelled" : expired ? "expired" :
      at.allowance === 0n ? "unapproved" : offer.posted ? "posted" : "unconfirmed",
  };
}

export function openOtc({ config, enclave, pool, store, books, pause }: Context, chains: Chains,
  { request = fetch, now = () => Math.floor(Date.now() / 1000),
    identity = (agent: Agent) => boardIdentity(chains, pool, job, enclave.composeHash).identity(agent),
    read = (offer?: Offer) => agreed(readersOf(chains.urls), CHAIN_ID, now(), (r, block) => sample(r, block, offer)),
    broadcast = submit,
  } = {}) {
  const { wallet, token, reward } = job;
  const { reads } = chains;
  const { db } = store;
  db.exec("create table if not exists board_offers (job integer primary key, sealed blob not null)");
  function load(): Journal {
    const row = db.prepare("select sealed from board_offers where job = ?").get(job.id);
    return row ? JSON.parse(enclave.sealer.open(Buffer.from(row.sealed as Uint8Array), label).toString()) : { transactions: [] };
  }
  function save(journal: Journal) {
    const bytes = enclave.sealer.seal(Buffer.from(JSON.stringify(journal)), label);
    db.prepare("insert into board_offers values (?, ?) on conflict(job) do update set sealed = excluded.sealed").run(job.id, bytes);
  }

  async function run(req: OtcRequest) {
    const fleet = boardFleet((config.env ?? process.env).SA_REPORT_BOARD);
    const book = config.otcUrl;
    requireBoard(book, "Set SA_OTC_URL, sealed in SA_PINNED, to the buyer's order book.");
    requireBoard(fleet && fleet.origin === job.origin && isAddressEqual(fleet.poster, job.poster) && config.chainId === CHAIN_ID
      && config.operators.length === 1 && !config.dev && config.paused && enclave.mode === "tdx" && enclave.composeHash !== zeroHash,
      "OTC needs the measured Tokyo desk.");
    const agent = pool.get(agentId);
    requireBoard(agent && agent.id === BigInt(job.agentId) && isAddressEqual(agent.account.address, wallet)
      && agent.row.kind === "pool" && agent.row.status !== "retired", "Check the Reader's wallet.");
    const { account } = agent;
    await identity(agent);
    const journal = load();
    const previous = journal.offer;
    const snapshot = () => read(previous);
    const { block, value: at } = await snapshot();
    const offer = progress(at, previous);
    const last = journal.transactions.at(-1);
    const pending = last && !last.refused && last.nonce >= at.nonce;
    if (req.action === "status") {
      return {
        job: job.id, agentId, wallet, block: String(block), status: at.state, paid: at.paid, offer,
        zeni: formatUnits(at.balance, job.decimals), usdg: formatUnits(at.usdg, 6), allowanceZENI: formatUnits(at.allowance, job.decimals),
        pending: pending ? last.hash : null, transactions: journal.transactions,
      };
    }

    const ready = () => {
      const current = pool.get(agentId);
      requireBoard(pause.state() && current?.row.status === "idle" && isAddressEqual(current.account.address, wallet)
        && pool.ready(current.row) && !pool.rotating(agentId) && !hasDeskWork(store, agentId),
        "Pause new hires and wait for Reader work to finish before sending.");
    };
    const send = req.send === true;
    if (send) ready();
    requireBoard(!pending, "Check the pending Seaport transaction before continuing.");

    async function approve(amount: bigint, order?: Hash) {
      const data = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [seaport, amount] });
      const [estimate, price, fee, balance, nonce, simulation] = await Promise.all([
        reads.estimateGas({ account: wallet, to: token, data }), reads.getGasPrice(), gasFee(reads), reads.getBalance({ address: wallet }),
        reads.getTransactionCount({ address: wallet, blockTag: "pending" }),
        reads.simulateContract({ address: token, abi: erc20Abi, account: wallet, functionName: "approve", args: [seaport, amount] }),
      ]);
      const gas = sendGas(estimate);
      const gasPrice = sendGas(price);
      const cost = gas * gasPrice;
      const used = journal.transactions.reduce((sum, tx) => tx.refused ? sum : sum + BigInt(tx.gasCost), 0n);
      const keep = boardKeeps(config, store, books, agentId);
      const floor = keep.pooled ? 0n : poolGas(keep.bonds || 1n, fee);
      const needed = amount === 0n ? cost : cost * 2n;
      requireBoard(simulation.result === true && nonce === at.nonce && cost > 0n && fee > 0n && used + needed <= gasCap
        && balance >= needed + (floor > MIN_GAS ? floor : MIN_GAS), "Check the Reader's nonce, allowance simulation and gas reserve.");
      if (!send) return { gasWei: String(cost), sent: false };
      ready();
      const writes = chains.writer(account);
      requireBoard(writes.chain?.id === CHAIN_ID, "Wrong chain for Seaport approval.");
      const hash = await spending({ purpose: "sale", agentId }, () =>
        broadcast(writes, account, { to: token, data, gas, gasPrice, type: "legacy" }, (hash, nonce) => {
          journal.transactions.push({ action: amount ? "approve" : "revoke", hash, nonce, gasCost: String(cost), order });
          save(journal);
        })).catch((error: unknown) => {
        const tx = journal.transactions.at(-1);
        if (tx && tx !== last && error instanceof SendError && error.code === "rejected" && error.hash === tx.hash) {
          tx.refused = true;
          save(journal);
        }
        throw error;
      });
      const receipt = await reads.waitForTransactionReceipt({ hash, confirmations: 2, timeout: 90_000 });
      requireBoard(receipt.status === "success" && receipt.transactionHash === hash, "Check the Seaport approval receipt.");
      const after = await snapshot();
      requireBoard(after.block >= receipt.blockNumber && after.value.allowance === amount && after.value.nonce === nonce + 1,
        "Check the Reader's Seaport allowance and nonce on both readers.");
      return { hash, sent: true, gasWei: String(cost) };
    }

    if (req.action === "revoke") {
      if (at.allowance === 0n) return { sent: false, allowanceZENI: "0" };
      return { previousAllowanceZENI: formatUnits(at.allowance, job.decimals), ...await approve(0n) };
    }

    requireBoard(at.paid && at.balance >= reward + job.bond && at.bondAllowance === 0n,
      "Wait for job 20396 to pay the Reader and return the bond.");
    requireBoard(config.blockedWallets && config.blocked && ![...config.blockedWallets, ...config.blocked]
      .some((a) => [wallet, token, USDG, seaport, req.buyer].some((w) => isAddressEqual(a, w)))
      && !pool.all().some((a) => isAddressEqual(a.account.address, req.buyer)), "Check the OTC wallet policy.");
    requireBoard(!offer || (offer.soldZENI === "0" && offer.expired),
      "An OTC order already exists. Check its fills. A revoke stops further fills at any time; a new offer waits until this one expires unsold.");
    const terms = await readWant(req, Math.max(at.at, now()), request, book);
    const hash = orderHash(terms, at.counter);
    const plan = {
      wantId: req.wantId, buyer: req.buyer, buyerSigned: terms.buyerSigned, expiry: terms.expiry, orderHash: hash,
      zeni: formatUnits(reward, job.decimals), price: req.price, totalUSDG: formatUnits(terms.total, 6),
    };
    requireBoard(at.allowance === 0n || (at.allowance === reward && last?.action === "approve" && !last.refused && last.order === hash),
      "Revoke the previous Seaport allowance before making an offer.");
    const approval = at.allowance === 0n ? await approve(reward, hash) : null;
    if (!send) return { ...plan, approval, posted: false };

    const latest = (await snapshot()).value;
    requireBoard(latest.paid && latest.balance >= reward + job.bond && latest.allowance === reward && latest.bondAllowance === 0n
      && latest.counter === at.counter && (!offer || (latest.status?.[2] === 0n && latest.at >= offer.expiry))
      && terms.expiry > Math.max(now(), latest.at) + 30, "Check payment, counter, expiry and allowance before posting.");
    ready();
    // A lost response can mean the buyer has the signature. Wait out this order even after a crash or a failed POST.
    journal.offer = { wantId: req.wantId, buyer: req.buyer, expiry: terms.expiry, price: req.price, totalMicro: String(terms.total), hash, posted: false };
    save(journal);
    await postOffer(terms, at.counter, account, request, book);
    journal.offer.posted = true;
    save(journal);
    return { ...plan, approval, posted: true };
  }

  return async (input: OtcRequest): Promise<object> => withBoardLock(agentId, async () => {
    try {
      return await run(otcRequest.parse(input));
    } catch (error) {
      if (error instanceof DeskError) throw error;
      throw new DeskError(409, "board_hold", "OTC operation stopped. Check the order status and allowance before retrying.");
    }
  });
}

/** The manual seller, on a desk that takes board work by hand only: none beside SA_BOARD_AUTO or without a board. */
export function otcSeller(ctx: Context, chains: Chains, board: unknown, boardAuto: unknown) {
  return board && !boardAuto ? openOtc(ctx, chains) : undefined;
}
