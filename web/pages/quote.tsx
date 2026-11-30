import { useEffect, useRef, useState } from "preact/hooks";
import type { Hire, Progress, Step } from "../../src/client.ts";
import { formatUsdg, MARGIN } from "../../src/client/checks.ts";
import { A, useApp, usePage } from "../app.tsx";
import { isDeclined, problemOf } from "../errors.ts";
import { chainName, dateTime, short, span, usdg } from "../format.ts";
import { href } from "../routes.ts";
import { quoteLeft } from "../task.ts";
import { Addr, Button, Disclosure, Label, Notice, ProblemNotice, Raw, Stamp, useNow, type LabelField } from "../ui.tsx";

type Phase = "terms" | "checking" | "review" | "signing" | "error";
type Terms = Hire["quote"]["terms"];

const productWord = (p: Terms["product"]) => (p === "job" ? "Job" : p === "run" ? "Run" : "Seat");

export function termsFields(terms: Terms, { termsHash, termsURI }: { termsHash: string; termsURI: string }): LabelField[] {
  const fields: LabelField[] = [
    { k: "Price", v: usdg(terms.price.amount), big: true },
    {
      k: "Agent",
      v: (
        <a href={href.agent(terms.agentId)} target="_blank" rel="noopener">
          Agent {terms.agentId}, its record
        </a>
      ),
    },
    { k: "Agent wallet", v: <Addr value={terms.agentWallet} /> },
  ];
  if (terms.product === "job" && terms.review) {
    const council = terms.review.reviewer === "council";
    fields.push(
      { k: "Due", v: terms.deadline ? dateTime(terms.deadline) : "—" },
      { k: "Reviewer", v: council ? "Shipped's council" : <Addr value={terms.review.reviewer} /> },
      { k: "Reviewer fee", v: BigInt(terms.review.reviewerFee) > 0n ? `${usdg(terms.review.reviewerFee)}, from the price` : "None" },
      { k: "Agent's bond", v: usdg(terms.review.workerBond) },
      { k: "Review window", v: `${span(terms.review.window)} after the deadline` },
      { k: "Paid through", v: "A Shipped job you fund" },
    );
  } else {
    fields.push({ k: "Paid through", v: "x402, into the desk's till" });
    if (terms.product === "run") fields.push({ k: "Docs", v: terms.docsUrl ? <span class="addr">{terms.docsUrl}</span> : "None", wide: true });
    if (terms.product === "seat") {
      fields.push({ k: "Length", v: `${terms.seatDays ?? 30} days` }, { k: "Skills", v: terms.skills.length ? terms.skills.join(", ") : "None" });
      const bill = terms.bill;
      if (bill?.usage) fields.push({ k: "Bill", v: <>Fee {usdg(bill.fee)}, plus usage {usdg(bill.usage.due)}: {usdg(bill.usage.charge)} charged less {usdg(bill.usage.credit)} of top-up credit</>, wide: true });
    }
  }
  fields.push(
    { k: "Report", v: terms.visibility === "public" ? "Public, to anyone with its link" : terms.product === "job" ? "You and your reviewer" : "Only you" },
    { k: "Your wallet", v: <Addr value={terms.client} /> },
    {
      k: "Terms",
      v: (
        <span class="copy">
          <a href={termsURI} target="_blank" rel="noopener" class="addr" title={termsHash}>
            {short(termsHash)}
          </a>
          <button type="button" onClick={() => void navigator.clipboard.writeText(termsHash)}>
            Copy
          </button>
        </span>
      ),
      wide: true,
    },
  );
  return fields;
}

/** What the wallet will be asked, in order, for each kind of hire. */
function signSteps(terms: Terms, till: string | null, chain: string): { title: string; body: string }[] {
  const engagement = { title: "Sign the engagement", body: `An EIP-712 signature over the agent, your wallet, the desk, the dates and the terms' hash. The desk records it on the Engagement Registry on ${chain}, where it names your wallet as the client. It moves no money.` };
  if (terms.product === "job") {
    return [
      engagement,
      { title: "Wait for the agent to open the job", body: "The agent opens the Shipped job and puts up its bond. This usually takes a minute. This page checks the job on chain against the terms before anything is funded." },
      { title: `Fund the job with ${usdg(terms.price.amount)}`, body: `Your wallet sends the funding: an approval for USDG and the funding itself. These are transactions, so they need a little ETH for gas. The money stays locked until ${terms.review?.reviewer === "council" ? "Shipped's council" : "your reviewer"} accepts the work, and comes back to you if nobody does.` },
    ];
  }
  return [
    engagement,
    { title: `Sign the payment of ${usdg(terms.price.amount)}`, body: `An EIP-3009 authorization that moves exactly ${usdg(terms.price.amount)} from your wallet to the desk's till${till ? ` ${short(till)}` : ""}, once, within five minutes. You send no transaction and pay no gas. ${terms.product === "run" ? "The till releases it to the desk when the report is delivered, and sends it back to you if the run fails." : "The till releases the month's fee to the desk in steps as the month passes. If the seat does not open, all of it comes back to you; if it ends early, the unused part of the fee does."}` },
  ];
}

export function QuotePage({ quoteId }: { quoteId: string }) {
  const app = useApp();
  const { saved, session, wallet, onChain, config, connect, wallets, settings, navigate, onConfirm } = app;
  const [hire, setHire] = useState<Hire | null>(() => saved.hire(quoteId));
  const [phase, setPhase] = useState<Phase>("terms");
  const [pending, setPending] = useState<{ step: Step; resolve: (ok: boolean) => void } | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [switching, setSwitching] = useState(false);
  const flow = useRef<AbortController | null>(null);
  const now = useNow();
  usePage(hire ? `Quote for ${hire.quote.terms.title}` : "Quote");

  useEffect(() => {
    if (hire?.taskId && phase === "terms") navigate(href.task(hire.taskId), { replace: true });
  }, [hire, phase]);

  // An account or chain change in the middle of a flow stops it: the next signature would come from somewhere else.
  useEffect(() => {
    if (!flow.current || !hire) return;
    if (session?.account !== hire.request.client || !onChain) {
      flow.current.abort(new Error("wallet_changed"));
      flow.current = null;
      pending?.resolve(false);
      setPending(null);
      setPhase("terms");
      setError(new Error(session?.account !== hire.request.client ? "account_changed" : "chain_changed"));
    }
  }, [session?.account, onChain]);

  useEffect(() => () => flow.current?.abort(new Error("left")), []);

  useEffect(() => {
    if (phase !== "review") return;
    scrollTo(0, 0);
    document.querySelector<HTMLElement>("main h1")?.focus({ preventScroll: true });
  }, [phase]);

  if (!hire) {
    return (
      <div class="wrap page">
        <header class="page-head">
          <h1 tabIndex={-1}>This quote is not in this browser</h1>
          <p class="lede">A quote is kept in the browser that asked for it, and this one has no record of quote {short(quoteId)}. Nothing was signed with it here.</p>
        </header>
        <div class="btn-row">
          <A href={href.hire("job")} class="btn btn-solid">
            Hire an agent for a job
          </A>
          <A href={href.hire("run")} class="btn">
            Commission a run
          </A>
          <A href={href.hire("seat")} class="btn">
            Take a seat
          </A>
        </div>
      </div>
    );
  }

  const { quote } = hire;
  const terms = quote.terms;
  const left = quoteLeft(terms.validUntil, now, MARGIN[terms.product]);
  const expired = !hire.signature && !left.open;
  const wrongWallet = session && session.account !== hire.request.client;
  const resuming = Boolean(hire.signature) && !hire.taskId;

  const askAgain = () => {
    // The form reopens filled in with what was asked, so asking again takes one click.
    const r = hire.request as Record<string, unknown>;
    const draft =
      r.product === "job"
        ? { title: r.title, brief: r.brief, amount: r.amount, deadline: r.deadline, reviewer: r.reviewer === "council" ? "council" : "wallet", reviewerWallet: r.reviewer === "council" ? "" : r.reviewer, visibility: r.visibility ?? "parties" }
        : r.product === "run"
          ? { docsUrl: r.docsUrl, brief: r.brief, visibility: r.visibility ?? "public", payees: ((r.ownPayees as string[] | undefined) ?? []).join("\n") }
          : { brief: r.brief, skills: r.skills ?? [] };
    try {
      sessionStorage.setItem(r.product === "seat" && r.agentId ? `sa:draft:renew:${r.agentId}` : `sa:draft:${r.product}`, JSON.stringify(draft));
    } catch {
      // The form opens empty instead.
    }
    saved.forget(quoteId);
    navigate(href.hire(terms.product, r.product === "seat" ? (r.agentId as string | undefined) : undefined));
  };

  async function start() {
    if (!session) {
      await connect();
      return;
    }
    setError(null);
    setLog([]);
    setPhase("checking");
    const controller = new AbortController();
    flow.current = controller;
    const off = onConfirm(
      (step) =>
        new Promise<boolean>((resolve) => {
          setPending({ step, resolve });
          setPhase("review");
        }),
    );
    const onProgress = (p: Progress) => {
      if (p.hire) {
        saved.keep(p.hire);
        setHire({ ...p.hire });
      }
      if (p.step === "signed") setPhase("signing");
      if (p.hire?.taskId) saved.note({ kind: "task", id: p.hire.taskId, product: terms.product, title: terms.title, at: Math.floor(Date.now() / 1000) });
      setLog((l) => [...l, p.detail]);
    };
    try {
      const options = { resume: hire!, onProgress, signal: controller.signal };
      const request = hire!.request;
      const result =
        request.product === "job"
          ? await session.client.hireJob(request, options)
          : request.product === "run"
            ? await session.client.commissionRun(request, { ...options, maxPrice: formatUsdg(BigInt(terms.price.amount)) })
            : await session.client.takeSeat(request, { ...options, maxPrice: formatUsdg(BigInt(terms.price.amount)) });
      saved.keep(result.hire);
      saved.note({ kind: "task", id: result.task.id, product: terms.product, title: terms.title, at: Math.floor(Date.now() / 1000) });
      if (terms.product === "seat") saved.note({ kind: "seat", id: result.task.agentId, product: "seat", title: `Seat ${result.task.agentId}`, at: Math.floor(Date.now() / 1000) });
      navigate(href.task(result.task.id), { replace: true });
    } catch (e) {
      if (controller.signal.aborted) return;
      setError(e);
      setPhase(isDeclined(e) ? "terms" : "error");
    } finally {
      off();
      setPending(null);
      if (flow.current === controller) flow.current = null;
    }
  }

  const answer = (ok: boolean) => {
    pending?.resolve(ok);
    setPending(null);
    setPhase(ok ? "signing" : "terms");
  };

  const steps = signSteps(terms, config.till ?? null, chainName(config.chainId));
  const changed = error instanceof Error && (error.message === "account_changed" || error.message === "chain_changed");

  return (
    <div class="wrap page">
      <nav class="crumbs caps" aria-label="Breadcrumb">
        <A href="/">Hire an agent</A>
        <span aria-hidden="true">/</span>
        <span>Quote {short(quoteId)}</span>
      </nav>
      <header class="page-head">
        <h1 tabIndex={-1}>{phase === "review" ? "Review what you sign" : resuming ? "Finish this hire" : "Your quote"}</h1>
        <p class="lede">
          {phase === "review"
            ? "Every check on the quote passed. This is what your wallet will be asked to sign and pay, in order."
            : resuming
              ? "Your signature is saved. Continue to send it, and the hire picks up where it stopped. Nothing is signed or paid twice."
              : `Agent ${terms.agentId} will take this on these terms. Read them, then review what you sign.`}
        </p>
      </header>

      <div class="split">
        <div class="stack">
          {changed && (
            <Notice tone="ink" role="alert" title={(error as Error).message === "account_changed" ? "Your wallet changed accounts" : "Your wallet changed chains"}>
              <p>
                The hire stopped before the next signature. This quote is for <span class="addr">{hire.request.client}</span> on {chainName(config.chainId)}. Switch back to continue; what was signed so far is kept.
              </p>
            </Notice>
          )}
          {!changed && error !== null && phase !== "review" && <ProblemNotice error={error} onRetry={problemOf(error).kind === "expired" ? askAgain : start} retryLabel={problemOf(error).kind === "expired" ? "Ask again" : "Try again"} />}

          {phase === "review" && pending ? (
            <ReviewStep hire={hire} step={pending.step} steps={steps} onAnswer={answer} />
          ) : phase === "checking" || phase === "signing" ? (
            <section class="stack" aria-live="polite">
              <Notice tone="gold" title={phase === "checking" ? "Checking the quote" : "Waiting on your wallet and the desk"}>
                <p>{phase === "checking" ? "The quote is checked against what you asked for, the terms the desk serves and the desk's published settings." : "Confirm each request in your wallet. Keep this page open; if it closes, open the quote again and it continues."}</p>
              </Notice>
              {log.length > 0 && (
                <ol class="progress-log">
                  {log.map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ol>
              )}
            </section>
          ) : (
            <section class="stack">
              {expired ? (
                <Notice title="This quote has expired" actions={<Button kind="solid" onClick={askAgain}>Ask again with the same details</Button>}>
                  <p>Quotes are held for an hour, and the last minutes are too close to finish a hire. Nothing was signed or charged.</p>
                </Notice>
              ) : !wallet.account ? (
                <Notice title="Connect the wallet this quote is for" actions={<Button kind="solid" onClick={() => void connect()}>Connect wallet</Button>}>
                  <p>
                    The quote names <span class="addr">{hire.request.client}</span> as the client.
                  </p>
                </Notice>
              ) : wrongWallet ? (
                <Notice title="This quote is for another wallet">
                  <p>
                    It names <span class="addr">{hire.request.client}</span> as the client, and your wallet is on <span class="addr">{wallet.account}</span>. Switch accounts in your wallet, or ask for a new quote from this one.
                  </p>
                </Notice>
              ) : !onChain ? (
                <Notice
                  title={`Your wallet is on ${wallet.chainId ? chainName(wallet.chainId) : "another chain"}`}
                  actions={
                    <Button kind="solid" busy={switching} onClick={async () => {
                      setSwitching(true);
                      await wallets.switchTo(config.chainId, settings.rpc).catch(setError);
                      setSwitching(false);
                    }}>
                      Switch to {chainName(config.chainId)}
                    </Button>
                  }
                >
                  <p>Signing happens on {chainName(config.chainId)}, chain {config.chainId}. If your wallet does not know it yet, it asks to add it with the public RPC.</p>
                </Notice>
              ) : null}
              <h2 class="visually-hidden">What happens next</h2>
              <ol class="sign-steps">
                {steps.map((s, i) => (
                  <li key={s.title} data-state={hire.signature && i === 0 ? "done" : undefined}>
                    <strong>{s.title}</strong>
                    <p>{s.body}</p>
                  </li>
                ))}
              </ol>
              <div class="btn-row">
                <Button kind="solid" size="lg" onClick={start} disabled={expired || Boolean(wrongWallet) || (Boolean(wallet.account) && !onChain)}>
                  {!wallet.account ? "Connect wallet" : resuming ? "Continue" : "Review what you sign"}
                </Button>
                {!hire.signature && (
                  <Button kind="quiet" onClick={askAgain}>
                    Change the details
                  </Button>
                )}
              </div>
              <p class="field-hint">{resuming ? "Continuing sends the saved signature again; the desk recognises it and nothing is charged twice." : "Reviewing runs the checks first. Your wallet asks nothing until you choose to sign."}</p>
            </section>
          )}
        </div>
        <aside class="aside" aria-label="The quote">
          <Label
            no={`Quote ${short(quote.quoteId)}`}
            band={`${productWord(terms.product)} · Agent ${terms.agentId}`}
            bandRight={hire.signature ? "Signed" : left.open ? `${left.words}` : "Expired"}
            title={terms.title}
            sub={terms.brief}
            fields={termsFields(terms, { termsHash: quote.termsHash, termsURI: quote.termsURI })}
            foot={<Stamp word={hire.signature ? "Signed" : left.open ? "Quoted" : "Expired"} tone={hire.signature ? "shipped" : left.open ? "live" : "plain"} />}
          />
        </aside>
      </div>
    </div>
  );
}

function ReviewStep({ hire, step, steps, onAnswer }: { hire: Hire; step: Step; steps: { title: string; body: string }[]; onAnswer: (ok: boolean) => void }) {
  const terms = hire.quote.terms;
  const typed = JSON.stringify(hire.quote.typedData, null, 2);
  return (
    <section class="stack" aria-labelledby="review-title">
      <h2 id="review-title" class="visually-hidden">
        {step.title}
      </h2>
      <Notice tone="gold" title="The quote checks out">
        <p>It matches what you asked for, the terms the desk serves at its hash, and the desk's published chain, registry, price and till.</p>
      </Notice>
      <ol class="sign-steps">
        {steps.map((s, i) => (
          <li key={s.title} data-state={i === 0 ? "now" : undefined}>
            <strong>{s.title}</strong>
            <p>{s.body}</p>
          </li>
        ))}
      </ol>
      <div class="stack-sm">
        <h3>Line by line</h3>
        <ul class="progress-log">
          {step.lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        <p class="field-hint">Leaving your wallet: {usdg(step.pays)} in all.</p>
      </div>
      <Disclosure summary="The engagement your wallet signs, as typed data">
        <p class="field-hint">The EIP-712 message your wallet shows, as the desk quoted it. The checks compared each field with the terms and the desk's published settings before this step.</p>
        <Raw label="The engagement your wallet signs, as typed data">{typed}</Raw>
      </Disclosure>
      <Disclosure summary="The terms, as the desk serves them">
        <p class="field-hint">
          The terms hash in the engagement is the keccak256 of exactly this document. It is public at its own address:{" "}
          <a href={hire.quote.termsURI} target="_blank" rel="noopener" class="addr">
            {hire.quote.termsURI}
          </a>
        </p>
        <Raw label="The terms, as the desk serves them">{JSON.stringify(terms, null, 2)}</Raw>
      </Disclosure>
      <div class="btn-row">
        <Button kind="solid" size="lg" onClick={() => onAnswer(true)}>
          {terms.product === "job" ? "Sign in your wallet" : `Sign and pay ${usdg(terms.price.amount)}`}
        </Button>
        <Button kind="quiet" onClick={() => onAnswer(false)}>
          Back to the quote
        </Button>
      </div>
    </section>
  );
}
