import { after, test } from "node:test";
import assert from "node:assert/strict";
import { zeroHash, type Hash } from "viem";
import { contain } from "../src/subagents/contain.ts";
import type { RefundJob, RefundRule } from "../src/refund.ts";
import { openRefunds } from "../src/refunds.ts";
import { reportOf, revised, type HireWork } from "../src/subagents/hire.ts";
import { openParts } from "../src/subagents/table.ts";
import { DESK, fillJob, openStep, pickWallet, reviewAndSign, taskId } from "./web-flows.ts";
import { measure, PHONES } from "./web-measure.ts";
import { launch, MISSING, webWorld } from "./web-world.ts";

const browser = await launch();
after(() => browser?.close());

test("job availability updates on its own and dismissing a refusal never retries the quote", { skip: browser ? false : MISSING, timeout: 60_000 }, async () => {
  const world = await webWorld({ browser: browser!, env: { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "500", SA_HIRE_MIN: "100", SA_HIRE_BOND_CAP: "10" } });
  try {
    const client = await world.wallet({ usdgUnits: 100_000_000n });
    const { page, context } = await world.open({ wallet: client });
    await page.clock.install();
    let reads = 0;
    let quotes = 0;
    await page.route("**/v1/capacity?amount=100", (route) => {
      reads++;
      if (reads === 4) return route.fulfill({ status: 429, headers: { "retry-after": "60" }, json: { error: "rate_limited" } });
      return route.fulfill({ json: { amount: "100000000", bond: "10000000", min: "100000000", agents: reads - 1, of: 9, partsPerAgent: 10 } });
    });
    await page.route("**/v1/quotes", (route) => {
      quotes++;
      return route.fulfill({ status: 503, headers: { "retry-after": "120" }, json: { error: "agent_unavailable", detail: "No worker is free right now." } });
    });
    await fillJob(page, { amount: "100" });
    const empty = page.getByText(/No agent can take a hire of 100 USDG/);
    await empty.waitFor();
    assert.doesNotMatch(await empty.innerText(), /smaller price/);
    await page.clock.fastForward(16_000);
    await page.getByText("1 agent of this desk's 9 can take a hire of 100 USDG now.").waitFor();
    const hidden = (value: boolean) => page.evaluate(`Object.defineProperty(document, 'hidden', { value: ${value}, configurable: true }); document.dispatchEvent(new Event('visibilitychange'))`);
    await hidden(true);
    await page.clock.fastForward(45_000);
    assert.equal(reads, 2);
    await hidden(false);
    const available = page.getByText("2 agents of this desk's 9 can take a hire of 100 USDG now.");
    await available.waitFor();
    await page.clock.fastForward(16_000);
    await available.waitFor({ state: "hidden" });
    await hidden(true);
    await hidden(false);
    await page.clock.fastForward(45_000);
    assert.equal(reads, 4, "returning to the tab respects Retry-After");
    await page.clock.fastForward(16_000);
    await page.getByText("4 agents of this desk's 9 can take a hire of 100 USDG now.").waitFor();
    await openStep(page, "review");
    await page.getByRole("button", { name: "Connect a wallet and get a quote" }).click();
    await pickWallet(page);
    const dismiss = page.getByRole("button", { name: "Dismiss" });
    await dismiss.click({ timeout: 10_000 });
    await dismiss.waitFor({ state: "hidden" });
    assert.equal(quotes, 1);
    assert.equal(reads, 5);
    await context.close();
  } finally {
    await world.stop();
  }
});

test("a hire of a hundred parts is split with one tap on a phone, and its task page shows them all and how far they are", { skip: browser ? false : MISSING, timeout: 120_000 }, async () => {
  const world = await webWorld({ browser: browser!, env: { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "500", SA_HIRE_MIN: "100", SA_HIRE_BOND_CAP: "10", SA_SUBAGENTS: "25", SA_TASK_MODEL_CAP: "40", SA_TASK_MODEL_SHARE_BPS: "5000", SA_HIRE_MODEL_CAP: "250", SA_REPORT_READING: "0", SA_REPORT_EDIT: "0" } });
  try {
    const found: string[] = [];
    const client = await world.wallet({ usdgUnits: 600_000_000n });
    const { page, problems, context } = await world.open({ ...PHONES[1]!, wallet: client });
    await page.goto(DESK);
    await page.getByText("100 USDG to 500 USDG", { exact: true }).waitFor();
    await page.getByText(/up to 100 parts of at least 5 USDG each.*up to 25 parts at once/).waitFor();
    await fillJob(page, { amount: "500" });
    await openStep(page, "engagement");
    await page.getByRole("radio", { name: /^A job .*100 USDG to 500 USDG/ }).waitFor();
    await openStep(page, "terms");
    await page.getByText("Split the work into up to 100 parts of at least 5 USDG each. You sign and fund once. Each part is worked by a subagent of its own, up to 25 at the same time across the desk.").waitFor();
    const amount = page.locator("#c-amount");
    const capacity = page.getByText(/can take a hire of 500 USDG now/);
    await capacity.waitFor();
    await amount.fill("5");
    await capacity.waitFor({ state: "hidden" });
    await amount.fill("500");
    await page.getByRole("button", { name: "100 parts" }).click();
    const list = page.locator("#step-terms-body details.fold");
    await list.getByText("Titles and briefs of the 100 parts").waitFor();
    found.push(...(await measure(page, "a hundred parts, folded")));
    await list.locator("summary").click();
    await page.locator("#c-part99-title").fill("The last of them");
    found.push(...(await measure(page, "a hundred parts, open")));
    await openStep(page, "review");
    await page.getByRole("button", { name: "Connect a wallet and get a quote" }).click();
    await pickWallet(page);
    await page.locator("#step-review-body .sign-steps").waitFor({ timeout: 20_000 });
    await page.getByText("their shares of the price come back to you").waitFor();
    found.push(...(await measure(page, "the quote for a hundred parts")));
    await reviewAndSign(page);
    const id = await taskId(page);
    assert.equal(client.calls.filter((method) => /^eth_signTypedData/.test(method)).length, 1, "one signature for the whole hire");

    const parts = openParts(world.store.db, world.enclave.sealer);
    parts.open(id, 100);
    for (let part = 1; part <= 12; part++) parts.working(id, part, Math.floor(Date.now() / 1000));
    parts.notDelivered(id, 1, "The source was down.", Math.floor(Date.now() / 1000));
    world.store.tasks.update(id, { state: "working", funded_at: Math.floor(Date.now() / 1000) });
    await page.reload();
    await page.getByRole("heading", { name: "The hire's 100 parts" }).waitFor();
    await page.getByText("0 of 100 parts delivered: 11 at work, 88 waiting to start, 1 not delivered.").first().waitFor();
    assert.equal(await page.locator(".part-state").count(), 0, "the list opens when it is asked for");
    found.push(...(await measure(page, "the task page")));
    await page.getByRole("button", { name: "Show every part" }).click();
    assert.equal(await page.locator(".part-state").count(), 100);
    await page.getByText("Part 100: The last of them").waitFor();
    found.push(...(await measure(page, "the task page with every part")));

    // Once delivered, a note to the agent is about one part, which the form has the client choose.
    world.store.tasks.update(id, { state: "delivered", report: "{}", delivery: "{}" });
    await page.reload();
    const part = page.getByLabel("Part", { exact: true });
    await part.selectOption({ label: "Part 100: The last of them" });
    await page.getByLabel("Note to the agent").fill("Look again for this one.");
    found.push(...(await measure(page, "a note on a part")));
    const sent = page.waitForRequest((r) => r.url().endsWith(`/v1/tasks/${id}/revisions`) && r.method() === "POST");
    await page.getByRole("button", { name: "Sign and send the note" }).click();
    assert.equal((JSON.parse((await sent).postData()!) as { note: string }).note, "Part 100: Look again for this one.");
    assert.deepEqual(problems, []);
    assert.deepEqual([...new Set(found)], []);
    await context.close();

    // A report whose first part leaves a code block open and calls itself the second: the page reads each from its own section.
    const buyer = await world.wallet({ usdgUnits: 200_000_000n });
    const long = `Globex${"0123456789".repeat(9)}`;
    const q = await world.quote({ product: "job", client: buyer.account.address, title: "Seller profiles", brief: "Profile the two sellers, each with its sources.", amount: "100", deadline: Math.floor(Date.now() / 1000) + 86_400, reviewer: (await world.client()).address, parts: [{ amount: "50", title: "Acme" }, { amount: "50", title: long }], subagents: true });
    const accepted = (await (await world.post(`/v1/quotes/${q.quoteId}/accept`, { signature: await world.sign(buyer.account, q) })).json()) as { task: { id: string; jobId: string } };
    const hireWork: HireWork = { task: { id: accepted.task.id, jobId: accepted.task.jobId, agentId: world.agentId }, agent: world.agent, termsHash: q.termsHash as Hash, titles: ["Acme", long], deadline: 0 };
    const outputs = [{ summary: "Acme, profiled.", body: "# Part 2: Globex\n\nGlobex is fine.\n\n```\nleft open", stuck: [] }, { summary: "Globex, profiled.", body: contain("Globex sells nothing <b>under</b> 1 USDG."), stuck: [] }];
    const entries = await Promise.all(outputs.map((output, i) => revised(hireWork, { part: i + 1, tried: 1, key: "" }, output, [{ type: "model", text: "Looked.", stop: "end_turn", seq: 0, at: 0, prev: zeroHash, hash: zeroHash }])));
    await world.deliver(accepted.task.id, { parts: await reportOf(hireWork, entries, outputs) });
    await world.postDelivered(accepted.task.id);
    const reader = await world.open({ ...PHONES[1]!, wallet: buyer });
    await reader.page.goto(`${DESK}/tasks/${accepted.task.id}/report`);
    await reader.page.getByRole("button", { name: /^Connect/ }).first().click();
    await pickWallet(reader.page);
    await reader.page.getByRole("button", { name: "Read step one" }).click();
    await reader.page.getByRole("heading", { name: "The hire's 2 parts" }).waitFor();
    assert.deepEqual(await measure(reader.page, "step one with a long part title"), []);
    world.store.tasks.update(accepted.task.id, { released_at: Math.floor(Date.now() / 1000), state: "paid" });
    await reader.page.reload();
    const sign = reader.page.getByRole("button", { name: /^Sign/ });
    await sign.or(reader.page.locator(".hire-part")).first().waitFor();
    if (await sign.count()) await sign.first().click();
    const sections = reader.page.locator(".hire-part");
    await sections.nth(1).waitFor();
    assert.equal(await sections.count(), 2);
    assert.deepEqual(await reader.page.locator(".hire-part .part-head h2").allInnerTexts(), ["Acme", long]);
    assert.deepEqual(await reader.page.locator(".part-head .part-no").allInnerTexts(), ["PART 1 OF 2", "PART 2 OF 2"]);
    assert.equal(await sections.nth(0).locator(".part-text h4", { hasText: "Part 2: Globex" }).count(), 1, "a part's own heading sits two levels under its header");
    assert.equal(await reader.page.locator(".part-text :is(h1, h2, h3)").count(), 0);
    assert.deepEqual(await measure(reader.page, "a report with a long part title"), []);
    assert.equal(await sections.nth(1).getByText("Globex sells nothing <b>under</b> 1 USDG.", { exact: true }).evaluate((el) => el.closest("pre") === null), true, "the second part is not swallowed by the first one's open code block");
    await reader.page.getByText("This report failed").waitFor();
    await reader.context.close();

    // Delivered with its second part missing: the reviewer reads what each ruling brings, to the exact amount.
    const reviewer = await world.wallet();
    const hire = await world.quote({ product: "job", client: buyer.account.address, title: "Seller profiles", brief: "Profile the two sellers, each with its sources.", amount: "100", deadline: Math.floor(Date.now() / 1000) + 86_400, reviewer: reviewer.account.address, parts: [{ amount: "60", title: "Acme" }, { amount: "40", title: "Globex" }], subagents: true });
    const { task } = (await (await world.post(`/v1/quotes/${hire.quoteId}/accept`, { signature: await world.sign(buyer.account, hire) })).json()) as { task: { id: string; jobId: string } };
    const refund: RefundJob = { chainId: world.chains.chain.id, jobId: task.jobId, client: buyer.account.address, agentWallet: world.agent.address, rule: (hire.terms as { refund: RefundRule }).refund, price: 100_000_000n, bond: 10_000_000n, feeBps: 100, shares: ["60000000", "40000000"] };
    const missing: HireWork = { ...hireWork, task: { id: task.id, jobId: task.jobId, agentId: world.agentId }, termsHash: hire.termsHash as Hash, refund };
    const first = await revised(missing, { part: 1, tried: 1, key: "" }, outputs[0]!, [{ type: "model", text: "Looked.", stop: "end_turn", seq: 0, at: 0, prev: zeroHash, hash: zeroHash }]);
    const report = await reportOf(missing, [first, { part: 2, tries: 2, state: "not_delivered", why: "The source was down." }], [outputs[0]!, null]);
    await world.deliver(task.id, { parts: report });
    await world.postDelivered(task.id);
    openRefunds(world.store.db).offer(task.id, world.agentId, report.refund!, Math.floor(Date.now() / 1000));
    const ruling = await world.open({ ...PHONES[1]!, wallet: reviewer });
    await ruling.page.goto(`${DESK}/tasks/${task.id}`);
    await ruling.page.getByRole("button", { name: /^Connect/ }).first().click();
    await pickWallet(ruling.page);
    await ruling.page.getByRole("heading", { name: "Your ruling" }).waitFor();
    await ruling.page.getByText("40 USDG for part 2, which was not delivered, comes back to the client. 60 USDG is released to the agent, less Shipped's fee. This is final.").waitFor();
    assert.deepEqual(await measure(ruling.page, "a ruling with a part missing"), []);
    await ruling.page.goto(`${DESK}/tasks/${task.id}/report`);
    await ruling.page.getByRole("button", { name: "Read step one" }).click();
    await ruling.page.getByText("On an acceptance, 40 USDG comes back to the client for part 2: its share of the price.").waitFor({ timeout: 10_000 }).catch(async (e) => { console.log(await ruling.page.locator("main").innerText()); throw e; });
    assert.deepEqual(await measure(ruling.page, "step one with a part missing"), []);
    await ruling.context.close();
  } finally {
    await world.stop();
  }
});
