import { canonical } from "@shippedcalls/sdk";
import { isAddressEqual, recoverTypedDataAddress, type Address } from "viem";
import { partRecordOf } from "../delivery.ts";
import type { Check } from "../client/report.ts";
import { verifyLines, type Line } from "../lines.ts";
import { plural } from "../plural.ts";
import { PLAIN_LISTED, PLAIN_WAYS, plainLeast, type PlainWay } from "./contain.ts";
import { assemble, certificateData, hashOf, manifestData, outputHash, outputsOf, partData, SUBAGENTS_FORMAT, titleOf, unsigned, type Delivered, type Manifest, type PartEntry, type PartOutput, type Work } from "./manifest.ts";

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
  /** When the terms the client signed were quoted: no part of the hire is older, whatever its work log says. */
  issuedAt?: number;
}

/**
 * A part's time, for the way it has to be made plain: when its work log ended, and never before the terms were quoted,
 * so a hire quoted after a way took over is held to it whatever the desk's clock said.
 */
const partTime = (e: Extract<PartEntry, { state: "delivered" }>, issuedAt?: number) => Math.max(e.record.at, issuedAt ?? 0);

/**
 * Checks a report's manifest against the report that carries it: the agent's signature over the manifest, a certificate
 * from the agent for each part's own key, that key's signature over what the part delivered and its work log, and that
 * the summary, the body and the stuck list are exactly those parts, each held inside its own section and made plain the
 * way its entry names, no older than its time asks for. With `against`, the parts are also the ones the client signed,
 * and the hire's own work log ends each with the same subagent. Returns what does not hold. A part made plain in a way
 * this client does not know is not checked for it, and `unknownWays` names those ways, for the caller to say so.
 */
export async function checkManifest(d: Delivered, against: Against = {}, ways: readonly PlainWay[] = PLAIN_WAYS, listedAt = PLAIN_LISTED): Promise<string[]> {
  const m = d.subagents;
  if (!m) return ["The terms have subagents work the parts, and the report carries no manifest of them."];
  const problems: string[] = [];
  if ((m.format as string) === "shipped-agents/subagents/v1") return ["The manifest is in shipped-agents/subagents/v1, from before each part named the way its text was made plain. This client reads v2 alone."];
  if (m.format !== SUBAGENTS_FORMAT) return [`The manifest is in ${String(m.format)}, which this client does not know.`];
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
    problems.push(...plainProblems(e, output, { ways, listed: listedAt, deliveredAt: d.deliveredAt, issuedAt: against.issuedAt }));
    if (keys.has(e.subagent.toLowerCase())) problems.push(`Part ${e.part} names the subagent of another part.`);
    keys.add(e.subagent.toLowerCase());
  }
  const again = assemble(m.parts.map((e, i) => ({ title: d.parts![i]!.title, output: outputs[i]!, ...(e.state === "delivered" ? { subagent: e.subagent } : { why: e.why }) })));
  if (again.body !== d.body || again.summary !== d.summary || canonical(again.stuck) !== canonical(d.stuck)) problems.push("The report holds text outside the parts its manifest lists.");
  return problems;
}

/** A client allows a part's work log to end this far after the report was delivered, for clocks a little apart. */
const LOG_AHEAD = 300;

/**
 * What does not hold of the way a part's text was made plain: the way its entry names leaves it as it is, and is no
 * older than the way every part from its time on is held to. Its time is when its work log ended, which the part's
 * signature covers and `checkLogs` holds to the log, never before the terms were quoted and never after the report was
 * delivered, so a desk cannot name an older way for a part than its time allows. A way this client does not know fails
 * for a part from before this client's list of ways, which would name it; for a later part it is only not checked.
 */
function plainProblems(e: Extract<PartEntry, { state: "delivered" }>, output: PartOutput, { ways, listed, deliveredAt, issuedAt }: { ways: readonly PlainWay[]; listed: number; deliveredAt?: number; issuedAt?: number }): string[] {
  const at = partTime(e, issuedAt);
  const named = ways.findIndex((w) => w.name === e.plain);
  if (named < 0) return at > listed ? [] : [`Part ${e.part} is made plain as ${String(e.plain)}, which is no way any desk had used by ${new Date(listed * 1000).toISOString()}, when this client's list of ways was made, and the part is older than that.`];
  const problems: string[] = [];
  if (deliveredAt !== undefined && e.record.at > deliveredAt + LOG_AHEAD) problems.push(`Part ${e.part}'s work log ends after the report was delivered.`);
  const least = plainLeast(at, ways);
  if (named < ways.indexOf(least)) problems.push(`Part ${e.part} is made plain as ${e.plain}, and every part delivered since ${new Date(least.since * 1000).toISOString()} is held to ${least.name} or a later way.`);
  if (canonical(ways[named]!.plain(output)) !== canonical(output)) problems.push(`Part ${e.part} holds a line break, a space, a code fence, HTML or a link definition that is not made plain.`);
  return problems;
}

/**
 * The `subagents` check, from what `checkManifest` found: failed on any problem; not checked, never passed, when a part
 * is made plain in a way this client does not know or the parts could not be compared with the ones the client signed.
 */
export function subagentsCheck({ problems, count, unknown, unread }: { problems: readonly string[]; count: number; unknown: readonly string[]; unread: string | null }): { checks: Check[]; notChecked: { name: string; detail: string }[] } {
  const signatures = `each of the ${plural(count, "part")} is signed by a subagent the agent certified, the agent signed the list of them, and the report holds exactly those parts`;
  if (problems.length) return { checks: [{ name: "subagents", ok: false, detail: problems.join(" ") }], notChecked: [] };
  const unchecked = [
    ...(unknown.length ? [`Parts are made plain in a way this client does not know (${unknown.join(", ")}), so they were not checked for it: update the client to check them.`] : []),
    ...(unread !== null ? [`The parts were not compared with the ones the client signed: ${unread}`] : []),
  ];
  if (unchecked.length) return { checks: [], notChecked: [{ name: "subagents", detail: `${unchecked.join(" ")} Apart from that, ${signatures}.` }] };
  return { checks: [{ name: "subagents", ok: true, detail: `${signatures[0]!.toUpperCase()}${signatures.slice(1)}, as the client signed them.` }], notChecked: [] };
}

/**
 * The ways a manifest names for parts newer than this client's list of ways that this client does not know: those parts
 * are not checked for them. An unknown way for an older part is a failure `checkManifest` names.
 */
export const unknownWays = (m: Manifest, { ways = PLAIN_WAYS, listed = PLAIN_LISTED, issuedAt }: { ways?: readonly PlainWay[]; listed?: number; issuedAt?: number } = {}) =>
  [...new Set(m.parts.flatMap((e) => (e.state === "delivered" && !ways.some((w) => w.name === e.plain) && partTime(e, issuedAt) > listed ? [String(e.plain)] : [])))];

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
    else {
      const { at, ...counted } = partRecordOf(lines);
      const { at: listedAt, ...listed } = e.record;
      if (at !== listedAt) problems.push(`Part ${e.part}'s work log ends at another time than the manifest says.`);
      if (canonical(counted) !== canonical(listed)) problems.push(`Part ${e.part}'s work log holds other requests or paid calls than the manifest counts.`);
    }
    // A hundred logs are hashed line by line: a page stays responsive between them.
    await new Promise((resolve) => setTimeout(resolve));
  }
  return problems;
}
