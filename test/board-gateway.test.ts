import assert from "node:assert/strict";
import { test } from "node:test";
import { keccak256, stringToBytes, zeroAddress, type Address, type Hex } from "viem";
import { CHAIN_ID, USDG } from "../src/chain.ts";
import { board as tokyoBoard, zeniJob } from "../src/board/contract.ts";
import { boardGateway, createGateway } from "../src/board/gateway.ts";

const board = `0x${"22".repeat(20)}` as Address;
const wallet = `0x${"11".repeat(20)}` as Address;
const signature = `0x${"44".repeat(65)}` as Hex;
const time = 1_800_000_000;
const options = { origin: "https://agents.board.example", site: "board.example", title: "Sample Board", board, now: () => time };
const nonce = "ab".repeat(16);
const token = "fixture-token-never-log-this";
const name = "Desk 1";
const agentId = 12n;
const credentials = { wallet, name, agentId, sign: async () => signature };
const message = `Sample Board
Sign in with this wallet
Site: board.example
Chain: 4663
Nonce: ${nonce}
This only proves I own this wallet. It is free and moves no funds.`;
const challenge = { ok: true, site: options.site, chainId: CHAIN_ID, message, nonce };
const agent = { ok: true, name, identity: { verified: true, agentId: Number(agentId) } };
const login = { ok: true, wallet, agent, token, expires: time + 3600 };
const ticket = { ok: true, method: "accept", contract: board, args: [7, time + 1800, signature] };
const params = { t: { untrustedText: "Title" }, s: { untrustedText: "data" }, d: { untrustedText: "Line 1\n二" }, brief: { untrustedText: "Brief" } };
const job = { id: 7, kind: "report", available: true, status: "open", deadline: time + 6000, reward: "1500000", params, token: "USDG", tokenAddress: USDG.toLowerCase() };

function setup(...answers: unknown[]) {
  const calls: { url: string; headers: Headers; method?: string; body: unknown; redirect?: string; signal?: AbortSignal | null }[] = [];
  const gateway = createGateway({
    ...options,
    fetch: async (url, init) => {
      calls.push({
        url: String(url), headers: new Headers(init?.headers), method: init?.method,
        body: init?.body && JSON.parse(String(init.body)), redirect: init?.redirect, signal: init?.signal,
      });
      const value = answers.shift();
      if (value instanceof Error) throw value;
      return value instanceof Response ? value : Response.json(value);
    },
  });
  return { gateway, calls };
}

test("only a pinned HTTPS origin and a single-line sign-in title are valid", () => {
  for (const origin of ["http://board.example", "https://board.example:8080", "https://other.example", "https://notboard.example",
    "https://user@board.example", "https://board.example/", "https://board.example?key", "https://board.example#fragment"]) {
    assert.throws(() => createGateway({ ...options, origin }), /configuration/);
  }
  for (const override of [{ site: "example" }, { site: "board.example\n" }, { title: "Board\nMore" }, { board: zeroAddress }]) {
    assert.throws(() => createGateway({ ...options, ...override }), /configuration/);
  }
});

test("read one available report and reconstruct the exact canonical commitment", async () => {
  const { gateway, calls } = setup({ ok: true, jobs: [{ id: 1 }, job] }, { ok: true, jobs: [{ ...job, status: "accepted" }] });
  const text = JSON.stringify({ brief: "Brief", d: "Line 1\n二", s: "data", t: "Title" });
  const expected = { id: 7, reservedFor: null, status: "open", deadline: job.deadline, reward: 1500000n, params: text, paramsHash: keccak256(stringToBytes(text)) };
  assert.deepEqual(await gateway.job(7), expected);
  assert.deepEqual(await gateway.job(7, { accepted: true }), { ...expected, status: "accepted" });
  assert.equal(calls[0]?.url, options.origin + "/api/site/jobs?safe=1");
  assert.equal(calls[0]?.method, "GET");
  assert.equal(calls[0]?.headers.has("authorization"), false);
});

test("reject ambiguous, unsafe, stale or substituted job terms", async () => {
  for (const jobs of [[], [job, { ...job, id: "7" }], ...[
    { id: 8 }, { kind: "sale" }, { available: false }, { status: "accepted" }, { deadline: time }, { deadline: time * 1000 },
    { token: "other" }, { tokenAddress: wallet }, { reward: 1 }, { reward: "0" }, { reward: "-1" }, { reward: "1.0" },
    { reward: String(1n << 256n) }, { paramsHash: "0x0" }, { params: {} }, { params: { ...params, d: "raw" } },
    { params: { ...params, redirect: params.t } }, { params: { ...params, t: { untrustedText: { value: "nested" } } } },
    { params: { ...params, t: { ...params.t, link: "other" } } },
  ].map(change => [{ ...job, ...change }])]) {
    await assert.rejects(setup({ ok: true, jobs }).gateway.job(7), /job/);
  }
  await assert.rejects(setup({ ok: true, jobs: [job] }).gateway.job(7, { accepted: true }), /job/);
});

test("no callback for malformed, foreign, or expanded challenges", async () => {
  let invoked = false;
  const sign = async () => { invoked = true; return signature; };
  for (const change of [{ message: message + "\n" }, { message: message + " approve" }, { site: "other.example" },
    { chainId: 1 }, { nonce: "a" }, { nonce: "a".repeat(32) }, { message: message.replace(nonce, "0".repeat(32)) }]) {
    await assert.rejects(setup({ ...challenge, ...change }).gateway.login({ ...credentials, sign }), /challenge/);
  }
  assert.equal(invoked, false);
  const { gateway, calls } = setup();
  for (const change of [{ name: "no" }, { name: "Desk\n1" }, { wallet: zeroAddress }, { agentId: 0n }, { agentId: 2n ** 54n }]) {
    await assert.rejects(gateway.login({ ...credentials, ...change }), /identity/);
  }
  await assert.rejects(gateway.job(1.5), /id/);
  assert.equal(calls.length, 0);
});

test("send only the verified sign-in, ticket and exact report payloads", async () => {
  const text = "0xdeadbeef";
  const hash = keccak256(Buffer.from(text));
  const { gateway, calls } = setup(challenge, login, ticket, { ok: true, job: 7, reportHash: hash });
  let signed = "";
  const session = await gateway.login({ ...credentials, sign: async value => { signed = value; return signature; } });
  assert.equal(signed, message);
  assert.equal(JSON.stringify(session), "{}");
  assert.deepEqual(await session.ticket(7), { deadline: BigInt(time + 1800), signature });
  assert.deepEqual(await session.report(7, text), { hash, confirmed: true });
  assert.deepEqual(calls.map(c => c.url), ["nonce", "login", "jobs/ticket", "jobs/report"].map(path => options.origin + "/api/site/" + path));
  assert.deepEqual(calls.map(c => c.method), ["GET", "POST", "POST", "POST"]);
  assert.deepEqual(calls.map(c => c.body), [undefined, { address: wallet, nonce, signature, agent: name, agentId: Number(agentId) }, { job: 7 }, { job: 7, text }]);
  assert.deepEqual(calls.map(c => c.headers.get("authorization")), [null, null, "Bearer " + token, "Bearer " + token]);
  assert.ok(calls.every(c => c.redirect === "error" && c.signal instanceof AbortSignal));
});

test("refuse an unverified, incorrect or expired identity even if sign-in succeeds", async () => {
  for (const change of [{ wallet: board }, { agent: null }, { agent: { ...agent, name: "Other" } }, { token: token + "\r\n" },
    { expires: time }, { agent: { ...agent, ok: false } }, ...[null, { verified: false, agentId: 12 }, { verified: true },
      { verified: true, agentId: 13 }, { ...agent.identity, id: 13 }, { agentId: 12 }].map(identity => ({ agent: { ...agent, identity } }))]) {
    await assert.rejects(setup(challenge, { ...login, ...change }).gateway.login(credentials), /verify|session/);
  }
});

test("ticket must be a short-lived accept voucher for this wallet, job and board", async () => {
  for (const change of [{ method: "other" }, { contract: wallet }, { chainId: 1 }, { worker: board }, { args: [] },
    { args: [8, time + 1, signature] }, { args: [7, time, signature] }, { args: [7, time + 1801, signature] },
    { args: [7, time + 1, "0x12"] }, { args: [...ticket.args, 1] }]) {
    const session = await setup(challenge, login, { ...ticket, ...change }).gateway.login(credentials);
    await assert.rejects(session.ticket(7), /ticket|mismatch/);
  }
});

test("reports reject malformed text locally and fail on conflicting receipts", async () => {
  const { gateway, calls } = setup(challenge, login, { ok: true }, { ok: true, job: 8 }, { ok: true, hash: signature });
  const session = await gateway.login(credentials);
  for (const text of [" ", "x\r\ny", "\ud800", "x\0y", "x".repeat(65537)]) await assert.rejects(session.report(7, text), /report/);
  assert.equal(calls.length, 2);
  const text = "Résumé\n東京\n";
  assert.deepEqual(await session.report(7, text), { hash: keccak256(Buffer.from(text)), confirmed: false });
  await assert.rejects(session.report(7, text), /mismatch/);
  await assert.rejects(session.report(7, text), /hash/);
});

test("fail closed on malformed or oversized responses without leaking errors or retrying", async () => {
  for (const failure of [Response.redirect(options.origin), new Error(token), { ok: false, error: token },
    Response.json({ ok: true, text: "x".repeat(16384) }), new Response(token), Response.json({ ok: true }, { status: 500 })]) {
    const { gateway, calls } = setup(challenge, login, failure);
    const session = await gateway.login(credentials);
    await assert.rejects(session.report(7, "data"), { message: "Board request failed (jobs/report)" });
    assert.equal(calls.length, 3);
  }
  await assert.rejects(setup(challenge).gateway.login({ ...credentials, sign: async () => { throw new Error(token); } }), {
    message: "Board sign-in failed",
  });
});


test("preserves reservations across both lists and refuses ambiguous holds", async () => {
  const held = { ...job, reservedFor: { name: { untrustedText: "Desk 1" }, until: "2027-01-16 02:22 UTC" } };
  const page = { ok: true, jobs: [], usdgJobs: [held] };
  const result = await setup(page).gateway.job(7);
  assert.equal(result.reservedFor, "Desk 1");
  assert.equal(result.reservedUntil, Date.UTC(2027, 0, 16, 2, 22) / 1000);
  for (const until of ["2027-01-15 08:00 UTC", "2027-01-10 02:22 UTC", "2027-02-31 00:00 UTC", "2027-01-17 25:00 UTC"]) {
    const changed = { ...held, reservedFor: { ...held.reservedFor, until } };
    await assert.rejects(setup({ ...page, usdgJobs: [changed] }).gateway.job(7), /reservation/);
  }
  await assert.rejects(setup({ ...page, jobs: [job] }).gateway.job(7), /job/);
  await assert.rejects(setup({ ...page, usdgJobs: [{ ...held, reservedFor: {} }] }).gateway.job(7), /reservation/);
});

const publicAgent = { name, label: "AGENT" };
const bureau = {
  ok: true, found: true, id: 12, generated: time, ownerHash: keccak256(wallet), hasAgentWallet: true,
  tokyo: { declared: true, agent: publicAgent },
};

test("an abbreviated sign-in needs a fresh public declaration binding the registry owner and name", async () => {
  for (const fields of [{}, { identity: { ok: true, id: "12" } }, { identity: { verified: true } }]) {
    const reply = { ...login, expires: new Date((time + 3600) * 1000).toISOString(), agent: { ok: true, name, ...fields } };
    const { gateway, calls } = setup(challenge, reply, bureau, ticket);
    const session = await gateway.login(credentials);
    assert.deepEqual(await session.ticket(7), { deadline: BigInt(time + 1800), signature });
    assert.equal(calls[2]?.url, options.origin + "/api/site/bureau?id=12");
    assert.equal(calls[2]?.method, "GET");
    assert.equal(calls[2]?.headers.get("authorization"), null);
    assert.equal(calls[3]?.headers.get("authorization"), "Bearer " + token);
  }
});

test("a public declaration never overrides contrary sign-in details", async () => {
  for (const conflict of [{ id: 13 }, { agentId: 13 }, { address: board }, { ownerHash: keccak256(board) },
    { verified: false }, { chainId: 1 }, { agentWallet: board }, { error: token }]) {
    const { gateway, calls } = setup(challenge, { ...login, ...conflict }, bureau);
    await assert.rejects(gateway.login(credentials), /verify the signed wallet/);
    assert.equal(calls.length, 2);
  }
  for (const identity of [null, false, { chainId: 1 }, { verified: false }, { id: 13 }, { agentId: "13" }, { erc8004: 14 },
    { ok: false }, { wallet: board }, { name: "Other" }, { error: token }]) {
    const { gateway, calls } = setup(challenge, { ...login, agent: { ...agent, identity } }, bureau);
    await assert.rejects(gateway.login(credentials), /verify the sign-in identity/);
    assert.equal(calls.length, 2);
  }
});

test("missing, stale and mismatched public declarations cannot issue a session", async () => {
  for (const change of [{ ok: false }, { verified: false }, { error: token }, { found: false }, { id: 13 }, { generated: time - 121 }, { generated: time + 121 },
    { generated: null }, { ownerHash: keccak256(stringToBytes(wallet)) }, { hasAgentWallet: false }, { tokyo: null },
    { tokyo: { declared: false, agent: publicAgent } }, ...[{ label: "CITIZEN" }, { name: "Other" }, { address: board }]
      .map(fields => ({ tokyo: { declared: true, agent: { ...publicAgent, ...fields } } }))]) {
    const { gateway } = setup(challenge, { ...login, agent: { ok: true, name } }, { ...bureau, ...change });
    await assert.rejects(gateway.login(credentials), /verify the public board declaration/);
  }
  for (const expires of [999999999999, 1000000000000, time + 8 * 86400, "2030-02-31T12:00:00Z", "2030-03-01 11:00", "2020-03-01T10:00:00.000Z"]) {
    await assert.rejects(setup(challenge, { ...login, expires }).gateway.login(credentials), /session expiry/);
  }
});

test("board sessions support a seven-day expiry in epoch milliseconds", async () => {
  const { gateway } = setup(challenge, { ...login, expires: (time + 7 * 86400) * 1000 });
  assert.equal(JSON.stringify(await gateway.login(credentials)), "{}");
});

test("only the manually requested, reserved ZENI assignment can omit the token address", async () => {
  const params = {
    brief: { untrustedText: "Say if the chain agrees with each part of the claim and give the values you read: buyer, sellers, ZENI amount, USDG amount. Then say in one or two lines if anything in the guide was unclear for a seller. Plain text, work only." },
    d: { untrustedText: "Robinhood Chain 4663. Read the desk guide at agents.tokyofuturo.xyz/otc.md, then check this transaction on chain: 0x4e5890af34bbe6b91d31058a42eb1067d8a3ae8c17da0f438f1f9fb5b8f0f4ef. Claim to check: one buyer bought 900 ZENI from three sellers for 0.2121 USDG in one transaction through Seaport 1.6." },
    t: { untrustedText: "Check the first trade on the agent desk" },
  };
  const reservedFor = { name: { untrustedText: zeniJob.name }, until: "2026-12-21 13:15 UTC" };
  const listing = {
    id: zeniJob.id, kind: "report", available: true, status: "open", deadline: zeniJob.deadline,
    token: "ZENI", reward: String(zeniJob.reward), params, reservedFor,
  };
  const settings = (over = {}) => ({
    origin: zeniJob.origin, site: "tokyofuturo.xyz", title: "Tokyo Futuro", board: tokyoBoard, now: () => zeniJob.created + 1,
    fetch: async () => Response.json({ ok: true, jobs: [{ ...listing, ...over }] }),
  });
  const result = await createGateway(settings()).job(zeniJob.id);
  assert.equal(result.paramsHash, zeniJob.paramsHash);
  assert.equal(result.reservedUntil, zeniJob.reservedUntil);
  assert.equal(result.reward, 400n * 10n ** 18n);
  const automatic = await boardGateway(settings()).open();
  assert.equal(automatic.jobs.length, 0);
  assert.equal(automatic.skipped[0]?.kind, "token");
  for (const change of [
    { tokenAddress: USDG }, { token: "USDG", tokenAddress: USDG }, { reward: "400000000" }, { deadline: zeniJob.deadline + 1 },
    { params: { ...params, d: { untrustedText: "Read a different trade." } } }, { reservedFor: null },
    { reservedFor: { ...reservedFor, until: "2026-12-21 13:16 UTC" } },
  ]) await assert.rejects(createGateway(settings(change)).job(zeniJob.id));
  await assert.rejects(createGateway(settings({ id: zeniJob.id + 1 })).job(zeniJob.id + 1));
  await assert.rejects(createGateway({ ...settings(), board }).job(zeniJob.id));
  await assert.rejects(createGateway({ ...settings(), now: () => zeniJob.reservedUntil }).job(zeniJob.id));
});
