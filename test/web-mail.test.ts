import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { MailProvider } from "../src/email.ts";
import { openSeat, seatTab } from "./web-flows.ts";
import { launch, webWorld, type WebWorld } from "./web-world.ts";

/**
 * The seat console on a desk with mail switched on. Mail is on or off for a whole desk, and the browser flows in
 * web-browser.test.ts run on one without it, so this desk runs in a process of its own.
 */
const browser = await launch();
let world: WebWorld;
const provider: MailProvider = { name: "resend", verify: () => "unused", events: async () => [], send: async () => ({ providerId: "sent-1" }), attachment: async () => null };

before(async () => {
  if (browser) world = await webWorld({ browser, mail: provider });
});
after(async () => {
  await browser?.close();
  world?.stop();
});

test("seat mail contacts on a desk with mail show the seat's inbox, and one signature allows the addresses typed", { skip: browser ? false : "Playwright's Chromium is not in the local cache (npx playwright-core install chromium)", timeout: 120_000 }, async () => {
  const client = await world.wallet({ usdgUnits: 10_000_000n });
  const { page, problems, context } = await world.open({ wallet: client });
  const { seatId } = await openSeat(world, page);
  await seatTab(page, "Mail contacts");
  await page.getByText("No contacts yet.").waitFor({ timeout: 20_000 });
  await page.getByText(/^The seat's inbox is \S+@mail\.agents\.test\. It writes only to the addresses allowed here/).waitFor();
  assert.equal(await page.getByText("This desk has no mail").count(), 0);
  await page.getByLabel("Allow addresses").fill("partner@example.com\nops@example.org");
  const signed = client.calls.filter((c) => c === "personal_sign").length;
  await page.getByRole("button", { name: "Sign and allow 2 addresses" }).click();
  await page.getByText("partner@example.com", { exact: true }).waitFor({ timeout: 20_000 });
  await page.getByText("ops@example.org", { exact: true }).waitFor();
  assert.equal(client.calls.filter((c) => c === "personal_sign").length, signed + 1, "one signature for both");
  assert.deepEqual(world.mail.contacts({ agentId: seatId, client: client.account.address }).map((c) => c.address).sort(), ["ops@example.org", "partner@example.com"]);
  assert.deepEqual(problems, []);
  await context.close();
});
