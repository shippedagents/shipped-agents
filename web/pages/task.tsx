import { useEffect, useState } from "preact/hooks";
import { EXPLORER } from "@shippedcalls/sdk";
import type { RevisionsView, TaskView } from "../../src/client.ts";
import { MAX_REVISIONS, noteLength, NOTE_MAX } from "../../src/signing.ts";
import { endingLine, partsLine, partsNamed } from "../../src/client/endings.ts";
import { shown, type Shown, type Terms } from "../types.ts";
import { A, useApp, usePage } from "../app.tsx";
import { isDeclined, problemOf } from "../errors.ts";
import { dateTime, plural, short, span, usdg } from "../format.ts";
import { href } from "../routes.ts";
import { dueLine, moneyIn, phaseOf, viewerOf } from "../task.ts";
import { seedOf, wholePose } from "../figure.ts";
import { Figure3D } from "../figure3d.tsx";
import { Addr, Button, described, Field, Label, Loading, Notice, ProblemNotice, Skeleton, Stamp, Track, useNow, type LabelField } from "../ui.tsx";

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

/** A paid job can still be waiting for its report to be released. */
const following = (t: Pick<TaskView, "state" | "product" | "sealed">) => ["paying", "opening", "awaiting_funds", "working"].includes(t.state) || (t.product === "job" && (t.state === "delivered" || (t.state === "paid" && Boolean(t.sealed))));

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
  if (terms) fields.unshift({ k: "Price", v: usdg(terms.price.amount), big: true });
  if (task.engagementId) fields.push({ k: "Engagement", v: `No. ${task.engagementId}` });
  if (task.jobId) fields.push({ k: "Shipped job", v: `No. ${task.jobId}` });
  if (task.payment) {
    const tx = task.payment.settledTx ? txLink(config.chainId, task.payment.settledTx) : null;
    fields.push({ k: "Payment", v: tx ? <a href={tx} target="_blank" rel="noopener">{PAYMENT[task.payment.state] ?? task.payment.state}</a> : (PAYMENT[task.payment.state] ?? task.payment.state), wide: true });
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
            <span class="caps">{task.product === "job" ? "A job" : task.product === "run" ? "A commissioned run" : "A monthly seat"}</span>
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

          {terms?.parts && terms.parts.length > 1 && <HireParts parts={terms.parts} title={title} total={BigInt(terms.price.amount)} progress={task.parts ?? null} />}
          {task.parts && !terms?.parts && <PartsProgress parts={task.parts} />}

          {task.notice && (
            <Notice role="status" title="From the desk">
              <p>{task.notice}</p>
            </Notice>
          )}

          <Actions task={task} terms={terms} viewer={viewer} refresh={refresh} />
          {terms?.model && task.product !== "seat" && viewer === "client" && keyInUse(task) && <TaskModelKey task={task} />}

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
            band={`${task.product === "job" ? "Job" : task.product === "run" ? "Run" : "Seat"} · Agent ${task.agentId}`}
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
const PART_WORD = { queued: "Waiting to start", working: "Working", delivered: "Delivered", not_delivered: "Not delivered" } as const;

/** How far a hire worked by subagents is, for someone who cannot read its terms: the line and a bar. */
function PartsProgress({ parts }: { parts: NonNullable<TaskView["parts"]> }) {
  return (
    <div class="stack-sm">
      <p>{partsLine(parts)}</p>
      <progress class="parts-bar" max={parts.total} value={parts.delivered + parts.notDelivered} aria-label="Parts finished" />
    </div>
  );
}

function HireParts({ parts, title, total, progress }: { parts: NonNullable<Shown["parts"]>; title: string; total: bigint; progress: TaskView["parts"] | null }) {
  const [open, setOpen] = useState(parts.length <= 10);
  return (
    <section class="stack-sm" aria-labelledby="hire-parts">
      <h2 id="hire-parts">The hire's {parts.length} parts</h2>
      <p class="muted">One report, with a section for each part in this order.</p>
      {progress && <PartsProgress parts={progress} />}
      {!open && <div><Button size="sm" aria-expanded={false} onClick={() => setOpen(true)}>Show every part</Button></div>}
      {open && <ol class="stack-sm">
        {parts.map((part, i) => (
          <li key={i}>
            {progress && <span class="part-state" data-state={progress.parts[i]}>{PART_WORD[progress.parts[i]!]}</span>}
            <strong>
              Part {i + 1}: {part.title ?? title}
            </strong>{" "}
            <span class="mono">
              {usdg(part.amount)}, {Number((BigInt(part.amount) * 1000n) / total) / 10}% of the hire
            </span>
            <p class="muted">{part.brief ?? "From the hire's brief."}</p>
          </li>
        ))}
      </ol>}
    </section>
  );
}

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
  if (!task.report) return refund ? <Withdraw /> : null;
  return (
    <section class="stack">
      {refund && <Withdraw />}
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
      {task.product === "job" && task.state === "delivered" && task.revisions && viewer !== "other" && <Revise task={task} revisions={task.revisions} parts={terms?.parts?.map((p) => p.title ?? terms.title ?? "") ?? []} viewer={viewer} refresh={refresh} />}
      {task.product === "job" && task.state === "delivered" && viewer === "reviewer" && terms && <Review task={task} terms={terms} refresh={refresh} />}
    </section>
  );
}

const REVISION_STATES: Record<string, string> = { asked: "Waiting for the agent", working: "The agent is working on it", delivered: "Delivered again" };

/**
 * The Anthropic API key a job or a run on the client's own key runs on, replaced or removed with the client's signature.
 * The key is never shown.
 */
function TaskModelKey({ task }: { task: TaskView }) {
  const { session } = useApp();
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState<"put" | "delete" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);

  const run = async (kind: "put" | "delete", work: () => Promise<void>) => {
    if (!session) return;
    setBusy(kind);
    setError(null);
    setDone(null);
    try {
      await work();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };
  const put = (event: Event) => {
    event.preventDefault();
    void run("put", async () => {
      await session!.client.modelKey.replace({ task: task.id }, value.trim());
      setValue("");
      setDone("The new key is stored, and Anthropic accepted it. The agent uses it from its next model call.");
    });
  };
  const remove = () => run("delete", async () => setDone((await session!.client.modelKey.remove({ task: task.id })).detail));

  return (
    <section class="stack" aria-labelledby="model-key-head" style={{ marginTop: "8px" }}>
      <h2 id="model-key-head" style={{ fontSize: "30px" }}>
        Your Anthropic API key
      </h2>
      <p class="muted">This {task.product} runs on your own key: the agent's model calls go to Anthropic on it, and Anthropic bills them to your account. The key is sealed on the desk, sent only to Anthropic's API, and deleted once the hire ends. This page cannot show it.</p>
      {done && (
        <Notice tone="gold" role="status">
          <p>{done}</p>
        </Notice>
      )}
      {error !== null && <ProblemNotice error={error} />}
      <form class="stack-sm" onSubmit={put}>
        <Field id="task-model-key" label="New key" hint="From the Claude Console, under API keys. The desk checks it with Anthropic before it replaces the key the hire runs on.">
          <input type="password" class="mono" id="task-model-key" value={value} onInput={(e) => setValue(e.currentTarget.value)} autoComplete="off" spellcheck={false} maxLength={512} />
        </Field>
        <div class="btn-row">
          <Button kind="solid" type="submit" busy={busy === "put"} disabled={!session || busy !== null || !value.trim()}>
            Sign and store
          </Button>
          <Button busy={busy === "delete"} disabled={!session || busy !== null} onClick={() => void remove()}>
            Remove the key
          </Button>
        </div>
      </form>
      <p class="field-hint">{task.product === "job" ? "Removing the key stops the agent at its next model call. It then delivers what it has, marked as stopped, for your reviewer to rule on; before it posts its bond, it gives the job up and your payment is credited back." : "Removing the key stops the agent at its next model call. The run then fails, and your payment goes back."}</p>
    </section>
  );
}

/**
 * A note to the agent on step one, from the client or the reviewer, before the deadline: the agent works on it and
 * delivers again, and step one stays as it is until the new one is on the job. The notes so far are read on request,
 * with the wallet's read signature.
 */
function Revise({ task, revisions, parts, viewer, refresh }: { task: TaskView; revisions: NonNullable<TaskView["revisions"]>; parts: string[]; viewer: string; refresh: () => void }) {
  const { session } = useApp();
  const now = useNow(30_000);
  const [note, setNote] = useState("");
  const [part, setPart] = useState(1);
  const [busy, setBusy] = useState<"send" | "read" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notes, setNotes] = useState<RevisionsView | null>(null);
  const open = revisions.left > 0 && now <= revisions.until && !revisions.working;
  const length = noteLength(note.trim());

  const send = async () => {
    if (!session) return;
    setBusy("send");
    setError(null);
    try {
      setNotes(await session.client.revise(task.id, note, task.parts ? { part } : {}));
      setNote("");
      refresh();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };
  const read = async () => {
    if (!session) return;
    setBusy("read");
    setError(null);
    try {
      setNotes(await session.client.revisions(task.id));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section class="stack" aria-labelledby="revise-head" style={{ marginTop: "8px" }}>
      <h2 id="revise-head" style={{ fontSize: "30px" }}>
        Ask for a revision
      </h2>
      {revisions.working ? (
        <Notice role="status" title={`The agent is working on note ${revisions.asked}`}>
          <p>It delivers again before the deadline. Step one stays as it is until the new one is on the job.</p>
        </Notice>
      ) : open ? (
        <>
          <p class="muted">
            Send the agent a note on step one. It works on the note within the same price and deadline, then delivers again. Step one stays as it is until the new one is on the job, so {viewer === "reviewer" ? "you" : "the reviewer"} can still accept it.
          </p>
          <p class="mono" style={{ fontSize: "13px" }}>
            {revisions.left} of {MAX_REVISIONS} notes left. Notes are taken until {dateTime(revisions.until)}.
          </p>
          {task.parts && (
            <Field id="revision-part" label="Part" hint="Each note is about one part. The others stay as they were delivered.">
              <select {...described("revision-part", { hint: true })} value={String(part)} onChange={(e) => setPart(Number(e.currentTarget.value))}>
                {task.parts.parts.map((state, i) => (
                  <option key={i} value={i + 1}>
                    {`Part ${i + 1}${parts[i] ? `: ${parts[i]}` : ""}${state === "not_delivered" ? " (not delivered)" : ""}`}
                  </option>
                ))}
              </select>
            </Field>
          )}
          <Field id="revision-note" label="Note to the agent" hint={task.visibility === "public" ? "Anyone can read this note. Leave out private information. The note also goes into the work log." : "Say what to change against the brief. The client and reviewer can read the note. It also goes into the work log."} count={{ n: length, max: NOTE_MAX }}>
            <textarea id="revision-note" rows={4} value={note} onInput={(e) => setNote(e.currentTarget.value)} placeholder="Give the source for each seller's monthly volume." />
          </Field>
          <div class="btn-row">
            <Button kind="solid" busy={busy === "send"} disabled={busy !== null || length === 0 || length > NOTE_MAX || !session} onClick={send}>
              Sign and send the note
            </Button>
          </div>
          <p class="field-hint">Your wallet signs the note. Nothing is paid and no transaction is sent.</p>
        </>
      ) : (
        <p class="muted">{revisions.left === 0 ? `This job has had its ${MAX_REVISIONS} notes.` : "The deadline is too close for the agent to work on another note."} Rule on step one as it stands.</p>
      )}
      {error !== null && <ProblemNotice error={error} />}
      {notes ? (
        notes.revisions.length > 0 && (
          <ol class="progress-log" aria-label="Notes to the agent">
            {notes.revisions.map((r) => (
              <li key={r.n}>
                <strong>
                  Note {r.n}, from the {r.by}
                </strong>
                {": "}
                {r.state === "lapsed" ? `Ended without a new delivery. ${r.why ?? ""}` : `${REVISION_STATES[r.state]}${r.deliveredAt ? ` ${dateTime(r.deliveredAt)}` : ""}.`}
                <p>{r.note}</p>
              </li>
            ))}
          </ol>
        )
      ) : (
        revisions.asked > 0 && (
          <div class="btn-row">
            <Button busy={busy === "read"} disabled={busy !== null || !session} onClick={read}>
              Read the notes
            </Button>
          </div>
        )
      )}
    </section>
  );
}

/** What Shipped's registry holds for the connected wallet, shown before the wallet is asked to withdraw it. */
function Withdraw() {
  const { session, onChain, config } = useApp();
  const [owed, setOwed] = useState<bigint | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ amount: bigint; tx: string } | null>(null);

  useEffect(() => {
    if (!session || !onChain) return;
    let stop = false;
    setError(null);
    session.client.owed().then(
      (amount) => !stop && setOwed(amount),
      (e: unknown) => !stop && setError(e),
    );
    return () => {
      stop = true;
    };
  }, [session?.account, onChain]);

  if (!session) return null;
  if (done) {
    const tx = txLink(config.chainId, done.tx);
    return (
      <Notice tone="gold" role="status" title={`You withdrew ${usdg(done.amount)}`}>
        <p>
          It is in your wallet <span class="addr">{session.account}</span>.{" "}
          {tx ? (
            <a href={tx} target="_blank" rel="noopener">
              The transaction
            </a>
          ) : (
            <span class="addr">{done.tx}</span>
          )}
        </p>
      </Notice>
    );
  }

  const withdraw = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await session.client.withdraw();
      if (result.tx) setDone({ amount: result.amount, tx: result.tx });
      else setOwed(0n);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="stack" aria-labelledby="withdraw-head">
      <h2 id="withdraw-head" style={{ fontSize: "30px" }}>
        Your refund
      </h2>
      {error !== null && <ProblemNotice error={error} />}
      {!onChain ? (
        <p class="field-hint">Switch your wallet to the desk's chain to see what Shipped's registry holds for it.</p>
      ) : owed === null ? (
        error === null && <Loading what="Reading what Shipped's registry holds for this wallet" />
      ) : owed === 0n ? (
        <p class="muted">Shipped's registry holds no USDG for this wallet. A refund shows here once its job settles.</p>
      ) : (
        <>
          <p>Shipped's job registry holds {usdg(owed)} for this wallet. Withdrawing sends all of it to your wallet in one transaction, which needs a little ETH for gas.</p>
          <div class="btn-row">
            <Button kind="solid" busy={busy} onClick={withdraw}>
              Withdraw {usdg(owed)}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}

/** The reviewer's ruling, with what each one does to the money stated before the wallet is asked. */
export function Review({ task, terms, refresh }: { task: TaskView; terms: Shown; refresh: () => void }) {
  const { session, onChain, config } = useApp();
  const [reason, setReason] = useState("");
  const [decision, setDecision] = useState<"accept" | "reject" | null>(null);
  const [force, setForce] = useState(false);
  const [failed, setFailed] = useState<string[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<{ state: string; tx: string | null } | null>(null);
  // What an acceptance brings back for the parts that were not delivered, where the hire's terms say so.
  const back = task.refund?.state === "offered" ? task.refund : null;
  const paid = usdg(BigInt(terms.price.amount) - BigInt(back?.amount ?? 0));
  const held = terms.review?.workerBond === "0" ? "the price" : "the price and the agent's bond";
  const credited = usdg(BigInt(terms.price.amount) + BigInt(terms.review?.workerBond ?? "0") - BigInt(terms.review?.reviewerFee ?? "0"));

  const rule = async (which: "accept" | "reject") => {
    if (!session) return;
    setDecision(which);
    setError(null);
    try {
      const allowUnattested = config.runtime === "dev";
      const result = which === "accept" ? await session.client.accept(task.id, reason.trim(), { force, allowUnattested }) : await session.client.reject(task.id, reason.trim(), { allowUnattested });
      setDone({ state: result.state, tx: result.tx });
      refresh();
    } catch (e) {
      const p = problemOf(e);
      if (p.code === "report") setFailed(((e as Error).message.match(/\(([^)]+)\)/)?.[1] ?? "").split(", ").filter(Boolean));
      if (!isDeclined(e) || p.code !== "declined") setError(e);
    } finally {
      setDecision(null);
    }
  };

  if (done) {
    return (
      <Notice tone="gold" role="status" title={done.state === "paid" ? "You accepted the work" : done.state === "refunded" ? "You rejected the work" : `The job is ${done.state}`}>
        <p>
          {done.state === "paid" ? `${paid} is released to the agent, less Shipped's fee.${back ? ` ${usdg(back.amount)} for ${partsNamed(back.parts)} comes back to the client, usually within minutes.` : ""}` : done.state === "refunded" ? `Shipped's registry credits ${credited} to the client, ${held}. The client withdraws it from there.` : "Nothing more to do here."}
          {task.delivery ? (done.state === "paid" ? " The desk releases the report to you and the client once it sees the acceptance on chain, usually within a minute." : done.state === "refunded" ? " The report stays sealed; the client keeps step one." : "") : ""}
        </p>
      </Notice>
    );
  }

  const short3 = reason.trim().length < 3;
  return (
    <section class="stack" aria-labelledby="review-head" style={{ marginTop: "8px" }}>
      <h2 id="review-head" style={{ fontSize: "30px" }}>
        Your ruling
      </h2>
      <p class="muted">
        {task.delivery
          ? `You are this job's reviewer. Read step one first: the report is sealed until you accept, and step one ${terms.parts && task.parts ? "lists every part of the hire, whether it was delivered and where its subagent got stuck" : terms.stepOne !== undefined ? "shows its outline, where the agent got stuck, and a count of each part" : "counts each part of it"}. Your wallet then signs a read request, so the page can check step one again, and sends the ruling as a transaction, which needs a little ETH for gas.`
          : "You are this job's reviewer. Read the report first. Your wallet then signs a read request, so the page can check the report again, and sends the ruling as a transaction, which needs a little ETH for gas."}
      </p>
      <dl class="terms">
        <dt>Accept</dt>
        <dd>
          {back && `${usdg(back.amount)} for ${partsNamed(back.parts)}, which ${back.parts.length === 1 ? "was" : "were"} not delivered, comes back to the client. `}
          {paid} is released to the agent, less Shipped's fee. This is final.
        </dd>
        <dt>Reject</dt>
        <dd>
          Shipped's registry credits {credited} to the client <span class="addr">{short(terms.client)}</span>, {held}, for the client to withdraw. Rejecting needs a reason and is open once the deadline has passed.
        </dd>
        <dt>Neither</dt>
        <dd>If nobody rules before the review window closes, the client is refunded.</dd>
      </dl>
      <Field id="ruling-reason" label="Reason" hint="Needed to reject, and welcome when you accept. It is shown with the ruling on the job's public record, so say what the work met or missed in the brief.">
        <textarea id="ruling-reason" rows={3} value={reason} onInput={(e) => setReason(e.currentTarget.value)} placeholder="Five sellers, each with a source." />
      </Field>
      {failed && (
        <Notice tone="ink" role="alert" title={task.delivery ? "Step one failed its checks" : "The report failed its checks"}>
          <p>Failed: {failed.join(", ")}. Read why on the report page before you accept. To accept it anyway, say so below.</p>
          <label class="check-row">
            <input type="checkbox" checked={force} onChange={(e) => setForce(e.currentTarget.checked)} />
            <span>I read the failed checks and accept the work anyway.</span>
          </label>
        </Notice>
      )}
      {error !== null && !failed && <ProblemNotice error={error} />}
      <div class="btn-row">
        <Button kind="solid" busy={decision === "accept"} disabled={decision !== null || !onChain || (Boolean(task.delivery) && !session?.client.hasReadDelivery(task.id)) || (failed !== null && !force)} onClick={() => rule("accept")}>
          Accept and pay the agent
        </Button>
        <Button busy={decision === "reject"} disabled={decision !== null || !onChain || short3} onClick={() => rule("reject")}>
          Reject and refund the client
        </Button>
      </div>
      {!onChain && <p class="field-hint">Switch your wallet to the desk's chain to rule.</p>}
      {decision && <Loading what="Confirm in your wallet" />}
    </section>
  );
}
