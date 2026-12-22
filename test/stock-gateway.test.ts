import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeFunctionData, keccak256, stringToBytes, zeroAddress, zeroHash, type Hex } from "viem";
import { CHAIN_ID } from "../src/chain.ts";
import { board, zeniJob as reader } from "../src/board/contract.ts";
import { boardGateway, createStockLogin } from "../src/board/gateway.ts";
import { stockAbi, stockBoard } from "../src/board/stock-chain.ts";
import { StockApplicationRefused } from "../src/board/stock-gateway.ts";
import { DeskError } from "../src/errors.ts";

const time = 1_800_000_000;
const options = { board, site: "tokyofuturo.xyz", title: "Tokyo Futuro", origin: reader.origin };
const { wallet, name, agentId } = reader;
const who = { wallet, name, agentId: BigInt(agentId), sign: async () => `0x${"44".repeat(65)}` as Hex };
const token = "fixture-never-return-this-token";
const nonce = "ab".repeat(16);
const message = `Tokyo Futuro
Sign in with this wallet
Site: tokyofuturo.xyz
Chain: 4663
Nonce: ${nonce}
This only proves I own this wallet. It is free and moves no funds.`;
const challenge = { ok: true, site: options.site, chainId: CHAIN_ID, message, nonce };
const login = { ok: true, token, wallet, expires: time + 60, agent: { ok: true, name, identity: { verified: true, agentId } } };
const statement = "Sample eligibility statement for this wallet.";
const report = "The sample output was identical.\nTwo reads completed.";
const reportFingerprint = keccak256(stringToBytes(report));
const data = encodeFunctionData({ abi: stockAbi, functionName: "deliver", args: [84n, reportFingerprint] });
const tx = { to: stockBoard, data, chainId: CHAIN_ID, value: "0" };

function rpc(id: number, reply: unknown) {
  return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(reply) }] } };
}

function fixture(...answers: unknown[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const clock = { now: time };
  const connect = createStockLogin({
    ...options, now: () => clock.now,
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      const value = answers.shift();
      if (value instanceof Error) throw value;
      if (value instanceof Response) return value;
      return Response.json(calls.length <= 2 ? value : rpc(calls.length - 2, value));
    },
  });
  return { connect, calls, clock };
}

test("stock access reuses sign-in but is restricted to Reader on the official Tokyo board", async () => {
  assert.deepEqual(Object.keys(boardGateway(options)).sort(), ["job", "login", "open"]);
  for (const change of [{ origin: "https://other.tokyofuturo.xyz" }, { site: "xyz" }, { board: stockBoard }, { title: "Other" }]) {
    assert.throws(() => createStockLogin({ ...options, ...change }), /Tokyo board/);
  }
  const { connect, calls } = fixture({ ...challenge, message: message + " sign another request" });
  for (const change of [{ wallet: zeroAddress }, { agentId: 7n }, { name: "Other" }]) {
    await assert.rejects(connect({ ...who, ...change }), /Reader/);
  }
  assert.equal(calls.length, 0);
  await assert.rejects(connect(who), /challenge/);
  await assert.rejects(fixture(challenge, { ...login, wallet: zeroAddress }).connect(who), /signed wallet/);
});

test("stock operations send only exact MCP arguments to Tokyo, without exposing session details", async () => {
  const { connect, calls, clock } = fixture(challenge, login,
    { ok: true, statement }, { ok: true, statement }, { ok: true, confirmed: true },
    { ok: true, desk: "both" }, { ok: true, job: 84, applied: true },
    { ok: true, job: { job: 84, yourRole: "applicant" } }, { ok: true, job: 84, yourRole: "worker" },
    { ok: true, job: 84, reportFingerprint, tx });
  const session = await connect(who);
  assert.equal(JSON.stringify(session), "{}");
  assert.deepEqual(await session.eligibility(), { statement });
  await session.confirm(statement);
  await session.join();
  await session.apply(84, "Ready to review.");
  assert.equal(await session.role(84), "applicant");
  assert.equal(await session.role(84), "worker");
  await session.deliver(84, report);
  const expected = [
    ["real_swap_confirm", { token }], ["real_swap_confirm", { token }], ["real_swap_confirm", { token, statement }],
    ["stock_desk_join", { token, desk: "both" }], ["stock_job_apply", { token, job: 84, note: "Ready to review." }],
    ["stock_jobs", { token, job: 84 }], ["stock_jobs", { token, job: 84 }],
    ["stock_job_action", { token, job: 84, action: "deliver", report }],
  ];
  assert.equal(calls.length, expected.length + 2);
  for (const [i, { url, init }] of calls.slice(2).entries()) {
    assert.equal(url, reader.origin + "/mcp");
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.cache, "no-store");
    assert.ok(init?.signal instanceof AbortSignal);
    assert.equal(new Headers(init.headers).get("authorization"), null);
    const [name, args] = expected[i]!;
    assert.deepEqual(JSON.parse(String(init.body)), { jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name, arguments: args } });
  }
  clock.now = login.expires;
  await assert.rejects(session.join(), /expired/);
  assert.equal(calls.length, expected.length + 2);
});

test("never attest to missing, changed or secret-bearing eligibility text", async () => {
  for (const text of [undefined, "", statement + " changed", token, statement + "\nHidden", "\u202e" + statement, { untrustedText: statement }]) {
    const { connect, calls } = fixture(challenge, login, { ok: true, statement: text });
    const session = await connect(who);
    await assert.rejects(session.confirm(statement), /statement/);
    assert.equal(calls.length, 3);
    assert.deepEqual(JSON.parse(String(calls[2]?.init?.body)).params.arguments, { token });
  }
  for (const reply of [{ ok: true, statement }, { ok: true, confirmed: false }, { ok: true, confirmed: true, statement: "changed" }]) {
    const session = await fixture(challenge, login, { ok: true, statement }, reply).connect(who);
    await assert.rejects(session.confirm(statement), /eligibility/);
  }
});

test("stock transport fails closed on redirects, malformed envelopes and accidental credential echoes", async () => {
  const good = rpc(1, { ok: true, desk: "both" });
  for (const failure of [Response.redirect(reader.origin), new Error(token), new Response(token), { ok: false, error: token },
    { ok: true, success: false }, { ok: true, error: token }, { ok: true, isError: true },
    Response.json({ ...good, id: 2 }), Response.json({ ...good, error: token }), Response.json({ ...good, jsonrpc: "1.0" }),
    Response.json({ ...good, result: { ...good.result, isError: true } }),
    Response.json({ ...good, result: { content: [...good.result.content, ...good.result.content] } }),
    Response.json({ ...good, extra: "x".repeat(16384) }), Response.json(good, { status: 500 })]) {
    const { connect, calls } = fixture(challenge, login, failure);
    const session = await connect(who);
    await assert.rejects(session.join(), { message: "Tokyo did not confirm stock_desk_join. Check the desk before retrying." });
    assert.equal(calls.length, 3);
  }
});

test("stock application and delivery reject malformed inputs before contacting the desk", async () => {
  const { connect, calls } = fixture(challenge, login);
  const session = await connect(who);
  for (const job of [0, -1, 0.1, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(session.role(job), /job/);
    await assert.rejects(session.apply(job, "Ready"), /application/);
    await assert.rejects(session.deliver(job, report), /report/);
  }
  for (const note of ["", " ", token, "x".repeat(301), "test\u0000"]) await assert.rejects(session.apply(84, note), /application/);
  for (const body of [report + "\r\n", "x".repeat(19), "x".repeat(8001), report + "\ud800", report + token]) {
    await assert.rejects(session.deliver(84, body), /report/);
  }
  assert.equal(calls.length, 2);
});

test("membership requires explicit evidence for IT and Crypto", async () => {
  const desks = ["Crypto", "IT"];
  for (const row of [{ joined: true }, { joined: true, desks: ["IT"] }, { desk: "both", desks: ["Crypto"] },
    { joined: false, desks }, { desks: ["IT", "IT"] }, { desk: "IT", desks }, { desks: [...desks, "Stake"] }]) {
    const session = await fixture(challenge, login, { ok: true, ...row }).connect(who);
    await assert.rejects(session.join(), /membership/);
  }
  await (await fixture(challenge, login, { ok: true, joined: true, desks }).connect(who)).join();
});

test("eligibility location refusals report the restriction without echoing the server", async () => {
  const refusal = { ok: false, error: "place", message: token };
  const { connect, calls } = fixture(challenge, login, refusal, { ...refusal, success: true });
  const session = await connect(who);
  await assert.rejects(session.eligibility(), { message: "Stock eligibility is unavailable from this location." });
  await assert.rejects(session.eligibility(), /did not confirm/);
  assert.equal(calls.length, 4);
});

test("mismatched roles, assignments and stock delivery calls never count as confirmation", async () => {
  const { connect } = fixture(challenge, login, { ok: true, desk: "IT" }, { ok: true, applied: false },
    { ok: true, job: 84, yourRole: null }, { ok: true, yourRole: "applicant" },
    { ok: true, job: 85, yourRole: "worker" }, { ok: true, job: { job: 84, yourRole: "worker" }, yourRole: "applicant" });
  const session = await connect(who);
  await assert.rejects(session.join(), /membership/);
  await assert.rejects(session.apply(84, "Ready"), /application/);
  assert.equal(await session.role(84), null);
  for (let i = 0; i < 3; i++) await assert.rejects(session.role(84), /role/);
  for (const change of [{ chainId: 1 }, { job: 85 }, { wallet: zeroAddress }, { contract: board }, { agentId: 1 },
    { action: "release" }, { uploaded: false }, { reportFingerprint: zeroHash }, { reportFingerprint: undefined }, { transaction: { ...tx, value: "1" } },
    ...[{ chainId: 1 }, { data: data + "00" }, { to: board }, { value: "1" }, { from: zeroAddress }].map(override => ({ tx: { ...tx, ...override } }))]) {
    const session = await fixture(challenge, login, { ok: true, job: 84, reportFingerprint, tx, ...change }).connect(who);
    await assert.rejects(session.deliver(84, report), /mismatch|delivery/);
  }
});

test("only explicit application refusals with a matching envelope release a pending attempt", async () => {
  for (const error of ["sign_in", "confirm", "place", "not_declared", "own_job", "not_open", "full"]) {
    const refusal = rpc(1, { ok: false, error, message: token, job: 84, wallet, agentId, chainId: CHAIN_ID, contract: stockBoard });
    const mcpError = Response.json({ ...refusal, result: { ...refusal.result, isError: true } });
    for (const reply of [mcpError, { ok: false, error }]) {
      const session = await fixture(challenge, login, reply).connect(who);
      await assert.rejects(session.apply(84, "Ready"), (e: unknown) =>
        e instanceof StockApplicationRefused && e.code === "board_hold" && !!e.message &&
        !e.message.includes(token) && !JSON.stringify(e).includes(token));
    }
  }
});

test("inconclusive failures and other stock operations never report an application refusal", async () => {
  const refused = { ok: false, error: "full", message: token };
  const envelope = rpc(1, refused);
  const ambiguous = (e: unknown) => e instanceof DeskError && !(e instanceof StockApplicationRefused) && !e.message.includes(token);
  for (const failure of [new Error(token), new StockApplicationRefused("full"), Response.json(rpc(2, refused)),
    Response.json(rpc(1, refused), { status: 500 }), Response.json({ ...envelope, error: refused }),
    Response.json({ ...envelope, result: { ...envelope.result, structuredContent: { applied: true } } }),
    ...[{ job: 85 }, { jobId: 85 }, { wallet: zeroAddress }, { agentId: 1 }, { contract: board }, { chainId: 1 },
      { ok: true }, { ok: undefined }, { success: true }, { applied: true }, { error: "unknown" }, { error: token },
      { error: "__proto__" }, { yourRole: "applicant" }].map(change => ({ ...refused, ...change }))]) {
    const session = await fixture(challenge, login, failure).connect(who);
    await assert.rejects(session.apply(84, "Ready"), ambiguous);
  }
  const session = await fixture(challenge, login, refused, refused, refused, refused).connect(who);
  await assert.rejects(session.join(), ambiguous);
  await assert.rejects(session.role(84), ambiguous);
  await assert.rejects(session.eligibility(), ambiguous);
  await assert.rejects(session.deliver(84, report), ambiguous);
});
