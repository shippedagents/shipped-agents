import { test } from "node:test";
import assert from "node:assert/strict";
import { configWith, DEV_PRICES, loadConfig, publicView, taskModelNanos } from "../src/config.ts";
import { emailSettings } from "../src/email.ts";
import { workerSettings } from "../src/worker.ts";
import { USDG } from "../src/chain.ts";

const load = (env: Record<string, string>) => () => loadConfig({ ...DEV_PRICES, ...env });
const dev = (env: Record<string, string>) => load({ SA_DEV: "1", ...env });
const rule = { chainId: 4663, asset: USDG, symbol: "USDG", decimals: 6, perPayment: "5000000", perJob: "20000000", perDay: "50000000" };
const caps = (rules: unknown) => load({ SA_CAPS: typeof rules === "string" ? rules : JSON.stringify(rules) });

test("SA_PUBLIC_URL is an https URL, and plain http only in development mode", () => {
  assert.equal(load({ SA_PUBLIC_URL: "https://desk.example.com/" })().publicUrl, "https://desk.example.com");
  assert.equal(dev({ SA_PUBLIC_URL: "http://127.0.0.1:8642" })().publicUrl, "http://127.0.0.1:8642");
  for (const value of ["http://desk.example.com", "desk.example.com", "https://", "ftp://desk.example.com"]) {
    assert.throws(load({ SA_PUBLIC_URL: value }), /^Error: SA_PUBLIC_URL is the desk's https address, such as https:\/\/desk\.shippedagents\.com\. Plain http is for development mode only\.$/, value);
  }
  assert.throws(dev({ SA_PUBLIC_URL: "localhost:8642" }), /^Error: SA_PUBLIC_URL is the desk's address, an http or https URL/);
});

test("SA_PUBLIC_URL has one spelling, the one the client signs: no trailing slashes, user name, query or fragment", () => {
  assert.equal(load({ SA_PUBLIC_URL: "https://desk.example.com//" })().publicUrl, "https://desk.example.com");
  assert.equal(load({ SA_PUBLIC_URL: "https://gateway.example/desk-a///" })().publicUrl, "https://gateway.example/desk-a");
  for (const value of ["https://desk.example.com/?v=1", "https://desk.example.com?", "https://desk.example.com/#top", "https://ops@desk.example.com", "https://:secret@desk.example.com"]) {
    assert.throws(load({ SA_PUBLIC_URL: value }), /^Error: SA_PUBLIC_URL is the desk's address alone, such as https:\/\/desk\.shippedagents\.com or https:\/\/gateway\.example\/desk, with no user name, query or fragment\.$/, value);
  }
});

test("a desk that offers Shipped's council is named in the spelling the council takes, or does not start", () => {
  const council = (url: string) => load({ SA_PUBLIC_URL: url, SA_COUNCIL_READS_STEP_ONE: "1" });
  assert.equal(council("https://desk.shippedagents.com/")().publicUrl, "https://desk.shippedagents.com");
  assert.equal(council("https://gateway.example/desk-a")().publicUrl, "https://gateway.example/desk-a");
  for (const [written, usual] of [
    ["https://Desk.ShippedAgents.com", "https://desk.shippedagents.com"],
    ["https://desk.shippedagents.com:443", "https://desk.shippedagents.com"],
    ["https://bücher.example", "https://xn--bcher-kva.example"],
    ["https://desk.shippedagents.com.", "https://desk.shippedagents.com"],
    ["https://gateway.example/a/../desk", "https://gateway.example/desk"],
    ["https://gateway.example/./desk", "https://gateway.example/desk"],
  ] as [string, string][]) {
    assert.throws(council(written), { message: `With SA_COUNCIL_READS_STEP_ONE=1, SA_PUBLIC_URL is spelled as Shipped's council names the desk: ${usual}. That is a lower-case host, its xn-- form for a Unicode domain, no default port, no trailing dot and no "." or ".." in the path.` }, written);
    assert.equal(load({ SA_PUBLIC_URL: written })().publicUrl, written.replace(/\/+$/, ""), "without the council, as before");
  }
});

test("SA_BOND_DAY may not be below one bond on the largest job, and unset leaves the day to the caps", () => {
  const big = { ...DEV_PRICES, SA_PRICE_JOB_MAX: "1500" };
  assert.equal(loadConfig(big).bondDay, null);
  assert.equal(loadConfig({ ...big, SA_BOND_DAY: "300" }).bondDay, 300_000_000n);
  assert.equal(loadConfig({ ...big, SA_BOND_DAY: "150" }).bondDay, 150_000_000n, "one largest bond is enough");
  assert.throws(() => loadConfig({ ...big, SA_BOND_DAY: "149.99" }), { message: "SA_BOND_DAY is 149.99 USDG, below the 150 USDG bond on the largest job this desk quotes (SA_PRICE_JOB_MAX times SA_WORKER_BOND_BPS), so the agent could never take that job. Set it to at least 150 USDG, or leave it unset for the USDG day cap or one such bond, whichever is more." });
});

test("SA_TOPUP_MIN may not be above SA_TOPUP_MAX", () => {
  assert.equal(load({ SA_TOPUP_MIN: "5", SA_TOPUP_MAX: "5" })().seats.topupMin, 5_000_000n);
  assert.throws(load({ SA_TOPUP_MIN: "600" }), /^Error: SA_TOPUP_MIN is above SA_TOPUP_MAX, so no top-up could be ordered\.$/, "against the default maximum of 500");
  assert.throws(load({ SA_TOPUP_MIN: "10", SA_TOPUP_MAX: "5" }), /SA_TOPUP_MIN is above SA_TOPUP_MAX/);
});

test("SA_CAPS is a JSON array of rules of the documented shape, and says what is wrong with one that is not", () => {
  assert.deepEqual(caps([rule, { ...rule, perPayment: 1, perJob: 2, perDay: 3 }])().caps.map((c) => c.perPayment), [5_000_000n, 1n]);
  const shape = "a JSON array of spending rules, each with chainId, asset, symbol, decimals, perPayment, perJob, perDay";
  assert.throws(caps("[{chainId: 4663}]"), new RegExp(`^Error: SA_CAPS is not JSON\\. It is ${shape}\\.$`));
  assert.throws(caps(rule), new RegExp(`^Error: SA_CAPS is ${shape}\\.$`), "one rule, not in an array");
  assert.throws(caps([rule, "USDG"]), /^Error: SA_CAPS rule 2 is not an object\./);
  assert.throws(caps([{ ...rule, perpayment: "1" }]), /^Error: SA_CAPS rule 1 has no field "perpayment": its fields are chainId, asset, symbol, decimals, perPayment, perJob, perDay\.$/);
  const { perDay: _perDay, ...noDay } = rule;
  assert.throws(caps([noDay]), /^Error: SA_CAPS rule 1 has no perDay\.$/);
  assert.throws(caps([{ ...rule, chainId: "4663" }]), /^Error: SA_CAPS rule 1: chainId is a chain id, a whole number\.$/);
  assert.throws(caps([{ ...rule, asset: "0x1234" }]), /^Error: SA_CAPS rule 1: asset is not an address\.$/);
  assert.throws(caps([{ ...rule, symbol: "" }]), /^Error: SA_CAPS rule 1: symbol is the token's symbol/);
  assert.throws(caps([{ ...rule, decimals: 6.5 }]), /^Error: SA_CAPS rule 1: decimals is a whole number\.$/);
  for (const perJob of ["5 USDG", "-1", 1.5, null]) assert.throws(caps([{ ...rule, perJob }]), /^Error: SA_CAPS rule 1: perJob is a whole number of the asset's smallest unit, such as "5000000"\.$/, String(perJob));
});

test("SA_LIMITS is a JSON object of the limits it replaces, and a misspelt field is refused rather than left at its default", () => {
  assert.equal(load({ SA_LIMITS: '{"openQuotes": 3, "quoteIp": {"burst": 5}}' })().limits.quoteIp.burst, 5);
  assert.throws(load({ SA_LIMITS: "{openQuotes: 3}" }), /^Error: SA_LIMITS is not JSON\. It is an object whose fields replace the defaults: ip, quoteIp, quoteClient, briefIp, briefClient, briefAll, redeemIp, redeemWallet, keyIp and keyClient as \{ burst, perMinute \}, openQuotes and silences\.$/);
  assert.throws(load({ SA_LIMITS: "[3]" }), /^Error: SA_LIMITS is an object whose fields replace the defaults/);
  assert.throws(load({ SA_LIMITS: '{"openquotes": 3}' }), /^Error: SA_LIMITS has no field "openquotes": its fields are ip, quoteIp, quoteClient, briefIp, briefClient, briefAll, redeemIp, redeemWallet, keyIp, keyClient, openQuotes, silences\.$/);
  assert.throws(load({ SA_LIMITS: '{"ip": {"burst": 5, "perminute": 1}}' }), /^Error: SA_LIMITS\.ip has no field "perminute": its fields are burst, perMinute\.$/);
  assert.throws(load({ SA_LIMITS: '{"ip": 5}' }), /^Error: SA_LIMITS\.ip is \{ burst, perMinute \}\.$/);
});

test("SA_IDLE_SEATS can prepare seats for more than one team", () => {
  for (const seats of [0, 100, 101, 1000]) assert.equal(load({ SA_IDLE_SEATS: String(seats) })().idleSeats, seats);
  for (const value of ["-1", "1.5", "1001", "many"]) assert.throws(load({ SA_IDLE_SEATS: value }), /^Error: SA_IDLE_SEATS is a whole number from 0 to 1000\.$/);
});

test("SA_MAX_SEATS caps all non-retired seats, including ones already hired", () => {
  assert.equal(load({})().maxSeats, null);
  assert.equal(load({ SA_MAX_SEATS: "5" })().maxSeats, 5);
  assert.equal(load({ SA_MAX_SEATS: "0" })().maxSeats, 0);
  for (const value of ["-1", "1.5", "1001", "many"]) assert.throws(load({ SA_MAX_SEATS: value }), /^Error: SA_MAX_SEATS is a whole number from 0 to 1000\.$/);
});

test("a bounded desk must cover a full request and publishes the minimum allowance including markup", () => {
  const options = { SA_TASK_MODEL_CAP: "12", SA_SEAT_MODEL_CAP: "8", SA_USAGE_MARKUP_BPS: "1000" };
  assert.equal(publicView(load(options)()).seats.modelReserve, "5590112");
  assert.equal(publicView(load({})()).seats.modelReserve, undefined);
  assert.throws(load({ ...options, SA_SEAT_MODEL_CAP: "5.09" }), /SA_SEAT_MODEL_CAP/);
  assert.throws(load({ ...options, SA_TASK_MODEL_CAP: "0.01" }), /SA_TASK_MODEL_CAP/);
  assert.throws(load({ ...options, SA_MODEL: "unpriced" }), /No price/);
  assert.throws(load({ ...options, SA_REPORT_READING: "1" }), /SA_REPORT_READING/);
});

test("the job timing settings are bounded, and each message names its setting", () => {
  assert.equal(load({ SA_REVIEW_WINDOW: "2592000" })().reviewWindow, 2_592_000);
  for (const value of ["3599", "2592001"]) assert.throws(load({ SA_REVIEW_WINDOW: value }), /^Error: SA_REVIEW_WINDOW is a whole number from 3600 to 2592000\.$/, value);
  assert.throws(load({ SA_DEADLINE_MARGIN_SECONDS: "3600", SA_MIN_WORK_SECONDS: "7200" }), /^Error: SA_DEADLINE_MARGIN_SECONDS is a whole number from 60 to 3599\.$/);
  assert.throws(load({ SA_MIN_WORK_SECONDS: "604801" }), /^Error: SA_MIN_WORK_SECONDS is a whole number from 1 to 604800\.$/);
  assert.throws(load({ SA_MIN_WORK_SECONDS: "900" }), /^Error: SA_MIN_WORK_SECONDS is 900, and it has to be at least 1260: SA_DEADLINE_MARGIN_SECONDS \(900\) plus SA_FUND_BY_GRACE_SECONDS \(60\) plus 300 seconds/, "as before");
  // A payment seen at the end of the grace has the bond posted then: the least work time leaves a run after it.
  assert.throws(load({ SA_DEADLINE_MARGIN_SECONDS: "3000", SA_MIN_WORK_SECONDS: "3001", SA_FUND_BY_GRACE_SECONDS: "600" }), /^Error: SA_MIN_WORK_SECONDS is 3001, and it has to be at least 3900: SA_DEADLINE_MARGIN_SECONDS \(3000\) plus SA_FUND_BY_GRACE_SECONDS \(600\) plus 300 seconds, so a job funded at the last moment still leaves its agent time to work\.$/);
  assert.equal(load({ SA_DEADLINE_MARGIN_SECONDS: "3000", SA_MIN_WORK_SECONDS: "3900", SA_FUND_BY_GRACE_SECONDS: "600" })().minWorkSeconds, 3_900);
  // Every margin the setting allows boots with the default least work time, which rises to meet it.
  assert.equal(load({ SA_DEADLINE_MARGIN_SECONDS: "3599" })().minWorkSeconds, 3_959);
  assert.equal(load({ SA_DEADLINE_MARGIN_SECONDS: "1620" })().minWorkSeconds, 1_980);
  assert.throws(() => workerSettings({ SA_TASK_MAX_SECONDS: "86401" }), /^Error: SA_TASK_MAX_SECONDS is a whole number from 300 to 86400\.$/);
  assert.throws(() => workerSettings({ SA_DEADLINE_MARGIN_SECONDS: "3600" }), /^Error: SA_DEADLINE_MARGIN_SECONDS is a whole number from 60 to 3599\.$/);
  assert.deepEqual([workerSettings({}).maxSeconds, workerSettings({}).margin], [7_200, 900], "the defaults are unchanged");
});

test("the port, the model turns, the shutdown wait, the seat timings and the mail a seat sends have upper bounds, each failing at boot by name", () => {
  const bounds: [string, number][] = [["SA_PORT", 65_535], ["SA_MAX_ITERATIONS", 200], ["SA_SHUTDOWN_GRACE", 300], ["SA_SEAT_GRACE", 2_592_000], ["SA_SEAT_RENEW_WINDOW", 2_592_000], ["SA_SEAT_RELEASE_EVERY", 2_592_000]];
  for (const [key, max] of bounds) {
    assert.doesNotThrow(load({ [key]: String(max) }), key);
    assert.throws(load({ [key]: String(max + 1) }), new RegExp(`^Error: ${key} is a whole number from \\d+ to ${max}\\.$`), key);
  }
  assert.equal(emailSettings({ SA_EMAIL_PER_DAY: "100" }).perDay, 100);
  assert.throws(() => emailSettings({ SA_EMAIL_PER_DAY: "101" }), /^Error: SA_EMAIL_PER_DAY is a whole number from 1 to 100\.$/);
  const defaults = load({})();
  assert.deepEqual([defaults.port, defaults.model.maxIterations, defaults.shutdownGrace, defaults.seats.grace, defaults.seats.renewWindow, defaults.seats.releaseEvery, emailSettings({}).perDay], [8080, 40, 30, 604_800, 604_800, 604_800, 20], "the defaults are unchanged");
});

test("the grace for a payment seen after its job's fund-by time is a bounded setting, a minute by default, and served", () => {
  assert.equal(load({})().fundByGrace, 60);
  assert.equal(load({ SA_FUND_BY_GRACE_SECONDS: "120" })().fundByGrace, 120);
  assert.equal(publicView(load({ SA_FUND_BY_GRACE_SECONDS: "120" })()).fundByGrace, 120, "clients read it at /v1/config");
  for (const value of ["19", "601"]) assert.throws(load({ SA_FUND_BY_GRACE_SECONDS: value }), /^Error: SA_FUND_BY_GRACE_SECONDS is a whole number from 20 to 600\.$/, value);
});

test("a config keeps the settings it was loaded from, and no spread or JSON of it carries them", () => {
  const env = { ...DEV_PRICES, SA_TASK_MAX_SECONDS: "600", MARKER_SETTING: "kept-out-of-copies" };
  const config = loadConfig(env);
  assert.equal(config.env, env, "the desk reads its other settings from here");
  assert.equal(Object.keys(config).includes("env"), false);
  assert.equal("env" in { ...config }, false, "a spread leaves it behind");
  const json = JSON.stringify(config, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value));
  assert.equal(json.includes("kept-out-of-copies"), false, "and so does JSON");
  assert.equal(json.includes('"env"'), false);
  assert.equal(workerSettings(config.env).maxSeconds, 600);
  const copy = configWith(config, { dev: true });
  assert.equal(copy.dev, true);
  assert.equal(copy.env, env, "configWith keeps them");
  assert.equal(Object.keys(copy).includes("env"), false, "and keeps them out of a further copy too");
});

test("SA_SIGN_DOMAINS lists the domains agents sign typed data under and the message types each signs, none by default, and a malformed one stops the desk", () => {
  const salt = `0x${"ab".repeat(32)}`;
  const types = { Mail: "Mail(Person from,string body)Person(address wallet,string name)" };
  const domain = { name: "Sample Record", version: "1", salt, types };
  const domains = (value: unknown) => load({ SA_SIGN_DOMAINS: typeof value === "string" ? value : JSON.stringify(value) });
  for (const env of [{}, { SA_SIGN_DOMAINS: "" }, { SA_SIGN_DOMAINS: "[]" }] as Record<string, string>[]) assert.deepEqual(load(env)().signDomains, [], JSON.stringify(env));
  const [read] = domains([{ ...domain, salt: salt.toUpperCase().replace("0X", "0x") }])().signDomains;
  assert.deepEqual([read!.name, read!.version, read!.salt], ["Sample Record", "1", salt], "the salt kept in lower case");
  assert.deepEqual(read!.types.Mail, { encodeType: types.Mail, structs: { Mail: [{ name: "from", type: "Person" }, { name: "body", type: "string" }], Person: [{ name: "wallet", type: "address" }, { name: "name", type: "string" }] } });
  const shape = "a JSON array of EIP-712 domains, each with exactly name, version, salt, types";
  assert.throws(domains("[{name: 1}]"), { message: `SA_SIGN_DOMAINS is not JSON. It is ${shape}.` });
  assert.throws(domains(domain), { message: `SA_SIGN_DOMAINS is ${shape}.` }, "one domain, not in an array");
  assert.throws(domains([domain, "Sample Record"]), { message: `SA_SIGN_DOMAINS domain 2 is not an object. SA_SIGN_DOMAINS is ${shape}.` });
  for (const bound of ["chainId", "verifyingContract"]) {
    assert.throws(domains([{ ...domain, [bound]: 1 }]), { message: `SA_SIGN_DOMAINS domain 1 has ${bound}. Agents never sign under a domain bound to a chain or a contract: those are the domains of permits, transfer authorizations, Safe transactions and orders.` });
  }
  assert.throws(domains([{ ...domain, purpose: "forecasts" }]), { message: 'SA_SIGN_DOMAINS domain 1 has no field "purpose": its fields are name, version, salt, types.' });
  const { salt: _salt, ...saltless } = domain;
  assert.throws(domains([saltless]), { message: "SA_SIGN_DOMAINS domain 1 has no salt." });
  const { types: _types, ...typeless } = domain;
  assert.throws(domains([typeless]), { message: "SA_SIGN_DOMAINS domain 1 has no types." });
  assert.throws(domains([{ ...domain, name: " " }]), /^Error: SA_SIGN_DOMAINS domain 1: name is the domain's name/);
  assert.throws(domains([{ ...domain, version: 1 }]), /^Error: SA_SIGN_DOMAINS domain 1: version is the domain's version/);
  for (const bad of [salt.slice(0, -2), salt.slice(2), `0x${"zz".repeat(32)}`, 7]) assert.throws(domains([{ ...domain, salt: bad }]), { message: "SA_SIGN_DOMAINS domain 1: salt is 32 bytes in hex, 0x and 64 hex characters." }, String(bad));
  for (const empty of [{}, [], "Mail(string body)"]) assert.throws(domains([{ ...domain, types: empty }]), /^Error: SA_SIGN_DOMAINS domain 1: types maps each message type the domain signs to its EIP-712 type string/, JSON.stringify(empty));
  // Each type string is exactly the one a verifier hashes for its primary type.
  for (const [text, why] of [
    [5, "it is not a string"],
    ["Mail(string body)", "it starts with Mail, not Letter"],
    ["Letter(string body", "from character 1 it is not a struct written Name(type name,type name)"],
    ["Letter(string body) ", "from character 20 it is not a struct written Name(type name,type name)"],
    ["Letter(string  body)", 'Letter has the member "string  body", which is not "type name"'],
    ["Letter(string body,uint256 body)", "Letter has two members named body"],
    ["Letter(uint body)", "Letter.body has type uint, which is neither a sized Solidity type nor a struct it defines"],
    ["Letter(Person to)", "Letter.to has type Person, which is neither a sized Solidity type nor a struct it defines"],
    ["Letter(Person to)Person(address wallet)Stamp(uint8 n)", "it defines Stamp, which Letter does not use"],
    ["Letter(Stamp s,Person to)Stamp(uint8 n)Person(address wallet)", "the structs after Letter are not in alphabetical order, Person, Stamp"],
    ["Letter(Person to)Person(address wallet)Person(address wallet)", "it defines Person twice"],
  ] as [unknown, string][]) {
    assert.throws(domains([{ ...domain, types: { Letter: text } }]), { message: `SA_SIGN_DOMAINS domain 1: types.Letter is not Letter's EIP-712 type string: ${why}.` }, String(text));
  }
  assert.throws(domains([domain, { ...domain, salt: salt.toUpperCase().replace("0X", "0x"), types: { Note: "Note(string body)" } }]), { message: "SA_SIGN_DOMAINS domain 2 is listed already: list every message type of a domain in its one entry." });
});

test("metered runs may have a smaller model allowance and their own admission limit", () => {
  const options = {
    SA_MODEL: "claude-sonnet-5-5", SA_MAX_TOKENS_PER_TURN: "8192", SA_TASK_MODEL_CAP: "12.5",
    SA_PRICE_RUN_MINUTE: "0.1", SA_RUN_LIMIT: "10", SA_RUN_MODEL_CAP: "1", SA_RUN_PAYOUT: "agent", SA_CAPS: "[]",
  };
  const config = load(options)();
  assert.equal(config.runLimit, 10);
  assert.equal(config.runMeter?.apiMax, undefined);
  const fixed = { product: "run", price: { amount: "25000000" } };
  assert.equal(taskModelNanos(config, fixed), 12_500_000_000);
  assert.equal(taskModelNanos(config, { ...fixed, meter: { minutes: 8 } }), 1_000_000_000);
  for (const limit of ["0", "", "-1", "1.5", "9007199254740992"]) {
    assert.throws(load({ ...options, SA_RUN_LIMIT: limit }), /SA_RUN_LIMIT/);
  }
  assert.throws(load({ SA_RUN_LIMIT: "10" }), /SA_PRICE_RUN_MINUTE/);
  assert.throws(load({ ...options, SA_RUN_PILOT: USDG }), /SA_RUN_PILOT/);
  assert.throws(load({ SA_PRICE_RUN_MINUTE: "0.1", SA_RUN_MODEL_CAP: "1" }), /SA_TASK_MODEL_CAP/);
  for (const cap of ["0", "0.01", "12.500001"]) {
    assert.throws(load({ ...options, SA_RUN_MODEL_CAP: cap }), /SA_RUN_MODEL_CAP/);
  }
});

test("Grok QA launches are on unless SA_GROK_LAUNCHES is 0", () => {
  assert.equal(dev({})().grokLaunches, true);
  assert.equal(dev({ SA_GROK_LAUNCHES: "1" })().grokLaunches, true);
  assert.equal(dev({ SA_GROK_LAUNCHES: "0" })().grokLaunches, false);
  for (const value of ["off", "false", ""]) assert.throws(dev({ SA_GROK_LAUNCHES: value }), /SA_GROK_LAUNCHES/);
});
