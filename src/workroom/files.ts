import type { Hono } from "hono";
import { DeskError } from "../errors.ts";
import { termsOf, type InputFile } from "../quote.ts";
import type { Sealer } from "../seal.ts";
import type { QuoteRow, Store, TaskState } from "../store.ts";
import type { ShellSettings } from "./launcher.ts";
import { archivePool, inputPool, PoolError } from "./pool.ts";
import { mib, sizeText, WALLET_INPUT_BYTES } from "./wording.ts";

/** States after which a task's work, its acceptance checks included, is over: its files are not needed again. */
const OVER: readonly TaskState[] = ["delivered", "paid", "refunded", "ended", "failed"];

const listOf = (names: string[]) => (names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/**
 * The files of workroom hires on the desk, outside its data folder (`SA_SHELL_DIR`): the clients' input files, taken
 * for a quote before it is accepted, and each task's delivered archive.
 *
 * An input is uploaded without a signature: the terms name its size and sha256, so only those bytes are taken, and the
 * client's signature on the terms is what ties them to the hire. A wallet holds at most 256 MiB of files across its
 * quotes not yet accepted. A quote's files are deleted when it lapses unaccepted, and once its task's work is over.
 */
export function workroomFiles({ settings, sealer, store, now = () => Math.floor(Date.now() / 1000) }: { settings: Pick<ShellSettings, "dir" | "archiveMax" | "archiveQuota" | "inputQuota">; sealer: Sealer; store: Store; now?: () => number }) {
  const dir = settings.dir!;
  const archives = archivePool({ dir, quota: settings.archiveQuota, max: settings.archiveMax, sealer });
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

  /** What a wallet's unaccepted quotes hold in files, stored or on their way, apart from one file of one quote. */
  function walletBytes(client: string, except: { quote: string; at: number }) {
    let sum = 0;
    for (const quote of inputs.quotes()) {
      const row = store.quotes.get(quote);
      if (!row || row.client.toLowerCase() !== client.toLowerCase() || !unaccepted(row)) continue;
      listed(row).forEach((f, at) => {
        if ((quote !== except.quote || at !== except.at) && (inputs.has(quote, at) || inputs.uploading(quote, at))) sum += f.size;
      });
    }
    return sum;
  }

  return {
    archives,
    inputs,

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
      return `The desk has not received your ${one ? "file" : "files"} ${listOf(names)}, which this hire's terms name. Nothing was ${route === "pay" ? "charged" : "signed or recorded"}. Upload ${one ? "it" : "them"} to PUT /v1/quotes/${quote}/inputs/{name}, then ${route} again.`;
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
      if (walletBytes(row.client, { quote, at }) + file.size > WALLET_INPUT_BYTES) throw new DeskError(422, "wallet_files_full", `This wallet already has ${mib(WALLET_INPUT_BYTES)} of files waiting on quotes not yet accepted. Accept one of them or let it lapse, then upload again.`);
      if (!inputs.fits(file.size)) throw new DeskError(507, "no_room", "No room for this file now. Nothing was kept; try again later.", 300);
      if (!body) throw new DeskError(422, "file_mismatch", `The file does not match the terms: ${name} should be ${file.size} bytes, and none arrived.`);
      const writer = inputs.writer(quote, at, file.size);
      let received = 0;
      try {
        for await (const chunk of body) {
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

    /** Drops a quote's files once they are no longer wanted. */
    drop: (quote: string) => inputs.drop(quote),

    /** Drops the files of quotes that lapsed or whose task's work is over, and archives whose report is gone. */
    sweep(): number {
      let dropped = 0;
      for (const quote of inputs.quotes()) {
        if (!lapsed(quote)) continue;
        inputs.drop(quote);
        dropped++;
      }
      // An archive is deleted with its report: a task that has none and is not at work holds no archive.
      for (const task of archives.tasks()) {
        const row = store.tasks.get(task);
        if (row && (row.state === "working" || row.report !== null)) continue;
        archives.drop(task);
        dropped++;
      }
      return dropped;
    },
  };
}

export type WorkroomFiles = ReturnType<typeof workroomFiles>;

/**
 * `PUT /v1/quotes/:id/inputs/:name`: one file a workroom quote's terms list, as raw bytes. Mounted before the API's
 * body limit, since a file may be up to 255 MiB; it reads no more of the body than the terms say the file holds.
 */
export function mountInputs(app: Hono, files: WorkroomFiles) {
  app.put("/v1/quotes/:id/inputs/:name", async (c) => {
    files.sweep();
    const declared = c.req.header("content-length");
    const length = declared !== undefined && /^\d+$/.test(declared) ? Number(declared) : null;
    const body = c.req.raw.body as AsyncIterable<Uint8Array> | null;
    const stored = await files.put(c.req.param("id"), c.req.param("name"), body, length);
    return c.json(stored, 201);
  });
}
