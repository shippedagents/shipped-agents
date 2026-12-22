import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { decodeFunctionData, encodeFunctionResult, erc20Abi, keccak256, stringToBytes, toHex, TransactionNotFoundError, zeroAddress, zeroHash, type Address, type Hash } from "viem";
import { CHAIN_ID, SendError, USDG, type Chains } from "../src/chain.ts";
import { spendingNow } from "../src/gas.ts";
import { buyerRequest, openBuyer } from "../src/board/buyer.ts";
import type { BuyerState } from "../src/board/buyer-chain.ts";
import type { Transaction } from "../src/board/buyer-journal.ts";
import { fillAbi, type BuyerWant } from "../src/board/buyer-wire.ts";
import { zeniJob as reader } from "../src/board/contract.ts";
import { seaport } from "../src/board/otc-wire.ts";
import { stockTokens } from "../src/board/stock-chain.ts";
import { withBoardLock } from "../src/board/worker.ts";

const digest = (s: string) => keccak256(stringToBytes(s));
/** The order book, as SA_OTC_URL names it inside SA_PINNED: the one the reward sale's seller posts to. */
const BOOK = "https://otc.example.test/otc/v0/wants";
const seller = "0x0000000000000000000000000000000000000081";
const want = { action: "want", seller, maxUSDG: "0.270000", gasWei: "30000000000000" } as const;
type Terms = Omit<typeof want, "gasWei"> & { gasWei: string };
const orderHash = digest("order");
const price = 266445n;
const lot = 10n ** 15n;
const fillResult = encodeFunctionResult({ abi: fillAbi, functionName: "fulfillAvailableAdvancedOrders", result: [[true], [
  { item: { itemType: 1, token: stockTokens.AMZN, identifier: 0n, amount: lot, recipient: reader.wallet }, offerer: seller, conduitKey: zeroHash },
  { item: { itemType: 1, token: USDG, identifier: 0n, amount: price, recipient: seller }, offerer: reader.wallet, conduitKey: zeroHash },
]] });

function fixture(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const clock = 1_800_000_000;
  const fleet = {
    origin: reader.origin, site: "tokyofuturo.xyz", title: "Tokyo Futuro", poster: reader.poster,
    rewardMicro: 5_000_000, totalMicro: 5_250_000, maxBondMicro: 250_000, gasWei: "1000000000", modelNanos: 100,
    names: ["Other"], signedIn: [{ agentId: reader.agentId, wallet: reader.wallet, name: reader.name, enrolled: clock - 10 }],
  };
  const at: BuyerState = { at: clock, nonce: 8, usdg: 10_350_000n, amzn: 0n, allowance: 0n, sellerStock: lot,
    sellerAllowance: lot, counter: 1n, available: true, payment: null };
  const flags = {
    expired: false, ready: true, partial: false, stockOffline: false, resumed: true, reverted: "", paused: true, rotating: false, busy: false, blocked: [] as Address[], gas: 20_000_000n, funds: 162_600_239_118_000n,
    pending: false, lostPost: false, lostReport: false, unknown: "", refused: "", lost: "", stale: false, missed: false,
    own: [] as Address[], sim: true, valid: true, withdraw: false, badNonce: false, wrongPayment: false,
    // The Reader's node: transactions it holds, and how many more it has mined than the two readers show.
    held: [] as Hash[], ahead: 0,
  };
  const agent = { id: BigInt(reader.agentId), row: { kind: "pool", status: "idle" }, account: { address: reader.wallet } };
  const ctx = {
    config: { env: { SA_REPORT_BOARD: JSON.stringify(fleet) }, chainId: CHAIN_ID, operators: [reader.poster],
      paused: true, dev: false, prices: { jobMax: 500000000n }, workerBondBps: 0, bondDay: null, bondCap: null, caps: [], blocked: [], blockedWallets: flags.blocked,
      otcUrl: BOOK as string | null },
    enclave: { mode: "tdx", composeHash: digest("release"), sealer: { seal: (v: Buffer) => v, open: (v: Uint8Array) => Buffer.from(v) } },
    store: { db, tx: (work: () => unknown) => work(), tasks: { forAgent: () => flags.busy ? [{ state: "paid", job_id: 1, outcome: null }] : [] } },
    pool: { get: () => agent, ready: () => flags.ready, expiredForCleanup: () => flags.expired, rotating: () => flags.rotating },
    pause: { state: () => flags.paused ? {} : null }, ownWallets: () => flags.own, resumed: () => flags.resumed,
  } as unknown as Parameters<typeof openBuyer>[0];
  const chains = {
    chain: { id: CHAIN_ID }, writer: () => ({ chain: { id: CHAIN_ID } }),
    reads: {
      getGasPrice: async () => flags.gas, estimateFeesPerGas: async () => ({ maxFeePerGas: flags.gas }),
      getBalance: async () => flags.funds, estimateGas: async () => 55_000n,
      getTransactionCount: async ({ blockTag }: { blockTag?: string }) => at.nonce + flags.ahead + (blockTag === "pending" ? Number(flags.pending) : 0),
      getTransaction: async ({ hash }: { hash: Hash }) => {
        if (!flags.held.includes(hash)) throw new TransactionNotFoundError({ hash });
        return { hash };
      },
      call: async ({ to }: { to: Address }) => ({ data: to === seaport && flags.valid ? fillResult : toHex(flags.sim ? 1n : 0n, { size: 32 }) }),
      waitForTransactionReceipt: async ({ hash }: { hash: Hash }) => ({ status: "success", transactionHash: hash, blockNumber: 89n }),
    },
  } as unknown as Chains;
  const confirm = (confirmed = digest("owner")) => {
    db.exec("create table if not exists board_stock (agent integer primary key, sealed blob not null)");
    db.prepare("insert or replace into board_stock values (?, ?)").run(reader.agentId, Buffer.from(JSON.stringify({ confirmed, applications: {} })));
  };
  const posts: BuyerWant[] = [];
  const writes: string[] = [];
  const reports: Hash[] = [];
  /** The order book each read or post of the wire went to, by step. */
  const books: string[] = [];
  const choice = { orderHash, priceMicro: price, expiry: clock + 1600, counter: 1n, data: "0x87201b41" as const };
  function start() {
    return openBuyer(ctx, chains, {
      now: () => at.at, identity: async () => digest("evidence"),
      request: async () => assert.fail("Unexpected network access."),
      read: async () => {
        if (flags.stockOffline) throw new Error("Stock feed unavailable.");
        return { block: 90n, value: { ...at } };
      },
      settled: async (_, order, tx) => {
        assert.equal(order, orderHash);
        assert.equal(tx.hash, digest("fill"));
        if (flags.missed || !at.payment) throw new Error("Missing historical transfer.");
        return { block: 90n, value: { received: at.amzn, payment: at.payment, allowance: at.allowance, nonce: at.nonce } };
      },
      exposure: async tx => ({ block: 91n, value: {
        nonce: at.nonce, allowance: at.allowance, result: !tx ? null : flags.reverted === tx.action ? "reverted" as const : "success" as const,
      } }),
      listed: async (state, _, __, book) => (books.push(`listed ${book}`), posts.some(p => p.wantId === state.wantId)),
      publish: async (state, _, __, book) => {
        books.push(`publish ${book}`);
        posts.push(state);
        if (flags.lostPost) throw new Error(state.secret);
      },
      offer: async (state, who, _, __, book) => {
        books.push(`offer ${book}`);
        assert.deepEqual(state, posts.at(-1));
        assert.equal(who, seller);
        return choice;
      },
      report: async (id, hash, _, book) => {
        books.push(`report ${book}`);
        assert.equal(id, posts.at(-1)?.wantId);
        reports.push(hash);
        if (flags.lostReport) throw new Error("Missing gateway acknowledgement.");
      },
      broadcast: async (_, sender, tx, record) => {
        assert.equal(sender.address, reader.wallet);
        assert.equal(tx.value, undefined);
        assert.equal(tx.type, "legacy");
        let amount = 0n;
        if (tx.to === USDG) {
          const decoded = decodeFunctionData({ abi: erc20Abi, data: tx.data! });
          assert.equal(decoded.functionName, "approve");
          assert.equal(decoded.args[0], seaport);
          amount = decoded.args[1] as bigint;
          assert.ok(amount === price || amount === 0n);
        } else {
          assert.equal(tx.to, seaport);
          assert.equal(tx.data, choice.data);
          assert.equal(at.allowance, price);
        }
        const action = tx.to === seaport ? "fill" : amount ? "approve" : "revoke";
        assert.deepEqual(spendingNow()?.buyerRevoke, action === "revoke" ? { nonce: at.nonce, gas: tx.gas, gasPrice: tx.gasPrice } : undefined);
        const hash = digest(action);
        record!(hash, at.nonce + Number(flags.badNonce));
        writes.push(action);
        if (flags.refused === action) throw new SendError("rejected", hash, "rejected");
        if (flags.unknown === action) throw new SendError("unknown", hash, "timeout");
        at.nonce++;
        at.allowance = amount;
        if (action === "approve") {
          if (flags.withdraw) at.available = false;
          if (flags.stale) at.at = choice.expiry - 30;
        }
        if (action === "fill") {
          const divisor = flags.partial ? 5n : 1n;
          at.payment = price / divisor + (flags.wrongPayment ? 1n : 0n);
          at.amzn += flags.missed ? 0n : lot / divisor;
          at.usdg -= at.payment;
          at.allowance = price - price / divisor;
          at.available = false;
        }
        if (flags.lost === action) throw new Error("Connection dropped.");
        return hash;
      },
    });
  }
  const run = start();
  const activate = async (expires = at.at + 3300, terms: Terms = want) => {
    const req = { ...terms, action: "activate", wallet: reader.wallet, scope: "buy-0.001-AMZN", expires } as const;
    const { review } = await run(req) as { review: Hash };
    return { ...req, review, send: true } as const;
  };
  async function open(terms: Terms = want) {
    confirm();
    await run(await activate(undefined, terms));
    const { wantId } = await run({ ...terms, send: true }) as { wantId: Hash };
    return { action: "fill", wantId, orderHash, send: true } as const;
  }
  return { ctx, start, run, confirm, open, activate, posts, reports, books, writes, flags, at, choice };
}

test("the manual buyer accepts only an exact fixed lot, bounded decimal total and bounded aggregate gas", () => {
  assert.ok(buyerRequest.safeParse(want).success);
  for (const change of [{ maxUSDG: 1 }, { maxUSDG: "1.01" }, { maxUSDG: "0" }, { maxUSDG: "0.0000005" }, { maxUSDG: "2e-2" },
    { gasWei: "50000000000001" }, { gasWei: "0" }, { seller: zeroAddress }, { token: "AAPL" }, { amount: 2 }, { send: 1 }]) {
    assert.ok(!buyerRequest.safeParse({ ...want, ...change }).success);
  }
  assert.ok(!buyerRequest.safeParse({ action: "plan", wantId: zeroHash }).success);
});

test("preview does not sign, publish, spend or attest, and a live request needs eligibility and a paused idle Reader", async t => {
  const { run, ctx, flags, confirm, writes, posts } = fixture(t);
  assert.equal(await run.canResume(), true);
  assert.deepEqual(await run({ action: "status" }), { agentId: "26970", wallet: reader.wallet, quantityAMZN: "0.001", confirmation: null, activation: null, wantId: null, allowanceUSDG: "0" });
  assert.equal((await run(want) as { posted: boolean }).posted, false);
  const send = { ...want, send: true } as const;
  await assert.rejects(run(send), /eligibility/);
  confirm();
  for (const key of ["rotating", "busy", "pending"] as const) {
    flags[key] = true;
    await assert.rejects(run(send));
    flags[key] = false;
  }
  await assert.rejects(withBoardLock("26970", () => run(send)), /in progress/);
  flags.resumed = false;
  await assert.rejects(run(send), /resume hiring/);
  flags.resumed = true;
  flags.paused = false;
  await assert.rejects(run(send), /paused/);
  flags.paused = true;
  ctx.enclave.composeHash = zeroHash;
  await assert.rejects(run(send), /measured/);
  assert.deepEqual([writes, posts], [[], []]);
});

test("exclude city, own and blocked wallets and preserve stock, allowance, gas and bond floors", async t => {
  const { run, at, flags, posts, confirm } = fixture(t);
  confirm();
  const send = { ...want, send: true } as const;
  for (const who of [reader.wallet, reader.poster, USDG, "0xBC31E3d43ceb093f25D89EB088B301Dd14225916"] as const) {
    await assert.rejects(run({ ...send, seller: who }), /independent/);
  }
  for (const list of [flags.own, flags.blocked]) {
    list.push(seller);
    await assert.rejects(run(send), /independent/);
    list.pop();
  }
  at.allowance = 1n;
  await assert.rejects(run(send), /allowance/);
  at.allowance = 0n;
  at.sellerStock--;
  await assert.rejects(run(send), /seller/);
  at.sellerStock++;
  await assert.rejects(run({ ...send, gasWei: "1000000" }), /reserve/);
  flags.funds = 1n;
  await assert.rejects(run(send), /reserve/);
  flags.funds = 10n ** 18n;
  at.usdg = 519999n;
  await assert.rejects(run(send), /USDG/);
  assert.equal(posts.length, 0);
});

test("a lost gateway response seals the key and blocks a second request through expiry, without disclosing it", async t => {
  const { open, run, flags, posts, start, at } = fixture(t);
  flags.lostPost = true;
  await assert.rejects(open(), /operation stopped/);
  const status = await start()({ action: "status" }) as { wantId: Hash; posted: boolean };
  assert.equal(status.wantId, posts[0]!.wantId);
  assert.equal(status.posted, false);
  assert.ok(!JSON.stringify(status).includes(posts[0]!.secret));
  flags.lostPost = false;
  await assert.rejects(run({ ...want, send: true }), /already/);
  at.at += 1801;
  await open();
  assert.equal(posts.length, 2);
});

test("one reviewed seller order, exact approval, full execution, two-reader settlement and separate receipt report", async t => {
  const { open, run, posts, start, writes, reports, at } = fixture(t);
  const fill = await open();
  const { wantId } = fill;
  assert.equal(posts[0]!.want.maxPayPerWholeWei, "270000000");
  const plan = await run({ action: "plan", wantId });
  assert.deepEqual(plan, { wantId, orderHash, seller, totalUSDG: "0.266445", quantityAMZN: "0.001", expiry: at.at + 1600, needsApproval: true });
  await run({ action: "fill", wantId, orderHash });
  assert.deepEqual(writes, []);
  const result = await run(fill) as { hash: Hash; totalUSDG: string };
  assert.equal(result.hash, digest("fill"));
  assert.equal(result.totalUSDG, "0.266445");
  assert.equal(await run.canResume(), true);
  assert.deepEqual(writes, ["approve", "fill"]);
  assert.deepEqual(reports, []);
  assert.equal(at.allowance, 0n);
  await assert.rejects(start()(fill), /existing purchase/);
  await assert.rejects(open(), /already/);
  const report = { action: "report", hash: result.hash, wantId } as const;
  await start()(report);
  assert.deepEqual(reports, []);
  await run({ ...report, send: true });
  await assert.rejects(run({ ...report, send: true }), /prior/);
  assert.deepEqual(reports, [result.hash]);
});

test("the buyer reads and posts to the order book in SA_OTC_URL, the seller's own", async t => {
  const { ctx, open, run, books } = fixture(t);
  const elsewhere = "https://book.example.test/otc/v1/wants";
  (ctx.config as { otcUrl: string | null }).otcUrl = elsewhere;
  const fill = await open();
  await run({ action: "plan", wantId: fill.wantId });
  const { hash } = await run(fill) as { hash: Hash };
  await run({ action: "report", hash, wantId: fill.wantId, send: true });
  assert.deepEqual(books, ["listed", "publish", "offer", "offer", "report"].map((step) => `${step} ${elsewhere}`));
});

test("without SA_OTC_URL the buyer starts no request and reports nothing, and still reads its record and clears an allowance", async t => {
  const { ctx, confirm, run, activate, books, writes, posts } = fixture(t);
  confirm();
  (ctx.config as { otcUrl: string | null }).otcUrl = null;
  const refused = /Set SA_OTC_URL, sealed in SA_PINNED/;
  await assert.rejects(activate(), refused);
  for (const req of [{ ...want, send: true }, { action: "plan", wantId: digest("want") }, { action: "fill", wantId: digest("want"), orderHash, send: true },
    { action: "report", wantId: digest("want"), hash: digest("fill"), send: true }] as const) {
    await assert.rejects(run(req), refused, req.action);
  }
  assert.equal((await run({ action: "status" }) as { wantId: null }).wantId, null);
  await assert.rejects(run({ action: "revoke", send: true }), /No AMZN request/);
  assert.deepEqual([books, writes, posts], [[], [], []]);
});

test("do not approve an expired, unavailable, repriced or substituted order or a changed eligibility statement", async t => {
  const { open, run, choice, confirm, writes, at } = fixture(t);
  const fill = await open();
  await assert.rejects(run({ ...fill, wantId: digest("other") }), /identifier/);
  await assert.rejects(run({ ...fill, orderHash: digest("other") }), /exact reviewed/);
  choice.priceMicro = 270001n;
  await assert.rejects(run(fill), /price/);
  choice.priceMicro = price;
  at.counter++;
  await assert.rejects(run(fill), /order/);
  at.counter--;
  at.sellerAllowance--;
  await assert.rejects(run(fill), /seller/);
  at.sellerAllowance++;
  at.at += 1541;
  await assert.rejects(run(fill), /expiry/);
  at.at -= 1541;
  confirm(digest("different"));
  await assert.rejects(run(fill), /eligibility|activation/);
  assert.deepEqual(writes, []);
});

test("recheck the nonce, simulation and gas cap before approving", async t => {
  const { open, flags, run, writes } = fixture(t);
  const fill = await open();
  flags.gas *= 3n;
  await assert.rejects(run(fill), /gas limit/);
  flags.gas /= 3n;
  flags.sim = false;
  await assert.rejects(run(fill), /simulation/);
  flags.sim = true;
  flags.badNonce = true;
  await assert.rejects(run(fill), /queue/);
  assert.deepEqual(writes, []);
});

for (const reason of ["withdraw", "stale", "invalid simulation"]) {
  test("revoke residual approval after " + reason + " and keep the desk paused until cleared", async t => {
    const { open, run, flags, writes, at, start } = fixture(t);
    const fill = await open();
    if (reason === "invalid simulation") flags.valid = false;
    else if (reason === "withdraw") flags.withdraw = true;
    else flags.stale = true;
    await assert.rejects(run(fill), /simulation|inventory/);
    assert.deepEqual(writes, ["approve"]);
    assert.equal(await start().canResume(), false);
    flags.resumed = false;
    await assert.rejects(start()(fill), /resume hiring/);
    await run({ action: "revoke" });
    assert.equal(at.allowance, price);
    await start()({ action: "revoke", send: true });
    assert.deepEqual(writes, ["approve", "revoke"]);
    assert.equal(at.allowance, 0n);
    assert.equal(await run.canResume(), true);
    await assert.rejects(run(fill));
    await assert.rejects(open());
  });
}

test("a lost approval receipt resumes only the approved order at its nonce, without a second approval", async t => {
  const { open, run, start, flags, writes } = fixture(t);
  const fill = await open();
  flags.lost = "approve";
  await assert.rejects(run(fill));
  assert.equal(await run.canResume(), false);
  await assert.rejects(start()({ ...fill, orderHash: digest("replacement") }));
  await start()(fill);
  assert.deepEqual(writes, ["approve", "fill"]);
  assert.equal(await run.canResume(), true);
});

test("a known rejection permits retry while an unknown broadcast holds every send and desk resume", async t => {
  const { open, run, start, flags, writes } = fixture(t);
  const fill = await open();
  flags.refused = "approve";
  await assert.rejects(run(fill));
  flags.refused = "";
  flags.unknown = "fill";
  await assert.rejects(start()(fill));
  const { pending } = await run({ action: "status" }) as { pending: Hash };
  assert.equal(pending, digest("fill"));
  await assert.rejects(run(fill), /pending/);
  await assert.rejects(run({ action: "revoke", send: true }), /pending/);
  assert.equal(await run.canResume(), false);
  assert.deepEqual(writes, ["approve", "approve", "fill"]);
});

test("lost fill and settlement responses are reconciled by hash without buying or reporting twice", async t => {
  const { open, run, start, flags, writes, reports } = fixture(t);
  const fill = await open();
  flags.lost = "fill";
  await assert.rejects(run(fill));
  await assert.rejects(start()(fill), /existing purchase/);
  const report = { action: "report", wantId: fill.wantId, hash: digest("fill"), send: true } as const;
  await assert.rejects(run({ ...report, hash: digest("approve") }), /purchase hash/);
  flags.lostReport = true;
  await assert.rejects(start()(report));
  await assert.rejects(start()(report), /prior/);
  assert.deepEqual(reports, [report.hash]);
  assert.deepEqual(writes, ["approve", "fill"]);
});

for (const field of ["missed", "wrongPayment"] as const) {
  test("no receipt announcement on a transfer mismatch " + field, async t => {
    const { open, run, flags, reports, writes } = fixture(t);
    const fill = await open();
    flags[field] = true;
    await assert.rejects(run(fill), /balances|stopped/);
    await assert.rejects(run({ action: "report", wantId: fill.wantId, hash: digest("fill"), send: true }), /balances|stopped/);
    await assert.rejects(run(fill), /existing purchase/);
    assert.deepEqual(reports, []);
    assert.deepEqual(writes, ["approve", "fill"]);
  });
}

test("an older backup without a journal cannot conceal an allowance or clear an unrelated approval", async t => {
  const { start, at } = fixture(t);
  at.allowance = price;
  const run = start();
  assert.equal(await run.canResume(), false);
  assert.equal((await run({ action: "status" }) as { allowanceUSDG: string }).allowanceUSDG, "0.266445");
  await assert.rejects(run({ action: "revoke", send: true }), /No AMZN request/);
});

test("a smaller remaining allowance can be cleared, an unrelated larger one cannot", async t => {
  const { open, run, start, flags, at, writes } = fixture(t);
  const fill = await open();
  flags.lost = "approve";
  await assert.rejects(run(fill));
  flags.resumed = false;
  at.allowance++;
  await assert.rejects(start()({ action: "revoke", send: true }), /original approval/);
  at.allowance = price - 1n;
  flags.stockOffline = true;
  await start()({ action: "revoke", send: true });
  assert.equal(await run.canResume(), true);
  assert.deepEqual(writes, ["approve", "revoke"]);
});

test("a mined failed revocation permits a bounded retry only after confirming the first receipt", async t => {
  const { open, run, start, flags, at, writes } = fixture(t);
  const fill = await open();
  flags.lost = "approve";
  await assert.rejects(run(fill));
  flags.unknown = "revoke";
  const revoke = { action: "revoke", send: true } as const;
  await assert.rejects(start()(revoke));
  const check = { action: "reconcile", wantId: fill.wantId, hash: digest("revoke"), send: true } as const;
  await assert.rejects(run(check), /pending/);
  at.nonce++;
  await assert.rejects(run(revoke), /reconcile/);
  await assert.rejects(run(check), /remaining/);
  flags.reverted = "revoke";
  flags.unknown = "";
  await start()(check);
  flags.reverted = "";
  await start()(revoke);
  assert.equal(await run.canResume(), true);
  assert.deepEqual(writes, ["approve", "revoke", "revoke"]);
});

test("a lost receipt blocks resume until a local reconciliation, without reporting the trade", async t => {
  const { open, run, start, flags, reports, writes } = fixture(t);
  const fill = await open();
  flags.lost = "fill";
  await assert.rejects(run(fill));
  flags.resumed = false;
  assert.equal(await start().canResume(), false);
  const check = { action: "reconcile", wantId: fill.wantId, hash: digest("fill") } as const;
  await start()(check);
  assert.equal(await run.canResume(), false);
  await start()({ ...check, send: true });
  assert.equal(await run.canResume(), true);
  assert.deepEqual(reports, []);
  assert.deepEqual(writes, ["approve", "fill"]);
});

test("a mined reverted fill is terminal and can be reconciled before revocation", async t => {
  const { open, run, start, flags, at, writes } = fixture(t);
  const fill = await open();
  flags.unknown = "fill";
  await assert.rejects(run(fill));
  at.nonce++;
  flags.reverted = "fill";
  await start()({ action: "reconcile", wantId: fill.wantId, hash: digest("fill"), send: true });
  assert.equal(await run.canResume(), false);
  await start()({ action: "revoke", send: true });
  await assert.rejects(run(fill));
  assert.equal(await run.canResume(), true);
  assert.deepEqual(writes, ["approve", "fill", "revoke"]);
});

test("the buyer stays disabled until activated for this release, seller, price, gas and window", async t => {
  const { ctx, confirm, run, start, activate, posts, at, flags } = fixture(t);
  const post = { ...want, send: true } as const;
  confirm();
  await assert.rejects(run(post), /activation/);
  const approval = await activate();
  await assert.rejects(run({ ...approval, expires: at.at + 1800 }), /expiry/);
  await assert.rejects(run({ ...approval, expires: at.at + 3601 }), /expiry/);
  flags.resumed = false;
  await assert.rejects(run(approval), /resume hiring/);
  flags.resumed = true;
  await run(approval);
  await assert.rejects(start()({ ...post, seller: "0x0000000000000000000000000000000000000002" }), /activation/);
  await assert.rejects(start()({ ...post, maxUSDG: "0.271" }), /activation/);
  await assert.rejects(start()({ ...post, gasWei: "30000000000001" }), /activation/);
  ctx.enclave.composeHash = digest("new release");
  await assert.rejects(start()(post), /activation/);
  ctx.enclave.composeHash = digest("release");
  at.at += 1500;
  await assert.rejects(start()(post), /activation/);
  assert.deepEqual(posts, []);
});

test("one activation cannot issue a second request after the first expires", async t => {
  const { confirm, run, activate, at, posts } = fixture(t);
  confirm();
  await run(await activate(at.at + 3600));
  await run({ ...want, send: true });
  at.at += 1800;
  await assert.rejects(run({ ...want, send: true }), /activation/);
  assert.equal(posts.length, 1);
});

test("a larger unpooled job reserve protects principal and gas even when there are no outstanding hires", async t => {
  const { ctx, at, flags, run } = fixture(t);
  ctx.config.workerBondBps = 200;
  at.usdg = 10_519_999n;
  await assert.rejects(run(want), /USDG job/);
  at.usdg++;
  await run(want);
  at.usdg = 110_000_000n;
  ctx.config.bondDay = 100_000_000n;
  flags.funds = 162_600_239_118_000n;
  await assert.rejects(run(want), /gas budget/);
});

for (const lost of [false, true]) {
  test("a partial fill is terminal and permits only cleanup" + (lost ? " after a lost response" : ""), async t => {
    const { open, run, start, flags, at, reports, writes } = fixture(t);
    const fill = await open();
    const hash = digest("fill");
    const report = { action: "report", wantId: fill.wantId, hash, send: true } as const;
    flags.partial = true;
    if (lost) {
      flags.lost = "fill";
      await assert.rejects(run(fill));
      await assert.rejects(run(report), /partial/);
      await assert.rejects(run({ action: "revoke", send: true }), /reconcile/);
      await start()({ action: "reconcile", wantId: fill.wantId, hash, send: true });
    } else {
      const result = await run(fill) as { partial: boolean; quantityAMZN: string; totalUSDG: string };
      assert.equal(result.partial, true);
      assert.equal(result.quantityAMZN, "0.0002");
      assert.equal(result.totalUSDG, "0.053289");
    }
    const status = await start()({ action: "status" }) as { partial: Hash; verified: Hash | null; quantityAMZN: string };
    assert.equal(status.partial, hash);
    assert.equal(status.verified, null);
    assert.equal(status.quantityAMZN, "0.0002");
    await assert.rejects(run(report));
    await assert.rejects(run(fill));
    assert.equal(await run.canResume(), false);
    at.allowance++;
    await assert.rejects(run({ action: "revoke", send: true }), /original approval/);
    at.allowance--;
    flags.resumed = false;
    await start()({ action: "revoke", send: true });
    assert.equal(await start().canResume(), true);
    flags.resumed = true;
    await assert.rejects(start()(report));
    await assert.rejects(start()(fill));
    await assert.rejects(open());
    assert.deepEqual(reports, []);
    assert.deepEqual(writes, ["approve", "fill", "revoke"]);
  });
}

test("a smaller transfer at the wrong unit price remains unresolved", async t => {
  const { open, run, start, flags } = fixture(t);
  const fill = await open();
  flags.partial = true;
  flags.wrongPayment = true;
  await assert.rejects(run(fill), /balances/);
  await assert.rejects(start()({ action: "reconcile", wantId: fill.wantId, hash: digest("fill"), send: true }), /balances/);
  assert.equal(await start().canResume(), false);
});

test("the signed activation binds its preview, confirmation, measurement, nonce and both balances", async t => {
  const { ctx, confirm, run, activate, at, posts } = fixture(t);
  confirm();
  const approval = await activate();
  await assert.rejects(run({ ...approval, review: undefined }), /Review/);
  await assert.rejects(run({ ...approval, review: digest("other quote") }), /Review/);
  await assert.rejects(run({ ...approval, expires: approval.expires + 1 }), /Review/);
  confirm(digest("different terms"));
  await assert.rejects(run(approval), /Review/);
  confirm();
  ctx.enclave.composeHash = digest("different runtime");
  await assert.rejects(run(approval), /Review/);
  ctx.enclave.composeHash = digest("release");
  at.usdg++;
  await assert.rejects(run(approval), /Review/);
  at.usdg--;
  at.amzn++;
  await assert.rejects(run(approval), /Review/);
  at.amzn--;
  at.nonce++;
  await assert.rejects(run(approval), /Review/);
  assert.deepEqual(posts, []);
});

test("restoring pre-request or pre-approval state cannot reuse an activation after a fill", async t => {
  const { ctx, confirm, run, activate, start, posts, writes } = fixture(t);
  confirm();
  await run(await activate());
  const post = { ...want, send: true } as const;
  const { wantId } = await run(post) as { wantId: Hash };
  const db = ctx.store.db;
  const row = db.prepare("select sealed from board_buyer").get()!;
  const fill = { action: "fill", wantId, orderHash, send: true } as const;
  await run(fill);
  db.prepare("update board_buyer set sealed = ?").run(row.sealed!);
  await assert.rejects(start()(fill), /activated Reader|inventory/);
  db.exec("delete from board_buyer");
  await assert.rejects(start()(post), /earlier purchase/);
  assert.equal(posts.length, 1);
  assert.deepEqual(writes, ["approve", "fill"]);
});

test("expired evidence allows only verified cleanup, never a new purchase or an unverified wallet", async t => {
  const { open, run, start, flags, writes } = fixture(t);
  const fill = await open();
  flags.lost = "approve";
  await assert.rejects(run(fill));
  flags.ready = false;
  const revoke = { action: "revoke", send: true } as const;
  await assert.rejects(start()(revoke), /paused/);
  flags.expired = true;
  await assert.rejects(start()(fill), /paused/);
  flags.resumed = false;
  flags.busy = true;
  await assert.rejects(start()(revoke), /paused/);
  flags.busy = false;
  flags.rotating = true;
  await assert.rejects(start()(revoke), /paused/);
  flags.rotating = false;
  await start()(revoke);
  assert.deepEqual(writes, ["approve", "revoke"]);
});

test("a lost partial receipt remains recoverable offline from the current stock market", async t => {
  const { open, run, start, flags, writes } = fixture(t);
  const fill = await open();
  flags.partial = true;
  flags.lost = "fill";
  await assert.rejects(run(fill));
  flags.stockOffline = true;
  flags.ready = false;
  flags.expired = true;
  flags.resumed = false;
  await start()({ action: "reconcile", wantId: fill.wantId, hash: digest("fill"), send: true });
  await start()({ action: "revoke", send: true });
  assert.equal(await run.canResume(), true);
  assert.deepEqual(writes, ["approve", "fill", "revoke"]);
});

test("restoring the sealed activation cannot publish a second request ID", async t => {
  const { ctx, confirm, run, start, activate, posts, at } = fixture(t);
  confirm();
  const result = await run(await activate()) as { wantId: Hash };
  const db = ctx.store.db;
  const before = db.prepare("select sealed from board_buyer").get()!;
  const send = { ...want, send: true } as const;
  const first = await run(send) as { wantId: Hash };
  assert.equal(first.wantId, result.wantId);
  db.prepare("update board_buyer set sealed = ?").run(before.sealed!);
  at.at += 91;
  const restored = await start()(send) as { wantId: Hash; recovered: boolean };
  assert.equal(restored.wantId, first.wantId);
  assert.equal(restored.recovered, true);
  assert.equal(posts.length, 1);
  assert.ok(!JSON.stringify(result).includes(posts[0]!.secret));
  assert.ok(!JSON.stringify(restored).includes(posts[0]!.secret));
  await assert.rejects(start()(send), /already/);
});

test("a missing or stale prepared request cannot be regenerated from a restored activation", async t => {
  const { ctx, confirm, run, activate, posts, at } = fixture(t);
  confirm();
  await run(await activate());
  const post = { ...want, send: true } as const;
  at.at += 61;
  await assert.rejects(run(post), /posting window/);
  ctx.store.db.exec("delete from board_buyer");
  await assert.rejects(run(post), /prepared activation/);
  assert.equal(posts.length, 0);
});

test("an empty book after a restore cannot trigger a second publication, even in the first minute", async t => {
  const { ctx, confirm, run, start, activate, posts, at } = fixture(t);
  confirm();
  await run(await activate());
  const db = ctx.store.db;
  const before = db.prepare("select sealed from board_buyer").get()!;
  const send = { ...want, send: true } as const;
  await run(send);
  const original = posts.pop()!;
  db.prepare("update board_buyer set sealed = ?").run(before.sealed!);
  at.at += 5;
  await assert.rejects(start()(send), /original activation/);
  await assert.rejects(run(send), /original activation/);
  assert.equal(posts.length, 0);
  posts.push(original);
  const recovered = await start()(send) as { wantId: Hash; recovered: boolean };
  assert.equal(recovered.wantId, original.wantId);
  assert.equal(recovered.recovered, true);
  assert.equal(posts.length, 1);
});

type Status = { pending: Hash | null; droppable: boolean; transactions: Transaction[] };
const lostApproval = digest("approve");
const lostFill = digest("fill");

test("an approval no node holds, at a nonce still free, is dropped two minutes after signing and its nonce reused", async t => {
  const { open, run, start, flags, at, writes } = fixture(t);
  const fill = await open();
  flags.unknown = "approve";
  await assert.rejects(run(fill));
  flags.unknown = "";
  const status = async () => await start()({ action: "status" }) as Status;
  assert.equal(await run.canResume(), false);
  at.at += 121;
  const before = await status();
  assert.deepEqual([before.pending, before.droppable, before.transactions[0]!.dropped], [lostApproval, true, undefined]);

  const preview = await run({ ...fill, send: undefined }) as { dropped: Hash[]; next: { action: string; sent: boolean } };
  assert.deepEqual([preview.dropped, preview.next.action, preview.next.sent], [[lostApproval], "approve", false]);
  assert.deepEqual(await status(), before);
  assert.deepEqual(writes, ["approve"]);

  const result = await run(fill) as { hash: Hash; dropped: Hash[] };
  assert.deepEqual([result.hash, result.dropped], [lostFill, [lostApproval]]);
  assert.deepEqual(writes, ["approve", "approve", "fill"]);
  const after = await status();
  assert.deepEqual(after.transactions.map(tx => [tx.action, tx.nonce, tx.at, tx.dropped ?? false]),
    [["approve", 8, at.at - 121, true], ["approve", 8, at.at, false], ["fill", 9, at.at, false]]);
  assert.deepEqual([after.pending, after.droppable], [null, false]);
  assert.equal(await run.canResume(), true);
});

test("a resume records the drop, so the transaction never reads as live once the Reader's nonce moves past it", async t => {
  const { open, run, start, flags, at } = fixture(t);
  const fill = await open();
  flags.unknown = "approve";
  await assert.rejects(run(fill));
  flags.unknown = "";
  const status = async () => await start()({ action: "status" }) as Status;
  at.at += 121;
  assert.equal((await status()).transactions[0]!.dropped, undefined);
  assert.equal(await run.canResume(), true);
  const after = await status();
  assert.deepEqual([after.pending, after.droppable, after.transactions[0]!.dropped], [null, false, true]);
  assert.equal(await start().canResume(), true);
});

test("a transaction journalled before signing times were kept counts as older than any wait", async t => {
  const { ctx, open, run, start, flags } = fixture(t);
  const fill = await open();
  flags.unknown = "approve";
  await assert.rejects(run(fill));
  flags.unknown = "";
  const { db } = ctx.store;
  const journal = JSON.parse(Buffer.from(db.prepare("select sealed from board_buyer").get()!.sealed as Uint8Array).toString());
  delete journal.transactions[0].at;
  db.prepare("update board_buyer set sealed = ?").run(Buffer.from(JSON.stringify(journal)));
  flags.held.push(lostApproval);
  assert.equal(await start().canResume(), false, "the node still holds it");
  flags.held.splice(0);
  assert.equal(await start().canResume(), true);
});

for (const hold of ["signed two minutes ago", "held by the node", "queued behind its nonce", "nonce taken on the node"] as const) {
  test("an unresolved approval still holds every send and resume while it may land: " + hold, async t => {
    const { open, run, start, flags, at, writes } = fixture(t);
    const fill = await open();
    flags.unknown = "approve";
    await assert.rejects(run(fill));
    flags.unknown = "";
    at.at += hold === "signed two minutes ago" ? 120 : 121;
    if (hold === "held by the node") flags.held.push(lostApproval);
    if (hold === "queued behind its nonce") flags.pending = true;
    if (hold === "nonce taken on the node") flags.ahead = 1;
    assert.equal(await run.canResume(), false);
    for (const req of [fill, { ...fill, send: undefined }, { action: "revoke", send: true },
      { action: "reconcile", wantId: fill.wantId, hash: lostApproval, send: true }] as const) {
      await assert.rejects(start()(req), /pending/);
    }
    const status = await run({ action: "status" }) as Status;
    assert.deepEqual([status.pending, status.droppable, status.transactions[0]!.dropped], [lostApproval, false, undefined]);
    assert.deepEqual(writes, ["approve"]);
  });
}

test("a fill that never landed is dropped, is not the purchase, and its approval can still be revoked", async t => {
  const { open, run, start, flags, at, writes, reports } = fixture(t);
  const fill = await open();
  flags.unknown = "fill";
  await assert.rejects(run(fill));
  flags.unknown = "";
  at.at += 121;
  assert.equal(await run.canResume(), false);
  const check = { action: "reconcile", wantId: fill.wantId, hash: lostFill } as const;
  const dropped = { hash: lostFill, action: "fill", result: "dropped", allowanceUSDG: "0.266445", dropped: [lostFill] };
  assert.deepEqual(await run(check), { ...dropped, recorded: false });
  assert.equal(((await run({ action: "status" })) as Status).transactions[1]!.dropped, undefined);
  flags.resumed = false;
  assert.deepEqual(await start()({ ...check, send: true }), { ...dropped, recorded: true });
  const status = await run({ action: "status" }) as Status;
  assert.deepEqual([status.pending, status.transactions[1]!.dropped], [null, true]);
  await assert.rejects(run({ action: "report", wantId: fill.wantId, hash: lostFill }), /purchase hash/);
  assert.equal(await run.canResume(), false);
  await start()({ action: "revoke", send: true });
  assert.equal(at.allowance, 0n);
  assert.equal(await run.canResume(), true);
  const after = await run({ action: "status" }) as Status;
  assert.deepEqual(after.transactions.map(tx => [tx.action, tx.nonce, tx.dropped ?? false]),
    [["approve", 8, false], ["fill", 9, true], ["revoke", 9, false]]);
  assert.deepEqual(reports, []);
  assert.deepEqual(writes, ["approve", "fill", "revoke"]);
});

test("the purchase's gas budget holds the journalled spend, the next cost and the revocation reserve, up to the exact limit", async t => {
  // At a 20,000,000 wei gas price an approval costs 68,750 gas at 25,000,000 and reserves 550,000 more for its revocation.
  const approval = fixture(t);
  approval.flags.funds = 10n ** 18n;
  approval.flags.gas = 19_000_000n;
  const fill = await approval.open({ ...want, gasWei: String(618_750n * 25_000_000n) });
  approval.flags.gas = 20_000_001n;
  await assert.rejects(approval.run(fill), /gas limit/);
  assert.deepEqual(approval.writes, []);
  approval.flags.gas = 20_000_000n;
  await approval.run(fill);
  assert.deepEqual(approval.writes, ["approve", "fill"]);

  // The approval's 1,718,755,500,000 wei stays counted. A fill at 167,592,560 wei per gas reserves 100,000 gas and
  // brings the total to exactly 30,000,000,000,000 wei.
  const purchase = fixture(t);
  purchase.flags.funds = 10n ** 18n;
  purchase.flags.gas = 20_000_064n;
  const order = await purchase.open();
  purchase.flags.lost = "approve";
  await assert.rejects(purchase.run(order));
  purchase.flags.lost = "";
  purchase.flags.gas = 134_074_049n;
  await assert.rejects(purchase.start()(order), /gas limit/);
  assert.deepEqual(purchase.writes, ["approve"]);
  purchase.flags.gas = 134_074_048n;
  await purchase.start()(order);
  assert.deepEqual(purchase.writes, ["approve", "fill"]);
  const { transactions } = await purchase.run({ action: "status" }) as Status;
  assert.equal(transactions.reduce((sum, tx) => sum + BigInt(tx.gasWei), 0n) + 100_000n * 167_592_560n, 30_000_000_000_000n);
});

test("a revocation that never landed is dropped and sent again at its nonce", async t => {
  const { open, run, start, flags, at, writes } = fixture(t);
  const fill = await open();
  flags.lost = "approve";
  await assert.rejects(run(fill));
  flags.lost = "";
  flags.resumed = false;
  flags.unknown = "revoke";
  const revoke = { action: "revoke", send: true } as const;
  await assert.rejects(start()(revoke));
  flags.unknown = "";
  await assert.rejects(start()(revoke), /pending/);
  at.at += 121;
  assert.equal(await run.canResume(), false);
  const result = await start()(revoke) as { sent: boolean; dropped: Hash[] };
  assert.deepEqual([result.sent, result.dropped], [true, [digest("revoke")]]);
  assert.equal(at.allowance, 0n);
  assert.equal(await run.canResume(), true);
  const { transactions } = await run({ action: "status" }) as Status;
  assert.deepEqual(transactions.map(tx => [tx.action, tx.nonce, tx.dropped ?? false]),
    [["approve", 8, false], ["revoke", 9, true], ["revoke", 9, false]]);
  assert.deepEqual(writes, ["approve", "revoke", "revoke"]);
});
