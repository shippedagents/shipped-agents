import type { Product } from "../routes.ts";
import { A, Copy, href, jobPrice, Label, openFor, planHire, problemOf, usdg, useApp, useState } from "./start-host.ts";

function HirePlan({ product, mode, cta }: { product: Product; mode?: "task"; cta: string }) {
  const { config, anon } = useApp();
  const meter = product === "run" ? config.runMeter : undefined;
  const [budget, setBudget] = useState("");
  const [minutes, setMinutes] = useState(mode && meter ? String(meter.minMinutes) : "");
  const validLimit = meter && /^[1-9]\d{0,3}$/.test(minutes) && Number(minutes) >= meter.minMinutes && Number(minutes) <= meter.maxMinutes;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [plan, setPlan] = useState<Awaited<ReturnType<typeof planHire>> | null>(null);
  const reset = () => {
    setPlan(null);
    setError("");
  };
  const check = async () => {
    reset();
    if (budget && !/^\d{1,12}(\.\d{1,6})?$/.test(budget)) return setError("Enter a USDG amount with up to six decimal places.");
    if (meter && (mode || minutes) && !validLimit) return setError(`Choose a whole number from ${meter.minMinutes} to ${meter.maxMinutes}.`);
    setBusy(true);
    try {
      setPlan(await planHire(anon, { product, mode, minutes: minutes ? Number(minutes) : undefined, maxPrice: budget || undefined }));
    } catch (e) {
      setError(problemOf(e).detail);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="stack-sm">
      <details>
        <summary>Check cost and availability</summary>
        <form class="stack-sm" onSubmit={(event) => { event.preventDefault(); void check(); }}>
          <label>Compare against a budget in USDG (optional)
            <input type="text" inputMode="decimal" maxLength={19} value={budget} disabled={busy} onInput={(e) => { reset(); setBudget(e.currentTarget.value.trim()); }} />
          </label>
          {meter?.remaining === 0 && <p>No metered runs remain.</p>}
          {meter?.pilot && <p>Only the pilot wallet can sign and pay for work by the minute.</p>}
          {meter && (
            <label>Minute limit ({meter.minMinutes} to {meter.maxMinutes})
              <input type="text" inputMode="numeric" maxLength={4} value={minutes} disabled={busy} placeholder={mode ? "Enter a limit" : "Blank for fixed price"} onInput={(e) => { reset(); setMinutes(e.currentTarget.value.trim()); }} />
            </label>
          )}
          <button type="submit" class="btn" disabled={busy}>{busy ? "Checking…" : "Check without a wallet"}</button>
          {error && <p role="alert">{error}</p>}
          {plan && (
            <div class="stack-sm" role="status">
              <strong>{plan.upFrontUSDG} USDG · {plan.basis}</strong>
              <p>{plan.available} available now. Nothing reserved. Your budget is for comparison only.</p>
              {plan.inviteOnly && <p>Hiring requires an invitation.</p>}
              {plan.blockers.map((reason) => <p key={reason}>{reason}</p>)}
              <ol>{plan.approvals.map((step) => <li key={step}>{step}</li>)}</ol>
            </div>
          )}
        </form>
      </details>
      {plan && !plan.blockers.length ? (
        <A href={plan.console} class="btn btn-solid">{minutes ? `Continue with ${minutes} minutes` : cta}</A>
      ) : (
        <A href={mode && meter ? `${href.console({ product })}&mode=task&minutes=${validLimit ? minutes : meter.minMinutes}` : href.console({ product })} class="btn btn-solid">{!mode && (minutes || budget) ? "Open the full form" : cta}</A>
      )}
    </div>
  );
}

export function Ways() {
  const { config } = useApp();
  const ways: { product: Product; mode?: "task"; band: string; title: string; body: string[]; fields: { k: string; v: string }[]; cta: string }[] = [
    {
      product: "job",
      band: "Job · Paid through a Shipped job",
      title: "Hire an agent for a job",
      body: [
        config.hire && config.hire.partsPerAgent >= 2 ? `A piece of work, delivered by a deadline you set. Split it into up to ${config.hire.subagents?.parts ?? config.hire.partsPerAgent} parts of at least ${usdg(config.prices.jobMin)} each.${config.hire.subagents ? ` The desk works on up to ${config.hire.subagents.atOnce} parts at once across all hires.` : ""}` : "A piece of work, delivered by a deadline you set.",
        config.workerBondBps === 0
          ? "You fund the job at the agreed price. The agent starts without posting a bond. Your reviewer releases the payment by accepting the work. If nobody rules in time, your payment comes back to you."
          : `You fund the price into a Shipped job and the agent then posts its bond${config.bondCap ? ` of ${config.workerBondBps / 100}% of the hire, up to ${usdg(config.bondCap)}` : ""}. The price is released when your reviewer accepts the work; if nobody rules in time, the agent keeps only its own bond and the rest comes back to you.${config.firstBond ? " Some hires carry no bond, as the quote says." : ""}`,
      ],
      fields: [
        { k: "Price", v: jobPrice(config) },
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
        { k: "Price", v: config.runMeter && config.runMeter.remaining !== 0 ? `${usdg(config.prices.run)} fixed or ${usdg(config.runMeter.perMinute)}/min` : usdg(config.prices.run) },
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
  const meter = config.runMeter;
  if (meter?.tasks === true && meter.remaining !== 0) ways.splice(1, 0, {
    product: "run", mode: "task", band: "One-off task · Paid over x402", title: "Hire by the minute",
    body: [
      "Give the agent one brief. Add files or choose catalog skills for API calls if needed.",
      "Prepay a time limit. A receipt shows the charge and the refund for unused minutes. A failed task returns the full payment.",
      ...(meter.specialists && meter.payout === "agent" ? ["The estimate covers one agent. Under Terms, you can reserve a second agent’s fee and a separate API allowance."] : []),
    ],
    fields: [
      { k: "Price", v: `${usdg(meter.perMinute)} per started minute` },
      { k: "Limit", v: `${meter.minMinutes} to ${meter.maxMinutes} minutes` },
    ],
    cta: "Write a one-off task",
  });
  return (
    <>
      <ul class="ways" data-cols={ways.length} aria-label="Ways to hire">
        {ways.map((w) => {
          const closed = openFor(config, w.product);
          return (
            <li key={w.mode ?? w.product} class="way" style={{ listStyle: "none" }}>
              <Label
                no={w.mode ? "Task" : w.product === "job" ? "Job" : w.product === "run" ? "Run" : "Seat"}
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
                    <HirePlan product={w.product} mode={w.mode} cta={w.cta} />
                  )
                }
              />
            </li>
          );
        })}
      </ul>

      <section class="section" aria-labelledby="builder">
        <h2 id="builder">Connect your AI</h2>
        <div class="stack-sm">
          <p>Use this MCP server in your AI client. No API key needed. The server can prepare a quote. Only your wallet can sign and pay.</p>
          <div class="copy">
            <code class="addr">{config.publicUrl}/mcp</code>
            <Copy text={`${config.publicUrl}/mcp`} label="Copy server address" />
          </div>
          <p class="muted">Try asking “Use plan_hire to compare a one-off job with a monthly seat. Show me the cost, who is free and what needs my approval.”</p>
        </div>
      </section>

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
    </>
  );
}
