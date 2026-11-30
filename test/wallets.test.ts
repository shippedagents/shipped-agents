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
import { openEnclave } from "../src/enclave.ts";
import { evidenceHashOf } from "../src/evidence.ts";
import { keystore } from "../src/keystore.ts";
import { bindingOf, engagementRegistryAbi, freshNonce, identityAbi, providerTypedData, readRegistry, registerAgent, sender, writeRegistry } from "../src/registry.ts";
import { rotateWallet } from "../src/wallets.ts";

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

test("a wallet rotation moves the agent, its funds and its evidence to a fresh key, and can be run again", { skip, timeout: 600_000 }, async () => {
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

  const rotation = await rotateWallet({ reads, writer, keys, identity: IDENTITY_REGISTRY, registry, chainId: 4663, desk, agentId, keyName: "agent-old", successor: "agent-new", tokens: [USDG], attest });
  const next = rotation.to;
  assert.deepEqual(rotation.steps.map((s) => s.replace(/^moved \d+/, "moved n")), ["identity transferred", `moved n of ${USDG}`, "moved n wei of gas", "agent wallet set", "provider named", "evidence recorded", "old key retired"]);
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

  const again = await rotateWallet({ reads, writer, keys, identity: IDENTITY_REGISTRY, registry, chainId: 4663, desk, agentId, keyName: "agent-old", successor: "agent-new", tokens: [USDG], attest });
  assert.deepEqual(again.steps, []);
  assert.notEqual(await reader.providerOf(agentId), zeroAddress);
});
