import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { Hire, Progress, ShippedAgents, Step } from "../../src/client.ts";
import { formatUsdg, MARGIN } from "../../src/client/checks.ts";
import { refundTerms } from "../../src/client/endings.ts";
import { useApp } from "../app.tsx";
import { InviteNotice, useInviteGate } from "../invite.tsx";
import { isDeclined, problemOf } from "../errors.ts";
import { chainName, dateTime, short, span, usdg } from "../format.ts";
import { href } from "../routes.ts";
import { quoteLeft } from "../task.ts";
import { listOf } from "../verdict.ts";
import { Addr, Button, Disclosure, Loading, Notice, ProblemNotice, Raw, useNow, type LabelField } from "../ui.tsx";
import { shown as withWords, type Shown } from "../types.ts";
import { filesFor, namesOf, unheld, type InputFile } from "../workroom.ts";
import { forgetSecrets, secretNames, secretsFor, unheldSecrets } from "../runner.ts";
import { ReenterSecrets, Repick, roomFields, secretsStep, sendStep } from "./workroom.tsx";

// One hire from its quote to the task: the terms in words, what the wallet will be asked, the checks, the review of
// what is signed and paid, signing, paying or funding, and resuming after a reload. The quote page and the console's
// last step both run it, so a hire goes the same way from either.

export type Phase = "terms" | "checking" | "review" | "signing" | "error";
type Terms = Hire["quote"]["terms"];
export type HireResult = Awaited<ReturnType<ShippedAgents["hireJob"]>>;

export const productWord = (p: Terms["product"]) => (p === "job" ? "Job" : p === "run" ? "Run" : "Seat");

/**
 * The quote's terms in the order the wallet asks for them: the engagement's fields as its typed data lists them, then
 * the money, then the rest of the terms. The quote page, the console's review and the receipt read the same list.
 */
export function termsFields(quote: Pick<Hire["quote"], "terms" | "private" | "termsHash" | "termsURI" | "typedData" | "notices">): LabelField[] {
  const { termsHash, termsURI } = quote;
  const terms = withWords(quote.terms, quote.private);
  const message = quote.typedData.message;
  // A start of 0 is the moment the registry records the engagement.
  const at = (value: string | undefined) => (value === "0" ? "When the engagement is recorded" : value && /^\d+$/.test(value) ? dateTime(Number(value)) : "Not set");
  const fields: LabelField[] = [
    {
      k: "Agent",
      v: (
        <a href={href.agent(terms.agentId)} target="_blank" rel="noopener">
          Agent {terms.agentId}'s record
        </a>
      ),
    },
    { k: "Your wallet", v: <Addr value={terms.client} /> },
    ...(message.provider ? [{ k: "Desk", v: <Addr value={message.provider} /> }] : []),
    { k: "Starts", v: at(message.start) },
    { k: "Ends", v: at(message.end) },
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
    { k: terms.meter ? "Prepaid limit" : "Price", v: usdg(terms.price.amount), big: true },
  ];
  if (terms.product === "job" && terms.review) {
    const council = terms.review.reviewer === "council";
    fields.push(
      { k: "Due", v: terms.deadline ? dateTime(terms.deadline) : "Not set" },
      { k: "Reviewer", v: council ? "Shipped's council" : <Addr value={terms.review.reviewer} /> },
      { k: "Reviewer fee", v: BigInt(terms.review.reviewerFee) > 0n ? `${usdg(terms.review.reviewerFee)}, from the price` : "None" },
      ...(terms.review.fundBy ? [{ k: "Fund by", v: `${dateTime(terms.review.fundBy)}. The agent takes the job only if your payment lands by then.` }] : []),
      { k: "Agent's bond", v: terms.review.workerBond === "0" ? "None on this hire" : terms.review.bondAfterFunding ? `${usdg(terms.review.workerBond)}, posted by the agent once your payment is in and it starts` : usdg(terms.review.workerBond) },
      ...(terms.review.bondAfterFunding ? [{ k: "If nobody rules", v: terms.review.workerBond === "0" ? "Your payment comes back to you." : "The agent keeps only its own bond, and your payment comes back to you." }] : []),
      { k: "Review window", v: `${span(terms.review.window)} after the deadline` },
      { k: "Paid through", v: "A Shipped job you fund" },
      skillsField(terms),
    );
    const parts = quote.private?.parts;
    if (parts && parts.length > 1) {
      const list = (
        <ol>
          {parts.map((part, i) => (
            <li key={i}>
              {part.title ?? terms.title}: {usdg(part.amount)}
              {part.brief ? "" : ", from the hire's brief"}
            </li>
          ))}
        </ol>
      );
      if (quote.private?.subagents) fields.push({ k: "Worked by", v: `${parts.length} subagents, one for each part, certified by agent ${terms.agentId}`, wide: true });
      if (terms.refund) fields.push({ k: "Parts not delivered", v: refundTerms(terms.refund.feeFrom, dateTime(terms.refund.from)), wide: true });
      fields.push({
        k: `${parts.length} parts`,
        v:
          parts.length > 10 ? (
            <details class="fold">
              <summary>Every part and its share</summary>
              {list}
            </details>
          ) : (
            list
          ),
        wide: true,
      });
    }
  } else {
    fields.push({ k: "Paid through", v: "x402, into the desk's till" });
    if (terms.mode === "task") {
      const limit = terms.meter?.apiBudget;
      const specialist = terms.meter?.specialist;
      fields.push({ k: "Work", v: "One-off task" }, skillsField(terms), {
        k: "API calls", v: limit && limit !== "0" ? `Selected skills can spend up to ${usdg(limit)} in total. ${specialist ? "You prepay this separately and get unused funds back." : "Included in the minute price."}` : "Free calls only", wide: true,
      });
      if (specialist) fields.push(
        { k: "Specialist", v: <><a href={href.agent(specialist.agentId)}>Agent {specialist.agentId}</a> · <Addr value={specialist.wallet} /></>, wide: true },
        { k: "Specialist brief", v: <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{terms.specialistBrief}</span>, wide: true },
        { k: "Specialist fee", v: `${usdg(specialist.fee)} reserved. The lead can request only this brief, once. You get the fee back if unused.`, wide: true },
        { k: "Lead time limit", v: usdg(BigInt(terms.meter!.minutes) * BigInt(terms.meter!.perMinute)) },
      );
    } else if (terms.product === "run") fields.push({ k: "Docs", v: terms.docsUrl ? <span class="addr">{terms.docsUrl}</span> : "None", wide: true });
    if (terms.meter) fields.push({ k: "Time limit", v: `Up to ${terms.meter.minutes} minutes at ${usdg(terms.meter.perMinute)} per started minute. Report checks count toward the time limit but are free. Unused minutes are refunded.`, wide: true });
    if (terms.meter?.payout === "agent") fields.push({
      k: "Initial payout", v: terms.meter.specialist ? "The lead receives the time charge and API costs. The specialist receives its fee on delivery. The desk controls both wallets." : "The charge goes to the agent wallet shown below. The desk controls that wallet and may move the funds later.", wide: true,
    });
    if (terms.product === "seat") {
      fields.push({ k: "Length", v: `${terms.seatDays ?? 30} days` }, skillsField(terms));
      const bill = terms.bill;
      if (bill?.usage) fields.push({ k: "Bill", v: <>Fee {usdg(bill.fee)}, plus usage {usdg(bill.usage.due)} after top-up credit. Your usage statement itemises it.</>, wide: true });
      if (terms.caps) {
        fields.push(
          { k: "Model use a month", v: `Up to ${usdg(terms.caps.model)}` },
          { k: "Spending a month", v: `Up to ${usdg(terms.caps.spend)}` },
          { k: "Across your seats", v: terms.caps.allSeats ? `Up to ${usdg(terms.caps.allSeats)} together, in place of any you set before` : "No new cap: the one you set last, if any, holds" },
          { k: "Usage", v: "Billed on your next renewal, and itemised in the seat's usage statement. These caps bound that bill: at a cap the seat takes no new work until you top it up or its next month starts.", wide: true },
        );
      }
    }
  }
  fields.push(...roomFields(terms));
  for (const notice of quote.notices ?? []) fields.push({ k: "Note", v: notice, wide: true });
  fields.push({ k: "Agent wallet", v: <Addr value={terms.agentWallet} /> }, { k: terms.format === "shipped-agents/terms/v1" ? "Report" : "Brief and report", v: terms.visibility === "public" ? "Public, to anyone with its link" : terms.product === "job" ? "You and your reviewer" : "Only you" });
  return fields;
}

/**
 * The catalog skills the terms name, each at the version the agent loads and with that version's skill hash. Terms from
 * before versions were named list the skills by name.
 */
function skillsField(terms: Pick<Shown, "catalog" | "skills" | "product">): LabelField {
  if (!terms.skills.length) return { k: "Skills", v: terms.product === "job" && terms.catalog ? "None: the job loads the built-in skills only" : "None" };
  if (!terms.catalog?.length) return { k: "Skills", v: terms.skills.join(", ") };
  return {
    k: "Skills",
    v: (
      <ul class="pins">
        {terms.catalog.map((p) => (
          <li key={p.id}>
            <a href={href.listing(p.id)} target="_blank" rel="noopener">
              {p.id}
            </a>{" "}
            version {p.version} <span class="muted">(skill {p.skillVersion})</span>{" "}
            <span class="addr" title={p.hash}>
              {short(p.hash)}
            </span>
          </li>
        ))}
      </ul>
    ),
    wide: true,
  };
}

/** What the wallet will be asked, in order, for each kind of hire. */
export function signSteps(terms: Shown, till: string | null, chain: string): { title: string; body: string }[] {
  const engagement = { title: "Sign the engagement", body: `An EIP-712 signature over the agent, your wallet, the desk, the dates and the terms' hash. The desk records it on the Engagement Registry on ${chain}, where it names your wallet as the client. It moves no money.` };
  const files = [secretsStep(terms.machine?.secrets ?? []), sendStep(terms.inputs ?? [])].filter((step) => step !== null);
  if (terms.product === "job") {
    const later = terms.review?.bondAfterFunding === true;
    return [
      engagement,
      ...files,
      { title: "Wait for the agent to open the job", body: later ? "The agent opens the Shipped job. This usually takes a minute. This page checks the job on chain against the terms before anything is funded." : "The agent opens the Shipped job and puts up its bond. This usually takes a minute. This page checks the job on chain against the terms before anything is funded." },
      { title: `Fund the job with ${usdg(terms.price.amount)}`, body: `Your wallet sends the funding: an approval for USDG and the funding itself. These are transactions, so they need a little ETH for gas.${later ? ` The agent then ${terms.review!.workerBond === "0" ? "starts" : `posts its ${usdg(terms.review!.workerBond)} bond, usually within a minute,`} or gives the job up and your payment is credited back.` : ""} The money stays locked until ${terms.review?.reviewer === "council" ? "Shipped's council" : "your reviewer"} accepts the work, and ${later ? "your payment comes" : "comes"} back to you if nobody does.` },
    ];
  }
  const own = terms.uploads ?? [];
  const specialist = terms.meter?.specialist;
  const reserved = specialist ? ` You also reserve ${usdg(specialist.fee)} for agent ${specialist.agentId} and ${usdg(terms.meter?.apiBudget ?? "0")} for API calls. Unused funds are returned.` : "";
  return [
    engagement,
    ...files,
    ...(own.length ? [{ title: `Send your ${own.length === 1 ? "skill" : `${own.length} skills`}`, body: `${listOf(own.map((u) => u.name))} ${own.length === 1 ? "goes" : "go"} to the desk, sealed and kept for this quote alone. The terms you sign name each by its hash, so only those files are taken. They load when the seat is recorded, and are dropped if it never is. It moves no money and asks for no signature.` }] : []),
    { title: `Sign the payment of ${usdg(terms.price.amount)}`, body: `An EIP-3009 authorization that moves exactly ${usdg(terms.price.amount)} from your wallet to the desk's till${till ? ` ${short(till)}` : ""}, once, within five minutes. You send no transaction and pay no gas. ${terms.meter ? `You pay ${usdg(terms.meter.perMinute)} for each started minute up to ${terms.meter.minutes}.${reserved} The till returns unused minutes on delivery and everything on failure. The report includes a receipt.` : terms.product === "run" ? "The till releases it to the desk when the report is delivered, and sends it back to you if the run fails." : "The till releases the month's fee to the desk in steps as the month passes. If the seat does not open, all of it comes back to you; if it ends early, the unused part of the fee does."}` },
  ];
}

export interface Flow {
  hire: Hire;
  phase: Phase;
  pending: { step: Step; resolve: (ok: boolean) => void } | null;
  log: string[];
  error: unknown;
  start: () => Promise<void>;
  answer: (ok: boolean) => void;
  /** Seconds the quote stays open, and whether a hire can still start on it. */
  left: ReturnType<typeof quoteLeft>;
  expired: boolean;
  /** The desk recorded the signature and cannot go on with it: only a new quote does. */
  spent: boolean;
  resuming: boolean;
  wrongWallet: boolean;
  /**
   * A workroom hire's files this page no longer holds and the desk does not have yet, as after a reload: picked again
   * before it goes on. Before the engagement is signed the desk cannot be asked, so that is every file the page lacks.
   */
  missing: InputFile[];
  /** The files the desk said it holds already, which the page does not ask for again. */
  atDesk: InputFile[];
  /** The page is asking the desk which files it holds. */
  asking: boolean;
  /** Picked again: the page reads what it holds. */
  repicked: () => void;
  /** The files are on their way to the desk. */
  sending: boolean;
  /**
   * A runner hire's test secrets this page holds no value for and the desk does not have yet, as after a reload: entered
   * again before it goes on. Before the engagement is signed, every secret the page lacks.
   */
  secretsMissing: string[];
  /** The test secrets the desk said it holds already, which the page does not ask for again. */
  secretsAtDesk: string[];
  /** The page is asking the desk which test secrets it holds. */
  askingSecrets: boolean;
  /** The test secrets are on their way to the desk. */
  sendingSecrets: boolean;
}

/**
 * Runs the hire for a saved quote. `onDone` gets the finished hire and its task; without it the page hands over to the
 * task page, as it always has.
 */
export function useHireFlow(initial: Hire, { onDone, onChange, beforePay }: { onDone?: (result: HireResult) => void; onChange?: (hire: Hire, phase: Phase, error: unknown) => void; beforePay?: (hire: Hire) => Promise<void> } = {}): Flow {
  const { saved, session, anon, onChain, connect, navigate, onConfirm } = useApp();
  const [hire, setHire] = useState<Hire>(initial);
  const [phase, setPhase] = useState<Phase>("terms");
  const [pending, setPending] = useState<Flow["pending"]>(null);
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [step, setStep] = useState<Progress["step"] | null>(null);
  const [, setPicked] = useState(0);
  const [desk, setDesk] = useState<{ signature: string; held: string[] } | null>(null);
  const [deskSecrets, setDeskSecrets] = useState<{ signature: string; held: string[] } | null>(null);
  const flow = useRef<AbortController | null>(null);
  const now = useNow();

  useEffect(() => setHire(initial), [initial.quote.quoteId]);
  useEffect(() => onChange?.(hire, phase, error), [hire, phase, error]);

  // An account or chain change in the middle of a flow stops it: the next signature would come from somewhere else.
  useEffect(() => {
    if (!flow.current) return;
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

  const terms = withWords(hire.quote.terms, hire.quote.private);
  const left = quoteLeft(terms.validUntil, now, MARGIN[terms.product]);
  const spent = Boolean(hire.signature) && error !== null && problemOf(error).kind === "expired";
  const inputs = terms.inputs ?? [];
  // Once the task is recorded, the files are with the desk and the hire needs them no more.
  const lacking = hire.taskId ? [] : unheld(inputs);
  // With the signature, the desk says which files it has, and only the rest are picked again.
  const ask = hire.signature && lacking.length > 0 ? hire.signature : null;
  useEffect(() => {
    if (!ask || desk?.signature === ask) return;
    let live = true;
    anon.heldInputs(hire.quote.quoteId, ask).then(
      (list) => live && setDesk({ signature: ask, held: list.filter((f) => f.received).map((f) => f.name) }),
      // A desk that cannot say is sent every file again; it takes each once.
      () => live && setDesk({ signature: ask, held: [] }),
    );
    return () => {
      live = false;
    };
  }, [hire.quote.quoteId, ask]);
  const asking = ask !== null && desk?.signature !== ask;
  const atDesk = desk !== null && desk.signature === hire.signature ? inputs.filter((f) => desk.held.includes(f.name)) : [];
  const missing = asking ? [] : lacking.filter((f) => !atDesk.includes(f));
  const named = terms.machine?.secrets ?? [];
  // The same for a runner hire's test secrets, whose values the page holds only while it is open.
  const unvalued = hire.taskId ? [] : unheldSecrets(named);
  const askSecrets = hire.signature && unvalued.length > 0 ? hire.signature : null;
  useEffect(() => {
    if (!askSecrets || deskSecrets?.signature === askSecrets) return;
    let live = true;
    anon.heldSecrets(hire.quote.quoteId, askSecrets).then(
      (list) => live && setDeskSecrets({ signature: askSecrets, held: list.filter((s) => s.received).map((s) => s.name) }),
      // A desk that cannot say is sent every secret again; it keeps the last of each.
      () => live && setDeskSecrets({ signature: askSecrets, held: [] }),
    );
    return () => {
      live = false;
    };
  }, [hire.quote.quoteId, askSecrets]);
  const askingSecrets = askSecrets !== null && deskSecrets?.signature !== askSecrets;
  const secretsAtDesk = deskSecrets !== null && deskSecrets.signature === hire.signature ? named.filter((name) => deskSecrets.held.includes(name)) : [];
  const secretsMissing = askingSecrets ? [] : unvalued.filter((name) => !secretsAtDesk.includes(name));

  async function start() {
    if (!session) {
      await connect();
      return;
    }
    if (missing.length || asking || secretsMissing.length || askingSecrets) return;
    setError(null);
    setStep(null);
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
      setStep(p.step);
      if (p.hire?.taskId) saved.note({ kind: "task", id: p.hire.taskId, product: terms.product, title: terms.title, at: Math.floor(Date.now() / 1000) });
      setLog((l) => [...l, p.detail]);
    };
    try {
      const options = { resume: hire, onProgress, signal: controller.signal, ...(inputs.length ? { files: filesFor(inputs) } : {}), ...(named.length ? { secrets: secretsFor(named) } : {}) };
      const request = hire.request;
      const result =
        request.product === "job"
          ? await session.client.hireJob(request, options)
          : request.product === "run"
            ? await session.client.commissionRun(request, { ...options, maxPrice: formatUsdg(BigInt(terms.price.amount)) })
            : await session.client.takeSeat(request, { ...options, maxPrice: formatUsdg(BigInt(terms.price.amount)), ...(beforePay ? { beforePay } : {}) });
      // The desk holds every test secret once the hire is recorded, so this page lets go of the values.
      forgetSecrets(named);
      saved.keep(result.hire);
      setHire({ ...result.hire });
      saved.note({ kind: "task", id: result.task.id, product: terms.product, title: terms.title, at: Math.floor(Date.now() / 1000) });
      if (terms.product === "seat") saved.note({ kind: "seat", id: result.task.agentId, product: "seat", title: `Seat ${result.task.agentId}`, at: Math.floor(Date.now() / 1000) });
      if (onDone) onDone(result);
      else navigate(href.task(result.task.id), { replace: true });
    } catch (e) {
      if (controller.signal.aborted) return;
      if (problemOf(e).code === "not_opened") saved.forget(hire.quote.quoteId);
      setError(e);
      setPhase(isDeclined(e) ? "terms" : "error");
    } finally {
      off();
      setPending(null);
      setStep(null);
      if (flow.current === controller) flow.current = null;
    }
  }

  const answer = (ok: boolean) => {
    pending?.resolve(ok);
    setPending(null);
    setPhase(ok ? "signing" : "terms");
  };

  return {
    hire,
    phase,
    pending,
    log,
    error,
    start,
    answer,
    left,
    expired: !hire.signature && !left.open,
    spent,
    resuming: Boolean(hire.signature) && !hire.taskId && !spent,
    wrongWallet: Boolean(session && session.account !== hire.request.client),
    missing,
    atDesk,
    asking,
    repicked: () => setPicked((n) => n + 1),
    sending: step === "uploading",
    secretsMissing,
    secretsAtDesk,
    askingSecrets,
    sendingSecrets: step === "secrets",
  };
}

/**
 * The flow as the reader sees it: a notice for anything in the way, the steps the wallet will be asked for, and the
 * review once the checks pass. `onAskAgain` reopens the build behind the quote.
 */
export function HireFlowBody({ flow, onAskAgain, onEdit = onAskAgain, headingLevel = 2, refusal }: { flow: Flow; onAskAgain: () => void; onEdit?: () => void; headingLevel?: 2 | 3; refusal?: (error: unknown, retry: () => void) => ComponentChildren }) {
  const { wallet, onChain, config, connect, wallets, settings } = useApp();
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState<unknown>(null);
  const { hire, phase, pending, log, error, start, answer, expired, spent, resuming, wrongWallet, missing, atDesk, asking, repicked, sending, secretsMissing, secretsAtDesk, askingSecrets, sendingSecrets } = flow;
  const terms = withWords(hire.quote.terms, hire.quote.private);
  const steps = signSteps(terms, config.till ?? null, chainName(config.chainId));
  const changed = error instanceof Error && (error.message === "account_changed" || error.message === "chain_changed");
  const shown = switchError ?? error;

  return (
    <div class="stack">
      {changed && (
        <Notice tone="ink" role="alert" title={(error as Error).message === "account_changed" ? "Your wallet changed accounts" : "Your wallet changed chains"}>
          <p>
            The hire stopped before the next signature. This quote is for <span class="addr">{hire.request.client}</span> on {chainName(config.chainId)}. Switch back to continue; what was signed so far is kept.
          </p>
        </Notice>
      )}
      {!changed && shown !== null && phase !== "review" && (refusal?.(shown, start) ?? <ProblemNotice error={shown} onRetry={problemOf(shown).kind === "expired" ? onAskAgain : start} retryLabel={problemOf(shown).kind === "expired" ? "Ask again" : "Try again"} />)}

      {phase === "review" && pending ? (
        <ReviewStep hire={hire} step={pending.step} steps={steps} onAnswer={answer} headingLevel={headingLevel} />
      ) : phase === "checking" || phase === "signing" ? (
        <section class="stack" aria-live="polite">
          <Notice tone="gold" title={phase === "checking" ? "Checking the quote" : sending ? "Sending your files" : sendingSecrets ? "Sending your test secrets" : "Waiting on your wallet and the desk"}>
            <p>{phase === "checking" ? "The quote is checked against what you asked for, the terms the desk serves and the desk's published settings." : sending ? "Keep this page open until every file is sent. If it closes, open the quote again: it asks only for the files the desk does not have yet." : sendingSecrets ? "Keep this page open until every test secret is sent. If it closes, open the quote again: it asks only for the secrets the desk does not have yet." : "Confirm each request in your wallet. Keep this page open; if it closes, open the quote again and it continues."}</p>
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
            <Notice title="This quote has expired" actions={<Button kind="solid" onClick={onAskAgain}>Ask again with the same details</Button>}>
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
                It names <span class="addr">{hire.request.client}</span> as the client, and your wallet is using <span class="addr">{wallet.account}</span>. Switch accounts in your wallet, or ask for a new quote from this one.
              </p>
            </Notice>
          ) : !onChain ? (
            <Notice
              title={`Your wallet is on ${wallet.chainId ? chainName(wallet.chainId) : "another chain"}`}
              actions={
                <Button kind="solid" busy={switching} onClick={async () => {
                  setSwitching(true);
                  setSwitchError(null);
                  await wallets.switchTo(config.chainId, settings.rpc).catch(setSwitchError);
                  setSwitching(false);
                }}>
                  Switch to {chainName(config.chainId)}
                </Button>
              }
            >
              <p>Signing happens on {chainName(config.chainId)}, chain {config.chainId}. If your wallet does not know it yet, it asks to add it with the public RPC.</p>
            </Notice>
          ) : null}
          {!expired && !spent && asking && <Loading what="Checking which of your files the desk has" />}
          {!expired && !spent && missing.length > 0 && <Repick listed={terms.inputs ?? []} missing={missing} atDesk={atDesk} onPicked={repicked} />}
          {!expired && !spent && askingSecrets && <Loading what="Checking which of your test secrets the desk has" />}
          {!expired && !spent && secretsMissing.length > 0 && <ReenterSecrets missing={secretsMissing} atDesk={secretsAtDesk} onEntered={repicked} />}
          {headingLevel === 2 ? <h2 class="visually-hidden">What happens next</h2> : <h3 class="visually-hidden">What happens next</h3>}
          <ol class="sign-steps">
            {steps.map((s, i) => (
              <li key={s.title} data-state={hire.signature && i === 0 ? "done" : undefined}>
                <strong>{s.title}</strong>
                <p>{s.body}</p>
              </li>
            ))}
          </ol>
          {!spent && (
            <>
              <div class="btn-row">
                <Button kind="solid" size="lg" onClick={start} disabled={expired || wrongWallet || (Boolean(wallet.account) && !onChain) || missing.length > 0 || asking || secretsMissing.length > 0 || askingSecrets}>
                  {!wallet.account ? "Connect wallet" : resuming ? "Continue" : "Review what you sign"}
                </Button>
                {!hire.signature && (
                  <Button kind="quiet" onClick={onEdit}>
                    Change the details
                  </Button>
                )}
              </div>
              <p class="field-hint">{missing.length > 0 ? `Pick ${namesOf(missing)} again to continue. Nothing is ${hire.signature ? "" : "signed or "}sent until you do.` : secretsMissing.length > 0 ? `Enter ${secretNames(secretsMissing)} again to continue. Nothing is ${hire.signature ? "" : "signed or "}sent until you do.` : resuming ? "Continuing sends the saved signature again; the desk recognises it and nothing is charged twice." : "Reviewing runs the checks first. Your wallet asks nothing until you choose to sign."}</p>
            </>
          )}
        </section>
      )}
    </div>
  );
}

/**
 * What a paused desk tells a hirer before anything is filled in or signed. A seat's holder renewing it is not stopped:
 * the pause takes no new work, and the month already held goes on.
 */
export function PausedNotice() {
  return (
    <Notice title="This desk is not taking new work at the moment" role="status">
      <p>Your build is kept in this browser. Ask for a quote once the desk takes work again.</p>
    </Notice>
  );
}

function ReviewStep({ hire, step, steps, onAnswer, headingLevel }: { hire: Hire; step: Step; steps: { title: string; body: string }[]; onAnswer: (ok: boolean) => void; headingLevel: 2 | 3 }) {
  const { config, invited } = useApp();
  const terms = hire.quote.terms;
  const renewing = terms.product === "seat" && Boolean(terms.renews);
  const paused = config.paused === true && !renewing;
  const gated = useInviteGate(renewing);
  const typed = JSON.stringify(hire.quote.typedData, null, 2);
  const Title = headingLevel === 2 ? "h2" : "h3";
  const Sub = headingLevel === 2 ? "h3" : "h4";
  return (
    <section class="stack" aria-labelledby="review-title">
      <Title id="review-title" class="visually-hidden" tabIndex={-1}>
        {step.title}
      </Title>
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
        <Sub>Line by line</Sub>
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
      {paused && <PausedNotice />}
      {gated && <InviteNotice />}
      <div class="btn-row">
        <Button kind="solid" size="lg" disabled={paused || (gated && invited === false)} onClick={() => onAnswer(true)}>
          {terms.product === "job" ? "Sign with your wallet" : `Sign and pay ${usdg(terms.price.amount)}`}
        </Button>
        <Button kind="quiet" onClick={() => onAnswer(false)}>
          Back to the quote
        </Button>
      </div>
    </section>
  );
}
