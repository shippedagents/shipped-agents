import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { DEV_PRICES, loadConfig, publicView } from "../src/config.ts";
import { logger } from "../src/log.ts";
import { boot, settingChecks } from "../src/server.ts";
import { deskWorld, type DeskWorld } from "./desk-world.ts";

const BLOCKED = ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222"];
let d: DeskWorld;

before(async () => {
  d = await deskWorld({ env: { SA_BLOCKED_PAYEES: BLOCKED.join(",") } });
  await d.addAgent("pool");
});
after(() => d.stop());

const leaks = (text: string) => BLOCKED.filter((a) => text.toLowerCase().includes(a.slice(2).toLowerCase()));

test("the blocked payees are read from either name and kept out of the public view", () => {
  assert.deepEqual(loadConfig({ ...DEV_PRICES, BLOCKED_PAYEES: BLOCKED[0] }).blocked, [BLOCKED[0]]);
  assert.deepEqual(d.config.blocked, BLOCKED);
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

test("the blocked payees never appear in any public or operator output", async () => {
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

test("outside development mode the desk does not boot unless the blocked payees are set, if only to empty", async () => {
  assert.equal(loadConfig({ ...DEV_PRICES }).blocked, null);
  assert.deepEqual(loadConfig({ ...DEV_PRICES, SA_BLOCKED_PAYEES: "" }).blocked, []);
  const config = { ...loadConfig({ ...DEV_PRICES }), dev: false };
  await assert.rejects(boot(config, { views: () => ({}) as never }), /SA_BLOCKED_PAYEES is not set/);

  const lines: string[] = [];
  // The boot goes on to the dstack socket, which is not here; what it says before that is the point.
  await assert.rejects(boot({ ...config, blocked: [], operators: [], trustedProxies: [] }, { views: () => ({}) as never, logger: logger({ write: (line) => lines.push(line) }) }));
  const warnings = lines.map((l) => JSON.parse(l) as { level: string; msg: string }).filter((l) => l.level === "warn").map((l) => l.msg);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0]!, /no operator wallet is set/);
  assert.match(warnings[1]!, /no trusted proxy is set .*behind the ingress/);
});

test("readiness says how the blocked payees, operators and trusted proxies are set, and never who is blocked", () => {
  const checks = settingChecks(d.config);
  assert.deepEqual(checks.blocked_payees, { ok: true, detail: "A blocked-payee list is set." });
  assert.deepEqual(leaks(JSON.stringify(checks)), []);
  const tdx = { dev: false, blocked: [], operators: [], trustedProxies: [], clientIpHeader: "x-forwarded-for", proxyProtocol: false };
  assert.deepEqual(settingChecks(tdx), {
    blocked_payees: { ok: true, detail: "SA_BLOCKED_PAYEES is set empty: no payee is blocked." },
    operators: { ok: true, detail: "No operator wallet is set: /v1/ops and /metrics are closed." },
    proxies: { ok: false, detail: "No trusted proxy is set: behind the ingress every client has the ingress's address." },
  });
  assert.deepEqual(settingChecks({ ...tdx, trustedProxies: ["172.31.250.0/24"], proxyProtocol: true }).proxies, { ok: true, detail: "Client addresses come from the PROXY protocol header of the trusted proxies." });
  assert.deepEqual(settingChecks({ ...tdx, trustedProxies: ["10.0.0.0/8"] }).proxies, { ok: true, detail: "Client addresses come from the x-forwarded-for header of the trusted proxies." });
  assert.deepEqual(settingChecks({ ...tdx, dev: true }).proxies, { ok: true, detail: "No trusted proxy is set: the socket address is the client." });
  assert.equal(settingChecks({ ...tdx, blocked: null }).blocked_payees!.ok, false);
  assert.deepEqual(settingChecks({ ...tdx, dev: true, blocked: null }).blocked_payees, { ok: true, detail: "SA_BLOCKED_PAYEES is not set." });
});
