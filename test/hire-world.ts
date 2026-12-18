import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { concat, createTestClient, encodeAbiParameters, http, keccak256, numberToHex, pad, size, stringToBytes, toEventSelector, toFunctionSelector, toHex, zeroHash, type Address, type Hash, type Hex, type PrivateKeyAccount } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { CallsError, canonical, DEEDS } from "@shippedcalls/sdk";
import { USDG } from "../src/chain.ts";
import { openEnclave } from "../src/enclave.ts";
import { envelopeOf, type Deliverable } from "../src/envelope.ts";
import { privateHire, termsOf, twoStep } from "../src/quote.ts";
import type { Step } from "../src/lines.ts";
import { renderRun, type RunPart } from "../src/runreport.ts";
import type { QuoteRow } from "../src/store.ts";
import { transcript } from "../src/transcript.ts";
import { RECORD, REPORTED } from "../src/workroom/wording.ts";
import { deskWorld, type DeskWorld, type Jobs } from "./desk-world.ts";
import { usdg3009Abi } from "./fixtures/usdg3009.ts";

/**
 * Runtime code for the address of Shipped's job registry that only emits
 * `EvidencePosted(deedId, msg.sender, uri, contentHash)`: the calldata is the job id, then the ABI-encoded uri and
 * hash, or an ABI postEvidence call. Enough for the client to find a job's evidence on chain.
 */
const evidenceEmitter = (): Hex => {
  const event = toEventSelector("EvidencePosted(uint256,address,string,bytes32)");
  const plain = concat(["0x336000357f", event, "0x602036038060206000376000a300"]);
  const call = concat(["0x336004357f", event, "0x6024360380602460003760406000526000a300"]);
  const dispatch = concat(["0x60003560e01c63", toFunctionSelector("postEvidence(uint256,string,bytes32)"), "0x1460", numberToHex(15 + size(plain), { size: 1 }), "0x57"]);
  return concat([dispatch, plain, "0x5b", call]);
};

export type Payment = Deliverable["payments"][number];

/**
 * The desk world with what a hire needs around it: an agent with its own key, Shipped's job registry answering with
 * evidence events, and the steps the worker takes (start, pay, deliver, post evidence) played by the test.
 */
export async function hireWorld(options: Parameters<typeof deskWorld>[0] = {}) {
  const d = await deskWorld(options);
  const test = createTestClient({ mode: "anvil", chain: d.chains.chain, transport: http(d.w.url) });
  await test.setCode({ address: DEEDS, bytecode: evidenceEmitter() });
  const dir = mkdtempSync(join(tmpdir(), "sa-iface-hire-"));
  const enclave = await openEnclave({ dataDir: dir, dev: true });

  const agent = privateKeyToAccount(generatePrivateKey());
  const agentId = await d.addAgent("pool", agent);
  await d.mint(agent.address, 50_000_000n);
  const opened: unknown[] = [];
  // The job on chain carries the product's title; the one its client wrote is the desk's, found by the engagement.
  const titleOf = (input: { title: string; brief: string }) => {
    const engagement = /^Shipped Agents engagement (\d+)\./.exec(input.brief)?.[1];
    const row = engagement ? (d.store.db.prepare("select q.terms, q.private from tasks t join quotes q on q.id = t.quote_id where t.engagement_id = ?").get(engagement) as Pick<QuoteRow, "terms" | "private"> | undefined) : undefined;
    return row ? termsOf(row).title : input.title;
  };
  let funded = false;
  let bonded = false;
  const jobs: Jobs = {
    open: async (input: never) => {
      if (titleOf(input as { title: string; brief: string }).includes("(refused at opening)")) throw new CallsError("The deadline has to be at least ten minutes away and within three years.", "InvalidDeadline");
      opened.push(input);
      return { id: String(100 + opened.length), tx: { hash: `0x${String(opened.length).padStart(64, "0")}` } };
    },
    // The client's price lands with `fundJob`; the agent's bond with `postBond`, as the worker posts it.
    get: async (id: never) => ({ id, state: funded ? (bonded ? "in_progress" : "awaiting_bond") : "awaiting_funds", funded: funded && bonded, escrow: funded ? (bonded ? "11000000" : "10000000") : "0" }),
    postBond: async (id: never) => {
      bonded = true;
      return { id, amount: "1000000", tx: { hash: `0x${"b0".repeat(32)}` } };
    },
  };
  d.jobs.set(agentId, jobs);

  const send = async (account: PrivateKeyAccount, to: Address, data: Hex) => {
    const hash = await d.chains.writer(account).sendTransaction({ account, chain: d.chains.chain, to, data });
    await d.w.reads.waitForTransactionReceipt({ hash });
    return hash;
  };

  /** A payment the agent makes from its own wallet, as the worker books it. */
  async function pay(to: Address, units: bigint, by: PrivateKeyAccount = agent): Promise<Payment> {
    const hash = await d.chains.writer(by).writeContract({ account: by, chain: d.chains.chain, address: USDG, abi: usdg3009Abi, functionName: "transfer", args: [to, units] });
    await d.w.reads.waitForTransactionReceipt({ hash });
    return { mark: "earned", product: null, chainId: d.chains.chain.id, amount: units.toString(), asset: USDG, to, via: null, purpose: "Data the brief needed", tx: hash, status: "settled" };
  }

  /**
   * Builds and stores the report for a working task, the way the worker does, and for a workroom hire the archive of
   * the files it delivered. With `run`, a run's findings report: the requests go into the work log, and the body and
   * the stuck list are the desk's rendering of them and the run part. Returns the report and its envelope.
   */
  async function deliver(taskId: string, { payments = [], body = "# Result\n\nThe work, in full.", summary = "The work is done, with sources.", stuck = [], files, run, parts, attest = enclave.attest }: { payments?: Payment[]; body?: string; summary?: string; stuck?: string[]; files?: Uint8Array; run?: { requests: Step[]; part: RunPart }; parts?: Pick<Deliverable, "summary" | "body" | "stuck" | "parts" | "subagents">; attest?: (reportData: Hash) => Promise<{ type: string; quote: Hex | null; attestation: Hex | null }> } = {}) {
    const task = d.store.tasks.get(taskId)!;
    const quote = d.store.quotes.get(task.quote_id)!;
    const terms = termsOf(quote);
    const tx = transcript(join(dir, `${taskId}.jsonl`));
    tx.add({ type: "brief", text: terms.brief });
    tx.add({ type: "model", text: "Working through the brief.", stop: "tool_use" });
    for (const step of run?.requests ?? []) tx.add(step);
    const named = files && { size: files.byteLength, sha256: createHash("sha256").update(files).digest("hex"), entries: 1, skipped: 0 };
    if (named) tx.add({ type: "archive", instance: "room-1", ...named });
    const workroom = named ? { workroom: { record: RECORD, reported: REPORTED, files: named, filesNote: null } } : {};
    const rendered = run ? { ...renderRun(tx.lines(), payments, run.part), run: run.part } : { body, stuck };
    const deliverable = { format: "shipped-agents/deliverable/v1", heading: `Delivered for ${task.client}`, taskId, product: task.product, agentId: task.agent_id, agentWallet: terms.agentWallet, client: task.client, engagementId: task.engagement_id, jobId: task.job_id, termsHash: quote.terms_hash, summary, payments, transcriptHead: tx.head(), ledgerHead: zeroHash, deliveredAt: Math.floor(Date.now() / 1000), ...rendered, ...workroom, ...parts };
    const deliverableHash = keccak256(stringToBytes(canonical(deliverable)));
    tx.add({ type: "deliver", deliverable: deliverableHash });
    const reportData = keccak256(stringToBytes(canonical({ deliverableHash, transcriptHead: tx.head() })));
    const salt = twoStep(terms) ? { salt: toHex(randomBytes(32)) } : {};
    const report = canonical({ format: "shipped-agents/report/v1", deliverable, deliverableHash, transcript: tx.lines(), attestation: { ...(await attest(reportData)), reportData }, ...salt });
    if (files) {
      d.files!.archives.reserve(taskId);
      const archive = d.files!.archives.writer(taskId);
      archive.write(files);
      archive.finish();
      d.files!.archives.release(taskId);
    }
    if (task.state !== "working") d.store.tasks.update(taskId, { state: "working" });
    d.store.tasks.update(taskId, { state: "delivered", report, ...(named ? { deliverable: canonical(deliverable) } : {}) });
    return { report, envelope: envelopeOf(report, !privateHire(terms)) };
  }

  /**
   * What the worker posts on a delivered job, as the desk's hook makes it: step one's hash for a job delivered in two
   * steps, the envelope's for another parties report, the report's otherwise.
   */
  async function postDelivered(taskId: string) {
    const task = d.store.tasks.get(taskId)!;
    const { uri, hash } = d.desk.hooks.evidenceFor(task, task.report!);
    const data = encodeAbiParameters([{ type: "string" }, { type: "bytes32" }], [uri, hash as Hash]);
    return send(agent, DEEDS, concat([pad(numberToHex(BigInt(task.job_id!)), { size: 32 }), data]));
  }

  return {
    ...d,
    agent,
    agentId,
    opened,
    fundJob: () => {
      funded = true;
    },
    pay,
    deliver,
    postDelivered,
    stop: async () => {
      await d.stop();
      rmSync(dir, { recursive: true, force: true });
      rmSync(d.config.dataDir, { recursive: true, force: true });
    },
  };
}

export type HireWorld = Awaited<ReturnType<typeof hireWorld>>;
export type { DeskWorld };
