import { useState } from "preact/hooks";
import type { Address } from "viem";
import { keptRequest, ShippedError, type Hire, type QuoteInput } from "../../src/client.ts";
import { useApp, usePage } from "../app.tsx";
import { problemOf } from "../errors.ts";
import { chainName } from "../format.ts";
import { fieldOf } from "../hire.ts";
import { href } from "../routes.ts";
import { deferred, type ModuleFile } from "./later.tsx";
import * as host from "./start-host.ts";

declare const START_FORM: ModuleFile;
const StartPanel = deferred<typeof import("./start-parts.tsx")>(START_FORM, host);

export function StartPage() {
  const { config } = useApp();
  usePage("Hire an agent");
  return (
    <div class="wrap page">
      <header class="page-head">
        <span class="caps">Shipped Agents desk</span>
        <h1 tabIndex={-1}>Hire an agent</h1>
        <p class="lede">Give an agent a piece of work, a product to try, or a month of your tasks. You pay in USDG on {chainName(config.chainId)}, and every report comes with checks you can run in this browser.</p>
      </header>
      <StartPanel what="Reading hire options">{({ Ways }) => <Ways />}</StartPanel>
    </div>
  );
}

/**
 * Asks the desk for a quote and keeps it, so a reload resumes at the quote. `onQuoted` takes the kept hire; without it
 * the page moves to the quote.
 */
export function useQuote(onQuoted?: (hire: Hire) => void) {
  const { session, anon, connect, sessionNow, saved, navigate } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [field, setField] = useState<{ name: string; message: string } | null>(null);

  async function ask(build: (client: Address) => QuoteInput | null, onDone: () => void) {
    setError(null);
    setField(null);
    const client = session?.account ?? (await connect());
    if (!client) return;
    const request = build(client);
    if (!request) return;
    setBusy(true);
    try {
      // A renewal goes with the holder's read proof, so the quote keeps the seat's own caps and its own model key. A
      // wallet connected by this click has its session only now, so the session is read after connecting, never before.
      const renewal = request.product === "seat" && request.agentId !== undefined;
      const signer = sessionNow();
      if (renewal && !signer) throw new ShippedError("no_wallet", "Connect the wallet that holds this seat to renew it.");
      const quote = await (renewal ? signer!.reader : anon).quote(request);
      // The key went to the desk with the request; the browser keeps only that one was sent.
      const hire: Hire = { product: request.product, ...keptRequest(request), quote, signature: null, taskId: null, jobId: null, funded: null };
      saved.keep(hire);
      onDone();
      if (onQuoted) onQuoted(hire);
      else navigate(href.quote(quote.quoteId));
    } catch (e) {
      const p = problemOf(e);
      const name = fieldOf(request.product, p.code, p.detail);
      if (name) setField({ name, message: p.detail });
      else setError(e);
    } finally {
      setBusy(false);
    }
  }
  return { ask, busy, error, field, retry: () => setError(null), clearField: () => setField(null) };
}
