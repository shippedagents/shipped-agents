import { useEffect, useRef, useState } from "preact/hooks";
import type { TaskView } from "../../src/client.ts";
import { skillNameProblem } from "../../src/skills/manifest.ts";
import { manifestJsonc, skillMd } from "../../src/skills/template.ts";
import { A, useApp } from "../app.tsx";
import { readBundle, type Conflict } from "../catalog.ts";
import { contentHash } from "../../src/client/messages.ts";
import type { Address } from "viem";
import { problemOf } from "../errors.ts";
import { bytes, plural, short } from "../format.ts";
import { href } from "../routes.ts";
import { listOf } from "../verdict.ts";
import { checkPicked, readPicked, type Report } from "../skills.ts";
import { retryable, walkDropped, type DroppedEntry, type Staged } from "../uploads.ts";
import { Addr, Button, described, download, Field, Loading, Notice, ProblemNotice, Stamp } from "../ui.tsx";
import { FolderPick } from "./skill-folder.tsx";

// A seat's own skills in the build sheet: a folder dropped or chosen, checked in the page before anything leaves it,
// staged with its files kept in this browser, and uploaded once the seat is active.

type Bundle = { files: { path: string; content: string }[] };

const kept = new Map<string, Bundle>();
const KEY = (hash: string) => `sa:upload:${hash}`;

/** Keeps a checked folder's files in this browser until the seat is active: in memory, and in the tab while it fits. */
export function keepFiles(hash: string, bundle: Bundle) {
  kept.set(hash, bundle);
  try {
    sessionStorage.setItem(KEY(hash), JSON.stringify(bundle));
  } catch {
    // Too large for the tab's storage: the files stay in memory, and a reload asks for the folder again.
  }
}

export function filesOf(hash: string): Bundle | null {
  const found = kept.get(hash);
  if (found) return found;
  try {
    const raw = sessionStorage.getItem(KEY(hash));
    return raw ? (JSON.parse(raw) as Bundle) : null;
  } catch {
    return null;
  }
}

export function forgetFiles(hash: string) {
  kept.delete(hash);
  try {
    sessionStorage.removeItem(KEY(hash));
  } catch {
    // Nothing kept.
  }
}

/** The three facts a client reads before signing for a seat that will load skills of their own. */
export function WhatBecomesPublic() {
  return (
    <ul class="legend" aria-label="What happens to your skills">
      <li>Public: each skill's name, version and hash, on the seat's record.</li>
      <li>Sealed: its files, stored for this seat only. No page or route returns them, and they are wiped when the seat ends.</li>
      <li>Read by the model: when the agent reads a skill, its text goes to the model provider through its API, as everything the agent reads does.</li>
    </ul>
  );
}

function CheckedFolder({ report }: { report: Report }) {
  const { checked, files, skipped } = report;
  return (
    <div class="stack-sm" aria-live="polite">
      <Notice tone={checked.ok ? "gold" : "ink"} role="status" title={checked.ok ? `${checked.name ?? "The skill"} passes the check` : `${plural(checked.problems.length, "problem")} to fix before it can be used`}>
        <p>
          {checked.ok ? (
            <>
              {plural(checked.files.length, "file")}, {checked.warnings.length ? plural(checked.warnings.length, "warning") : "no warnings"}. Its hash is <Addr value={checked.hash ?? ""} />. Nothing has left this browser.
            </>
          ) : (
            "Nothing has left this browser. Fix each problem below in the folder, then drop it here again: only this skill is replaced."
          )}
        </p>
      </Notice>
      <ul class="files" aria-label="Files, problems and warnings">
        {files.map((f) => (
          <li key={f.path}>
            <span class="path">{f.path === "." ? "The skill as a whole" : f.path}</span>
            <span class="pill" data-tone={f.problems.length ? "bad" : f.warnings.length ? undefined : "ok"}>
              {f.problems.length ? "Refused" : f.warnings.length ? "Warning" : f.size !== null ? bytes(f.size) : "OK"}
            </span>
            {[...f.problems.map((p) => ["problem", p] as const), ...f.warnings.map((p) => ["warning", p] as const)].map(([kind, p]) => (
              <span key={p.message} class="finding" data-kind={kind}>
                <span class="caps">
                  {kind === "problem" ? "Problem" : "Warning"}
                  {p.line ? ` · line ${p.line}` : ""}
                  {p.rule ? ` · ${p.rule}` : ""}
                </span>{" "}
                {p.message}
              </span>
            ))}
          </li>
        ))}
      </ul>
      {skipped.length > 0 && <p class="field-hint">Left out, as files your computer adds by itself: {skipped.join(", ")}.</p>}
    </div>
  );
}

function Template() {
  const [name, setName] = useState("");
  const problem = name ? skillNameProblem(name, "The name") : null;
  const save = () => {
    download("SKILL.md", skillMd(name), "text/markdown");
    setTimeout(() => download("shipped.json", manifestJsonc(name), "application/json"), 300);
  };
  return (
    <details class="disclosure">
      <summary>Start from a template</summary>
      <div class="disclosure-body">
        <p class="field-hint">The two files a skill needs, as `skills init` writes them: SKILL.md with the steps to fill in, and shipped.json with every field explained. Put both in a folder with the skill's name, fill them in, then drop the folder here.</p>
        <Field id="c-template-name" label="Skill name" hint="Lowercase letters, digits and single hyphens, such as acme-orders." error={problem}>
          <input type="text" class="mono" {...described("c-template-name", { hint: true, error: problem })} value={name} onInput={(e) => setName(e.currentTarget.value.trim())} placeholder="acme-orders" autoComplete="off" spellcheck={false} />
        </Field>
        <div>
          <Button size="sm" onClick={save} disabled={!name || Boolean(problem)}>
            Download SKILL.md and shipped.json
          </Button>
        </div>
      </div>
    </details>
  );
}

const STATE_WORD: Record<Staged["state"], string> = { waiting: "Goes to the desk when you sign", loaded: "Loaded on the seat", refused: "Not loaded" };

/** The drop zone, the folder picker, the check, the staged skills and the template, on a seat's Skills step. */
export function UploadPanel({ uploads, checked, onChecked, onRemove, locked, conflicts }: { uploads: readonly Staged[]; checked: Report | null; onChecked: (report: Report) => void; onRemove: (name: string) => void; locked: boolean; conflicts: Conflict[] }) {
  const [over, setOver] = useState(false);
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<unknown>(null);

  // A folder dropped anywhere on the Skills step lands here.
  useEffect(() => {
    const zone = document.getElementById("step-skills-body");
    if (!zone || locked) return;
    const enter = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      setOver(true);
    };
    const leave = (e: DragEvent) => {
      if (!zone.contains(e.relatedTarget as Node | null)) setOver(false);
    };
    const drop = async (e: DragEvent) => {
      e.preventDefault();
      setOver(false);
      const items = [...(e.dataTransfer?.items ?? [])].map((i) => i.webkitGetAsEntry?.() as unknown as DroppedEntry | null).filter((x): x is DroppedEntry => Boolean(x));
      if (items.length !== 1 || !items[0]!.isDirectory) {
        setError(new Error("Drop one folder: the skill's own folder, holding SKILL.md and shipped.json. Zip files are not read here."));
        return;
      }
      setReading(true);
      setError(null);
      try {
        onChecked(await checkPicked(await readPicked(await walkDropped(items[0]!))));
      } catch (err) {
        setError(err);
      } finally {
        setReading(false);
      }
    };
    zone.addEventListener("dragenter", enter);
    zone.addEventListener("dragover", enter);
    zone.addEventListener("dragleave", leave);
    zone.addEventListener("drop", drop);
    return () => {
      zone.removeEventListener("dragenter", enter);
      zone.removeEventListener("dragover", enter);
      zone.removeEventListener("dragleave", leave);
      zone.removeEventListener("drop", drop);
    };
  }, [locked]);

  return (
    <section class="stack" aria-labelledby="c-own-title">
      <h3 id="c-own-title">Your own skills</h3>
      <div class="drop-zone" data-over={over ? "true" : undefined}>
        <p>Drop a skill folder anywhere on this step, or choose one. It is checked here, in this page, before anything leaves it, with the desk's own checker.</p>
        <FolderPick id="c-skill-folder" onPicked={onChecked} disabled={locked} />
      </div>
      {reading && <Loading what="Reading and checking the folder" />}
      {error !== null && <ProblemNotice error={error} />}
      {checked && <CheckedFolder report={checked} />}
      {uploads.length > 0 && (
        <ul class="files" aria-label="Your skills for this seat">
          {uploads.map((u) => {
            const own = conflicts.filter((c) => c.skills.includes(u.name));
            return (
              <li key={u.name}>
                <span>
                  <strong>{u.name}</strong> <span class="muted">version {u.version}</span> <span class="addr">{short(u.hash)}</span>
                </span>
                {u.state === "waiting" && !locked ? (
                  <Button size="sm" onClick={() => onRemove(u.name)} aria-label={`Remove ${u.name}`}>
                    Remove
                  </Button>
                ) : (
                  <span class="pill" data-tone={u.state === "loaded" ? "ok" : u.state === "refused" ? "bad" : undefined}>
                    {STATE_WORD[u.state]}
                  </span>
                )}
                <span class="meta-line">
                  {STATE_WORD[u.state]}. {plural(u.files, "file")}
                  {u.warnings ? `, ${plural(u.warnings, "warning")}` : ""}.{u.reason ? ` ${u.reason}` : ""}
                </span>
                {own.map((c) => (
                  <span key={c.message} class="finding" data-kind={c.kind === "blocking" ? "problem" : "warning"}>
                    {c.message}
                  </span>
                ))}
              </li>
            );
          })}
        </ul>
      )}
      {uploads.length > 0 && <WhatBecomesPublic />}
      <Template />
    </section>
  );
}

type Step = "sign" | "uploading" | "confirming";

/**
 * After a seat with skills of the client's own is signed: Pending until the chain records it, then Active; then each
 * skill signed and uploaded, confirmed from the seat's record, and the secrets the loadout needs.
 */
export function AfterSign({ seat, holder, staged, uploads, secrets, unread, onUploaded, onLeave, onActive, onStartNew }: { seat: { taskId: string; agentId: string }; holder: Address | null; staged: string | null; uploads: readonly Staged[]; secrets: { skill: string; name: string; hosts: string[] }[]; unread: readonly string[]; onUploaded: (name: string, state: Staged["state"], reason: string | null) => void; onLeave: () => void; onActive: () => void; onStartNew: () => void }) {
  const { anon, session, connect, navigate } = useApp();
  const [task, setTask] = useState<TaskView | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<{ name: string; step: Step } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    anon
      .waitFor(seat.taskId, {
        signal: controller.signal,
        until: (t) => {
          setTask(t);
          return t.state !== "paying" && t.state !== "opening";
        },
      })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setError(e);
      });
    heading.current?.focus();
    return () => controller.abort();
  }, [seat.taskId]);

  const active = task?.state === "working";
  useEffect(() => {
    if (active) onActive();
  }, [active]);
  const stopped = Boolean(task && !["paying", "opening", "working"].includes(task.state));
  const waiting = uploads.filter((u) => u.state === "waiting");
  // Skills staged against the quote load as the seat is recorded: the page reads where each stands, and uploads nothing.
  const [following, setFollowing] = useState(false);
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!staged || !active || !session || !waiting.length) return;
    let stop = false;
    setFollowing(true);
    void (async () => {
      for (let attempt = 0; attempt < 15 && !stop; attempt++) {
        try {
          const { skills } = await session.reader.seat.skills.status(seat.agentId);
          let open = 0;
          for (const u of waiting) {
            const s = skills.find((k) => k.source === "upload" && k.name === u.name);
            if (s?.state === "loaded" && s.hash?.toLowerCase() === u.hash.toLowerCase()) {
              onUploaded(u.name, "loaded", null);
              forgetFiles(u.hash);
            } else if (s?.state === "refused") onUploaded(u.name, "refused", [s.reason, s.problems[0]?.message].filter(Boolean).join(" "));
            else open++;
          }
          if (!open) break;
        } catch (e) {
          setError(e);
          break;
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
      setFollowing(false);
    })();
    return () => {
      stop = true;
    };
  }, [staged, active, session?.account, round]);

  // The seat's record: a skill already there at the hash checked here is loaded, whatever became of the answer. The
  // public record shows the seat's own skills by hash alone, and the hash covers the name in the files.
  const recorded = async (u: Staged) => ((await anon.seat.skills.list(seat.agentId)).skills as { hash: string; source: string }[]).some((s) => s.source === "upload" && s.hash.toLowerCase() === u.hash.toLowerCase());
  const wrongAccount = Boolean(session && holder && session.account.toLowerCase() !== holder.toLowerCase());

  const upload = async () => {
    if (!session) return void connect();
    if (wrongAccount) return;
    setError(null);
    for (const u of waiting) {
      const bundle = filesOf(u.hash);
      if (!bundle) {
        onUploaded(u.name, "refused", "Its files were not kept across a reload. Upload the folder from the seat console's Skills tab.");
        continue;
      }
      if ((await readBundle(bundle)).hash?.toLowerCase() !== u.hash.toLowerCase()) {
        onUploaded(u.name, "refused", "The files kept in this tab are not the ones checked here. Upload the folder again from the seat console's Skills tab.");
        continue;
      }
      try {
        setBusy({ name: u.name, step: "confirming" });
        if (await recorded(u)) {
          onUploaded(u.name, "loaded", null);
          forgetFiles(u.hash);
          continue;
        }
        setBusy({ name: u.name, step: "sign" });
        const answer = await session.client.seat.skills.install(seat.agentId, bundle);
        setBusy({ name: u.name, step: "confirming" });
        if (answer.hash.toLowerCase() === u.hash.toLowerCase() && (await recorded(u))) {
          onUploaded(u.name, "loaded", null);
          forgetFiles(u.hash);
        } else onUploaded(u.name, "refused", "The seat's record does not show this skill at the hash checked here. Upload it again from the seat console.");
      } catch (e) {
        const p = problemOf(e);
        if (retryable(p.kind)) {
          setError(e);
          break;
        }
        onUploaded(u.name, "refused", p.detail);
      }
    }
    setBusy(null);
  };
  const signedHash = (u: Staged) => {
    const bundle = filesOf(u.hash);
    return bundle ? contentHash.bundle(bundle) : null;
  };

  return (
    <section class="stack" aria-labelledby="c-after-title">
      <div class="row">
        <Stamp word={active ? "Active" : stopped ? "Stopped" : "Pending"} tone={stopped ? "stopped" : "live"} size="sm" />
        <h3 id="c-after-title" ref={heading} tabIndex={-1}>
          {active ? `Seat ${seat.agentId} is active` : stopped ? "The seat did not open" : "Signed. Pending until the chain records the seat"}
        </h3>
      </div>
      {!active && !stopped && <Loading what="Following the seat as the payment settles and the engagement is recorded" />}
      {staged && !active && !stopped && waiting.length > 0 && (
        <ul class="legend">
          {waiting.map((u) => (
            <li key={u.name}>
              {u.name}: staged on the desk for this hire. It loads when the seat is recorded.
            </li>
          ))}
        </ul>
      )}
      {stopped && (
        <Notice tone="ink" title="Nothing was uploaded">
          <p>
            The task page says what happened and where the payment went.{" "}
            <A href={href.task(seat.taskId)}>Open the task</A>.
          </p>
          <div class="btn-row">
            <Button size="sm" onClick={onStartNew}>
              Start a new build
            </Button>
          </div>
        </Notice>
      )}
      {wrongAccount && active && waiting.length > 0 && (
        <Notice tone="ink" title="Switch to the seat's wallet" role="alert">
          <p>
            Seat {seat.agentId} is held by <Addr value={holder!} />, and your wallet is on <Addr value={session!.account} />. Switch accounts in your wallet to upload; nothing is signed until you do.
          </p>
        </Notice>
      )}
      {error !== null && <ProblemNotice error={error} onRetry={waiting.length ? () => void upload() : undefined} />}
      {active && (
        <>
          <ol class="sign-steps">
            {uploads.map((u) => (
              <li key={u.name} data-state={u.state === "loaded" ? "done" : busy?.name === u.name ? "now" : undefined}>
                <strong>
                  {u.state === "loaded" ? `${u.name} is loaded` : u.state === "refused" ? `${u.name} was not loaded` : staged ? `Loading ${u.name}` : busy?.name === u.name ? (busy.step === "sign" ? `Sign the upload of ${u.name} in your wallet` : `Checking the seat's record for ${u.name}`) : `Upload ${u.name}`}
                </strong>
                <p>{u.state === "loaded" ? `Version ${u.version} at ${short(u.hash)}, as the seat's record shows. It loads from the seat's next task.` : u.state === "refused" ? `${u.reason ?? "The desk refused it."} You can upload it again from the seat console's Skills tab.` : staged ? (following ? "The desk is loading it from what was staged at hire. Nothing more is signed." : "Waiting for the seat to report it.") : signedHash(u) ? `Your wallet signs ${short(signedHash(u)!)}, the hash of exactly these ${plural(u.files, "file")} as they are sent, then they go to seat ${seat.agentId}, once. It moves no money. On the seat's record the skill shows as ${short(u.hash)}.` : `Its files are not kept in this tab, so it cannot be sent from here.`}</p>
              </li>
            ))}
          </ol>
          {waiting.length > 0 && staged && !following && (
            <div>
              <Button onClick={() => (session ? setRound((n) => n + 1) : void connect())}>{session ? "Check the seat again" : "Connect the seat's wallet"}</Button>
            </div>
          )}
          {waiting.length > 0 && !staged && (
            <div class="stack-sm">
              <WhatBecomesPublic />
              <div>
                <Button kind="solid" busy={busy !== null} disabled={wrongAccount} onClick={upload}>
                  {session ? `Sign and upload ${waiting.length === 1 ? waiting[0]!.name : plural(waiting.length, "skill")}` : "Connect the seat's wallet"}
                </Button>
              </div>
            </div>
          )}
          {waiting.length === 0 && <Secrets agentId={seat.agentId} needed={secrets} unread={unread} />}
          <div class="btn-row">
            <Button
              onClick={() => {
                onLeave();
                navigate(href.seat(seat.agentId));
              }}
            >
              Open the seat console
            </Button>
          </div>
        </>
      )}
    </section>
  );
}

/** The secrets the loadout's skills ask for, each stored with one signature, as on the seat console's Secrets tab. */
function Secrets({ agentId, needed, unread }: { agentId: string; needed: { skill: string; name: string; hosts: string[] }[]; unread: readonly string[] }) {
  const { session } = useApp();
  const [values, setValues] = useState<Record<string, string>>({});
  const [stored, setStored] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const unknown = unread.length > 0 && (
    <p class="field-hint">
      This page has not read {unread.join(", ")}, so any secret {unread.length === 1 ? "it needs is" : "they need is"} not listed here. Store it from the seat console's Secrets tab.
    </p>
  );
  if (!needed.length) return unknown || <p class="muted">None of the seat's skills needs a secret.</p>;
  const store = async (skill: string, name: string) => {
    const key = `${skill}/${name}`;
    if (!session) return;
    setBusy(key);
    setError(null);
    try {
      await session.client.seat.secrets.put(agentId, skill, name, values[key] ?? "");
      setStored((s) => [...s, key]);
      setValues((v) => ({ ...v, [key]: "" }));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div class="stack">
      <h4>Secrets the skills need</h4>
      <p class="muted">A value is sent once with your signature and sealed on the desk. This page can never show it again, and the agent's model never sees it.</p>
      {error !== null && <ProblemNotice error={error} />}
      {unknown}
      {needed.map(({ skill, name, hosts }) => {
        const key = `${skill}/${name}`;
        const id = `c-secret-${skill}-${name}`;
        return stored.includes(key) ? (
          <p key={key} class="field-hint">
            {name} is stored for {skill}.
          </p>
        ) : (
          <div key={key} class="stack-sm">
            <Field id={id} label={`${name} for ${skill}`} hint={`${hosts.length ? `Sent only with requests to ${listOf(hosts)}, the ${hosts.length === 1 ? "host" : "hosts"} ${skill} declares.` : `${skill} declares no host, so the value is never sent anywhere.`} 8 bytes to 4 KB of printable text on one line.`}>
              <input type="password" class="mono" {...described(id, { hint: true })} value={values[key] ?? ""} onInput={(e) => setValues((v) => ({ ...v, [key]: e.currentTarget.value }))} autoComplete="new-password" spellcheck={false} maxLength={8192} />
            </Field>
            <div>
              <Button size="sm" busy={busy === key} disabled={busy !== null || !(values[key] ?? "")} onClick={() => store(skill, name)}>
                Sign and store {name}
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

