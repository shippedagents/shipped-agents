import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { EXIT, main } from "../src/bin/cli.ts";
import type { Io } from "../src/client/terminal.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";

/**
 * A hire on the test machine from the CLI: its sites, hosts, browser and test secrets, each secret read from a file or
 * the environment and sent once the hire is signed, every flag held to the desk's rules before anything is quoted, and
 * no value ever on the command line or in what the CLI prints.
 */

let h: HireWorld;
const home = mkdtempSync(join(tmpdir(), "sa-iface-cli-runner-"));

before(async () => {
  h = await hireWorld({ env: { SA_SHELL: "1" }, runner: {} });
});
after(() => {
  h.stop();
  rmSync(home, { recursive: true, force: true });
});

const KEY = `0x${"cd".repeat(32)}`;
const PASSWORD = "staging password 42";
const BRIEF = "Sign in to our staging app with the test account and report every step that breaks.";

/** A terminal played by the test, with every request the CLI sent to the desk. */
function terminal(key: Hex, env: Record<string, string> = {}, fetch = h.fetcher()) {
  const out: string[] = [];
  const requests: string[] = [];
  const io: Io = {
    out: (t) => out.push(t),
    err: (t) => out.push(t),
    ask: async () => "",
    secret: async () => "",
    interactive: false,
    env: { SHIPPED_AGENTS_URL: "http://desk.test", SHIPPED_AGENTS_RPC: h.w.url, SHIPPED_AGENTS_CHAIN_ID: "31337", SHIPPED_AGENTS_HOME: home, SHIPPED_AGENTS_KEY: key, ...env },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(`${request.method} ${new URL(request.url).pathname}`);
      return fetch(input, init);
    }) as typeof globalThis.fetch,
    stdin: async () => "",
  };
  return { out, requests, text: () => out.join("\n"), run: (argv: string[]) => main(argv, io, { maxWait: 1 }) };
}

async function buyer() {
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  await h.mint(account.address, 10_000_000n);
  return { key, address: account.address };
}

const hireRun = (...flags: string[]) => ["hire", "run", "--docs", "https://docs.example.com/start", "--brief", BRIEF, "--workroom", ...flags, "--yes", "--max", "50", "--json"];

test("hire run asks for the sites, hosts, browser and secrets it is given, reads each secret from a file or the environment, and prints no value", async () => {
  const me = await buyer();
  const dir = mkdtempSync(join(tmpdir(), "sa-cli-secret-"));
  try {
    const file = join(dir, "password.txt");
    writeFileSync(file, `${PASSWORD}\n`);
    const t = terminal(me.key, { DEPLOYER_KEY: KEY });
    assert.equal(await t.run(hireRun("--site", "app.example.com", "--host", "api.app.example.com", "--browser", "--secret", "DEPLOYER_KEY", "--secret", `STAGING_PASSWORD=@${file}`)), EXIT.ok, t.text());
    const { hire } = JSON.parse(t.out.find((line) => line.startsWith("{"))!) as { hire: { quote: { quoteId: string; private: { runner: unknown } } } };
    const quoteId = hire.quote.quoteId;
    assert.deepEqual(hire.quote.private.runner, { sites: ["app.example.com"], hosts: ["api.app.example.com"], browser: true, secrets: ["DEPLOYER_KEY", "STAGING_PASSWORD"], wait: 600 });
    assert.deepEqual(h.files!.secrets!.reveal(quoteId), { DEPLOYER_KEY: KEY, STAGING_PASSWORD: PASSWORD }, "the file's text without its final line break");
    const order = t.requests;
    assert.ok(order.indexOf(`PUT /v1/quotes/${quoteId}/secrets/STAGING_PASSWORD`) < order.indexOf(`POST /v1/quotes/${quoteId}/pay`), order.join("\n"));
    assert.ok(!t.text().includes(KEY) && !t.text().includes(PASSWORD), "nothing printed holds a value");
    assert.match(t.text(), /Sending DEPLOYER_KEY \(1 of 2\)\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the test machine's flags are refused before anything is quoted, and a value on the command line is never repeated", async () => {
  const me = await buyer();
  const dir = mkdtempSync(join(tmpdir(), "sa-cli-secret-"));
  try {
    const empty = join(dir, "empty.txt");
    writeFileSync(empty, "");
    const cases: [string[], RegExp, Record<string, string>?][] = [
      [["--secret", `DEPLOYER_KEY=${KEY}`], /A value on the command line is refused, since other processes on this machine can read a command's arguments\./],
      [["--secret", KEY], /Each --secret starts with the secret's name/],
      [["--secret", "deployer_key"], /Each --secret starts with the secret's name/],
      [["--secret", "PATH"], /PATH is a name the workroom keeps for itself/, { PATH: "/usr/bin" }],
      [["--secret", "DEPLOYER_KEY", "--secret", "DEPLOYER_KEY=@x"], /--secret DEPLOYER_KEY is given twice/, { DEPLOYER_KEY: KEY }],
      [["--secret", "DEPLOYER_KEY"], /The environment variable DEPLOYER_KEY is not set\. Export the secret's value in it, or pass --secret DEPLOYER_KEY=@<path>/],
      [["--secret", `DEPLOYER_KEY=@${join(dir, "missing.txt")}`], /no such file/],
      [["--secret", `DEPLOYER_KEY=@${empty}`], /is empty/],
      [["--secret", "DEPLOYER_KEY"], /over the 4096 bytes a test secret may be/, { DEPLOYER_KEY: "x".repeat(4097) }],
      [["--site", "127.0.0.1"], /--site: "127\.0\.0\.1" is not a host name in lowercase/],
      [["--host", "staging.internal"], /--host: staging\.internal is not a public internet host/],
      [["--site", "app.example.com", "--host", "app.example.com"], /app\.example\.com is named twice/],
      [["--site", "app.example.com", "--host", "api.example.com"], /--host api\.example\.com is not a --site or a subdomain of one\. A host is one your sites need, under one of them, such as api\.app\.example\.com with --site app\.example\.com\./],
      [["--host", "rpc.example.org"], /--host rpc\.example\.org is not a --site or a subdomain of one\./],
      [["--browser"], /--browser opens only your own sites\. Pass at least one --site with it\./],
      [["--site", "a.example.com", "--site", "b.example.com", "--site", "c.example.com", "--site", "d.example.com", "--site", "e.example.com", "--site", "f.example.com"], /Pass --site at most 5 times/],
    ];
    for (const [flags, message, env] of cases) {
      const t = terminal(me.key, env);
      assert.equal(await t.run(hireRun(...flags)), EXIT.usage, flags.join(" "));
      assert.match(t.text(), message, flags.join(" "));
      assert.ok(!t.text().includes(KEY), `${flags.join(" ")}: the value is not repeated`);
      assert.deepEqual(t.requests.filter((r) => r === "POST /v1/quotes"), [], `${flags.join(" ")}: nothing was quoted`);
    }
    const plain = terminal(me.key, { DEPLOYER_KEY: KEY });
    assert.equal(await plain.run(["hire", "run", "--docs", "https://docs.example.com/start", "--brief", BRIEF, "--secret", "DEPLOYER_KEY", "--yes", "--max", "50"]), EXIT.usage);
    assert.match(plain.text(), /--secret go with --workroom: the test machine runs the hire's workroom\./);
    const seat = terminal(me.key);
    assert.equal(await seat.run(["hire", "seat", "--brief", BRIEF, "--test-machine", "--yes", "--max", "50"]), EXIT.usage);
    assert.match(seat.text(), /A seat has no test machine/);
    const metered = terminal(me.key);
    assert.equal(await metered.run(hireRun("--test-machine", "--minutes", "30")), EXIT.usage);
    assert.match(metered.text(), /--minutes does not go with the test machine yet: a run there is fixed-price/);
    assert.deepEqual(metered.requests.filter((r) => r === "POST /v1/quotes"), [], "nothing was quoted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--workroom alone, on a desk whose workrooms run on its test machine, asks for the machine and says before signing that it runs outside the attested enclave", async () => {
  const me = await buyer();
  const t = terminal(me.key);
  assert.equal(await t.run(hireRun()), EXIT.ok, t.text());
  const { hire } = JSON.parse(t.out.find((line) => line.startsWith("{"))!) as { hire: { quote: { private: { runner: unknown } } } };
  assert.deepEqual(hire.quote.private.runner, { sites: [], hosts: [], browser: false, secrets: [], wait: 600 });
  assert.match(t.text(), /^  - Test machine: the workroom runs on Shipped's test machine, outside the attested enclave, and the report says so\. Its network reaches the public code hosts only\.$/m);
});

test("--test-machine alone asks for the machine with the public code hosts only", async () => {
  const me = await buyer();
  const t = terminal(me.key);
  assert.equal(await t.run(hireRun("--test-machine")), EXIT.ok, t.text());
  const { hire } = JSON.parse(t.out.find((line) => line.startsWith("{"))!) as { hire: { quote: { private: { runner: unknown } } } };
  assert.deepEqual(hire.quote.private.runner, { sites: [], hosts: [], browser: false, secrets: [], wait: 600 });
});

test("a runner hire picked up again asks for its test secrets again, and sends only those the desk does not hold", async () => {
  const me = await buyer();
  const dir = mkdtempSync(join(tmpdir(), "sa-cli-secret-"));
  try {
    const file = join(dir, "password.txt");
    writeFileSync(file, PASSWORD);
    // The connection drops whenever STAGING_PASSWORD goes up: the hire is signed and DEPLOYER_KEY is at the desk.
    const desk = h.fetcher();
    const dropping = (async (input: string | URL | Request, init?: RequestInit) => {
      if (new URL(new Request(input, init).url).pathname.endsWith("/secrets/STAGING_PASSWORD")) throw new TypeError("fetch failed");
      return desk(input, init);
    }) as typeof globalThis.fetch;
    const first = terminal(me.key, { DEPLOYER_KEY: KEY }, dropping);
    assert.notEqual(await first.run(hireRun("--secret", "DEPLOYER_KEY", "--secret", `STAGING_PASSWORD=@${file}`)), EXIT.ok);
    const quoteId = /Quote ([0-9a-f-]{36})/.exec(first.text())![1]!;
    assert.deepEqual(h.files!.secrets!.held(quoteId), [{ name: "DEPLOYER_KEY", received: true }, { name: "STAGING_PASSWORD", received: false }]);

    const bare = terminal(me.key);
    assert.equal(await bare.run(["hire", "run", "--resume", quoteId, "--yes", "--max", "50"]), EXIT.usage);
    assert.match(bare.text(), /This hire names the test secrets DEPLOYER_KEY, STAGING_PASSWORD: pass each again with --secret <NAME>=@<path>, or with --secret <NAME> to read the environment variable of that name\./);
    assert.deepEqual(bare.requests.filter((r) => r.startsWith("PUT ") || r.endsWith("/pay")), []);

    const again = terminal(me.key, { DEPLOYER_KEY: KEY });
    assert.equal(await again.run(["hire", "run", "--resume", quoteId, "--secret", "DEPLOYER_KEY", "--secret", `STAGING_PASSWORD=@${file}`, "--yes", "--max", "50"]), EXIT.ok, again.text());
    assert.deepEqual(again.requests.filter((r) => r.startsWith("PUT ")), [`PUT /v1/quotes/${quoteId}/secrets/STAGING_PASSWORD`]);
    assert.deepEqual(h.files!.secrets!.reveal(quoteId), { DEPLOYER_KEY: KEY, STAGING_PASSWORD: PASSWORD });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hire job and hire run list the test machine's flags in their help, and say a secret's value never goes on the command line", async () => {
  const me = await buyer();
  for (const product of ["job", "run"]) {
    const t = terminal(me.key);
    assert.equal(await t.run(["hire", product, "--help"]), EXIT.ok);
    for (const flag of ["--test-machine", "--site <host>", "--host <host>", "--browser", "--secret <NAME>"]) assert.match(t.text(), new RegExp(`^  ${flag} `, "m"), `hire ${product} --help lists ${flag}`);
    assert.match(t.text(), /A value on the command line is\s+refused, since other processes can read it\./);
    assert.match(t.text(), /Pass --input and --secret\s+again/);
  }
});
