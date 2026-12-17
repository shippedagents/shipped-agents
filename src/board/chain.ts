import { usdgToUnits } from "@shippedcalls/sdk";
import { encodeFunctionData, erc20Abi, getAddress, isAddressEqual, keccak256, parseAbi, TransactionReceiptNotFoundError, zeroAddress, zeroHash, type Address, type Hash, type Hex } from "viem";
import { z } from "zod";
import { CHAIN_ID, IDENTITY_REGISTRY, sendGas, submit, USDG, type Chains } from "../chain.ts";
import { bindingOf, identityAbi } from "../registry.ts";
import { poolGas, type poolFloor } from "../funding.ts";
import { gasFee, MIN_GAS, type Agent, type AgentPool } from "../agents.ts";
import { evidenceHashOf } from "../evidence.ts";
import { DeskError } from "../errors.ts";
import { boardFleet } from "./fleet.ts";
import { createGateway } from "./gateway.ts";

export const board = getAddress("0x77d33320f782be4d84c7931f102d99228beff5c4");
export const codeHash = "0xefcc2ee1e1ed2c646fd98f3b03505e6eb31155b7c9ac2f4b308ff99ba5a6eee0";
export const abi = parseAbi([
  "function jobOf(uint256) view returns (address,address,uint256,uint256,uint64,uint64,uint64,uint8,uint8,bytes32,bytes32,address)",
  "function houseFunded(address) view returns (bool)",
  "function paused() view returns (bool)",
  "function bondBps() view returns (uint256)",
  "function feeBps() view returns (uint256)",
  "function accept(uint256 id,uint64 voucherDeadline,bytes sig)",
  "function deliver(uint256 id,bytes32 deliverable)",
]);

export function requireBoard(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new DeskError(409, "board_hold", detail);
}

const positive = z.int().positive();
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((v) => getAddress(v)).refine((v) => v !== zeroAddress);
const identity = z.strictObject({
  origin: z.string(), site: z.string(), title: z.string(),
  agentId: positive, wallet: address, name: z.string().regex(/^[A-Za-z0-9 ._-]{3,24}$/),
});
const enrollment = identity.extend({ mode: z.literal("identity") });
const settings = identity.extend({
  reservedOnly: z.boolean().optional(),
  poster: address, rewardMicro: positive.max(10_000_000).multipleOf(20), totalMicro: positive.max(10_000_000),
  maxBondMicro: positive.max(500_000), gasWei: z.string().regex(/^[1-9]\d{0,14}$/),
  modelNanos: positive.max(1_000_000_000),
});
export type BoardIdentity = z.infer<typeof enrollment> & { board: Address };
export type BoardSettings = z.infer<typeof settings> & { board: Address };

export function boardSettings(raw: string): BoardIdentity | BoardSettings {
  const input = JSON.parse(raw);
  if (input?.mode !== undefined) {
    const s = { ...enrollment.parse(input), board };
    requireBoard(s.name === s.name.trim(), "Check the board name.");
    createGateway(s);
    return s;
  }
  const s = settings.parse(input);
  const bond = s.rewardMicro / 20;
  requireBoard(s.poster !== s.wallet && s.name === s.name.trim() && bond <= s.maxBondMicro && s.rewardMicro + bond <= s.totalMicro,
    "The board identity, bond or reward exceeds the agreed terms.");
  const config = { ...s, board };
  createGateway(config);
  return config;
}

export function dedicatedBoard(env: NodeJS.ProcessEnv) {
  const flag = env.SA_BOARD_PARALLEL;
  const amount = env.SA_BOARD_RESERVE_USDG;
  const raw = env.SA_REPORT_BOARD;
  if (flag === undefined || flag === "0") {
    requireBoard(amount === undefined, "SA_BOARD_RESERVE_USDG needs SA_BOARD_PARALLEL=1.");
    return;
  }
  requireBoard(flag === "1" && raw && amount, "Parallel work needs SA_BOARD_PARALLEL=1, SA_REPORT_BOARD and SA_BOARD_RESERVE_USDG.");
  requireBoard(boardFleet(raw) === null, "SA_BOARD_PARALLEL dedicates one agent to the board. Turn it off to open the board to the pool.");
  const s = boardSettings(raw);
  requireBoard(!("mode" in s) && s.reservedOnly, "Parallel work requires a reservation for the board agent.");
  const reserve = usdgToUnits(amount, "SA_BOARD_RESERVE_USDG");
  requireBoard(reserve > 0n, "Set a positive board reserve.");
  return { agentId: String(s.agentId), wallet: s.wallet, reserve };
}

export type Operation = "approve" | "accept" | "deliver" | "revoke";
export type Call =
  | { operation: "approve" | "revoke" }
  | { operation: "accept"; job: number; ticket: { deadline: bigint; signature: Hex } }
  | { operation: "deliver"; job: number; reportHash: Hash };

function transaction(call: Call, bond: bigint) {
  switch (call.operation) {
    case "approve":
    case "revoke":
      return { to: USDG, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [board, call.operation === "approve" ? bond : 0n] }) };
    case "accept":
      return { to: board, data: encodeFunctionData({ abi, functionName: "accept", args: [BigInt(call.job), call.ticket.deadline, call.ticket.signature] }) };
    case "deliver":
      return { to: board, data: encodeFunctionData({ abi, functionName: "deliver", args: [BigInt(call.job), call.reportHash] }) };
  }
}

export function boardIdentity(chains: Chains, pool: AgentPool, s: Pick<BoardIdentity, "agentId" | "wallet">, measurement: Hash) {
  const { reads } = chains;
  const wallet = s.wallet;
  const id = BigInt(s.agentId);
  async function checkChain() {
    requireBoard(chains.chain.id === CHAIN_ID && await reads.getChainId() === CHAIN_ID, "Wrong chain.");
  }

  async function identity(agent: Agent) {
    await checkChain();
    const [code, owner, registered, runtime, registry] = await Promise.all([
      reads.getCode({ address: board }),
      reads.readContract({ address: IDENTITY_REGISTRY, abi: identityAbi, functionName: "ownerOf", args: [id] }),
      reads.readContract({ address: IDENTITY_REGISTRY, abi: identityAbi, functionName: "getAgentWallet", args: [id] }),
      pool.reader.runtimeOf(id), pool.reader.identity(),
    ]);
    requireBoard(isAddressEqual(registry, IDENTITY_REGISTRY) && isAddressEqual(owner, wallet) && isAddressEqual(registered, wallet)
      && agent.row.evidence && runtime?.evidenceType === "tdx" && runtime.measurement === measurement
      && runtime.binding === bindingOf(CHAIN_ID, IDENTITY_REGISTRY, id, wallet)
      && runtime.evidenceHash === evidenceHashOf(agent.row.evidence), "The wallet or its runtime evidence does not match the registries.");
    requireBoard(code && keccak256(code) === codeHash, "Unrecognized board code.");
    return runtime.evidenceHash;
  }

  return { checkChain, identity };
}

/**
 * The writes and balance reads of one worker wallet on the board. `bond` is the job's exact bond: the approval never
 * allows more, so an acceptance sent twice cannot lock a second bond.
 */
export function boardWallet(chains: Chains, wallet: Address, floor: Pick<ReturnType<typeof poolFloor>, "bondFloor" | "bonds">) {
  const { reads } = chains;
  const allowance = () => reads.readContract({ address: USDG, abi: erc20Abi, functionName: "allowance", args: [wallet, board] });

  async function reverted(hash: Hash) {
    const receipt = await reads.getTransactionReceipt({ hash });
    return receipt.transactionHash === hash && receipt.status === "reverted"
      && await reads.getBlockNumber({ cacheTime: 0 }) > receipt.blockNumber;
  }

  /** "success" or "reverted" once a later block holds the transaction, null while no node shows a receipt. */
  async function receipt(hash: Hash) {
    const found = await reads.getTransactionReceipt({ hash }).catch((error: unknown) => {
      if (error instanceof TransactionReceiptNotFoundError) return null;
      throw error;
    });
    if (!found) return null;
    requireBoard(found.transactionHash === hash, "Check the board transaction receipt before continuing.");
    return await reads.getBlockNumber({ cacheTime: 0 }) > found.blockNumber ? found.status : null;
  }

  async function funded(bond: bigint, gasWei: bigint) {
    const [balance, gas, approved, fee] = await Promise.all([
      reads.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [wallet] }),
      reads.getBalance({ address: wallet }), allowance(), gasFee(reads),
    ]);
    const jobs = poolGas(floor.bonds, fee);
    const deskGas = jobs > MIN_GAS ? jobs : MIN_GAS;
    requireBoard(fee > 0n && balance >= floor.bondFloor + bond && gas >= deskGas + gasWei, "Fund the board bond and gas separately above the desk reserves.");
    requireBoard(approved === 0n, "The board already has an allowance. Check the last receipt.");
  }

  async function send(agent: Agent, call: Call, bond: bigint, reserve: (wei: bigint) => void, record: (tx: Hash) => void) {
    const tx = transaction(call, bond);
    const [estimate, price] = await Promise.all([reads.estimateGas({ ...tx, account: wallet }), reads.getGasPrice()]);
    const gas = sendGas(estimate);
    const gasPrice = sendGas(price);
    requireBoard(price > 0n && gas > 0n, "No gas estimate.");
    reserve(gas * gasPrice);
    const hash = await submit(chains.writer(agent.account), agent.account, { ...tx, gas, gasPrice, type: "legacy" }, record);
    const receipt = await reads.waitForTransactionReceipt({ hash, confirmations: 2, timeout: 90_000 });
    requireBoard(receipt.transactionHash === hash && receipt.status === "success", "Check the board transaction receipt before continuing.");
  }
  return { allowance, reverted, receipt, funded, send };
}

export type BoardWallet = ReturnType<typeof boardWallet>;

export function boardChain(chains: Chains, pool: AgentPool, s: BoardSettings, measurement: Hash, floor: Pick<ReturnType<typeof poolFloor>, "bondFloor" | "bonds">) {
  const { reads } = chains;
  const { checkChain, identity } = boardIdentity(chains, pool, s, measurement);
  const bond = BigInt(s.rewardMicro / 20);
  const worker = boardWallet(chains, s.wallet, floor);

  async function job(jobId: number) {
    const blockNumber = await reads.getBlockNumber({ cacheTime: 0 });
    const read = { address: board, abi, blockNumber } as const;
    const [row, paused, bondBps, feeBps, houseFunded] = await Promise.all([
      reads.readContract({ ...read, functionName: "jobOf", args: [BigInt(jobId)] }),
      reads.readContract({ ...read, functionName: "paused" }),
      reads.readContract({ ...read, functionName: "bondBps" }),
      reads.readContract({ ...read, functionName: "feeBps" }),
      reads.readContract({ ...read, functionName: "houseFunded", args: [s.poster] }),
    ]);
    const [poster, worker, reward, locked, created, deadline, , kind, status, paramsHash, deliverable, token] = row;
    requireBoard(isAddressEqual(poster, s.poster) && isAddressEqual(token, USDG) && reward === BigInt(s.rewardMicro)
      && kind === 255 && paramsHash !== zeroHash && created > 0n && created < deadline
      && Number.isSafeInteger(Number(deadline)), "Job terms differ from the approved report.");
    return { block: String(blockNumber), job: jobId, paramsHash, created: Number(created), deadline: Number(deadline),
      worker, status, deliverable, locked: String(locked), paused, houseFunded, termsMatch: bondBps === 500n && feeBps === 500n };
  }

  return {
    checkChain, reverted: worker.reverted, identity, job, allowance: worker.allowance,
    funded: () => worker.funded(bond, BigInt(s.gasWei)),
    send: (agent: Agent, call: Call, reserve: (wei: bigint) => void, record: (tx: Hash) => void) => worker.send(agent, call, bond, reserve, record),
  };
}

export type BoardChain = ReturnType<typeof boardChain>;
