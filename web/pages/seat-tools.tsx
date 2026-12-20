import { scheduleProblem } from "../../src/schedule.ts";
import { cadence, DAY_NAMES, DAYS, upcoming, type Plan } from "../schedule.ts";
import type { Listing } from "../types.ts";
import type { Report } from "../skills.ts";
import { A, bundleOf, Button, dateTime, described, Field, Findings, FolderPick, hostOf, href, Notice, plural, ProblemNotice, short, shown, Skeleton, usdg, useApp, useEffect, useNow, useRef, useSeat, useSeatData, useState } from "./seat-host.ts";

interface SkillEntry {
  name: string;
  version: string;
  hash: string;
  source: "built-in" | "catalog" | "upload";
  at: number;
  productVersion: number | null;
}

const SOURCE: Record<SkillEntry["source"], string> = { "built-in": "Built in", catalog: "From the catalog", upload: "Uploaded by you" };

export function SkillsTab() {
  const { session, anon } = useApp();
  const { agentId, seat, read } = useSeat();
  const [current, setCurrent] = useState<SkillEntry[] | null>(null);
  const [listed, setListed] = useState<Listing[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);

  const load = () => {
    setError(null);
    // As the holder: the public list shows the seat's own skills by hash alone.
    read((r) => r.seat.skills.list(agentId)).then((s) => setCurrent(s.skills as SkillEntry[]), setError);
    anon.catalog.list().then((c) => setListed(c.products as Listing[]), setError);
  };
  useEffect(load, [agentId]);

  const act = async (key: string, run: () => Promise<unknown>, message: string) => {
    if (!session) return;
    setBusy(key);
    setActionError(null);
    setDone(null);
    try {
      await run();
      setDone(message);
      load();
    } catch (e) {
      setActionError(e);
    } finally {
      setBusy(null);
    }
  };

  const active = seat.state === "active";
  const picked = new Set((current ?? []).filter((s) => s.source === "catalog").map((s) => s.name));
  return (
    <>
      {done && (
        <Notice tone="gold" role="status">
          <p>{done}</p>
        </Notice>
      )}
      {actionError !== null && <ProblemNotice error={actionError} />}
      {error !== null && <ProblemNotice error={error} onRetry={load} />}
      <section class="stack">
        <h3 style={{ fontSize: "22px", fontFamily: "var(--display)", fontWeight: 300 }}>Loaded now</h3>
        <p class="muted">The skills the agent loads for this seat's next task. Each one's hash is on the seat's public record.</p>
        {current === null ? (
          <Skeleton lines={3} />
        ) : current.length === 0 ? (
          <div class="empty">
            <p>No skills beyond the built-in tools.</p>
          </div>
        ) : (
          <ul class="files">
            {current.map((s) => (
              <li key={s.name}>
                <span>
                  <strong style={{ fontWeight: 500 }}>{s.name}</strong> <span class="muted">version {s.version}</span>
                </span>
                {s.source === "built-in" ? (
                  <span class="pill">Built in</span>
                ) : (
                  <Button size="sm" busy={busy === `remove:${s.name}`} disabled={!active || busy !== null} onClick={() => act(`remove:${s.name}`, () => session!.client.seat.skills.remove(agentId, s.name), `Removed ${s.name}. It is not loaded from the next task on.`)}>
                    Remove
                  </Button>
                )}
                <span class="meta-line">
                  {SOURCE[s.source]} · <span class="addr">{short(s.hash)}</span> · since {dateTime(s.at)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section class="stack section">
        <h3 style={{ fontSize: "22px", fontFamily: "var(--display)", fontWeight: 300 }}>From the catalog</h3>
        {listed === null ? (
          <Skeleton lines={3} />
        ) : listed.length === 0 ? (
          <div class="empty">
            <p>Nothing is listed in the catalog yet.</p>
          </div>
        ) : (
          <div class="cards">
            {listed.map((p) => (
              <div key={p.id} class="card">
                <div class="row">
                  <h4>{p.name}</h4>
                  <span class="pill">Version {p.version}</span>
                </div>
                <p class="muted" style={{ fontSize: "14px" }}>
                  {p.description}
                </p>
                <p class="field-hint">
                  <span class="mono">{hostOf(p.site) ?? p.site}</span> ·{" "}
                  <a href={href.listing(p.id)} target="_blank" rel="noopener">
                    Listing and files
                  </a>
                </p>
                <div>
                  {picked.has(p.id) ? (
                    <Button size="sm" busy={busy === `pick:${p.id}`} disabled={!active || busy !== null} onClick={() => act(`pick:${p.id}`, () => session!.client.seat.skills.select(agentId, p.id), `${p.name} now loads its listed version.`)}>
                      Move to the listed version
                    </Button>
                  ) : (
                    <Button size="sm" kind="solid" busy={busy === `pick:${p.id}`} disabled={!active || busy !== null} onClick={() => act(`pick:${p.id}`, () => session!.client.seat.skills.select(agentId, p.id), `Added ${p.name}. It loads from the next task on.`)}>
                      Sign and add
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <section class="stack section">
        <h3 style={{ fontSize: "22px", fontFamily: "var(--display)", fontWeight: 300 }}>Upload your own</h3>
        <p class="muted">A skill of your own, for this seat only. Uploading one with the same name replaces it.</p>
        <FolderPick id="seat-skill-folder" onPicked={setReport} disabled={!active} />
        {report && <Findings report={report} />}
        {report?.checked.ok && (
          <div class="stack-sm">
            <p class="field-hint">Signing sends these {report.checked.files.length} files to seat {agentId}, once. It moves no money.</p>
            <div>
              <Button kind="solid" busy={busy === "upload"} disabled={!active || busy !== null} onClick={() => act("upload", () => session!.client.seat.skills.install(agentId, bundleOf(report.entries)), `Installed ${report.checked.name}. It loads from the next task on.`).then(() => setReport(null))}>
                Sign and upload {report.checked.name}
              </Button>
            </div>
          </div>
        )}
      </section>
    </>
  );
}

interface SecretInfo {
  skill: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  /** Stored, but its sealed value no longer opens: requests that need it are refused until it is stored again. */
  unreadable?: true;
}

const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

export function SecretsTab() {
  const { session } = useApp();
  const { agentId, seat, read } = useSeat();
  const [skills, setSkills] = useState<SkillEntry[] | null>(null);
  const [secrets, setSecrets] = useState<SecretInfo[] | null>(null);
  const [skill, setSkill] = useState("");
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const { anon } = useApp();

  useEffect(() => {
    read((r) => r.seat.skills.list(agentId)).then((s) => {
      const list = (s.skills as SkillEntry[]).filter((k) => k.source !== "built-in");
      setSkills(list);
      if (list[0] && !skill) setSkill(list[0].name);
    }, setError);
  }, [agentId]);

  const run = async (key: string, work: () => Promise<void>) => {
    if (!session) return;
    setBusy(key);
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

  const list = () => run("list", async () => setSecrets(((await session!.client.seat.secrets.list(agentId)).secrets as SecretInfo[]) ?? []));
  const put = (event: Event) => {
    event.preventDefault();
    void run("put", async () => {
      await session!.client.seat.secrets.put(agentId, skill, name, value);
      setValue("");
      setDone(`${name} is stored for ${skill}. This page cannot show it again.`);
      if (secrets) setSecrets([...secrets.filter((s) => !(s.skill === skill && s.name === name)), { skill, name, createdAt: Math.floor(Date.now() / 1000), updatedAt: Math.floor(Date.now() / 1000) }]);
    });
  };
  const storeAgain = (s: SecretInfo) => {
    setSkill(s.skill);
    setName(s.name);
    setValue("");
    document.getElementById("secret-value")?.focus();
  };
  const nameError = name && !SECRET_NAME.test(name) ? "Capital letters, digits and underscores, starting with a letter, such as ACME_API_KEY." : null;
  const active = seat.state === "active";

  return (
    <>
      {seat.modelKey && <ModelKeyPanel key={seat.agentId} info={seat.modelKey} />}
      <p class="muted">A secret is a key a skill needs, such as an API key. The value is sent once and sealed on the desk, and this page can never show it again. Tools put it into requests by name; the agent's model never sees it.</p>
      {done && (
        <Notice tone="gold" role="status">
          <p>{done}</p>
        </Notice>
      )}
      {error !== null && <ProblemNotice error={error} />}
      <section class="stack">
        <h3 style={{ fontSize: "22px", fontFamily: "var(--display)", fontWeight: 300 }}>Stored</h3>
        {secrets === null ? (
          <div class="stack-sm">
            <p class="field-hint">Listing the names signs a message with your wallet. Values are never listed.</p>
            <div>
              <Button busy={busy === "list"} disabled={busy !== null} onClick={list}>
                Sign and show the names
              </Button>
            </div>
          </div>
        ) : secrets.length === 0 ? (
          <div class="empty">
            <p>No secrets are stored on this seat.</p>
          </div>
        ) : (
          <ul class="files">
            {secrets.map((s) => (
              <li key={`${s.skill}/${s.name}`}>
                <span class="path">
                  {s.name} <span class="muted">for {s.skill}</span>
                </span>
                {s.unreadable ? (
                  <>
                    <Button size="sm" disabled={!active || busy !== null} onClick={() => storeAgain(s)}>
                      Store it again
                    </Button>
                    <span class="meta-line">The stored value can no longer be opened, so requests that need it are refused. Store it again to use it.</span>
                  </>
                ) : (
                  <>
                    <Button size="sm" busy={busy === `del:${s.skill}/${s.name}`} disabled={!active || busy !== null} onClick={() => run(`del:${s.skill}/${s.name}`, async () => {
                      await session!.client.seat.secrets.delete(agentId, s.skill, s.name);
                      setSecrets(secrets.filter((x) => x !== s));
                      setDone(`${s.name} is deleted. Requests that need it are refused from now on.`);
                    })}>
                      Delete
                    </Button>
                    <span class="meta-line">Set {dateTime(s.updatedAt)}</span>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      <form class="stack section" onSubmit={put}>
        <h3 style={{ fontSize: "22px", fontFamily: "var(--display)", fontWeight: 300 }}>Set a secret</h3>
        {skills !== null && skills.length === 0 ? (
          <div class="empty">
            <p>A secret belongs to one of the seat's skills, and this seat has none besides the built-in tools.</p>
            <div class="btn-row">
              <A href={href.seat(agentId, "skills")} class="btn btn-sm">
                Add a skill
              </A>
            </div>
          </div>
        ) : (
          <>
            <Field id="secret-skill" label="Skill" hint="Only requests made under this skill can send the secret.">
              <select id="secret-skill" value={skill} onChange={(e) => setSkill(e.currentTarget.value)}>
                {(skills ?? []).map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field id="secret-name" label="Name" hint="As the skill's shipped.json lists it under secrets." error={nameError}>
              <input type="text" class="mono" {...described("secret-name", { hint: true, error: nameError })} value={name} onInput={(e) => setName(e.currentTarget.value.toUpperCase())} placeholder="ACME_API_KEY" autoComplete="off" spellcheck={false} />
            </Field>
            <Field id="secret-value" label="Value" hint="Sent once with your signature. Setting it again replaces it.">
              <input type="password" class="mono" id="secret-value" value={value} onInput={(e) => setValue(e.currentTarget.value)} autoComplete="new-password" spellcheck={false} maxLength={8192} />
            </Field>
            <div>
              <Button kind="solid" type="submit" busy={busy === "put"} disabled={!active || busy !== null || !skill || !name || Boolean(nameError) || !value}>
                Sign and store
              </Button>
            </div>
          </>
        )}
      </form>
    </>
  );
}

/** The Anthropic API key a seat on the client's own key runs on: replaced or removed with the holder's signature, never shown. */
function ModelKeyPanel({ info: initial }: { info: { month: "own" | "desk"; storedAt: number | null; checkedAt: number | null } }) {
  const { session } = useApp();
  const { agentId, seat } = useSeat();
  const [info, setInfo] = useState(initial);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState<"put" | "delete" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<string | null>(null);
  const active = seat.state === "active" || seat.state === "grace";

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
      const { modelKey } = await session!.client.modelKey.replace({ seat: agentId }, value.trim());
      setValue("");
      setInfo({ ...info, storedAt: modelKey.storedAt, checkedAt: modelKey.checkedAt });
      setDone("The new key is stored, and Anthropic accepted it. The agent uses it from its next model call.");
    });
  };
  const remove = () =>
    run("delete", async () => {
      const { detail } = await session!.client.modelKey.remove({ seat: agentId });
      setInfo({ ...info, storedAt: null, checkedAt: null });
      setDone(detail);
    });

  return (
    <section class="stack" aria-labelledby="model-key-head">
      <h3 id="model-key-head" style={{ fontSize: "22px", fontFamily: "var(--display)", fontWeight: 300 }}>
        Your Anthropic API key
      </h3>
      <p class="muted">
        {info.month === "own" ? "This month runs on your own key: the agent's model calls go to Anthropic on it, and Anthropic bills them to your account. The seat's model cap still applies." : "Your next paid month runs on your own key."} The key is sealed on the desk and sent only to Anthropic's API. This page cannot show it.
      </p>
      <p class="meta-line">{info.storedAt === null ? "No key is stored, so the seat takes no message until you store one." : `Stored ${dateTime(info.storedAt)}. Anthropic last accepted it ${dateTime(info.checkedAt ?? info.storedAt)}.`}</p>
      {done && (
        <Notice tone="gold" role="status">
          <p>{done}</p>
        </Notice>
      )}
      {error !== null && <ProblemNotice error={error} />}
      <form class="stack-sm" onSubmit={put}>
        <Field id="model-key" label={info.storedAt === null ? "Key" : "New key"} hint="From the Claude Console, under API keys. The desk checks it with Anthropic before it replaces the stored key.">
          <input type="password" class="mono" {...described("model-key", { hint: true })} value={value} onInput={(e) => setValue(e.currentTarget.value)} autoComplete="off" spellcheck={false} maxLength={512} />
        </Field>
        <div class="btn-row">
          <Button kind="solid" type="submit" busy={busy === "put"} disabled={!active || busy !== null || !value.trim()}>
            Sign and store
          </Button>
          {info.storedAt !== null && (
            <Button busy={busy === "delete"} disabled={!active || busy !== null} onClick={() => void remove()}>
              Remove the key
            </Button>
          )}
        </div>
      </form>
      <p class="field-hint">Removing the key stops a message under way at the agent's next model call.</p>
    </section>
  );
}

interface Contact {
  address: string;
  source: "client" | "named" | "sent" | "wrote";
  at: number;
}

const CONTACT_SOURCE: Record<Contact["source"], string> = { client: "Added by you", named: "Named in one of your messages", sent: "The seat wrote to it", wrote: "Wrote first; cannot wake the seat until you allow it" };
const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

export function ContactsTab() {
  const { config, session } = useApp();
  const { agentId, seat } = useSeat();
  const { data, error, reload, setData } = useSeatData((r) => r.seat.contacts.list(agentId) as Promise<{ contacts: Contact[] }>, [agentId]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<unknown>(null);
  const addresses = text.split(/[\s,;]+/).map((a) => a.trim()).filter(Boolean);
  const bad = addresses.filter((a) => !EMAIL.test(a));

  const allow = async (list: string[]) => {
    if (!session) return;
    setBusy(true);
    setProblem(null);
    try {
      const result = await session.client.seat.contacts.allow(agentId, list);
      setData({ contacts: result.contacts as Contact[] });
      setText("");
    } catch (e) {
      setProblem(e);
    } finally {
      setBusy(false);
    }
  };

  // The desk publishes whether mail is on, so a desk without it is never asked for a signature it would refuse.
  const noMail = !config.email || (problem as { status?: number } | null)?.status === 503;
  return (
    <>
      <p class="muted">
        {seat.inbox ? (
          <>
            The seat's inbox is <span class="addr">{seat.inbox}</span>.{" "}
          </>
        ) : (
          "This seat has no inbox yet. "
        )}
        It writes only to the addresses allowed here, and only mail from them wakes it.
      </p>
      {error !== null ? (
        <ProblemNotice error={error} onRetry={reload} />
      ) : !data ? (
        <Skeleton lines={3} />
      ) : data.contacts.length === 0 ? (
        <div class="empty">
          <p>No contacts yet.</p>
        </div>
      ) : (
        <ul class="files">
          {data.contacts.map((c) => (
            <li key={c.address}>
              <span class="path">{c.address}</span>
              {c.source === "wrote" ? (
                <Button size="sm" disabled={busy} onClick={() => allow([c.address])}>
                  Allow
                </Button>
              ) : (
                <span class="pill" data-tone="ok">
                  Allowed
                </span>
              )}
              <span class="meta-line">
                {CONTACT_SOURCE[c.source]} · {dateTime(c.at)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {noMail ? (
        <Notice title="This desk has no mail">
          <p>Seat inboxes are not switched on here, so contacts cannot be added. Messages and schedules work as usual.</p>
        </Notice>
      ) : (
        <form
          class="stack section"
          onSubmit={(e) => {
            e.preventDefault();
            if (addresses.length && !bad.length) void allow(addresses);
          }}
        >
          <Field id="contacts-add" label="Allow addresses" hint="One or more email addresses, separated by commas or new lines. At most 50 at a time." error={bad.length ? `${bad[0]} is not an email address.` : null}>
            <textarea {...described("contacts-add", { hint: true, error: bad.length ? "x" : null })} rows={3} value={text} onInput={(e) => setText(e.currentTarget.value)} placeholder="partner@example.com" spellcheck={false} />
          </Field>
          {problem !== null && <ProblemNotice error={problem} />}
          <div>
            <Button kind="solid" type="submit" busy={busy} disabled={seat.state !== "active" || addresses.length === 0 || bad.length > 0 || addresses.length > 50}>
              Sign and allow {addresses.length > 1 ? plural(addresses.length, "address", "addresses") : ""}
            </Button>
          </div>
        </form>
      )}
    </>
  );
}

interface Schedule extends Plan {
  id: string;
  nextAt: number | null;
  fired: number;
  missed: number;
  recent: { dueAt: number; at: number; outcome: string; taskId: string | null }[];
}

const OUTCOME: Record<string, string> = { fired: "Ran", missed: "Missed", busy: "Skipped: the seat was busy", cap: "Skipped: allowance used", paused: "Skipped: paused" };
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const zones = () => [...new Set(["UTC", localZone(), ...(Intl.supportedValuesOf?.("timeZone") ?? [])])].sort();

function ScheduleReview({ plan }: { plan: Plan }) {
  const { agentId, seat } = useSeat();
  const now = useNow(30_000);
  const next = upcoming(plan, now, seat.endsAt);
  const local = new Intl.DateTimeFormat("en-GB", { timeZone: plan.timeZone, dateStyle: "medium", timeStyle: "short" });
  const { usage } = seat;
  useEffect(() => document.getElementById("schedule-review")?.focus(), []);

  return (
    <>
      <h3 id="schedule-review" tabIndex={-1}>Review recurring work for seat {agentId}</h3>
      <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{shown(plan.text)}</p>
      <dl class="terms">
        <dt>Schedule</dt>
        <dd>{cadence(plan)} · {plural(plan.days.length * plan.times.length, "run")} per week</dd>
        <dt>Due if signed now</dt>
        <dd>
          {next.length === 0 && "No run falls in the time paid for."}
          {next.map((at) => (
            <div key={at}>
              {plan.timeZone !== "UTC" && `${local.format(at * 1000)} · `}
              {dateTime(at)}
            </div>
          ))}
        </dd>
        <dt>Paid through</dt>
        <dd>{dateTime(seat.endsAt)}</dd>
        <dt>Monthly limits</dt>
        <dd>
          {usage ? (
            <>
              Model use {usdg(usage.model.cap)} · Spending {usdg(usage.spend.cap)}
              {usage.allSeats && ` · All seats together ${usdg(usage.allSeats.cap)}`}
            </>
          ) : "No active allowance."}
        </dd>
      </dl>
      {usage?.reached && <Notice title="An allowance is used up"><p>The desk skips runs until there is room under the caps again.</p></Notice>}
      {seat.modelKey?.month === "own" && <p>Anthropic bills model use to your own key this month.</p>}
      <p>Sign once to run this instruction without asking again. Runs share the seat's limits with other work. The schedule continues on renewal until you delete it.</p>
      <p class="field-hint">The desk skips a run if the previous one is still working, a cap is reached or the desk misses the time. Check recent runs here.</p>
    </>
  );
}

export function SchedulesTab() {
  const { session } = useApp();
  const { agentId, seat } = useSeat();
  const { data, error, reload } = useSeatData((r) => r.seat.schedules.list(agentId) as unknown as Promise<{ schedules: Schedule[]; limits: { max: number; perDay: number; gap: number; late: number } }>, [agentId]);
  const [text, setText] = useState("");
  const [days, setDays] = useState<string[]>(DAYS.slice(0, 5));
  const [times, setTimes] = useState("09:00");
  const [zone, setZone] = useState(localZone);
  const [review, setReview] = useState<Plan | null>(null);
  const signing = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<unknown>(null);
  const list = times.split(/[\s,]+/).filter(Boolean).sort();
  const badTime = list.find((t) => !TIME.test(t));
  const textError = text && text.trim().length < 20 ? "Write at least 20 characters." : text.trim().length > 2000 ? "Keep it to 2,000 characters." : null;
  const timeError = badTime ? `${badTime} is not a time such as 09:00.` : list.length > 4 ? "At most four times." : list.length === 0 ? "Enter a time." : null;
  const plan = { text: text.trim(), days: DAYS.filter((d) => days.includes(d)), times: list, timeZone: zone };
  const conflict = data && !timeError ? scheduleProblem(plan, data.schedules, data.limits) : null;
  const active = seat.state === "active";
  const ready = active && !busy && data !== null && !error && !!plan.text && !textError && days.length > 0 && !timeError && !conflict;

  const preview = (event: Event) => {
    event.preventDefault();
    if (!ready) return;
    setProblem(null);
    setReview(plan);
  };
  const edit = (discard: boolean) => {
    setProblem(null);
    setReview(null);
    if (discard) {
      setText("");
      setDays(DAYS.slice(0, 5));
      setTimes("09:00");
      setZone(localZone());
    }
    requestAnimationFrame(() => document.getElementById("schedule-text")?.focus());
  };

  const add = async () => {
    if (!session || !review || !ready || signing.current) return;
    signing.current = true;
    setBusy("add");
    setProblem(null);
    try {
      await session.client.seat.schedules.add(agentId, review);
      setReview(null);
      setText("");
      reload();
    } catch (e) {
      setProblem(e);
    } finally {
      signing.current = false;
      setBusy(null);
    }
  };
  const remove = async (id: string) => {
    if (!session) return;
    setBusy(id);
    setProblem(null);
    try {
      await session.client.seat.schedules.delete(agentId, id);
      reload();
    } catch (e) {
      setProblem(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <p class="muted">A schedule sends the seat the same instruction at set times. Each run is a message of its own and counts against the month's allowance.</p>
      {!review && problem !== null && <ProblemNotice error={problem} />}
      {error !== null ? (
        <ProblemNotice error={error} onRetry={reload} />
      ) : !data ? (
        <Skeleton lines={3} />
      ) : (
        <>
          {data.schedules.length === 0 ? (
            <div class="empty">
              <p>No schedules yet.</p>
            </div>
          ) : (
            <ul class="thread">
              {data.schedules.map((s) => (
                <li key={s.id} class="card">
                  <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{shown(s.text)}</p>
                  <p class="field-hint">
                    {cadence(s)}. {s.nextAt ? `Next run ${dateTime(s.nextAt)}.` : "No run is due."} Ran {plural(s.fired, "time")}
                    {s.missed ? `, missed ${s.missed}` : ""}.
                  </p>
                  {s.recent.length > 0 && (
                    <ul class="legend" style={{ marginTop: 0 }}>
                      {s.recent.slice(0, 3).map((r) => (
                        <li key={r.dueAt}>
                          {dateTime(r.dueAt)} · {r.taskId ? <A href={href.report(r.taskId)}>{OUTCOME[r.outcome] ?? r.outcome}</A> : <strong>{OUTCOME[r.outcome] ?? r.outcome}</strong>}
                        </li>
                      ))}
                    </ul>
                  )}
                  <div>
                    <Button size="sm" busy={busy === s.id} disabled={review !== null || busy !== null || (!active && seat.state !== "grace")} onClick={() => remove(s.id)}>
                      Sign and delete
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <p class="field-hint">
            Limits on this desk: {plural(data.limits.max, "schedule")} per seat, {plural(data.limits.perDay, "run")} a day.
          </p>
        </>
      )}
      {review ? (
        <section class="card section" aria-labelledby="schedule-review">
          <ScheduleReview plan={review} />
          {problem !== null && <ProblemNotice error={problem} />}
          <div class="btn-row">
            <Button kind="solid" busy={busy === "add"} disabled={!ready} onClick={add}>Sign and add</Button>
            <Button disabled={busy !== null} onClick={() => edit(false)}>Edit schedule</Button>
            <Button kind="quiet" disabled={busy !== null} onClick={() => edit(true)}>Discard draft</Button>
          </div>
        </section>
      ) : (
        <form class="stack section" onSubmit={preview}>
          <h3 style={{ fontSize: "22px", fontFamily: "var(--display)", fontWeight: 300 }}>Add a schedule</h3>
          <Field id="schedule-text" label="Instruction" hint="What the seat does each time, as you would write it in a message." error={textError}>
            <textarea {...described("schedule-text", { hint: true, error: textError })} rows={3} value={text} onInput={(e) => setText(e.currentTarget.value)} placeholder="Check for new x402 sellers on Base and add them to the sellers note." />
          </Field>
          <fieldset>
            <legend>Days</legend>
            <div class="presets">
              {DAYS.map((d) => (
                <label key={d} class="check-row choice" style={{ padding: "8px 12px", gridTemplateColumns: "auto auto" }}>
                  <input type="checkbox" checked={days.includes(d)} onChange={() => setDays(days.includes(d) ? days.filter((x) => x !== d) : [...days, d])} />
                  <span>{DAY_NAMES[d]}</span>
                </label>
              ))}
            </div>
            {!days.length && <p class="field-error" role="alert">Choose at least one day.</p>}
          </fieldset>
          <div class="meters">
            <Field id="schedule-times" label="Times" hint="24-hour times, up to four, separated by commas." error={timeError}>
              <input type="text" class="mono" {...described("schedule-times", { hint: true, error: timeError })} value={times} onInput={(e) => setTimes(e.currentTarget.value)} placeholder="09:00, 17:30" />
            </Field>
            <Field id="schedule-zone" label="Time zone">
              <select id="schedule-zone" value={zone} onChange={(e) => setZone(e.currentTarget.value)}>
                {zones().map((z) => (
                  <option key={z} value={z}>
                    {z}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          {conflict && <p class="field-error" role="alert">{conflict.message}</p>}
          <div>
            <Button kind="solid" type="submit" disabled={!ready}>
              Review schedule
            </Button>
          </div>
        </form>
      )}
    </>
  );
}
