import { useEffect, useState } from "preact/hooks";
import type { TaskView } from "../../src/client.ts";
import type { Hires } from "../../src/hires.ts";
import { A, useApp, usePage } from "../app.tsx";
import { date, short } from "../format.ts";
import { href } from "../routes.ts";
import { phaseOf } from "../task.ts";
import { Addr, Button, Field, ProblemNotice, Stamp } from "../ui.tsx";
import { elsewhere, stampOf } from "../work.ts";

const PRODUCT: Record<string, string> = { job: "Job", run: "Commissioned run", seat: "Seat month" };

/**
 * What the desk holds for the connected wallet, read with one signature when the reader asks. The list is the wallet's
 * alone, so it lives in this page for the visit and is never written to the browser's lasting storage, where the next
 * person at this browser would see it without signing.
 */
function OnTheDesk({ onRead }: { onRead: (hires: Hires) => void }) {
  const { session, connect } = useApp();
  const [read, setRead] = useState<Hires | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const ask = async (before?: string) => {
    if (!session) return void connect();
    setBusy(true);
    setError(null);
    try {
      const page = await session.client.hires(before ? { before } : {});
      const next = before && read ? { ...page, hires: [...read.hires, ...page.hires], seats: read.seats } : page;
      setRead(next);
      onRead(next);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const mine = read && session && read.wallet.toLowerCase() === session.account.toLowerCase() ? read : null;
  return (
    <section class="stack" aria-labelledby="work-desk">
      <h2 id="work-desk">On this desk</h2>
      {!mine ? (
        <div class="stack-sm">
          <p class="muted">{session ? "Your wallet signs once to list what it holds on this desk, from any browser. The list is shown to that wallet only, and the signature moves no money." : "Connect a wallet to list what it holds on this desk, including hires started in another browser."}</p>
          {error !== null && <ProblemNotice error={error} onRetry={() => void ask()} />}
          <div>
            <Button busy={busy} onClick={() => void ask()}>
              {session ? "Sign and list your hires" : "Connect a wallet"}
            </Button>
          </div>
        </div>
      ) : mine.hires.length === 0 && mine.seats.length === 0 ? (
        <div class="empty">
          <p>
            <Addr value={mine.wallet} /> holds no hires on this desk.
          </p>
        </div>
      ) : (
        <div class="stack-sm">
          <p class="muted">
            What <Addr value={mine.wallet} /> holds here, newest first. This list is for this visit: it is not kept in this browser.
          </p>
          <ul class="work-list" aria-label="Hires on this desk">
            {mine.seats.map((s) => (
              <li key={`seat-${s.agentId}-${s.openedAt}`}>
                <A href={href.seat(s.agentId)} class="title">
                  Seat {s.agentId}
                </A>
                <span class="meta">
                  Opened {date(s.openedAt)} · paid to {date(s.endsAt)}
                </span>
                <Stamp size="sm" word={s.state === "active" ? "Active" : s.state === "grace" ? "Renewal due" : s.state === "releasing" ? "Ending" : "Ended"} tone={s.state === "active" || s.state === "grace" ? "live" : "plain"} />
              </li>
            ))}
            {mine.hires.map((h) => {
              const stamp = stampOf(h);
              return (
                <li key={h.taskId}>
                  <A href={href.task(h.taskId)} class="title">
                    {h.title}
                  </A>
                  <span class="meta">
                    {PRODUCT[h.product]} · task {short(h.taskId)} · {date(h.createdAt)}
                  </span>
                  <Stamp size="sm" word={stamp.word} tone={stamp.tone} />
                </li>
              );
            })}
          </ul>
          {error !== null && <ProblemNotice error={error} onRetry={() => void ask(mine.next ?? undefined)} />}
          {mine.next && (
            <div>
              <Button busy={busy} onClick={() => void ask(mine.next!)}>
                Sign and list older hires
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function WorkPage() {
  const { saved, anon, navigate } = useApp();
  usePage("Your work");
  const [desk, setDesk] = useState<Hires | null>(null);
  const all = saved.work();
  // Once the desk listed a wallet's hires, the browser's list shows only what the desk did not.
  const items = desk ? elsewhere(all, desk) : all;
  const tasks = items.filter((w) => w.kind === "task").slice(0, 30);
  const seats = items.filter((w) => w.kind === "seat");
  const submissions = items.filter((w) => w.kind === "submission");
  const [states, setStates] = useState<Record<string, TaskView | "gone">>({});
  const [lookup, setLookup] = useState("");

  useEffect(() => {
    for (const t of tasks) {
      anon.task(t.id).then(
        (task) => setStates((s) => ({ ...s, [t.id]: task })),
        () => setStates((s) => ({ ...s, [t.id]: "gone" })),
      );
    }
  }, []);

  return (
    <div class="wrap page">
      <header class="page-head">
        <h1 tabIndex={-1}>Your work</h1>
        <p class="lede">The hires, seats and listings this browser started or opened, and what your wallet holds on this desk once it signs for the list.</p>
      </header>

      <OnTheDesk onRead={setDesk} />

      <section class="section stack" aria-labelledby="work-tasks">
        <div class="section-head">
          <h2 id="work-tasks">{desk ? "Also kept in this browser" : "Kept in this browser"}</h2>
          <A href="/" class="btn btn-sm">
            Hire an agent
          </A>
        </div>
        {tasks.length === 0 ? (
          <div class="empty">
            <p>{desk ? "Nothing else is kept in this browser." : "No hires in this browser yet."}</p>
          </div>
        ) : (
          <ul class="work-list">
            {tasks.map((t) => {
              const task = states[t.id];
              const phase = task && task !== "gone" ? phaseOf(task, { terms: null, viewer: "client" }) : null;
              return (
                <li key={t.id}>
                  <A href={href.task(t.id)} class="title">
                    {t.title}
                  </A>
                  <span class="meta">
                    {t.product === "job" ? "Job" : t.product === "run" ? "Commissioned run" : "Seat"} · task {short(t.id)} · {date(t.at)}
                  </span>
                  {phase ? <Stamp size="sm" word={phase.stamp.word} tone={phase.stamp.tone} /> : task === "gone" ? <span class="pill">Not found</span> : <span class="skeleton" style={{ width: "70px", height: "20px" }} />}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section class="section stack" aria-labelledby="work-seats">
        <div class="section-head">
          <h2 id="work-seats">Seats kept in this browser</h2>
          <A href={href.seats()} class="btn btn-sm">
            Open a seat
          </A>
        </div>
        {seats.length === 0 ? (
          <div class="empty">
            <p>No seats in this browser yet.</p>
          </div>
        ) : (
          <ul class="work-list">
            {seats.map((s) => (
              <li key={s.id}>
                <A href={href.seat(s.id)} class="title">
                  Seat {s.id}
                </A>
                <span class="meta">Opened {date(s.at)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {submissions.length > 0 && (
        <section class="section stack" aria-labelledby="work-listings">
          <h2 id="work-listings">Listings</h2>
          <ul class="work-list">
            {submissions.map((s) => (
              <li key={s.id}>
                <A href={href.submission(s.id)} class="title">
                  {s.title}
                </A>
                <span class="meta">Submitted {date(s.at)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <form
        class="section stack"
        style={{ maxWidth: "560px" }}
        onSubmit={(e) => {
          e.preventDefault();
          if (UUID.test(lookup.trim())) navigate(href.task(lookup.trim().toLowerCase()));
        }}
      >
        <Field id="work-lookup" label="Follow a task by its id" hint="A task id looks like 6f1c0b8e-2d4a-4c3b-9e1f-0a2b3c4d5e6f. Anyone can follow a task; a private report still needs its client's or reviewer's wallet.">
          <input type="text" class="mono" id="work-lookup" value={lookup} onInput={(e) => setLookup(e.currentTarget.value)} spellcheck={false} autoComplete="off" />
        </Field>
        <div>
          <Button type="submit" disabled={!UUID.test(lookup.trim())}>
            Follow it
          </Button>
        </div>
      </form>
    </div>
  );
}

export function MissingPage({ path }: { path: string }) {
  usePage("Not found");
  return (
    <div class="wrap page">
      <header class="page-head">
        <h1 tabIndex={-1}>Nothing is here</h1>
        <p class="lede">This desk has no page at {path}.</p>
      </header>
      <div class="btn-row">
        <A href="/" class="btn btn-solid">
          Hire an agent
        </A>
        <A href={href.work()} class="btn">
          Your work
        </A>
        <a href="/agents" class="btn">
          Agents on the record
        </a>
      </div>
    </div>
  );
}
