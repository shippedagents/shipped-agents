import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { CheckFailed, createClient, type Hire } from "../src/client.ts";
import { hireWorld, type HireWorld } from "./hire-world.ts";

/**
 * A workroom hire's files through the client library: each upload carries the client's signature over the quote, a
 * hire picked up again sends only the files the desk does not hold, and the files the agent delivered come back whole.
 */

let h: HireWorld;
before(async () => {
  h = await hireWorld({ env: { SA_SHELL: "1" } });
});
after(() => h.stop());

const rows = Buffer.from("id,amount\n1,10\n2,x\n3,30\n");
const notes = Buffer.from("Column amount is in cents.\n");
const listed = (name: string, bytes: Buffer) => ({ name, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });

test("a resumed workroom hire asks the desk which files it holds and sends only the rest, each with the client's signature", async () => {
  const buyer = await h.client(10_000_000n);
  const client = createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, wallet: buyer, fetch: h.fetcher(), maxWait: 1 });
  const request = { product: "run" as const, client: buyer.address, docsUrl: "https://docs.example.com/start", brief: "Count the rows in my files and list the malformed ones, with their line numbers.", workroom: true as const, inputs: [listed("rows.csv", rows), listed("notes.txt", notes)] };

  // The first try stops after rows.csv is in, as a closed tab would.
  let hire: Hire | undefined;
  const stop = new Error("the tab closed");
  await assert.rejects(
    client.commissionRun(request, {
      maxPrice: "50",
      files: { "rows.csv": rows, "notes.txt": notes },
      onProgress: (p) => {
        hire = p.hire;
        if (p.step === "uploading" && p.detail.startsWith("Sending notes.txt")) throw stop;
      },
    }),
    (error) => error === stop,
  );
  assert.ok(hire?.signature);
  assert.deepEqual(await client.heldInputs(hire.quote.quoteId, hire.signature), [
    { ...listed("rows.csv", rows), received: true },
    { ...listed("notes.txt", notes), received: false },
  ]);

  // Picked up again, it needs notes.txt alone, and says so when that is missing too.
  await assert.rejects(client.commissionRun(request, { resume: hire, maxPrice: "50", files: {} }), (error: CheckFailed) => error instanceof CheckFailed && /lists notes\.txt, the desk does not hold it yet, and no file was given for it/.test(error.message));
  const sent: string[] = [];
  const { task } = await client.commissionRun(request, { resume: hire, maxPrice: "50", files: { "notes.txt": notes }, onProgress: (p) => void (p.step === "uploading" && sent.push(p.detail)) });
  assert.deepEqual(sent, ["Sending notes.txt (1 of 1)."]);
  assert.equal(h.store.tasks.get(task.id)?.quote_id, hire.quote.quoteId, "and the run is paid for");
});

test("a workroom job with checks is funded earlier by their time, which the client works out from the desk's published delivery limit before it signs", async () => {
  const buyer = await h.client(10_000_000n);
  const reviewer = await h.client();
  const client = createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, wallet: buyer, fetch: h.fetcher(), maxWait: 1 });
  const config = (await (await h.request("/v1/config")).json()) as { workroomArchiveMax: number };
  assert.equal(config.workroomArchiveMax, 256 * 1024 * 1024);
  const deadline = Math.floor(Date.now() / 1000) + 2 * 86_400;
  const checks = [{ command: "test -s /work/out/rows.txt", timeoutSeconds: 120 }];
  const request = { product: "job" as const, client: buyer.address, title: "Count the rows", brief: "Count the rows in my files and list the malformed ones, with their line numbers.", amount: "10", deadline, reviewer: reviewer.address, workroom: true as const, inputs: [listed("rows.csv", rows)], checks };
  const stop = new Error("stopped at the upload");
  let fundBy: number | undefined;
  await assert.rejects(
    client.hireJob(request, {
      files: { "rows.csv": rows },
      onProgress: (p) => {
        fundBy = (p.hire?.quote.terms as { review?: { fundBy?: number } } | undefined)?.review?.fundBy;
        if (p.step === "uploading") throw stop;
      },
    }),
    (error) => error === stop,
    "the quote passes the client's checks and is signed",
  );
  // 120 seconds of checks, a minute to open, a second for the file and 256 for the largest delivery.
  assert.equal(fundBy, deadline - h.config.minWorkSeconds - (120 + 60 + 1 + 256));
});

test("a client refuses a workroom job from a desk that publishes a delivery limit outside 1 to 256 MiB, before it signs anything", async () => {
  const buyer = await h.client(10_000_000n);
  const reviewer = await h.client();
  const desk = h.fetcher();
  const publishing = (archiveMax: number): typeof fetch =>
    (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await desk(input, init);
      if (new URL(new Request(input, init).url).pathname !== "/v1/config") return res;
      return Response.json({ ...((await res.json()) as object), workroomArchiveMax: archiveMax }, { status: res.status, headers: res.headers });
    }) as typeof fetch;
  const request = { product: "job" as const, client: buyer.address, title: "Count the rows", brief: "Count the rows in my files and list the malformed ones, with their line numbers.", amount: "10", deadline: Math.floor(Date.now() / 1000) + 2 * 86_400, reviewer: reviewer.address, workroom: true as const, inputs: [listed("rows.csv", rows)], checks: [{ command: "test -s /work/out/rows.txt", timeoutSeconds: 120 }] };
  for (const archiveMax of [0, 1024 * 1024 - 1, 256 * 1024 * 1024 + 1, 2 ** 53]) {
    const client = createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, wallet: buyer, fetch: publishing(archiveMax), maxWait: 1 });
    let signed = false;
    await assert.rejects(
      client.hireJob(request, { files: { "rows.csv": rows }, onProgress: (p) => void (signed ||= p.step === "signed") }),
      (error) => error instanceof CheckFailed && error.check === "review" && error.message === `The desk publishes ${archiveMax} bytes as the most a delivery may be, and this client takes 1 to 256 MiB. Nothing was signed.`,
      String(archiveMax),
    );
    assert.equal(signed, false);
  }
});

test("the files a workroom run delivered come back through the client whole, at a size that is no whole number of kilobytes", async () => {
  const buyer = await h.client(10_000_000n);
  const client = createClient({ desk: "http://desk.test", chainId: 31337, rpc: h.w.url, wallet: buyer, fetch: h.fetcher(), maxWait: 1 });
  const request = { product: "run" as const, client: buyer.address, docsUrl: "https://docs.example.com/start", brief: "Count the rows in my files and list the malformed ones, with their line numbers.", workroom: true as const, inputs: [listed("rows.csv", rows)] };
  const { task } = await client.commissionRun(request, { maxPrice: "50", files: { "rows.csv": rows } });
  const tar = randomBytes(1537);
  await h.deliver(task.id, { files: tar });
  await h.desk.hooks.delivered(h.store.tasks.get(task.id)!);
  const got = await client.deliveredFiles(task.id, { allowUnattested: true });
  assert.deepEqual(got.verdict.failures, []);
  assert.deepEqual([got.size, Buffer.from(got.tar).equals(tar)], [1537, true]);
});
