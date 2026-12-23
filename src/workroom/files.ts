import type { Context, Hono } from "hono";
import { DeskError } from "../errors.ts";
import { termsOf, type InputFile } from "../quote.ts";
import type { TestSecrets } from "../runner/secrets.ts";
import type { Sealer } from "../seal.ts";
import type { QuoteRow, Store, TaskState } from "../store.ts";
import type { ShellSettings } from "./launcher.ts";
import { archivePool, inputPool, PoolError } from "./pool.ts";
import { CALLER_INPUT_BYTES, mib, SIGNATURE_HEADER, sizeText, uploadSeconds, WALLET_INPUT_BYTES } from "./wording.ts";
import { EVIDENCE_BYTES_MAX } from "../runner/browser.ts";

/** States after which a task's work, its acceptance checks included, is over: its files are not needed again. */
const OVER: readonly TaskState[] = ["delivered", "paid", "refunded", "ended", "failed"];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const listOf = (names: string[]) => (names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/**
 * The files of workroom hires on the desk, outside its data folder (`SA_SHELL_DIR`): the clients' input files, taken
 * for a quote before it is accepted, and each task's delivered archive.
 *
 * An input is uploaded by the client, with the signature it made over the quote: the terms name its size and sha256,
 * so only those bytes are taken. A wallet holds at most 256 MiB of files across its quotes not yet accepted, and the
 * quotes asked from one network address at most 512 MiB, whatever wallets they name. A quote's
 * files are deleted when it lapses unaccepted, and once its task's work is over. `uploadMs` is the longest one file's
 * upload may take.
 */
export function workroomFiles({ settings, sealer, store, secrets = null, now = () => Math.floor(Date.now() / 1000), uploadMs = (bytes) => uploadSeconds(bytes) * 1000 }: { settings: Pick<ShellSettings, "dir" | "archiveMax" | "archiveQuota" | "inputQuota">; sealer: Sealer; store: Store; secrets?: TestSecrets | null; now?: () => number; uploadMs?: (bytes: number) => number }) {
  const dir = settings.dir!;
  const archives = archivePool({ dir, quota: settings.archiveQuota, max: settings.archiveMax, sealer });
  // A runner workroom's evidence is bounded as the delivered files are, in a pool of the same size beside them.
  const evidence = archivePool({ dir, quota: settings.archiveQuota, max: EVIDENCE_BYTES_MAX, sealer, folder: "evidence", kind: "runner-evidence" });
  const inputs = inputPool({ dir, quota: settings.inputQuota, sealer });

  const listed = (row: QuoteRow): InputFile[] => termsOf(row).inputs ?? [];
  const unaccepted = (row: QuoteRow) => !store.tasks.forQuote(row.id) && row.status === "open" && row.expires_at >= now();
  /** Whether a quote's files are no longer wanted: it lapsed unaccepted, or its task's work is over. */
  const lapsed = (quote: string) => {
    const row = store.quotes.get(quote);
    if (!row) return true;
    const task = store.tasks.forQuote(quote);
    return task ? OVER.includes(task.state) : row.status !== "open" || row.expires_at < now();
  };

  /** What the unaccepted quotes `of` picks hold in files, stored or on their way, apart from one file of one quote. */
  function waiting(of: (row: QuoteRow) => boolean, except: { quote: string; at: number }) {
    let sum = 0;
    for (const quote of inputs.quotes()) {
      const row = store.quotes.get(quote);
      if (!row || !of(row) || !unaccepted(row)) continue;
      listed(row).forEach((f, at) => {
        if ((quote !== except.quote || at !== except.at) && (inputs.has(quote, at) || inputs.uploading(quote, at))) sum += f.size;
      });
    }
    return sum;
  }

  return {
    archives,
    evidence,
    inputs,
    /** A runner hire's test secrets, on a desk whose workrooms run on the runner's machine. */
    secrets,
    /** The most one delivery's files may be, in bytes. */
    archiveMax: settings.archiveMax,

    /** Each file a quote's terms list, and whether the desk holds it. */
    held(quote: string): { name: string; size: number; sha256: string; received: boolean }[] {
      const row = store.quotes.get(quote);
      return row ? listed(row).map((f, at) => ({ name: f.name, size: f.size, sha256: f.sha256, received: inputs.has(quote, at) })) : [];
    },

    /** The names of the files a quote's terms list that the desk does not hold yet. */
    missing(quote: string): string[] {
      const row = store.quotes.get(quote);
      return row ? listed(row).filter((_, at) => !inputs.has(quote, at)).map((f) => f.name) : [];
    },

    /** The refusal for accepting or paying a quote whose files are not all in; null when they are. */
    unsent(quote: string, route: "accept" | "pay"): string | null {
      const names = this.missing(quote);
      if (!names.length) return null;
      const one = names.length === 1;
      return `The desk has not received your ${one ? "file" : "files"} ${listOf(names)}, which this hire's terms name. Nothing was ${route === "pay" ? "charged" : "signed or recorded"}. Upload ${one ? "it" : "them"} to PUT /v1/quotes/${quote}/inputs/{name} with the signature you made over the quote in ${SIGNATURE_HEADER}, then ${route} again.`;
    },

    /**
     * Takes one file a quote's terms list, checking its size and sha256 as it reads; a file already stored is taken as
     * it is. Refused before any of the body is read when the quote cannot take it, when the declared length differs
     * from the terms, or when there is no room for it.
     */
    async put(quote: string, name: string, body: AsyncIterable<Uint8Array> | null, length: number | null) {
      const row = store.quotes.get(quote);
      if (!row) throw new DeskError(404, "unknown_quote", "No quote has that id. Ask for a quote first.");
      const files = listed(row);
      if (!files.length) throw new DeskError(400, "no_inputs", "This quote's terms name no files. Files go with a hire that asks for a workroom and lists them.");
      if (store.tasks.forQuote(quote)) throw new DeskError(409, "quote_used", "This hire is accepted, so its files can no longer be changed.");
      if (row.status !== "open" || row.expires_at < now()) throw new DeskError(410, "quote_expired", "This quote has expired, so it takes no files. Ask for a new one.");
      const at = files.findIndex((f) => f.name === name);
      if (at < 0) throw new DeskError(404, "not_in_terms", `This quote's terms name no file called ${JSON.stringify(name)}. Upload each file under the name you gave it in the quote request.`);
      const file = files[at]!;
      if (inputs.has(quote, at)) return { name, size: file.size, sha256: file.sha256, stored: true };
      if (inputs.uploading(quote, at)) throw new DeskError(409, "uploading", `${name} is being uploaded already. Wait for that upload to end, then try again if it failed.`, 30);
      if (length !== null && length !== file.size) throw new DeskError(422, "file_mismatch", `The file does not match the terms: ${name} should be ${file.size} bytes, and this upload is ${length}.`);
      const client = row.client.toLowerCase();
      if (waiting((r) => r.client.toLowerCase() === client, { quote, at }) + file.size > WALLET_INPUT_BYTES) throw new DeskError(422, "wallet_files_full", `This wallet already has ${mib(WALLET_INPUT_BYTES)} of files waiting on quotes not yet accepted. Accept one of them or let it lapse, then upload again.`);
      if (row.caller !== null && waiting((r) => r.caller === row.caller, { quote, at }) + file.size > CALLER_INPUT_BYTES) throw new DeskError(422, "caller_files_full", `Quotes asked for from your network address already have ${mib(CALLER_INPUT_BYTES)} of files waiting on them, not yet accepted. Accept one of them or let it lapse, then upload again.`);
      if (!inputs.fits(file.size)) throw new DeskError(507, "no_room", "No room for this file now. Nothing was kept; try again later.", 300);
      if (!body) throw new DeskError(422, "file_mismatch", `The file does not match the terms: ${name} should be ${file.size} bytes, and none arrived.`);
      const writer = inputs.writer(quote, at, file.size);
      let received = 0;
      try {
        for await (const chunk of timed(body, uploadMs(file.size), name)) {
          received += chunk.length;
          if (received > file.size) throw new DeskError(422, "file_mismatch", `The file does not match the terms: ${name} should be ${file.size} bytes, and more arrived. Nothing was kept.`);
          writer.write(chunk);
        }
        if (received !== file.size) throw new DeskError(422, "file_mismatch", `The file does not match the terms: ${name} should be ${file.size} bytes, and ${received} arrived. Nothing was kept.`);
        // A file whose hash differs never moves into place, so nothing can read it.
        writer.finish((stored) => {
          if (stored.sha256 !== file.sha256) throw new DeskError(422, "file_mismatch", `The file does not match the terms: ${name} is ${sizeText(file.size)} as they say, and its sha256 differs from the one they name. Nothing was kept.`);
        });
        return { name, size: file.size, sha256: file.sha256, stored: true };
      } catch (error) {
        writer.abort();
        if (error instanceof PoolError) throw new DeskError(507, "no_room", "No room for this file now. Nothing was kept; try again later.", 300);
        throw error;
      }
    },

    /** Drops a quote's files and test secrets once they are no longer wanted. */
    drop(quote: string) {
      inputs.drop(quote);
      secrets?.drop(quote);
    },

    /** Drops the files of quotes that lapsed or whose task's work is over, and archives whose report is gone. */
    sweep(): number {
      let dropped = 0;
      for (const quote of inputs.quotes()) {
        if (!lapsed(quote)) continue;
        inputs.drop(quote);
        dropped++;
      }
      // An archive, and a runner workroom's evidence, is deleted with its report: a task that has none and is not at work
      // holds neither.
      for (const pool of [archives, evidence]) {
        for (const task of pool.tasks()) {
          const row = store.tasks.get(task);
          if (row && (row.state === "working" || row.report !== null)) continue;
          pool.drop(task);
          dropped++;
        }
      }
      return dropped + (secrets?.sweep() ?? 0);
    },
  };
}

export type WorkroomFiles = ReturnType<typeof workroomFiles>;

/** A body's chunks, refused with 408 once `ms` have passed since the first was asked for. */
async function* timed(body: AsyncIterable<Uint8Array>, ms: number, name: string): AsyncGenerator<Uint8Array> {
  const it = body[Symbol.asyncIterator]();
  const ends = Date.now() + ms;
  try {
    for (;;) {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new DeskError(408, "upload_too_slow", `${name} did not arrive in the ${Math.ceil(ms / 1000)} seconds it has (a minute, and a second a MiB). Nothing was kept; upload it again.`)), Math.max(0, ends - Date.now()))));
      const next = await Promise.race([it.next(), late]).finally(() => clearTimeout(timer));
      if (next.done) return;
      yield next.value;
    }
  } finally {
    void it.return?.()?.catch(() => {});
  }
}

/**
 * The client's own upload routes for a workroom quote, mounted before the API's body limit since a file may be up to
 * 255 MiB: `PUT /v1/quotes/:id/inputs/:name` takes one file the terms list, as raw bytes, reading no more of the body
 * than the terms say it holds; `GET /v1/quotes/:id/inputs` says which the desk holds. Each request carries the
 * client's signature over the quote, checked before anything else: without it every request gets the same 404, so
 * nobody else learns whether a quote exists, what it lists, or what is in. A signature that cannot be checked, being
 * malformed or the chain unreadable, gets that 404 too, since either answer would come only for a quote that exists.
 */
export function mountInputs(app: Hono, files: WorkroomFiles, signedBy: (quote: string, signature: string) => Promise<boolean>) {
  const client = async (c: Context) => {
    const quote = c.req.param("id") ?? "";
    const signature = c.req.header(SIGNATURE_HEADER) ?? "";
    if (!UUID.test(quote) || !/^0x[0-9a-fA-F]{2,}$/.test(signature) || !(await signedBy(quote, signature).catch(() => false))) {
      throw new DeskError(404, "not_found", `Nothing here for this request. A workroom quote's client uploads its files with the signature it made over the quote, in the ${SIGNATURE_HEADER} header.`);
    }
    return quote;
  };
  app.put("/v1/quotes/:id/inputs/:name", async (c) => {
    const quote = await client(c);
    files.sweep();
    const declared = c.req.header("content-length");
    const length = declared !== undefined && /^\d+$/.test(declared) ? Number(declared) : null;
    const body = c.req.raw.body as AsyncIterable<Uint8Array> | null;
    const stored = await files.put(quote, c.req.param("name"), body, length);
    return c.json(stored, 201);
  });
  app.get("/v1/quotes/:id/inputs", async (c) => {
    const quote = await client(c);
    return c.json({ inputs: files.held(quote) }, 200, { "cache-control": "private, no-store" });
  });
}
