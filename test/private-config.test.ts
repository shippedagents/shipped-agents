import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { configWith, DEV_PRICES, loadConfig, publicView, type Config } from "../src/config.ts";
import { logger } from "../src/log.ts";
import { boot, settingChecks } from "../src/server.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";

const BLOCKED = ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222"];
const REFUSED = ["0x4444444444444444444444444444444444444444", "0x5555555555555555555555555555555555555555"];
const OPERATOR = "0x3333333333333333333333333333333333333333";
let d: DeskWorld;

before(async () => {
  d = await deskWorld({ env: { SA_BLOCKED_PAYEES: BLOCKED.join(","), SA_BLOCKED_WALLETS: REFUSED.join(",") } });
  await d.addAgent("pool");
});
after(() => d.stop());

const leaks = (text: string) => [...BLOCKED, ...REFUSED].filter((a) => text.toLowerCase().includes(a.slice(2).toLowerCase()));

test("the blocked payees are read from either name, the blocked wallets from theirs, and both kept out of the public view", () => {
  assert.deepEqual(loadConfig({ ...DEV_PRICES, BLOCKED_PAYEES: BLOCKED[0] }).blocked, [BLOCKED[0]]);
  assert.deepEqual(d.config.blocked, BLOCKED);
  assert.deepEqual(d.config.blockedWallets, REFUSED);
  assert.deepEqual(leaks(JSON.stringify(publicView(d.config))), []);
});

test("the public view says mail is on only when the provider, its key, its webhook secret and a domain are set", () => {
  const mail = { SA_EMAIL_PROVIDER: "resend", SA_EMAIL_API_KEY: "re_0123456789", SA_EMAIL_WEBHOOK_SECRET: "whsec_0123456789", SA_EMAIL_DOMAIN: "mail.agents.test" };
  assert.equal(publicView(loadConfig({ ...DEV_PRICES, ...mail })).email, true);
  for (const missing of Object.keys(mail)) {
    const env: Record<string, string> = { ...DEV_PRICES, ...mail };
    delete env[missing];
    assert.equal(publicView(loadConfig(env)).email, false, `without ${missing}`);
  }
});

test("the public view says agents can buy cards exactly when a card seller is set", () => {
  assert.equal(publicView(loadConfig({ ...DEV_PRICES })).buy, false);
  assert.equal(publicView(loadConfig({ ...DEV_PRICES, SA_CARD_SELLER: "laso" })).buy, true);
  assert.equal(publicView(loadConfig({ ...DEV_PRICES, SA_BUY_SELLER_URL: "https://cards.example" })).buy, false, "a setting nothing reads turns nothing on");
});

test("the blocked payees and wallets never appear in any public or operator output", async () => {
  const outputs: string[] = [];
  for (const path of ["/v1/config", "/openapi.json", "/health", "/ready", "/v1/catalog"]) outputs.push(await (await d.request(path)).text());
  for (const path of ["/metrics", "/v1/ops/funding", "/v1/ops/accounts", "/v1/ops/usage", "/v1/ops/agents", "/v1/ops/seats", "/v1/ops/tasks"]) {
    const res = await d.request(path, { headers: await d.opsHeaders("GET", path) });
    assert.equal(res.status, 200, path);
    outputs.push(await res.text());
  }
  outputs.push(d.lines.join("\n"));
  assert.deepEqual(outputs.flatMap(leaks), []);
});

test("outside development mode the desk does not boot unless the blocked payees and wallets are set, if only to empty, an operator is, and its https address", async () => {
  assert.equal(loadConfig({ ...DEV_PRICES }).blocked, null);
  assert.deepEqual(loadConfig({ ...DEV_PRICES, SA_BLOCKED_PAYEES: "" }).blocked, []);
  assert.equal(loadConfig({ ...DEV_PRICES }).blockedWallets, null);
  assert.deepEqual(loadConfig({ ...DEV_PRICES, SA_BLOCKED_WALLETS: "" }).blockedWallets, []);
  assert.throws(() => loadConfig({ ...DEV_PRICES, SA_BLOCKED_WALLETS: "nobody" }), /nobody is not an address/);
  const config = configWith(loadConfig({ ...DEV_PRICES }), { dev: false });
  await assert.rejects(boot(config, { views: () => ({}) as never }), /SA_BLOCKED_PAYEES is not set/);
  await assert.rejects(boot(configWith(config, { blocked: [] }), { views: () => ({}) as never }), /^Error: SA_BLOCKED_WALLETS is not set\. Outside development mode it is required: the wallets the desk takes no work from, as client or reviewer, comma-separated, or empty to block none\.$/);
  await assert.rejects(boot(configWith(config, { blocked: [], blockedWallets: [], operators: [] }), { views: () => ({}) as never }), /^Error: SA_OPERATORS is not set\. Outside development mode it is required: the wallets, comma-separated, that sign operator requests/);
  await assert.rejects(boot(configWith(config, { blocked: [], blockedWallets: [], operators: [OPERATOR] }), { views: () => ({}) as never }), /^Error: SA_PUBLIC_URL is not set\. Outside development mode it is required: the desk's https address/);

  // And whether it takes work from any wallet or invited ones only: a release has to choose.
  await assert.rejects(boot(configWith(config, { blocked: [], blockedWallets: [], operators: [OPERATOR], publicUrl: "https://desk.example.test" }), { views: () => ({}) as never }), /^Error: SA_INVITE_ONLY is not set\. Outside development mode it is required: 1 to take work from invited wallets only, 0 to take it from any wallet\.$/);
  assert.equal(loadConfig({ ...DEV_PRICES }).inviteOnly, null, "a development desk without the setting takes it as off");
  assert.equal(loadConfig({ ...DEV_PRICES, SA_INVITE_ONLY: "1" }).inviteOnly, true);
  assert.throws(() => loadConfig({ ...DEV_PRICES, SA_INVITE_ONLY: "yes" }), /SA_INVITE_ONLY is 1/);

  const warned = async (changes: Partial<Config>) => {
    const lines: string[] = [];
    // The boot goes on to open the enclave, which it cannot here; what it says before that is the point.
    await assert.rejects(boot(configWith(config, { blocked: [], blockedWallets: [], trustedProxies: [], publicUrl: "https://desk.example.test", inviteOnly: false, dataDir: "/dev/null/data", ...changes }), { views: () => ({}) as never, logger: logger({ write: (line) => lines.push(line) }) }));
    return lines.map((l) => JSON.parse(l) as { level: string; msg: string }).filter((l) => l.level === "warn").map((l) => l.msg);
  };
  const tdx = await warned({ operators: [OPERATOR] });
  assert.equal(tdx.length, 1);
  assert.match(tdx[0]!, /no trusted proxy is set .*behind the ingress/);
  assert.deepEqual(await warned({ dev: true, operators: [] }), ["no operator wallet is set (SA_OPERATORS): /v1/ops and /metrics are closed to everyone"], "a development desk starts without one, and says so");
});

test("readiness says how the blocked payees and wallets, operators and trusted proxies are set, and never who is blocked", () => {
  const checks = settingChecks(d.config);
  assert.deepEqual(checks.blocked_payees, { ok: true, detail: "A blocked-payee list is set." });
  assert.deepEqual(checks.blocked_wallets, { ok: true, detail: "A blocked-wallet list is set." });
  assert.deepEqual(leaks(JSON.stringify(checks)), []);
  const tdx = { dev: false, blocked: [], blockedWallets: [], operators: [], trustedProxies: [], clientIpHeader: "x-forwarded-for", proxyProtocol: false };
  assert.deepEqual(settingChecks(tdx), {
    blocked_payees: { ok: true, detail: "SA_BLOCKED_PAYEES is set empty: no payee is blocked." },
    blocked_wallets: { ok: true, detail: "SA_BLOCKED_WALLETS is set empty: no wallet is blocked." },
    operators: { ok: true, detail: "No operator wallet is set: /v1/ops and /metrics are closed." },
    proxies: { ok: false, detail: "No trusted proxy is set: behind the ingress every client has the ingress's address." },
  });
  assert.deepEqual(settingChecks({ ...tdx, trustedProxies: ["172.31.250.0/24"], proxyProtocol: true }).proxies, { ok: true, detail: "Client addresses come from the PROXY protocol header of the trusted proxies." });
  assert.deepEqual(settingChecks({ ...tdx, trustedProxies: ["10.0.0.0/8"] }).proxies, { ok: true, detail: "Client addresses come from the x-forwarded-for header of the trusted proxies." });
  assert.deepEqual(settingChecks({ ...tdx, dev: true }).proxies, { ok: true, detail: "No trusted proxy is set: the socket address is the client." });
  assert.equal(settingChecks({ ...tdx, blocked: null }).blocked_payees!.ok, false);
  assert.deepEqual(settingChecks({ ...tdx, dev: true, blocked: null }).blocked_payees, { ok: true, detail: "SA_BLOCKED_PAYEES is not set." });
  assert.equal(settingChecks({ ...tdx, blockedWallets: null }).blocked_wallets!.ok, false);
  assert.deepEqual(settingChecks({ ...tdx, dev: true, blockedWallets: null }).blocked_wallets, { ok: true, detail: "SA_BLOCKED_WALLETS is not set." });
});
