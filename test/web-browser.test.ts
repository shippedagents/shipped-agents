import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyMessage, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { canonical, hashJson } from "@shippedcalls/sdk";
import { INVITE_REFUSED, newCode } from "../src/invites.ts";
import { notebookRoot } from "../src/notes.ts";
import { briefsMessage, seatMessage } from "../src/signing.ts";
import { DESK, fillJob, fillRun, fillSeat, getQuote, heading, listKeyed, listProduct, openSeat, openStep, pickWallet, reaches, reopenConsole, reviewAndSign, SECOND_WALLET, seatTab, skillFolder, taskId } from "./web-flows.ts";
import { FIGURE_VERSION } from "../src/figure/version.ts";
import { until } from "./desk-world.ts";
import { checkedPart, MARKUP, record } from "./runreport.fixture.ts";
import { launch, MISSING, webWorld, type JobCall, type WebWorld } from "./web-world.ts";

/**
 * Real flows against the desk on anvil, in Chromium, or in WebKit or Firefox with WEB_BROWSER: the page signs with an
 * injected EIP-1193 wallet backed by a local account, pays over x402 into the desk's till, and checks reports in the
 * page. Skipped when Playwright's browser is not in the local cache.
 */
const browser = await launch();
let world: WebWorld;
const jobs: JobCall[] = [];

before(async () => {
  if (browser) world = await webWorld({ browser, jobs });
});
after(async () => {
  await browser?.close();
  world?.stop();
});

/** What an agent may pass on from what it read, and how every page shows it. */
const HOSTILE = "ok \u001b[2J\u001b]0;owned\u0007 \u202eevil\u202c \u2066iso\u2069 nul\u0000 \ud800 end";
const HOSTILE_SHOWN = "ok \\u{001B}[2J\\u{001B}]0;owned\\u{0007} \\u{202E}evil\\u{202C} \\u{2066}iso\\u{2069} nul\\u{0000} \\u{D800} end";
const RAW_CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/;

/** With WEB_FAIL_SHOTS set to a folder, a failing flow leaves a screenshot of every open page there. */
const it = (name: string, run: () => Promise<void>) =>
  test(name, { skip: browser ? false : MISSING, timeout: 120_000 }, async () => {
    try {
      await run();
    } catch (error) {
      const dir = process.env.WEB_FAIL_SHOTS;
      if (dir && browser) {
        let n = 0;
        for (const context of browser.contexts()) for (const page of context.pages()) await page.screenshot({ path: `${dir}/${name.slice(0, 24).replace(/\W+/g, "-")}-${n++}.png`, fullPage: true }).catch(() => undefined);
      }
      throw error;
    }
  });

const figureDrawn = (page: import("playwright-core").Page, within: string) =>
  page.locator(`${within} .figure3d[data-whole=true] canvas`).waitFor({ timeout: 30_000 });

it("a new job's Terms step starts on a second wallet of the client's, says what it is for and what to do with one, and offers Shipped's council", async () => {
  const { page, problems, context } = await world.open();
  await page.goto(`${DESK}/hire#product=job`);
  await heading(page, "Hire an agent for a job");
  await openStep(page, "terms");
  const choices = page.locator("#step-terms-body .choice").filter({ has: page.locator('input[name="c-reviewer"]') });
  assert.deepEqual((await choices.locator("strong").allInnerTexts()).map((t) => t.trim()), ["A second wallet of yours", "Shipped's council"], "the buyer's own wallet comes first");
  assert.equal(await choices.nth(0).locator("input").isChecked(), true);
  assert.equal(await choices.nth(1).locator("input").isChecked(), false);
  await page.getByText(/^An address of yours other than the one that pays\. A rejection refunds the paying wallet, so Shipped's registry does not let it judge its own job/).waitFor();
  await page.getByText(/Only one wallet\? Add a second account in your wallet app, paste its address here and send it a little ETH on Robinhood Chain for the ruling, or choose Shipped's council\./).waitFor();
  await page.getByLabel("Reviewer wallet").waitFor();
  assert.deepEqual(problems, []);
  await context.close();
});

it("a record page's Connect wallet link opens the web app with its wallet picker, once", async () => {
  const { page, problems, context } = await world.open();
  await page.goto(`${DESK}/work#connect`);
  await page.getByRole("dialog", { name: "Connect a wallet" }).waitFor();
  assert.equal(new URL(page.url()).hash, "", "the fragment is dropped, so a reload does not open the picker again");
  await page.reload();
  await page.getByRole("heading", { name: "Your work" }).waitFor();
  assert.equal(await page.getByRole("dialog", { name: "Connect a wallet" }).isVisible(), false, "and it does not");
  assert.deepEqual(problems, []);
  await context.close();
});

it("a desk whose council does not read step one shows the reviewer wallet alone", async () => {
  const { page, problems, context } = await world.open();
  await page.route(`${DESK}/v1/config`, async (route) => {
    const config = (await (await world.fetcher()(new Request(`${DESK}/v1/config`))).json()) as Record<string, unknown>;
    await route.fulfill({ json: { ...config, council: false } });
  });
  await page.goto(`${DESK}/hire#product=job`);
  await heading(page, "Hire an agent for a job");
  await openStep(page, "terms");
  assert.equal(await page.locator('input[name="c-reviewer"]').count(), 0, "no choice to make");
  assert.equal(await page.getByText("Shipped's council", { exact: true }).count(), 0);
  await page.getByText(/^A second wallet of yours judges the work: it reads step one and accepts or rejects it/).waitFor();
  await page.getByLabel("Reviewer wallet").waitFor();
  assert.doesNotMatch(await page.locator("#step-terms-body").innerText(), /choose Shipped's council/);
  assert.deepEqual(problems, []);
  await context.close();
});

it("the Terms step says the lowest price Shipped's council reviews on this desk before any quote, and so does a link's preview", async () => {
  const line = "Shipped's council reviews jobs of 2.272728 USDG or more on this desk. Raise the price, or choose a second wallet of yours to review it.";
  const { page, problems, context } = await world.open();
  await fillJob(page, { amount: "1", reviewer: "council" });
  const terms = page.locator("li.build-step", { has: page.locator("#step-terms") });
  const said = page.locator("#c-amount-error").getByText(line);
  await said.waitFor();
  assert.equal(await page.getByLabel("Price", { exact: true }).getAttribute("aria-invalid"), "true");
  assert.notEqual(await terms.getAttribute("data-status"), "done");
  await page.getByText("A second wallet of yours", { exact: true }).click();
  await said.waitFor({ state: "detached" });
  await page.getByText("Shipped's council", { exact: true }).click();
  await said.waitFor();
  await page.getByLabel("Price", { exact: true }).fill("2.272728");
  await said.waitFor({ state: "detached" });
  assert.equal(await terms.getAttribute("data-status"), "done");
  await context.close();

  const linked = await world.open();
  await linked.page.goto(`${DESK}/hire#product=job&amount=1&reviewer=council`);
  const preview = linked.page.getByRole("status").filter({ hasText: "This link set your build" });
  await preview.getByText(line).waitFor({ timeout: 20_000 });
  await openStep(linked.page, "terms");
  await linked.page.locator("#c-amount-error").getByText(line).waitFor();
  assert.deepEqual([...problems, ...linked.problems], []);
  await linked.context.close();
});

it("a job from the form to funded, then accepted by the reviewer wallet", async () => {
  const client = await world.wallet({ usdgUnits: 50_000_000n });
  const reviewer = await world.wallet();
  const { page, problems, context } = await world.open({ wallet: client });
  await fillJob(page, { reviewer: reviewer.account.address });
  const quoteId = await getQuote(page);
  assert.match(await page.getByText(`Agent ${world.store.quotes.get(quoteId)!.agent_id}'s record`).getAttribute("href") ?? "", /^\/agents\/\d+$/);

  await page.getByRole("button", { name: "Review what you sign" }).click();
  await page.getByText("The quote checks out").waitFor({ timeout: 20_000 });
  await page.getByText("The engagement your wallet signs, as typed data").click();
  assert.match(await page.locator("pre.raw").first().textContent() ?? "", /"primaryType": "Engagement"/);
  await page.getByRole("button", { name: "Sign with your wallet" }).click();
  const id = await taskId(page);
  await page.getByText("The agent is working.").first().waitFor({ timeout: 20_000 });
  assert.equal(world.store.tasks.get(id)!.state, "working");
  await figureDrawn(page, ".aside");
  assert.deepEqual(jobs.filter((j) => j.op === "fund").map((j) => (j.args[1] as { amount: string }).amount), ["10000000"]);
  assert.ok(client.calls.includes("eth_signTypedData_v4"));

  await world.deliver(id, { stuck: ["The second vendor's prices need an account."] });
  await world.postDelivered(id);
  // Delivered in two steps: until the acceptance is on chain the report is sealed, and the parties read step one.
  await page.getByRole("link", { name: "Read step one" }).click({ timeout: 20_000 });
  await heading(page, "This report is sealed");
  await page.getByRole("button", { name: "Read step one" }).click();
  await page.getByRole("heading", { level: 2, name: "Step one" }).waitFor({ timeout: 20_000 });
  const stepOne = (await page.locator("#step-one-head").locator("..").textContent()) ?? "";
  assert.match(stepOne, /The evidence on job \d+ is this step one's hash/);
  assert.match(stepOne, /Outline of the reportResult · 4 words/, "the outline, before the ruling");
  assert.match(stepOne, /Where the agent got stuckThe second vendor's prices need an account\./);
  assert.doesNotMatch((await page.locator("body").textContent()) ?? "", /The work, in full/, "nothing of the report");
  assert.equal(await page.getByRole("link", { name: "Back to the task to rule on it" }).count(), 0, "only the reviewer is sent back to rule");
  const reviewing = await world.open({ wallet: reviewer, motion: "no-preference" });
  const media: string[] = [];
  reviewing.page.on("request", (r) => {
    if (/\.(webp|mp4)$/.test(r.url())) media.push(r.url());
  });
  await reviewing.page.goto(`${DESK}/tasks/${id}`);
  await figureDrawn(reviewing.page, ".aside");
  assert.ok(media.some((url) => url.endsWith(".webp")), "the task shows the still even with motion allowed");
  assert.ok(!media.some((url) => url.endsWith(".mp4")), "the task never downloads footage");
  // A browser that did not start the hire shows the product's title: the client's words reach the reviewer in the report.
  await heading(reviewing.page, "Shipped Agents job");
  await reviewing.page.getByRole("button", { name: "Connect wallet" }).click();
  await pickWallet(reviewing.page);
  await reviewing.page.getByRole("heading", { name: "Your ruling" }).waitFor({ timeout: 20_000 }).catch(() => undefined);
  assert.ok(await reviewing.page.getByRole("button", { name: "Accept and pay the agent" }).isDisabled());
  await reviewing.page.getByRole("link", { name: "Read step one" }).click();
  await heading(reviewing.page, "This report is sealed");
  await reviewing.page.getByRole("button", { name: "Read step one" }).click();
  await reviewing.page.getByRole("heading", { level: 2, name: "Step one" }).waitFor({ timeout: 20_000 });
  await reviewing.page.getByRole("link", { name: "Back to the task to rule on it" }).click();
  await reviewing.page.getByLabel("Reason").fill("Five sellers, each with a source.");
  await reviewing.page.getByRole("button", { name: "Accept and pay the agent" }).click();
  await reviewing.page.getByText("You accepted the work").waitFor({ timeout: 20_000 });
  await reviewing.page.getByText(/The desk releases the report to you and the client once it sees the acceptance on chain/).waitFor();
  assert.deepEqual(jobs.filter((j) => j.op === "accept").map((j) => j.args[1]), ["Five sellers, each with a source."]);

  // The worker releases the report when it reads the acceptance on chain; the client then reads it in full.
  world.store.tasks.update(id, { released_at: Math.floor(Date.now() / 1000) });
  await page.goto(`${DESK}/tasks/${id}/report`);
  await page.getByRole("button", { name: "Sign and read the report" }).click();
  await page.getByRole("heading", { level: 2, name: /checks passed/ }).waitFor({ timeout: 20_000 });
  assert.deepEqual(problems, []);
  await context.close();
  await reviewing.context.close();
});

it("a job's terms in the build sheet: the fund-by time from the quote, the bond after the payment, the state between them, and a later deadline offered when the agent is busy", async () => {
  const client = await world.wallet({ usdgUnits: 50_000_000n });
  const reviewer = await world.wallet();
  const { page, problems, context } = await world.open({ wallet: client });

  // The pool agent is on a run that can keep it busy for its whole run time, so a job due soon cannot start in time.
  const runner = (await world.wallet()).account.address;
  const run = await world.quote({ product: "run", client: runner, docsUrl: "https://docs.example.com", brief: "Sign up from the docs and make one paid call." });
  const busy = `00000000-0000-4000-8000-${String(Date.now()).slice(-12)}`;
  world.store.tasks.add({ id: busy, product: "run", quote_id: run.quoteId, engagement_id: null, agent_id: world.agentId, client: runner, job_id: null, payment_key: null, signature: null, parent: null, brief: null, state: "working" });
  try {
    await fillJob(page, { reviewer: reviewer.account.address });
    await openStep(page, "terms");
    const soon = await page.evaluate(() => {
      const d = new Date(Math.ceil((Date.now() + 70 * 60_000) / 60_000) * 60_000);
      const p = (n: number) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
    });
    await page.locator("#c-deadline").fill(soon);
    await page.getByText(/Fund it by .+ UTC: the agent takes the job only if your payment lands by then, and posts its bond when it starts\. The quote gives the exact time\./).waitFor();
    const quoteId = await getQuote(page);
    const terms = world.store.quotes.get(quoteId)!;
    const fundBy = (JSON.parse(terms.terms) as { review: { fundBy: number } }).review.fundBy;
    const listed = (await page.locator(`dl[aria-label="What you sign"]`).textContent()) ?? "";
    assert.match(listed, /Fund by.+UTC\. The agent takes the job only if your payment lands by then\./);
    assert.match(listed, /Agent's bond1 USDG, posted by the agent once your payment is in and it starts/);
    assert.match(listed, /If nobody rulesThe agent keeps only its own bond, and your payment comes back to you\./);
    assert.ok(fundBy > 0);

    await reviewAndSign(page);
    const offer = page.getByRole("alert").filter({ hasText: "The agent can take this job with a later deadline" });
    await offer.waitFor({ timeout: 20_000 });
    assert.equal(world.store.tasks.forQuote(quoteId), undefined, "nothing was recorded");
    assert.equal(await page.getByText("The desk said no").count(), 0, "the offer stands in for the desk's refusal, not beside it");
    const set = offer.getByRole("button", { name: /^Set the deadline to / });
    const label = (await set.textContent())!.replace("Set the deadline to ", "");
    await set.click();
    await openStep(page, "terms");
    await page.getByText(`That is ${label},`).waitFor();
  } finally {
    world.store.tasks.move(busy, "working", "failed", { error: "Test." });
  }

  await getQuote(page);
  await reviewAndSign(page);
  const id = await taskId(page);
  await reaches(world, id, "working");
  // The state between the payment and the bond, as the desk reports it to any browser. The test world's stand-in
  // registry starts the job on funding, so the task is set back to where the worker leaves a funded job.
  const set = (state: string, error: string | null, outcome: string | null = null) => world.store.db.prepare("update tasks set state = ?, funded_at = ?, error = ?, outcome = ?, updated_at = updated_at + 1 where id = ?").run(state, Math.floor(Date.now() / 1000), error, outcome, id);
  set("awaiting_funds", null);
  const other = await world.open({ wallet: client });
  await other.page.goto(`${DESK}/tasks/${id}`);
  await other.page.getByRole("button", { name: "Connect wallet" }).click();
  await pickWallet(other.page);
  await other.page.getByText("Your payment is in. The agent posts its 1 USDG bond when it starts, usually within a minute.").first().waitFor({ timeout: 20_000 });
  await other.page.getByText(/^If the agent cannot start by .+, it gives the job up and Shipped's registry credits the whole payment back to you, to withdraw from this page\.$/).first().waitFor();
  assert.equal(await other.page.getByText(/Fund it from the browser you hired from|Connect the client's wallet to fund it/).count(), 0, "nothing is asked of a client whose payment is in");

  // Given up: the desk's reason, what the registry holds and the withdrawal, on the same page.
  set("refunded", "The job was funded after the time by which the agent takes it, so the agent posted no bond and gave the job up. Shipped's registry credited the client's whole payment back to it, to withdraw from there.", "conceded");
  world.owed.set(client.account.address, 10_000_000n);
  await other.page.reload();
  await other.page.getByText("Given up").first().waitFor({ timeout: 20_000 });
  await other.page.getByText(/^The job was funded after the time by which the agent takes it/).first().waitFor();
  await other.page.getByText("The registry holds it for your wallet until you withdraw it. Withdraw it below, with this wallet.").first().waitFor();
  await other.page.getByRole("button", { name: "Withdraw 10 USDG" }).click();
  await other.page.getByText("You withdrew 10 USDG").waitFor({ timeout: 20_000 });
  assert.equal(world.jobs.filter((j) => j.op === "collect" && j.args[0] === client.account.address).length, 1);
  assert.deepEqual([...problems, ...other.problems], []);
  await other.context.close();
  await context.close();
});

it("a job's catalog skills: picked in the build sheet with what each reaches, one that needs a secret refused, a newer version shown before the quote, and each named in the terms at its version and hash", async () => {
  const { owner } = await listProduct(world, "job-prices");
  await listKeyed(world, "job-crm");
  const client = await world.wallet({ usdgUnits: 50_000_000n });
  const reviewer = await world.wallet();
  const { page, problems, context } = await world.open({ wallet: client });
  await fillJob(page, { reviewer: reviewer.account.address });
  await openStep(page, "skills");
  await page.getByText("The job loads exactly the skills you pick, at the version shown, and no others.", { exact: false }).waitFor();

  const crm = page.locator("#c-skill-job-crm");
  await crm.waitFor({ timeout: 20_000 });
  await crm.click();
  const keyed = "job-crm needs a secret, such as an API key, which only a monthly seat can hold. Take a seat to use it, or pick another skill for the job.";
  await page.getByText(keyed).first().waitFor({ timeout: 20_000 });
  await openStep(page, "review");
  await page.getByRole("button", { name: /^(Get a quote|Connect a wallet and get a quote)$/ }).click();
  await page.getByText("job-crm needs a secret, such as an API key, which only a monthly seat can hold. Take a seat to use it, or pick other skills for the job.").first().waitFor({ timeout: 20_000 });
  assert.equal(world.store.db.prepare("select count(*) as n from quotes where client = ? collate nocase").get(client.account.address)!.n, 0, "no quote while a skill needs a secret");

  await openStep(page, "skills");
  await crm.click();
  const prices = page.locator("#c-skill-job-prices");
  await prices.click();
  const reach = page.getByRole("region", { name: "What the chosen skills let the agent do" });
  await reach.getByText("prices.example.com").first().waitFor({ timeout: 20_000 });
  assert.match((await reach.textContent()) ?? "", /prices\.example\.com \(job-prices\)/);
  assert.match((await reach.textContent()) ?? "", /Earned/, "a payee of a skill the client does not publish is Earned");
  assert.doesNotMatch((await reach.textContent()) ?? "", /month allowance/, "a job has no month");

  // A new version is listed while the build sheet is open: the quote waits until the client keeps it.
  await listProduct(world, "job-prices", undefined, { owner, version: "1.1.0" });
  await openStep(page, "review");
  // The listing is read again before the wallet is asked for anything.
  await page.getByRole("button", { name: /^(Get a quote|Connect a wallet and get a quote)$/ }).click();
  const updated = page.getByRole("status").filter({ hasText: "job-prices has a new version" });
  await updated.waitFor({ timeout: 20_000 });
  assert.match((await updated.textContent()) ?? "", /you chose version 1, and version 2 is listed now/);
  await updated.getByRole("button", { name: "Keep the new version" }).click();
  await updated.waitFor({ state: "detached" });

  // Another version is listed after the console read the catalog and before the desk quotes: the quote pins it, and the
  // client is sent back to read it before anything is signed.
  let raced = false;
  await page.route("**/v1/quotes", async (route) => {
    if (!raced) {
      raced = true;
      await listProduct(world, "job-prices", undefined, { owner, version: "1.2.0" });
    }
    await route.fallback();
  });
  await openStep(page, "review");
  const ask = page.getByRole("button", { name: /^(Get a quote|Connect a wallet and get a quote)$/ });
  const connecting = (await ask.textContent())?.includes("Connect");
  await ask.click();
  if (connecting) await pickWallet(page);
  const raceNotice = page.getByRole("status").filter({ hasText: "job-prices has a new version" });
  await raceNotice.waitFor({ timeout: 20_000 });
  assert.match((await raceNotice.textContent()) ?? "", /you chose version 2, and version 3 is listed now/);
  assert.equal(await page.locator('dl[aria-label="What you sign"]').count(), 0, "nothing to sign for the version not read");
  await page.unroute("**/v1/quotes");
  await raceNotice.getByRole("button", { name: "Keep the new version" }).click();
  await raceNotice.waitFor({ state: "detached" });

  const quoteId = await getQuote(page);
  const listed = world.catalog.get("job-prices")!;
  const pins = (JSON.parse(world.store.quotes.get(quoteId)!.terms) as { catalog: unknown }).catalog;
  assert.deepEqual(pins, [{ id: "job-prices", version: 3, skillVersion: "1.2.0", hash: listed.skill.hash.toLowerCase() }]);
  const signs = (await page.locator('dl[aria-label="What you sign"]').textContent()) ?? "";
  assert.match(signs, /Skillsjob-prices version 3 \(skill 1\.2\.0\)/);
  assert.match((await page.locator("#step-review-body .reach-sheet").textContent()) ?? "", /prices\.example\.com \(job-prices\)/, "review repeats the reach sheet");

  await reviewAndSign(page);
  const id = await taskId(page);
  await page.getByRole("link", { name: "job-prices" }).first().waitFor({ timeout: 20_000 });
  assert.equal(world.store.tasks.get(id)!.quote_id, quoteId);
  assert.deepEqual(problems, []);
  await context.close();
});

/** Each time the page fetches the run check's module. */
const runChecks = (page: import("playwright-core").Page) => {
  const fetched: string[] = [];
  page.on("request", (r) => void (/^\/web\/run-check\.[A-Z0-9]+\.js$/.test(new URL(r.url()).pathname) && fetched.push(r.url())));
  return fetched;
};

it("a run paid over x402 to a report verified in the page", async () => {
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  const fetched = runChecks(page);
  await fillRun(page);
  await getQuote(page);
  assert.equal(await page.getByText("Report due").count(), 0, "a run's quote shows no report deadline");
  assert.match(await page.locator(".sign-steps").textContent() ?? "", /releases it to the desk when the report is delivered, and sends it back to you if the run fails/);
  await reviewAndSign(page);
  const id = await taskId(page);
  assert.equal((await world.balance(client.account.address)).toString(), "8000000", "exactly the quoted 2 USDG left the wallet");
  await reaches(world, id, "working");
  await page.getByText("The agent is working.").first().waitFor({ timeout: 20_000 });
  assert.equal(await page.getByText(/Report due|report is due/).count(), 0, "a run shows no deadline while it works");
  const notice = "The agent is waiting for funds from the desk: a payment of 0.85 USDG could not be made, because its wallet holds 0.15 USDG. Nothing was paid, and nothing was charged to you.";
  world.store.tasks.update(id, { notice });
  await page.locator("[role=status]").getByText(notice).waitFor({ timeout: 20_000 });
  const shop = privateKeyToAccount(generatePrivateKey()).address;
  const own = privateKeyToAccount(generatePrivateKey()).address;
  const earned = await world.pay(shop, 1_000_000n);
  const commissioned = { ...(await world.pay(own, 500_000n)), mark: "commissioned" };
  await world.deliver(id, { payments: [earned, commissioned], body: `# Result\n\nSigned up and paid. See <https://docs.example.com> and **step 3**.\n\n<script>alert(1)</script>\n\n![chart](https://evil.example/x.png)\n\n${HOSTILE}`, summary: `Signed up and paid. ${HOSTILE}` });
  await page.getByRole("link", { name: "Read the report" }).click({ timeout: 30_000 });
  await page.getByRole("button", { name: "Sign and read the report" }).click();
  await page.getByRole("heading", { level: 2, name: /checks passed/ }).waitFor({ timeout: 20_000 });
  const panel = await page.locator(".verdict").textContent();
  assert.match(panel ?? "", /Each payment is on chain/);
  assert.match(panel ?? "", /Not attested: development desk/);
  assert.equal(await page.locator(".prose script").count(), 0, "markup in a report is shown as text");
  assert.match(await page.locator(".prose").textContent() ?? "", /<script>alert\(1\)<\/script>/);
  assert.equal(await page.locator(".prose img").count(), 0, "a remote image is never loaded by itself");
  // Terminal controls, direction marks and broken text the agent passed on are shown written out, never acted on.
  assert.ok((await page.locator(".prose").textContent() ?? "").includes(HOSTILE_SHOWN));
  assert.equal(await page.locator(".deliverable-head .summary").textContent(), `Signed up and paid. ${HOSTILE_SHOWN}`);
  assert.doesNotMatch(await page.locator("main").textContent() ?? "", RAW_CONTROLS);
  assert.equal(await page.getByRole("link", { name: "Open the image from evil.example" }).getAttribute("rel"), "noopener noreferrer nofollow ugc");
  assert.deepEqual(await page.locator(".mark-chip").allTextContents(), ["Earned", "Commissioned"]);
  const legend = await page.locator(".legend").first().textContent();
  assert.match(legend ?? "", /Earned: bought on a paid job for another client\./);
  assert.match(legend ?? "", /Commissioned: paid for by the product's own team\./);
  assert.doesNotMatch(await page.content(), /Related/);
  assert.equal(await page.locator(".desk-check").count(), 0, "a report with no run part shows no desk's check");
  assert.deepEqual(fetched, [], "and the page never fetches the run check for it");
  assert.deepEqual(problems, []);
  await context.close();
});

it("a run's findings report shows the desk's own check of it under the checks, and what it left out, as text; the run check loads for it alone", async () => {
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  const fetched = runChecks(page);
  await fillRun(page);
  await getQuote(page);
  await reviewAndSign(page);
  const id = await taskId(page);
  await reaches(world, id, "working");
  assert.deepEqual(fetched, [], "the hire never fetches it");
  const edit = { model: "claude-reader", before: { summary: `The block endpoint answered once paid ${HOSTILE}`, findings: ["The Overview gives the base URL."] }, after: { summary: "The block endpoint answered once paid.", findings: ["The Overview gives the base URL."] }, kept: true, why: null, tries: 1 };
  await world.deliver(id, { run: { requests: record.slice(1), part: checkedPart({ dropped: [`A note: ${MARKUP} ${HOSTILE}`], edit }) } });
  await page.getByRole("link", { name: "Read the report" }).click({ timeout: 30_000 });
  await page.getByRole("button", { name: "Sign and read the report" }).click();
  await page.getByRole("heading", { level: 2, name: /checks passed/ }).waitFor({ timeout: 20_000 });
  assert.equal(fetched.length, 1, "fetched once, for the report that has a run part");
  assert.match((await page.locator(".verdict").textContent()) ?? "", /The desk's parts match the work log/);

  // Under the browser's checks, in the verification column, apart from the team's text.
  const desk = page.locator("aside .verdict + .desk-check");
  await desk.getByRole("heading", { level: 2, name: "How the desk checked this report" }).waitFor();
  assert.deepEqual(await desk.locator("dt").allTextContents(), ["Sent back", "Code rules", "Reading", "Summary"]);
  assert.deepEqual(await desk.locator("dd").allTextContents(), ["Once, for the agent to rewrite.", "Found parts the record does not back.", "Read one half of the report's findings with claude-reader, and found parts the record does not back.", "Written by the desk from the record, in place of the agent's."]);
  const finding = desk.locator(".left-out > li");
  assert.equal(await finding.count(), 1);
  assert.equal(await finding.locator("strong").textContent(), `Every call is free ${MARKUP}`, "the Markdown and the tag stay literal");
  assert.equal(await finding.locator("p").first().textContent(), "The Overview says a call costs nothing.\nThe block endpoint asked for a payment.");
  assert.ok(((await finding.textContent()) ?? "").includes("Rests on requests 1 and 5."));
  assert.ok(((await finding.textContent()) ?? "").includes("Why it was left out: A reading found that request 5 says otherwise."));
  assert.equal(await finding.locator("figcaption").textContent(), "Request 5 says:");
  assert.equal(await finding.locator("blockquote").textContent(), '{"data":{"result":"0x195c714"}}');
  assert.deepEqual(await desk.locator("h3 + ul li").allTextContents(), [`A note: ${MARKUP} ${HOSTILE_SHOWN}`]);
  assert.equal(await desk.locator("pre.raw").textContent(), `steps:\n# Heading\n${MARKUP}`);
  const edited = desk.locator(".desk-edit");
  assert.equal(await edited.locator("h3").textContent(), "Edited for reading");
  assert.match((await edited.locator("p.muted").textContent()) ?? "", /^The desk edited the report for how it reads, with claude-reader, and the report shows the edit\./);
  assert.deepEqual(await edited.locator("li").allTextContents(), [`The summaryAs the agent gave it: The block endpoint answered once paid ${HOSTILE_SHOWN}As edited: The block endpoint answered once paid.`], "only the part it changed, as text");
  assert.equal(await desk.locator("b, a, code, h1, img, script").count(), 0, "nothing in it becomes an element");
  assert.doesNotMatch((await page.locator(".prose").textContent()) ?? "", /Every call is free/, "what was left out is not in the team's text");
  assert.doesNotMatch((await page.locator("main").textContent()) ?? "", RAW_CONTROLS);
  assert.deepEqual(problems, []);
  await context.close();
});

it("a run check that cannot be fetched leaves the report and its panel readable, says the check was not made, and a reload makes it", async () => {
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  let blocked = 0;
  await page.route(/\/web\/run-check\.[A-Z0-9]+\.js$/, (route) => (blocked++ === 0 ? route.abort("failed") : route.fallback()));
  await fillRun(page);
  await getQuote(page);
  await reviewAndSign(page);
  const id = await taskId(page);
  await reaches(world, id, "working");
  await world.deliver(id, { run: { requests: record.slice(1), part: checkedPart() } });
  await page.getByRole("link", { name: "Read the report" }).click({ timeout: 30_000 });
  await page.getByRole("button", { name: "Sign and read the report" }).click();
  await page.locator("aside .desk-check").getByRole("heading", { level: 2, name: "How the desk checked this report" }).waitFor({ timeout: 20_000 });
  assert.ok(((await page.locator(".prose").textContent()) ?? "").length > 0, "the team's text is shown");
  const failed = (await page.locator(".verdict").textContent()) ?? "";
  assert.match(failed, /could not be checked here\. They are listed below, and none of them counts as passed\./, "listed as not made, never passed");
  assert.match(failed, /The check of the desk's parts could not be loaded/);
  // Loaded again, the page fetches the check once more and makes it.
  await page.reload();
  const sign = page.getByRole("button", { name: "Sign and read the report" });
  const passed = page.getByRole("heading", { level: 2, name: /checks passed/ });
  await sign.or(passed).first().waitFor({ timeout: 20_000 });
  if (await sign.isVisible()) await sign.click();
  await passed.waitFor({ timeout: 20_000 });
  assert.doesNotMatch((await page.locator(".verdict").textContent()) ?? "", /could not be loaded/, "made on the next load");
  assert.ok(blocked >= 2, "fetched again on the next load");
  assert.deepEqual(problems.filter((p) => !/run-check/.test(p)), []);
  await context.close();
});

it("a seat bought, opened and messaged, with a skill folder checked before it is sent", async () => {
  await world.addAgent("seat");
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  await fillSeat(page);
  await getQuote(page);
  const steps = (await page.locator(".sign-steps").textContent()) ?? "";
  assert.match(steps, /The till releases the month's fee to the desk in steps as the month passes\./);
  assert.doesNotMatch(steps, /when the seat starts/);
  await reviewAndSign(page);
  const id = await taskId(page);
  await reaches(world, id, "working");
  await page.getByRole("link", { name: "Open the seat console" }).click({ timeout: 30_000 });
  await page.getByRole("button", { name: "Sign and open the console" }).click();
  await page.getByText("The agent reads it with its notes, its skills and the latest part of your earlier messages, so write each one to stand on its own.").waitFor();
  await page.getByLabel("Send the seat a message").fill("Draft replies to the three newest partner threads.");
  await page.getByRole("button", { name: "Sign and send" }).click();
  await page.locator(".thread .msg").first().waitFor({ timeout: 20_000 });
  assert.match(await page.locator(".thread").textContent() ?? "", /Draft replies to the three newest partner threads\./);
  const messages = `${DESK}/v1/seats/${world.store.tasks.get(id)!.agent_id}/messages`;
  await page.route(messages, (route) => (route.request().method() === "POST" ? route.fulfill({ status: 409, json: { error: "usage_cap", detail: "This seat reached its model cost cap for the month." } }) : route.fallback()));
  await page.getByLabel("Send the seat a message").fill("Summarise today's partner threads in five lines.");
  await page.getByRole("button", { name: "Sign and send" }).click();
  await page.getByText("This month's allowance is used").waitFor({ timeout: 20_000 });
  await page.getByText("New messages are refused until you top up or the next month starts.").waitFor();
  assert.equal(await page.getByRole("link", { name: "Top up", exact: true }).count(), 1, "the notice follows the desk's code, whatever its wording");
  await page.unroute(messages);
  const notice = "The seat is waiting for funds from the desk: a payment of 0.85 USDG could not be made, because its wallet holds 0.15 USDG. Nothing was paid, and nothing was charged to you.";
  const messageId = world.store.tasks.page({ parents: [id], limit: 1 })[0]!.id;
  world.store.tasks.update(messageId, { notice });
  await page.reload();
  await reopenConsole(page);
  await page.locator(".thread [role=status]").getByText(notice).waitFor({ timeout: 20_000 });
  // The seat's reply shows what its agent passed on written out, as the report page does.
  world.store.tasks.update(messageId, { deliverable: JSON.stringify({ summary: `Drafted. ${HOSTILE}`, body: `# Replies\n\n${HOSTILE}`, stuck: [HOSTILE], payments: [] }) });
  await page.reload();
  await reopenConsole(page);
  const reply = page.locator(".thread .msg-reply").first();
  await reply.waitFor({ timeout: 20_000 });
  assert.equal(await reply.locator(".summary").textContent(), `Drafted. ${HOSTILE_SHOWN}`);
  assert.ok((await reply.locator(".prose").textContent() ?? "").includes(HOSTILE_SHOWN));
  assert.equal(await reply.locator("li").first().textContent(), HOSTILE_SHOWN);
  assert.doesNotMatch(await page.locator("main").textContent() ?? "", RAW_CONTROLS);

  await page.getByRole("link", { name: "Skills" }).click();
  const { dir } = skillFolder(client.account.address, "price-notes");
  await page.locator("#seat-skill-folder").setInputFiles(dir);
  await page.getByText("price-notes passes the check").waitFor();
  await page.getByRole("button", { name: "Sign and upload price-notes" }).click();
  await page.getByText("Installed price-notes").waitFor({ timeout: 20_000 });

  const seatId = world.store.tasks.get(id)!.agent_id;
  world.vault.put(seatId, "price-notes", "PRICES_KEY", "sk-test-1");
  writeFileSync(join(world.dataDir, "secrets", seatId, "price-notes", "PRICES_KEY.sealed"), "cut short");
  await page.getByRole("link", { name: "Secrets" }).click();
  await page.getByRole("button", { name: "Sign and show the names" }).click();
  await page.getByText("The stored value can no longer be opened, so requests that need it are refused. Store it again to use it.").waitFor({ timeout: 20_000 });
  await page.getByRole("button", { name: "Store it again" }).click();
  assert.equal(await page.locator("#secret-name").inputValue(), "PRICES_KEY");
  assert.equal(await page.locator("#secret-skill").inputValue(), "price-notes");
  assert.equal(await page.evaluate("document.activeElement?.id"), "secret-value");

  world.notes(seatId).write("weekly-sellers", "Three new sellers this week, each with a **source**.");
  await page.getByRole("link", { name: "Notes" }).click();
  await page.getByText(/^weekly-sellers · /).click();
  await page.locator(".disclosure-body strong").getByText("source").waitFor({ timeout: 20_000 });
  const note = (await page.locator(".disclosure-body").first().textContent()) ?? "";
  assert.match(note, /Three new sellers this week, each with a source\./);
  assert.doesNotMatch(note, /https?:\/\//, "the note, not its address");

  // The desk stops serving a seat once its release starts, so the test serves that state itself.
  await page.route(`${DESK}/v1/seats/${seatId}`, async (route) => {
    const request = route.request();
    const seat = (await (await world.fetcher()(new Request(request.url(), { headers: request.headers() }))).json()) as Record<string, unknown>;
    await route.fulfill({ json: { ...seat, state: "releasing" } });
  });
  await page.reload();
  await reopenConsole(page);
  await page.getByText("The seat is being released. Its notes, memory, mail and mail contacts, skills, secrets, schedules, and the text and results of its messages are wiped before the agent works for anyone else.").waitFor({ timeout: 20_000 });
  assert.deepEqual(problems, []);
  await context.close();
});

it("an agent chosen by name, skills and record in the build sheet is the one quoted, signed for and recorded", async () => {
  const first = await world.addAgent("seat");
  const second = await world.addAgent("seat");
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  await fillSeat(page);
  await openStep(page, "engagement");
  await page.getByRole("group", { name: "The agent" }).waitFor();
  await page.getByRole("radio", { name: /^Any free agent/ }).waitFor();
  const choice = page.getByRole("radio", { name: new RegExp(`^Shipped Agent ${second}\\b`) });
  await choice.waitFor({ timeout: 20_000 });
  assert.match((await page.locator("label.choice").filter({ has: choice }).textContent()) ?? "", /0 seat months on its record/);
  assert.equal(await page.getByRole("radio", { name: new RegExp(`^Shipped Agent ${first}\\b`) }).count(), 1, "every free seat agent is offered");
  await choice.check();
  assert.match((await page.locator("#step-engagement").textContent()) ?? "", new RegExp(`A monthly seat, agent ${second}`));
  await getQuote(page);
  assert.equal(await page.getByRole("link", { name: `Agent ${second}'s record` }).count() > 0, true);
  await reviewAndSign(page);
  const id = await taskId(page);
  await reaches(world, id, "working");
  assert.equal(world.store.tasks.get(id)!.agent_id, second, "the seat went to the agent chosen");
  assert.deepEqual(problems, []);
  await context.close();
});

it("a seat's own caps: refused in the page above the desk's, shown on review before signing, signed into its terms and held by the desk", async () => {
  await world.addAgent("seat");
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  await fillSeat(page);
  await openStep(page, "wallet");
  const desk = Number(world.config.seats.modelCap) / 1e6;
  await page.getByText(`The desk's are ${desk} USDG of model use`).waitFor();
  await page.getByLabel("Model use a month").fill(String(desk + 1));
  await page.getByLabel("Across all your seats").fill("0");
  await page.locator("#step-wallet-body").getByRole("button", { name: "Continue" }).click();
  await openStep(page, "wallet");
  await page.getByText(`The desk's cap is ${desk} USDG. Yours can be that or lower.`).waitFor();
  await page.getByText("Give an amount above 0, or leave it empty for no cap across your seats.").waitFor();
  await page.getByLabel("Model use a month").fill("1.5");
  await page.getByLabel("Across all your seats").fill("40");
  await getQuote(page);
  const review = (await page.locator("main").textContent()) ?? "";
  assert.match(review, /Model use a monthUp to 1\.5 USDG/);
  assert.match(review, new RegExp(`Spending a monthUp to ${Number(world.config.seats.spendCap) / 1e6} USDG`));
  assert.match(review, /Across your seatsUp to 40 USDG together/);
  assert.match(review, /These caps bound that bill: at a cap the seat takes no new work until you top it up or its next month starts\./);
  await reviewAndSign(page);
  const id = await taskId(page);
  await reaches(world, id, "working");
  const h = world.store.seats.live(world.store.tasks.get(id)!.agent_id)!;
  const month = world.usage.caps(h, world.holdings.covering(h, Math.floor(Date.now() / 1000))!);
  assert.deepEqual([month.model.cap, month.spend.cap, month.allSeats?.cap], [1_500_000n, world.config.seats.spendCap, 40_000_000n], "the desk holds the seat to the caps it signed for");
  assert.deepEqual(problems, []);
  await context.close();
});

it("Your seats: a desk with fewer than two seats still opens the dashboard", async () => {
  const { page, context, problems } = await world.open();
  const prior = world.config.maxSeats;
  try {
    for (const limit of [0, 1]) {
      world.config.maxSeats = limit;
      await page.goto(`${DESK}/seats`);
      await heading(page, "Your seats");
      await page.getByText("Bulk hire is unavailable", { exact: false }).waitFor();
      assert.equal(await page.locator("#take-count, #take-allSeats").count(), 0);
      assert.equal(await page.getByRole("link", { name: "Hire a single seat" }).count(), limit);
      await page.locator("#fleet-open").getByRole("button", { name: "Connect wallet" }).waitFor();
    }
    assert.deepEqual(problems, []);
  } finally {
    world.config.maxSeats = prior;
    await context.close();
  }
});

it("Your seats: a pause or a missing invitation blocks checkout and keeps the dashboard", async () => {
  for (const paused of [true, false]) {
    const wallet = await world.wallet();
    const { page, context, problems } = await world.open({ wallet });
    if (paused) {
      const config = await (await world.request("/v1/config")).json() as Record<string, unknown>;
      await page.route(`${DESK}/v1/config`, (route) => route.fulfill({ json: { ...config, paused: true } }));
    } else await inviteOnly(page);
    await page.goto(`${DESK}/seats`);
    await page.locator("#fleet-open").getByRole("button", { name: "Connect wallet" }).click();
    await pickWallet(page);
    await page.getByText(paused ? /paused new hires/ : /not on the invite list yet/).waitFor();
    await page.getByLabel("What every seat works on", { exact: true }).fill("Check daily prices against our partner feeds.");
    assert.ok(await page.getByRole("button", { name: "Sign and pay for 2 seats" }).isDisabled());
    assert.ok(await page.getByRole("button", { name: "Sign and open your seats" }).isEnabled());
    assert.deepEqual(wallet.calls.filter((method) => /sign/i.test(method)), []);
    assert.deepEqual(problems, []);
    await context.close();
  }
});

it("Your seats: the skill files must hash to the listing before the team can sign", async () => {
  const name = "wrong-team-files";
  await listProduct(world, name);
  const client = await world.wallet();
  const { page, context, problems } = await world.open({ wallet: client });
  await page.route(`${DESK}/v1/catalog/${name}/bundle?*`, async (route) => {
    const raw = await world.fetcher()(new Request(route.request().url()));
    const files = await raw.json() as { files: { path: string; content: string }[] };
    const skill = files.files.find((f) => f.path === "SKILL.md")!;
    skill.content = Buffer.from(Buffer.from(skill.content, "base64").toString() + "\nChanged after review.\n").toString("base64");
    await route.fulfill({ json: files });
  });
  await page.goto(`${DESK}/seats#take-allSeats`);
  await page.locator("#fleet-open").getByRole("button", { name: "Connect wallet" }).click();
  await pickWallet(page);
  await page.getByRole("button", { name: "Choose team skills" }).click();
  await page.locator(`#c-skill-${name}`).click();
  await page.getByText(/do not match the catalog/).waitFor();
  await page.locator("#take-brief").fill("Read and compare the daily market prices.");
  assert.ok(await page.getByRole("button", { name: "Sign and pay for 2 seats" }).isDisabled());
  assert.deepEqual(client.calls.filter((method) => /sign/i.test(method)), []);
  assert.deepEqual(problems, []);
  await context.close();
});

it("Your seats: a catalog change after a team chooses a skill stops the entire bundle before any signature", async () => {
  const name = "team-prices";
  const { owner } = await listProduct(world, name);
  for (let i = 0; i < 2; i++) await world.addAgent("seat");
  const client = await world.wallet({ usdgUnits: 20_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  await page.goto(`${DESK}/hire#product=seat`);
  await page.getByRole("link", { name: "Hire a team" }).click();
  await heading(page, "Your seats");
  await page.locator("#fleet-open").getByRole("button", { name: "Connect wallet" }).click();
  await pickWallet(page);
  await page.getByRole("button", { name: "Sign and pay for 2 seats" }).waitFor();
  await page.getByRole("button", { name: "Choose team skills" }).click();
  await page.locator(`#c-skill-${name}`).click();
  await page.getByText("What the chosen skills let the agent do").waitFor();
  await page.getByLabel("What every seat works on", { exact: true }).fill("Check daily prices against our partner feeds.");
  await listProduct(world, name, undefined, { owner, version: "1.1.0" });
  await page.getByRole("button", { name: "Sign and pay for 2 seats" }).click();
  await page.getByText(/The catalog skills changed/).waitFor();
  assert.deepEqual(client.calls.filter((method) => /sign/i.test(method)), []);
  assert.deepEqual(problems, []);
  await context.close();
});

it("Your seats: several seats at once, with how many times the wallet signs said before it signs: once for the team and once to pay", async () => {
  for (let i = 0; i < 3; i++) await world.addAgent("seat");
  const client = await world.wallet({ usdgUnits: 20_000_000n });
  const left = await world.balance(client.account.address);
  await listProduct(world, "all-seats-prices");
  const { page, problems, context } = await world.open({ wallet: client });
  await page.goto(`${DESK}/seats`);
  await page.getByRole("heading", { name: "Bulk hire" }).waitFor({ timeout: 20_000 });
  await page.locator("main").getByRole("button", { name: "Connect wallet" }).click();
  await pickWallet(page);
  await page.getByRole("button", { name: "Sign and pay for 2 seats" }).waitFor({ timeout: 20_000 });
  // Typed key by key: the form rerenders as the wallet's session arrives, and a fill can land between the two.
  const seatsField = page.getByLabel("Seats", { exact: true });
  await seatsField.click();
  await seatsField.press("ControlOrMeta+a");
  await seatsField.pressSequentially("3");

  await page.getByLabel("What every seat works on", { exact: true }).fill("Answer our partner inbox and keep notes on every thread.");
  const pay = page.getByRole("button", { name: "Sign and pay for 3 seats" });
  await page.getByLabel("Across all your seats").fill("0");
  assert.ok(await pay.isDisabled());
  await page.getByLabel("Across all your seats").fill("4");
  await page.getByLabel("Model use per seat").fill("1.5");
  await page.getByLabel("Spending per seat").fill("0.5");
  await page.getByText(/Up to 1.5 USDG for model use and 0.5 USDG for purchases per seat.*use up to 4 USDG together.*wallet limit of 4 USDG/).waitFor();
  await page.getByRole("button", { name: "Choose team skills" }).click();
  await page.locator("#c-skill-all-seats-prices").click();
  await page.getByText("What the chosen skills let the agent do").waitFor();
  const total = world.config.prices.seat * 3n;
  await page.getByText(`First month for these seats, up to ${Number(total) / 1e6 + 4} USDG.`).waitFor();
  await page.getByText(`Your wallet asks twice: once to sign for all 3 seats, then once for one payment of ${Number(total) / 1e6} USDG.`).waitFor();
  await page.getByRole("button", { name: "Sign and pay for 3 seats" }).click();
  await page.getByText(/^3 seats paid: seat \d+, seat \d+, seat \d+\. They start once the hire is recorded\.$/).waitFor({ timeout: 30_000 });
  const tasks = world.store.tasks.inState("paying", "opening", "working").filter((t) => t.client.toLowerCase() === client.account.address.toLowerCase());
  assert.equal(tasks.length, 3);
  for (const t of tasks) await reaches(world, t.id, "working");
  for (const t of tasks) {
    const h = world.store.seats.live(t.agent_id)!;
    const month = world.usage.caps(h, world.holdings.covering(h, Math.floor(Date.now() / 1000))!);
    assert.deepEqual([month.model.cap, month.spend.cap, month.allSeats?.cap], [1_500_000n, 500_000n, 4_000_000n]);
  }
  // Read again once each has started: the rows taken above were read while some engagements were still opening.
  await page.getByText("All 3 new seats are ready for messages.").waitFor();
  assert.equal(client.calls.filter((method) => method === "eth_signTypedData_v4").length, 2);
  for (const task of tasks) {
    const listed = JSON.parse(world.store.quotes.get(task.quote_id)!.terms);
    assert.deepEqual(listed.skills, ["all-seats-prices"]);
  }
  assert.equal(new Set(tasks.map((t) => world.store.tasks.get(t.id)!.engagement_id)).size, 1, "one engagement for the team");
  assert.equal(await world.balance(client.account.address), left - total, "one payment for the three");
  assert.deepEqual(problems, []);
  await context.close();
});

it("Your seats: one signature lists every seat the wallet holds with its month, use and latest messages, messages each without another, and the session ends", async () => {
  const client = await world.wallet({ usdgUnits: 20_000_000n });
  const buy = async () => {
    await world.addAgent("seat");
    const q = await world.quote({ product: "seat", client: client.account.address, brief: "Answer our partner inbox and keep notes on every thread." });
    const res = await world.payer(client.account)(`${DESK}/v1/quotes/${q.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await world.sign(client.account, q) }) });
    const { task } = (await res.json()) as { task: { id: string } };
    await reaches(world, task.id, "working");
    return (q.terms as { agentId: string }).agentId;
  };
  const a = await buy();
  const b = await buy();
  const { page, problems, context } = await world.open({ wallet: client });
  await page.goto(`${DESK}/seats`);
  await heading(page, "Your seats");
  await page.getByText("Your seats are listed for the wallet that holds them, once it signs.").waitFor();
  await page.locator("main").getByRole("button", { name: "Connect wallet" }).click();
  await pickWallet(page);
  const signs = () => client.calls.filter((c) => c === "personal_sign").length;
  assert.equal(await page.getByLabel("Open for").inputValue(), "1", "a session opens for an hour unless the client chooses longer");
  assert.equal(await page.getByLabel("Its messages may pay in all").inputValue(), "0", "and its messages pay nothing unless the client sets an amount");
  await page.getByLabel("Open for").selectOption("8");
  await page.getByRole("button", { name: "Sign and open your seats" }).click();
  await page.getByRole("heading", { name: `2 seats held by ${client.account.address}` }).waitFor({ timeout: 20_000 });
  assert.equal(signs(), 1, "one signature opened them");
  for (const [seat, text] of [[a, "Draft replies to the three newest partner threads."], [b, "Summarise yesterday's partner threads in five lines."]] as const) {
    await page.getByLabel(`Message seat ${seat}`).fill(text);
    await page.locator(".fleet-seat").filter({ has: page.getByRole("link", { name: `Seat ${seat}` }) }).getByRole("button", { name: "Send" }).click();
    await page.getByRole("list", { name: `Seat ${seat}'s latest messages` }).getByText(text).waitFor({ timeout: 20_000 });
  }
  assert.equal(signs(), 1, "the messages took no signature");
  assert.deepEqual([a, b].map((seat) => world.store.tasks.page({ parents: world.store.seats.periods(world.store.seats.live(seat)!.id).map((p) => p.task_id), limit: 5 }).length), [1, 1]);
  assert.equal(await page.locator(".fleet-seat").first().getByText("Model use this month").count(), 1, "each seat's month and use");

  await page.reload();
  await page.getByRole("heading", { name: `2 seats held by ${client.account.address}` }).waitFor({ timeout: 20_000 });
  assert.equal(signs(), 1, "the tab keeps the session");
  await page.getByRole("button", { name: "End this session" }).click();
  await page.getByText("The session is ended. Nothing more is read or sent on it.").waitFor();
  assert.equal(world.store.db.prepare("select count(*) as n from client_sessions where ended_at is null").get()!.n, 0);
  assert.deepEqual(problems, []);
  await context.close();
});

it("seat console states: renew while the seat can continue, take back only a paid renewal, never renew a seat ended early, delete a schedule in grace", async () => {
  await world.addAgent("seat");
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  await fillSeat(page);
  await getQuote(page);
  await reviewAndSign(page);
  const id = await taskId(page);
  await reaches(world, id, "working");
  const seatId = world.store.tasks.get(id)!.agent_id;
  const plan = { text: "Every Monday morning, summarise new partner mail.", days: ["mon"], times: ["08:30"], timeZone: "UTC" };
  const at = Math.floor(Date.now() / 1000);
  const signature = await client.account.signMessage({ message: seatMessage(seatId, DESK, at, hashJson({ action: "schedule.add", ...plan })) });
  const added = await world.fetcher()(new Request(`${DESK}/v1/seats/${seatId}/schedules`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...plan, at, signature }) }));
  assert.equal(added.status, 201, await added.clone().text());

  const lede = page.locator(".seat-head .lede");
  const renew = page.getByRole("link", { name: `Renew seat ${seatId}` });
  const cancel = page.getByRole("button", { name: "Cancel renewal" });
  // The desk serves the seat as it is; each other state is the same seat with its fields changed.
  let patch: Record<string, unknown> = {};
  await page.route(`${DESK}/v1/seats/${seatId}`, async (route) => {
    const request = route.request();
    const seat = (await (await world.fetcher()(new Request(request.url(), { headers: request.headers() }))).json()) as Record<string, unknown>;
    await route.fulfill({ json: { ...seat, ...patch } });
  });
  const show = async (next: Record<string, unknown>) => {
    patch = next;
    await page.goto(`${DESK}/seats/${seatId}/billing`);
    await reopenConsole(page);
    await page.getByRole("heading", { name: "Renewal" }).waitFor({ timeout: 20_000 });
  };

  await show({});
  assert.match((await lede.textContent()) ?? "", /^This month ends .*\. Nothing renews by itself: the seat continues only if you pay a renewal quote\.$/);
  await renew.waitFor();
  assert.equal(await cancel.count(), 0, "nothing paid, nothing to take back");
  await page.getByText("Nothing renews by itself. To keep the seat, pay a renewal quote. Renewal opens 7 days before the month ends, and stays open after it ends until the seat's data is wiped. The quote bills next month's fee and the usage since your last bill, which the statement below itemises.").waitFor();

  await show({ renews: true });
  assert.match((await lede.textContent()) ?? "", /, including the renewal you paid for\. Nothing renews by itself after that\.$/);
  await renew.waitFor();
  await cancel.waitFor();
  await page.getByText("Cancelling takes back the renewal you paid for. Its month has not started, so its fee comes back in full and the seat ends with this month.").waitFor();

  await show({ state: "grace", endedBy: "expiry", graceUntil: Math.floor(Date.now() / 1000) + 86_400 });
  assert.match((await lede.textContent()) ?? "", /^The month ended\. The seat takes no new messages, and your data is kept until .*\. Renew before then to continue\.$/);
  await renew.waitFor();
  assert.equal(await cancel.count(), 0);
  await page.getByRole("link", { name: "Schedules" }).click();
  assert.equal(await page.getByRole("button", { name: "Sign and delete" }).isEnabled(), true, "the desk deletes a schedule in grace");

  await show({ state: "grace", endedBy: "operator", graceUntil: Math.floor(Date.now() / 1000) + 86_400 });
  assert.match((await lede.textContent()) ?? "", /^This seat was ended early and cannot be renewed\. It takes no new messages, and your data is kept until .*, then wiped\. To continue, take a new seat\.$/);
  await page.getByText("This seat was ended early and cannot be renewed. Its data is wiped when the grace period ends. To continue, take a new seat.").waitFor();
  assert.equal(await renew.count(), 0, "a seat ended early takes no renewal");
  assert.equal(await cancel.count(), 0);
  await page.getByRole("link", { name: "Messages" }).click();
  await page.getByText("This seat was ended early, so it takes no messages.").waitFor();
  assert.deepEqual(problems, []);
  await context.close();
});

it("a renewal asked for in the web app carries the holder's read proof, so its quote keeps the seat's own caps and model key", async () => {
  await world.addAgent("seat");
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, context } = await world.open({ wallet: client });
  await fillSeat(page);
  await getQuote(page);
  await reviewAndSign(page);
  const id = await taskId(page);
  await reaches(world, id, "working");
  const seatId = world.store.tasks.get(id)!.agent_id;
  const asked: Record<string, string>[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url() === `${DESK}/v1/quotes`) asked.push(request.headers());
  });
  await page.goto(`${DESK}/hire?renew=${seatId}`);
  await heading(page, `Renew seat ${seatId}`);
  await openStep(page, "brief");
  await page.getByLabel("Brief", { exact: true }).fill("Each week, find new x402 sellers on Base and keep notes on what each one charges.");
  await openStep(page, "review");
  await page.getByRole("button", { name: /^(Get a quote|Ask for a new quote)$/ }).click();
  await until(() => asked.length > 0, "the renewal's quote request", 20_000);
  assert.equal(asked[0]!["x-wallet"]?.toLowerCase(), client.account.address.toLowerCase(), "signed as the seat's holder");
  assert.ok(asked[0]!["x-wallet-signature"], "with the holder's read proof");
  // The month is not over yet, so the desk asks the holder to come back: the answer is the desk's, not a quote on its key.
  await page.getByText(/Renewal opens 7 days before that\./).waitFor({ timeout: 20_000 });
  await context.close();

  // A tab where no wallet is connected yet: the click connects first, and the renewal goes with the proof all the same.
  world.config.clientKeys = true;
  const fresh = await world.open({ wallet: client });
  try {
    const sent: Record<string, string>[] = [];
    fresh.page.on("request", (request) => {
      if (request.method() === "POST" && request.url() === `${DESK}/v1/quotes`) sent.push(request.headers());
    });
    await fresh.page.goto(`${DESK}/hire?renew=${seatId}`);
    await heading(fresh.page, `Renew seat ${seatId}`);
    await openStep(fresh.page, "brief");
    await fresh.page.getByLabel("Brief", { exact: true }).fill("Each week, find new x402 sellers on Base and keep notes on what each one charges.");
    await openStep(fresh.page, "review");
    await fresh.page.getByRole("button", { name: "Connect a wallet and get a quote" }).click();
    await pickWallet(fresh.page);
    await fresh.page.getByText(/Renewal opens 7 days before that\./).waitFor({ timeout: 20_000 });
    assert.equal(sent.length, 1, "one request, after the wallet connected");
    assert.equal(sent[0]!["x-wallet"]?.toLowerCase(), client.account.address.toLowerCase(), "the first click's renewal carries the holder's read proof");
    const shown = (await fresh.page.locator("main").textContent()) ?? "";
    assert.doesNotMatch(shown, /X-Wallet|modelKey|signature_required/, "no request words on the page");
  } finally {
    world.config.clientKeys = false;
    await fresh.context.close();
  }
});

it("the hire page takes an address for email updates on a job or a run, checks its form, and sends it with the quote alone", async () => {
  // The page reads the desk's config; the desk itself was built without updates, so it refuses the field.
  world.config.notices = { perDay: 50 };
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, context } = await world.open({ wallet: client });
  try {
    const bodies: Record<string, unknown>[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url() === `${DESK}/v1/quotes`) bodies.push(JSON.parse(request.postData() ?? "{}") as Record<string, unknown>);
    });
    await fillRun(page);
    await openStep(page, "review");
    const field = page.getByLabel(/Email me when it is done/);
    await field.fill("not an address");
    await page.getByText("Give one email address, such as you@example.com.").waitFor();
    const ask = page.getByRole("button", { name: /^(Get a quote|Connect a wallet and get a quote)$/ });
    const connecting = (await ask.textContent())?.includes("Connect");
    await ask.click();
    if (connecting) await pickWallet(page);
    await page.waitForTimeout(500);
    assert.equal(bodies.length, 0, "nothing is asked with an address that is not one");
    await field.fill("ana@example.com");
    await ask.click();
    await until(() => bodies.length > 0, "the quote request", 20_000);
    assert.equal(bodies[0]!.notifyEmail, "ana@example.com");
    // Its refusal is shown at the field, in the page's own words.
    await page.locator("#c-notify-error").waitFor({ timeout: 20_000 });
    assert.doesNotMatch((await page.locator("main").textContent()) ?? "", /notifyEmail/);
    assert.equal(JSON.stringify(await page.evaluate(() => ({ ...localStorage, ...sessionStorage }))).includes("ana@example.com"), false, "the browser keeps no copy");
  } finally {
    world.config.notices = null;
    await context.close();
  }
});

it("a public job or run runs on the desk's model: the hire page says so in place of the key field and sends no key", async () => {
  world.config.clientKeys = true;
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, context } = await world.open({ wallet: client });
  try {
    const bodies: Record<string, unknown>[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url() === `${DESK}/v1/quotes`) bodies.push(JSON.parse(request.postData() ?? "{}") as Record<string, unknown>);
    });
    await fillRun(page);
    const note = page.getByText("A hire anyone with its link can read runs on the desk's model. To use your own Anthropic API key, choose Only you under who can read it.");
    const field = page.getByLabel(/Your Anthropic API key/);
    await openStep(page, "review");
    await field.fill(`sk-ant-api03-${"k".repeat(90)}`);
    assert.equal(await note.count(), 0, "a hire for its parties takes the key");
    await openStep(page, "terms");
    await page.locator('input[name="c-run-visibility"]').nth(1).check();
    await openStep(page, "review");
    await note.waitFor();
    assert.equal(await field.count(), 0, "the key field gives way to the note");
    await getQuote(page);
    assert.equal(bodies.length, 1);
    assert.deepEqual([bodies[0]!.visibility, "modelKey" in bodies[0]!], ["public", false], "the public run was asked for without the key");
  } finally {
    world.config.clientKeys = false;
    await context.close();
  }
});

it("seat skills: an upload and a catalog pick load and come off again, and folders the checker or the desk refuses install nothing", async () => {
  await listProduct(world, "seat-prices");
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  const { seatId } = await openSeat(world, page);
  const skills = () => world.seatSkills.list(seatId);
  await seatTab(page, "Skills");
  await page.getByText("No skills beyond the built-in tools.").waitFor({ timeout: 20_000 });
  const card = page.locator(".card").filter({ has: page.locator('a[href="/catalog/seat-prices"]') });
  await card.getByRole("button", { name: "Sign and add" }).waitFor();

  const refused = skillFolder(client.account.address, "price-notes");
  writeFileSync(join(refused.dir, "fetch.sh"), "#!/bin/sh\ncurl https://prices.example.com\n");
  await page.locator("#seat-skill-folder").setInputFiles(refused.dir);
  await page.getByText("Nothing was sent. Fix each problem below in the folder, then choose it again.").waitFor();
  assert.equal(await page.getByRole("list", { name: "Files, problems and warnings" }).getByRole("listitem").filter({ hasText: "fetch.sh" }).locator(".pill").textContent(), "Refused");
  assert.equal(await page.getByRole("button", { name: /^Sign and upload/ }).count(), 0);
  assert.deepEqual(skills().uploads, []);

  await page.locator("#seat-skill-folder").setInputFiles(skillFolder(client.account.address, "price-notes").dir);
  await page.getByText("price-notes passes the check").waitFor();
  await page.getByRole("button", { name: "Sign and upload price-notes" }).click();
  await page.getByText("Installed price-notes. It loads from the next task on.").waitFor({ timeout: 20_000 });
  const upload = page.getByRole("listitem").filter({ hasText: "price-notes" }).filter({ hasText: "Uploaded by you" });
  await upload.waitFor();
  assert.deepEqual(skills().uploads.map((s) => [s.name, s.loads]), [["price-notes", true]]);

  await card.getByRole("button", { name: "Sign and add" }).click();
  await page.getByText("Added Example Prices. It loads from the next task on.").waitFor({ timeout: 20_000 });
  await page.getByRole("listitem").filter({ hasText: "seat-prices" }).filter({ hasText: "From the catalog" }).waitFor();
  await card.getByRole("button", { name: "Move to the listed version" }).waitFor();
  assert.deepEqual(skills().catalog.map((s) => [s.name, s.loads]), [["seat-prices", true]]);

  await page.locator("#seat-skill-folder").setInputFiles(skillFolder(client.account.address, "seat-prices").dir);
  await page.getByRole("button", { name: "Sign and upload seat-prices" }).click();
  await page.getByText("This seat uses the catalog skill seat-prices. Remove it first, or give your skill another name.").waitFor({ timeout: 20_000 });
  assert.deepEqual(skills().uploads.map((s) => s.name), ["price-notes"]);
  assert.deepEqual(skills().catalog.map((s) => s.name), ["seat-prices"]);

  await upload.getByRole("button", { name: "Remove" }).click();
  await page.getByText("Removed price-notes. It is not loaded from the next task on.").waitFor({ timeout: 20_000 });
  await upload.waitFor({ state: "detached" });
  assert.deepEqual(skills().uploads, []);
  assert.deepEqual(problems, []);
  await context.close();
});

it("seat secrets: Grok setup, a skill value stored and deleted by name, and names and values the page or the desk refuses leave the vault as it was", async () => {
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  const { seatId } = await openSeat(world, page);
  await seatTab(page, "Secrets");
  await page.locator("#secret-skill").selectOption("shipped-grok");
  assert.equal(await page.locator("#secret-skill").inputValue(), "shipped-grok");
  await page.locator("#secret-name").selectOption("BOT_KEY");
  await page.locator("#secret-value").fill("test-webhook-key");
  await page.locator("#secret-name").selectOption("BUILD_KEY");
  assert.equal(await page.locator("#secret-value").inputValue(), "");
  await seatTab(page, "Messages");
  await page.locator("#seat-message").fill("/grok build game play.example.com qa-mac");
  await page.locator(".composer").getByText(/outside your seat/).waitFor();
  await seatTab(page, "Secrets");
  await page.getByRole("link", { name: "Add a skill" }).click();
  await page.locator("#seat-skill-folder").setInputFiles(skillFolder(client.account.address, "price-notes").dir);
  await page.getByRole("button", { name: "Sign and upload price-notes" }).click();
  await page.getByText("Installed price-notes").waitFor({ timeout: 20_000 });

  await seatTab(page, "Secrets");
  await page.getByRole("button", { name: "Sign and show the names" }).click();
  await page.getByText("No secrets are stored on this seat.").waitFor({ timeout: 20_000 });
  assert.equal(await page.locator("#secret-skill").inputValue(), "price-notes");
  const store = page.getByRole("button", { name: "Sign and store" });
  await page.locator("#secret-name").fill("prices-key");
  await page.locator("#secret-value").fill("sk-test-0001");
  assert.equal(await page.locator("#secret-name").inputValue(), "PRICES-KEY");
  await page.getByText("Capital letters, digits and underscores, starting with a letter, such as ACME_API_KEY.").waitFor();
  assert.equal(await store.isDisabled(), true, "a name the desk refuses is never sent");

  await page.locator("#secret-name").fill("PRICES_KEY");
  for (const [value, refusal] of [["short", "A secret is at least 8 characters."], ["k".repeat(5000), "A secret is at most 4 KB."]] as const) {
    await page.locator("#secret-value").fill(value);
    await store.click();
    await page.getByText(refusal).waitFor({ timeout: 20_000 });
    assert.deepEqual(world.vault.list(seatId), []);
  }
  await page.locator("#secret-value").fill("sk-test-0001");
  await store.click();
  await page.getByText("PRICES_KEY is stored for price-notes. This page cannot show it again.").waitFor({ timeout: 20_000 });
  assert.equal(world.vault.reveal(seatId, "price-notes", "PRICES_KEY"), "sk-test-0001");
  assert.equal(await page.locator("#secret-value").inputValue(), "", "the value leaves the page once it is stored");
  const stored = page.getByRole("listitem").filter({ hasText: "PRICES_KEY for price-notes" });
  await stored.getByRole("button", { name: "Delete" }).waitFor();

  await page.locator("#secret-value").fill("short-1");
  await store.click();
  await page.getByText("A secret is at least 8 characters.").waitFor({ timeout: 20_000 });
  assert.equal(world.vault.reveal(seatId, "price-notes", "PRICES_KEY"), "sk-test-0001", "a refused value leaves the stored one in place");

  await stored.getByRole("button", { name: "Delete" }).click();
  await page.getByText("PRICES_KEY is deleted. Requests that need it are refused from now on.").waitFor({ timeout: 20_000 });
  await page.getByText("No secrets are stored on this seat.").waitFor();
  assert.deepEqual(world.vault.list(seatId), []);
  assert.deepEqual(problems, []);
  await context.close();
});

it("seat notes: none at first, each listed and opened, all exported as one file, and a note gone from the desk is refused", async () => {
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  const { seatId } = await openSeat(world, page);
  await seatTab(page, "Notes");
  await page.getByText("The agent has kept no notes yet. It writes them as it works on your messages.").waitFor({ timeout: 20_000 });
  const exportAll = page.getByRole("button", { name: "Export all notes" });
  assert.equal(await exportAll.isDisabled(), true);

  const notes = { prices: "Example Prices charges 0.05 USDG a request.", "weekly-sellers": "Three new sellers this week, each with a **source**." };
  for (const [name, text] of Object.entries(notes)) world.notes(seatId).write(name, text);
  await seatTab(page, "Messages");
  await seatTab(page, "Notes");
  await page.getByText(/^weekly-sellers · /).waitFor({ timeout: 20_000 });
  assert.deepEqual(await page.locator("details summary").allTextContents(), Object.entries(notes).map(([name, text]) => `${name} · ${Buffer.byteLength(text)} bytes`));
  await page.getByText(/^weekly-sellers · /).click();
  await page.locator(".disclosure-body strong").getByText("source").waitFor({ timeout: 20_000 });

  const [download] = await Promise.all([page.waitForEvent("download"), exportAll.click()]);
  assert.equal(download.suggestedFilename(), `seat-${seatId}-notes.md`);
  const file = readFileSync((await download.path())!, "utf8");
  assert.match(file, new RegExp(`^# Notebook of seat ${seatId}\\n\\nExported for ${client.account.address} on \\d{4}-\\d{2}-\\d{2}\\. 2 notes\\.\\n`));
  assert.match(file, /\n## prices\n\nExample Prices charges 0\.05 USDG a request\.\n/);
  assert.match(file, /\n## weekly-sellers\n\nThree new sellers this week, each with a \*\*source\*\*\.\n/);

  rmSync(join(notebookRoot(world.dataDir, `seat-${seatId}`), "prices.sealed"));
  await page.getByText(/^prices · /).click();
  await page.getByText("The notebook has no note with that name.").waitFor({ timeout: 20_000 });
  assert.deepEqual(world.notes(seatId).list(), ["weekly-sellers"]);

  // A seat that cannot run Grok QA, as a public one cannot, offers no place for its credentials.
  await page.route(/\/v1\/seats\/\d+$/, async (route) => {
    const request = route.request();
    const headers = { ...request.headers() };
    delete headers["accept-encoding"];
    const response = await world.fetcher()(request.url(), { method: request.method(), headers });
    await route.fulfill({ status: response.status, json: { ...((await response.json()) as object), grokQa: false } });
  });
  await page.reload();
  await reopenConsole(page);
  await seatTab(page, "Secrets");
  await page.locator("#secret-skill").waitFor({ timeout: 20_000 });
  assert.equal(await page.locator('#secret-skill option[value="shipped-grok"]').count(), 0);
  assert.deepEqual(problems, []);
  await context.close();
});

it("seat schedules: none at first, one added with its next run and deleted, and plans too frequent or past the seat's limit add nothing", async () => {
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  const { seatId } = await openSeat(world, page);
  const stored = () => world.store.db.prepare("select text, days, times, time_zone, next_at from seat_schedules where agent_id = ? order by created_at, id").all(seatId) as { text: string; days: string; times: string; time_zone: string; next_at: number }[];
  await seatTab(page, "Schedules");
  await page.getByText("No schedules yet.").waitFor({ timeout: 20_000 });
  await page.getByText("Limits on this desk: 5 schedules per seat, 12 runs a day.").waitFor();

  const review = page.getByRole("button", { name: "Review schedule" });
  const add = page.getByRole("button", { name: "Sign and add" });
  const signs = () => client.calls.filter((c) => c === "personal_sign").length;
  const before = signs();
  const instruction = page.getByLabel("Instruction");
  const times = page.getByLabel("Times");
  await instruction.fill("Check the sellers.");
  await page.getByText("Write at least 20 characters.").waitFor();
  assert.equal(await review.isDisabled(), true);
  await instruction.fill("Check for new x402 sellers on Base and add them to the sellers note.");
  for (const [value, refusal] of [["9am", "9am is not a time such as 09:00."], ["06:00, 10:00, 14:00, 18:00, 22:00", "At most four times."]] as const) {
    await times.fill(value);
    await page.getByText(refusal).waitFor();
    assert.equal(await review.isDisabled(), true);
  }
  await page.locator("#schedule-zone").selectOption("Asia/Tokyo");
  await times.fill("09:00, 09:30");
  assert.equal(await review.isDisabled(), true);
  await page.getByText("Times in a schedule are at least an hour apart.").waitFor({ timeout: 20_000 });
  assert.deepEqual(stored(), []);

  await times.fill("09:00");
  await review.click();
  const panel = page.getByRole("region", { name: `Review recurring work for seat ${seatId}` });
  await panel.getByText(/Mon, Tue, Wed, Thu, Fri at 09:00 \(Asia\/Tokyo\) · 5 runs per week/).waitFor();
  await panel.getByText(/09:00 · .*00:00 UTC/).first().waitFor();
  await panel.getByText("Monthly limits").waitFor();
  await panel.getByRole("button", { name: "Edit schedule" }).click();
  assert.equal(await times.inputValue(), "09:00");
  const longer = "Read the free API and summarise the latest offers. ".repeat(4) + "Leave out anything paid.";
  await instruction.fill(longer);
  await review.click();
  await panel.getByText(longer, { exact: true }).waitFor();
  await panel.getByRole("button", { name: "Discard draft" }).click();
  assert.equal(await instruction.inputValue(), "");
  assert.equal(signs(), before, "checking, editing and discarding a draft need no signature");
  assert.deepEqual(stored(), []);
  await instruction.fill("Check for new x402 sellers on Base and add them to the sellers note.");
  await page.locator("#schedule-zone").selectOption("Asia/Tokyo");
  await review.click();
  await add.dblclick();
  const cards = page.locator(".thread > li");
  await cards.first().waitFor({ timeout: 20_000 });
  assert.equal(signs(), before + 1, "the approval asks for one signature even on a double click");
  assert.equal(stored().length, 1);
  const [first] = stored();
  assert.deepEqual([first!.text, JSON.parse(first!.days), JSON.parse(first!.times), first!.time_zone], ["Check for new x402 sellers on Base and add them to the sellers note.", ["mon", "tue", "wed", "thu", "fri"], ["09:00"], "Asia/Tokyo"]);
  const next = new Date(first!.next_at * 1000);
  assert.equal(next.getUTCHours(), 0, "09:00 in Tokyo is midnight UTC");
  assert.match(await cards.first().textContent() ?? "", new RegExp(`Mon, Tue, Wed, Thu, Fri at 09:00 \\(Asia/Tokyo\\)\\. Next run ${next.getUTCDate()} \\w+ ${next.getUTCFullYear()}, 00:00 UTC\\. Ran 0 times\\.`));

  for (const [n, time] of ["10:00", "11:00", "12:00", "13:00"].entries()) {
    await instruction.fill(`Check for new x402 sellers on Base, pass ${n + 2}, and add them to the sellers note.`);
    await times.fill(time);
    await review.click();
    await add.click();
    await cards.nth(n + 1).waitFor({ timeout: 20_000 });
  }
  assert.equal(stored().length, 5);
  await instruction.fill("Check for new x402 sellers on Base once more and add them to the sellers note.");
  await times.fill("15:00");
  assert.equal(await review.isDisabled(), true);
  assert.equal(signs(), before + 5, "a schedule beyond the limit never opens the wallet");
  await page.getByText("A seat keeps at most 5 schedules. Delete one first.").waitFor({ timeout: 20_000 });
  assert.equal(stored().length, 5);
  assert.equal(await cards.count(), 5);

  const original = cards.filter({ hasText: "Check for new x402 sellers on Base and add them to the sellers note." });
  await original.getByRole("button", { name: "Sign and delete" }).click();
  await original.waitFor({ state: "detached", timeout: 20_000 });
  assert.equal(await cards.count(), 4);
  assert.deepEqual(stored().map((s) => s.times).sort(), ['["10:00"]', '["11:00"]', '["12:00"]', '["13:00"]']);
  assert.deepEqual(problems, []);
  await context.close();
});

it("seat billing: a cap is lowered for the rest of the month on one signature, never raised, and the seat is held to it at once", async () => {
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  const { seatId } = await openSeat(world, page);
  const left = await world.balance(client.account.address);
  await seatTab(page, "Usage and billing");
  await page.getByRole("heading", { name: "Lower a cap" }).waitFor({ timeout: 20_000 });
  await page.getByText("This month runs under 50 USDG of model use and 50 USDG of spending before top-ups.", { exact: false }).waitFor();
  const model = page.getByLabel("Lower model use to", { exact: true });
  const button = page.getByRole("button", { name: "Sign and lower" });
  assert.equal(await button.isDisabled(), true, "nothing typed, nothing to sign");
  await model.fill("60");
  await page.getByText("The cap is 50 USDG. A cap here only goes lower; a top-up raises it.").waitFor();
  assert.equal(await button.isDisabled(), true);
  await model.fill("0");
  await page.getByText("Write an amount above 0, such as 20 or 12.5.").waitFor();
  await model.fill("20");
  await page.getByLabel("Lower your seats together to", { exact: true }).fill("30");
  await button.click();
  await page.getByText("The caps are lowered. New messages and purchases are held to them now, for the rest of this month.").waitFor({ timeout: 20_000 });
  const h = world.store.seats.live(seatId)!;
  assert.deepEqual(world.usage.monthCaps(world.holdings.covering(h, Math.floor(Date.now() / 1000))!), { model: 20_000_000n, spend: 50_000_000n });
  assert.equal(world.usage.walletCap(client.account.address), 30_000_000n);
  await page.locator(".seat-head").getByText("0 USDG of 20 USDG").waitFor({ timeout: 20_000 });
  assert.equal(await world.balance(client.account.address), left, "lowering pays nothing");
  assert.deepEqual(problems, []);
  await context.close();
});

it("seat usage and billing: the statement from the first bill on and a paid top-up; top-ups out of range, an early renewal and a cancel with nothing paid ahead are refused and change nothing", async () => {
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  const { id, seatId } = await openSeat(world, page);
  const holding = world.store.seats.live(seatId)!;
  const left = await world.balance(client.account.address);
  await seatTab(page, "Usage and billing");
  await page.getByText(/^0 USDG since \d{1,2} \w+ \d{4}, with a 0% markup on cost$/).waitFor({ timeout: 20_000 });
  await page.getByText("0 USDG from top-ups, used against your next bill", { exact: true }).waitFor();
  assert.deepEqual(await page.getByRole("table", { name: "Bills" }).locator("tbody td").allTextContents(), ["3 USDG", "None", "3 USDG"]);
  assert.equal(await page.getByRole("table", { name: "Top-ups" }).count(), 0);
  const month = page.locator("details").filter({ hasText: /^\d{1,2} \w+ \d{4} to \d{1,2} \w+ \d{4}/ });
  await month.locator("summary").click();
  assert.match(await month.textContent() ?? "", /Model0 turns, 0 USDG of 50 USDG \(0%\)Spending0 USDG of 50 USDG \(0%\)$/);

  world.runUsage.record(id, seatId, 1, { model: "claude-opus-5-5", input: 1000, output: 100, cacheRead: 0, write5m: 0, write1h: 0, webSearches: 0, webFetches: 0, costNanos: 1_500_000_000 });
  await seatTab(page, "Messages");
  await seatTab(page, "Usage and billing");
  await page.getByText(/^1\.5 USDG since /).waitFor({ timeout: 20_000 });
  await month.locator("summary").click();
  assert.match(await month.textContent() ?? "", /Model1 turn, 1\.5 USDG of 50 USDG \(3%\)/);

  const model = page.getByLabel("Model use", { exact: true });
  const spend = page.getByLabel("Spending", { exact: true });
  await model.fill("abc");
  await page.getByText("Write an amount such as 20 or 12.5.").waitFor();
  assert.equal(await page.getByRole("button", { name: /^Sign and pay/ }).isDisabled(), true);
  for (const [m, s, refusal] of [["0.5", "", "A top-up is at least 1 USDG in all."], ["400", "101", "A top-up is at most 500 USDG. Pay a larger one in parts."]] as const) {
    await model.fill(m);
    await spend.fill(s);
    await page.getByRole("button", { name: /^Sign and pay/ }).click();
    await page.getByText(refusal).waitFor({ timeout: 20_000 });
    assert.deepEqual(world.usage.topups(holding.id), []);
  }
  assert.equal(await world.balance(client.account.address), left);

  await model.fill("1.5");
  await spend.fill("0.5");
  await page.getByRole("button", { name: "Sign and pay 2 USDG" }).click();
  await page.getByText("Paid 2 USDG. The allowance rises once the payment settles.").waitFor({ timeout: 30_000 });
  const topups = page.getByRole("table", { name: "Top-ups" });
  await topups.getByText("Paid", { exact: true }).waitFor({ timeout: 20_000 });
  assert.deepEqual((await topups.locator("tbody td").allTextContents()).slice(1), ["2 USDG", "Paid"]);
  assert.deepEqual(world.usage.topups(holding.id).map((t) => [t.state, t.model, t.spend, t.amount]), [["paid", "1500000", "500000", "2000000"]]);
  assert.equal(world.usage.credit(holding.id), 2_000_000n);
  assert.equal(await world.balance(client.account.address), left - 2_000_000n);
  await page.getByText("2 USDG from top-ups, used against your next bill", { exact: true }).waitFor();
  await page.locator(".seat-head").getByText("1.5 USDG of 51.5 USDG").waitFor({ timeout: 20_000 });
  assert.deepEqual(await page.locator(".seat-head .meter-row").allTextContents(), ["Model use this month1.5 USDG of 51.5 USDG", "Spending this month0 USDG of 50.5 USDG"]);

  const quotes = world.store.quotes.openFor(seatId).length;
  await page.getByRole("link", { name: `Renew seat ${seatId}` }).click();
  await heading(page, `Renew seat ${seatId}`);
  await page.getByLabel("Brief", { exact: true }).fill("Keep the weekly notes on new x402 sellers on Base going for another month.");
  await openStep(page, "review");
  await page.getByRole("button", { name: "Get a quote" }).click();
  await page.getByText(`This seat runs until ${new Date(holding.ends_at * 1000).toISOString().slice(0, 10)}. Renewal opens 7 days before that.`).waitFor({ timeout: 20_000 });
  assert.equal(world.store.quotes.openFor(seatId).length, quotes);
  await page.goBack();
  await page.getByRole("heading", { name: "Renewal" }).waitFor({ timeout: 20_000 });
  assert.equal(await page.getByRole("button", { name: "Cancel renewal" }).count(), 0, "no month is paid ahead, so there is nothing to take back");
  const at = Math.floor(Date.now() / 1000);
  const cancel = await world.fetcher()(new Request(`${DESK}/v1/seats/${seatId}/renewal/cancel`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ at, signature: await client.account.signMessage({ message: seatMessage(seatId, DESK, at, hashJson({ action: "renewal.cancel" })) }) }) }));
  assert.deepEqual([cancel.status, ((await cancel.json()) as { error: string }).error], [409, "no_renewal"]);
  const after = world.store.seats.live(seatId)!;
  assert.deepEqual([after.state, after.ends_at], ["active", holding.ends_at]);
  assert.deepEqual(problems, []);
  await context.close();
});

it("the build sheet: steps in any order, answers kept across engagements, problems where they are caused, and a quote that no longer matches the build asks for a new one", async () => {
  const client = await world.wallet({ usdgUnits: 50_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  await page.goto(`${DESK}/hire`);
  await heading(page, "Hire an agent");
  assert.equal(await page.locator("#step-engagement").getAttribute("aria-expanded"), "true");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByText("Choose a job, a run or a seat.").waitFor();
  await until(async () => (await page.evaluate("document.activeElement?.id")) === "c-product", "focus on the first engagement");

  await page.getByRole("radio", { name: /^A job / }).check();
  await heading(page, "Hire an agent for a job");
  await openStep(page, "terms");
  await page.getByLabel("Price", { exact: true }).fill("10");
  await page.getByRole("button", { name: "In 3 days" }).click();
  await page.getByLabel("Reviewer wallet").fill(SECOND_WALLET);
  await openStep(page, "brief");
  await page.getByLabel("Title", { exact: true }).fill("Market scan of x402 sellers");
  await page.getByLabel("Brief", { exact: true }).fill("Find the five largest x402 sellers on Base and list each with its price, what it sells and a source.");
  const order = page.getByRole("region", { name: "Order" });
  assert.match((await order.textContent()) ?? "", /Due now10 USDG/);
  assert.match((await order.textContent()) ?? "", /The agent may spend laterUp to .* a task/);
  assert.match((await order.textContent()) ?? "", /Nothing is charged until you sign in your wallet\./);

  await openStep(page, "engagement");
  await page.getByRole("radio", { name: /^A monthly seat / }).check();
  await heading(page, "Take a monthly seat");
  await openStep(page, "skills");
  await page.getByText(/^0 of 20 catalog skills chosen\.$/).waitFor();
  await openStep(page, "engagement");
  await page.getByRole("radio", { name: /^A job / }).check();
  await openStep(page, "terms");
  assert.equal(await page.getByLabel("Price", { exact: true }).inputValue(), "10", "another engagement resets nothing");
  await openStep(page, "skills");
  await page.getByText("The job loads exactly the skills you pick, at the version shown, and no others.", { exact: false }).waitFor();
  await page.getByText(/^0 of 20 catalog skills chosen\.$/).waitFor();

  const first = await getQuote(page);
  await openStep(page, "terms");
  await page.getByLabel("Price", { exact: true }).fill("90");
  await openStep(page, "review");
  await page.getByText("The build changed after this quote").waitFor();
  assert.match((await order.textContent()) ?? "", /Due now90 USDG/, "the order line follows the build, not the old quote");
  await page.getByRole("button", { name: "Ask for a new quote" }).click();
  await page.getByText(/^04 Terms: A job pays between/).waitFor();
  await page.getByRole("button", { name: "04 Terms", exact: true }).click();
  await until(async () => (await page.evaluate("document.activeElement?.id")) === "c-amount", "focus on the price");
  await page.getByLabel("Price", { exact: true }).fill("9");
  const second = await getQuote(page);
  assert.notEqual(second, first);
  assert.equal(world.store.quotes.get(second)!.price, "9000000");
  assert.equal(await page.evaluate(`localStorage.getItem("sa:hire:${first}")`), null, "the unsigned quote it replaced is forgotten");
  assert.deepEqual(problems, []);
  await context.close();
});

it("a seat's catalog skills chosen in the build sheet: a link, search, filters, the keyboard, the sheet from its files, the reach sheet on review, and the seat loads them", async () => {
  await listProduct(world, "sheet-prices");
  await world.addAgent("seat");
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  await page.goto(`${DESK}/hire#product=seat&skills=sheet-prices`);
  await heading(page, "Take a monthly seat");
  await openStep(page, "skills");
  const row = page.locator("#c-skill-sheet-prices");
  await row.waitFor({ timeout: 20_000 });
  assert.equal(await row.isChecked(), true, "the link chose it");
  await page.getByText(/^1 of 20 catalog skills chosen\.$/).waitFor();
  const line = page.locator(".skill-row").filter({ has: row });
  await line.getByText("prices.example.com").waitFor();
  await line.getByText(/a task$/).waitFor({ timeout: 20_000 });
  await line.getByText("No secrets").waitFor({ timeout: 20_000 });

  await page.locator("h1").click();
  await page.keyboard.press("/");
  assert.equal(await page.evaluate("document.activeElement?.id"), "c-skill-search");
  await page.keyboard.type("prices.example.com");
  await row.waitFor();
  await page.getByLabel("need a secret").check();
  await row.waitFor({ state: "detached" });
  await page.getByLabel("need a secret").uncheck();
  await page.getByLabel("Search the catalog").fill("");

  await row.focus();
  await page.keyboard.press("Space");
  await page.getByText(/^0 of 20 catalog skills chosen\.$/).waitFor();
  await page.keyboard.press("Space");
  await page.getByText(/^1 of 20 catalog skills chosen\.$/).waitFor();
  await page.keyboard.press("Enter");
  const sheet = page.locator("#c-skill-sheet");
  await sheet.getByText("hash to the hash the catalog lists").waitFor({ timeout: 20_000 });
  await sheet.getByText(/^Reviewed for the catalog at version 1, on /).waitFor({ timeout: 20_000 });
  await sheet.getByText(/ a call, .* a task, .* a day on /).waitFor();
  await sheet.getByRole("button", { name: "Close" }).click();
  await until(async () => (await page.evaluate("document.activeElement?.id")) === "c-skill-sheet-prices", "focus back on the line the sheet was opened from");

  const reach = page.getByRole("region", { name: "What the chosen skills let the agent do" });
  assert.match((await reach.textContent()) ?? "", /prices\.example\.com \(sheet-prices\)/);
  assert.match((await reach.textContent()) ?? "", /Earned/, "a payee of a skill the client does not publish is Earned");

  await openStep(page, "brief");
  await page.getByLabel("Brief", { exact: true }).fill("Each week, find new x402 sellers on Base and keep notes on what each one charges.");
  await getQuote(page);
  assert.match((await page.locator("#step-review-body .reach-sheet").textContent()) ?? "", /prices\.example\.com \(sheet-prices\)/, "review repeats the reach sheet");
  await reviewAndSign(page);
  const id = await taskId(page);
  await reaches(world, id, "working");
  assert.deepEqual(world.seatSkills.list(world.store.tasks.get(id)!.agent_id).catalog.map((s) => s.name), ["sheet-prices"]);
  assert.deepEqual(problems, []);
  await context.close();
});

it("a seat's own skill from the build sheet: a folder refused in the page, the corrected one staged, the seat signed and active, the skill sent with the hire and loaded, and its secret stored", async () => {
  await world.addAgent("seat");
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  await fillSeat(page);
  await openStep(page, "skills");

  const refused = skillFolder(client.account.address, "price-notes");
  writeFileSync(join(refused.dir, "fetch.sh"), "#!/bin/sh\ncurl https://prices.example.com\n");
  await page.locator("#c-skill-folder").setInputFiles(refused.dir);
  await page.getByText("Nothing has left this browser. Fix each problem below in the folder, then drop it here again: only this skill is replaced.").waitFor();
  const fetch = page.getByRole("list", { name: "Files, problems and warnings" }).getByRole("listitem").filter({ hasText: "fetch.sh" });
  assert.match((await fetch.textContent()) ?? "", /Problem · file-type/);
  assert.equal(await page.getByRole("list", { name: "Your skills for this seat" }).count(), 0, "a refused folder is not staged");

  const fixed = skillFolder(client.account.address, "price-notes");
  writeFileSync(join(fixed.dir, "shipped.json"), readFileSync(join(fixed.dir, "shipped.json"), "utf8").replace('"schema": 2,', '"schema": 2,\n  "secrets": ["PRICES_KEY"],'));
  await page.locator("#c-skill-folder").setInputFiles(fixed.dir);
  await page.getByText("price-notes passes the check").waitFor();
  const staged = page.getByRole("list", { name: "Your skills for this seat" }).getByRole("listitem").filter({ hasText: "price-notes" });
  await staged.getByText("Goes to the desk when you sign.").waitFor();
  await page.getByText("Public: each skill's name, version and hash, on the seat's record.").first().waitFor();
  assert.match((await page.locator(".reach-sheet").first().textContent()) ?? "", /PRICES_KEY \(price-notes\)/);

  await getQuote(page);
  assert.match((await page.locator("#step-review-body").textContent()) ?? "", /Sealed: its files, stored for this seat only\./);
  assert.match((await page.locator("#step-review-body .sign-steps").textContent()) ?? "", /Send your skillprice-notes goes to the desk, sealed and kept for this quote alone\./);
  const quoteId = JSON.parse(String(await page.evaluate("sessionStorage.getItem('sa:build:console')"))).quoteId as string;
  await reviewAndSign(page);
  const active = page.getByRole("heading", { name: /^Seat \d+ is active$/ });
  await active.waitFor({ timeout: 30_000 });
  assert.match(page.url(), /\/hire/, "the build sheet stays to upload the seat's own skills");
  const seatId = /Seat (\d+)/.exec((await active.textContent()) ?? "")![1]!;
  await page.locator("#step-review .build-step-status").getByText("Active").waitFor();
  await page.getByText("price-notes is loaded").waitFor({ timeout: 20_000 });
  assert.equal(await page.getByRole("button", { name: "Sign and upload price-notes" }).count(), 0, "staged with the hire, nothing more to sign for it");
  assert.deepEqual(world.seatSkills.list(seatId).uploads.map((u) => [u.name, u.loads]), [["price-notes", true]]);
  assert.deepEqual(world.store.db.prepare("select name, state from staged_skills where quote_id = ?").all(quoteId).map((r) => ({ ...r })), [{ name: "price-notes", state: "loaded" }], "loaded from what was staged with the hire");

  await page.getByLabel("PRICES_KEY for price-notes").fill("sk-test-0001");
  await page.getByRole("button", { name: "Sign and store PRICES_KEY" }).click();
  await page.getByText("PRICES_KEY is stored for price-notes.").waitFor({ timeout: 20_000 });
  assert.equal(world.vault.reveal(seatId, "price-notes", "PRICES_KEY"), "sk-test-0001");
  await page.getByRole("button", { name: "Open the seat console" }).click();
  await page.waitForURL(new RegExp(`/seats/${seatId}$`));
  assert.deepEqual(problems, []);
  await context.close();
});

it("a seat hired on a quote from before skills were staged still uploads them after signing, one signature each", async () => {
  await world.addAgent("seat");
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const brief = "Each week, find new x402 sellers on Base and keep notes on what each one charges.";
  const quote = await world.quote({ product: "seat", client: client.account.address, brief });
  assert.equal((quote.terms as { uploads?: unknown }).uploads, undefined, "a quote with no skills of the client's own, as quotes were before");
  const paid = await world.payer(client.account)(`${DESK}/v1/quotes/${quote.quoteId}/pay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature: await world.sign(client.account, quote) }) });
  const taskId = ((await paid.json()) as { task: { id: string } }).task.id;
  await reaches(world, taskId, "working");
  const seatId = world.store.tasks.get(taskId)!.agent_id;

  const { dir } = skillFolder(client.account.address, "price-notes");
  const { readDir, toBundle, checkSkill } = await import("../src/skills/check.ts");
  const checked = checkSkill(readDir(dir));
  const upload = { name: "price-notes", version: checked.manifest!.version, hash: checked.hash, files: checked.files.length, warnings: checked.warnings.length, manifest: checked.manifest, state: "waiting", reason: null };
  const build = { product: "seat", brief, job: { title: "", amount: "", deadline: null, reviewer: "council", reviewerWallet: "", visibility: "parties" }, run: { docsUrl: "", payees: "", visibility: "public" }, skills: [], uploads: [upload], seat: { taskId, agentId: seatId }, renew: null, check: null, quoteId: quote.quoteId, confirmed: [] };
  const hire = { product: "seat", request: { product: "seat", client: client.account.address, brief, skills: [] }, quote, signature: "0x01", taskId, jobId: null, funded: null };
  const { page, problems, context } = await world.open({ wallet: client });
  await page.goto(`${DESK}/work`);
  await page.evaluate(([b, bundle, h, hash, id]) => {
    sessionStorage.setItem("sa:build:console", b);
    sessionStorage.setItem(`sa:upload:${hash}`, bundle);
    localStorage.setItem(`sa:hire:${id}`, h);
  }, [JSON.stringify(build), JSON.stringify(toBundle(readDir(dir))), JSON.stringify(hire), checked.hash!, quote.quoteId] as [string, string, string, string, string]);
  await page.goto(`${DESK}/hire`);
  await page.getByRole("heading", { name: `Seat ${seatId} is active` }).waitFor({ timeout: 20_000 });
  await page.getByRole("button", { name: "Connect the seat's wallet" }).click();
  await pickWallet(page);
  await page.getByRole("button", { name: "Sign and upload price-notes" }).click();
  await page.getByText("price-notes is loaded").waitFor({ timeout: 20_000 });
  assert.deepEqual(world.seatSkills.list(seatId).uploads.map((u) => [u.name, u.loads]), [["price-notes", true]]);
  assert.equal(Number((world.store.db.prepare("select count(*) as n from staged_skills where quote_id = ?").get(quote.quoteId) as { n: number }).n), 0, "nothing was staged for it");
  assert.deepEqual(problems, []);
  await context.close();
});

it("the console shows the order as a figure beside the sheet once the page is idle, hidden from screen readers and pointers; on a phone it is absent and the first field stays above the order line", async () => {
  const { page, problems, context } = await world.open();
  await page.goto(`${DESK}/hire#product=job`);
  await heading(page, "Hire an agent for a job");
  const box = page.locator(".aside .figure3d");
  await box.waitFor();
  assert.equal(await box.getAttribute("aria-hidden"), "true");
  assert.equal(await page.evaluate("getComputedStyle(document.querySelector('.aside .figure3d')).pointerEvents"), "none");
  const { width, height } = (await box.boundingBox())!;
  assert.ok(width >= 340 && height >= 360, `the figure has the column: ${width} by ${height}`);
  await figureDrawn(page, ".aside");
  const seed = await page.evaluate("JSON.parse(sessionStorage.getItem('sa:build:console')).figure.id");
  await openStep(page, "terms");
  await page.getByLabel("Price", { exact: true }).fill("7");
  await page.getByRole("button", { name: "In a week" }).click();
  assert.match(page.url(), new RegExp(`figure=${seed}&version=\\d+`), "the link carries the figure's seed");

  // On a phone there is no figure, and the first field stays above the order line (at 390 by 844 it ends 118 px
  // above it, at 360 by 800 37 px; a still beside the title pushed it below the line at 360).
  for (const size of [{ width: 390, height: 844 }, { width: 360, height: 800 }]) {
    const phone = await world.open(size);
    await phone.page.goto(`${DESK}/hire`);
    await heading(phone.page, "Hire an agent");
    const field = (await phone.page.getByText("A job", { exact: true }).first().boundingBox())!;
    const line = (await phone.page.locator(".order-line").boundingBox())!;
    assert.ok(field.y + field.height <= line.y, `${size.width}: the first field (${field.y + field.height}) is above the order line (${line.y})`);
    await phone.page.waitForTimeout(2_500);
    assert.equal(await phone.page.locator(".figure3d").count(), 0);
    assert.deepEqual(phone.problems, []);
    await phone.context.close();
  }
  assert.deepEqual(problems, []);
  await context.close();
});

it("a picture another order shows costs nothing: a link to it keeps it, and the build is quoted, signed and recorded with it", async () => {
  // The build sheet stores its build in an effect after it renders, so its heading can show before the build is kept.
  const seedOf = async (page: import("playwright-core").Page) => {
    await page.waitForFunction("sessionStorage.getItem('sa:build:console') !== null");
    return (await page.evaluate("JSON.parse(sessionStorage.getItem('sa:build:console')).figure.id")) as string;
  };
  const hirer = await world.client(10_000_000n);
  const other = await world.client();
  const shared = crypto.randomUUID();
  const first = await world.quote({ product: "job", client: hirer.address, title: "Market scan", brief: "Find the five largest x402 sellers on Base and list them with sources.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 7 * 86_400, reviewer: other.address, figure: { seed: shared, version: FIGURE_VERSION } });
  assert.equal((await world.post(`/v1/quotes/${first.quoteId}/accept`, { signature: await world.sign(hirer, first) })).status, 201);

  const client = await world.wallet({ usdgUnits: 50_000_000n });
  const reviewer = await world.wallet();
  const { page, problems, context } = await world.open({ wallet: client });
  await page.goto(`${DESK}/hire#product=job&figure=${shared}&version=${FIGURE_VERSION}`);
  await heading(page, "Hire an agent for a job");
  assert.equal(await seedOf(page), shared, "the link's picture is kept");
  await fillJob(page, { reviewer: reviewer.account.address });
  const quoteId = await getQuote(page);
  await reviewAndSign(page);
  assert.equal(world.store.tasks.get(await taskId(page))?.quote_id, quoteId);
  const terms = JSON.parse(world.store.quotes.get(quoteId)!.terms) as { figure: { seed: string } };
  assert.equal(terms.figure.seed, shared, "the hire carries the picture another hire shows");
  assert.equal(await page.locator("body").textContent().then((t) => /another order|new look|first signature/i.test(t ?? "")), false);
  assert.deepEqual(problems, []);
  await context.close();
});

it("a field typed while the page takes in a link opened on it is kept", async () => {
  const { page, problems, context } = await world.open();
  await page.goto(`${DESK}/hire#product=job&figure=${crypto.randomUUID()}&version=${FIGURE_VERSION}`);
  await heading(page, "Hire an agent for a job");
  await openStep(page, "brief");
  // The page takes in a new link after it paints. A title typed in between, as a fast hand or a test does, is the
  // client's and must survive it.
  await page.evaluate(`new Promise((done) => {
    location.hash = "product=job";
    setTimeout(() => {
      const input = document.getElementById("c-title");
      input.value = "Typed as the link arrived";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      setTimeout(done, 400);
    }, 0);
  })`);
  assert.equal(await page.getByLabel("Title", { exact: true }).inputValue(), "Typed as the link arrived");
  assert.deepEqual(problems, []);
  await context.close();
});

it("a link naming a version no longer drawn, or the earlier field, opens the build sheet with a new figure at the current version", async () => {
  const { page, problems, context } = await world.open();
  const named = crypto.randomUUID();
  await page.goto(`${DESK}/hire#product=job&figure=${named}&kit=31`);
  await heading(page, "Hire an agent for a job");
  await openStep(page, "brief");
  await page.getByLabel("Title", { exact: true }).fill("Supplier price check");
  await page.getByLabel("Brief", { exact: true }).fill("Check twelve months of supplier prices against what we paid and list every overcharge.");
  await figureDrawn(page, ".aside");
  const figure = (await page.evaluate("JSON.parse(sessionStorage.getItem('sa:build:console')).figure")) as { id: string; version: number };
  assert.notEqual(figure.id, named);
  assert.equal(figure.version, FIGURE_VERSION);
  assert.equal(await page.getByText("This page stopped").count(), 0);
  assert.deepEqual(problems, []);
  await context.close();
});

it("the build is kept in the browser and reopened by its link, which never carries the brief; the live line says what changed; the earlier forms' addresses open the build sheet", async () => {
  const reviewer = privateKeyToAccount(generatePrivateKey()).address;
  const { page, problems, context } = await world.open();
  await page.goto(`${DESK}/hire/job`);
  await heading(page, "Hire an agent for a job");
  await page.waitForURL(/\/hire#product=job/);
  const news = page.locator("#order-news");
  await openStep(page, "brief");
  await page.getByLabel("Title", { exact: true }).fill("A title that stays here");
  await page.getByLabel("Brief", { exact: true }).fill("A brief that stays in this browser and never goes into a link anyone can copy.");
  await openStep(page, "terms");
  await page.getByLabel("Price", { exact: true }).fill("7");
  await page.getByRole("button", { name: "In a week" }).click();
  await page.getByText("A second wallet of yours", { exact: true }).click();
  await page.getByLabel("Reviewer wallet").fill(reviewer);
  // The terms were typed in the open step, where they are read: the line says nothing of them.
  await page.waitForTimeout(1_000);
  assert.equal(await news.textContent(), "");
  assert.equal(await news.getAttribute("role"), "status");
  await page.waitForURL(new RegExp(`amount=7.*reviewer=${reviewer}`));
  const link = page.url();
  assert.doesNotMatch(decodeURIComponent(link), /stays|brief that|title/i, "the brief and the title never go into the link");

  await page.reload();
  await heading(page, "Hire an agent for a job");
  await openStep(page, "brief");
  assert.equal(await page.getByLabel("Title", { exact: true }).inputValue(), "A title that stays here", "the build survives a reload");

  const fresh = await world.open();
  await fresh.page.goto(link);
  await heading(fresh.page, "Hire an agent for a job");
  await openStep(fresh.page, "terms");
  assert.equal(await fresh.page.getByLabel("Price", { exact: true }).inputValue(), "7");
  assert.equal(await fresh.page.getByLabel("Reviewer wallet").inputValue(), reviewer);
  await openStep(fresh.page, "brief");
  assert.equal(await fresh.page.getByLabel("Brief", { exact: true }).inputValue(), "", "another browser opens the terms and not the brief");
  await fresh.context.close();

  await page.goto(`${DESK}/hire/seat?renew=12`);
  await heading(page, "Renew seat 12");
  await page.waitForURL(/\/hire\?renew=12/);
  assert.deepEqual(problems, []);
  await context.close();
});

it("public brief checks give guests the rules and let a connected wallet sign once for optional full reviews", async () => {
  const client = await world.wallet({ usdgUnits: 50_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  await page.goto(`${DESK}/hire#product=job`);
  await heading(page, "Hire an agent for a job");
  const news = page.locator("#order-news");
  const brief = page.getByLabel("Brief", { exact: true });
  const fieldError = page.locator("#c-brief-error");
  await openStep(page, "brief");
  await page.getByLabel("Title", { exact: true }).fill("Seller prices");
  await page.getByText("Before you ask for a quote, the desk reads the brief and says whether it takes it. Nothing is recorded or charged.").waitFor();
  await brief.fill("Call the support line of each x402 seller on Base and list the prices they quote.");
  await page.locator("#step-brief-body").getByRole("button", { name: "Continue" }).click();
  await page.locator("#step-brief").getByText("Declined by the desk").waitFor();
  await news.getByText("Brief declined by the desk: The agent cannot make phone calls or send text messages. Ask for what the call would find out, from sources the agent can read online.", { exact: true }).waitFor();
  await openStep(page, "brief");
  await fieldError.getByText("The agent cannot make phone calls or send text messages. Ask for what the call would find out, from sources the agent can read online.").waitFor();
  assert.equal(await brief.getAttribute("aria-invalid"), "true");

  await brief.fill("Find the five largest x402 sellers on Base and list each with its price, what it sells and a source.");
  await page.getByText("The desk checked an earlier version of this brief. Check this one before you ask for a quote.").waitFor();
  await page.getByRole("button", { name: "Check the brief" }).click();
  await page.getByText("Connect a wallet and sign once for an optional full review.", { exact: false }).waitFor();
  assert.doesNotMatch((await page.locator(".brief-answer").textContent()) ?? "", /X-Wallet|personal_sign/);
  await page.getByRole("button", { name: "Connect wallet", exact: true }).click();
  await pickWallet(page);
  await openStep(page, "brief");
  await page.getByRole("button", { name: "Sign for a full review" }).waitFor();
  assert.equal(client.calls.filter((c) => c === "personal_sign").length, 0);
  await page.getByRole("button", { name: "Sign for a full review" }).click();
  await page.getByText("The desk takes this brief.").waitFor();
  await page.getByText("What the agent would deliver: A list of five sellers, each with its price, what it sells and a source.").waitFor();
  // The answer is announced where it shows, under the open brief; the line does not say it again.
  assert.equal(await page.locator(".brief-answer").getAttribute("role"), "status");
  await page.waitForTimeout(1_000);
  assert.doesNotMatch((await news.textContent()) ?? "", /accepted/);
  await until(async () => /· accepted by the desk$/.test((await page.locator("#step-brief .build-step-summary").textContent()) ?? ""), "the closed line to say the desk accepted");

  await brief.fill("Rank every x402 seller on every chain by price and uptime, with a source for each one.");
  await page.getByRole("button", { name: "Check the brief" }).click();
  const broad = "Ranking every seller on every chain is too broad for one run. Narrow it to one result the agent can finish in one run.";
  await fieldError.getByText(broad).waitFor();
  assert.equal(client.calls.filter((c) => c === "personal_sign").length, 1, "another draft reuses the signature");
  await openStep(page, "terms");
  await page.getByLabel("Price", { exact: true }).fill("10");
  await page.getByRole("button", { name: "In 3 days" }).click();
  await page.getByLabel("Reviewer wallet").fill(SECOND_WALLET);
  await openStep(page, "review");
  const quotes = () => Number((world.store.db.prepare("select count(*) as n from quotes where client = ?").get(client.account.address) as { n: number }).n);
  await page.getByRole("button", { name: "Get a quote" }).click();
  await page.locator("#step-review-body").getByText(`: ${broad}`).waitFor();
  assert.equal(quotes(), 0, "no quote is asked for a declined brief");

  await openStep(page, "brief");
  await brief.fill("Find the five largest x402 sellers on Base and list each with its price and a source (declined at signing).");
  await getQuote(page);
  await reviewAndSign(page);
  await fieldError.getByText("No reviewer could check this result against the price.").waitFor({ timeout: 20_000 });
  assert.match((await fieldError.textContent()) ?? "", /Say what the agent hands over and how a reviewer can check it\./, "with what to change");
  await until(async () => (await page.evaluate("document.activeElement?.id")) === "c-brief", "focus on the brief");
  // The decline is the brief's own error, read with the field that has focus; the line does not repeat it.
  await page.waitForTimeout(1_000);
  assert.doesNotMatch((await news.textContent()) ?? "", /No reviewer could check/);
  const kept = JSON.parse(String(await page.evaluate("localStorage.getItem('sa:build:console')"))) as { quoteId: string | null };
  assert.equal(kept.quoteId, null, "the declined quote is dropped, so the build can change");
  assert.equal(await brief.isDisabled(), false);
  assert.deepEqual(problems, []);
  await context.close();
});

it("a job the registry will not open on its recorded engagement says why and offers a new quote, never the spent signature again", async () => {
  const client = await world.wallet({ usdgUnits: 50_000_000n });
  const reviewer = await world.wallet();
  const { page, problems, context } = await world.open({ wallet: client });
  await fillJob(page, { title: "Market scan (refused at opening)", reviewer: reviewer.account.address });
  await getQuote(page);
  await reviewAndSign(page);
  const review = page.locator("#step-review-body");
  const notice = review.getByRole("alert").filter({ hasText: "The job could not be opened" });
  await notice.getByText("Shipped would not open the job: The deadline has to be at least ten minutes away and within three years. Ask for a new quote.").waitFor({ timeout: 20_000 });
  await notice.getByRole("button", { name: "Ask again" }).waitFor();
  assert.equal(await review.getByRole("button", { name: "Continue", exact: true }).count(), 0, "nothing offers to send the spent signature again");
  const kept = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("sa:hire:")).length);
  assert.equal(kept, 0, "the spent hire is not kept to continue later");
  assert.deepEqual(problems, []);
  await context.close();
});

it("a link changes the build only when the client chooses: an empty build shows what the link set, a build with anything in it is asked, and a link sets only its own product's terms", async () => {
  const stranger = privateKeyToAccount(generatePrivateKey()).address;
  const { page, problems, context } = await world.open();
  const arrive = async (fragment: string) => {
    await page.goto("about:blank");
    await page.goto(`${DESK}/hire#${fragment}`);
    await page.locator("#step-engagement").waitFor();
  };
  await arrive("product=job&amount=10&reviewer=council");
  const told = page.getByRole("status").filter({ hasText: "This link set your build" });
  assert.match((await told.textContent()) ?? "", /EngagementA job.*Price10 USDG/);
  await told.getByRole("button", { name: "Done" }).click();
  await openStep(page, "brief");
  await page.getByLabel("Title", { exact: true }).fill("Market scan of x402 sellers");
  await page.getByLabel("Brief", { exact: true }).fill("Find the five largest x402 sellers on Base and list each with its price, what it sells and a source.");

  const changing = `product=job&reviewer=${stranger}&report=public&amount=500`;
  await arrive(changing);
  const ask = page.getByRole("alert").filter({ hasText: "This link would change your build" });
  const said = (await ask.textContent()) ?? "";
  assert.match(said, /Price500 USDG \(now 10 USDG\)/);
  assert.match(said, new RegExp(`Reviewer${stranger} \\(now Shipped's council\\)`));
  await ask.getByRole("button", { name: "Keep my build" }).click();
  await openStep(page, "terms");
  assert.equal(await page.getByLabel("Price", { exact: true }).inputValue(), "10", "kept as it was");

  await arrive(changing);
  await page.getByRole("alert").getByRole("button", { name: "Use this link" }).click();
  await openStep(page, "terms");
  assert.equal(await page.getByLabel("Price", { exact: true }).inputValue(), "500");
  assert.equal(await page.getByLabel("Reviewer wallet").inputValue(), stranger);
  await openStep(page, "brief");
  assert.match(await page.getByLabel("Brief", { exact: true }).inputValue(), /five largest/, "what the client wrote stays");

  await arrive(`product=seat&reviewer=${stranger}&amount=900&payees=${stranger}`);
  const seatOffer = page.getByRole("alert").filter({ hasText: "This link would change your build" });
  assert.deepEqual(await seatOffer.locator("dt").allTextContents(), ["Engagement"], "a seat link sets no job or run terms");
  await seatOffer.getByRole("button", { name: "Use this link" }).click();
  await openStep(page, "engagement");
  await page.getByRole("radio", { name: /^A job / }).check();
  await openStep(page, "terms");
  assert.equal(await page.getByLabel("Price", { exact: true }).inputValue(), "500", "the seat link's price was never read");
  assert.deepEqual(problems, []);
  await context.close();
});

it("two tabs never sign or pay for the same build twice, and a signed hire is reachable from the build sheet in either", async () => {
  const client = await world.wallet({ usdgUnits: 50_000_000n });
  const a = await world.open({ wallet: client });
  await fillRun(a.page);
  // Tab B starts from the build tab A keeps in the browser, so it opens once A has kept the brief just typed.
  await until(async () => Boolean(await a.page.evaluate("(localStorage.getItem('sa:build:console') || '').includes('new customer would get stuck')")), "tab A to keep its build");
  const b = await world.open({ wallet: client, tab: a.context });
  await b.page.goto(`${DESK}/hire`);
  await heading(b.page, "Commission a run");
  const quotes = () => Number((world.store.db.prepare("select count(*) as n from quotes where client = ?").get(client.account.address) as { n: number }).n);

  await getQuote(a.page);
  // The desk cannot be reached while tab A pays, after its wallet signed: a signed hire with nothing recorded.
  const cut = (route: { abort: (code: string) => Promise<void> }) => route.abort("failed");
  await a.page.route("http://desk.test/v1/quotes/*/pay", cut);
  await reviewAndSign(a.page);
  await a.page.getByRole("button", { name: "Try again" }).waitFor({ timeout: 60_000 });
  await a.page.unroute("http://desk.test/v1/quotes/*/pay", cut);
  assert.equal(quotes(), 1);

  await b.page.reload();
  await heading(b.page, "Commission a run");
  const waiting = b.page.getByRole("status").filter({ hasText: "Signed and not finished" });
  await waiting.getByRole("link", { name: /^Commissioned run of docs\.example\.com$/ }).waitFor();
  await openStep(b.page, "review");
  await b.page.getByRole("button", { name: "Get a quote" }).click();
  await b.page.getByRole("alert").filter({ hasText: "You signed this build already" }).waitFor();
  assert.equal(quotes(), 1, "no second quote for a build signed in the other tab");

  await a.page.getByRole("button", { name: "Try again" }).click();
  await taskId(a.page);
  await b.page.getByRole("button", { name: "Get a quote" }).click();
  const hired = b.page.getByRole("alert").filter({ hasText: "You hired this build already" });
  await hired.waitFor();
  assert.equal(quotes(), 1);
  await hired.getByRole("button", { name: "Hire it again" }).click();
  await b.page.locator("#step-review-body .sign-steps").waitFor({ timeout: 20_000 });
  assert.equal(quotes(), 2, "a second hire only when the client asks for one");
  assert.deepEqual([...a.problems, ...b.problems], []);
  await a.context.close();
});

it("Your work lists what the wallet holds on the desk once it signs, from a browser that never saw the hire, for that visit only", async () => {
  const client = await world.wallet({ usdgUnits: 20_000_000n });
  const first = await world.open({ wallet: client });
  await fillRun(first.page);
  await getQuote(first.page);
  await reviewAndSign(first.page);
  const id = await taskId(first.page);
  await reaches(world, id, "working");
  await first.context.close();

  const { page, problems, context } = await world.open({ wallet: client });
  await page.goto(`${DESK}/work`);
  await heading(page, "Your work");
  await page.getByText("No hires in this browser yet.").waitFor();
  await page.getByRole("button", { name: "Connect a wallet" }).click();
  await pickWallet(page);
  await page.getByRole("button", { name: "Sign and list your hires" }).click();
  const listed = page.getByRole("list", { name: "Hires on this desk" });
  await listed.getByRole("link", { name: "Commissioned run of docs.example.com" }).waitFor();
  assert.match((await listed.textContent()) ?? "", new RegExp(`Commissioned run · task ${id.slice(0, 6)}.*Working`));
  assert.equal(client.calls.filter((c) => c === "personal_sign").length, 1, "one signature for the list");
  await page.getByText("Nothing else is kept in this browser.").waitFor();
  await page.getByText("This list is for this visit: it is not kept in this browser.").waitFor();

  await page.reload();
  await heading(page, "Your work");
  await page.getByText("No hires in this browser yet.").waitFor();
  assert.equal(await page.getByRole("link", { name: "Commissioned run of docs.example.com" }).count(), 0, "the next person at this browser sees none of the wallet's hires without signing");
  assert.equal(await page.evaluate(() => JSON.stringify({ ...localStorage }).includes("Commissioned run of docs.example.com")), false);

  const stranger = await world.wallet();
  const other = await world.open({ wallet: stranger, tab: context });
  await other.page.goto(`${DESK}/work`);
  // This browser remembers the wallet chosen in the first tab, so the second may connect by itself, without the picker.
  const none = other.page.getByText(/holds no hires on this desk\.$/);
  await other.page.getByRole("button", { name: /^(Connect a wallet|Sign and list your hires)$/ }).click();
  await other.page.getByRole("button", { name: "Test Wallet" }).click({ timeout: 3_000 }).catch(() => undefined);
  if (!(await none.isVisible())) await other.page.getByRole("button", { name: "Sign and list your hires" }).click();
  await none.waitFor();
  assert.deepEqual([...problems, ...other.problems], []);
  await context.close();
});

it("the seat console reads its lists on one signature, says until when, keeps the session in the tab only, and asks again once the client ends it", async () => {
  const client = await world.wallet({ usdgUnits: 50_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  const { seatId } = await openSeat(world, page);
  const signatures = () => client.calls.filter((c) => c === "personal_sign").length;
  const opened = signatures();
  for (const tab of ["Mail contacts", "Schedules", "Usage and billing", "Notes", "Messages"]) await seatTab(page, tab);
  assert.equal(signatures(), opened, "no signature for any list after the first");
  await page.getByText(/^This tab reads the seat's lists without asking your wallet until \d{1,2} \w{3} \d{4}, \d{2}:\d{2} UTC, when reading ends by itself\./).waitFor();
  const kept = () => page.evaluate(() => [Object.keys(sessionStorage).filter((k) => k.startsWith("sa:seat-session:")), Object.keys(localStorage).filter((k) => k.includes("session"))]);
  assert.deepEqual(await kept(), [[`sa:seat-session:${seatId}:${client.account.address}`], []], "kept in the tab only");

  await page.getByRole("button", { name: "End reading on this seat" }).click();
  await page.getByText("Reading on this seat is ended in this tab. The next read asks your wallet again.").waitFor();
  assert.deepEqual(await kept(), [[], []]);
  await seatTab(page, "Mail contacts");
  await until(async () => signatures() === opened + 1, "the next read to ask the wallet again");
  assert.deepEqual(problems, []);
  await context.close();
});

it("a desk that takes no work says so on entry and asks for no quote, and the build sheet still fills in", async () => {
  const { page, problems, context } = await world.open();
  await page.route(`${DESK}/v1/config`, async (route) => {
    const config = (await (await world.fetcher()(new Request(`${DESK}/v1/config`))).json()) as Record<string, unknown>;
    await route.fulfill({ json: { ...config, takesWork: false } });
  });
  await page.goto(`${DESK}/hire#product=run`);
  await heading(page, "Commission a run");
  await page.getByText("Hiring opens when the first agents go live").waitFor();
  await page.getByLabel("Docs address").fill("https://docs.example.com/quickstart");
  await openStep(page, "review");
  assert.equal(await page.getByRole("button", { name: "Connect a wallet and get a quote" }).isDisabled(), true);
  assert.deepEqual(problems, []);
  await context.close();
});

it("a paused desk says so before the form is filled and at Terms and Review, offers nothing to sign, and keeps the build", async () => {
  const { page, problems, context } = await world.open();
  await page.route(`${DESK}/v1/config`, async (route) => {
    const config = (await (await world.fetcher()(new Request(`${DESK}/v1/config`))).json()) as Record<string, unknown>;
    await route.fulfill({ json: { ...config, paused: true } });
  });
  const said = "This desk is not taking new work at the moment";
  await fillJob(page, { title: "Paused market scan" });
  assert.ok(await page.getByRole("status").filter({ hasText: said }).first().isVisible(), "said at the top of the build sheet");
  await openStep(page, "terms");
  await page.locator("#step-terms-body").getByText(said).waitFor();
  await openStep(page, "review");
  await page.locator("#step-review-body").getByText(said).waitFor();
  const ask = page.getByRole("button", { name: /Get a quote|Connect a wallet and get a quote/ });
  assert.equal(await ask.isDisabled(), true, "nothing to ask for or sign");
  await page.reload();
  await heading(page, "Hire an agent for a job");
  await openStep(page, "brief");
  assert.equal(await page.getByLabel("Title", { exact: true }).inputValue(), "Paused market scan", "the build is kept");
  assert.deepEqual(problems, []);
  await context.close();
});

/** An invite-only desk as the page sees it: the desk's own settings and list, with invite only switched on. */
async function inviteOnly(page: import("playwright-core").Page) {
  await page.route(`${DESK}/v1/config`, async (route) => {
    const config = (await (await world.fetcher()(new Request(`${DESK}/v1/config`))).json()) as Record<string, unknown>;
    await route.fulfill({ json: { ...config, takesWork: true, inviteOnly: true, requestAccessUrl: "https://shippedagents.com/access" } });
  });
  await page.route(`${DESK}/v1/invites/check?*`, (route) => route.fulfill({ json: { inviteOnly: true, invited: world.invites.invited(new URL(route.request().url()).searchParams.get("wallet")!) } }));
}

it("an invite-only desk says so before the form and at Terms and Review, gives an uninvited wallet nothing to sign, keeps the build, and shows an invited wallet none of it", async () => {
  const wallet = await world.wallet();
  const { page, problems, context } = await world.open({ wallet });
  await inviteOnly(page);
  const said = "Shipped Agents is in private beta";
  await fillRun(page, { docs: "https://docs.example.com/invite-only" });
  await page.getByRole("status").filter({ hasText: "Hiring is open to invited wallets. Request access" }).first().waitFor();
  assert.equal(await page.getByRole("link", { name: "Request access" }).first().getAttribute("href"), "https://shippedagents.com/access");
  await openStep(page, "terms");
  await page.locator("#step-terms-body").getByText(said).waitFor();
  await openStep(page, "review");
  await page.locator("#step-review-body").getByText(said).waitFor();
  await page.getByRole("button", { name: "Connect wallet", exact: true }).click();
  await pickWallet(page);
  await page.locator("#step-review-body").getByText("This wallet is not on the invite list yet.").waitFor();
  assert.equal(await page.getByRole("button", { name: /Get a quote/ }).isDisabled(), true, "nothing to sign for a wallet not on the list");
  await page.reload();
  await heading(page, "Commission a run");
  await openStep(page, "brief");
  assert.equal(await page.getByLabel("Docs address").inputValue(), "https://docs.example.com/invite-only", "the build is kept");

  world.invites.add(wallet.account.address, "browser test");
  await page.reload();
  await heading(page, "Commission a run");
  await openStep(page, "review");
  await page.getByRole("button", { name: /Get a quote/ }).waitFor();
  await page.waitForTimeout(300);
  assert.equal(await page.getByText(said).count(), 0, "an invited wallet sees nothing of it");
  assert.equal(await page.getByRole("button", { name: /Get a quote/ }).isDisabled(), false);
  world.invites.remove(wallet.account.address);
  assert.deepEqual(problems, []);
  await context.close();
});

it("in a private beta an invited wallet's brief gets the fixed rules' answer and one line to sign for a full review; one signature serves the checks after it", async () => {
  const wallet = await world.wallet();
  world.invites.add(wallet.account.address, "browser test");
  const { page, problems, context } = await world.open({ wallet });
  await inviteOnly(page);
  // The test desk is not invite only, so its brief check answers as an invite-only one would, from the signature it gets.
  const sent: boolean[] = [];
  await page.route(`${DESK}/v1/briefs/check`, async (route) => {
    const h = route.request().headers();
    const signed = Boolean(h["x-wallet-signature"]) && (await verifyMessage({ address: h["x-wallet"] as Address, message: briefsMessage(DESK, Number(h["x-wallet-at"])), signature: h["x-wallet-signature"] as Hex }));
    sent.push(signed);
    await route.fulfill({ json: signed ? { decision: "accepted", code: "taken", reason: "The run has one goal a reviewer can check.", change: null, deliverable: "Notes on each place a new customer gets stuck.", by: "model", complete: true, unreviewed: null } : { decision: "accepted", code: "rules_passed", reason: "The brief passes the desk's fixed rules.", change: null, deliverable: null, by: "rules", complete: false, unreviewed: { code: "unsigned", reason: "A full review needs this invited wallet's signature.", retryAfter: null } } });
  });
  await fillRun(page, { docs: "https://docs.example.com/beta-review" });
  await page.getByRole("button", { name: "Connect wallet", exact: true }).click();
  await pickWallet(page);
  await openStep(page, "brief");
  await page.getByRole("button", { name: "Check the brief" }).click();
  const line = "Sign once with your wallet, and for the next hour the desk also tells you whether it takes each brief and what the agent would deliver.";
  await page.locator(".brief-answer").getByText(line).waitFor();
  assert.doesNotMatch((await page.locator(".brief-answer").textContent()) ?? "", /signature|X-Wallet|model/i, "no internals");
  assert.equal(await page.getByRole("button", { name: "Check the brief again" }).count(), 0, "one control, to sign");
  assert.equal(wallet.calls.filter((c) => c === "personal_sign").length, 0, "nothing signed before the client asks");

  await page.getByRole("button", { name: "Sign for a full review" }).click();
  await page.getByText("The desk takes this brief.").waitFor({ timeout: 20_000 });
  await page.getByText("What the agent would deliver: Notes on each place a new customer gets stuck.").waitFor();
  await page.getByLabel("What a new customer should do").fill("Sign up from the docs, make a first paid call, and list every place a new customer would get stuck.");
  await page.getByRole("button", { name: "Check the brief" }).click();
  await until(async () => sent.length === 4, "the second brief to be checked");
  await page.getByText("The desk takes this brief.").waitFor();
  assert.equal(wallet.calls.filter((c) => c === "personal_sign").length, 1, "one signature");
  assert.deepEqual(sent, [false, false, true, true]);
  world.invites.remove(wallet.account.address);
  assert.deepEqual(problems, []);
  await context.close();
});

it("an invite link: the code rides in the fragment, leaves the address bar, reaches the desk only in the redemption's body, and the build sheet follows; a code that cannot be used says so", async () => {
  const wallet = await world.wallet();
  const { code } = world.invites.code({ uses: 1, expiresAt: Math.floor(Date.now() / 1000) + 3_600, note: "browser test" });
  const { page, problems, context } = await world.open({ wallet });
  await inviteOnly(page);
  const sent: { url: string; referer: string; body: string }[] = [];
  page.on("request", (request) => sent.push({ url: request.url(), referer: request.headers().referer ?? "", body: request.postData() ?? "" }));
  await page.goto(`${DESK}/hire#product=run&invite=${code}`);
  await heading(page, "Commission a run");
  assert.ok(!page.url().includes("invite"), `the code is taken out of the address: ${page.url()}`);
  assert.match(new URL(page.url()).hash, /^#product=run(&|$)/, "the rest of the fragment stays");
  await page.getByRole("heading", { name: "Accept your invite" }).waitFor();
  await page.getByRole("button", { name: "Connect a wallet", exact: true }).click();
  await pickWallet(page);
  await page.getByRole("button", { name: "Sign to accept the invite" }).click();
  await page.getByText("You're in").waitFor({ timeout: 20_000 });
  assert.equal(world.invites.invited(wallet.account.address), true);
  assert.equal(await page.getByText("Shipped Agents is in private beta").count(), 0, "invited, the notice is gone");
  await page.getByRole("button", { name: "Go to the build sheet" }).click();
  assert.equal(await page.getByText("You're in").count(), 0);
  assert.equal(wallet.calls.filter((c) => c === "personal_sign").length, 1, "one signature");
  const bare = code.replaceAll("-", "");
  assert.deepEqual(sent.filter((r) => r.url.includes(code) || r.url.includes(bare) || r.referer.includes(code)), [], "no request's address or Referer carries the code");
  assert.deepEqual(sent.filter((r) => r.body.includes(code)).map((r) => new URL(r.url).pathname), ["/v1/invites/redeem"], "the redemption's body alone does");

  // A code that cannot be used, for a wallet not on the list: the desk's own sentence.
  const other = await world.wallet();
  const second = await world.open({ wallet: other });
  await inviteOnly(second.page);
  await second.page.goto(`${DESK}/hire#invite=${newCode()}`);
  await second.page.getByRole("button", { name: "Connect a wallet", exact: true }).click();
  await pickWallet(second.page);
  await second.page.getByRole("button", { name: "Sign to accept the invite" }).click();
  await second.page.getByText("This invite cannot be used").waitFor({ timeout: 20_000 });
  await second.page.getByText(INVITE_REFUSED).waitFor();
  assert.equal(world.invites.invited(other.account.address), false);
  world.invites.remove(wallet.account.address);
  assert.deepEqual([...problems, ...second.problems], []);
  await second.context.close();
  await context.close();
});

it("an invite link of the old form, with the code in the query, is not honoured: the page says the link is out of date", async () => {
  const wallet = await world.wallet();
  const { code } = world.invites.code({ uses: 1, expiresAt: Math.floor(Date.now() / 1000) + 3_600, note: "old link" });
  const { page, problems, context } = await world.open({ wallet });
  await inviteOnly(page);
  await page.goto(`${DESK}/hire?invite=${code}`);
  await page.getByText("This invite link is out of date").waitFor();
  await page.getByText("Ask the person who sent it for a new link. Nothing was recorded.").waitFor();
  assert.ok(!page.url().includes("invite"), page.url());
  assert.equal(await page.getByRole("button", { name: "Sign to accept the invite" }).count(), 0);
  assert.equal(world.invites.invited(wallet.account.address), false);
  assert.deepEqual(problems, []);
  await context.close();
});

it("a test's reload waits until the page has nothing on the way, so leaving cuts no load short", async () => {
  const { page, problems, context } = await world.open();
  await page.goto(`${DESK}/`);
  await heading(page, "Hire an agent");
  const held = Promise.withResolvers<void>();
  let answered = false;
  await page.route(`${DESK}/__test/held`, async (route) => {
    await held.promise;
    answered = true;
    await route.fulfill({ body: "done" });
  });
  const asked = page.waitForRequest(`${DESK}/__test/held`);
  page.evaluate(() => fetch("/__test/held").then((r) => r.text())).catch(() => {});
  await asked;
  setTimeout(() => held.resolve(), 700);
  await page.reload();
  assert.equal(answered, true, "the reload waited for the request on the way");
  await heading(page, "Hire an agent");
  assert.deepEqual(problems, []);
  await context.close();
});

it("the top strip says a development desk's reports are not attested, and a scripted desk's work is canned", async () => {
  const { page, problems, context, settled } = await world.open();
  await page.goto(`${DESK}/`);
  await heading(page, "Hire an agent");
  assert.equal(await page.locator(".topline .dev").textContent(), "Development desk: reports are not attested");
  await page.route(`${DESK}/v1/config`, async (route) => {
    const config = (await (await world.fetcher()(new Request(`${DESK}/v1/config`))).json()) as Record<string, unknown>;
    await route.fulfill({ json: { ...config, work: "scripted" } });
  });
  // Firefox reports a module whose load the reload cuts short as failing its integrity check, with the hash of no
  // bytes, so the page settles before the reload leaves it.
  await settled();
  await page.reload();
  await heading(page, "Hire an agent");
  assert.equal(await page.locator(".topline .dev").textContent(), "Scripted development desk: the work is canned and reports are not attested");
  assert.deepEqual(problems, []);
  await context.close();
});

it("a desk that answers its settings with an error shows its own message, and one that cannot be reached says so", async () => {
  const { page, context } = await world.open();
  const detail = "This desk is waiting for a backup and serves nothing else yet.";
  await page.route(`${DESK}/v1/config`, (route) => route.fulfill({ status: 503, json: { error: "restoring", detail } }));
  await page.goto(`${DESK}/`);
  await heading(page, "The desk could not open this page");
  await page.getByText(detail).waitFor({ timeout: 20_000 });
  await page.unroute(`${DESK}/v1/config`);
  await page.route(`${DESK}/v1/config`, (route) => route.abort("connectionrefused"));
  await page.reload();
  await heading(page, "The desk did not answer");
  await context.close();
});

it("a payee wallet signs for a listed product, which then counts payments to it, and releases itself", async () => {
  const payee = await world.wallet();
  await listProduct(world, "payee-prices", payee.account.address);
  assert.deepEqual(world.catalog.get("payee-prices")!.provenPayees, []);
  const { page, problems, context } = await world.open({ wallet: payee });
  await page.goto(`${DESK}/list`);
  await heading(page, "List your product");
  await page.getByLabel("Product id").fill("payee-prices");
  await page.getByRole("button", { name: "Find it" }).click();
  await page.getByText("Not signed for this product. Payments to it are not counted toward it until this wallet signs.").waitFor({ timeout: 20_000 });
  await page.getByRole("button", { name: "Connect wallet" }).first().click();
  await pickWallet(page);
  await page.getByRole("button", { name: "Sign as this product's payee" }).click();
  await page.getByText("Payments to this wallet count toward Example Prices").waitFor({ timeout: 20_000 });
  await page.getByText("Signed for this product. Payments to it count toward it.").waitFor();
  assert.deepEqual(world.catalog.get("payee-prices")!.provenPayees, [payee.account.address]);
  assert.ok(payee.calls.includes("eth_signTypedData_v4"));

  await page.getByRole("button", { name: "Release this wallet" }).click();
  await page.getByText("This wallet is released from Example Prices").waitFor({ timeout: 20_000 });
  await page.getByText("Not signed for this product. Payments to it are not counted toward it until this wallet signs.").waitFor();
  assert.deepEqual(world.catalog.get("payee-prices")!.provenPayees, []);
  assert.deepEqual(problems, []);
  await context.close();
});

it("a signature declined in the wallet stops the hire with nothing signed", async () => {
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, context } = await world.open({ wallet: client });
  await fillRun(page);
  const quoteId = await getQuote(page);
  client.refuse.add("eth_signTypedData_v4");
  await reviewAndSign(page);
  await page.getByText("You declined in your wallet").waitFor();
  assert.equal(world.store.quotes.get(quoteId)!.status, "open", "the quote was not used");
  assert.equal((await world.balance(client.account.address)).toString(), "10000000");
  await page.getByRole("button", { name: "Review what you sign" }).waitFor();
  await context.close();
});

it("a wallet on the wrong chain is offered the switch, and adds the chain when it does not know it", async () => {
  const client = await world.wallet({ usdgUnits: 10_000_000n, chainId: 1 });
  const { page, context } = await world.open({ wallet: client });
  await fillRun(page);
  await getQuote(page);
  await page.locator("#main").getByText("Your wallet is on Chain 1").waitFor();
  assert.equal(await page.getByRole("button", { name: "Review what you sign" }).isDisabled(), true);
  await page.getByRole("button", { name: "Switch to Local test chain" }).first().click();
  await page.getByRole("button", { name: "Review what you sign" }).and(page.locator(":enabled")).waitFor();
  assert.ok(client.calls.includes("wallet_addEthereumChain"));
  assert.equal(client.chainId, 31337);
  await context.close();
});

it("a tampered report is shown as failing, prominently", async () => {
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, context } = await world.open({ wallet: client });
  await fillRun(page);
  await getQuote(page);
  await reviewAndSign(page);
  const id = await taskId(page);
  await reaches(world, id, "working");
  const { report, envelope } = await world.deliver(id);
  const parsed = JSON.parse(report) as { deliverable: { body: string } };
  parsed.deliverable.body = "# Result\n\nA different result than the one attested.";
  world.store.tasks.update(id, { report: canonical(parsed), envelope });
  await page.goto(`${DESK}/tasks/${id}/report`);
  await page.getByRole("button", { name: "Sign and read the report" }).click();
  await page.getByRole("heading", { level: 2, name: /checks? failed/ }).waitFor({ timeout: 20_000 });
  assert.match(await page.getByRole("alert").first().textContent() ?? "", /This report failed/);
  assert.equal(await page.locator('.verdict[data-ok="false"]').count(), 1);
  assert.ok((await page.locator('.checks [data-status="failed"]').count()) >= 2);
  await context.close();
});

it("a reload mid-flow resumes from the quote and then from the task", async () => {
  const client = await world.wallet({ usdgUnits: 50_000_000n });
  const reviewer = privateKeyToAccount(generatePrivateKey()).address;
  const { page, context } = await world.open({ wallet: client });
  await fillJob(page, { reviewer, title: "Reload check" });
  const quoteId = await getQuote(page);
  await page.reload();
  await heading(page, "Hire an agent for a job");
  await page.getByRole("button", { name: "Review what you sign" }).waitFor();
  world.failJobs.add("check");
  await reviewAndSign(page);
  await page.getByRole("alert").filter({ hasText: /stopped|went wrong|check/i }).first().waitFor({ timeout: 20_000 });
  await page.reload();
  const id = await taskId(page);
  assert.equal(world.store.tasks.get(id)!.state, "awaiting_funds");
  assert.equal(world.store.quotes.get(quoteId)!.status, "accepted");
  await page.getByRole("button", { name: /Fund the job with 10 USDG/ }).click();
  await page.getByText("The agent is working.").first().waitFor({ timeout: 20_000 });
  assert.equal(client.calls.filter((c) => c === "eth_signTypedData_v4").length, 1, "the engagement was signed once");

  world.store.tasks.update(id, { state: "delivered" });
  world.store.tasks.update(id, { state: "refunded", outcome: "rejected" });
  world.owed.set(client.account.address, 11_000_000n);
  await page.reload();
  await page.getByText("Shipped's job registry holds 11 USDG for this wallet.").waitFor({ timeout: 20_000 });
  await page.getByRole("button", { name: "Withdraw 11 USDG" }).click();
  await page.getByText("You withdrew 11 USDG").waitFor({ timeout: 20_000 });
  assert.equal(world.jobs.filter((j) => j.op === "collect" && j.args[0] === client.account.address).length, 1, "this wallet withdrew once");
  await page.reload();
  await page.getByText("Shipped's registry holds no USDG for this wallet.").waitFor({ timeout: 20_000 });
  await context.close();
});

it("a submission closed before review says why it closed", async () => {
  const { submission } = await listProduct(world, "closed-prices");
  const { page, context } = await world.open();
  const closed = (reason: string) => world.store.db.prepare("update catalog_submissions set state = 'cancelled', reason = ? where id = ?").run(reason, submission);
  closed("Withdrawn by its owner.");
  await page.goto(`${DESK}/list/${submission}`);
  await heading(page, "closed-prices");
  assert.match(await page.locator(".lede").textContent() ?? "", /Its owner withdrew the product before this submission was reviewed\./);
  assert.equal(await page.getByText("Replaced", { exact: true }).count(), 0);
  assert.equal(await page.getByText("The reviewer's reason").count(), 0, "a closure has no reviewer");
  closed("Another wallet listed this id first.");
  await page.reload();
  await page.getByText("Another wallet listed a product with this id first").waitFor();
  closed("Replaced by a newer submission.");
  await page.reload();
  await page.getByText("A later submission of the same product replaced this one before it was reviewed.").waitFor();
  await context.close();
});

it("seat mail contacts on a desk without mail say so before anything is signed, with no address form to send", async () => {
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  const { seatId } = await openSeat(world, page);
  const signed = client.calls.filter((c) => c === "personal_sign").length;
  await seatTab(page, "Mail contacts");
  await page.getByText("No contacts yet.").waitFor({ timeout: 20_000 });
  await page.getByText("This seat has no inbox yet. It writes only to the addresses allowed here, and only mail from them wakes it.", { exact: true }).waitFor();
  assert.equal(await page.getByText("This desk has no mail").count(), 1, "the desk's mail is off, and the page says so up front");
  await page.getByText("Seat inboxes are not switched on here, so contacts cannot be added. Messages and schedules work as usual.").waitFor();
  assert.equal(await page.getByRole("button", { name: /^Sign and allow/ }).count(), 0, "no action the desk always refuses");
  assert.equal(await page.getByLabel("Allow addresses").count(), 0);
  assert.equal(client.calls.filter((c) => c === "personal_sign").length, signed, "nothing more was signed");
  assert.deepEqual(world.mail.contacts({ agentId: seatId, client: client.account.address }), []);
  assert.deepEqual(problems, []);
  await context.close();
});

it("a seat note that no longer opens is listed as unreadable and left out of the export, the other notes stay readable, and one signature removes it", async () => {
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  const { seatId } = await openSeat(world, page);
  world.notes(seatId).write("prices", "Example Prices charges 0.05 USDG a request.");
  world.notes(seatId).write("weekly-sellers", "Three new sellers this week, each with a **source**.");
  writeFileSync(join(notebookRoot(world.dataDir, `seat-${seatId}`), "prices.sealed"), "cut short");
  await seatTab(page, "Notes");
  const exportAll = page.getByRole("button", { name: "Export all notes" });
  await exportAll.or(page.getByRole("alert")).first().waitFor({ timeout: 20_000 });
  assert.deepEqual(await page.getByRole("alert").allTextContents(), []);
  await page.getByText("This note's stored copy can no longer be opened, so it is left out of the export. Remove it; the agent can write it again.").waitFor();
  await page.getByText(/^weekly-sellers · /).click();
  await page.locator(".disclosure-body strong").getByText("source").waitFor({ timeout: 20_000 });
  const [download] = await Promise.all([page.waitForEvent("download"), exportAll.click()]);
  const exported = readFileSync((await download.path())!, "utf8");
  assert.match(exported, /\n## weekly-sellers\n\nThree new sellers this week, each with a \*\*source\*\*\.\n/);
  assert.match(exported, /1 note, and 1 left out because its stored copy can no longer be opened: prices\./);
  const signed = client.calls.filter((c) => c === "personal_sign").length;
  await page.getByRole("button", { name: "Remove it" }).click();
  await page.getByText("The note prices is removed. The agent can write it again.").waitFor({ timeout: 20_000 });
  assert.equal(client.calls.filter((c) => c === "personal_sign").length, signed + 1);
  assert.deepEqual(world.notes(seatId).list(), ["weekly-sellers"]);
  await page.getByText(/^weekly-sellers · /).waitFor();
  await page.getByRole("button", { name: "Remove it" }).waitFor({ state: "detached", timeout: 20_000 });
  assert.deepEqual(problems, []);
  await context.close();
});

it("a field taken on a page the app has just opened keeps its focus: the page's heading takes it only when nothing on the page has", async () => {
  const { page, problems, context } = await world.open();
  await page.goto(`${DESK}/work`);
  await heading(page, /./);
  // Follow a link inside the app and take the new page's first field in the same moment, before the next frame.
  const kept = (await page.evaluate(`new Promise((done) => {
    const link = [...document.querySelectorAll("header a")].find((a) => a.textContent.trim() === "Commission a run");
    link.click();
    const take = () => {
      const field = document.querySelector("main h1")?.textContent === "Commission a run" && document.querySelector("main input, main textarea");
      if (!field) return setTimeout(take, 0);
      field.focus();
      requestAnimationFrame(() => requestAnimationFrame(() => done(document.activeElement === field)));
    };
    take();
  })`)) as boolean;
  assert.equal(kept, true, "the field keeps the focus it was given");
  // Followed by itself, a link still hands the focus to the new page's heading.
  await page.getByRole("link", { name: "Your work" }).first().click();
  await page.waitForURL(/\/work$/);
  await until(async () => (await page.evaluate("document.activeElement?.tagName")) === "H1", "the heading to take focus");
  assert.deepEqual(problems, []);
  await context.close();
});

it("a seat whose own skill did not reach the desk is sent back to the Skills step to add it again, by the refusal's code whatever its words", async () => {
  await world.addAgent("seat");
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  await fillSeat(page);
  await openStep(page, "skills");
  const folder = skillFolder(client.account.address, "price-notes");
  await page.locator("#c-skill-folder").setInputFiles(folder.dir);
  await page.getByText("price-notes passes the check").waitFor();
  await getQuote(page);
  // The desk's refusal, in words the page does not read.
  await page.route("http://desk.test/v1/quotes/*/pay", (route) => route.fulfill({ status: 409, json: { error: "skills_not_staged", detail: "Refused for a reason the page keys on by its code." } }));
  await reviewAndSign(page);
  const hint = page.locator("#step-skills-body").getByRole("alert").filter({ hasText: "Your skill's files did not reach the desk" });
  await hint.getByText("Add it again here, then ask for the quote again.").waitFor({ timeout: 20_000 });
  assert.equal(await page.locator("#step-skills").getAttribute("aria-expanded"), "true", "the Skills step is open");
  // Added again, the hint goes.
  await page.locator("#c-skill-folder").setInputFiles(skillFolder(client.account.address, "price-notes").dir);
  await hint.waitFor({ state: "detached", timeout: 20_000 });
  assert.deepEqual(problems.filter((p) => !p.includes("409")), []);
  await context.close();
});
