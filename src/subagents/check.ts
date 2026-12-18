import { canonical } from "@shippedcalls/sdk";
import { isAddressEqual, recoverTypedDataAddress, type Address } from "viem";
import { partRecordOf } from "../delivery.ts";
import { verifyLines, type Line } from "../lines.ts";
import { PLAIN, type Plain } from "./contain.ts";
import { assemble, certificateData, hashOf, manifestData, outputHash, outputsOf, partData, SUBAGENTS_FORMAT, titleOf, unsigned, type Delivered, type Manifest, type Work } from "./manifest.ts";

const signer = (data: Parameters<typeof recoverTypedDataAddress>[0]) => recoverTypedDataAddress(data).catch(() => null);

/** The parts a report or step one lists, held to the ones the client signed: as many, in that order, under their titles. */
export function checkTitles(listed: readonly { part: number; title: string }[], signed: readonly string[]): string[] {
  if (listed.length !== signed.length) return [`The terms the client signed have ${signed.length} parts, and ${listed.length} are listed.`];
  return listed.flatMap((p, i) => (p.part === i + 1 && p.title === titleOf(signed[i]!) ? [] : [`Part ${i + 1} is not listed as the client signed it.`]));
}

/** What the manifest is held to beside the report itself: the parts' titles the client signed, and the hire's own work log. */
export interface Against {
  titles?: readonly string[];
  log?: readonly Line[];
}

/**
 * Checks a report's manifest against the report that carries it: the agent's signature over the manifest, a certificate
 * from the agent for each part's own key, that key's signature over what the part delivered and its work log, and that
 * the summary, the body and the stuck list are exactly those parts, each held inside its own section. With `against`, the
 * parts are also the ones the client signed, and the hire's own work log ends each with the same subagent. Returns what
 * does not hold.
 */
export async function checkManifest(d: Delivered, against: Against = {}, ways: Readonly<Record<string, Plain>> = PLAIN): Promise<string[]> {
  const m = d.subagents;
  if (!m) return ["The terms have subagents work the parts, and the report carries no manifest of them."];
  const problems: string[] = [];
  if (m.format !== SUBAGENTS_FORMAT) return [`The manifest is in ${String(m.format)}, which this client does not know.`];
  const plain = typeof m.plain === "string" && Object.hasOwn(ways, m.plain) ? ways[m.plain]! : null;
  if (!plain) return [`The manifest says its parts were made plain as ${String(m.plain)}, which this client does not know. Update it to check this report.`];
  if (m.jobId !== d.jobId || m.agentId !== d.agentId || m.agentWallet.toLowerCase() !== d.agentWallet.toLowerCase() || m.termsHash.toLowerCase() !== d.termsHash.toLowerCase()) problems.push("The manifest is for another job, agent or terms.");
  const by = await signer({ ...manifestData(m.jobId, hashOf(unsigned(m))), signature: m.signature });
  if (!by || !isAddressEqual(by, m.agentWallet)) problems.push("The manifest's signature is not the agent's wallet's.");
  const work: Work = { jobId: m.jobId, termsHash: m.termsHash, parts: m.parts.length };
  const outputs = outputsOf(d);
  if (!outputs) return [...problems, "The report does not say where each part's section stands."];
  const listed = m.parts.map((e, i) => ({ part: e.part, title: d.parts![i]!.title }));
  problems.push(...checkTitles(listed, against.titles ?? listed.map((p) => p.title)));
  const keys = new Set<string>();
  for (const [i, e] of m.parts.entries()) {
    const logged = against.log?.findLast((l) => l.type === "part" && l.part === e.part);
    const same = !logged || (logged.type === "part" && logged.state === e.state && logged.tries === e.tries && (e.state === "delivered" ? logged.subagent === e.subagent && logged.transcript === e.record.transcript : logged.why === e.why));
    if (against.log && (!logged || !same)) problems.push(`The hire's work log ends part ${e.part} differently from the manifest.`);
    if (e.state !== "delivered") continue;
    const output = outputs[i]!;
    const [certified, signed] = await Promise.all([signer({ ...certificateData(work, e.part, e.subagent), signature: e.certificate }), signer({ ...partData(work, e.part, e.output, e.record.transcript), signature: e.signature })]);
    if (!certified || !isAddressEqual(certified, m.agentWallet)) problems.push(`Part ${e.part}'s subagent has no certificate from the agent.`);
    if (!signed || !isAddressEqual(signed, e.subagent as Address)) problems.push(`Part ${e.part} is not signed by its subagent.`);
    if (outputHash(output) !== e.output) problems.push(`Part ${e.part}'s section is not what its subagent signed.`);
    if (canonical(plain(output)) !== canonical(output)) problems.push(`Part ${e.part} holds a line break, a space, a code fence, HTML or a link definition that is not made plain.`);
    if (keys.has(e.subagent.toLowerCase())) problems.push(`Part ${e.part} names the subagent of another part.`);
    keys.add(e.subagent.toLowerCase());
  }
  const again = assemble(m.parts.map((e, i) => ({ title: d.parts![i]!.title, output: outputs[i]!, ...(e.state === "delivered" ? { subagent: e.subagent } : { why: e.why }) })));
  if (again.body !== d.body || again.summary !== d.summary || canonical(again.stuck) !== canonical(d.stuck)) problems.push("The report holds text outside the parts its manifest lists.");
  return problems;
}

/**
 * Checks the parts' own work logs against the manifest: each chains from its first line to the hash its subagent signed,
 * and holds exactly the requests and paid calls the manifest counts.
 */
export async function checkLogs(m: Manifest, logs: Readonly<Record<string, readonly Line[]>>): Promise<string[]> {
  const problems: string[] = [];
  for (const e of m.parts) {
    if (e.state !== "delivered") continue;
    const lines = logs[e.part];
    if (!lines?.length) problems.push(`Part ${e.part}'s work log is missing.`);
    else if (verifyLines(lines) !== null || lines.at(-1)!.hash !== e.record.transcript) problems.push(`Part ${e.part}'s work log is not the one its subagent signed.`);
    else if (canonical(partRecordOf(lines)) !== canonical(e.record)) problems.push(`Part ${e.part}'s work log holds other requests or paid calls than the manifest counts.`);
    // A hundred logs are hashed line by line: a page stays responsive between them.
    await new Promise((resolve) => setTimeout(resolve));
  }
  return problems;
}
