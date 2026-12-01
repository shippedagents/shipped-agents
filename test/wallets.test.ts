import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, erc20Abi, http, parseEther, parseUnits, zeroAddress, type Address, type PrivateKeyAccount, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { RPC_URLS } from "@shippedcalls/sdk";
import { engagementRegistryBytecode } from "../src/abi/engagement-registry.bytecode.ts";
import { chainOf, IDENTITY_REGISTRY, USDG } from "../src/chain.ts";
import { USDC_BASE } from "../src/chains.ts";
import { openEnclave } from "../src/enclave.ts";
import { evidenceHashOf } from "../src/evidence.ts";
import { keystore } from "../src/keystore.ts";
import { bindingOf, engagementRegistryAbi, freshNonce, identityAbi, providerTypedData, readRegistry, registerAgent, sender, writeRegistry } from "../src/registry.ts";
import { heldElsewhere, moveElsewhere, rotateWallet, stuckElsewhere, type PayChain } from "../src/wallets.ts";
import { freePort, tool } from "./anvil.ts";
import { usdg3009Abi, usdg3009Runtime } from "./fixtures/usdg3009.ts";

// anvil 1.8 answers an eth_call on a Robinhood Chain fork with "Excess blob gas not set" until the fork mines its first
// block; 1.5 answers at once.
const ANVIL = process.env.ANVIL_BIN ?? join(homedir(), ".foundry/versions/stable/anvil");
const PORT = 8631;
const LOCAL = `http://127.0.0.1:${PORT}`;
const WHALE: Address = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const skip = process.env.SA_FORK_TEST === "1" && existsSync(ANVIL) ? false : "set SA_FORK_TEST=1 (and FORK_RPC_URL, or the SDK's public RPC is used) to rotate a wallet on a fork of Robinhood Chain";

let anvil: ChildProcess | undefined;
let reads: PublicClient;
const chain = chainOf(4663, [LOCAL]);
const writer = (account: PrivateKeyAccount) => createWalletClient({ account, chain, transport: http(LOCAL) });

before(async () => {
  if (skip) return;
  anvil = spawn(ANVIL, ["--fork-url", process.env.FORK_RPC_URL ?? RPC_URLS[0]!, "--port", String(PORT), "--chain-id", "4663", "--retries", "20", "--timeout", "60000", "--auto-impersonate", "--silent"], { stdio: "ignore" });
  reads = createPublicClient({ chain, transport: http(LOCAL, { timeout: 120_000 }) }) as PublicClient;
  for (let i = 0; ; i++) {
    try {
      await reads.getChainId();
      break;
    } catch {
      if (i > 240) throw new Error("anvil did not start");
      await new Promise((r) => setTimeout(r, 500));
    }
  }
});
after(() => anvil?.kill("SIGTERM"));

/**
 * A local chain with Base's chain id and a stand-in for USDC at its address, an EIP-3009 token like it. It is not a fork
 * of Base: the rotation only reads balances and sends transfers there, which any chain answers the same way.
 */
async function baseLike() {
  const port = await freePort();
  // The fork job installs no Foundry, only the anvil in ANVIL_BIN.
  const node = spawn(process.env.ANVIL_BIN || tool("anvil"), ["--port", String(port), "--chain-id", "8453", "--silent"], { stdio: "ignore" });
  const url = `http://127.0.0.1:${port}`;
  const chain = chainOf(8453, [url]);
  const reads = createPublicClient({ chain, transport: http(url), pollingInterval: 20 }) as PublicClient;
  for (let i = 0; ; i++) {
    try {
      await reads.getChainId();
      break;
    } catch (error) {
      if (i > 100) throw error;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const test = createTestClient({ chain, mode: "anvil", transport: http(url) });
  await test.setCode({ address: USDC_BASE, bytecode: usdg3009Runtime });
  const minter = privateKeyToAccount(generatePrivateKey());
  await test.setBalance({ address: minter.address, value: parseEther("1") });
  const pay: PayChain = { chainId: 8453, name: "Base", reads, writer: (account) => createWalletClient({ account, chain, transport: http(url) }), tokens: [{ address: USDC_BASE, symbol: "USDC", decimals: 6 }] };
  return {
    pay,
    reads,
    usdc: (address: Address) => reads.readContract({ address: USDC_BASE, abi: erc20Abi, functionName: "balanceOf", args: [address] }),
    mint: async (to: Address, units: bigint) => reads.waitForTransactionReceipt({ hash: await createWalletClient({ account: minter, chain, transport: http(url) }).writeContract({ address: USDC_BASE, abi: usdg3009Abi, functionName: "mint", args: [to, units] }) }),
    fund: (address: Address, wei: bigint) => test.setBalance({ address, value: wei }),
    stop: () => node.kill("SIGTERM"),
  };
}

test("a rotation stops before anything moves while the old wallet holds USDC on Base and no ETH there, and says what to send", async () => {
  const base = await baseLike();
  try {
    const keys = keystore(mkdtempSync(join(tmpdir(), "sa-rotate-base-")), (await openEnclave({ dataDir: mkdtempSync(join(tmpdir(), "sa-rotate-seal-")), dev: true })).sealer);
    const old = keys.create("agent-old");
    await base.mint(old.address, parseUnits("5", 6));
    const unread = new Proxy({} as PublicClient, { get: () => () => Promise.reject(new Error("the home chain is not read before the balances elsewhere are checked")) });
    const rotation = rotateWallet({ reads: unread, writer: () => { throw new Error("nothing is sent"); }, keys, identity: IDENTITY_REGISTRY, registry: zeroAddress, chainId: 4663, desk: privateKeyToAccount(generatePrivateKey()), agentId: 7n, keyName: "agent-old", successor: "agent-new", tokens: [USDG], elsewhere: [base.pay], attest: async () => { throw new Error("nothing is attested"); } });
    const next = keys.load("agent-new").address;
    await assert.rejects(rotation, (error: Error & { code?: string }) => {
      assert.equal(error.code, "needs_gas");
      assert.match(error.message, new RegExp(`^Agent 7's balances on another chain cannot be moved yet, so nothing was rotated\\. On Base, ${old.address} holds 5 USDC and 0 ETH, too little to send it: send at least 0\\.\\d+ ETH on Base to ${old.address}, then rotate again, and the rotation moves all of it to ${next}\\.$`));
      return true;
    });
    assert.equal(await base.usdc(old.address), parseUnits("5", 6), "nothing moved");
    assert.deepEqual(keys.retired(), [], "the old key is still the agent's");
  } finally {
    base.stop();
  }
});

test("with ETH on Base, the old wallet's USDC and ETH there move to the new wallet", async () => {
  const base = await baseLike();
  try {
    const old = privateKeyToAccount(generatePrivateKey());
    const next = privateKeyToAccount(generatePrivateKey()).address;
    assert.deepEqual(await heldElsewhere(old.address, next, [base.pay]), [], "a wallet with nothing on Base has nothing to move");
    await base.mint(old.address, parseUnits("5", 6));
    await base.fund(old.address, parseEther("0.01"));
    const held = await heldElsewhere(old.address, next, [base.pay]);
    assert.equal(stuckElsewhere(old.address, next, held), null);
    const steps = await moveElsewhere(old, next, held);
    assert.deepEqual(steps.map((s) => s.replace(/^moved \d+/, "moved n")), [`moved n of ${USDC_BASE} on Base`, "moved n wei of gas on Base"]);
    assert.equal(await base.usdc(next), parseUnits("5", 6));
    assert.equal(await base.usdc(old.address), 0n);
    assert.ok((await base.reads.getBalance({ address: next })) > parseEther("0.009"));
    assert.ok((await base.reads.getBalance({ address: old.address })) < parseEther("0.001"), "dust under one fee stays");
    assert.deepEqual(await heldElsewhere(old.address, next, [base.pay]).then((h) => h.flatMap((x) => x.tokens)), [], "run again, there is nothing left to move");
  } finally {
    base.stop();
  }
});

test("a wallet rotation moves the agent, its funds and its evidence to a fresh key, and can be run again", { skip, timeout: 600_000 }, async (t) => {
  const testClient = createTestClient({ chain, mode: "anvil", transport: http(LOCAL) });
  const desk = privateKeyToAccount(generatePrivateKey());
  await testClient.setBalance({ address: desk.address, value: parseEther("1") });
  const deployed = await writer(desk).deployContract({ abi: engagementRegistryAbi, bytecode: engagementRegistryBytecode, args: [IDENTITY_REGISTRY] });
  const registry = (await reads.waitForTransactionReceipt({ hash: deployed })).contractAddress!;

  const dataDir = mkdtempSync(join(tmpdir(), "sa-rotate-"));
  const enclave = await openEnclave({ dataDir, dev: true });
  const keys = keystore(dataDir, enclave.sealer);
  const agent = keys.create("agent-old");
  await testClient.setBalance({ address: agent.address, value: parseEther("0.01") });
  const { agentId } = await registerAgent(sender(reads, writer(agent), agent), IDENTITY_REGISTRY, "");
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3_600);
  const nonce = freshNonce();
  const signature = await desk.signTypedData(providerTypedData(4663, registry, { agentId, provider: desk.address, owner: agent.address, nonce, deadline }));
  await writeRegistry(sender(reads, writer(agent), agent), registry).setProvider(agentId, desk.address, nonce, deadline, signature);
  const deskWrites = writeRegistry(sender(reads, writer(desk), desk), registry);
  const attest = async (id: bigint, wallet: Address) => {
    const served = await enclave.evidence({ chainId: 4663, identityRegistry: IDENTITY_REGISTRY, agentId: id, agentWallet: wallet, binding: bindingOf(4663, IDENTITY_REGISTRY, id, wallet) });
    const hash = evidenceHashOf(served);
    await deskWrites.setRuntime(id, enclave.mode, enclave.composeHash, `https://desk.shippedagents.com/agents/${id}/evidence.json`, hash);
    return hash;
  };
  await attest(agentId, agent.address);

  await testClient.setBalance({ address: WHALE, value: parseEther("1") });
  const whale = createWalletClient({ account: WHALE, chain, transport: http(LOCAL) });
  await reads.waitForTransactionReceipt({ hash: await whale.writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [agent.address, parseUnits("2", 6)] }) });
  // Its float on Base, where it pays by signed authorizations, and the ETH an operator sent so the rotation can move it.
  const base = await baseLike();
  t.after(() => base.stop());
  await base.mint(agent.address, parseUnits("3", 6));
  await base.fund(agent.address, parseEther("0.001"));

  const rotation = await rotateWallet({ reads, writer, keys, identity: IDENTITY_REGISTRY, registry, chainId: 4663, desk, agentId, keyName: "agent-old", successor: "agent-new", tokens: [USDG], elsewhere: [base.pay], attest });
  const next = rotation.to;
  assert.deepEqual(rotation.steps.map((step) => step.replace(/^moved \d+/, "moved n")), ["identity transferred", `moved n of ${USDG}`, "moved n wei of gas", `moved n of ${USDC_BASE} on Base`, "moved n wei of gas on Base", "agent wallet set", "provider named", "evidence recorded", "old key retired"]);
  assert.equal(await base.usdc(next), parseUnits("3", 6));
  const identity = (functionName: "ownerOf" | "getAgentWallet") => reads.readContract({ address: IDENTITY_REGISTRY, abi: identityAbi, functionName, args: [agentId] });
  assert.equal(await identity("ownerOf"), next);
  assert.equal(await identity("getAgentWallet"), next);
  const reader = readRegistry(reads, registry);
  assert.equal(await reader.providerOf(agentId), desk.address);
  assert.equal((await reader.runtimeOf(agentId))?.binding, bindingOf(4663, IDENTITY_REGISTRY, agentId, next));
  assert.equal(await reads.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [next] }), parseUnits("2", 6));
  assert.ok((await reads.getBalance({ address: next })) > parseEther("0.009"));
  assert.ok((await reads.getBalance({ address: agent.address })) < parseEther("0.0001"));
  assert.deepEqual([keys.list(), keys.retired()], [["agent-new"], ["agent-old"]]);
  assert.equal(keys.load("agent-new").address, next);

  const again = await rotateWallet({ reads, writer, keys, identity: IDENTITY_REGISTRY, registry, chainId: 4663, desk, agentId, keyName: "agent-old", successor: "agent-new", tokens: [USDG], elsewhere: [base.pay], attest });
  assert.deepEqual(again.steps, []);
  assert.notEqual(await reader.providerOf(agentId), zeroAddress);
});
