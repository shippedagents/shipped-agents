import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { DESK, fillJob, heading, openStep, pickWallet, reviewAndSign, taskId } from "./web-flows.ts";
import { until } from "./desk-world.ts";
import { launch, MISSING, webWorld, type WebWorld } from "./web-world.ts";

/**
 * The build sheet and the task page on two phone screens, measured rather than looked at: nothing wider than the
 * screen, every tap target at least 44 by 44 px, the first field above the order line, and the wallet prompt in reach.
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

const PHONES = [
  { width: 390, height: 844 },
  { width: 360, height: 800 },
];
const STEPS = ["engagement", "brief", "skills", "terms", "wallet", "review"] as const;
const TITLES = { job: "Hire an agent for a job", run: "Commission a run", seat: "Take a monthly seat" };

/**
 * What a phone screen gets wrong on the page as it stands: the page or anything in it wider than the screen, and
 * controls a finger cannot hit. A link inside running text is exempt, as WCAG's target size rule exempts it; a radio
 * or a checkbox counts by the label around it.
 */
const MEASURE = `(() => {
  const width = document.documentElement.clientWidth;
  const out = [];
  if (document.documentElement.scrollWidth > width) out.push("the page scrolls sideways: " + document.documentElement.scrollWidth + " px for " + width);
  const name = (el) => (el.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || el.name || el.id || el.tagName).trim().replace(/\\s+/g, " ").slice(0, 48);
  const targets = "button, a[href], input:not([type=hidden]), select, textarea, summary, [role=button], [role=tab], [tabindex]:not([tabindex='-1'])";
  for (const el of document.querySelectorAll(targets)) {
    if (el.closest("[aria-hidden=true], .visually-hidden:not(:focus-within)") && !(el.type === "radio" || el.type === "checkbox")) continue;
    const own = el.getBoundingClientRect();
    if (!own.width && !own.height) continue;
    if (getComputedStyle(el).visibility === "hidden") continue;
    if (el.tagName === "A" && getComputedStyle(el).display === "inline" && el.closest("p, li, dd, td, figcaption")) continue;
    const label = (el.type === "radio" || el.type === "checkbox") ? el.closest("label") : null;
    let box = label ? label.getBoundingClientRect() : own;
    // A target widened past its border by an absolutely placed ::after counts at the size it takes taps.
    const after = getComputedStyle(el, "::after");
    if (!label && after.content !== "none" && after.position === "absolute") {
      const edge = (v) => (v === "auto" ? 0 : parseFloat(v) || 0);
      const top = own.top + edge(after.top), bottom = own.bottom - edge(after.bottom), left = own.left + edge(after.left), right = own.right - edge(after.right);
      box = { top, bottom, left, right, width: right - left, height: bottom - top };
    }
    // Placed wholly off the screen until it has focus, as a skip link is.
    if (box.left >= width || box.right <= 0) continue;
    if (box.right > width + 0.5 || box.left < -0.5) out.push(el.tagName.toLowerCase() + " \\"" + name(label || el) + "\\" runs off the screen");
    if (box.width < 43.5 || box.height < 43.5) out.push(el.tagName.toLowerCase() + " \\"" + name(label || el) + "\\" is " + Math.round(box.width) + " by " + Math.round(box.height) + " px");
  }
  return out;
})()`;

const measure = async (page: Page, where: string) => ((await page.evaluate(MEASURE)) as string[]).map((p) => `${where}: ${p}`);

const it = (name: string, run: () => Promise<void>) => test(name, { skip: browser ? false : MISSING, timeout: 240_000 }, run);

it("every step of the build sheet fits a phone: nothing wider than the screen, every tap target 44 px, the first field above the order line", async () => {
  const found: string[] = [];
  for (const phone of PHONES) {
    const at = `${phone.width}x${phone.height}`;
    const first = await world.open(phone);
    await first.page.goto(`${DESK}/hire`);
    await heading(first.page, "Hire an agent");
    const field = (await first.page.getByText("A job", { exact: true }).first().boundingBox())!;
    const line = (await first.page.locator(".order-line").boundingBox())!;
    if (field.y + field.height > line.y) found.push(`${at}: the first field ends at ${Math.round(field.y + field.height)} px, below the order line at ${Math.round(line.y)} px`);
    found.push(...(await measure(first.page, `${at} empty build`)));
    assert.deepEqual(first.problems, []);
    await first.context.close();
    for (const product of ["job", "run", "seat"] as const) {
      const { page, problems, context } = await world.open(phone);
      await page.goto(`${DESK}/hire#product=${product}`);
      await heading(page, TITLES[product]);
      for (const step of STEPS) {
        await openStep(page, step);
        await page.locator(`#step-${step}-body`).waitFor();
        found.push(...(await measure(page, `${at} ${product} ${step}`)));
      }
      assert.deepEqual(problems, []);
      await context.close();
    }
  }
  assert.deepEqual([...new Set(found)], []);
});

it("the team dashboard and purchase form fit a phone with reachable team controls", async () => {
  for (const phone of PHONES) {
    const { page, context, problems } = await world.open(phone);
    await page.goto(`${DESK}/seats#take-allSeats`);
    await heading(page, "Your seats");
    await page.getByLabel("Across all your seats").waitFor();
    assert.deepEqual(await measure(page, `team page at ${phone.width}`), []);
    assert.deepEqual(problems, []);
    await context.close();
  }
});

it("a hundred seats are hired on a phone in two wallet prompts, and the dashboard folds them to lines that open one at a time", async () => {
  for (let i = world.store.agents.idle("seat").length; i < 100; i++) await world.addAgent("seat");
  const price = Number(world.config.prices.seat) / 1e6;
  const wallet = await world.wallet({ usdgUnits: world.config.prices.seat * 100n });
  const { page, context, problems } = await world.open({ ...PHONES[1]!, wallet });
  // This browser already keeps as many hires as it lists.
  await page.addInitScript((items) => localStorage.getItem("sa:work") ?? localStorage.setItem("sa:work", items), JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ kind: "submission", id: `s${i}`, product: "listing", title: `Listing ${i}`, at: 1 }))));
  await page.goto(`${DESK}/seats#take-seats`);
  await page.locator("#fleet-open").getByRole("button", { name: "Connect wallet" }).click();
  await pickWallet(page);
  await page.getByText(`Choose 2 to 100 seats at ${price} USDG each for a month.`).waitFor();
  await page.getByRole("button", { name: "Sign and pay for 2 seats" }).waitFor({ timeout: 20_000 });
  const count = page.getByLabel("Seats", { exact: true });
  await count.click();
  await count.press("ControlOrMeta+a");
  await count.pressSequentially("100");
  await page.getByLabel("What every seat works on", { exact: true }).fill("Answer our partner inbox and keep notes on every thread.");
  await page.getByText(`Your wallet asks twice: once to sign for all 100 seats, then once for one payment of ${price * 100} USDG.`).waitFor();
  await page.getByRole("button", { name: "Sign and pay for 100 seats" }).click();
  await page.getByText("All 100 new seats are ready for messages.").waitFor({ timeout: 60_000 });
  assert.equal(wallet.calls.filter((method) => /^eth_sign|^personal_sign/.test(method)).length, 2, "the wallet asked twice");
  assert.deepEqual(await measure(page, "after hiring a hundred seats"), []);
  const kept = JSON.parse((await page.evaluate(() => localStorage.getItem("sa:work")))!) as { kind: string; title: string; seats?: string[] }[];
  assert.deepEqual([kept.length, kept[0]!.kind, kept[0]!.title, kept[0]!.seats!.length, kept.at(-1)!.title], [100, "team", "Team of 100 seats", 100, "Listing 98"], "the team is one entry, so one earlier item makes room for it");
  await page.getByText("Team of 100 seats").click();
  assert.equal(await page.locator(".fold a").count(), 200, "its seats, under the hire's own confirmation and in the list kept here");

  await page.getByRole("button", { name: "Sign and open your seats" }).click();
  await page.getByRole("heading", { name: /^100 seats held by/ }).waitFor({ timeout: 20_000 });
  assert.equal(await page.locator(".fleet-seat summary").count(), 100);
  assert.equal(await page.locator(".fleet-seat textarea").count(), 0, "no seat's form is drawn until it is opened");
  const first = page.locator(".fleet-seat").first();
  await first.locator("summary").click();
  await first.getByRole("textbox").fill("Draft replies to the three newest partner threads.");
  await first.getByRole("button", { name: "Send" }).click();
  await first.locator("summary").getByText(/Working|Done|Stopped/).waitFor({ timeout: 20_000 });
  assert.deepEqual(await measure(page, "with a hundred seats listed"), []);
  assert.deepEqual(problems, []);
  await context.close();
});

it("a team whose payment is still settling is followed on the page, with paying held until it lands, and no API address shown", async () => {
  for (let i = world.store.agents.idle("seat").length; i < 2; i++) await world.addAgent("seat");
  const price = Number(world.config.prices.seat) / 1e6;
  const wallet = await world.wallet({ usdgUnits: world.config.prices.seat * 2n });
  const { page, context, problems } = await world.open({ ...PHONES[0]!, wallet });
  await page.goto(`${DESK}/seats#take-seats`);
  await page.locator("#fleet-open").getByRole("button", { name: "Connect wallet" }).click();
  await pickWallet(page);
  await page.getByText(`Choose 2 to 100 seats at ${price} USDG each for a month.`).waitFor();
  const pay = page.getByRole("button", { name: "Sign and pay for 2 seats" });
  await pay.waitFor({ timeout: 20_000 });
  // The form is drawn again once the wallet's session is read, so the brief is written until it stays.
  const brief = page.getByLabel("What every seat works on", { exact: true });
  await until(async () => {
    if ((await brief.inputValue()) === "") await brief.fill("Answer our partner inbox and keep notes on every thread.");
    return !(await pay.isDisabled());
  }, "the form to take the hire", 20_000);
  world.settling.pending = true;
  try {
    await pay.click();
    await page.getByText("Your payment is still settling. Do not pay again").first().waitFor({ timeout: 30_000 });
  } finally {
    world.settling.pending = false;
  }
  assert.equal(await pay.isDisabled(), true, "paying again is held while the payment settles");
  const shown = await page.locator("main").innerText();
  assert.doesNotMatch(shown, /\/v1\/|https?:\/\//, "no API address on the page");
  assert.equal(await page.locator(".notice").filter({ hasText: "The desk said no" }).count(), 0);

  // The chain shows the money: the desk's next pass takes the seats, and the page says so and lets the form go.
  world.store.db.prepare("update till_payments set created_at = created_at - 600 where state = 'pending'").run();
  await world.desk.tick();
  await page.getByText("All 2 new seats are ready for messages.").waitFor({ timeout: 30_000 });
  await until(async () => !(await pay.isDisabled()), "the form to take a hire again");
  assert.deepEqual(problems, []);
  await context.close();
});

it("on a phone the wallet prompt opens in reach, and the task page fits after signing", async () => {
  const found: string[] = [];
  for (const phone of PHONES) {
    const at = `${phone.width}x${phone.height}`;
    const client = await world.wallet({ usdgUnits: 50_000_000n });
    const reviewer = await world.wallet();
    const { page, problems, context } = await world.open({ ...phone, wallet: client });
    await fillJob(page, { reviewer: reviewer.account.address });
    await openStep(page, "review");
    await page.getByRole("button", { name: "Connect a wallet and get a quote" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    const wallet = dialog.getByRole("button", { name: "Test Wallet" });
    const box = (await wallet.boundingBox())!;
    if (box.y < 0 || box.y + box.height > phone.height) found.push(`${at}: the wallet's button is outside the screen at ${Math.round(box.y)} px`);
    found.push(...(await measure(page, `${at} wallet prompt`)));
    // Picking the wallet asks for the quote; the sign steps show once it is in.
    await pickWallet(page);
    await page.locator("#step-review-body .sign-steps").waitFor({ timeout: 20_000 });
    found.push(...(await measure(page, `${at} quote`)));
    await reviewAndSign(page);
    const id = await taskId(page);
    await page.getByRole("heading", { level: 1 }).waitFor();
    // A string predicate would be compiled in the page, which its policy refuses: poll from here instead.
    await until(async () => !(await page.evaluate("Boolean(document.querySelector('.spinner'))")), "the task page to settle", 20_000).catch(() => undefined);
    found.push(...(await measure(page, `${at} task ${id.slice(0, 8)}`)));
    assert.deepEqual(problems, []);
    await context.close();
  }
  assert.deepEqual([...new Set(found)], []);
});
