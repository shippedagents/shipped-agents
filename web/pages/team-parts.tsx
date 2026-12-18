import type { Message, SeatView } from "./seat.tsx";
import type { Listing } from "../types.ts";
import { A, Button, capProblems, conflictsOf, dateTime, described, Field, Fragment, href, InviteNotice, LISTED, LIVE, Loadout, Meter, noFilters, Notice, openFor, ProblemNotice, reachOf, ReachSheet, RedeemInvite, seatRequest, SESSION_HOURS, shown, SKILL_LIMIT, SkillPicker, SkillSheet, Stamp, STATE_WORD, unitsOf, usdg, usdgText, useApp, useCatalog, useEffect, useInviteGate, useRef, useState } from "./team-host.ts";

/**
 * Several new seats in one bundle: a seat quote for each, then one signature and one payment for all of them, so a
 * team of a hundred asks no more of the wallet than a team of two.
 */
export function TakeSeats({ target, opening, onPaid }: { target: number; opening: boolean; onPaid: (id: string, count: number, settling?: boolean) => void }) {
  const { session, config, saved } = useApp();
  useEffect(() => {
    const id = location.hash.slice(1);
    if (id === "take-seats" || id === "take-allSeats") document.getElementById(id)?.scrollIntoView();
  }, []);
  const gated = useInviteGate(false);
  const closed = config.takesWork ? openFor(config, "seat") : "This desk is not taking work yet.";
  const [count, setCount] = useState("2");
  const [browse, setBrowse] = useState(false);
  const [selection, setSelection] = useState<Listing[]>([]);
  const [filters, setFilters] = useState(noFilters);
  const [sheet, setSheet] = useState<string | null>(null);
  const catalog = useCatalog(browse);
  const skills = selection.map((l) => l.id);
  const open = catalog.listings?.find((l) => l.id === sheet);
  const reach = reachOf(selection, catalog.bundled, session?.account ?? null);
  const conflicts = conflictsOf(skills, reach, SKILL_LIMIT);
  const mismatch = selection.filter((l) => {
    const files = catalog.bundled.get(l.id);
    return files && files.hash?.toLowerCase() !== l.skill.hash.toLowerCase();
  });
  const validSkills = !mismatch.length && !reach.unread.length && !conflicts.some((c) => c.kind === "blocking");
  const toggle = (id: string) => {
    const item = catalog.listings?.find((l) => l.id === id);
    if (skills.includes(id)) setSelection(selection.filter((l) => l.id !== id));
    else if (item) setSelection([...selection, item]);
  };
  const reread = () => {
    for (const l of selection) if (reach.unread.includes(l.id)) void catalog.retry(l).catch(setProblem);
  };
  const [brief, setBrief] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<unknown>(null);
  const [taken, setTaken] = useState<{ id: string; agentId: string }[] | null>(null);
  const [caps, setCaps] = useState({ model: "", spend: "", allSeats: "" });
  const errors = capProblems({ product: "seat", caps }, config);
  const validCaps = Object.keys(errors).length === 0;
  const model = unitsOf(caps.model) ?? BigInt(config.seats.modelCap);
  const spend = unitsOf(caps.spend) ?? BigInt(config.seats.spendCap);
  const across = unitsOf(caps.allSeats);
  const field = (kind: keyof typeof caps, label: string, error?: string | null) => {
    const id = `take-${kind}`;
    return (
      <Field id={id} label={label} optional error={error}>
        <div class="input-suffix">
          <input type="text" inputMode="decimal" class="mono" {...described(id, { error })} value={caps[kind]} onInput={(e) => setCaps({ ...caps, [kind]: e.currentTarget.value.replace(",", ".") })} autoComplete="off" />
          <span>USDG</span>
        </div>
      </Field>
    );
  };
  const n = Number(count);
  const okCount = /^[1-9]\d*$/.test(count) && n >= 2 && n <= target;
  const okBrief = brief.trim().length >= 20 && brief.trim().length <= 1_500;
  const total = okCount ? BigInt(config.prices.seat) * BigInt(n) : null;
  const amount = (units: bigint) => usdgText(units).replaceAll(",", "");
  const combined = okCount ? (model + spend) * BigInt(n) : 0n;
  const ceiling = across !== null && across < combined ? across : combined;
  const ready = !config.paused && !gated && !closed && okCount && okBrief && validCaps && validSkills && !busy && !opening;
  const take = async () => {
    if (!session || !ready || total === null) return;
    setBusy(true);
    setProblem(null);
    try {
      const request = seatRequest({ brief: brief.trim(), skills }, session.account, null);
      const skillPins = selection.map(({ id, version, skill }) => ({ id, version, hash: skill.hash }));
      const own = { model: amount(model), spend: amount(spend), ...(across !== null ? { allSeats: amount(across) } : {}) };
      const { bundleId, tasks } = await session.client.takeSeats({ ...request, caps: own }, n, { maxPrice: amount(total), skillPins });
      onPaid(bundleId, n);
      saved.note({ kind: "team", id: bundleId, product: "seat", title: `Team of ${tasks.length} seats`, at: Math.floor(Date.now() / 1000), seats: tasks.map((t) => t.agentId) });
      setTaken(tasks.map((t) => ({ id: t.id, agentId: t.agentId })));
      setBrief("");
    } catch (e) {
      // The payment was sent and has no receipt yet: the page follows the bundle until it settles or lapses.
      const pending = e as { code?: string; facts?: { bundleId?: string } };
      if (pending.code === "settlement_pending" && pending.facts?.bundleId) onPaid(pending.facts.bundleId, n, true);
      else setProblem(e);
    } finally {
      setBusy(false);
    }
  };
  const links = taken?.map((t, i) => (
    <Fragment key={t.id}>
      {i ? ", " : ""}
      <A href={href.seat(t.agentId)}>seat {t.agentId}</A>
    </Fragment>
  ));
  return (
    <section class="section stack-sm" aria-labelledby="take-seats">
      <h2 id="take-seats" tabIndex={-1}>Bulk hire</h2>
      <p class="team-info">Choose {target === 2 ? "two" : `2 to ${target}`} seats at {usdg(config.prices.seat)} each for a month. The desk checks availability and assigns agents to one brief. To pick a specific agent, <A href={href.console({ product: "seat" })}>hire a single seat</A>.</p>
      <p class="muted">Sign once and pay once, whatever the number of seats. If any seat is unavailable at payment, or the hire cannot be recorded, the desk declines or refunds the whole payment.</p>
      <RedeemInvite team />
      {config.paused ? <Notice role="status"><p>This desk has paused new hires. You can still manage existing seats.</p></Notice> : gated ? <InviteNotice /> : closed ? <Notice role="status"><p>{closed}</p></Notice> : null}
      {taken && (
        <Notice tone="gold" role="status">
          {taken.length > LISTED ? (
            <>
              <p>{taken.length} seats paid. They start once the hire is recorded.</p>
              <details class="fold">
                <summary>The seats</summary>
                <p>{links}</p>
              </details>
            </>
          ) : (
            <p>{taken.length} seats paid: {links}. They start once the hire is recorded.</p>
          )}
          <p>
            <a href="#fleet-open">Open the dashboard and messages</a>
          </p>
        </Notice>
      )}
      {problem !== null && <ProblemNotice error={problem} />}
      <div class="stack">
        <Field id="take-count" label="Seats" error={okCount || count === "" ? null : `From 2 to ${target}.`}>
          <input type="text" inputMode="numeric" class="mono" {...described("take-count", { error: okCount ? null : "x" })} disabled={busy} value={count} onInput={(e) => setCount(e.currentTarget.value.trim())} />
        </Field>
        <Field id="take-brief" label="What every seat works on" error={brief === "" || okBrief ? null : "Write 20 to 1,500 characters."}>
          <textarea rows={4} {...described("take-brief", { error: brief === "" || okBrief ? null : "x" })} disabled={busy} value={brief} onInput={(e) => setBrief(e.currentTarget.value)} />
        </Field>
        <section class="stack-sm" aria-labelledby="team-skills">
          <h3 id="team-skills">Skills for every seat</h3>
          <p>All seats start with the same catalog skills. Review what each one can read or spend before signing.</p>
          <Button size="sm" aria-expanded={browse} onClick={() => setBrowse(!browse)}>{browse ? "Close the catalog" : "Choose team skills"}</Button>
          {browse && (
            <div class="skill-browser" data-sheet={open ? "true" : undefined}>
              <SkillPicker catalog={catalog} chosen={skills} onToggle={toggle} locked={busy} filters={filters} onFilters={setFilters} sheet={sheet} onSheet={setSheet} conflicts={conflicts} />
              {open && <SkillSheet listing={open} catalog={catalog} chosen={skills.includes(open.id)} onToggle={() => toggle(open.id)} onClose={() => setSheet(null)} locked={busy} />}
            </div>
          )}
          <Loadout listings={catalog.listings} chosen={skills} onRemove={toggle} locked={busy} limit={SKILL_LIMIT} />
          {!!mismatch.length && <p class="field-error" role="alert">The files for {mismatch.map((l) => l.name).join(", ")} do not match the catalog. Remove those skills before hiring.</p>}
          {!!skills.length && !mismatch.length && <ReachSheet reach={reach} chosen={skills.length} conflicts={conflicts} id="team-reach" onRetry={reread} />}
        </section>
        <fieldset class="stack-sm" disabled={busy}>
          <legend>Monthly usage limits</legend>
          <p>The team cap limits usage across all seats on this wallet. It excludes the up-front hire payment.</p>
          <p>Each seat starts with the same limits. You can lower them separately later. Usage is billed at renewal{config.seats.markupBps ? ` with a ${config.seats.markupBps / 100}% handling fee` : " at cost"}.</p>
          {config.seats.modelReserve && <p>Each model request needs at least {usdg(config.seats.modelReserve)} available under both the model limit and any wallet limit. The desk holds that amount and bills only measured use.</p>}
          {field("model", "Model use per seat", errors.capModel)}
          {field("spend", "Spending per seat", errors.capSpend)}
          {field("allSeats", "Across all your seats", errors.capAllSeats)}
          <p class="field-hint">Blank fields keep the desk’s per-seat limits and any existing wallet limit. A new wallet limit replaces the previous one for every seat you hold here.</p>
        </fieldset>
        {validCaps && total !== null && (
          <div class="stack-sm" aria-live="polite">
            <p><strong>First month for these seats, up to {usdg(total + ceiling)}.</strong> Pay {usdg(total)} now and up to {usdg(ceiling)} in usage at renewal. Top-ups and the next month’s fee are separate.</p>
            <p>Up to {usdg(model)} for model use and {usdg(spend)} for purchases per seat. These {n} seats can use up to {usdg(ceiling)} together before top-ups.
            {across !== null ? ` Your wallet limit of ${usdg(across)} is shared with your existing seats.` : " Any lower wallet limit still applies."}
            </p>
          </div>
        )}
        <p class="field-hint">{okCount && total !== null ? `Your wallet asks twice: once to sign for all ${n} seats, then once for one payment of ${usdg(total)}.` : "Your wallet asks twice: once to sign for every seat, then once for one payment."}</p>
        <div>
          {session ? (
            <Button kind="solid" onClick={() => void take()} busy={busy} disabled={!ready}>
              {okCount ? `Sign and pay for ${n} seats` : "Sign and pay"}
            </Button>
          ) : (
            <p class="muted"><a href="#fleet-open">Connect your wallet</a> before hiring.</p>
          )}
        </div>
      </div>
    </section>
  );
}

interface Listed {
  wallet: string;
  expiresAt: number;
  seats: { seat: SeatView; messages: Message[] }[];
}

/** True for a refusal that means the session is gone: it ended, ran its hours, or was never opened here. */
const sessionGone = (error: unknown) => {
  const code = (error as { code?: string } | null)?.code ?? "";
  return code === "no_session" || code.startsWith("session_");
};

/** Every seat the connected wallet holds, on one session: each one's month and use, its latest messages, and a box to message it. */
export function Fleet({ opening }: { opening: boolean }) {
  const { session, connect, config } = useApp();
  const [list, setList] = useState<Listed | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [ended, setEnded] = useState<string | null>(null);
  const [hours, setHours] = useState(1);
  const [spend, setSpend] = useState("0");

  const request = useRef(0);
  const load = async () => {
    if (!session) return;
    const id = ++request.current;
    try {
      const seats = await session.client.seats.list();
      if (id !== request.current) return;
      setList(seats as unknown as Listed);
      setError(null);
    } catch (e) {
      if (id !== request.current) return;
      if (sessionGone(e)) setList(null);
      else setError(e);
    }
  };

  useEffect(() => {
    setList(null);
    setError(null);
    setEnded(null);
    if (!session) return;
    const id = ++request.current;
    void session.client.seats.session().then((active) => {
      if (active && id === request.current) return load();
    }).catch((e) => {
      if (id === request.current) setError(e);
    });
    return () => { request.current++; };
  }, [session, opening]);

  useEffect(() => {
    if (!list || busy) return;
    const pending = list.seats.some(({ messages }) => messages.some((m) => LIVE.has(m.state)));
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const refresh = async () => {
      if (!document.hidden) await load();
      if (!stopped) timer = setTimeout(refresh, 30_000);
    };
    timer = setTimeout(refresh, pending && !error ? 4000 : 30_000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [list, session, busy, error]);

  if (!session) {
    return (
      <Notice title="Connect the wallet that holds your seats" actions={<Button kind="solid" onClick={() => void connect()}>Connect wallet</Button>}>
        <p>Your seats are listed for the wallet that holds them, once it signs.</p>
      </Notice>
    );
  }

  const spendOk = /^\d{1,12}(\.\d{1,6})?$/.test(spend.trim());
  const spendError = spendOk ? null : "Give an amount in USDG, such as 0 or 5.";
  const openAll = async () => {
    if (!spendOk) return;
    setBusy(true);
    setError(null);
    setEnded(null);
    try {
      await session.client.seats.open({ hours, spend: spend.trim() });
      await load();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const end = async (every: boolean) => {
    setBusy(true);
    try {
      const done = every ? await session.client.seats.endAll() : await session.client.seats.end();
      const stopped = done.stopped ? ` ${done.stopped === 1 ? "1 message it sent had not started, and will not run." : `${done.stopped} messages it sent had not started, and will not run.`}` : "";
      request.current++;
      setList(null);
      setEnded(every ? `Every session on your seats is ended, here and elsewhere.${stopped}` : `The session is ended. Nothing more is read or sent on it.${stopped}`);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  if (!list) {
    return (
      <section class="stack-sm" aria-labelledby="fleet-sign">
        <h3 id="fleet-sign">Open a team session</h3>
        <p>
          Sign once to read every seat this wallet holds and send them messages for the hours you choose, without a signature for each message. Anyone who takes the session from this tab can do the same until it ends. Messages can make purchases only if you set an amount below. Model use still counts toward each seat’s limits and renewal bill. The agent can read seat notes and include them in its answer.
        </p>
        <p class="muted">The session cannot top up, renew, schedule, add contacts, skills or secrets, open a note or delete anything. Messages it sent that have not started when it ends never run.</p>
        <div class="row" style={{ alignItems: "flex-end" }}>
          <Field id="fleet-hours" label="Open for">
            <select id="fleet-hours" value={hours} onChange={(e) => setHours(Number(e.currentTarget.value))}>
              {[1, 2, 4, 8].filter((h) => h <= (config.team?.sessionHoursMax ?? SESSION_HOURS)).map((h) => (
                <option key={h} value={h}>
                  {h === 1 ? "1 hour" : `${h} hours`}
                </option>
              ))}
            </select>
          </Field>
          <Field id="fleet-spend" label="Its messages may pay in all" hint="Across every seat, within each seat's own allowance. 0 lets them pay nothing." error={spendError}>
            <div class="input-suffix">
              <input type="text" inputMode="decimal" class="mono" {...described("fleet-spend", { hint: true, error: spendError })} value={spend} onInput={(e) => setSpend(e.currentTarget.value.replace(",", "."))} autoComplete="off" />
              <span>USDG</span>
            </div>
          </Field>
        </div>
        {ended && <p role="status">{ended}</p>}
        {error !== null && <ProblemNotice error={error} />}
        <div class="btn-row">
          <Button kind="solid" busy={busy} disabled={!spendOk || opening} onClick={() => void openAll()}>
            Sign and open your seats
          </Button>
        </div>
      </section>
    );
  }

  return (
    <section class="stack" aria-labelledby="fleet-head">
      <div class="row" style={{ justifyContent: "space-between" }}>
        <h2 id="fleet-head">
          {list.seats.length === 1 ? "1 seat" : `${list.seats.length} seats`} held by <span class="mono">{list.wallet}</span>
        </h2>
        <div class="btn-row">
          <span class="field-hint">Open until {dateTime(list.expiresAt)}</span>
          <Button size="sm" busy={busy} onClick={() => void end(false)}>
            End this session
          </Button>
          <Button size="sm" kind="quiet" busy={busy} onClick={() => void end(true)}>
            Sign and end every session on your seats
          </Button>
        </div>
      </div>
      {error !== null && <ProblemNotice error={error} />}
      {list.seats.length === 0 ? (
        <p>This wallet holds no seat on this desk now.</p>
      ) : (
        <ul class="fleet">
          {list.seats.map((item) => (
            <FleetSeat key={item.seat.agentId} item={item} onSent={load} folded={list.seats.length > LISTED} />
          ))}
        </ul>
      )}
    </section>
  );
}

/** One seat. In a long list it is folded to a line, with its state and its latest message's, until it is opened. */
function FleetSeat({ item, onSent, folded }: { item: Listed["seats"][number]; onSent: () => Promise<void>; folded: boolean }) {
  const { session, config } = useApp();
  const { seat, messages } = item;
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<unknown>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const field = `fleet-message-${seat.agentId}`;
  const length = text.trim().length;

  const send = async (event: Event) => {
    event.preventDefault();
    if (!session || length === 0) return;
    setSending(true);
    setProblem(null);
    try {
      const sent = await session.client.seats.message(seat.agentId, text.trim());
      setWarnings(sent.warnings ?? []);
      setText("");
      await onSent();
    } catch (e) {
      setProblem(e);
    } finally {
      setSending(false);
    }
  };

  const stamp = <Stamp size="sm" word={STATE_WORD[seat.state]} tone={seat.state === "active" ? "live" : "stopped"} />;
  const body = (
    <>
      <p class="field-hint">{seat.state === "grace" ? `Month over. Data kept until ${dateTime(seat.graceUntil ?? seat.endsAt)}.` : `This month ends ${dateTime(seat.endsAt)}.`}</p>
      {seat.usage && (
        <div class="meters">
          <Meter label={config.seats.modelReserve ? "Model use this month, used or held" : "Model use this month"} cap={seat.usage.model} />
          <Meter label="Spending this month" cap={seat.usage.spend} />
          {seat.usage.allSeats && <Meter label={config.seats.modelReserve ? "All seats, used or held" : "All your seats together"} cap={seat.usage.allSeats} />}
        </div>
      )}
      {messages.length ? (
        <ul class="legend" aria-label={`Seat ${seat.agentId}'s latest messages`}>
          {messages.map((m) => (
            <li key={m.id}>
              <span class="mono">{dateTime(m.createdAt)}</span> {MESSAGE_WORD[m.state] ?? "Done"}: {shown(clip(m.text ?? "", 160))}
              {m.result && <p>{shown(clip(m.result.summary || m.result.body, 320))}</p>}
            </li>
          ))}
        </ul>
      ) : (
        <p class="field-hint">No messages yet.</p>
      )}
      {seat.state === "active" && (
        <form class="stack-sm" onSubmit={send}>
          <Field id={field} label={`Message seat ${seat.agentId}`} count={{ n: length, max: 10_000 }}>
            <textarea {...described(field, {})} value={text} onInput={(e) => setText(e.currentTarget.value)} rows={2} placeholder="Draft replies to the three newest partner threads." />
          </Field>
          {problem !== null && <ProblemNotice error={problem} />}
          {warnings.map((w) => (
            <Notice key={w} tone="gold">
              <p>{w}</p>
            </Notice>
          ))}
          <div>
            <Button kind="solid" type="submit" busy={sending} disabled={length === 0 || length > 10_000}>
              Send
            </Button>
          </div>
        </form>
      )}
    </>
  );
  if (folded) {
    const latest = messages[0];
    return (
      <li class="fleet-seat">
        <details onToggle={(e) => setOpen(e.currentTarget.open)}>
          <summary>
            <span>Seat {seat.agentId}</span>
            <span class="muted">{latest ? MESSAGE_WORD[latest.state] ?? "Done" : "No messages"}</span>
            {stamp}
          </summary>
          {open && (
            <div class="stack-sm">
              <p><A href={href.seat(seat.agentId)}>Open seat {seat.agentId}</A></p>
              {body}
            </div>
          )}
        </details>
      </li>
    );
  }
  return (
    <li class="fleet-seat stack-sm">
      <div class="row" style={{ justifyContent: "space-between" }}>
        <h3>
          <A href={href.seat(seat.agentId)}>Seat {seat.agentId}</A>
        </h3>
        {stamp}
      </div>
      {body}
    </li>
  );
}

const MESSAGE_WORD: Record<string, string> = { working: "Working", failed: "Stopped" };
const clip = (text: string, most: number) => (text.length > most ? `${text.slice(0, most - 1)}…` : text);
