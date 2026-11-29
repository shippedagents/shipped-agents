import { useEffect, useState } from "preact/hooks";
import type { TaskView } from "../../src/client.ts";
import { A, useApp, usePage } from "../app.tsx";
import { date, short } from "../format.ts";
import { href } from "../routes.ts";
import { phaseOf } from "../task.ts";
import { Button, Field, Stamp } from "../ui.tsx";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function WorkPage() {
  const { saved, anon, navigate } = useApp();
  usePage("Your work");
  const items = saved.work();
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
        <p class="lede">The hires, seats and listings this browser started or opened. Nothing here is sent anywhere; another browser has its own list.</p>
      </header>

      <section class="stack" aria-labelledby="work-tasks">
        <div class="section-head">
          <h2 id="work-tasks">Hires</h2>
          <A href="/" class="btn btn-sm">
            Hire an agent
          </A>
        </div>
        {tasks.length === 0 ? (
          <div class="empty">
            <p>No hires in this browser yet.</p>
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
          <h2 id="work-seats">Seats</h2>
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
