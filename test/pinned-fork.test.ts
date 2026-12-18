import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { Hono } from "hono";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, erc20Abi, formatEther, hashTypedData, http, parseEther, parseSignature, parseUnits, type Address, type Hex, type PublicClient, type TypedDataDefinition } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { anvilBin, forkEndpoints, forkPatience, startFork, usdgFromWhale } from "../ops/anvil.ts";
import { agentPool, type Agent } from "../src/agents.ts";
import { chainOf, queued, USDG, type Chains } from "../src/chain.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { openEnclave } from "../src/enclave.ts";
import { DeskError } from "../src/errors.ts";
import { fundingNeeds, poolFloor, poolGasFloor } from "../src/funding.ts";
import { keystore } from "../src/keystore.ts";
import { silent } from "../src/log.ts";
import { opsRoutes } from "../src/operator.ts";
import { openPinnedHoldings } from "../src/pinned/holdings.ts";
import { checkMessage, digestOf, pinnedSigner, utcWeek } from "../src/pinned/signing.ts";
import { signingPins } from "../src/pinned/settings.ts";
import { sealed } from "./pinned-world.ts";
import { openStore } from "../src/store.ts";
import { freeForkPort } from "./anvil.ts";

// The pool, the message and the verifier's test vector are a partner's, so they are kept out of this repository: the
// test reads them from PINNED_FORK_FILE, a JSON file with `holding` (an SA_PINNED_HOLDINGS entry without agentId, wallet,
// chainId and holdUntil), `signing` (an SA_PINNED_SIGNING entry without agentId and wallet) and `vector` ({ typedData,
// digest, invalidZeroSaltDigest } from the verifier).
const file = process.env.PINNED_FORK_FILE;
const enabled = process.env.SA_FORK_TEST === "1" && Boolean(file);
const skip = !enabled && "set SA_FORK_TEST=1 and PINNED_FORK_FILE to a pinned holding and message on Robinhood Chain";

interface Fixture {
  holding: { token: Address; route: unknown; maxIn: string; minHold: string; maxGas: string; slippageBps: number };
  signing: Record<string, unknown> & { payers: Address[]; hosts: string[] };
  vector: { typedData: { domain: Record<string, unknown>; types: Record<string, { name: string; type: string }[]>; primaryType: string; message: Record<string, unknown> }; digest: Hex; invalidZeroSaltDigest: Hex };
}

let anvil: ChildProcess | undefined;
let url = "";
const dirs: string[] = [];
let offset = 0;
const now = () => Math.floor(Date.now() / 1000) + offset;

before(async () => {
  if (!enabled) return;
  const port = await freeForkPort(1);
  // Fresh keys only: anvil's default accounts carry delegations on Robinhood Chain. A fee floor at the chain's own
  // level keeps the buy's gas price what the desk would pay there.
  anvil = await startFork(anvilBin().path, forkEndpoints(), port, { patience: forkPatience(), args: ["--no-storage-caching", "--accounts", "0", "--hardfork", "cancun", "--gas-price", "20000000", "--base-fee", "20000000", "--no-priority-fee"] });
  url = `http://127.0.0.1:${port}`;
  // Robinhood Chain's own headers carry no blob fields; the pool's hook reads them, so the fork mines one of its own first.
  await createTestClient({ mode: "anvil", transport: http(url) }).mine({ blocks: 1 });
});
after(() => {
  anvil?.kill("SIGTERM");
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const fixture = () => JSON.parse(readFileSync(file!, "utf8")) as Fixture;

/** The top-level field the pin's rules give `{"is": kind}`: the test reads whatever message the fixture pins. */
const fieldOf = (signing: Fixture["signing"], kind: string) => Object.entries(signing.fields as Record<string, { is?: string }>).find(([path, rule]) => rule.is === kind && !path.includes("["))?.[0];

test("a pinned message hashes exactly as the verifier's vector, and a salt the verifier does not use changes it", { skip }, () => {
  const { signing, vector } = fixture();
  const signer = vector.typedData.message[fieldOf(signing, "signer")!] as Address;
  const [pin] = signingPins(JSON.stringify([{ ...signing, agentId: "1", wallet: signer }]));
  const at = Number(vector.typedData.message[fieldOf(signing, "now")!]);
  assert.equal(digestOf(pin!, checkMessage(pin!, vector.typedData.message, at).message), vector.digest);
  const [salted] = signingPins(JSON.stringify([{ ...signing, agentId: "1", wallet: signer, domain: { ...(signing.domain as object), salt: `0x${"0".repeat(64)}` } }]));
  assert.equal(digestOf(salted!, checkMessage(salted!, vector.typedData.message, at, { clock: false }).message), vector.invalidZeroSaltDigest);
});

test("an agent buys its pinned token once through the real pool, holds it, keeps it through rotation, retirement and a sweep, and is free once its time passed", { skip }, async () => {
  const { holding, signing } = fixture();
  const dir = mkdtempSync(join(tmpdir(), "sa-pinned-fork-"));
  dirs.push(dir);
  const account = queued(privateKeyToAccount(generatePrivateKey()));
  const wallet = account.address;
  const chain = chainOf(4663, [url]);
  const reads = createPublicClient({ chain, transport: http(url), pollingInterval: 100, cacheTime: 0 }) as PublicClient;
  const anvilTest = createTestClient({ mode: "anvil", chain, transport: http(url) });
  // Two hosts for one fork: the buy reads the pool on both and needs them to agree.
  const second = url.replace("127.0.0.1", "localhost");
  const chains: Chains = { chain, urls: [url, second], reads, writer: (a) => createWalletClient({ account: a, chain, transport: http(url) }) };
  const holdUntil = Number((await reads.getBlock()).timestamp) + 3_600;
  const safe = privateKeyToAccount(generatePrivateKey()).address;
  const config = loadConfig({
    ...DEV_PRICES,
    SA_DATA_DIR: dir,
    SA_CHAIN_ID: "4663",
    SA_ENGAGEMENT_REGISTRY: privateKeyToAccount(generatePrivateKey()).address,
    SA_TREASURY: safe,
    ...sealed({
      SA_PINNED_HOLDINGS: JSON.stringify([{ ...holding, agentId: "7", wallet, chainId: 4663, holdUntil }]),
      SA_PINNED_HOLDINGS_CAP: String(BigInt(holding.maxIn) + BigInt(holding.maxGas)),
      SA_PINNED_SIGNING: JSON.stringify([{ ...signing, agentId: "7", wallet }]),
    }),
  });
  const store = openStore(dir);
  store.agents.add({ agent_id: "7", wallet, key_name: "agent-pinned", kind: "pool", status: "idle" });
  const agent: Agent = { id: 7n, row: store.agents.get("7")!, account, shipped: {} as never };
  const pinned = openPinnedHoldings({ config, store, chains, log: silent, now });
  const balanceOf = (token: Address) => reads.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [wallet] });

  // Funded short of the cap, the dry run says what is missing and the buy waits; funded in full, it buys at the cap.
  const keep = poolGasFloor(config, (await reads.estimateFeesPerGas()).maxFeePerGas);
  const pin = config.pinnedHoldings[0]!;
  await anvilTest.setBalance({ address: wallet, value: pin.maxIn / 2n });
  const half = await pinned.buy(agent, "7") as Record<string, unknown>;
  assert.deepEqual([half.sent, half.ready], [false, false]);
  assert.ok(parseEther(half.amountIn as string) <= pin.maxIn);
  assert.ok(parseEther(half.short as string) > 0n);
  const sized = parseEther(half.amountIn as string);
  const funded = pin.maxIn + pin.maxGas + keep * 2n;
  await anvilTest.setBalance({ address: wallet, value: funded });
  const dry = await pinned.buy(agent, "7") as Record<string, unknown>;
  assert.equal(dry.ready, true, String(dry.why));
  // Sized to the least ETH, in whole steps, whose take after slippage reaches the floor, and within the cap.
  assert.equal(parseEther(dry.amountIn as string), sized);
  assert.ok(sized <= pin.maxIn && parseUnits(dry.minOut as string, 18) >= pin.minHold);
  const under = await pinned.buy(agent, "7", { input: formatEther(sized - 10_000_000_000_000n) }) as Record<string, unknown>;
  assert.ok(parseUnits(under.minOut as string, 18) < pin.minHold, "one step less does not reach the floor");
  assert.equal(dry.short, "0");
  assert.ok(parseEther(dry.gasCost as string) <= pin.maxGas, `gas ${dry.gasCost as string}`);
  assert.equal(await reads.getTransactionCount({ address: wallet }), 0);

  const bought = await pinned.buy(agent, "7", { send: dry.amountIn as string }) as Record<string, unknown>;
  assert.equal(bought.state, "held");
  assert.equal(bought.sent, true);
  const receipt = await reads.getTransactionReceipt({ hash: bought.tx as Hex });
  assert.equal(receipt.status, "success");
  const tx = await reads.getTransaction({ hash: receipt.transactionHash });
  assert.equal(tx.to?.toLowerCase(), pin.route.router.toLowerCase());
  assert.equal(tx.value, sized);
  // The ETH that left is the cap and the gas, and the gas never passed its own cap.
  const spent = funded - (await reads.getBalance({ address: wallet }));
  assert.equal(spent, sized + receipt.gasUsed * receipt.effectiveGasPrice);
  assert.ok(tx.gas * tx.gasPrice! <= pin.maxGas);
  assert.ok((await reads.getBalance({ address: wallet })) >= keep);
  const held = await balanceOf(pin.token);
  assert.equal(held.toString(), bought.bought);
  assert.ok(held > 0n);
  // At least the quote less the pinned slippage.
  const decimals = Number(bought.decimals);
  assert.ok(held >= parseUnits(dry.minOut as string, decimals));
  const minOut = parseUnits(dry.quote as string, decimals) * BigInt(10_000 - pin.slippageBps) / 10_000n;
  assert.equal(parseUnits(dry.minOut as string, decimals), minOut);

  // Asked again, nothing is sent.
  const again = await pinned.buy(agent, "7", { send: dry.amountIn as string }) as Record<string, unknown>;
  assert.equal(again.sent, false);
  assert.equal(await reads.getTransactionCount({ address: wallet }), 1);
  assert.deepEqual(await pinned.alerts(), []);

  // Rotation is refused before anything moves, by the pool and by the operator's routes, and so is retirement.
  const enclave = await openEnclave({ dataDir: dir, dev: true });
  const pool = agentPool({ config, chains, keys: keystore(dir, enclave.sealer), enclave, store, desk: privateKeyToAccount(generatePrivateKey()), log: silent, pinned });
  await assert.rejects(pool.rotate("7"), (error: Error & { code?: string }) => error.code === "holding");
  const ops = new Hono().onError((error, c) => (error instanceof DeskError ? c.json({ error: error.code, detail: error.message }, error.status as 409) : c.json({ error: "internal", detail: String(error) }, 500)));
  ops.route("/", opsRoutes({ config, chains, store, desk: {} as never, till: {} as never, pool: { all: () => [agent], get: (id: bigint | string) => (String(id) === "7" ? agent : null), attest: async () => "0x" as Hex, waiting: () => [], rotate: pool.rotate }, books: {} as never, auth: {} as never, funding: async () => [], holdings: {} as never, usage: {} as never, pause: { state: () => ({ since: now(), reason: "sweep" }), pause: () => ({ since: now(), reason: "sweep" }), resume: () => null }, pinned, log: silent }, async (_c, next) => next()));
  const post = (path: string, body: unknown) => ops.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  for (const path of ["/agents/7/rotate", "/agents/7/retire"]) {
    const refused = await post(path, { reason: "test the pin" });
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as { error: string }).error, "holding");
  }
  assert.equal(store.agents.get("7")!.status, "idle");
  assert.equal(store.agents.get("7")!.wallet, wallet);

  // A sweep moves the USDG above the floor and leaves the token, and no funding need ever names it.
  const floor = poolFloor(config).bondFloor;
  await usdgFromWhale(url, wallet, floor + 2_000_000n);
  const plan = (await (await post("/agents/7/sweep", {})).json()) as { amount: string };
  assert.equal(plan.amount, "2");
  const swept = await post("/agents/7/sweep", { amount: "2" });
  assert.equal(swept.status, 200, await swept.clone().text());
  assert.equal(await reads.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [safe] }), 2_000_000n);
  assert.equal(await balanceOf(pin.token), held);
  const needs = await fundingNeeds({ config, chains, pool: { all: () => [agent], waiting: () => [] } as never, desk: safe });
  assert.ok(needs.every((n) => n.asset?.toLowerCase() !== pin.token.toLowerCase()));

  // The operator status names what the agent holds and until when.
  const status = (await (await ops.request("/status")).json()) as { holdings: { agentId: string; state: string; bought: string; holdUntil: number }[] };
  assert.deepEqual(status.holdings.map((h) => [h.agentId, h.state, h.bought, h.holdUntil]), [["7", "held", held.toString(), holdUntil]]);

  // A token balance under what was bought raises the alert.
  const out = createWalletClient({ account, chain, transport: http(url) });
  await reads.waitForTransactionReceipt({ hash: await out.writeContract({ address: pin.token, abi: erc20Abi, functionName: "transfer", args: [safe, 1n] }) });
  const short = await pinned.alerts();
  assert.deepEqual(short.map((a) => [a.kind, a.key]), [["holding_short", "holding:7"]]);

  // No release before its time, on either clock; after it, the holding is done and the wallet is free again.
  const early = await post("/holdings/7/done", { reason: "commission over" });
  assert.equal(early.status, 409);
  assert.equal(((await early.json()) as { error: string }).error, "holding_until");
  await anvilTest.increaseTime({ seconds: 3_700 });
  await anvilTest.mine({ blocks: 1 });
  offset = 3_700;
  const done = await post("/holdings/7/done", { reason: "commission over" });
  assert.equal(done.status, 200, await done.clone().text());
  assert.equal(pinned.holds("7"), null);
  assert.equal(await balanceOf(pin.token), held - 1n);
  const after = await pinned.buy(agent, "7") as Record<string, unknown>;
  assert.equal(after.state, "done");
  // The buy, the sweep and the transfer that took the balance under what was bought: nothing else.
  assert.equal(await reads.getTransactionCount({ address: wallet }), 3);
  store.close();
});

test("the pinned message the agent signs recovers to its wallet through the chain's own ecrecover, and matches the verifier's own hashing", { skip }, async () => {
  const { signing, vector } = fixture();
  const dir = mkdtempSync(join(tmpdir(), "sa-pinned-fork-"));
  dirs.push(dir);
  const account = privateKeyToAccount(generatePrivateKey());
  const reads = createPublicClient({ chain: chainOf(4663, [url]), transport: http(url) });
  const [pin] = signingPins(JSON.stringify([{ ...signing, agentId: "7", wallet: account.address }]));
  const store = openStore(dir);
  const signer = pinnedSigner({ pin: pin!, db: store.db, tx: store.tx, account, taskId: "task-1" });
  const at = Math.floor(Date.now() / 1000);
  const [signerField, weekField, nowField, freshField] = ["signer", "utcWeek", "now", "fresh"].map((kind) => fieldOf(signing, kind));
  const now = { ...(signerField ? { [signerField]: account.address.toLowerCase() } : {}), ...(weekField ? { [weekField]: utcWeek(at) } : {}) };
  const message = { ...vector.typedData.message, ...now, ...(nowField ? { [nowField]: at } : {}), ...(freshField ? { [freshField]: "18446744073709551615" } : {}) };
  const signed = (await signer.tool.run({ message } as never)) as { digest: Hex; signature: string };
  const host = pin!.hosts[0]!;
  const { body } = await signer.fill(host, {}, JSON.stringify({ ...message, signature: signed.signature }));
  const signature = (JSON.parse(body!) as { signature: Hex }).signature;
  // The verifier's own definition of the message hashes to the same digest the desk recorded.
  const definition = { ...vector.typedData, message: { ...message, ...(nowField ? { [nowField]: BigInt(at) } : {}), ...(freshField ? { [freshField]: 2n ** 64n - 1n } : {}) } } as unknown as TypedDataDefinition;
  assert.equal(hashTypedData(definition), signed.digest);
  assert.equal(await account.signTypedData(definition), signature);
  const { r, s, yParity } = parseSignature(signature);
  const recovered = await reads.call({ to: "0x0000000000000000000000000000000000000001", data: encodeAbiParameters([{ type: "bytes32" }, { type: "uint8" }, { type: "bytes32" }, { type: "bytes32" }], [signed.digest, 27 + yParity!, r, s]) });
  assert.equal(`0x${recovered.data!.slice(26)}`, account.address.toLowerCase());
  assert.equal(await reads.verifyTypedData({ ...definition, address: account.address, signature } as never), true);
  store.close();
});

test("five workers buy in turn through the real pool, each on its own quote after the last receipt, all within the desk-wide cap", { skip }, async () => {
  const { holding } = fixture();
  const dir = mkdtempSync(join(tmpdir(), "sa-pinned-fork-"));
  dirs.push(dir);
  const chain = chainOf(4663, [url]);
  const reads = createPublicClient({ chain, transport: http(url), pollingInterval: 100, cacheTime: 0 }) as PublicClient;
  const anvilTest = createTestClient({ mode: "anvil", chain, transport: http(url) });
  const chains: Chains = { chain, urls: [url, url.replace("127.0.0.1", "localhost")], reads, writer: (a) => createWalletClient({ account: a, chain, transport: http(url) }) };
  const accounts = Array.from({ length: 5 }, () => queued(privateKeyToAccount(generatePrivateKey())));
  const holdUntil = Number((await reads.getBlock()).timestamp) + 86_400;
  const cap = 5n * (BigInt(holding.maxIn) + BigInt(holding.maxGas));
  const config = loadConfig({
    ...DEV_PRICES,
    SA_DATA_DIR: dir,
    SA_CHAIN_ID: "4663",
    // Nine tenths of the floor: the earlier test's buy already moved this fork's pool.
    ...sealed({
      SA_PINNED_HOLDINGS: JSON.stringify(accounts.map((a, i) => ({ ...holding, minHold: String((BigInt(holding.minHold) * 9n) / 10n), agentId: String(20 + i), wallet: a.address, chainId: 4663, holdUntil }))),
      SA_PINNED_HOLDINGS_CAP: String(cap),
    }),
  });
  const store = openStore(dir);
  accounts.forEach((a, i) => store.agents.add({ agent_id: String(20 + i), wallet: a.address, key_name: `agent-${20 + i}`, kind: "pool", status: "idle" }));
  // The desk's clock as the fork's: an earlier test moved the fork's on.
  const pinned = openPinnedHoldings({ config, store, chains, log: silent, now });
  const keep = poolGasFloor(config, (await reads.estimateFeesPerGas()).maxFeePerGas);
  let last = 0n;
  let total = 0n;
  for (const [i, account] of accounts.entries()) {
    await anvilTest.setBalance({ address: account.address, value: BigInt(holding.maxIn) + BigInt(holding.maxGas) + keep * 2n });
    const agent: Agent = { id: BigInt(20 + i), row: store.agents.get(String(20 + i))!, account, shipped: {} as never };
    const dry = await pinned.buy(agent, String(20 + i)) as Record<string, unknown>;
    assert.equal(dry.ready, true, String(dry.why));
    assert.ok(BigInt(dry.block as string) >= last, "each quote is read after the last buy landed");
    const bought = await pinned.buy(agent, String(20 + i), { send: dry.amountIn as string }) as Record<string, unknown>;
    const receipt = await reads.getTransactionReceipt({ hash: bought.tx as Hex });
    last = receipt.blockNumber;
    total += parseEther(dry.amountIn as string) + receipt.gasUsed * receipt.effectiveGasPrice;
    assert.ok(BigInt(bought.bought as string) >= (BigInt(holding.minHold) * 9n) / 10n);
    assert.equal(await reads.readContract({ address: holding.token, abi: erc20Abi, functionName: "balanceOf", args: [account.address] }), BigInt(bought.bought as string));
  }
  assert.ok(total <= cap, `${formatEther(total)} ETH within ${formatEther(cap)}`);
  store.close();
});
