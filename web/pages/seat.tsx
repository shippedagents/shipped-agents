import { createContext, Fragment } from "preact";
import { usdgText } from "../../src/client/checks.ts";
import { capProblems, unitsOf } from "../console.ts";
import { seatRequest } from "../hire.ts";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import type { ShippedAgents } from "../../src/client.ts";
import { shown } from "../../src/hostile.ts";
import { A, useApp, usePage } from "../app.tsx";
import { problemOf } from "../errors.ts";
import { bytes, date, dateTime, percent, plural, relative, span, usdg } from "../format.ts";
import { href, SEAT_TABS, type SeatTab } from "../routes.ts";
import { Button, described, Disclosure, download, Field, Loading, Markdown, Notice, ProblemNotice, Skeleton, Stamp, useNow } from "../ui.tsx";
import { Payments } from "./report.tsx";
import { ContactsTab, SchedulesTab, SecretsTab, SkillsTab } from "./seat-tools.tsx";

export interface Cap {
  used: string;
  cap: string;
  percent: number;
}

export interface SeatView {
  agentId: string;
  client: string;
  state: "active" | "grace" | "releasing" | "released";
  since: number;
  endsAt: number;
  graceUntil: number | null;
  renews: boolean;
  endedBy: string | null;
  inbox: string | null;
  usage: { model: Cap; spend: Cap; allSeats?: Cap | null; reached: "model" | "spend" | "allSeats" | null } | null;
  /** The caps the month runs under before top-ups, and the wallet's across its seats, in USDG units. */
  caps?: { model: string; spend: string; allSeats: string | null } | null;
  credit: string;
  notices: { at: number; text: string }[];
  next: string | null;
}

interface Message {
  id: string;
  state: string;
  source: "client" | "session" | "schedule" | "mail";
  text: string | null;
  createdAt: number;
  updatedAt: number;
  error: string | null;
  notice: string | null;
  result: { summary: string; body: string; stuck: string[]; payments: unknown[] } | null;
  report: string | null;
}

const TAB_NAMES: Record<SeatTab, string> = { messages: "Messages", skills: "Skills", secrets: "Secrets", contacts: "Mail contacts", schedules: "Schedules", billing: "Usage and billing", notes: "Notes", settings: "Delete data" };
const LIVE = new Set(["paying", "opening", "awaiting_funds", "working"]);

interface SeatCtx {
  agentId: string;
  seat: SeatView;
  reload: () => void;
  /** Runs a seat read, signing a fresh read proof when the desk refuses a stale one. */
  read: <T>(run: (reader: ShippedAgents) => Promise<T>) => Promise<T>;
}

const Ctx = createContext<SeatCtx | null>(null);
export const useSeat = () => useContext(Ctx)!;

/** A read on the seat that loads once, and again on `reload` or when `deps` change. */
export function useSeatData<T>(run: (reader: ShippedAgents) => Promise<T>, deps: unknown[] = []) {
  const { read } = useSeat();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let stop = false;
    setError(null);
    read(run).then(
      (d) => !stop && setData(d),
      (e) => !stop && setError(e),
    );
    return () => {
      stop = true;
    };
  }, [round, ...deps]);
  return { data, error, reload: () => setRound((n) => n + 1), setData };
}

export function SeatsPage() {
  const { saved, navigate } = useApp();
  usePage("Your seats");
  const [id, setId] = useState("");
  const seats = saved.work().filter((w) => w.kind === "seat");
  return (
    <div class="wrap page">
      <header class="page-head">
        <h1 tabIndex={-1}>Your seats</h1>
        <p class="lede">Every seat your wallet holds on this desk, with its month, what it used and its latest messages. One signature opens them all for up to eight hours, and messages then go without a signature each.</p>
      </header>
      <Fleet />
      <TakeSeats />
      {seats.length ? (
        <section class="section stack-sm" aria-labelledby="seats-here">
          <h2 id="seats-here">Opened in this browser</h2>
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

interface Listed {
  wallet: string;
  expiresAt: number;
  seats: { seat: SeatView; messages: Message[] }[];
}

/**
 * Several new seats in one bundle: a seat quote for each, one engagement signed for each, then one payment for all of
 * them. The page says before anything is signed how many times the wallet will ask.
 */
function TakeSeats() {
  const { session, config } = useApp();
  const [count, setCount] = useState("2");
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
  const okCount = Number.isInteger(n) && n >= 2 && n <= 25;
  const okBrief = brief.trim().length >= 20 && brief.trim().length <= 1_500;
  const total = okCount ? BigInt(config.prices.seat) * BigInt(n) : null;
  const amount = (units: bigint) => usdgText(units).replaceAll(",", "");
  const combined = okCount ? (model + spend) * BigInt(n) : 0n;
  const ceiling = across !== null && across < combined ? across : combined;
  const take = async (event: Event) => {
    event.preventDefault();
    if (!session || !okCount || !okBrief || !validCaps || total === null) return;
    setBusy(true);
    setProblem(null);
    try {
      const request = seatRequest({ brief: brief.trim(), skills: [] }, session.account, null);
      const own = { model: amount(model), spend: amount(spend), ...(across !== null ? { allSeats: amount(across) } : {}) };
      const { tasks } = await session.client.takeSeats({ ...request, caps: own }, n, { maxPrice: amount(total) });
      setTaken(tasks.map((t) => ({ id: t.id, agentId: t.agentId })));
      setBrief("");
    } catch (e) {
      setProblem(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section class="section stack-sm" aria-labelledby="take-seats">
      <h2 id="take-seats">Take several seats at once</h2>
      <p class="muted">Each seat is its own month with its own agent and its own engagement on the record, paid together in one payment. Every seat is taken, or none is and nothing is charged.</p>
      {taken && (
        <Notice tone="gold" role="status">
          <p>
            {taken.length} seats paid:{" "}
            {taken.map((t, i) => (
              <Fragment key={t.id}>
                {i ? ", " : ""}
                <A href={href.seat(t.agentId)}>seat {t.agentId}</A>
              </Fragment>
            ))}
            . Each starts once its engagement is recorded.
          </p>
        </Notice>
      )}
      {problem !== null && <ProblemNotice error={problem} />}
      <form class="stack" onSubmit={take}>
        <Field id="take-count" label="Seats" error={okCount || count === "" ? null : "From 2 to 25."}>
          <input type="text" inputMode="numeric" class="mono" {...described("take-count", { error: okCount ? null : "x" })} disabled={busy} value={count} onInput={(e) => setCount(e.currentTarget.value.trim())} />
        </Field>
        <Field id="take-brief" label="What every seat works on" error={brief === "" || okBrief ? null : "Write 20 to 1,500 characters."}>
          <textarea rows={4} {...described("take-brief", { error: brief === "" || okBrief ? null : "x" })} disabled={busy} value={brief} onInput={(e) => setBrief(e.currentTarget.value)} />
        </Field>
        <fieldset class="stack-sm" disabled={busy}>
          <legend>Monthly usage limits</legend>
          <p>Each seat starts with the same limits. You can lower them separately later. Usage is billed at renewal{config.seats.markupBps ? ` with a ${config.seats.markupBps / 100}% handling fee` : " at cost"}.</p>
          {config.seats.modelReserve && <p>Each model request needs at least {usdg(config.seats.modelReserve)} available under both the model limit and any wallet limit. The desk holds that amount and bills only measured use.</p>}
          {field("model", "Model use per seat", errors.capModel)}
          {field("spend", "Spending per seat", errors.capSpend)}
          {field("allSeats", "Across all your seats", errors.capAllSeats)}
          <p class="field-hint">Blank fields keep the desk’s per-seat limits and any existing wallet limit. A new wallet limit replaces the previous one for every seat you hold here.</p>
        </fieldset>
        {validCaps && okCount && (
          <p aria-live="polite">
            Up to {usdg(model)} for model use and {usdg(spend)} for purchases per seat. These {n} seats can use up to {usdg(ceiling)} together before top-ups.
            {across !== null ? ` Your wallet limit of ${usdg(across)} is shared with your existing seats.` : " Any lower wallet limit still applies."}
          </p>
        )}
        <p class="field-hint">{okCount && total !== null ? `Your wallet asks you to sign ${n + 1} times: once for each of the ${n} seats' engagements, then once for one payment of ${usdg(total)} for all of them.` : "Your wallet asks you to sign once for each seat's engagement, then once for one payment for all of them."}</p>
        <div>
          {session ? (
            <Button kind="solid" type="submit" busy={busy} disabled={!okCount || !okBrief || !validCaps || busy}>
              {okCount ? `Sign ${n} engagements and pay` : "Sign and pay"}
            </Button>
          ) : (
            <p class="muted">Connect your wallet above to take seats.</p>
          )}
        </div>
      </form>
    </section>
  );
}

/** True for a refusal that means the session is gone: it ended, ran its hours, or was never opened here. */
const sessionGone = (error: unknown) => {
  const code = (error as { code?: string } | null)?.code ?? "";
  return code === "no_session" || code.startsWith("session_");
};

/** Every seat the connected wallet holds, on one session: each one's month and use, its latest messages, and a box to message it. */
function Fleet() {
  const { session, connect } = useApp();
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
  }, [session]);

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
      <section class="stack-sm" aria-labelledby="fleet-open">
        <h2 id="fleet-open">All your seats on one signature</h2>
        <p>
          Sign once to read every seat this wallet holds and send them messages for the hours you choose, without a signature for each message. Anyone who takes the session from this tab can do the same until it ends. Messages can make purchases only if you set an amount below. Model use still counts toward each seat’s limits and renewal bill. The agent can read seat notes and include them in its answer.
        </p>
        <p class="muted">The session cannot top up, renew, schedule, add contacts, skills or secrets, open a note or delete anything. Messages it sent that have not started when it ends never run.</p>
        <div class="row" style={{ alignItems: "flex-end" }}>
          <Field id="fleet-hours" label="Open for">
            <select id="fleet-hours" value={hours} onChange={(e) => setHours(Number(e.currentTarget.value))}>
              {[1, 2, 4, 8].map((h) => (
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
          <Button kind="solid" busy={busy} disabled={!spendOk} onClick={() => void openAll()}>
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
            <FleetSeat key={item.seat.agentId} item={item} onSent={load} />
          ))}
        </ul>
      )}
    </section>
  );
}

function FleetSeat({ item, onSent }: { item: Listed["seats"][number]; onSent: () => Promise<void> }) {
  const { session, config } = useApp();
  const { seat, messages } = item;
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

  return (
    <li class="fleet-seat stack-sm">
      <div class="row" style={{ justifyContent: "space-between" }}>
        <h3>
          <A href={href.seat(seat.agentId)}>Seat {seat.agentId}</A>
        </h3>
        <Stamp size="sm" word={STATE_WORD[seat.state]} tone={seat.state === "active" ? "live" : "stopped"} />
      </div>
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
              <span class="mono">{dateTime(m.createdAt)}</span> {m.state === "working" ? "Working" : m.state === "failed" ? "Stopped" : "Done"}: {shown(clip(m.text ?? "", 160))}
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
    </li>
  );
}

const clip = (text: string, most: number) => (text.length > most ? `${text.slice(0, most - 1)}…` : text);

export function SeatPage({ agentId, tab }: { agentId: string; tab: SeatTab }) {
  const { session, connect, saved } = useApp();
  const [seat, setSeat] = useState<SeatView | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  usePage(`Seat ${agentId}: ${TAB_NAMES[tab]}`);

  const read = async <T,>(run: (reader: ShippedAgents) => Promise<T>): Promise<T> => {
    if (!session) throw new Error("no_wallet");
    try {
      return await run(session.reader);
    } catch (e) {
      if ((e as { status?: number }).status !== 401) throw e;
      session.expireReads();
      return run(session.reader);
    }
  };

  const open = async () => {
    setBusy(true);
    setError(null);
    try {
      const s = (await read((r) => r.seat.status(agentId))) as unknown as SeatView;
      setSeat(s);
      saved.note({ kind: "seat", id: agentId, product: "seat", title: `Seat ${agentId}`, at: Math.floor(Date.now() / 1000) });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  // A new wallet is a new reader: the seat is opened again under it.
  useEffect(() => {
    setSeat(null);
    setError(null);
    if (session?.readsFresh(agentId)) void open();
  }, [session?.account, agentId]);

  if (!seat) {
    const p = error ? problemOf(error) : null;
    const notHolder = (error as { status?: number } | null)?.status === 403;
    const noSeat = (error as { status?: number } | null)?.status === 404;
    return (
      <div class="wrap page">
        <nav class="crumbs caps" aria-label="Breadcrumb">
          <A href={href.seats()}>Your seats</A>
          <span aria-hidden="true">/</span>
          <span>Seat {agentId}</span>
        </nav>
        <header class="page-head">
          <h1 tabIndex={-1}>Seat {agentId}</h1>
          <p class="lede">The console opens for the wallet that holds this seat. To open it, your wallet signs once to read the seat's lists for 8 hours in this tab: its messages and results, notes by name, usage, schedules and contacts. Every change still asks for its own signature, and reading moves no money.</p>
        </header>
        <div class="stack" style={{ maxWidth: "720px" }}>
          {notHolder ? (
            <Notice title="This wallet does not hold the seat">
              <p>Switch to the wallet that took seat {agentId}, then open it again.</p>
            </Notice>
          ) : noSeat ? (
            <Notice title="Nobody holds this seat">
              <p>Seat {agentId} is not held by any client now. If it was yours, its month may have ended and its data been wiped.</p>
            </Notice>
          ) : p ? (
            <ProblemNotice error={error} />
          ) : null}
          <div class="btn-row">
            <Button kind="solid" size="lg" busy={busy} onClick={session ? open : () => void connect()}>
              {session ? "Sign and open the console" : "Connect the seat's wallet"}
            </Button>
          </div>
          {busy && <Loading what="Confirm in your wallet" />}
        </div>
      </div>
    );
  }

  return (
    <Ctx.Provider value={{ agentId, seat, reload: open, read }}>
      <div class="wrap page">
        <nav class="crumbs caps" aria-label="Breadcrumb">
          <A href={href.seats()}>Your seats</A>
          <span aria-hidden="true">/</span>
          <span>Seat {agentId}</span>
        </nav>
        <SeatHead />
        <div class="console">
          <nav class="tabs" aria-label="Seat console">
            {SEAT_TABS.map((t) => (
              <A key={t} href={href.seat(agentId, t)} class="tab" aria-current={t === tab ? "page" : undefined}>
                {TAB_NAMES[t]}
              </A>
            ))}
          </nav>
          <section aria-labelledby="tab-title" class="stack">
            <h2 id="tab-title" class="visually-hidden">
              {TAB_NAMES[tab]}
            </h2>
            {tab === "messages" && <MessagesTab />}
            {tab === "skills" && <SkillsTab />}
            {tab === "secrets" && <SecretsTab />}
            {tab === "contacts" && <ContactsTab />}
            {tab === "schedules" && <SchedulesTab />}
            {tab === "billing" && <BillingTab />}
            {tab === "notes" && <NotesTab />}
            {tab === "settings" && <DeleteTab />}
          </section>
        </div>
      </div>
    </Ctx.Provider>
  );
}

const STATE_WORD: Record<SeatView["state"], string> = { active: "Active", grace: "Month over", releasing: "Releasing", released: "Released" };
/** An operator ended the seat before its month was over: it cannot be renewed. */
const endedEarly = (seat: SeatView) => seat.endedBy === "operator";

/** The read session this tab holds on the seat: until when it reads without a signature, and two ways to end it. */
function ReadSession() {
  const { agentId } = useSeat();
  const { session } = useApp();
  const [, redraw] = useState(0);
  const [busy, setBusy] = useState<"one" | "all" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [ended, setEnded] = useState<string | null>(null);
  const kept = session?.sessionFor(agentId) ?? null;
  const end = async (all: boolean) => {
    if (!session) return;
    setBusy(all ? "all" : "one");
    setError(null);
    try {
      if (all) {
        const { ended: n } = await session.client.seat.sessions.endAll(agentId);
        await session.reader.seat.sessions.end(agentId).catch(() => undefined);
        setEnded(`${plural(n, "read session")} ended on this seat. The next read asks your wallet again.`);
      } else {
        await session.reader.seat.sessions.end(agentId);
        setEnded("Reading on this seat is ended in this tab. The next read asks your wallet again.");
      }
      redraw((n) => n + 1);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div class="stack-sm">
      <p class="field-hint" role="status">
        {kept ? `This tab reads the seat's lists without asking your wallet until ${dateTime(kept.expiresAt)}, when reading ends by itself. Every change still asks for its own signature.` : (ended ?? "Each read asks your wallet until a read session is open in this tab.")}
      </p>
      {error !== null && <ProblemNotice error={error} />}
      <div class="btn-row">
        {kept && (
          <Button size="sm" busy={busy === "one"} onClick={() => void end(false)}>
            End reading on this seat
          </Button>
        )}
        <Button size="sm" kind="quiet" busy={busy === "all"} onClick={() => void end(true)}>
          End every read session on this seat
        </Button>
      </div>
    </div>
  );
}

function SeatHead() {
  const { config } = useApp();
  const { seat, agentId } = useSeat();
  const now = useNow(30_000);
  const until = seat.state === "grace" && seat.graceUntil ? seat.graceUntil : seat.endsAt;
  return (
    <header class="seat-head">
      <div class="row" style={{ justifyContent: "space-between" }}>
        <h1 tabIndex={-1}>Seat {agentId}</h1>
        <Stamp word={STATE_WORD[seat.state]} tone={seat.state === "active" ? "live" : seat.state === "grace" ? "plain" : "stopped"} size="lg" />
      </div>
      <p class="lede">
        {seat.state === "active"
          ? seat.renews
            ? `Paid through ${dateTime(seat.endsAt)}, ${relative(seat.endsAt, now)}, including the renewal you paid for. Nothing renews by itself after that.`
            : `This month ends ${dateTime(seat.endsAt)}, ${relative(seat.endsAt, now)}. Nothing renews by itself: the seat continues only if you pay a renewal quote.`
          : seat.state === "grace" && endedEarly(seat)
            ? `This seat was ended early and cannot be renewed. It takes no new messages, and your data is kept until ${dateTime(until)}, ${relative(until, now)}, then wiped. To continue, take a new seat.`
            : seat.state === "grace"
              ? `The month ended. The seat takes no new messages, and your data is kept until ${dateTime(until)}, ${relative(until, now)}. Renew before then to continue.`
              : "The seat is being released. Its notes, memory, mail and mail contacts, skills, secrets, schedules, and the text and results of its messages are wiped before the agent works for anyone else."}
      </p>
      <ReadSession />
      {seat.next && (
        <Notice tone="gold" title="Next">
          <p>{seat.next}</p>
        </Notice>
      )}
      {seat.notices.length > 0 && (
        <Disclosure summary={`Notices from the desk (${seat.notices.length})`} open={seat.notices.length === 1}>
          <ul class="legend" style={{ marginTop: 0 }}>
            {seat.notices.map((n) => (
              <li key={n.at + n.text}>
                <span class="mono">{dateTime(n.at)}</span> {n.text}
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
      {seat.usage && (
        <div class="meters">
          <Meter label={config.seats.modelReserve ? "Model use this month, used or held" : "Model use this month"} cap={seat.usage.model} />
          <Meter label="Spending this month" cap={seat.usage.spend} />
          {seat.usage.allSeats && <Meter label={config.seats.modelReserve ? "All seats, used or held" : "All your seats together"} cap={seat.usage.allSeats} />}
        </div>
      )}
    </header>
  );
}

export function Meter({ label, cap }: { label: string; cap: Cap }) {
  const p = Math.min(100, Math.max(0, cap.percent));
  return (
    <div class="meter">
      <div class="meter-row">
        <span>{label}</span>
        <span class="mono">
          {usdg(cap.used)} of {usdg(cap.cap)}
        </span>
      </div>
      <div class="meter-bar" data-high={p >= 80 ? "true" : undefined} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(p)} aria-label={`${label}: ${percent(p)}`}>
        <span style={{ width: `${p}%` }} />
      </div>
    </div>
  );
}

const SOURCE: Record<Message["source"], string> = { client: "You", session: "You, on a session", schedule: "Your schedule", mail: "Mail to the seat" };

function MessagesTab() {
  const { session } = useApp();
  const { agentId, seat, read, reload: reloadSeat } = useSeat();
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<unknown>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [paused, setPaused] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pause = useRef(6000);

  const load = async (manual = false) => {
    if (!manual && !session?.readsFresh(agentId)) {
      setPaused(true);
      return;
    }
    setPaused(false);
    try {
      const page = await read((r) => r.seat.results(agentId, { limit: 20 }));
      const list = page.messages as unknown as Message[];
      setMessages((old) => {
        const changed = JSON.stringify(old?.map((m) => [m.id, m.state, m.updatedAt])) !== JSON.stringify(list.map((m) => [m.id, m.state, m.updatedAt]));
        pause.current = changed ? 6000 : Math.min(30_000, pause.current * 1.5);
        return list;
      });
      setNext(page.next);
      setError(null);
      if (list.some((m) => LIVE.has(m.state))) timer.current = setTimeout(() => void load(), pause.current);
    } catch (e) {
      setError(e);
    }
  };

  useEffect(() => {
    void load(true);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [agentId]);

  const older = async () => {
    if (!next) return;
    const page = await read((r) => r.seat.results(agentId, { before: next, limit: 20 }));
    setMessages((m) => [...(m ?? []), ...(page.messages as unknown as Message[])]);
    setNext(page.next);
  };

  const send = async (event: Event) => {
    event.preventDefault();
    if (!session || !text.trim()) return;
    setSending(true);
    setSendError(null);
    try {
      const sent = await session.client.seat.message(agentId, text.trim());
      setWarnings(sent.warnings ?? []);
      setText("");
      if (timer.current) clearTimeout(timer.current);
      pause.current = 4000;
      await load(true);
    } catch (e) {
      setSendError(e);
      if ((e as { status?: number }).status === 410) reloadSeat();
    } finally {
      setSending(false);
    }
  };

  const length = text.trim().length;
  const closed = seat.state !== "active";
  const used = (sendError as { code?: string } | null)?.code === "usage_cap";
  return (
    <>
      <form class="composer" onSubmit={send}>
        <Field id="seat-message" label="Send the seat a message" hint="Each message becomes a task of its own. The agent reads it with its notes, its skills and the latest part of your earlier messages, so write each one to stand on its own." count={{ n: length, max: 10_000 }}>
          <textarea {...described("seat-message", { hint: true })} value={text} onInput={(e) => setText(e.currentTarget.value)} rows={4} disabled={closed} placeholder="Draft replies to the three newest partner threads." />
        </Field>
        {sendError !== null &&
          (used ? (
            <Notice title="This month's allowance is used" actions={<A href={href.seat(agentId, "billing")} class="btn btn-sm">Top up</A>}>
              <p>New messages are refused until you top up or the next month starts.</p>
            </Notice>
          ) : (
            <ProblemNotice error={sendError} />
          ))}
        {warnings.map((w) => (
          <Notice key={w} tone="gold">
            <p>{w}</p>
          </Notice>
        ))}
        <div class="row" style={{ justifyContent: "space-between" }}>
          <p class="field-hint" style={{ flex: "1 1 280px" }}>
            Signing proves the message comes from the wallet that holds the seat. Each signature sends it once and moves no money. The work counts against this month's allowance.
          </p>
          <Button kind="solid" type="submit" busy={sending} disabled={closed || length === 0 || length > 10_000}>
            Sign and send
          </Button>
        </div>
        {closed && <p class="field-error">{seat.state !== "grace" ? "This seat has ended, so it takes no messages." : endedEarly(seat) ? "This seat was ended early, so it takes no messages." : "The seat's month is over, so it takes no messages. Renew it from Usage and billing."}</p>}
      </form>

      {paused && (
        <Notice tone="quiet" title="Updates paused" actions={<Button size="sm" onClick={() => void load(true)}>Sign and refresh</Button>}>
          <p>Following the seat needs a fresh read signature every few minutes, and this page does not open your wallet by itself.</p>
        </Notice>
      )}
      {error !== null && <ProblemNotice error={error} onRetry={() => void load(true)} />}
      {messages === null ? (
        <Skeleton lines={5} />
      ) : messages.length === 0 ? (
        <div class="empty">
          <p>No messages yet. Send the seat its first piece of work above.</p>
        </div>
      ) : (
        <ol class="thread" aria-label="Messages, newest first">
          {messages.map((m) => (
            <MessageItem key={m.id} message={m} />
          ))}
        </ol>
      )}
      {next && (
        <div>
          <Button onClick={() => void older()}>Show older messages</Button>
        </div>
      )}
    </>
  );
}

function MessageItem({ message: m }: { message: Message }) {
  const now = useNow(60_000);
  const live = LIVE.has(m.state);
  const [full, setFull] = useState(false);
  const long = (m.result?.body.length ?? 0) > 1200;
  return (
    <li class="msg">
      <div class="msg-you">
        <div class="msg-meta">
          <span class="caps">
            {SOURCE[m.source]} · {relative(m.createdAt, Math.max(now, m.createdAt))}
          </span>
          <Stamp size="sm" word={live ? "Working" : m.state === "failed" ? "Stopped" : m.state === "delivered" || m.state === "paid" ? "Done" : m.state} tone={live ? "live" : m.state === "failed" ? "stopped" : "shipped"} />
        </div>
        <p class="text">{m.text ?? "No text is kept for this message."}</p>
      </div>
      {m.notice && (
        <Notice role="status">
          <p>{m.notice}</p>
        </Notice>
      )}
      {m.result ? (
        <div class="msg-reply">
          <p class="summary">{shown(m.result.summary)}</p>
          <div style={full || !long ? undefined : { maxHeight: "320px", overflow: "hidden" }}>
            <Markdown source={shown(m.result.body)} />
          </div>
          {long && (
            <div>
              <Button size="sm" onClick={() => setFull(!full)}>
                {full ? "Show less" : "Show the whole result"}
              </Button>
            </div>
          )}
          {m.result.stuck.length > 0 && (
            <div class="stack-sm">
              <h3 style={{ fontSize: "15px" }}>Where it got stuck</h3>
              <ul style={{ paddingLeft: "1.2em" }}>
                {m.result.stuck.map((s) => (
                  <li key={s}>{shown(s)}</li>
                ))}
              </ul>
            </div>
          )}
          {m.result.payments.length > 0 && <Payments payments={m.result.payments as never} />}
          {m.report && (
            <div class="btn-row">
              <A href={href.report(m.id)} class="btn btn-sm">
                Read and check the report
              </A>
            </div>
          )}
        </div>
      ) : m.error ? (
        <div class="msg-reply">
          <p>
            <strong style={{ fontWeight: 500 }}>It stopped.</strong> {shown(m.error)}
          </p>
        </div>
      ) : live ? (
        <div class="msg-reply">
          <Loading what={`The agent is working on it. Started ${span(now - m.createdAt)} ago.`} />
        </div>
      ) : null}
    </li>
  );
}

interface Statement {
  months: { taskId: string; start: number; end: number; endedAt: number | null; model: { turns: number; cost: string; charge: string; cap: string; percent: number }; spend: { items: { label: string; symbol: string; amount: string; cost: string | null }[]; cost: string; charge: string; cap: string; percent: number } }[];
  bills: { taskId: string; fee: string; usage: { charge: string; credit: string; due: string } | null; total: string }[];
  unbilled: { from: number; to: number; cost: string; charge: string };
  credit: string;
  markupBps: number;
  topups: { id: string; state: string; model: string; spend: string; amount: string; createdAt: number; paidAt: number | null }[];
}

function BillingTab() {
  const { session, config } = useApp();
  const { agentId, seat, reload } = useSeat();
  const { data, error, reload: again } = useSeatData((r) => r.seat.usage(agentId) as unknown as Promise<Statement>, [agentId]);
  const [model, setModel] = useState("");
  const [spend, setSpend] = useState("");
  const [busy, setBusy] = useState<"topup" | "cancel" | "lower" | null>(null);
  const [lowered, setLowered] = useState({ model: "", spend: "", allSeats: "" });
  const [problem, setProblem] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const AMOUNT = /^\d{0,9}(\.\d{1,6})?$/;
  const valid = (v: string) => v === "" || (AMOUNT.test(v) && v !== ".");
  const total = (Number(model || 0) + Number(spend || 0)).toFixed(6).replace(/\.?0+$/, "");
  const canTop = valid(model) && valid(spend) && Number(total) > 0 && seat.state === "active";

  const topup = async (event: Event) => {
    event.preventDefault();
    if (!session || !canTop) return;
    setBusy("topup");
    setProblem(null);
    setDone(null);
    try {
      await session.client.seat.topup(agentId, { model: model || "0", spend: spend || "0" }, { maxPrice: total });
      setDone(`Paid ${total} USDG. The allowance rises once the payment settles.`);
      setModel("");
      setSpend("");
      again();
      reload();
    } catch (e) {
      setProblem(e);
    } finally {
      setBusy(null);
    }
  };

  // A cap here only goes lower, to more than 0: each typed amount below the cap in force, or empty to leave it.
  const units = (v: string) => BigInt(Math.round(Number(v) * 1e6));
  const lowerProblem = (kind: "model" | "spend" | "allSeats") => {
    const v = lowered[kind];
    if (v === "") return null;
    if (!valid(v) || Number(v) <= 0) return "Write an amount above 0, such as 20 or 12.5.";
    const now = seat.caps?.[kind] ?? null;
    return now !== null && units(v) >= BigInt(now) ? `The cap is ${usdg(now)}. A cap here only goes lower; a top-up raises it.` : null;
  };
  const canLower = seat.state === "active" && (["model", "spend", "allSeats"] as const).some((k) => lowered[k] !== "") && (["model", "spend", "allSeats"] as const).every((k) => lowerProblem(k) === null);
  const lower = async (event: Event) => {
    event.preventDefault();
    if (!session || !canLower) return;
    setBusy("lower");
    setProblem(null);
    setDone(null);
    try {
      await session.client.seat.lowerCaps(agentId, Object.fromEntries(Object.entries(lowered).filter(([, v]) => v !== "")));
      setDone("The caps are lowered. New messages and purchases are held to them now, for the rest of this month.");
      setLowered({ model: "", spend: "", allSeats: "" });
      again();
      reload();
    } catch (e) {
      setProblem(e);
    } finally {
      setBusy(null);
    }
  };

  const cancel = async () => {
    if (!session) return;
    setBusy("cancel");
    setProblem(null);
    try {
      await session.client.seat.cancelRenewal(agentId);
      setDone("The renewal is taken back. Its fee goes back to the wallet that paid, and the seat ends with this month.");
      reload();
    } catch (e) {
      setProblem(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      {done && (
        <Notice tone="gold" role="status">
          <p>{done}</p>
        </Notice>
      )}
      {problem !== null && <ProblemNotice error={problem} />}
      <section class="stack">
        <div class="section-head">
          <h3 style={{ fontSize: "22px", fontFamily: "var(--display)", fontWeight: 300 }}>Pay for more use in advance</h3>
        </div>
        <p class="muted">When the month's model use or spending reaches its cap, new messages are refused until a top-up or the next month. A top-up raises the cap for this month and is paid now over x402, with the same checks as a quote. Anything unused counts as credit on your next bill.</p>
        <form class="stack" onSubmit={topup}>
          <div class="meters">
            <Field id="top-model" label="Model use" error={valid(model) ? null : "Write an amount such as 20 or 12.5."}>
              <div class="input-suffix">
                <input type="text" inputMode="decimal" class="mono" {...described("top-model", { error: valid(model) ? null : "x" })} value={model} onInput={(e) => setModel(e.currentTarget.value.replace(",", "."))} placeholder="0" />
                <span>USDG</span>
              </div>
            </Field>
            <Field id="top-spend" label="Spending" error={valid(spend) ? null : "Write an amount such as 20 or 12.5."}>
              <div class="input-suffix">
                <input type="text" inputMode="decimal" class="mono" {...described("top-spend", { error: valid(spend) ? null : "x" })} value={spend} onInput={(e) => setSpend(e.currentTarget.value.replace(",", "."))} placeholder="0" />
                <span>USDG</span>
              </div>
            </Field>
          </div>
          <p class="field-hint">Your wallet signs the order, then a payment authorization of {canTop ? `${total} USDG` : "the total"} to the desk's till. No transaction, no gas.</p>
          <div>
            <Button kind="solid" type="submit" busy={busy === "topup"} disabled={!canTop || busy !== null}>
              {canTop ? `Sign and pay ${total} USDG` : "Sign and pay"}
            </Button>
          </div>
        </form>
      </section>

      {seat.state === "active" && seat.caps && (
        <section class="stack section">
          <h3 style={{ fontSize: "22px", fontFamily: "var(--display)", fontWeight: 300 }}>Lower a cap</h3>
          <p class="muted">
            This month runs under {usdg(seat.caps.model)} of model use and {usdg(seat.caps.spend)} of spending before top-ups{seat.caps.allSeats ? `, and your seats together under ${usdg(seat.caps.allSeats)}` : ""}. Lower any of them for the rest of the month; a cap here only goes lower, and your next renewal carries the caps its terms name.
          </p>
          <form class="stack" onSubmit={lower}>
            <div class="meters">
              <Field id="lower-model" label="Lower model use to" error={lowerProblem("model")}>
                <div class="input-suffix">
                  <input type="text" inputMode="decimal" class="mono" {...described("lower-model", { error: lowerProblem("model") })} value={lowered.model} onInput={(e) => setLowered({ ...lowered, model: e.currentTarget.value.replace(",", ".") })} placeholder={usdg(seat.caps.model).replace(/ USDG$/, "")} />
                  <span>USDG</span>
                </div>
              </Field>
              <Field id="lower-spend" label="Lower spending to" error={lowerProblem("spend")}>
                <div class="input-suffix">
                  <input type="text" inputMode="decimal" class="mono" {...described("lower-spend", { error: lowerProblem("spend") })} value={lowered.spend} onInput={(e) => setLowered({ ...lowered, spend: e.currentTarget.value.replace(",", ".") })} placeholder={usdg(seat.caps.spend).replace(/ USDG$/, "")} />
                  <span>USDG</span>
                </div>
              </Field>
              <Field id="lower-all" label="Lower your seats together to" error={lowerProblem("allSeats")}>
                <div class="input-suffix">
                  <input type="text" inputMode="decimal" class="mono" {...described("lower-all", { error: lowerProblem("allSeats") })} value={lowered.allSeats} onInput={(e) => setLowered({ ...lowered, allSeats: e.currentTarget.value.replace(",", ".") })} placeholder={seat.caps.allSeats ? usdg(seat.caps.allSeats).replace(/ USDG$/, "") : "none"} />
                  <span>USDG</span>
                </div>
              </Field>
            </div>
            <p class="field-hint">Your wallet signs the new caps. Nothing is paid.</p>
            <div>
              <Button type="submit" busy={busy === "lower"} disabled={!canLower || busy !== null}>
                Sign and lower
              </Button>
            </div>
          </form>
        </section>
      )}

      <section class="stack section">
        <h3 style={{ fontSize: "22px", fontFamily: "var(--display)", fontWeight: 300 }}>Renewal</h3>
        {(seat.state === "active" || seat.state === "grace") && !endedEarly(seat) ? (
          <>
            <p class="muted">
              {seat.renews ? "A renewal you paid for starts when this month ends. Nothing renews by itself after it." : "Nothing renews by itself. To keep the seat, pay a renewal quote."} Renewal opens {span(config.seats.renewWindow)} before the month ends, and stays open after it ends until the seat's data is wiped. The quote bills next month's fee and the usage since your last bill, which the statement below itemises.
            </p>
            <div class="btn-row">
              <A href={href.console({ renew: agentId })} class="btn btn-solid">
                Renew seat {agentId}
              </A>
              {seat.renews && (
                <Button busy={busy === "cancel"} disabled={busy !== null} onClick={cancel}>
                  Cancel renewal
                </Button>
              )}
            </div>
            {seat.renews && <p class="field-hint">Cancelling takes back the renewal you paid for. Its month has not started, so its fee comes back in full and the seat ends with this month.</p>}
          </>
        ) : seat.state === "grace" ? (
          <p class="muted">This seat was ended early and cannot be renewed. Its data is wiped when the grace period ends. To continue, take a new seat.</p>
        ) : (
          <p class="muted">This seat has ended. Its data is wiped before the agent works for anyone else.</p>
        )}
      </section>

      <section class="stack section">
        <h3 style={{ fontSize: "22px", fontFamily: "var(--display)", fontWeight: 300 }}>Statement</h3>
        {error !== null ? (
          <ProblemNotice error={error} onRetry={again} />
        ) : !data ? (
          <Skeleton lines={4} />
        ) : (
          <>
            <dl class="terms">
              <dt>Not billed yet</dt>
              <dd>
                {usdg(data.unbilled.charge)} <span class="muted">since {date(data.unbilled.from)}, with a {data.markupBps / 100}% markup on cost</span>
              </dd>
              <dt>Credit</dt>
              <dd>{usdg(data.credit)} <span class="muted">from top-ups, used against your next bill</span></dd>
            </dl>
            {data.months.map((m) => (
              <Disclosure key={m.taskId} summary={`${date(m.start)} to ${date(m.endedAt ?? m.end)}`}>
                <dl class="terms">
                  <dt>Model</dt>
                  <dd>
                    {plural(m.model.turns, "turn")}, {usdg(m.model.charge)} of {usdg(m.model.cap)} ({percent(m.model.percent)})
                  </dd>
                  <dt>Spending</dt>
                  <dd>
                    {usdg(m.spend.charge)} of {usdg(m.spend.cap)} ({percent(m.spend.percent)})
                  </dd>
                  {m.spend.items.map((i, n) => (
                    <Fragment key={n}>
                      <dt class="muted">{i.label}</dt>
                      <dd>{i.cost ? usdg(i.cost) : `${i.amount} ${i.symbol}, not billed`}</dd>
                    </Fragment>
                  ))}
                </dl>
              </Disclosure>
            ))}
            {data.bills.length > 0 && (
              <table class="payments">
                <caption class="caps">Bills</caption>
                <thead>
                  <tr>
                    <th scope="col">Month's fee</th>
                    <th scope="col">Usage</th>
                    <th scope="col">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {data.bills.map((b) => (
                    <tr key={b.taskId}>
                      <td data-label="Month's fee" class="amount">{usdg(b.fee)}</td>
                      <td data-label="Usage" class="amount">{b.usage ? `${usdg(b.usage.charge)} less ${usdg(b.usage.credit)} credit` : "None"}</td>
                      <td data-label="Total" class="amount">{usdg(b.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {data.topups.length > 0 && (
              <table class="payments">
                <caption class="caps">Top-ups</caption>
                <thead>
                  <tr>
                    <th scope="col">Ordered</th>
                    <th scope="col">Amount</th>
                    <th scope="col">State</th>
                  </tr>
                </thead>
                <tbody>
                  {data.topups.map((t) => (
                    <tr key={t.id}>
                      <td data-label="Ordered">{dateTime(t.createdAt)}</td>
                      <td data-label="Amount" class="amount">{usdg(t.amount)}</td>
                      <td data-label="State">{t.state === "paid" ? "Paid" : t.state === "open" ? "Waiting for payment" : t.state === "paying" ? "Settling" : t.state === "expired" ? "Expired, not paid" : "Void"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </section>
    </>
  );
}

function NotesTab() {
  const { session } = useApp();
  const { agentId, seat, read } = useSeat();
  const { data, error, reload } = useSeatData((r) => r.seat.notes.list(agentId), [agentId]);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [problem, setProblem] = useState<unknown>(null);
  const remove = async (name: string) => {
    if (!session) return;
    setRemoving(name);
    setProblem(null);
    setDone(null);
    try {
      await session.client.seat.notes.remove(agentId, name);
      setDone(`The note ${name} is removed. The agent can write it again.`);
      reload();
    } catch (e) {
      setProblem(e);
    } finally {
      setRemoving(null);
    }
  };
  const exportAll = async () => {
    setBusy(true);
    setProblem(null);
    try {
      download(`seat-${agentId}-notes.md`, await read((r) => r.seat.notes.export(agentId)), "text/markdown");
    } catch (e) {
      setProblem(e);
    } finally {
      setBusy(false);
    }
  };
  if (error !== null) return <ProblemNotice error={error} onRetry={reload} />;
  if (!data) return <Skeleton lines={5} />;
  return (
    <>
      <div class="row" style={{ justifyContent: "space-between" }}>
        <p class="muted" style={{ flex: "1 1 320px" }}>
          The notes the agent keeps for this seat, sealed on the desk. Export them as one Markdown file whenever you like; they are wiped when the seat is released.
        </p>
        <Button kind="solid" busy={busy} disabled={data.notes.length === 0} onClick={exportAll}>
          Export all notes
        </Button>
      </div>
      {problem !== null && <ProblemNotice error={problem} />}
      {done !== null && (
        <p class="muted" role="status">
          {done}
        </p>
      )}
      {data.notes.length === 0 ? (
        <div class="empty">
          <p>The agent has kept no notes yet. It writes them as it works on your messages.</p>
        </div>
      ) : (
        <div class="stack">
          {data.notes.map((n) =>
            n.unreadable || n.bytes === null ? (
              <div key={n.name} class="row">
                <span class="path">{n.name}</span>
                <Button size="sm" busy={removing === n.name} disabled={removing !== null || seat.state === "releasing"} onClick={() => void remove(n.name)}>
                  Remove it
                </Button>
                <span class="meta-line">This note's stored copy can no longer be opened, so it is left out of the export. Remove it; the agent can write it again.</span>
              </div>
            ) : (
              <Note key={n.name} name={n.name} size={n.bytes} />
            ),
          )}
        </div>
      )}
    </>
  );
}

/** One note, read from the desk the first time it is opened. */
function Note({ name, size }: { name: string; size: number }) {
  const { agentId, read } = useSeat();
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = () => {
    if (text !== null) return;
    setError(null);
    read((r) => r.seat.notes.read(agentId, name)).then((markdown) => setText(markdown.replace(/^# .*\n+/, "")), setError);
  };
  return (
    <details class="disclosure" onToggle={(e) => e.currentTarget.open && load()}>
      <summary>
        {name} · {bytes(size)}
      </summary>
      <div class="disclosure-body">{error !== null ? <ProblemNotice error={error} onRetry={load} /> : text === null ? <Loading what="Reading the note" /> : <Markdown source={shown(text)} />}</div>
    </details>
  );
}

function DeleteTab() {
  const { session } = useApp();
  const { agentId, reload } = useSeat();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ deleted: boolean; parts: { name: string; clean: boolean }[] } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const wipe = async () => {
    if (!session) return;
    setBusy(true);
    setError(null);
    try {
      setResult(await session.client.seat.deleteData(agentId));
      reload();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="danger-zone">
      <h3 style={{ fontSize: "22px", fontFamily: "var(--display)", fontWeight: 300 }}>Delete everything the seat holds</h3>
      <p>This wipes the seat's notes, memory, mail, skills, secrets, schedules and the contents of its messages, now. The seat keeps running, empty, until its month ends. It cannot be undone, so export the notes first if you want them.</p>
      {result ? (
        <Notice tone={result.deleted ? "gold" : "ink"} role="status" title={result.deleted ? "Everything was deleted" : "Some parts could not be wiped yet"}>
          <ul class="legend" style={{ marginTop: 0 }}>
            {result.parts.map((p) => (
              <li key={p.name}>
                {p.name}: {p.clean ? "wiped" : "not wiped yet; the desk logged it for its operator, and releasing the seat wipes it again"}
              </li>
            ))}
          </ul>
        </Notice>
      ) : (
        <>
          <Field id="delete-confirm" label={`Type ${agentId} to confirm`}>
            <input type="text" inputMode="numeric" class="mono" id="delete-confirm" value={typed} onInput={(e) => setTyped(e.currentTarget.value)} autoComplete="off" />
          </Field>
          {error !== null && <ProblemNotice error={error} />}
          <div>
            <Button kind="solid" busy={busy} disabled={typed.trim() !== agentId} onClick={wipe}>
              Sign and delete the seat's data
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

