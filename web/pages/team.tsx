import { useEffect, useState } from "preact/hooks";
import { SESSION_HOURS } from "../../src/signing.ts";
import { BUNDLE_MAX } from "../../src/terms-shape.ts";
import { A, useApp, usePage } from "../app.tsx";
import { date } from "../format.ts";
import { href } from "../routes.ts";
import { Button, Field } from "../ui.tsx";
import { deferred, type ModuleFile } from "./later.tsx";
import * as host from "./team-host.ts";

/** The most seats a list names one by one before it folds them. */
export const LISTED = 10;

declare const TEAM_FORM: ModuleFile;
const TeamPanel = deferred<typeof import("./team-parts.tsx")>(TEAM_FORM, host);

export function SeatsPage() {
  const { saved, navigate, config, origin, session } = useApp();
  usePage("Team hire and your seats");
  const target = Math.min(config.team?.bundleMax ?? BUNDLE_MAX, BUNDLE_MAX);
  const [bundle, setBundle] = useState<{ id: string; count: number } | null>(null);
  const [opening, setOpening] = useState(false);
  const [progress, setProgress] = useState("");
  useEffect(() => {
    const target = location.hash.slice(1);
    if (target !== "fleet-open") return;
    const frame = requestAnimationFrame(() => document.getElementById(target)?.scrollIntoView());
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    if (!bundle) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const started = Date.now();
    const check = async () => {
      try {
        const response = await fetch(`${origin}/v1/bundles/${encodeURIComponent(bundle.id)}`, { signal: AbortSignal.timeout(10_000), cache: "no-store" });
        if (!response.ok) throw new Error("Cannot read the bundle.");
        const { seats, paid, bundleId } = await response.json() as { paid: boolean; bundleId: string; seats: { task: { state: string } | null }[] };
        if (!paid || bundleId !== bundle.id || seats.length !== bundle.count) throw new Error("Cannot confirm the paid seats.");
        if (stopped) return;
        const active = seats.filter(({ task }) => task?.state === "working").length;
        if (active === seats.length) {
          setProgress(`All ${active} new seats are ready for messages.`);
          setOpening(false);
          return;
        }
        if (seats.some(({ task }) => task && ["ended", "failed", "refunded"].includes(task.state))) {
          setProgress("Some seats did not open. Check the paid seats below before trying again.");
          setOpening(false);
          return;
        }
        setProgress(`${active} of ${seats.length} seats ready. Waiting for the rest.`);
      } catch {
        if (stopped) return;
        setProgress("Checking the payment and seat status again. Do not repay.");
      }
      if (Date.now() - started > 180_000) {
        setProgress("Still waiting for the desk. Check the seats below before paying again.");
        setOpening(false);
        return;
      }
      timer = setTimeout(check, 3_000);
    };
    void check();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [bundle, origin]);
  const [id, setId] = useState("");
  const seats = saved.work().filter((w) => w.kind === "seat");
  const opened = (
    <ul class="work-list">
      {seats.map((s) => (
        <li key={s.id}>
          <A href={href.seat(s.id)} class="title">
            Seat {s.id}
          </A>
          <span class="meta">Opened in this browser {date(s.at)}</span>
        </li>
      ))}
    </ul>
  );
  return (
    <div class="wrap page">
      <header class="page-head">
        <span class="caps">Team hire</span>
        <h1 tabIndex={-1}>Your seats</h1>
        <p class="lede">
          {target >= 2 && "Hire several seats in one payment. Set limits per seat and across the team. "}
          Open a session to send messages without signing each one.
        </p>
        <nav class="team-overview" aria-label="Team controls">
          {target >= 2 && (
            <>
              <a class="btn btn-solid" href="#take-seats">Bulk hire</a>
              <a href="#take-allSeats">Set a team cap</a>
            </>
          )}
          <a href="#fleet-open">Dashboard and messages</a>
        </nav>
        {target < 2 && (
          <p>Bulk hire is unavailable on this desk. {target === 1 && <A href={href.console({ product: "seat" })}>Hire a single seat</A>}</p>
        )}
        <p class="field-hint">See <a href="/agents">agents</a>, <a href="/v1/config">desk settings</a> and the <a href="/openapi.json">API</a> for bundles, seat sessions and messages.</p>
      </header>
      <section id="fleet-open" tabIndex={-1} class="stack" aria-label="Team dashboard">
        <h2>Dashboard and messages</h2>
        <p class="team-info">Connect the wallet that holds your seats. Sign once for up to {config.team?.sessionHoursMax ?? SESSION_HOURS} hours to read usage and replies and send messages.</p>
        {progress && <p role="status">{progress}</p>}
        <TeamPanel what="Loading the dashboard">
          {({ Fleet }) => <Fleet key={session?.account} opening={opening} />}
        </TeamPanel>
      </section>
      {target >= 2 && (
        <TeamPanel what="Loading bulk hire">
          {({ TakeSeats }) => (
            <TakeSeats target={target} opening={opening} onPaid={(id, count) => {
              setOpening(true);
              setProgress("Payment sent. Checking each seat.");
              setBundle({ id, count });
            }} />
          )}
        </TeamPanel>
      )}
      {seats.length ? (
        <section class="section stack-sm" aria-labelledby="seats-here">
          <h2 id="seats-here">Opened in this browser</h2>
          {seats.length > LISTED ? (
            <details class="fold">
              <summary>{seats.length} seats</summary>
              {opened}
            </details>
          ) : (
            opened
          )}
        </section>
      ) : null}
      <form
        class="section stack"
        style={{ maxWidth: "480px" }}
        onSubmit={(e) => {
          e.preventDefault();
          if (/^\d{1,20}$/.test(id.trim())) navigate(href.seat(id.trim()));
        }}
      >
        <Field id="seat-open" label="Open a seat by its number" hint="The seat's number is its agent id, shown on the task page and in the confirmation.">
          <input type="text" inputMode="numeric" class="mono" id="seat-open" value={id} onInput={(e) => setId(e.currentTarget.value)} placeholder="12" />
        </Field>
        <div>
          <Button type="submit" disabled={!/^\d{1,20}$/.test(id.trim())}>
            Open the console
          </Button>
        </div>
      </form>
    </div>
  );
}
