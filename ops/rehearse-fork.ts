// End-to-end rehearsal on an anvil fork of Robinhood Chain mainnet, against the live ERC-8004 Identity Registry, the
// live Shipped job registry and live USDG. Nothing is sent to a real network: every sender is a fresh key or impersonated.
//
//   node --disable-warning=ExperimentalWarning ops/rehearse-fork.ts [--only <name>,<name>] [--list] [--out <file>]
//
// This runs the scenarios on one fork. `npm run rehearse:fork` runs them in groups, each on a fresh fork
// (ops/rehearse-groups.ts), since a public endpoint stops serving a fork's block about ten minutes after it is forked.
//
// FORK_RPC_URL names the Robinhood Chain mainnet endpoints to fork, comma-separated and never printed; the SDK's public
// ones when it is not set. ANVIL_BIN names the anvil to start; CI pins 1.5.1, the version tested on a Robinhood Chain
// fork, and the script prints which anvil it starts. When every endpoint refuses or does not answer while the fork
// starts, it tries them again with growing waits for up to FORK_RETRY_SECONDS, then stops with one line that says so.
//
// One desk, opened as src/bin/desk.ts opens it with its public record, plays every scenario; a script stands in for the
// model and the brief review applies the rules only. Each scenario uses wallets of its own, checks money and state end
// to end (balances before and after, Shipped's registry, the Engagement Registry, the till, the agent's ledger and the
// public record) and prints one line. A failing scenario does not stop the others; the exit code is 1 when any failed.
// Scenarios run in the order listed: the crash, the rotation on Base and the invite-only desk run a second desk process
// on the chain's own clock, so they come before any scenario moves the clock; the seats' months come after the jobs, and
// the rotation on the working desk comes last, since it changes the pool agent's wallet.
import { spawn, type ChildProcess } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { serve } from "@hono/node-server";
import { createPublicClient, createTestClient, createWalletClient, defineChain, erc20Abi, formatUnits, getAddress, http, keccak256, parseAbi, parseAbiItem, parseEther, parseSignature, parseUnits, stringToBytes, type Address, type Hash, type Hex, type PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { checkJob, COUNCIL, COUNCIL_MIN_FEE, createClient, DEEDS, hashJson, silenceSplit } from "@shippedcalls/sdk";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { toClientEvmSigner } from "@x402/evm";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { signOperator, signRead, signSeatRead } from "../src/access.ts";
import { engagementRegistryBytecode } from "../src/abi/engagement-registry.bytecode.ts";
import { engagementRegistryAbi } from "../src/abi/engagement-registry.ts";
import { openDesk } from "../src/bin/desk.ts";
import { submitHash } from "../src/catalog.ts";
import { IDENTITY_REGISTRY, USDG } from "../src/chain.ts";
import { USDC_BASE } from "../src/chains.ts";
import { brokenAt, type PublicEntry } from "../src/checkpoints.ts";
import { createClient as libraryClient } from "../src/client.ts";
import { formatTime } from "../src/client/checks.ts";
import { accountsOf, periodOf } from "../src/accounts.ts";
import { loadConfig } from "../src/config.ts";
import { createClient as createDeskClient } from "../src/client.ts";
import { checkDelivery, DELIVERY_V2 } from "../src/delivery.ts";
import { checkReport, SEALED_SUMMARY } from "../src/envelope.ts";
import { readEntries } from "../src/ledger.ts";
import type { Logger } from "../src/log.ts";
import { scriptedDriver, type Driver, type Step } from "../src/model.ts";
import { guard } from "../src/net.ts";
import { bindingOf, engagementTypedData, readRegistry } from "../src/registry.ts";
import { messageHash, seatMessage } from "../src/seats.ts";
import { inviteMessage } from "../src/signing.ts";
import { tokenAbi } from "../src/settlement.ts";
import { checkSkill, toBundle, type Entry } from "../src/skills/check.ts";
import { catalogMessage } from "../src/skills/signed.ts";
import { token3009Abi, token3009Runtime } from "../test/fixtures/token3009.ts";
import { bytesText, leaks, routePaths } from "./marker-scan.ts";
import { anvilBin, exitWithParent, forkEndpoints, forkFailed, forkPatience, forkStale, forkTrouble, portFree, startFork, usdgFromWhale } from "./anvil.ts";
import { CANNED_PAYMENT, rulesOnly } from "./scripted.ts";
import { verifyNumbers } from "../src/verify.ts";
import { conceded, SENT } from "../src/worker.ts";
import { REORG_SECONDS } from "../src/payments.ts";

// The desk's agents pay on the home chain only (its config says so too); the rotation on Base starts a desk of its own
// that pays there. The script's own reads of the chains follow the same setting.
process.env.SA_PAY_CHAINS = "";
const PORT = Number(process.env.FORK_PORT ?? 8611);
const API_PORT = PORT + 1;
/** The settings the release runs with for hires in parts, less the part's least price, which a scenario names. */
const RELEASE = {
  SA_MODEL: "claude-sonnet-5-5",
  SA_EFFORT: "high",
  SA_MAX_ITERATIONS: "12",
  SA_MAX_TOKENS_PER_TURN: "8192",
  SA_SUBAGENT_OUTPUT_TOKENS: "8192",
  SA_TASK_MAX_INPUT_TOKENS: "300000",
  SA_TASK_MAX_OUTPUT_TOKENS: "20000",
  SA_TASK_MODEL_CAP: "4",
  SA_TASK_MODEL_SHARE_BPS: "5000",
  SA_HIRE_MODEL_CAP: "125",
  SA_SUBAGENTS: "25",
  SA_SUBAGENT_PARTS: "100",
  SA_PRICE_JOB_MIN: "2",
  SA_PRICE_JOB_MAX: "1000",
  SA_HIRE_MIN: "20",
  SA_HIRE_BOND_CAP: "10",
  SA_REPORT_READING: "0",
  SA_REPORT_EDIT: "0",
  SA_RUN_REPORT: "0",
};
const LOCAL = `http://127.0.0.1:${PORT}`;
const API = `http://127.0.0.1:${API_PORT}`;
const ROOT = join(import.meta.dirname, "..");
const OUT = join(import.meta.dirname, "out");
const FAIL = "Stop before delivering: this task is rehearsed as a failure.";
const DATASET = "Buy the partner dataset for this week.";
const ACME = "Look Acme up in the partner API and keep a note for next time.";
const SETTLED = 4;
const RULING = { accepted: 1, rejected: 2, invalid: 4, conceded: 5, default: 6 } as const;
const deedsAbi = parseAbi([
  "struct Terms { string title; string milestone; address project; uint8 projectKind; address asset; uint64 deadline; address verifier; address backupVerifier; address appealPanel; address check; bytes checkData; address refundTo; uint16 defaultRemainderBps; uint16 refundCapBps; bool allowPartial; uint32 verifierGrace; uint32 backupGrace; uint32 appealWindow; uint32 panelWindow; uint128 appealBond; uint128 verifierFee; address[] refundExcluded; }",
  "struct Deed { address creator; uint8 status; uint8 ruling; uint16 remainderBps; uint16 feeBps; bool overturned; uint64 createdAt; uint64 ruledAt; uint64 appealedAt; uint64 settledAt; uint64 checkMetAt; uint64 windowEnd; address ruledBy; address appellant; uint256 balance; Terms terms; }",
  "function getDeed(uint256 deedId) view returns (Deed)",
  "function owed(address account, address asset) view returns (uint256)",
  "function rule(uint256 deedId, uint16 remainderBps, string reason)",
  "function ruleInvalid(uint256 deedId, string reason)",
  "function settleDefault(uint256 deedId)",
  "function fund(uint256 deedId, uint256 amount)",
  "function treasury() view returns (address)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

const only = (() => {
  const at = process.argv.indexOf("--only");
  return at >= 0 ? new Set((process.argv[at + 1] ?? "").split(",").filter(Boolean)) : null;
})();
/** Where the results go: ops/out/rehearse-fork.json unless `--out` names a file, as the group runner does for each group. */
const outFile = (() => {
  const at = process.argv.indexOf("--out");
  return at >= 0 ? process.argv[at + 1]! : join(OUT, "rehearse-fork.json");
})();

// The scenarios run against the desk and the fork set up below.
const scenarios: { name: string; run: () => Promise<string> }[] = [
  {
    // A second desk process, killed between its agent's signed payment and the receipt, then started on the same data.
    name: "crash-mid-payment",
    async run() {
      const crashDir = mkdtempSync(join(tmpdir(), "shipped-agents-crash-"));
      const crashShop = fresh().address;
      const crashRevenue = fresh().address;
      const port = PORT + 2;
      const base = `http://127.0.0.1:${port}`;
      const env = { SA_DATA_DIR: crashDir, SA_PORT: String(port), SA_PUBLIC_URL: base, SA_REVENUE_WALLET: crashRevenue, SA_IDLE_SEATS: "0", SA_PAY_CHAINS: "", SA_WEB_DIR: join(crashDir, "no-web"), SCRIPTED_SHOP: crashShop };
      const logs = { text: "" };
      const start = () => deskProcess(env, logs);
      let second = start();
      try {
        await deskReady(base, logs);
        const client = fresh();
        await fund(client.address, "0", "5");
        const quote = (await call("/v1/quotes", run(client.address), {}, base)) as Quoted;
        const wallet = await agentWallet(quote.terms.agentId);
        const ledgerFile = join(crashDir, "ledgers", `${quote.terms.agentId}.jsonl`);
        const signature = await sign(client, quote);

        // From here blocks are mined one at a time, and the agent's payment is caught waiting in the pool.
        await test.setAutomine(false);
        let caught: Hash | null = null;
        const watch = (async () => {
          for (let i = 0; i < 900 && !caught; i++) {
            const pool = (await pub.request({ method: "txpool_content" } as never)) as { pending: Record<string, Record<string, { hash: Hash }>> };
            const pending = Object.entries(pool.pending).find(([from]) => getAddress(from) === wallet);
            if (pending) {
              caught = Object.values(pending[1])[0]!.hash;
              second.child.kill("SIGKILL");
              return;
            }
            // Mining an empty poll can include the payment that arrived between the poll and the mine.
            // Only advance the transactions the agent is waiting on before it can pay.
            if (Object.keys(pool.pending).length) await test.mine({ blocks: 1 });
            await sleep(100);
          }
        })();
        const paid = await payQuote(client, quote, signature, [], base);
        assert.equal(paid.status, 202, await paid.clone().text());
        const taskId = ((await paid.json()) as { task: { id: string } }).task.id;
        await watch;
        assert.ok(caught, "the agent's payment was seen waiting for its block");
        const tx: Hash = caught;
        await second.exited;
        const atKill = readEntries(ledgerFile).entries;
        const authorized = atKill.filter((e) => e.type === "authorized" && e.kind === "payment" && e.scope === `task:${taskId}`);
        assert.equal(authorized.length, 1);
        const ref = authorized[0]!.seq;
        assert.deepEqual(atKill.filter((e) => "ref" in e && e.ref === ref).map((e) => [e.type, "tx" in e ? e.tx : null]), [["sent", tx]], "killed once the payment was signed and sent, before its receipt");
        assert.equal(await usdgOf(crashShop), 0n);

        await test.mine({ blocks: 1 });
        await test.setAutomine(true);
        assert.equal((await pub.getTransactionReceipt({ hash: tx })).status, "success");
        assert.equal(await usdgOf(crashShop), parseUnits(CANNED_PAYMENT, 6), "the payment landed while the desk was down");

        second = start();
        await until(async () => ((await (await fetch(`${base}/v1/tasks/${taskId}`).catch(() => null))?.json().catch(() => null)) as { state?: string } | null)?.state === "delivered", () => `the run to be delivered after the restart:\n${logs.text.slice(-2000)}`, 120_000);
        assert.equal(await usdgOf(crashShop), parseUnits(CANNED_PAYMENT, 6), "the payment was not made again");
        const after = readEntries(ledgerFile).entries;
        assert.equal(after.filter((e) => e.type === "authorized" && e.kind === "payment" && e.scope === `task:${taskId}`).length, 1, "one payment in the ledger");
        assert.deepEqual(after.filter((e) => "ref" in e && e.ref === ref).map((e) => [e.type, "tx" in e ? e.tx : null]), [["sent", tx], ["settled", tx]]);
        const report = JSON.parse(await (await fetch(`${base}/v1/tasks/${taskId}/report`)).text()) as { deliverable: { payments: { amount: string; status: string; tx: string }[] } };
        assert.deepEqual(report.deliverable.payments.map((p) => [p.amount, p.status, p.tx]), [[parseUnits(CANNED_PAYMENT, 6).toString(), "settled", tx]], "the report lists it once, settled");
        await until(async () => (await usdgOf(crashRevenue)) === 2_000_000n, "the run's payment to reach revenue", 120_000);
        assert.ok(await reader.isEngaged(BigInt(quote.terms.agentId), client.address, BigInt(nowS())));
        await publicHolds(quote.terms.agentId, [tx], base);
        return `killed a desk between agent ${quote.terms.agentId}'s signed ${CANNED_PAYMENT} USDG payment (${short(tx)}) and its receipt; restarted, it settled that payment from the chain once, delivered the run and released its ${usdg(2_000_000n)} from the till to revenue`;
      } finally {
        await test.setAutomine(true).catch(() => {});
        second.child.kill("SIGTERM");
        await second.exited;
        rmSync(crashDir, { recursive: true, force: true });
      }
    },
  },
  {
    // A second desk whose agents pay on Base as well. "Base" here is a local chain with Base's chain id and a stand-in
    // for USDC at USDC's address under USDC's own signing domain: the rotation reads balances and sends transfers there,
    // which any chain answers the same way. The desk runs on the chain's own clock, so this comes before any scenario
    // moves it.
    name: "rotation-on-base",
    async run() {
      const basePort = PORT + 3;
      const deskPort = PORT + 4;
      await portFree(basePort, "fork");
      const node = spawn(anvilFound.path, ["--port", String(basePort), "--chain-id", "8453", "--silent"], { stdio: "ignore" });
      children.add(node);
      const baseUrl = `http://127.0.0.1:${basePort}`;
      const baseChain = defineChain({ id: 8453, name: "Base stand-in", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [baseUrl] } } });
      const onBase = createPublicClient({ chain: baseChain, transport: http(baseUrl), pollingInterval: 100 });
      const minter = fresh();
      const asMinter = createWalletClient({ account: minter, chain: baseChain, transport: http(baseUrl) });
      const usdcOf = (address: Address) => onBase.readContract({ address: USDC_BASE, abi: erc20Abi, functionName: "balanceOf", args: [address] });
      const dir = mkdtempSync(join(tmpdir(), "shipped-agents-base-"));
      const desk2 = `http://127.0.0.1:${deskPort}`;
      const logs = { text: "" };
      let second: ReturnType<typeof deskProcess> | null = null;
      try {
        await until(async () => (await onBase.getChainId().catch(() => 0)) === 8453, "the Base stand-in to start", 30_000);
        const baseTest = createTestClient({ chain: baseChain, mode: "anvil", transport: http(baseUrl) });
        await baseTest.setBalance({ address: minter.address, value: parseEther("1") });
        await baseTest.setCode({ address: USDC_BASE, bytecode: token3009Runtime });
        await onBase.waitForTransactionReceipt({ hash: await asMinter.writeContract({ address: USDC_BASE, abi: token3009Abi, functionName: "init", args: ["USD Coin", "2", "USDC", 6] }) });
        // What the desk asks for on Base, sent as an operator would: USDC for its agents' floats there, never ETH.
        const onBaseTreasury = async (need: Need) => {
          assert.deepEqual([need.chainId, need.token], [8453, "USDC"], "Base asks for USDC only: agents pay there by signed authorizations");
          await onBase.waitForTransactionReceipt({ hash: await asMinter.writeContract({ address: USDC_BASE, abi: token3009Abi, functionName: "mint", args: [need.address, parseUnits(need.amount!, 6)] }) });
        };
        second = deskProcess({ SA_DATA_DIR: dir, SA_PORT: String(deskPort), SA_PUBLIC_URL: desk2, SA_REVENUE_WALLET: fresh().address, SA_IDLE_SEATS: "0", SA_PAY_CHAINS: "8453", SA_RPC_URL_8453: baseUrl, SA_WEB_DIR: join(dir, "no-web"), SCRIPTED_SHOP: fresh().address }, logs);
        await deskReady(desk2, logs, onBaseTreasury);
        const listed = ((await opsGet(desk2, "/v1/ops/agents")) as { agents: { agentId: string; kind: string; wallet: Address }[] }).agents.find((a) => a.kind === "pool")!;
        const id = listed.agentId;
        const old = getAddress(listed.wallet);
        const provider = await reader.providerOf(BigInt(id));
        const held = { usdg: await usdgOf(old), usdc: await usdcOf(old), eth: await pub.getBalance({ address: old }) };
        assert.ok(held.usdg > 0n && held.usdc > 0n, "the agent holds a float on both chains");
        assert.equal(await onBase.getBalance({ address: old }), 0n, "and no ETH on Base");

        const rotate = () => opsPost(desk2, `/v1/ops/agents/${id}/rotate`, { reason: "Rehearsed rotation across two chains." });
        const stuck = await rotate();
        const refusal = (await stuck.json()) as { error: string; detail: string };
        assert.deepEqual([stuck.status, refusal.error], [409, "needs_gas"]);
        const asked = new RegExp(`^Agent ${id}'s balances on another chain cannot be moved yet, so nothing was rotated\\. On Base, ${old} holds ${formatUnits(held.usdc, 6).replace(".", "\\.")} USDC and 0 ETH, too little to send it: send at least ([0-9.]+) ETH on Base to ${old}, then rotate again`).exec(refusal.detail);
        assert.ok(asked, refusal.detail);
        assert.deepEqual([await usdgOf(old), await usdcOf(old), await agentWallet(id)], [held.usdg, held.usdc, old], "nothing moved");
        const between = (await call("/v1/quotes", run(fresh().address), {}, desk2)) as Quoted;
        assert.equal(between.terms.agentId, id, "a rotation refused before anything moved leaves the agent taking work");

        // The operator sends exactly what the refusal asked for on Base, and rotates again.
        const sent = parseEther(asked[1]!);
        await onBase.waitForTransactionReceipt({ hash: await asMinter.sendTransaction({ to: old, value: sent }) });
        const [homeFrom, baseFrom] = [await pub.getBlockNumber(), await onBase.getBlockNumber()];
        const done = await rotate();
        assert.equal(done.status, 200, await done.clone().text());
        const rotation = (await done.json()) as { from: Address; to: Address; steps: string[] };
        const next = getAddress(rotation.to);
        assert.equal(getAddress(rotation.from), old);
        const step = (pattern: RegExp) => BigInt(rotation.steps.map((s) => pattern.exec(s)?.[1]).find(Boolean) ?? -1);
        const moves = { usdg: step(new RegExp(`^moved (\\d+) of ${USDG}$`)), gas: step(/^moved (\d+) wei of gas$/), usdc: step(new RegExp(`^moved (\\d+) of ${USDC_BASE} on Base$`)), baseGas: step(/^moved (\d+) wei of gas on Base$/) };
        assert.deepEqual([moves.usdg, moves.usdc], [held.usdg, held.usdc], "every unit of both floats moved");
        assert.deepEqual([await usdgOf(next), await usdcOf(next), await onBase.getBalance({ address: next })], [held.usdg, held.usdc, moves.baseGas], "and arrived");
        const [homeFees, baseFees, nextFees] = [await feesOf(pub, old, homeFrom), await feesOf(onBase, old, baseFrom), await feesOf(pub, next, homeFrom)];
        assert.equal(await pub.getBalance({ address: next }), moves.gas - nextFees, "the new wallet holds the gas moved, less what it spent naming itself");
        const left = { usdg: await usdgOf(old), usdc: await usdcOf(old), eth: await pub.getBalance({ address: old }), baseEth: await onBase.getBalance({ address: old }) };
        assert.deepEqual(left, { usdg: 0n, usdc: 0n, eth: held.eth - moves.gas - homeFees, baseEth: sent - moves.baseGas - baseFees }, "the retired key keeps no token, and only the ETH its last transfer set aside for gas and did not use");
        assert.deepEqual([await agentWallet(id), await reader.providerOf(BigInt(id)), (await reader.runtimeOf(BigInt(id)))?.binding], [next, provider, bindingOf(4663, IDENTITY_REGISTRY, BigInt(id), next)], "the identity, the provider and fresh evidence follow the new wallet");
        const after = ((await opsGet(desk2, "/v1/ops/agents")) as { agents: { agentId: string; wallet: Address }[] }).agents.find((a) => a.agentId === id)!;
        assert.equal(getAddress(after.wallet), next);
        const quoted = (await call("/v1/quotes", run(fresh().address), {}, desk2)) as Quoted & { terms: { agentWallet: Address } };
        assert.deepEqual([quoted.terms.agentId, getAddress(quoted.terms.agentWallet)], [id, next], "the next quote names the new wallet");
        return `agent ${id} on a second desk that also pays on Base held ${usdg(held.usdg)} here and ${formatUnits(held.usdc, 6)} USDC on Base; the rotation first stopped with nothing moved and asked for ${asked[1]} ETH on Base, then, once that was sent, moved every unit of both floats and its gas to the new wallet, which the identity, the provider record and fresh evidence now name; the retired key holds no token on either chain`;
      } finally {
        if (second) {
          second.child.kill("SIGTERM");
          await second.exited;
        }
        node.kill("SIGTERM");
        children.delete(node);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    // A second desk started invite only, as a first release is. A wallet not on its list gets no quote; a code an
    // operator made lets one in; a wallet not on the list cannot pay for an invited client's run; and a run already
    // paid when its client is taken off the list runs to its end.
    name: "invite-only",
    async run() {
      const dir = mkdtempSync(join(tmpdir(), "shipped-agents-invite-"));
      const port = PORT + 5;
      const base = `http://127.0.0.1:${port}`;
      const revenueTo = fresh().address;
      const logs = { text: "" };
      const second = deskProcess({ SA_DATA_DIR: dir, SA_PORT: String(port), SA_PUBLIC_URL: base, SA_REVENUE_WALLET: revenueTo, SA_IDLE_SEATS: "0", SA_PAY_CHAINS: "", SA_WEB_DIR: join(dir, "no-web"), SA_INVITE_ONLY: "1" }, logs);
      try {
        await deskReady(base, logs);
        const published = (await call("/v1/config", undefined, {}, base)) as { inviteOnly: boolean; requestAccessUrl: string };
        assert.deepEqual([published.inviteOnly, published.requestAccessUrl], [true, "https://shippedagents.com/access"]);
        const client = fresh();
        const stranger = fresh();
        await fund(client.address, "0", "5");
        await fund(stranger.address, "0", "5");
        const refused = await raw("/v1/quotes", run(client.address), {}, base);
        assert.equal(refused.status, 403);
        assert.deepEqual(await refused.json(), { error: "not_invited", detail: "Shipped Agents is in private beta. Request access at https://shippedagents.com/access. Nothing was recorded or charged." });

        const made = await opsPost(base, "/v1/ops/invites/codes", { uses: 1, note: "rehearsal" });
        assert.equal(made.status, 201, await made.clone().text());
        const { code } = (await made.json()) as { code: string };
        const at = nowS();
        const redeemed = await raw("/v1/invites/redeem", { code, wallet: client.address, at, signature: await client.signMessage({ message: inviteMessage(code, base, at) }) }, {}, base);
        assert.equal(redeemed.status, 200, await redeemed.clone().text());
        assert.ok(!logs.text.includes(code) && !logs.text.includes(code.replaceAll("-", "")), "the desk's log never holds the code");

        const quote = (await call("/v1/quotes", run(client.address), {}, base)) as Quoted;
        const signature = await sign(client, quote);
        const strangerPaid = await payQuote(stranger, quote, signature, [], base);
        assert.equal(strangerPaid.status, 403, await strangerPaid.clone().text());
        assert.equal(await usdgOf(stranger.address), 5_000_000n, "a payer not on the list is charged nothing");
        const paid = await payQuote(client, quote, signature, [], base);
        assert.equal(paid.status, 202, await paid.clone().text());
        const taskId = ((await paid.json()) as { task: { id: string } }).task.id;

        // Taken off the list with its run paid: no new work, and the paid run goes on to delivery and the release.
        const path = `/v1/ops/invites/${client.address}`;
        assert.equal((await fetch(`${base}${path}`, { method: "DELETE", headers: await signOperator(operator, { desk: base, method: "DELETE", path }) })).status, 200);
        assert.equal((await raw("/v1/quotes", run(client.address), {}, base)).status, 403, "no new quote off the list");
        await until(async () => ((await (await fetch(`${base}/v1/tasks/${taskId}`)).json()) as { state?: string }).state === "delivered", () => `the paid run to be delivered:\n${logs.text.slice(-2000)}`);
        await until(async () => (await usdgOf(revenueTo)) === 2_000_000n, "the run's payment to reach revenue", 120_000);
        const status = await opsGet(base, "/v1/ops/status");
        assert.deepEqual([status.inviteOnly, status.invited], [true, 0]);
        return `a desk started invite only refused an uninvited wallet's quote with the private-beta sentence; a one-use code let it in, a wallet not on the list paying its run was refused with nothing charged, and the run it paid itself, once taken off the list, was delivered and its ${usdg(2_000_000n)} released to revenue`;
      } finally {
        second.child.kill("SIGTERM");
        await second.exited;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    name: "run-paid",
    async run() {
      const client = fresh();
      await fund(client.address, "0", "5");
      const quote = (await call("/v1/quotes", run(client.address))) as Quoted;
      const signature = await sign(client, quote);
      const paid = await payQuote(client, quote, signature);
      const taskId = ((await paid.json()) as { task: { id: string } }).task.id;
      assert.equal(paid.status, 202);
      assert.deepEqual(app.till.forTask(taskId).map((p) => [p.state, p.amount, getAddress(p.payer!)]), [["held", "2000000", client.address]], "the payment waits in the till");
      const seen: Request[] = [];
      const retried = await payQuote(client, quote, signature, seen);
      assert.equal(retried.status, 200);
      assert.equal(((await retried.json()) as { task: { id: string } }).task.id, taskId);
      assert.equal(seen.length, 1, "a retried pay was answered before any payment was asked for");
      assert.equal(await usdgOf(client.address), 3_000_000n);
      await drive(taskId, "delivered", "the run");
      const report = JSON.parse(app.store.tasks.get(taskId)!.report!) as { deliverable: { heading: string; payments: unknown[] } };
      assert.ok(report.deliverable.heading.startsWith(`Commissioned by ${client.address}`));
      assert.deepEqual(report.deliverable.payments, [], "the 50 USDG payment was refused by the cap before it was authorized");
      assert.equal((await fetch(`${API}/v1/tasks/${taskId}/report`)).status, 200, "a public run's report is anyone's to read");
      await until(async () => {
        await app.till.push();
        return (await movesOf(taskId)).payment.state === "released";
      }, "the release to revenue");
      const { moves } = await movesOf(taskId);
      assert.deepEqual(moves.map((m) => [m.kind, getAddress(m.to_address), m.value, m.state]), [["release", revenue, "2000000", "done"]]);
      assert.ok(await reader.isEngaged(agent.id, client.address, BigInt(nowS())));
      assert.equal(await usdgOf(client.address), 3_000_000n);
      return `paid ${usdg(2_000_000n)} over x402 into the till, a retry charged nothing, the engagement opened after settlement, the public report was delivered and the payment released to revenue (${short(moves[0]!.tx!)})`;
    },
  },
  {
    name: "run-refunded",
    async run() {
      const client = fresh();
      await fund(client.address, "0", "5");
      const quote = (await call("/v1/quotes", run(client.address, `Sign up from the public docs. ${FAIL}`))) as Quoted;
      const paid = await payQuote(client, quote, await sign(client, quote));
      const taskId = ((await paid.json()) as { task: { id: string } }).task.id;
      assert.equal(paid.status, 202);
      assert.equal(await usdgOf(client.address), 3_000_000n);
      await drive(taskId, "failed", "the failing run");
      await until(async () => {
        await app.till.push();
        return (await usdgOf(client.address)) === 5_000_000n;
      }, "the refund");
      const view = (await call(`/v1/tasks/${taskId}`)) as { error: string; payment: { state: string; movedTx: string } };
      assert.equal(view.payment.state, "refunded");
      assert.match(view.error, /goes back to/);
      const { moves } = await movesOf(taskId);
      assert.deepEqual(moves.map((m) => [m.kind, getAddress(m.to_address), m.value, m.state]), [["refund", client.address, "2000000", "done"]]);
      return `a run that ended without a delivery failed, and its ${usdg(2_000_000n)} went back from the till to the wallet that paid (${short(view.payment.movedTx)}); nothing reached revenue`;
    },
  },
  {
    name: "job-accepted",
    async run() {
      const [client, reviewer] = [fresh(), fresh()];
      await fund(client.address, "1", "30");
      await fund(reviewer.address, "1", "0");
      await treasury();
      const float = await usdgOf(agentAddress);
      const revenueBefore = await usdgOf(revenue);
      const before = await moneyOf({ client: client.address, agent: agentAddress, reviewer: reviewer.address, treasury: shippedTreasury, revenue });
      const { quote, accepted, taskId, jobId } = await openJob(client, reviewer.address, { fundIt: false });
      assert.equal(quote.terms.visibility, "parties");
      const again = (await call(`/v1/quotes/${quote.quoteId}/accept`, { signature: await sign(client, quote) })) as Accepted;
      assert.equal(again.task.id, taskId, "accepting again returns the same task");
      assert.ok(await reader.isEngaged(agent.id, client.address, BigInt(nowS() + 60)));
      const opened = await deed(jobId);
      assert.deepEqual([opened.balance, opened.terms.defaultRemainderBps], [0n, 909], "the job opens with nothing locked, and silence returns the bond");
      assert.equal(await usdgOf(agentAddress), float, "no bond leaves the float before the client funds");
      await fundByHand(client, accepted);
      assert.equal((await deed(jobId)).balance, 10_000_000n, "the client funded the price alone");
      assert.equal(state(taskId), "awaiting_funds");
      await app.worker.tick();
      assert.equal((await deed(jobId)).balance, 11_000_000n, "within one pass the agent posted its bond");
      assert.notEqual(state(taskId), "awaiting_funds", "and the work started");
      await drive(taskId, "delivered", "the job's delivery");
      const report = JSON.parse(app.store.tasks.get(taskId)!.report!) as { deliverable: { payments: { mark: string; amount: string; status: string }[] } };
      assert.deepEqual(report.deliverable.payments.map((p) => [p.mark, p.amount, p.status]), [["earned", "1000000", "settled"]]);
      const posted = await pub.getLogs({ address: DEEDS, event: parseAbiItem("event EvidencePosted(uint256 indexed deedId, address indexed by, string uri, bytes32 contentHash)"), args: { deedId: BigInt(jobId) }, fromBlock: (await pub.getBlockNumber()) - 50n, toBlock: "latest" });
      assert.equal(posted.length, 1);
      // Step one is the job's evidence: the reviewer reads it on a signature and rules on it.
      assert.equal(posted[0]!.args.uri, `${API}/v1/tasks/${taskId}/deliveries/1`);
      assert.equal((await fetch(posted[0]!.args.uri!)).status, 401, "step one needs a party's signature");
      const stepOne = await (await fetch(posted[0]!.args.uri!, { headers: await signRead(reviewer, taskId, API) })).text();
      assert.equal(keccak256(stringToBytes(stepOne)), posted[0]!.args.contentHash, "the hash on chain is the served step one's");
      assert.ok(!stepOne.includes("The rehearsal ran."), "step one carries no body");
      assert.deepEqual((JSON.parse(stepOne) as { counts: Record<string, number> }).counts, { requests: 0, payments: 1, stuck: 1, endpoints: 0, origins: 0 }, "the desk counted the report");
      assert.match((await (await fetch(`${API}/v1/tasks/${taskId}/envelope`)).json() as { summary: string }).summary, /stays sealed until the reviewer accepts/, "the envelope keeps the agent's summary back while the report is sealed");
      const envelope = await (await fetch(`${API}/v1/tasks/${taskId}/envelope`)).text();
      const sealed = await fetch(`${API}/v1/tasks/${taskId}/report`, { headers: await signRead(reviewer, taskId, API) });
      assert.deepEqual([sealed.status, ((await sealed.json()) as { error: string }).error], [403, "sealed"], "the report is sealed to the reviewer until the acceptance is on chain");

      await shipped(reviewer).jobs.accept(jobId, "Rehearsal accepted.");
      await drive(taskId, "paid", "the collection and the sweep");
      // The report is released once the acceptance is 20 blocks deep, about two seconds of Robinhood Chain's blocks: a
      // fork mines a block only for a transaction, so the rehearsal mines them, on the same clock.
      assert.equal(app.store.tasks.get(taskId)!.released_at, null, "not released while the acceptance is near the head");
      await test.mine({ blocks: 20, interval: 0 });
      await until(async () => {
        await app.worker.tick();
        return app.store.tasks.get(taskId)!.released_at !== null;
      }, "the report's release once the acceptance is deep enough");
      const party = await fetch(`${API}/v1/tasks/${taskId}/report`, { headers: await signRead(client, taskId, API) });
      assert.equal(party.status, 200);
      const read = await party.text();
      assert.deepEqual(checkReport(read, envelope), [], "the report the client read is the one the envelope describes");
      assert.deepEqual(checkDelivery(stepOne, read, DELIVERY_V2), [], "and holds everything step one showed");
      const settled = await deed(jobId);
      assert.deepEqual([settled.status, settled.ruling], [SETTLED, RULING.accepted]);
      assert.equal(await owed(agentAddress), 0n, "the agent collected everything it was owed");
      // Shipped's fee comes out of everything the job paid the worker, its returned bond included; the agent keeps its
      // bond whole and sweeps the rest, so the fee is the job's and none of it comes out of the float.
      const fee = (units: bigint) => (units * BigInt(settled.feeBps)) / 10_000n;
      const collected = 11_000_000n - fee(11_000_000n);
      const swept = collected - 1_000_000n;
      const book = ledgerOf(agent.id, taskId);
      assert.deepEqual(book.map((p) => [p.kind, p.amount, p.status]), [["bond", "1000000", "settled"], ["payment", "1000000", "settled"], ["float", collected.toString(), "settled"], ["sweep", swept.toString(), "settled"]]);
      assert.equal((await usdgOf(revenue)) - revenueBefore, swept);
      assert.equal(float - (await usdgOf(agentAddress)), 1_000_000n, "the float paid for the dataset and nothing else");
      assert.equal(await usdgOf(client.address), 20_000_000n);
      const change = moved(before, await moneyOf({ client: client.address, agent: agentAddress, reviewer: reviewer.address, treasury: shippedTreasury, revenue }));
      assert.deepEqual(change, { client: -10_000_000n, agent: -1_000_000n, reviewer: 0n, treasury: fee(11_000_000n), revenue: swept });
      const entries = await publicHolds(agent.id, book.map((p) => p.tx));
      return `job ${jobId} opened empty; the client checked it and funded ${usdg(10_000_000n)} by hand as llms.txt shows, and the agent posted its ${usdg(1_000_000n)} bond in the next pass; the over-cap payment was refused; the reviewer read step one on a signature, found the report sealed, and accepted, which released it to the client; the agent collected ${usdg(collected)} (price and bond less Shipped's ${settled.feeBps / 100}% fee), kept its bond, swept ${usdg(swept)} to revenue and is down only the ${usdg(1_000_000n)} dataset; all four entries on the public ledger (${entries} entries). Client ${usdg(change.client!)}, agent ${usdg(change.agent!)}, reviewer ${usdg(change.reviewer!)}, treasury ${usdg(change.treasury!)}`;
    },
  },
  {
    // The desk keeps one pool agent (src/agents.ts `keep`): two jobs at once share its float, and it bonds and works one at a time.
    name: "jobs-at-once",
    async run() {
      const pairs = [[fresh(), fresh()], [fresh(), fresh()]] as const;
      for (const [client, reviewer] of pairs) {
        await fund(client.address, "1", "20");
        await fund(reviewer.address, "1", "0");
      }
      await treasury();
      const floorNeed = async () => Number(((await opsGet(API, "/v1/ops/funding")).needs as { address: string; token: string; amount: string | null }[]).find((n) => getAddress(n.address) === agentAddress && n.token === "USDG")?.amount ?? 0);
      assert.equal(await floorNeed(), 0, "the float is at the floor the funding list asks for");
      const fromBlock = await pub.getBlockNumber();
      const float = await usdgOf(agentAddress);
      const revenueBefore = await usdgOf(revenue);
      const jobs: Awaited<ReturnType<typeof openJob>>[] = [];
      // A minute apart, so the first job's fund-by time is the earlier one and the agent bonds it first, as the desk
      // orders jobs; two quotes in the same second would tie, and the tie falls to the task ids.
      for (const [i, [client, reviewer]] of pairs.entries()) jobs.push(await openJob(client, reviewer.address, { fundIt: false, seconds: 3 * 86_400 + i * 60 }));
      assert.equal(await usdgOf(agentAddress), float, "no bond leaves the float before its job is funded");
      for (const j of jobs) assert.equal((await deed(j.jobId)).balance, 0n);
      for (const [i, j] of jobs.entries()) await shipped(pairs[i]![0]).jobs.fund(j.jobId, agreementOf(j.accepted));
      await app.worker.tick();
      const bonded = jobs.map((j) => ledgerOf(agent.id, j.taskId).filter((p) => p.kind === "bond").map((p) => [p.amount, p.status]));
      assert.deepEqual(bonded, [[["1000000", "settled"]], []], "the agent bonds the job it can start at once, and the other waits unbonded");
      assert.deepEqual(await Promise.all(jobs.map(async (j) => (await deed(j.jobId)).balance)), [11_000_000n, 10_000_000n]);
      assert.ok(app.store.tasks.get(jobs[1]!.taskId)!.notice?.startsWith("The agent is finishing other work."), "the waiting client is told why");
      assert.equal(await floorNeed(), Number(formatUnits(float - (await usdgOf(agentAddress)), 6)), "the funding list asks for the locked bond and what the run spent");
      let together = 0;
      await until(async () => {
        await app.worker.tick();
        together = Math.max(together, jobs.filter((j) => state(j.taskId) === "working").length);
        return jobs.every((j) => state(j.taskId) === "delivered");
      }, "both jobs' deliveries");
      assert.ok(together <= 1, "one job at work at a time, each bonded as it started");
      assert.deepEqual(jobs.map((j) => ledgerOf(agent.id, j.taskId).filter((p) => p.kind === "bond").length), [1, 1]);
      for (const [i, j] of jobs.entries()) await shipped(pairs[i]![1]).jobs.accept(j.jobId, "Rehearsal accepted.");
      for (const j of jobs) await drive(j.taskId, "paid", "both collections and sweeps");
      const feeBps = BigInt((await deed(jobs[0]!.jobId)).feeBps);
      assert.equal(float - (await usdgOf(agentAddress)), 2_000_000n, "both bonds came back whole; the float paid for two datasets");
      assert.equal((await usdgOf(revenue)) - revenueBefore, 20_000_000n - 2n * ((11_000_000n * feeBps) / 10_000n), "each job swept its price less Shipped's fee on price and bond");
      for (const j of jobs) {
        const d = await deed(j.jobId);
        assert.deepEqual([d.status, d.ruling], [SETTLED, RULING.accepted]);
      }
      const settled = jobs.flatMap((j) => ledgerOf(agent.id, j.taskId)).filter((p) => p.kind === "float" || p.kind === "sweep");
      assert.deepEqual(settled.map((p) => [p.kind, p.status]).sort(), [["float", "settled"], ["sweep", "settled"], ["sweep", "settled"]], "one withdrawal from Shipped, one sweep per job");
      const reverted: Hash[] = [];
      for (let n = fromBlock; n <= (await pub.getBlockNumber()); n++) {
        for (const tx of (await pub.getBlock({ blockNumber: n, includeTransactions: true })).transactions) {
          if (getAddress(tx.from) === agentAddress && (await pub.getTransactionReceipt({ hash: tx.hash })).status !== "success") reverted.push(tx.hash);
        }
      }
      assert.deepEqual(reverted, [], "none of the agent's transactions reverted");
      await publicHolds(agent.id, jobs.flatMap((j) => ledgerOf(agent.id, j.taskId).map((p) => p.tx)));
      return `two jobs opened on agent ${agent.id} at once with nothing locked; once both were funded, the agent bonded the first and the second waited unbonded until the first was delivered, then took its bond (${usdg(1_000_000n)} each from one float, the funding list asking for the locked one back); both delivered and accepted; one withdrawal from Shipped and one sweep each, ${usdg(20_000_000n - 2n * ((11_000_000n * feeBps) / 10_000n))} to revenue, no transaction reverted`;
    },
  },
  {
    // Two different agents at once: the pool agent works a job, held mid-run, while a seat agent answers its holder.
    // Each pays from its own float and books its own payments, the till holds only the seat's month, and the seat's
    // message is answered while the job is still at work.
    name: "agents-at-once",
    async run() {
      const [client, reviewer, holder] = [fresh(), fresh(), fresh()];
      await fund(client.address, "1", "20");
      await fund(reviewer.address, "1", "0");
      await fund(holder.address, "0", "5");
      await treasury();
      const seat = await takeSeat(holder);
      const releasedOf = async () => (await movesOf(seat.taskId)).moves.filter((m) => m.kind === "release" && m.state === "done").reduce((sum, m) => sum + BigInt(m.value), 0n);
      const wallets = { client: client.address, reviewer: reviewer.address, holder: holder.address, pool: agentAddress, seat: seat.wallet, shop, revenue, treasury: shippedTreasury };
      const before = await moneyOf(wallets);
      const released = await releasedOf();
      hold();
      try {
        const job = await openJob(client, reviewer.address, { brief: `Collect the dataset and summarize it in one page. ${HOLD}` });
        await until(() => {
          void app.worker.tick();
          return holding.held;
        }, "the job's work to start");
        assert.deepEqual(ledgerOf(agent.id, job.taskId).map((p) => [p.kind, p.amount, p.status]), [["bond", "1000000", "settled"]], "the pool agent bonded the job from its float");
        assert.equal((await deed(job.jobId)).balance, 11_000_000n);

        const sent = await seat.message(DATASET);
        const answered = await seat.result(sent.taskId);
        assert.equal(state(job.taskId), "working", "the seat's message was answered while the job was still at work");
        assert.deepEqual(answered.result.payments.map((p) => [p.amount, p.status]), [["850000", "settled"]]);
        assert.deepEqual(app.books(BigInt(seat.seatId)).payments((e) => e.scope === `task:${sent.taskId}`).map((p) => [p.kind, p.amount, p.status]), [["payment", "850000", "settled"]], "the seat agent's books hold its own payment");
        assert.deepEqual(ledgerOf(agent.id, sent.taskId), [], "and the pool agent's books none of it");

        holding.letGo();
        await drive(job.taskId, "delivered", "the job once let go");
        await shipped(reviewer).jobs.accept(job.jobId, "Rehearsal accepted.");
        await drive(job.taskId, "paid", "the collection and the sweep");
        const settled = await deed(job.jobId);
        const fee = (11_000_000n * BigInt(settled.feeBps)) / 10_000n;
        const swept = 11_000_000n - fee - 1_000_000n;
        assert.deepEqual(ledgerOf(agent.id, job.taskId).map((p) => [p.kind, p.amount, p.status]), [["bond", "1000000", "settled"], ["payment", "1000000", "settled"], ["float", (11_000_000n - fee).toString(), "settled"], ["sweep", swept.toString(), "settled"]]);
        assert.equal(app.till.forTask(seat.taskId)[0]!.amount, "3000000", "the till holds the seat's month");
        assert.deepEqual(app.till.forTask(job.taskId), [], "and nothing of the job, which Shipped's registry holds");
        const releasedNow = (await releasedOf()) - released;
        const change = moved(before, await moneyOf(wallets));
        assert.deepEqual(change, { client: -10_000_000n, reviewer: 0n, holder: 0n, pool: -1_000_000n, seat: -850_000n, shop: 1_850_000n, revenue: swept + releasedNow, treasury: fee }, "every unit, by wallet");
        await publicHolds(agent.id, ledgerOf(agent.id, job.taskId).map((p) => p.tx));
        await publicHolds(seat.seatId, [answered.result.payments[0]!.tx]);
        return `pool agent ${agent.id} bonded job ${job.jobId} and was held mid-run while seat agent ${seat.seatId} answered its holder and paid ${usdg(850_000n)} from its own float; once let go, the job was delivered and accepted. Pool agent ${usdg(change.pool!)} (the dataset; its bond came back whole), seat agent ${usdg(change.seat!)}, shop ${usdg(change.shop!)}, revenue ${usdg(change.revenue!)} (the job's sweep${releasedNow ? " and the seat month's released part" : ""}); the till holds the seat's month and nothing of the job`;
      } finally {
        holding.letGo();
      }
    },
  },
  {
    // Shipped's council reviews this one: the registry pays the council's fee out of the job before it splits.
    name: "job-council",
    async run() {
      const client = fresh();
      await fund(client.address, "1", "20");
      await treasury();
      const float = await usdgOf(agentAddress);
      const revenueBefore = await usdgOf(revenue);
      const councilBefore = await owed(COUNCIL);
      const { taskId, jobId } = await openJob(client, "council" as Address);
      await drive(taskId, "delivered", "the job's delivery");
      await test.setBalance({ address: COUNCIL, value: parseEther("1") });
      await pub.waitForTransactionReceipt({ hash: await createWalletClient({ account: COUNCIL, chain, transport: http(LOCAL) }).writeContract({ address: DEEDS, abi: deedsAbi, functionName: "rule", args: [BigInt(jobId), 10_000, "Rehearsal accepted by the council."] }) });
      await drive(taskId, "paid", "the collection and the sweep");
      const settled = await deed(jobId);
      assert.deepEqual([settled.status, settled.ruling, settled.terms.verifierFee], [SETTLED, RULING.accepted, COUNCIL_MIN_FEE]);
      assert.equal((await owed(COUNCIL)) - councilBefore, COUNCIL_MIN_FEE, "the registry credited the council its fee from the job");
      const fee = (units: bigint) => (units * BigInt(settled.feeBps)) / 10_000n;
      const collected = 11_000_000n - COUNCIL_MIN_FEE - fee(11_000_000n - COUNCIL_MIN_FEE);
      const swept = collected - 1_000_000n;
      const book = ledgerOf(agent.id, taskId).filter((p) => p.kind === "float" || p.kind === "sweep");
      assert.deepEqual(book.map((p) => [p.kind, p.amount, p.status]), [["float", collected.toString(), "settled"], ["sweep", swept.toString(), "settled"]]);
      assert.equal((await usdgOf(revenue)) - revenueBefore, swept);
      assert.equal(float - (await usdgOf(agentAddress)), 1_000_000n, "the council's fee came out of the job, not the float");
      return `the council accepted job ${jobId} and the registry credited it ${usdg(COUNCIL_MIN_FEE)} from the job; the agent collected ${usdg(collected)}, kept its bond, swept ${usdg(swept)} to revenue and is down only the ${usdg(1_000_000n)} dataset`;
    },
  },
  {
    name: "job-rejected-late",
    async run() {
      const [client, reviewer] = [fresh(), fresh()];
      await fund(client.address, "1", "20");
      await fund(reviewer.address, "1", "0");
      await treasury();
      const float = await usdgOf(agentAddress);
      const revenueBefore = await usdgOf(revenue);
      const { quote, taskId, jobId } = await openJob(client, reviewer.address);
      await drive(taskId, "delivered", "the job's delivery");
      await travel(quote.terms.deadline! - nowS() + 120);
      const before = { client: await owed(client.address), agent: await owed(agentAddress) };
      await shipped(reviewer).jobs.reject(jobId, "Two of the five sources do not load.");
      await drive(taskId, "refunded", "the rejection");
      assert.equal(app.store.tasks.get(taskId)!.outcome, "rejected");
      const ruled = await deed(jobId);
      assert.deepEqual([ruled.status, ruled.ruling], [SETTLED, RULING.rejected]);
      const toClient = (await owed(client.address)) - before.client;
      const toAgent = (await owed(agentAddress)) - before.agent;
      assert.deepEqual([toClient, toAgent], [11_000_000n, 0n], "the price and the agent's bond are credited to the client");
      await shipped(client).jobs.collect();
      assert.equal(await usdgOf(client.address), 21_000_000n, "the client withdrew the price and the bond");
      assert.equal(float - (await usdgOf(agentAddress)), 2_000_000n, "the agent lost its bond and what it spent");
      assert.equal(await usdgOf(revenue), revenueBefore);
      const book = ledgerOf(agent.id, taskId);
      assert.deepEqual(book.map((p) => [p.kind, p.status]), [["bond", "settled"], ["payment", "settled"]]);
      await publicHolds(agent.id, book.map((p) => p.tx));
      assert.equal(app.store.tasks.lapsed(client.address), 1, "a rejection by a reviewer wallet the client named counts");
      return `the reviewer wallet the client named rejected job ${jobId} after its deadline; the registry credited the client ${usdg(toClient)} (price and bond), the client withdrew it, the agent is down ${usdg(2_000_000n)} (bond and dataset), nothing reached revenue, and the wallet's limit counts it`;
    },
  },
  {
    // Shipped's council rejects the work after the deadline: the client gets the price and the bond less the council's
    // fee, and the rejection does not count against the client, which did not make that ruling.
    name: "job-council-rejected",
    async run() {
      const client = fresh();
      await fund(client.address, "1", "20");
      await treasury();
      const wallets = { client: client.address, agent: agentAddress, council: COUNCIL, treasury: shippedTreasury, revenue };
      const before = await moneyOf(wallets);
      const { quote, taskId, jobId } = await openJob(client, "council" as Address);
      await drive(taskId, "delivered", "the job's delivery");
      await travel(quote.terms.deadline! - nowS() + 120);
      await test.setBalance({ address: COUNCIL, value: parseEther("1") });
      await pub.waitForTransactionReceipt({ hash: await createWalletClient({ account: COUNCIL, chain, transport: http(LOCAL) }).writeContract({ address: DEEDS, abi: deedsAbi, functionName: "rule", args: [BigInt(jobId), 0, "Rehearsal rejected by the council."] }) });
      await drive(taskId, "refunded", "the council's rejection");
      assert.equal(app.store.tasks.get(taskId)!.outcome, "rejected");
      assert.deepEqual([(await deed(jobId)).ruling], [RULING.rejected]);
      await shipped(client).jobs.collect();
      const change = moved(before, await moneyOf(wallets));
      assert.deepEqual(change, { client: 1_000_000n - COUNCIL_MIN_FEE, agent: -2_000_000n, council: COUNCIL_MIN_FEE, treasury: 0n, revenue: 0n });
      assert.equal(app.store.tasks.lapsed(client.address), 0, "a rejection by Shipped's council never counts against the client");
      return `Shipped's council rejected job ${jobId} after its deadline: client ${usdg(change.client!)} (price and bond back, less the council's ${usdg(COUNCIL_MIN_FEE)}), agent ${usdg(change.agent!)} (bond and dataset), council ${usdg(change.council!)}, treasury ${usdg(change.treasury!)}, revenue ${usdg(change.revenue!)}; the wallet's limit does not count it`;
    },
  },
  {
    // The client's reviewer wallet rules after the deadline that the job cannot be judged: it settles at the default
    // split, like silence, and the ruling does not count against the client.
    name: "job-invalid",
    async run() {
      const [client, reviewer] = [fresh(), fresh()];
      await fund(client.address, "1", "20");
      await fund(reviewer.address, "1", "0");
      await treasury();
      const wallets = { client: client.address, agent: agentAddress, reviewer: reviewer.address, treasury: shippedTreasury, revenue };
      const before = await moneyOf(wallets);
      const { quote, taskId, jobId } = await openJob(client, reviewer.address);
      await drive(taskId, "delivered", "the job's delivery");
      await travel(quote.terms.deadline! - nowS() + 120);
      await pub.waitForTransactionReceipt({ hash: await createWalletClient({ account: reviewer, chain, transport: http(LOCAL) }).writeContract({ address: DEEDS, abi: deedsAbi, functionName: "ruleInvalid", args: [BigInt(jobId), "The milestone named a source that no longer exists."] }) });
      await drive(taskId, "refunded", "the ruling to be recorded");
      assert.equal(app.store.tasks.get(taskId)!.outcome, "invalid");
      const ruled = await deed(jobId);
      assert.deepEqual([ruled.ruling, ruled.remainderBps], [RULING.invalid, 909]);
      const split = defaultSplit(11_000_000n, 909, ruled.feeBps);
      await shipped(client).jobs.collect();
      const change = moved(before, await moneyOf(wallets));
      assert.deepEqual(change, { client: split.client - 10_000_000n, agent: -1_000_000n - (1_000_000n - split.worker), reviewer: 0n, treasury: split.treasury, revenue: 0n });
      assert.equal(app.store.tasks.lapsed(client.address), 0, "a ruling that the job cannot be judged does not count against the client");
      return `the client's reviewer ruled that job ${jobId} cannot be judged; it settled at its 909 bps split: client ${usdg(change.client!)} (its price back), agent ${usdg(change.agent!)} (dataset, Shipped's fee and the rounding on its bond), reviewer ${usdg(change.reviewer!)}, treasury ${usdg(change.treasury!)}, revenue ${usdg(change.revenue!)}; the wallet's limit does not count it`;
    },
  },
  {
    name: "job-silence",
    async run() {
      const [client, reviewer] = [fresh(), fresh()];
      await fund(client.address, "1", "20");
      await fund(reviewer.address, "1", "0");
      await treasury();
      const float = await usdgOf(agentAddress);
      const wallets = { client: client.address, agent: agentAddress, reviewer: reviewer.address, treasury: shippedTreasury, revenue };
      const before = await moneyOf(wallets);
      const { quote, taskId, jobId } = await openJob(client, reviewer.address);
      await drive(taskId, "delivered", "the job's delivery");
      const owedBefore = { client: await owed(client.address), agent: await owed(agentAddress) };
      await travel(quote.terms.deadline! + quote.terms.review!.window - nowS() + 120);
      await drive(taskId, "refunded", "the default settlement");
      assert.equal(app.store.tasks.get(taskId)!.outcome, "silence");
      const ruled = await deed(jobId);
      assert.deepEqual([ruled.status, ruled.ruling, ruled.remainderBps], [SETTLED, RULING.default, silenceSplit(10_000_000n, 1_000_000n)]);
      const split = defaultSplit(11_000_000n, ruled.remainderBps, ruled.feeBps);
      assert.equal((await owed(client.address)) - owedBefore.client, split.client, "the registry credits the client its whole price, and the split's rounding");
      assert.ok(split.client >= 10_000_000n);
      const book = ledgerOf(agent.id, taskId);
      assert.deepEqual(book.map((p) => [p.kind, p.amount, p.status]), [["bond", "1000000", "settled"], ["payment", "1000000", "settled"], ["float", split.worker.toString(), "settled"]], "the agent collected its bond less Shipped's fee, and swept nothing");
      assert.equal((await owed(agentAddress)) - owedBefore.agent, 0n, "the agent withdrew what came back");
      const booked = settlementOf(taskId)!;
      assert.deepEqual([booked.revenue, booked.bond_back, booked.bond_fee, booked.registry_fee], ["0", split.worker.toString(), split.treasury.toString(), "0"], "the returned bond is float, never revenue");
      await shipped(client).jobs.collect();
      assert.equal(app.store.tasks.lapsed(client.address), 1, "the wallet's limit counts it");
      const change = moved(before, await moneyOf(wallets));
      assert.deepEqual(change, { client: split.client - 10_000_000n, agent: -1_000_000n - (1_000_000n - split.worker), reviewer: 0n, treasury: split.treasury, revenue: 0n });
      assert.equal(float - (await usdgOf(agentAddress)), 1_000_000n + 1_000_000n - split.worker, "the agent is down the dataset, Shipped's fee on its bond and the rounding");
      await publicHolds(agent.id, book.map((p) => p.tx));
      return `nobody ruled on job ${jobId}; past the review window the desk settled it at its ${ruled.remainderBps} bps default split: client ${usdg(change.client!)} (its price back, ${usdg(split.client)}), agent ${usdg(change.agent!)} (the dataset, and ${usdg(1_000_000n - split.worker)} of its bond: Shipped's ${usdg(split.treasury)} fee and the rounding), reviewer ${usdg(change.reviewer!)}, treasury ${usdg(change.treasury!)}, revenue ${usdg(change.revenue!)}; the wallet's limit counts it`;
    },
  },
  {
    // A third party settles a delivered job after its windows, at an awkward price, before the desk looks at it.
    name: "job-silence-stranger",
    async run() {
      const [client, reviewer] = [fresh(), fresh()];
      await fund(client.address, "1", "20");
      await fund(reviewer.address, "1", "0");
      await treasury();
      const price = 7_777_777n;
      const bond = (price * 1_000n) / 10_000n;
      const wallets = { client: client.address, agent: agentAddress, reviewer: reviewer.address, treasury: shippedTreasury, revenue };
      const before = await moneyOf(wallets);
      const { quote, taskId, jobId } = await openJob(client, reviewer.address, { amount: "7.777777" });
      await drive(taskId, "delivered", "the job's delivery");
      await travel(quote.terms.deadline! + quote.terms.review!.window - nowS() + 120);
      const stranger = await settleByStranger(jobId);
      const ruled = await deed(jobId);
      assert.deepEqual([ruled.status, ruled.ruling, ruled.remainderBps], [SETTLED, RULING.default, silenceSplit(price, bond)]);
      await drive(taskId, "refunded", "the desk to record the stranger's settlement");
      assert.equal(app.store.tasks.get(taskId)!.outcome, "silence");
      const split = defaultSplit(price + bond, ruled.remainderBps, ruled.feeBps);
      assert.deepEqual(ledgerOf(agent.id, taskId).filter((p) => p.kind === "float" || p.kind === "sweep").map((p) => [p.kind, p.amount]), [["float", split.worker.toString()]]);
      assert.equal(settlementOf(taskId)!.revenue, "0");
      await shipped(client).jobs.collect();
      const change = moved(before, await moneyOf(wallets));
      assert.deepEqual(change, { client: split.client - price, agent: -1_000_000n - (bond - split.worker), reviewer: 0n, treasury: split.treasury, revenue: 0n });
      assert.ok(split.client >= price, "the client got its whole price back");
      assert.deepEqual(await moneyOf({ stranger }), { stranger: 0n }, "settling moved none of the job's money to the stranger");
      return `a stranger settled job ${jobId} (price ${usdg(price)}, bond ${usdg(bond)}) after its windows at ${ruled.remainderBps} bps; the desk then collected the bond and recorded silence: client ${usdg(change.client!)}, agent ${usdg(change.agent!)} (dataset ${usdg(1_000_000n)}, Shipped's fee ${usdg(split.treasury)}, rounding ${usdg(bond - split.worker - split.treasury)}), reviewer ${usdg(change.reviewer!)}, treasury ${usdg(change.treasury!)}, stranger 0, revenue 0`;
    },
  },
  {
    // A job the client never funds holds nothing, so none of the ways it can end moves money: the agent closing it at the
    // fund-by time, the client's reviewer rejecting it after the deadline, and anyone settling it after the review window.
    name: "job-never-funded",
    async run() {
      const [client, reviewer] = [fresh(), fresh()];
      await fund(client.address, "1", "30");
      await fund(reviewer.address, "1", "0");
      await treasury();
      const wallets = { client: client.address, agent: agentAddress, reviewer: reviewer.address, treasury: shippedTreasury };
      const before = await moneyOf(wallets);
      const closed = await openJob(client, reviewer.address, { fundIt: false });
      const rejected = await openJob(client, reviewer.address, { fundIt: false, seconds: 3 * 86_400 + 660 });
      const lapsed = await openJob(client, reviewer.address, { fundIt: false, seconds: 3 * 86_400 + 660 });
      for (const j of [closed, rejected, lapsed]) assert.equal((await deed(j.jobId)).balance, 0n, "the job holds nothing");
      await app.worker.tick();
      assert.equal(state(closed.taskId), "awaiting_funds", "with time left for the work, the job waits");
      await travel(closed.quote.terms.deadline! - app.config.minWorkSeconds - nowS() + 30);
      await drive(closed.taskId, "refunded", "the agent to close the job once it could no longer take it");
      assert.equal(state(rejected.taskId), "awaiting_funds");
      await travel(rejected.quote.terms.deadline! - nowS() + 60);
      await shipped(reviewer).jobs.reject(rejected.jobId, "Never funded, so never delivered.");
      await travel(lapsed.quote.terms.deadline! + lapsed.quote.terms.review!.window - nowS() + 60);
      const stranger = await settleByStranger(lapsed.jobId);
      await drive(rejected.taskId, "refunded", "the desk to record the rejection");
      await drive(lapsed.taskId, "refunded", "the desk to record the stranger's settlement");
      const rulings = await Promise.all([closed, rejected, lapsed].map(async (j) => [(await deed(j.jobId)).ruling, app.store.tasks.get(j.taskId)!.outcome]));
      assert.deepEqual(rulings, [[RULING.conceded, "unfunded"], [RULING.rejected, "unfunded"], [RULING.default, "unfunded"]]);
      assert.equal(app.store.tasks.get(closed.taskId)!.error, "The client did not fund the job in time for the agent to take it, so the agent closed it. Nothing was locked in it.");
      assert.deepEqual(moved(before, await moneyOf(wallets)), { client: 0n, agent: 0n, reviewer: 0n, treasury: 0n }, "nothing moved in any ending");
      assert.deepEqual(await moneyOf({ stranger }).then((m) => m.stranger), 0n);
      for (const j of [closed, rejected, lapsed]) assert.deepEqual(ledgerOf(agent.id, j.taskId), [], "the agent never locked a bond");
      assert.equal(app.store.tasks.lapsed(client.address), 3, "each counts against the wallet");
      return `three jobs were never funded and held nothing: the agent closed ${closed.jobId} once its time to fund had passed, the client's reviewer rejected ${rejected.jobId} after the deadline, and a stranger settled ${lapsed.jobId} after the review window; client, agent, reviewer and treasury each moved 0 USDG in all three, no bond was ever locked, and the wallet's limit counts all three`;
    },
  },
  {
    // The client funds the price, and the agent cannot post its bond: its float was taken away after the job opened.
    name: "job-bond-refused",
    async run() {
      const [client, reviewer, sink] = [fresh(), fresh(), fresh()];
      await fund(client.address, "1", "20");
      await fund(reviewer.address, "1", "0");
      await fund(sink.address, "1", "0");
      await treasury();
      const { taskId, jobId, accepted } = await openJob(client, reviewer.address, { fundIt: false });
      const float = await usdgOf(agentAddress);
      const asAgent = createWalletClient({ account: agentAddress, chain, transport: http(LOCAL) });
      await pub.waitForTransactionReceipt({ hash: await asAgent.writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [sink.address, float] }) });
      const wallets = { client: client.address, agent: agentAddress, reviewer: reviewer.address, treasury: shippedTreasury };
      const before = await moneyOf(wallets);
      await shipped(client).jobs.fund(jobId, agreementOf(accepted));
      assert.equal((await deed(jobId)).balance, 10_000_000n);
      await drive(taskId, "refunded", "the agent to give the job up");
      const task = app.store.tasks.get(taskId)!;
      assert.equal(task.outcome, "conceded");
      assert.match(task.error!, /^The agent could not post its bond, so it gave the job up\. Shipped's registry credited the client's whole payment back to it/);
      const ruled = await deed(jobId);
      assert.deepEqual([ruled.status, ruled.ruling], [SETTLED, RULING.conceded]);
      assert.equal(await owed(client.address), 10_000_000n, "the whole price is credited back to the client");
      await shipped(client).jobs.collect();
      assert.deepEqual(moved(before, await moneyOf(wallets)), { client: 0n, agent: 0n, reviewer: 0n, treasury: 0n }, "the client has its price back in full, and nothing else moved");
      assert.deepEqual(ledgerOf(agent.id, taskId), [], "a bond the agent could not cover was never booked");
      assert.equal(app.store.tasks.lapsed(client.address), 0, "the agent's failure is not counted against the client");
      await pub.waitForTransactionReceipt({ hash: await createWalletClient({ account: sink.address, chain, transport: http(LOCAL) }).writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [agentAddress, float] }) });
      return `the client funded job ${jobId} with ${usdg(10_000_000n)} and the agent held no USDG for its bond; it conceded in the same pass, the registry credited the client the whole ${usdg(10_000_000n)}, the client withdrew it, and client, agent, reviewer and treasury each moved 0 USDG; the wallet's limit does not count it`;
    },
  },
  {
    // The agent is busy with a long run when two jobs are funded on time. Neither gets a bond while it waits. The one
    // whose fund-by time passes first is given up with only its price moving back; the other is bonded once the agent
    // is free, and done.
    name: "job-queued",
    async run() {
      const [runner, early, late, reviewer] = [fresh(), fresh(), fresh(), fresh()];
      await fund(runner.address, "0", "5");
      await fund(early.address, "1", "20");
      await fund(late.address, "1", "20");
      await fund(reviewer.address, "1", "0");
      await treasury();
      hold();
      try {
        const commissioned = (await call("/v1/quotes", run(runner.address, `Sign up and make a first paid call using only the public docs. ${HOLD}`))) as Quoted;
        const runId = ((await (await payQuote(runner, commissioned, await sign(runner, commissioned))).json()) as { task: { id: string } }).task.id;
        await until(() => {
          void app.worker.tick();
          return holding.held;
        }, "the long run to start");
        const wallets = { early: early.address, late: late.address, agent: agentAddress, reviewer: reviewer.address, treasury: shippedTreasury };
        const before = await moneyOf(wallets);
        // The desk takes both: the run's two hours and the first job's leave the second time to start before its fund-by.
        const first = await openJob(early, reviewer.address);
        const second = await openJob(late, reviewer.address, { seconds: 18_000 });
        await until(async () => {
          await app.worker.tick();
          return [first, second].every((j) => app.store.tasks.get(j.taskId)!.notice?.startsWith("The agent is finishing other work.") ?? false);
        }, "both jobs to wait for the agent");
        for (const j of [first, second]) {
          assert.deepEqual(ledgerOf(agent.id, j.taskId), [], "no bond while the job waits");
          assert.equal((await deed(j.jobId)).balance, 10_000_000n, "the job holds the client's price alone");
        }
        const fundBy = (second.quote.terms.review as unknown as { fundBy: number }).fundBy;
        await travel(fundBy - nowS() + 120);
        await drive(second.taskId, "refunded", "the agent to give up the job it could not start in time");
        const given = app.store.tasks.get(second.taskId)!;
        assert.equal(given.outcome, "conceded");
        assert.match(given.error!, /^The agent was still finishing other work when this job had to start, so it posted no bond and gave the job up\./);
        assert.deepEqual([(await deed(second.jobId)).ruling, (await deed(second.jobId)).balance], [RULING.conceded, 10_000_000n], "conceded with the price alone in it");
        holding.letGo();
        await until(async () => {
          await app.worker.tick();
          return state(runId) !== "working";
        }, "the long run to end");
        await drive(first.taskId, "delivered", "the job bonded once the agent was free");
        assert.deepEqual(ledgerOf(agent.id, first.taskId).filter((p) => p.kind === "bond").map((p) => [p.amount, p.status]), [["1000000", "settled"]]);
        await shipped(reviewer).jobs.accept(first.jobId, "Rehearsal accepted.");
        await drive(first.taskId, "paid", "the collection and the sweep");
        await shipped(late).jobs.collect();
        const change = moved(before, await moneyOf(wallets));
        const fee = (11_000_000n * BigInt((await deed(first.jobId)).feeBps)) / 10_000n;
        assert.deepEqual(change, { early: -10_000_000n, late: 0n, agent: -1_000_000n, reviewer: 0n, treasury: fee }, "the job given up moved nothing but its price back");
        return `the agent was busy with a run when jobs ${first.jobId} and ${second.jobId} were funded on time; neither got a bond while it waited. Job ${second.jobId}'s fund-by time passed first and it was given up with only its 10 USDG price moving back (client ${usdg(change.late!)}); once the run ended, job ${first.jobId} was bonded, delivered and accepted: client ${usdg(change.early!)}, agent ${usdg(change.agent!)} (the dataset), treasury ${usdg(change.treasury!)}`;
      } finally {
        // A run left held would keep the agent busy for every scenario after this one.
        holding.letGo();
      }
    },
  },
  {
    // A bonded job's first attempt fails, as an overloaded model API would make it, and it waits out its retry while a
    // commissioned run is paid. The run does not take the agent: the job finishes and is paid, and the run starts after.
    name: "job-not-overtaken",
    async run() {
      const [client, reviewer, runner] = [fresh(), fresh(), fresh()];
      await fund(client.address, "1", "20");
      await fund(reviewer.address, "1", "0");
      await fund(runner.address, "0", "5");
      await treasury();
      attempts.length = 0;
      const wallets = { client: client.address, agent: agentAddress, reviewer: reviewer.address, runner: runner.address, treasury: shippedTreasury };
      const before = await moneyOf(wallets);
      const job = await openJob(client, reviewer.address, { brief: `Collect the dataset and summarize it in one page. ${FAIL_ONCE}` });
      await until(async () => {
        await app.worker.tick();
        return attempts.includes("job");
      }, "the job's first attempt");
      assert.equal(state(job.taskId), "working", "the job waits out its retry");
      assert.deepEqual(ledgerOf(agent.id, job.taskId).filter((p) => p.kind === "bond").map((p) => p.status), ["settled"], "with its bond posted");
      const commissioned = (await call("/v1/quotes", run(runner.address, `Sign up and make a first paid call using only the public docs. ${BEHIND}`))) as Quoted;
      const runId = ((await (await payQuote(runner, commissioned, await sign(runner, commissioned))).json()) as { task: { id: string } }).task.id;
      await until(async () => {
        await app.desk.tick();
        await app.worker.tick();
        await app.till.push();
        return state(runId) === "working";
      }, "the run to be paid and ready");
      for (let i = 0; i < 2; i++) await app.worker.tick();
      assert.deepEqual(attempts, ["job"], "and does not start while the bonded job waits out its retry");
      await travel(60);
      await drive(job.taskId, "delivered", "the job's second attempt");
      await shipped(reviewer).jobs.accept(job.jobId, "Rehearsal accepted.");
      await drive(job.taskId, "paid", "the collection and the sweep");
      await drive(runId, "delivered", "the run, after the job");
      assert.deepEqual(attempts, ["job", "job", "run"], "the run started only after the job's work was done");
      const change = moved(before, await moneyOf(wallets));
      const fee = (11_000_000n * BigInt((await deed(job.jobId)).feeBps)) / 10_000n;
      assert.deepEqual(change, { client: -10_000_000n, agent: -1_000_000n, reviewer: 0n, runner: -2_000_000n, treasury: fee });
      return `job ${job.jobId}'s first attempt failed with its bond posted, and while it waited out the retry a commissioned run was paid; the run waited, the job was delivered on its second attempt and accepted, and the run started after it. Client ${usdg(change.client!)}, agent ${usdg(change.agent!)} (the dataset), runner ${usdg(change.runner!)}, treasury ${usdg(change.treasury!)}`;
    },
  },
  {
    // Fresh wallets accept jobs and never fund them. None of them reserves the agent: an honest client's job due in an
    // hour is accepted after them, funded, bonded, done and paid. The unfunded jobs cost the gas to open and, at their
    // fund-by time, to close them.
    name: "jobs-never-funded-many",
    async run() {
      const reviewer = fresh();
      await fund(reviewer.address, "1", "0");
      const fakes = Array.from({ length: 8 }, () => fresh());
      for (const fake of fakes) await fund(fake.address, "1", "10");
      await treasury();
      const unfunded = [];
      for (const fake of fakes) unfunded.push(await openJob(fake, reviewer.address, { fundIt: false }));
      for (const j of unfunded) await drive(j.taskId, "awaiting_funds", "the unfunded job to open");
      const client = fresh();
      await fund(client.address, "1", "20");
      const wallets = { client: client.address, agent: agentAddress, reviewer: reviewer.address, treasury: shippedTreasury };
      const before = await moneyOf(wallets);
      const honest = await openJob(client, reviewer.address, { seconds: 3_700 });
      await drive(honest.taskId, "delivered", "the honest job's delivery");
      await shipped(reviewer).jobs.accept(honest.jobId, "Rehearsal accepted.");
      await drive(honest.taskId, "paid", "the collection and the sweep");
      const change = moved(before, await moneyOf(wallets));
      const fee = (11_000_000n * BigInt((await deed(honest.jobId)).feeBps)) / 10_000n;
      assert.deepEqual(change, { client: -10_000_000n, agent: -1_000_000n, reviewer: 0n, treasury: fee });
      const fundBy = (unfunded[0]!.quote.terms.review as unknown as { fundBy: number }).fundBy;
      await travel(fundBy - nowS() + 30);
      for (const j of unfunded) await drive(j.taskId, "refunded", "the unfunded job to be closed");
      for (const j of unfunded) assert.equal(app.store.tasks.get(j.taskId)!.outcome, "unfunded");
      // What the chain says each of their transactions cost, by sender.
      const ids = unfunded.map((j) => j.taskId);
      const rows = app.store.db.prepare(`select tx, wallet, purpose from gas where task_id in (${ids.map(() => "?").join(",")})`).all(...ids) as { tx: Hash; wallet: string; purpose: string }[];
      const spent = new Map<string, { gas: bigint; wei: bigint; txs: number }>();
      for (const r of rows) {
        const receipt = await pub.getTransactionReceipt({ hash: r.tx });
        const who = getAddress(r.wallet) === agentAddress ? "agent" : "desk";
        const s = spent.get(who) ?? { gas: 0n, wei: 0n, txs: 0 };
        spent.set(who, { gas: s.gas + receipt.gasUsed, wei: s.wei + receipt.gasUsed * receipt.effectiveGasPrice, txs: s.txs + 1 });
      }
      const a = spent.get("agent")!;
      return `${fakes.length} jobs accepted from fresh wallets and never funded reserved nothing: a job due in an hour was accepted after them, funded, bonded, delivered and paid (client ${usdg(change.client!)}, agent ${usdg(change.agent!)}, treasury ${usdg(change.treasury!)}). The ${fakes.length} unfunded jobs cost the agent ${a.gas} gas in ${a.txs} transactions to open and close (${formatUnits(a.wei, 18)} ETH at the fork's price, ${formatUnits(a.gas * 2n, 11)} ETH at 0.02 gwei); their engagements cost the desk ${spent.get("desk")?.gas ?? 0n} gas`;
    },
  },
  {
    // The client funds the price after the time its terms give for funding: the agent posts nothing and gives the job up.
    name: "job-funded-late",
    async run() {
      const [client, reviewer] = [fresh(), fresh()];
      await fund(client.address, "1", "20");
      await fund(reviewer.address, "1", "0");
      await treasury();
      const { quote, accepted, taskId, jobId } = await openJob(client, reviewer.address, { fundIt: false });
      const fundBy = (quote.terms.review as unknown as { fundBy: number }).fundBy;
      assert.equal(fundBy, quote.terms.deadline! - app.config.minWorkSeconds);
      // Inside the minute in which the desk still looks at when a payment landed: the block decides.
      await travel(fundBy - nowS() + 30);
      const wallets = { client: client.address, agent: agentAddress, reviewer: reviewer.address, treasury: shippedTreasury };
      const before = await moneyOf(wallets);
      await shipped(client).jobs.fund(jobId, agreementOf(accepted));
      await drive(taskId, "refunded", "the agent to give the job up");
      const task = app.store.tasks.get(taskId)!;
      assert.equal(task.outcome, "conceded");
      assert.match(task.error!, /^The job was funded after the time by which the agent takes it, so the agent posted no bond and gave the job up\./);
      assert.deepEqual([(await deed(jobId)).ruling, (await deed(jobId)).balance], [RULING.conceded, 10_000_000n], "conceded with the price alone in it");
      await shipped(client).jobs.collect();
      assert.deepEqual(moved(before, await moneyOf(wallets)), { client: 0n, agent: 0n, reviewer: 0n, treasury: 0n }, "the client ends with exactly its price, the agent with exactly what it had");
      assert.deepEqual(ledgerOf(agent.id, taskId), [], "no bond was posted");
      assert.equal(app.store.tasks.lapsed(client.address), 0);
      return `job ${jobId} had to be funded by ${formatTime(fundBy)} (its deadline less ${app.config.minWorkSeconds} s); the client funded ${usdg(10_000_000n)} 30 s later, in a block stamped after that time; the agent posted nothing and conceded, and client, agent, reviewer and treasury each moved 0 USDG`;
    },
  },
  {
    // The client funds more than the price: the agent posts its bond, delivers, nobody rules, and the split credits the
    // agent more than its bond. The agent keeps its bond and pays the client back the rest.
    name: "job-overfunded",
    async run() {
      const [client, reviewer] = [fresh(), fresh()];
      await fund(client.address, "1", "20");
      await fund(reviewer.address, "1", "0");
      await treasury();
      const wallets = { client: client.address, agent: agentAddress, reviewer: reviewer.address, treasury: shippedTreasury, revenue };
      const before = await moneyOf(wallets);
      const { quote, taskId, jobId } = await openJob(client, reviewer.address, { fundIt: false });
      const paid = 10_500_000n;
      await fundRaw(client, jobId, paid);
      await drive(taskId, "delivered", "the job's delivery");
      assert.equal((await deed(jobId)).balance, paid + 1_000_000n, "the agent posted its bond on top");
      await travel(quote.terms.deadline! + quote.terms.review!.window - nowS() + 120);
      await drive(taskId, "refunded", "the default settlement and the payback");
      const ruled = await deed(jobId);
      const split = defaultSplit(paid + 1_000_000n, ruled.remainderBps, ruled.feeBps);
      const back = paybackFor(paid + 1_000_000n, 10_000_000n, 1_000_000n, ruled.remainderBps, ruled.feeBps);
      const task = app.store.tasks.get(taskId)!;
      assert.equal(task.outcome, "silence");
      assert.match(task.error!, new RegExp(`The agent paid you back the difference, less Shipped's fee on what you paid beyond the price, ${formatUnits(back.owe, 6).replace(".", "\\.")} USDG, in 0x[0-9a-f]{64}\\.$`));
      const book = ledgerOf(agent.id, taskId);
      assert.deepEqual(book.filter((p) => p.kind === "refund").map((p) => [p.amount, p.status, p.to]), [[back.owe.toString(), "settled", client.address]]);
      assert.equal(settlementOf(taskId)!.revenue, "0");
      assert.equal(settlementOf(taskId)!.bond_back, (back.core - back.coreFee).toString(), "the agent kept its bond less Shipped's fee and the split's rounding");
      const report = accountsOf({ config: app.config, store: app.store, books: app.books }).report(periodOf({}), { task: taskId });
      const line = (item: string, label: string | null = null) => report.tasks[0]!.lines.find((l) => l.item === item && l.label === label)?.amount ?? null;
      assert.deepEqual([line("refunded", "made_good"), line("made_good"), line("bond_lost"), line("revenue")], [formatUnits(back.owe, 6), null, formatUnits(1_000_000n - back.core + back.coreFee, 6), null], "the payback comes out of the credit; the agent's cost is Shipped's fee on its bond and the rounding");
      await shipped(client).jobs.collect();
      const change = moved(before, await moneyOf(wallets));
      assert.deepEqual(change, { client: 1_000_000n - back.core - back.extraFee, agent: -1_000_000n - (1_000_000n - back.core + back.coreFee), reviewer: 0n, treasury: split.treasury, revenue: 0n }, "the client ends with its price, and what it paid beyond it less Shipped's fee on that part");
      assert.equal(app.store.tasks.lapsed(client.address), 1);
      return `the client funded job ${jobId} with ${usdg(paid)}, ${usdg(paid - 10_000_000n)} over the price; the agent posted its bond, delivered, and nobody ruled: the split credited the agent ${usdg(split.worker)}, and the agent paid the client back ${usdg(back.owe)}: its share of the ${usdg(paid - 10_000_000n)} less Shipped's ${usdg(back.extraFee)} fee on it. Client ${usdg(change.client!)} (that fee, less the split's rounding in its favour), agent ${usdg(change.agent!)} (dataset and ${usdg(1_000_000n - back.core + back.coreFee)} of its bond), reviewer ${usdg(change.reviewer!)}, treasury ${usdg(change.treasury!)}, revenue ${usdg(change.revenue!)}`;
    },
  },
  {
    // The client pays 1,000 USDG beyond a 10 USDG price, far more than the agent holds. The job holds its price and more
    // than the bond, so the work starts with no bond posted. Nobody rules. The agent pays back out of what the settlement
    // credited it: the price's share whole, and the share of the 1,000 less Shipped's fee on that part.
    name: "job-overfunded-far",
    async run() {
      const [client, reviewer] = [fresh(), fresh()];
      await fund(client.address, "1", "1010");
      await fund(reviewer.address, "1", "0");
      await treasury();
      const wallets = { client: client.address, agent: agentAddress, reviewer: reviewer.address, treasury: shippedTreasury, revenue };
      const before = await moneyOf(wallets);
      const { quote, taskId, jobId } = await openJob(client, reviewer.address, { fundIt: false });
      const paid = 1_010_000_000n;
      await fundRaw(client, jobId, paid);
      await drive(taskId, "delivered", "the job's delivery");
      assert.deepEqual(ledgerOf(agent.id, taskId).filter((p) => p.kind === "bond"), [], "no bond posted");
      const float = await usdgOf(agentAddress);
      assert.ok(float < paid - 10_000_000n, "the agent holds less than the client paid beyond the price");
      await travel(quote.terms.deadline! + quote.terms.review!.window - nowS() + 120);
      await drive(taskId, "refunded", "the default settlement and the payback");
      const ruled = await deed(jobId);
      const split = defaultSplit(paid, ruled.remainderBps, ruled.feeBps);
      const back = paybackFor(paid, 10_000_000n, 0n, ruled.remainderBps, ruled.feeBps);
      assert.ok(back.owe > float, "the payback is more than the agent held before the settlement");
      assert.deepEqual(ledgerOf(agent.id, taskId).filter((p) => p.kind === "refund").map((p) => [p.amount, p.status]), [[back.owe.toString(), "settled"]]);
      await shipped(client).jobs.collect();
      const change = moved(before, await moneyOf(wallets));
      assert.deepEqual(change, { client: -back.extraFee, agent: -1_000_000n - back.coreFee, reviewer: 0n, treasury: split.treasury, revenue: 0n }, "the agent is down the dataset and Shipped's fee on the price's share, nothing more");
      return `the client funded job ${jobId} with ${usdg(paid)} against a 10 USDG price while the agent held ${usdg(float)}; nobody ruled, the split credited the agent ${usdg(split.worker)}, and it paid the client back ${usdg(back.owe)} out of that: client ${usdg(change.client!)} (Shipped's fee on the share of the 1,000), agent ${usdg(change.agent!)} (dataset and ${usdg(back.coreFee)}, Shipped's fee on the price's share), reviewer ${usdg(change.reviewer!)}, treasury ${usdg(change.treasury!)}, revenue ${usdg(change.revenue!)}`;
    },
  },
  {
    // As job-overfunded-far, with the agent's float taken down to 0.05 USDG before the settlement: the payback still
    // completes, paid from what the settlement credited the agent.
    name: "job-overfunded-dry",
    async run() {
      const [client, reviewer, sink] = [fresh(), fresh(), fresh()];
      await fund(client.address, "1", "210");
      await fund(reviewer.address, "1", "0");
      await treasury();
      const { quote, taskId, jobId } = await openJob(client, reviewer.address, { fundIt: false });
      const paid = 210_000_000n;
      await fundRaw(client, jobId, paid);
      await drive(taskId, "delivered", "the job's delivery");
      const asAgent = createWalletClient({ account: agentAddress, chain, transport: http(LOCAL) });
      await pub.waitForTransactionReceipt({ hash: await asAgent.writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [sink.address, (await usdgOf(agentAddress)) - 50_000n] }) });
      const wallets = { client: client.address, agent: agentAddress, treasury: shippedTreasury, revenue };
      const before = await moneyOf(wallets);
      assert.equal(before.agent, 50_000n);
      await travel(quote.terms.deadline! + quote.terms.review!.window - nowS() + 120);
      await drive(taskId, "refunded", "the default settlement and the payback");
      const ruled = await deed(jobId);
      const split = defaultSplit(paid, ruled.remainderBps, ruled.feeBps);
      const back = paybackFor(paid, 10_000_000n, 0n, ruled.remainderBps, ruled.feeBps);
      assert.deepEqual(ledgerOf(agent.id, taskId).filter((p) => p.kind === "refund").map((p) => [p.amount, p.status]), [[back.owe.toString(), "settled"]]);
      await shipped(client).jobs.collect();
      const change = moved(before, await moneyOf(wallets));
      assert.deepEqual(change, { client: split.client + back.owe, agent: -back.coreFee, treasury: split.treasury, revenue: 0n });
      assert.equal(await usdgOf(agentAddress), 50_000n - back.coreFee);
      return `with ${usdg(paid - 10_000_000n)} paid beyond the price and the agent holding ${usdg(50_000n)}, the settlement credited the agent ${usdg(split.worker)} and it paid the client back ${usdg(back.owe)} from that; the agent ends with ${usdg(50_000n - back.coreFee)}, down Shipped's ${usdg(back.coreFee)} fee on the price's share, and the client gets ${usdg(split.client + back.owe)} of its ${usdg(paid)}`;
    },
  },
  {
    // The client funds the price and the desk does not run. After the deadline its reviewer rules that the job cannot be
    // judged, which settles it at its default split. When the desk runs again the agent pays its share back, as after a
    // silence, and the settlement is booked.
    name: "job-invalid-early",
    async run() {
      const [client, reviewer] = [fresh(), fresh()];
      await fund(client.address, "1", "20");
      await fund(reviewer.address, "1", "0");
      await treasury();
      const wallets = { client: client.address, agent: agentAddress, reviewer: reviewer.address, treasury: shippedTreasury, revenue };
      const before = await moneyOf(wallets);
      const { quote, taskId, jobId } = await openJob(client, reviewer.address);
      await travel(quote.terms.deadline! - nowS() + 120);
      await pub.waitForTransactionReceipt({ hash: await createWalletClient({ account: reviewer, chain, transport: http(LOCAL) }).writeContract({ address: DEEDS, abi: deedsAbi, functionName: "ruleInvalid", args: [BigInt(jobId), "Nothing was delivered to judge."] }) });
      const ruled = await deed(jobId);
      assert.deepEqual([ruled.ruling, ruled.remainderBps, ruled.balance], [RULING.invalid, 909, 10_000_000n]);
      await drive(taskId, "refunded", "the agent to pay the client back");
      const task = app.store.tasks.get(taskId)!;
      assert.equal(task.outcome, "invalid");
      const back = paybackFor(10_000_000n, 10_000_000n, 0n, ruled.remainderBps, ruled.feeBps);
      assert.match(task.error!, new RegExp(`^The reviewer ruled that the job cannot be judged before the agent posted its bond, .* ${formatUnits(back.owe, 6).replace(".", "\\.")} USDG, in 0x[0-9a-f]{64}`));
      assert.deepEqual(ledgerOf(agent.id, taskId).filter((p) => p.kind === "refund").map((p) => [p.amount, p.status]), [[back.owe.toString(), "settled"]]);
      assert.deepEqual([settlementOf(taskId)!.bond, settlementOf(taskId)!.credit, settlementOf(taskId)!.revenue], ["0", (back.owe - back.coreFee).toString(), "0"], "booked among the settlements");
      await shipped(client).jobs.collect();
      const change = moved(before, await moneyOf(wallets));
      assert.deepEqual(change, { client: 0n, agent: -back.coreFee, reviewer: 0n, treasury: back.coreFee, revenue: 0n });
      assert.equal(app.store.tasks.lapsed(client.address), 0);
      return `the client funded job ${jobId} with ${usdg(10_000_000n)} and the desk did not run; after the deadline its reviewer ruled that the job cannot be judged, which settled it at 909 bps; the agent paid the client back ${usdg(back.owe)}: client ${usdg(change.client!)}, agent ${usdg(change.agent!)}, reviewer ${usdg(change.reviewer!)}, treasury ${usdg(change.treasury!)}, revenue ${usdg(change.revenue!)}; booked among the settlements, not counted against the client`;
    },
  },
  {
    // Someone else adds the bond's amount before the client funds: the job holds its price and that amount, so the work
    // starts without the agent posting a bond, and nothing is given up.
    name: "job-third-party-bond",
    async run() {
      const [client, reviewer, stranger] = [fresh(), fresh(), fresh()];
      await fund(client.address, "1", "20");
      await fund(reviewer.address, "1", "0");
      await fund(stranger.address, "1", "1");
      await treasury();
      const wallets = { client: client.address, agent: agentAddress, reviewer: reviewer.address, stranger: stranger.address, treasury: shippedTreasury, revenue };
      const before = await moneyOf(wallets);
      const { accepted, taskId, jobId } = await openJob(client, reviewer.address, { fundIt: false });
      const asStranger = createWalletClient({ account: stranger, chain, transport: http(LOCAL) });
      await pub.waitForTransactionReceipt({ hash: await asStranger.writeContract({ address: USDG, abi: deedsAbi, functionName: "approve", args: [DEEDS, 1_000_000n] }) });
      await pub.waitForTransactionReceipt({ hash: await asStranger.writeContract({ address: DEEDS, abi: deedsAbi, functionName: "fund", args: [BigInt(jobId), 1_000_000n] }) });
      await shipped(client).jobs.fund(jobId, agreementOf(accepted));
      await drive(taskId, "delivered", "the work to start and deliver");
      assert.deepEqual(ledgerOf(agent.id, taskId).filter((p) => p.kind === "bond"), [], "no bond the agent did not post is booked");
      await shipped(reviewer).jobs.accept(jobId, "Rehearsal accepted.");
      await drive(taskId, "paid", "the collection and the sweep");
      const change = moved(before, await moneyOf(wallets));
      const fee = (11_000_000n * BigInt((await deed(jobId)).feeBps)) / 10_000n;
      assert.deepEqual(change, { client: -10_000_000n, agent: -1_000_000n, reviewer: 0n, stranger: -1_000_000n, treasury: fee, revenue: 11_000_000n - fee });
      return `a stranger added ${usdg(1_000_000n)} to job ${jobId} before the client funded its price; the job held both, so the work started with no bond posted and nothing given up; accepted, the agent swept ${usdg(change.revenue!)}: client ${usdg(change.client!)}, agent ${usdg(change.agent!)} (the dataset), stranger ${usdg(change.stranger!)}, treasury ${usdg(change.treasury!)}`;
    },
  },
  {
    // The client's reviewer accepts right after the funding, before the agent posts its bond.
    name: "job-accepted-early",
    async run() {
      const [client, reviewer] = [fresh(), fresh()];
      await fund(client.address, "1", "20");
      await fund(reviewer.address, "1", "0");
      await treasury();
      const wallets = { client: client.address, agent: agentAddress, reviewer: reviewer.address, treasury: shippedTreasury, revenue };
      const before = await moneyOf(wallets);
      const { taskId, jobId } = await openJob(client, reviewer.address);
      await shipped(reviewer).jobs.accept(jobId, "Accepted on sight.");
      await drive(taskId, "paid", "the task to be recorded as paid");
      assert.equal(app.store.tasks.get(taskId)!.outcome, "accepted");
      const fee = (10_000_000n * BigInt((await deed(jobId)).feeBps)) / 10_000n;
      const change = moved(before, await moneyOf(wallets));
      assert.deepEqual(change, { client: -10_000_000n, agent: 0n, reviewer: 0n, treasury: fee, revenue: 10_000_000n - fee });
      assert.deepEqual(ledgerOf(agent.id, taskId).map((p) => p.kind), ["float", "sweep"], "no bond, the payout collected and swept");
      return `the reviewer accepted job ${jobId} before the agent posted its bond; the desk recorded it as paid and swept the payout: client ${usdg(change.client!)}, agent ${usdg(change.agent!)}, treasury ${usdg(change.treasury!)}, revenue ${usdg(change.revenue!)}`;
    },
  },
  {
    // Shipped's council reviews, and nobody rules: the silence does not count against the client.
    name: "job-council-silence",
    async run() {
      const client = fresh();
      await fund(client.address, "1", "20");
      await treasury();
      const { quote, taskId } = await openJob(client, "council" as Address);
      await drive(taskId, "delivered", "the job's delivery");
      await travel(quote.terms.deadline! + quote.terms.review!.window - nowS() + 120);
      await drive(taskId, "refunded", "the default settlement");
      assert.equal(app.store.tasks.get(taskId)!.outcome, "silence");
      assert.equal(app.store.tasks.lapsed(client.address), 0, "a silence under the council does not count against the client");
      return `Shipped's council left job ${app.store.tasks.get(taskId)!.job_id} unreviewed past its window; it settled at its default split and the wallet's limit does not count it`;
    },
  },
  {
    // The client funds the price and the desk does not run: no bond is posted and nobody concedes. A stranger settles the
    // job after its review window, which credits the agent part of the client's money. When the desk runs again, the
    // agent pays the client back all of it, once, and books none of it as revenue. A stop after the payback was booked
    // and before it was signed is left in the ledger first, as a restart finds it.
    name: "job-made-good",
    async run() {
      const [client, reviewer] = [fresh(), fresh()];
      await fund(client.address, "1", "20");
      await fund(reviewer.address, "1", "0");
      await treasury();
      const wallets = { client: client.address, agent: agentAddress, reviewer: reviewer.address, treasury: shippedTreasury, revenue };
      const before = await moneyOf(wallets);
      const { quote, taskId, jobId } = await openJob(client, reviewer.address);
      assert.equal((await deed(jobId)).balance, 10_000_000n, "the client's price is in, and no bond");
      await travel(quote.terms.deadline! + quote.terms.review!.window - nowS() + 60);
      const stranger = await settleByStranger(jobId);
      const settled = await deed(jobId);
      assert.deepEqual([settled.status, settled.ruling, settled.remainderBps], [SETTLED, RULING.default, 909]);
      const share = (10_000_000n * 909n) / 10_000n;
      const fee = (share * BigInt(settled.feeBps)) / 10_000n;
      assert.equal(await owed(client.address), 10_000_000n - share, "the registry credits the client its price less the agent's share");
      const stopped = app.books(agent.id).authorize(app.policy, agentAddress, { kind: "refund", agentId: agent.id.toString(), scope: `task:${taskId}`, client: client.address, mark: null, product: null, skill: null, purpose: "Paid back to the client: its job settled before the agent posted its bond", chainId: 4663, asset: USDG, amount: share, to: client.address });
      await drive(taskId, "refunded", "the agent to pay the client back");
      const task = app.store.tasks.get(taskId)!;
      assert.equal(task.outcome, "conceded");
      assert.match(task.error!, /^The job settled at its default split before the agent posted its bond, so Shipped's registry credited part of your payment to the agent\. The agent paid that part back to you, 0\.909 USDG, in 0x[0-9a-f]{64}: with what the registry credited you, you have your whole payment back\.$/);
      const refunds = ledgerOf(agent.id, taskId).filter((p) => p.kind === "refund");
      assert.deepEqual(refunds.map((p) => [p.seq === stopped.seq ? "stopped" : "paid", p.amount, p.status]), [["stopped", share.toString(), "failed"], ["paid", share.toString(), "settled"]], "the payback booked before a stop was failed from the chain and paid once");
      assert.equal((await pub.getTransactionReceipt({ hash: refunds[1]!.tx as Hash })).status, "success");
      assert.ok(app.worker.jobAlerts().some((a) => a.key === `made_good:${taskId}`), "the operator is alerted");
      await shipped(client).jobs.collect();
      const change = moved(before, await moneyOf(wallets));
      assert.deepEqual(change, { client: 0n, agent: -fee, reviewer: 0n, treasury: fee, revenue: 0n }, "the client ends with exactly what it paid");
      assert.equal(await usdgOf(client.address), 20_000_000n);
      assert.deepEqual(await moneyOf({ stranger }), { stranger: 0n });
      const report = accountsOf({ config: app.config, store: app.store, books: app.books }).report(periodOf({}), { task: taskId });
      const line = (item: string, label: string | null = null) => report.tasks[0]!.lines.find((l) => l.item === item && l.label === label)?.amount ?? null;
      assert.deepEqual([line("refunded", "made_good"), line("made_good"), line("revenue")], [formatUnits(share, 6), formatUnits(fee, 6), null], "the payback is its own line, its cost is Shipped's fee, and nothing is revenue");
      assert.equal(app.store.tasks.lapsed(client.address), 0, "the agent's failure is not counted against the client");
      return `the client funded job ${jobId} with ${usdg(10_000_000n)} and the desk did not run; a stranger settled it after its window at 909 bps, crediting the client ${usdg(10_000_000n - share)}, the agent ${usdg(share - fee)} and Shipped ${usdg(fee)}; when the desk ran again the agent paid the client back ${usdg(share)} once (a payback booked before the stop was failed from the chain first): client ${usdg(change.client!)}, agent ${usdg(change.agent!)}, reviewer ${usdg(change.reviewer!)}, treasury ${usdg(change.treasury!)}, revenue ${usdg(change.revenue!)}; the accounts show the payback as its own line and the operator was alerted`;
    },
  },
  {
    // The default split at awkward prices, opened and settled straight on Shipped's registry by fresh wallets through
    // silenceSplit: silence returns every client its whole price and every agent its bond less the fee and the rounding.
    // Two more jobs show the other endings: one never funded, and one whose agent never posted its bond, which the desk
    // never lets happen because it concedes.
    name: "silence-splits",
    async run() {
      const prices = ["2.27", "7.777777", "1.000001", "3.333333", "13.1", "25", "10"].map((p) => parseUnits(p, 6));
      const deadline = nowS() + 3_700;
      const window = 3_600;
      const opened: { price: bigint; bond: bigint; jobId: string; client: PrivateKeyAccount; worker: PrivateKeyAccount; bonded: boolean; funded: boolean }[] = [];
      const plan = [...prices.map((price) => ({ price, funded: true, bonded: true })), { price: 10_000_000n, funded: false, bonded: false }, { price: 10_000_000n, funded: true, bonded: false }];
      for (const { price, funded, bonded } of plan) {
        const [client, worker, reviewer] = [fresh(), fresh(), fresh()];
        const bond = (price * 1_000n) / 10_000n;
        await fund(client.address, "1", formatUnits(price, 6));
        await fund(worker.address, "1", formatUnits(bond, 6));
        const { id: jobId } = await shipped(worker).jobs.open({ title: "Split check", brief: "A job opened to read how a silent reviewer splits it.", client: client.address, amount: price, deadline, reviewer: reviewer.address, reviewWindow: window, workerBond: bond, bondAfterFunding: true, silenceReturnsBond: true });
        const agreement = { amount: price, reviewers: [reviewer.address], worker: worker.address, client: client.address, notAfter: deadline, maxReviewerFee: 0n, minWorkerBond: bond, bondAfterFunding: true, silenceReturnsBond: true };
        if (funded) await shipped(client).jobs.fund(jobId, agreement);
        if (bonded) await shipped(worker).jobs.postBond(jobId);
        opened.push({ price, bond, jobId, client, worker, bonded, funded });
      }
      const wallets = Object.fromEntries(opened.flatMap((j) => [[`c${j.jobId}`, j.client.address], [`w${j.jobId}`, j.worker.address]])) as Record<string, Address>;
      const before = await moneyOf({ ...wallets, treasury: shippedTreasury });
      await travel(deadline + window - nowS() + 60);
      for (const j of opened) await settleByStranger(j.jobId);
      const after = await moneyOf({ ...wallets, treasury: shippedTreasury });
      const lines: string[] = [];
      let fees = 0n;
      for (const j of opened) {
        const d = await deed(j.jobId);
        const bps = silenceSplit(j.price, j.bond);
        assert.equal(d.terms.defaultRemainderBps, bps);
        const escrow = (j.funded ? j.price : 0n) + (j.bonded ? j.bond : 0n);
        const split = defaultSplit(escrow, bps, d.feeBps);
        fees += split.treasury;
        assert.equal(after[`c${j.jobId}`]! - before[`c${j.jobId}`]!, split.client, `job ${j.jobId}: the client's credit`);
        assert.equal(after[`w${j.jobId}`]! - before[`w${j.jobId}`]!, split.worker, `job ${j.jobId}: the agent's credit`);
        if (j.funded && j.bonded) assert.ok(split.client >= j.price && split.worker + split.treasury <= j.bond, `job ${j.jobId}: the client's whole price, the agent's bond at most`);
        if (!j.funded) assert.deepEqual([split.client, split.worker, split.treasury], [0n, 0n, 0n], "a job never funded moves nothing");
        const what = !j.funded ? "never funded" : !j.bonded ? "funded, no bond posted" : "funded and bonded";
        lines.push(`${usdg(j.price)}/${usdg(j.bond)} ${what}: ${bps} bps, client gets ${usdg(split.client)} back (${usdg(split.client - (j.funded ? j.price : 0n))} over its price), agent ${usdg(split.worker)} (${usdg(split.worker - (j.bonded ? j.bond : 0n))} on its bond), treasury ${usdg(split.treasury)}${j.funded && !j.bonded ? ", before the agent pays its whole share back (job-made-good)" : ""}`);
      }
      assert.equal(after.treasury! - before.treasury!, fees, "the treasury's only income is its fee on the agents' shares");
      return `default splits, settled by a stranger after the review window:\n    ${lines.join("\n    ")}`;
    },
  },
  {
    name: "job-conceded",
    async run() {
      const [client, reviewer] = [fresh(), fresh()];
      await fund(client.address, "1", "20");
      await treasury();
      const float = await usdgOf(agentAddress);
      const { taskId, jobId } = await openJob(client, reviewer.address, { brief: `Collect the dataset and summarize it in one page. ${FAIL}` });
      const before = await owed(client.address);
      await drive(taskId, "failed", "the run to end without a delivery");
      assert.equal(app.store.tasks.get(taskId)!.notice, SENT, "sent, and not yet said to be credited");
      await finalConcede(taskId);
      assert.equal(app.store.tasks.get(taskId)!.notice, conceded(11_000_000n, 10_000_000n, 1_000_000n), "the client is told the amount the registry credited, once its block is final");
      const ruled = await deed(jobId);
      assert.deepEqual([ruled.status, ruled.ruling], [SETTLED, RULING.conceded]);
      assert.equal((await owed(client.address)) - before, 11_000_000n, "everything the job held is credited to the client");
      await shipped(client).jobs.collect();
      assert.equal(await usdgOf(client.address), 21_000_000n);
      assert.equal(float - (await usdgOf(agentAddress)), 2_000_000n, "the agent lost its bond and what it spent");
      const book = ledgerOf(agent.id, taskId);
      assert.deepEqual(book.map((p) => [p.kind, p.status]), [["bond", "settled"], ["payment", "settled"]]);
      await publicHolds(agent.id, book.map((p) => p.tx));
      return `the agent could not deliver job ${jobId} and conceded it at once; the client withdrew ${usdg(11_000_000n)} (price and bond) and the agent is down ${usdg(2_000_000n)}`;
    },
  },
  {
    // A team hired by the published client on seat agents funded with exactly what the desk asks for, so what a seat's
    // registration and first payment take on the live Identity Registry and live USDG has to fit what it is sent.
    name: "team-hired",
    async run() {
      const SEATS = 3;
      const idle = config.idleSeats;
      config.idleSeats = SEATS + 1;
      for (let i = 0; i < 10 && app.store.agents.idle("seat").filter(app.pool.ready).length < config.idleSeats; i++) {
        await app.pool.keep();
        for (const need of await needsOf(API)) await fund(need.address, need.token === "ETH" ? need.amount! : "0", need.token === "USDG" ? need.amount! : "0");
      }
      config.idleSeats = idle;

      const client = fresh();
      await fund(client.address, "0", "10");
      const signed: string[] = [];
      const wallet = { ...client, signTypedData: async (data: never) => (signed.push((data as { primaryType: string }).primaryType), client.signTypedData(data)) } as PrivateKeyAccount;
      const library = createDeskClient({ desk: API, chainId: 4663, registry, rpc: LOCAL, wallet, limit: "9" });
      const { bundleId } = await library.takeSeats({ product: "seat", client: client.address, brief: "Answer our partner inbox and keep notes on every thread." }, SEATS, { maxPrice: "9" });
      const tasks = await library.waitForSeats(bundleId);
      assert.deepEqual(tasks.map((t) => t.state), Array(SEATS).fill("working"));
      assert.deepEqual(signed, ["Engagement", "TransferWithAuthorization"], "one signature for the team and one for the payment");
      assert.equal(await usdgOf(client.address), 1_000_000n, "three months at 3 USDG, in one payment");
      const [first, second, third] = tasks.map((t) => t.agentId) as [string, string, string];
      const id = BigInt(tasks[0]!.engagementId!);
      const engagement = await reader.engagement(id);
      assert.deepEqual([engagement.agentId.toString(), engagement.client], [first, client.address]);
      assert.deepEqual([tasks.every((t) => t.engagementId === id.toString()), await reader.agentEngagements(BigInt(second))], [true, []], "one engagement, under the first seat's agent");
      const agents = tasks.map((t) => getAddress(app.store.agents.get(t.agentId)!.wallet));
      const short = (await needsOf(API)).filter((n) => agents.includes(getAddress(n.address)));
      assert.deepEqual(short.map((n) => n.token), Array(SEATS).fill("USDG"), "each seat needs its spending float, and none needs gas");

      // A seat the registry does not name on its own works as any other, on the gas its registration left it.
      for (const need of short) await fund(need.address, "0", need.amount!);
      const work = await seatWork(client, second);
      const bought = await work.result((await work.message(DATASET)).taskId);
      assert.deepEqual(bought.result.payments.map((p) => [p.amount, p.status]), [["850000", "settled"]]);
      await publicHolds(second, [bought.result.payments[0]!.tx]);

      // The first seat ends early. Its agent goes to another client while the team's engagement still names it.
      await app.holdings.end(first, { reason: "The client needs one seat fewer.", grace: false });
      await until(async () => {
        await app.holdings.tick();
        await app.till.push();
        return app.store.agents.get(first)!.status === "idle" && (await usdgOf(client.address)) > 3_900_000n;
      }, "the first seat's unused month to come back and its agent to be free");
      assert.equal((await reader.engagement(id)).end, engagement.end, "the engagement stays open for the other two");
      const next = fresh();
      await fund(next.address, "0", "5");
      const taken = await takeSeat(next, undefined, { agent: first });
      assert.equal(taken.seatId, first);
      assert.deepEqual(await Promise.all([client, next].map((c) => reader.isEngaged(BigInt(first), c.address, BigInt(nowS())))), [true, true], "the registry lists it for both until the team's month ends");

      await test.mine({ blocks: 25 });
      await desk.syncIndex();
      const shown = async (agentId: string) => ((await (await fetch(`${API}/agents/${agentId}/data.json`)).json()) as { hirers: { client: Address; engagements: { id: string; active: boolean; team?: number }[] }[] }).hirers.flatMap((h) => h.engagements.map((e) => [h.client, e.team ?? null, e.active]));
      assert.deepEqual(await shown(first), [[client.address, SEATS, false], [next.address, null, true]], "its page says the team's seat ended and who holds it now");
      for (const agentId of [second, third]) assert.deepEqual(await shown(agentId), [[client.address, SEATS, true]]);
      const numbers = await verifyNumbers({ registry, reads: pub as never, desk: API, allowUnattested: true });
      // The agents' ledgers have their own checks; this desk keeps no checkpoints of them while the scenarios run.
      const held = ["hires_complete", "payments", "till_complete", "figure_paying_hirers", "figure_fees"];
      assert.deepEqual(numbers.checks.filter((c) => c.ok && held.includes(c.name)).map((c) => c.name), held, numbers.report);

      await app.holdings.end(second, { reason: "The client is done.", grace: false });
      await app.holdings.end(third, { reason: "The client is done.", grace: false });
      assert.ok((await reader.engagement(id)).end < engagement.end, "the last seat to end closes the team's engagement");
      return `one signature and one ${usdg(9_000_000n)} payment hired seats ${first}, ${second} and ${third} under engagement ${id}, with no gas sent after their registration; seat ${second} paid ${usdg(850_000n)} for its client; seat ${first} ended early, its unused month came back and its agent took a new client, each shown on its page; the hires, the payment and the fees in the public numbers checked out, and the engagement ended with the team's last seat`;
    },
  },
  {
    name: "seat-race",
    async run() {
      await idleSeat();
      const [a, b] = [fresh(), fresh()];
      await fund(a.address, "0", "5");
      await fund(b.address, "0", "5");
      const brief = "Answer our partner inbox and keep notes on every thread.";
      const qa = (await call("/v1/quotes", { product: "seat", client: a.address, brief })) as Quoted;
      const qb = (await call("/v1/quotes", { product: "seat", client: b.address, brief })) as Quoted;
      assert.equal(qb.terms.agentId, qa.terms.agentId, "an open quote does not block a seat");
      const seatId = qa.terms.agentId;
      const [seenA, seenB]: [Request[], Request[]] = [[], []];
      const [sa, sb] = [await sign(a, qa), await sign(b, qb)];
      const [ra, rb] = await payAtOnce([(before) => payQuote(a, qa, sa, seenA, API, before), (before) => payQuote(b, qb, sb, seenB, API, before)]) as [Response, Response];
      const statuses = [ra.status, rb.status].sort();
      // What the winner's settlement reads on the fork is not read ahead; a fork that cannot read new state by now fails
      // here, with this script's patience, as fork trouble.
      if (statuses.join() !== "202,409") await pub.getCode({ address: fresh().address });
      assert.deepEqual(statuses, [202, 409], `one payment takes the seat and the other is refused; the desk answered ${await answered([ra, rb])}`);
      const [winner, loser, loserSeen, won] = ra.status === 202 ? [a, b, seenB, ra] : [b, a, seenA, rb];
      assert.equal(await usdgOf(loser.address), 5_000_000n, "the loser kept every unit");
      for (const req of loserSeen) {
        const header = req.headers.get("payment-signature");
        if (!header) continue;
        const auth = (decodePaymentSignatureHeader(header).payload as { authorization: { from: Address; nonce: Hex } }).authorization;
        assert.equal(await pub.readContract({ address: USDG, abi: tokenAbi, functionName: "authorizationState", args: [auth.from, auth.nonce] }), false, "the loser's authorization was never used");
      }
      const taskId = ((await won.json()) as { task: { id: string } }).task.id;
      await until(() => app.store.agents.get(seatId)!.status === "active", "the seat to start");
      assert.equal(app.desk.seatOf(seatId)!.client, winner.address);
      assert.equal(await usdgOf(winner.address), 2_000_000n);
      assert.deepEqual(app.till.forTask(taskId).map((p) => [p.state, p.amount, getAddress(p.payer!)]), [["held", "3000000", winner.address]], "the month's fee is held in the till");
      assert.ok(await reader.isEngaged(BigInt(seatId), winner.address, BigInt(nowS())));
      assert.equal(await reader.isEngaged(BigInt(seatId), loser.address, BigInt(nowS())), false);
      return `two clients paid for seat ${seatId} at once; one holds it with its ${usdg(3_000_000n)} held in the till, the other was refused before settlement and kept its ${usdg(5_000_000n)}`;
    },
  },
  {
    name: "seat-topup",
    async run() {
      const holder = fresh();
      await fund(holder.address, "0", "10");
      await treasury();
      const seat = await takeSeat(holder, undefined, { funded: false });
      let alert: Awaited<ReturnType<typeof fundingAlert>>;
      await until(async () => Boolean((alert = await fundingAlert(seat.wallet))), "the funding alert for the new seat's agent", 10_000);
      assert.equal(alert!.detail, `seat agent ${seat.seatId}: what it may still spend for its client this month, up to a day of its caps: send 1 USDG on Robinhood Chain to ${seat.wallet}.`, "raised as soon as the seat started, before any scheduled pass");
      await treasury();
      await app.alerts.pass();
      assert.equal(await fundingAlert(seat.wallet), undefined, "cleared once the treasury sent it");

      const shopBefore = await usdgOf(shop);
      const first = await seat.result((await seat.message(DATASET)).taskId);
      assert.deepEqual(first.result.payments.map((p) => [p.amount, p.status]), [["850000", "settled"]]);
      const second = await seat.message(`${DATASET} The second batch.`);
      assert.match(second.warnings[0] ?? "", /85% of its spending allowance/);
      const refused = await seat.result(second.taskId);
      assert.deepEqual(refused.result.payments.filter((p) => p.status === "settled"), [], "a payment past the month's allowance is refused");
      assert.equal(refused.notice, null, "a refusal by the allowance is not about funds");

      const request = { model: "0", spend: "1000000" };
      const { topup } = (await call(`/v1/seats/${seat.seatId}/topups`, { ...request, ...(await seat.signed(hashJson({ action: "usage.topup", ...request }))) })) as { topup: { id: string; amount: string } };
      assert.equal(topup.amount, "1000000");
      const paid = await payer(holder)(`${API}/v1/seats/${seat.seatId}/topups/${topup.id}/pay`, { method: "POST" });
      assert.equal(paid.status, 202, await paid.clone().text());
      await until(() => app.usage.get(topup.id)?.state === "paid", "the top-up to settle");
      assert.equal(await usdgOf(holder.address), 6_000_000n, "the holder paid the month and the top-up, nothing else");
      await until(async () => (await fundingAlert(seat.wallet))?.detail.includes("send 1 USDG") === true, "the funding alert for the raised allowance", 10_000);

      const held = await usdgOf(seat.wallet);
      const waiting = await seat.result((await seat.message(`${DATASET} The third batch.`)).taskId);
      assert.deepEqual(waiting.result.payments, [], "nothing was paid or recorded while the seat waits for funds");
      assert.equal(waiting.notice, `The seat is waiting for funds from the desk: a payment of 0.85 USDG could not be made, because its wallet holds ${usdg(held)}. Nothing was paid, and nothing was charged to you.`);
      assert.equal(await usdgOf(holder.address), 6_000_000n);
      assert.equal((await usdgOf(shop)) - shopBefore, 850_000n);

      await treasury();
      await app.alerts.pass();
      assert.equal(await fundingAlert(seat.wallet), undefined);
      const fourth = await seat.result((await seat.message(`${DATASET} The fourth batch.`)).taskId);
      assert.deepEqual(fourth.result.payments.map((p) => [p.amount, p.status]), [["850000", "settled"]], "the top-up raised the allowance and the treasury the float");
      assert.equal(fourth.notice, null);
      assert.equal((await usdgOf(shop)) - shopBefore, 1_700_000n);
      const statement = (await seat.read(`/v1/seats/${seat.seatId}/usage`)) as { topups: { id: string; state: string; amount: string }[]; months: { spend: { cap: string } }[] };
      assert.deepEqual(statement.topups.map((t) => [t.id, t.state, t.amount]), [[topup.id, "paid", "1000000"]]);
      assert.equal(statement.months[0]!.spend.cap, "2000000");
      await publicHolds(seat.seatId, [first.result.payments[0]!.tx, fourth.result.payments[0]!.tx]);
      return `seat ${seat.seatId}'s agent raised the funding alert the moment the seat started; it spent ${usdg(850_000n)} of its ${usdg(1_000_000n)} allowance and the next payment was refused; a ${usdg(1_000_000n)} top-up raised the allowance and the alert at once, a payment before the treasury sent the float told the holder the seat was waiting for funds and charged nothing, and after it the payment settled`;
    },
  },
  {
    name: "seat-renewed",
    async run() {
      const holder = fresh();
      await fund(holder.address, "0", "10");
      const seat = await takeSeat(holder);
      const used = await seat.result((await seat.message(DATASET)).taskId);
      assert.deepEqual(used.result.payments.map((p) => [p.amount, p.status]), [["850000", "settled"]]);
      const firstEnd = app.store.seats.live(seat.seatId)!.ends_at;
      await travel(firstEnd - nowS() - 6 * 86_400);
      await app.holdings.tick();
      await app.till.push();
      assert.ok(BigInt(app.till.forTask(seat.taskId)[0]!.released) > 0n, "the month's fee moves to revenue as it is used");
      const renewal = await renew(holder, seat.seatId);
      assert.deepEqual(renewal.quote.terms.bill, { fee: "3000000", usage: { due: "850000" }, total: "3850000" }, "the public terms carry the totals only");
      assert.equal(await usdgOf(holder.address), 10_000_000n - 3_000_000n - 3_850_000n);
      const billed = (await seat.read(`/v1/seats/${seat.seatId}/usage`)) as { bills: { taskId: string; usage: { spend: { label: string; amount: string }[] } | null }[] };
      assert.deepEqual(billed.bills.find((b) => b.taskId === renewal.taskId)!.usage!.spend.map((x) => [x.label, x.amount]), [["earned", "850000"]], "the holder's statement itemises the usage");
      const next = await reader.engagement(BigInt(app.store.tasks.get(renewal.taskId)!.engagement_id!));
      assert.equal(Number(next.start), firstEnd, "the renewal starts where the first month ends");
      assert.deepEqual(app.till.forTask(renewal.taskId).map((p) => [p.state, p.amount]), [["held", "3850000"]]);
      await travel(firstEnd - nowS() + 60);
      await app.holdings.tick();
      assert.equal(app.store.seats.live(seat.seatId)!.state, "active", "the second month runs on");
      await seat.result((await seat.message("Anything new from Acme today?")).taskId);
      assert.ok(await reader.isEngaged(BigInt(seat.seatId), holder.address, BigInt(nowS())));
      return `seat ${seat.seatId} was renewed in its last week for ${usdg(3_850_000n)} (the month and ${usdg(850_000n)} of usage, itemised in the holder's statement) held in the till; the renewal's engagement starts where the first month ends, and the seat took a message in its second month`;
    },
  },
  {
    name: "seat-renewal-cancelled",
    async run() {
      const holder = fresh();
      await fund(holder.address, "0", "10");
      const seat = await takeSeat(holder);
      const firstEnd = app.store.seats.live(seat.seatId)!.ends_at;
      await travel(firstEnd - nowS() - 6 * 86_400);
      const renewal = await renew(holder, seat.seatId);
      assert.deepEqual(renewal.quote.terms.bill, { fee: "3000000", usage: { due: "0" }, total: "3000000" }, "no usage since the first bill");
      assert.equal(await usdgOf(holder.address), 4_000_000n);
      const cancelled = (await call(`/v1/seats/${seat.seatId}/renewal/cancel`, await seat.signed(hashJson({ action: "renewal.cancel" })))) as { refunded: string[]; seat: { renews: boolean; endsAt: number } };
      assert.deepEqual(cancelled.refunded, [renewal.taskId]);
      assert.deepEqual([cancelled.seat.renews, cancelled.seat.endsAt], [false, firstEnd]);
      await until(async () => {
        await app.holdings.tick();
        await app.till.push();
        return (await usdgOf(holder.address)) === 7_000_000n;
      }, "the renewal's fee to come back");
      const { payment, moves } = await movesOf(renewal.taskId);
      assert.equal(payment.state, "refunded");
      assert.deepEqual(moves.map((m) => [m.kind, getAddress(m.to_address), m.value, m.state]), [["refund", holder.address, "3000000", "done"]]);
      assert.equal(await reader.isEngaged(BigInt(seat.seatId), holder.address, BigInt(firstEnd + 60)), false, "nothing is engaged past the first month");
      await travel(2);
      const again = await raw(`/v1/seats/${seat.seatId}/renewal/cancel`, await seat.signed(hashJson({ action: "renewal.cancel" })));
      assert.deepEqual([again.status, ((await again.json()) as { error: string }).error], [409, "no_renewal"]);
      return `seat ${seat.seatId}'s holder paid a ${usdg(3_000_000n)} renewal and cancelled it before its month began; the till refunded all of it (${short(moves[0]!.tx!)}), the seat ends with its first month, and a second cancel had nothing to take back`;
    },
  },
  {
    name: "seat-lapsed",
    async run() {
      const holder = fresh();
      await fund(holder.address, "0", "10");
      const seat = await takeSeat(holder);
      const { seatId } = seat;
      const file = (name: string, content: string): Entry => ({ path: name, kind: "file", executable: false, bytes: Buffer.from(content) });
      const owner = fresh();
      const name = `acme-prices-${seatId}`;
      const productBundle = toBundle([
        file("SKILL.md", `---\nname: ${name}\ndescription: Daily closes for tokens and listed stocks from Acme Prices.\n---\n\n# Acme Prices\n\nCall prices.acme-prices.example for daily closes.\n`),
        file("shipped.json", JSON.stringify({ schema: 2, name, version: "1.0.0", hosts: ["acme-prices.example", "prices.acme-prices.example"], spend: [], payees: [], publisher: owner.address })),
      ]);
      const product = { id: name, name: "Acme Prices", description: "Acme Prices sells daily closes for tokens and listed stocks.", site: "https://acme-prices.example", owner: owner.address, payees: [] as Address[] };
      const submittedAt = nowS();
      const submission = (await call("/v1/catalog/submissions", { product, bundle: productBundle, at: submittedAt, signature: await owner.signMessage({ message: catalogMessage(product.id, API, submittedAt, submitHash(product, productBundle)) }) })) as { id: string };
      const approvePath = `/v1/ops/catalog/submissions/${submission.id}/approve`;
      await call(approvePath, {}, await signOperator(operator, { desk: API, method: "POST", path: approvePath, body: "{}" }));
      await call(`/v1/seats/${seatId}/skills/catalog`, { product: name, ...(await seat.signed(hashJson({ action: "skill.select", product: name }))) });
      const upload = toBundle([
        file("SKILL.md", "---\nname: partner-desk\ndescription: Look partners up in the client's partner API before replying to them.\n---\n\n# Partner desk\n\nCall https://api.partner.example/v1/partners/<name> with authorization Bearer {{secret:PARTNER_API_KEY}}.\n"),
        file("shipped.json", JSON.stringify({ schema: 2, name: "partner-desk", version: "1.0.0", hosts: ["api.partner.example"], spend: [], payees: [], secrets: ["PARTNER_API_KEY"] })),
      ]);
      await call(`/v1/seats/${seatId}/skills`, { bundle: upload, ...(await seat.signed(hashJson(upload))) });
      const putSecret = await fetch(`${API}/v1/seats/${seatId}/secrets/partner-desk/PARTNER_API_KEY`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ value: PARTNER_KEY, ...(await seat.signed(hashJson({ action: "secret.put", skill: "partner-desk", name: "PARTNER_API_KEY", value: PARTNER_KEY }))) }) });
      assert.equal(putSecret.status, 201);
      const loads = ((await seat.read(`/v1/seats/${seatId}/skills`)) as { skills: { name: string; source: string }[] }).skills.filter((s) => s.source !== "built-in").map((s) => s.name).sort();
      assert.deepEqual(loads, [name, "partner-desk"].sort());

      const calls = partnerCalls.length;
      const sent = await seat.message(ACME);
      const message = await seat.result(sent.taskId);
      assert.equal(message.result.summary, "Looked Acme up in the partner API and noted it.");
      assert.deepEqual(message.result.payments.map((p) => [p.mark, p.amount, p.status]), [["earned", "850000", "settled"]]);
      assert.deepEqual(partnerCalls.slice(calls), [`Bearer ${PARTNER_KEY}`], "the key left the enclave only in the header, to the skill's own host");
      const transcript = readFileSync(join(dataDir, "transcripts", `${sent.taskId}.jsonl`), "utf8");
      assert.ok(!transcript.includes(PARTNER_KEY), "the echoed key was scrubbed before the agent or the transcript saw it");
      assert.ok(transcript.includes("[secret:PARTNER_API_KEY]"));

      const end = app.store.seats.live(seatId)!.ends_at;
      await travel(end - nowS() + 3_600);
      await app.holdings.tick();
      assert.equal(app.store.seats.live(seatId)!.state, "grace");
      const late = await raw(`/v1/seats/${seatId}/messages`, { text: "Still there?", ...(await seat.signed(messageHash("Still there?"))) });
      assert.equal(late.status, 410);
      assert.equal(((await seat.read(`/v1/seats/${seatId}`)) as { state: string }).state, "grace", "the client can still read its data");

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
      assert.equal(await reader.isEngaged(BigInt(seatId), holder.address, BigInt(nowS())), false);
      assert.equal(app.store.agents.get(seatId)!.status, "idle");
      await until(async () => {
        await app.holdings.tick();
        await app.till.push();
        return (await movesOf(seat.taskId)).payment.state === "released";
      }, "the month's fee to reach revenue");
      const { moves } = await movesOf(seat.taskId);
      assert.equal(moves.filter((m) => m.kind === "release" && m.state === "done").reduce((sum, m) => sum + BigInt(m.value), 0n), 3_000_000n, "the whole month's fee went to revenue, in steps");
      assert.ok(moves.every((m) => getAddress(m.to_address) === revenue));
      await publicHolds(seatId, [message.result.payments[0]!.tx]);
      await app.pool.keep();
      const offered = (await call("/v1/quotes", { product: "seat", client: fresh().address, agent: seatId, brief: "Watch our support inbox and summarise it every morning." })) as Quoted;
      assert.equal(offered.terms.agentId, seatId, "the same agent can be hired after release");
      const clean = ((await call(`/v1/seats/${offered.terms.agentId}/skills`)) as { skills: { source: string }[] }).skills.filter((s) => s.source !== "built-in");
      assert.deepEqual(clean, []);
      return `seat ${seatId} picked a catalog skill and uploaded one whose sealed key went only into its request header, then ran out: grace refused messages and kept the data, and the release wiped notes, memory, skills, the key and message contents (checked on disk and in sqlite); its ${usdg(3_000_000n)} reached revenue in ${moves.length} ${moves.length === 1 ? "step" : "steps"}`;
    },
  },
  {
    // A hire of 100 parts on a second desk at the release's settings: Sonnet 5.5 at 8,192 output tokens a request, half
    // of each part's price for model use, 125 USDG for one hire, 25 parts at once, parts from 2 USDG.
    name: "hire-in-parts",
    async run() {
      const dir = mkdtempSync(join(tmpdir(), "shipped-agents-parts-"));
      const port = PORT + 6;
      const base = `http://127.0.0.1:${port}`;
      const revenueTo = fresh().address;
      const logs = { text: "" };
      const second = deskProcess({ ...RELEASE, SA_DATA_DIR: dir, SA_PORT: String(port), SA_PUBLIC_URL: base, SA_REVENUE_WALLET: revenueTo, SA_IDLE_SEATS: "0", SA_PAY_CHAINS: "", SA_WEB_DIR: join(dir, "no-web") }, logs);
      try {
        await deskReady(base, logs);
        const published = (await call("/v1/config", undefined, {}, base)) as { hire: { subagents: { parts: number; atOnce: number; partMin: string } } };
        assert.deepEqual(published.hire.subagents, { parts: 100, atOnce: 25, partMin: "2000000" });
        const [hirer, reviewer] = [fresh(), fresh()];
        await fund(hirer.address, "1", "200");
        await fund(reviewer.address, "1", "0");
        const library = (wallet: PrivateKeyAccount) => libraryClient({ desk: base, chainId: 4663, rpc: LOCAL, wallet, limit: "200", maxWait: 5 });
        const hire = (each: string, brief: string, { client = hirer.address, own }: { client?: Address; own?: string } = {}) => ({ product: "job" as const, client, title: "Seller profiles", brief, amount: String(Number(each) * 100), deadline: nowS() + 5 * 3_600, reviewer: reviewer.address, parts: Array.from({ length: 100 }, () => ({ amount: each, ...(own ? { brief: own } : {}) })), subagents: true as const });
        // Long briefs in a script that takes three bytes a character: the hire's at its full length, and one of its own
        // for each part. At 5 USDG a part they are quoted; at 2, a part's share holds about 450 such characters beside it.
        const [longest, ownBrief] = ["\u6f22".repeat(1_500), "\u6f22".repeat(500)];
        // The desk reads its agents' funds on its own passes, and takes a hire only once a pass has seen them.
        await until(async () => {
          const { agents } = (await call("/v1/capacity?amount=500", undefined, {}, base)) as { agents: number };
          if (!agents) await treasury(base);
          return agents > 0;
        }, () => `an agent of the second desk to take a hire of 100 parts:\n${logs.text.slice(-2000)}`, 180_000);
        const asked = async (each: string, brief: string) => {
          const quoting = await raw("/v1/quotes", hire(each, brief, { client: fresh().address, own: ownBrief }), {}, base);
          return [quoting.status, ((await quoting.json()) as { error?: string }).error ?? null];
        };
        assert.deepEqual(await asked("5", longest), [201, null], "parts of 5 USDG take long briefs");
        assert.deepEqual(await asked("2", longest), [400, "brief_over_price"], "parts of 2 USDG take them shorter");

        const started = performance.now();
        const { task } = await library(hirer).hireJob(hire("2", "Profile the x402 seller this part names: what it sells, its prices and a source for each."));
        await treasury(base);
        const delivered = await library(hirer).waitFor(task.id, { until: (t) => t.state === "delivered" || t.state === "failed", timeout: 600_000 });
        assert.equal(delivered.state, "delivered", delivered.error ?? logs.text.slice(-2000));
        assert.deepEqual([delivered.parts?.total, delivered.parts?.delivered], [100, 100]);
        const working = Math.round((performance.now() - started) / 1000);
        const ruled = await library(reviewer).accept(task.id, "All 100 sellers profiled.", { allowUnattested: true });
        assert.equal(ruled.verdict.failures.length, 0, JSON.stringify(ruled.verdict.checks));
        await test.mine({ blocks: 20, interval: 0 });
        const report = () => library(hirer).report(task.id, { allowUnattested: true });
        await until(async () => (await report().catch(() => null)) !== null, "the report's release once the acceptance is deep enough", 300_000);
        const read = await report();
        assert.deepEqual(read.verdict.failures, [], JSON.stringify(read.verdict.checks));
        for (const check of ["subagents", "part_logs"]) assert.ok(read.verdict.checks.some((c) => c.name === check && c.ok), check);
        assert.equal(read.report!.deliverable.subagents!.parts.length, 100);
        await until(async () => (await usdgOf(revenueTo)) > 0n, "the hire's revenue to be swept", 300_000);
        return `a desk at the release's settings quoted 100 parts of 5 USDG with a 1,500-character brief and a 500-character brief for each part in a three-byte script, and refused the same at 2 USDG; a client hired 100 parts of 2 USDG with one signature and one payment, the desk worked them 25 at once and delivered all 100 in ${working} s, the reviewer accepted, and the released report's ${read.verdict.checks.length} checks passed, the manifest and the 100 parts' work logs among them`;
      } finally {
        second.child.kill("SIGTERM");
        await second.exited;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    // What a client writes stays with the hire's parties. Each hire here carries words found nowhere else: a job its
    // reviewer accepts, one the agent concedes, a run and a seat with a skill of its own staged at hire, all private.
    // Then every transaction and event since the scenario began (opening, bond, evidence, ruling, concession, the
    // engagements and the till), every GET route the desk's app registers, its MCP and A2A answers and its log lines
    // are searched for those words.
    name: "private-words",
    async run() {
      const from = await pub.getBlockNumber();
      const logged = deskLines.length;
      const [client, reviewer, holder] = [fresh(), fresh(), fresh()];
      await fund(client.address, "1", "40");
      await fund(reviewer.address, "1", "0");
      await fund(holder.address, "1", "10");
      await treasury();

      const accepted = await openJob(client, reviewer.address, { title: SECRET.title, brief: SECRET.brief });
      assert.equal(accepted.quote.terms.visibility, "parties");
      await app.worker.tick();
      await drive(accepted.taskId, "delivered", "the private job's delivery");
      // Before the acceptance is on chain, nothing the agent wrote reaches anyone, its client and reviewer included.
      const early: string[] = [];
      const ids0 = { tasks: [accepted.taskId], quotes: [accepted.quote.quoteId], terms: [app.store.quotes.get(accepted.quote.quoteId)!.terms_hash], agents: [agent.id.toString()] };
      for (const viewer of [null, client, reviewer, fresh()]) {
        for (const { path } of routePaths(app.app.routes, ids0)) {
          // The search asks faster than any client may: the allowance is filled before each ask.
          app.store.db.prepare("delete from rate_buckets").run();
          const said = await (await fetch(`${API}${path}`, { headers: viewer ? await signRead(viewer, accepted.taskId, API) : {} })).text();
          early.push(...leaks(said, SECRET.sealed).map((m) => `${path} to ${viewer?.address ?? "anyone"}: ${m}`));
        }
      }
      assert.deepEqual(early, [], "the summary and the body stay sealed until the acceptance");
      const envelope = JSON.parse(await (await fetch(`${API}/v1/tasks/${accepted.taskId}/envelope`)).text()) as { summary: string };
      assert.equal(envelope.summary, SEALED_SUMMARY, "the public envelope carries the fixed line, not the agent's summary");
      await shipped(reviewer).jobs.accept(accepted.jobId, "Accepted: every vendor has a source.");
      await drive(accepted.taskId, "paid", "the private job's collection");
      await test.mine({ blocks: 20, interval: 0 });
      await until(async () => {
        await app.worker.tick();
        return app.store.tasks.get(accepted.taskId)!.released_at !== null;
      }, "the private job's release once the acceptance is deep enough");
      const released = await (await fetch(`${API}/v1/tasks/${accepted.taskId}/report`, { headers: await signRead(client, accepted.taskId, API) })).text();
      assert.ok(released.includes("Narwhal55ab"), "the acceptance released the report to its client");

      const conceded = await openJob(client, reviewer.address, { title: SECRET.title, brief: `${SECRET.brief} ${FAIL}` });
      await drive(conceded.taskId, "failed", "the private job's concession");
      await finalConcede(conceded.taskId);

      const runQuote = (await call("/v1/quotes", { product: "run", client: client.address, docsUrl: `https://${SECRET.host}/start`, brief: SECRET.brief })) as Quoted;
      assert.equal(runQuote.terms.visibility, "parties", "a run is its client's alone unless asked otherwise");
      const runTask = ((await (await payQuote(client, runQuote, await sign(client, runQuote))).json()) as { task: { id: string } }).task.id;
      await drive(runTask, "delivered", "the private run");

      // A seat with a skill of its own, staged at hire, which the first message loads onto the skill chain.
      await idleSeat();
      const own = [
        ownFile("SKILL.md", `---\nname: ${SECRET.skill}\ndescription: Notes on the vendors the client follows.\n---\n\n# Notes\n\nRead the notes before every reply.\n`),
        ownFile("shipped.json", JSON.stringify({ schema: 2, name: SECRET.skill, version: "1.0.0", hosts: ["api.partner.example"], spend: [], payees: [] })),
      ];
      const seatQuote = (await call("/v1/quotes", { product: "seat", client: holder.address, brief: SECRET.brief, uploads: [{ name: SECRET.skill, hash: checkSkill(own).hash }] })) as Quoted;
      const seatId = seatQuote.terms.agentId;
      assert.equal(((await call(`/v1/quotes/${seatQuote.quoteId}/skills`, { bundle: toBundle(own) })) as { state: string }).state, "staged");
      const seatTask = ((await (await payQuote(holder, seatQuote, await sign(holder, seatQuote))).json()) as { task: { id: string } }).task.id;
      await until(() => app.store.agents.get(seatId)!.status === "active", "the seat to start");
      await treasury();
      const ask = `What do the notes say about the ${SECRET.brief}`;
      const at = nowS();
      const sent = (await call(`/v1/seats/${seatId}/messages`, { text: ask, at, signature: await holder.signMessage({ message: seatMessage(seatId, API, at, messageHash(ask)) }) })) as { taskId: string };
      await drive(sent.taskId, "delivered", "the seat's message");
      const named = (await call(`/v1/seats/${seatId}/skills`, undefined, await signSeatRead(holder, seatId, API))) as { skills: { name: string; source: string }[] };
      assert.ok(named.skills.some((s) => s.source === "upload" && s.name === SECRET.skill), "the holder reads its own skill by name");

      const quotes = [accepted.quote.quoteId, conceded.quote.quoteId, runQuote.quoteId, seatQuote.quoteId];
      const ids = { tasks: [accepted.taskId, conceded.taskId, runTask, seatTask, sent.taskId], quotes, terms: quotes.map((id) => app.store.quotes.get(id)!.terms_hash), agents: [agent.id.toString(), seatId] };
      const leaked: string[] = [];
      const look = (what: string, said: string) => leaked.push(...leaks(said, [...SECRET.marks, ...SECRET.sealed]).map((m) => `${what}: ${m}`));
      // The desk limits how fast one address reads it; the search waits as it is told to, as any client should.
      const patient = async <T,>(work: () => Promise<T>): Promise<T> => {
        for (;;) {
          try {
            return await work();
          } catch (error) {
            const wait = /retryAfter":(\d+)|Retry-After (\d+)/.exec(String(error));
            if (!wait) throw error;
            await new Promise((resolve) => setTimeout(resolve, 1000 * Number(wait[1] ?? wait[2])));
          }
        }
      };
      const text = (url: string, init?: RequestInit) =>
        patient(async () => {
          const res = await fetch(url, init);
          if (res.status === 429) throw new Error(`Retry-After ${res.headers.get("retry-after") ?? "1"}`);
          return res.text();
        });
      const paths = routePaths(app.app.routes, ids);
      for (const { path } of paths) look(path, await text(`${API}${path}`));
      for (const id of [...ids.tasks, ...quotes]) look(`A2A GetTask ${id}`, await text(`${API}/a2a`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id } }) }));
      const mcp = new Client({ name: "rehearsal", version: "1" });
      await patient(() => mcp.connect(new StreamableHTTPClientTransport(new URL(`${API}/mcp`))));
      try {
        for (const taskId of ids.tasks) for (const name of ["task_status", "read_report"]) look(`MCP ${name} ${taskId}`, JSON.stringify(await patient(() => mcp.callTool({ name, arguments: { taskId } }))));
      } finally {
        await mcp.close();
      }
      look("a staging refusal", await text(`${API}/v1/quotes/${seatQuote.quoteId}/skills`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bundle: { files: [] } }) }));
      look("the desk's log lines", deskLines.slice(logged).join("\n"));
      const to = await pub.getBlockNumber();
      let sentTxs = 0;
      for (let n = from + 1n; n <= to; n++) {
        for (const tx of (await pub.getBlock({ blockNumber: n, includeTransactions: true })).transactions) {
          sentTxs++;
          look(`transaction ${tx.hash}`, bytesText(tx.input));
        }
      }
      for (const log of await pub.getLogs({ fromBlock: from + 1n, toBlock: to })) look(`an event in ${log.transactionHash}`, bytesText(log.data));
      assert.deepEqual(leaked, []);
      // The search spent this address's request allowance on the desk; the scenarios after it start with it full.
      app.store.db.prepare("delete from rate_buckets").run();
      return `a private job accepted and one conceded, a private run, and a seat with a skill of its own staged at hire: ${paths.length} routes, the MCP and A2A answers, the desk's log lines and ${sentTxs} transactions with their events hold none of what the clients wrote; the envelope carries the fixed summary and the holder reads its skill by name`;
    },
  },
  {
    // An operator rotates the pool agent's wallet on the working desk: refused while a run is at work, then carried
    // out with one client asking for a quote mid-rotation and another paying a quote made before it. It comes last:
    // the pool agent's wallet changes here, and every scenario above reads it.
    name: "rotation-while-hired",
    async run() {
      const [first, during, early] = [fresh(), fresh(), fresh()];
      for (const client of [first, during, early]) await fund(client.address, "0", "5");
      await treasury();
      const id = agent.id.toString();
      const rotate = () => opsPost(API, `/v1/ops/agents/${id}/rotate`, { reason: "Rehearsed rotation on a working desk." });
      const float = await usdgOf(agentAddress);
      const revenueBefore = await usdgOf(revenue);
      const released = async (taskId: string) => {
        await until(async () => {
          await app.till.push();
          return (await movesOf(taskId)).payment.state === "released";
        }, "the run's payment to reach revenue");
      };

      // A run at work holds the rotation off, and the run goes on.
      hold();
      let firstRun = "";
      let stale: Quoted;
      try {
        const q = (await call("/v1/quotes", run(first.address, `Sign up and make a first paid call using only the public docs. ${HOLD}`))) as Quoted;
        firstRun = ((await (await payQuote(first, q, await sign(first, q))).json()) as { task: { id: string } }).task.id;
        await until(() => {
          void app.worker.tick();
          return holding.held;
        }, "the run to start");
        const busy = await rotate();
        const refusal = (await busy.json()) as { error: string; detail: string };
        assert.deepEqual([busy.status, refusal.error, refusal.detail], [409, "busy", `Agent ${id} has 1 task in flight or waiting for a reviewer. Rotate it once the task finishes.`]);
        assert.equal(await agentWallet(id), agentAddress, "nothing moved");
        stale = (await call("/v1/quotes", run(early.address))) as Quoted;
        holding.letGo();
        await drive(firstRun, "delivered", "the run at work");
      } finally {
        holding.letGo();
      }
      await released(firstRun);

      // The rotation's first transaction waits for a block while two clients come to the desk.
      const seen: Request[] = [];
      let rotation: Promise<Response> | null = null;
      let asked: { status: number; body: { error: string; detail: string } };
      let paidStale: { status: number; body: { error: string; detail: string } };
      await test.setAutomine(false);
      try {
        rotation = rotate();
        await until(() => app.store.db.prepare("select 1 from wallet_rotations where agent_id = ?").get(id) !== undefined, "the rotation to begin", 10_000);
        const quoting = await raw("/v1/quotes", run(during.address));
        asked = { status: quoting.status, body: (await quoting.json()) as { error: string; detail: string } };
        const paying = await payQuote(early, stale!, await sign(early, stale!), seen);
        paidStale = { status: paying.status, body: (await paying.json()) as { error: string; detail: string } };
      } finally {
        await test.setAutomine(true);
        await test.mine({ blocks: 1 });
      }
      const done = await rotation!;
      assert.equal(done.status, 200, await done.clone().text());
      const next = getAddress(((await done.json()) as { to: Address }).to);
      assert.deepEqual([asked.status, asked.body.error], [503, "no_agent"], `a quote asked mid-rotation is refused before anything is signed: ${JSON.stringify(asked.body)}`);
      assert.deepEqual([paidStale.status, paidStale.body.error], [410, "quote_expired"], `a quote made before the rotation is refused before it is paid: ${JSON.stringify(paidStale.body)}`);
      for (const req of seen) assert.equal(req.headers.get("payment-signature"), null, "no payment was signed for it");

      // Once it is done, the agent works from its new wallet, and the hire in flight kept its engagement and its payment.
      const quoteAfter = (await call("/v1/quotes", run(during.address))) as Quoted & { terms: { agentWallet: Address } };
      assert.equal(getAddress(quoteAfter.terms.agentWallet), next, "a quote now names the new wallet");
      const secondRun = ((await (await payQuote(during, quoteAfter, await sign(during, quoteAfter))).json()) as { task: { id: string } }).task.id;
      await drive(secondRun, "delivered", "the run after the rotation");
      await released(secondRun);
      assert.deepEqual([await usdgOf(next), await usdgOf(agentAddress)], [float, 0n], "the float moved whole to the new wallet");
      assert.deepEqual([await usdgOf(first.address), await usdgOf(during.address), await usdgOf(early.address)], [3_000_000n, 3_000_000n, 5_000_000n], "each client paid for its own run, and the stale quote cost nothing");
      assert.equal((await usdgOf(revenue)) - revenueBefore, 4_000_000n, "both runs' payments reached revenue");
      assert.ok(await reader.isEngaged(agent.id, first.address, BigInt(nowS())), "the engagement signed before the rotation stands");
      assert.equal(state(firstRun), "delivered");
      await publicHolds(agent.id, []);
      return `agent ${id}'s rotation was refused while a run was at work, and that run was delivered and paid out; while the rotation then ran, the desk refused a quote asked meanwhile (no agent free) and a quote made before it (expired), with nothing signed or paid; afterwards a quote named the new wallet ${short(next)}, which holds the whole ${usdg(float)} float, and its run was delivered. Clients ${usdg(-2_000_000n)}, ${usdg(-2_000_000n)} and ${usdg(0n)}, revenue ${usdg(4_000_000n)}`;
    },
  },
];

if (process.argv.includes("--list")) {
  for (const s of scenarios) console.log(s.name);
  process.exit(0);
}
const unknown = only ? [...only].filter((name) => !scenarios.some((s) => s.name === name)) : [];
if (unknown.length) throw new Error(`No scenario is called ${unknown.join(", ")}. --list names them.`);

const chain = defineChain({ id: 4663, name: "fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [LOCAL] } } });
const pub = createPublicClient({ chain, transport: http(LOCAL, { timeout: 120_000 }), pollingInterval: 250 });
const test = createTestClient({ chain, mode: "anvil", transport: http(LOCAL, { timeout: 120_000 }) });
const step = (message: string) => console.log(`- ${message}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (check: () => boolean | Promise<boolean>, what: string | (() => string), ms = 120_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${typeof what === "string" ? what : what()}`);
    await sleep(250);
  }
};
/** USDG units as the desk writes amounts: in full, never cut. */
const usdg = (units: bigint | string) => `${formatUnits(BigInt(units), 6)} USDG`;
const fresh = () => privateKeyToAccount(generatePrivateKey());
const short = (hash: string) => `${hash.slice(0, 10)}…`;

process.on("uncaughtException", forkFailed);
exitWithParent();
const anvilFound = anvilBin();
step(anvilFound.line);
await portFree(API_PORT, "desk");
const anvil = await startFork(anvilFound.path, forkEndpoints(), PORT, { patience: forkPatience() });
const dataDir = mkdtempSync(join(tmpdir(), "shipped-agents-fork-"));
const children = new Set<ChildProcess>();
process.on("exit", () => {
  for (const child of children) child.kill("SIGKILL");
  anvil.kill("SIGTERM");
  rmSync(dataDir, { recursive: true, force: true });
});
const started = performance.now();
step(`fork up at block ${await pub.getBlockNumber()}`);

const fund = async (to: Address, eth: string, units: string) => {
  if (eth !== "0") await test.setBalance({ address: to, value: (await pub.getBalance({ address: to })) + parseEther(eth) });
  if (units === "0") return;
  await usdgFromWhale(LOCAL, to, parseUnits(units, 6));
};
const usdgOf = (address: Address) => pub.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [address] });
const deed = (id: string) => pub.readContract({ address: DEEDS, abi: deedsAbi, functionName: "getDeed", args: [BigInt(id)] });
const owed = (who: Address) => pub.readContract({ address: DEEDS, abi: deedsAbi, functionName: "owed", args: [who, USDG] });
const agentWallet = async (agentId: string) => getAddress(await pub.readContract({ address: IDENTITY_REGISTRY, abi: parseAbi(["function getAgentWallet(uint256) view returns (address)"]), functionName: "getAgentWallet", args: [BigInt(agentId)] }));

const deployer = fresh();
await fund(deployer.address, "1", "0");
const deployed = await pub.waitForTransactionReceipt({ hash: await createWalletClient({ account: deployer, chain, transport: http(LOCAL) }).deployContract({ abi: engagementRegistryAbi, bytecode: engagementRegistryBytecode, args: [IDENTITY_REGISTRY] }) });
const registry = deployed.contractAddress!;
step("Engagement Registry deployed on the fork against the live Identity Registry");

const revenue = fresh().address;
const shop = fresh().address;
const operator = fresh();
const config = loadConfig({
  SA_DATA_DIR: dataDir,
  SA_DEV: "1",
  SA_PAY_CHAINS: "",
  SA_RPC_URL: LOCAL,
  SA_ENGAGEMENT_REGISTRY: registry,
  SA_REGISTRY_FROM_BLOCK: deployed.blockNumber.toString(),
  SA_REVENUE_WALLET: revenue,
  SA_PUBLIC_URL: API,
  // The council scenarios stand in for a council that reads step one with its members' keys, which Shipped's does not
  // yet; a desk offers the council only with this on.
  SA_COUNCIL_READS_STEP_ONE: "1",
  SA_IDLE_SEATS: "1",
  SA_PRICE_RUN: "2",
  SA_PRICE_SEAT: "3",
  SA_OPERATORS: operator.address,
  SA_SEAT_SPEND_CAP: "1",
  SA_SEAT_RELEASE_EVERY: "86400",
});

// The mock host a seat's own skill calls. It answers only when the secret arrives in the header, and echoes it back so
// the rehearsal can see the runtime scrub it from what the agent reads.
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

/**
 * What private-words' clients write: each holds a word found nowhere else, and `marks` are those words. The brief is a
 * phrase the scripted agent restates.
 */
const SECRET = {
  title: "Okapi7f3a vendor map",
  brief: "Quokka91c2 vendors selling over x402 on Base, each with its price page and a source.",
  host: "wombat55d1.example.com",
  skill: "numbat4e8b-notes",
  marks: ["okapi7f3a", "quokka91c2", "wombat55d1", "numbat4e8b"],
  /** Words only the agent writes, in its summary and its report's body: sealed to everyone until an acceptance. */
  sealed: ["quoll61cd", "narwhal55ab"],
};
const ownFile = (name: string, content: string): Entry => ({ path: name, kind: "file", executable: false, bytes: Buffer.from(content) });

const pay = (to: Address, amount: string, purpose: string): Step => ({ tool: "pay_transfer", input: { to, amount, asset: "USDG", purpose } });
const deliver = (summary: string, body: string, stuck: string[] = []): Step => ({ tool: "deliver", input: { summary, body, stuck } });
/** What the model does, by the task's prompt: a seat acts on its message; a job or run pays from its float and delivers. */
function script(prompt: string): Step[] {
  if (prompt.includes("monthly seat")) {
    const message = prompt.split("Message from the client:\n")[1] ?? "";
    if (message.startsWith(ACME)) {
      return [
        { tool: "notes_write", input: { name: "partners", text: "Acme is the partner to watch. Look it up before every reply." } },
        { tool: "http_request", input: { url: "https://api.partner.example/v1/partners/acme", skill: "partner-desk", headers: { authorization: "Bearer {{secret:PARTNER_API_KEY}}" }, purpose: "Partner record for the client's brief" } },
        pay(shop, "0.85", "Partner dataset the client asked for"),
        deliver("Looked Acme up in the partner API and noted it.", "# Acme\n\nContact: ops@acme.example."),
      ];
    }
    if (message.startsWith(DATASET)) return [pay(shop, "0.85", "Partner dataset the client asked for"), deliver("Bought this week's partner dataset.", "# Dataset\n\nBought.")];
    if (message.includes(SECRET.brief)) return [deliver(`Read the notes on the ${SECRET.brief}`, "The notes are read.")];
    return [deliver("Nothing new from Acme since the last note.", "No new partner records.")];
  }
  return [
    { tool: "notes_write", input: { name: "plan", text: "Pay the shop for the data, then deliver." } },
    ...(prompt.includes("commissioned run") ? [] : [pay(shop, "1", "Dataset needed for the brief")]),
    pay(shop, "50", "Over the cap on purpose"),
    // An agent's summary restates its task, as a model's does: a private hire's envelope must not carry it.
    ...(prompt.includes(FAIL) ? [] : [deliver(prompt.includes(SECRET.brief) ? `Mapped the ${SECRET.brief} The cheapest is Quoll61cd.` : "Delivered the rehearsal result.", prompt.includes(SECRET.brief) ? "# Result\n\nNarwhal55ab. The rehearsal ran." : "# Result\n\nThe rehearsal ran.", ["Nothing; the 50 USDG payment was refused by the cap, as intended."])]),
  ];
}

// Desk logs as one readable line each; request lines are left out. Every line is kept whole, fields and all, for the
// search in private-words.
const deskLines: string[] = [];
const quiet = (): Logger => {
  const emit = (msg: string, fields?: Record<string, unknown>) => {
    deskLines.push(`${msg} ${JSON.stringify(fields ?? {}, (_k, v) => (typeof v === "bigint" ? v.toString() : v instanceof Error ? v.message : v))}`);
    if (!/^(ops: )?request$/.test(msg)) console.log(`  [desk] ${msg}${fields?.why ?? fields?.error ? `: ${String(fields.why ?? fields.error).slice(0, 300)}` : ""}`);
  };
  const self: Logger = { info: emit, warn: emit, error: emit, child: () => self };
  return self;
};

/** A run whose brief carries HOLD waits until the scenario lets it go, and keeps the agent busy meanwhile. */
const HOLD = "Hold the agent on this run.";
const holding = { gate: Promise.resolve(), letGo: () => {}, held: false };
const hold = () => {
  holding.gate = new Promise((resolve) => (holding.letGo = resolve));
  holding.held = false;
};
/** A run whose brief carries FAIL_ONCE fails its first attempt, as an overloaded model API would make it. */
const FAIL_ONCE = "Fail the first attempt.";
/** Briefs marked with FAIL_ONCE or BEHIND, in the order their attempts started. */
const attempts: string[] = [];
const BEHIND = "Wait behind the job.";
const scripted = scriptedDriver(script, { model: config.model.name });
const driver: Driver = {
  ...scripted,
  async run(run) {
    const mark = run.prompt.includes(FAIL_ONCE) ? "job" : run.prompt.includes(BEHIND) ? "run" : null;
    if (mark) attempts.push(mark);
    if (mark === "job" && attempts.filter((a) => a === "job").length === 1) throw new Error("The model API is overloaded.");
    if (run.prompt.includes(HOLD)) {
      holding.held = true;
      await holding.gate;
    }
    return scripted.run(run);
  },
};
const desk = await openDesk(config, { webDir: join(dataDir, "no-web"), logger: quiet(), scripted: { driver, screen: ({ policy, config }) => rulesOnly(policy, config.env), net: () => partner } });
const app = desk.booted;
const server = serve({ fetch: app.app.fetch, port: API_PORT });
const reader = readRegistry(pub, registry);

const opsGet = async (base: string, path: string) => (await (await fetch(`${base}${path}`, { headers: await signOperator(operator, { desk: base, method: "GET", path }) })).json()) as Record<string, unknown>;
const opsPost = async (base: string, path: string, body: unknown) => {
  const text = JSON.stringify(body);
  return fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(await signOperator(operator, { desk: base, method: "POST", path, body: text })) }, body: text });
};
type Need = { address: Address; amount: string | null; token: string; chainId: number };
/**
 * The treasury: sends a desk what its funding list asks for, as an operator would. A need on another chain goes to
 * `elsewhere`; the main desk pays on this chain only.
 */
const treasury = async (base = API, elsewhere?: (need: Need) => Promise<void>) => {
  const { needs } = (await opsGet(base, "/v1/ops/funding")) as { needs: Need[] };
  for (const need of needs) {
    if (need.amount === null) continue;
    if (need.chainId !== chain.id) {
      await elsewhere?.(need);
      continue;
    }
    // Gas on the fork costs far more than on Robinhood Chain, and a wallet a little above its floor cannot pay for a
    // transaction there, so each ETH top-up leaves room for a whole run.
    await fund(need.address, need.token === "ETH" ? (Number(need.amount) + 0.05).toFixed(6) : "0", need.token === "USDG" ? need.amount : "0");
  }
};

/** A second desk process on the fork, ops/scripted-desk.ts as an operator would start it, with `env` on top. */
const deskProcess = (env: Record<string, string>, logs: { text: string }) => {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", join(ROOT, "ops", "scripted-desk.ts")], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, SA_DEV: "1", SA_RPC_URL: LOCAL, SA_ENGAGEMENT_REGISTRY: registry, SA_REGISTRY_FROM_BLOCK: deployed.blockNumber.toString(), SA_OPERATORS: operator.address, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  child.stdout.on("data", (d) => (logs.text += d));
  child.stderr.on("data", (d) => (logs.text += d));
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve(void children.delete(child))));
  return { child, exited };
};
/** What a desk's funding list asks for on this chain. */
const needsOf = async (base: string) => ((await opsGet(base, "/v1/ops/funding")).needs as Need[]).filter((n) => n.chainId === chain.id && n.amount !== null);
/** Waits for a second desk to answer and its pool agent to be registered, funding it as it asks. */
const deskReady = async (base: string, logs: { text: string }, elsewhere?: (need: Need) => Promise<void>) => {
  await until(async () => (await fetch(`${base}/health`).catch(() => null))?.ok === true, () => `the second desk to start:\n${logs.text.slice(-2000)}`, 60_000);
  await until(async () => {
    await treasury(base, elsewhere);
    const ready = (await (await fetch(`${base}/ready`)).json()) as { checks: Record<string, { ok: boolean }> };
    return ready.checks.agent?.ok === true;
  }, () => `the second desk's pool agent:\n${logs.text.slice(-2000)}`, 180_000);
  await treasury(base, elsewhere);
};

/** The funding alert the desk raised for `wallet` alone among its seats, as an operator reads it, or undefined. */
const fundingAlert = async (wallet: Address) => ((await opsGet(API, "/v1/ops/alerts")).alerts as { kind: string; key: string; detail: string }[]).find((a) => a.kind === "funding" && a.key.endsWith(":USDG:seats") && a.detail.endsWith(` ${wallet}.`));

await treasury();
for (let i = 0; i < 10 && !(app.pool.pick("pool")?.row.evidence && app.store.agents.idle("seat").some((a) => a.evidence)); i++) {
  await app.pool.keep();
  await treasury();
}
await treasury();
const agent = app.pool.pick("pool")!;
const agentAddress = agent.account.address;
assert.equal(await agentWallet(agent.id.toString()), agentAddress);
assert.equal(await reader.providerOf(agent.id), app.deskAccount.address);
assert.equal((await reader.runtimeOf(agent.id))?.evidenceType, "dev");
step(`pool agent ${agent.id} registered on ERC-8004 from its own wallet, with the desk as its provider and dev evidence recorded; its float is ${usdg(await usdgOf(agentAddress))}, what the funding list asks for`);
const shippedTreasury = getAddress(await pub.readContract({ address: DEEDS, abi: deedsAbi, functionName: "treasury" }));

const raw = (path: string, body?: unknown, headers: Record<string, string> = {}, base = API) => fetch(`${base}${path}`, body === undefined ? { headers } : { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const call = async (path: string, body?: unknown, headers: Record<string, string> = {}, base = API) => {
  const res = await raw(path, body, headers, base);
  const json = (await res.json()) as Record<string, unknown>;
  if (res.status >= 400) throw new Error(`${path}: ${res.status} ${JSON.stringify(json)}`);
  return json;
};
type Quoted = { quoteId: string; typedData: { message: Record<string, string> }; termsURI: string; terms: { agentId: string; deadline: number | null; review: { window: number } | null; visibility: string } };
const sign = (account: PrivateKeyAccount, quote: Quoted) => {
  const m = quote.typedData.message;
  return account.signTypedData(engagementTypedData(4663, registry, { agentId: BigInt(m.agentId!), client: m.client as Address, provider: m.provider as Address, start: BigInt(m.start!), end: BigInt(m.end!), termsHash: m.termsHash as Hex, nonce: BigInt(m.nonce!), deadline: BigInt(m.deadline!) }));
};
/** What runs before each request a payer sends, the paid one included. */
type BeforeSend = (req: Request) => Promise<void>;
const payer = (account: PrivateKeyAccount, seen: Request[] = [], before?: BeforeSend) => {
  const buyer = new x402Client();
  registerExactEvmScheme(buyer, { signer: toClientEvmSigner(account as never, pub as never), networks: ["eip155:4663"] });
  buyer.setSpendControls({ maxAmountPerPayment: "$5" });
  return wrapFetchWithPayment((async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    seen.push(req.clone());
    await before?.(req);
    return fetch(req);
  }) as typeof fetch, buyer);
};
const payQuote = (account: PrivateKeyAccount, quote: Quoted, signature: Hex, seen?: Request[], base = API, before?: BeforeSend) => payer(account, seen, before)(`${base}/v1/quotes/${quote.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature }) });
/**
 * What the desk's x402 check reads before it takes a payment, read first on the fork: the payer's code, then the
 * transfer simulated. On a fork both are state not read before, fetched from its RPC, and x402 reports a read that
 * failed as a refused payment (`invalid_exact_evm_failed_to_verify_signature` when the code could not be read), so a
 * stalled RPC would look like the desk refusing. Read here, with this script's patience, a stall fails as fork trouble.
 */
async function preread(req: Request) {
  const header = req.headers.get("payment-signature");
  if (!header) return;
  const { authorization: auth, signature } = decodePaymentSignatureHeader(header).payload as { authorization: { from: Address; to: Address; value: string; validAfter: string; validBefore: string; nonce: Hex }; signature: Hex };
  const { v, r, s, yParity } = parseSignature(signature);
  await pub.getCode({ address: auth.from });
  await pub.simulateContract({ account: app.deskAccount.address, address: USDG, abi: tokenAbi, functionName: "transferWithAuthorization", args: [auth.from, auth.to, BigInt(auth.value), BigInt(auth.validAfter), BigInt(auth.validBefore), auth.nonce, Number(v ?? BigInt(yParity + 27)), r, s] });
}

/**
 * Payments sent together: each paid request waits, once `preread` has read what it needs, until every payment is
 * signed and read, so all of them reach the desk at once. A payment that ends early lets the others go; a read that
 * fails sends none. Throws the first error once every payment has ended.
 */
async function payAtOnce(pays: ((before: BeforeSend) => Promise<Response>)[]): Promise<Response[]> {
  const all = Promise.withResolvers<void>();
  all.promise.catch(() => {});
  let read = 0;
  const before: BeforeSend = async (req) => {
    if (!req.headers.get("payment-signature")) return;
    await preread(req).catch((error: unknown) => {
      all.reject(error);
      throw error;
    });
    if (++read === pays.length) all.resolve();
    await all.promise;
  };
  const ended = await Promise.allSettled(pays.map((pay) => pay(before).finally(() => all.resolve())));
  const failed = ended.find((e) => e.status === "rejected");
  if (failed) throw failed.reason;
  return ended.map((e) => (e as PromiseFulfilledResult<Response>).value);
}

/** Each answer's status and what the desk said, for a failure message. */
const answered = async (answers: Response[]) => (await Promise.all(answers.map(async (r) => `${r.status} ${(await r.clone().text()).slice(0, 300)}`))).join("; ");

/** Shipped's SDK for a wallet. */
const shipped = (account: PrivateKeyAccount) => createClient({ account, rpc: LOCAL, chainId: 4663 });

// The desk's clock and the chain's move together, so a deadline or a month passes in seconds.
const real = Date.now.bind(Date);
let ahead = 0;
const travel = async (seconds: number) => {
  ahead += seconds * 1000;
  Date.now = () => real() + ahead;
  await test.increaseTime({ seconds });
  await test.mine({ blocks: 1 });
};
const nowS = () => Math.floor(Date.now() / 1000);
const state = (taskId: string) => app.store.tasks.get(taskId)!.state;
/** Runs the desk's loops by hand until the task reaches `want`. */
const drive = (taskId: string, want: string, what: string, ms?: number) =>
  until(async () => {
    await app.desk.tick();
    await app.worker.tick();
    await app.till.push();
    return state(taskId) === want;
  }, () => `${what}: the task is ${state(taskId)}${app.store.tasks.get(taskId)!.error ? ` (${app.store.tasks.get(taskId)!.error})` : ""}`, ms);
/**
 * Moves the fork past the depth its safe block lags by and its clock past the desk's reorganisation window, then runs
 * the worker until it records the failed job's concede as final.
 */
const finalConcede = async (taskId: string) => {
  await travel(REORG_SECONDS + 60);
  await test.mine({ blocks: 64 });
  await until(async () => {
    await app.worker.tick();
    return app.store.tasks.get(taskId)!.outcome === "conceded";
  }, () => `the concede to be final: the task's notice is ${app.store.tasks.get(taskId)!.notice}`);
};
/** A task's payments in the agent's own ledger, with their outcome. */
const ledgerOf = (agentId: bigint | string, taskId: string) => app.books(BigInt(agentId)).payments((e) => e.scope === `task:${taskId}`);
/** The agent's public ledger as served: it must chain from entry 0 and hold every transaction given as settled. */
const publicHolds = async (agentId: bigint | string, txs: (string | null)[], base = API) => {
  const text = await (await fetch(`${base}/agents/${agentId}/ledger.jsonl`)).text();
  // An agent that has paid for nothing yet, as the pool agent is when this scenario runs first on its fork, has an
  // empty ledger.
  const entries = text.trim() ? text.trim().split("\n").map((line) => JSON.parse(line) as PublicEntry) : [];
  assert.equal(brokenAt(entries, agentId.toString()), null, "the public ledger chains from entry 0");
  const settled = new Set(entries.flatMap((e) => (e.type === "settled" ? [e.tx.toLowerCase()] : [])));
  for (const tx of txs) assert.ok(tx && settled.has(tx.toLowerCase()), `the public ledger holds ${tx} as settled`);
  return entries.length;
};
/** A till payment and its moves, each move's transaction checked on chain. */
const movesOf = async (taskId: string) => {
  const payment = app.till.forTask(taskId)[0]!;
  const moves = app.till.moves(payment.id);
  for (const m of moves.filter((m) => m.state === "done")) assert.equal((await pub.getTransactionReceipt({ hash: m.tx as Hash })).status, "success");
  return { payment, moves };
};

// Public, so the scenarios read its report without a read proof; a run is its client's alone by default.
const run = (client: Address, brief = "Sign up and make a first paid call using only the public docs.") => ({ product: "run", client, docsUrl: "https://docs.example.com/start", brief, visibility: "public" });
// Three days away by default: the desk takes a job only if the agent's other accepted work leaves time to start it.
const job = (client: Address, reviewer: Address, { brief = "Collect the dataset and summarize it in one page.", seconds = 3 * 86_400, amount = "10", title = "Rehearsal job" } = {}) => ({ product: "job", client, title, brief, amount, deadline: nowS() + seconds, reviewer });
type Accepted = { task: { id: string; engagementId: string }; fund: { jobId: string; agreement: { amount: string; reviewers: string[]; worker: string; notAfter: number; maxReviewerFee: string; minWorkerBond: string; bondAfterFunding?: boolean; silenceReturnsBond?: boolean } } };
const agreementOf = (accepted: Accepted) => ({ ...accepted.fund.agreement, amount: BigInt(accepted.fund.agreement.amount), maxReviewerFee: BigInt(accepted.fund.agreement.maxReviewerFee), minWorkerBond: BigInt(accepted.fund.agreement.minWorkerBond) });

/** Quotes, signs and accepts a job, and funds its price after checking it, unless told not to. */
async function openJob(client: PrivateKeyAccount, reviewer: Address, { fundIt = true, ...options }: { fundIt?: boolean; brief?: string; seconds?: number; amount?: string; title?: string } = {}) {
  const quote = (await call("/v1/quotes", job(client.address, reviewer, options))) as Quoted;
  const answered = (await call(`/v1/quotes/${quote.quoteId}/accept`, { signature: await sign(client, quote) })) as Omit<Accepted, "fund"> & { fund: Accepted["fund"] | null };
  // The desk answers before the job is open when its first try meets an error it takes as passing, such as the fork's
  // RPC not answering, and tries again after a wait; the task then carries the agreement the answer would have.
  if (!answered.fund) await drive(answered.task.id, "awaiting_funds", "the job to open on the desk's next try", 300_000);
  const accepted: Accepted = { ...answered, fund: answered.fund ?? ((await call(`/v1/tasks/${answered.task.id}`)).fund as Accepted["fund"]) };
  if (fundIt) {
    const checked = await shipped(client).jobs.check(accepted.fund.jobId, agreementOf(accepted));
    assert.ok(checked.ok, JSON.stringify(checked.problems));
    await shipped(client).jobs.fund(accepted.fund.jobId, agreementOf(accepted));
  }
  return { quote, accepted, taskId: accepted.task.id, jobId: accepted.fund.jobId };
}

/** Funds a job's price as the HTTP steps in llms.txt do, with nothing but viem and the SDK's checkJob. */
async function fundByHand(client: PrivateKeyAccount, accepted: Accepted) {
  const amount = BigInt(accepted.fund.agreement.amount);
  const bond = BigInt(accepted.fund.agreement.minWorkerBond);
  const agreement = { ...agreementOf(accepted), minWorkerBond: bond };
  const id = BigInt(accepted.fund.jobId);
  const d = await deed(accepted.fund.jobId);
  assert.deepEqual(checkJob(d, agreement, { client: client.address, now: nowS() }), []);
  const wallet = createWalletClient({ account: client, chain, transport: http(LOCAL) });
  for (const [address, functionName, args] of [[USDG, "approve", [DEEDS, amount]], [DEEDS, "fund", [id, amount]]] as const) {
    await pub.waitForTransactionReceipt({ hash: await wallet.writeContract({ address, abi: deedsAbi, functionName, args } as never) });
  }
}

/** What `from` paid in gas for its transactions after block `after`, from their receipts. */
const feesOf = async (reads: Pick<typeof pub, "getBlockNumber" | "getBlock" | "getTransactionReceipt">, from: Address, after: bigint) => {
  let fees = 0n;
  for (let n = after + 1n; n <= (await reads.getBlockNumber()); n++) {
    for (const tx of (await reads.getBlock({ blockNumber: n, includeTransactions: true })).transactions) {
      if (getAddress(tx.from) !== from) continue;
      const receipt = await reads.getTransactionReceipt({ hash: tx.hash });
      fees += receipt.gasUsed * receipt.effectiveGasPrice;
    }
  }
  return fees;
};
/** Each wallet's USDG plus what Shipped's registry holds for it, by address. */
const moneyOf = async (wallets: Record<string, Address>) => Object.fromEntries(await Promise.all(Object.entries(wallets).map(async ([name, address]) => [name, (await usdgOf(address)) + (await owed(address))] as const)));
/** How each wallet's money moved between two readings of `moneyOf`. */
const moved = (before: Record<string, bigint>, after: Record<string, bigint>) => Object.fromEntries(Object.keys(before).map((k) => [k, after[k]! - before[k]!]));
/** Settles a job at its default split from a wallet that is none of its parties. */
const settleByStranger = async (jobId: string) => {
  const stranger = fresh();
  await fund(stranger.address, "1", "0");
  await pub.waitForTransactionReceipt({ hash: await createWalletClient({ account: stranger, chain, transport: http(LOCAL) }).writeContract({ address: DEEDS, abi: deedsAbi, functionName: "settleDefault", args: [BigInt(jobId)] }) });
  return stranger.address;
};
/** Shipped's registry splits a default settlement this way: no reviewer fee, the worker's share rounded down, Shipped's fee off it. */
const defaultSplit = (escrow: bigint, bps: number, feeBps: number) => {
  const share = (escrow * BigInt(bps)) / 10_000n;
  const fee = (share * BigInt(feeBps)) / 10_000n;
  return { client: escrow - share, worker: share - fee, treasury: fee };
};
/** The payback a default split leaves owed, worked out here apart from the desk's code: the share of the price and the posted bond beyond that bond, and the share of anything beyond them less Shipped's fee on that part. */
const paybackFor = (escrow: bigint, price: bigint, posted: bigint, bps: number, feeBps: number) => {
  const share = (escrow * BigInt(bps)) / 10_000n;
  const core = ((escrow < price + posted ? escrow : price + posted) * BigInt(bps)) / 10_000n;
  const fee = (share * BigInt(feeBps)) / 10_000n;
  const coreFee = (core * BigInt(feeBps)) / 10_000n;
  return { owe: (core > posted ? core - posted : 0n) + (share - core) - (fee - coreFee), core, coreFee, extraFee: fee - coreFee };
};
/** Pays `amount` into a job straight on the registry, with no check, as a client that skips the library can. */
const fundRaw = async (client: PrivateKeyAccount, jobId: string, amount: bigint) => {
  const wallet = createWalletClient({ account: client, chain, transport: http(LOCAL) });
  await pub.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: USDG, abi: deedsAbi, functionName: "approve", args: [DEEDS, amount] }) });
  await pub.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: DEEDS, abi: deedsAbi, functionName: "fund", args: [BigInt(jobId), amount] }) });
};
/** The job's split as the operator's accounts booked it. */
const settlementOf = (taskId: string) => app.store.db.prepare("select * from job_settlements where task_id = ?").get(taskId) as Record<string, string> | undefined;

/** An idle seat agent, provisioned and funded as the treasury would. */
async function idleSeat() {
  for (let i = 0; i < 10 && !app.pool.pick("seat"); i++) {
    await app.pool.keep();
    await treasury();
  }
  assert.ok(app.pool.pick("seat"), "an idle seat agent is ready");
}

/** A seat bought over x402 by `holder`, with its signed actions. The treasury funds its agent unless told not to. */
async function takeSeat(holder: PrivateKeyAccount, brief = "Answer our partner inbox and keep notes on every thread.", { funded = true, agent }: { funded?: boolean; agent?: string } = {}) {
  await idleSeat();
  const quote = (await call("/v1/quotes", { product: "seat", client: holder.address, brief, ...(agent ? { agent } : {}) })) as Quoted;
  const seatId = quote.terms.agentId;
  const paid = await payQuote(holder, quote, await sign(holder, quote));
  const taskId = ((await paid.json()) as { task: { id: string } }).task.id;
  assert.equal(paid.status, 202);
  await until(() => app.store.agents.get(seatId)!.status === "active", "the seat to start");
  // A seat agent is on the funding list once a client holds it: it pays from a float of its own.
  if (funded) await treasury();
  return { seatId, taskId, ...(await seatWork(holder, seatId)) };
}

/** What the holder of a seat does with it: signed reads and messages, and the results that come back. */
async function seatWork(holder: PrivateKeyAccount, seatId: string) {
  const signed = async (hash: string) => {
    const at = nowS();
    return { at, signature: await holder.signMessage({ message: seatMessage(seatId, API, at, hash) }) };
  };
  const read = async (route: string) => call(route, undefined, await signSeatRead(holder, seatId, API));
  const message = async (text: string) => (await call(`/v1/seats/${seatId}/messages`, { text, ...(await signed(messageHash(text))) })) as { taskId: string; warnings: string[] };
  const result = async (id: string) => {
    await drive(id, "delivered", "the seat's message");
    return (await read(`/v1/seats/${seatId}/messages/${id}`)) as { state: string; notice: string | null; result: { summary: string; stuck: string[]; payments: { amount: string; mark: string; status: string; tx: string | null }[] } };
  };
  return { signed, read, message, result, wallet: await agentWallet(seatId) };
}

/** A renewal quoted and paid. */
async function renew(holder: PrivateKeyAccount, seatId: string, brief = "Answer our partner inbox and keep notes on every thread.") {
  // The jump into the renewal window skipped the background refresh of the agent's runtime evidence.
  await app.pool.keep();
  assert.ok(app.pool.ready(app.store.agents.get(seatId)!), "the renewing seat has current evidence");
  const quote = (await call("/v1/quotes", { product: "seat", client: holder.address, brief, agentId: seatId })) as Quoted & { terms: { bill: { fee: string; usage: { due: string } | null; total: string } } };
  const paid = await payQuote(holder, quote, await sign(holder, quote));
  const taskId = ((await paid.json()) as { task: { id: string } }).task.id;
  assert.equal(paid.status, 202);
  await until(() => state(taskId) === "working", "the renewal's engagement");
  return { quote, taskId };
}


/** `fork` marks a failure the fork or its RPC caused, which a fresh fork may not meet; ops/rehearse-groups.ts retries those. */
const results: { name: string; ok: boolean; seconds: number; line: string; fork: boolean }[] = [];
for (const scenario of scenarios.filter((s) => !only || only.has(s.name))) {
  const at = performance.now();
  let line: string;
  let ok = true;
  let fork = false;
  try {
    line = await scenario.run();
  } catch (error) {
    ok = false;
    const said = (error as Error).stack ?? String(error);
    // A stale fork also fails scenarios in other ways (a balance read as nothing, a seat agent never ready), so a
    // failure on a fork that has gone stale by then counts as the fork's, with what the scenario met kept after it.
    const trouble = forkTrouble(String(error)) ?? forkTrouble(said);
    const stale = trouble ? null : await forkStale(PORT);
    fork = trouble !== null || stale !== null;
    line = trouble ?? (stale ? `${forkTrouble(stale)} The scenario met: ${String(error).split("\n")[0]}` : said);
  }
  results.push({ name: scenario.name, ok, seconds: Math.round((performance.now() - at) / 1000), line, fork });
  console.log(`${ok ? "PASS" : "FAIL"} ${scenario.name} (${results.at(-1)!.seconds} s): ${line}`);
}

Date.now = real;
const seconds = Math.round((performance.now() - started) / 1000);
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), registry, agentId: agent.id.toString(), seconds, results }, null, 2));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} of ${results.length} scenarios passed in ${seconds} s${failed.length ? `; failed: ${failed.map((r) => r.name).join(", ")}` : ""}`);
server.close();
await app.worker.stop();
process.exit(failed.length ? 1 : 0);
