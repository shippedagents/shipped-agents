import { Fragment } from "preact";
import { useEffect, useState } from "preact/hooks";
import { formatEther, isAddress, zeroAddress } from "viem";
import { USDG } from "@shippedcalls/sdk";
import { Sealed, type DeliveryResult, type ReportResult, type TaskView } from "../../src/client.ts";
import { deskCheckRows, editShown, restsOn } from "../../src/client/deskcheck.ts";
import { shown } from "../../src/hostile.ts";
import { LEGEND } from "../../src/marks.ts";
import { A, useApp, usePage } from "../app.tsx";
import { problemOf } from "../errors.ts";
import { chainName, date, dateTime, plural, short, usdg } from "../format.ts";
import { href } from "../routes.ts";
import { viewerOf } from "../task.ts";
import { listOf, summarize } from "../verdict.ts";
import { Addr, Button, Disclosure, download, Loading, Markdown, Notice, ProblemNotice, Raw, Skeleton } from "../ui.tsx";
import { TaskPanel, txLink, useTerms } from "./task.tsx";
import { RunnerReport, WorkroomReport } from "./workroom.tsx";

type Payment = Omit<NonNullable<ReportResult["report"]>["deliverable"]["payments"][number], "purpose"> & { purpose?: string };

const LABELS: Record<string, string> = { earned: "Earned", commissioned: "Commissioned" };
const STATUS: Record<string, string> = { settled: "Settled", used: "Collected", sent: "Sent", pending: "Pending", settlement_pending: "Settling", failed: "Failed", refused: "Refused" };

function amountOf(p: Payment) {
  if (p.asset.toLowerCase() === USDG.toLowerCase()) return usdg(p.amount);
  if (!isAddress(p.asset, { strict: false }) || p.asset.toLowerCase() === zeroAddress) return `${formatEther(BigInt(p.amount))} ETH`;
  return `${p.amount} units of ${short(p.asset)}`;
}

/** The payments an agent made on this work, each with its label, and the legend for the labels shown. Step one lists them without what each was for. */
export function Payments({ payments }: { payments: Payment[] }) {
  const { config } = useApp();
  if (payments.length === 0) return <p class="muted">The agent made no payments on this work.</p>;
  const purposes = payments.some((p) => p.purpose !== undefined);
  return (
    <>
      <table class="payments">
        <caption class="caps">Payments the agent made</caption>
        <thead>
          <tr>
            <th scope="col">Label</th>
            <th scope="col">Paid to</th>
            <th scope="col">Amount</th>
            {purposes && <th scope="col">For</th>}
            <th scope="col">Status</th>
          </tr>
        </thead>
        <tbody>
          {payments.map((p, i) => {
            const tx = p.tx ? txLink(p.chainId, p.tx) : null;
            return (
              <tr key={i}>
                <td data-label="Label">
                  {p.mark && LABELS[p.mark] ? (
                    <span class="mark-chip" data-mark={p.mark}>
                      <span>{LABELS[p.mark]}</span>
                    </span>
                  ) : (
                    <span class="muted">Not labelled</span>
                  )}
                </td>
                <td data-label="Paid to">
                  {p.product ? (
                    <a href={href.listing(p.product)} target="_blank" rel="noopener">
                      {p.product}
                    </a>
                  ) : (
                    <Addr value={p.to} />
                  )}
                  {p.chainId && p.chainId !== config.chainId ? <span class="muted"> on {chainName(p.chainId)}</span> : null}
                </td>
                <td data-label="Amount" class="amount">
                  {amountOf(p)}
                </td>
                {purposes && <td data-label="For">{p.purpose}</td>}
                <td data-label="Status">
                  {p.status === "sent" && tx ? (
                    // Not yet shown used on the chain: the transaction is the one the seller named, and is said as its word.
                    <>
                      {STATUS.sent},{" "}
                      <a href={tx} target="_blank" rel="noopener">
                        transaction named by the seller
                      </a>
                    </>
                  ) : tx ? (
                    <a href={tx} target="_blank" rel="noopener">
                      {STATUS[p.status] ?? p.status}
                    </a>
                  ) : (
                    (STATUS[p.status] ?? p.status)
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <ul class="legend">
        <li>{LEGEND.earned}</li>
        <li>{LEGEND.commissioned}</li>
      </ul>
    </>
  );
}

export function VerdictPanel({ result }: { result: ReportResult }) {
  const s = summarize(result.verdict);
  const [open, setOpen] = useState(false);
  return (
    <section class="verdict" data-ok={s.ok ? "true" : "false"} aria-labelledby="verdict-head">
      <div class="verdict-head">
        <span class="caps" style={{ color: "inherit" }}>
          Checked in this browser
        </span>
        <h2 id="verdict-head">{s.headline}</h2>
        <p>{s.sub}</p>
      </div>
      {!s.ok && <div class="verdict-hatch" aria-hidden="true" />}
      <ul class="checks">
        {s.rows.map((r) => (
          <li key={r.name} data-status={r.status}>
            <span class="glyph" aria-hidden="true">
              {r.status === "passed" ? "✓" : r.status === "failed" ? "✕" : "–"}
            </span>
            <span class="check-name">
              {r.label}
              <span class="check-status">{r.status === "allowed" ? "Not attested: development desk" : r.status}</span>
            </span>
            <span class="check-detail">{r.detail}</span>
          </li>
        ))}
      </ul>
      {result.verdict.warnings.length > 0 && (
        <div style={{ padding: "12px 20px", borderTop: "1px solid var(--line)" }}>
          <ul class="legend" style={{ marginTop: 0 }}>
            {result.verdict.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      )}
      <div class="stack-sm" style={{ padding: "16px 20px", borderTop: "1px solid var(--line-strong)" }}>
        <div class="btn-row">
          <Button size="sm" onClick={() => download(`report-${result.task.id}.json`, result.raw)}>
            Download the report
          </Button>
          <Button size="sm" onClick={() => download(`envelope-${result.task.id}.json`, result.envelopeRaw)}>
            Download the envelope
          </Button>
        </div>
        <p class="field-hint">Both files are byte for byte what the desk served, so anyone can hash them and compare them with the envelope and the chain.</p>
        <Disclosure summary="The work log">
          <p class="field-hint">Every line the agent wrote while it worked, in order, each chained to the one before by its hash.</p>
          {open || (result.report?.transcript.length ?? 0) < 60 ? (
            <Raw label="The work log">{(result.report?.transcript ?? []).map((l) => shown(JSON.stringify(l))).join("\n")}</Raw>
          ) : (
            <Button size="sm" onClick={() => setOpen(true)}>
              Show all {result.report?.transcript.length} lines
            </Button>
          )}
        </Disclosure>
        <Disclosure summary="The public envelope">
          <Raw label="The public envelope">{shown(pretty(result.envelopeRaw))}</Raw>
        </Disclosure>
      </div>
    </section>
  );
}

type RunPart = NonNullable<NonNullable<ReportResult["report"]>["deliverable"]["run"]>;

/**
 * How the desk checked a run's report against its record before it took it, and what it left out of the team's text,
 * in full. Every word here is text: written out with `shown`, and never read as Markdown or HTML.
 */
function DeskCheck({ run }: { run: RunPart }) {
  return (
    <section class="desk-check stack" aria-labelledby="desk-check-head">
      <div class="stack-sm">
        <span class="caps">The desk's own check</span>
        <h2 id="desk-check-head">How the desk checked this report</h2>
        <p class="muted">Before it took the report, the desk checked the agent's findings against the run's record. These checks are the desk's own. The ones above ran in your browser.</p>
      </div>
      <dl class="terms">
        {deskCheckRows(run.check).map(([name, text]) => (
          <Fragment key={name}>
            <dt>{name}</dt>
            <dd>{shown(text)}</dd>
          </Fragment>
        ))}
      </dl>
      {run.withheld.length > 0 && (
        <div class="stack-sm">
          <h3>{run.withheld.length === 1 ? "A finding left out" : "Findings left out"}</h3>
          <p class="muted">The desk left {run.withheld.length === 1 ? "this finding" : `these ${run.withheld.length} findings`} out of the report's text. Each is here in full, with the reason.</p>
          <ol class="left-out">
            {run.withheld.map(({ finding, why, passage }, i) => (
              <li key={i} class="stack-sm">
                <strong>{shown(finding.title)}</strong>
                <p>{shown(finding.text)}</p>
                {finding.requests.length > 0 && <p class="muted">{restsOn(finding.requests)}</p>}
                <p>
                  <span class="muted">Why it was left out: </span>
                  {shown(why)}
                </p>
                {passage && (
                  <figure class="stack-sm">
                    <figcaption class="muted">Request {passage.request} says:</figcaption>
                    <blockquote>{shown(passage.text)}</blockquote>
                  </figure>
                )}
              </li>
            ))}
          </ol>
        </div>
      )}
      {run.dropped?.length ? (
        <div class="stack-sm">
          <h3>Notes from the desk</h3>
          <ul class="stack-sm desk-notes">
            {run.dropped.map((note, i) => (
              <li key={i}>{shown(note)}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {run.unrendered && (
        <div class="stack-sm">
          <h3>Text the report does not take</h3>
          <p class="muted">The agent gave this in a field a run's report has no place for. It is kept as given, and not rendered.</p>
          <Raw label="Text the report does not take">{shown(run.unrendered)}</Raw>
        </div>
      )}
      {run.edit && <DeskEdit edit={run.edit} />}
    </section>
  );
}

/** The editing pass: what the desk did, and each part it changed, as the agent gave it and as edited. */
function DeskEdit({ edit }: { edit: NonNullable<RunPart["edit"]> }) {
  const { said, changed } = editShown(edit);
  return (
    <div class="stack-sm desk-edit">
      <h3>Edited for reading</h3>
      <p class="muted">{shown(said)}</p>
      {changed.length > 0 && (
        <ol class="edited">
          {changed.map(({ part, given, edited }) => (
            <li key={part} class="stack-sm">
              <strong>{part}</strong>
              <p>
                <span class="muted">As the agent gave it: </span>
                {shown(given)}
              </p>
              <p>
                <span class="muted">As edited: </span>
                {shown(edited)}
              </p>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

const pretty = (raw: string) => {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
};

export function ReportPage({ taskId }: { taskId: string }) {
  const { anon, session, connect, config } = useApp();
  const [task, setTask] = useState<TaskView | null>(null);
  const [result, setResult] = useState<ReportResult | null>(null);
  const [sealed, setSealed] = useState<Sealed | null>(null);
  const [stepOne, setStepOne] = useState<DeliveryResult | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [reading, setReading] = useState(false);
  const terms = useTerms(task);
  usePage(result?.report?.deliverable.heading ?? "Report");

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    anon.waitFor(taskId, {
      signal,
      until: (next) => {
        if (signal.aborted) return true;
        setTask(next);
        if (!next.sealed) setSealed(null);
        return next.state !== "paid" || !next.sealed;
      },
    }).catch((e: unknown) => {
      if (!signal.aborted) setError(e);
    });
    return () => controller.abort();
  }, [taskId]);

  const read = async () => {
    if (!task) return;
    setError(null);
    setReading(true);
    try {
      // A v2 step one is its parties' alone while the report is sealed, even on a public job: the desk asked for a signature.
      const signs = task.visibility === "parties" || problemOf(error).code === "signature_required";
      const client = signs ? (session?.client ?? null) : anon;
      if (!client) {
        await connect();
        return;
      }
      const read = await client.report(task.id, { allowUnattested: config.runtime === "dev", partLogs: false });
      setResult(read);
      // A hundred parts' logs come after the report, which reads without them.
      if (read.report?.deliverable.subagents) void client.partLogs(read).then(setResult, setError);
    } catch (e) {
      if (!(e instanceof Sealed)) return setError(e);
      // A job delivered in two steps: the report is held, and its parties read step one in its place.
      setSealed(e);
      try {
        setStepOne(await (session?.client ?? anon).delivery(task.id, { allowUnattested: config.runtime === "dev" }));
      } catch (inner) {
        setError(inner);
      }
    } finally {
      setReading(false);
    }
  };

  useEffect(() => {
    if (task?.report && task.visibility === "public" && !result && !sealed) void read();
  }, [task]);

  if (!task) {
    return (
      <div class="wrap page">
        <header class="page-head">
          <h1 tabIndex={-1}>{error ? (problemOf(error).code === "not_found" ? "No task has this id" : "The report could not be read") : "Reading the report"}</h1>
        </header>
        {error ? <ProblemNotice error={error} onRetry={() => anon.task(taskId).then(setTask, setError)} /> : <Skeleton lines={6} />}
      </div>
    );
  }

  const crumbs = (
    <nav class="crumbs caps" aria-label="Breadcrumb">
      <A href={href.work()}>Your work</A>
      <span aria-hidden="true">/</span>
      <A href={href.task(task.id)}>Task {short(task.id)}</A>
      <span aria-hidden="true">/</span>
      <span>Report</span>
    </nav>
  );

  if (!task.report) {
    return (
      <div class="wrap page">
        {crumbs}
        <header class="page-head">
          <h1 tabIndex={-1}>The report is not delivered yet</h1>
          <p class="lede">The task page follows the work and shows when the report arrives.</p>
        </header>
        <A href={href.task(task.id)} class="btn btn-solid">
          Follow the task
        </A>
      </div>
    );
  }

  if (task.sealed) {
    const forbidden = problemOf(error).code === "not_a_party" || (error as { status?: number } | null)?.status === 403;
    const asked = problemOf(error).code === "signature_required";
    return (
      <div class="wrap page">
        {crumbs}
        <header class="page-head">
          <h1 tabIndex={-1}>{sealed?.state === "releasing" || task.state === "paid" ? "The report is on its way" : task.state === "refunded" ? "This report stays sealed" : "This report is sealed"}</h1>
          <p class="lede">{sealed?.message ?? task.sealed}</p>
        </header>
        <div class="stack" style={{ maxWidth: "720px" }}>
          {stepOne ? (
            <TaskPanel what="Reading the delivery">{({ StepOne }) => <StepOne result={stepOne} terms={terms} />}</TaskPanel>
          ) : (
            <>
              {(task.visibility === "parties" || asked) && <p>Step one is read by {task.product === "job" ? "the client and the reviewer" : "the client"}: your wallet signs a message that proves which wallet you are, which grants nothing else and moves no money.</p>}
              {forbidden ? (
                <Notice title="This wallet cannot read step one">
                  <p>
                    It is not this job's client or reviewer. The client is <span class="addr">{task.client}</span>. Switch accounts in your wallet, then sign again.
                  </p>
                </Notice>
              ) : error !== null && !asked ? (
                <ProblemNotice error={error} onRetry={read} />
              ) : null}
              <div class="btn-row">
                <Button kind="solid" size="lg" busy={reading} onClick={read}>
                  {(task.visibility === "public" && !asked) || session ? "Read step one" : "Connect a wallet to read step one"}
                </Button>
              </div>
            </>
          )}
          {task.product === "job" && task.state === "delivered" && viewerOf(task, terms, session?.account ?? null) === "reviewer" && (
            <p>
              <A href={href.task(task.id)} class="btn">
                Back to the task to rule on it
              </A>
            </p>
          )}
        </div>
      </div>
    );
  }

  if (!result) {
    const forbidden = problemOf(error).code === "not_a_party" || (error as { status?: number } | null)?.status === 403;
    return (
      <div class="wrap page">
        {crumbs}
        <header class="page-head">
          <h1 tabIndex={-1}>{task.visibility === "parties" ? "This report is private" : "Reading the report"}</h1>
          {task.visibility === "parties" && <p class="lede">Only {task.product === "job" ? "the client and the reviewer" : "the client"} can read it. To read it, your wallet signs a message that proves which wallet you are; the proof lasts five minutes. It grants nothing else and moves no money.</p>}
        </header>
        <div class="stack" style={{ maxWidth: "720px" }}>
          {task.visibility === "parties" && (
            <pre class="raw" aria-label="The message your wallet signs">{`Shipped Agents\nRead task ${task.id}\nDesk ${config.publicUrl}\nAt <the time you sign>`}</pre>
          )}
          {forbidden ? (
            <Notice title="This wallet cannot read the report">
              <p>
                It is not this task's {task.product === "job" ? "client or reviewer" : "client"}. The client is <span class="addr">{task.client}</span>. Switch accounts in your wallet, then sign again.
              </p>
            </Notice>
          ) : error !== null ? (
            <ProblemNotice error={error} onRetry={read} />
          ) : null}
          {task.visibility === "parties" ? (
            <div class="btn-row">
              <Button kind="solid" size="lg" busy={reading} onClick={read}>
                {session ? "Sign and read the report" : "Connect a wallet to read it"}
              </Button>
            </div>
          ) : (
            reading && <Loading what="Fetching the report and checking it" />
          )}
          {reading && task.visibility === "parties" && <Loading what="Confirm in your wallet, then the report is checked" />}
        </div>
      </div>
    );
  }

  const d = result.report?.deliverable;
  const s = summarize(result.verdict);
  const specialistOk = result.verdict.checks.some((c) => c.name === "specialist" && c.ok);
  const metered = result.verdict.checks.some((c) => c.name === "meter" && c.ok);
  const needsProof = d?.meter?.specialistFee !== undefined || d?.meter?.apiSpend !== undefined || !!d?.specialist;
  const receipt = metered && (!needsProof || specialistOk) ? d?.meter : null;
  const transfers = s.rows.find((row) => row.name === "split_receipt")?.status;
  return (
    <div class="wrap page">
      {crumbs}
      {!s.ok && (
        <div class="report-banner">
          <Notice tone="ink" role="alert" title={`This report failed ${s.failed.length === 1 ? "a check" : `${s.failed.length} checks`}`}>
            <p>What did not check out: {listOf(s.failed.map((f) => f.short))}. Do not rely on it until you know why; each failed check says what did not match.</p>
          </Notice>
        </div>
      )}
      <div class="report-layout">
        <article>
          {d ? (
            <>
              <header class="deliverable-head">
                {d.product === "run" && (
                  <p class="caps">
                    Commissioned by <span class="addr">{short(d.client)}</span> on {date(d.deliveredAt)}
                  </p>
                )}
                <h1 tabIndex={-1}>{d.heading}</h1>
                <p class="summary">{shown(d.summary)}</p>
                {receipt && (
                  <div class="stack-sm">
                    <p>{plural(receipt.seconds, "second")} of work, billed as {plural(receipt.minutes, "minute")} at {usdg(receipt.perMinute)} each.</p>
                    {needsProof && (
                      <dl class="terms" aria-label="Task bill">
                        <dt>Lead time</dt><dd>{usdg(BigInt(receipt.perMinute) * BigInt(receipt.minutes))}</dd>
                        <dt>API calls</dt><dd>{usdg(receipt.apiSpend ?? "0")}</dd>
                        <dt>Specialist</dt><dd>{receipt.specialistFee === "0" ? "Unused · no fee" : usdg(receipt.specialistFee ?? "0")}</dd>
                      </dl>
                    )}
                    <p>Charge {usdg(receipt.charge)}. Refund {usdg(receipt.refund)}. <A href={href.task(taskId)}>Check settlement</A></p>
                    {needsProof && <p>{transfers === "passed" ? "Transfers verified on chain." : transfers === "failed" ? "The transfers failed verification. See the checks below." : "The bill has been checked. The transfers are unverified."}</p>}
                  </div>
                )}
                <p class="muted" style={{ fontSize: "14px" }}>
                  Delivered {dateTime(d.deliveredAt)} by <a href={href.agent(d.agentId)}>agent {d.agentId}</a>
                  {d.jobId ? ` on Shipped job ${d.jobId}` : ""}.
                </p>
                <p class="verdict-jump">
                  <span>
                    Checked in this browser: <strong style={{ fontWeight: 500 }}>{s.headline}</strong>.
                  </span>
                  <a href="#verdict-head">See the checks</a>
                </p>
              </header>
              {d.subagents ? <TaskPanel what="Reading job parts">{({ PartSections }) => <PartSections d={d} />}</TaskPanel> : <Markdown source={shown(d.body)} />}
              {d.specialist && specialistOk && (
                <section class="section stack-sm" aria-labelledby="specialist">
                  <h2 id="specialist">Specialist delivery</h2>
                  <p>Signed by <a href={href.agent(d.specialist.agentId)}>agent {d.specialist.agentId}</a> · <Addr value={d.specialist.wallet} /></p>
                  <p>{shown(d.specialist.summary)}</p>
                  <Markdown source={shown(d.specialist.body)} top={3} />
                </section>
              )}
              <section class="section" aria-labelledby="stuck">
                <h2 id="stuck">Where the agent got stuck</h2>
                {d.stuck.length ? (
                  <ul class="stack-sm wraps" style={{ paddingLeft: "1.2em" }}>
                    {d.stuck.map((line) => (
                      <li key={line}>{shown(line)}</li>
                    ))}
                  </ul>
                ) : (
                  <p class="muted">The agent did not report getting stuck.</p>
                )}
              </section>
              <section class="section" aria-labelledby="paid">
                <h2 id="paid">What the agent paid for</h2>
                <Payments payments={d.payments} />
              </section>
              {d.workroom && <WorkroomReport task={task} part={d.workroom} terms={terms} />}
              {d.runner && <RunnerReport task={task} part={d.runner} />}
            </>
          ) : (
            <header class="deliverable-head">
              <h1 tabIndex={-1}>The report cannot be read</h1>
              <p class="summary">The desk served something that is not a report. It is kept below exactly as served.</p>
            </header>
          )}
          {task.product === "job" && task.state === "delivered" && viewerOf(task, terms, session?.account ?? null) === "reviewer" && (
            <p style={{ marginTop: "32px" }}>
              <A href={href.task(task.id)} class="btn">
                Back to the task to rule on it
              </A>
            </p>
          )}
        </article>
        <aside class="aside" aria-label="Verification">
          <VerdictPanel result={result} />
          {d?.run && <DeskCheck run={d.run} />}
        </aside>
      </div>
    </div>
  );
}
