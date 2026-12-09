import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { download, sanctionedWallets } from "../ops/blocked-wallets.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { deskWorld, until, type DeskWorld } from "./desk-world.ts";

/**
 * SA_BLOCKED_WALLETS: a wallet the desk takes no work from, as the client or a named reviewer. Each step refuses it
 * before anything is recorded or charged, names no list and no reason, and the desk's log keeps the decision. A release
 * sets it to the EVM addresses on the US Treasury's SDN list, as ops/blocked-wallets.ts prints them from OFAC's SDN.XML;
 * the desk here starts with what the script prints for a list of made-up entries in that file's format.
 */
const FIXTURE = join(import.meta.dirname, "fixtures", "ofac", "sdn.xml");
const sdn = readFileSync(FIXTURE, "utf8");
// The second address of a field that names two, "0x…; alt. 0x…", and one followed by a semicolon.
const SECOND = "0x0Dd0000000000000000000000000000000000dD0";
const BEFORE_SEMICOLON = "0xfEeD00000000000000000000000000000000fEed";
const LISTED = [SECOND, "0x5eed00000000000000000000000000000000BEEf", "0xA11ce0000000000000000000000000000000a11c", "0xb0B0000000000000000000000000000000000B0B", "0xC0FFEe000000000000000000000000000c0ffee0", "0xD00D000000000000000000000000000000000D0d", "0xe5CA1a7e00000000000000000000000000000e5C", BEFORE_SEMICOLON];
// 39 and 41 hex digits: no address, and neither is the 41's first 40.
const SHORT = "0xa11ce0000000000000000000000000000000a11";
const LONG = "0xbad00000000000000000000000000000000000bad";
const script = (...args: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "..", "ops", "blocked-wallets.ts"), ...args], { encoding: "utf8" });

let d: DeskWorld;
let poolId: string;

before(async () => {
  const printed = script("--file", FIXTURE);
  assert.equal(printed.status, 0, printed.stderr);
  d = await deskWorld({ env: { SA_BLOCKED_WALLETS: printed.stdout, SA_LIMITS: JSON.stringify({ quoteIp: { burst: 50, perMinute: 50 }, quoteClient: { burst: 50, perMinute: 50 }, openQuotes: 20 }) } });
  poolId = await d.addAgent("pool");
  await d.mint(d.store.agents.get(poolId)!.wallet as `0x${string}`, 5_000_000n);
  let opened = 0;
  d.jobs.set(poolId, { open: async () => ({ id: String(900 + ++opened), tx: { hash: `0x${String(opened).padStart(64, "0")}` } }) });
});
after(() => d?.stop());

const job = (client: string, reviewer: string) => ({ product: "job", client, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 3 * 86_400, reviewer });
const run = (client: string) => ({ product: "run", client, docsUrl: "https://docs.example.com/start", brief: "Follow the quickstart, make a first paid call and note where a new customer gets stuck." });
const someone = () => privateKeyToAccount(generatePrivateKey()).address;
const block = (...wallets: string[]) => void (d.config.blockedWallets = wallets.map((w) => w as `0x${string}`));

/** The desk's log lines that record a refusal, as the operator reads them. */
const refusals = () => d.lines.map((l) => JSON.parse(l) as { msg: string; wallet?: string; role?: string; step?: string }).filter((l) => l.msg === "desk: refused a wallet").map((l) => [l.wallet, l.role, l.step]);
const quotesOf = (client: string) => (d.store.db.prepare("select count(*) as n from quotes where client = ?").get(client) as { n: number }).n;
const refusal = async (res: Response) => [res.status, ((await res.json()) as { error: string; detail: string })] as const;

test("a desk started with the list the script prints refuses a wallet on it, written in any case, and takes work from another", async () => {
  assert.deepEqual(d.config.blockedWallets, LISTED);
  const [status, body] = await refusal(await d.post("/v1/quotes", job(SECOND.toLowerCase(), someone()), {}, "198.51.100.200"));
  assert.deepEqual([status, body.error], [403, "wallet_refused"]);
  const client = await d.client(20_000_000n);
  const [reviewed, why] = await refusal(await d.post("/v1/quotes", job(client.address, BEFORE_SEMICOLON), {}, "198.51.100.200"));
  assert.deepEqual([reviewed, why.error], [403, "wallet_refused"]);
  assert.equal((await d.post("/v1/quotes", job(client.address, someone()), {}, "198.51.100.200")).status, 201);
  assert.deepEqual(refusals(), [[SECOND, "client", "quote"], [BEFORE_SEMICOLON, "reviewer", "quote"]]);
});

test("the list is every EVM address the SDN file gives, under any asset, checksummed, once each and in order", () => {
  const { addresses, published, malformed } = sanctionedWallets(sdn);
  // Bitcoin, Tron and Monero addresses are left out, the address one entry lists under ETH, USDT and ETH again, in
  // three spellings, is there once, and both addresses of a field that names two are there.
  assert.deepEqual(addresses, LISTED);
  assert.equal(published, "12/08/2026");
  assert.deepEqual(malformed, [SHORT, LONG].map((value) => ({ type: "Digital Currency Address - ETH", value })), "no wallet can have them, and the script says so");
  assert.ok(!addresses.some((a) => LONG.toLowerCase().startsWith(a.toLowerCase())), "41 hex digits are no address, and their first 40 are not taken for one");
  assert.deepEqual(sanctionedWallets(sdn.replaceAll("\n", "\r\n")), sanctionedWallets(sdn), "OFAC's own file ends its lines with CRLF");
});

test("the script prints the setting's value on stdout, as the desk reads it, and how many, the list's date and the file's sha256 on stderr", () => {
  const run = script("--file", FIXTURE);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, `${LISTED.join(",")}\n`);
  assert.deepEqual(loadConfig({ ...DEV_PRICES, SA_BLOCKED_WALLETS: run.stdout }).blockedWallets, LISTED);
  assert.deepEqual(run.stderr.trim().split("\n"), [
    `Left out ${SHORT}, listed as "Digital Currency Address - ETH": it is not an EVM address.`,
    `Left out ${LONG}, listed as "Digital Currency Address - ETH": it is not an EVM address.`,
    "8 addresses from the SDN list published 12/08/2026.",
    `sha256 ${createHash("sha256").update(readFileSync(FIXTURE)).digest("hex")}  ${FIXTURE}`,
  ]);
});

test("a file in another format, one cut short or missing an entry, and a list with no EVM address stop the script with one sentence and print nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-sdn-"));
  const NOT_SDN = "The file is not OFAC's SDN.XML in the format this script reads:";
  const cases: [string, string | Uint8Array, string][] = [
    ["a page of another kind", "<!DOCTYPE html><html><body>Service Unavailable</body></html>", `${NOT_SDN} it does not start with an sdnList element.`],
    ["the namespace before May 2024", sdn.replace('xmlns="https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/XML"', 'xmlns="http://tempuri.org/sdnList.xsd"'), `${NOT_SDN} its sdnList is not in the namespace https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/XML.`],
    ["a download cut short", sdn.slice(0, sdn.indexOf("EXAMPLE MIXER")), `${NOT_SDN} it does not end with </sdnList>, so it was cut short.`],
    ["an entry missing", sdn.replace(/\n {2}<sdnEntry>\n {4}<uid>9000003<\/uid>[\s\S]*?<\/sdnEntry>/, ""), `${NOT_SDN} its header counts 5 entries and it holds 4.`],
    ["no publication date", sdn.replace("<Publish_Date>12/08/2026</Publish_Date>", "<Publish_Date></Publish_Date>"), `${NOT_SDN} it has no publication date.`],
    ["bytes that are not text", new Uint8Array([0x3c, 0xff, 0xfe, 0x3e]), `${NOT_SDN} it is not UTF-8 text.`],
    ["no address on any EVM chain", sdn.replace(/<idNumber>0x[^<]*<\/idNumber>/gi, "<idNumber>bc1qexample</idNumber>"), "The SDN list published 12/08/2026 names no EVM address, so there is no list to print."],
    ["an empty list", sdn.replace(/<Record_Count>5<\/Record_Count>[\s\S]*<\/sdnList>/, "<Record_Count>0</Record_Count>\n  </publshInformation>\n</sdnList>"), 'The SDN list published 12/08/2026 names no digital currency address, typed "Digital Currency Address - <asset>", so there is no list to print.'],
  ];
  try {
    for (const [name, content, said] of cases) {
      const file = join(dir, "SDN.XML");
      writeFileSync(file, content);
      const run = script("--file", file);
      assert.deepEqual([run.status, run.stdout, run.stderr], [1, "", `${said}\n`], name);
    }
    const missing = script("--file", join(dir, "nowhere.xml"));
    assert.deepEqual([missing.status, missing.stdout, missing.stderr], [1, "", `Could not read ${join(dir, "nowhere.xml")}: there is no such file.\n`]);
    assert.deepEqual([script("--fetch").status, script("--file").status], [2, 2], "an argument it does not take is a usage error");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a download is the file's bytes, asked for with a User-Agent; a refused or failed one is one sentence", async () => {
  const agents: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    agents.push(req.headers["user-agent"]);
    if (req.url === "/SDN.XML") res.end(sdn);
    else res.writeHead(503).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal(Buffer.from(await download(`${base}/SDN.XML`)).toString("utf8"), sdn);
    assert.equal(agents[0], "shipped-agents/blocked-wallets", "the Sanctions List Service refuses a request without one");
    await assert.rejects(download(`${base}/exports/SDN.XML`), new Error(`Could not download the SDN list from ${base}/exports/SDN.XML: it answered 503 Service Unavailable.`));
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await assert.rejects(download(`${base}/SDN.XML`), (error: Error) => error.message.startsWith(`Could not download the SDN list from ${base}/SDN.XML: fetch failed: `), "nothing listens there now");
});

test("a blocked client is refused at quote, and a blocked reviewer the client names; nothing is recorded, and the log says which wallet and where", async () => {
  const client = await d.client(20_000_000n);
  const reviewer = someone();
  block(client.address);
  const [status, body] = await refusal(await d.post("/v1/quotes", job(client.address, reviewer), {}, "198.51.100.201"));
  assert.deepEqual([status, body.error, body.detail], [403, "wallet_refused", "This desk does not take work from this wallet. Nothing was recorded or charged."]);
  assert.equal(quotesOf(client.address), 0);

  block(reviewer);
  const [reviewed, why] = await refusal(await d.post("/v1/quotes", job(client.address, reviewer), {}, "198.51.100.201"));
  assert.deepEqual([reviewed, why.error, why.detail], [403, "wallet_refused", "This desk does not take work reviewed by this wallet. Nothing was recorded or charged."]);
  assert.equal(quotesOf(client.address), 0);
  assert.equal((await d.post("/v1/quotes", job(client.address, "council"), {}, "198.51.100.201")).status, 201, "the council as reviewer is no wallet of the list's");
  assert.deepEqual(refusals().slice(-2), [[client.address, "client", "quote"], [reviewer, "reviewer", "quote"]]);
  block();
});

test("a client blocked after its quote is refused at accept, before the engagement is recorded or the job opened", async () => {
  const client = await d.client(20_000_000n);
  const q = await d.quote(job(client.address, someone()), "198.51.100.202");
  block(client.address);
  const [status, body] = await refusal(await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(client, q) }, {}, "198.51.100.202"));
  assert.deepEqual([status, body.error, body.detail], [403, "wallet_refused", "This desk does not take work from this wallet. Nothing was recorded or charged."]);
  assert.equal(d.store.tasks.forQuote(q.quoteId), undefined, "nothing was recorded");
  assert.equal(d.store.quotes.get(q.quoteId)!.status, "open");
  assert.deepEqual(refusals().at(-1), [client.address, "client", "accept"]);

  block();
  const taken = await d.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await d.sign(client, q) }, {}, "198.51.100.202");
  assert.ok(taken.status < 300, "once off the list, the same quote is taken");
  const task = d.store.tasks.forQuote(q.quoteId)!;
  await until(() => d.store.tasks.get(task.id)!.state === "awaiting_funds", "the job to open");
  d.store.tasks.move(task.id, "awaiting_funds", "refunded", { outcome: "conceded" });
});

test("a client blocked after its quote for a run is refused before its payment is asked for or taken", async () => {
  const client = await d.client(20_000_000n);
  const q = await d.quote(run(client.address), "198.51.100.203");
  block(client.address);
  const before = await d.balance(client.address);
  const res = await d.payer(client)(`http://desk.test/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await d.sign(client, q) }) });
  const [status, body] = await refusal(res);
  assert.deepEqual([status, body.error, body.detail], [403, "wallet_refused", "This desk does not take work from this wallet. Nothing was recorded or charged."]);
  assert.equal(await d.balance(client.address), before, "nothing was paid");
  assert.equal(d.store.tasks.forQuote(q.quoteId), undefined);
  assert.deepEqual(refusals().at(-1), [client.address, "client", "pay"]);
  block();
});
