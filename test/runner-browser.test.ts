import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { verifyMessage, verifyTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { manifestSchema, SCREENSHOT_BYTES_MAX, SCREENSHOTS_MAX, SNAPSHOT_CHARS, VIDEO_BYTES_MAX } from "../src/runner/browser.ts";
import { fillRefusal, isCard, isPassword, pressRefusal, selectRefusal, type Field } from "../workroom/browser/conduct.ts";
import { Evidence, LOG_BYTES_MAX, stepName, VIDEOS_MAX } from "../workroom/browser/evidence.ts";
import { budgetOf, hostOf, snapshotOf } from "../workroom/browser/service.ts";
import { answer, BINDING, freshWallet, providerScript, REFUSAL, typedDataRefusal, WALLET_NAME, WALLET_RDNS } from "../workroom/browser/wallet.ts";

/** The browser service's rules and records, without a browser: the wallet, the conduct rules, the evidence and its limits. */
const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "sa-evidence-"));
  dirs.push(dir);
  return dir;
};
const account = privateKeyToAccount(generatePrivateKey());
const ORIGIN = "https://app.example.com";

/** A sign-in message as EIP-712 typed data, in the shape pages send it. */
const signIn = {
  types: { EIP712Domain: [{ name: "name", type: "string" }, { name: "chainId", type: "uint256" }], Login: [{ name: "wallet", type: "address" }, { name: "nonce", type: "uint256" }, { name: "statement", type: "string" }] },
  primaryType: "Login",
  domain: { name: "Example", chainId: 1 },
  message: { wallet: account.address, nonce: "42", statement: "Sign in to Example" },
};

test("the wallet gives its account to a page that asks to connect, and only then, with the events EIP-1193 names", async () => {
  const state = freshWallet();
  const before = await answer(account, state, ORIGIN, "eth_accounts", []);
  assert.deepEqual([before.decision, before.result], ["answered", []]);
  const connected = await answer(account, state, ORIGIN, "eth_requestAccounts", []);
  assert.deepEqual(connected.result, [account.address]);
  assert.deepEqual(connected.events, [{ event: "accountsChanged", data: [account.address] }]);
  assert.equal((await answer(account, state, ORIGIN, "eth_requestAccounts", [])).events, undefined, "no event the second time");
  assert.deepEqual((await answer(account, state, ORIGIN, "eth_accounts", [])).result, [account.address]);
  assert.deepEqual((await answer(account, state, "https://other.example.com", "eth_accounts", [])).result, [], "each origin connects for itself");
});

test("the wallet starts on chain 1 and follows a switch or an added chain, each recorded", async () => {
  const state = freshWallet();
  assert.equal((await answer(account, state, ORIGIN, "eth_chainId", [])).result, "0x1");
  assert.equal((await answer(account, state, ORIGIN, "net_version", [])).result, "1");
  const switched = await answer(account, state, ORIGIN, "wallet_switchEthereumChain", [{ chainId: "0x2105" }]);
  assert.deepEqual([switched.decision, switched.result, switched.detail], ["answered", null, "switched to chain 8453"]);
  assert.deepEqual(switched.events, [{ event: "chainChanged", data: "0x2105" }]);
  const added = await answer(account, state, ORIGIN, "wallet_addEthereumChain", [{ chainId: "0x1237", chainName: "Test chain" }]);
  assert.equal(added.detail, "added and switched to chain 4663");
  assert.equal((await answer(account, state, ORIGIN, "eth_chainId", [])).result, "0x1237");
  assert.equal((await answer(account, state, ORIGIN, "wallet_switchEthereumChain", [{ chainId: "eight" }])).error?.code, -32602);
});

test("personal_sign signs the message, as text or as bytes, with either parameter order, and nothing for another account", async () => {
  const state = freshWallet();
  const text = "Sign in to Example\nNonce: 7";
  const signed = await answer(account, state, ORIGIN, "personal_sign", [text, account.address]);
  assert.deepEqual([signed.decision, signed.detail], ["signed", text]);
  assert.equal(await verifyMessage({ address: account.address, message: text, signature: signed.result as `0x${string}` }), true);
  const hex = `0x${Buffer.from(text).toString("hex")}` as const;
  const asBytes = await answer(account, state, ORIGIN, "personal_sign", [account.address.toLowerCase(), hex]);
  assert.equal(asBytes.detail, text, "the bytes shown as the text they are");
  assert.equal(await verifyMessage({ address: account.address, message: { raw: hex }, signature: asBytes.result as `0x${string}` }), true);
  const other = await answer(account, state, ORIGIN, "personal_sign", [text, "0x0000000000000000000000000000000000000001"]);
  assert.equal(other.error?.code, 4100);
  assert.equal(other.decision, "refused");
});

test("typed data that signs a sign-in is signed; a permit, an order or anything naming a spender is refused", async () => {
  const state = freshWallet();
  const signed = await answer(account, state, ORIGIN, "eth_signTypedData_v4", [account.address, JSON.stringify(signIn)]);
  assert.equal(signed.decision, "signed", signed.detail);
  const { EIP712Domain: _domain, ...types } = signIn.types;
  assert.equal(await verifyTypedData({ address: account.address, domain: signIn.domain, types, primaryType: "Login", message: { ...signIn.message, nonce: 42n }, signature: signed.result as `0x${string}` }), true);
  const refusals = [
    { ...signIn, primaryType: "Permit", types: { Permit: [{ name: "owner", type: "address" }] } },
    { ...signIn, primaryType: "PermitSingle", types: { PermitSingle: [{ name: "details", type: "PermitDetails" }], PermitDetails: [{ name: "token", type: "address" }] } },
    { ...signIn, primaryType: "Login", types: { Login: [{ name: "inner", type: "PermitBatchTransferFrom" }], PermitBatchTransferFrom: [{ name: "nonce", type: "uint256" }] } },
    { ...signIn, primaryType: "OrderComponents", types: { OrderComponents: [{ name: "offerer", type: "address" }] } },
    { ...signIn, primaryType: "Order", types: { Order: [{ name: "maker", type: "address" }] } },
    { ...signIn, primaryType: "Approval", types: { Approval: [{ name: "Spender", type: "address" }] } },
  ];
  for (const data of refusals) {
    assert.ok(typedDataRefusal(data), data.primaryType);
    const refused = await answer(account, state, ORIGIN, "eth_signTypedData_v4", [account.address, data]);
    assert.deepEqual([refused.decision, refused.error], ["refused", { code: 4001, message: REFUSAL }], data.primaryType);
  }
  assert.equal(typedDataRefusal(signIn), null);
  assert.equal((await answer(account, state, ORIGIN, "eth_signTypedData_v4", [account.address, "{not json"])).error?.code, -32602);
});

test("everything that moves value is refused with 4001 and the wallet's words; anything else it does not know, with 4200", async () => {
  const state = freshWallet();
  for (const method of ["eth_sendTransaction", "eth_signTransaction", "eth_sendRawTransaction", "wallet_sendCalls", "eth_sign"]) {
    const refused = await answer(account, state, ORIGIN, method, [{}]);
    assert.deepEqual([refused.decision, refused.error], ["refused", { code: 4001, message: "The Shipped test wallet signs sign-in messages only." }], method);
  }
  const unknown = await answer(account, state, ORIGIN, "eth_getBalance", [account.address, "latest"]);
  assert.deepEqual(unknown.error, { code: 4200, message: "The Shipped test wallet does not support eth_getBalance." });
});

test("the provider in the page hands each call to the binding, emits its events, throws EIP-1193 errors, and announces itself by EIP-6963", async () => {
  const listeners = new Map<string, ((event: unknown) => void)[]>();
  const announced: { info: Record<string, string>; provider: unknown }[] = [];
  const calls: unknown[] = [];
  const window: Record<string, unknown> = {
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, [...(listeners.get(type) ?? []), listener]),
    dispatchEvent: (event: { type: string; detail: { info: Record<string, string>; provider: unknown } }) => {
      if (event.type === "eip6963:announceProvider") announced.push(event.detail);
      return true;
    },
    [BINDING]: async (call: { method: string }) => {
      calls.push(call);
      if (call.method === "eth_requestAccounts") return { result: [account.address], events: [{ event: "accountsChanged", data: [account.address] }] };
      return { error: { code: 4001, message: REFUSAL } };
    },
  };
  class CustomEvent {
    type: string;
    detail: unknown;
    constructor(type: string, init: { detail: unknown }) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  runInNewContext(providerScript("6f0b8a4e-2a2b-4c43-9c1e-1d6d8f8a7b10"), { window, CustomEvent, setTimeout });
  const provider = window.ethereum as { request: (args: unknown) => Promise<unknown>; on: (event: string, listener: (data: unknown) => void) => void; selectedAddress: string | null; isShippedTestWallet: boolean };
  assert.equal(provider.isShippedTestWallet, true);
  assert.equal(announced.length, 1);
  assert.equal(announced[0]!.info.name, WALLET_NAME);
  assert.equal(announced[0]!.info.rdns, WALLET_RDNS);
  assert.match(announced[0]!.info.icon!, /^data:image\/svg\+xml;base64,/);
  for (const listener of listeners.get("eip6963:requestProvider") ?? []) listener({});
  assert.equal(announced.length, 2, "announced again on request");
  const changed: unknown[] = [];
  provider.on("accountsChanged", (accounts) => changed.push(accounts));
  assert.deepEqual(await provider.request({ method: "eth_requestAccounts" }), [account.address]);
  assert.deepEqual(changed, [[account.address]]);
  assert.equal(provider.selectedAddress, account.address);
  await assert.rejects(provider.request({ method: "eth_sendTransaction", params: [{}] }), (e: { code: number; message: string }) => e.code === 4001 && e.message === REFUSAL);
  // The calls were made in the page's realm, so they are compared as the JSON the binding gets.
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ method: "eth_requestAccounts", params: [] }, { method: "eth_sendTransaction", params: [{}] }]);
});

const field = (overrides: Partial<Field>): Field => ({ tag: "input", type: "text", autocomplete: "", name: "", id: "", ...overrides });

test("the conduct rules read a field by its attributes: password fields, card fields, and what may go into each", () => {
  assert.equal(isPassword(field({ type: "password" })), true);
  assert.equal(isPassword(field({ autocomplete: "section-login current-password" })), true);
  assert.equal(isPassword(field({ tag: "textarea", type: "password" })), false);
  for (const card of [field({ autocomplete: "cc-number" }), field({ autocomplete: "billing cc-exp-month" }), field({ autocomplete: "cc-csc" }), field({ name: "cardNumber" }), field({ id: "cc-num" }), field({ name: "card_expiry" }), field({ name: "cvc" }), field({ id: "securityCode" }), field({ name: "exp-mmyy" })]) assert.equal(isCard(card), true, JSON.stringify(card));
  for (const other of [field({ name: "email" }), field({ name: "expires_in" }), field({ name: "discount" }), field({ id: "cardholder-name" })]) assert.equal(isCard(other), false, JSON.stringify(other));
  assert.match(fillRefusal(field({ type: "password" }), "text") ?? "", /password field/);
  assert.equal(fillRefusal(field({ type: "password" }), "secret"), null);
  assert.match(fillRefusal(field({ type: "email" }), "secret") ?? "", /only into a password field/);
  assert.match(fillRefusal(field({ autocomplete: "cc-number", type: "password" }), "secret") ?? "", /card details/);
  assert.equal(fillRefusal(field({ type: "email" }), "text"), null);
  assert.match(selectRefusal(field({ tag: "select", autocomplete: "cc-exp-year" })) ?? "", /card details/);
  assert.match(pressRefusal(field({ type: "password" }), "a") ?? "", /password field/);
  assert.equal(pressRefusal(field({ type: "password" }), "Enter"), null, "a key that types nothing");
  assert.equal(pressRefusal(null, "a"), null);
});

test("steps are named by session and a three-digit step, and actions split their time with their evidence", () => {
  assert.equal(stepName("home", 1), "home-001.png");
  assert.equal(stepName("home", 1234), "home-1234.png");
  assert.deepEqual(budgetOf(30_000), { action: 20_000, evidence: 10_000 });
  assert.deepEqual(budgetOf(4_000), { action: 2_000, evidence: 2_000 });
  assert.equal(hostOf("https://App.example.com:8443/x"), "app.example.com");
  assert.equal(hostOf("file:///etc/passwd"), null);
  assert.equal(hostOf("javascript:alert(1)"), null);
  const long = "y".repeat(SNAPSHOT_CHARS + 50);
  assert.ok(snapshotOf(long).length <= SNAPSHOT_CHARS + 200);
  assert.match(snapshotOf(long), /\[cut at 24000 characters\]$/);
});

test("evidence keeps a screenshot within its limits, counts what it drops, and lists every file in the manifest with its hash", () => {
  const dir = folder();
  const evidence = new Evidence(dir);
  const png = Buffer.from("not really a png");
  const kept = evidence.screenshot("home", 1, png);
  assert.deepEqual(kept, { name: "home-001.png", bytes: png.length, sha256: createHash("sha256").update(png).digest("hex"), kind: "screenshot", session: "home", step: 1 });
  assert.equal(evidence.screenshot("home", 2, Buffer.alloc(SCREENSHOT_BYTES_MAX + 1)), null);
  assert.equal(evidence.screenshot("home", 3, null), null);
  assert.deepEqual(evidence.dropped, { screenshots: 2, videos: 0 });
  evidence.log({ kind: "action", action: "look" });
  const manifest = manifestSchema.parse(evidence.manifest("0x00000000000000000000000000000000000000aa"));
  assert.deepEqual(manifest.files.map((f) => f.name), ["home-001.png", "browser.jsonl"]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")), manifest);
  assert.equal(manifest.files[1]!.sha256, createHash("sha256").update(readFileSync(join(dir, "browser.jsonl"))).digest("hex"));
});

test("past 400 screenshots none is kept; a video over its limit is dropped, and a session's later videos are numbered", () => {
  const evidence = new Evidence(folder());
  for (let step = 1; step <= SCREENSHOTS_MAX; step++) assert.ok(evidence.screenshot("s", step, Buffer.from("x")));
  assert.equal(evidence.screenshotRoom(), 0);
  assert.equal(evidence.screenshot("s", SCREENSHOTS_MAX + 1, Buffer.from("x")), null);
  assert.equal(evidence.dropped.screenshots, 1);
  const source = folder();
  const small = join(source, "small.webm");
  writeFileSync(small, "webm");
  assert.equal(evidence.video("s", small)?.name, "s.webm");
  assert.equal(evidence.video("s", small)?.name, "s.2.webm");
  const huge = join(source, "huge.webm");
  writeFileSync(huge, "");
  truncateSync(huge, VIDEO_BYTES_MAX + 1);
  assert.equal(evidence.video("t", huge), null);
  for (let n = 3; n <= VIDEOS_MAX; n++) assert.ok(evidence.video("s", small));
  assert.equal(evidence.video("u", small), null, "the manifest has room for so many videos");
  assert.deepEqual(evidence.dropped, { screenshots: 1, videos: 2 });
  manifestSchema.parse(evidence.manifest(null));
});

test("the evidence log stops at its limit with a line that says so", () => {
  const dir = folder();
  const evidence = new Evidence(dir);
  const line = { kind: "console", text: "z".repeat(10_000) };
  for (let i = 0; i < LOG_BYTES_MAX / 10_000 + 10; i++) evidence.log(line);
  const log = readFileSync(join(dir, "browser.jsonl"), "utf8");
  assert.ok(Buffer.byteLength(log) <= LOG_BYTES_MAX);
  assert.equal(JSON.parse(log.trim().split("\n").at(-1)!).kind, "full");
});
