import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { DESK, heading, pickWallet } from "./web-flows.ts";
import { until } from "./desk-world.ts";
import { launch, MISSING, webWorld, type TestWallet, type WebWorld } from "./web-world.ts";

/**
 * Every state sentence the client of a job meets on its task page and its report page, at 1440 and 390 px wide: the
 * job waiting for its money, at work, step one waiting for a ruling while the report is sealed, an acceptance being
 * released, the released report, and each ending. In Chromium, and in WebKit or Firefox with WEB_BROWSER.
 */
const browser = await launch();
let world: WebWorld;

before(async () => {
  if (browser) world = await webWorld({ browser });
});
after(async () => {
  await browser?.close();
  world?.stop();
});

type Page = import("playwright-core").Page;

const WIDTHS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];

const now = () => Math.floor(Date.now() / 1000);

/** Puts a task in a state as the desk's store would hold it, past the moves the desk itself allows. */
const setTask = (id: string, fields: Record<string, unknown>) => {
  const names = Object.keys(fields);
  world.store.db.prepare(`update tasks set ${names.map((n) => `${n} = ?`).join(", ")} where id = ?`).run(...(names.map((n) => fields[n]) as never[]), id);
};

/** A job of `client`'s with `reviewer` as its reviewer wallet, accepted and open; delivered with step one if asked. */
async function jobOf(client: TestWallet, reviewer: TestWallet, delivered: boolean) {
  const q = await world.quote({ product: "job", client: client.account.address, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: now() + 2 * 3600, reviewer: reviewer.account.address });
  const accepted = await world.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await world.sign(client.account, q) });
  const body = (await accepted.json()) as { task?: { id: string }; error?: string; detail?: string };
  if (!body.task) throw new Error(`the job was not accepted: ${accepted.status} ${body.error}: ${body.detail}`);
  const taskId = body.task.id;
  await until(() => world.store.tasks.get(taskId)!.state === "awaiting_funds", "the job to open");
  if (!delivered) return taskId;
  world.fundJob();
  await world.deliver(taskId);
  await world.postDelivered(taskId);
  return taskId;
}

/**
 * Where the page is wider than the screen, as a list of what overflows; empty when nothing does. When the page scrolls
 * sideways, the widest element that reaches past the screen is named with its text, so a failure says what to fix.
 */
const overflow = (page: Page) =>
  page.evaluate(`(() => {
    const width = document.documentElement.clientWidth;
    const out = [];
    const describe = (el) => el.tagName.toLowerCase() + (el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\\s+/).join(".") : "") + " \\"" + (el.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 80) + "\\"";
    if (document.documentElement.scrollWidth > width) {
      // How far each element reaches: its box, or its content where that overflows the box. The furthest wins, and
      // of those reaching as far, the innermost.
      let widest = null;
      for (const el of document.body.querySelectorAll("*")) {
        const box = el.getBoundingClientRect();
        if (!box.width) continue;
        const reach = Math.max(box.right, box.left + el.scrollWidth);
        if (reach <= width + 0.5) continue;
        if (!widest || reach > widest.reach + 0.5 || (Math.abs(reach - widest.reach) <= 0.5 && widest.el.contains(el))) widest = { el, reach };
      }
      out.push("the page scrolls sideways: " + document.documentElement.scrollWidth + " px for " + width + (widest ? ", widest " + describe(widest.el) + " to " + Math.round(widest.reach) + " px" : ""));
    }
    for (const el of document.querySelectorAll(".page-head, .stamp, .notice, .btn")) {
      const box = el.getBoundingClientRect();
      if (box.width && box.right > width + 0.5) out.push(describe(el) + " runs off the screen");
    }
    return out;
  })()`) as Promise<string[]>;

interface Shown {
  name: string;
  set: Record<string, unknown>;
  stamp: string;
  line: string | RegExp;
  /** The report page: its heading and lede while sealed, or the button that reads a released report. */
  report?: { heading: string; lede: RegExp } | { button: string };
}

/** Each state of a job delivered in two steps, as the desk's store holds it, and what the client is told. */
const DELIVERED: Shown[] = [
  {
    name: "step one waits for the ruling",
    set: { state: "delivered", outcome: null, released_at: null },
    stamp: "Delivered",
    line: "Step one is delivered and waits for the reviewer's ruling. The report is sealed until the reviewer accepts the work on chain.",
    report: { heading: "This report is sealed", lede: /^The report is sealed until the reviewer accepts the work on chain; the desk releases it to the client and the reviewer within a minute of seeing the acceptance\./ },
  },
  {
    name: "an acceptance being released",
    set: { state: "paid", outcome: "accepted", released_at: null },
    stamp: "Paid",
    line: "The reviewer accepted the work and the agent was paid. The desk releases the report once it sees the acceptance on chain, usually within a minute.",
    report: { heading: "The report is on its way", lede: /^The reviewer accepted the work on chain\. The desk releases the report to the client and the reviewer within a minute\.$/ },
  },
  {
    name: "the released report",
    set: { state: "paid", outcome: "accepted", released_at: now() },
    stamp: "Paid",
    line: "The reviewer accepted the work and the agent was paid. The report is released to the client and the reviewer.",
    report: { button: "Sign and read the report" },
  },
  {
    name: "a rejection",
    set: { state: "refunded", outcome: "rejected", released_at: null },
    stamp: "Rejected",
    line: "The reviewer rejected the work. Shipped's registry credits the client the price and the agent's bond, less the reviewer's fee, until the client withdraws it. The report stays sealed; the client keeps step one.",
    report: { heading: "This report stays sealed", lede: /^The reviewer rejected the work, so the report stays sealed/ },
  },
  {
    name: "no ruling in time",
    set: { state: "refunded", outcome: "silence", released_at: null },
    stamp: "No ruling",
    line: "Nobody ruled before the review window closed. Shipped's registry credits the client its price, and the agent keeps only its own bond. The report stays sealed; the client keeps step one.",
    report: { heading: "This report stays sealed", lede: /^Nobody ruled before the review window closed/ },
  },
  {
    name: "a ruling that the job cannot be judged",
    set: { state: "refunded", outcome: "invalid", released_at: null },
    stamp: "Not judged",
    line: "The reviewer ruled that the job cannot be judged, which settles as if nobody had ruled: Shipped's registry credits the client its price, and the agent keeps only its own bond. The report stays sealed; the client keeps step one.",
    report: { heading: "This report stays sealed", lede: /^The reviewer ruled that the job cannot be judged/ },
  },
];

/** The states before a report, and the endings that leave none, on a job never delivered. */
const UNDELIVERED: Shown[] = [
  { name: "waiting for the client's payment", set: { state: "awaiting_funds", funded_at: null }, stamp: "Waiting for funds", line: "The job is open. It waits for your payment, then for the agent's bond." },
  { name: "funded, waiting for the agent's bond", set: { state: "awaiting_funds", funded_at: now() }, stamp: "Funded", line: /^Your payment is in\. The agent posts its 1 USDG bond when it starts, usually within a minute\.$/ },
  { name: "at work", set: { state: "working" }, stamp: "Working", line: /^The agent is working\./ },
  { name: "given up by the agent", set: { state: "refunded", outcome: "conceded", error: null }, stamp: "Given up", line: "The agent gave the job up, and Shipped's registry credited the client's whole payment back." },
  { name: "closed unfunded", set: { state: "refunded", outcome: "unfunded", error: null }, stamp: "Closed", line: "The job was not funded in time for the agent to take it, so the agent closed it." },
  { name: "stopped", set: { state: "failed", outcome: null, error: "The run failed 3 times: the model did not answer." }, stamp: "Stopped", line: "The task stopped. The run failed 3 times: the model did not answer." },
];

async function check(page: Page, settled: () => Promise<void>, taskId: string, shown: Shown) {
  for (const size of WIDTHS) {
    const at = `${shown.name} at ${size.width} px`;
    await page.setViewportSize(size);
    await page.goto(`${DESK}/tasks/${taskId}`);
    const lede = page.locator(".page-head .lede");
    await until(async () => ((await lede.textContent()) ?? "").trim().length > 0 && (await page.locator(".stamp").first().textContent())?.trim() === shown.stamp, `${at}: the stamp ${shown.stamp}`, 20_000).catch(async () => {
      assert.fail(`${at}: the stamp reads ${await page.locator(".stamp").first().textContent()}, the line ${await lede.textContent()}`);
    });
    const line = ((await lede.textContent()) ?? "").trim();
    if (typeof shown.line === "string") assert.equal(line, shown.line, at);
    else assert.match(line, shown.line, at);
    assert.ok(await lede.isVisible(), `${at}: the line is on the screen`);
    assert.deepEqual(await overflow(page), [], `${at}: the task page fits`);
    // A refund's section reads Shipped's registry once the wallet is back on the page. Leaving before that read starts
    // has WebKit refuse it as the page goes, with a console error, so the page is read to the end as a person would.
    if (shown.set.state === "refunded" || shown.set.state === "failed") await page.getByText(/^Shipped's (job )?registry holds /).waitFor({ timeout: 20_000 });
    await settled();
    if (!shown.report) continue;
    await page.goto(`${DESK}/tasks/${taskId}/report`);
    if ("button" in shown.report) {
      await page.getByRole("button", { name: shown.report.button }).waitFor({ timeout: 20_000 });
    } else {
      await heading(page, shown.report.heading);
      assert.match(((await page.locator(".page-head .lede").textContent()) ?? "").trim(), shown.report.lede, at);
    }
    assert.deepEqual(await overflow(page), [], `${at}: the report page fits`);
    if (size.width === 390) {
      // Engines differ on where a URL or a UUID may break, so the line must wrap where none can.
      await page.evaluate(`document.querySelector(".page-head .lede").textContent = "${"0".repeat(400)}"`);
      assert.deepEqual(await overflow(page), [], `${at}: a value with no place to break still fits`);
    }
    await settled();
  }
}

test("every state sentence a job's client meets, on the task page and the report page, at 1440 and 390 px", { skip: browser ? false : MISSING, timeout: 300_000 }, async () => {
  const client = await world.wallet({ usdgUnits: 50_000_000n });
  const reviewer = await world.wallet();
  const { page, problems, context, settled } = await world.open({ wallet: client });
  const delivered = await jobOf(client, reviewer, true);
  await page.goto(`${DESK}/tasks/${delivered}`);
  await page.getByRole("button", { name: "Connect wallet" }).click();
  await pickWallet(page);
  // A connected wallet loads the task page's actions. Firefox reports a module load that leaving the page cuts short
  // as failing its integrity check, with the hash of no bytes, so the page settles before the test leaves it.
  await settled();
  for (const shown of DELIVERED) {
    setTask(delivered, shown.set);
    await check(page, settled, delivered, shown);
  }
  const open = await jobOf(client, reviewer, false);
  for (const shown of UNDELIVERED) {
    setTask(open, shown.set);
    await check(page, settled, open, shown);
  }
  assert.deepEqual(problems, []);
  await context.close();
});

test("a paid job shows the released report without a reload", { skip: browser ? false : MISSING, timeout: 90_000 }, async () => {
  const client = await world.wallet({ usdgUnits: 50_000_000n });
  const taskId = await jobOf(client, await world.wallet(), true);
  const { page, context } = await world.open({ wallet: client });
  try {
    setTask(taskId, { state: "paid", outcome: "accepted", released_at: null });
    await page.goto(`${DESK}/tasks/${taskId}`);
    await page.getByRole("link", { name: "Read step one" }).waitFor();
    setTask(taskId, { released_at: now() });
    await page.getByRole("link", { name: "Read the report" }).waitFor({ timeout: 20_000 });
    await page.getByText(/The task is settled/).waitFor();
  } finally {
    await context.close();
  }
});

test("the reviewer of a job delivered in two steps is told to read step one and rule, at 1440 and 390 px", { skip: browser ? false : MISSING, timeout: 120_000 }, async () => {
  const client = await world.wallet({ usdgUnits: 50_000_000n });
  const reviewer = await world.wallet();
  const taskId = await jobOf(client, reviewer, true);
  const { page, problems, context, settled } = await world.open({ wallet: reviewer });
  await page.goto(`${DESK}/tasks/${taskId}`);
  await page.getByRole("button", { name: "Connect wallet" }).click();
  await pickWallet(page);
  for (const size of WIDTHS) {
    await settled();
    await page.setViewportSize(size);
    await page.goto(`${DESK}/tasks/${taskId}`);
    await page.getByText("Read step one, then accept or reject the work from this wallet. Accepting pays the agent and releases the report to you and the client; rejecting credits the client.").waitFor({ timeout: 20_000 });
    await page.getByRole("heading", { name: "Your ruling" }).waitFor({ timeout: 20_000 });
    assert.deepEqual(await overflow(page), [], `the reviewer's task page fits at ${size.width} px`);
  }
  assert.deepEqual(problems, []);
  await context.close();
});
