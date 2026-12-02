// The agent's parts kit and its assembler: which drawn parts make the agent of one order. Pure, so the web app, the
// desk's record pages and the tests read the same agent from the same seed.
//
// An agent is (seed, kit version). Every pick is among the parts of its own kit version only (a part's `since` is the
// kit version that took it in), so a later kit never changes an agent already issued. The seed is the build's draft
// id; it becomes a place in the version's space of bodies through a seeded permutation, so two orders share a body
// only by chance, about once in a trillion pairs. The assembler is a port of the parts kit's own, and its tests hold
// it to the kit's choices seed for seed.

export type Slot = "head" | "torso" | "pelvis" | "shoulder" | "arm" | "leg" | "back" | "attach";
export type BuildName = "standard" | "heavy" | "lanky" | "blocky";
export type Point = [number, number];

export interface KitFile {
  /** Under the web build's `/web/` once built; under `web/kit/` in the source tree. */
  file: string;
  bytes: number;
  sha256: string;
}

export interface KitPart extends KitFile {
  id: string;
  slot: Slot;
  /** The build class its sheet was drawn for; `fits` says which builds may use it. */
  build: string;
  fits: "all" | string[];
  /** Builds the proportion rules cannot fit it to, with the reason. */
  unfit?: Record<string, string>;
  since: number;
  /** A sided part is drawn for the viewer's left and mirrored for the right. */
  side: "L" | "R" | null;
  /** Its drawing's size in pixels, and how large it is drawn: `units` along its `axis`, in torso widths. */
  size: Point;
  units: number;
  axis: "w" | "h";
  sockets: Record<string, Point>;
  /** Its silhouette, band by band: [y, x left, x right] in its own pixels. */
  profile: [number, number, number][];
  /** For a fitting: the mount kinds it may sit on. */
  mounts?: string[] | null;
  /** For a torso: the gold layer of its core, drawn only once money is in, and the core's radius in its pixels. */
  core?: KitFile;
  coreR?: number;
}

export interface Kit {
  format: "shipped-agents/kit/v1";
  /** The newest kit version: the one a new build is pinned to. */
  version: number;
  /** Versions agents may already carry. Their parts never change. */
  issued: number[];
  parts: KitPart[];
  /** Per issued version, one sha256 per thousand of 20,000 agents the code draws from fixed draft ids (src/figure/frozen.ts). */
  frozen?: Record<string, string[]>;
}

export const SLOT_ORDER = ["head", "torso", "pelvis", "shoulder", "arm", "leg", "back"] as const;
export type BodySlot = (typeof SLOT_ORDER)[number];
export const BUILD_NAMES: readonly BuildName[] = ["standard", "heavy", "lanky", "blocky"];
export const MOUNT_KINDS = ["shoulderTop", "torsoSide", "backTop", "backWaist", "foreArmOuter", "thighOuter"] as const;
/** A mount is its kind and the robot's side: L, the robot's left, is the viewer's right. */
export const MOUNTS: readonly string[] = MOUNT_KINDS.flatMap((k) => [`${k}L`, `${k}R`]);

/** FNV-1a over the keys' text, then murmur3's finaliser, so every bit depends on every character. */
export function hashOf(...keys: (string | number)[]): number {
  let h = 0x811c9dc5;
  for (const ch of keys.join("|")) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** A pick among n, from the hash's high bits. */
export const pickOf = (n: number, ...keys: (string | number)[]) => Math.floor((hashOf(...keys) / 2 ** 32) * n);

/** A seeded permutation of 0..size-1: a balanced Feistel network on enough bits, walked until it lands inside. */
function permute(n: bigint, size: bigint, key: string): bigint {
  let bits = 2;
  while (1n << BigInt(bits) < size) bits += 2;
  const half = BigInt(bits / 2);
  const mask = (1n << half) - 1n;
  let x = n;
  do {
    let L = x >> half;
    let R = x & mask;
    for (let i = 0; i < 4; i++) [L, R] = [R, L ^ (BigInt(hashOf(key, i, R.toString())) & mask)];
    x = (L << half) | R;
  } while (x >= size);
  return x;
}

export interface Placement {
  mount: string;
  type: string;
}

export interface Recipe {
  seed: string;
  version: number;
  order: bigint | null;
  build: BuildName;
  slots: Record<BodySlot, string>;
  attach: Placement[];
}

const OPTIONAL: Partial<Record<Slot, true>> = { shoulder: true };

export function createKit(kit: Kit) {
  const fits = (p: KitPart, build: string) => (p.fits === "all" || p.fits.includes(build) || p.fits.includes("all")) && !p.unfit?.[build];
  const eligible = (slot: Slot, build: string, version: number): string[] => [...(OPTIONAL[slot] ? ["none"] : []), ...kit.parts.filter((p) => p.slot === slot && p.since <= version && fits(p, build)).map((p) => p.id)];
  const byId = new Map(kit.parts.map((p) => [p.id, p]));

  // Fitting sets, counted and decoded without listing them: groups of mounts (by index), each with its number of sets.
  const sets = new Map<number, { size: bigint; nth: (x: bigint) => Placement[]; per: Record<string, string[]> }>();
  const attachSets = (version: number) => {
    const known = sets.get(version);
    if (known) return known;
    const types = kit.parts.filter((p) => p.slot === "attach" && p.since <= version);
    const per = MOUNTS.map((m) => types.filter((p) => (p.mounts ?? []).includes(m.slice(0, -1))).map((p) => p.id));
    const groups: [number[], bigint][] = [];
    const subsets = (k: number, start = 0, acc: number[] = []): number[][] => (acc.length === k ? [acc] : MOUNTS.slice(start).flatMap((_, i) => subsets(k, start + i + 1, [...acc, start + i])));
    for (let k = 1; k <= 3; k++) {
      for (const ms of subsets(k)) {
        const n = ms.reduce((a, i) => a * BigInt(per[i]!.length), 1n);
        if (n > 0n) groups.push([ms, n]);
      }
    }
    const size = groups.reduce((a, [, n]) => a + n, 0n);
    const nth = (start: bigint): Placement[] => {
      let x = start;
      for (const [ms, n] of groups) {
        if (x >= n) {
          x -= n;
          continue;
        }
        return ms.map((i) => {
          const r = BigInt(per[i]!.length);
          const type = per[i]![Number(x % r)]!;
          x /= r;
          return { mount: MOUNTS[i]!, type };
        });
      }
      return [];
    };
    const out = { size, nth, per: Object.fromEntries(MOUNTS.map((m, i) => [m, per[i]!])) };
    sets.set(version, out);
    return out;
  };
  const builds = (version: number) => BUILD_NAMES.filter((b) => (["torso", "pelvis", "arm", "leg"] as const).every((s) => eligible(s, b, version).length));
  const space = (version = kit.version) => {
    const nAttach = attachSets(version).size || 1n;
    const per = builds(version).map((b): [BuildName, bigint] => [b, SLOT_ORDER.reduce((a, s) => a * BigInt(eligible(s, b, version).length), 1n) * nAttach]);
    return { perBuild: new Map(per), size: per.reduce((a, [, n]) => a + n, 0n) };
  };

  /** The agent of order number `order` at `version`: its place in the shuffled space, a digit per slot. */
  const recipe = (seed: string, { version = kit.version, order }: { version?: number; order: bigint }): Recipe => {
    if (version > kit.version) throw new Error(`This kit is version ${kit.version} and has no version ${version}.`);
    const bs = builds(version);
    const att = attachSets(version);
    const { perBuild, size } = space(version);
    let x = permute(order, size, `shipped-d-${version}`);
    const build = bs.find((b) => {
      const n = perBuild.get(b)!;
      if (x < n) return true;
      x -= n;
      return false;
    })!;
    const slots = {} as Record<BodySlot, string>;
    for (const s of SLOT_ORDER) {
      const list = eligible(s, build, version);
      const r = BigInt(list.length);
      slots[s] = list[Number(x % r)]!;
      x /= r;
    }
    return { seed, version, order, build, slots, attach: att.nth(x % (att.size || 1n)) };
  };

  return { version: kit.version, recipe, space, builds, eligible, attachSets, part: (id: string) => byId.get(id) ?? null };
}

export type KitApi = ReturnType<typeof createKit>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** True for a version the kit issued: one whose agents exist and never change. Other versions hold no agents. */
export const issuedIn = (kit: Pick<Kit, "issued">, version: unknown): version is number => Number.isInteger(version) && kit.issued.includes(version as number);

/** True for a seed the console issues: a draft id, a lowercase UUID. */
export const isSeed = (seed: unknown): seed is string => typeof seed === "string" && UUID.test(seed);

/** The order number a draft id stands for at `version`: its 128 bits, reduced into the version's space. */
export const orderOf = (kit: KitApi, seed: string, version: number) => BigInt(`0x${seed.replace(/-/g, "")}`) % kit.space(version).size;
