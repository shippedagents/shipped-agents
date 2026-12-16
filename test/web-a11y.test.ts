import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DESK, fillJob, heading, openStep, pickWallet, reviewAndSign, SECOND_WALLET, taskId } from "./web-flows.ts";
import { until } from "./desk-world.ts";
import { ENGINE, launch, MISSING, webWorld, type WebWorld } from "./web-world.ts";

/**
 * The web app for a person on a keyboard or a screen reader: axe's WCAG 2.2 A and AA rules over each page state, a
 * hire made with the keyboard alone, errors tied to their fields, each change said once, the accessibility tree of the
 * build sheet, and reduced motion.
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

const AXE = readFileSync(join(import.meta.dirname, "..", "node_modules", "axe-core", "axe.min.js"), "utf8");
const RULES = { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] }, rules: { "heading-order": { enabled: true } } };

/** Every axe violation on the page as it stands, one line each, with the state it was found in. */
async function axe(page: Page, state: string) {
  if (!(await page.evaluate("typeof window.axe"))!.toString().includes("object")) await page.evaluate(AXE);
  const result = (await page.evaluate(`window.axe.run(document, ${JSON.stringify(RULES)})`)) as { violations: { id: string; help: string; nodes: { target: string[] }[] }[] };
  return result.violations.flatMap((v) => v.nodes.map((n) => `${state}: ${v.id} (${v.help}) at ${n.target.join(" ")}`));
}

const it = (name: string, run: () => Promise<void>, only?: "chromium") =>
  test(name, { skip: !browser ? MISSING : only && ENGINE !== only ? "axe runs in Chromium; its rules read the page, not the engine" : false, timeout: 240_000 }, run);

it("axe finds nothing on the build sheet's steps, its errors, the wallet prompt, the quote, the task page, Your work and team controls", async () => {
  const found: string[] = [];
  for (const width of [1440, 390]) {
    const client = await world.wallet({ usdgUnits: 50_000_000n });
    const reviewer = await world.wallet();
    const { page, problems, context } = await world.open({ wallet: client, width, height: width > 400 ? 1000 : 844 });
    await page.goto(`${DESK}/`);
    await heading(page, /./);
    found.push(...(await axe(page, `${width} start`)));
    await page.goto(`${DESK}/hire`);
    await heading(page, "Hire an agent");
    found.push(...(await axe(page, `${width} empty build`)));
    for (const product of ["job", "run", "seat"] as const) {
      const fresh = await world.open({ width, height: 900 });
      await fresh.page.goto(`${DESK}/hire#product=${product}`);
      await fresh.page.locator("h1").waitFor();
      for (const step of ["engagement", "brief", "skills", "terms", "wallet", "review"] as const) {
        await openStep(fresh.page, step);
        found.push(...(await axe(fresh.page, `${width} ${product} ${step}`)));
      }
      // Every step's problems shown at once: the quote is asked for with nothing filled in.
      await fresh.page.getByRole("button", { name: /get a quote$/i }).click();
      await openStep(fresh.page, "brief");
      found.push(...(await axe(fresh.page, `${width} ${product} with its problems`)));
      await fresh.context.close();
    }

    await fillJob(page, { reviewer: reviewer.account.address });
    await openStep(page, "review");
    await page.getByRole("button", { name: "Connect a wallet and get a quote" }).click();
    await page.getByRole("dialog").waitFor();
    found.push(...(await axe(page, `${width} wallet prompt`)));
    // Picking the wallet asks for the quote; the sign steps show once it is in.
    await pickWallet(page);
    await page.locator("#step-review-body .sign-steps").waitFor({ timeout: 20_000 });
    found.push(...(await axe(page, `${width} quote`)));
    await reviewAndSign(page);
    await taskId(page);
    await page.getByRole("heading", { level: 1 }).waitFor();
    found.push(...(await axe(page, `${width} task`)));
    await page.goto(`${DESK}/work`);
    await heading(page, /./);
    found.push(...(await axe(page, `${width} your work`)));
    await page.goto(`${DESK}/seats`);
    await page.getByLabel("Across all your seats").waitFor();
    found.push(...(await axe(page, `${width} team dashboard and bulk hire`)));
    assert.deepEqual(problems, []);
    await context.close();
  }
  assert.deepEqual([...new Set(found)], []);
}, "chromium");

/** Where focus is: its tag, name and box, whether it shows a focus ring, and whether anything covers its centre. */
const FOCUS = `(() => {
  const el = document.activeElement;
  if (!el || el === document.body) return null;
  const style = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  const ring = (style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0) || style.boxShadow !== "none" || Boolean(el.closest(".choice, label.btn") && getComputedStyle(el.closest(".choice, label.btn")).outlineStyle !== "none");
  // Entirely hidden, which WCAG's focus-not-obscured rule forbids, when its top, middle and bottom are each under
  // something else.
  const x = Math.min(innerWidth - 1, Math.max(0, r.left + r.width / 2));
  const ys = [r.top + Math.min(r.height / 2, 6), r.top + r.height / 2, r.bottom - Math.min(r.height / 2, 6)].map((y) => Math.min(innerHeight - 1, Math.max(0, y)));
  const own = (hit) => hit && (el.contains(hit) || hit.contains(el) || el.closest("label")?.contains(hit));
  const hit = document.elementFromPoint(x, ys[0]);
  const covered = !ys.some((y) => own(document.elementFromPoint(x, y)));
  const clipped = !own(hit);
  const name = (el.getAttribute("aria-label") || el.labels?.[0]?.textContent || el.textContent || el.id || "").trim().replace(/\\s+/g, " ").slice(0, 60);
  return { tag: el.tagName.toLowerCase(), id: el.id, name, ring, covered, clipped, shown: r.width > 0 && r.height > 0, style: [el.matches(":focus-visible"), style.outlineStyle, style.outlineWidth, style.boxShadow].join(" "), over: hit ? hit.tagName.toLowerCase() + "." + hit.className + " at " + Math.round(r.top) : "nothing" };
})()`;
type Focus = { tag: string; id: string; name: string; ring: boolean; covered: boolean; clipped: boolean; shown: boolean } | null;

/** Safari on a Mac moves Tab between text fields only, as its users have it unless they change it; Option+Tab reaches every control. */
const TAB = ENGINE === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab";

/**
 * Presses Tab until focus is on what `want` matches, holding every stop on the way to a visible ring that nothing
 * covers. Fails after `most` presses, which is how a trap or an unreachable control shows.
 */
async function tabTo(page: Page, want: (f: NonNullable<Focus>) => boolean, what: string, most = 80, key = TAB) {
  const seen: string[] = [];
  for (let i = 0; i < most; i++) {
    await page.keyboard.press(key);
    // The browser scrolls a focused field into view on its next frames.
    await page.evaluate("new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))");
    let f = (await page.evaluate(FOCUS)) as Focus;
    // A page that updates itself, as the task page does, can move a field after it took focus: read it once more.
    if (f?.covered) {
      await page.waitForTimeout(300);
      f = (await page.evaluate(FOCUS)) as Focus;
    }
    if (!f) continue;
    seen.push(`${f.tag}${f.id ? `#${f.id}` : ""} "${f.name}"`);
    assert.ok(f.shown && f.ring, `a focus ring on ${seen.at(-1)} (${(f as { style?: string }).style})`);
    assert.ok(!f.covered, `${seen.at(-1)} is not hidden when it has focus (${(f as { over?: string }).over})`);
    // The page scrolls a focused field clear of the sticky header and order line (scroll-padding), which WebKit's own
    // focus scrolling does not take into account: there a field can sit partly under the order line, never wholly.
    if (ENGINE !== "webkit") assert.ok(!f.clipped, `${seen.at(-1)} is in full view when it has focus (${(f as { over?: string }).over})`);
    if (want(f)) return seen;
  }
  assert.fail(`${what} was not reached by keyboard. Stops: ${seen.join(", ")}`);
}

/** Opens the step whose heading has focus, with Enter, unless it is open already. */
async function expand(page: Page) {
  if ((await page.evaluate("document.activeElement.getAttribute('aria-expanded')")) !== "true") await page.keyboard.press("Enter");
}

it("a job hired with the keyboard alone: every step reached in order with a visible focus, the wallet prompt operated, and nothing traps focus", async () => {
  const client = await world.wallet({ usdgUnits: 50_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  await page.goto(`${DESK}/hire#product=job`);
  await heading(page, "Hire an agent for a job");
  const order = await tabTo(page, (f) => f.name === "Skip to main content", "the skip link", 3);
  await page.keyboard.press("Enter");
  const heads = await tabTo(page, (f) => f.id === "step-engagement", "step 01");
  assert.ok(heads.length < 12, `the build sheet is near the top of the tab order: ${heads.join(", ")}`);
  await tabTo(page, (f) => f.id === "step-brief", "step 02");
  await expand(page);
  await tabTo(page, (f) => f.id === "c-title", "the title");
  await page.keyboard.type("Market scan of x402 sellers");
  await tabTo(page, (f) => f.id === "c-brief", "the brief");
  await page.keyboard.type("Find the five largest x402 sellers on Base and list each with its price, what it sells and a source.");
  await tabTo(page, (f) => f.tag === "button" && f.name === "Continue", "Continue under the brief");
  await page.keyboard.press("Enter");
  await until(async () => ((await page.evaluate(FOCUS)) as Focus)?.id === "step-skills", "focus on the next step");
  await tabTo(page, (f) => f.id === "step-terms", "step 04");
  await expand(page);
  await tabTo(page, (f) => f.id === "c-amount", "the price");
  await page.keyboard.type("10");
  await tabTo(page, (f) => f.tag === "button" && f.name === "In 3 days", "a deadline");
  await page.keyboard.press("Enter");
  await tabTo(page, (f) => f.id === "c-reviewerWallet", "the reviewer wallet, a second wallet of the client's to start with");
  await page.keyboard.type(SECOND_WALLET);
  await tabTo(page, (f) => f.id === "step-review", "step 06");
  await expand(page);
  await tabTo(page, (f) => f.name === "Connect a wallet and get a quote", "the quote button");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  await tabTo(page, (f) => f.name.includes("Test Wallet"), "the wallet in the prompt", 10);
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Review what you sign" }).waitFor({ timeout: 20_000 });
  await tabTo(page, (f) => f.name === "Review what you sign", "Review what you sign");
  await page.keyboard.press("Enter");
  await page.getByText("The quote checks out").waitFor({ timeout: 20_000 });
  await tabTo(page, (f) => /^Sign with your wallet$/.test(f.name), "the signature", 40);
  await page.keyboard.press("Enter");
  await taskId(page);
  await page.getByRole("heading", { level: 1 }).waitFor();
  // The task page fills in after its heading: the hire's state as the job is funded and the agent starts, and the
  // column beside it once the terms are read, which makes the page about 200 px taller. A link focused before that
  // keeps its place while the page grows under it and can end up below the window. The walk starts once both are in.
  await page.getByText("The agent is working.").first().waitFor({ timeout: 20_000 });
  await page.locator(".aside").getByText("Price", { exact: true }).waitFor();

  // No trap: Tab runs through the task page and out of it, and Shift+Tab comes back.
  const out = await tabTo(page, (f) => f.name === "shippedagents.com", "the last link on the page", 120);
  assert.ok(out.length > 3);
  await tabTo(page, (f) => f.name === "Skip to main content", "the first stop again", 120, `Shift+${TAB}`);
  // The wallet prompt keeps focus while it is open, and Escape closes it and gives focus back.
  const other = await world.open({ wallet: await world.wallet() });
  await other.page.goto(`${DESK}/hire#product=job`);
  await heading(other.page, "Hire an agent for a job");
  await tabTo(other.page, (f) => f.name === "Connect wallet", "the wallet button in the header", 12);
  await other.page.keyboard.press("Enter");
  await other.page.getByRole("dialog").waitFor();
  for (let i = 0; i < 8; i++) {
    await other.page.keyboard.press(TAB);
    assert.equal(await other.page.evaluate("document.activeElement === document.body || Boolean(document.activeElement.closest('dialog[open]'))"), true, "focus stays in the prompt");
  }
  await other.page.keyboard.press("Escape");
  await other.page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(await other.page.evaluate("document.activeElement.textContent.trim()"), "Connect wallet", "focus is back where it was");
  assert.deepEqual(other.problems, []);
  await other.context.close();
  assert.deepEqual(problems, []);
  assert.ok(order.length <= 3);
  await context.close();
});

it("every error is tied to its field: each field marked invalid is described by its error, and no error stands alone", async () => {
  for (const product of ["job", "run", "seat"] as const) {
    const { page, problems, context } = await world.open();
    await page.goto(`${DESK}/hire#product=${product}`);
    await page.locator("h1").waitFor();
    const stepWithError = product === "seat" ? "wallet" : "terms";
    await openStep(page, stepWithError);
    if (product === "run") await page.getByRole("textbox", { name: "Payment addresses" }).fill("invalid");
    if (product === "seat") await page.getByRole("textbox", { name: "Model use a month" }).fill("0");
    await openStep(page, "review");
    await page.getByRole("button", { name: /get a quote$/i }).click();
    for (const step of ["brief", stepWithError] as const) {
      await openStep(page, step);
      const tied = (await page.evaluate(`(() => {
        const out = [];
        const fields = [...document.querySelectorAll("[aria-invalid=true]")];
        if (!fields.length) out.push("no field is marked invalid");
        for (const f of fields) {
          const ids = (f.getAttribute("aria-describedby") || "").split(/\\s+/).filter(Boolean);
          const said = ids.map((id) => document.getElementById(id)?.textContent?.trim()).filter(Boolean);
          if (!said.some((t) => t.length > 3)) out.push((f.id || f.tagName) + " is invalid with no error read with it");
        }
        const described = new Set(fields.flatMap((f) => (f.getAttribute("aria-describedby") || "").split(/\\s+/)));
        for (const e of document.querySelectorAll(".field-error")) if (e.getClientRects().length && !described.has(e.id) && e.tabIndex < 0) out.push("the error " + (e.id || e.textContent.slice(0, 40)) + " is tied to no field");
        return out;
      })()`)) as string[];
      assert.deepEqual(tied, [], `${product} ${step}`);
    }
    assert.deepEqual(problems, []);
    await context.close();
  }
});

it("the accessibility tree of the build sheet: six steps by name with their state, the open step's fields by label, and the live line", async () => {
  const { page, problems, context } = await world.open();
  await page.goto(`${DESK}/hire#product=job`);
  await heading(page, "Hire an agent for a job");
  await openStep(page, "brief");
  const sheet = await page.getByRole("list", { name: "Build sheet" }).ariaSnapshot();
  for (const [n, title] of [["01", "Engagement"], ["02", "Brief"], ["03", "Skills"], ["04", "Terms"], ["05", "Wallet"], ["06", "Review and sign"]]) {
    assert.match(sheet, new RegExp(`- heading "${n} ${title}[^"]*" \\[level=2\\]`), `step ${n} is a heading`);
    assert.match(sheet, new RegExp(`- button "${n} ${title}[^"]*"( \\[expanded\\])?`), `step ${n} is a button`);
  }
  assert.match(sheet, /- button "02 Brief[^"]*" \[expanded\]/, "the open step says so");
  assert.match(sheet, /- region "02 Brief[^"]*":/, "its body is a region named by its heading");
  assert.match(sheet, /- textbox "Title"/);
  assert.match(sheet, /- textbox "Brief"/);
  assert.equal(await page.locator("#order-news").getAttribute("role"), "status");
  assert.equal(await page.locator(".order-line").getAttribute("aria-labelledby"), "order-title");
  assert.deepEqual(problems, []);
  await context.close();
});

it("reduced motion is honoured: nothing on the page moves for longer than a frame", async () => {
  const moving = async (motion: "reduce" | "no-preference") => {
    const { page, problems, context } = await world.open({ motion });
    await page.goto(`${DESK}/hire#product=job`);
    await heading(page, "Hire an agent for a job");
    await openStep(page, "review");
    const long = (await page.evaluate(`document.getAnimations().map((a) => a.effect.getComputedTiming()).filter((t) => t.activeDuration > 20).length`)) as number;
    const transitions = (await page.evaluate(`[...document.querySelectorAll(".btn, input, a")].filter((el) => getComputedStyle(el).transitionDuration.split(",").some((d) => parseFloat(d) > 0.02)).length`)) as number;
    assert.deepEqual(problems, []);
    await context.close();
    return long + transitions;
  };
  assert.equal(await moving("reduce"), 0);
  assert.ok((await moving("no-preference")) > 0, "and without it, the page's own motion is there to hold back");
});
