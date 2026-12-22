import { erc20Abi, getAddress, isAddressEqual, keccak256, parseAbi, parseEventLogs, zeroAddress, zeroHash, type Address, type Hash, type PublicClient } from "viem";
import { CHAIN_ID, LOG_SPAN, type Chains } from "../chain.ts";
import { blockAt, firstLog } from "../payments.ts";
import { agreed } from "../pinned/holdings.ts";
import { requireBoard, zeniJob } from "./contract.ts";
import { readersOf } from "./witness.ts";

export const stockBoard = getAddress("0x52d4bc108e9ff8cd1b4f37b3736af04f861cd60d");
const stockCode = "0xae29ebdc6160fd7b85b37c9e5b603fa4117ff7d82556ceda87198ce5ad5a22c0";
export const stockAbi = parseAbi([
  "function job(uint256 id) view returns ((address poster,address worker,address token,uint256 amount,uint64 deadline,uint32 reviewWindow,uint64 deliveredAt,uint64 rejectedAt,uint64 disputedAt,uint8 status,bytes32 terms,bytes32 delivery))",
  "function deliver(uint256 id,bytes32 delivery)",
  "function claim(uint256 id)",
  "event Paid(uint256 indexed id,address indexed worker,address indexed token,uint256 amount)",
]);

export const stockTokens = Object.freeze({
  AAPL: getAddress("0xaf3d76f1834a1d425780943c99ea8a608f8a93f9"),
  AMZN: getAddress("0x12f190a9f9d7d37a250758b26824b97ce941bf54"),
  CRCL: getAddress("0xdf0992e440dd0be65bd8439b609d6d4366bf1cb5"),
  MSFT: getAddress("0xe93237c50d904957cf27e7b1133b510c669c2e74"),
  MU: getAddress("0xff080c8ce2e5feadaca0da81314ae59d232d4afd"),
  NVDA: getAddress("0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec"),
  QQQ: getAddress("0xd5f3879160bc7c32ebb4dc785f8a4f505888de68"),
  SPY: getAddress("0x117cc2133c37b721f49de2a7a74833232b3b4c0c"),
  TSLA: getAddress("0x322f0929c4625ed5bad873c95208d54e1c003b2d"),
  TTWO: getAddress("0x5e81213613b6b86eab4c6c50d718d34359459786"),
  USO: getAddress("0xa30fa36db767ad9ed3f7a60fc79526fb4d56d344"),
});

export interface StockJob {
  at: number;
  poster: Address;
  worker: Address;
  token: Address;
  amount: bigint;
  deadline: number;
  reviewWindow: number;
  deliveredAt: number;
  rejectedAt: number;
  disputedAt: number;
  status: number;
  terms: Hash;
  delivery: Hash;
  nonce: number;
  payment: Hash | null;
}

async function payment(reads: PublicClient, block: bigint, id: bigint, { worker, token, amount, deliveredAt, delivery, at }: StockJob) {
  requireBoard(deliveredAt > 0 && deliveredAt <= at && delivery !== zeroHash, "Missing delivery for the stock payment.");
  const events = (fromBlock: bigint, toBlock: bigint) => reads.getContractEvents({
    address: stockBoard, abi: stockAbi, eventName: "Paid", args: { id, worker, token }, fromBlock, toBlock, strict: true,
  });
  // A fresh claim should not require a binary search back to the delivery block.
  const recent = block >= LOG_SPAN ? block - LOG_SPAN + 1n : 0n;
  let event = await firstLog(recent, block, events, { start: LOG_SPAN });
  if (!event && recent > 0n) {
    const start = await blockAt(reads, BigInt(deliveredAt), recent);
    event = await firstLog(start, recent - 1n, events, { start: recent - start });
  }
  requireBoard(event && !event.removed && event.blockNumber <= block && event.args.amount === amount,
    "Missing stock payment event.");
  const hash = event.transactionHash;
  const [receipt, mined] = await Promise.all([
    reads.getTransactionReceipt({ hash }), reads.getBlock({ blockNumber: event.blockNumber }),
  ]);
  requireBoard(receipt.status === "success" && receipt.transactionHash === hash && receipt.blockNumber === event.blockNumber
    && mined.number === event.blockNumber && mined.timestamp >= BigInt(deliveredAt) && mined.hash === receipt.blockHash
    && mined.hash === event.blockHash && mined.transactions.includes(hash),
    "Check the stock payment receipt.");
  const logs = receipt.logs.filter(log => !log.removed && log.transactionHash === hash && log.blockHash === mined.hash);
  const paid = parseEventLogs({ abi: stockAbi, eventName: "Paid", logs, strict: true })
    .filter(log => isAddressEqual(log.address, stockBoard) && log.args.id === id);
  const transfers = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs, strict: true })
    .filter(log => isAddressEqual(log.address, token) && isAddressEqual(log.args.from, stockBoard) && isAddressEqual(log.args.to, worker));
  requireBoard(paid.length === 1 && paid[0]!.args.amount === amount && isAddressEqual(paid[0]!.args.worker, worker)
    && isAddressEqual(paid[0]!.args.token, token) && transfers.length === 1 && transfers[0]!.args.value === amount,
    "The stock payment and transfer must match the job.");
  return { hash, blockHash: mined.hash };
}

/** One untrusted observation. Only readStockJob verifies the runtime and reader agreement. */
export async function stockSample(reads: PublicClient, blockNumber: bigint, id: bigint) {
  const [block, code, row, nonce] = await Promise.all([
    reads.getBlock({ blockNumber }), reads.getCode({ address: stockBoard, blockNumber }),
    reads.readContract({ address: stockBoard, abi: stockAbi, functionName: "job", args: [id], blockNumber }),
    reads.getTransactionCount({ address: zeniJob.wallet, blockNumber }),
  ]);
  requireBoard(code && block.number === blockNumber && block.hash, "Missing stock board or block.");
  const job: StockJob = {
    ...row, at: Number(block.timestamp), deadline: Number(row.deadline), deliveredAt: Number(row.deliveredAt),
    rejectedAt: Number(row.rejectedAt), disputedAt: Number(row.disputedAt), nonce, payment: null,
  };
  requireBoard([job.at, job.deadline, job.deliveredAt, job.rejectedAt, job.disputedAt, nonce].every(Number.isSafeInteger)
    && job.status >= 1 && job.status <= 7 && job.poster !== zeroAddress && job.terms !== zeroHash && job.amount > 0n
    && Object.values(stockTokens).some(token => isAddressEqual(token, job.token)), "Unexpected stock job or reward.");
  const paid = job.status === 6 && isAddressEqual(job.worker, zeniJob.wallet) ? await payment(reads, blockNumber, id, job) : null;
  job.payment = paid?.hash ?? null;
  return { hash: block.hash, codeHash: keccak256(code), job, paymentBlock: paid?.blockHash ?? null };
}

export async function readStockJob(chains: Chains, job: number, now: number) {
  requireBoard(chains.chain.id === CHAIN_ID && Number.isSafeInteger(job) && job > 0, "Invalid stock chain or job.");
  const { block, value } = await agreed(readersOf(chains.urls), CHAIN_ID, now, (reads, at) => stockSample(reads, at, BigInt(job)));
  requireBoard(value.codeHash === stockCode && Math.abs(value.job.at - now) <= 120, "Check the stock board code and block time.");
  return { block, value: value.job };
}
