import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { forkStale } from "../ops/anvil.ts";
import { retryReason } from "../ops/fork-retry.ts";
import { GROUPS, plan, runGroups, verdictOf, type GroupRun, type Outcome } from "../ops/rehearse-groups.ts";

const listed = () => {
  const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "..", "ops", "rehearse-fork.ts"), "--list"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout.trim().split("\n");
};

const STALE = "The fork has gone stale: its RPC no longer serves the state of the block it was forked from, so the fork cannot read anything it has not read already, and new jobs fail to open. Start it again to fork from the latest block, or set FORK_RPC_URL to an archive endpoint.";
const pass = (name: string): Outcome => ({ name, ok: true, seconds: 1, line: "passed", fork: false });
const fail = (name: string, fork: boolean): Outcome => ({ name, ok: false, seconds: 1, line: fork ? STALE : "AssertionError [ERR_ASSERTION]: the client funded the price alone", fork });
const ran = (results: Outcome[] | null, output = ""): GroupRun => ({ code: results?.every((r) => r.ok) ? 0 : 1, output, results });

test("every scenario the rehearsal lists is in exactly one group, in the listed order", () => {
  const names = listed();
  assert.deepEqual(plan(names).flat(), names);
  assert.throws(() => plan([...names, "new-scenario"]), /puts these scenarios in no group: new-scenario\. Add each to a group\./, "a scenario added later fails the plan until it is grouped");
  assert.throws(() => plan(names.filter((n) => n !== "job-accepted")), /groups scenarios the rehearsal does not list: job-accepted/);
  assert.throws(() => plan(names, [[...GROUPS[1]!], [...GROUPS[0]!], ...GROUPS.slice(2).map((g) => [...g])]), /out of the order the rehearsal lists them/);
  assert.equal(GROUPS.at(-1)!.at(-1), "rotation-while-hired", "the rotation on the working desk comes last");
});

test("a group's run is passed, fork trouble alone, or a failure", () => {
  assert.deepEqual(verdictOf(ran([pass("a"), pass("b")])), { kind: "passed" });
  assert.deepEqual(verdictOf(ran([pass("a"), fail("b", true), fail("c", true)])), { kind: "fork", why: STALE });
  assert.deepEqual(verdictOf(ran([fail("a", true), fail("b", false)])), { kind: "failed" }, "fork trouble beside any other failure is a failure");
  assert.deepEqual(verdictOf(ran([fail("a", false)])), { kind: "failed" });
  assert.deepEqual(verdictOf(ran(null, "Every Robinhood Chain RPC endpoint tried turned this machine away for 8 min (…), so the fork did not start and nothing else ran.")), { kind: "fork", why: "Every Robinhood Chain RPC endpoint tried turned this machine away for 8 min (…), so the fork did not start and nothing else ran." }, "a fork that never started");
  assert.deepEqual(verdictOf(ran(null, "TypeError: Cannot read properties of undefined (reading 'id')")), { kind: "failed" }, "a script that stopped for another reason");
});

test("a group that fails on fork trouble runs once more on a fresh fork; any other failure stops the run with no retry", async () => {
  const groups = [["a", "b"], ["c"], ["d"]];
  const said: string[] = [];
  // Fork trouble once: the group runs again, passes, and the run goes on; the report says why it ran twice.
  let calls: string[] = [];
  let first = true;
  const flaky = await runGroups(groups, async (names) => {
    calls.push(names.join(","));
    if (names[0] === "c" && first) return ((first = false), ran([fail("c", true)]));
    return ran(names.map(pass));
  }, (line) => said.push(line));
  assert.equal(flaky.ok, true);
  assert.deepEqual(calls, ["a,b", "c", "c", "d"]);
  assert.deepEqual(flaky.groups.map((g) => [g.runs, g.retried]), [[1, null], [2, STALE], [1, null]]);
  assert.deepEqual(flaky.results.map((r) => r.name), ["a", "b", "c", "d"], "the results of the run that counted");
  assert.ok(said.some((l) => l.includes("Group 2 failed on fork trouble, so it runs once more on a fresh fork")));

  // Fork trouble twice: the run stops there.
  calls = [];
  const stale = await runGroups(groups, async (names) => (calls.push(names.join(",")), ran(names[0] === "c" ? [fail("c", true)] : names.map(pass))), () => {});
  assert.deepEqual([stale.ok, stale.stopped, calls], [false, 2, ["a,b", "c", "c"]]);

  // An assertion failure: never run again, and the groups after it do not run.
  calls = [];
  const broken = await runGroups(groups, async (names) => (calls.push(names.join(",")), ran(names[0] === "a" ? [pass("a"), fail("b", false)] : names.map(pass))), () => {});
  assert.deepEqual([broken.ok, broken.stopped, calls], [false, 1, ["a,b"]]);
  assert.deepEqual(broken.groups[0]!.retried, null);
});

test("the CI steps that start a fork run once more on fork trouble only", () => {
  assert.equal(retryReason(0, STALE), null, "a passing run is not run again");
  assert.equal(retryReason(1, `Error: ${STALE}`), STALE);
  assert.match(retryReason(1, "TimeoutError: The request took too long to respond.\n\nURL: http://127.0.0.1:8611\nRequest body: {}")!, /^A request to the fork did not answer in time/);
  // As a desk read met it on #219: anvil gave the failed fetch as the revert reason.
  assert.match(retryReason(1, 'Error: USDG on Robinhood Chain: its domain could not be read (The contract function "DOMAIN_SEPARATOR" reverted with the following reason:\nfailed to get account for 0x68184C449E1a8f3).')!, /^The fork could not fetch state it had not read yet/);
  // As job-accepted met it on #219: Shipped's SDK, pointed at the fork alone, found no endpoint answering.
  assert.match(retryReason(1, "FAIL job-accepted (54 s): CallsError: Robinhood Chain did not answer on any RPC endpoint. Try again, or set CALLS_RPC_URL.\n    at describe (file:///node_modules/@shippedcalls/sdk/dist/errors.js:90:12)")!, /^The fork did not answer a read by Shipped's SDK/);
  assert.equal(retryReason(1, "AssertionError [ERR_ASSERTION]: the rotation moved every unit"), null, "an assertion failure is never run again");
});

test("a scenario that fails on a fork gone stale by then counts as fork trouble, whatever it met", async (t) => {
  let answer = '{"jsonrpc":"2.0","id":1,"result":"0x0"}';
  const fork = createServer((_req, res) => void res.writeHead(200, { "content-type": "application/json" }).end(answer));
  await new Promise<void>((resolve) => fork.listen(0, "127.0.0.1", resolve));
  t.after(() => fork.close());
  const port = (fork.address() as AddressInfo).port;
  assert.equal(await forkStale(port), null, "a fork that still reads new state");
  answer = '{"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"failed to get account; missing trie node 5b2c… (path ) state 0x… is not available"}}';
  assert.equal(await forkStale(port), answer);
  assert.equal(retryReason(1, answer), STALE);
});
