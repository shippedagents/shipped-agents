import { encodeFunctionData, erc20Abi, isAddress, isAddressEqual, keccak256, parseAbi, parseEventLogs, toEventSelector, zeroAddress, zeroHash, type Address, type Hash, type PublicClient } from "viem";
import { CHAIN_ID, USDG, type Chains } from "../chain.ts";
import { agreed } from "../pinned/holdings.ts";
import type { Transaction } from "./buyer-journal.ts";
import { requireBoard, zeniJob } from "./contract.ts";
import { seaport } from "./otc-wire.ts";
import { stockTokens } from "./stock-chain.ts";
import { readersOf } from "./witness.ts";

const buyer = zeniJob.wallet;
const stock = stockTokens.AMZN;
const lot = 10n ** 15n;
const stockCode = "0x6c1fdd40002dcb440c7fff6a84171404d279ccb057803b65826f7546acd65630";
const usdgCode = "0x864cc9ad53b338b82da1f7cab85ab0b3d5c8861acb422b6fec63cf36234f36a6";
const portCode = "0x95809b70c9659c30188db5fdd87103e24b1a55379af8c851fca393aba0224a00";
const port = parseAbi([
  "function getCounter(address) view returns (uint256)",
  "function getOrderStatus(bytes32) view returns (bool,bool,uint256,uint256)",
  "event OrderFulfilled(bytes32 orderHash,address indexed offerer,address indexed zone,address recipient,(uint8 itemType,address token,uint256 identifier,uint256 amount)[] offer,(uint8 itemType,address token,uint256 identifier,uint256 amount,address recipient)[] consideration)",
]);
const multiplier = parseAbi(["function uiMultiplier() view returns (uint256)"]);
const transferTopics = new Set([
  toEventSelector("Transfer(address,address,uint256)"),
  toEventSelector("TransferSingle(address,address,address,uint256,uint256)"),
  toEventSelector("TransferBatch(address,address,address,uint256[],uint256[])"),
]);
const fulfilled = toEventSelector(port[2]);

export interface BuyerState {
  at: number;
  nonce: number;
  usdg: bigint;
  amzn: bigint;
  allowance: bigint;
  sellerStock: bigint;
  sellerAllowance: bigint;
  counter: bigint;
  available: boolean;
  payment: bigint | null;
  received?: bigint | null;
}

async function confirmed(reads: PublicClient, anchor: bigint, target: Address, hash: Hash) {
  const [receipt, tx] = await Promise.all([reads.getTransactionReceipt({ hash }), reads.getTransaction({ hash })]);
  const { blockNumber, blockHash, logs } = receipt;
  requireBoard((receipt.status === "success" || receipt.status === "reverted") && receipt.transactionHash === hash && blockNumber < anchor
    && isAddressEqual(receipt.from, buyer) && receipt.to && isAddressEqual(receipt.to, target)
    && tx.hash === hash && tx.blockNumber === blockNumber && tx.blockHash === blockHash && tx.transactionIndex === receipt.transactionIndex && tx.value === 0n
    && isAddressEqual(tx.from, buyer) && tx.to && isAddressEqual(tx.to, target), "Check the AMZN transaction receipt.");
  const block = await reads.getBlock({ blockNumber });
  requireBoard(block.number === blockNumber && block.hash === blockHash && block.transactions[receipt.transactionIndex] === hash
    && logs.every(log => !log.removed && log.transactionHash === hash && log.transactionIndex === receipt.transactionIndex
      && log.blockNumber === blockNumber && log.blockHash === blockHash),
    "Check the AMZN settlement block.");
  return { receipt, tx, parentHash: block.parentHash };
}

async function settlement(reads: PublicClient, anchor: bigint, seller: Address, order: Hash, hash: Hash) {
  const { receipt, parentHash, tx } = await confirmed(reads, anchor, seaport, hash);
  requireBoard(receipt.status === "success", "The AMZN fill reverted.");
  const { blockHash, blockNumber, logs } = receipt;

  // Count raw topics too. Strict decoding drops malformed events and ERC-721 uses the same Transfer selector.
  const orders = logs.filter(log => log.topics[0] === fulfilled);
  const transfers = logs.filter(log => log.topics[0] && transferTopics.has(log.topics[0]));
  requireBoard(orders.length === 1 && orders[0]!.topics.length === 3 && isAddressEqual(orders[0]!.address, seaport)
    && transfers.length === 2 && transfers.every(log => log.topics.length === 3 && log.data.length === 66),
    "Expected one Seaport order and two transfers.");
  const [match] = parseEventLogs({ abi: port, eventName: "OrderFulfilled", logs: orders, strict: true });
  requireBoard(match && match.args.orderHash === order && isAddressEqual(match.args.offerer, seller)
    && match.args.zone === zeroAddress && isAddressEqual(match.args.recipient, buyer)
    && match.args.offer.length === 1 && match.args.consideration.length === 1, "The Seaport fill differs from the selected order.");
  const item = match.args.offer[0]!;
  const cost = match.args.consideration[0]!;
  requireBoard(item.itemType === 1 && isAddressEqual(item.token, stock) && item.identifier === 0n && item.amount > 0n && item.amount <= lot
    && cost.itemType === 1 && isAddressEqual(cost.token, USDG) && cost.identifier === 0n && cost.amount > 0n
    && isAddressEqual(cost.recipient, seller), "Unexpected AMZN or USDG terms in the fill.");

  const moves = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: transfers, strict: true });
  const moved = (token: Address, from: Address, to: Address, amount: bigint) => moves.some(log =>
    isAddressEqual(log.address, token) && isAddressEqual(log.args.from, from) && isAddressEqual(log.args.to, to) && log.args.value === amount);
  requireBoard(moved(stock, seller, buyer, item.amount) && moved(USDG, buyer, seller, cost.amount), "AMZN and USDG transfers must match the order.");

  const balances = async (height: bigint) => {
    const read = { abi: erc20Abi, functionName: "balanceOf", args: [buyer], blockNumber: height } as const;
    const [block, usdg, amzn] = await Promise.all([
      reads.getBlock({ blockNumber: height }),
      reads.readContract({ ...read, address: USDG }),
      reads.readContract({ ...read, address: stock }),
    ]);
    requireBoard(block.number === height && block.hash, "Missing historical AMZN settlement block.");
    return { hash: block.hash, usdg, amzn };
  };
  const [before, after, blockLogs] = await Promise.all([
    balances(blockNumber - 1n), balances(blockNumber),
    reads.getLogs({ address: [USDG, stock], fromBlock: blockNumber, toBlock: blockNumber }),
  ]);
  requireBoard(before.hash === parentHash && after.hash === blockHash
    && before.usdg - after.usdg === cost.amount && after.amzn - before.amzn === item.amount,
    "Historical USDG and AMZN balances must match the fill.");

  // Offsetting transfers in the same block can leave the expected net change.
  const related = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: blockLogs, strict: true })
    .filter(log => isAddressEqual(log.args.from, buyer) || isAddressEqual(log.args.to, buyer));
  requireBoard(related.length === 2 && transfers.every(move => related.some(log => !log.removed && log.blockHash === blockHash
    && log.transactionHash === hash && log.logIndex === move.logIndex && isAddressEqual(log.address, move.address)
    && log.data === move.data && log.topics.join() === move.topics.join())), "Ambiguous AMZN or USDG transfers in the fill block.");
  return {
    blockHash, blockNumber, nonce: tx.nonce, input: keccak256(tx.input),
    payment: cost.amount, received: item.amount, balances: { before, after },
  };
}

type ExposureTx = Pick<Transaction, "hash" | "nonce" | "action">;
const reference = (hash: Hash) => /^0x[0-9a-f]{64}$/.test(hash) && hash !== zeroHash;
const outside = (seller: Address) => isAddress(seller) && seller !== zeroAddress && !isAddressEqual(seller, buyer);
const revoke = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [seaport, 0n] });

async function outcome(reads: PublicClient, block: bigint, { hash, nonce, action }: ExposureTx) {
  const { receipt, tx } = await confirmed(reads, block, action === "fill" ? seaport : USDG, hash);
  requireBoard(tx.nonce === nonce, "Check the Reader's recorded transaction nonce.");
  if (action === "revoke") requireBoard(tx.input === revoke, "Expected an exact zero USDG approval to Seaport.");
  if (action === "approve") {
    requireBoard(tx.input.length === revoke.length && tx.input.startsWith(revoke.slice(0, -64)) && tx.input !== revoke,
      "Expected a USDG approval to Seaport.");
  }
  return { blockHash: receipt.blockHash, input: keccak256(tx.input), status: receipt.status };
}

/** One host's observation. Exposure must be readable even if the AMZN contract or seller is unavailable. */
export async function exposureSample(reads: PublicClient, blockNumber: bigint, tx?: ExposureTx) {
  const usd = { address: USDG, abi: erc20Abi, blockNumber } as const;
  const [block, uc, sc, units, nonce, allowance, transaction] = await Promise.all([
    reads.getBlock({ blockNumber }), reads.getCode({ address: USDG, blockNumber }), reads.getCode({ address: seaport, blockNumber }),
    reads.readContract({ ...usd, functionName: "decimals" }), reads.getTransactionCount({ address: buyer, blockNumber }),
    reads.readContract({ ...usd, functionName: "allowance", args: [buyer, seaport] }),
    tx ? outcome(reads, blockNumber, tx) : null,
  ]);
  requireBoard(block.hash && block.number === blockNumber && uc && sc && units === 6 && Number.isSafeInteger(nonce)
    && nonce >= 0 && (!tx || nonce > tx.nonce), "Check the AMZN desk nonce, USDG units and block.");
  return { hash: block.hash, at: Number(block.timestamp), usdgCode: keccak256(uc), portCode: keccak256(sc), allowance, nonce, transaction };
}

export async function readExposure(chains: Chains, now: number, tx?: ExposureTx) {
  requireBoard(chains.chain.id === CHAIN_ID && (tx === undefined || (tx && reference(tx.hash)
    && Number.isSafeInteger(tx.nonce) && tx.nonce >= 0 && ["approve", "revoke", "fill"].includes(tx.action))),
    "Check the Reader's exposure transaction and chain.");
  const { block, value } = await agreed(readersOf(chains.urls), CHAIN_ID, now, (reads, at) => exposureSample(reads, at, tx));
  requireBoard(value.usdgCode === usdgCode && value.portCode === portCode && Math.abs(value.at - now) <= 120,
    "Check the USDG and Seaport code and block time.");
  return { block, value: { allowance: value.allowance, nonce: value.nonce, result: value.transaction?.status ?? null } };
}

/** Recovery needs the seller's order at the fill block, even if the market has closed since. */
export async function settlementSample(reads: PublicClient, anchor: bigint, seller: Address, order: Hash, tx: ExposureTx) {
  const [current, fill] = await Promise.all([
    exposureSample(reads, anchor), settlement(reads, anchor, seller, order, tx.hash),
  ]);
  requireBoard(tx.action === "fill" && tx.nonce === fill.nonce && current.nonce > tx.nonce, "Check the Reader's fill nonce.");
  const { blockNumber } = fill;
  const amz = { address: stock, abi: erc20Abi, blockNumber } as const;
  const [ac, uc, sc, decimals, units, scale, status] = await Promise.all([
    reads.getCode({ address: stock, blockNumber }), reads.getCode({ address: USDG, blockNumber }),
    reads.getCode({ address: seaport, blockNumber }), reads.readContract({ ...amz, functionName: "decimals" }),
    reads.readContract({ address: USDG, abi: erc20Abi, blockNumber, functionName: "decimals" }),
    reads.readContract({ ...amz, abi: multiplier, functionName: "uiMultiplier" }),
    reads.readContract({ address: seaport, abi: port, blockNumber, functionName: "getOrderStatus", args: [order] }),
  ]);
  requireBoard(ac && uc && sc && decimals === 18 && units === 6 && scale === 10n ** 18n,
    "Check the historical AMZN and USDG contracts and units.");
  requireBoard(!status[1] && status[2] > 0n && status[2] <= status[3] && fill.received * status[3] <= lot * status[2],
    "Check the Seaport order at the fill block.");
  return { current, fill, status, stockCode: keccak256(ac), usdgCode: keccak256(uc), portCode: keccak256(sc) };
}

export async function readSettlement(chains: Chains, now: number, seller: Address, orderHash: Hash, tx: ExposureTx) {
  requireBoard(chains.chain.id === CHAIN_ID && outside(seller) && reference(orderHash) && tx?.action === "fill"
    && reference(tx.hash) && Number.isSafeInteger(tx.nonce) && tx.nonce >= 0, "Check the AMZN seller, order, fill and chain.");
  const { block, value } = await agreed(readersOf(chains.urls), CHAIN_ID, now, (reads, at) => settlementSample(reads, at, seller, orderHash, tx));
  const { current, fill } = value;
  requireBoard(value.stockCode === stockCode && value.usdgCode === usdgCode && value.portCode === portCode
    && current.usdgCode === usdgCode && current.portCode === portCode && Math.abs(current.at - now) <= 120,
    "Check the AMZN fill contracts and current USDG exposure.");
  return { block, value: { payment: fill.payment, received: fill.received, allowance: current.allowance, nonce: current.nonce } };
}

/** A single reader's observation. readBuyer pins the runtimes and compares the complete observations. */
export async function buyerSample(reads: PublicClient, blockNumber: bigint, seller: Address, orderHash?: Hash, fillHash?: Hash) {
  const amz = { address: stock, abi: erc20Abi, blockNumber } as const;
  const sp = { address: seaport, abi: port, blockNumber } as const;
  const [base, ac, decimals, scale, usdg, amzn, sellerStock, sellerAllowance, counter, status] = await Promise.all([
    exposureSample(reads, blockNumber), reads.getCode({ address: stock, blockNumber }),
    reads.readContract({ ...amz, functionName: "decimals" }), reads.readContract({ ...amz, abi: multiplier, functionName: "uiMultiplier" }),
    reads.readContract({ address: USDG, abi: erc20Abi, blockNumber, functionName: "balanceOf", args: [buyer] }),
    reads.readContract({ ...amz, functionName: "balanceOf", args: [buyer] }),
    reads.readContract({ ...amz, functionName: "balanceOf", args: [seller] }),
    reads.readContract({ ...amz, functionName: "allowance", args: [seller, seaport] }),
    reads.readContract({ ...sp, functionName: "getCounter", args: [seller] }),
    orderHash ? reads.readContract({ ...sp, functionName: "getOrderStatus", args: [orderHash] }) : null,
  ]);
  requireBoard(ac && decimals === 18 && scale === 10n ** 18n && (!status || status[2] <= status[3]), "Check the AMZN contract and token units.");
  const available = !!status && !status[1] && status[2] === 0n && status[3] === 0n && sellerStock >= lot && sellerAllowance >= lot;
  let fill = null;
  if (fillHash) {
    requireBoard(orderHash && status && !status[1] && status[2] > 0n, "Missing on-chain fill for the selected order.");
    fill = await settlement(reads, blockNumber, seller, orderHash, fillHash);
    // Seaport reports cumulative progress, including fills by other buyers.
    requireBoard(fill.received * status[3] <= lot * status[2], "AMZN receipt exceeds the filled fraction of the order.");
  }
  const state: BuyerState = {
    at: base.at, nonce: base.nonce, usdg, amzn, allowance: base.allowance, sellerStock, sellerAllowance, counter, available,
    payment: fill?.payment ?? null, received: fill?.received ?? null,
  };
  return { hash: base.hash, stockCode: keccak256(ac), usdgCode: base.usdgCode, portCode: base.portCode, status,
    fillBlock: fill?.blockHash ?? null, balances: fill?.balances ?? null, state };
}

export async function readBuyer(chains: Chains, now: number, seller: Address, orderHash?: Hash, fillHash?: Hash) {
  requireBoard(chains.chain.id === CHAIN_ID && outside(seller)
    && (!fillHash || orderHash) && [orderHash, fillHash].every(hash => hash === undefined || reference(hash)),
    "Check the AMZN seller, order and chain.");
  const { block, value } = await agreed(readersOf(chains.urls), CHAIN_ID, now, (reads, at) => buyerSample(reads, at, seller, orderHash, fillHash));
  requireBoard(value.stockCode === stockCode && value.usdgCode === usdgCode && value.portCode === portCode
    && Math.abs(value.state.at - now) <= 120, "Check the AMZN, USDG and Seaport code and block time.");
  return { block, value: value.state };
}
