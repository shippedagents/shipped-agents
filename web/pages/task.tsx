import { useEffect, useState } from "preact/hooks";
import { EXPLORER } from "@shippedcalls/sdk";
import type { TaskView } from "../../src/client.ts";
import { endingLine } from "../../src/client/endings.ts";
import { shown, type Shown, type Terms } from "../types.ts";
import { A, useApp, usePage } from "../app.tsx";
import { problemOf } from "../errors.ts";
import { dateTime, plural, short, span, usdg } from "../format.ts";
import { href } from "../routes.ts";
import { agentTransfer, dueLine, following, leadProceeds, moneyIn, phaseOf, viewerOf } from "../task.ts";
import { seedOf, wholePose } from "../figure.ts";
import { Figure3D } from "../figure3d.tsx";
import { Addr, Button, Label, Notice, ProblemNotice, Skeleton, Stamp, Track, useNow, type LabelField } from "../ui.tsx";
import { deferred, type ModuleFile } from "./later.tsx";
import * as host from "./task-host.ts";

declare const TASK_ACTIONS: ModuleFile;
export const TaskPanel = deferred<typeof import("./task-parts.tsx")>(TASK_ACTIONS, host);

const PAYMENT: Record<string, string> = {
  pending: "Waiting to settle",
  held: "Held in the till",
  releasing: "Moving to the desk",
  released: "Paid to the desk",
  refunding: "Going back to the payer",
  refunded: "Back with the payer",
  split: "Part paid, the rest back to the payer",
  void: "Not used",
};

/** Whether a job or a run on the client's key can still make model calls: a run until it ends, a job until it is ruled on. */
const keyInUse = (t: Pick<TaskView, "state" | "product">) => ["paying", "opening", "awaiting_funds", "working"].includes(t.state) || (t.product === "job" && t.state === "delivered");

export const txLink = (chainId: number, hash: string) => (chainId === 4663 ? `${EXPLORER}/tx/${hash}` : null);

/**
 * The terms behind a task: from the hire this browser saved, with what its client wrote, or by the hash its public
 * envelope carries, with what the client wrote when the hire is public.
 */
export function useTerms(task: TaskView | null): Shown | null {
  const { saved, origin } = useApp();
  const savedOf = (id: string) => {
    const quote = saved.hireOfTask(id)?.quote;
    return quote ? shown(quote.terms as Terms, quote.private) : null;
  };
  const [terms, setTerms] = useState<Shown | null>(() => (task ? savedOf(task.id) : null));
  useEffect(() => {
    if (!task || terms) return;
    const local = savedOf(task.id);
    if (local) return setTerms(local);
    if (!task.envelope) return;
    let stop = false;
    fetch(`${origin}/v1/tasks/${task.id}/envelope`, { cache: "no-cache" })
      .then((r) => (r.ok ? r.json() : null))
      .then(async (envelope: { termsHash?: string } | null) => {
        if (!envelope?.termsHash) return null;
        const found = (await fetch(`${origin}/v1/terms/${envelope.termsHash}`).then((r) => (r.ok ? r.json() : null))) as Terms | null;
        if (!found || found.format === "shipped-agents/terms/v1" || found.visibility !== "public") return found;
        const part = await fetch(`${origin}/v1/terms/${envelope.termsHash}/private`).then((r) => (r.ok ? r.json() : null));
        return shown(found, part);
      })
      .then((found: Shown | null) => {
        if (!stop && found) setTerms(found);
      })
      .catch(() => undefined);
    return () => {
      stop = true;
    };
  }, [task?.id, task?.envelope]);
  return terms;
}

/**
 * Follows a task through the client's own wait, which slows down while nothing changes, and stops while the tab
 * is hidden.
 */
function useTask(taskId: string) {
  const { anon } = useApp();
  const [task, setTask] = useState<TaskView | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [checked, setChecked] = useState<number | null>(null);
  const [round, setRound] = useState(0);

  useEffect(() => {
    let controller: AbortController | null = null;
    const follow = () => {
      controller?.abort();
      controller = new AbortController();
      const signal = controller.signal;
      anon
        .waitFor(taskId, {
          signal,
          until: (t) => {
            setTask(t);
            setError(null);
            setChecked(Math.floor(Date.now() / 1000));
            return !following(t);
          },
        })
        .catch((e: unknown) => {
          if (!signal.aborted) setError(e);
        });
    };
    const onVisible = () => {
      if (document.hidden) controller?.abort();
      else follow();
    };
    follow();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      controller?.abort();
    };
  }, [taskId, round]);
  return { task, error, checked, refresh: () => setRound((n) => n + 1), setTask };
}

export function TaskPage({ taskId }: { taskId: string }) {
  const { session, config, saved } = useApp();
  const { task, error, checked, refresh } = useTask(taskId);
  const terms = useTerms(task);
  const now = useNow();
  const viewer = task ? viewerOf(task, terms, session?.account ?? null) : "other";
  const title = terms?.title ?? (task ? `${task.product === "job" ? "Job" : task.product === "run" ? "Run" : "Seat"} for ${short(task.client)}` : "Task");
  usePage(title);

  useEffect(() => {
    if (task && terms && viewer !== "other") saved.note({ kind: "task", id: task.id, product: task.product, title: terms.title, at: Math.floor(Date.now() / 1000) });
  }, [task?.id, terms, viewer]);

  if (!task) {
    if (error) {
      const notFound = problemOf(error).code === "not_found";
      return (
        <div class="wrap page">
          <header class="page-head">
            <h1 tabIndex={-1}>{notFound ? "No task has this id" : "The task could not be read"}</h1>
            <p class="lede">{notFound ? `This desk has no task ${short(taskId)}. Check the address, or find it under Your work.` : "The desk did not answer for this task."}</p>
          </header>
          {notFound ? (
            <A href={href.work()} class="btn btn-solid">
              Your work
            </A>
          ) : (
            <ProblemNotice error={error} onRetry={refresh} />
          )}
        </div>
      );
    }
    return (
      <div class="wrap page" aria-busy="true">
        <header class="page-head">
          <h1 tabIndex={-1}>Reading the task</h1>
        </header>
        <Skeleton lines={4} />
      </div>
    );
  }

  const phase = phaseOf(task, { terms, viewer });
  const fields: LabelField[] = [
    { k: "Agent", v: <a href={href.agent(task.agentId)}>Agent {task.agentId}</a> },
    { k: "Client", v: <Addr value={task.client} /> },
    { k: "Task", v: <span class="addr" title={task.id}>{short(task.id)}</span> },
  ];
  if (terms) fields.unshift({ k: terms.meter ? "Prepaid limit" : "Price", v: usdg(terms.price.amount), big: true });
  if (task.engagementId) fields.push({ k: "Engagement", v: `No. ${task.engagementId}` });
  if (task.jobId) fields.push({ k: "Shipped job", v: `No. ${task.jobId}` });
  if (task.payment) {
    const { state, movedTx, settledTx, agentWallet, specialist } = task.payment;
    const transfer = agentTransfer(task.payment);
    const hash = task.product === "run" && (state === "split" || state === "refunded") ? movedTx : settledTx;
    const tx = hash ? txLink(config.chainId, hash) : null;
    const status = agentWallet && state === "releasing" ? "Payment in progress" : agentWallet && state === "released" ? "Payment released" : PAYMENT[state] ?? state;
    fields.push({ k: "Payment", v: tx ? <a href={tx} target="_blank" rel="noopener">{status}</a> : status, wide: true });
    if (transfer) {
      const link = txLink(config.chainId, transfer.tx);
      fields.push({ k: specialist ? "Lead payout" : "Initial payout", v: <>
        {usdg(leadProceeds(task.payment))} paid to agent wallet <Addr value={transfer.wallet} />. The desk controls this wallet.{" "}
        {link ? <a href={link} target="_blank" rel="noopener">View transfer</a> : <span class="addr">{transfer.tx}</span>}
      </>, wide: true });
    }
    if (specialist) {
      const settled = state === "split" || state === "released" || state === "refunded";
      const paid = settled && specialist.paid !== "0" && specialist.tx;
      const link = paid ? txLink(config.chainId, paid) : null;
      const amount = paid ? `${usdg(specialist.paid)} paid` : settled && specialist.paid === "0" ? "No specialist fee paid" : `${usdg(specialist.fee)} authorized`;
      fields.push({ k: "Specialist", v: <>
        <a href={href.agent(specialist.agentId)}>Agent {specialist.agentId}</a> · {amount} · <Addr value={specialist.wallet} />{" "}
        {link ? <a href={link} target="_blank" rel="noopener">View transfer</a> : paid && <span class="addr">{paid}</span>}
      </>, wide: true });
    }
  }
  fields.push({ k: "Report", v: task.visibility === "public" ? "Public" : "For the parties" });
  if (terms?.workroom) {
    const files = terms.inputs?.length ?? 0;
    const checks = terms.checks?.length ?? 0;
    fields.push({ k: "Workroom", v: [files ? `${plural(files, "file")} from you` : "No files from you", ...(task.product === "job" ? [checks ? plural(checks, "acceptance check") : "no acceptance checks"] : [])].join(", "), wide: true });
  }
  // The catalog skills the agent loads for this job or seat, each at the version and hash its terms name.
  if (terms?.catalog?.length) {
    fields.push({
      k: "Skills",
      v: (
        <span class="pins">
          {terms.catalog.map((p) => (
            <span key={p.id}>
              <a href={href.listing(p.id)}>{p.id}</a> v{p.version}{" "}
              <span class="addr" title={p.hash}>
                {short(p.hash)}
              </span>
            </span>
          ))}
        </span>
      ),
      wide: true,
    });
  }

  return (
    <div class="wrap page">
      <nav class="crumbs caps" aria-label="Breadcrumb">
        <A href={href.work()}>Your work</A>
        <span aria-hidden="true">/</span>
        <span>Task {short(task.id)}</span>
      </nav>
      <div class="split">
        <div class="stack">
          <header class="page-head" style={{ marginBottom: "8px" }}>
            <span class="caps">{task.product === "job" ? "A job" : terms?.mode === "task" ? "A one-off task" : task.product === "run" ? "A commissioned run" : "A monthly seat"}</span>
            <h1 tabIndex={-1}>{title}</h1>
            <p class="lede" aria-live="polite">
              {phase.line}
            </p>
          </header>
          <Track steps={phase.steps} label="Where the work is" />

          {phase.next && (
            <Notice tone={phase.actor === "you" ? "gold" : undefined} title={phase.who ? `Next: ${phase.who}` : "Next"}>
              <p>{phase.next}</p>
              {phase.due && <p class="mono" style={{ fontSize: "13px" }}>{dueLine(phase.due, now)}</p>}
            </Notice>
          )}

          {terms?.parts && terms.parts.length > 1 ? (
            <TaskPanel what="Reading job parts">{({ HireParts }) => <HireParts parts={terms.parts!} title={title} total={BigInt(terms.price.amount)} progress={task.parts ?? null} />}</TaskPanel>
          ) : task.parts && !terms?.parts && (
            <TaskPanel what="Reading job progress">{({ PartsProgress }) => <PartsProgress parts={task.parts!} />}</TaskPanel>
          )}

          {task.notice && (
            <Notice role="status" title="From the desk">
              <p>{task.notice}</p>
            </Notice>
          )}

          <Actions task={task} terms={terms} viewer={viewer} refresh={refresh} />
          {terms?.model && task.product !== "seat" && viewer === "client" && keyInUse(task) && <TaskPanel what="Loading key settings">{({ TaskModelKey }) => <TaskModelKey task={task} />}</TaskPanel>}

          <p class="status-line">
            {following(task) ? <span class="spinner" aria-hidden="true" /> : null}
            {following(task) ? "This page follows the task and updates by itself" : "The task is settled"}
            {checked ? `. Last read ${span(now - checked)} ago.` : "."}
            {error !== null && " The desk did not answer the last read; it is tried again shortly."}
          </p>
        </div>
        <aside class="aside stack" aria-label="The task">
          {terms?.figure && <Figure3D seed={seedOf(terms.figure.seed)} pose={wholePose(moneyIn({ product: task.product, state: task.state, outcome: task.outcome ?? null, fundedAt: task.fundedAt ?? null, payment: task.payment?.state ?? null }))} still size="small" />}
          <Label
            no={`Task ${short(task.id)}`}
            band={`${task.product === "job" ? "Job" : terms?.mode === "task" ? "One-off task" : task.product === "run" ? "Run" : "Seat"} · Agent ${task.agentId}`}
            bandRight={`Updated ${dateTime(task.updatedAt)}`}
            title={title}
            sub={terms?.brief}
            fields={fields}
            foot={<Stamp word={phase.stamp.word} tone={phase.stamp.tone} size="lg" land={!phase.live} />}
          />
        </aside>
      </div>
    </div>
  );
}

/** A hire in parts: each part's share and brief, in the order the agent's report takes them, one section each. */
function Actions({ task, terms, viewer, refresh }: { task: TaskView; terms: Shown | null; viewer: string; refresh: () => void }) {
  const { session, saved, connect, onChain } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [log, setLog] = useState<string[]>([]);

  if (task.state === "awaiting_funds") {
    // The desk saw the payment land: from here the agent posts its bond, and nothing is asked of the client.
    if (task.fundedAt) return null;
    if (viewer !== "client") {
      if (!session) return <Button onClick={() => void connect()}>Connect the client's wallet to fund it</Button>;
      return null;
    }
    const hire = saved.hireOfTask(task.id);
    if (!hire) {
      return (
        <Notice title="Fund it from the browser you hired from">
          <p>Funding checks the job against the quote you signed, and this browser has no record of it. Open this page in the browser you hired from.</p>
        </Notice>
      );
    }
    if (hire.funded && hire.quote.terms.review?.bondAfterFunding) {
      return (
        <Notice tone="gold" role="status" title="Your payment is in">
          <p>The agent {hire.quote.terms.review.workerBond === "0" ? "sees your payment, usually within a minute, and starts." : "posts its bond once it sees your payment, usually within a minute, and then starts."} If it cannot, it gives the job up and Shipped's registry credits your payment back to you.</p>
        </Notice>
      );
    }
    const fund = async () => {
      setBusy(true);
      setError(null);
      setLog([]);
      try {
        await session!.client.hireJob(hire.request as Extract<typeof hire.request, { product: "job" }>, {
          resume: hire,
          onProgress: (p) => {
            if (p.hire) saved.keep(p.hire);
            setLog((l) => [...l, p.detail]);
          },
        });
        refresh();
      } catch (e) {
        setError(e);
      } finally {
        setBusy(false);
      }
    };
    return (
      <section class="stack" aria-label="Fund the job">
        {error !== null && <ProblemNotice error={error} />}
        <div class="btn-row">
          <Button kind="solid" size="lg" busy={busy} onClick={fund} disabled={!onChain}>
            Fund the job with {usdg(hire.quote.terms.price.amount)}
          </Button>
        </div>
        <p class="field-hint">This page checks the job on chain against your signed terms first. Then your wallet sends the funding transactions, which need a little ETH for gas.</p>
        {log.length > 0 && (
          <ol class="progress-log" aria-live="polite">
            {log.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ol>
        )}
      </section>
    );
  }

  if (task.product === "seat" && (task.state === "working" || task.state === "delivered") && viewer === "client") {
    return (
      <div class="btn-row">
        <A href={href.seat(task.agentId)} class="btn btn-solid btn-lg">
          Open the seat console
        </A>
      </div>
    );
  }

  const refund = task.product === "job" && viewer === "client" && (task.state === "refunded" || (task.state === "failed" && task.jobId !== null));
  const withdrawal = refund ? <TaskPanel what="Loading withdrawals">{({ Withdraw }) => <Withdraw />}</TaskPanel> : null;
  if (!task.report) return withdrawal;
  return (
    <section class="stack">
      {withdrawal}
      {/* The state line says why a two-step job's report is held wherever it can be; this covers the rest. */}
      {task.sealed && !endingLine(task) && <p class="muted">{task.sealed}</p>}
      <div class="btn-row">
        <A href={href.report(task.id)} class="btn btn-solid btn-lg">
          {task.sealed ? "Read step one" : "Read the report"}
        </A>
        <a href={`/v1/tasks/${task.id}/envelope`} class="btn" target="_blank" rel="noopener">
          Public envelope
        </a>
      </div>
      {task.product === "job" && task.state === "delivered" && viewer !== "other" && (task.revisions || (viewer === "reviewer" && terms)) && (
        <TaskPanel what="Loading review options">{({ Revise, Review }) => (
          <>
            {task.revisions && <Revise task={task} revisions={task.revisions} parts={terms?.parts?.map((p) => p.title ?? terms.title ?? "") ?? []} viewer={viewer} refresh={refresh} />}
            {viewer === "reviewer" && terms && <Review task={task} terms={terms} refresh={refresh} />}
          </>
        )}</TaskPanel>
      )}
    </section>
  );
}
