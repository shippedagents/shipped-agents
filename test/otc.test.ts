import assert from "node:assert/strict";
import { createDecipheriv, createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { secp256k1 } from "@noble/curves/secp256k1";
import { decodeFunctionData, erc20Abi, hashStruct, keccak256, stringToHex, zeroAddress, zeroHash, type Address, type Hash, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { CHAIN_ID, SendError, USDG, type Chains } from "../src/chain.ts";
import { board, zeniJob as job } from "../src/board/contract.ts";
import { manualBoard } from "../src/board/manual.ts";
import { openOtc, otcRequest, sample } from "../src/board/otc.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { spendingNow } from "../src/gas.ts";
import { opsRoutes } from "../src/operator.ts";
import { readWant, seaport, seaportDomain, wants } from "../src/board/otc-wire.ts";
import { withBoardLock } from "../src/board/worker.ts";

const digest = (s: string) => keccak256(stringToHex(s));
/** The buyer's order book, as SA_OTC_URL names it inside SA_PINNED. */
const BOOK = "https://otc.example.test/otc/v0/wants";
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
  const valid = await readWant(offer, now, async () => book([entry]), BOOK);
  assert.equal(valid.buyerSigned, true);
  assert.equal(valid.total, 94_400n);
  const pinned = await readWant(offer, now, async () => book([{ id: wantId, want }]), BOOK);
  assert.equal(pinned.buyerSigned, false);
  await assert.rejects(readWant({ ...offer, buyer: job.poster }, now, async () => book([{ id: wantId, want }]), BOOK));
  for (const rows of [[], [entry, entry], [{ ...entry, signature: digest("bad") }], [{ ...entry, want: { ...want, nonce: 98n } }]]) {
    await assert.rejects(readWant(offer, now, async () => book(rows), BOOK));
  }
  for (const change of [
    { token: USDG }, { payToken: job.token }, { maker: job.wallet }, { qtyWei: job.reward - 1n },
    { expiry: BigInt(now + 1801) }, { expiry: BigInt(now + 60) }, { maxPayPerWholeWei: 235n }, { encPubKey: "02" + "ff".repeat(32) },
  ]) {
    const changed = { ...want, ...change };
    const id = hashStruct({ types: wants, primaryType: "Want", data: changed });
    await assert.rejects(readWant({ ...offer, wantId: id }, now, async () => book([{ id, want: changed }]), BOOK));
  }
  const impostor = privateKeyToAccount(generatePrivateKey());
  const bad = await impostor.signTypedData({ domain, types: wants, primaryType: "Want", message: want });
  await assert.rejects(readWant(offer, now, async () => book([{ ...entry, signature: bad }]), BOOK), /signature/);
  await assert.rejects(readWant(offer, now, async () => new Response("[]", { headers: { "content-type": "text/plain" } }), BOOK));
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
  const flags = {
    paused: true, rejected: false, lostReceipt: false, active: false, failPost: false, unknown: false, gas: 1n, blocked: [] as Address[],
    rows: [entry] as unknown[],
    /** What the nth reading sees differently from the chain's state, as when it moves between two readings. */
    tamper: (_: number): Partial<typeof state> => ({}),
  };
  const purposes: (string | undefined)[] = [];
  /** Every request to the order book, by method and URL. */
  const urls: string[] = [];
  let readings = 0;
  const env = {
    SA_REPORT_BOARD: JSON.stringify({ origin: job.origin, site: "tokyofuturo.xyz", title: "Tokyo Futuro", poster: job.poster,
      rewardMicro: 5_000_000, totalMicro: 5_250_000, maxBondMicro: 250_000, gasWei: "1000000000", modelNanos: 100, names: [job.name] }),
  };
  const ctx = {
    config: { env, chainId: CHAIN_ID, operators: [job.poster], paused: true, dev: false, blockedWallets: flags.blocked, blocked: [], otcUrl: BOOK },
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
      read: async () => ({ block: 90n, value: { ...state, ...flags.tamper(++readings) } }),
      request: async (url, opts) => {
        assert.equal(opts?.redirect, "error");
        urls.push(`${opts?.method} ${url}`);
        if (opts?.method === "GET") return book(flags.rows);
        assert.equal(String(url), ctx.config.otcUrl + "/" + wantId + "/offers");
        posts.push(JSON.parse(String(opts?.body)));
        if (flags.failPost) throw new Error("untrusted response");
        return Response.json({ ok: true, wantId, seller: job.wallet });
      },
      broadcast: async (_, sender, tx, record) => {
        purposes.push(spendingNow()?.purpose);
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
  return { db, ctx, chains, state, signatures, flags, writes, posts, purposes, urls, start, run: start() };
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

test("a reading is refused unless the board, Seaport and the token run the agreed code and the job is the agreed one", async () => {
  const code = { board: "0x60016001", seaport: "0x60026002", token: "0x60036003" } as Record<string, Hex>;
  const pins = { board: keccak256(code.board!), seaport: keccak256(code.seaport!), token: keccak256(code.token!) };
  const reader = (change: { number?: bigint; code?: Record<string, Hex>; row?: Record<number, unknown> } = {}) => ({
    getBlock: async () => ({ hash: digest("block"), number: change.number ?? 90n, timestamp: BigInt(now) }),
    getCode: async ({ address }: { address: Address }) => ({ ...code, ...change.code })[address === board ? "board" : address === seaport ? "seaport" : "token"],
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === "jobOf") {
        const row: unknown[] = [job.poster, job.wallet, job.reward, 0n, BigInt(job.created), BigInt(job.deadline), 7n, 255, 3, job.paramsHash, digest("report"), job.token];
        for (const [i, value] of Object.entries(change.row ?? {})) row[Number(i)] = value;
        return row;
      }
      return { getCounter: 1n, getOrderStatus: [true, false, 0n, 0n], allowance: 0n, balanceOf: 1n }[functionName];
    },
    getTransactionCount: async () => 11,
  }) as never;
  assert.equal((await sample(reader(), 90n, undefined, pins)).paid, true);
  const changes: [string, Parameters<typeof reader>[0]][] = [["block", { number: 91n }], ["board", { code: { board: "0x00" } }], ["seaport", { code: { seaport: "0x00" } }], ["token", { code: { token: "0x00" } }]];
  for (const [name, change] of changes) await assert.rejects(sample(reader(change), 90n, undefined, pins), /Unrecognized OTC contracts/, name);
  // Poster, reward, created, deadline, kind, params and the asset must be the agreed job's.
  for (const [i, value] of [[0, buyer.address], [2, job.reward - 1n], [4, BigInt(job.created) + 1n], [5, BigInt(job.deadline) + 1n], [7, 1], [9, digest("other")], [11, USDG]] as const) {
    await assert.rejects(sample(reader({ row: { [i]: value } }), 90n, undefined, pins), /agreed ZENI assignment/, `field ${i}`);
  }
  // Paid means settled, delivered, with a report, to the Reader.
  for (const [i, value] of [[8, 2], [6, 0n], [10, zeroHash], [1, buyer.address]] as const) {
    assert.equal((await sample(reader({ row: { [i]: value } }), 90n, undefined, pins)).paid, false, `field ${i}`);
  }
});

test("the last reading before posting must still show payment, the bond back, the exact allowance, the same counter and time to fill", async (t) => {
  const reason = /Check payment, counter, expiry and allowance before posting/;
  for (const change of [{ paid: false }, { balance: job.reward + job.bond - 1n }, { allowance: job.reward - 1n }, { bondAllowance: 1n }, { counter: 2n }, { at: Number(want.expiry) - 30 }]) {
    const { db, flags, posts, signatures, run } = fixture();
    t.after(() => db.close());
    // The first reading opens the request and the second checks the approval; the third is the one before posting.
    flags.tamper = (n) => (n === 3 ? change : {});
    await assert.rejects(run(send), reason, JSON.stringify(change, (_, v) => typeof v === "bigint" ? String(v) : v));
    assert.equal(posts.length + signatures.length, 0);
  }
});

test("a new offer after an expired one waits for its reading to show no late fill and the expiry passed", async (t) => {
  const later = { ...want, expiry: want.expiry + 1600n, nonce: want.nonce + 1n };
  const laterId = hashStruct({ types: wants, primaryType: "Want", data: later });
  for (const change of [{ status: [false, false, 1n, 4n] as [boolean, boolean, bigint, bigint] }, { at: Number(want.expiry) - 1 }]) {
    const { db, state, flags, posts, run } = fixture();
    t.after(() => db.close());
    await run(send);
    state.at = Number(want.expiry) + 100;
    await run(revoke);
    flags.rows = [entry, { id: laterId, want: later }];
    const reads = { n: 0 };
    flags.tamper = () => (++reads.n === 3 ? change : {});
    await assert.rejects(run({ ...send, wantId: laterId }), /before posting/);
    assert.equal(posts.length, 1, "only the first offer was posted");
  }
});

test("a price under half the buyer's limit is taken for a slip of unit and refused, and exactly half is taken", async () => {
  // The buyer pays up to 0.000241 USDG for each whole token.
  assert.equal((await readWant({ ...offer, price: "0.000121" }, now, async () => book([entry]), BOOK)).total, 48_400n);
  for (const price of ["0.00012", "0.0000236", "0.000001"]) {
    await assert.rejects(readWant({ ...offer, price }, now, async () => book([entry]), BOOK), /under half the buyer's limit/, price);
  }
  // A limit of 0.000242 has an exact half, 0.000121: that price is taken, and one unit under it is not.
  const even = { ...want, maxPayPerWholeWei: 242n };
  const id = hashStruct({ types: wants, primaryType: "Want", data: even });
  const read = (price: string) => readWant({ ...offer, wantId: id, price }, now, async () => book([{ id, want: even }]), BOOK);
  assert.equal((await read("0.000121")).total, 48_400n);
  await assert.rejects(read("0.00012"), /under half the buyer's limit/);
});

test("the seller reads the buyer's request from SA_OTC_URL and posts its offer under it", async (t) => {
  const { db, ctx, run, urls, posts } = fixture();
  t.after(() => db.close());
  const elsewhere = "https://book.example.test/otc/v1/wants";
  (ctx.config as { otcUrl: string | null }).otcUrl = elsewhere;
  await run(send);
  assert.equal(posts.length, 1);
  assert.deepEqual(urls, [`GET ${elsewhere}`, `POST ${elsewhere}/${wantId}/offers`]);
});

test("the Reader's approvals for a sale book their gas as a sale", async (t) => {
  const { db, state, run, purposes } = fixture();
  t.after(() => db.close());
  await run(send);
  state.at += 1800;
  await run(revoke);
  assert.deepEqual(purposes, ["sale", "sale"]);
});

test("the server opens the seller, the stock board and the buyer only beside a board worked by hand", async (t) => {
  const { db, ctx, chains } = fixture();
  t.after(() => db.close());
  const board = { run: async () => ({}) };
  const wallets = () => [];
  const none = { otc: undefined, stock: undefined, buyer: undefined };
  assert.deepEqual(manualBoard(undefined, undefined, ctx as never, chains, wallets), none);
  assert.deepEqual(manualBoard(board, { tick: async () => {} }, ctx as never, chains, wallets), none);
  const opened = manualBoard(board, undefined, ctx as never, chains, wallets);
  assert.deepEqual(Object.entries(opened).map(([name, tool]) => [name, typeof tool]), [["otc", "function"], ["stock", "function"], ["buyer", "function"]]);
});

test("the seller's route answers only beside a manual board, and the seller needs the sealed order book", async (t) => {
  const { db, ctx, start } = fixture();
  t.after(() => db.close());
  const board = { run: async () => ({}) };

  const calls: unknown[] = [];
  const otc = async (req: unknown) => (calls.push(req), { ok: true });
  const deps = { config: loadConfig({ ...DEV_PRICES, SA_DEV: "1" }), store: { tasks: { forAgent: () => [] } }, gas: {}, chains: {}, till: {}, log: { info: () => {}, warn: () => {} } };
  const status = async (parts: Record<string, unknown>) => {
    const app = opsRoutes({ ...deps, ...parts } as never, (async (_: unknown, next: () => Promise<void>) => next()) as never);
    app.onError((error, c) => c.json({ code: Reflect.get(error, "code") }, Reflect.get(error, "status") ?? 500));
    return (await app.request("/otc", { method: "POST", body: JSON.stringify({ action: "status" }), headers: { "content-type": "application/json" } })).status;
  };
  assert.deepEqual([await status({ otc }), await status({ board }), await status({ board, otc, boardAuto: {} }), calls.length], [404, 404, 404, 0]);
  assert.equal(await status({ board, otc }), 200);
  assert.deepEqual(calls, [{ action: "status" }]);

  assert.equal(loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_OTC_URL: BOOK }).otcUrl, BOOK);
  assert.equal(loadConfig({ ...DEV_PRICES, SA_DEV: "1" }).otcUrl, null);
  for (const url of ["http://otc.example.test/otc/v0/wants", BOOK + "/", BOOK + "?all=1", BOOK + "#top", "https://user@otc.example.test/otc", "https://otc.example.test", "otc.example.test/otc"]) {
    assert.throws(() => loadConfig({ ...DEV_PRICES, SA_DEV: "1", SA_OTC_URL: url }), /SA_OTC_URL/, url);
  }
  (ctx.config as { otcUrl: string | null }).otcUrl = null;
  await assert.rejects(start()({ action: "status" }), /SA_OTC_URL/);
});
