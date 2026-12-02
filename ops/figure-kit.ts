// Rebuilds web/kit/ (the parts the web app and the record pages draw agents from) out of the parts kit's lab folder,
// and the fixture the tests hold the assembler's port to.
//
//   node --disable-warning=ExperimentalWarning ops/figure-kit.ts --lab <the kit's folder>
//
// It copies only what the default kit can pick: parts drawn from text alone (`source: "original"`) at the lab's kit
// version, each display file byte for byte, and each torso's gold core layer through cwebp at a smaller size (it loads
// only once money is in). It stops, writing nothing, when any other part would be copied, or when an agent of a version
// already issued would change: every part such a version can pick stays in the kit with the same bytes, geometry and
// order, and every issued version draws the 20,000 agents its frozen digest names. It also writes src/figure/version.ts
// and test/fixtures/kit-recipes.json, the lab's own choices for 300 order numbers and 200 draft ids, with the layouts of
// the first 20 of each. A refusal leaves nothing behind, the staging folder included.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { frozenDigest } from "../src/figure/frozen.ts";
import type { Kit, KitPart } from "../src/figure/kit.ts";

const ROOT = join(import.meta.dirname, "..");
const OUT = join(ROOT, "web", "kit");
const FIXTURE = join(ROOT, "test", "fixtures", "kit-recipes.json");
const CORE_QUALITY = ["-q", "55", "-alpha_q", "60", "-m", "6", "-metadata", "none"];

const flag = (name: string) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
};
/** A refusal: said on stderr with exit code 1, after the staging folder is removed. */
class Refusal extends Error {}
const fail = (message: string): never => {
  throw new Refusal(message);
};

async function main() {
  const labArg = flag("--lab") ?? process.env.KIT_LAB;
  if (!labArg) fail("Name the parts kit's folder: --lab <folder>, the one holding manifest.json, assemble.js and parts/.");
  const lab = resolve(labArg!);
  for (const f of ["manifest.json", "assemble.js", "compositor.js", "parts"]) if (!existsSync(join(lab, f))) fail(`${lab} has no ${f}: name the parts kit's own folder.`);

  type LabPart = { id: string; slot: KitPart["slot"]; build: string; fits: KitPart["fits"]; unfit?: Record<string, string>; since: number; status: string; source: string; side: "L" | "R" | null; size: [number, number]; units: number; axis: "w" | "h"; sockets: KitPart["sockets"]; profile: KitPart["profile"]; mounts?: string[] | null; file: string; core?: string; coreR?: number };
  const man = JSON.parse(readFileSync(join(lab, "manifest.json"), "utf8")) as { version: number; parts: LabPart[] };
  const { createKit } = (await import(pathToFileURL(join(lab, "assemble.js")).href)) as { createKit: (m: unknown, o?: { sources: string[] }) => LabKit };
  const { layoutRobot } = (await import(pathToFileURL(join(lab, "compositor.js")).href)) as { layoutRobot: (r: unknown, m: unknown) => { items: LabItem[] } };
  interface LabKit {
    version: number;
    builds: (v: number) => string[];
    eligible: (slot: string, build: string, v: number) => string[];
    attachSets: (v: number) => { per: Record<string, string[]> };
    space: (v: number) => { size: bigint };
    recipe: (seed: string, o: { version: number; order: number | bigint }) => { build: string; slots: Record<string, string>; attach: { mount: string; type: string }[] };
  }
  interface LabItem {
    part: { id: string };
    x: number;
    y: number;
    w: number;
    h: number;
    mirror: boolean;
    angle: number;
  }

  const version = man.version;
  const kit = createKit(man, { sources: ["original"] });

  // Everything the original-only kit can pick at this version, in the lab's own order.
  const picks = new Set<string>();
  for (const build of kit.builds(version)) for (const slot of ["head", "torso", "pelvis", "shoulder", "arm", "leg", "back"]) for (const id of kit.eligible(slot, build, version)) if (id !== "none") picks.add(id);
  for (const ids of Object.values(kit.attachSets(version).per)) for (const id of ids) picks.add(id);
  const byId = new Map(man.parts.map((p) => [p.id, p]));
  const foreign = [...picks].filter((id) => byId.get(id)?.source !== "original");
  if (foreign.length) fail(`Refusing to copy parts not drawn from text alone: ${foreign.join(", ")}. The kit for this repository takes source "original" only.`);
  const chosen = man.parts.filter((p) => picks.has(p.id));

  const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const previous: (Omit<Kit, "parts"> & { parts: (KitPart & { from?: Record<string, string> })[] }) | null = existsSync(join(OUT, "kit.json")) ? JSON.parse(readFileSync(join(OUT, "kit.json"), "utf8")) : null;
  const before = new Map((previous?.parts ?? []).map((p) => [p.id, p]));

  const work = mkdtempSync(join(tmpdir(), "sa-kit-"));
  const staged = join(work, "parts");
  mkdirSync(staged);
  const parts: (KitPart & { from: Record<string, string> })[] = [];
  try {
    for (const p of chosen) {
      const src = readFileSync(join(lab, "parts", p.file));
      copyFileSync(join(lab, "parts", p.file), join(staged, p.file));
      const entry: KitPart & { from: Record<string, string> } = {
        id: p.id,
        slot: p.slot,
        build: p.build,
        fits: p.fits,
        ...(p.unfit ? { unfit: p.unfit } : {}),
        since: p.since,
        side: p.side ?? null,
        size: p.size,
        units: p.units,
        axis: p.axis,
        sockets: p.sockets,
        profile: p.profile,
        ...(p.slot === "attach" ? { mounts: p.mounts ?? [] } : {}),
        file: `parts/${p.file}`,
        bytes: src.length,
        sha256: sha(src),
        from: { file: sha(src) },
      };
      if (p.core) {
        const coreSrc = readFileSync(join(lab, "parts", p.core));
        const kept = before.get(p.id);
        const out = join(staged, p.core);
        // A core already in the kit from the same drawing is kept as it is, so a rerun never changes an issued agent.
        if (kept?.core && kept.from?.core === sha(coreSrc) && existsSync(join(OUT, kept.core.file))) copyFileSync(join(OUT, kept.core.file), out);
        else {
          const png = join(work, `${p.id}-core.png`);
          try {
            execFileSync("dwebp", ["-quiet", join(lab, "parts", p.core), "-o", png]);
            execFileSync("cwebp", ["-quiet", ...CORE_QUALITY, png, "-o", out]);
          } catch {
            fail("cwebp and dwebp (libwebp) are needed to write the core layers. Install libwebp and run this again.");
          }
        }
        const bytes = readFileSync(out);
        entry.core = { file: `parts/${p.core}`, bytes: bytes.length, sha256: sha(bytes) };
        entry.coreR = p.coreR;
        entry.from.core = sha(coreSrc);
      }
      parts.push(entry);
    }

    // An issued version's agents never change: each part it can pick stays, unchanged and in the same order.
    const issued = previous?.issued ?? [];
    const last = Math.max(0, ...issued);
    const stamp = (p: KitPart) => JSON.stringify({ ...p, from: undefined });
    const kept = (previous?.parts ?? []).filter((p) => p.since <= last);
    const now = new Map(parts.map((p) => [p.id, p]));
    const changed = kept.filter((p) => !now.has(p.id) || stamp(now.get(p.id)!) !== stamp(p));
    if (changed.length) fail(`Kit version${issued.length > 1 ? "s" : ""} ${issued.join(", ")} would change: ${changed.map((p) => p.id).join(", ")} ${now.has(changed[0]!.id) ? "differs" : "is gone"}. Agents already issued keep their parts; add new parts at a new version instead.`);
    const order = parts.filter((p) => p.since <= last).map((p) => p.id);
    if (JSON.stringify(order) !== JSON.stringify(kept.map((p) => p.id))) fail("The parts an issued kit version can pick would come in another order, which would change its agents.");
    const late = parts.filter((p) => !before.has(p.id) && p.since <= last);
    if (late.length) fail(`${late.map((p) => p.id).join(", ")} would join kit version ${last}, which is already issued.`);

    // The code draws an issued version's agents as it always has: 20,000 of them, by fixed draft ids, digest for digest.
    const out: Kit & { sources: string[] } = { format: "shipped-agents/kit/v1", version, issued: [...new Set([...issued, version])].sort((a, b) => a - b), sources: ["original"], parts, frozen: {} };
    for (const v of out.issued) {
      const digest = frozenDigest(out, v);
      const was = previous?.frozen?.[v];
      const moved = was ? digest.filter((h, i) => h !== was[i]).length : 0;
      if (moved) fail(`Kit version ${v} would draw other agents: ${moved} of its ${digest.length} groups of a thousand frozen agents differ. Agents already issued never change; put a new rule behind a new kit version.`);
      out.frozen![v] = digest;
    }
    rmSync(join(OUT, "parts"), { recursive: true, force: true });
    mkdirSync(join(OUT, "parts"), { recursive: true });
    for (const f of readdirSync(staged)) copyFileSync(join(staged, f), join(OUT, "parts", f));
    writeFileSync(join(OUT, "kit.json"), `${JSON.stringify(out, null, 1)}\n`);
    writeFileSync(join(ROOT, "src", "figure", "version.ts"), `// Written by ops/figure-kit.ts: the kit version a new build is pinned to, and every version that holds agents.\nexport const KIT_VERSION = ${version};\nexport const KIT_ISSUED: readonly number[] = [${out.issued.join(", ")}];\n`);

    // The lab's own choices, for the port's tests: order numbers as the lab numbers them, and draft ids as the console
    // issues them, each reduced into the space.
    const uuid = (n: number) => {
      const h = createHash("sha256").update(`draft-${n}`).digest("hex");
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
    };
    const size = kit.space(version).size;
    const round = (v: number) => Math.round(v * 1e6) / 1e6;
    const cases = [
      ...Array.from({ length: 300 }, (_, n) => ({ seed: `order-${n}`, order: BigInt(n) })),
      ...Array.from({ length: 200 }, (_, n) => {
        const seed = uuid(n);
        return { seed, order: BigInt(`0x${seed.replace(/-/g, "")}`) % size };
      }),
    ].map(({ seed, order }, i) => {
      const r = kit.recipe(seed, { version, order });
      const entry: Record<string, unknown> = { seed, order: order.toString(), build: r.build, slots: r.slots, attach: r.attach };
      if (i < 20 || (i >= 300 && i < 320)) entry.layout = layoutRobot(r, man).items.map((it) => [it.part.id, round(it.x), round(it.y), round(it.w), round(it.h), it.mirror, round(it.angle)]);
      return entry;
    });
    mkdirSync(join(ROOT, "test", "fixtures"), { recursive: true });
    writeFileSync(FIXTURE, `${JSON.stringify({ version, space: size.toString(), cases })}\n`);
    const total = parts.reduce((a, p) => a + p.bytes + (p.core?.bytes ?? 0), 0);
    console.log(`kit version ${version}: ${parts.length} parts, ${(total / 1024).toFixed(0)} KB in web/kit/parts; fixture with ${cases.length} agents`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (error) {
  if (!(error instanceof Refusal)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
