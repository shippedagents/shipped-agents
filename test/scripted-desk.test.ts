import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { buildWeb } from "../ops/build-web.ts";
import { renderCompose, type Release } from "../ops/release-compose.ts";
import { rulesOnly, scriptedWork } from "../ops/scripted.ts";
import { SCRIPTED } from "../src/api.ts";
import { openDesk } from "../src/bin/desk.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { silent } from "../src/log.ts";
import { policyOf } from "../src/policy.ts";
import type { Terms } from "../src/quote.ts";
import { world, type World } from "./anvil.ts";

process.env.SA_PAY_CHAINS = "";

const root = join(import.meta.dirname, "..");
const shop = privateKeyToAccount(generatePrivateKey()).address;
let w: World;
let dir: string;
let desk: Awaited<ReturnType<typeof openDesk>>;

const local = (env: Record<string, string> = {}) => ({ ...DEV_PRICES, SA_DEV: "1", SA_DATA_DIR: join(dir, `data-${Math.random().toString(36).slice(2)}`), SA_CHAIN_ID: "31337", SA_RPC_URL: w.url, SA_ENGAGEMENT_REGISTRY: w.registry, SA_PUBLIC_URL: "http://desk.test", ...env });

before(async () => {
  w = await world();
  await w.attest(await w.addAgent(w.accounts.agent), w.accounts.agent.address, "https://example.test/agents/1/evidence.json");
  dir = mkdtempSync(join(tmpdir(), "sa-scripted-"));
  const web = await buildWeb({ out: join(dir, "web") });
  desk = await openDesk(loadConfig(local()), { webDir: web.out, logger: silent, scripted: scriptedWork(shop) });
});

after(() => {
  desk?.booted.store.close();
  w?.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("a scripted desk says so on /ready, /v1/config and every page of its record, and nowhere claims a model", async () => {
  const { app } = desk.booted;
  const ready = (await (await app.request("/ready")).json()) as { checks: Record<string, { ok: boolean; detail: string }> };
  assert.deepEqual(ready.checks.model, { ok: true, detail: SCRIPTED });
  const config = (await (await app.request("/v1/config")).json()) as { work: string; runtime: string; takesWork: boolean };
  assert.deepEqual([config.work, config.runtime, config.takesWork], ["scripted", "dev", true], "it takes work with no model key");
  for (const path of ["/agents", "/agents/1", "/numbers", "/catalog", "/agents/404"]) {
    const html = await (await app.request(path)).text();
    assert.match(html, /<main><div class="notice"><strong>Scripted development desk\.<\/strong> A script plays the model here, so the work in every report is canned\./, path);
  }
  assert.doesNotMatch(await (await app.request("/")).text(), /Scripted development desk\./, "the web app says it in its own top strip, from /v1/config");
  assert.equal((await app.request("/agents.json")).headers.get("content-type")?.startsWith("application/json"), true);
});

test("the scripted review declines what the rules decline and takes the rest, with no model", async () => {
  const policy = policyOf(loadConfig(local()).caps, []);
  const terms = (brief: string) => ({ product: "run", brief, title: "Run", deadline: null, docsUrl: "https://docs.example.com", skills: [], client: shop, price: { amount: "2000000", decimals: 6, symbol: "USDG" } }) as unknown as Terms;
  const screen = rulesOnly(policy);
  assert.deepEqual(await screen(terms("Call the bank and ask them to raise the card limit for our office.")), { decision: "decline", code: "no_phone", reason: "The agent cannot make phone calls or send text messages.", deliverable: null, caps: null, by: "rules", retryAfter: null });
  assert.equal((await screen(terms("Sign up from the public docs, make a first paid call and note where a new customer gets stuck."))).decision, "take");
});

test("a scripted desk is refused outside development mode, and the release cannot reach one", async () => {
  const released = loadConfig(local({ SA_DEV: "0", SA_BLOCKED_PAYEES: "" }));
  assert.equal(released.dev, false);
  await assert.rejects(openDesk(released, { logger: silent, scripted: scriptedWork(shop) }), /A scripted desk runs only in development mode \(SA_DEV=1\)/);
  await assert.rejects(openDesk(loadConfig(local()), { logger: silent, scripted: { driver: scriptedWork(shop).driver } }), /needs the script's driver and screen/);

  // A release file cannot turn development mode on, so its desk refuses a script as above.
  const recorded = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "dstack", "release.json"), "utf8")) as Release;
  const template = readFileSync(join(root, "deploy", "docker-compose.template.yml"), "utf8");
  assert.throws(() => renderCompose(template, { ...recorded, settings: { ...recorded.settings, ...DEV_PRICES, SA_DEV: "1" } }), /SA_DEV has no place in a release/);

  // The script lives under ops/, which the image does not carry, and nothing the image runs imports from there.
  const stages = readFileSync(join(root, "Dockerfile"), "utf8").split(/^FROM /m).slice(1);
  const runtime = stages.at(-1)!;
  assert.deepEqual([...runtime.matchAll(/^COPY (.+)$/gm)].map((m) => m[1]!.split(/\s+/)[0]), ["--from=build", "--from=build"], "the runtime image is the build stage's /app and /data");
  const build = stages.find((s) => /\bAS build\b/.test(s.split("\n")[0]!))!;
  const copied = [...build.matchAll(/^COPY (?!--from)(.+)$/gm)].flatMap((m) => m[1]!.trim().split(/\s+/).slice(0, -1));
  assert.deepEqual(copied.filter((path) => path.startsWith("ops")), []);
  assert.ok(copied.includes("src") && !copied.includes("."), JSON.stringify(copied));
  const imports: string[] = [];
  const walk = (at: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".ts") && /from "(\.\.\/)+ops\//.test(readFileSync(path, "utf8"))) imports.push(path);
    }
  };
  walk(join(root, "src"));
  assert.deepEqual(imports, []);
});

test("the scripted entry refuses development mode off, and its startup line says the work is scripted", async () => {
  const entry = join(root, "ops", "scripted-desk.ts");
  const refused = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", entry], { cwd: root, env: { PATH: process.env.PATH, SA_DEV: "0", SA_RPC_URL: w.url }, encoding: "utf8" });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /A scripted desk runs only in development mode: its work is canned\./);

  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", entry], { cwd: root, env: { PATH: process.env.PATH, ...local({ SA_PORT: String(port), SA_PUBLIC_URL: `http://127.0.0.1:${port}`, SA_WEB_DIR: join(dir, "web") }) }, stdio: ["ignore", "pipe", "pipe"] });
  try {
    let out = "";
    const line = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no startup line:\n${out}`)), 30_000);
      child.stdout.on("data", (chunk) => {
        out += chunk;
        const found = out.split("\n").find((l) => l.includes('"msg":"listening"'));
        if (found) {
          clearTimeout(timer);
          resolve(JSON.parse(found));
        }
      });
      child.stderr.on("data", (chunk) => (out += chunk));
      child.once("exit", (code) => reject(new Error(`exited ${code}:\n${out}`)));
    });
    assert.equal(line.work, "scripted");
    assert.equal((line.config as { runtime: string }).runtime, "dev");
    let config: Response | null = null;
    for (let i = 0; i < 50 && !config; i++) config = await fetch(`http://127.0.0.1:${port}/v1/config`).catch(() => new Promise<null>((r) => setTimeout(() => r(null), 100)));
    assert.equal(((await config!.json()) as { work: string }).work, "scripted");
  } finally {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    await exited;
  }
});
