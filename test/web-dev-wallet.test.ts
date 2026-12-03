import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createPublicClient, encodeFunctionData, erc20Abi, http, numberToHex, parseEther, verifyMessage, verifyTypedData, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { USDG } from "../src/chain.ts";
import { DESK, fillJob, openStep, reviewAndSign, taskId } from "./web-flows.ts";
import { launch, MISSING, webWorld, type JobCall, type WebWorld } from "./web-world.ts";

/**
 * The development wallet a scripted desk serves on its own pages (ops/dev-wallet.ts), in the browser: the page finds it
 * as it finds any wallet, hires with it to the end, and it signs for the desk's chain alone.
 */
const browser = await launch();
const key = generatePrivateKey();
const account = privateKeyToAccount(key);
const NAME = "Development wallet (fork only)";
let world: WebWorld;
const jobs: JobCall[] = [];

before(async () => {
  if (!browser) return;
  world = await webWorld({ browser, jobs, devWallet: key });
  await world.mint(account.address, 50_000_000n);
  await fetch(world.w.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "anvil_setBalance", params: [account.address, numberToHex(parseEther("1"))] }) });
});
after(async () => {
  await browser?.close();
  world?.stop();
});

const it = (name: string, run: () => Promise<void>) => test(name, { skip: browser ? false : MISSING, timeout: 120_000 }, run);

it("the development wallet takes a job from the form to funded, and the page names it wherever it names the wallet", async () => {
  const { page, problems, context } = await world.open();
  await fillJob(page);
  await openStep(page, "review");
  await page.getByRole("button", { name: "Connect a wallet and get a quote" }).click();
  await page.getByRole("button", { name: NAME }).click();
  await page.locator("#step-review-body .sign-steps").waitFor({ timeout: 20_000 });
  await reviewAndSign(page);
  const id = await taskId(page);
  await page.getByText("The agent is working.").first().waitFor({ timeout: 20_000 });
  assert.equal(world.store.tasks.get(id)!.client, account.address);
  assert.deepEqual(jobs.filter((j) => j.op === "fund").map((j) => (j.args[1] as { amount: string }).amount), ["10000000"]);
  await page.getByRole("button", { name: /Manage the connected wallet/ }).click();
  await page.getByText(`through ${NAME}`).waitFor();
  assert.deepEqual(problems, []);
  await context.close();
});

it("the development wallet signs for the desk's chain and this desk only, and sends nowhere but the fork", async () => {
  const { page, context } = await world.open();
  await page.goto(`${DESK}/`);
  const shop = privateKeyToAccount(generatePrivateKey()).address;
  const transfer = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [shop, 1n] });
  const chainId = world.chains.chain.id;
  const typed = (chain: number) => ({ domain: { name: "Note", version: "1", chainId: chain }, types: { EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }], Note: [{ name: "n", type: "uint256" }] }, primaryType: "Note", message: { n: "7" } });
  const asked = await page.evaluate(
    async ({ usdg, transfer, here, away, desk }) => {
      type Provider = { request: (args: { method: string; params?: unknown[] }) => Promise<unknown> };
      const page = globalThis as unknown as EventTarget;
      const provider = await new Promise<Provider>((resolve) => {
        page.addEventListener("eip6963:announceProvider", (e) => resolve((e as CustomEvent<{ provider: Provider }>).detail.provider), { once: true });
        page.dispatchEvent(new Event("eip6963:requestProvider"));
      });
      const hex = (text: string) => `0x${[...new TextEncoder().encode(text)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
      const ask = async (method: string, params: unknown[] = []) => {
        try {
          return { result: (await provider.request({ method, params })) as string };
        } catch (error) {
          return { code: (error as { code: number }).code, message: (error as Error).message };
        }
      };
      const [from] = (await provider.request({ method: "eth_requestAccounts" })) as string[];
      return {
        from,
        chain: await ask("eth_chainId"),
        switchAway: await ask("wallet_switchEthereumChain", [{ chainId: "0x1" }]),
        addAway: await ask("wallet_addEthereumChain", [{ chainId: "0x1" }]),
        typedAway: await ask("eth_signTypedData_v4", [from, JSON.stringify(away)]),
        typedHere: await ask("eth_signTypedData_v4", [from, JSON.stringify(here)]),
        foreign: await ask("personal_sign", [hex("Sign in to another site\nAt 1"), from]),
        message: await ask("personal_sign", [hex(`Shipped Agents\nRead task 1\nDesk ${desk}\nAt 1`), from]),
        ethSign: await ask("eth_sign", [from, "0x00"]),
        signOnly: await ask("eth_signTransaction", [{ from, to: usdg, data: transfer }]),
        anvil: await ask("anvil_setBalance", [from, "0x1"]),
        sendAway: await ask("eth_sendTransaction", [{ from, to: usdg, data: transfer, chainId: "0x1" }]),
        send: await ask("eth_sendTransaction", [{ from, to: usdg, data: transfer }]),
      };
    },
    { usdg: USDG, transfer, here: typed(chainId), away: typed(1), desk: world.config.publicUrl },
  );
  assert.equal(asked.from, account.address);
  assert.equal(asked.chain.result, numberToHex(chainId));
  for (const refused of ["switchAway", "addAway", "typedAway", "foreign", "sendAway"] as const) assert.equal(asked[refused].code, 4100, `${refused}: ${asked[refused].message}`);
  for (const refused of ["ethSign", "signOnly", "anvil"] as const) assert.equal(asked[refused].code, 4200, `${refused}: ${asked[refused].message}`);
  assert.match(asked.typedAway.message!, new RegExp(`fork only, chain ${chainId}`));
  const here = typed(chainId);
  assert.ok(await verifyTypedData({ address: account.address, domain: here.domain, types: { Note: here.types.Note }, primaryType: "Note", message: { n: 7n }, signature: asked.typedHere.result as Hex }));
  assert.ok(await verifyMessage({ address: account.address, message: `Shipped Agents\nRead task 1\nDesk ${world.config.publicUrl}\nAt 1`, signature: asked.message.result as Hex }));
  const reads = createPublicClient({ chain: world.chains.chain, transport: http(world.w.url) });
  const receipt = await reads.waitForTransactionReceipt({ hash: asked.send.result as Hex });
  assert.equal(receipt.status, "success");
  assert.equal(await reads.readContract({ address: USDG, abi: erc20Abi, functionName: "balanceOf", args: [shop] }), 1n);
  await context.close();
});
