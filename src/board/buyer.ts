import { encodeFunctionData, erc20Abi, formatUnits, isAddressEqual, keccak256, parseUnits, stringToBytes, toHex, zeroHash, type Address, type Hash, type Hex } from "viem";
import { z } from "zod";
import { gasFee, MIN_GAS, type Agent } from "../agents.ts";
import { CHAIN_ID, sendGas, SendError, submit, USDG, type Chains } from "../chain.ts";
import { DeskError } from "../errors.ts";
import { boardKeeps, boardWalletFloor, poolGas } from "../funding.ts";
import { spending } from "../gas.ts";
import { readActivation, saveActivation } from "./buyer-activation.ts";
import { readBuyer, readExposure, readSettlement, type BuyerState } from "./buyer-chain.ts";
import { buyerLabel, readBuyerJournal, type Journal, type Transaction } from "./buyer-journal.ts";
import { alreadyListed, createWant, publishWant, readOffer, reportFill, verifySimulation } from "./buyer-wire.ts";
import { boardIdentity, boardWallet } from "./chain.ts";
import { requireBoard, zeniJob as reader } from "./contract.ts";
import { boardFleet } from "./fleet.ts";
import { addresses, seaport } from "./otc-wire.ts";
import { stockTokens } from "./stock-chain.ts";
import { readStockJournal } from "./stock-journal.ts";
import type { openStock } from "./stock.ts";
import { hasDeskWork, withBoardLock } from "./worker.ts";

const { wallet } = reader;
const agentId = String(reader.agentId);
const lot = 10n ** 15n;
const send = z.literal(true).optional();
const hash = z.string().regex(/^0x[0-9a-f]{64}$/).refine(h => h !== zeroHash).transform(h => h as Hash);
const city = new Set([
  "0x373c21ac24cbe265af3e977cea30f0b0fc5f3dac", "0xbc31e3d43ceb093f25d89eb088b301dd14225916",
  "0xf16fbb105c59fdc9d8a86066599e56fadcbb715e", "0x4deed6e963e95363ccd80dad18eb4ef64b208e59",
  "0xe7560e17b61bd15af50f68467647f860205d485b",
]);

const limits = {
  seller: addresses, send,
  maxUSDG: z.string().regex(/^(0(\.\d{1,6})?|1(\.0{1,6})?)$/).refine(v => /[1-9]/.test(v)),
  gasWei: z.string().regex(/^[1-9]\d{0,13}$/).refine(v => BigInt(v) <= 50_000_000_000_000n),
};

export const buyerRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("status") }),
  z.strictObject({ action: z.literal("activate"), ...limits, wallet: z.literal(wallet), scope: z.literal("buy-0.001-AMZN"), expires: z.int().positive(), review: hash.optional() }),
  z.strictObject({ action: z.literal("want"), ...limits }),
  z.strictObject({ action: z.literal("plan"), wantId: hash }),
  z.strictObject({ action: z.literal("fill"), wantId: hash, orderHash: hash, send }),
  z.strictObject({ action: z.literal("revoke"), send }),
  z.strictObject({ action: z.literal("reconcile"), wantId: hash, hash, send }),
  z.strictObject({ action: z.literal("report"), wantId: hash, hash, send }),
]);
export type BuyerRequest = z.infer<typeof buyerRequest>;

type Context = Parameters<typeof openStock>[0] & { ownWallets(): Address[] };

/**
 * As settle.ts's QUIET: how long after signing a transaction the node does not hold, at a nonce nothing waits at,
 * still counts as on its way.
 */
const QUIET = 120;

/** Journalled transactions with no outcome yet: neither refused nor dropped, at a nonce the Reader has not used. */
function unresolved(journal: Journal, at: Pick<BuyerState, "nonce">) {
  return journal.transactions.filter(tx => !tx.refused && !tx.dropped && tx.nonce >= at.nonce);
}

function purchase(journal: Journal) {
  return journal.transactions.find(tx => !tx.refused && !tx.dropped && tx.action === "fill");
}

export function openBuyer(ctx: Context, chains: Chains, {
  now = () => Math.floor(Date.now() / 1000),
  request = fetch,
  identity = (agent: Agent) => boardIdentity(chains, ctx.pool, reader, ctx.enclave.composeHash).identity(agent),
  read = (seller: Address, order?: Hash) => readBuyer(chains, now(), seller, order),
  settled = (seller: Address, order: Hash, tx: Transaction) => readSettlement(chains, now(), seller, order, tx),
  exposure = (tx?: Transaction) => readExposure(chains, now(), tx),
  listed = alreadyListed, publish = publishWant, offer = readOffer, report = reportFill, broadcast = submit,
  standing = (hash: Hash, nonce: number) =>
    boardWallet(chains, wallet, () => boardKeeps(ctx.config, ctx.store, ctx.books, agentId)).standing(hash, nonce),
} = {}) {
  const { config, pool, enclave, store, books, pause } = ctx;
  const { reads } = chains;
  const { db } = store;
  db.exec("create table if not exists board_buyer (agent integer primary key, sealed blob not null)");
  // Backups can recover a listing, but never restore permission to publish it.
  let publishable: Hash | undefined;
  const load = () => readBuyerJournal(db, enclave.sealer).journal;
  function save(journal: Journal) {
    const sealed = enclave.sealer.seal(Buffer.from(JSON.stringify(journal)), buyerLabel);
    db.prepare("insert into board_buyer values (?, ?) on conflict(agent) do update set sealed = excluded.sealed").run(reader.agentId, sealed);
  }
  /**
   * Whether every unresolved transaction can no longer land: the Reader's node does not hold it, nothing waits at its
   * nonce, and QUIET has passed since it was signed. One journalled before signing times were kept is older than any wait.
   */
  async function lapsed(open: Transaction[]) {
    for (const tx of open) {
      if (now() - (tx.at ?? 0) <= QUIET || await standing(tx.hash, tx.nonce) !== "free") return false;
    }
    return open.length > 0;
  }
  async function verify(journal: Journal, tx: Transaction) {
    const order = journal.order;
    requireBoard(order && tx.action === "fill" && !tx.refused && !tx.reverted && !tx.dropped
      && !journal.transactions.some(t => t.action === "revoke" && !t.refused && !t.dropped), "Check the selected AMZN purchase.");
    const { block, value } = await settled(journal.seller, order.hash, tx);
    const { received, payment, allowance } = value;
    const price = BigInt(order.price);
    requireBoard(received && received > 0n && received <= lot && payment && payment > 0n && payment * lot === price * received
      && allowance <= price - payment && value.nonce > tx.nonce,
      "Check both token balances, payment, nonce and allowance against the AMZN receipt.");
    // A competing partial fill can change the quantity between simulation and inclusion.
    const partial = received < lot;
    if (partial) journal.partial = { hash: tx.hash, paid: String(payment), received: String(received) };
    else journal.verified = tx.hash;
    return { block: String(block), hash: tx.hash, partial, totalUSDG: formatUnits(payment, 6),
      quantityAMZN: formatUnits(received, 18), allowanceUSDG: formatUnits(allowance, 6) };
  }

  async function run(req: BuyerRequest, dropped: Hash[]) {
    const fleet = boardFleet((config.env ?? process.env).SA_REPORT_BOARD);
    requireBoard(fleet && fleet.origin === reader.origin && fleet.site === "tokyofuturo.xyz" && fleet.title === "Tokyo Futuro"
      && config.operators.length === 1 && config.paused && !config.dev && !pool.dedicated && config.chainId === CHAIN_ID
      && chains.chain.id === CHAIN_ID && enclave.mode === "tdx" && enclave.composeHash !== zeroHash, "AMZN requires the measured Tokyo pool desk.");
    // The order book is the one the reward sale's seller posts to. Reading the record and clearing an allowance need none;
    // every other step is refused before it starts without it.
    const book = () => {
      requireBoard(config.otcUrl, "Set SA_OTC_URL, sealed in SA_PINNED, to the buyer's order book.");
      return config.otcUrl;
    };
    if (req.action !== "status" && req.action !== "revoke" && req.action !== "reconcile") book();
    const known = fleet.signedIn.find(a => a.agentId === reader.agentId);
    requireBoard(known && known.name === reader.name && isAddressEqual(known.wallet, wallet) && known.enrolled <= now(),
      "Check the Reader's existing Tokyo enrollment.");
    const agent = pool.get(agentId);
    requireBoard(agent && agent.id === BigInt(reader.agentId) && isAddressEqual(agent.account.address, wallet)
      && agent.row.kind === "pool" && agent.row.status !== "retired", "Check the AMZN Reader's wallet.");
    const proof = agent.row.evidence;
    await identity(agent);
    const { account } = agent;
    const previous = load();
    const recovery = (req.action === "revoke" || req.action === "reconcile")
      && previous?.transactions.some(t => t.action === "approve" && !t.refused && !t.dropped) === true;
    const ready = () => {
      requireBoard(recovery || ctx.resumed(), "Finish the fleet release and resume hiring before opening the buyer.");
      const current = pool.get(agentId);
      requireBoard(pause.state() && current?.row.status === "idle" && current.row.evidence === proof
        && (pool.ready(current.row) || (recovery && pool.expiredForCleanup(current.row)))
        && isAddressEqual(current.account.address, wallet) && !pool.rotating(agentId) && !hasDeskWork(store, agentId),
        "Keep new hires paused and wait for Reader work to finish.");
    };
    const gasFloor = (fee: bigint) => {
      const keep = boardKeeps(config, store, books, agentId);
      const minimum = boardWalletFloor(config).bonds;
      const bonds = keep.bonds > minimum ? keep.bonds : minimum;
      const floor = keep.pooled ? 0n : poolGas(bonds || 1n, fee);
      return (floor > MIN_GAS ? floor : MIN_GAS) + BigInt(fleet.gasWei);
    };
    const confirmation = readStockJournal(db, enclave.sealer).journal.confirmed ?? null;
    const { activation } = readActivation(db, enclave.sealer);
    const info = { agentId, wallet, quantityAMZN: "0.001", confirmation, activation: activation ?? null };
    if (req.action === "status" && !previous) {
      const { value } = await exposure();
      return { ...info, wantId: null, allowanceUSDG: formatUnits(value.allowance, 6) };
    }
    const seller = "seller" in req ? req.seller : previous?.seller;
    requireBoard(seller, "No AMZN request recorded.");
    const permitted = () => {
      const reserved = [wallet, seaport, USDG, stockTokens.AMZN, reader.poster, fleet.poster, ...config.operators, ...ctx.ownWallets()];
      requireBoard(!reserved.some(a => isAddressEqual(a, seller)) && !city.has(seller.toLowerCase())
        && config.blockedWallets && config.blocked && ![...config.blockedWallets, ...config.blocked]
          .some(a => [wallet, seller, seaport, USDG, stockTokens.AMZN].some(b => isAddressEqual(a, b))),
        "Check the independent seller and the wallet policy.");
    };
    const cash = (at: BuyerState, amount: bigint) => {
      const promised = boardKeeps(config, store, books, agentId).bondFloor;
      const minimum = boardWalletFloor(config).bondFloor;
      const reserve = (promised > minimum ? promised : minimum) + BigInt(fleet.rewardMicro / 20);
      requireBoard(at.usdg >= reserve + amount, "Keep the Reader's USDG job and board reserves.");
      return formatUnits(at.usdg - reserve, 6);
    };
    const sending = "send" in req && req.send === true;
    if (sending) ready();
    const authorized = (max: bigint, gasWei: string, expiry: number) => {
      requireBoard(activation && activation.measurement === enclave.composeHash && activation.confirmation === confirmation
        && isAddressEqual(activation.seller, seller) && parseUnits(activation.maxUSDG, 6) === max && activation.gasWei === gasWei
        && activation.expires >= expiry && activation.expires > now(), "Check the separate AMZN activation, expiry and limits.");
    };
    if (req.action === "want" || req.action === "activate") {
      permitted();
      const { value: at } = await read(seller);
      const max = parseUnits(req.maxUSDG, 6);
      requireBoard(!previous || (req.action === "want" && previous.prepared)
        || (!previous.transactions.length && previous.state.want.expiry <= Math.min(at.at, now())),
        "An AMZN request or purchase is already recorded.");
      requireBoard(at.allowance === 0n && at.sellerStock >= lot, "Check the seller's AMZN and the Reader's existing USDG allowance.");
      const availableUSDG = cash(at, max);
      const [price, fee, balance, nonce] = await Promise.all([reads.getGasPrice(), gasFee(reads), reads.getBalance({ address: wallet }),
        reads.getTransactionCount({ address: wallet, blockTag: "pending" })]);
      const budget = BigInt(req.gasWei);
      requireBoard(nonce === at.nonce && price > 0n && fee > 0n && sendGas(price) * 650_000n <= budget
        && balance >= budget + gasFloor(fee), "Check the Reader's nonce, gas budget and reserve before opening a request.");
      const terms = { ...info, seller, maxUSDG: req.maxUSDG, gasWei: req.gasWei, availableUSDG, seconds: 1800 };
      const start = now();
      if (req.action === "activate") {
        requireBoard(req.expires > start + 1800 && req.expires <= start + 3600,
          "Set a purchase authorization expiry more than 30 and at most 60 minutes from now.");
        requireBoard(confirmation && confirmation !== zeroHash, "Obtain the owner's exact Tokyo eligibility confirmation before activation.");
        const approval = { wallet, seller, maxUSDG: req.maxUSDG, gasWei: req.gasWei, scope: req.scope,
          measurement: enclave.composeHash, confirmation, expires: req.expires, nonce, usdg: String(at.usdg), amzn: String(at.amzn) };
        const review = keccak256(stringToBytes(JSON.stringify(approval)));
        if (!sending) return { ...terms, approval, review, activated: false };
        requireBoard(req.review === review, "Review the current activation, runtime, eligibility and Reader balances again.");
        ready();
        // A pre-publication restore must retain the same decryption key, identifier and expiry.
        const state = createWant(max, start);
        store.tx(() => {
          saveActivation(db, enclave.sealer, approval);
          save({ state, seller, confirmation, gasWei: req.gasWei, prepared: true, posted: false, transactions: [] });
        });
        publishable = state.wantId;
        return { ...terms, activation: approval, activated: true, wantId: state.wantId, expiry: state.want.expiry };
      }
      if (!sending) return { ...terms, posted: false, wantId: previous?.state.wantId ?? null, expiry: previous?.state.want.expiry ?? null };
      requireBoard(confirmation && confirmation !== zeroHash, "Obtain the owner's exact Tokyo eligibility confirmation before publishing.");
      requireBoard(activation && previous?.prepared && previous.state.want.expiry > start + 60,
        "Check the prepared activation or an earlier purchase before publishing.");
      const { state } = previous;
      authorized(max, req.gasWei, state.want.expiry);
      requireBoard(previous.confirmation === confirmation && previous.seller === seller && previous.gasWei === req.gasWei
        && BigInt(state.want.maxPayPerWholeWei) === max * 1000n && activation.nonce === at.nonce
        && activation.usdg === String(at.usdg) && activation.amzn === String(at.amzn),
        "The Reader has changed since activation. Check for an earlier purchase.");
      const posted = await listed(state, start, request, book());
      requireBoard(posted || publishable === state.wantId, "Only the original activation session may publish an unlisted request.");
      requireBoard(posted || now() <= Number(state.want.nonce) + 60, "The activation posting window has closed.");
      ready();
      publishable = undefined;
      delete previous.prepared;
      save(previous);
      if (!posted) await publish(state, account, request, book());
      previous.posted = true;
      save(previous);
      return { ...terms, wantId: state.wantId, expiry: state.want.expiry, seconds: state.want.expiry - now(), posted: true, recovered: posted };
    }

    requireBoard(previous, "Check the recorded AMZN request.");
    const journal = previous;
    const { wantId, want } = journal.state;
    const order = journal.order;
    const { block, value: at } = await exposure();
    const open = unresolved(journal, at);
    const droppable = await lapsed(open);
    if (req.action === "status") {
      return { ...info, block: String(block), seller, wantId, prepared: !!journal.prepared, posted: journal.posted, expiry: want.expiry,
        maxUSDG: formatUnits(BigInt(want.maxPayPerWholeWei), 9), gasWei: journal.gasWei,
        allowanceUSDG: formatUnits(at.allowance, 6), pending: open[0]?.hash ?? null, droppable,
        orderHash: order?.hash ?? null, totalUSDG: order ? formatUnits(BigInt(journal.partial?.paid ?? order.price), 6) : null,
        quantityAMZN: journal.partial ? formatUnits(BigInt(journal.partial.received), 18) : info.quantityAMZN,
        partial: journal.partial?.hash ?? null, verified: journal.verified ?? null, report: journal.report ?? null, transactions: journal.transactions };
    }
    requireBoard(!journal.prepared, "Check the prepared request on the desk before proceeding.");
    requireBoard(!open.length || droppable, "Check the pending AMZN transaction before continuing.");
    requireBoard(!("wantId" in req) || req.wantId === wantId, "Check the AMZN request identifier.");
    if (droppable) {
      // It never landed and no longer can, so its nonce is free again. A preview only reports it; a send records it.
      for (const t of open) t.dropped = true;
      dropped.push(...open.map(t => t.hash));
      if (sending) {
        ready();
        save(journal);
      }
    }
    const tx = purchase(journal);

    if (req.action === "reconcile") {
      const gone = open.find(t => t.hash === req.hash);
      if (gone) return { hash: gone.hash, action: gone.action, result: "dropped", recorded: sending, allowanceUSDG: formatUnits(at.allowance, 6) };
      const last = journal.transactions.findLast(t => !t.refused && !t.dropped);
      requireBoard(last && last.hash === req.hash && last.action !== "approve" && !last.reverted && !journal.verified && last.hash !== journal.partial?.hash,
        "Check the unresolved AMZN transaction hash.");
      const { value } = await exposure(last);
      requireBoard(value.result && value.nonce > last.nonce && value.allowance === at.allowance, "Check the original AMZN receipt.");
      const receipt = value.result === "success" && last.action === "fill" ? await verify(journal, last) : null;
      if (value.result === "reverted") last.reverted = true;
      else if (last.action === "revoke") requireBoard(value.allowance === 0n, "Check the remaining USDG allowance.");
      if (sending) {
        ready();
        save(journal);
      }
      return { hash: last.hash, action: last.action, result: value.result, recorded: sending, allowanceUSDG: formatUnits(value.allowance, 6), ...receipt };
    }

    if (req.action === "report") {
      requireBoard(tx && req.hash === tx.hash && !journal.report && !journal.partial, "Check the purchase hash and any prior settlement report.");
      const receipt = await verify(journal, tx);
      requireBoard(!receipt.partial, "Reconcile a partial purchase locally and revoke the unused allowance.");
      if (!sending) return { ...receipt, reported: false };
      ready();
      journal.report = "pending";
      save(journal);
      await report(wantId, tx.hash, request, book());
      journal.report = "sent";
      save(journal);
      return { ...receipt, reported: true };
    }

    async function transact(action: Transaction["action"], before: BuyerState | Pick<BuyerState, "nonce">, data: Hex, expiry?: number) {
      const to = action === "fill" ? seaport : USDG;
      const call = { account: wallet, to, data };
      const [simulation, estimate, price, fee, balance, nonce] = await Promise.all([
        reads.call(call), reads.estimateGas(call), reads.getGasPrice(), gasFee(reads), reads.getBalance({ address: wallet }),
        reads.getTransactionCount({ address: wallet, blockTag: "pending" }),
      ]);
      const gas = sendGas(estimate);
      const gasPrice = sendGas(price);
      const cost = gas * gasPrice;
      const used = journal.transactions.reduce((sum, t) => t.refused ? sum : sum + BigInt(t.gasWei), 0n);
      // Reserve gas for clearing the allowance even if fulfillment reverts.
      const extra = action === "approve" ? 550_000n : action === "fill" ? 100_000n : 0n;
      const needed = cost + extra * gasPrice;
      const simulated = action === "fill" ? verifySimulation(simulation.data, journal.seller, BigInt(journal.order!.price))
        : simulation.data === toHex(1n, { size: 32 });
      requireBoard(simulated && nonce === before.nonce && cost > 0n && fee > 0n
        && used + needed <= BigInt(journal.gasWei) && balance >= needed + gasFloor(fee),
        "Check the AMZN simulation, nonce, gas limit and reserve for revocation.");
      if (!sending) return { action, gasWei: String(cost), sent: false };
      const guard = () => {
        ready();
        if (action === "revoke") return;
        permitted();
        authorized(BigInt(want.maxPayPerWholeWei) / 1000n, journal.gasWei, want.expiry);
        requireBoard("at" in before && expiry && expiry >= Math.max(now(), before.at) + 60 && readStockJournal(db, enclave.sealer).journal.confirmed === journal.confirmation,
          "Check the AMZN order expiry and owner confirmation.");
        cash(before, BigInt(journal.order!.price));
      };
      guard();
      const writes = chains.writer(account);
      requireBoard(writes.chain?.id === CHAIN_ID, "Wrong chain for the AMZN purchase.");
      let signed: Transaction | undefined;
      try {
        const buyerRevoke = action === "revoke" ? { nonce, gas, gasPrice } : undefined;
        const hash = await spending({ purpose: "holding", agentId, buyerRevoke }, () =>
          broadcast(writes, account, { to, data, gas, gasPrice, type: "legacy" }, (hash, usedNonce) => {
            guard();
            requireBoard(usedNonce === nonce, "Check the Reader's transaction queue.");
            signed = { action, hash, nonce, at: now(), gasWei: String(cost) };
            journal.transactions.push(signed);
            save(journal);
          }));
        requireBoard(signed && signed.hash === hash, "Check the recorded AMZN transaction.");
        const receipt = await reads.waitForTransactionReceipt({ hash, confirmations: 2, timeout: 90_000 });
        requireBoard(receipt.status === "success" && receipt.transactionHash === hash, "Check the AMZN receipt and revoke any residual approval.");
        return { action, gasWei: String(cost), sent: true, hash };
      } catch (error) {
        if (signed && error instanceof SendError && error.code === "rejected" && error.hash === signed.hash) {
          signed.refused = true;
          save(journal);
        }
        throw error;
      }
    }

    const approve = (amount: bigint) => encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [seaport, amount] });
    const approved = journal.transactions.findLast(t => !t.refused && !t.dropped && t.action === "approve");
    if (req.action === "revoke") {
      if (!at.allowance) return { sent: false, allowanceUSDG: "0" };
      const paid = BigInt(journal.partial?.paid ?? "0");
      requireBoard(!journal.verified && approved && order && at.allowance <= BigInt(order.price) - paid
        && (!tx || tx.reverted || journal.partial?.hash === tx.hash)
        && !journal.transactions.some(t => !t.refused && !t.reverted && !t.dropped && t.action === "revoke"),
        "Check the original approval and reconcile any previous fill or revocation before retrying.");
      const origin = (await exposure(approved)).value;
      requireBoard(origin.result === "success" && origin.nonce === at.nonce && origin.allowance === at.allowance,
        "Check the Reader's original USDG approval receipt.");
      const result = await transact("revoke", at, approve(0n));
      if (result.sent) {
        const { value } = await exposure(journal.transactions.at(-1));
        requireBoard(value.result === "success" && value.allowance === 0n && value.nonce === at.nonce + 1, "Verify revocation on both readers.");
      }
      return result;
    }

    permitted();
    const time = now();
    authorized(BigInt(want.maxPayPerWholeWei) / 1000n, journal.gasWei, want.expiry);
    requireBoard(activation && !tx && !journal.verified && confirmation === journal.confirmation && time + 60 <= want.expiry,
      "Check for an existing purchase, expired request or changed eligibility.");
    const choice = await offer(journal.state, seller, time, request, book());
    const { orderHash, priceMicro, expiry, data, counter } = choice;
    requireBoard((req.action === "plan" || orderHash === req.orderHash) && (!order || order.hash === orderHash)
      && priceMicro > 0n && priceMicro * 1000n <= BigInt(want.maxPayPerWholeWei) && expiry <= want.expiry,
      "Check the exact reviewed order and total price.");
    const current = async (nonce: number) => {
      const { value } = await read(journal.seller, orderHash);
      requireBoard(value.available && value.counter === counter && value.nonce === nonce && value.sellerStock >= lot
        && value.sellerAllowance >= lot && expiry >= Math.max(now(), value.at) + 60, "Check the AMZN order, seller inventory and expiry.");
      requireBoard(String(value.usdg) === activation.usdg && String(value.amzn) === activation.amzn
        && value.nonce === activation.nonce + (value.allowance > 0n ? 1 : 0), "Check the activated Reader balances and nonce.");
      cash(value, priceMicro);
      return value;
    };
    let before = await current(at.nonce);
    requireBoard(approved ? order && approved.nonce + 1 === before.nonce && before.allowance === priceMicro
      && order.price === String(priceMicro) : before.allowance === 0n, "Check or revoke the Reader's USDG allowance.");
    const plan = { wantId, seller, orderHash, expiry, totalUSDG: formatUnits(priceMicro, 6), quantityAMZN: "0.001" };
    if (req.action === "plan") return { ...plan, needsApproval: !approved };
    journal.order = { hash: orderHash, price: String(priceMicro), usdg: String(before.usdg), amzn: String(before.amzn) };
    if (!approved) {
      const approval = await transact("approve", before, approve(priceMicro), expiry);
      if (!approval.sent) return { ...plan, next: approval };
      before = await current(before.nonce + 1);
    }
    requireBoard(before.allowance === priceMicro && String(before.usdg) === journal.order.usdg && String(before.amzn) === journal.order.amzn,
      "Check the exact approval and token balances before filling.");
    const fill = await transact("fill", before, data, expiry);
    if (!fill.sent) return { ...plan, next: fill };
    const recorded = purchase(journal);
    requireBoard(recorded && recorded.hash === fill.hash, "Check the recorded fill.");
    const receipt = await verify(journal, recorded);
    save(journal);
    return { ...plan, ...receipt, reported: false };
  }

  const buyer = (input: BuyerRequest): Promise<object> => withBoardLock(agentId, async () => {
    try {
      const dropped: Hash[] = [];
      const result = await run(buyerRequest.parse(input), dropped);
      return dropped.length ? { ...result, dropped } : result;
    } catch (error) {
      if (error instanceof DeskError) throw error;
      throw new DeskError(409, "board_hold", "AMZN operation stopped. Check status and revoke any unused approval before resuming.");
    }
  });
  async function canResume() {
    const journal = load();
    if (!journal) {
      const fleet = boardFleet((config.env ?? process.env).SA_REPORT_BOARD);
      if (fleet?.origin !== reader.origin || !fleet.signedIn.some(a => a.agentId === reader.agentId && isAddressEqual(a.wallet, wallet))) return true;
    }
    const { value } = await exposure();
    if (value.allowance !== 0n) return false;
    if (!journal) return true;
    const open = unresolved(journal, value);
    if (open.length && !await lapsed(open)) return false;
    if (open.length) {
      // Recorded before the desk resumes: once the Reader sends again its nonce moves past these, and they must not read
      // as live then. A buyer operation in progress holds the resume.
      const recorded = await withBoardLock(agentId, async () => {
        const fresh = load();
        const again = fresh ? unresolved(fresh, value) : [];
        if (!fresh || !again.length || !await lapsed(again)) return false;
        for (const t of again) t.dropped = true;
        save(fresh);
        return true;
      }).catch(() => false);
      if (!recorded) return false;
      for (const t of open) t.dropped = true;
    }
    const tx = purchase(journal);
    return !tx || !!tx.reverted || journal.verified === tx.hash || journal.partial?.hash === tx.hash;
  }
  return Object.assign(buyer, { canResume });
}
