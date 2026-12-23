import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keccak256, stringToBytes, zeroAddress } from "viem";
import { canonical } from "@shippedcalls/sdk";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { openEnclave } from "../src/enclave.ts";
import { buildQuote, privateHash, QuoteError, quoteRequest, RUNNER_METERED, termsOf, type PrivateTerms, type RunnerOffers } from "../src/quote.ts";
import { privateFits, privateTermsSchema, termsV2Schema } from "../src/terms-shape.ts";
import { wordsOf } from "../src/client/checks.ts";
import { proofRefusal } from "../src/runner/proof.ts";
import { sealedLength, testSecrets } from "../src/runner/secrets.ts";
import { AUTH_HEADER, authorize, beatAnswerSchema, CODE_HOSTS, loadRunnerKeys, newRunnerKeys, openSchema, SECRET_BYTES_MAX, sealSecrets } from "../src/runner/wire.ts";
import { openStore } from "../src/store.ts";
import { checksSetup, SIGNATURE_HEADER } from "../src/workroom/wording.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";
import { publicDns } from "./tool-world.ts";
import { evidenceTar, IMAGE, runnerKeys } from "./runner-fake.ts";
import { runnerLauncher } from "../src/runner/desk.ts";
import { signRead } from "../src/access.ts";
import { TRUST } from "../src/runner/wording.ts";
import { createHash } from "node:crypto";

const CLIENT = "0x00000000000000000000000000000000000C1E07";
const now = () => Math.floor(Date.now() / 1000);
const config = loadConfig({ ...DEV_PRICES, SA_PUBLIC_URL: "https://desk.test" });
const ctx = { config, provider: zeroAddress, agentId: 7n, agentWallet: "0x00000000000000000000000000000000000A9E17" as const, now: now(), registry: zeroAddress, shell: true, runner: { browser: true, network: true, secrets: true, waitSeconds: 600 } as RunnerOffers | null };
const job = (runner: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}) =>
  quoteRequest.parse({ product: "job", client: CLIENT, title: "Test the sign-up flow", brief: "Test the sign-up flow on our staging app at desktop and phone sizes and report what breaks.", amount: "5", deadline: now() + 86_400, reviewer: "0x000000000000000000000000000000000000BEEF", workroom: true, ...(runner ? { runner } : {}), ...extra });
const refused = (request: ReturnType<typeof job>, code: string, options: Partial<typeof ctx> = {}, why?: string) => assert.throws(() => buildQuote(request, { ...ctx, ...options }), (e: QuoteError) => e.code === code || assert.fail(`${why ?? code}: ${e.code}: ${e.message}`));

test("a runner hire is a workroom job or run that names its test machine; anything else is refused with what to change", () => {
  const site = { sites: ["app.example.com"], browser: true };
  refused(job(site, { workroom: undefined }), "workroom_needed");
  refused(job(site), "runner_unavailable", { runner: null });
  refused(job({ sites: ["a.example.com", "b.example.com", "c.example.com", "d.example.com", "e.example.com", "f.example.com"] }), "bad_runner");
  refused(job({ hosts: Array.from({ length: 21 }, (_, n) => `h${n}.example.com`) }), "bad_runner");
  for (const host of ["127.0.0.1", "localhost", "printer.local", "App.Example.com", "staging.internal"]) refused(job({ sites: [host] }), "bad_runner");
  refused(job({ sites: ["app.example.com"], hosts: ["app.example.com"] }), "bad_runner");
  refused(job({ secrets: ["deployer_key"] }), "bad_runner");
  refused(job({ secrets: ["PATH"] }), "bad_runner");
  refused(job({ secrets: ["A", "A"] }), "bad_runner");
  refused(job({ secrets: Array.from({ length: 11 }, (_, n) => `KEY_${n}`) }), "bad_runner");
  refused(job({ browser: true }), "bad_runner");
  refused(job(site), "runner_browser_off", { runner: { browser: false, network: true, secrets: true, waitSeconds: 600 } });
  refused(job({ sites: ["example.org"], hosts: ["rpc.example.org"] }), "runner_network_off", { runner: { browser: true, network: false, secrets: true, waitSeconds: 600 } });
  refused(job({ secrets: ["DEPLOYER_KEY"] }), "runner_secrets_off", { runner: { browser: true, network: true, secrets: false, waitSeconds: 600 } });
  // A shell with the code hosts alone needs none of the three.
  assert.equal(buildQuote(job({}), { ...ctx, runner: { browser: false, network: false, secrets: false, waitSeconds: 600 } }).terms.runner, true);
  const message = (() => {
    try {
      buildQuote(job({ sites: ["10.0.0.1"] }), ctx);
    } catch (error) {
      return (error as Error).message;
    }
    return "";
  })();
  assert.match(message, /is not a host name in lowercase/);
});

test("a metered run or task on the test machine is refused, and a fixed-price run is quoted", () => {
  const run = (extra: Record<string, unknown>) => quoteRequest.parse({ product: "run", client: CLIENT, docsUrl: "https://docs.example.com", brief: "Use the product as a new customer would and report every step that breaks.", workroom: true, runner: { sites: [] }, ...extra });
  const metered = { ...config, runMeter: { perMinute: "100000", minMinutes: 5, maxMinutes: 240, tasks: true as const } };
  for (const [request, options] of [[run({ minutes: 30 }), {}], [run({ minutes: 30 }), { config: metered }], [run({ mode: "task", minutes: 30, docsUrl: undefined }), { config: metered }]] as const) {
    assert.throws(() => buildQuote(request, { ...ctx, ...options }), (e: QuoteError) => e.code === "runner_metered" && e.message === RUNNER_METERED);
  }
  assert.equal(buildQuote(run({}), ctx).terms.runner, true);
});

test("a runner job's fund-by time, least lead and checks budget allow the wait for the test machine", () => {
  const deadline = now() + 86_400;
  const checks = [{ command: "forge test", timeoutSeconds: 300 }];
  const fundBy = (request: ReturnType<typeof job>, runner: RunnerOffers | null = ctx.runner) => buildQuote(request, { ...ctx, runner }).terms.review!.fundBy!;
  const setup = checksSetup(0, 256 * 1024 * 1024);
  assert.equal(fundBy(job(undefined, { deadline })), deadline - config.minWorkSeconds, "a workroom job off the runner as before");
  assert.equal(fundBy(job(undefined, { deadline, checks })), deadline - config.minWorkSeconds - setup - 300);
  assert.equal(fundBy(job({}, { deadline })), deadline - config.minWorkSeconds - 600, "the work's workroom may wait 600 s");
  assert.equal(fundBy(job({}, { deadline, checks })), deadline - config.minWorkSeconds - 600 - (setup + 600 + 300), "and the checks' workroom again");
  assert.equal(fundBy(job({}, { deadline }), { ...ctx.runner!, waitSeconds: 60 }), deadline - config.minWorkSeconds - 60);
  // Enough lead for a workroom job, and not once its workroom may wait for the test machine.
  const soon = now() + config.minWorkSeconds + 600 + 300;
  assert.doesNotThrow(() => buildQuote(job(undefined, { deadline: soon }), ctx));
  assert.throws(() => buildQuote(job({}, { deadline: soon }), ctx), (e: QuoteError) => e.code === "bad_deadline" && new RegExp(`^A job on the test machine is due at least ${Math.ceil((config.minWorkSeconds + 600 + 600) / 60)} minutes from now\\. Its workroom may wait up to 10 minutes for the test machine to open it`).test(e.message));
});

test("a host outside the hire's sites is refused by name, and so is a site or host of Shipped's or of the desk's cloud", () => {
  const messageOf = (request: ReturnType<typeof job>) => {
    try {
      buildQuote(request, ctx);
    } catch (error) {
      return [(error as QuoteError).code, (error as Error).message];
    }
    return null;
  };
  assert.deepEqual(messageOf(job({ sites: ["app.example.com"], hosts: ["api.app.example.com", "rpc.example.org"] })), ["host_outside_sites", "rpc.example.org is not one of your sites or a subdomain of one. Each of runner.hosts must be a site or a subdomain of a site, such as api.example.com under example.com. List its site in runner.sites, with its proof file, or leave the host out."]);
  refused(job({ hosts: ["api.example.com"] }), "host_outside_sites");
  refused(job({ sites: ["app.example.com"], hosts: ["example.com"] }), "host_outside_sites", {}, "a site's parent domain is outside it");
  assert.equal(buildQuote(job({ sites: ["example.com"], hosts: ["api.example.com", "rpc.eu.example.com"] }), ctx).private.runner?.hosts.length, 2);
  for (const [field, name] of [["sites", "desk.shippedagents.com"], ["sites", "shippedagents.com"], ["sites", "app.phala.network"], ["sites", "cloud.phala.com"], ["hosts", "x.phala.cloud"]] as const) {
    const [code, message] = messageOf(job(field === "sites" ? { sites: [name] } : { sites: ["example.com"], hosts: [name] }))!;
    assert.equal(code, "bad_runner", name);
    assert.ok(message!.startsWith(`${name} belongs to Shipped or to the cloud the desk runs on, which no hire may reach. Each of runner.${field} is a public host name`), `${name}: ${message}`);
  }
});

test("a runner quote's public terms say runner and nothing more; its private part names the sites, hosts and secrets by name", () => {
  const q = buildQuote(job({ sites: ["app.example.com"], hosts: ["api.app.example.com"], browser: true, secrets: ["DEPLOYER_KEY"] }), ctx);
  assert.deepEqual([q.terms.workroom, q.terms.runner, q.terms.visibility], [true, true, "parties"]);
  assert.doesNotMatch(q.document, /example\.com|DEPLOYER_KEY/, "nothing of the machine in the public terms");
  assert.equal(termsV2Schema.safeParse(JSON.parse(q.document)).success, true);
  assert.deepEqual(q.private.runner, { sites: ["app.example.com"], hosts: ["api.app.example.com"], browser: true, secrets: ["DEPLOYER_KEY"], wait: 600 });
  assert.equal(q.terms.private, privateHash(q.private));
  const row = { terms: q.document, private: canonical(q.private) };
  assert.deepEqual(termsOf(row).runner, q.private.runner);
  assert.deepEqual(wordsOf({ terms: JSON.parse(q.document), private: q.private } as never).runner, q.private.runner);
  // The two halves agree or neither is read: a runner part on terms without runner, or runner terms without the part.
  const { runner: _, ...without } = q.private;
  const parsed = privateTermsSchema.parse(q.private);
  assert.equal(privateFits("job", parsed, true, undefined, false, true), true);
  assert.equal(privateFits("job", parsed, true, undefined, false, false), false);
  assert.equal(privateFits("job", privateTermsSchema.parse(without), true, undefined, false, true), false);
  assert.equal(privateFits("job", parsed, false, undefined, false, true), false, "a test machine goes with a workroom");
  assert.throws(() => termsOf({ terms: canonical({ ...JSON.parse(q.document), runner: undefined }), private: canonical(q.private) }), /does not fit/);
});

test("terms without a runner read and hash exactly as before it", () => {
  const recorded = JSON.parse(readFileSync(new URL("./fixtures/workroom-terms-before-runner.json", import.meta.url), "utf8")) as { terms: string; private: string; termsHash: string };
  assert.equal(keccak256(stringToBytes(recorded.terms)), recorded.termsHash);
  const terms = termsOf(recorded);
  assert.equal(terms.runner, undefined);
  assert.equal(privateHash(JSON.parse(recorded.private) as PrivateTerms), terms.private);
  assert.equal(privateFits("job", privateTermsSchema.parse(JSON.parse(recorded.private)), true), true);
  // A workroom quote made now, without a runner, has the same fields as one made before.
  const fresh = buildQuote(job(undefined, { inputs: [{ name: "rows.csv", size: 1843211, sha256: "9f".repeat(32) }], checks: [{ command: "test -s /work/out/rows.csv", timeoutSeconds: 10 }] }), ctx);
  assert.deepEqual(Object.keys(JSON.parse(fresh.document)).sort(), Object.keys(JSON.parse(recorded.terms)).sort());
  assert.deepEqual(Object.keys(fresh.private).sort(), Object.keys(JSON.parse(recorded.private)).sort());
  assert.doesNotMatch(fresh.document + canonical(fresh.private), /runner/);
});

test("a site's proof file has to name the client, read once over https through the desk's net guard", async () => {
  const asked: string[] = [];
  const serve = (text: string, status = 200) => ({ resolve: publicDns, transport: async (request: Request) => (asked.push(request.url), new Response(text, { status })) });
  assert.equal(await proofRefusal(["app.example.com"], CLIENT, serve(`# who may test this site\n ${CLIENT.toLowerCase()} \n`)), null);
  assert.deepEqual(asked, ["https://app.example.com/.well-known/shipped-agents.txt"]);
  assert.match((await proofRefusal(["app.example.com"], CLIENT, serve("0x000000000000000000000000000000000000dead\n")))!, /^https:\/\/app\.example\.com\/\.well-known\/shipped-agents\.txt does not name your wallet\. Add a line with 0x00000000000000000000000000000000000C1E07 alone to that file, then ask again\.$/);
  assert.match((await proofRefusal(["app.example.com"], CLIENT, serve("not here", 404)))!, /could not read https:\/\/app\.example\.com\/\.well-known\/shipped-agents\.txt \(The server answered 404\)/);
  // A site whose name resolves inside a private network is never reached.
  let reached = false;
  const inside = await proofRefusal(["app.example.com"], CLIENT, { resolve: async () => [{ address: "10.1.2.3", family: 4 }], transport: async () => ((reached = true), new Response(CLIENT)) });
  assert.match(inside!, /could not read/);
  assert.equal(reached, false);
  // A site with no IPv4 address is refused before its file is read: the test machine could never open it.
  const v6only = await proofRefusal(["app.example.com"], CLIENT, { resolve: async () => [{ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }], transport: async () => ((reached = true), new Response(CLIENT)) });
  assert.equal(v6only, "app.example.com has no IPv4 address, and the test machine reaches sites over IPv4 only. Give it an A record, then ask again.");
  assert.equal(reached, false);
  const both = await proofRefusal(["app.example.com"], CLIENT, { resolve: async () => [{ address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }, { address: "93.184.216.34", family: 4 }], transport: async () => new Response(CLIENT) });
  assert.equal(both, null, "beside an IPv4 address, an IPv6 one is no reason to refuse");
});

test("test secrets are sealed by name, replaced until the hire is accepted, revealed only for the names the terms carry, and dropped when the quote lapses", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-secrets-"));
  try {
    const store = openStore(dir);
    const { sealer } = await openEnclave({ dataDir: dir, dev: true });
    const secrets = testSecrets({ db: store.db, sealer, store });
    const q = buildQuote(job({ secrets: ["DEPLOYER_KEY", "STAGING_PASSWORD"] }), ctx);
    const id = q.terms.quoteId;
    store.quotes.add({ id, product: "job", agent_id: "7", client: CLIENT, caller: null, terms: q.document, terms_hash: q.termsHash.toLowerCase(), message: "{}", price: "5000000", private: canonical(q.private), expires_at: now() + 3_600 });
    assert.match(secrets.unsent(id, "accept")!, /^The desk has not received your test secrets DEPLOYER_KEY and STAGING_PASSWORD, which this hire's terms name\. Nothing was signed or recorded\./);
    secrets.put(id, "DEPLOYER_KEY", Buffer.from("0xold"));
    secrets.put(id, "DEPLOYER_KEY", Buffer.from("0x" + "11".repeat(32)));
    assert.deepEqual(secrets.held(id), [{ name: "DEPLOYER_KEY", received: true }, { name: "STAGING_PASSWORD", received: false }]);
    assert.match(secrets.unsent(id, "pay")!, /your test secret STAGING_PASSWORD.*Nothing was charged/);
    assert.throws(() => secrets.put(id, "OTHER", Buffer.from("x")), { code: "not_in_terms" });
    assert.throws(() => secrets.put(id, "STAGING_PASSWORD", Buffer.alloc(SECRET_BYTES_MAX + 1, 0x61)), { code: "secret_too_large" });
    assert.throws(() => secrets.put(id, "STAGING_PASSWORD", Buffer.alloc(0)), { code: "empty_secret" });
    assert.throws(() => secrets.put(id, "STAGING_PASSWORD", Buffer.from([0xff, 0xfe])), { code: "bad_secret" });
    secrets.put(id, "STAGING_PASSWORD", Buffer.from("hunter22"));
    assert.equal(secrets.unsent(id, "accept"), null);
    assert.deepEqual(secrets.reveal(id), { DEPLOYER_KEY: "0x" + "11".repeat(32), STAGING_PASSWORD: "hunter22" });
    const raw = JSON.stringify(store.db.prepare("select * from runner_secrets").all());
    assert.doesNotMatch(raw, /hunter22|1111111111/, "sealed at rest");
    assert.equal(secrets.sweep(), 0, "kept while the quote is open");
    store.db.prepare("update quotes set expires_at = ? where id = ?").run(now() - 1, id);
    assert.throws(() => secrets.put(id, "STAGING_PASSWORD", Buffer.from("again")), { code: "quote_expired" });
    assert.equal(secrets.sweep(), 1);
    assert.deepEqual(secrets.reveal(id), {});
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a hire's test secrets are held at upload to what one sealed open carries, however their values escape", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-secrets-"));
  try {
    const store = openStore(dir);
    const { sealer } = await openEnclave({ dataDir: dir, dev: true });
    const secrets = testSecrets({ db: store.db, sealer, store });
    const names = Array.from({ length: 10 }, (_, n) => `KEY_${n}`);
    const q = buildQuote(job({ secrets: names }), ctx);
    const id = q.terms.quoteId;
    store.quotes.add({ id, product: "job", agent_id: "7", client: CLIENT, caller: null, terms: q.document, terms_hash: q.termsHash.toLowerCase(), message: "{}", price: "5000000", private: canonical(q.private), expires_at: now() + 3_600 });
    // A control byte is six characters of JSON, so two values of them at the per-secret limit already come near the cap.
    const value = Buffer.alloc(SECRET_BYTES_MAX, 0x01);
    const kept = names.filter((name) => {
      try {
        secrets.put(id, name, value);
        return true;
      } catch (error) {
        assert.equal((error as { code: string }).code, "secrets_too_large", name);
        assert.match((error as Error).message, new RegExp(`^With ${name}, this hire's test secrets come to more than the test machine takes for one workroom\\. Nothing was kept\\.`));
        return false;
      }
    });
    assert.ok(kept.length >= 1 && kept.length < names.length, `${kept.length} kept`);
    const held = secrets.reveal(id);
    assert.deepEqual(Object.keys(held), kept);
    const runner = loadRunnerKeys(newRunnerKeys().signPem, newRunnerKeys().sealPem);
    const sealed = sealSecrets(Buffer.from(runner.pinned.split(".")[1]!, "hex"), "ab".repeat(16), held);
    assert.equal(sealed.length, sealedLength(held));
    assert.equal(openSchema.shape.secrets.safeParse(sealed).success, true, "what the desk took always fits the open");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

let d: DeskWorld;
let live = true;
const proofs: string[] = [];
// The runner's routes on the desk, as boot mounts them, for the requests a runner makes through the API's own middleware.
const machine = runnerKeys();
const machineLogs: string[] = [];
const launcher = runnerLauncher({ settings: machine.settings, log: (text, level = "info") => machineLogs.push(`${level} ${text}`) });
before(async () => {
  d = await deskWorld({
    // A proxy in 10.0.0.0/8 names its client in X-Forwarded-For, as an ingress in front of the desk would.
    env: { SA_SHELL: "1", SA_TRUSTED_PROXIES: "10.0.0.0/8" },
    runner: {
      routes: launcher.routes,
      live: () => live,
      proof: (sites, client) => proofRefusal(sites, client, { resolve: publicDns, transport: async (request) => (proofs.push(request.url), new Response(new URL(request.url).host === "app.example.com" ? `${client}\n` : "nobody\n")) }),
    },
  });
  const agent = await d.addAgent("pool");
  await d.mint(d.store.agents.get(agent)!.wallet as `0x${string}`, 50_000_000n);
});
after(() => {
  launcher.stop();
  return d.stop();
});

/** A request signed with the pinned runner's key, or `forged` with its key id and another's signature, from `ip`. */
async function asRunner(method: "GET" | "POST", path: string, { body, ip = "198.51.100.7", headers = {}, forged = false }: { body?: Buffer; ip?: string; headers?: Record<string, string>; forged?: boolean } = {}) {
  const bytes = body ?? Buffer.alloc(0);
  const key = forged ? loadRunnerKeys(newRunnerKeys().signPem, newRunnerKeys().sealPem).sign : machine.own.sign;
  const { header } = authorize({ key, id: machine.own.id, method, path, body: bytes });
  return d.request(path, { method, headers: { [AUTH_HEADER]: header, ...(method === "POST" ? { "content-length": String(bytes.length) } : {}), ...headers }, ...(method === "POST" ? { body: bytes } : {}) }, ip);
}
const beat = (extra: Parameters<typeof asRunner>[2] = {}) => asRunner("POST", "/v1/runner/beat", { body: Buffer.from(JSON.stringify({ version: "test", image: IMAGE, slots: 1, free: 1, accepting: true, why: null, rooms: [] })), ...extra });

test("only a request the pinned runner signed skips the per-address limit: its key id alone, under a forged signature, does not", async () => {
  // More signed beats from one address than its limit lets any caller send: every one is answered.
  const statuses = new Set<number>();
  for (let n = 0; n <= d.config.limits.ip.burst; n++) statuses.add((await beat()).status);
  assert.deepEqual([...statuses], [200]);
  // The same key id over a signature that does not verify is held to the limit like any caller, and logged by none.
  // The bucket refills while the loop runs, so a slow machine sends more than the burst before the first refusal.
  const forged: number[] = [];
  for (let n = 0; n <= 2 * d.config.limits.ip.burst && !forged.includes(429); n++) forged.push((await beat({ ip: "198.51.100.66", forged: true })).status);
  assert.deepEqual([...new Set(forged)], [401, 429]);
  assert.equal(forged.at(-1), 429);
  assert.ok(launcher.refusals() >= forged.length - 1);
  assert.deepEqual(machineLogs.filter((line) => /refused/.test(line)), []);
  // A body too large to read before the limit is checked by its route, after it.
  const big = await asRunner("POST", "/v1/runner/beat", { body: Buffer.alloc(100 << 10, 0x20), ip: "198.51.100.8" });
  assert.equal(big.status, 400, "signed, read by the route, and not a beat");
});

test("a beat's answer carries the runner's address as the desk sees it, by its proxies' word, and null when it cannot tell", async () => {
  const seen = async (extra: Parameters<typeof asRunner>[2]) => {
    const answer = await beat(extra);
    assert.equal(answer.status, 200);
    return beatAnswerSchema.parse(await answer.json()).seen;
  };
  assert.equal(await seen({ ip: "198.51.100.7" }), "198.51.100.7");
  assert.equal(await seen({ ip: "2001:db8::7" }), "2001:db8::7");
  assert.equal(await seen({ ip: "10.2.3.4", headers: { "x-forwarded-for": "203.0.113.50" } }), "203.0.113.50", "named by a trusted proxy");
  assert.equal(await seen({ ip: "198.51.100.9", headers: { "x-forwarded-for": "203.0.113.51" } }), "198.51.100.9", "a header from an address the desk does not trust is not believed");
  assert.equal(await seen({ ip: "10.2.3.4" }), null, "the proxy's own address says nothing of the runner's");
  assert.equal(await seen({ ip: "" }), null, "no address at all");
});

const runnerJob = (client: string, reviewer: string, runner: Record<string, unknown>) => ({ product: "job", client, title: "Test the sign-up flow", brief: "Test the sign-up flow on our staging app at desktop and phone sizes and report what breaks.", amount: "10", deadline: now() + 7 * 86_400, reviewer, workroom: true, runner });
const errorOf = async (res: Response) => [res.status, ((await res.json()) as { error?: string }).error ?? null] as const;

test("a desk whose workrooms run on the test machine serves the routes for its test secrets and its evidence", () => {
  const served = new Set((d.app.routes as { method: string; path: string }[]).map((r) => `${r.method} ${r.path}`));
  assert.deepEqual(["PUT /v1/quotes/:id/secrets/:name", "GET /v1/quotes/:id/secrets", "GET /v1/tasks/:id/evidence"].filter((r) => !served.has(r)), []);
});

test("the desk says what its test machine offers in /v1/config, and offers workrooms only while the machine is checked in", async () => {
  const config = async () => (await (await d.request("/v1/config")).json()) as { workroom: boolean; runner: Record<string, unknown> };
  live = true;
  const on = await config();
  assert.equal(on.workroom, true);
  assert.deepEqual(on.runner, { live: true, browser: true, network: true, secrets: true, steps: 300, waitSeconds: 600, sitesMax: 5, hostsMax: 20, secretsMax: 10, codeHosts: [...CODE_HOSTS] });
  live = false;
  const off = await config();
  assert.deepEqual([off.workroom, off.runner.live], [false, false]);
  live = true;
});

test("a runner quote is refused while the machine is offline, past the day's limits, and for a site that does not name the client", async () => {
  const client = await d.client(10_000_000n);
  const reviewer = await d.client();
  live = false;
  const offline = await d.post("/v1/quotes", runnerJob(client.address, reviewer.address, { sites: ["app.example.com"], browser: true }));
  assert.equal(offline.status, 503);
  assert.equal(offline.headers.get("retry-after"), "300");
  assert.equal(((await offline.json()) as { error: string }).error, "runner_unavailable");
  live = true;
  proofs.length = 0;
  const metered = { product: "run", client: client.address, docsUrl: "https://docs.example.com", brief: "Use the product as a new customer would and report every step that breaks.", workroom: true, runner: { sites: ["app.example.com"] }, minutes: 30 };
  assert.deepEqual(await errorOf(await d.post("/v1/quotes", metered)), [400, "runner_metered"]);
  assert.deepEqual(proofs, [], "refused before any proof is fetched");
  assert.deepEqual(await errorOf(await d.post("/v1/quotes", runnerJob(client.address, reviewer.address, { sites: ["app.example.com", "other.example.net"], browser: true }))), [400, "site_unproven"]);
  assert.deepEqual(proofs, ["https://app.example.com/.well-known/shipped-agents.txt", "https://other.example.net/.well-known/shipped-agents.txt"]);
  assert.deepEqual(await errorOf(await d.post("/v1/quotes", runnerJob(client.address, reviewer.address, { sites: ["127.0.0.1"] }))), [400, "bad_runner"]);
  const quote = await d.quote(runnerJob(client.address, reviewer.address, { sites: ["app.example.com"], browser: true }));
  assert.equal((quote as unknown as { terms: { runner: boolean } }).terms.runner, true);
  // Three runner hires of this wallet in the last day: a fourth is not quoted.
  for (let n = 0; n < 3; n++) {
    const q = await d.quote(runnerJob(client.address, reviewer.address, {}));
    d.store.tasks.add({ id: crypto.randomUUID(), product: "job", quote_id: q.quoteId, engagement_id: null, agent_id: d.store.quotes.get(q.quoteId)!.agent_id, client: client.address, job_id: null, payment_key: null, signature: null, parent: null, brief: null, state: "ended" });
  }
  assert.deepEqual(await errorOf(await d.post("/v1/quotes", runnerJob(client.address, reviewer.address, {}))), [429, "runner_client_limit"]);
  const other = await d.client();
  assert.equal((await d.post("/v1/quotes", runnerJob(other.address, reviewer.address, {}))).status, 201, "another wallet still has its own");
});

test("where workrooms run on the test machine, a workroom quote names runner, and an empty one asks for the code hosts alone", async () => {
  const client = await d.client();
  const reviewer = await d.client();
  const { runner: _, ...plain } = runnerJob(client.address, reviewer.address, {});
  const refused = await d.post("/v1/quotes", plain);
  assert.equal(refused.status, 400);
  assert.deepEqual(await refused.json(), { error: "runner_needed", detail: `Workrooms on this desk run on Shipped's test machine, outside the attested enclave. Nothing was quoted. Ask again with runner in the request: {"sites": [], "hosts": [], "browser": false, "secrets": []} asks for a workroom that reaches only the public code hosts.` });
  const run = await d.post("/v1/quotes", { product: "run", client: client.address, docsUrl: "https://docs.product.test/start", brief: "Count the rows in my files and list the malformed ones, with their line numbers.", workroom: true });
  assert.deepEqual(await errorOf(run), [400, "runner_needed"], "a run's workroom too");
  for (const empty of [{}, { sites: [], hosts: [], browser: false, secrets: [] }]) {
    const quote = await d.quote(runnerJob(client.address, reviewer.address, empty));
    const terms = termsOf(d.store.quotes.get(quote.quoteId)!);
    assert.deepEqual([terms.workroom, terms.runner], [true, { sites: [], hosts: [], browser: false, secrets: [], wait: 600 }], "the signed terms carry the runner block");
  }
  // Shipped's and the desk cloud's own hosts, and a host under no site, are refused through the desk as in the quote.
  assert.deepEqual(await errorOf(await d.post("/v1/quotes", runnerJob(client.address, reviewer.address, { sites: ["desk.shippedagents.com"], browser: true }))), [400, "bad_runner"]);
  assert.deepEqual(await errorOf(await d.post("/v1/quotes", runnerJob(client.address, reviewer.address, { sites: ["app.example.com"], hosts: ["api.phala.network"] }))), [400, "bad_runner"]);
  assert.deepEqual(await errorOf(await d.post("/v1/quotes", runnerJob(client.address, reviewer.address, { sites: ["app.example.com"], hosts: ["api.example.com"] }))), [400, "host_outside_sites"]);
});

test("test secrets go in with the client's signature, are listed by name and never answered, and the hire waits for every one", async () => {
  const client = await d.client(10_000_000n);
  const reviewer = await d.client();
  const quote = await d.quote(runnerJob(client.address, reviewer.address, { secrets: ["DEPLOYER_KEY"] }));
  const quoteId = quote.quoteId;
  const signature = await d.sign(client, quote as never);
  const put = (value: string, sig: string | null = signature, name = "DEPLOYER_KEY") => d.request(`/v1/quotes/${quoteId}/secrets/${name}`, { method: "PUT", body: value, headers: sig ? { [SIGNATURE_HEADER]: sig } : {} });
  assert.deepEqual(await errorOf(await put("0xabc", null)), [404, "not_found"], "without the signature, the same 404 as for any quote");
  const early = await d.post(`/v1/quotes/${quoteId}/accept`, { signature });
  assert.equal(early.status, 409);
  assert.deepEqual(await early.json(), { error: "secrets_missing", detail: `The desk has not received your test secret DEPLOYER_KEY, which this hire's terms name. Nothing was signed or recorded. Send it to PUT /v1/quotes/${quoteId}/secrets/{name} with the signature you made over the quote in x-engagement-signature, then accept again.` });
  const stored = await put("0x" + "22".repeat(32));
  assert.equal(stored.status, 201);
  const text = await stored.text();
  assert.deepEqual(JSON.parse(text), { name: "DEPLOYER_KEY", stored: true });
  assert.doesNotMatch(text, /2222/);
  const listed = await d.request(`/v1/quotes/${quoteId}/secrets`, { headers: { [SIGNATURE_HEADER]: signature } });
  assert.deepEqual(await listed.json(), { secrets: [{ name: "DEPLOYER_KEY", received: true }] });
  assert.equal(listed.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await errorOf(await put("x", signature, "OTHER")), [404, "not_in_terms"]);
  const accepted = await d.post(`/v1/quotes/${quoteId}/accept`, { signature });
  assert.ok([201, 202].includes(accepted.status), await accepted.clone().text());
  assert.deepEqual(await errorOf(await put("0xnew")), [409, "quote_used"]);
  assert.deepEqual(d.files!.secrets!.reveal(quoteId), { DEPLOYER_KEY: "0x" + "22".repeat(32) });
});

test("a runner hire's evidence is served under the report's own rule, and only the parties read it", async () => {
  const client = await d.client();
  const stranger = await d.client();
  const quote = await d.quote({ product: "run", client: client.address, docsUrl: "https://docs.product.test/start", brief: "Test the sign-up flow on our staging app at desktop and phone sizes and report what breaks.", workroom: true, runner: { sites: ["app.example.com"], browser: true } });
  const taskId = crypto.randomUUID();
  d.store.tasks.add({ id: taskId, product: "run", quote_id: quote.quoteId, engagement_id: "1", agent_id: d.store.quotes.get(quote.quoteId)!.agent_id, client: client.address, job_id: null, payment_key: null, signature: null, parent: null, brief: null, state: "working" });
  const read = (signer?: Parameters<typeof signRead>[0]) => (signer ? signRead(signer, taskId, d.config.publicUrl) : Promise.resolve({})).then((headers) => d.request(`/v1/tasks/${taskId}/evidence`, { headers }));
  assert.deepEqual(await errorOf(await read(client)), [404, "not_delivered"]);
  const { tar } = evidenceTar();
  d.files!.evidence.reserve(taskId);
  const writer = d.files!.evidence.writer(taskId);
  writer.write(tar);
  writer.finish();
  const runner = { trust: TRUST, wallet: null, steps: 2, egress: null, evidence: { size: tar.length, sha256: createHash("sha256").update(tar).digest("hex"), files: [] }, evidenceNote: null, dropped: { screenshots: 0, videos: 0 }, withheld: 0 };
  d.store.tasks.update(taskId, { state: "delivered", report: JSON.stringify({ deliverable: { runner } }), deliverable: JSON.stringify({ runner }) });
  assert.equal((await read()).status, 401);
  assert.equal((await read(stranger)).status, 403);
  const own = await read(client);
  assert.equal(own.status, 200);
  assert.deepEqual([own.headers.get("content-type"), own.headers.get("cache-control")], ["application/x-tar", "private, no-store"]);
  assert.deepEqual(Buffer.from(await own.arrayBuffer()), tar);
  // Deleted with the report: a task whose report is gone holds no evidence.
  d.store.db.prepare("update tasks set report = null where id = ?").run(taskId);
  d.files!.sweep();
  assert.equal(d.files!.evidence.has(taskId), false);
});
