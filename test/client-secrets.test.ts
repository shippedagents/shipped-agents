import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { CheckFailed, createClient, type Hire, type Progress } from "../src/client.ts";
import { SIGNATURE_HEADER } from "../src/workroom/wording.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";

/**
 * A runner hire's test secrets through the client library: sent once the engagement is signed and before it is accepted
 * or paid, each with the client's signature over the quote, only those the desk lacks when a hire is picked up again,
 * and never in a progress line or an error.
 */

let h: HireWorld;
before(async () => {
  h = await hireWorld({ env: { SA_SHELL: "1" }, runner: {} });
});
after(() => h.stop());

const KEY = `0x${"ab".repeat(32)}`;
const PASSWORD = "correct horse battery staple";
const VALUES = [KEY, PASSWORD, "ab".repeat(32)];

/** The desk's fetch, with every request it carried: method, path and the signature header. */
function recorded() {
  const desk = h.fetcher();
  const seen: { request: string; signature: string | null }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    seen.push({ request: `${request.method} ${new URL(request.url).pathname}`, signature: request.headers.get(SIGNATURE_HEADER) });
    return desk(input, init);
  }) as typeof globalThis.fetch;
  return { seen, fetch };
}

const run = (client: string, runner: Record<string, unknown>) => ({ product: "run" as const, client, docsUrl: "https://docs.example.com/start", brief: "Deploy the contracts to a local anvil with my test key and report every transaction.", workroom: true as const, runner });
const noValue = (error: unknown) => !VALUES.some((value) => String((error as Error).message).includes(value));

test("a runner run's test secrets go up once, signed, before the payment, and a resumed hire sends only those the desk lacks", async () => {
  const buyer = await h.client(10_000_000n);
  const { seen, fetch } = recorded();
  const client = createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, wallet: buyer, fetch, maxWait: 1 });
  const request = run(buyer.address, { secrets: ["DEPLOYER_KEY", "STAGING_PASSWORD"] });

  // The first try stops once DEPLOYER_KEY is in, as a closed tab would.
  let hire: Hire | undefined;
  const lines: string[] = [];
  const stop = new Error("the tab closed");
  await assert.rejects(
    client.commissionRun(request, {
      maxPrice: "50",
      secrets: { DEPLOYER_KEY: KEY, STAGING_PASSWORD: PASSWORD },
      onProgress: (p: Progress) => {
        hire = p.hire;
        lines.push(p.detail);
        if (p.step === "secrets" && p.detail.startsWith("Sending STAGING_PASSWORD")) throw stop;
      },
    }),
    (error) => error === stop,
  );
  assert.ok(hire?.signature);
  assert.deepEqual(await client.heldSecrets(hire.quote.quoteId, hire.signature), [
    { name: "DEPLOYER_KEY", received: true },
    { name: "STAGING_PASSWORD", received: false },
  ]);
  assert.ok(!JSON.stringify(hire).includes(PASSWORD) && !JSON.stringify(hire).includes(KEY), "the saved hire holds names only");

  // Picked up again, it needs STAGING_PASSWORD alone, and says so when that is missing too.
  await assert.rejects(client.commissionRun(request, { resume: hire, maxPrice: "50" }), (error: CheckFailed) => error instanceof CheckFailed && error.check === "secrets" && error.message === "The hire names STAGING_PASSWORD, the desk does not hold it yet, and no value was given for it. Nothing was sent.");
  const before = seen.length;
  const { task } = await client.commissionRun(request, { resume: hire, maxPrice: "50", secrets: { STAGING_PASSWORD: PASSWORD }, onProgress: (p) => void lines.push(p.detail) });
  assert.equal(h.store.tasks.get(task.id)?.quote_id, hire.quote.quoteId);
  const after = seen.slice(before).map((r) => r.request);
  assert.deepEqual(after.filter((r) => r.startsWith("PUT ")), [`PUT /v1/quotes/${hire.quote.quoteId}/secrets/STAGING_PASSWORD`]);
  assert.ok(after.indexOf(`PUT /v1/quotes/${hire.quote.quoteId}/secrets/STAGING_PASSWORD`) < after.indexOf(`POST /v1/quotes/${hire.quote.quoteId}/pay`), after.join("\n"));
  assert.deepEqual(h.files!.secrets!.reveal(hire.quote.quoteId), { DEPLOYER_KEY: KEY, STAGING_PASSWORD: PASSWORD });

  const secretCalls = seen.filter((r) => r.request.includes("/secrets"));
  assert.deepEqual(secretCalls.filter((r) => r.request.startsWith("PUT ")).map((r) => r.request.split("/").at(-1)), ["DEPLOYER_KEY", "STAGING_PASSWORD"], "each secret went up once");
  for (const r of secretCalls) assert.equal(r.signature?.toLowerCase(), hire.signature.toLowerCase(), r.request);
  assert.ok(lines.every((line) => !VALUES.some((value) => line.includes(value))), "no progress line holds a value");
});

test("a runner job sends its test secrets after signing and before the accept", async () => {
  const buyer = await h.client(10_000_000n);
  const reviewer = await h.client();
  const { seen, fetch } = recorded();
  const client = createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, wallet: buyer, fetch, maxWait: 1 });
  const request = { product: "job" as const, client: buyer.address, title: "Deploy and drive the flow", brief: "Deploy the contracts to a local anvil with my test key and report every transaction.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 2 * 86_400, reviewer: reviewer.address, workroom: true as const, runner: { hosts: ["rpc.example.org"], secrets: ["DEPLOYER_KEY"] } };
  const stop = new Error("stopped once accepted");
  let quoteId = "";
  await assert.rejects(
    client.hireJob(request, {
      secrets: { DEPLOYER_KEY: KEY },
      onProgress: (p) => {
        if (p.hire) quoteId = p.hire.quote.quoteId;
        if (p.step === "accepted") throw stop;
      },
    }),
    (error) => error === stop,
  );
  const order = seen.map((r) => r.request);
  const put = order.indexOf(`PUT /v1/quotes/${quoteId}/secrets/DEPLOYER_KEY`);
  assert.ok(put > order.indexOf(`GET /v1/quotes/${quoteId}/secrets`) && put < order.indexOf(`POST /v1/quotes/${quoteId}/accept`), order.join("\n"));
  assert.deepEqual(h.files!.secrets!.reveal(quoteId), { DEPLOYER_KEY: KEY });
});

test("secrets that miss a name, add one, or hold an empty or oversized value are refused before anything is quoted or signed, and no message holds a value", async () => {
  const buyer = await h.client(10_000_000n);
  const { seen, fetch } = recorded();
  const client = createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, wallet: buyer, fetch, maxWait: 1 });
  const request = run(buyer.address, { secrets: ["DEPLOYER_KEY", "STAGING_PASSWORD"] });
  const cases: [Record<string, string>, string][] = [
    [{ DEPLOYER_KEY: KEY }, "No value was given for STAGING_PASSWORD, which the hire names. Nothing was signed."],
    [{ DEPLOYER_KEY: KEY, STAGING_PASSWORD: PASSWORD, OTHER_KEY: "ab".repeat(32) }, 'The hire names no test secret called "OTHER_KEY": it names DEPLOYER_KEY and STAGING_PASSWORD. Nothing was signed.'],
    [{ DEPLOYER_KEY: "", STAGING_PASSWORD: PASSWORD }, "The value given for DEPLOYER_KEY is empty. Nothing was signed."],
    [{ DEPLOYER_KEY: KEY, STAGING_PASSWORD: PASSWORD.repeat(200) }, "The value given for STAGING_PASSWORD is over the 4096 bytes a test secret may be. Nothing was signed."],
  ];
  for (const [secrets, message] of cases) {
    let signed = false;
    await assert.rejects(
      client.commissionRun(request, { maxPrice: "50", secrets, onProgress: (p) => void (signed ||= p.step === "signed") }),
      (error) => error instanceof CheckFailed && error.check === "secrets" && error.message === message && noValue(error),
      message,
    );
    assert.equal(signed, false);
  }
  await assert.rejects(client.commissionRun(run(buyer.address, {}), { maxPrice: "50", secrets: { DEPLOYER_KEY: KEY } }), (error: CheckFailed) => error.check === "secrets" && error.message === 'The hire names no test secrets, and "DEPLOYER_KEY" was given. Nothing was signed.' && noValue(error));
  assert.deepEqual(seen.filter((r) => r.request === "POST /v1/quotes"), [], "nothing was quoted");
});

test("a client refuses a quote whose test machine names other sites, hosts, browser or secrets than it asked for", async () => {
  const buyer = await h.client(10_000_000n);
  const asked = { sites: ["app.example.com"], hosts: ["api.example.com"], browser: true, secrets: ["DEPLOYER_KEY"] };
  const changes: Record<string, unknown>[] = [{ sites: ["staging.example.com"] }, { hosts: ["api.example.com", "rpc.example.org"] }, { browser: false }, { secrets: ["OTHER_KEY"] }];
  for (const change of changes) {
    const desk = h.fetcher();
    // A desk that quotes another machine than the request names.
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/quotes") return desk(input, init);
      const body = (await request.json()) as { runner: Record<string, unknown> };
      return desk(request.url, { method: "POST", headers: request.headers, body: JSON.stringify({ ...body, runner: { ...body.runner, ...change } }) });
    }) as typeof globalThis.fetch;
    const client = createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, wallet: buyer, fetch, maxWait: 1 });
    let signed = false;
    await assert.rejects(
      client.commissionRun(run(buyer.address, asked), { maxPrice: "50", secrets: { DEPLOYER_KEY: KEY }, onProgress: (p) => void (signed ||= p.step === "signed") }),
      (error) => error instanceof CheckFailed && error.check === "request" && error.message === "The test machine in the quote is not the one you asked for: its sites, hosts, browser or secrets differ. Nothing was signed.",
      JSON.stringify(change),
    );
    assert.equal(signed, false);
  }
});
