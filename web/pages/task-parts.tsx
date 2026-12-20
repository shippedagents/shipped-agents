import type { DeliveryResult, RevisionsView, TaskView } from "../../src/client.ts";
import type { Shown } from "../types.ts";
import {
  MAX_REVISIONS, NOTE_MAX, Button, Field, Loading, Markdown, Notice, Payments, ProblemNotice, Stamp, WorkroomStepOne, dateTime, described, isDeclined,
  noteLength, outputsOf, partsLine, partsNamed, plural, problemOf, sectionSize, short, shown, txLink, usdg, useApp, useEffect, useNow, useState,
} from "./task-host.ts";

const PART_WORD = { queued: "Waiting to start", working: "Working", delivered: "Delivered", not_delivered: "Not delivered" } as const;

/** How far a hire worked by subagents is, for someone who cannot read its terms: the line and a bar. */
export function PartsProgress({ parts }: { parts: NonNullable<TaskView["parts"]> }) {
  return (
    <div class="stack-sm">
      <p>{partsLine(parts)}</p>
      <progress class="parts-bar" max={parts.total} value={parts.delivered + parts.notDelivered} aria-label="Parts finished" />
    </div>
  );
}

export function HireParts({ parts, title, total, progress }: { parts: NonNullable<Shown["parts"]>; title: string; total: bigint; progress: TaskView["parts"] | null }) {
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

const REVISION_STATES: Record<string, string> = { asked: "Waiting for the agent", working: "The agent is working on it", delivered: "Delivered again" };

/**
 * The Anthropic API key a job or a run on the client's own key runs on, replaced or removed with the client's signature.
 * The key is never shown.
 */
export function TaskModelKey({ task }: { task: TaskView }) {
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
export function Revise({ task, revisions, parts, viewer, refresh }: { task: TaskView; revisions: NonNullable<TaskView["revisions"]>; parts: string[]; viewer: string; refresh: () => void }) {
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
export function Withdraw() {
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

/** Step one, what a job's reviewer rules on while the report is sealed: the counts, the payments and how it checks. */
export function StepOne({ result, terms }: { result: DeliveryResult; terms: Shown | null }) {
  const d = result.delivery;
  if (!d) return <Notice title="Step one cannot be read"><p>The desk served something that is not step one.</p></Notice>;
  return (
    <section class="stack" aria-labelledby="step-one-head">
      <h2 id="step-one-head">Step one</h2>
      <dl class="terms">
        <dt>Delivered</dt>
        <dd>
          {dateTime(d.delivered.at)}
          {d.delivered.deadline !== null ? `, ${d.outcome.onTime ? "by" : "after"} the deadline of ${dateTime(d.delivered.deadline)}` : ""}
        </dd>
        <dt>Requests recorded</dt>
        <dd>
          {d.counts.requests}, to {d.counts.endpoints} {d.counts.endpoints === 1 ? "endpoint" : "endpoints"} on {d.counts.origins} {d.counts.origins === 1 ? "site" : "sites"}
        </dd>
        {d.outcome.paidCalls && (
          <>
            <dt>Paid calls that worked</dt>
            <dd>
              {d.outcome.paidCalls.succeeded} of {d.outcome.paidCalls.paid} answered with a success
            </dd>
          </>
        )}
        <dt>Places it got stuck</dt>
        <dd>{d.counts.stuck}</dd>
        <dt>Payments</dt>
        <dd>{d.counts.payments}</dd>
        <dt>Report's hash</dt>
        <dd class="addr">{d.report.hash}</dd>
      </dl>
      {d.parts && (
        <>
          <h3>The hire's {d.parts.length} parts</h3>
          <p class="muted">Each part's title is the client's. The desk counted the rest in the sealed report, and the stuck points are the subagents' own words, cut and with addresses left out. Once the report is released, the page checks all of it against the report and the agent's signed list of the parts.</p>
          <ol class="stack-sm wraps">
            {d.parts.map((p) => (
              <li key={p.part}>
                {shown(p.title)}
                <span class="muted"> · {p.state === "delivered" ? sectionSize({ ...p, heading: null, cut: false }) : "not delivered"}{p.stuck ? `, stuck in ${plural(p.stuck, "place")}` : ""}</span>
              </li>
            ))}
          </ol>
          {d.refund && (
            <p>
              On an acceptance, <strong>{usdg(d.refund.amount)}</strong> comes back to the client for {partsNamed(d.refund.parts)}: {d.refund.parts.length === 1 ? "its share" : "their shares"} of the price. The agent has already signed the payment, and this page holds it to the terms the client signed.
            </p>
          )}
          {d.stuck?.points.length ? (
            <>
              <h3>Where the subagents got stuck</h3>
              <ul class="stack-sm wraps" style={{ paddingLeft: "1.2em" }}>
                {d.stuck.points.map((p, i) => (
                  <li key={i}>{`${shown(p.text)}${p.cut ? " …" : ""}`}</li>
                ))}
                {d.stuck.more > 0 && <li class="muted">{plural(d.stuck.more, "more stuck point")}</li>}
              </ul>
            </>
          ) : null}
        </>
      )}
      {d.parts ? null : d.outline ? (
        <>
          <p class="muted">The headings and the stuck points below are the agent's own words; the desk took everything else here from the record. The outline shows headings at the first heading level used, at most twelve, and the stuck list its first ten points, each cut and with addresses left out. Other heading levels and the rest of each point stay sealed with the body, the summary and every request and answer until the reviewer accepts. Once the report is released, the page checks every count, the outline and each stuck point against it.</p>
          <h3>Outline of the report</h3>
          {d.outline.length ? (
            <ul class="stack-sm wraps" style={{ paddingLeft: "1.2em" }}>
              {d.outline.map((s, i) => (
                <li key={i}>
                  {s.more ? <span class="muted">{plural(s.more, "more section")}</span> : s.heading === null ? <span class="muted">Before the first heading</span> : `${shown(s.heading)}${s.cut ? " …" : ""}`}
                  <span class="muted"> · {sectionSize(s)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p class="muted">The body has no text.</p>
          )}
          {d.outline.some((s) => s.cut) && <p class="muted">A long heading shows its start, then "…".</p>}
          <h3>Where the agent got stuck</h3>
          {d.stuck?.points.length ? (
            <ul class="stack-sm wraps" style={{ paddingLeft: "1.2em" }}>
              {d.stuck.points.map((p, i) => (
                <li key={i}>{`${shown(p.text)}${p.cut ? " …" : ""}`}</li>
              ))}
              {d.stuck.more > 0 && <li class="muted">{plural(d.stuck.more, "more stuck point")}</li>}
            </ul>
          ) : (
            <p class="muted">The agent did not report getting stuck.</p>
          )}
        </>
      ) : (
        <p class="muted">The desk took all of this from the record, none of it from the agent's words, and bound each count to that part's hash: once the report is released, the page checks every count against it.</p>
      )}
      <Payments payments={d.payments} />
      {d.workroom && <WorkroomStepOne step={d.workroom} terms={terms} />}
      <h3>Checks</h3>
      <ul class="stack-sm wraps" style={{ paddingLeft: "1.2em" }}>
        {result.verdict.checks.map((c) => (
          <li key={c.name}>
            <strong>{c.ok ? "Passed" : "Failed"}:</strong> {c.detail}
          </li>
        ))}
        {result.verdict.notChecked.map((c) => (
          <li key={c.name}>
            <strong>Not checked:</strong> {c.detail}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * A hire's parts, each read from its own section and nothing else, under a header its text cannot make: the number, the
 * title and the subagent, apart from the text, whose headings start two levels below it.
 */
export function PartSections({ d }: { d: Parameters<typeof outputsOf>[0] }) {
  const outputs = outputsOf(d);
  if (!outputs) return <Markdown source={shown(d.body)} />;
  return (
    <>
      {outputs.map((output, i) => {
        const entry = d.subagents!.parts[i]!;
        return (
          <section key={i} class="section hire-part" aria-labelledby={`part-${i + 1}`}>
            <header class="part-head">
              <span class="part-no">
                Part {i + 1} of {outputs.length}
              </span>
              <h2 id={`part-${i + 1}`}>{shown(d.parts![i]!.title)}</h2>
              <p class="part-state">
                {output && entry.state === "delivered" ? (
                  <>
                    Delivered by subagent <span class="addr">{short(entry.subagent)}</span>, {plural(entry.record.requests, "request")}
                  </>
                ) : (
                  "Not delivered"
                )}
              </p>
            </header>
            {output && entry.state === "delivered" ? (
              <div class="part-text">
                <Markdown source={shown(output.summary)} top={4} />
                <Markdown source={shown(output.body)} top={4} />
              </div>
            ) : (
              <p>This part was not delivered. {entry.state === "not_delivered" ? shown(entry.why) : ""}</p>
            )}
          </section>
        );
      })}
    </>
  );
}
