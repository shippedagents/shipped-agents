import { useEffect, useState } from "preact/hooks";
import { formatEther, isAddress, zeroAddress } from "viem";
import { USDG } from "@shippedcalls/sdk";
import type { ReportResult, TaskView } from "../../src/client.ts";
import { LEGEND } from "../../src/marks.ts";
import { A, useApp, usePage } from "../app.tsx";
import { problemOf } from "../errors.ts";
import { chainName, date, dateTime, short, usdg } from "../format.ts";
import { href } from "../routes.ts";
import { viewerOf } from "../task.ts";
import { listOf, summarize } from "../verdict.ts";
import { Addr, Button, Disclosure, download, Loading, Markdown, Notice, ProblemNotice, Raw, Skeleton } from "../ui.tsx";
import { txLink, useTerms } from "./task.tsx";

type Payment = NonNullable<ReportResult["report"]>["deliverable"]["payments"][number];

const LABELS: Record<string, string> = { earned: "Earned", commissioned: "Commissioned" };
const STATUS: Record<string, string> = { settled: "Settled", pending: "Pending", settlement_pending: "Settling", failed: "Failed", refused: "Refused" };

function amountOf(p: Payment) {
  if (p.asset.toLowerCase() === USDG.toLowerCase()) return usdg(p.amount);
  if (!isAddress(p.asset, { strict: false }) || p.asset.toLowerCase() === zeroAddress) return `${formatEther(BigInt(p.amount))} ETH`;
  return `${p.amount} units of ${short(p.asset)}`;
}

/** The payments an agent made on this work, each with its label, and the legend for the labels shown. */
export function Payments({ payments }: { payments: Payment[] }) {
  const { config } = useApp();
  if (payments.length === 0) return <p class="muted">The agent made no payments on this work.</p>;
  return (
    <>
      <table class="payments">
        <caption class="caps">Payments the agent made</caption>
        <thead>
          <tr>
            <th scope="col">Label</th>
            <th scope="col">Paid to</th>
            <th scope="col">Amount</th>
            <th scope="col">For</th>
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
                <td data-label="For">{p.purpose}</td>
                <td data-label="Status">{tx ? <a href={tx} target="_blank" rel="noopener">{STATUS[p.status] ?? p.status}</a> : (STATUS[p.status] ?? p.status)}</td>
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
            <Raw label="The work log">{(result.report?.transcript ?? []).map((l) => JSON.stringify(l)).join("\n")}</Raw>
          ) : (
            <Button size="sm" onClick={() => setOpen(true)}>
              Show all {result.report?.transcript.length} lines
            </Button>
          )}
        </Disclosure>
        <Disclosure summary="The public envelope">
          <Raw label="The public envelope">{pretty(result.envelopeRaw)}</Raw>
        </Disclosure>
      </div>
    </section>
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
  const [error, setError] = useState<unknown>(null);
  const [reading, setReading] = useState(false);
  const terms = useTerms(task);
  usePage(result?.report?.deliverable.heading ?? "Report");

  useEffect(() => {
    anon.task(taskId).then(setTask, setError);
  }, [taskId]);

  const read = async () => {
    if (!task) return;
    setError(null);
    setReading(true);
    try {
      const client = task.visibility === "parties" ? (session?.client ?? null) : anon;
      if (!client) {
        await connect();
        return;
      }
      setResult(await client.report(task.id, { allowUnattested: config.runtime === "dev" }));
    } catch (e) {
      setError(e);
    } finally {
      setReading(false);
    }
  };

  useEffect(() => {
    if (task?.report && task.visibility === "public" && !result) void read();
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
                <p class="summary">{d.summary}</p>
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
              <Markdown source={d.body} />
              <section class="section" aria-labelledby="stuck">
                <h2 id="stuck">Where the agent got stuck</h2>
                {d.stuck.length ? (
                  <ul class="stack-sm" style={{ paddingLeft: "1.2em" }}>
                    {d.stuck.map((line) => (
                      <li key={line}>{line}</li>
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
        </aside>
      </div>
    </div>
  );
}
