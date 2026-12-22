import { after, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createCipheriv, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { concat, getAddress, keccak256, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { CallsError } from "@shippedcalls/sdk";
import { EXIT, main, printRunBill } from "../src/bin/cli.ts";
import { submitHash } from "../src/catalog.ts";
import type { ClientOptions } from "../src/client.ts";
import { openKeystore } from "../src/client/node.ts";
import type { Io } from "../src/client/terminal.ts";
import { catalogMessage } from "../src/signing.ts";
import { toBundle, type Entry } from "../src/skills/check.ts";
import { until } from "./desk-world.ts";
import { fakeDesk, registryNode } from "./fake-desk.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";
import { checkedPart, MARKUP, record } from "./runreport.fixture.ts";

let h: HireWorld;
let seatId: string;
const home = mkdtempSync(join(tmpdir(), "sa-iface-cli-"));

before(async () => {
  h = await hireWorld();
  seatId = await h.addAgent("seat");
});
after(() => {
  h.stop();
  rmSync(home, { recursive: true, force: true });
});

const fund: string[] = [];
const owed = new Map<string, bigint>();
const jobs: ClientOptions["jobs"] = (signer) =>
  ({
    get: async (id: string) => ({ id, funded: fund.includes(`fund ${id}`), escrow: fund.includes(`fund ${id}`) ? "11000000" : "0", state: fund.some((c) => c.startsWith(`accept ${id}`)) ? "paid" : "in_review" }),
    check: async () => ({ ok: true, problems: [] }),
    fund: async (id: string, agreement: { amount: bigint }) => {
      fund.push(`fund ${id}`);
      h.fundJob();
      return { id, tx: { hash: `0x${"ab".repeat(32)}` }, amount: agreement.amount.toString() };
    },
    accept: async (id: string) => {
      fund.push(`accept ${id}`);
      return { id, tx: { hash: `0x${"cd".repeat(32)}` } };
    },
    reject: async (id: string) => ({ id, tx: { hash: `0x${"ef".repeat(32)}` } }),
    owed: async () => String(owed.get(signer.address) ?? 0n),
    collect: async () => {
      owed.delete(signer.address);
      return { tx: { hash: `0x${"0c".repeat(32)}` } };
    },
  }) as never;

/** A terminal played by the test: answers come from a queue, output is collected. */
function terminal(key: Hex | null, { answers = [] as string[], interactive = false, env = {} as Record<string, string>, stdin = "", fetch = h.fetcher(), sdk = jobs } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const io: Io = {
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    ask: async (q) => {
      asked.push(q);
      return answers.shift() ?? "";
    },
    secret: async (q) => {
      asked.push(q);
      return answers.shift() ?? "";
    },
    interactive,
    env: { SHIPPED_AGENTS_URL: "http://desk.test", SHIPPED_AGENTS_RPC: h.w.url, SHIPPED_AGENTS_CHAIN_ID: "31337", SHIPPED_AGENTS_HOME: home, ...(key ? { SHIPPED_AGENTS_KEY: key } : {}), ...env },
    fetch,
    stdin: async () => stdin,
  };
  const text = () => [...out, ...err].join("\n");
  return { io, out, err, asked, text, run: (argv: string[]) => main(argv, io, { jobs: sdk, maxWait: 1 }) };
}

const taskIn = (text: string) => /Task\s+([0-9a-f-]{36})/.exec(text)![1]!;

test("agents --available finds a free specialist with a single unsigned roster request", async () => {
  const desk = fakeDesk();
  const agents = [
    { agentId: "1", takes: ["run"], free: true, specialistFree: false },
    { agentId: "2", takes: ["run"], free: true, specialistFree: true },
    { agentId: "3", takes: ["seat"], free: true },
    { agentId: "4", takes: ["run"], free: false },
  ];
  desk.tamper.intercept = req => new URL(req.url).pathname === "/v1/agents" ? Response.json({ agents }) : undefined;
  const cli = terminal(null, { fetch: desk.fetch });
  assert.equal(await cli.run(["agents", "--available", "specialist", "--json"]), EXIT.ok, cli.text());
  assert.deepEqual(JSON.parse(cli.text()), [agents[1]]);
  assert.equal(await cli.run(["agents", "2", "--available", "job"]), EXIT.usage);
  assert.equal(await cli.run(["agents", "--available", "unknown"]), EXIT.usage);
  assert.equal(desk.requests.length, 1);
  assert.deepEqual(cli.asked, []);
});

test("a desk address that is wrong says what is wrong with it, where it came from and how to name another", async () => {
  let calls = 0;
  const failing = (code: string) => (async () => {
    calls++;
    throw new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
  }) as typeof fetch;
  const bare = terminal(null, { fetch: failing("ENOTFOUND") });
  bare.io.env = { ...bare.io.env, SHIPPED_AGENTS_URL: undefined };
  assert.equal(await bare.run(["agents"]), EXIT.refused, bare.text());
  assert.equal(bare.text(), "The desk at https://desk.shippedagents.com (the default) could not be reached: no host is named desk.shippedagents.com. Name the desk with --desk <url> or SHIPPED_AGENTS_URL.");
  assert.equal(calls, 1, "a name that does not resolve is not tried again");
  const closed = terminal(null, { fetch: failing("ECONNREFUSED") });
  assert.equal(await closed.run(["agents", "--desk", "http://127.0.0.1:9"]), EXIT.refused);
  assert.equal(closed.text(), "The desk at http://127.0.0.1:9 (from --desk) could not be reached: nothing answers at 127.0.0.1:9. Name the desk with --desk <url> or SHIPPED_AGENTS_URL.");
  calls = 0;
  const word = terminal(null, { fetch: failing("ENOTFOUND") });
  assert.equal(await word.run(["agents", "--desk", "foo"]), EXIT.usage);
  assert.match(word.text(), /^--desk is the desk's address, such as https:\/\/desk\.shippedagents\.com\./);
  assert.equal(calls, 0, "nothing is asked of an address that is not one");
  const rpc = terminal(null, { fetch: (async () => new Response("not found", { status: 404 })) as typeof fetch });
  assert.equal(await rpc.run(["agents", "--desk", "http://127.0.0.1:8641"]), EXIT.refused);
  assert.equal(rpc.text(), "http://127.0.0.1:8641 answered 404 without a desk's explanation. Check that it is the address of a Shipped Agents desk.");
});

test("an address or an amount that is wrong is a flag to fix: exit 2, before anything is asked of the desk", async () => {
  const reviewer = privateKeyToAccount(generatePrivateKey()).address;
  const flipped = `0x${[...reviewer.slice(2)].map((c, i) => (i === reviewer.slice(2).search(/[a-fA-F]/) ? (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()) : c)).join("")}`;
  const job = (flags: string[]) => ["hire", "job", "--title", "Market scan", "--brief", "Find the five largest x402 sellers on Base and list them with sources.", "--amount", "10", "--deadline", "7d", "--reviewer", reviewer, "--yes", ...flags];
  const cases: [string[], RegExp][] = [
    [["--minutes", "10"], /^--minutes takes a whole number/],
    [["--reviewer", "0x1234"], /^--reviewer must be an address: 0x and 40 hex characters\./],
    [["--reviewer", flipped], new RegExp(`^--reviewer ${flipped} fails its checksum, so a character may be mistyped\\. Check it against where you copied it; if every character is right, pass ${reviewer}\\.`)],
    [["--payee", "0xnot"], /^--payee must be an address/],
    [["--amount", "0.0000001"], /^--amount: Give the price in USDG with at most six decimals, such as "10" or "12\.5"\./],
    [["--subagents"], /^--subagents goes with --parts or --parts-file: each subagent works one part\./],
    [["--deadline", "2026-01-01"], /^--deadline 2026-01-01 is 2026-01-01 23:59:59Z, which has passed\. A job is due between one hour and fourteen days from now\./],
  ];
  for (const [flags, said] of cases) {
    let asked = 0;
    const t = terminal(generatePrivateKey(), { fetch: (async (...args: Parameters<typeof fetch>) => (asked++, h.fetcher()(...args))) as typeof fetch });
    assert.equal(await t.run(job(flags)), EXIT.usage, `${flags.join(" ")}: ${t.text()}`);
    assert.match(t.text(), said, flags.join(" "));
    assert.equal(asked, 0, `${flags.join(" ")}: the desk is asked nothing`);
  }
  assert.equal(await terminal(null).run(["agents", "--registry", flipped]), EXIT.usage, "every flag that takes an address checks it");
});

test("the CLI rejects invalid run limits before contacting the desk", async () => {
  for (const value of ["0", "1.5", "1441", "2e1"]) {
    const t = terminal(null);
    assert.equal(await t.run(["hire", "run", "--minutes", value]), EXIT.usage, t.text());
    assert.match(t.text(), /^--minutes takes a whole number/);
  }
});

test("task flags reject a docs URL, a missing time limit or an unauthorized API budget before contacting the desk", async () => {
  const desk = fakeDesk();
  const task = ["run", "--mode", "task", "--minutes", "10"];
  for (const flags of [
    ["run", "--mode", "task"], ["seat", "--mode", "task"], ["job", "--api-budget", "0.1"],
    ["run", "--docs", "https://example.org", "--skill", "prices"], ["run", "--api-budget", "0"],
    [...task, "--docs", "https://example.org"], [...task, "--api-budget", "0.01"],
    [...task, "--skill", "prices", "--api-budget", "0.0000001"],
  ]) {
    const t = terminal(null, { fetch: desk.fetch });
    assert.equal(await t.run(["hire", ...flags]), EXIT.usage, t.text());
    assert.match(t.text(), /--(mode|docs|skill|api-budget)/);
  }
  assert.equal(desk.requests.length, 0);
});

test("hire run --mode task sends the same skill and API cap for review and quote, and resumes only those limits", async () => {
  const desk = fakeDesk({ env: { SA_PRICE_RUN_MINUTE: "0.10" } });
  const env = { SHIPPED_AGENTS_HOME: join(home, "task-run"), SHIPPED_AGENTS_URL: "https://desk.test", SHIPPED_AGENTS_CHAIN_ID: "4663" };
  const t = terminal(generatePrivateKey(), { fetch: desk.fetch, env });
  const brief = "Summarize last week's exchange prices with sources.";
  const flags = ["hire", "run", "--mode", "task", "--minutes", "10", "--skill", "prices", "--api-budget", "0.05", "--brief", brief, "--yes", "--max", "1"];
  assert.equal(await t.run(flags), EXIT.ok, t.text());
  assert.equal(desk.payments.length, 1);
  assert.match(t.text(), /API spending is limited to 0.05 USDG/);
  const review = desk.requests.filter(r => ["/v1/briefs/check", "/v1/quotes"].includes(new URL(r.url).pathname));
  assert.equal(review.length, 2);
  for (const r of review) {
    const body = await r.clone().json() as Record<string, unknown>;
    assert.equal(body.mode, "task");
    assert.equal(body.minutes, 10);
    assert.deepEqual(body.skills, ["prices"]);
    assert.equal(body.apiBudget, "0.05");
    assert.equal(body.docsUrl, undefined);
  }
  const before = desk.requests.length;
  for (const change of [["--minutes", "9"], ["--api-budget", "0"], ["--skill", "other"], ["--docs", "https://example.org"]]) {
    assert.equal(await t.run(["hire", "run", "--resume", desk.payments[0]!.quoteId, "--yes", "--max", "1", ...change]), EXIT.usage);
  }
  assert.equal(desk.requests.length, before);
});

test("a task can preapprove one specialist with a fixed fee and a separate brief", async (c) => {
  const desk = fakeDesk({ env: { SA_PRICE_RUN_MINUTE: "0.1", SA_RUN_PAYOUT: "agent", SA_SPECIALIST_FEE_MAX: "5" } });
  const node = await registryNode();
  c.after(() => node.close());
  const env = { SHIPPED_AGENTS_HOME: join(home, "specialist"), SHIPPED_AGENTS_URL: "https://desk.test", SHIPPED_AGENTS_CHAIN_ID: "4663", SHIPPED_AGENTS_RPC: node.url };
  const key = generatePrivateKey();
  const brief = "Compare the closing prices for the last two Fridays.";
  const specialist = ["--specialist", "13", "--specialist-fee", "0.2", "--specialist-brief", brief];
  const task = ["hire", "run", "--mode", "task", "--minutes", "10", "--brief", "Summarize last week's exchange prices with sources."];
  for (const flags of [
    ["hire", "seat", ...specialist], ["hire", "run", ...specialist], [...task, "--specialist", "13"],
    [...task, ...specialist, "--agent", "013"], [...task, ...specialist, "--workroom"],
    [...task, ...specialist, "--specialist-fee", "0"], [...task, ...specialist, "--specialist-brief", "short"],
  ]) {
    const t = terminal(null, { fetch: desk.fetch, env });
    assert.equal(await t.run(flags), EXIT.usage, t.text());
    assert.match(t.text(), /--specialist/);
  }
  assert.equal(desk.requests.length, 0);
  const t = terminal(key, { fetch: desk.fetch, env });
  assert.equal(await t.run([...task, ...specialist, "--yes", "--max", "1.2"]), EXIT.ok, t.text());
  assert.equal(desk.payments.length, 1);
  assert.match(t.text(), /1.2 USDG up front/);
  assert.ok(t.text().includes(brief));
  const review = desk.requests.filter(r => ["/v1/briefs/check", "/v1/quotes"].includes(new URL(r.url).pathname));
  assert.equal(review.length, 2);
  for (const r of review) {
    const body = await r.clone().json() as Record<string, unknown>;
    assert.deepEqual(body.specialist, { agent: "13", brief, fee: "0.2" });
  }
  const before = desk.requests.length;
  for (const change of [["--agent", "12"], ["--specialist", "14"], ["--specialist-brief", brief + " Add more."], ["--specialist-fee", "0.1"]]) {
    assert.equal(await t.run(["hire", "run", "--resume", desk.payments[0]!.quoteId, "--yes", "--max", "1.2", ...change]), EXIT.usage);
  }
  assert.equal(desk.requests.length, before);
});

test("the specialist bill gives one total and the payment reports only confirmed releases and refunds", async () => {
  const t = terminal(null);
  const base = { seconds: 61, minutes: 2, perMinute: "100000", apiSpend: "50000" };
  printRunBill(t.io, { ...base, specialistFee: "200000", charge: "450000", refund: "800000" });
  assert.match(t.text(), /API calls +0.05 USDG/);
  assert.match(t.text(), /Specialist fee +0.2 USDG/);
  assert.match(t.text(), /Total charge +0.45 USDG/);
  assert.match(t.text(), /Refund on bill +0.8 USDG/);
  const unused = terminal(null);
  printRunBill(unused.io, { ...base, specialistFee: "0", charge: "250000", refund: "1000000" });
  assert.match(unused.text(), /Specialist fee +0 USDG/);
  assert.match(unused.text(), /Total charge +0.25 USDG/);
  assert.match(unused.text(), /Refund on bill +1 USDG/);

  const id = randomUUID();
  const specialist = { agentId: "13", wallet: "0x00000000000000000000000000000000000000a2", fee: "200000" };
  for (const [paid, released, refunded, expected] of [
    ["0", "250000", "0", /Released +0.25 USDG total, including 0 USDG to the specialist\nReturned +0 USDG/],
    ["200000", "450000", "800000", /Released +0.45 USDG total, including 0.2 USDG to the specialist \(0x1234\)\nReturned +0.8 USDG/],
  ] as const) {
    const payment = { amount: "1250000", state: refunded === "0" ? "releasing" : "split", released, refunded, specialist: { ...specialist, paid, tx: paid === "0" ? null : "0x1234" } };
    const screen = terminal(null, { fetch: async () => Response.json({ id, product: "run", agentId: "12", state: "delivered", payment, updatedAt: 123 }) });
    assert.equal(await screen.run(["status", id]), EXIT.ok, screen.text());
    assert.match(screen.text(), expected);
  }
});

test("a wallet short of USDG at accept is told the command that takes the hire up again", async () => {
  // Its saved hire stays out of the folder the other tests count.
  const t = terminal(generatePrivateKey(), { env: { SHIPPED_AGENTS_HOME: join(home, "short") } });
  const code = await t.run(["hire", "job", "--title", "Market scan", "--brief", "Find the five largest x402 sellers on Base and list them with sources.", "--amount", "10", "--deadline", "7d", "--reviewer", privateKeyToAccount(generatePrivateKey()).address, "--yes"]);
  assert.equal(code, EXIT.refused, t.text());
  const quote = /Quote ([0-9a-f-]{36})/.exec(t.text())![1]!;
  assert.match(t.text(), new RegExp(`^This wallet holds 0 USDG\\. Funding this job takes 10 USDG\\. .* To accept again: npm run cli -- hire job --resume ${quote} --yes$`, "m"));
});

test("hire job with flags; the reviewer reads step one while the report is sealed, accepts, and reads the released report", async () => {
  const clientKey = generatePrivateKey();
  const reviewerKey = generatePrivateKey();
  const reviewer = privateKeyToAccount(reviewerKey).address;
  await h.mint(privateKeyToAccount(clientKey).address, 10_000_000n);
  const t = terminal(clientKey);
  const code = await t.run(["hire", "job", "--title", "Market scan", "--brief", "Find the five largest x402 sellers on Base and list them with sources.", "--amount", "10", "--deadline", "7d", "--reviewer", reviewer, "--yes"]);
  assert.equal(code, EXIT.ok, t.text());
  assert.match(t.text(), /Sign the engagement for the job "Market scan" with agent \d+/);
  assert.match(t.text(), /Total: 10 USDG\./);
  assert.match(t.text(), /Funded job \d+: 0x(ab){32}/);
  assert.match(t.text(), /State +Your payment is in\. The agent posts its bond once it sees it, usually within a minute, and then starts\./);
  assert.match(t.text(), /^Follow it: npm run cli -- status [0-9a-f-]{36} --wait$/m);
  assert.doesNotMatch(t.text(), /Fund it|--resume|waits for the client's payment/, "a funded job is not offered for funding again");
  assert.match(t.text(), /open until \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}Z\./);
  assert.match(t.text(), /^Fund by +\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}Z|^Updated +\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}Z$/m);
  assert.doesNotMatch(t.text(), /\d{4}-\d{2}-\d{2}T\d{2}:/, "every time in one run is written one way");
  assert.doesNotMatch(t.text(), new RegExp(clientKey.slice(2)), "the key is never printed");
  const taskId = taskIn(t.text());
  assert.equal(readdirSync(join(home, "hires")).length, 1, "progress is saved for --resume");
  const again = terminal(clientKey);
  assert.equal(await again.run(["hire", "job", "--resume", readdirSync(join(home, "hires"))[0]!.replace(/\.json$/, ""), "--yes"]), EXIT.ok, again.text());
  assert.match(again.text(), /^Job \d+ is already funded\.$/m, "a resumed hire says the job is funded");
  assert.doesNotMatch(again.text(), /Funded job/, "and does not read as a second funding");

  // The desk notes the payment once it sees it land; the task stays awaiting_funds until the agent's bond.
  if (h.store.tasks.get(taskId)!.funded_at === null) h.store.tasks.update(taskId, { funded_at: Math.floor(Date.now() / 1000) });
  const following = terminal(null);
  assert.equal(await following.run(["status", taskId, "--wait", "--timeout", "1"]), EXIT.waiting, following.text());
  assert.match(following.text(), /^The job holds the client's payment\. The agent starts next\.$/m);
  assert.doesNotMatch(following.text(), /waits for the client's payment/, "a funded job's wait does not ask for the payment again");

  await h.deliver(taskId, { payments: [await h.pay(privateKeyToAccount(generatePrivateKey()).address, 250_000n)], body: "# Result\n\nThe work, in full.\n\n## Sources\n\n- [One](https://one.example)\n- [Two](https://two.example)", stuck: ["The second vendor's prices need an account."] });
  await h.postDelivered(taskId);

  // While the report is sealed, the state says so, and the next step is step one.
  const sealedStatus = terminal(null);
  assert.equal(await sealedStatus.run(["status", taskId]), EXIT.ok);
  assert.match(sealedStatus.text(), /^State +Step one is delivered and waits for the reviewer's ruling\. The report is sealed until the reviewer accepts the work on chain\.$/m);
  assert.match(sealedStatus.text(), /^Report +Sealed$/m);
  assert.match(sealedStatus.text(), /^Read and check step one, what the reviewer rules on: npm run cli -- report [0-9a-f-]{36}\nThe reviewer then runs accept or reject; an acceptance releases the report\.$/m);

  // While the report is sealed, the reviewer reads step one in its place, and nothing of the report.
  const read = terminal(reviewerKey);
  assert.equal(await read.run(["report", taskId, "--allow-unattested"]), EXIT.waiting, read.text());
  assert.match(read.text(), /^Step one of task [0-9a-f-]{36}, what the reviewer rules on$/m);
  assert.match(read.text(), /^  ok    evidence /m);
  assert.match(read.text(), /^  ok    payments /m);
  assert.match(read.text(), /^  \w+ +0\.25 USDG to 0x[0-9a-fA-F]{40}  /m, "a purchase reads in its token, with the symbol");
  assert.doesNotMatch(read.text(), /\d units\b/, "never in base units");
  assert.match(read.text(), /^SEALED: The report is sealed until the reviewer accepts the work on chain/m);
  assert.match(read.text(), /^Outline of the report, as the agent headed it:\n  Result  7 words, 2 links$/m, "the outline, before the ruling");
  assert.match(read.text(), /^Where the agent got stuck, in its words:\n  - The second vendor's prices need an account\.$/m);
  assert.doesNotMatch(read.text(), /The work, in full|Sources|one\.example/, "and nothing else of the report, a deeper heading included");
  const anyone = terminal(null);
  assert.equal(await anyone.run(["report", taskId]), EXIT.waiting, anyone.text());
  assert.match(anyone.text(), /^Step one is read with the client's or the reviewer's key/m);

  // Accepting checks step one: on a development desk its attestation fails unless allowed.
  const refused = terminal(reviewerKey);
  assert.equal(await refused.run(["accept", taskId, "--reason", "Five sellers with sources.", "--yes"]), EXIT.check, refused.text());
  assert.equal(refused.text(), `Step one failed verification (enclave): the desk runs in development mode, so nothing proves where the report was made. Nothing was sent. Read it with npm run cli -- report ${taskId} --allow-unattested; to accept it anyway, run accept again with --allow-unattested.`, "on a development desk the hint is the flag for its runtime");
  const posted = h.store.tasks.get(taskId)!.delivery!;
  h.store.tasks.update(taskId, { delivery: posted.replace('"stuck":1', '"stuck":4') });
  const tampered = terminal(reviewerKey);
  assert.equal(await tampered.run(["accept", taskId, "--reason", "Five sellers with sources.", "--yes", "--allow-unattested"]), EXIT.check, tampered.text());
  assert.equal(tampered.text(), `Step one failed verification (evidence). Nothing was sent. Read it with npm run cli -- report ${taskId}; to accept it anyway, run accept again with --force.`);
  h.store.tasks.update(taskId, { delivery: posted });
  assert.ok(!fund.some((c) => c.startsWith(`accept`)), "nothing was sent");

  const forced = terminal(reviewerKey);
  assert.equal(await forced.run(["reject", taskId, "--reason", "Missing sources.", "--force"]), EXIT.usage, "reject takes no --force: no check stops it");
  assert.match(forced.text(), /There is no option --force/);
  const rejected = terminal(reviewerKey);
  assert.equal(await rejected.run(["reject", taskId, "--reason", "Missing sources.", "--allow-unattested", "--yes"]), EXIT.ok, `the accept line's flag rejects too: ${rejected.text()}`);
  assert.match(rejected.text(), /^Rejected job \d+: 0x(ef){32}$/m, "a step one that fails a check can still be rejected");
  assert.match(rejected.text(), /^The report stays sealed; the client keeps step one\.$/m);

  const accept = terminal(reviewerKey);
  assert.equal(await accept.run(["accept", taskId, "--reason", "Five sellers with sources.", "--yes", "--allow-unattested"]), EXIT.ok, accept.text());
  assert.match(accept.text(), /Accepted job \d+: 0x(cd){32}/);
  assert.match(accept.text(), /^The desk releases the report to you and the client once it sees the acceptance on chain, usually within a minute\. Read it with npm run cli -- report [0-9a-f-]{36}\.$/m);

  // The worker releases the report when it reads the acceptance on chain.
  h.store.tasks.update(taskId, { released_at: Math.floor(Date.now() / 1000) });
  const released = terminal(reviewerKey);
  assert.equal(await released.run(["report", taskId, "--allow-unattested"]), EXIT.ok, released.text());
  assert.match(released.text(), /^  ok    envelope /m);
  assert.match(released.text(), /^  ok    delivery /m, "the released report holds every count step one showed");
  assert.match(released.text(), /NOT FULLY CHECKED: task \S+ report passed .*delivery.*\. enclave failed and was allowed by --allow-unattested\./, "an excused check is named, never counted as passed");
  assert.doesNotMatch(released.text(), /^VERIFIED/m);

  const saved = terminal(reviewerKey);
  const file = join(home, "report.json");
  assert.equal(await saved.run(["report", taskId, "--allow-unattested", "--out", file]), EXIT.ok, saved.text());
  assert.equal(readFileSync(file, "utf8"), h.store.tasks.get(taskId)!.report, "saved byte for byte");
  assert.deepEqual([saved.out, saved.err], [[`Saved the report, byte for byte as served, to ${file}. Verdict: NOT FULLY CHECKED.`], []], "one line instead of the report");

  const strict = terminal(reviewerKey);
  assert.equal(await strict.run(["report", taskId]), EXIT.check, "a development report fails unless allowed");
  assert.match(strict.text(), /NOT VERIFIED: enclave failed/);
  const strictSaved = terminal(reviewerKey);
  assert.equal(await strictSaved.run(["report", taskId, "--out", file]), EXIT.check);
  assert.equal(strictSaved.text(), `Saved the report, byte for byte as served, to ${file}. Verdict: NOT VERIFIED.`);
});

test("hire job asks for what is missing in a terminal, and stops when the answer is no", async () => {
  const reviewer = privateKeyToAccount(generatePrivateKey()).address;
  const answers = ["Gas report", "A one-page report on median gas for the past week, with sources.", "ten", "8", "3h", reviewer];
  const declined = terminal(generatePrivateKey(), { interactive: true, answers: [...answers, "n"] });
  assert.equal(await declined.run(["hire", "job"]), EXIT.declined, declined.text());
  assert.equal(declined.asked.length, 7, "five fields, one retry, one confirmation");
  assert.equal(declined.asked[2], "Price in USDG, from 1 to 10, such as 1: ", "the example starts at the least the desk takes");
  // A desk with a hire minimum asks from that minimum.
  const desk = h.fetcher();
  const withMin = (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await desk(input, init);
    if (new URL(input instanceof Request ? input.url : input.toString()).pathname !== "/v1/config") return res;
    const config = (await res.json()) as Record<string, unknown>;
    return Response.json({ ...config, hire: { min: "5000000", partsPerAgent: 10 } });
  }) as typeof fetch;
  const minimum = terminal(generatePrivateKey(), { interactive: true, answers: [...answers, "n"], fetch: withMin });
  assert.equal(await minimum.run(["hire", "job"]), EXIT.declined, minimum.text());
  assert.equal(minimum.asked[2], "Price in USDG, from 5 to 10, such as 5: ");
  assert.match(declined.text(), /Give the price in USDG with at most six decimals/);
  assert.match(declined.text(), /Nothing was signed or paid/);

  const agreedKey = generatePrivateKey();
  await h.mint(privateKeyToAccount(agreedKey).address, 8_000_000n);
  const agreed = terminal(agreedKey, { interactive: true, answers: [...answers, "y"] });
  assert.equal(await agreed.run(["hire", "job"]), EXIT.ok, agreed.text());

  const scripted = terminal(generatePrivateKey());
  assert.equal(await scripted.run(["hire", "job", "--title", "Gas report"]), EXIT.usage);
  assert.match(scripted.text(), /Pass --brief\./);

  const late = terminal(generatePrivateKey());
  assert.equal(await late.run(["hire", "job", "--title", "Gas report", "--brief", "A one-page report on median gas for the past week, with sources.", "--amount", "8", "--deadline", "next friday", "--reviewer", reviewer]), EXIT.usage, late.text());
  assert.match(late.text(), /^--deadline: "next friday" is not a time\. Write 3d, 48h or 90m from now, a date such as 2026-12-03, or unix seconds\.$/m);
  assert.doesNotMatch(late.text(), /Something went wrong/);
});

test("hire checks the brief before the wallet signs, and a decline signs nothing and says what to change", async () => {
  const decline = "A job or a commissioned run is one piece of work, done once. Nothing was signed. Ask for one result by one deadline, and name the period it covers, such as \"daily closes for October 2026\". Standing work is what a seat is for.";
  const brief = "Check the price of USDG on every exchange daily and log it.";
  const seen: Request[] = [];
  const job = terminal(generatePrivateKey(), { fetch: h.fetcher(undefined, seen) });
  assert.equal(await job.run(["hire", "job", "--title", "USDG prices", "--brief", brief, "--amount", "10", "--deadline", "7d", "--reviewer", privateKeyToAccount(generatePrivateKey()).address, "--yes"]), EXIT.refused, job.text());
  assert.equal(job.text(), decline);
  assert.deepEqual(seen.map((r) => `${r.method} ${new URL(r.url).pathname}`), ["POST /v1/briefs/check"], "no quote, no signature, no acceptance");

  const run = terminal(generatePrivateKey(), { interactive: true, answers: ["y"] });
  assert.equal(await run.run(["hire", "run", "--docs", "https://docs.example.com", "--brief", brief]), EXIT.refused, run.text());
  assert.match(run.text(), new RegExp(`^${decline.replaceAll(".", "\\.")}$`, "m"));
  assert.doesNotMatch(run.text(), /Signed the engagement|Sign the engagement/);
  assert.equal(run.asked.length, 0, "nothing to confirm");
});

test("hire run whose payment the desk could not check, because the chain did not answer, says to try again with the command that resumes it", async () => {
  const key = generatePrivateKey();
  const buyer = privateKeyToAccount(key).address;
  await h.mint(buyer, 10_000_000n);
  const before = await h.balance(buyer);
  const t = terminal(key);
  h.chainDown.payer = true;
  let code: number;
  try {
    code = await t.run(["hire", "run", "--docs", "https://docs.example.com", "--brief", "Sign up from the docs and make one paid call.", "--yes", "--max", "2"]);
  } finally {
    h.chainDown.payer = false;
  }
  assert.equal(code, EXIT.refused, t.text());
  const quoteId = /hire run --resume ([0-9a-f-]{36}) --yes --max 2$/m.exec(t.text())?.[1];
  assert.ok(quoteId, t.text());
  assert.match(t.text(), /^The desk could not reach the chain to check your payment\. Nothing was charged\. Try again in a minute\. To pay again: /m);
  assert.doesNotMatch(t.text(), /signature|refused the payment/i);
  assert.equal(await h.balance(buyer), before, "nothing was paid");

  const again = terminal(key);
  assert.equal(await again.run(["hire", "run", "--resume", quoteId, "--yes", "--max", "2"]), EXIT.ok, again.text());
  assert.equal(before - (await h.balance(buyer)), 2_000_000n);
});

test("hire run pays over x402 with a ceiling, and the public report verifies as JSON", async () => {
  const key = generatePrivateKey();
  await h.mint(privateKeyToAccount(key).address, 10_000_000n);
  const noMax = terminal(key);
  assert.equal(await noMax.run(["hire", "run", "--docs", "https://docs.example.com", "--brief", "Sign up from the docs and make one paid call.", "--yes"]), EXIT.usage);
  assert.match(noMax.text(), /With --yes, pass --max/);

  const unattended = terminal(key);
  assert.equal(await unattended.run(["hire", "run", "--docs", "https://docs.example.com", "--brief", "Sign up from the docs and make one paid call."]), EXIT.usage);
  assert.match(unattended.text(), /There is no terminal to confirm the price in\. Pass --yes and --max/);

  const low = terminal(key);
  assert.equal(await low.run(["hire", "run", "--docs", "https://docs.example.com", "--brief", "Sign up from the docs and make one paid call.", "--yes", "--max", "1"]), EXIT.check);
  assert.match(low.text(), /over your ceiling of 1 USDG/);

  const t = terminal(key);
  assert.equal(await t.run(["hire", "run", "--docs", "https://docs.example.com", "--brief", "Sign up from the docs and make one paid call.", "--visibility", "public", "--yes", "--max", "2"]), EXIT.ok, t.text());
  assert.match(t.text(), /Pay 2 USDG over x402 into the desk's till/);
  const taskId = taskIn(t.text());
  await until(() => h.store.tasks.get(taskId)!.state === "working", "the run to start");

  const waiting = terminal(null);
  assert.equal(await waiting.run(["status", taskId, "--wait", "--timeout", "1"]), EXIT.waiting);
  assert.match(waiting.text(), /still working/);

  // What the agent wrote can carry what it read: terminal controls, direction marks and broken text.
  const hostile = "ok \u001b[2J\u001b]0;owned\u0007 \u202eevil\u202c \u2066iso\u2069 nul\u0000 \ud800 end";
  const { report } = await h.deliver(taskId, { summary: `Done. ${hostile}`, body: `# Result\n\nThe work, in full.\n\n${hostile}` });
  const read = terminal(null);
  assert.equal(await read.run(["report", taskId, "--json", "--allow-unattested"]), EXIT.ok, read.text());
  const parsed = JSON.parse(read.out.join("\n")) as { verdict: { ok: boolean; failures: string[] } };
  assert.equal(parsed.verdict.ok, true);
  const shownReport = terminal(null);
  assert.equal(await shownReport.run(["report", taskId, "--allow-unattested"]), EXIT.ok, shownReport.text());
  const escaped = "ok \\u{001B}[2J\\u{001B}]0;owned\\u{0007} \\u{202E}evil\\u{202C} \\u{2066}iso\\u{2069} nul\\u{0000} \\u{D800} end";
  assert.ok(shownReport.text().includes(`Summary: Done. ${escaped}`), shownReport.text());
  assert.ok(shownReport.text().includes(`The work, in full.\n\n${escaped}`));
  assert.doesNotMatch(shownReport.text(), /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/, "the terminal is sent no control");
  assert.doesNotMatch(shownReport.text(), /desk's own check|left out|Notes from the desk|does not take/, "a report with no run part shows nothing of a desk's check");

  h.store.tasks.update(taskId, { report: report.replace("The work, in full.", "Other work.") });
  const tampered = terminal(null);
  assert.equal(await tampered.run(["report", taskId, "--allow-unattested"]), EXIT.check);
  assert.match(tampered.text(), /FAIL  envelope/);
  assert.match(tampered.text(), /NOT VERIFIED: envelope, deliverable failed/);

  const notice = "The agent is waiting for funds from the desk: a payment of 0.85 USDG could not be made, because its wallet holds 0.15 USDG. Nothing was paid, and nothing was charged to you.";
  h.store.tasks.update(taskId, { notice });
  const status = terminal(null);
  assert.equal(await status.run(["status", taskId]), EXIT.ok);
  assert.match(status.text(), /State +The report is delivered\./);
  assert.ok(status.text().includes(`Notice      ${notice}`), status.text());
  assert.match(status.text(), /Read and verify the report: npm run cli -- report/);
});

test("hire job and hire run send --notify-email with the quote, and a seat takes none", async () => {
  const key = generatePrivateKey();
  const bodies: Record<string, unknown>[] = [];
  const answers: string[] = [];
  // An address of its own: the file's other tests share the default one, and a request past its limit is answered 429,
  // which the CLI waits out and sends again.
  const desk = h.fetcher("198.51.100.26");
  const fetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    const quoting = request.method === "POST" && new URL(request.url).pathname === "/v1/quotes";
    if (quoting) bodies.push((await request.clone().json()) as Record<string, unknown>);
    const answer = await desk(request);
    if (quoting) answers.push(`${answer.status} ${answer.headers.get("retry-after") ?? "-"} ${(await answer.clone().text()).slice(0, 160)}`);
    return answer;
  }) as typeof globalThis.fetch;
  const t = terminal(key, { fetch });
  // This desk sends no updates, so it refuses the quote; what matters is what the CLI asked for.
  assert.equal(await t.run(["hire", "run", "--docs", "https://docs.example.com", "--brief", "Sign up from the docs and make one paid call.", "--yes", "--max", "2", "--notify-email", "ana@example.com"]), EXIT.refused, t.text());
  assert.deepEqual(bodies.map((b) => [b.product, b.notifyEmail]), [["run", "ana@example.com"]], `the desk answered: ${JSON.stringify(answers)}`);
  assert.match(t.text(), /This desk sends no email updates\./);
  const seat = terminal(key, { fetch });
  assert.equal(await seat.run(["hire", "seat", "--brief", "Answer our partner inbox and keep notes on every thread.", "--yes", "--max", "5", "--notify-email", "ana@example.com"]), EXIT.usage);
  assert.match(seat.text(), /--notify-email goes with hire job or hire run/);
  assert.equal(bodies.length, 1, "the seat asked the desk nothing");
});

test("hire takes a model key from an environment variable or a file, never as a flag's value, and model-key replaces and removes it without printing it", async () => {
  const key = generatePrivateKey();
  await h.mint(privateKeyToAccount(key).address, 10_000_000n);
  const modelKey = `sk-ant-api03-${randomBytes(48).toString("base64url")}`;
  const next = `sk-ant-api03-${randomBytes(48).toString("base64url")}`;
  const file = join(home, "anthropic-key");
  writeFileSync(file, `${modelKey}\n`);
  const run = (...flags: string[]) => ["hire", "run", "--docs", "https://docs.example.com", "--brief", "Sign up from the docs and make one paid call.", "--yes", "--max", "2", ...flags];
  const refused: [string[], Record<string, string>, RegExp][] = [
    [run("--model-key-env", "ANTHROPIC_API_KEY"), {}, /The environment variable ANTHROPIC_API_KEY is not set/],
    [run("--model-key-env", "ANTHROPIC_API_KEY", "--model-key-file", file), { ANTHROPIC_API_KEY: modelKey }, /Pass one of --model-key-env and --model-key-file\./],
    [run("--model-key-file", join(home, "no-such-key")), {}, /no such file/],
    [run("--model-key", modelKey), {}, /model-key/],
    [run("--desk-key"), {}, /--desk-key goes with hire seat --renew/],
    [["model-key", "replace", "--task", randomUUID()], {}, /Pass the new key with --key-env <NAME> or --key-file <path>\./],
    [["model-key", "remove", "--seat", "first"], {}, /--seat is a seat's agent id/],
  ];
  for (const [argv, env, said] of refused) {
    let asked = 0;
    const t = terminal(key, { env, fetch: (async (...args: Parameters<typeof fetch>) => (asked++, h.fetcher()(...args))) as typeof fetch });
    assert.equal(await t.run(argv), EXIT.usage, `${argv.join(" ")}: ${t.text()}`);
    assert.match(t.text(), said);
    assert.equal(asked, 0, "the desk is asked nothing");
    assert.equal(t.text().includes(modelKey), false);
  }

  h.config.clientKeys = true;
  try {
    const t = terminal(key, { env: { ANTHROPIC_API_KEY: modelKey } });
    assert.equal(await t.run(run("--model-key-env", "ANTHROPIC_API_KEY")), EXIT.ok, t.text());
    assert.match(t.text(), /Model use is on your own key/);
    const taskId = taskIn(t.text());
    await until(() => h.store.tasks.get(taskId)!.state === "working", "the run to start");
    const replace = terminal(key);
    assert.equal(await replace.run(["model-key", "replace", "--task", taskId, "--key-file", file, "--yes"]), EXIT.ok, replace.text());
    writeFileSync(file, next);
    const again = terminal(key);
    assert.equal(await again.run(["model-key", "replace", "--task", taskId, "--key-file", file, "--yes"]), EXIT.ok, again.text());
    assert.match(again.text(), /The new key is stored and Anthropic accepted it\./);
    const remove = terminal(key);
    assert.equal(await remove.run(["model-key", "remove", "--task", taskId, "--yes"]), EXIT.ok, remove.text());
    assert.match(remove.text(), /The key is deleted\./);
    for (const said of [t, replace, again, remove]) for (const k of [modelKey, next]) assert.equal(said.text().includes(k), false);
    await h.desk.fail(taskId, "Not needed for this test.");
  } finally {
    h.config.clientKeys = false;
    rmSync(file, { force: true });
  }
});

test("report shows a run's findings report with the desk's own check of it under the report, and what it left out in full, as text", async () => {
  const key = generatePrivateKey();
  await h.mint(privateKeyToAccount(key).address, 10_000_000n);
  const hire = terminal(key);
  assert.equal(await hire.run(["hire", "run", "--docs", "https://docs.example.com", "--brief", "Sign up from the docs and make one paid call.", "--visibility", "public", "--yes", "--max", "2"]), EXIT.ok, hire.text());
  const taskId = taskIn(hire.text());
  await until(() => h.store.tasks.get(taskId)!.state === "working", "the run to start");
  const hostile = "\u001b[2J‮evil";
  const edit = { model: "claude-reader", before: { summary: `The block endpoint answered once paid ${hostile}`, findings: ["The Overview gives the base URL."] }, after: { summary: "The block endpoint answered once paid.", findings: ["The Overview gives the base URL."] }, kept: true, why: null, tries: 1 };
  await h.deliver(taskId, { run: { requests: record.slice(1), part: checkedPart({ dropped: [`A note ${hostile}`], edit }) } });

  const read = terminal(null);
  assert.equal(await read.run(["report", taskId, "--allow-unattested"]), EXIT.ok, read.text());
  const text = read.text();
  const desk = text.slice(text.indexOf("The desk's own check"), text.indexOf("\nChecks\n"));
  assert.equal(
    desk,
    [
      "The desk's own check of this report against its record",
      "  Sent back   Once, for the agent to rewrite.",
      "  Code rules  Found parts the record does not back.",
      "  Reading     Read one half of the report's findings with claude-reader, and found parts the record does not back.",
      "  Summary     Written by the desk from the record, in place of the agent's.",
      "",
      "A finding the desk left out, in full:",
      `  1. Every call is free ${MARKUP}`,
      "     The Overview says a call costs nothing.",
      "     The block endpoint asked for a payment.",
      "     Rests on requests 1 and 5.",
      "     Why it was left out: A reading found that request 5 says otherwise.",
      '     Request 5 says: {"data":{"result":"0x195c714"}}',
      "",
      "Notes from the desk:",
      "  - A note \\u{001B}[2J\\u{202E}evil",
      "",
      "Text the report does not take, kept as the agent gave it:",
      "  steps:",
      "  # Heading",
      `  ${MARKUP}`,
      "",
      "Edited for reading:",
      "  The desk edited the report for how it reads, with claude-reader, and the report shows the edit. The edit deletes and reorders the agent's words. It replaces a word only to take out a claim the record does not show or words about the brief or the run itself, or to name what a pronoun stands for in words the same part already has. The desk keeps an edit only when every word it adds is already in that part or the run's record, and its code rules still pass.",
      "  The summary",
      "    As the agent gave it: The block endpoint answered once paid \\u{001B}[2J\\u{202E}evil",
      "    As edited: The block endpoint answered once paid.",
      "",
    ].join("\n"),
  );
  assert.ok(text.indexOf("Where the agent got stuck") < text.indexOf("The desk's own check"), "after the report's own parts, apart from them, and before the client's checks");
  assert.match(text, /^  ok    run +The request list, the payments and where the run stopped, which the desk wrote, are the ones the work log records\.$/m);
  assert.doesNotMatch(text, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/, "the terminal is sent no control");
  h.store.db.prepare("delete from rate_buckets").run();
});

test("list prints the wallet's own hires on the desk, signed afresh each time, and says so when there are none", async () => {
  const none = terminal(generatePrivateKey());
  assert.equal(await none.run(["list"]), EXIT.ok, none.text());
  assert.match(none.text(), /^0x[0-9a-fA-F]{40} holds no hires on this desk\.$/);

  const key = generatePrivateKey();
  await h.mint(privateKeyToAccount(key).address, 10_000_000n);
  const hire = terminal(key);
  assert.equal(await hire.run(["hire", "run", "--docs", "https://docs.example.com", "--brief", "Sign up from the docs and make one paid call.", "--yes", "--max", "2"]), EXIT.ok, hire.text());
  const taskId = taskIn(hire.text());
  await until(() => h.store.tasks.get(taskId)!.state === "working", "the run to start");

  const listed = terminal(key);
  assert.equal(await listed.run(["list"]), EXIT.ok, listed.text());
  assert.match(listed.text(), new RegExp(`^\\d{4}-\\d{2}-\\d{2}  run  working  Commissioned run of docs\\.example\\.com  task ${taskId}$`, "m"));
  const again = terminal(key);
  assert.equal(await again.run(["list", "--json"]), EXIT.ok, again.text());
  const found = JSON.parse(again.out.join("\n")) as { wallet: string; hires: { taskId: string }[]; seats: unknown[]; next: string | null };
  assert.deepEqual([found.wallet, found.hires.map((x) => x.taskId), found.seats, found.next], [privateKeyToAccount(key).address, [taskId], [], null], "a second call signs again and lists the same");

  const nobody = terminal(null);
  assert.notEqual(await nobody.run(["list"]), EXIT.ok);
  assert.match(nobody.text(), /SHIPPED_AGENTS_KEY|--keystore/);
});

test("in a terminal, hire run shows the quoted price to confirm and pays it without --max", async () => {
  const key = generatePrivateKey();
  await h.mint(privateKeyToAccount(key).address, 10_000_000n);
  const declined = terminal(key, { interactive: true, answers: ["n"] });
  assert.equal(await declined.run(["hire", "run", "--docs", "https://docs.example.com", "--brief", "Sign up from the docs and make one paid call."]), EXIT.declined, declined.text());
  assert.equal(await h.balance(privateKeyToAccount(key).address), 10_000_000n);

  const t = terminal(key, { interactive: true, answers: ["y"] });
  assert.equal(await t.run(["hire", "run", "--docs", "https://docs.example.com", "--brief", "Sign up from the docs and make one paid call."]), EXIT.ok, t.text());
  assert.deepEqual(t.asked, ["Sign and pay? [y/N] "]);
  assert.match(t.text(), /^Quote [0-9a-f-]{36}: agent \d+, 2 USDG, open until /m);
  assert.match(t.text(), /Total: 2 USDG\./);
  assert.doesNotMatch(t.text(), /limit_required|spending limit/);
  assert.equal(await h.balance(privateKeyToAccount(key).address), 8_000_000n, "exactly the quoted price was paid");
});

test("a script must explicitly approve a Grok launch and still sees the billing warning", async () => {
  const desk = fakeDesk();
  const env = { SHIPPED_AGENTS_URL: "https://desk.test", SHIPPED_AGENTS_CHAIN_ID: "4663" };
  const messages = () => desk.requests.filter(r => r.url.endsWith("/v1/seats/7/messages"));
  desk.tamper.intercept = r => r.url.endsWith("/v1/seats/7/messages") ? Response.json({ taskId: randomUUID() }, { status: 202 }) : null;
  const key = generatePrivateKey();
  for (const command of ["/grok bot game play.example.com", "/grok build visit play.example.com"]) {
    const args = ["seat", "message", "7", command];
    const before = messages().length;
    const limited = terminal(key, { fetch: desk.fetch, env });
    assert.equal(await limited.run([...args, "--max", "0"]), EXIT.usage, limited.text());
    const blocked = terminal(key, { fetch: desk.fetch, env });
    assert.equal(await blocked.run(args), EXIT.declined, blocked.text());
    assert.match(blocked.text(), /outside your seat's spending cap/);
    assert.equal(messages().length, before);
    const approved = terminal(key, { fetch: desk.fetch, env });
    assert.equal(await approved.run([...args, "--yes"]), EXIT.ok, approved.text());
    assert.match(approved.text(), /outside your seat's spending cap/);
    assert.equal(messages().length, before + 1);
    assert.equal((await messages().at(-1)!.json() as { text: string }).text, command);
  }
});

test("hire seat, then message it from a keystore wallet", async () => {
  const key = generatePrivateKey();
  await h.mint(privateKeyToAccount(key).address, 10_000_000n);
  const file = join(home, "client.json");
  writeFileSync(file, keystore(key, "correct horse"));
  assert.equal(openKeystore(readFileSync(file, "utf8"), "correct horse"), key);

  const wrong = terminal(null, { answers: ["wrong"] });
  assert.equal(await wrong.run(["hire", "seat", "--brief", "Answer our partner inbox and keep notes on every thread.", "--max", "3", "--yes", "--keystore", file]), EXIT.usage);
  assert.match(wrong.text(), /passphrase does not open the keystore/);

  const t = terminal(null, { answers: ["correct horse"] });
  assert.equal(await t.run(["hire", "seat", "--brief", "Answer our partner inbox and keep notes on every thread.", "--max", "3", "--yes", "--keystore", file]), EXIT.ok, t.text());
  assert.match(t.asked[0]!, /^Passphrase for /);
  assert.match(t.text(), /The till releases the month's fee to the desk in steps as the month passes/);
  assert.match(t.text(), new RegExp(`Then send it work: npm run cli -- seat message ${seatId} "<instruction>"`));
  assert.doesNotMatch(t.text(), /--wait/, "a seat is not followed until its month ends");
  const taskId = taskIn(t.text());
  await until(() => h.store.tasks.get(taskId)!.state === "working", "the seat to start");

  const m = terminal(null, { answers: ["correct horse"] });
  assert.equal(await m.run(["seat", "message", seatId, "Draft", "replies", "to", "the", "newest", "threads.", "--yes", "--keystore", file]), EXIT.ok, m.text());
  assert.match(m.text(), /Sent\. Task [0-9a-f-]{36}\./);
  assert.doesNotMatch(m.text() + t.text(), /correct horse/, "the passphrase is never printed");
  assert.ok(!(m.text() + t.text()).includes(key.slice(2)), "nor the key");

  h.store.tasks.update(taskIn(m.text()), { state: "failed" });
  const wiped = terminal(null, { answers: ["correct horse"] });
  assert.equal(await wiped.run(["seat", "delete-data", seatId, "--yes", "--keystore", file]), EXIT.ok, wiped.text());
  assert.match(wiped.text(), new RegExp(`Sign to wipe what seat ${seatId} holds now: its notes, memory, mail and mail contacts, skills, secrets, schedules, and the text and results of its messages\\. The seat keeps running, empty, until its month ends\\.`));
});

test("hire seat --seats takes several seats in one bundle: one signature and one payment for all", async () => {
  for (let i = 0; i < 2; i++) await h.addAgent("seat");
  const key = generatePrivateKey();
  await h.mint(privateKeyToAccount(key).address, 10_000_000n);
  const file = join(home, "bundle.json");
  writeFileSync(file, keystore(key, "correct horse"));
  const brief = "Answer our partner inbox and keep notes on every thread.";
  const usage = terminal(null, { answers: ["correct horse"] });
  assert.equal(await usage.run(["hire", "seat", "--seats", "2", "--brief", brief, "--yes", "--keystore", file]), EXIT.usage);
  assert.match(usage.text(), /pass --max: the most you allow/, "a bundle is never paid without a ceiling");
  const t = terminal(null, { answers: ["correct horse"] });
  assert.equal(await t.run(["hire", "seat", "--seats", "2", "--brief", brief, "--max", "6", "--yes", "--wait", "--keystore", file]), EXIT.ok, t.text());
  assert.match(t.text(), /Sign one engagement for all 2 seats, recorded on the Engagement Registry .*\. It names agent \d+, the first seat's, and its terms name every seat: http/);
  assert.match(t.text(), /Then pay 6 USDG once over x402 into the desk's till 0x[0-9a-fA-F]{40}, for all of them\./);
  assert.match(t.text(), /^Bundle [0-9a-f-]{36}: 2 seats, 6 USDG\.$/m);
  const tasks = [...t.text().matchAll(/^Seat with agent \d+: task ([0-9a-f-]{36}),/gm)].map((m) => m[1]!);
  assert.equal(tasks.length, 2);
  assert.equal(t.out.filter((line) => line.endsWith(", The seat is active.")).length, 2, "--wait follows both seats through payment and opening");
  assert.ok(tasks.every((id) => h.store.tasks.get(id)!.state === "working"));
});

test("catalog sign-payee and release-payee sign as the payee wallet, and the listing counts it in between", async () => {
  const owner = privateKeyToAccount(generatePrivateKey());
  const payeeKey = generatePrivateKey();
  const payee = privateKeyToAccount(payeeKey).address;
  const id = "cli-prices";
  const file = (path: string, content: string): Entry => ({ path, kind: "file", executable: false, bytes: Buffer.from(content) });
  const bundle = toBundle([
    file("SKILL.md", `---\nname: ${id}\ndescription: Daily prices for the client's research.\n---\n\n# ${id}\n\nCall the API at ${id}.example.com.\n`),
    file("shipped.json", JSON.stringify({ schema: 2, name: id, version: "1.0.0", hosts: [`${id}.example.com`], spend: [], payees: [payee], publisher: owner.address })),
  ]);
  const product = { id, name: "CLI Prices", description: "Daily prices for tokens and listed stocks, sold per request.", site: `https://${id}.example.com`, owner: owner.address, payees: [payee] };
  const at = Math.floor(Date.now() / 1000);
  h.catalog.approve((await h.catalog.submit({ product, bundle, at, signature: await owner.signMessage({ message: catalogMessage(id, h.config.publicUrl, at, submitHash(product, bundle)) }) })).id);
  assert.deepEqual(h.catalog.get(id)!.provenPayees, []);

  const t = terminal(payeeKey);
  assert.equal(await t.run(["catalog", "sign-payee", id, "--yes"]), EXIT.ok, t.text());
  assert.ok(t.text().includes(`Sign that payments to ${payee} count toward ${id}, listed by ${owner.address}.`), t.text());
  assert.deepEqual(h.catalog.get(id)!.provenPayees, [payee]);
  const r = terminal(payeeKey);
  assert.equal(await r.run(["catalog", "release-payee", id, "--yes"]), EXIT.ok, r.text());
  assert.deepEqual(h.catalog.get(id)!.provenPayees, []);
});

test("catalog submit lists the payees the skill's shipped.json names, without repeating them as flags", async () => {
  const ownerKey = generatePrivateKey();
  const owner = privateKeyToAccount(ownerKey).address;
  const payee = privateKeyToAccount(generatePrivateKey()).address;
  const id = "cli-closes";
  const dir = mkdtempSync(join(home, "skill-"));
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${id}\ndescription: Daily closes for the client's research.\n---\n\n# ${id}\n\nCall the API at ${id}.example.com.\n`);
  writeFileSync(join(dir, "shipped.json"), JSON.stringify({ schema: 2, name: id, version: "1.0.0", hosts: [`${id}.example.com`], spend: [], payees: [payee], publisher: owner }));
  const t = terminal(ownerKey);
  assert.equal(await t.run(["catalog", "submit", dir, "--id", id, "--name", "CLI Closes", "--description", "Daily closes for tokens and listed stocks.", "--site", `https://${id}.example.com`, "--yes"]), EXIT.ok, t.text());
  assert.match(t.text(), new RegExp(`Payments to ${payee} count toward it once each of those wallets signs for it`));
  assert.match(t.text(), new RegExp(`^Submitted ${id} for review\\.$`, "m"));
});

test("an unknown command or option exits as a usage error, and every command's help shows how to run it", async () => {
  const t = terminal(null);
  assert.equal(await t.run([]), EXIT.usage);
  assert.equal(await t.run(["frobnicate"]), EXIT.usage);
  assert.equal(await t.run(["hire"]), EXIT.usage);
  assert.equal(await t.run(["hire", "job", "--frob"]), EXIT.usage);
  assert.match(t.text(), /There is no option --frob/);
  assert.equal(await t.run(["hire", "run", "--docs", "https://docs.example.com", "--brief", "Sign up from the docs and make one paid call.", "--max", "2", "--yes"]), EXIT.usage);
  assert.match(t.text(), /set SHIPPED_AGENTS_KEY to its private key, or pass --keystore/);
  assert.equal(await t.run(["status", "not-a-task"]), EXIT.usage);
  assert.equal(await t.run(["catalog", "frob", "acme"]), EXIT.usage);
  assert.match(t.text(), /There is no catalog command frob; see npm run cli -- catalog --help\./);
  assert.equal(await t.run(["catalog", "show"]), EXIT.usage);
  assert.match(t.text(), /catalog show needs its argument/);

  const overview = terminal(null);
  assert.equal(await overview.run(["--help"]), EXIT.ok);
  assert.match(overview.text(), /Exit codes:\n  0  Done/);
  assert.match(overview.text(), /^  withdraw +Withdraw a refund Shipped's registry holds for your wallet\.$/m);
  for (const name of [["hire", "job"], ["hire", "run"], ["hire", "seat"], ["status"], ["report"], ["accept"], ["reject"], ["withdraw"], ["seat"], ["catalog"], ["agents"], ["quote"]]) {
    const one = terminal(null);
    assert.equal(await one.run([...name, "--help"]), EXIT.ok, name.join(" "));
    assert.match(one.text(), /\nExample:\n[^\n]*(\n  [^\n]*)*npm run cli -- [^\n]*\n\nEvery command also takes:/, `${name.join(" ")} has an example to run from a checkout`);
    assert.match(one.text(), /^Usage: npm run cli -- /, `${name.join(" ")} names the command as it runs from a checkout`);
    assert.doesNotMatch(one.text(), /\u2014|shipped-agents /, `${name.join(" ")}: no em dashes, no command that is not installed`);
  }
  const seatHelp = terminal(null);
  await seatHelp.run(["hire", "seat", "--help"]);
  for (const flag of ["--max", "--visibility", "--payee", "--wait", "--resume"]) assert.match(seatHelp.text(), new RegExp(`^  ${flag} `, "m"), `hire seat --help lists ${flag}`);
  assert.match(seatHelp.text(), /^  --max <ceiling> +The most you allow it to cost, in USDG; a renewal can include usage\. Needed with --yes or\s+without a terminal/m);
  assert.doesNotMatch(seatHelp.text(), /--max \d/, "the example ceiling is a placeholder");
  const jobHelp = terminal(null);
  await jobHelp.run(["hire", "job", "--help"]);
  assert.doesNotMatch(jobHelp.text(), /--amount \d|The price, such as/, "the example price is a placeholder");
  assert.match(jobHelp.text(), /--amount <USDG> --deadline/);
  const runHelp = terminal(null);
  await runHelp.run(["hire", "run", "--help"]);
  assert.match(runHelp.text(), /--brief "Follow the quickstart, make a first paid call, and note every place a new customer would get stuck\."/, "an example brief a run can do: no inbox, no browser");
  const acceptHelp = terminal(null);
  await acceptHelp.run(["accept", "--help"]);
  for (const flag of ["--reason", "--force", "--allow-unattested"]) assert.match(acceptHelp.text(), new RegExp(`^  ${flag} `, "m"), `accept --help lists ${flag}`);
  const reportHelp = terminal(null);
  await reportHelp.run(["report", "--help"]);
  assert.match(reportHelp.text().replace(/\s+/g, " "), /Exits 3 when any check fails, unless the only failure is one --allow-unattested allows\./, "the exit code the report command really gives");
  const rejectHelp = terminal(null);
  await rejectHelp.run(["reject", "--help"]);
  assert.match(rejectHelp.text(), /^The report's checks do not stop a rejection: a report that fails one can still be rejected, so reject takes no\n--force\. It takes --allow-unattested, as accept does, so on a development desk the same command works with either verb\./m);
  assert.doesNotMatch(rejectHelp.text(), /^  --force /m);
  assert.doesNotMatch(rejectHelp.text(), /Verifies the report/);
  const skillsList = terminal(null);
  assert.equal(await skillsList.run(["seat", "skills", seatId]), EXIT.ok, skillsList.text());
  assert.ok(Array.isArray((JSON.parse(skillsList.out.join("\n")) as { skills: unknown[] }).skills), "the public skills list needs no wallet");
  const seatTools = terminal(null);
  await seatTools.run(["seat", "--help"]);
  assert.match(seatTools.text(), /delete-data <agentId> +Wipe what the seat holds now: notes, memory, mail and mail contacts,/);

  const printed: string[] = [];
  const log = mock.method(console, "log", (text: string) => printed.push(text));
  try {
    assert.equal(await t.run(["skills", "--help"]), EXIT.ok);
    assert.equal(await t.run(["skills", "check", "--help"]), EXIT.ok);
    assert.equal(await t.run(["ops", "--help"]), EXIT.ok);
    assert.equal(await t.run(["ops", "tasks", "-h"]), EXIT.ok);
  } finally {
    log.mock.restore();
  }
  assert.match(printed[0]!, /^Usage: npm run cli -- skills <command> <dir>/);
  assert.match(printed[2]!, /^Usage: npm run cli -- ops <command>/);
  assert.match(printed[2]!, /tasks \[--state s\] .*\[--limit n\] \[--before next\]/);
  assert.match(printed[2]!, /accounts \[--month YYYY-MM \| --day YYYY-MM-DD \| --from t --to t\] \[--task taskId\]/);
  assert.match(printed[2]!, /funding \[--batch <file>\]/);
});

test("agents prints each agent from the nested fields of its public record", async () => {
  const wallet = getAddress(privateKeyToAccount(generatePrivateKey()).address);
  const provider = getAddress(privateKeyToAccount(generatePrivateKey()).address);
  const record = { agentId: "26694", runBy: { name: "Shipped Agents", provider, since: 1_800_000_000 }, service: { kind: "pool", status: "active" }, identity: { owner: provider, wallet }, history: [], runtime: { state: "verified" }, hirers: [{ client: wallet, engagements: [] }], record: null, skills: null, payments: { total: 3, page: 1, pages: 1, pageSize: 50, items: [] }, ledger: null, legend: [] };
  const desk = h.fetcher();
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    if (path === "/.well-known/agent-registration.json") return Response.json({ registrations: [{ agentId: 26694 }] });
    if (path === "/agents/26694/data.json") return Response.json(record);
    return desk(input, init);
  }) as typeof globalThis.fetch;

  const all = terminal(null, { fetch });
  assert.equal(await all.run(["agents"]), EXIT.ok, all.text());
  assert.equal(all.out.join("\n"), "Agent 26694  jobs and runs  active  runtime verified  1 hirer  3 payments");

  const one = terminal(null, { fetch });
  assert.equal(await one.run(["agents", "26694"]), EXIT.ok, one.text());
  assert.match(one.text(), new RegExp(`^Wallet +${wallet}$`, "m"));
  assert.match(one.text(), /^Kind +jobs and runs$/m);
  assert.match(one.text(), /^Status +active$/m);
  assert.match(one.text(), new RegExp(`^Provider +Shipped Agents, ${provider}$`, "m"));
  assert.match(one.text(), /^Payments +3$/m);
  assert.match(one.text(), /Check it from public data: npm run cli -- verify agent 26694/);
  assert.doesNotMatch(one.text() + all.text(), /undefined|none named/);
});

test("a refused funding prints this product's own message, and the client withdraws a refund the registry holds", async () => {
  const reviewer = privateKeyToAccount(generatePrivateKey()).address;
  const broke = ((signer: Parameters<NonNullable<ClientOptions["jobs"]>>[0], maxFund: bigint) => ({
    ...(jobs!(signer, maxFund) as object),
    fund: async () => {
      throw new CallsError("This wallet holds 1 USDG, and this needs 10 USDG.", "insufficient_usdg");
    },
  })) as never;
  const key = generatePrivateKey();
  const address = privateKeyToAccount(key).address;
  await h.mint(address, 10_000_000n);
  const t = terminal(key, { sdk: broke });
  assert.equal(await t.run(["hire", "job", "--title", "Gas scan", "--brief", "A one-page report on median gas for the past week, with sources.", "--amount", "10", "--deadline", "7d", "--reviewer", reviewer, "--yes"]), EXIT.refused, t.text());
  assert.match(t.text(), new RegExp(`^${address} holds 1 USDG, and funding job \\d+ needs 10 USDG\\. Nothing was funded\\. Add USDG to it and run the hire again\\.$`, "m"));
  assert.doesNotMatch(t.text(), /Something went wrong|\bCall\b|CALLS_/);

  // An operator stops the unfunded job: the desk gives it up on Shipped, which credits the agent's bond to the client.
  const taskId = taskIn(t.text());
  assert.ok(h.store.tasks.get(taskId)!.job_id);
  h.store.tasks.update(taskId, { state: "failed", error: "Stopped by the operator: the client asked to cancel.", notice: "The job was given up on Shipped's job registry before anything was paid into it, so nothing moved." });
  const stopping = terminal(null);
  assert.equal(await stopping.run(["status", taskId]), EXIT.ok, stopping.text());
  assert.match(stopping.text(), /^The job is not settled on Shipped yet; the notice says where it stands\. Once it is, withdraw from the client's wallet: npm run cli -- withdraw$/m, "before the registry shows the job settled");
  h.store.tasks.update(taskId, { outcome: "conceded" });
  const stopped = terminal(null);
  assert.equal(await stopped.run(["status", taskId]), EXIT.ok, stopped.text());
  assert.match(stopped.text(), /^State +The task stopped: Stopped by the operator: the client asked to cancel\. The job was given up on Shipped's job registry before anything was paid into it, so nothing moved\.$/m);
  assert.match(stopped.text(), /^Shipped's registry holds the client's share of the job\. Withdraw it from the client's wallet: npm run cli -- withdraw$/m);
  assert.doesNotMatch(stopped.text(), /^Notice /m, "said once, on the state line");

  owed.set(address, 11_000_000n);
  const w = terminal(key, { interactive: true, answers: ["y"] });
  assert.equal(await w.run(["withdraw"]), EXIT.ok, w.text());
  assert.match(w.text(), /^Withdraw 11 USDG from Shipped's registry$/m);
  assert.match(w.text(), new RegExp(`Shipped's job registry holds 11 USDG for ${address} from jobs that settled\\.`));
  assert.deepEqual(w.asked, ["Sign? [y/N] "]);
  assert.match(w.text(), new RegExp(`^Withdrew 11 USDG to ${address}: 0x(0c){32}$`, "m"));

  const none = terminal(key);
  assert.equal(await none.run(["withdraw"]), EXIT.ok, none.text());
  assert.equal(none.out.join("\n"), `Shipped's registry holds no USDG for ${address}. Nothing was sent.`);
});

/** A Web3 Secret Storage v3 keystore, as cast wallet import writes one (scrypt, kept small for the test). */
function keystore(key: Hex, passphrase: string) {
  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const derived = scryptSync(passphrase, salt, 32, { N: 1024, r: 8, p: 1 });
  const cipher = createCipheriv("aes-128-ctr", derived.subarray(0, 16), iv);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(key.slice(2), "hex")), cipher.final()]);
  const mac = keccak256(concat([derived.subarray(16, 32), ciphertext])).slice(2);
  return JSON.stringify({ version: 3, id: crypto.randomUUID(), crypto: { cipher: "aes-128-ctr", ciphertext: ciphertext.toString("hex"), cipherparams: { iv: iv.toString("hex") }, kdf: "scrypt", kdfparams: { dklen: 32, salt: salt.toString("hex"), n: 1024, r: 8, p: 1 }, mac } });
}

test("npm run cli before npm ci says to install, in one line", () => {
  const empty = mkdtempSync(join(tmpdir(), "sa-no-install-"));
  try {
    const run = spawnSync(process.execPath, [join(import.meta.dirname, "..", "ops", "installed.mjs"), empty], { encoding: "utf8" });
    assert.deepEqual([run.status, run.stderr.trim()], [1, "The checkout's dependencies are not installed. Run npm ci in the checkout first."]);
    assert.equal(spawnSync(process.execPath, [join(import.meta.dirname, "..", "ops", "installed.mjs")]).status, 0, "a checkout with them installed goes on");
    const scripts = (JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
    assert.match(scripts.cli!, /^node ops\/installed\.mjs && /, "the cli script runs the check first");
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});
