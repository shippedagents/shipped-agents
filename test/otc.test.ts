import assert from "node:assert/strict";
import { createDecipheriv, createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { secp256k1 } from "@noble/curves/secp256k1";
import { decodeFunctionData, erc20Abi, hashStruct, keccak256, stringToHex, zeroAddress, type Address, type Hash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { CHAIN_ID, SendError, USDG, type Chains } from "../src/chain.ts";
import { zeniJob as job } from "../src/board/contract.ts";
import { openOtc, otcRequest } from "../src/board/otc.ts";
import { readWant, seaport, seaportDomain, wants } from "../src/board/otc-wire.ts";
import { withBoardLock } from "../src/board/worker.ts";

const digest = (s: string) => keccak256(stringToHex(s));
const now = job.created + 3600;
const buyer = privateKeyToAccount(generatePrivateKey());
const key = secp256k1.utils.randomPrivateKey();
const want = {
  maker: buyer.address, token: job.token, payToken: USDG, qtyWei: job.reward, maxPayPerWholeWei: 241n,
  expiry: BigInt(now + 1500), nonce: BigInt(now), encPubKey: Buffer.from(secp256k1.getPublicKey(key)).toString("hex"),
};
const wantId = hashStruct({ types: wants, primaryType: "Want", data: want });
const domain = { name: "TokyoOTC", version: "1", chainId: CHAIN_ID };
const signature = await buyer.signTypedData({ domain, types: wants, primaryType: "Want", message: want });
const entry = { id: wantId, want, signature };
const offer = { action: "offer", wantId, buyer: buyer.address, price: "0.000236" } as const;
const send = { ...offer, send: true } as const;
const revoke = { action: "revoke", send: true } as const;
const status = { action: "status" } as const;
const book = (rows: unknown[]) => new Response(JSON.stringify(rows, (_, v) => typeof v === "bigint" ? String(v) : v),
  { headers: { "content-type": "application/json" } });

test("the seller only accepts explicit exact terms, defaults to dry runs and never takes remote signing instructions", () => {
  assert.deepEqual(otcRequest.parse(offer), offer);
  for (const change of [
    { send: "true" }, { send: 1 }, { command: "offer" }, { recipient: buyer.address }, { qty: 401 }, { buyer: zeroAddress },
    { price: 0.000236 }, { price: "0" }, { price: "0.000000" }, { price: "0.0002361" }, { price: "1e-4" }, { wantId: "123" },
  ]) assert.equal(otcRequest.safeParse({ ...offer, ...change }).success, false);
  assert.equal(otcRequest.safeParse({ action: "status", send: true }).success, false);
});

test("buy requests must match the pinned ID, buyer, pair, lot, expiry, encryption key, signature and ceiling", async () => {
  const valid = await readWant(offer, now, async () => book([entry]));
  assert.equal(valid.buyerSigned, true);
  assert.equal(valid.total, 94_400n);
  const pinned = await readWant(offer, now, async () => book([{ id: wantId, want }]));
  assert.equal(pinned.buyerSigned, false);
  await assert.rejects(readWant({ ...offer, buyer: job.poster }, now, async () => book([{ id: wantId, want }])));
  for (const rows of [[], [entry, entry], [{ ...entry, signature: digest("bad") }], [{ ...entry, want: { ...want, nonce: 98n } }]]) {
    await assert.rejects(readWant(offer, now, async () => book(rows)));
  }
  for (const change of [
    { token: USDG }, { payToken: job.token }, { maker: job.wallet }, { qtyWei: job.reward - 1n },
    { expiry: BigInt(now + 1801) }, { expiry: BigInt(now + 60) }, { maxPayPerWholeWei: 235n }, { encPubKey: "02" + "ff".repeat(32) },
  ]) {
    const changed = { ...want, ...change };
    const id = hashStruct({ types: wants, primaryType: "Want", data: changed });
    await assert.rejects(readWant({ ...offer, wantId: id }, now, async () => book([{ id, want: changed }])));
  }
  const impostor = privateKeyToAccount(generatePrivateKey());
  const bad = await impostor.signTypedData({ domain, types: wants, primaryType: "Want", message: want });
  await assert.rejects(readWant(offer, now, async () => book([{ ...entry, signature: bad }])), /signature/);
  await assert.rejects(readWant(offer, now, async () => new Response("[]", { headers: { "content-type": "text/plain" } })));
});

function fixture() {
  const db = new DatabaseSync(":memory:");
  const state = {
    hash: digest("block"), at: now, paid: true, state: 3, counter: 1n, status: [false, false, 0n, 0n] as [boolean, boolean, bigint, bigint],
    allowance: 0n, bondAllowance: 0n, balance: job.reward + job.bond, usdg: 1n, nonce: 11,
  };
  const writes: bigint[] = [];
  const posts: Record<string, string>[] = [];
  const signatures: { primaryType: string; domain: object; message: Record<string, unknown> }[] = [];
  const account = {
    address: job.wallet,
    signTypedData: async (message: typeof signatures[number]) => {
      signatures.push(message);
      return "0x" + "12".repeat(65);
    },
  };
  const agent = { id: BigInt(job.agentId), account, row: { kind: "pool", status: "idle" } };
  const flags = { paused: true, rejected: false, lostReceipt: false, active: false, failPost: false, unknown: false, gas: 1n, blocked: [] as Address[] };
  const env = {
    SA_REPORT_BOARD: JSON.stringify({ origin: job.origin, site: "tokyofuturo.xyz", title: "Tokyo Futuro", poster: job.poster,
      rewardMicro: 5_000_000, totalMicro: 5_250_000, maxBondMicro: 250_000, gasWei: "1000000000", modelNanos: 100, names: [job.name] }),
  };
  const ctx = {
    config: { env, chainId: CHAIN_ID, operators: [job.poster], paused: true, dev: false, blockedWallets: flags.blocked, blocked: [] },
    enclave: { mode: "tdx", composeHash: digest("deployment"), sealer: { seal: (v: Buffer) => v, open: (v: Buffer) => v } },
    store: { db, tasks: { forAgent: () => flags.active ? [{ state: "paid", job_id: 1, outcome: null }] : [] } },
    pool: { get: () => agent, all: () => [agent], ready: () => true, rotating: () => false },
    pause: { state: () => flags.paused ? {} : null },
  } as unknown as Parameters<typeof openOtc>[0];
  const chains = {
    chain: { id: CHAIN_ID }, writer: () => ({ chain: { id: CHAIN_ID } }),
    reads: {
      getGasPrice: async () => flags.gas, estimateFeesPerGas: async () => ({ maxFeePerGas: 1n }), getBalance: async () => 10n ** 18n,
      getTransactionCount: async () => state.nonce, estimateGas: async () => 55_000n,
      simulateContract: async () => ({ result: true }),
      waitForTransactionReceipt: async ({ hash }: { hash: Hash }) => ({ status: "success", transactionHash: hash, blockNumber: 89n }),
    },
  } as unknown as Chains;
  function start() {
    return openOtc(ctx, chains, {
      now: () => state.at, identity: async () => digest("identity"),
      read: async () => ({ block: 90n, value: { ...state } }),
      request: async (url, opts) => {
        assert.equal(opts?.redirect, "error");
        if (opts?.method === "GET") return book([entry]);
        assert.equal(String(url), "https://206-189-237-229.sslip.io/otc/v0/wants/" + wantId + "/offers");
        posts.push(JSON.parse(String(opts?.body)));
        if (flags.failPost) throw new Error("untrusted response");
        return Response.json({ ok: true, wantId, seller: job.wallet });
      },
      broadcast: async (_, sender, tx, record) => {
        assert.equal(sender.address, job.wallet);
        assert.equal(tx.to, job.token);
        assert.equal(tx.value, undefined);
        const decoded = decodeFunctionData({ abi: erc20Abi, data: tx.data! });
        assert.equal(decoded.functionName, "approve");
        assert.equal(decoded.args[0], seaport);
        const amount = decoded.args[1] as bigint;
        writes.push(amount);
        const hash = digest(String(writes.length));
        record!(hash, state.nonce);
        if (flags.rejected) throw new SendError("rejected", hash, "refused");
        if (flags.unknown) throw new Error("lost receipt");
        state.nonce++;
        state.allowance = amount;
        if (flags.lostReceipt) throw new Error("receipt unavailable");
        return hash;
      },
    });
  }
  return { db, state, signatures, flags, writes, posts, start, run: start() };
}

test("no approval or signature before payment, return of bond, buyer checks, desk idleness and operator pause", async (t) => {
  const { db, state, flags, run, writes, signatures } = fixture();
  t.after(() => db.close());
  await assert.rejects(withBoardLock(String(job.agentId), () => run(send)), /in progress/);
  state.paid = false;
  await assert.rejects(run(send), /pay the Reader/);
  state.paid = true;
  state.balance--;
  await assert.rejects(run(send), /return the bond/);
  state.balance++;
  state.bondAllowance++;
  await assert.rejects(run(send), /return the bond/);
  state.bondAllowance--;
  state.allowance = job.reward;
  await assert.rejects(run(send), /Revoke/);
  state.allowance = 0n;
  flags.paused = false;
  await assert.rejects(run(send), /Pause/);
  flags.paused = true;
  flags.active = true;
  await assert.rejects(run(send), /Pause/);
  flags.active = false;
  flags.blocked.push(buyer.address);
  await assert.rejects(run(send), /policy/);
  flags.blocked.length = 0;
  flags.gas = 10n ** 12n;
  await assert.rejects(run(send), /gas reserve/);
  assert.equal(signatures.length + writes.length, 0);
});

test("a dry run signs nothing and the sealed order sells only the reward to receive USDG at the Reader", async (t) => {
  const { db, run, signatures, writes, posts, state, start } = fixture();
  t.after(() => db.close());
  assert.equal((await run(offer) as { totalUSDG: string }).totalUSDG, "0.0944");
  assert.equal(writes.length + signatures.length + posts.length, 0);
  const out = await run(send);
  assert.equal(JSON.stringify(out).includes("signature"), false);
  assert.deepEqual(writes, [job.reward]);
  assert.deepEqual(signatures.map((s) => s.primaryType), ["OrderComponents", "Envelope"]);
  assert.deepEqual(signatures[0]!.domain, seaportDomain);
  assert.deepEqual(signatures[1]!.domain, domain);
  const sealed = posts[0]!;
  assert.equal(posts.length, 1);
  const bytes = (k: string) => Buffer.from(sealed[k]!, "hex");
  const shared = secp256k1.getSharedSecret(key, bytes("ephPub"), false);
  const aes = createHash("sha256").update(shared).digest();
  const dec = createDecipheriv("aes-256-gcm", aes, bytes("iv"));
  dec.setAuthTag(bytes("tag"));
  const text = Buffer.concat([dec.update(bytes("ct")), dec.final()]).toString();
  const { order, counter } = JSON.parse(text, (_, v) => v && typeof v === "object" && "$b" in v ? BigInt(v.$b) : v);
  const { totalOriginalConsiderationItems, ...parameters } = order.parameters;
  assert.equal(totalOriginalConsiderationItems, 1n);
  assert.deepEqual({ ...parameters, counter }, signatures[0]!.message);
  assert.equal(parameters.offerer, job.wallet);
  assert.equal(parameters.orderType, 1);
  assert.equal(parameters.endTime, want.expiry);
  assert.equal(parameters.offer.length + parameters.consideration.length, 2);
  assert.equal(parameters.offer[0].token, job.token);
  assert.equal(parameters.offer[0].startAmount, job.reward);
  assert.equal(parameters.consideration[0].token, USDG);
  assert.equal(parameters.consideration[0].recipient, job.wallet);
  assert.equal(parameters.consideration[0].startAmount, 94_400n);
  assert.equal(signatures[1]!.message.ctHash, keccak256(Buffer.concat(["ephPub", "iv", "ct", "tag"].map(bytes))));
  await assert.rejects(start()(send), /already exists/);
  state.status = [true, false, 1n, 4n];
  state.allowance = job.reward * 3n / 4n;
  assert.deepEqual((await run(status) as { offer: { soldZENI: string } }).offer.soldZENI, "100");
  state.at += 1800;
  await run(revoke);
  assert.deepEqual(writes, [job.reward, 0n]);
  await assert.rejects(run(send), /already exists/);
  state.status = [true, false, 1n, 1n];
  const settled = await run(status) as { offer: { state: string; proceedsUSDG: string } };
  assert.equal(settled.offer.state, "filled");
  assert.equal(settled.offer.proceedsUSDG, "0.0944");
});

test("unknown broadcasts and ambiguous POSTs cannot be duplicated after restart", async (t) => {
  const one = fixture();
  const two = fixture();
  t.after(() => { one.db.close(); two.db.close(); });
  one.flags.unknown = true;
  await assert.rejects(one.run(send), /operation stopped/);
  await assert.rejects(one.start()(send), /pending/);
  assert.deepEqual(one.writes, [job.reward]);
  assert.equal(one.signatures.length, 0);
  two.flags.failPost = true;
  await assert.rejects(two.run(send), /operation stopped/);
  await assert.rejects(two.start()(send), /already exists/);
  assert.equal(two.posts.length, 1);
  assert.deepEqual(two.writes, [job.reward]);
  assert.equal(two.signatures.length, 2);
});

test("only a proved rejection frees the approval nonce", async (t) => {
  const { db, flags, writes, run, start } = fixture();
  t.after(() => db.close());
  flags.rejected = true;
  await assert.rejects(run(send), /operation stopped/);
  flags.rejected = false;
  await start()(send);
  assert.deepEqual(writes, [job.reward, job.reward]);
});

test("an approval recovered after a lost receipt can only be used for the same order", async (t) => {
  const { db, flags, writes, run, start } = fixture();
  t.after(() => db.close());
  flags.lostReceipt = true;
  await assert.rejects(run(send), /operation stopped/);
  flags.lostReceipt = false;
  await assert.rejects(start()({ ...send, price: "0.000232" }), /Revoke/);
  await start()(send);
  assert.deepEqual(writes, [job.reward]);
});
