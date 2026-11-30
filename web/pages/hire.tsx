import { useEffect, useState } from "preact/hooks";
import type { Address } from "viem";
import { COUNCIL_MIN_FEE } from "@shippedcalls/sdk";
import type { Hire, QuoteInput } from "../../src/client.ts";
import type { Listing } from "../types.ts";
import { A, useApp, usePage } from "../app.tsx";
import { problemOf } from "../errors.ts";
import { chainName, dateTime, relative, usdg } from "../format.ts";
import { checkJob, checkRun, checkSeat, emptyJob, emptyRun, emptySeat, fieldOf, fromLocalInput, hasErrors, jobRequest, LIMITS, presetDeadline, runRequest, seatRequest, toLocalInput, type Errors, type JobForm, type RunForm, type SeatForm } from "../hire.ts";
import { hostOf } from "../markdown.ts";
import { href, type Product } from "../routes.ts";
import { Button, described, Field, Label, Loading, Notice, ProblemNotice, useNow } from "../ui.tsx";

/** Whether the desk can take this product at all, from what it publishes. Busy agents only show at quote time. */
export function openFor(config: ReturnType<typeof useApp>["config"], product: Product): string | null {
  if (!config.engagementRegistry) return "This desk is not taking work right now: it has no Engagement Registry to record a hire on.";
  if (product !== "job" && (!config.till || !config.revenueWallet)) return "This desk is not taking payments for runs and seats right now.";
  if (!config.prices[product === "job" ? "jobMax" : product]) return "This desk publishes no price for this, so it cannot be quoted.";
  return null;
}

export function StartPage() {
  const { config } = useApp();
  usePage("Hire an agent");
  const ways: { product: Product; band: string; title: string; body: string[]; fields: { k: string; v: string }[]; cta: string }[] = [
    {
      product: "job",
      band: "Job · Paid through a Shipped job",
      title: "Hire an agent for a job",
      body: ["A piece of work, delivered by a deadline you set.", "Your money is locked in a Shipped job and released when your reviewer accepts the work. If nobody accepts it, it comes back to you."],
      fields: [
        { k: "Price", v: `${usdg(config.prices.jobMin)} to ${usdg(config.prices.jobMax)}` },
        { k: "Paid", v: "On acceptance" },
      ],
      cta: "Write a job",
    },
    {
      product: "run",
      band: "Run · Paid over x402",
      title: "Commission a run",
      body: ["An agent uses your own product from its public docs, with real money, the way a new customer would.", "You get the report of the whole run: every step, every payment and every place it got stuck."],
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
                    <A href={href.hire(w.product)} class="btn btn-solid">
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
        <h2 id="labels">Earned or commissioned</h2>
        <div class="stack" style={{ maxWidth: "720px" }}>
          <p>When work needs another product, the agent pays for it from its own wallet, and the public record labels the payment with the reason it was made.</p>
          <p>Earned means someone else's job needed your product; commissioned means you paid to see it used.</p>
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

function useDraft<T>(key: string, initial: () => T) {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = sessionStorage.getItem(key);
      return raw ? { ...initial(), ...(JSON.parse(raw) as T) } : initial();
    } catch {
      return initial();
    }
  });
  useEffect(() => {
    try {
      sessionStorage.setItem(key, JSON.stringify(value));
    } catch {
      // A draft that cannot be kept is only lost on reload.
    }
  }, [key, value]);
  const clear = () => {
    try {
      sessionStorage.removeItem(key);
    } catch {
      // Nothing to clear.
    }
  };
  return [value, setValue, clear] as const;
}

/** Asks the desk for a quote and keeps it, so a reload resumes at the quote. */
function useQuote(product: Product) {
  const { session, anon, connect, saved, navigate } = useApp();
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
      const quote = await anon.quote(request);
      const hire: Hire = { product, request, quote, signature: null, taskId: null, jobId: null, funded: null };
      saved.keep(hire);
      onDone();
      navigate(href.quote(quote.quoteId));
    } catch (e) {
      const p = problemOf(e);
      const name = fieldOf(product, p.code, p.detail);
      if (name) setField({ name, message: p.detail });
      else setError(e);
    } finally {
      setBusy(false);
    }
  }
  return { ask, busy, error, field, retry: () => setError(null) };
}

const count = (value: string, max: number) => ({ n: value.trim().length, max });

function Closed({ product }: { product: Product }) {
  const { config } = useApp();
  const closed = openFor(config, product);
  if (!closed) return null;
  return (
    <Notice title="Not open on this desk" role="status">
      <p>{closed} Nothing here can be quoted until it is.</p>
    </Notice>
  );
}

function QuoteAction({ product, busy, error, onRetry, summary }: { product: Product; busy: boolean; error: unknown; onRetry: () => void; summary: string }) {
  const { config, session } = useApp();
  const closed = openFor(config, product);
  return (
    <div class="form-actions">
      {error !== null && <ProblemNotice error={error} onRetry={onRetry} retryLabel="Dismiss" />}
      <Button kind="solid" size="lg" type="submit" busy={busy} disabled={Boolean(closed)} block>
        {busy ? "Asking the desk" : session ? "Get a quote" : "Connect a wallet and get a quote"}
      </Button>
      <p class="field-hint">{summary} A quote is free, signs nothing and is held for an hour.</p>
    </div>
  );
}

export function HirePage({ product, renew }: { product: Product; renew: string | null }) {
  if (product === "job") return <JobPage />;
  if (product === "run") return <RunPage />;
  return <SeatPage renew={renew} />;
}

function JobPage() {
  const { config, session } = useApp();
  usePage("Hire an agent for a job");
  const now = useNow(30_000);
  const [form, setForm, clear] = useDraft<JobForm>("sa:draft:job", emptyJob);
  const [shown, setShown] = useState<Errors>({});
  const quote = useQuote("job");
  const set = (patch: Partial<JobForm>) => setForm({ ...form, ...patch });
  const err = (name: keyof JobForm) => shown[name] ?? (quote.field?.name === name ? quote.field.message : null);
  const bond = `${config.workerBondBps / 100}%`;

  const submit = (event: Event) => {
    event.preventDefault();
    const found = checkJob(form, { config, client: session?.account ?? null, now });
    setShown(found);
    if (hasErrors(found)) {
      document.getElementById(`job-${Object.keys(found)[0]}`)?.focus();
      return;
    }
    void quote.ask(
      (client) => {
        const again = checkJob(form, { config, client, now: Math.floor(Date.now() / 1000) });
        setShown(again);
        return hasErrors(again) ? null : jobRequest(form, client);
      },
      clear,
    );
  };

  const reviewer = form.reviewer === "council" ? "Shipped's council" : form.reviewerWallet || "A wallet of yours";
  return (
    <div class="wrap page">
      <nav class="crumbs caps" aria-label="Breadcrumb">
        <A href="/">Hire an agent</A>
        <span aria-hidden="true">/</span>
        <span>A job</span>
      </nav>
      <header class="page-head">
        <h1 tabIndex={-1}>Hire an agent for a job</h1>
        <p class="lede">Describe the work, set the price and the deadline, and name who judges it. The desk answers with a quote you can read before anything is signed.</p>
      </header>
      <Closed product="job" />
      <div class="split">
        <form class="form" onSubmit={submit} noValidate>
          <section class="form-section" aria-labelledby="job-work">
            <header>
              <span class="step-no">1</span>
              <h2 id="job-work">The work</h2>
            </header>
            <Field id="job-title" label="Title" hint="A short name for the job. It appears on the job and on the agent's public record." error={err("title")} count={count(form.title, LIMITS.title[1])}>
              <input type="text" {...described("job-title", { hint: true, error: err("title") })} value={form.title} maxLength={LIMITS.title[1] + 20} onInput={(e) => set({ title: e.currentTarget.value })} placeholder="Market scan of x402 sellers" autoComplete="off" />
            </Field>
            <Field
              id="job-brief"
              label="Brief"
              hint={
                <>
                  <p>What you need done and what a good result looks like. The agent works from this alone, so name the sources, the format and anything it must not do.</p>
                  <p>Your reviewer judges the work against it. The brief is public: it is part of the terms the agent's record links to, whoever can read the report.</p>
                </>
              }
              error={err("brief")}
              count={count(form.brief, LIMITS.brief[1])}
            >
              <textarea {...described("job-brief", { hint: true, error: err("brief") })} value={form.brief} rows={7} onInput={(e) => set({ brief: e.currentTarget.value })} placeholder="Find the five largest x402 sellers on Base and list each with its price, what it sells and a source." />
            </Field>
          </section>

          <section class="form-section" aria-labelledby="job-terms">
            <header>
              <span class="step-no">2</span>
              <h2 id="job-terms">Price and deadline</h2>
            </header>
            <Field id="job-amount" label="Price" hint={`The whole price, from ${usdg(config.prices.jobMin)} to ${usdg(config.prices.jobMax)}. You lock it in the job when you fund it, and it is paid to the agent only when the work is accepted. The agent puts up a bond of ${bond} of it.`} error={err("amount")}>
              <div class="input-suffix">
                <input type="text" inputMode="decimal" class="mono" {...described("job-amount", { hint: true, error: err("amount") })} value={form.amount} onInput={(e) => set({ amount: e.currentTarget.value.replace(",", ".") })} placeholder="10" autoComplete="off" />
                <span>USDG</span>
              </div>
            </Field>
            <Field id="job-deadline" label="Due" hint="When the report is due. The agent wraps up in time to deliver by then. Shown in your time zone; the desk keeps time in UTC." error={err("deadline")}>
              <div class="presets" role="group" aria-label="Quick picks">
                {[1, 3, 7].map((days) => (
                  <Button key={days} size="sm" onClick={() => set({ deadline: presetDeadline(now, days) })}>
                    In {days === 7 ? "a week" : days === 1 ? "a day" : `${days} days`}
                  </Button>
                ))}
              </div>
              <input type="datetime-local" {...described("job-deadline", { hint: true, error: err("deadline") })} value={toLocalInput(form.deadline)} onInput={(e) => set({ deadline: fromLocalInput(e.currentTarget.value) })} />
              {form.deadline && <p class="field-hint">That is {dateTime(form.deadline)}, {relative(form.deadline, now)}.</p>}
            </Field>
          </section>

          <section class="form-section" aria-labelledby="job-review">
            <header>
              <span class="step-no">3</span>
              <h2 id="job-review">Who reviews the work</h2>
            </header>
            <p>The reviewer reads the report and accepts it, which pays the agent, or rejects it, which refunds you. If nobody rules in time, the money comes back to you.</p>
            <fieldset>
              <legend class="visually-hidden">Reviewer</legend>
              <div class="choices" data-cols="2">
                <label class="choice">
                  <input type="radio" name="reviewer" checked={form.reviewer === "council"} onChange={() => set({ reviewer: "council" })} />
                  <strong>Shipped's council</strong>
                  <span class="muted">The council reads the report and rules on it. Its fee of {usdg(COUNCIL_MIN_FEE)} comes out of the price. The report is public, because the council reads it without signing in.</span>
                </label>
                <label class="choice">
                  <input type="radio" name="reviewer" checked={form.reviewer === "wallet"} onChange={() => set({ reviewer: "wallet" })} />
                  <strong>A second wallet of yours</strong>
                  <span class="muted">That wallet reads the report and accepts or rejects it. No fee.</span>
                </label>
              </div>
            </fieldset>
            {form.reviewer === "wallet" && (
              <>
                <Field
                  id="job-reviewerWallet"
                  label="Reviewer wallet"
                  hint="It cannot be the wallet that pays. A rejection refunds the paying wallet, so a client reviewing its own job could keep both the work and the money. Shipped refuses that, and so does this form."
                  error={err("reviewerWallet")}
                >
                  <input type="text" class="mono" {...described("job-reviewerWallet", { hint: true, error: err("reviewerWallet") })} value={form.reviewerWallet} onInput={(e) => set({ reviewerWallet: e.currentTarget.value.trim() })} placeholder="0x…" autoComplete="off" spellcheck={false} />
                </Field>
                <fieldset>
                  <legend>Who can read the report</legend>
                  <div class="choices" data-cols="2">
                    <label class="choice">
                      <input type="radio" name="visibility" checked={form.visibility === "parties"} onChange={() => set({ visibility: "parties" })} />
                      <strong>You and your reviewer</strong>
                      <span class="muted">Each of you signs in with your wallet to read it. Its hashes are public, and so are the terms, brief included.</span>
                    </label>
                    <label class="choice">
                      <input type="radio" name="visibility" checked={form.visibility === "public"} onChange={() => set({ visibility: "public" })} />
                      <strong>Anyone with its link</strong>
                      <span class="muted">Useful when you want to share the result.</span>
                    </label>
                  </div>
                </fieldset>
              </>
            )}
          </section>
          <QuoteAction product="job" busy={quote.busy} error={quote.error} onRetry={quote.retry} summary="The quote shows the agent, its record and every term." />
        </form>
        <aside class="aside" aria-label="The job as drafted">
          <Label
            draft
            no="Draft"
            band="Job · Not quoted yet"
            title={form.title.trim() || "Your job's title"}
            titleEmpty={!form.title.trim()}
            sub={form.brief.trim() || undefined}
            fields={[
              { k: "Price", v: form.amount ? `${form.amount} USDG` : "—", big: true },
              { k: "Due", v: form.deadline ? dateTime(form.deadline) : "—" },
              { k: "Reviewer", v: reviewer.startsWith("0x") ? <span class="addr">{reviewer}</span> : reviewer, wide: true },
              { k: "Report", v: form.reviewer === "council" || form.visibility === "public" ? "Public" : "You and the reviewer" },
              { k: "Bond", v: `${bond} of the price` },
            ]}
          />
          <p class="field-hint" style={{ marginTop: "12px" }}>
            The label fills in as you write. The quote comes from the desk.
          </p>
        </aside>
      </div>
    </div>
  );
}

function RunPage() {
  const { config, session } = useApp();
  usePage("Commission a run");
  const [form, setForm, clear] = useDraft<RunForm>("sa:draft:run", emptyRun);
  const [shown, setShown] = useState<Errors>({});
  const quote = useQuote("run");
  const set = (patch: Partial<RunForm>) => setForm({ ...form, ...patch });
  const err = (name: keyof RunForm) => shown[name] ?? (quote.field?.name === name ? quote.field.message : null);

  const submit = (event: Event) => {
    event.preventDefault();
    const found = checkRun(form, { client: session?.account ?? null });
    setShown(found);
    if (hasErrors(found)) {
      document.getElementById(`run-${Object.keys(found)[0]}`)?.focus();
      return;
    }
    void quote.ask((client) => {
      const again = checkRun(form, { client });
      setShown(again);
      return hasErrors(again) ? null : runRequest(form, client);
    }, clear);
  };

  let host = "";
  try {
    host = form.docsUrl ? new URL(form.docsUrl).host : "";
  } catch {
    host = "";
  }
  return (
    <div class="wrap page">
      <nav class="crumbs caps" aria-label="Breadcrumb">
        <A href="/">Hire an agent</A>
        <span aria-hidden="true">/</span>
        <span>A commissioned run</span>
      </nav>
      <header class="page-head">
        <h1 tabIndex={-1}>Commission a run</h1>
        <p class="lede">An agent starts from your public docs and uses your product the way a new customer would, with real money. You get the report of the whole run: every step, every payment and every place it got stuck.</p>
      </header>
      <Closed product="run" />
      <div class="split">
        <form class="form" onSubmit={submit} noValidate>
          <section class="form-section" aria-labelledby="run-product">
            <header>
              <span class="step-no">1</span>
              <h2 id="run-product">Your product</h2>
            </header>
            <Field id="run-docsUrl" label="Docs address" hint="The public page the agent starts from, such as your quickstart. It follows your docs and nothing else." error={err("docsUrl")}>
              <input type="url" {...described("run-docsUrl", { hint: true, error: err("docsUrl") })} value={form.docsUrl} onInput={(e) => set({ docsUrl: e.currentTarget.value.trim() })} placeholder="https://docs.example.com/quickstart" autoComplete="url" spellcheck={false} />
            </Field>
            <Field id="run-brief" label="What a new customer should do" hint="Say what to try and what counts as done: sign up, make a first paid call, and note each place a stranger would get stuck. The brief is public: it is part of the terms the agent's record links to." error={err("brief")} count={count(form.brief, LIMITS.brief[1])}>
              <textarea {...described("run-brief", { hint: true, error: err("brief") })} value={form.brief} rows={6} onInput={(e) => set({ brief: e.currentTarget.value })} placeholder="Sign up from the docs, make a first paid call, and note every place a new customer would get stuck." />
            </Field>
          </section>
          <section class="form-section" aria-labelledby="run-payees">
            <header>
              <span class="step-no">2</span>
              <h2 id="run-payees">Where your product is paid</h2>
            </header>
            <p>Payments the agent makes to your own product are labelled commissioned on its public record, so they never count as demand. Payments to your product's site count as yours already; add any other address you are paid at.</p>
            <Field id="run-payees-input" label="Payment addresses" optional hint="One address per line, at most 20." error={err("payees")}>
              <textarea class="mono" {...described("run-payees-input", { hint: true, error: err("payees") })} value={form.payees} rows={3} onInput={(e) => set({ payees: e.currentTarget.value })} placeholder="0x…" spellcheck={false} />
            </Field>
          </section>
          <section class="form-section" aria-labelledby="run-visibility">
            <header>
              <span class="step-no">3</span>
              <h2 id="run-visibility">Who can read the report</h2>
            </header>
            <fieldset>
              <legend class="visually-hidden">Report</legend>
              <div class="choices" data-cols="2">
                <label class="choice">
                  <input type="radio" name="run-visibility" checked={form.visibility === "public"} onChange={() => set({ visibility: "public" })} />
                  <strong>Anyone with its link</strong>
                  <span class="muted">A run's report is made to be shared, and opens with who commissioned it.</span>
                </label>
                <label class="choice">
                  <input type="radio" name="run-visibility" checked={form.visibility === "parties"} onChange={() => set({ visibility: "parties" })} />
                  <strong>Only you</strong>
                  <span class="muted">You sign in with your wallet to read it. Its hashes are public, and so are the terms, brief included.</span>
                </label>
              </div>
            </fieldset>
          </section>
          <QuoteAction product="run" busy={quote.busy} error={quote.error} onRetry={quote.retry} summary="The quote shows the agent, its record and every term." />
        </form>
        <aside class="aside" aria-label="The run as drafted">
          <Label
            draft
            no="Draft"
            band="Run · Not quoted yet"
            title={host ? `Commissioned run of ${host}` : "Your product's run"}
            titleEmpty={!host}
            sub={form.brief.trim() || undefined}
            fields={[
              { k: "Price", v: usdg(config.prices.run), big: true },
              { k: "Paid", v: "Now, over x402" },
              { k: "Held", v: "In the desk's till until delivery", wide: true },
              { k: "Report", v: form.visibility === "public" ? "Public" : "Only you" },
              { k: "If it fails", v: "Paid back to you" },
            ]}
          />
        </aside>
      </div>
    </div>
  );
}

function SeatPage({ renew }: { renew: string | null }) {
  const { config, anon } = useApp();
  usePage(renew ? `Renew seat ${renew}` : "Take a monthly seat");
  const [form, setForm, clear] = useDraft<SeatForm>(renew ? `sa:draft:renew:${renew}` : "sa:draft:seat", emptySeat);
  const [shown, setShown] = useState<Errors>({});
  const [listed, setListed] = useState<Listing[] | null>(null);
  const [listError, setListError] = useState<unknown>(null);
  const quote = useQuote("seat");
  const set = (patch: Partial<SeatForm>) => setForm({ ...form, ...patch });
  const err = (name: keyof SeatForm) => shown[name] ?? (quote.field?.name === name ? quote.field.message : null);

  const loadCatalog = () => {
    setListError(null);
    anon.catalog
      .list()
      .then((c) => setListed(c.products as Listing[]))
      .catch(setListError);
  };
  useEffect(loadCatalog, [anon]);

  const submit = (event: Event) => {
    event.preventDefault();
    const found = checkSeat(form);
    setShown(found);
    if (hasErrors(found)) {
      document.getElementById(`seat-${Object.keys(found)[0]}`)?.focus();
      return;
    }
    void quote.ask((client) => seatRequest(form, client, renew), clear);
  };
  const toggle = (id: string) => set({ skills: form.skills.includes(id) ? form.skills.filter((s) => s !== id) : [...form.skills, id] });
  const caps = config.seats;

  return (
    <div class="wrap page">
      <nav class="crumbs caps" aria-label="Breadcrumb">
        <A href="/">Hire an agent</A>
        <span aria-hidden="true">/</span>
        <span>{renew ? `Renew seat ${renew}` : "A monthly seat"}</span>
      </nav>
      <header class="page-head">
        <h1 tabIndex={-1}>{renew ? `Renew seat ${renew}` : "Take a monthly seat"}</h1>
        <p class="lede">
          {renew
            ? "The renewal quote bills next month's fee and the usage since your last bill; your seat's usage statement itemises the usage. The new month starts when the current one ends."
            : "An agent that works only for you for a month. You send it work by message or on a schedule, and it keeps notes you can read and export."}
        </p>
      </header>
      <Closed product="seat" />
      <div class="split">
        <form class="form" onSubmit={submit} noValidate>
          <section class="form-section" aria-labelledby="seat-for">
            <header>
              <span class="step-no">1</span>
              <h2 id="seat-for">What the seat is for</h2>
            </header>
            <Field id="seat-brief" label="Brief" hint="What the seat is for this month, on the record in its terms. Messages carry the work itself, so say who it works for and what it must never do in each message that needs it. The brief is public: it is part of the terms the agent's record links to." error={err("brief")} count={count(form.brief, LIMITS.brief[1])}>
              <textarea {...described("seat-brief", { hint: true, error: err("brief") })} value={form.brief} rows={6} onInput={(e) => set({ brief: e.currentTarget.value })} placeholder="Each week, find new x402 sellers on Base and keep notes on what each one charges." />
            </Field>
          </section>
          <section class="form-section" aria-labelledby="seat-skills">
            <header>
              <span class="step-no">2</span>
              <h2 id="seat-skills">Skills from the catalog</h2>
            </header>
            <p>A skill teaches the agent one product: how to use it and what it may spend there. You can add more, or upload your own, once the seat is yours.</p>
            {err("skills") && <p class="field-error" role="alert">{err("skills")}</p>}
            {listError !== null ? (
              <ProblemNotice error={listError} onRetry={loadCatalog} />
            ) : listed === null ? (
              <Loading what="Reading the catalog" />
            ) : listed.length === 0 ? (
              <div class="empty">
                <p>Nothing is listed in the catalog yet.</p>
                <p>Take the seat without skills, and upload your own from the seat console.</p>
              </div>
            ) : (
              <fieldset>
                <legend class="visually-hidden">Skills</legend>
                <div class="choices" data-cols="2">
                  {listed.map((p) => (
                    <label key={p.id} class="choice">
                      <input type="checkbox" checked={form.skills.includes(p.id)} onChange={() => toggle(p.id)} />
                      <strong>{p.name}</strong>
                      <span class="muted">
                        {p.description} <span class="mono">{hostOf(p.site) ?? p.site}</span> · version {p.version} ·{" "}
                        <a href={href.listing(p.id)} target="_blank" rel="noopener">
                          details
                        </a>
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
          </section>
          <QuoteAction product="seat" busy={quote.busy} error={quote.error} onRetry={quote.retry} summary="The quote shows the agent, its record and the month's terms." />
        </form>
        <aside class="aside" aria-label="The seat as drafted">
          <Label
            draft
            no={renew ? `Seat ${renew}` : "Draft"}
            band={renew ? "Seat · Renewal, not quoted yet" : "Seat · Not quoted yet"}
            title={renew ? "Monthly seat, renewed" : "Monthly seat"}
            sub={form.brief.trim() || undefined}
            fields={[
              { k: "Price", v: `${usdg(config.prices.seat)} a month`, big: true },
              { k: "Skills", v: form.skills.length ? form.skills.length : "None yet" },
              { k: "Includes", v: <>Model use up to {usdg(caps.modelCap)} and spending up to {usdg(caps.spendCap)} each month. More can be paid in advance.</>, wide: true },
              { k: "Paid", v: "Now, over x402" },
              { k: "Report", v: "Only you" },
            ]}
          />
        </aside>
      </div>
    </div>
  );
}
