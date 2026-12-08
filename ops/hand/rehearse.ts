// The whole fulfilment by hand, rehearsed on a fork of Robinhood Chain: Shipped's job registry and USDG at their real
// addresses with their real code, and throwaway keys for our agent's wallet, the client and its reviewer. Each ending
// runs on a job of its own, through the same scripts the owner runs: open, the client's funding, the bond, the
// delivery of a finished panel, then an acceptance read 20 blocks deep and collected, a rejection, a silence settled,
// and a ruling that the job cannot be judged. It ends with the gas each of our wallet's transactions used.
//
//   node ops/hand/rehearse.ts --panel <a finished panel's folder> [--port 8701]
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { deedsAbi } from "@shippedcalls/sdk";
import { createTestClient, createWalletClient, decodeFunctionData, defineChain, erc20Abi, formatEther, http, keccak256, parseEther, parseUnits, stringToBytes, type Address, type Hash, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { DEEDS, USDG } from "../../src/chain.ts";
import { checkDelivery } from "../../src/delivery.ts";
import { anvilBin, forkEndpoints, forkPatience, startFork } from "../anvil.ts";
import { main as bond } from "./bond.ts";
import { main as collect } from "./collect.ts";
import { main as concede } from "./concede.ts";
import { main as deliver } from "./deliver.ts";
import { CHAIN_ID, connect, registryAbi, type HandJob } from "./job.ts";
import { main as open } from "./open.ts";
import { main as settle } from "./settle.ts";
import { main as status } from "./status.ts";

const WHALE: Address = "0x8366a39cc670b4001a1121b8f6a443a643e40951";
const PRICE = "100";

export async function main(args: string[] = process.argv.slice(2)) {
  const { values } = parseArgs({ args, options: { panel: { type: "string" }, port: { type: "string", default: "8701" } } });
  if (!values.panel) throw new Error("--panel is required: a finished panel's folder, with combined.json, schedule.json and starts/.");
  const port = Number(values.port);
  const rpc = `http://127.0.0.1:${port}`;
  const anvil = await startFork(anvilBin().path, forkEndpoints(), port, { patience: forkPatience() });
  const work = mkdtempSync(join(tmpdir(), "hand-rehearsal-"));
  try {
    const chain = defineChain({ id: CHAIN_ID, name: "Robinhood Chain fork", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
    const { reads } = await connect(rpc, undefined);
    const test = createTestClient({ chain, mode: "anvil", transport: http(rpc) });
    const keyFile = (name: string, key: Hex) => {
      const file = join(work, `${name}.key`);
      writeFileSync(file, `${key}\n`, { mode: 0o600 });
      return file;
    };
    const people = Object.fromEntries(["worker", "client", "reviewer"].map((name) => {
      const key = generatePrivateKey();
      return [name, { account: privateKeyToAccount(key), file: keyFile(name, key) }];
    })) as Record<"worker" | "client" | "reviewer", { account: ReturnType<typeof privateKeyToAccount>; file: string }>;
    const usdgTo = async (to: Address, amount: string) => {
      const hash = await createWalletClient({ account: WHALE, chain, transport: http(rpc) }).writeContract({ address: USDG, abi: erc20Abi, functionName: "transfer", args: [to, parseUnits(amount, 6)] });
      await reads.waitForTransactionReceipt({ hash });
    };
    await test.setBalance({ address: WHALE, value: parseEther("1") });
    for (const { account } of Object.values(people)) await test.setBalance({ address: account.address, value: parseEther("0.05") });
    const as = (who: keyof typeof people) => createWalletClient({ account: people[who].account, chain, transport: http(rpc) });
    const held = (who: Address) => reads.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [who] });
    const travel = async (to: number) => {
      await test.setNextBlockTimestamp({ timestamp: BigInt(to) });
      await test.mine({ blocks: 1 });
    };
    const say = (prefix: string) => (line: string) => console.log(line.split("\n").map((l) => `${prefix} ${l}`).join("\n"));
    const gas = new Map<string, bigint[]>();
    /** The gas of each transaction our agent's wallet sent since `since`, by the call it made. */
    const measure = async (since: bigint) => {
      const head = await reads.getBlockNumber();
      for (let n = since + 1n; n <= head; n++) {
        const block = await reads.getBlock({ blockNumber: n, includeTransactions: true });
        for (const tx of block.transactions) {
          if (tx.from.toLowerCase() !== people.worker.account.address.toLowerCase()) continue;
          const { functionName } = decodeFunctionData({ abi: tx.to?.toLowerCase() === USDG.toLowerCase() ? erc20Abi : registryAbi, data: tx.input });
          const receipt = await reads.getTransactionReceipt({ hash: tx.hash });
          gas.set(functionName, [...(gas.get(functionName) ?? []), receipt.gasUsed]);
        }
      }
    };

    /** One job, from opening to delivery, in a folder of its own copied from the panel. */
    const deliveredJob = async (name: string): Promise<{ out: string; job: HandJob }> => {
      const out = join(work, name);
      cpSync(values.panel!, out, { recursive: true, filter: (src) => !/\/(job\.json|delivery)$/.test(src) });
      const p = say(`[${name}]`);
      const now = Number((await reads.getBlock({ blockTag: "latest" })).timestamp);
      const deadline = new Date((now + 2 * 3_600) * 1000).toISOString();
      const common = ["--rpc", rpc, "--out", out];
      // Every step first as a dry run, which has to change nothing on chain, then for real.
      const before = await reads.getBlockNumber();
      await open(["--address", people.worker.account.address, ...common, "--client", people.client.account.address, "--reviewer", people.reviewer.account.address, "--price", PRICE, "--deadline", deadline, "--dry-run"], p);
      assert.equal(await reads.getBlockNumber(), before, "a dry run sends nothing");
      const job = (await open(["--key", people.worker.file, ...common, "--client", people.client.account.address, "--reviewer", people.reviewer.account.address, "--price", PRICE, "--deadline", deadline], p))!;
      await measure(before);
      await assert.rejects(bond(["--key", people.worker.file, ...common], p), /has not funded/);
      // The client's side, as the letter asks of it: approve and fund the price, nothing else.
      await usdgTo(people.client.account.address, PRICE);
      await reads.waitForTransactionReceipt({ hash: await as("client").writeContract({ address: USDG, abi: erc20Abi, functionName: "approve", args: [DEEDS, BigInt(job.price)] }) });
      await reads.waitForTransactionReceipt({ hash: await as("client").writeContract({ address: DEEDS, abi: deedsAbi, functionName: "fund", args: [BigInt(job.jobId), BigInt(job.price)] }) });
      await usdgTo(people.worker.account.address, "10");
      const bonded = await reads.getBlockNumber();
      // The bond waits until the client's funding is 20 blocks deep.
      await assert.rejects(bond(["--key", people.worker.file, ...common], p), /not 20 blocks deep yet/);
      await test.mine({ blocks: 20 });
      await bond(["--key", people.worker.file, ...common, "--dry-run"], p);
      await bond(["--key", people.worker.file, ...common], p);
      await measure(bonded);
      assert.equal((await status(common, p)).ending, "working");
      const delivered = await reads.getBlockNumber();
      await deliver(["--key", people.worker.file, ...common, "--dry-run"], p);
      await deliver(["--key", people.worker.file, ...common], p);
      await measure(delivered);
      // What went on chain is step one's keccak256, and step one checks against the sealed report it fingerprints.
      const stepOne = readFileSync(join(out, "delivery", "step-one.json"), "utf8");
      const [posted] = await reads.getContractEvents({ address: DEEDS, abi: [...deedsAbi, { type: "event", name: "EvidencePosted", inputs: [{ name: "deedId", type: "uint256", indexed: true }, { name: "by", type: "address", indexed: true }, { name: "uri", type: "string", indexed: false }, { name: "contentHash", type: "bytes32", indexed: false }] }] as const, eventName: "EvidencePosted", fromBlock: delivered + 1n }).catch(() => []);
      if (posted) assert.equal((posted.args as { contentHash: Hash }).contentHash, keccak256(stringToBytes(stepOne)));
      assert.deepEqual(checkDelivery(stepOne, readFileSync(join(out, "delivery", "sealed.json"), "utf8")), []);
      await assert.rejects(deliver(["--key", people.worker.file, ...common], p), /on chain already/);
      return { out, job };
    };

    // Accepted: the report is handed over only 20 blocks deep, and our wallet collects the price and the bond less the fee.
    {
      const { out, job } = await deliveredJob("accept");
      const p = say("[accept]");
      await as("reviewer").writeContract({ address: DEEDS, abi: deedsAbi, functionName: "rule", args: [BigInt(job.jobId), 10_000, ""] }).then((hash) => reads.waitForTransactionReceipt({ hash }));
      assert.equal((await status(["--rpc", rpc, "--out", out], p)).ending, "accepting");
      await test.mine({ blocks: 20 });
      const accepted = await status(["--rpc", rpc, "--out", out], p);
      assert.equal(accepted.ending, "accepted");
      const before = await held(job.worker);
      const since = await reads.getBlockNumber();
      await collect(["--key", people.worker.file, "--rpc", rpc, "--out", out, "--dry-run"], p);
      const owed = (await collect(["--key", people.worker.file, "--rpc", rpc, "--out", out], p))!;
      await measure(since);
      assert.equal((await held(job.worker)) - before, owed);
      assert.ok(owed > BigInt(job.price) && owed < BigInt(job.price) + BigInt(job.bond), "the price and the bond, less Shipped's fee");
    }

    // Rejected after the deadline: the client is credited the price and our bond, and our wallet has nothing to collect.
    {
      const { out, job } = await deliveredJob("reject");
      const p = say("[reject]");
      await travel(job.deadline + 1);
      await as("reviewer").writeContract({ address: DEEDS, abi: deedsAbi, functionName: "rule", args: [BigInt(job.jobId), 0, "missing: the record of every request"] }).then((hash) => reads.waitForTransactionReceipt({ hash }));
      assert.equal((await status(["--rpc", rpc, "--out", out], p)).ending, "rejected");
      const credited = await reads.readContract({ address: DEEDS, abi: deedsAbi, functionName: "owed", args: [people.client.account.address, USDG] });
      assert.equal(credited, BigInt(job.price) + BigInt(job.bond));
      await assert.rejects(collect(["--key", people.worker.file, "--rpc", rpc, "--out", out], p), /owes .* nothing/);
      // Withdrawn here so the next job's checks start from nothing owed.
      await as("client").writeContract({ address: DEEDS, abi: deedsAbi, functionName: "withdrawFor", args: [people.client.account.address, USDG] }).then((hash) => reads.waitForTransactionReceipt({ hash }));
    }

    // Silent past the window: anyone settles it, the client gets its payment back and our wallet its bond less the fee.
    {
      const { out, job } = await deliveredJob("silence");
      const p = say("[silence]");
      await assert.rejects(settle(["--key", people.worker.file, "--rpc", rpc, "--out", out], p), /not waiting on a silent reviewer/);
      const { refundableAt } = await status(["--rpc", rpc, "--out", out], p);
      await travel(refundableAt + 1);
      assert.equal((await status(["--rpc", rpc, "--out", out], p)).ending, "silent");
      const since = await reads.getBlockNumber();
      await settle(["--key", people.worker.file, "--rpc", rpc, "--out", out, "--dry-run"], p);
      await settle(["--key", people.worker.file, "--rpc", rpc, "--out", out], p);
      await measure(since);
      assert.equal((await status(["--rpc", rpc, "--out", out], p)).ending, "silence");
      const owed = (await collect(["--key", people.worker.file, "--rpc", rpc, "--out", out], p))!;
      assert.ok(owed > 0n && owed < BigInt(job.bond), "the bond less Shipped's fee");
      await as("client").writeContract({ address: DEEDS, abi: deedsAbi, functionName: "withdrawFor", args: [people.client.account.address, USDG] }).then((hash) => reads.waitForTransactionReceipt({ hash }));
    }

    // Ruled impossible to judge: settled as a silence is.
    {
      const { out, job } = await deliveredJob("invalid");
      const p = say("[invalid]");
      await travel(job.deadline + 1);
      await as("reviewer").writeContract({ address: DEEDS, abi: registryAbi, functionName: "ruleInvalid", args: [BigInt(job.jobId), "cannot be judged"] }).then((hash) => reads.waitForTransactionReceipt({ hash }));
      assert.equal((await status(["--rpc", rpc, "--out", out], p)).ending, "invalid");
    }

    const most = (name: string) => (gas.get(name) ?? [0n]).reduce((a, b) => (b > a ? b : a));
    // Funded after the point where the panel could still deliver on time: given up, the client paid back in full.
    {
      const out = join(work, "late");
      cpSync(values.panel!, out, { recursive: true, filter: (src) => !/\/(job\.json|delivery)$/.test(src) });
      const p = say("[late]");
      const now = Number((await reads.getBlock({ blockTag: "latest" })).timestamp);
      const common = ["--rpc", rpc, "--out", out];
      const job = (await open(["--key", people.worker.file, ...common, "--client", people.client.account.address, "--reviewer", people.reviewer.account.address, "--price", PRICE, "--deadline", new Date((now + 2 * 3_600) * 1000).toISOString()], p))!;
      await travel(job.deadline - 1_800);
      await usdgTo(people.client.account.address, PRICE);
      await reads.waitForTransactionReceipt({ hash: await as("client").writeContract({ address: USDG, abi: erc20Abi, functionName: "approve", args: [DEEDS, BigInt(job.price)] }) });
      await reads.waitForTransactionReceipt({ hash: await as("client").writeContract({ address: DEEDS, abi: deedsAbi, functionName: "fund", args: [BigInt(job.jobId), BigInt(job.price)] }) });
      assert.equal((await status(common, p)).ending, "awaiting_bond");
      const owedClient = () => reads.readContract({ address: DEEDS, abi: deedsAbi, functionName: "owed", args: [people.client.account.address, USDG] });
      const before = await owedClient();
      await concede(["--key", people.worker.file, ...common, "--reason", "funded after the delivery date", "--dry-run"], p);
      await concede(["--key", people.worker.file, ...common, "--reason", "funded after the delivery date"], p);
      assert.equal((await status(common, p)).ending, "conceded");
      assert.equal((await owedClient()) - before, BigInt(job.price), "the client is owed its whole payment");
    }

    console.log("\nThe gas our agent's wallet used, the most of each call:");
    for (const name of gas.keys()) console.log(`  ${name.padEnd(14)} ${most(name).toLocaleString("en")}`);
    const accepted = ["create", "approve", "fund", "postEvidence", "withdrawFor"].reduce((sum, name) => sum + most(name), 0n);
    console.log(`  an accepted job, open to collect: ${accepted.toLocaleString("en")} gas, ${formatEther(accepted * 20_000_000n)} ETH at 0.02 gwei; a silence adds ${most("settleDefault").toLocaleString("en")}.`);
    console.log("\nRehearsed: accepted and collected, rejected, settled after a silence, ruled impossible to judge, and given up after a late funding.");
  } finally {
    anvil.kill("SIGTERM");
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  void main().catch((error: Error) => {
    console.error(error.stack ?? error.message);
    process.exit(1);
  });
}
