import { test } from "node:test";
import assert from "node:assert/strict";
import { openParts } from "../src/subagents/table.ts";
import { fillJob, openStep, pickWallet, reviewAndSign, taskId } from "./web-flows.ts";
import { measure, PHONES } from "./web-measure.ts";
import { launch, MISSING, webWorld } from "./web-world.ts";

const browser = await launch();

test("a hire of a hundred parts is split with one tap on a phone, and its task page shows them all and how far they are", { skip: browser ? false : MISSING, timeout: 120_000 }, async () => {
  const world = await webWorld({ browser: browser!, env: { SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000", SA_HIRE_MIN: "100", SA_HIRE_BOND_CAP: "10", SA_SUBAGENTS: "10" } });
  try {
    const found: string[] = [];
    const client = await world.wallet({ usdgUnits: 600_000_000n });
    const { page, problems, context } = await world.open({ ...PHONES[1]!, wallet: client });
    await fillJob(page, { amount: "500" });
    await page.getByText("Split the work into up to 100 parts of at least 5 USDG each. You sign and fund once. Each part is worked by a subagent of its own, up to 10 at the same time across the desk.").waitFor();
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
  } finally {
    await browser!.close();
    await world.stop();
  }
});
