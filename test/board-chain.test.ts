import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { createTestClient, encodeFunctionData, erc20Abi, getAddress, http, keccak256, parseAbi, parseEther, zeroAddress, zeroHash, type Address, type Hash, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { MIN_GAS, type Agent, type AgentPool } from "../src/agents.ts";
import { zeniJob } from "../src/board/contract.ts";
import { board, boardChain, boardSettings, boardWallet, type Call } from "../src/board/chain.ts";
import { CHAIN_ID, connect, IDENTITY_REGISTRY, USDG, type Chains } from "../src/chain.ts";
import { evidenceHashOf } from "../src/evidence.ts";
import { bindingOf } from "../src/registry.ts";
import { freePort, tool } from "./anvil.ts";

const digest = (s: string) => keccak256(Buffer.from(s));
const wallet = `0x${"11".repeat(20)}` as Address;
const poster = `0x${"22".repeat(20)}` as Address;
const measurement = digest("measured");
const evidence = "test document";
const floor = 900_000n;
const bond = 50_000n;
const terms = {
  origin: "https://agents.board.example", site: "board.example", title: "Test Board", agentId: 7, wallet, name: "Desk 7",
  poster, rewardMicro: 1_000_000, totalMicro: 1_050_000, maxBondMicro: Number(bond), gasWei: "300000000000000", modelNanos: 900_000_000,
};
const parsed = boardSettings(JSON.stringify(terms));
assert.ok(!("mode" in parsed));
const settings = parsed;

test("the release pins one external poster, an exact bond and a bounded total", () => {
  for (const change of [
    { board: poster }, { wallet: zeroAddress }, { poster: wallet }, { origin: "http://board.example" },
    { rewardMicro: 999_999 }, { totalMicro: terms.totalMicro - 1 }, { maxBondMicro: Number(bond) - 1 },
    { agentId: Number.MAX_SAFE_INTEGER + 1 }, { gasWei: "0" }, { modelNanos: 1_000_000_001 },
  ]) assert.throws(() => boardSettings(JSON.stringify({ ...terms, ...change })));
});

function fixture(reserve: Parameters<typeof boardChain>[4] = { bondFloor: floor, bonds: 2n }) {
  const values = {
    chain: CHAIN_ID, registry: IDENTITY_REGISTRY, ownerOf: wallet, getAgentWallet: wallet,
    runtime: { evidenceType: "tdx", measurement, binding: bindingOf(CHAIN_ID, IDENTITY_REGISTRY, 7n, wallet), evidenceHash: evidenceHashOf(evidence) },
    fee: 1n, gas: MIN_GAS + BigInt(terms.gasWei), balanceOf: floor + bond, allowance: 0n,
    jobOf: [poster, zeroAddress, 1_000_000n, 0n, 100n, 1_800_000_000n, 0n, 255, 0, digest("brief"), zeroHash, USDG],
    paused: false, houseFunded: false, bondBps: 500n, feeBps: 500n,
    receipt: { transactionHash: digest("sent"), status: "reverted", blockNumber: 509n },
  };
  const pool = {
    reader: {
      identity: async () => values.registry,
      runtimeOf: async (id: bigint) => { assert.equal(id, 7n); return values.runtime; },
    },
  } as unknown as AgentPool;
  const reads = {
    getChainId: async () => values.chain,
    estimateFeesPerGas: async () => ({ maxFeePerGas: values.fee }),
    getBlockNumber: async () => 509n,
    getTransactionReceipt: async () => values.receipt,
    getCode: async ({ address }: { address: Address }) => { assert.equal(address, board); return "0x00"; },
    getBalance: async ({ address }: { address: Address }) => { assert.equal(address, wallet); return values.gas; },
    async readContract({ functionName, address, args, blockNumber }: { functionName: keyof typeof values; address: Address; args?: unknown[]; blockNumber?: bigint }) {
      if (functionName === "balanceOf" || functionName === "allowance") {
        assert.equal(address, USDG);
        assert.deepEqual(args, functionName === "allowance" ? [wallet, board] : [wallet]);
      } else if (functionName === "ownerOf" || functionName === "getAgentWallet") {
        assert.equal(address, IDENTITY_REGISTRY);
        assert.deepEqual(args, [7n]);
      } else {
        assert.equal(address, board);
        assert.equal(blockNumber, 509n);
        if (functionName === "houseFunded") assert.deepEqual(args, [poster]);
        if (functionName === "jobOf") assert.deepEqual(args, [41n]);
      }
      return values[functionName];
    },
  };
  const chains = { reads, chain: { id: CHAIN_ID } } as unknown as Chains;
  return { values, chain: boardChain(chains, pool, settings, measurement, reserve) };
}

test("all job reads share a block and new terms never mask a pause", async () => {
  const { values, chain } = fixture();
  const job = await chain.job(41);
  assert.equal(job.block, "509");
  assert.equal(job.paramsHash, digest("brief"));
  assert.equal(job.created, 100);
  assert.equal(job.deadline, 1_800_000_000);
  assert.equal(job.termsMatch, true);
  assert.equal(job.paused, false);
  assert.equal(job.houseFunded, false);
  values.houseFunded = true;
  assert.equal((await chain.job(41)).houseFunded, true);
  values.paused = true;
  assert.equal((await chain.job(41)).paused, true);
  values.bondBps++;
  assert.equal((await chain.job(41)).termsMatch, false);
  values.bondBps--;
  values.feeBps--;
  assert.equal((await chain.job(41)).termsMatch, false);
});

test("wrong poster, reward, deadline, kind, brief or token cannot become an approved report", async () => {
  for (const [index, value] of [[0, wallet], [2, 1n], [4, 0n], [4, 1_800_000_000n], [5, 2n ** 54n], [7, 0], [9, zeroHash], [11, wallet]] as const) {
    const { values, chain } = fixture();
    values.jobOf[index] = value;
    await assert.rejects(chain.job(41), /terms differ/);
  }
});

test("the bond and transaction reserve must be additional to desk funds and allowance starts at zero", async () => {
  const { values, chain } = fixture();
  await chain.funded();
  values.gas--;
  await assert.rejects(chain.funded(), /reserves/);
  values.gas++;
  values.balanceOf--;
  await assert.rejects(chain.funded(), /reserves/);
  values.balanceOf++;
  values.allowance = 1n;
  assert.equal(await chain.allowance(), 1n);
  await assert.rejects(chain.funded(), /allowance/);
});

test("with the bond pool on, a board step keeps no job's gas back: the pool sends each job its gas as it needs it", async () => {
  const { values, chain } = fixture(() => ({ bondFloor: 0n, bonds: 0n, pooled: true }));
  values.fee = 25_000_000n;
  values.balanceOf = bond;
  values.gas = MIN_GAS + BigInt(terms.gasWei);
  await chain.funded();
  values.gas--;
  await assert.rejects(chain.funded(), /reserves/, "it still keeps the agent's floor");
});

test("a reserve read at each check holds back what the desk owes at that moment, and never less than one job's gas", async () => {
  let reserve = { bondFloor: 0n, bonds: 0n };
  const { values, chain } = fixture(() => reserve);
  values.fee = 25_000_000n;
  values.balanceOf = bond;
  values.gas = MIN_GAS + BigInt(terms.gasWei);
  await assert.rejects(chain.funded(), /reserves/, "with no hire owed, one job's gas still stays for the next");
  values.gas = 3_246_200n * values.fee + BigInt(terms.gasWei);
  await chain.funded();
  reserve = { bondFloor: 1n, bonds: 1n };
  await assert.rejects(chain.funded(), /reserves/, "an accepted hire now waits for its bond");
  values.balanceOf = bond + 1n;
  await chain.funded();
  reserve = { bondFloor: 1n, bonds: 2n };
  await assert.rejects(chain.funded(), /reserves/, "and two hires for two jobs' gas");
  values.gas = 2n * 3_246_200n * values.fee + BigInt(terms.gasWei);
  await chain.funded();
});

test("preserve the desk gas for all its funded jobs when gas prices rise", async () => {
  const { values, chain } = fixture();
  values.fee = 25_000_000n;
  await assert.rejects(chain.funded(), /reserves/);
  values.gas = 2n * 3_246_200n * values.fee + BigInt(terms.gasWei);
  await chain.funded();
  values.gas--;
  await assert.rejects(chain.funded(), /reserves/);
  values.fee = 0n;
  await assert.rejects(chain.funded(), /reserves/);
});

test("the registry must bind the agent wallet and current hardware evidence on the correct chain", async () => {
  const agent = { row: { evidence } } as Agent;
  const { values, chain } = fixture();
  await assert.rejects(chain.identity(agent), /board code/);
  values.chain = 31337;
  await assert.rejects(chain.identity(agent), /Wrong chain/);
  for (const change of [{ registry: poster }, { ownerOf: poster }, { getAgentWallet: poster }]) {
    const f = fixture();
    Object.assign(f.values, change);
    await assert.rejects(f.chain.identity(agent), /registries/);
  }
  for (const change of [{ evidenceType: "dev" }, { measurement: zeroHash }, { binding: zeroHash }, { evidenceHash: zeroHash }]) {
    const f = fixture();
    Object.assign(f.values.runtime, change);
    await assert.rejects(f.chain.identity(agent), /registries/);
  }
});

test("a claim or appeal reads the job on two hosts or not at all", async () => {
  const one = { reads: {}, chain: { id: CHAIN_ID }, urls: ["https://one.example/a", "https://one.example/b"] } as unknown as Chains;
  const worker = boardChain(one, {} as AgentPool, settings, measurement, { bondFloor: floor, bonds: 2n });
  await assert.rejects(worker.agreed(41), /two hosts/);
});

test("only a matching revert below the chain head can be retried", async () => {
  const { values, chain } = fixture();
  const hash = digest("sent");
  assert.equal(await chain.reverted(hash), false);
  values.receipt.blockNumber--;
  assert.equal(await chain.reverted(hash), true);
  assert.equal(await chain.reverted(digest("different")), false);
  values.receipt.status = "success";
  assert.equal(await chain.reverted(hash), false);
});

test("a local wallet signs only the six exact calls, with explicit fees reserved before broadcast", async (t) => {
  const port = await freePort();
  const node = spawn(tool("anvil"), ["--host", "127.0.0.1", "--port", String(port), "--chain-id", "31337", "--silent"], { stdio: "ignore" });
  t.after(() => { node.kill(); });
  const url = `http://127.0.0.1:${port}`;
  const chains = connect({ chainId: 31337, rpc: url, env: {} });
  const { reads } = chains;
  reads.pollingInterval = 20;
  const client = createTestClient({ chain: chains.chain, mode: "anvil", transport: http(url) });
  assert.equal(await reads.getChainId(), 31337);
  const account = privateKeyToAccount(generatePrivateKey());
  await client.setBalance({ address: account.address, value: parseEther("1") });
  const agent = { account } as Agent;
  const wait = reads.waitForTransactionReceipt;
  reads.waitForTransactionReceipt = async (request) => {
    assert.equal(request.confirmations, 2);
    await client.mine({ blocks: 2 });
    return wait({ ...request, timeout: 5000 });
  };
  const worker = boardChain(chains, {} as AgentPool, { ...settings, wallet: account.address }, measurement, { bondFloor: floor, bonds: 2n });
  await assert.rejects(worker.checkChain(), /Wrong chain/);
  await assert.rejects(worker.reverted(digest("missing")));
  const ticket = { signature: `0x${"44".repeat(65)}` as Hex, deadline: 1_800_000_000n };
  const reportHash = digest("only the exact report");
  const calls = parseAbi(["function accept(uint256,uint64,bytes)", "function deliver(uint256,bytes32)"]);
  const cases: [Call, Address, Hex][] = [
    [{ operation: "approve" }, USDG, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [board, bond] })],
    [{ operation: "accept", job: 41, ticket }, board, encodeFunctionData({ abi: calls, functionName: "accept", args: [41n, ticket.deadline, ticket.signature] })],
    [{ operation: "deliver", job: 41, reportHash }, board, encodeFunctionData({ abi: calls, functionName: "deliver", args: [41n, reportHash] })],
    [{ operation: "revoke" }, USDG, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [board, 0n] })],
    // The selectors the deployed board answers to, read from its code.
    [{ operation: "claim", job: 41 }, board, `0x7467d771${"0".repeat(62)}29`],
    [{ operation: "appeal", job: 41 }, board, `0x038dcf14${"0".repeat(62)}29`],
  ];
  await assert.rejects(worker.send(agent, cases[0]![0], () => { throw new Error("over budget"); }, () => assert.fail()), /over budget/);
  assert.equal(await reads.getTransactionCount({ address: account.address }), 0);
  for (const [call, to, data] of cases) {
    const gas = (await reads.estimateGas({ account: account.address, to, data })) * 5n / 4n;
    const gasPrice = (await reads.getGasPrice()) * 5n / 4n;
    const events: (Hash | bigint)[] = [];
    await worker.send(agent, call, (wei) => events.push(wei), (hash) => events.push(hash));
    assert.equal(events.length, 2);
    assert.equal(events[0], gas * gasPrice);
    const hash = events[1] as Hash;
    const tx = await reads.getTransaction({ hash });
    assert.equal(getAddress(tx.from), account.address);
    assert.equal(getAddress(tx.to!), to);
    assert.equal(tx.input, data);
    assert.equal(tx.type, "legacy");
    assert.equal(tx.value, 0n);
    assert.equal(tx.gas, gas);
    assert.equal(tx.gasPrice, gasPrice);
    assert.equal(await worker.reverted(hash), false);
  }

  // Where a transaction with no receipt stands: signed and never sent, then passed by another at its nonce.
  const nonce = await reads.getTransactionCount({ address: account.address });
  const unsent = keccak256(await account.signTransaction({ to: board, data: cases[4]![2], nonce, gas: 100_000n, gasPrice: await reads.getGasPrice(), chainId: 31337, type: "legacy" }));
  assert.equal(await worker.standing(unsent, nonce), "free");
  const taken: Hash[] = [];
  await worker.send(agent, cases[4]![0], () => {}, (hash) => taken.push(hash));
  assert.equal(await worker.standing(unsent, nonce), "passed");
  assert.equal(await worker.standing(taken[0]!, nonce), "held", "a node has the one that took the nonce");
  // Journalled before nonces were: only whether the node has it.
  assert.equal(await worker.standing(unsent), "free");
  assert.equal(await worker.standing(taken[0]!), "held");

  // A wallet with too little ETH for the gas signs nothing.
  await client.setBalance({ address: account.address, value: 1n });
  await assert.rejects(worker.send(agent, cases[5]![0], () => assert.fail(), () => assert.fail()), /The agent's wallet holds 0\.000000000000000001 ETH, and this appeal needs/);
  await client.setBalance({ address: account.address, value: parseEther("1") });

  // A contract can start reverting after estimation, even when the wallet submitted exactly what it estimated.
  const estimate = reads.estimateGas;
  reads.estimateGas = async (request) => {
    const gas = await estimate(request);
    await client.setCode({ address: board, bytecode: "0x60006000fd" });
    return gas;
  };
  const failed: Hash[] = [];
  await assert.rejects(worker.send(agent, cases[2]![0], (wei) => assert.ok(wei > 0n), (hash) => failed.push(hash)), /receipt/);
  assert.equal(failed.length, 1);
  assert.equal(await worker.reverted(failed[0]!), true);
});

test("ZENI requires its own balance and zero board allowances while retaining the USDG and gas floors", async () => {
  const amount = 20n * 10n ** 18n;
  const s = {
    ...settings, origin: zeniJob.origin, site: "tokyofuturo.xyz", title: "Tokyo Futuro", name: zeniJob.name,
    wallet: zeniJob.wallet, poster: zeniJob.poster, agentId: zeniJob.agentId,
  };
  const balances = { usdg: floor, zeni: amount, gas: MIN_GAS + BigInt(s.gasWei), decimals: 18, approved: 0n, approvedUsdg: 0n };
  const txs: [Address, Hex][] = [];
  const reads = {
    estimateFeesPerGas: async () => ({ maxFeePerGas: 1n }),
    getBalance: async () => balances.gas,
    getGasPrice: async () => 1n,
    estimateGas: async ({ to, data }: { to: Address; data: Hex }) => { txs.push([to, data]); return 100n; },
    async readContract({ functionName, address, args }: { functionName: string; address: Address; args?: Address[] }) {
      if (functionName === "decimals") {
        assert.equal(address, zeniJob.token);
        return balances.decimals;
      }
      assert.equal(args?.[0], s.wallet);
      if (functionName === "balanceOf") return address === USDG ? balances.usdg : balances.zeni;
      assert.equal(functionName, "allowance");
      assert.equal(args?.[1], board);
      return address === USDG ? balances.approvedUsdg : balances.approved;
    },
  };
  const chains = { reads, chain: { id: CHAIN_ID } } as unknown as Chains;
  const make = (change = {}) => boardChain(chains, {} as AgentPool, { ...s, ...change }, measurement, { bondFloor: floor, bonds: 1n });
  const chain = make();
  const job = zeniJob.id;
  await chain.funded(job);
  await assert.rejects(chain.funded(job + 1), /reserves/);
  for (const key of ["usdg", "zeni", "gas", "decimals", "approved", "approvedUsdg"] as const) {
    const saved = { ...balances };
    if (key === "approved" || key === "approvedUsdg") balances[key]++;
    else balances[key]--;
    await assert.rejects(chain.funded(job), /ZENI|reserves|allowance/);
    Object.assign(balances, saved);
  }
  for (const change of [{ wallet }, { poster }, { agentId: 7 }, { name: "Reader" }, { board: wallet }, { origin: settings.origin }]) {
    await assert.rejects(make(change).funded(job), /reserved/);
  }
  const agent = { id: BigInt(s.agentId), account: { address: s.wallet } } as Agent;
  for (const operation of ["approve", "revoke"] as const) {
    await assert.rejects(chain.send(agent, { operation, job }, () => { throw new Error("stop before signing"); }, () => assert.fail()), /stop before signing/);
  }
  assert.deepEqual(txs, [amount, 0n].map(n => [zeniJob.token, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [board, n] })]));
});

test("a ZENI transaction goes only from the Reader's wallet, for its job and bond, and no USDG job starts while a ZENI allowance is left", async () => {
  const s = {
    ...settings, origin: zeniJob.origin, site: "tokyofuturo.xyz", title: "Tokyo Futuro", name: zeniJob.name,
    wallet: zeniJob.wallet, poster: zeniJob.poster, agentId: zeniJob.agentId,
  };
  const zeniAllowance = { n: 0n };
  const reads = {
    estimateFeesPerGas: async () => ({ maxFeePerGas: 1n }), getBalance: async () => 10n ** 18n, getGasPrice: async () => 1n,
    estimateGas: async () => 100n, getCode: async () => "0x6000" as Hex,
    readContract: async ({ functionName, address }: { functionName: string; address: Address }) =>
      functionName === "allowance" ? (address === USDG ? 0n : zeniAllowance.n) : functionName === "decimals" ? 18 : 10n ** 24n,
  };
  const chains = { reads, chain: { id: CHAIN_ID } } as unknown as Chains;
  const reader = { id: BigInt(zeniJob.agentId), account: { address: zeniJob.wallet } } as Agent;
  const call = { operation: "approve", job: zeniJob.id } as Call;
  const stop = () => { throw new Error("stop before signing"); };
  const zeni = boardWallet(chains, zeniJob.wallet, { bondFloor: floor, bonds: 1n }, "ZENI");
  await assert.rejects(zeni.send(reader, call, zeniJob.bond, stop, () => assert.fail()), /stop before signing/);
  const wrong: [string, Promise<void>][] = [
    ["job", zeni.send(reader, { ...call, job: zeniJob.id + 1 } as Call, zeniJob.bond, stop, () => assert.fail())],
    ["bond", zeni.send(reader, call, zeniJob.bond - 1n, stop, () => assert.fail())],
    ["agent", zeni.send({ ...reader, id: 7n } as Agent, call, zeniJob.bond, stop, () => assert.fail())],
    ["signer", zeni.send({ ...reader, account: { address: wallet } } as Agent, call, zeniJob.bond, stop, () => assert.fail())],
    ["wallet", boardWallet(chains, wallet, { bondFloor: floor, bonds: 1n }, "ZENI").send({ ...reader, account: { address: wallet } } as Agent, call, zeniJob.bond, stop, () => assert.fail())],
    ["chain", boardWallet({ ...chains, chain: { id: 1 } } as unknown as Chains, zeniJob.wallet, { bondFloor: floor, bonds: 1n }, "ZENI").send(reader, call, zeniJob.bond, stop, () => assert.fail())],
  ];
  for (const [name, sent] of wrong) await assert.rejects(sent, /Wrong ZENI assignment/, name);

  // The job read on two hosts must be the approved one, on the token's own code.
  const at = {
    block: 9n, code: true, kind: 255, poster: zeniJob.poster, token: zeniJob.token, paramsHash: zeniJob.paramsHash as Hash, created: zeniJob.created,
    deadline: zeniJob.deadline, reward: zeniJob.reward, worker: zeroAddress, status: 0, deliverable: zeroHash, locked: 0n, paused: false, houseFunded: false,
    bondBps: 500n, feeBps: 500n,
  };
  const make = (change: Record<string, unknown> = {}, tokenCode = keccak256("0x6000")) =>
    boardChain(chains, {} as AgentPool, s, measurement, { bondFloor: floor, bonds: 1n }, { agreed: async () => ({ ...at, ...change }) as never, tokenCode });
  assert.equal((await make().job(zeniJob.id)).job, zeniJob.id);
  await assert.rejects(make({}, keccak256("0x6001")).job(zeniJob.id), /Unrecognized ZENI code/);
  for (const change of [{ code: false }, { kind: 1 }, { poster }, { token: USDG }, { paramsHash: digest("other") }, { created: zeniJob.created + 1 }, { deadline: zeniJob.deadline + 1 }, { reward: zeniJob.reward - 1n }]) {
    await assert.rejects(make(change).job(zeniJob.id), /approved ZENI report/, Object.keys(change)[0]);
  }

  // A USDG job waits until no ZENI allowance is left.
  zeniAllowance.n = 1n;
  await assert.rejects(make().funded(zeniJob.id + 1), /already has a ZENI allowance/);
});
