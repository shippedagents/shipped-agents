import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { createTestClient, getAddress, http, parseEther, parseSignature, type Address, type Hash, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { encodePaymentResponseHeader } from "@x402/core/http";
import { confirm, connect, submit, USDG, verifyDomains, type Chains } from "../src/chain.ts";
import { BASE, domainOf, USDC_BASE } from "../src/chains.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { ledger, type Ledger } from "../src/ledger.ts";
import { invoke } from "../src/model.ts";
import { guard } from "../src/net.ts";
import { notebook } from "../src/notes.ts";
import { resolve, strictSigner } from "../src/payments.ts";
import { NATIVE, policyOf, type AssetRule } from "../src/policy.ts";
import { sealer } from "../src/seal.ts";
import { openStore } from "../src/store.ts";
import { buildTools } from "../src/tools.ts";
import { transcript } from "../src/transcript.ts";
import { token3009Abi, token3009Runtime } from "./fixtures/token3009.ts";
import { baseOffer, cleanup, mockSeller, offer, publicDns, seller, tempDir, type Seen } from "./tool-world.ts";

const anvilBin = existsSync(join(homedir(), ".foundry", "bin", "anvil")) ? join(homedir(), ".foundry", "bin", "anvil") : "anvil";
// anvil's first funded account plays the sellers' facilitators.
const FACILITATOR = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");

const freePort = () =>
  new Promise<number>((done, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });

interface Node {
  process: ChildProcess;
  url: string;
  test: ReturnType<typeof createTestClient>;
}

const nodes: Node[] = [];
let robinhood: Node;
let base: Node;
let chains: Chains;
/** The settings the chains were connected with: a send waits as these say, not as the process's do. */
let chainEnv: NodeJS.ProcessEnv;
const env = () => ({ SA_RPC_URL_8453: base.url, SA_CHAINS: JSON.stringify([{ id: BASE, gas: true }]), SA_PAY_CHAINS: String(BASE) });

async function start(chainId: number): Promise<Node> {
  const port = await freePort();
  const child = spawn(anvilBin, ["--port", String(port), "--chain-id", String(chainId), "--silent"], { stdio: "ignore" });
  const url = `http://127.0.0.1:${port}`;
  const node: Node = { process: child, url, test: createTestClient({ mode: "anvil", transport: http(url) }) };
  nodes.push(node);
  for (let i = 0; ; i++) {
    try {
      await node.test.request({ method: "eth_chainId" } as never);
      return node;
    } catch (error) {
      if (i > 100) throw error;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

const reads = (chainId: number) => chains.networks!.get(chainId)!.reads;
const facilitator = (chainId: number) => chains.networks!.get(chainId)!.writer(FACILITATOR);

async function token(chainId: number, address: Address, name: string, version: string, symbol: string) {
  const node = chainId === BASE ? base : robinhood;
  await node.test.setCode({ address, bytecode: token3009Runtime });
  const hash = await facilitator(chainId).writeContract({ address, abi: token3009Abi, functionName: "init", args: [name, version, symbol, 6], chain: chains.networks!.get(chainId)!.chain, account: FACILITATOR });
  await confirm(reads(chainId), hash, { poll: 20 });
}

async function mint(chainId: number, address: Address, to: Address, units: bigint) {
  const hash = await facilitator(chainId).writeContract({ address, abi: token3009Abi, functionName: "mint", args: [to, units], chain: chains.networks!.get(chainId)!.chain, account: FACILITATOR });
  await confirm(reads(chainId), hash, { poll: 20 });
}

const balanceOf = (chainId: number, address: Address, owner: Address) => reads(chainId).readContract({ address, abi: token3009Abi, functionName: "balanceOf", args: [owner] }) as Promise<bigint>;

async function funded(): Promise<PrivateKeyAccount> {
  const account = privateKeyToAccount(generatePrivateKey());
  for (const node of [robinhood, base]) await node.test.setBalance({ address: account.address, value: parseEther("1") });
  return account;
}

/** What a facilitator does with a signed authorization: submits it to the token on one chain. */
async function submitAuthorization(chainId: number, asset: Address, seen: Pick<Seen, "authorization" | "signature">) {
  const { authorization: a } = seen;
  const { r, s, v } = parseSignature(seen.signature);
  const args = [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, Number(v), r, s] as const;
  await reads(chainId).simulateContract({ address: asset, abi: token3009Abi, functionName: "transferWithAuthorization", args, account: FACILITATOR.address });
  const hash = await facilitator(chainId).writeContract({ address: asset, abi: token3009Abi, functionName: "transferWithAuthorization", args, chain: chains.networks!.get(chainId)!.chain, account: FACILITATOR });
  await confirm(reads(chainId), hash, { poll: 20 });
  return hash;
}

before(async () => {
  [robinhood, base] = await Promise.all([start(4663), start(BASE)]);
  chainEnv = env();
  chains = connect({ chainId: 4663, rpc: robinhood.url, env: chainEnv });
  for (const net of chains.networks!.values()) {
    net.reads.pollingInterval = 20;
    net.reads.cacheTime = 0;
  }
  await token(4663, USDG, "Global Dollar", "1", "USDG");
  await token(BASE, USDC_BASE, "USD Coin", "2", "USDC");
  // A twin of Base USDC at the same address on Robinhood Chain, under the same name and version: only the chain id
  // in the domain tells their authorizations apart.
  await token(4663, USDC_BASE, "USD Coin", "2", "USDC");
});

after(() => {
  for (const node of nodes) node.process.kill();
  cleanup();
});

const usdg: AssetRule = { chainId: 4663, asset: USDG, symbol: "USDG", decimals: 6, perPayment: 5_000_000n, perJob: 20_000_000n, perDay: 50_000_000n };
const usdc: AssetRule = { chainId: BASE, asset: USDC_BASE, symbol: "USDC", decimals: 6, perPayment: 5_000_000n, perJob: 20_000_000n, perDay: 50_000_000n };
const baseEth: AssetRule = { chainId: BASE, asset: NATIVE, symbol: "ETH", decimals: 18, perPayment: 10n ** 16n, perJob: 10n ** 16n, perDay: 10n ** 17n };

/** The tools as the worker builds them today: the home chain's clients only, the rest found through `connect`. */
function agentTools(account: PrivateKeyAccount, book: Ledger, dir: string, transport?: (request: Request) => Promise<Response>) {
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: dir, SA_CHAIN_ID: "4663" });
  const policy = policyOf([usdg, usdc, baseEth], [], { registry: chains.registry });
  const tools = buildTools({ config, reads: chains.reads, writes: chains.writer(account), account, agentId: "7", scope: "task:1", hirer: { client: "0x00000000000000000000000000000000000000c1", own: [] }, policy, book, products: [], skills: [{ name: "acme-data", builtIn: false, hosts: ["api.acme.test"], payees: [seller], spend: [usdg, usdc].map((r) => ({ chainId: r.chainId, asset: r.asset, perCall: r.perPayment, perJob: r.perJob })) }], ownHosts: [], notes: notebook(dir, "task-1", sealer(new Uint8Array(32).fill(1))), jobs: {} as never, store: openStore(dir), seat: null, net: guard({ resolve: publicDns, transport: transport ?? (async () => new Response("ok")) }), deliver: () => {} });
  const t = transcript(join(dir, "t.jsonl"));
  return { policy, call: (name: string, input: unknown, id?: string) => invoke(tools.find((x) => x.name === name)!, input, t, id) };
}

test("every pinned signing domain matches its token, and a client pointed at the wrong chain is caught", async () => {
  assert.deepEqual(await verifyDomains(chains), []);
  const crossed: Chains = { ...chains, networks: new Map([[4663, chains.networks!.get(4663)!], [BASE, { ...chains.networks!.get(BASE)!, reads: reads(4663) }]]) };
  assert.deepEqual(await verifyDomains(crossed), ["USDC on Base does not sign under the USD Coin version 2 domain."]);
});

test("one account's sends on two chains keep separate, gap-free nonces", async () => {
  const account = await funded();
  const send = (chainId: number) => submit(chains.networks!.get(chainId)!.writer(account), account, { to: seller, value: 1n });
  const hashes = await Promise.all([4663, BASE, 4663, BASE, 4663, BASE].map(send));
  const nonces: Record<number, number[]> = { 4663: [], [BASE]: [] };
  for (const [i, hash] of hashes.entries()) {
    const chainId = i % 2 === 0 ? 4663 : BASE;
    await confirm(reads(chainId), hash, { poll: 20 });
    nonces[chainId]!.push((await reads(chainId).getTransaction({ hash })).nonce);
  }
  assert.deepEqual(nonces[4663]!.sort(), [0, 1, 2]);
  assert.deepEqual(nonces[BASE]!.sort(), [0, 1, 2]);
});

test("pay_transfer pays on Base, and a Base transfer cut off by a restart is resolved against Base", async () => {
  const account = await funded();
  await mint(BASE, USDC_BASE, account.address, 10_000_000n);
  const dir = tempDir("sa-chains-");
  const path = join(dir, "ledger.jsonl");
  let book = ledger(path);
  const { call } = agentTools(account, book, dir);
  const paid = await call("pay_transfer", { to: seller, amount: "1.5", asset: "USDC", chain: "base", purpose: "Pay the seller on Base" }, "toolu_b1");
  assert.equal(paid.ok, true, JSON.stringify(paid.output));
  assert.equal(await balanceOf(BASE, USDC_BASE, getAddress(seller)), 1_500_000n);
  assert.deepEqual(book.payments().map((p) => [p.chainId, p.status]), [[BASE, "settled"]]);
  assert.match(JSON.stringify((await call("pay_transfer", { to: seller, amount: "1", asset: "USDC", chain: "robinhood", purpose: "Wrong chain" })).output), /USDC is not sent on Robinhood Chain\. There you can send/);

  await base.test.setAutomine(false);
  chainEnv.SA_RECEIPT_TIMEOUT_MS = "300";
  try {
    const stuck = await call("pay_transfer", { to: seller, amount: "0.001", asset: "ETH", chain: "base", purpose: "Gas money on Base" }, "toolu_b2");
    assert.match(JSON.stringify(stuck.output), /outcome_unknown/);
    delete chainEnv.SA_RECEIPT_TIMEOUT_MS;
    // The agent moves on Robinhood Chain past the Base transaction's nonce; read on the wrong chain, the stuck Base
    // transfer would look replaced and be failed while it can still land.
    for (let i = 0; i < 3; i++) await confirm(reads(4663), await submit(chains.writer(account), account, { to: seller, value: 1n }), { poll: 20 });
    book.close();
    book = ledger(path);
    const open = book.payments().find((p) => p.call === "toolu_b2")!;
    assert.equal((await resolve(chains.reads, book, open, account.address)).status, "sent", "still open: it may land on Base");
  } finally {
    delete chainEnv.SA_RECEIPT_TIMEOUT_MS;
    await base.test.setAutomine(true);
  }
  await base.test.mine({ blocks: 1 });
  const entry = book.payments().find((p) => p.call === "toolu_b2")!;
  const settled = await resolve(chains.reads, book, entry, account.address);
  assert.equal(settled.status, "settled", settled.detail);
  book.close();
});

test("an x402 payment pending on Base is resolved against Base after a restart, and its signature is worthless on Robinhood Chain", async () => {
  const account = await funded();
  await mint(BASE, USDC_BASE, account.address, 5_000_000n);
  await mint(4663, USDG, account.address, 5_000_000n);
  const dir = tempDir("sa-chains-");
  const path = join(dir, "ledger.jsonl");
  let book = ledger(path);
  const pending = { success: false, errorReason: "settlement_pending", transaction: "", network: "eip155:8453" };
  const shop = mockSeller([baseOffer({ amount: "2000000" }), offer({ amount: "3000000" })], null, () => new Response("{}", { status: 200, headers: { "content-type": "application/json", "PAYMENT-RESPONSE": encodePaymentResponseHeader(pending as never) } }));
  const { call } = agentTools(account, book, dir, (request) => Promise.resolve(shop.handler(request)));
  const result = await call("http_request", { url: "https://api.acme.test/rows", purpose: "Rows, paid on Base" }, "toolu_x1");
  assert.equal(result.ok, true, JSON.stringify(result.output));
  assert.equal(shop.seen.length, 1);
  assert.equal(shop.seen[0]!.requirement.network, "eip155:8453", "two dollars on Base is cheaper than three on Robinhood Chain");
  book.close();

  book = ledger(path);
  const entry = book.payments()[0]!;
  assert.deepEqual([entry.chainId, book.status(entry.seq).status], [BASE, "sent"]);
  assert.equal((await resolve(chains.reads, book, entry, account.address)).status, "sent");

  await assert.rejects(submitAuthorization(4663, USDC_BASE, shop.seen[0]!), /invalid signature/, "the same name, version and address on another chain is another domain");
  const tx = await submitAuthorization(BASE, USDC_BASE, shop.seen[0]!);
  await assert.rejects(submitAuthorization(BASE, USDC_BASE, shop.seen[0]!), /authorization is used/);
  assert.equal((await resolve(chains.reads, book, entry, account.address)).status, "sent", "used at the latest block, and not yet at the node's safe block");
  await base.test.mine({ blocks: 64 });
  const settled = await resolve(chains.reads, book, entry, account.address);
  assert.deepEqual([settled.status, settled.tx], ["settled", tx]);
  assert.equal(await balanceOf(BASE, USDC_BASE, getAddress(seller)) >= 2_000_000n, true);
  book.close();
});

test("a card paid on Base by the card wallet is resolved with the card wallet as payer", async () => {
  const agent = await funded();
  const wallet = await funded();
  await mint(BASE, USDC_BASE, wallet.address, 10_000_000n);
  const dir = tempDir("sa-chains-");
  const book = ledger(join(dir, "ledger.jsonl"));
  const policy = policyOf([usdg], [], { registry: chains.registry });
  const limits = { perCard: 25n * 10n ** 18n, perJob: 50n * 10n ** 18n, perDay: 100n * 10n ** 18n };
  const entry = book.authorize(policy, wallet.address, { kind: "payment", agentId: "7", scope: "task:1", client: agent.address, mark: "earned", product: null, skill: null, purpose: "Prepaid card for Acme Cloud: hosting", chainId: BASE, asset: USDC_BASE, amount: 10_000_000n, to: seller, via: wallet.address, card: { id: "card_00000000000000aa", seller: "laso", merchant: "Acme Cloud", host: "api.merchant.test", decimals: 6 } }, limits);
  const now = Math.floor(Date.now() / 1000);
  const nonce = `0x${"77".repeat(32)}` as Hash;
  const message = { from: wallet.address, to: getAddress(seller), value: 10_000_000n, validAfter: 0n, validBefore: BigInt(now + 300), nonce };
  const signer = strictSigner(wallet, book, () => entry, (chainId, asset) => domainOf(chains.registry!, chainId, asset));
  const signature = (await signer.signTypedData({ domain: { name: "USD Coin", version: "2", chainId: BASE, verifyingContract: USDC_BASE }, types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] }, primaryType: "TransferWithAuthorization", message } as never)) as Hex;
  book.sent(entry.seq, { authorization: { nonce, validBefore: now + 300 } });
  const tx = await submitAuthorization(BASE, USDC_BASE, { signature, authorization: { from: wallet.address, to: getAddress(seller), value: "10000000", validAfter: "0", validBefore: String(now + 300), nonce } });
  await base.test.mine({ blocks: 64 });
  const settled = await resolve(chains.reads as PublicClient, book, entry, agent.address);
  assert.deepEqual([settled.status, settled.tx, book.status(entry.seq).tx], ["settled", tx, tx], settled.detail);
  book.close();
});
