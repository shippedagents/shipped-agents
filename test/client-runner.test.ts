import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { CheckFailed, createClient, Declined, type Step } from "../src/client.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";

/**
 * A workroom hire on a desk whose workrooms run on its test machine, through the client library: the request carries
 * runner whether or not the caller named one, the hosts are held under the sites before anything is quoted, the
 * confirmation says where the work runs.
 */

let h: HireWorld;
before(async () => {
  h = await hireWorld({ env: { SA_SHELL: "1" }, runner: {} });
});
after(() => h.stop());

const BRIEF = "Clone the repository, run its test suite and report every failing test with its output.";

/** The desk's fetch, with the body of every quote request it carried. */
function recorded() {
  const desk = h.fetcher();
  const quotes: Record<string, unknown>[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === "POST" && new URL(request.url).pathname === "/v1/quotes") quotes.push((await request.clone().json()) as Record<string, unknown>);
    return desk(input, init);
  }) as typeof globalThis.fetch;
  return { quotes, fetch };
}

test("a workroom run on a desk whose workrooms run on its test machine asks for the machine unasked, and says before signing that it runs outside the attested enclave", async () => {
  const buyer = await h.client(10_000_000n);
  const { quotes, fetch } = recorded();
  let step: Step | undefined;
  const confirm = async (s: Step) => {
    step = s;
    return true;
  };
  const client = createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, wallet: buyer, fetch, maxWait: 1, confirm });
  const { hire } = await client.commissionRun({ product: "run", client: buyer.address, docsUrl: "https://docs.example.com/start", brief: BRIEF, workroom: true }, { maxPrice: "50" });
  const bare = { sites: [], hosts: [], browser: false, secrets: [] };
  assert.deepEqual(quotes.map((q) => q.runner), [bare], "the one quote asked carries the public code hosts alone");
  assert.deepEqual((hire.quote.private as { runner?: unknown }).runner, { ...bare, wait: 600 }, "the quote binds the desk's wait for the machine");
  assert.deepEqual((hire.request as { runner?: unknown }).runner, bare, "the saved hire keeps the request as quoted, so a resumed one checks the same quote");
  assert.ok(step?.lines.includes("Test machine: the workroom runs on Shipped's test machine, outside the attested enclave, and the report says so. Its network reaches the public code hosts only."), step?.lines.join("\n"));
});

test("a workroom hire that names its test machine keeps it, and one without a workroom asks for none", async () => {
  const buyer = await h.client(10_000_000n);
  const { quotes, fetch } = recorded();
  const client = createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, wallet: buyer, fetch, maxWait: 1 });
  const named = { sites: ["app.example.com"], hosts: ["api.app.example.com"], browser: true, secrets: [] };
  await client.quote({ product: "run", client: buyer.address, docsUrl: "https://docs.example.com/start", brief: BRIEF, workroom: true, runner: named });
  await client.quote({ product: "run", client: buyer.address, docsUrl: "https://docs.example.com/start", brief: BRIEF });
  assert.deepEqual(quotes[0]!.runner, named);
  assert.equal("runner" in quotes[1]!, false);
});

test("a job's confirmation names the sites the machine reaches, and what a site that fails its proof when the work starts costs the client", async () => {
  const buyer = await h.client(10_000_000n);
  const reviewer = await h.client();
  let step: Step | undefined;
  const confirm = async (s: Step) => {
    step = s;
    return false;
  };
  const client = createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, wallet: buyer, fetch: h.fetcher(), maxWait: 1, confirm });
  const request = { product: "job" as const, client: buyer.address, title: "Test the sign-up flow", brief: "Test the sign-up flow on our staging app at desktop and phone sizes and report what breaks.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 2 * 86_400, reviewer: reviewer.address, workroom: true as const, runner: { sites: ["app.example.com"], hosts: ["api.app.example.com"], browser: true } };
  await assert.rejects(client.hireJob(request), (error) => error instanceof Declined);
  const line = step?.lines.find((l) => l.startsWith("Test machine:"));
  assert.equal(line, "Test machine: the workroom runs on Shipped's test machine, outside the attested enclave, and the report says so. Its network reaches app.example.com and the hosts under it, and the public code hosts. The agent has a browser on app.example.com. The site must still serve its proof file when the work starts. If it does not, the work does not start, and the job is delivered with the reason for your reviewer to rule on.");
});

test("a host that is not one of the sites or under one is refused before anything is quoted or signed", async () => {
  const buyer = await h.client(10_000_000n);
  const { quotes, fetch } = recorded();
  const client = createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, wallet: buyer, fetch, maxWait: 1 });
  const run = (runner: Record<string, unknown>) => ({ product: "run" as const, client: buyer.address, docsUrl: "https://docs.example.com/start", brief: BRIEF, workroom: true as const, runner });
  const cases: [Record<string, unknown>, string][] = [
    [{ sites: ["app.example.com"], hosts: ["api.example.com"] }, "api.example.com is not one of the hire's sites or a host under one. A host is a site or a subdomain of one, such as api.app.example.com under app.example.com. List it as a site, with its own proof file, or leave it out. Nothing was signed."],
    [{ hosts: ["rpc.example.org", "cdn.example.net"] }, "rpc.example.org and cdn.example.net are not one of the hire's sites or a host under one. A host is a site or a subdomain of one, such as api.app.example.com under app.example.com. List each as a site, with its own proof file, or leave them out. Nothing was signed."],
    [{ sites: ["example.com"], hosts: ["badexample.com"] }, "badexample.com is not one of the hire's sites or a host under one. A host is a site or a subdomain of one, such as api.app.example.com under app.example.com. List it as a site, with its own proof file, or leave it out. Nothing was signed."],
  ];
  for (const [runner, message] of cases) {
    await assert.rejects(client.commissionRun(run(runner), { maxPrice: "50" }), (error) => error instanceof CheckFailed && error.check === "hosts" && error.message === message, message);
    await assert.rejects(client.quote(run(runner)), (error) => error instanceof CheckFailed && error.check === "hosts", message);
  }
  assert.deepEqual(quotes, [], "nothing was quoted");
});
