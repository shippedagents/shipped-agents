import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { agentOf, filesOf, FITTINGS } from "../src/figure/agent.ts";
import { BUILD_NAMES, createKit, isSeed, orderOf, type Kit } from "../src/figure/kit.ts";
import { landed, layoutRobot } from "../src/figure/layout.ts";
import { checkRobot } from "../src/figure/rules.ts";
import { bodyOf } from "../src/figure/claim.ts";
import { FROZEN_AGENTS, frozenDigest } from "../src/figure/frozen.ts";
import { agentSvg, moneyIn } from "../src/figure/svg.ts";
import { KIT_VERSION } from "../src/figure/version.ts";
import { createCompositor, type Context2D } from "../web/compositor.ts";

const ROOT = join(import.meta.dirname, "..");
const kit = JSON.parse(readFileSync(join(ROOT, "web", "kit", "kit.json"), "utf8")) as Kit & { sources: string[] };
const api = createKit(kit);
const fixture = JSON.parse(readFileSync(join(ROOT, "test", "fixtures", "kit-recipes.json"), "utf8")) as {
  version: number;
  space: string;
  cases: { seed: string; order: string; build: string; slots: Record<string, string>; attach: { mount: string; type: string }[]; layout?: [string, number, number, number, number, boolean, number][] }[];
};
/** Draft ids as the console issues them, the same on every run. */
const draft = (n: number) => {
  const h = createHash("sha256").update(`test-draft-${n}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const round = (v: number) => Math.round(v * 1e6) / 1e6 || 0;

test("the kit in the repository: original parts only, every file present at its hash, pinned at the version new builds take", () => {
  assert.equal(kit.format, "shipped-agents/kit/v1");
  assert.deepEqual(kit.sources, ["original"], "only parts drawn from text alone enter this kit");
  assert.equal(kit.version, KIT_VERSION);
  assert.ok(kit.issued.includes(kit.version));
  const ids = new Set<string>();
  for (const p of kit.parts) {
    assert.ok(!ids.has(p.id), `${p.id} once`);
    ids.add(p.id);
    assert.ok(p.since <= kit.version, p.id);
    for (const f of [p, ...(p.core ? [p.core] : [])]) {
      assert.match(f.file, /^parts\/[a-z0-9-]+\.webp$/, f.file);
      const bytes = readFileSync(join(ROOT, "web", "kit", f.file));
      assert.equal(bytes.length, f.bytes, f.file);
      assert.equal(createHash("sha256").update(bytes).digest("hex"), f.sha256, f.file);
    }
    assert.ok(["head", "torso", "pelvis", "shoulder", "arm", "leg", "back", "attach"].includes(p.slot), p.id);
    if (p.slot === "attach") assert.ok(p.mounts?.length, `${p.id} names its mounts`);
    if (p.slot === "torso") assert.ok(p.core && p.coreR, `${p.id} has its gold core apart`);
  }
  assert.deepEqual(api.builds(kit.version), [...BUILD_NAMES], "every build is open");
});

test("the port chooses the kit's own parts and lays them out where the kit does, seed for seed", () => {
  assert.equal(fixture.version, kit.version);
  assert.equal(api.space(fixture.version).size.toString(), fixture.space);
  for (const c of fixture.cases) {
    const r = api.recipe(c.seed, { version: fixture.version, order: BigInt(c.order) });
    assert.deepEqual({ build: r.build, slots: r.slots, attach: r.attach }, { build: c.build, slots: c.slots, attach: c.attach }, c.seed);
    if (isSeed(c.seed)) assert.equal(orderOf(api, c.seed, fixture.version).toString(), c.order, `${c.seed} reduces to the kit's order number`);
    if (!c.layout) continue;
    const items = layoutRobot(r, kit).items.map((it) => [it.part.id, round(it.x), round(it.y), round(it.w), round(it.h), it.mirror, round(it.angle)]);
    assert.deepEqual(items, c.layout, `${c.seed} laid out as the kit lays it out`);
  }
});

test("the port and the lab's own assembler agree on 2,000 orders, when the lab's kit is on this machine", { skip: process.env.KIT_LAB ? false : "KIT_LAB names the parts kit's folder" }, async () => {
  const lab = process.env.KIT_LAB!;
  const { createKit: labKit } = (await import(pathToFileURL(join(lab, "assemble.js")).href)) as { createKit: (m: unknown, o: { sources: string[] }) => { recipe: (s: string, o: { version: number; order: number }) => { build: string; slots: unknown; attach: unknown } } };
  const theirs = labKit(JSON.parse(readFileSync(join(lab, "manifest.json"), "utf8")), { sources: ["original"] });
  for (let n = 0; n < 2_000; n++) {
    const a = theirs.recipe(`order-${n}`, { version: kit.version, order: n });
    const b = api.recipe(`order-${n}`, { version: kit.version, order: BigInt(n) });
    assert.deepEqual({ build: b.build, slots: b.slots, attach: b.attach }, { build: a.build, slots: a.slots, attach: a.attach }, `order ${n}`);
  }
});

test("the kit's check passes on the first 2,000 orders and on 2,000 draft ids with every fitting placed: hands, hips, proportions, fit, mounts", () => {
  const fails: string[] = [];
  for (let n = 0; n < 2_000; n++) {
    const r = api.recipe(`order-${n}`, { version: kit.version, order: BigInt(n) });
    for (const f of checkRobot(layoutRobot(r, kit), r)) fails.push(`order ${n} (${r.build}): ${f.rule}: ${f.why}`);
  }
  let short = 0;
  let bare = 0;
  for (let n = 0; n < 2_000; n++) {
    const a = agentOf(kit, draft(n));
    if (a.layout.fittings.length < FITTINGS) short++;
    if (a.recipe.slots.shoulder === "none" || !a.layout.pads[-1] || !a.layout.pads[1]) bare++;
    for (const f of checkRobot(a.layout, a.recipe)) fails.push(`draft ${draft(n)} (${a.recipe.build}): ${f.rule}: ${f.why}`);
  }
  assert.deepEqual(fails.slice(0, 20), [], `${fails.length} failures`);
  assert.equal(short, 0, "every agent carries three fittings for the first three skills");
  assert.equal(bare, 0, "every agent wears a pair of shoulder guards, so the strip never names a part it lacks");
});

test("a draft is the same agent every time and at every kit version after its own; different drafts are different agents, spread over every build", () => {
  const seed = randomUUID();
  assert.deepEqual(agentOf(kit, seed).recipe, agentOf(kit, seed).recipe);
  assert.deepEqual(agentOf(kit, seed, kit.version).recipe, agentOf(kit, seed).recipe, "the version pinned in the build decides, not the kit's newest");
  // A later kit only adds parts at its own version: the agent of an issued version does not change.
  const later: Kit = { ...kit, version: kit.version + 1, parts: [...kit.parts, ...kit.parts.filter((p) => p.slot === "head").map((p) => ({ ...p, id: `${p.id}-later`, since: kit.version + 1 }))] };
  for (let n = 0; n < 200; n++) assert.deepEqual(agentOf(later, draft(n), kit.version).recipe, agentOf(kit, draft(n), kit.version).recipe, draft(n));
  assert.throws(() => agentOf(kit, seed, kit.version + 1), /holds no agents at version 32/);
  for (const empty of [1, 3, 9, kit.version - 1]) assert.throws(() => agentOf(kit, seed, empty), /holds no agents/, `version ${empty} holds none`);
  assert.throws(() => agentOf(kit, "order-1"), /draft id/);

  const body = (n: number) => {
    const r = agentOf(kit, draft(n)).recipe;
    return { build: r.build, ...r.slots, fittings: r.attach.map((a) => `${a.mount}:${a.type}`).join() };
  };
  const agents = Array.from({ length: 20_000 }, (_, n) => body(n));
  let same = 0;
  let glance = 0;
  for (let i = 0; i < 10_000; i++) {
    const [a, b] = [agents[2 * i]!, agents[2 * i + 1]!];
    if (JSON.stringify(a) === JSON.stringify(b)) same++;
    if (a.build !== b.build || a.torso !== b.torso) glance++;
  }
  assert.ok(same <= 10, `${same} of 10,000 pairs drew the same agent`);
  assert.ok(glance >= 9_500, `${glance} of 10,000 pairs differ in build or torso, the first things seen`);
  for (const b of BUILD_NAMES) {
    const share = agents.filter((a) => a.build === b).length / agents.length;
    assert.ok(share > 0.12, `${b} builds ${(share * 100).toFixed(1)}% of agents`);
  }
});

test("one agent loads under 250 KB of images, its core's gold apart until the money is in", () => {
  const sizes = Array.from({ length: 2_000 }, (_, n) => {
    const a = agentOf(kit, draft(n));
    const f = filesOf(a);
    const body = f.body.reduce((s, file) => s + f.bytes.get(file)!, 0);
    const core = kit.parts.find((p) => p.core?.file === f.core)!.core!.bytes;
    return { body, all: body + core };
  });
  const max = (k: "body" | "all") => Math.max(...sizes.map((s) => s[k]));
  assert.ok(max("body") < 250 * 1024, `body and fittings at most ${(max("body") / 1024).toFixed(0)} KB`);
  assert.ok(max("all") < 250 * 1024, `with the core at most ${(max("all") / 1024).toFixed(0)} KB`);
});

test("the canvas draws each part where the layout puts it, and only what the figure shows; the core's gold only when the money is in", () => {
  let m = [1, 0, 0, 1, 0, 0];
  const stack: number[][] = [];
  const mul = (a: number[], b: number[]) => [a[0]! * b[0]! + a[2]! * b[1]!, a[1]! * b[0]! + a[3]! * b[1]!, a[0]! * b[2]! + a[2]! * b[3]!, a[1]! * b[2]! + a[3]! * b[3]!, a[0]! * b[4]! + a[2]! * b[5]! + a[4]!, a[1]! * b[4]! + a[3]! * b[5]! + a[5]!];
  const ap = (x: number, y: number) => [m[0]! * x + m[2]! * y + m[4]!, m[1]! * x + m[3]! * y + m[5]!];
  let draws: { file: string; corners: number[][] }[] = [];
  const noop = () => undefined;
  const ctx = {
    save: () => stack.push(m),
    restore: () => (m = stack.pop()!),
    translate: (x: number, y: number) => (m = mul(m, [1, 0, 0, 1, x, y])),
    rotate: (a: number) => (m = mul(m, [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0])),
    scale: (x: number, y: number) => (m = mul(m, [x, 0, 0, y, 0, 0])),
    drawImage: (img: { file: string }, x: number, y: number, w: number, h: number) => draws.push({ file: img.file, corners: [ap(x, y), ap(x + w, y), ap(x, y + h), ap(x + w, y + h)] }),
    measureText: (t: string) => ({ width: t.length * 6 }),
    ...Object.fromEntries(["beginPath", "moveTo", "lineTo", "arc", "stroke", "fill", "fillText", "fillRect"].map((k) => [k, noop])),
  };
  const canvas = { width: 0, height: 0, getContext: () => ctx as unknown as Context2D };
  for (const n of [0, 1, 2, 3, 4, 5]) {
    const a = agentOf(kit, draft(n));
    const images = new Map([...a.layout.items.map((it) => it.file), a.layout.core.file!].map((f) => [f, { file: f }]));
    const c = createCompositor<{ file: string }>(canvas, { reducedMotion: true, schedule: () => 0, cancel: () => undefined });
    const solid = { head: "solid", torso: "solid", arms: "solid", shoulders: "solid", hips: "solid", legs: "solid" } as const;
    c.setLook({ pieces: solid, fittings: ["solid", "solid"], core: "hollow" });
    c.setAgent(a.layout, images);
    c.resize(600, 900);
    draws = [];
    m = [1, 0, 0, 1, 0, 0];
    c.frame(performance.now() + 10_000);
    const shown = a.layout.items.filter((it) => it.piece !== "fitting" || a.layout.fittings.indexOf(it) < 2);
    assert.equal(draws.length, shown.length, "each part shown once, the third fitting left off with two skills, no gold");
    const b = a.layout.bounds;
    const scale = Math.min((900 * 0.9) / (b.y1 - b.y0), (600 * 0.86) / (b.x1 - b.x0));
    const view = { x: 300 - ((b.x0 + b.x1) / 2) * scale, y: 450 - ((b.y0 + b.y1) / 2) * scale };
    for (const it of shown) {
      const d = draws.find((q) => q.file === it.file && !(q as { used?: boolean }).used)!;
      (d as { used?: boolean }).used = true;
      const want = [[0, 0], [it.part.size[0], 0], [0, it.part.size[1]], [it.part.size[0], it.part.size[1]]].map(([px, py]) => landed(it, it.mirror ? it.part.size[0] - px! : px!, py!)).map(([x, y]) => [view.x + x * scale, view.y + y * scale]);
      const off = Math.max(...want.map((w) => Math.min(...d.corners.map((c) => Math.hypot(c[0]! - w[0]!, c[1]! - w[1]!)))));
      assert.ok(off < 0.5, `${it.part.id} drawn ${off.toFixed(2)} px from where the layout puts it`);
    }
    c.setLook({ pieces: solid, fittings: [], core: "solid" });
    draws = [];
    c.frame(performance.now() + 10_000);
    assert.ok(draws.some((d) => d.file === a.layout.core.file), "the gold once the money is in");
    c.setLook({ pieces: { ...solid, torso: "absent" }, fittings: [], core: "solid" });
    draws = [];
    c.frame(performance.now() + 10_000);
    assert.ok(!draws.some((d) => d.file === a.layout.core.file || d.file === a.layout.torso.file), "no core without its torso");
  }
});

test("the record pages' drawing: one image per part shown, from the web build, placed by attributes, gold only when the money is in", () => {
  const seed = draft(7);
  const a = agentOf(kit, seed);
  const dark = agentSvg(kit, { seed, version: kit.version, fittings: 1, lit: false })!;
  const lit = agentSvg(kit, { seed, version: kit.version, fittings: 5, lit: true })!;
  assert.equal(dark.match(/<image /g)?.length, a.layout.items.length - FITTINGS + 1);
  assert.equal(lit.match(/<image /g)?.length, a.layout.items.length + 1);
  assert.doesNotMatch(dark, /agent-core/);
  assert.ok(lit.includes(`<image class="agent-core" href="/web/${a.layout.core.file}"`), "the core's gold layer from the web build");
  assert.doesNotMatch(lit, /style=|<script|on[a-z]+=/i, "nothing the record pages' policy refuses");
  assert.match(lit, /aria-hidden="true"/);
  assert.equal(agentSvg(kit, { seed, version: kit.version + 1, fittings: 0, lit: false }), null, "a version this kit does not hold draws nothing");
  assert.ok(existsSync(join(ROOT, "web", "kit", a.layout.torso.file)));
});

test("money is in once a job is funded and until it goes back, once a run or a seat is paid", () => {
  assert.equal(moneyIn({ product: "job", state: "awaiting_funds", fundedAt: null }), false);
  assert.equal(moneyIn({ product: "job", state: "awaiting_funds", fundedAt: 1 }), true, "paid in, the agent's bond to follow");
  assert.equal(moneyIn({ product: "job", state: "working" }), true);
  assert.equal(moneyIn({ product: "job", state: "paid", outcome: "accepted", fundedAt: 1 }), true);
  for (const outcome of ["rejected", "conceded", "unfunded"]) assert.equal(moneyIn({ product: "job", state: "refunded", outcome, fundedAt: 1 }), false, outcome);
  assert.equal(moneyIn({ product: "job", state: "failed", fundedAt: 1 }), false);
  assert.equal(moneyIn({ product: "run", state: "paying", payment: "pending" }), false);
  assert.equal(moneyIn({ product: "run", state: "working", payment: "held" }), true);
  assert.equal(moneyIn({ product: "seat", state: "working" }), true);
  assert.equal(moneyIn({ product: "run", state: "refunded", payment: "refunded" }), false);
});

test("agents already drawn stay as they are: 100 draft ids keep their build, parts, fittings and body hash", () => {
  const issued = JSON.parse(readFileSync(join(ROOT, "test", "fixtures", "kit-agents.json"), "utf8")) as { version: number; agents: { seed: string; build: string; slots: Record<string, string>; fittings: [string, string][]; body: string }[] };
  for (const a of issued.agents) {
    const now = agentOf(kit, a.seed, issued.version).recipe;
    assert.deepEqual({ build: now.build, slots: now.slots, fittings: now.attach.map((x) => [x.mount, x.type]) }, { build: a.build, slots: a.slots, fittings: a.fittings }, a.seed);
    assert.equal(bodyOf(kit, { seed: a.seed, kit: issued.version }), a.body, `${a.seed}: the hash its hire claims`);
  }
});

test("each issued version draws the 20,000 agents its frozen digest names, so no change to the rules alters one unseen", () => {
  assert.deepEqual(Object.keys(kit.frozen ?? {}).map(Number), kit.issued, "a digest for every issued version");
  for (const v of kit.issued) {
    const now = frozenDigest(kit, v);
    assert.equal(now.length, FROZEN_AGENTS / 1_000);
    assert.deepEqual(now.map((h, i) => (h === kit.frozen![v]![i] ? "same" : `group ${i} differs`)), now.map(() => "same"), `version ${v}`);
  }
});
