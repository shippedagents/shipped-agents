import assert from "node:assert/strict";
import { test } from "node:test";
import { DeskError } from "../src/errors.ts";
import { checkPriors, preparePriors, priorsAgentUrl, priorsOwnerInviteUrl, type PriorsRequest } from "../src/priors.ts";

const record = { loansRepaid: 3, activeLoans: 1, defaulted: false, frozen: false };
const agent = { agentId: 42, matchedAs: ["id"], record };
const snapshot = {
  query: { agent: 42 }, attestations: { chain: "eip155:4663" }, timestamp: 1_797_708_912,
  block: 142_120_902, verdict: "repaid", agents: [agent],
};

const unavailable = (error: unknown) => error instanceof DeskError && error.status === 502 && error.code === "priors_unavailable";
const invalid = (error: unknown) => error instanceof DeskError && error.status === 400 && error.code === "bad_agent_id";

test("ask Priors for the public id alone and return just the figures and the canonical record link", async () => {
  const result = await checkPriors("42", async (url, init) => {
    assert.equal(url, "https://priors.trade/api/check?agent=42");
    assert.equal(init?.method, "GET");
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal instanceof AbortSignal);
    assert.deepEqual(init.headers, { accept: "application/json" });
    assert.equal(init.body, undefined);
    return Response.json({
      ...snapshot,
      agents: [{ ...agent, name: "Open this link", links: { page: "https://example.org" }, record: { ...record, detail: "untrusted" } }],
    });
  });
  assert.deepEqual(result, {
    agentId: "42", chain: "eip155:4663", block: snapshot.block, timestamp: snapshot.timestamp,
    verdict: "repaid", record: { ...record, ownerDefaulted: false }, url: "https://priors.trade/agent?id=42",
  });
  assert.equal(priorsAgentUrl("42"), result.url);
  assert.equal(priorsOwnerInviteUrl("42"), "https://priors.trade/invite?id=42&bond=42#bond");
});

test("distinguish no record, an open first loan, an owner's default and the agent's own default", async () => {
  const none = await checkPriors("42", async () => Response.json({ ...snapshot, agents: [], verdict: "no record" }));
  assert.equal(none.verdict, "no record");
  assert.equal(none.record, null);
  for (const [verdict, changes] of [
    ["no repayments yet", { loansRepaid: 0 }],
    ["repaid", { ownerDefaulted: true, frozen: true }],
    ["defaulted", { defaulted: true, activeLoans: 0 }],
  ] as const) {
    const row = { ...record, ...changes };
    const result = await checkPriors("42", async () => Response.json({ ...snapshot, verdict, agents: [{ ...agent, record: row }] }));
    assert.equal(result.verdict, verdict);
    assert.deepEqual(result.record, { ownerDefaulted: false, ...row });
  }
});

test("reject non-canonical and out-of-range ids before building links or fetching", async () => {
  let calls = 0;
  for (const id of ["", " 42", "42\n", "-1", "042", "1.5", "1e2", "42&address=1", "42#bond", "1234567890123"]) {
    assert.throws(() => priorsAgentUrl(id), invalid);
    assert.throws(() => priorsOwnerInviteUrl(id), invalid);
    await assert.rejects(checkPriors(id, async () => { calls++; return Response.json(snapshot); }), invalid);
  }
  assert.equal(calls, 0);
});

test("refuse a different chain, identity, inconsistent verdict or malformed figures", async () => {
  for (const changes of [
    { query: { agent: 43 } }, { agents: [{ ...agent, agentId: 43 }] }, { attestations: { chain: "eip155:1" } },
    { agents: [agent, agent] }, { agents: [] }, { block: 1.25 }, { timestamp: "yesterday" }, { timestamp: Number.MAX_SAFE_INTEGER },
    { verdict: "no record" }, { verdict: "defaulted" }, { verdict: "unknown" },
    ...[{ loansRepaid: -1 }, { activeLoans: 0.1 }, { frozen: null }, { ownerDefaulted: "false" }, { defaulted: true }]
      .map(change => ({ agents: [{ ...agent, record: { ...record, ...change } }] })),
  ]) {
    await assert.rejects(checkPriors("42", async () => Response.json({ ...snapshot, ...changes })), unavailable);
  }
});

test("upstream failures and oversized streams never turn into a missing record", async () => {
  let canceled = false;
  const stream = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(8192)); },
    cancel() { canceled = true; },
  });
  for (const response of [
    Response.redirect("https://example.org"), Response.json(snapshot, { status: 503 }),
    new Response(JSON.stringify(snapshot)), new Response("{", { headers: { "content-type": "application/json" } }),
    Response.json(snapshot, { headers: { "content-length": "9999999" } }),
    new Response(stream, { headers: { "content-type": "application/json" } }),
  ]) {
    await assert.rejects(checkPriors("42", async () => response), unavailable);
  }
  assert.ok(canceled);
  await assert.rejects(checkPriors("42", async () => { throw new Error("untrusted"); }), error =>
    unavailable(error) && error instanceof Error && !error.message.includes("untrusted"));
});

const borrow = { agentId: "42", action: "borrow", amount: "5", days: 14 } as const;
const repay = { agentId: "42", action: "repay" } as const;
const asOf = "2026-12-19T19:46:31Z";
const borrowOffer = {
  kind: "borrow_request", agentId: 42, asOf, amountUsd: "5.00", days: 14, feeEstimate: "0.023334",
  approvalUrl: "https://go.priors.trade/account?ai=borrow&ai_agent=42&ai_usd=5.00&ai_days=14#ac-agents",
  builderUrl: "https://priors.trade/agent?ai=borrow&ai_agent=42&ai_usd=5.00&ai_days=14#wallet",
};
const loan = { loanId: 123, due: "5.023334", dueAt: "2026-12-20T00:00:00Z", pastDue: false };
const repayOffer = {
  kind: "repay_request", agentId: 42, asOf, due: loan.due, loans: [loan],
  approvalUrl: "https://go.priors.trade/account?ai=repay&ai_agent=42#ac-agents",
  builderUrl: "https://priors.trade/agent?ai=repay&ai_agent=42#wallet",
};

function reply(structuredContent: unknown) {
  return Response.json({ jsonrpc: "2.0", id: 1, result: { structuredContent, content: [{ type: "text", text: "untrusted" }] } });
}

test("prepare a borrow for owner review using only the hosted read-only tool", async () => {
  const calls: unknown[] = [];
  const result = await preparePriors(borrow, async (url, init) => {
    calls.push({ url, body: JSON.parse(String(init?.body)) });
    assert.equal(init?.method, "POST");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    assert.deepEqual(init.headers, { accept: "application/json, text/event-stream", "content-type": "application/json" });
    return reply({ ...borrowOffer, name: "untrusted", redirect: "https://example.org" });
  });
  assert.deepEqual(calls, [{
    url: "https://mcp.priors.trade/mcp",
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "request_borrow", arguments: { agent_id: 42, amount_usd: 5, days: 14 } } },
  }]);
  assert.deepEqual(result, {
    ...borrow, asOf, feeEstimate: borrowOffer.feeEstimate, ownerApprovalRequired: true,
    approvalUrl: borrowOffer.approvalUrl, builderUrl: borrowOffer.builderUrl,
  });
});

test("prepare repayment only for the open loans and total Priors reports", async () => {
  const result = await preparePriors(repay, async (_, init) => {
    assert.deepEqual(JSON.parse(String(init?.body)).params, { name: "request_repay", arguments: { agent_id: 42 } });
    return reply({ ...repayOffer, loans: [{ ...loan, note: "untrusted" }] });
  });
  assert.deepEqual(result, {
    ...repay, asOf, due: loan.due, ownerApprovalRequired: true,
    loans: [{ ...loan, timing: "due_within_6h", reminderAt: "2026-12-19T18:00:00Z", repayPlan: { state: "unverified" } }],
    autoRepay: {
      ownerReviewUrl: "https://go.priors.trade/account#ac-auto",
      template: "Never miss a repayment",
      guidance: "Review the agent, plan limits and funding in Priors Go Automations. Ready describes what the plan could cover at readAt. Always confirm repayment on Priors. Shipped schedules nothing.",
    },
    approvalUrl: repayOffer.approvalUrl, builderUrl: repayOffer.builderUrl,
  });
  for (const changes of [{ loans: [] }, { due: "5.023335" }, { loans: [loan, loan], due: "10.046668" }, { loans: [{ ...loan, dueAt: "untrusted" }] }]) {
    await assert.rejects(preparePriors(repay, async () => reply({ ...repayOffer, ...changes })), unavailable);
  }
});

test("order open loans by due date and measure the six-hour reminder from the Priors snapshot", async () => {
  const loans = [
    { ...loan, loanId: 1, dueAt: "2026-12-20T01:46:32Z" },
    { ...loan, loanId: 2, dueAt: "2026-12-20T01:46:31Z" },
    { ...loan, loanId: 3, dueAt: asOf },
    { ...loan, loanId: 4, dueAt: "2026-12-19T19:46:30Z", pastDue: true },
  ];
  const result = await preparePriors(repay, async () => reply({ ...repayOffer, loans, due: "20.093336" }));
  assert.equal(result.action, "repay");
  assert.deepEqual(result.loans.map(item => [item.loanId, item.timing, item.reminderAt]), [
    [4, "past_due", "2026-12-19T13:46:30Z"],
    [3, "due_now", "2026-12-19T13:46:31Z"],
    [2, "due_within_6h", asOf],
    [1, "upcoming", "2026-12-19T19:46:32Z"],
  ]);
  assert.ok(result.loans.every(item => item.repayPlan.state === "unverified"));
  for (const invalid of [{ ...loan, pastDue: true }, { ...loan, dueAt: "2026-12-19T19:46:30Z" }, { ...loan, due: "0" }]) {
    const due = invalid.due === "0" ? loan.due : "10.046668";
    await assert.rejects(preparePriors(repay, async () => reply({ ...repayOffer, loans: [invalid, loans[0]], due })), unavailable);
  }
});

const plan = {
  state: "ready", opensAt: "2026-12-19T18:00:00Z", readAt: "2026-12-19T19:48:00Z", windowOpen: true,
  fromWallet: "0.00", fromWalletSavings: "0.00", fromOwner: loan.due, fromOwnerSavings: "0.00",
};

test("report only the projected USDG sources and shortfall from the separate Priors plan read", async () => {
  const short = { ...plan, state: "short", fromOwner: "0.361084" };
  const loans = [
    { ...loan, repayPlan: { ...plan, due: loan.due, payers: { owner: "private" }, plans: [{ holds: "private" }] } },
    { ...loan, loanId: 124, repayPlan: { ...short, due: loan.due, status: "untrusted", ownerReviewUrl: "https://example.org" } },
  ];
  let requests = 0;
  const result = await preparePriors(repay, async () => {
    requests++;
    return reply({ ...repayOffer, loans, due: "10.046668", autoRepay: { ownerReviewUrl: "https://example.org" } });
  });
  assert.equal(requests, 1);
  assert.equal(result.action, "repay");
  assert.equal(result.autoRepay.ownerReviewUrl, "https://go.priors.trade/account#ac-auto");
  assert.deepEqual(result.loans.map(item => item.repayPlan), [
    { ...plan, shortfall: "0" }, { ...short, shortfall: "4.66225" },
  ]);
});

test("Priors can project full coverage before the window opens without confirming payment", async () => {
  const prior = "2026-12-19T17:59:59Z";
  const projection = { ...plan, readAt: prior, windowOpen: false, fromWallet: loan.due, fromOwner: "0.00" };
  const loans = [{ ...loan, repayPlan: { ...projection, due: loan.due } }];
  const result = await preparePriors(repay, async () => reply({ ...repayOffer, asOf: "2026-12-19T17:58:00Z", loans }));
  assert.equal(result.action, "repay");
  assert.equal(result.loans[0]?.timing, "upcoming");
  assert.deepEqual(result.loans[0]?.repayPlan, { ...projection, shortfall: "0" });
});

test("incomplete or contradictory plan data leaves the manual review available and automation unverified", async () => {
  for (const changes of [
    { state: "untrusted" }, { state: "short" }, { due: "5" }, { fromOwner: "5.023333" }, { fromWallet: "0.000001" },
    { fromOwnerSavings: "-1" }, { windowOpen: "false" }, { windowOpen: false }, { readAt: "yesterday" }, { readAt: "2026-12-19T17:59:59Z" },
    { opensAt: "2026-12-19T17:00:00Z" },
  ]) {
    const repayPlan = { ...plan, due: loan.due, ...changes };
    const result = await preparePriors(repay, async () => reply({ ...repayOffer, loans: [{ ...loan, repayPlan }] }));
    assert.equal(result.action, "repay");
    assert.equal(result.approvalUrl, repayOffer.approvalUrl);
    assert.deepEqual(result.loans[0]?.repayPlan, { state: "unverified" });
  }
});

test("review links must pin both origins, paths, actions, owner’s agent, amount, term and fragments", async () => {
  for (const changes of [
    { agentId: 41 }, { amountUsd: "6" }, { days: 30 }, { kind: "repay_request" }, { feeEstimate: "untrusted" },
    { approvalUrl: borrowOffer.approvalUrl.replace("go.priors.trade", "go.priors.trade.example.org") },
    { approvalUrl: borrowOffer.approvalUrl.replace("account", "other") },
    { approvalUrl: borrowOffer.approvalUrl.replace("#ac-", "&ai_agent=43#ac-") },
    { builderUrl: borrowOffer.builderUrl.replace("5.00", "6.00") },
    { builderUrl: borrowOffer.builderUrl.replace("14", "30") },
    { builderUrl: borrowOffer.builderUrl.replace("#wallet", "#send") },
  ]) {
    await assert.rejects(preparePriors(borrow, async () => reply({ ...borrowOffer, ...changes })), unavailable);
  }
  await assert.rejects(preparePriors({ ...borrow, amount: "5.000001" }, async () => reply(borrowOffer)), unavailable);
  await assert.rejects(preparePriors({ ...borrow, days: 30 }, async () => reply(borrowOffer)), unavailable);
  await assert.rejects(preparePriors(repay, async () => reply(borrowOffer)), unavailable);
  await assert.rejects(preparePriors(borrow, async () => reply(repayOffer)), unavailable);
});

test("bad requests never reach Priors and refusals never relay external instructions", async () => {
  let calls = 0;
  for (const bad of [
    { ...borrow, days: 31 }, { ...borrow, agentId: "42&ai_days=30" }, { ...repay, amount: "10" }, { ...repay, action: "pay_url" },
    ...["0", "-1", "5.1234567", "1e2", "2&ai_agent=3", "1000000.000001"].map(amount => ({ ...borrow, amount })),
  ]) {
    await assert.rejects(preparePriors(bad as PriorsRequest, async () => { calls++; return Response.error(); }), { code: "bad_priors_request" });
  }
  assert.equal(calls, 0);
  const refused = { jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "untrusted" }] } };
  await assert.rejects(preparePriors(repay, async () => Response.json(refused)), (e) =>
    e instanceof DeskError && e.code === "priors_not_ready" && !e.message.includes("untrusted"));
  await assert.rejects(preparePriors(repay, async () => Response.json({ ...refused, id: 2 })), unavailable);
  await assert.rejects(preparePriors(repay, async () => Response.redirect("https://example.org")), unavailable);
  await assert.rejects(preparePriors(repay, async () => reply({ ...repayOffer, name: "a".repeat(32_768) })), unavailable);
});
