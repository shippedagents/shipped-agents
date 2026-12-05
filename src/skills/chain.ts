// The skill chain records, for each hire, which of the skills named in its terms the agent loaded: one line per hire
// and skill, hash-chained like the public ledger (src/checkpoints.ts) and attested by the same checkpoints. A line carries only
// what the hire's public terms already carry: the engagement, the skill's name and hash, and a catalog skill's versions.
// A seat's own skill under terms that keep its name private (v2) is recorded by its hash in place of the name.
// A run's terms name no skills, and the runtime's built-in tools are not skills, so neither is on it.
import { zeroHash, type Hash } from "viem";
import { canonical, hashJson } from "@shippedcalls/sdk";

export interface SkillLine {
  agentId: string;
  n: number;
  /** The Engagement Registry id of the hire the skill was loaded for. */
  engagement: string;
  kind: "catalog" | "upload";
  name: string;
  /** The skill hash the terms name, which the loaded files hashed to. */
  skillHash: Hash;
  /** A catalog skill's catalog version and its own version, as the terms pin them; null for a seat's own skill. */
  catalogVersion: number | null;
  version: string | null;
  prev: Hash;
  hash: Hash;
}

export type SkillLoad = Pick<SkillLine, "engagement" | "kind" | "name" | "skillHash" | "catalogVersion" | "version">;

/** The head of a chain with no lines, as a checkpoint states it for an agent that has loaded no named skill yet. */
export const EMPTY_SKILLS = { count: 0, head: zeroHash as Hash };

/** The next line of an agent's chain, after `count` lines ending in `prev`. */
export function skillLine(agentId: string, count: number, prev: Hash, load: SkillLoad): SkillLine {
  const draft = { agentId, n: count, engagement: load.engagement, kind: load.kind, name: load.name, skillHash: load.skillHash.toLowerCase() as Hash, catalogVersion: load.catalogVersion, version: load.version, prev };
  return { ...draft, hash: hashJson(draft) };
}

const HASH = /^0x[0-9a-f]{64}$/;

/**
 * Where a skill chain stops following from itself, or null when it holds: each line hashes to its `hash` and names the
 * one before as `prev`, `n` counts from 0, and each line is well formed. Needs nothing but the lines.
 */
export function skillsBrokenAt(lines: readonly SkillLine[], agentId: string): { at: number; reason: string } | null {
  let prev: Hash = zeroHash;
  for (const [i, line] of lines.entries()) {
    const fail = (reason: string) => ({ at: i, reason });
    const { hash, ...draft } = line;
    if (line.agentId !== agentId) return fail(`Skill line ${i} belongs to agent ${line.agentId}.`);
    if (line.n !== i) return fail(`Skill line ${i} has n ${line.n}.`);
    if (line.prev !== prev) return fail(`Skill line ${i} does not follow from the line before it.`);
    if (hashJson(draft) !== hash) return fail(`Skill line ${i} does not hash to the hash it states.`);
    if (!/^\d+$/.test(line.engagement) || !line.name || !HASH.test(line.skillHash)) return fail(`Skill line ${i} is not well formed.`);
    const catalog = line.kind === "catalog" && Number.isInteger(line.catalogVersion) && typeof line.version === "string";
    const upload = line.kind === "upload" && line.catalogVersion === null && line.version === null;
    if (!catalog && !upload) return fail(`Skill line ${i} is neither a catalog skill nor a seat's own skill.`);
    prev = hash;
  }
  return null;
}

/** Parses a skill export, or its lines: one canonical JSON line each. A line that is not in canonical form is refused. */
export function parseSkillExport(text: string | readonly string[]): SkillLine[] {
  const lines = typeof text === "string" ? text.split("\n") : [...text];
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line, i) => {
    let parsed: SkillLine;
    try {
      parsed = JSON.parse(line) as SkillLine;
    } catch {
      throw new Error(`Line ${i + 1} of the skill export is not JSON.`);
    }
    if (canonical(parsed) !== line) throw new Error(`Line ${i + 1} of the skill export is not in canonical form.`);
    return parsed;
  });
}
