import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { canonical, hashJson } from "@shippedcalls/sdk";
import { seatMessage } from "../src/signing.ts";
import { DESK, fillJob, fillRun, fillSeat, getQuote, heading, listProduct, pickWallet, reaches, reviewAndSign, skillFolder, taskId } from "./web-flows.ts";
import { launch, webWorld, type JobCall, type WebWorld } from "./web-world.ts";

/**
 * Real flows in Chromium against the desk on anvil: the page signs with an injected EIP-1193 wallet backed by a
 * local account, pays over x402 into the desk's till, and checks reports in the page. Skipped when Playwright's
 * Chromium is not in the local cache.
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

/** With WEB_FAIL_SHOTS set to a folder, a failing flow leaves a screenshot of every open page there. */
const it = (name: string, run: () => Promise<void>) =>
  test(name, { skip: browser ? false : "Playwright's Chromium is not in the local cache", timeout: 120_000 }, async () => {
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

it("a job from the form to funded, then accepted by the reviewer wallet", async () => {
  const client = await world.wallet({ usdgUnits: 50_000_000n });
  const reviewer = await world.wallet();
  const { page, problems, context } = await world.open({ wallet: client });
  await fillJob(page, { reviewer: reviewer.account.address });
  const quoteId = await getQuote(page);
  assert.match(await page.getByText(`Agent ${world.store.quotes.get(quoteId)!.agent_id}, its record`).getAttribute("href") ?? "", /^\/agents\/\d+$/);

  await page.getByRole("button", { name: "Review what you sign" }).click();
  await heading(page, "Review what you sign");
  await page.getByText("The engagement your wallet signs, as typed data").click();
  assert.match(await page.locator("pre.raw").first().textContent() ?? "", /"primaryType": "Engagement"/);
  await page.getByRole("button", { name: "Sign in your wallet" }).click();
  const id = await taskId(page);
  await page.getByText("The agent is working.").first().waitFor({ timeout: 20_000 });
  assert.equal(world.store.tasks.get(id)!.state, "working");
  assert.deepEqual(jobs.filter((j) => j.op === "fund").map((j) => (j.args[1] as { amount: string }).amount), ["10000000"]);
  assert.ok(client.calls.includes("eth_signTypedData_v4"));

  const { envelope } = await world.deliver(id);
  await world.postEvidence(id, envelope, "envelope");
  const reviewing = await world.open({ wallet: reviewer });
  await reviewing.page.goto(`${DESK}/tasks/${id}`);
  await heading(reviewing.page, "Market scan of x402 sellers");
  await reviewing.page.getByRole("button", { name: "Connect wallet" }).click();
  await pickWallet(reviewing.page);
  await reviewing.page.getByRole("heading", { name: "Your ruling" }).waitFor({ timeout: 20_000 }).catch(() => undefined);
  await reviewing.page.getByRole("link", { name: "Read the report" }).click();
  await heading(reviewing.page, "This report is private");
  await reviewing.page.getByRole("button", { name: "Sign and read the report" }).click();
  await reviewing.page.getByRole("heading", { level: 2, name: /checks passed/ }).waitFor({ timeout: 20_000 });
  await reviewing.page.getByRole("link", { name: "Back to the task to rule on it" }).click();
  await reviewing.page.getByLabel("Reason").fill("Five sellers, each with a source.");
  await reviewing.page.getByRole("button", { name: "Accept and pay the agent" }).click();
  await reviewing.page.getByText("You accepted the work").waitFor({ timeout: 20_000 });
  assert.deepEqual(jobs.filter((j) => j.op === "accept").map((j) => j.args[1]), ["Five sellers, each with a source."]);
  assert.deepEqual(problems, []);
  await context.close();
  await reviewing.context.close();
});

it("a run paid over x402 to a report verified in the page", async () => {
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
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
  const shop = privateKeyToAccount(generatePrivateKey()).address;
  const own = privateKeyToAccount(generatePrivateKey()).address;
  const earned = await world.pay(shop, 1_000_000n);
  const commissioned = { ...(await world.pay(own, 500_000n)), mark: "commissioned" };
  await world.deliver(id, { payments: [earned, commissioned], body: "# Result\n\nSigned up and paid. See <https://docs.example.com> and **step 3**.\n\n<script>alert(1)</script>\n\n![chart](https://evil.example/x.png)" });
  await page.getByRole("link", { name: "Read the report" }).click({ timeout: 30_000 });
  await page.getByRole("heading", { level: 2, name: /checks passed/ }).waitFor({ timeout: 20_000 });
  const panel = await page.locator(".verdict").textContent();
  assert.match(panel ?? "", /Each payment is on chain/);
  assert.match(panel ?? "", /Not attested: development desk/);
  assert.equal(await page.locator(".prose script").count(), 0, "markup in a report is shown as text");
  assert.match(await page.locator(".prose").textContent() ?? "", /<script>alert\(1\)<\/script>/);
  assert.equal(await page.locator(".prose img").count(), 0, "a remote image is never loaded by itself");
  assert.equal(await page.getByRole("link", { name: "Open the image from evil.example" }).getAttribute("rel"), "noopener noreferrer nofollow ugc");
  assert.deepEqual(await page.locator(".mark-chip").allTextContents(), ["Earned", "Commissioned"]);
  const legend = await page.locator(".legend").first().textContent();
  assert.match(legend ?? "", /Earned: bought on a paid job for another client\./);
  assert.match(legend ?? "", /Commissioned: paid for by the product's own team\./);
  assert.doesNotMatch(await page.content(), /Related/);
  assert.deepEqual(problems, []);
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
  await page.getByText("The agent reads it with its memory of your earlier messages, its notes and its skills, so write it to stand on its own.").waitFor();
  await page.getByLabel("Send the seat a message").fill("Draft replies to the three newest partner threads.");
  await page.getByRole("button", { name: "Sign and send" }).click();
  await page.locator(".thread .msg").first().waitFor({ timeout: 20_000 });
  assert.match(await page.locator(".thread").textContent() ?? "", /Draft replies to the three newest partner threads\./);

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
  await page.getByRole("button", { name: "Sign and open the console" }).click();
  await page.getByText("The seat is being released. Its notes, memory, mail and mail contacts, skills, secrets, schedules, and the text and results of its messages are wiped before the agent works for anyone else.").waitFor({ timeout: 20_000 });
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
  const signature = await client.account.signMessage({ message: seatMessage(seatId, at, hashJson({ action: "schedule.add", ...plan })) });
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
    await page.getByRole("button", { name: "Sign and open the console" }).click();
    await page.getByRole("heading", { name: "Renewal" }).waitFor({ timeout: 20_000 });
  };

  await show({});
  assert.match((await lede.textContent()) ?? "", /^This month ends .*\. Nothing renews by itself: the seat continues only if you pay a renewal quote\.$/);
  await renew.waitFor();
  assert.equal(await cancel.count(), 0, "nothing paid, nothing to take back");
  await page.getByText("Nothing renews by itself. To keep the seat, pay a renewal quote. Renewal opens 7 days before the month ends, and stays open while the seat is in grace. The quote bills next month's fee and the usage since your last bill, which the statement below itemises.").waitFor();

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
  await heading(page, "Your quote");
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
  world.store.tasks.update(id, { state: "refunded" });
  world.owed.set(client.account.address, 11_000_000n);
  await page.reload();
  await page.getByText("Shipped's job registry holds 11 USDG for this wallet.").waitFor({ timeout: 20_000 });
  await page.getByRole("button", { name: "Withdraw 11 USDG" }).click();
  await page.getByText("You withdrew 11 USDG").waitFor({ timeout: 20_000 });
  assert.deepEqual(world.jobs.filter((j) => j.op === "collect").map((j) => j.args[0]), [client.account.address]);
  await page.reload();
  await page.getByText("Shipped's registry holds no USDG for this wallet.").waitFor({ timeout: 20_000 });
  await context.close();
});

it("a submission closed before review is stamped by why it closed", async () => {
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
