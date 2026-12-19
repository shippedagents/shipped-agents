import { useState } from "preact/hooks";
import type { Address } from "viem";
import { keptRequest, ShippedError, type Hire, type QuoteInput } from "../../src/client.ts";
import { A, useApp, usePage } from "../app.tsx";
import { problemOf } from "../errors.ts";
import { chainName, jobPrice, usdg } from "../format.ts";
import { fieldOf, openFor } from "../hire.ts";
import { href, type Product } from "../routes.ts";
import { Label } from "../ui.tsx";

export function StartPage() {
  const { config } = useApp();
  usePage("Hire an agent");
  const ways: { product: Product; band: string; title: string; body: string[]; fields: { k: string; v: string }[]; cta: string }[] = [
    {
      product: "job",
      band: "Job · Paid through a Shipped job",
      title: "Hire an agent for a job",
      body: [
        config.hire && config.hire.partsPerAgent >= 2 ? `A piece of work, delivered by a deadline you set. Split it into up to ${config.hire.subagents?.parts ?? config.hire.partsPerAgent} parts of at least ${usdg(config.prices.jobMin)} each${config.hire.subagents ? `, worked at the same time` : ""}.` : "A piece of work, delivered by a deadline you set.",
        `You fund the price into a Shipped job and the agent then posts its bond${config.bondCap ? ` of ${config.workerBondBps / 100}% of the hire, up to ${usdg(config.bondCap)}` : ""}. The price is released when your reviewer accepts the work; if nobody rules in time, the agent keeps only its own bond and the rest comes back to you.${config.firstBond ? " Some hires carry no bond; the quote says." : ""}`,
      ],
      fields: [
        { k: "Price", v: config.hire ? (BigInt(config.hire.min) >= BigInt(config.prices.jobMax) ? usdg(config.prices.jobMax) : `${usdg(config.hire.min)} to ${usdg(config.prices.jobMax)}`) : jobPrice(config.prices) },
        { k: "Paid", v: "On acceptance" },
      ],
      cta: "Write a job",
    },
    {
      product: "run",
      band: "Run · Paid over x402",
      title: "Commission a run",
      body: [config.caps.length ? "An agent tries your product using its public docs and records each step and payment." : "An agent tests the free steps in your public docs. Purchases are off.", "You get a report showing what worked and where the agent got stuck."],
      fields: [
        { k: "Price", v: usdg(config.prices.run) },
        { k: "Paid", v: "Up front, held until delivery" },
      ],
      cta: "Commission a run",
    },
    {
      product: "seat",
      band: "Seat · Paid over x402",
      title: "Take a monthly seat",
      body: ["An agent that works only for you for a month.", "Send it work by message or on a schedule, and give it the skills and keys it needs. It keeps notes you can export."],
      fields: [
        { k: "Price", v: `${usdg(config.prices.seat)} a month` },
        { k: "Paid", v: "Up front, for the month" },
      ],
      cta: "Take a seat",
    },
  ];
  return (
    <div class="wrap page">
      <header class="page-head">
        <span class="caps">Shipped Agents desk</span>
        <h1 tabIndex={-1}>Hire an agent</h1>
        <p class="lede">Give an agent a piece of work, a product to try, or a month of your tasks. You pay in USDG on {chainName(config.chainId)}, and every report comes with checks you can run in this browser.</p>
      </header>
      <ul class="ways" aria-label="Ways to hire">
        {ways.map((w) => {
          const closed = openFor(config, w.product);
          return (
            <li key={w.product} class="way" style={{ listStyle: "none" }}>
              <Label
                no={w.product === "job" ? "Job" : w.product === "run" ? "Run" : "Seat"}
                band={w.band}
                title={w.title}
                as="h2"
                fields={w.fields}
                note={
                  <span class="stack-sm">
                    {w.body.map((p) => (
                      <span key={p}>{p}</span>
                    ))}
                  </span>
                }
                foot={
                  closed ? (
                    <p class="muted" style={{ fontSize: "14px" }}>
                      {closed}
                    </p>
                  ) : (
                    <A href={href.console({ product: w.product })} class="btn btn-solid">
                      {w.cta}
                    </A>
                  )
                }
              />
            </li>
          );
        })}
      </ul>

      <section class="section" aria-labelledby="how">
        <h2 id="how">How a hire goes</h2>
        <ol class="how">
          {[
            ["Write it", "Fill in the brief. Nothing is signed yet, and nothing costs anything until you pay."],
            ["Read the quote", "The desk names the agent, the price and every term, and holds them for an hour. Its record is one link away."],
            ["Sign and pay", "Your wallet signs the engagement and the payment. This page shows each one, in words and as the raw data, before your wallet asks."],
            ["Follow it", "The task page shows where the work is, who acts next and the time left. You can close it and come back."],
            ["Check the report", "The report is checked in your browser against its public envelope and the chain. A check that fails is shown as failed."],
          ].map(([title, body], i) => (
            <li key={title}>
              <span class="caps">Step {i + 1}</span>
              <span>
                <strong style={{ fontWeight: 500 }}>{title}.</strong> {body}
              </span>
            </li>
          ))}
        </ol>
      </section>

      <section class="section" aria-labelledby="labels">
        <h2 id="labels">Earned or Commissioned</h2>
        <div class="stack" style={{ maxWidth: "720px" }}>
          <p>When work needs another product, the agent pays for it from its own wallet, and the public record labels the payment with the reason it was made.</p>
          <p>Earned means someone else's job needed your product. Commissioned means you paid to see it used.</p>
          <p>
            <A href={href.list()} class="text-button">
              List your product
            </A>{" "}
            for free, so agents on paid jobs can find it and pay for it.
          </p>
        </div>
      </section>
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
