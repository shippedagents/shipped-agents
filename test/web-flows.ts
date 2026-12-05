import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createClient } from "../src/client.ts";
import { until } from "./desk-world.ts";
import type { WebWorld } from "./web-world.ts";

/** Steps a person takes in the web app, shared by the browser tests and the screenshot run. */
type Page = import("playwright-core").Page;

export const DESK = "http://desk.test";

export const heading = (page: Page, name: string | RegExp) => page.getByRole("heading", { level: 1, name }).waitFor({ timeout: 20_000 });

/** Picks the injected wallet in the wallet dialog, which opens when a step first needs an address. */
export async function pickWallet(page: Page) {
  await page.getByRole("button", { name: "Test Wallet" }).click();
}

/** Opens a step of the console's build sheet, unless it is open already. */
export async function openStep(page: Page, key: "engagement" | "brief" | "skills" | "terms" | "wallet" | "review") {
  const head = page.locator(`#step-${key}`);
  if ((await head.getAttribute("aria-expanded")) !== "true") await head.click();
}

/** A second wallet of the client's, as a job names its reviewer unless a test says otherwise. */
export const SECOND_WALLET = privateKeyToAccount(generatePrivateKey()).address;

export async function fillJob(page: Page, { title = "Market scan of x402 sellers", brief = "Find the five largest x402 sellers on Base and list each with its price, what it sells and a source.", amount = "10", reviewer = SECOND_WALLET }: { title?: string; brief?: string; amount?: string; reviewer?: Address | "council" } = {}) {
  await page.goto(`${DESK}/hire#product=job`);
  await heading(page, "Hire an agent for a job");
  await openStep(page, "brief");
  await page.getByLabel("Title", { exact: true }).fill(title);
  await page.getByLabel("Brief", { exact: true }).fill(brief);
  await openStep(page, "terms");
  await page.getByLabel("Price", { exact: true }).fill(amount);
  await page.getByRole("button", { name: "In 3 days" }).click();
  if (reviewer === "council") return page.getByText("Shipped's council", { exact: true }).click();
  await page.getByText("A second wallet of yours", { exact: true }).click();
  await page.getByLabel("Reviewer wallet").fill(reviewer);
}

export async function fillRun(page: Page, { docs = "https://docs.example.com/quickstart", brief = "Sign up from the docs, make a first paid call, and note every place a new customer would get stuck." } = {}) {
  await page.goto(`${DESK}/hire#product=run`);
  await heading(page, "Commission a run");
  await openStep(page, "brief");
  await page.getByLabel("Docs address").fill(docs);
  await page.getByLabel("What a new customer should do").fill(brief);
}

export async function fillSeat(page: Page, { brief = "Each week, find new x402 sellers on Base and keep notes on what each one charges.", skills = [] as string[] } = {}) {
  await page.goto(`${DESK}/hire#product=seat`);
  await heading(page, "Take a monthly seat");
  await openStep(page, "brief");
  await page.getByLabel("Brief", { exact: true }).fill(brief);
  if (!skills.length) return;
  await openStep(page, "skills");
  for (const name of skills) await page.getByRole("checkbox", { name }).check();
}

/** The quote the console keeps for its build, from the build this browser keeps. */
const keptQuote = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("sa:build:console")).map((k) => (JSON.parse(localStorage.getItem(k)!) as { quoteId: string | null }).quoteId).find(Boolean) ?? null);

/** Asks for the quote from the console's last step, connecting the wallet if the page asks for one. Returns the quote id. */
export async function getQuote(page: Page) {
  await openStep(page, "review");
  const before = await keptQuote(page);
  const button = page.getByRole("button", { name: /^(Get a quote|Connect a wallet and get a quote|Ask for a new quote)$/ });
  const connecting = (await button.textContent())?.includes("Connect");
  await button.click();
  if (connecting) await pickWallet(page);
  await until(async () => {
    const now = await keptQuote(page);
    return Boolean(now && now !== before);
  }, "the console to keep a new quote", 20_000);
  await page.locator("#step-review-body .sign-steps").waitFor({ timeout: 20_000 });
  return (await keptQuote(page))!;
}

/** From the quote, through the review, to the wallet signing. */
export async function reviewAndSign(page: Page) {
  await page.getByRole("button", { name: "Review what you sign" }).click();
  await page.getByText("The quote checks out").waitFor({ timeout: 20_000 });
  await page.getByRole("button", { name: /^Sign with your wallet$|^Sign and pay/ }).click();
}

export async function taskId(page: Page) {
  await page.waitForURL(/\/tasks\/[0-9a-f-]{36}$/, { timeout: 30_000 });
  return page.url().split("/").pop()!;
}

/** Waits until the desk's own record of a task reaches `state`. */
export const reaches = (world: WebWorld, id: string, state: string, ms = 20_000) => until(() => world.store.tasks.get(id)?.state === state, `task ${id} to be ${state}`, ms);

/** Takes a seat on a seat agent added for it, pays for it and opens its console. Returns the seat's task and agent id. */
export async function openSeat(world: WebWorld, page: Page, form?: Parameters<typeof fillSeat>[1]) {
  await world.addAgent("seat");
  await fillSeat(page, form);
  await getQuote(page);
  await reviewAndSign(page);
  const id = await taskId(page);
  await reaches(world, id, "working");
  await page.getByRole("link", { name: "Open the seat console" }).click({ timeout: 30_000 });
  await page.getByRole("button", { name: "Sign and open the console" }).click();
  await page.getByLabel("Send the seat a message").waitFor({ timeout: 20_000 });
  return { id, seatId: world.store.tasks.get(id)!.agent_id };
}

/** Opens the seat console again in a tab that read it before: its read session opens it without the button. */
export async function reopenConsole(page: Page) {
  await page.getByRole("button", { name: "Sign and open the console" }).click({ timeout: 3_000 }).catch(() => undefined);
}

export async function seatTab(page: Page, name: string) {
  const tab = page.getByRole("navigation", { name: "Seat console" }).getByRole("link", { name, exact: true });
  await tab.click();
  await tab.and(page.locator('[aria-current="page"]')).waitFor();
}

const scratch = mkdtempSync(join(tmpdir(), "sa-web-skill-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

/** A copy of the example skill, published by `owner` and paid at `payee`, a fresh wallet unless given. */
export function skillFolder(owner: Address, name = "price-history", payee = privateKeyToAccount(generatePrivateKey()).address) {
  const dir = join(mkdtempSync(join(scratch, "skill-")), name);
  cpSync("examples/price-history", dir, { recursive: true });
  const manifest = readFileSync(join(dir, "shipped.json"), "utf8").replace(/"name": "price-history"/, `"name": "${name}"`).replace(/"payees": \["0x[0-9a-fA-F]{40}"\]/, `"payees": ["${payee}"]`).replace(/"publisher": "0x[0-9a-fA-F]{40}"/, `"publisher": "${owner}"`);
  writeFileSync(join(dir, "shipped.json"), manifest);
  writeFileSync(join(dir, "SKILL.md"), readFileSync(join(dir, "SKILL.md"), "utf8").replace(/^name: price-history$/m, `name: ${name}`));
  return { dir, payee };
}

/**
 * Lists a product in the catalog the way its owner would, and approves it as the operator. With `owner` and `version`,
 * the same owner lists an update, which becomes the product's next catalog version.
 */
export async function listProduct(world: WebWorld, name = "price-history", paidAt?: Address, { owner = privateKeyToAccount(generatePrivateKey()), version }: { owner?: ReturnType<typeof privateKeyToAccount>; version?: string } = {}) {
  const { dir, payee } = skillFolder(owner.address, name, paidAt);
  if (version) {
    writeFileSync(join(dir, "shipped.json"), readFileSync(join(dir, "shipped.json"), "utf8").replace(/"version": "[^"]+"/, `"version": "${version}"`));
    writeFileSync(join(dir, "SKILL.md"), `${readFileSync(join(dir, "SKILL.md"), "utf8")}\nThis is version ${version}.\n`);
  }
  const { readDir, toBundle } = await import("../src/skills/check.ts");
  const client = createClient({ desk: DESK, chainId: 31337, rpc: world.w.url, wallet: owner, fetch: world.fetcher() });
  const submission = (await client.catalog.submit({ id: name, name: "Example Prices", description: "Daily price history for tokens and listed stocks, paid per request.", site: "https://prices.example.com", owner: owner.address, payees: [payee] }, toBundle(readDir(dir)))) as { id: string };
  world.catalog.approve(submission.id);
  return { owner, submission: submission.id };
}

/** Lists a copy of the CRM example, a skill that asks for secrets, under `name`. */
export async function listKeyed(world: WebWorld, name: string) {
  const owner = privateKeyToAccount(generatePrivateKey());
  const dir = join(mkdtempSync(join(scratch, "skill-")), name);
  cpSync("examples/crm-lookup", dir, { recursive: true });
  writeFileSync(join(dir, "shipped.json"), readFileSync(join(dir, "shipped.json"), "utf8").replace(/"name": "crm-lookup"/, `"name": "${name}"`).replace(/"publisher": "0x[0-9a-fA-F]{40}"/, `"publisher": "${owner.address}"`));
  writeFileSync(join(dir, "SKILL.md"), readFileSync(join(dir, "SKILL.md"), "utf8").replace(/^name: crm-lookup$/m, `name: ${name}`));
  const { readDir, toBundle } = await import("../src/skills/check.ts");
  const client = createClient({ desk: DESK, chainId: 31337, rpc: world.w.url, wallet: owner, fetch: world.fetcher() });
  const submission = (await client.catalog.submit({ id: name, name: "Example CRM", description: "Looks up contacts in the client's CRM through its API and its MCP server.", site: "https://api.crm.example.com", owner: owner.address, payees: [] }, toBundle(readDir(dir)))) as { id: string };
  world.catalog.approve(submission.id);
  return { owner };
}
