import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes, scryptSync } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { concat, keccak256, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { EXIT, main } from "../src/bin/cli.ts";
import { submitHash } from "../src/catalog.ts";
import type { ClientOptions } from "../src/client.ts";
import { openKeystore } from "../src/client/node.ts";
import type { Io } from "../src/client/terminal.ts";
import { catalogMessage } from "../src/signing.ts";
import { toBundle, type Entry } from "../src/skills/check.ts";
import { until } from "./desk-world.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";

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
const jobs: ClientOptions["jobs"] = () =>
  ({
    get: async (id: string) => ({ id, funded: fund.includes(`fund ${id}`), state: fund.some((c) => c.startsWith(`accept ${id}`)) ? "paid" : "in_review" }),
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
  }) as never;

/** A terminal played by the test: answers come from a queue, output is collected. */
function terminal(key: Hex | null, { answers = [] as string[], interactive = false, env = {} as Record<string, string>, stdin = "" } = {}) {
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
    fetch: h.fetcher(),
    stdin: async () => stdin,
  };
  const text = () => [...out, ...err].join("\n");
  return { io, out, err, asked, text, run: (argv: string[]) => main(argv, io, { jobs, maxWait: 1 }) };
}

const taskIn = (text: string) => /Task\s+([0-9a-f-]{36})/.exec(text)![1]!;

test("hire job with flags, then the reviewer reads, verifies and accepts the report", async () => {
  const clientKey = generatePrivateKey();
  const reviewerKey = generatePrivateKey();
  const reviewer = privateKeyToAccount(reviewerKey).address;
  const t = terminal(clientKey);
  const code = await t.run(["hire", "job", "--title", "Market scan", "--brief", "Find the five largest x402 sellers on Base and list them with sources.", "--amount", "10", "--deadline", "2h", "--reviewer", reviewer, "--yes"]);
  assert.equal(code, EXIT.ok, t.text());
  assert.match(t.text(), /Sign the engagement for the job "Market scan" with agent \d+/);
  assert.match(t.text(), /Total: 10 USDG\./);
  assert.match(t.text(), /Funded job \d+: 0x(ab){32}/);
  assert.doesNotMatch(t.text(), new RegExp(clientKey.slice(2)), "the key is never printed");
  const taskId = taskIn(t.text());
  assert.equal(readdirSync(join(home, "hires")).length, 1, "progress is saved for --resume");

  const { envelope } = await h.deliver(taskId, { payments: [await h.pay(privateKeyToAccount(generatePrivateKey()).address, 250_000n)] });
  await h.postEvidence(taskId, envelope, "envelope");

  const read = terminal(reviewerKey);
  assert.equal(await read.run(["report", taskId, "--allow-unattested", "--out", join(home, "report.json")]), EXIT.ok, read.text());
  assert.match(read.text(), /^  ok    envelope /m);
  assert.match(read.text(), /^  ok    payments /m);
  assert.match(read.text(), /NOT FULLY CHECKED: task \S+ report passed .*envelope.*\. enclave failed and was allowed by --allow-unattested\./, "an excused check is named, never counted as passed");
  assert.doesNotMatch(read.text(), /^VERIFIED/m);
  assert.equal(readFileSync(join(home, "report.json"), "utf8"), h.store.tasks.get(taskId)!.report, "saved byte for byte");

  const strict = terminal(reviewerKey);
  assert.equal(await strict.run(["report", taskId]), EXIT.check, "a development report fails unless allowed");
  assert.match(strict.text(), /NOT VERIFIED: enclave failed/);

  const accept = terminal(reviewerKey);
  assert.equal(await accept.run(["accept", taskId, "--reason", "Five sellers with sources.", "--yes", "--allow-unattested"]), EXIT.ok, accept.text());
  assert.match(accept.text(), /Accepted job \d+: 0x(cd){32}/);
});

test("hire job asks for what is missing in a terminal, and stops when the answer is no", async () => {
  const reviewer = privateKeyToAccount(generatePrivateKey()).address;
  const answers = ["Gas report", "A one-page report on median gas for the past week, with sources.", "ten", "8", "3h", reviewer];
  const declined = terminal(generatePrivateKey(), { interactive: true, answers: [...answers, "n"] });
  assert.equal(await declined.run(["hire", "job"]), EXIT.declined, declined.text());
  assert.equal(declined.asked.length, 7, "five fields, one retry, one confirmation");
  assert.match(declined.text(), /Give the price as a number of USDG/);
  assert.match(declined.text(), /Nothing was signed or paid/);

  const agreed = terminal(generatePrivateKey(), { interactive: true, answers: [...answers, "y"] });
  assert.equal(await agreed.run(["hire", "job"]), EXIT.ok, agreed.text());

  const scripted = terminal(generatePrivateKey());
  assert.equal(await scripted.run(["hire", "job", "--title", "Gas report"]), EXIT.usage);
  assert.match(scripted.text(), /Pass --brief\./);
});

test("hire run pays over x402 with a ceiling, and the public report verifies as JSON", async () => {
  const key = generatePrivateKey();
  await h.mint(privateKeyToAccount(key).address, 10_000_000n);
  const noMax = terminal(key);
  assert.equal(await noMax.run(["hire", "run", "--docs", "https://docs.example.com", "--brief", "Sign up from the docs and make one paid call.", "--yes"]), EXIT.usage);
  assert.match(noMax.text(), /With --yes, pass --max/);

  const low = terminal(key);
  assert.equal(await low.run(["hire", "run", "--docs", "https://docs.example.com", "--brief", "Sign up from the docs and make one paid call.", "--yes", "--max", "1"]), EXIT.check);
  assert.match(low.text(), /over your ceiling of 1 USDG/);

  const t = terminal(key);
  assert.equal(await t.run(["hire", "run", "--docs", "https://docs.example.com", "--brief", "Sign up from the docs and make one paid call.", "--yes", "--max", "2"]), EXIT.ok, t.text());
  assert.match(t.text(), /Pay 2 USDG over x402 into the desk's till/);
  const taskId = taskIn(t.text());
  await until(() => h.store.tasks.get(taskId)!.state === "working", "the run to start");

  const waiting = terminal(null);
  assert.equal(await waiting.run(["status", taskId, "--wait", "--timeout", "1"]), EXIT.waiting);
  assert.match(waiting.text(), /still working/);

  const { report } = await h.deliver(taskId);
  const read = terminal(null);
  assert.equal(await read.run(["report", taskId, "--json", "--allow-unattested"]), EXIT.ok, read.text());
  const parsed = JSON.parse(read.out.join("\n")) as { verdict: { ok: boolean; failures: string[] } };
  assert.equal(parsed.verdict.ok, true);

  h.store.tasks.update(taskId, { report: report.replace("The work, in full.", "Other work.") });
  const tampered = terminal(null);
  assert.equal(await tampered.run(["report", taskId, "--allow-unattested"]), EXIT.check);
  assert.match(tampered.text(), /FAIL  envelope/);
  assert.match(tampered.text(), /NOT VERIFIED: envelope, deliverable failed/);

  const status = terminal(null);
  assert.equal(await status.run(["status", taskId]), EXIT.ok);
  assert.match(status.text(), /State +The report is delivered\./);
  assert.match(status.text(), /Read and verify the report: shipped-agents report/);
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
  const taskId = taskIn(t.text());
  await until(() => h.store.tasks.get(taskId)!.state === "working", "the seat to start");

  const m = terminal(null, { answers: ["correct horse"] });
  assert.equal(await m.run(["seat", "message", seatId, "Draft", "replies", "to", "the", "newest", "threads.", "--yes", "--keystore", file]), EXIT.ok, m.text());
  assert.match(m.text(), /Sent\. Task [0-9a-f-]{36}\./);
  assert.doesNotMatch(m.text() + t.text(), /correct horse/, "the passphrase is never printed");
  assert.ok(!(m.text() + t.text()).includes(key.slice(2)), "nor the key");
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
  h.catalog.approve((await h.catalog.submit({ product, bundle, at, signature: await owner.signMessage({ message: catalogMessage(id, at, submitHash(product, bundle)) }) })).id);
  assert.deepEqual(h.catalog.get(id)!.provenPayees, []);

  const t = terminal(payeeKey);
  assert.equal(await t.run(["catalog", "sign-payee", id, "--yes"]), EXIT.ok, t.text());
  assert.ok(t.text().includes(`Sign that payments to ${payee} count toward ${id}, listed by ${owner.address}.`), t.text());
  assert.deepEqual(h.catalog.get(id)!.provenPayees, [payee]);
  const r = terminal(payeeKey);
  assert.equal(await r.run(["catalog", "release-payee", id, "--yes"]), EXIT.ok, r.text());
  assert.deepEqual(h.catalog.get(id)!.provenPayees, []);
});

test("usage errors, help and exit codes", async () => {
  const t = terminal(null);
  assert.equal(await t.run([]), EXIT.usage);
  assert.equal(await t.run(["frobnicate"]), EXIT.usage);
  assert.equal(await t.run(["hire"]), EXIT.usage);
  assert.equal(await t.run(["hire", "job", "--frob"]), EXIT.usage);
  assert.match(t.text(), /There is no option --frob/);
  assert.equal(await t.run(["hire", "run", "--docs", "https://docs.example.com", "--brief", "Sign up from the docs and make one paid call.", "--max", "2", "--yes"]), EXIT.usage);
  assert.match(t.text(), /set SHIPPED_AGENTS_KEY to its private key, or pass --keystore/);
  assert.equal(await t.run(["status", "not-a-task"]), EXIT.usage);

  const overview = terminal(null);
  assert.equal(await overview.run(["--help"]), EXIT.ok);
  assert.match(overview.text(), /Exit codes:\n  0  Done/);
  for (const name of [["hire", "job"], ["hire", "run"], ["hire", "seat"], ["status"], ["report"], ["accept"], ["reject"], ["seat"], ["catalog"], ["agents"], ["quote"]]) {
    const one = terminal(null);
    assert.equal(await one.run([...name, "--help"]), EXIT.ok, name.join(" "));
    assert.match(one.text(), /\nExample:\n  /, `${name.join(" ")} has an example`);
    assert.doesNotMatch(one.text(), /—/, `${name.join(" ")}: no em dashes`);
  }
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
