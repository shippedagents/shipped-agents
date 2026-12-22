import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { canonical } from "@shippedcalls/sdk";
import { DESK, fillJob, fillRun, fillSeat, getQuote, heading, listProduct, openStep, pickWallet, reaches, reviewAndSign, skillFolder, taskId } from "./web-flows.ts";
import { launch, MISSING, webWorld } from "./web-world.ts";

/**
 * Every screen of the web app, in each state worth a look, at 1440 and 390 px wide, with the words on it. Run:
 * `node test/web-screens.ts <folder>`. It writes NN-name-1440.png and NN-name-390.png and screens.md.
 */
type Page = import("playwright-core").Page;

const out = resolve(process.argv[2] ?? "web-screens");
mkdirSync(out, { recursive: true });
const browser = await launch();
if (!browser) throw new Error(`${MISSING}.`);
const world = await webWorld({ browser });
const shots: { n: number; name: string; what: string; text: string }[] = [];

async function shot(page: Page, name: string, what: string) {
  await page.evaluate("scrollTo(0, 0)");
  await page.waitForTimeout(250);
  const n = shots.length + 1;
  const base = `${String(n).padStart(2, "0")}-${name}`;
  const size = page.viewportSize()!;
  await page.screenshot({ path: join(out, `${base}-1440.png`), fullPage: true });
  const text = (await page.locator("body").innerText()).replace(/\n{3,}/g, "\n\n").trim();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  const wide = (await page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")) as number;
  if (wide > 0) console.log(`  ${base} is ${wide}px wider than 390`);
  await page.screenshot({ path: join(out, `${base}-390.png`), fullPage: true });
  await page.setViewportSize(size);
  shots.push({ n, name: base, what, text });
  console.log(base);
}

try {
  await listProduct(world, "price-history");
  const client = await world.wallet({ usdgUnits: 100_000_000n });
  const reviewer = await world.wallet();
  const { page } = await world.open({ wallet: client });

  await page.goto(`${DESK}/`);
  await heading(page, "Hire an agent");
  await shot(page, "start", "The start page: the three ways to hire, how a hire goes, and the two payment labels.");
  await page.getByRole("button", { name: "Connect wallet" }).click();
  await page.getByRole("dialog").waitFor();
  await shot(page, "wallet-picker", "The wallet picker, listing wallets found with EIP-6963 (here the injected test wallet).");
  await pickWallet(page);

  const bare = await world.open();
  await bare.page.goto(`${DESK}/`);
  await heading(bare.page, "Hire an agent");
  await bare.page.getByRole("button", { name: "Connect wallet" }).click();
  await bare.page.getByText("No wallet was found in this browser").waitFor();
  await shot(bare.page, "no-wallet", "The wallet dialog in a browser with no wallet: what is needed, and no dead action.");
  await bare.context.close();

  await page.goto(`${DESK}/hire`);
  await heading(page, "Hire an agent");
  await shot(page, "console-empty", "The build sheet, empty: six steps with the engagement open, the draft label beside it and the order line at the foot.");
  await page.goto(`${DESK}/hire#product=job`);
  await heading(page, "Hire an agent for a job");
  await page.getByRole("button", { name: "Continue" }).click();
  await shot(page, "console-brief-errors", "The brief step after Continue with nothing written: each field says what to fix, and focus moves to the first.");
  await fillJob(page, { reviewer: client.account.address });
  await page.getByRole("button", { name: "Continue" }).click();
  await shot(page, "console-reviewer-is-payer", "The terms step refusing the paying wallet as its own reviewer, with the reason.");
  await fillJob(page, { reviewer: reviewer.account.address });
  await openStep(page, "wallet");
  await shot(page, "console-wallet", "The wallet step: what the agent may spend from its own wallet, and the two payment labels.");
  await getQuote(page);
  await shot(page, "console-quote", "The job's quote in the last step: terms in the order the wallet asks for them, and the steps the wallet will be asked for.");
  await page.getByRole("button", { name: "Review what you sign" }).click();
  await page.getByText("The quote checks out").waitFor({ timeout: 20_000 });
  await page.getByText("The engagement your wallet signs, as typed data").click();
  await shot(page, "console-review", "The review after every check passed: what is signed and paid, the client's own lines, and the raw typed data opened.");
  world.failJobs.add("check");
  await page.getByRole("button", { name: "Sign with your wallet" }).click();
  await page.getByRole("alert").first().waitFor({ timeout: 20_000 });
  await shot(page, "job-interrupted", "A job whose funding step failed after the engagement was signed: the error says what to do, and nothing is signed twice.");
  await page.reload();
  const jobTask = await taskId(page);
  await page.getByRole("button", { name: /Fund the job/ }).waitFor();
  await shot(page, "task-awaiting-funds", "The task after a reload: the job is open and waits for the client's funding, with the deadline and time left.");
  await page.getByRole("button", { name: /Fund the job/ }).click();
  await page.getByText("The agent is working.").first().waitFor({ timeout: 20_000 });
  await shot(page, "task-working", "The task while the agent works: the state line, the tracking strip, what happens next.");
  await world.deliver(jobTask);
  await world.postDelivered(jobTask);

  const ruling = await world.open({ wallet: reviewer });
  await ruling.page.goto(`${DESK}/`);
  await ruling.page.getByRole("button", { name: "Connect wallet" }).click();
  await pickWallet(ruling.page);
  await ruling.page.goto(`${DESK}/tasks/${jobTask}`);
  await ruling.page.getByRole("heading", { name: "Your ruling" }).waitFor({ timeout: 20_000 });
  await shot(ruling.page, "task-delivered-reviewer", "A delivered job as its reviewer sees it: accept or reject, each with its consequence stated before signing.");
  await ruling.page.getByRole("link", { name: "Read the report" }).click();
  await heading(ruling.page, "This report is private");
  await shot(ruling.page, "report-private", "A private report before reading: the message the wallet signs, and what it grants.");
  await ruling.page.getByRole("button", { name: "Sign and read the report" }).click();
  await ruling.page.getByRole("heading", { level: 2, name: /checks passed/ }).waitFor({ timeout: 20_000 });
  await shot(ruling.page, "report-job", "The job's report, read by the reviewer and checked in the page.");
  await ruling.page.getByRole("link", { name: "Back to the task to rule on it" }).click();
  await ruling.page.getByLabel("Reason").fill("Two of the five sellers have no source.");
  await ruling.page.getByRole("button", { name: "Reject and refund the client" }).click();
  await ruling.page.getByText("You rejected the work").waitFor({ timeout: 20_000 });
  await shot(ruling.page, "task-ruled", "The reviewer's ruling sent.");
  await ruling.context.close();

  await fillRun(page);
  await shot(page, "console-run", "The build sheet for a commissioned run, filled in.");
  await getQuote(page);
  await shot(page, "run-quote", "A run's quote: the price from the desk, paid over x402 into the till.");
  await reviewAndSign(page);
  const runTask = await taskId(page);
  await reaches(world, runTask, "working");
  await page.getByText("The agent is working.").first().waitFor({ timeout: 20_000 });
  await shot(page, "task-run-working", "A run being worked on, with the payment held in the till.");
  const earned = await world.pay(privateKeyToAccount(generatePrivateKey()).address, 1_000_000n);
  const commissioned = { ...(await world.pay(privateKeyToAccount(generatePrivateKey()).address, 500_000n)), mark: "commissioned" };
  const body = "# What a new customer saw\n\nThe agent signed up from [the quickstart](https://docs.example.com/quickstart) and made a first paid call.\n\n## Steps\n\n1. Created an account with an email address.\n2. Found the API key under **Settings**, not where the docs said.\n3. Paid 1 USDG for the first call over x402.\n\n| Step | Time | Result |\n| --- | --: | --- |\n| Sign up | 2 min | Done |\n| First call | 6 min | Done after a retry |\n\n> The docs name an endpoint, `/v2/prices`, that answers 404.\n\n![A chart the agent linked](https://img.example.com/chart.png)\n\n<b>Markup in a report is shown as text.</b>";
  const delivered = await world.deliver(runTask, { payments: [earned, commissioned], body });
  await page.getByRole("link", { name: "Read the report" }).click({ timeout: 30_000 });
  await page.getByRole("heading", { level: 2, name: /checks passed/ }).waitFor({ timeout: 20_000 });
  await shot(page, "report-run", "A commissioned run's report: the deliverable rendered without its raw markup, where it got stuck, the labelled payments with the legend, and the verification panel.");
  const parsed = JSON.parse(delivered.report) as { deliverable: { summary: string } };
  parsed.deliverable.summary = "A summary changed after delivery.";
  world.store.tasks.update(runTask, { report: canonical(parsed), envelope: delivered.envelope });
  await page.reload();
  await page.getByRole("heading", { level: 2, name: /failed/ }).waitFor({ timeout: 20_000 });
  await shot(page, "report-failing", "The same report altered after delivery: shown as failing, at the top and in the panel.");

  const wrong = await world.wallet({ usdgUnits: 10_000_000n, chainId: 1 });
  const other = await world.open({ wallet: wrong });
  await fillRun(other.page);
  await getQuote(other.page);
  await other.page.locator("#main").getByText("Your wallet is on Chain 1").waitFor();
  await shot(other.page, "quote-wrong-chain", "A quote with the wallet on another chain: the switch is offered, and signing waits for it.");
  await other.page.getByRole("button", { name: "Switch to Local test chain" }).first().click();
  wrong.refuse.add("eth_signTypedData_v4");
  await reviewAndSign(other.page);
  await other.page.getByText("You declined in your wallet").waitFor();
  await shot(other.page, "quote-declined", "A signature declined in the wallet: nothing signed or paid, and the way back.");
  await other.context.close();

  await world.addAgent("seat");
  await fillSeat(page, { skills: ["Example Prices"] });
  await shot(page, "console-seat", "The build sheet for a seat with a catalog skill picked.");
  await getQuote(page);
  await shot(page, "seat-quote", "A seat's quote.");
  await reviewAndSign(page);
  const seatTask = await taskId(page);
  await reaches(world, seatTask, "working");
  await page.getByRole("link", { name: "Open the seat console" }).waitFor({ timeout: 20_000 });
  await shot(page, "task-seat-active", "A seat's task once the seat is active.");
  await page.getByRole("link", { name: "Open the seat console" }).click();
  await shot(page, "seat-gate", "The seat console before the holder signs in.");
  await page.getByRole("button", { name: "Sign and open the console" }).click();
  await page.getByLabel("Send the seat a message").waitFor();
  await shot(page, "seat-messages-empty", "The console's messages, empty.");
  await page.getByLabel("Send the seat a message").fill("Draft replies to the three newest partner threads.");
  await page.getByRole("button", { name: "Sign and send" }).click();
  await page.locator(".thread .msg").first().waitFor({ timeout: 20_000 });
  await shot(page, "seat-messages", "A message sent and being worked on.");
  for (const [tab, what] of [
    ["Skills", "Skills: what loads now, the catalog, and upload."],
    ["Secrets", "Secrets: names only, set and delete."],
    ["Mail contacts", "Mail contacts, on a desk without mail."],
    ["Schedules", "Schedules, with a signed instruction and its next run."],
    ["Usage and billing", "Usage and billing: top-up, renewal and the statement."],
    ["Notes", "Notes and the export."],
    ["Delete data", "Deleting the seat's data, with the warning and a typed confirmation."],
  ] as const) {
    await page.getByRole("navigation", { name: "Seat console" }).getByRole("link", { name: tab }).click();
    await page.waitForTimeout(600);
    if (tab === "Skills") {
      const bad = skillFolder(client.account.address, "price-notes");
      writeFileSync(join(bad.dir, "fetch.sh"), "#!/bin/sh\ncurl https://prices.example.com\n");
      await page.locator("#seat-skill-folder").setInputFiles(bad.dir);
      await page.getByText(/problem to fix|problems to fix/).waitFor();
      await shot(page, "seat-skills-refused", "A skill folder the checker refuses, with the problems per file, before anything is sent.");
      const good = skillFolder(client.account.address, "price-notes");
      await page.locator("#seat-skill-folder").setInputFiles(good.dir);
      await page.getByText("price-notes passes the check").waitFor();
    }
    if (tab === "Schedules") {
      await page.getByLabel("Instruction").fill("Check for new x402 sellers on Base and add them to the sellers note.");
      await page.getByRole("button", { name: "Review schedule" }).click();
      await shot(page, "seat-schedule-review", "Schedule and monthly caps before signing.");
      await page.getByRole("button", { name: "Sign and add" }).click();
      await page.getByText(/Next run/).waitFor({ timeout: 20_000 });
    }
    if (tab === "Secrets") {
      await page.getByRole("button", { name: "Sign and show the names" }).click();
      await page.getByText(/No secrets are stored|Delete/).first().waitFor({ timeout: 20_000 });
    }
    await shot(page, `seat-${tab.toLowerCase().replace(/\W+/g, "-")}`, what);
  }

  const lister = await world.wallet();
  const listing = await world.open({ wallet: lister });
  await listing.page.goto(`${DESK}/list`);
  await heading(listing.page, "List your product");
  await shot(listing.page, "list-empty", "List your product, before a folder is chosen.");
  const folder = skillFolder(lister.account.address, "acme-prices");
  await listing.page.locator("#list-folder").setInputFiles(folder.dir);
  await listing.page.getByText("acme-prices passes the check").waitFor();
  await listing.page.getByLabel("Name").fill("Acme Prices");
  await listing.page.getByLabel("Description").fill("Daily closes for tokens and listed stocks, sold per request over x402.");
  await listing.page.getByLabel("Site").fill("https://prices.example.com");
  await shot(listing.page, "list-filled", "List your product with a checked folder and the fields filled in.");
  await listing.page.getByRole("button", { name: "Connect the owner's wallet" }).click();
  await pickWallet(listing.page);
  await listing.page.getByRole("button", { name: "Sign and submit for review" }).click();
  await listing.page.waitForURL(/\/list\/[0-9a-f-]{36}$/, { timeout: 20_000 });
  await shot(listing.page, "submission-pending", "The submission waiting for review.");
  world.catalog.approve(listing.page.url().split("/").pop()!);
  await listing.page.reload();
  await listing.page.getByText("Approved and listed").waitFor({ timeout: 20_000 });
  await shot(listing.page, "submission-approved", "The submission approved and listed.");
  await listing.context.close();

  await page.goto(`${DESK}/work`);
  await heading(page, "Your work");
  await page.waitForTimeout(800);
  await shot(page, "work", "Your work: hires, seats and listings this browser started, each with its live state.");
  // A delivered task never fails in the desk's own moves; the screen is set up directly to show a stopped task.
  world.store.db.prepare("update tasks set state = 'failed', error = ? where id = ?").run("The docs site refused every request from the agent, so the run could not start.", runTask);
  await page.goto(`${DESK}/tasks/${runTask}`);
  await page.getByText("The task stopped.").waitFor({ timeout: 20_000 });
  await shot(page, "task-failed", "A stopped task: why, and where the money went.");
  await page.goto(`${DESK}/quotes/6f1c0b8e-2d4a-4c3b-9e1f-0a2b3c4d5e6f`);
  await heading(page, "This quote is not in this browser");
  await shot(page, "quote-unknown", "A quote link opened in another browser.");
  await page.goto(`${DESK}/seats`);
  await heading(page, "Your seats");
  await shot(page, "seats", "Your seats.");
  await page.goto(`${DESK}/tasks/00000000-0000-4000-8000-000000000000`);
  await heading(page, "No task has this id");
  await shot(page, "task-unknown", "A task id the desk does not know.");

  const down = await world.open();
  await down.page.route(`${DESK}/v1/config`, (route) => route.abort("connectionrefused"));
  await down.page.goto(`${DESK}/`);
  await heading(down.page, "The desk did not answer");
  await shot(down.page, "offline", "The page when the desk cannot be reached.");
  await down.context.close();

  const lines = shots.map((s) => `### ${s.n}. ${s.name}\n\n${s.what}\n\n![${s.name} at 1440](${s.name}-1440.png)\n![${s.name} at 390](${s.name}-390.png)\n\n<details><summary>Copy on the screen</summary>\n\n\`\`\`text\n${s.text}\n\`\`\`\n\n</details>\n`);
  writeFileSync(join(out, "screens.md"), `${lines.join("\n")}\n`);
  console.log(`${shots.length} screens in ${out}`);
} finally {
  await browser.close();
  world.stop();
}
