// The frozen digest of a kit version: 20,000 agents, drawn from fixed draft ids by the code as it is, hashed in groups
// of a thousand. The kit tool stores it for every issued version and refuses a rebuild that changes it, and the tests
// hold the code to it, so neither a change to the parts nor a change to the rules can alter one agent in twenty thousand
// unseen.

import { createHash } from "node:crypto";
import { agentOf } from "./agent.ts";
import { createKit, SLOT_ORDER, type Kit } from "./kit.ts";

export const FROZEN_AGENTS = 20_000;
const GROUP = 1_000;

/** The nth fixed draft id a version's digest draws. */
export function frozenSeed(version: number, n: number): string {
  const h = createHash("sha256").update(`frozen-${version}-${n}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** One sha256 per thousand agents: each agent's build, its seven parts and its fittings, one line each. */
export function frozenDigest(kit: Kit, version: number, count = FROZEN_AGENTS): string[] {
  const api = createKit(kit);
  const out: string[] = [];
  for (let start = 0; start < count; start += GROUP) {
    const lines: string[] = [];
    for (let n = start; n < Math.min(count, start + GROUP); n++) {
      const { recipe } = agentOf(kit, frozenSeed(version, n), version, api);
      lines.push([recipe.build, ...SLOT_ORDER.map((s) => recipe.slots[s]), ...recipe.attach.map((a) => `${a.mount}:${a.type}`)].join(" "));
    }
    out.push(createHash("sha256").update(lines.join("\n")).digest("hex"));
  }
  return out;
}
