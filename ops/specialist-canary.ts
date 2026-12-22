import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { getAddress, isAddress, zeroAddress, type Address } from "viem";
import { usdgToUnits } from "@shippedcalls/sdk";
import { CHAIN_ID, IDENTITY_REGISTRY } from "../src/chain.ts";
import { createClient, DEFAULT_DESK, ShippedError, type QuoteView, type ReportResult, type ShippedAgents, type TaskView } from "../src/client.ts";
import { formatUsdg } from "../src/client/checks.ts";
import { loadAccount, nodeChecks } from "../src/client/node.ts";
import { readPins } from "../src/verify.ts";
import { guard } from "../src/net.ts";

const help = `node ops/specialist-canary.ts [--pins FILE] [--lead ID] [--specialist ID] [--max USDG]
  Checks availability, both agents' runtime evidence and the public source. No wallet or quote.
  Pin the registry and till in SHIPPED_AGENTS_REGISTRY and SHIPPED_AGENTS_TILL.
  Add --pins FILE --live --max 1 to sign and pay once with the SDK wallet for a PUBLIC task on Robinhood Chain.
  Eight minutes at up to 0.1 USDG plus a 0.2 USDG specialist fee. No paid APIs.
  To check an existing public delivery without paying again, use --verify TASK_ID --terms-hash HASH.`;
const source = "https://www.rfc-editor.org/rfc/rfc2606.txt";
const brief = `Write a short guide for documentation writers to the four reserved top-level domains in RFC 2606. Start with the source check from the specialist included in this commission. Use the desk's built-in hire_agent tool once with no arguments to obtain it. The specialist fee is already reserved separately in the signed hire. Make no API purchases or other payments. Check the evidence, list each domain with its leading dot, explain which one to use in documentation and cite ${source}. Omit names, addresses and wallet information.`;
const assignment = `Read ${source} using http_request. In your body, cite section 2 and its URL, list all four reserved top-level domains with their leading dots, and explain each intended use. Omit personal and contact information.`;
const minutes = 8;
const fee = "0.2";
const feeUnits = usdgToUnits(fee);
const limit = usdgToUnits("1");
const validId = /^[1-9]\d{0,19}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const hash = /^0x[0-9a-f]{64}$/i;
const names = (text: string) => new Set(text.toLowerCase().match(/\.(?:test|example|invalid|localhost)\b/g)).size === 4;

class CanaryError extends Error {}
function requireThat(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CanaryError(message);
}

function address(value: unknown): Address {
  requireThat(typeof value === "string" && isAddress(value, { strict: false }) && value !== zeroAddress, "Missing or invalid address in the desk or agent record.");
  return getAddress(value);
}

async function sourceBytes() {
  const net = guard({ limits: { maxBytes: 32_000, timeoutMs: 15_000, requests: 1 } });
  const response = await net.fetch(source, { redirect: "manual" });
  requireThat(response.ok && /^text\/plain\b/i.test(response.headers.get("content-type") ?? "") && !net.truncated(response), "The RFC source was unavailable or truncated.");
  return new Uint8Array(await response.arrayBuffer());
}

async function worker(client: ShippedAgents, agentId: string, registry: Address, pinned: boolean) {
  const check = await client.verifyAgent(agentId, { allowUnattested: false });
  // The SDK's ok also covers checks it could not make, including unavailable Intel collateral.
  requireThat(check.ok && check.agentId === agentId && check.chainId === CHAIN_ID &&
    address(check.registry) === registry && address(check.identity) === IDENTITY_REGISTRY &&
    (check.quote as { ok?: boolean } | null)?.ok === true, `Could not verify agent ${agentId} on Robinhood Chain with Intel collateral.`);
  if (pinned) requireThat(check.verified === true, `Agent ${agentId} did not pass every pinned release check.`);
  return { agentId, wallet: address(check.wallet), provider: address(check.provider) };
}

function settled(task: TaskView) {
  if (task.state === "failed" || task.state === "refunded") return true;
  return task.state === "delivered" && !!task.payment && ["released", "split", "refunded", "void"].includes(task.payment.state);
}

const required = ["task", "terms", "envelope", "transcript", "deliverable", "attestation", "engagement", "enclave", "runtime", "intel", "release", "meter", "specialist", "split_receipt"];

export function receipt(result: ReportResult, taskId: string, termsHash: string, sourceHash: string, cap: bigint, payer?: Address) {
  const { task, report, verdict } = result;
  const missing = required.filter(name => !verdict.checks.some(c => c.name === name && c.ok));
  requireThat(verdict.ok && !verdict.notChecked.length && !missing.length,
    missing.length ? `Missing or failed report checks include ${missing.join(", ")}.` : "The SDK could not complete all report checks.");
  const d = report?.deliverable;
  const bill = d?.meter;
  const work = d?.specialist;
  const p = task.payment;
  const second = p?.specialist;
  requireThat(task.id === taskId && task.visibility === "public" && task.state === "delivered" && d?.taskId === taskId &&
    d.termsHash === termsHash && p && bill && second && (p.state === "released" || p.state === "split"), "Expected the settled public report for this exact task and quote.");
  requireThat(work && second.agentId === work.agentId && work.agentId !== d.agentId && address(work.wallet) === address(second.wallet) &&
    address(p.agentWallet) === address(d.agentWallet) && address(work.wallet) !== address(d.agentWallet) &&
    (!payer || address(p.payer) === payer) && second.fee === feeUnits.toString() && second.paid === second.fee &&
    bill.specialistFee === second.paid && bill.apiSpend === "0", "Both workers must deliver and receive distinct, confirmed payouts. No API reimbursement is allowed.");
  const rate = BigInt(bill.perMinute);
  const ceiling = rate * BigInt(minutes) + feeUnits;
  requireThat(rate > 0n && ceiling <= cap && ceiling <= limit && p.amount === ceiling.toString() && bill.charge === p.released &&
    bill.refund === p.refunded && BigInt(p.refunded) + BigInt(p.released) === ceiling, "The payment does not reconcile with the eight-minute cap.");
  const transactions = [p.settledTx, p.agentTx, second.tx, ...(p.refunded === "0" ? [] : [p.movedTx])];
  requireThat(transactions.every(tx => tx && hash.test(tx)) && new Set(transactions.map(tx => tx!.toLowerCase())).size === transactions.length,
    "Missing or repeated transaction reference.");
  requireThat(work.sources?.some(s => s.url === source && s.sha256 === sourceHash && s.truncated === false) &&
    names(work.body) && work.body.includes(source) && names(d.body) && d.body.includes(source), "The specialist's signed source or the lead's cited findings are incomplete.");
  return {
    taskId, termsHash, source, sourceHash, fundingTx: p.settledTx,
    lead: { id: d.agentId, paidUSDG: formatUsdg(BigInt(p.released) - feeUnits), tx: p.agentTx },
    specialist: { id: second.agentId, paidUSDG: fee, tx: second.tx },
    chargedUSDG: formatUsdg(BigInt(p.released)), refundedUSDG: formatUsdg(BigInt(p.refunded)), refundTx: p.refunded === "0" ? null : p.movedTx,
  };
}

interface Options {
  env?: NodeJS.ProcessEnv;
  makeClient?: typeof createClient;
  account?: typeof loadAccount;
  readSource?: typeof sourceBytes;
  log?: (line: string) => void;
}

export async function canary(argv: string[], { env = process.env, makeClient = createClient, account = loadAccount, readSource = sourceBytes, log = console.log }: Options = {}) {
  const { values, tokens } = parseArgs({ args: argv, tokens: true, options: {
    pins: { type: "string" }, lead: { type: "string" }, specialist: { type: "string" }, max: { type: "string" }, live: { type: "boolean" },
    verify: { type: "string" }, "terms-hash": { type: "string" }, help: { type: "boolean" },
  } });
  requireThat(tokens.length === Object.keys(values).length, "Pass each option at most once.");
  if (values.help) return log(help);
  const { lead, specialist, live, verify, "terms-hash": termsHash } = values;
  requireThat(!live || values.max !== undefined, "Live payment requires --live and an explicit --max of at most 1 USDG.");
  const max = values.max ?? "1";
  requireThat(/^\d{1,12}(\.\d{1,6})?$/.test(max) && usdgToUnits(max) > 0n && usdgToUnits(max) <= limit, "Choose a positive --max of at most 1 USDG.");
  const cap = usdgToUnits(max);
  if (verify !== undefined || termsHash !== undefined) {
    requireThat(!live && lead === undefined && specialist === undefined && verify && uuid.test(verify) && termsHash && hash.test(termsHash), "Use --verify TASK_ID with --terms-hash HASH alone.");
  }
  requireThat([lead, specialist].every(id => id === undefined || validId.test(id)) && (!lead || lead !== specialist), "Use distinct decimal worker IDs.");
  const desk = env.SHIPPED_AGENTS_URL ?? DEFAULT_DESK;
  requireThat(URL.canParse(desk) && new URL(desk).protocol === "https:" && new URL(desk).origin === desk, "Use an HTTPS desk origin without credentials or a path.");
  requireThat((env.SHIPPED_AGENTS_CHAIN_ID ?? "4663") === "4663", "The canary runs on Robinhood Chain 4663 only.");
  requireThat(!env.SHIPPED_AGENTS_PUBLIC_URL || env.SHIPPED_AGENTS_PUBLIC_URL === desk, "Use the desk directly at its public address.");
  const rpc = env.SHIPPED_AGENTS_RPC;
  requireThat(!live || values.pins, "Use --pins with the verified release file before paying.");
  requireThat(!verify || !values.pins, "The receipt checks the release at delivery. Use --pins to check current workers separately.");
  const pins = values.pins ? readPins(values.pins) : undefined;
  const options = { desk, chainId: CHAIN_ID, rpc: rpc?.split(",").map(url => url.trim()).filter(Boolean), ...nodeChecks({ rpc, pins, baseRpc: env.SHIPPED_AGENTS_BASE_RPC, pccsUrl: env.SA_PCCS_URL }),
    registry: env.SHIPPED_AGENTS_REGISTRY ? address(env.SHIPPED_AGENTS_REGISTRY) : undefined,
    till: env.SHIPPED_AGENTS_TILL ? address(env.SHIPPED_AGENTS_TILL) : undefined };
  if (live) requireThat(options.registry && options.till, "Pin the intended registry and till before commissioning work.");
  const client = makeClient(options);
  const config = await client.config();
  requireThat(config.chainId === CHAIN_ID && config.publicUrl === desk && config.runtime === "tdx" && config.work === "model", "Expected an attested model desk on Robinhood Chain.");
  const registry = address(config.engagementRegistry);
  const till = address(config.till);
  requireThat((!options.registry || options.registry === registry) && (!options.till || options.till === till), "Registry or till changed.");
  const digest = async () => {
    const bytes = await readSource();
    requireThat(names(new TextDecoder().decode(bytes)), "Unexpected RFC source.");
    return createHash("sha256").update(bytes).digest("hex");
  };
  async function check(id: string, terms: string, sourceHash: string, payer?: Address) {
    const task = await client.waitFor(id, { until: settled, timeout: 5400 });
    requireThat(task.state === "delivered", "The task did not deliver. Check its payment state before any new hire.");
    const result = await client.report(id, { termsHash: terms, allowUnattested: false });
    log(JSON.stringify({ verified: true, ...receipt(result, id, terms, sourceHash, cap, payer), report: `${desk}/v1/tasks/${id}/report` }));
  }
  if (verify && termsHash) return check(verify, termsHash, await digest());

  const available = (await client.roster()).agents.filter(a => a.free && a.takes.includes("run") && validId.test(a.agentId)).map(a => a.agentId);
  const first = lead ?? available.find(id => id !== specialist);
  const other = specialist ?? available.find(id => id !== first);
  requireThat(first && other && available.includes(first) && available.includes(other), "Two distinct free run agents are required.");
  const [a, b, sourceHash] = await Promise.all([worker(client, first, registry, live || !!pins), worker(client, other, registry, live || !!pins), digest()]);
  requireThat(a.provider === b.provider && new Set([a.wallet, b.wallet, a.provider, till]).size === 4, "Workers must share a desk and have distinct wallets apart from the provider and till.");
  if (!live && !config.runMeter?.specialists) {
    log(JSON.stringify({ dryRun: true, desk, chainId: CHAIN_ID, lead: first, specialist: other, pinned: !!pins, source, sourceHash, specialists: false }));
  }
  const meter = config.runMeter;
  requireThat(meter?.tasks && meter.specialists && meter.payout === "agent", "The desk does not advertise metered task runs with direct specialist payouts.");
  requireThat(config.takesWork && !config.paused && meter.minMinutes <= minutes && minutes <= meter.maxMinutes, "The desk cannot take an eight-minute task.");
  const rate = BigInt(meter.perMinute);
  const total = rate * BigInt(minutes) + feeUnits;
  requireThat(rate > 0n && total <= cap && (!live || env.SHIPPED_AGENTS_MAX_SPEND === undefined || total <= usdgToUnits(env.SHIPPED_AGENTS_MAX_SPEND)), "Eight minutes plus the specialist fee exceeds the spending limit.");
  const price = formatUsdg(total);
  log(JSON.stringify({ dryRun: !live, desk, chainId: CHAIN_ID, lead: first, specialist: other, minutes, rateUSDG: formatUsdg(rate),
    feeUSDG: fee, maximumUSDG: price, visibility: "public", inviteOnly: !!config.inviteOnly, source, sourceHash }));
  if (!live) return;

  const wallet = await account({ env });
  requireThat(wallet, "Set the SDK wallet or keystore for live mode.");
  const payer = address(wallet.address);
  requireThat(![a.wallet, b.wallet, a.provider, till].includes(payer), "Use a separate customer wallet.");
  const paid = makeClient({ ...options, wallet, registry, till, limit: price, confirm: step => {
    const terms = step.details.terms as QuoteView["terms"];
    requireThat(step.kind === "hire" && step.pays === total && address(step.details.payTo) === till &&
      terms.agentId === first && address(terms.agentWallet) === a.wallet && address(terms.provider) === a.provider &&
      terms.meter?.specialist?.agentId === other && address(terms.meter.specialist.wallet) === b.wallet &&
      terms.meter.specialist.fee === feeUnits.toString() && terms.meter.apiBudget === "0" && terms.visibility === "public",
      "The checked quote differs from the verified workers, till or price.");
    return true;
  } });
  const fresh = await paid.config();
  requireThat(fresh.runtime === "tdx" && fresh.work === "model" && fresh.takesWork && !fresh.paused && address(fresh.till) === till,
    "The desk changed after preflight. Run the checks again.");
  const { task, hire } = await paid.commissionRun({
    product: "run", mode: "task", minutes, agent: first, brief, client: payer, visibility: "public", apiBudget: "0",
    specialist: { agent: other, fee, brief: assignment },
  }, { maxPrice: price, onProgress: ({ step, hire }) => {
    if (step === "checked" && hire && uuid.test(hire.quote.quoteId) && hash.test(hire.quote.termsHash)) {
      log(JSON.stringify({ quoteId: hire.quote.quoteId, termsHash: hire.quote.termsHash }));
    }
  } });
  requireThat(uuid.test(task.id) && hash.test(hire.quote.termsHash), "Payment attempted. Check the original quote before any new hire.");
  log(`Check this task without paying again with --verify ${task.id} --terms-hash ${hire.quote.termsHash}`);
  return check(task.id, hire.quote.termsHash, sourceHash, payer);
}

if (import.meta.main) {
  canary(process.argv.slice(2)).catch((error: unknown) => {
    const code = error instanceof ShippedError && /^[a-z_]{1,48}$/.test(error.code) ? error.code : "canary_error";
    console.error(error instanceof CanaryError ? error.message : `The canary stopped (${code}). Use --help for options.`);
    process.exitCode = 1;
  });
}
