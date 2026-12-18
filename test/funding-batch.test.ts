import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createPublicClient, createTestClient, createWalletClient, erc20Abi, formatEther, http, type Address, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { z } from "zod";
import { operatorAuth } from "../src/access.ts";
import { gasFee, JOB_GAS, MAX_OPEN_BYTES, MIN_GAS, openGas, seatGas, type AgentPool } from "../src/agents.ts";
import { chainOf, USDG, type Chains, type Network } from "../src/chain.ts";
import { BASE, chainRegistry, USDC_BASE } from "../src/chains.ts";
import { configWith, DEV_PRICES, loadConfig } from "../src/config.ts";
import { DeskError } from "../src/errors.ts";
import { batchChecksum, DESK_GAS, DESK_MIN_GAS, REGISTRATION_GAS, fundingBatches, fundingNeeds, serializeBatch, type Need } from "../src/funding.ts";
import { books as openBooks } from "../src/ledger.ts";
import { logger } from "../src/log.ts";
import { batchPath, opsMain, opsRoutes, type OpsDeps } from "../src/operator.ts";
import { openStore } from "../src/store.ts";
import { token3009Abi, token3009Runtime } from "./fixtures/token3009.ts";
import { usdg3009Runtime } from "./fixtures/usdg3009.ts";
import schema from "./fixtures/safe-tx-builder/batch-file.schema.json" with { type: "json" };
import { addChecksum, rawOf, validateChecksum, validateTransactionsInBatch, vector } from "./fixtures/safe-tx-builder/builder.ts";

const HOME = 31337;
const fresh = () => privateKeyToAccount(generatePrivateKey());
const BatchFile = z.fromJSONSchema(schema as never);

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

const anvilBin = () => {
  const path = join(homedir(), ".foundry", "bin", "anvil");
  return existsSync(path) ? path : "anvil";
};

/** An anvil for `chainId`, with its clients. */
async function node(chainId: number) {
  const port = await freePort();
  const proc = spawn(anvilBin(), ["--port", String(port), "--chain-id", String(chainId), "--silent"], { stdio: "ignore" });
  const url = `http://127.0.0.1:${port}`;
  const chain = chainOf(chainId, [url]);
  const reads = createPublicClient({ chain, transport: http(url), pollingInterval: 20 }) as PublicClient;
  for (let i = 0; ; i++) {
    try {
      await reads.getChainId();
      break;
    } catch (error) {
      if (i > 100) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  const test = createTestClient({ mode: "anvil", chain, transport: http(url) });
  return { proc, url, chain, reads, test };
}

type Node = Awaited<ReturnType<typeof node>>;

let home: Node;
let base: Node;
let dataDir: string;
const registry = chainRegistry({ SA_PAY_CHAINS: String(BASE) });
const safe = fresh().address;
const desk = fresh();
const operatorKey = generatePrivateKey();
const operator = privateKeyToAccount(operatorKey);
const poolAgent = fresh();
const seatAgent = fresh();
const retired = fresh();
const pending = fresh();
const card = fresh();
const caps = JSON.stringify([
  { chainId: HOME, asset: USDG, symbol: "USDG", decimals: 6, perPayment: "5000000", perJob: "20000000", perDay: "50000000" },
  { chainId: BASE, asset: USDC_BASE, symbol: "USDC", decimals: 6, perPayment: "5000000", perJob: "20000000", perDay: "50000000" },
]);
const config = () => loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_CHAIN_ID: String(HOME), SA_DATA_DIR: dataDir, SA_TREASURY: safe, SA_CAPS: caps, SA_PUBLIC_URL: "http://desk.test", SA_OPERATORS: operator.address });
let chains: Chains;

const agent = (account: typeof poolAgent, id: number, kind: string, status = "idle") => ({ id: BigInt(id), row: { agent_id: String(id), kind, status }, account });
const pool = { waiting: () => [{ wallet: pending.address, kind: "pool" }], all: () => [agent(poolAgent, 1, "pool"), agent(seatAgent, 2, "seat"), agent(retired, 3, "pool", "retired")] } as unknown as AgentPool;
const wallets = () => [desk.address, poolAgent.address, seatAgent.address, pending.address, card.address];

/** The card wallet's need as its module states it: one card's worth of USDC on Base. */
async function cardNeed(): Promise<Need[]> {
  const floor = 25_000_000n;
  const held = await base.reads.readContract({ address: USDC_BASE, abi: erc20Abi, functionName: "balanceOf", args: [card.address] });
  return held >= floor ? [] : [{ address: card.address, amount: String(Number(floor - held) / 1e6), token: "USDC", chain: "Base", why: "card wallet: one card at the $25 limit", chainId: BASE, asset: USDC_BASE, decimals: 6, floor: floor.toString(), units: (floor - held).toString() }];
}

const needs = async () => fundingNeeds({ config: config(), chains, pool, desk: desk.address, extra: await cardNeed() });

before(async () => {
  [home, base] = await Promise.all([node(HOME), node(BASE)]);
  dataDir = mkdtempSync(join(tmpdir(), "sa-batch-"));
  const net = (n: Node, spec: Network["spec"]): Network => ({ spec, chain: n.chain, urls: [n.url], reads: n.reads, writer: (account) => createWalletClient({ account, chain: n.chain, transport: http(n.url) }) });
  chains = { chain: home.chain, urls: [home.url], reads: home.reads, writer: net(home, null).writer, networks: new Map([[HOME, net(home, null)], [BASE, net(base, registry.chains.get(BASE)!)]]), registry };
  await home.test.setCode({ address: USDG, bytecode: usdg3009Runtime });
  await base.test.setCode({ address: USDC_BASE, bytecode: token3009Runtime });
  // A contract at the Safe's address on both chains, sending as the Safe through anvil's impersonation.
  for (const n of [home, base]) {
    await n.test.setCode({ address: safe, bytecode: "0x5f5ff3" });
    await n.test.setBalance({ address: safe, value: 10n ** 18n });
  }
  const mint = async (n: Node, token: Address, to: Address, units: bigint) => {
    const minter = fresh();
    await n.test.setBalance({ address: minter.address, value: 10n ** 18n });
    const hash = await createWalletClient({ account: minter, chain: n.chain, transport: http(n.url) }).writeContract({ address: token, abi: token3009Abi, functionName: "mint", args: [to, units] });
    await n.reads.waitForTransactionReceipt({ hash });
  };
  await mint(home, USDG, safe, 1_000_000_000n);
  await mint(home, USDG, poolAgent.address, 3_000_000n);
  await mint(base, USDC_BASE, safe, 1_000_000_000n);
  await mint(base, USDC_BASE, poolAgent.address, 1_000_000n);
  await mint(base, USDC_BASE, card.address, 5_000_000n);
});

after(() => {
  home?.proc.kill();
  base?.proc.kill();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

test("the checksum is the Transaction Builder's own, on its published vector and on a batch the desk builds", () => {
  assert.equal(addChecksum(structuredClone(vector.file)).meta.checksum, vector.checksum);
  const { meta: { checksum: _checksum, ...meta }, ...rest } = structuredClone(vector.file);
  assert.equal(batchChecksum({ ...rest, meta } as never), addChecksum({ ...rest, meta }).meta.checksum, "the desk's serialization matches the builder's");
  assert.equal(serializeBatch({ b: [1, { d: undefined, c: "x" }], a: null }), '{["a","b"]null,[1,{["c","d"]"x",null,}],}');
});

/** The desk's gas floor: what its sends cost at what gas costs now, with 0.0001 ETH the least. */
const deskFloor = async () => {
  const atFee = DESK_GAS * (await gasFee(chains.reads));
  return atFee > DESK_MIN_GAS ? atFee : DESK_MIN_GAS;
};

test("a batch per chain tops every wallet the desk runs up to its floor, and once the Safe runs it every need reads empty", async () => {
  // The pool agent's gas floor covers as many jobs as its bonds floor (a 50 USDG daily cap, fifty bonds of 1 USDG on
  // the largest job), at what gas costs on this chain now.
  const jobs = 50n * (openGas(MAX_OPEN_BYTES) + JOB_GAS) * (await gasFee(chains.reads));
  const poolGas = jobs > MIN_GAS ? jobs : MIN_GAS;
  const registration = REGISTRATION_GAS * (await gasFee(chains.reads));
  const pendingGas = registration > MIN_GAS ? registration : MIN_GAS;
  const deskGas = await deskFloor();
  const idleGas = seatGas("registered", await gasFee(chains.reads));
  const listed = await needs();
  assert.deepEqual(
    listed.map((n) => [n.address, n.token, n.chainId, n.amount, n.floor]),
    [
      [card.address, "USDC", BASE, "20", "25000000"],
      [desk.address, "ETH", HOME, formatEther(deskGas), deskGas.toString()],
      [pending.address, "ETH", HOME, formatEther(pendingGas), pendingGas.toString()],
      [poolAgent.address, "ETH", HOME, formatEther(poolGas), poolGas.toString()],
      [poolAgent.address, "USDG", HOME, "47", "50000000"],
      [poolAgent.address, "USDC", BASE, "4", "5000000"],
      [seatAgent.address, "ETH", HOME, formatEther(idleGas), idleGas.toString()],
    ],
    "the pool agent holds one payment at Base's cap; an idle seat holds gas only; a retired agent nothing",
  );
  assert.match(listed.find((n) => n.token === "USDC" && n.address === poolAgent.address)!.why, /^agent 1: one payment at the 5 USDC cap on Base$/);

  const { batches, refused } = await fundingBatches({ config: config(), chains, safe, needs: listed, wallets: wallets(), at: 1_796_000_000 });
  assert.deepEqual(refused, []);
  assert.deepEqual(batches.map((b) => [b.chainId, b.file.transactions.length]), [[BASE, 2], [HOME, 5]]);
  for (const b of batches) {
    const file = structuredClone(b.file);
    assert.ok(BatchFile.safeParse(file).success, `the ${b.chain} file has the builder's shape`);
    assert.ok(validateTransactionsInBatch(file), "every number is a string, as the builder requires");
    assert.ok(validateChecksum(structuredClone(file)), "the builder finds the checksum valid");
    assert.equal(file.chainId, String(b.chainId));
    assert.equal(file.meta.createdFromSafeAddress, safe);
    assert.equal(file.createdAt, 1_796_000_000_000);
  }
  const homeFile = batches[1]!.file;
  assert.equal(homeFile.meta.name, "Shipped Agents funding, chain 31337, 2026-11-30");
  const eth = formatEther(deskGas + pendingGas + idleGas + poolGas);
  assert.ok(homeFile.meta.description.startsWith(`Tops up 5 wallets the desk runs to their floors on chain 31337: ${eth} ETH, 47 USDG. Computed by the desk at 2026-11-30T`), homeFile.meta.description);
  assert.deepEqual(homeFile.transactions.find((t) => t.contractMethod)!.contractInputsValues, { to: poolAgent.address, value: "47000000" });
  assert.equal(homeFile.transactions.find((t) => t.contractMethod)!.to, USDG);
  assert.equal(homeFile.transactions[0]!.description, `desk: opens engagements, records evidence, settles x402 payments and moves them out of the till: ${formatEther(deskGas)} ETH to ${desk.address}, its floor ${formatEther(deskGas)} ETH.`);
  assert.deepEqual(batches[0]!.totals, [{ token: "USDC", amount: "24", holds: "1000", enough: true }]);

  for (const [n, b] of [[base, batches[0]!], [home, batches[1]!]] as const) {
    await n.test.impersonateAccount({ address: safe });
    const asSafe = createWalletClient({ account: safe, chain: n.chain, transport: http(n.url) });
    for (const tx of b.file.transactions) {
      const raw = rawOf(tx);
      const receipt = await n.reads.waitForTransactionReceipt({ hash: await asSafe.sendTransaction({ ...raw, chain: n.chain }) });
      assert.equal(receipt.status, "success");
    }
    await n.test.stopImpersonatingAccount({ address: safe });
  }
  assert.deepEqual(await needs(), [], "every floor is met");
  assert.deepEqual(await fundingBatches({ config: config(), chains, safe, needs: [], wallets: wallets() }), { batches: [], refused: [] });
});

test("a chain whose needs fail a check gets no batch, and the reason; the other chain's batch still comes", async () => {
  const usdc = (address: Address, units: string, floor = "5000000"): Need => ({ address, amount: String(Number(units) / 1e6), token: "USDC", chain: "Base", why: "agent 1: one payment", chainId: BASE, asset: USDC_BASE, decimals: 6, floor, units });
  const gas: Need = { address: desk.address, amount: "0.0001", token: "ETH", chain: "chain 31337", why: "desk", chainId: HOME, asset: null, decimals: 18, floor: "100000000000000", units: "100000000000000" };
  const stranger = fresh().address;
  const cases: [string, Need[], Address[] | undefined, Address | undefined, RegExp][] = [
    ["a recipient the desk does not run", [usdc(stranger, "1000000")], undefined, undefined, new RegExp(`^${stranger} is not a wallet the desk runs\\.$`)],
    ["more than the floor", [usdc(poolAgent.address, "6000000")], undefined, undefined, /outside its floor of 5\.$/],
    ["nothing at all", [usdc(poolAgent.address, "0")], undefined, undefined, /outside its floor/],
    ["a balance that could not be read", [{ ...usdc(poolAgent.address, "1"), amount: null, units: null }], undefined, undefined, /could not be read\. Ask again once Base answers\.$/],
    ["the same wallet and token twice", [usdc(poolAgent.address, "1000000"), usdc(poolAgent.address, "1000000")], undefined, undefined, /is listed twice\.$/],
    ["the Safe itself", [usdc(safe, "1000000")], [...wallets(), safe], undefined, /is the Safe itself\.$/],
    ["a token agents do not hold there", [{ ...usdc(poolAgent.address, "1000000"), asset: USDG }], undefined, undefined, /is not a token agents hold on Base\.$/],
    ["a Safe with no contract on that chain", [usdc(poolAgent.address, "1000000")], undefined, fresh().address, /^No contract is at 0x[0-9a-fA-F]{40} on Base: the Safe in SA_TREASURY is not deployed there\.$/],
  ];
  for (const [what, list, ours, at, reason] of cases) {
    const target = at ?? safe;
    if (at) await home.test.setCode({ address: at, bytecode: "0x5f5ff3" });
    const out = await fundingBatches({ config: config(), chains, safe: target, needs: [gas, ...list], wallets: ours ?? wallets() });
    assert.deepEqual(out.batches.map((b) => b.chainId), [HOME], `${what}: the home chain's batch still comes`);
    assert.equal(out.refused.length, 1, what);
    assert.match(out.refused[0]!.reason, reason, what);
  }
  const one = await fundingBatches({ config: config(), chains, safe, needs: [gas], wallets: wallets() });
  assert.match(one.batches[0]!.file.meta.description, /^Tops up 1 wallet the desk runs to its floor on chain 31337: 0\.0001 ETH\./);
  const elsewhere = await fundingBatches({ config: config(), chains, safe, needs: [{ ...gas, chainId: 9999, chain: "chain 9999" }], wallets: wallets() });
  assert.deepEqual(elsewhere.refused, [{ chainId: 9999, chain: "chain 9999", reason: "chain 9999 is not a chain agents pay on." }]);
});

test("ops funding --batch writes each chain's file after checking it against the desk, and prints what it moves", async () => {
  await home.test.setBalance({ address: desk.address, value: 0n });
  const store = openStore(dataDir);
  const books = openBooks(join(dataDir, "ledgers"));
  const log = logger({ write: () => {} });
  /** A desk whose SA_TREASURY is `treasury` and whose /v1/config publishes `published`. */
  const deskAt = (treasury: Address | null, published: Address | null) => {
    const cfg = configWith(config(), { treasury });
    const auth = operatorAuth({ db: store.db, reads: home.reads, operators: cfg.operators, desk: cfg.publicUrl });
    const app = new Hono();
    app.onError((error, c) => (error instanceof DeskError ? c.json({ error: error.code, detail: error.message }, error.status as 409) : c.json({ error: "internal", detail: error.message }, 500)));
    app.get("/v1/config", (c) => c.json({ publicUrl: cfg.publicUrl, treasury: published }));
    app.route("/v1/ops", opsRoutes({ config: cfg, chains, store, books, auth, log, till: { forTask: () => [] }, pool, funding: needs, wallets } as unknown as OpsDeps));
    return (async (input: string | URL | Request, init?: RequestInit) => app.fetch(new Request(input, init))) as typeof fetch;
  };
  const run = async (fetcher: typeof fetch, file: string) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await opsMain(["funding", "--batch", file], { env: { SA_OPERATOR_KEY: operatorKey, SHIPPED_AGENTS_URL: "http://desk.test" }, fetcher, out: (t) => out.push(t), err: (t) => err.push(t) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  const file = join(dataDir, "funding.json");
  const deskGas = await deskFloor();
  const done = await run(deskAt(safe, safe), file);
  assert.equal(done.code, 0, done.err);
  assert.equal(batchPath(file, HOME), join(dataDir, `funding-${HOME}.json`));
  const written = JSON.parse(readFileSync(batchPath(file, HOME), "utf8"));
  assert.ok(BatchFile.safeParse(written).success);
  assert.ok(validateChecksum(structuredClone(written)));
  assert.deepEqual(written.transactions.map(rawOf), [{ to: desk.address, value: deskGas, data: "0x" }]);
  assert.ok(!existsSync(batchPath(file, BASE)), "Base has nothing to fund, so no file");
  assert.equal(
    done.out,
    [
      `Safe ${safe} on chain ${HOME} (chain ${HOME}): 1 transfer, checksum ${written.meta.checksum}.`,
      `  ${formatEther(deskGas)} ETH to ${desk.address}, up to its floor of ${formatEther(deskGas)} ETH: desk: opens engagements, records evidence, settles x402 payments and moves them out of the till.`,
      `  In all ${formatEther(deskGas)} ETH. The Safe holds ${formatEther(await home.reads.getBalance({ address: safe }))} ETH.`,
      `Wrote ${batchPath(file, HOME)}. Load it into the Transaction Builder of that Safe, and sign only if it shows the same Safe, chain and transfers, with no warning that the file was changed.`,
    ].join("\n"),
  );

  const other = join(dataDir, "other.json");
  const mismatch = await run(deskAt(safe, fresh().address), other);
  assert.equal(mismatch.code, 1);
  assert.match(mismatch.err, /^No batch written for chain 31337 \(chain 31337\): its Safe is not the treasury the desk publishes \(0x[0-9a-fA-F]{40}\)\.$/);
  assert.ok(!existsSync(batchPath(other, HOME)), "nothing is written for a Safe the desk does not publish");

  const unset = await run(deskAt(null, null), other);
  assert.equal(unset.code, 1);
  assert.equal(unset.err, "No Safe is set: SA_TREASURY names the Safe that funds the desk's wallets, and each batch is built for it. (no_treasury)");
  store.close();
  books.close();
});
