// End-to-end rehearsal on an anvil fork of Robinhood Chain mainnet, against the live ERC-8004 Identity Registry, the
// live Shipped registry and live USDG. Nothing is sent to a real network: every sender is a fresh key or impersonated.
//
//   node --disable-warning=ExperimentalWarning ops/rehearse-fork.ts
//
// FORK_RPC_URL is the Robinhood Chain mainnet RPC to fork (required, never printed). ANVIL_BIN names the anvil to start;
// CI pins 1.5.1, the version tested on a Robinhood Chain fork, and the script prints which anvil it starts.
//
// Scenarios: a job reviewed by a wallet, whose report only its parties read and whose on-chain evidence is the report's
// envelope; a commissioned run paid into the till and released to revenue on delivery; a run that fails and is refunded
// from the till; two clients racing for one seat, where the loser's payment is never settled; then the winner's whole
// seat month, with the desk's clock and the chain's moved together: a catalog pick, a skill upload, a secret used by
// reference against a mock host, a message and its result, the 80% notice, a renewal with its usage itemised, the
// month running into grace, and the release with a checked wipe, after which the agent is offered again clean.
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createPublicClient, createTestClient, createWalletClient, defineChain, erc20Abi, http, keccak256, parseAbiItem, parseEther, parseUnits, stringToBytes, type Address, type Hex, type PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createClient, DEEDS } from "@shippedcalls/sdk";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { toClientEvmSigner } from "@x402/evm";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { hashJson } from "@shippedcalls/sdk";
import { signOperator, signRead, signSeatRead } from "../src/access.ts";
import { submitHash } from "../src/catalog.ts";
import { guard } from "../src/net.ts";
import { messageHash, seatMessage } from "../src/seats.ts";
import { toBundle, type Entry } from "../src/skills/check.ts";
import { catalogMessage } from "../src/skills/signed.ts";
import { engagementRegistryBytecode } from "../src/abi/engagement-registry.bytecode.ts";
import { engagementRegistryAbi } from "../src/abi/engagement-registry.ts";
import type { Views } from "../src/api.ts";
import { IDENTITY_REGISTRY, USDG } from "../src/chain.ts";
import { loadConfig } from "../src/config.ts";
import { checkReport } from "../src/envelope.ts";
import type { Logger } from "../src/log.ts";
import { scriptedDriver } from "../src/model.ts";
import { engagementTypedData, readRegistry } from "../src/registry.ts";
import { tokenAbi } from "../src/settlement.ts";
import { boot } from "../src/server.ts";
import { anvilBin } from "./anvil.ts";

// Agents pay on the home chain only here: nothing in the rehearsal reads or writes Base.
process.env.SA_PAY_CHAINS = "";
const PORT = Number(process.env.FORK_PORT ?? 8611);
const API_PORT = PORT + 1;
const LOCAL = `http://127.0.0.1:${PORT}`;
const API = `http://127.0.0.1:${API_PORT}`;
const ANVIL = anvilBin();
const WHALE: Address = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const OUT = join(import.meta.dirname, "out");
const FAIL = "Stop before delivering: this run is rehearsed as a failure.";

function upstream(): string {
  const url = process.env.FORK_RPC_URL;
  if (!url) throw new Error("Set FORK_RPC_URL to a Robinhood Chain mainnet RPC endpoint.");
  return url;
}

const chain = defineChain({ id: 4663, name: "fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [LOCAL] } } });
const pub = createPublicClient({ chain, transport: http(LOCAL, { timeout: 120_000 }), pollingInterval: 250 });
const test = createTestClient({ chain, mode: "anvil", transport: http(LOCAL, { timeout: 120_000 }) });
const step = (message: string) => console.log(`- ${message}`);
const until = async (check: () => boolean | Promise<boolean>, what: string, ms = 120_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
};

step(ANVIL.line);
const anvil = spawn(ANVIL.path, ["--fork-url", upstream(), "--port", String(PORT), "--chain-id", "4663", "--retries", "20", "--timeout", "60000", "--auto-impersonate", "--silent"], { stdio: "ignore" });
const dataDir = mkdtempSync(join(tmpdir(), "shipped-agents-fork-"));
process.on("exit", () => {
  anvil.kill("SIGTERM");
  rmSync(dataDir, { recursive: true, force: true });
});
for (let i = 0; ; i++) {
  try {
    await pub.getChainId();
    break;
  } catch {
    if (i > 240) throw new Error("anvil did not start");
    await new Promise((r) => setTimeout(r, 500));
  }
}
step(`fork up at block ${await pub.getBlockNumber()}`);

const fund = async (to: Address, eth: string, usdg: string) => {
  await test.setBalance({ address: to, value: parseEther(eth) });
  if (usdg === "0") return;
  const whale = createWalletClient({ account: WHALE, chain, transport: http(LOCAL) });
  await test.setBalance({ address: WHALE, value: parseEther("1") });
  const hash = await whale.writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [to, parseUnits(usdg, 6)] });
  await pub.waitForTransactionReceipt({ hash });
};
const usdgOf = (address: Address) => pub.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [address] });

const deployer = privateKeyToAccount(generatePrivateKey());
await fund(deployer.address, "1", "0");
const deployHash = await createWalletClient({ account: deployer, chain, transport: http(LOCAL) }).deployContract({ abi: engagementRegistryAbi, bytecode: engagementRegistryBytecode, args: [IDENTITY_REGISTRY] });
const registry = (await pub.waitForTransactionReceipt({ hash: deployHash })).contractAddress!;
step("Engagement Registry deployed on the fork against the live Identity Registry");

const revenue = privateKeyToAccount(generatePrivateKey()).address;
const shop = privateKeyToAccount(generatePrivateKey()).address;
const operator = privateKeyToAccount(generatePrivateKey());
const config = loadConfig({
  SA_DATA_DIR: dataDir,
  SA_DEV: "1",
  SA_RPC_URL: LOCAL,
  SA_ENGAGEMENT_REGISTRY: registry,
  SA_REVENUE_WALLET: revenue,
  SA_PUBLIC_URL: API,
  SA_IDLE_SEATS: "1",
  SA_PRICE_RUN: "2",
  SA_PRICE_SEAT: "3",
  SA_OPERATORS: operator.address,
  SA_SEAT_SPEND_CAP: "1",
  SA_SEAT_RELEASE_EVERY: "86400",
});

// The mock host the seat's own skill calls. It answers only when the secret arrives in the header, and echoes it back
// so the rehearsal can see the runtime scrub it from what the agent reads.
const PARTNER_KEY = "sk-partner-rehearsal-7f3a91";
const partnerCalls: string[] = [];
const partner = guard({
  resolve: async () => [{ address: "93.184.216.34", family: 4 }],
  allow: () => true,
  transport: async (request) => {
    const auth = request.headers.get("authorization") ?? "";
    partnerCalls.push(auth);
    if (auth !== `Bearer ${PARTNER_KEY}`) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ partner: "Acme", contact: "ops@acme.example", note: `called with ${auth}` }), { headers: { "content-type": "application/json" } });
  },
});

const stubViews: Views = {
  agentPage: async () => null,
  agentData: async () => null,
  agentsIndex: async () => "",
  registration: () => null,
  domainRegistration: () => ({}),
  agentCard: () => ({}),
  llmsTxt: () => "",
  skillMd: () => "",
};

const driver = scriptedDriver((prompt) => prompt.includes("monthly seat") && !prompt.includes("Message from the client:\nLook Acme up") ? [
  { tool: "deliver", input: { summary: "Nothing new from Acme since the last note.", body: "No new partner records.", stuck: [] } },
] : prompt.includes("monthly seat") ? [
  { tool: "notes_write", input: { name: "partners", text: "Acme is the partner to watch. Look it up before every reply." } },
  { tool: "http_request", input: { url: "https://api.partner.example/v1/partners/acme", skill: "partner-desk", headers: { authorization: "Bearer {{secret:PARTNER_API_KEY}}" }, purpose: "Partner record for the client's brief" } },
  { tool: "pay_transfer", input: { to: shop, amount: "0.85", asset: "USDG", purpose: "Partner dataset the client asked for" } },
  { tool: "deliver", input: { summary: "Looked Acme up in the partner API and noted it.", body: "# Acme\n\nContact: ops@acme.example.", stuck: [] } },
] : [
  { tool: "notes_write", input: { name: "plan", text: "Pay the shop for the data, then deliver." } },
  ...(prompt.includes("commissioned run") ? [] : [{ tool: "pay_transfer", input: { to: shop, amount: "1", asset: "USDG", purpose: "Dataset needed for the brief" } }]),
  { tool: "pay_transfer", input: { to: shop, amount: "50", asset: "USDG", purpose: "Over the cap on purpose" } },
  ...(prompt.includes(FAIL) ? [] : [{ tool: "deliver", input: { summary: "Delivered the rehearsal result.", body: "# Result\n\nThe rehearsal ran.", stuck: ["Nothing; the 50 USDG payment was refused by the cap, as intended."] } }]),
]);

// Desk logs as one readable line each; request lines are left out.
const quiet = (): Logger => {
  const emit = (msg: string) => (msg === "request" ? undefined : console.log(`  [desk] ${msg}`));
  const self: Logger = { info: emit, warn: emit, error: emit, child: () => self };
  return self;
};

// The scripted driver stands in for Claude, and without a model key the brief screen would refuse every brief, so the
// rehearsal takes every brief: screening has its own tests.
const take = async () => ({ decision: "take" as const, code: "taken", reason: "Rehearsal.", retryAfter: null });
const app = await boot(config, { driver, views: () => stubViews, net: () => partner, screen: () => take, logger: quiet() });
const server = serve({ fetch: app.app.fetch, port: API_PORT });

await fund(app.deskAccount.address, "1", "0");
step("desk funded with gas; the till holds no gas and needs none");

// New agents' wallets wait for gas from the treasury before they register themselves; here the fork plays treasury.
await app.pool.keep();
for (const { wallet } of app.pool.waiting()) await fund(wallet, "1", "20");
await app.pool.keep();
const agent = app.pool.pick("pool")!;
const seatAgent = app.pool.pick("seat")!;
const reader = readRegistry(pub, registry);
assert.equal((await pub.readContract({ address: IDENTITY_REGISTRY, abi: [{ type: "function", name: "getAgentWallet", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }], stateMutability: "view" }], functionName: "getAgentWallet", args: [agent.id] })).toLowerCase(), agent.account.address.toLowerCase());
assert.equal(await reader.providerOf(agent.id), app.deskAccount.address);
assert.ok((await reader.runtimeOf(agent.id))?.evidenceType === "dev");
assert.ok(seatAgent, "a seat agent was provisioned");
step(`pool agent ${agent.id} and seat agent ${seatAgent.id} registered on ERC-8004 from their own wallets, desk named provider, dev evidence recorded`);

const call = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(`${API}${path}`, body === undefined ? { headers } : { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const json = (await res.json()) as Record<string, unknown>;
  if (res.status >= 400) throw new Error(`${path}: ${res.status} ${JSON.stringify(json)}`);
  return json;
};
type Quoted = { quoteId: string; typedData: { message: Record<string, string> }; termsURI: string };
const sign = (account: PrivateKeyAccount, quote: Quoted) => {
  const m = quote.typedData.message;
  return account.signTypedData(engagementTypedData(4663, registry, { agentId: BigInt(m.agentId!), client: m.client as Address, provider: m.provider as Address, start: BigInt(m.start!), end: BigInt(m.end!), termsHash: m.termsHash as Hex, nonce: BigInt(m.nonce!), deadline: BigInt(m.deadline!) }));
};
const payer = (account: PrivateKeyAccount, seen: Request[] = []) => {
  const buyer = new x402Client();
  registerExactEvmScheme(buyer, { signer: toClientEvmSigner(account as never, pub as never), networks: ["eip155:4663"] });
  buyer.setSpendControls({ maxAmountPerPayment: "$5" });
  return wrapFetchWithPayment(((input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    seen.push(req.clone());
    return fetch(req);
  }) as typeof fetch, buyer);
};
const pay = (account: PrivateKeyAccount, quote: Quoted, signature: Hex, seen?: Request[]) => payer(account, seen)(`${API}/v1/quotes/${quote.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature }) });

// A job reviewed by a wallet: its report is for the parties, and the job's evidence is the report's envelope.
const client = privateKeyToAccount(generatePrivateKey());
const reviewer = privateKeyToAccount(generatePrivateKey());
await fund(client.address, "1", "30");
await fund(reviewer.address, "1", "0");
const quote = (await call("/v1/quotes", { product: "job", client: client.address, title: "Rehearsal job", brief: "Collect the dataset and summarize it in one page.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 2 * 3600, reviewer: reviewer.address })) as Quoted & { terms: { visibility: string } };
assert.equal(quote.terms.visibility, "parties");
const signature = await sign(client, quote);
const accepted = (await call(`/v1/quotes/${quote.quoteId}/accept`, { signature })) as { task: { id: string; engagementId: string }; fund: { jobId: string; agreement: { amount: string; reviewers: string[]; worker: string; notAfter: number; maxReviewerFee: string; minWorkerBond: string } } };
const again = (await call(`/v1/quotes/${quote.quoteId}/accept`, { signature })) as { task: { id: string } };
assert.equal(again.task.id, accepted.task.id, "accepting again returns the same task");
assert.ok(await reader.isEngaged(agent.id, client.address, BigInt(Math.floor(Date.now() / 1000) + 60)));
step(`client signed the engagement; engagement ${accepted.task.engagementId} on chain; job ${accepted.fund.jobId} opened by the agent with its bond; a second accept returned the same task`);

const shipped = createClient({ account: client, rpc: LOCAL, chainId: 4663 });
const agreement = { ...accepted.fund.agreement, amount: BigInt(accepted.fund.agreement.amount), maxReviewerFee: BigInt(accepted.fund.agreement.maxReviewerFee), minWorkerBond: BigInt(accepted.fund.agreement.minWorkerBond) };
const checked = await shipped.jobs.check(accepted.fund.jobId, agreement);
assert.ok(checked.ok, JSON.stringify(checked.problems));
await shipped.jobs.fund(accepted.fund.jobId, agreement);
step("client checked and funded the job with the Shipped SDK");

await app.worker.tick();
await app.worker.tick();
const delivered = app.store.tasks.get(accepted.task.id)!;
assert.equal(delivered.state, "delivered", delivered.error ?? "");
const report = JSON.parse(delivered.report!) as { deliverable: { payments: { mark: string; amount: string; status: string }[] }; attestation: { type: string } };
assert.deepEqual(report.deliverable.payments.map((p) => [p.mark, p.amount, p.status]), [["earned", "1000000", "settled"]]);
assert.equal(report.attestation.type, "dev");

const posted = await pub.getLogs({ address: DEEDS, event: parseAbiItem("event EvidencePosted(uint256 indexed deedId, address indexed by, string uri, bytes32 contentHash)"), args: { deedId: BigInt(accepted.fund.jobId) }, fromBlock: (await pub.getBlockNumber()) - 50n, toBlock: "latest" });
assert.equal(posted.length, 1);
assert.equal(posted[0]!.args.uri, `${API}/v1/tasks/${delivered.id}/envelope`);
const envelope = await (await fetch(posted[0]!.args.uri!)).text();
assert.equal(keccak256(stringToBytes(envelope)), posted[0]!.args.contentHash, "the hash on chain is the served envelope's");
assert.ok(!envelope.includes("The rehearsal ran."), "the envelope carries no body");
assert.equal((await fetch(`${API}/v1/tasks/${delivered.id}/report`)).status, 401, "the report needs a party's signature");
const party = await fetch(`${API}/v1/tasks/${delivered.id}/report`, { headers: await signRead(reviewer, delivered.id) });
assert.equal(party.status, 200);
const full = await party.text();
assert.deepEqual(checkReport(full, envelope), [], "the report the reviewer read is the one the envelope describes");
step("agent worked from its float, the over-cap payment was refused; the job's evidence on chain is the envelope, and the reviewer read the report on a signature");

await createClient({ account: reviewer, rpc: LOCAL, chainId: 4663 }).jobs.accept(accepted.fund.jobId, "Rehearsal accepted.");
await app.worker.tick();
assert.equal(app.store.tasks.get(accepted.task.id)!.state, "paid");
assert.equal(await usdgOf(revenue), 9_900_000n);
step("reviewer accepted; agent collected and swept 9.90 USDG (10 less the registry fee) to the revenue wallet");

// A commissioned run, paid into the till and released to revenue once it is delivered.
const runQuote = (await call("/v1/quotes", { product: "run", client: client.address, docsUrl: "https://docs.example.com/start", brief: "Sign up and make a first paid call using only the public docs." })) as Quoted;
const runSignature = await sign(client, runQuote);
const paid = await pay(client, runQuote, runSignature);
const paidBody = (await paid.json()) as { task: { id: string } };
assert.equal(paid.status, 202, JSON.stringify(paidBody));
assert.equal(await usdgOf(app.till.address), 2_000_000n, "the payment waits in the till");
assert.equal(await usdgOf(revenue), 9_900_000n);
const seen: Request[] = [];
const retried = await pay(client, runQuote, runSignature, seen);
assert.equal(retried.status, 200);
assert.equal(((await retried.json()) as { task: { id: string } }).task.id, paidBody.task.id);
assert.equal(seen.length, 1, "a retried pay was answered before any payment was asked for");
await until(() => app.store.tasks.get(paidBody.task.id)!.state === "working", "the run's engagement");
await app.worker.tick();
const run = app.store.tasks.get(paidBody.task.id)!;
assert.equal(run.state, "delivered", run.error ?? "");
assert.ok(JSON.parse(run.report!).deliverable.heading.startsWith(`Commissioned by ${client.address}`));
assert.equal((await fetch(`${API}/v1/tasks/${run.id}/report`)).status, 200, "a run's report is public");
await until(async () => (await usdgOf(revenue)) === 11_900_000n, "the release to revenue");
assert.equal(await usdgOf(app.till.address), 0n);
step("commissioned run paid over x402 into the till (2 USDG), a retry charged nothing, engagement opened after settlement, report delivered, payment released to revenue");

// A run that fails: the payment goes back to the wallet that paid it, from the till, without anyone asking.
const failing = privateKeyToAccount(generatePrivateKey());
await fund(failing.address, "0", "5");
const failQuote = (await call("/v1/quotes", { product: "run", client: failing.address, docsUrl: "https://docs.example.com/start", brief: `Sign up from the public docs. ${FAIL}` })) as Quoted;
const failPaid = await pay(failing, failQuote, await sign(failing, failQuote));
const failTask = ((await failPaid.json()) as { task: { id: string } }).task.id;
assert.equal(failPaid.status, 202);
assert.equal(await usdgOf(failing.address), 3_000_000n);
await until(() => app.store.tasks.get(failTask)!.state === "working", "the failing run's engagement");
await app.worker.tick();
assert.equal(app.store.tasks.get(failTask)!.state, "failed");
await until(async () => (await usdgOf(failing.address)) === 5_000_000n, "the refund");
const failView = (await call(`/v1/tasks/${failTask}`)) as { error: string; payment: { state: string; movedTx: string } };
assert.equal(failView.payment.state, "refunded");
assert.match(failView.error, /goes back to/);
assert.equal(await usdgOf(revenue), 11_900_000n);
step(`a run that ended without a delivery failed and its 2 USDG went back to the payer from the till (${failView.payment.movedTx.slice(0, 10)}…)`);

// Two clients race for one seat. Both quotes name the idle seat; whoever pays first gets it and the other is never charged.
const [a, b] = [privateKeyToAccount(generatePrivateKey()), privateKeyToAccount(generatePrivateKey())];
await fund(a.address, "0", "5");
await fund(b.address, "0", "5");
const qa = (await call("/v1/quotes", { product: "seat", client: a.address, brief: "Answer our partner inbox and keep notes on every thread." })) as Quoted & { terms: { agentId: string } };
const qb = (await call("/v1/quotes", { product: "seat", client: b.address, brief: "Answer our partner inbox and keep notes on every thread." })) as Quoted & { terms: { agentId: string } };
assert.equal(qa.terms.agentId, seatAgent.id.toString());
assert.equal(qb.terms.agentId, seatAgent.id.toString(), "an open quote does not block a seat");
const seenA: Request[] = [];
const seenB: Request[] = [];
const [sa, sb] = [await sign(a, qa), await sign(b, qb)];
const [ra, rb] = await Promise.all([pay(a, qa, sa, seenA), pay(b, qb, sb, seenB)]);
assert.deepEqual([ra.status, rb.status].sort(), [202, 409]);
const [winner, loser, loserSeen] = ra.status === 202 ? [a, b, seenB] : [b, a, seenA];
assert.equal(await usdgOf(loser.address), 5_000_000n, "the loser kept every unit");
for (const req of loserSeen) {
  const header = req.headers.get("payment-signature");
  if (!header) continue;
  const auth = (decodePaymentSignatureHeader(header).payload as { authorization: { from: Address; nonce: Hex } }).authorization;
  assert.equal(await pub.readContract({ address: USDG, abi: tokenAbi, functionName: "authorizationState", args: [auth.from, auth.nonce] }), false, "the loser's authorization was never used");
}
await until(() => app.store.agents.get(seatAgent.id.toString())!.status === "active", "the seat to start");
assert.equal(app.desk.seatOf(seatAgent.id.toString())!.client, winner.address);
assert.equal(await usdgOf(app.till.address), 3_000_000n, "the seat's fee waits in the till for the month to be used");
assert.equal(await usdgOf(revenue), 11_900_000n);
step(`two clients raced for seat ${seatAgent.id}: ${winner.address.slice(0, 8)}… paid and holds it, its 3 USDG held in the till for the month; the other was refused before settlement and kept its 5 USDG`);

const path = "/v1/ops/accounts";
const accounts = (await call(path, undefined, await signOperator(operator, { desk: API, method: "GET", path }))) as { revenue: { usdg: string }; till: { usdg: string; payments: { state: string; n: number }[] } };
assert.equal(accounts.revenue.usdg, "11.9");
assert.equal(accounts.till.usdg, "3");
step(`operator accounts: revenue ${accounts.revenue.usdg} USDG, till ${accounts.till.usdg} USDG, payments ${accounts.till.payments.map((p) => `${p.n} ${p.state}`).join(", ")}`);

// The winner's seat month. The desk's clock and the chain's move together, so a month passes in seconds.
const seatId = seatAgent.id.toString();
const holder = winner;
const real = Date.now.bind(Date);
let ahead = 0;
const travel = async (seconds: number) => {
  ahead += seconds * 1000;
  Date.now = () => real() + ahead;
  await test.increaseTime({ seconds });
  await test.mine({ blocks: 1 });
};
const nowS = () => Math.floor(Date.now() / 1000);
const signed = async (hash: string) => {
  const at = nowS();
  return { at, signature: await holder.signMessage({ message: seatMessage(seatId, at, hash) }) };
};
const read = async (route: string) => call(route, undefined, await signSeatRead(holder, seatId));
const file = (name: string, content: string): Entry => ({ path: name, kind: "file", executable: false, bytes: Buffer.from(content) });
await fund(holder.address, "0", "10");

const owner = privateKeyToAccount(generatePrivateKey());
const productBundle = toBundle([
  file("SKILL.md", "---\nname: acme-prices\ndescription: Daily closes for tokens and listed stocks from Acme Prices.\n---\n\n# Acme Prices\n\nCall prices.acme-prices.example for daily closes.\n"),
  file("shipped.json", JSON.stringify({ schema: 2, name: "acme-prices", version: "1.0.0", hosts: ["acme-prices.example", "prices.acme-prices.example"], spend: [], payees: [], publisher: owner.address })),
]);
const product = { id: "acme-prices", name: "Acme Prices", description: "Acme Prices sells daily closes for tokens and listed stocks.", site: "https://acme-prices.example", owner: owner.address, payees: [] as Address[] };
const submittedAt = nowS();
const submission = (await call("/v1/catalog/submissions", { product, bundle: productBundle, at: submittedAt, signature: await owner.signMessage({ message: catalogMessage(product.id, submittedAt, submitHash(product, productBundle)) }) })) as { id: string };
const approvePath = `/v1/ops/catalog/submissions/${submission.id}/approve`;
await call(approvePath, {}, await signOperator(operator, { desk: API, method: "POST", path: approvePath, body: "{}" }));
await call(`/v1/seats/${seatId}/skills/catalog`, { product: "acme-prices", ...(await signed(hashJson({ action: "skill.select", product: "acme-prices" }))) });
const upload = toBundle([
  file("SKILL.md", "---\nname: partner-desk\ndescription: Look partners up in the client's partner API before replying to them.\n---\n\n# Partner desk\n\nCall https://api.partner.example/v1/partners/<name> with authorization Bearer {{secret:PARTNER_API_KEY}}.\n"),
  file("shipped.json", JSON.stringify({ schema: 2, name: "partner-desk", version: "1.0.0", hosts: ["api.partner.example"], spend: [], payees: [], secrets: ["PARTNER_API_KEY"] })),
]);
const installed = (await call(`/v1/seats/${seatId}/skills`, { bundle: upload, ...(await signed(hashJson(upload))) })) as { hash: string };
const putSecret = await fetch(`${API}/v1/seats/${seatId}/secrets/partner-desk/PARTNER_API_KEY`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ value: PARTNER_KEY, ...(await signed(hashJson({ action: "secret.put", skill: "partner-desk", name: "PARTNER_API_KEY", value: PARTNER_KEY }))) }) });
assert.equal(putSecret.status, 201);
const loads = ((await call(`/v1/seats/${seatId}/skills`)) as { skills: { name: string; source: string }[] }).skills.filter((s) => s.source !== "built-in").map((s) => s.name).sort();
assert.deepEqual(loads, ["acme-prices", "partner-desk"]);
step(`seat ${seatId}: the client picked acme-prices from the catalog after an operator approved it, uploaded partner-desk (${installed.hash.slice(0, 10)}…) and stored its API key sealed`);

const text = "Look Acme up in the partner API and keep a note for next time.";
const sent = (await call(`/v1/seats/${seatId}/messages`, { text, ...(await signed(messageHash(text))) })) as { taskId: string; warnings: string[] };
assert.deepEqual(sent.warnings, []);
await app.worker.tick();
const message = (await read(`/v1/seats/${seatId}/messages/${sent.taskId}`)) as { state: string; result: { summary: string; payments: { amount: string; mark: string }[] } | null; error: string | null };
assert.equal(message.state, "delivered", message.error ?? "");
assert.equal(message.result!.summary, "Looked Acme up in the partner API and noted it.");
assert.deepEqual(message.result!.payments.map((p) => [p.mark, p.amount]), [["earned", "850000"]]);
assert.deepEqual(partnerCalls, [`Bearer ${PARTNER_KEY}`], "the key left the enclave only in the header, to the skill's own host");
const transcript = readFileSync(join(dataDir, "transcripts", `${sent.taskId}.jsonl`), "utf8");
assert.ok(!transcript.includes(PARTNER_KEY), "the echoed key was scrubbed before the agent or the transcript saw it");
assert.ok(transcript.includes("[secret:PARTNER_API_KEY]"));
step("a message ran: the agent noted Acme, called the partner API with the key filled in on the way out (scrubbed from the echo), paid 0.85 USDG for a dataset, and delivered");

const nudge = "Anything new from Acme today?";
const warned = (await call(`/v1/seats/${seatId}/messages`, { text: nudge, ...(await signed(messageHash(nudge))) })) as { warnings: string[] };
assert.equal(warned.warnings.length, 1);
assert.match(warned.warnings[0]!, /85% of its spending allowance/);
await app.worker.tick();
const statement = (await read(`/v1/seats/${seatId}/usage`)) as { months: { spend: { charge: string; cap: string } }[]; unbilled: { charge: string } };
assert.equal(statement.months[0]!.spend.charge, statement.unbilled.charge);
step(`usage: ${Number(statement.months[0]!.spend.charge) / 1e6} of ${Number(statement.months[0]!.spend.cap) / 1e6} USDG of spending this month; the client was told at 80%`);

const firstEnd = app.store.seats.live(seatId)!.ends_at;
await travel(firstEnd - nowS() - 6 * 86_400);
await app.holdings.tick();
await app.till.push();
const instalments = (await app.till.forTask(app.desk.seatOf(seatId)!.id))[0]!;
assert.ok(BigInt(instalments.released) > 0n, "the month's fee moves to revenue as it is used");
const renewal = (await call("/v1/quotes", { product: "seat", client: holder.address, brief: "Answer our partner inbox and keep notes on every thread.", agentId: seatId })) as Quoted & { terms: { bill: unknown } };
assert.deepEqual(renewal.terms.bill, { fee: "3000000", usage: { due: "850000" }, total: "3850000" }, "the public terms carry the totals only");
const renewed = await pay(holder, renewal, await sign(holder, renewal));
const renewedTask = ((await renewed.json()) as { task: { id: string } }).task.id;
assert.equal(renewed.status, 202);
await until(() => app.store.tasks.get(renewedTask)!.state === "working", "the renewal's engagement");
const billed = (await read(`/v1/seats/${seatId}/usage`)) as { bills: { taskId: string; usage: { spend: { label: string; amount: string }[] } | null }[] };
assert.deepEqual(billed.bills.find((b) => b.taskId === renewedTask)!.usage!.spend.map((x) => [x.label, x.amount]), [["earned", "850000"]], "the holder's statement itemises the usage");
const next = await reader.engagement(BigInt(app.store.tasks.get(renewedTask)!.engagement_id!));
assert.equal(Number(next.start), firstEnd, "the renewal starts where the first month ends");
step(`renewal quoted in the last week: 3 USDG for the month plus 0.85 USDG of usage, the total in the signed terms and itemised in the holder's statement; paid over x402; its engagement starts at ${new Date(firstEnd * 1000).toISOString().slice(0, 10)}, so the months join`);

const secondEnd = app.store.seats.live(seatId)!.ends_at;
await travel(secondEnd - nowS() + 3_600);
await app.holdings.tick();
assert.equal(app.store.seats.live(seatId)!.state, "grace");
const late = await fetch(`${API}/v1/seats/${seatId}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Still there?", ...(await signed(messageHash("Still there?"))) }) });
assert.equal(late.status, 410);
assert.equal(((await read(`/v1/seats/${seatId}`)) as { state: string }).state, "grace", "the client can still read its data");
step("the second month ran out: the seat is in grace, messages wait, and the client still reads its data");

await travel(config.seats.grace + 60);
await app.holdings.tick();
await app.holdings.tick();
const released = app.store.seats.forAgent(seatId).at(-1)!;
assert.equal(released.state, "released", released.wipe_error ?? "");
for (const gone of [join(dataDir, "notes", `seat-${seatId}`), join(dataDir, "seats", seatId), join(dataDir, "secrets", seatId), join(dataDir, "transcripts", `${sent.taskId}.jsonl`)]) assert.ok(!existsSync(gone), `${gone} is wiped`);
const left = (sql: string, ...args: string[]) => (app.store.db.prepare(sql).get(...args) as { n: number }).n;
assert.equal(left("select count(*) as n from seat_catalog where agent_id = ?", seatId), 0);
assert.equal(left("select count(*) as n from seat_memory where seat like ?", `${seatId}:%`), 0);
assert.equal(left("select count(*) as n from tasks where parent in (select task_id from seat_periods where holding_id = ?) and (brief is not null or report is not null or deliverable is not null)", released.id), 0);
assert.equal(app.vault.list(seatId).length, 0);
assert.equal(await reader.isEngaged(seatAgent.id, holder.address, BigInt(nowS())), false);
assert.equal(app.store.agents.get(seatId)!.status, "idle");
await until(async () => {
  await app.holdings.tick();
  await app.till.push();
  return (await usdgOf(app.till.address)) === 0n;
}, "both months' fees to reach revenue");
assert.equal(await usdgOf(revenue), 11_900_000n + 3_000_000n + 3_850_000n);
step("grace ended: notes, memory, uploaded and picked skills, the secret and message contents wiped and checked on disk and in sqlite; both months' fees reached revenue");

const newcomer = privateKeyToAccount(generatePrivateKey());
const offered = (await call("/v1/quotes", { product: "seat", client: newcomer.address, brief: "Watch our support inbox and summarise it every morning." })) as { terms: { agentId: string } };
assert.equal(offered.terms.agentId, seatId);
const clean = ((await call(`/v1/seats/${seatId}/skills`)) as { skills: { source: string }[] }).skills.filter((s) => s.source !== "built-in");
assert.deepEqual(clean, []);
step(`seat ${seatId} is offered to the next client with nothing of the last one's`);

Date.now = real;
const ledger = app.books(agent.id).entries().filter((e) => e.type === "authorized").map((e) => (e.type === "authorized" ? `${e.kind}:${e.amount}` : ""));
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "rehearse-fork.json"), JSON.stringify({ at: new Date().toISOString(), registry, agentId: agent.id.toString(), seatAgentId: seatAgent.id.toString(), engagement: accepted.task.engagementId, job: accepted.fund.jobId, renewal: app.store.tasks.get(renewedTask)!.engagement_id, ledger, accounts }, null, 2));
step(`ledger: ${ledger.join(", ")}`);
console.log("PASS");
server.close();
await app.worker.stop();
process.exit(0);
