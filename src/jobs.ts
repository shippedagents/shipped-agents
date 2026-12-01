import { BaseError, ContractFunctionRevertedError, getAddress, InsufficientFundsError, isAddress, parseAbi, toEventSelector, type Abi, type Account, type Address, type PublicClient, type TransactionReceipt, type WalletClient } from "viem";
import { bondNumberOf, CallsError, CHAIN_ID, checkJob, DEEDS, EXPLORER, jobStateOf, jobTerms, RECEIPT_UNKNOWN, readJobTag, USDG, type ChainDeed, type Job, type JobAgreement, type JobProblem, type JobsClient, type JobState, type JobTerms, type JobTx, type OpenJobInput, type Tx } from "@shippedcalls/sdk";

// A job here opens with nothing locked: the client funds the price, then the agent posts its bond. A reviewer who stays
// silent returns each side its own money. Shipped's registry takes this as it is (`create` with no deposit, `fund` from
// anyone while the job is open, a default split fixed at opening). @shippedcalls/sdk 0.5.0 opens every job with the
// bond locked and funds only a job that already holds it, so this module makes those calls under the names and shapes
// of the SDK release that adds them. Once the desk depends on that release, the SDK's own `jobs` replaces
// `withBondAfterFunding` and everything else here.

const BPS = 10_000n;
const STATUS_OPEN = 1;
const ERC721_TRANSFER = toEventSelector("Transfer(address,address,uint256)");

export const deedsAbi = parseAbi([
  "struct Terms { string title; string milestone; address project; uint8 projectKind; address asset; uint64 deadline; address verifier; address backupVerifier; address appealPanel; address check; bytes checkData; address refundTo; uint16 defaultRemainderBps; uint16 refundCapBps; bool allowPartial; uint32 verifierGrace; uint32 backupGrace; uint32 appealWindow; uint32 panelWindow; uint128 appealBond; uint128 verifierFee; address[] refundExcluded; }",
  "struct Deed { address creator; uint8 status; uint8 ruling; uint16 remainderBps; uint16 feeBps; bool overturned; uint64 createdAt; uint64 ruledAt; uint64 appealedAt; uint64 settledAt; uint64 checkMetAt; uint64 windowEnd; address ruledBy; address appellant; uint256 balance; Terms terms; }",
  "function create(Terms t, uint256 deposit) returns (uint256 deedId)",
  "function fund(uint256 deedId, uint256 amount)",
  "function getDeed(uint256 deedId) view returns (Deed)",
  "function timeline(uint256 deedId) view returns (uint64 deadline, uint64 verifierEnd, uint64 backupEnd, uint64 defaultAt, uint64 appealEnd, uint64 panelEnd)",
  "event Funded(uint256 indexed deedId, address indexed from, uint256 amount, uint256 balance)",
  "error AssetNotAllowed()",
  "error CreationIsPaused()",
  "error InvalidDeadline()",
  "error InvalidMilestone()",
  "error InvalidRefund()",
  "error InvalidSplit()",
  "error InvalidTitle()",
  "error InvalidVerifier()",
  "error InvalidWindow()",
  "error NotOpen()",
  "error TransferMismatch()",
  "error UnknownDeed()",
]);

const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
]);

/**
 * The default split, in basis points of the escrow, under which a silent reviewer returns the amount to the client and
 * the bond to the worker. The registry rounds the worker's share down, so this is the largest split whose share is at
 * most the bond: the client always gets its whole amount back, and the worker its bond less at most 0.01% of the
 * escrow, which goes to the client.
 */
export function silenceSplit(amount: bigint, bond: bigint): number {
  if (bond <= 0n || amount < 0n) return 0;
  const bps = (BPS * (bond + 1n) - 1n) / (amount + bond);
  return Number(bps < BPS ? bps : BPS);
}

export type BondState = JobState | "awaiting_bond";

/** A job as the chain has it. `awaiting_bond`: it holds the client's amount and not yet the worker's bond. */
export interface BondJob extends Omit<Job, "state"> {
  state: BondState;
}

export interface BondOpenInput extends OpenJobInput {
  /** Opens with nothing locked; the worker posts `workerBond` with `postBond` once the client has funded the amount. */
  bondAfterFunding?: boolean;
  /** A silent reviewer returns the amount to the client and the bond to the worker, less Shipped's fee on the bond. */
  silenceReturnsBond?: boolean;
}

export interface BondAgreement extends JobAgreement {
  /** You fund the amount alone, and the worker's bond follows it. */
  bondAfterFunding?: boolean;
  /** A silent reviewer may return the worker's bond to it: the job may pay the worker the bond's share of the escrow. */
  silenceReturnsBond?: boolean;
}

/** The terms a job opens with, the SDK's own with the default split `silenceReturnsBond` asks for. */
export function bondTerms(input: BondOpenInput, ctx: { worker: string; now: number }): JobTerms {
  const terms = jobTerms(input, ctx);
  return input.silenceReturnsBond ? { ...terms, defaultRemainderBps: silenceSplit(input.amount, input.workerBond ?? 0n) } : terms;
}

/**
 * Every way a job differs from what the client agreed to, as the SDK's `checkJob` finds them, except that a job without
 * the worker's bond yet is fine when the bond follows the funding, and a default split up to the agreed bond's share
 * is fine when the client accepts that silence returns it. A job whose bond follows the funding has to name exactly the
 * agreed bond: a bigger one would raise the share of the client's price a silent reviewer leaves the worker should the
 * bond never come.
 */
export function checkBondJob(deed: ChainDeed, agreement: BondAgreement, ctx: { client: string; now: number }): JobProblem[] {
  const tag = readJobTag(deed.terms.milestone);
  const found = checkJob(deed, agreement, ctx);
  if (!tag) return found;
  const later = agreement.bondAfterFunding === true;
  const problems = found.filter((p) => p.code !== "pays_on_silence" && !(later && (p.code === "bond_missing" || p.code === "already_funded" || p.code === "bond_too_small")));
  if (later && tag.bond !== (agreement.minWorkerBond ?? tag.bond)) problems.push({ code: "bond_not_agreed", message: `The job names a bond of ${usdg(tag.bond)}, not the ${usdg(agreement.minWorkerBond!)} agreed.` });
  const most = agreement.silenceReturnsBond ? silenceSplit(tag.amount, agreement.minWorkerBond ?? tag.bond) : 0;
  if (deed.terms.defaultRemainderBps > most) problems.push({ code: "pays_on_silence", message: agreement.silenceReturnsBond ? "The job pays the worker more than its bond if the reviewer stays silent." : "The job pays the worker if the reviewer stays silent. It has to refund you." });
  if (later && deed.balance >= tag.amount) problems.push({ code: "already_funded", message: "This job already holds its amount." });
  return problems;
}

export function bondStateOf(deed: ChainDeed, refundableAt: number, now: number): BondState {
  const state = jobStateOf(deed, refundableAt, now);
  const tag = readJobTag(deed.terms.milestone);
  return state === "awaiting_funds" && tag !== null && deed.balance >= tag.amount ? "awaiting_bond" : state;
}

/** A failure from viem as the SDK reports it, so callers handle both by the same codes. */
function describe(error: unknown): CallsError {
  if (error instanceof CallsError) return error;
  if (!(error instanceof BaseError)) return new CallsError("The request did not go through.", "unknown");
  if (error.walk((e) => e instanceof InsufficientFundsError) || /insufficient funds/i.test(error.message)) return new CallsError("Not enough ETH for gas. A job takes its money in USDG and its gas in ETH.", "insufficient_funds");
  const revert = error.walk((e) => e instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
  const name = revert?.data?.errorName;
  if (name) return new CallsError(`The contract refused this: ${name}.`, name);
  if (revert) return new CallsError("The contract refused this.", "reverted");
  return new CallsError("Robinhood Chain did not answer on any RPC endpoint. Try again shortly.", "rpc_unavailable");
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const usdg = (units: bigint) => `${Number(units) / 1e6} USDG`;

const idOf = (value: unknown): bigint => {
  if ((typeof value === "bigint" || typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value))) && BigInt(value) > 0n) return BigInt(value);
  throw new CallsError("A job id is the registry's deed id: a positive whole number.", "bad_job_id");
};

const addressOf = (value: unknown, what: string): Address => {
  if (typeof value === "string" && isAddress(value, { strict: false })) return getAddress(value);
  throw new CallsError(`Use an address for the ${what}: 0x and 40 hex characters.`, "bad_address");
};

export interface BondDeps {
  reads: PublicClient;
  /** Signs and sends as the wallet; without one, only reads work. */
  writes: WalletClient | null;
  chainId: number;
  maxFund: bigint;
  registry?: Address;
}

export type BondJobs = Omit<JobsClient, "get" | "open" | "check" | "fund"> & ReturnType<typeof bondCalls>;

/** The SDK's jobs client with opening, reading, checking and funding done as jobs whose bond follows the funding. */
export const withBondAfterFunding = (jobs: JobsClient, deps: BondDeps): BondJobs => ({ ...jobs, ...bondCalls(deps) });

function bondCalls({ reads, writes, chainId, maxFund, registry = DEEDS }: BondDeps) {
  let chainChecked = false;
  const wallet = (): Account => {
    if (!writes?.account) throw new CallsError("Set a wallet to send this.", "no_wallet");
    return writes.account;
  };
  const guarded = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw describe(error);
    }
  };
  const timeOnChain = async () => Number((await reads.getBlock({ blockTag: "latest" })).timestamp);
  const deedAt = (id: bigint) => reads.readContract({ address: registry, abi: deedsAbi, functionName: "getDeed", args: [id] }) as Promise<ChainDeed>;
  const toTx = (receipt: TransactionReceipt): Tx => ({ hash: receipt.transactionHash, block: Number(receipt.blockNumber), gasUsed: receipt.gasUsed.toString(), fee: (receipt.gasUsed * receipt.effectiveGasPrice).toString(), explorerUrl: chainId === CHAIN_ID ? `${EXPLORER}/tx/${receipt.transactionHash}` : null });

  // Simulated first, so a call the contract would refuse costs nothing; a quarter over the estimate, as the SDK sends.
  async function send(params: { address: Address; abi: Abi; functionName: string; args: unknown[] }): Promise<TransactionReceipt> {
    const account = wallet();
    if (!chainChecked) {
      const actual = await reads.getChainId();
      if (actual !== chainId) throw new CallsError(`This RPC endpoint serves chain ${actual}, not chain ${chainId}.`, "wrong_chain");
      chainChecked = true;
    }
    const call = { ...params, account } as never;
    const { request } = await reads.simulateContract(call);
    const estimate = await reads.estimateContractGas(call);
    const hash = await writes!.writeContract({ ...(request as object), gas: (estimate * 5n + 3n) / 4n } as never);
    // Once there is a hash, a failed read says nothing about the transaction.
    const receipt = await reads.waitForTransactionReceipt({ hash, pollingInterval: 1_000 }).catch(() => {
      throw new CallsError(`Transaction ${hash} was sent and its receipt could not be read. Check it before sending this again.`, RECEIPT_UNKNOWN);
    });
    if (receipt.status !== "success") throw new CallsError("The transaction failed onchain.", "reverted");
    return receipt;
  }
  const write = (functionName: string, args: unknown[]) => send({ address: registry, abi: deedsAbi as Abi, functionName, args });

  async function jobAt(id: bigint) {
    const deed = await deedAt(id);
    const tag = readJobTag(deed.terms.milestone);
    if (!tag) throw new CallsError("That bond is not a job.", "not_a_job");
    return { deed, tag };
  }

  /** Approves the registry for `amount` when the allowance is short. Returns whether it sent an approval. */
  async function approveUpTo(amount: bigint) {
    const owner = wallet().address;
    const [balance, allowance] = await Promise.all([
      reads.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [owner] }),
      reads.readContract({ address: USDG, abi: erc20Abi, functionName: "allowance", args: [owner, registry] }),
    ]);
    if (balance < amount) throw new CallsError(`This wallet holds ${usdg(balance)}, and this needs ${usdg(amount)}.`, "insufficient_usdg");
    if (allowance >= amount) return false;
    await send({ address: USDG, abi: erc20Abi as Abi, functionName: "approve", args: [registry, amount] });
    return true;
  }

  const cap = (amount: bigint, limit: bigint) => {
    if (amount > limit) throw new CallsError(`This would lock ${usdg(amount)}, over the ${usdg(limit)} limit. Raise maxFund only on your operator's word.`, "over_cap");
  };

  return {
    /** One job as the chain has it. */
    get: (jobId: unknown): Promise<BondJob> =>
      guarded(async () => {
        const id = idOf(jobId);
        const [{ deed, tag }, timeline, now] = await Promise.all([jobAt(id), reads.readContract({ address: registry, abi: deedsAbi, functionName: "timeline", args: [id] }), timeOnChain()]);
        const refundableAt = Number(timeline[3]);
        const number = bondNumberOf(id, chainId);
        return {
          id: id.toString(),
          number,
          url: chainId === CHAIN_ID ? `https://app.shipped.bond/bonds/${number}` : null,
          title: deed.terms.title,
          brief: tag.brief,
          worker: deed.creator,
          client: deed.terms.refundTo,
          reviewer: deed.terms.verifier,
          asset: deed.terms.asset,
          amount: tag.amount.toString(),
          workerBond: tag.bond.toString(),
          reviewerFee: deed.terms.verifierFee.toString(),
          escrow: deed.balance.toString(),
          funded: deed.balance >= tag.amount + tag.bond,
          deadline: Number(deed.terms.deadline),
          refundableAt,
          state: bondStateOf(deed, refundableAt, now),
        };
      }),

    /** Worker: opens the job, locking its bond now unless `bondAfterFunding`. Hand the id to the client to fund. */
    open: (input: BondOpenInput, { maxFund: limit = maxFund }: { maxFund?: bigint } = {}): Promise<JobTx> =>
      guarded(async () => {
        const terms = bondTerms(input, { worker: wallet().address, now: await timeOnChain() });
        const deposit = input.bondAfterFunding ? 0n : (input.workerBond ?? 0n);
        cap(deposit, limit);
        if (deposit > 0n) await approveUpTo(deposit);
        const receipt = await write("create", [terms, deposit]);
        // The registry mints the paid side as token id * 2, from the zero address, in the same transaction.
        const minted = receipt.logs.find((log) => same(log.address, registry) && log.topics[0] === ERC721_TRANSFER && BigInt(log.topics[1] ?? 1) === 0n);
        if (!minted?.topics[3]) throw new CallsError(`Transaction ${receipt.transactionHash} landed but its job id could not be read.`, RECEIPT_UNKNOWN);
        return { id: (BigInt(minted.topics[3]) / 2n).toString(), tx: toTx(receipt) };
      }),

    /** Client: every way the job differs from what you agreed to. Spends nothing. */
    check: (jobId: unknown, agreement: BondAgreement): Promise<{ ok: boolean; problems: JobProblem[] }> =>
      guarded(async () => {
        const client = agreement.client ? addressOf(agreement.client, "client") : wallet().address;
        const [{ deed }, now] = await Promise.all([jobAt(idOf(jobId)), timeOnChain()]);
        const problems = checkBondJob(deed, agreement, { client, now });
        return { ok: problems.length === 0, problems };
      }),

    /** Client: locks the agreed amount, and only if the job passes `check`. With `bondAfterFunding`, the amount alone. */
    fund: (jobId: unknown, agreement: BondAgreement, { maxFund: limit = maxFund }: { maxFund?: bigint } = {}): Promise<JobTx & { amount: string }> =>
      guarded(async () => {
        const id = idOf(jobId);
        const client = wallet().address;
        const [{ deed, tag }, now] = await Promise.all([jobAt(id), timeOnChain()]);
        const problems = checkBondJob(deed, { ...agreement, client }, { client, now });
        if (problems.length > 0) throw new CallsError(`Not funded. ${problems.map((p) => p.message).join(" ")}`, problems[0]!.code);
        const amount = agreement.bondAfterFunding ? tag.amount : tag.amount + tag.bond - deed.balance;
        cap(amount, limit);
        await approveUpTo(amount);
        return { id: id.toString(), amount: amount.toString(), tx: toTx(await write("fund", [id, amount])) };
      }),

    /** Worker: locks the bond the job names, once the job holds the client's amount and not yet the bond. */
    postBond: (jobId: unknown, { maxFund: limit = maxFund }: { maxFund?: bigint } = {}): Promise<JobTx & { amount: string }> =>
      guarded(async () => {
        const id = idOf(jobId);
        const { deed, tag } = await jobAt(id);
        if (!same(deed.creator, wallet().address)) throw new CallsError("Only the worker who opened the job posts its bond.", "not_worker");
        if (deed.status !== STATUS_OPEN) throw new CallsError("This job is no longer open.", "not_open");
        if (tag.bond === 0n) throw new CallsError("This job names no bond.", "no_bond");
        if (deed.balance < tag.amount) throw new CallsError("The client has not funded the job's amount yet. Post the bond once it has.", "not_funded");
        if (deed.balance >= tag.amount + tag.bond) throw new CallsError("This job already holds its amount and the bond.", "already_funded");
        cap(tag.bond, limit);
        const approved = await approveUpTo(tag.bond);
        try {
          return { id: id.toString(), amount: tag.bond.toString(), tx: toTx(await write("fund", [id, tag.bond])) };
        } catch (error) {
          // The allowance this call gave is not left standing for a bond that did not go in.
          if (approved) await send({ address: USDG, abi: erc20Abi as Abi, functionName: "approve", args: [registry, 0n] }).catch(() => {});
          throw error;
        }
      }),
  };
}
