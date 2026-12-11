import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, http, keccak256, stringToBytes, type Abi, type Address, type Hash, type Hex, type PrivateKeyAccount, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { engagementRegistryAbi } from "../src/abi/engagement-registry.ts";
import { engagementRegistryBytecode } from "../src/abi/engagement-registry.bytecode.ts";
import { chainOf } from "../src/chain.ts";
import { openEnclave } from "../src/enclave.ts";
import { evidenceHashOf } from "../src/evidence.ts";
import { engagementTypedData, freshNonce, providerTypedData, readRegistry, sender, writeRegistry } from "../src/registry.ts";

// anvil's default funded accounts.
const KEYS: Hex[] = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
  "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
  "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e",
];

export const tool = (name: string) => {
  const path = join(homedir(), ".foundry", "bin", name);
  return existsSync(path) ? path : name;
};

export const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

/** The ports a fork script takes from FORK_PORT: that one for the fork, the next for the desk, up to five after it. */
export const FORK_PORTS = 6;

const listening = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
  });
const held = (port: number) =>
  new Promise<Server | null>((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(null));
    server.listen(port, "127.0.0.1", () => resolve(server));
  });

/**
 * A FORK_PORT whose whole run of ports is free: none answers on 127.0.0.1, as the scripts' own check asks, and each can
 * be listened on. All of them are held at once before any is let go. A port taken anywhere in the run moves the search
 * to another first port.
 */
export async function freeForkPort(count = FORK_PORTS): Promise<number> {
  for (let tries = 0; tries < 50; tries += 1) {
    const first = await freePort();
    if (first + count - 1 > 65_535) continue;
    const ports = Array.from({ length: count }, (_, i) => first + i);
    if ((await Promise.all(ports.map(listening))).some(Boolean)) continue;
    const servers = await Promise.all(ports.map(held));
    await Promise.all(servers.map((s) => s && new Promise<void>((done) => s.close(() => done()))));
    if (servers.every(Boolean)) return first;
  }
  throw new Error(`No run of ${count} free ports was found.`);
}

function mockIdentity(): { abi: Abi; bytecode: Hex } {
  const contracts = join(import.meta.dirname, "..", "contracts");
  const path = join(contracts, "out", "EngagementRegistry.t.sol", "MockIdentityRegistry.json");
  if (!existsSync(path)) execFileSync(tool("forge"), ["build"], { cwd: contracts, stdio: "ignore" });
  const artifact = JSON.parse(readFileSync(path, "utf8")) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: artifact.abi, bytecode: artifact.bytecode.object };
}

/**
 * Puts a fresh anvil's clock in step with this machine's. anvil takes its genesis time from the wall clock, then reads
 * the clock again to set its offset from it; when a second turns between the two readings, every block after runs a
 * second behind, and a test that moves the desk's clock and the chain's together finds the chain a second short.
 * `evm_increaseTime` answers the whole offset, so asking it for 0 reads the lag, and the lag is added back.
 */
export async function inStep(url: string) {
  const anvil = createTestClient({ mode: "anvil", transport: http(url) });
  const offset = Number(await anvil.increaseTime({ seconds: 0 }));
  if (offset < 0) await anvil.increaseTime({ seconds: -offset });
}

/** A fresh anvil with the Engagement Registry bound to the Foundry tests' mock Identity Registry. */
export async function world() {
  const port = await freePort();
  const node = spawn(tool("anvil"), ["--port", String(port), "--silent"], { stdio: "ignore" });
  const url = `http://127.0.0.1:${port}`;
  const chain = chainOf(31337, [url]);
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
  await inStep(url);

  const account = (i: number) => privateKeyToAccount(KEYS[i]!);
  // The registrar registers agents on the mock Identity Registry. It is not the desk: a desk in a test world sends from
  // its own account all the time (engagements, till moves, x402 settlements), and a registration from that account
  // could take a nonce one of them was about to use.
  const accounts = { desk: account(0), agent: account(1), clientA: account(2), clientB: account(3), owner: account(4), wallet: account(5), registrar: account(6) };
  const { desk } = accounts;
  const writer = (account: PrivateKeyAccount) => createWalletClient({ account, chain, transport: http(url) });
  const send = (account: PrivateKeyAccount) => sender(reads, writer(account), account);

  const deploy = async (abi: Abi, bytecode: Hex, args: unknown[]) => {
    const hash = await writer(desk).deployContract({ abi, bytecode, args } as never);
    return (await reads.waitForTransactionReceipt({ hash })).contractAddress!;
  };
  const mock = mockIdentity();
  const identity = await deploy(mock.abi, mock.bytecode, []);
  const registry = await deploy(engagementRegistryAbi as Abi, engagementRegistryBytecode, [identity]);
  const reader = readRegistry(reads, registry);
  const deskWrites = writeRegistry(send(desk), registry);
  const enclave = await openEnclave({ dataDir: mkdtempSync(join(tmpdir(), "sa-enclave-")), dev: true });
  const clock = async () => (await reads.getBlock()).timestamp;
  const registrar = send(accounts.registrar);
  const identityCall = (functionName: string, args: unknown[]) => registrar({ address: identity, abi: mock.abi, functionName, args });

  /** An agent on the Identity Registry that no provider has put on the Engagement Registry. */
  async function mint(by: PrivateKeyAccount): Promise<bigint> {
    await identityCall("register", [by.address]);
    return (await reads.readContract({ address: identity, abi: mock.abi, functionName: "count" })) as bigint;
  }

  /** Registers an agent owned by `by`, and names the desk as its provider with the desk's signature. */
  async function addAgent(by: PrivateKeyAccount): Promise<bigint> {
    const agentId = await mint(by);
    const nonce = freshNonce();
    const deadline = (await clock()) + 3_600n;
    const signature = await desk.signTypedData(providerTypedData(31337, registry, { agentId, provider: desk.address, owner: by.address, nonce, deadline }));
    await writeRegistry(send(by), registry).setProvider(agentId, desk.address, nonce, deadline, signature);
    return agentId;
  }

  /** Dev evidence for the agent's current wallet, recorded on chain. Returns the served document. */
  async function attest(agentId: bigint, walletAddress: Address, uri: string, served?: string): Promise<string> {
    const binding = await reader.bindingOf(agentId);
    const doc = served ?? (await enclave.evidence({ chainId: 31337, identityRegistry: identity, agentId, agentWallet: walletAddress, binding }));
    const parsed = JSON.parse(doc) as { type: string; composeHash: Hash };
    await deskWrites.setRuntime(agentId, parsed.type, parsed.composeHash, uri, evidenceHashOf(doc));
    return doc;
  }

  /** Opens an engagement the client signed, from the desk. `end` is seconds from now, or 0 for no end. `terms` is the document the engagement's hash covers. */
  async function hire(agentId: bigint, client: PrivateKeyAccount, end: bigint, terms?: string): Promise<bigint> {
    const at = await clock();
    const message = { agentId, client: client.address, provider: desk.address, start: 0n, end: end === 0n ? 0n : at + end, termsHash: keccak256(stringToBytes(terms ?? `terms ${agentId} ${client.address} ${at}`)), nonce: freshNonce(), deadline: at + 3_600n };
    const signature = await client.signTypedData(engagementTypedData(31337, registry, message));
    const { id } = await deskWrites.openEngagement(message, `https://example.test/terms/${message.termsHash}`, signature);
    return id;
  }

  return {
    url,
    reads,
    identity,
    registry,
    reader,
    deskWrites,
    accounts,
    addAgent,
    mint,
    attest,
    hire,
    end: (id: bigint) => deskWrites.endEngagement(id),
    setAgentWallet: (agentId: bigint, to: Address) => identityCall("setAgentWallet", [agentId, to]),
    stop: () => {
      node.kill();
    },
  };
}

export type World = Awaited<ReturnType<typeof world>>;
