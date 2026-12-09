import type { ComponentChildren } from "preact";
import type { TaskView } from "../../src/client.ts";
import type { WorkroomStep } from "../../src/delivery.ts";
import type { WorkroomPart } from "../../src/envelope.ts";
import type { CheckResult } from "../../src/lines.ts";
import type { Check } from "../../src/quote.ts";
import type { Shown } from "../types.ts";
import type { CheckForm, InputFile } from "../workroom.ts";
import { addInputs, Button, CHECK_SECONDS_MAX, CheckFailed, CHECKS_MAX, described, download, emptyCheck, EVIDENCE, Field, holds, INPUT_BYTES_MAX, INPUT_FILES_MAX, listOf, Loading, namesOf, Notice, plural, ProblemNotice, readFiles, repick, short, sizeText, useApp, useState } from "./workroom-host.ts";

// The parts of a workroom hire that only such a hire shows: the files and checks on the build sheet, the files picked
// again after a reload, and what its report and step one say of the delivered files and a job's checks. The build
// makes this a module of its own, which takes everything it uses from the app through ./workroom-host.ts, and the
// app loads it the first time a page shows one of these parts (./workroom.tsx).

/** The files and a job's acceptance checks, once the client has chosen a workroom. A run has no checks. */
export function RoomForm({ inputs, checks, onInputs, onChecks, err }: { inputs: InputFile[]; checks: CheckForm[] | null; onInputs: (inputs: InputFile[]) => void; onChecks: (checks: CheckForm[]) => void; err: (field: string) => string | null | undefined }) {
  return (
    <>
      <InputsField inputs={inputs} onChange={onInputs} error={err("inputs")} />
      {checks && <ChecksField checks={checks} onChange={onChecks} error={err("checks")} />}
    </>
  );
}

function InputsField({ inputs, onChange, error }: { inputs: InputFile[]; onChange: (inputs: InputFile[]) => void; error: string | null | undefined }) {
  const [reading, setReading] = useState(false);
  const [refused, setRefused] = useState<string[]>([]);
  const [problem, setProblem] = useState<unknown>(null);
  const pick = async (event: Event) => {
    const input = event.currentTarget as HTMLInputElement;
    const files = [...(input.files ?? [])];
    if (!files.length) return;
    setReading(true);
    setRefused([]);
    setProblem(null);
    try {
      const added = addInputs(inputs, await readFiles(files));
      setRefused(added.refused);
      onChange(added.list);
    } catch (e) {
      setProblem(e);
    } finally {
      setReading(false);
      input.value = "";
    }
  };
  return (
    <section class="stack-sm" aria-labelledby="c-inputs-title">
      <h3 id="c-inputs-title">
        Files for the agent <span class="field-optional">Optional</span>
      </h3>
      <p class="field-hint" id="c-inputs-hint">
        Up to {INPUT_FILES_MAX} files, {sizeText(INPUT_BYTES_MAX)} in all. The agent can read them and cannot change them. This page reads each file for its size and sha256, which go into the terms you sign. The files go to the desk right after you sign.
      </p>
      <label for="c-inputs-pick" class="btn">
        {inputs.length ? "Add more files" : "Choose files"}
      </label>
      <input id="c-inputs-pick" type="file" class="visually-hidden" multiple onChange={pick} aria-describedby="c-inputs-hint" />
      {reading && <Loading what="Reading your files" />}
      {problem !== null && <ProblemNotice error={problem} />}
      {refused.length > 0 && (
        <div class="stack-sm" role="alert">
          {refused.map((line) => (
            <p key={line} class="field-error">
              {line}
            </p>
          ))}
        </div>
      )}
      {inputs.length > 0 && (
        <ul class="files" aria-label="Files for the agent">
          {inputs.map((f) => (
            <li key={f.name}>
              <span class="path">/in/{f.name}</span>
              <Button size="sm" onClick={() => onChange(inputs.filter((x) => x.name !== f.name))} aria-label={`Remove ${f.name}`}>
                Remove
              </Button>
              <span class="meta-line">
                {sizeText(f.size)} · sha256 <span class="addr" title={f.sha256}>{short(f.sha256)}</span>
              </span>
              {!holds(f) && (
                <span class="finding" data-kind="warning">
                  This page no longer holds this file. Pick it again before you sign.
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p class="field-error" id="c-inputs" role="alert" tabIndex={-1}>
          {error}
        </p>
      )}
    </section>
  );
}

function ChecksField({ checks, onChange, error }: { checks: CheckForm[]; onChange: (checks: CheckForm[]) => void; error: string | null | undefined }) {
  const set = (n: number, patch: Partial<CheckForm>) => onChange(checks.map((c, i) => (i === n ? { ...c, ...patch } : c)));
  return (
    <section class="stack-sm" aria-labelledby="c-checks-title">
      <h3 id="c-checks-title">
        Acceptance checks <span class="field-optional">Optional</span>
      </h3>
      <div class="field-hint">
        <p>Commands that test the delivered work, up to {CHECKS_MAX}. After the agent delivers, they run one after another in a fresh workroom from /work, with the delivered files in /work/out and yours in /in, all read-only. A check passes when it exits with 0 in its time. The checks share /work, so name paths in full.</p>
        <p>{EVIDENCE} The checks are part of the terms you sign, listed with your files, and are never published. The agent can read them once its work in the workroom has started, so it can aim for them, and it cannot change them.</p>
      </div>
      {checks.map((c, n) => (
        <div key={n} class="stack-sm">
          <Field id={`c-check-${n}`} label={`Check ${n + 1}`}>
            <textarea class="mono" id={`c-check-${n}`} rows={2} style={{ minHeight: "64px" }} value={c.command} onInput={(e) => set(n, { command: e.currentTarget.value })} placeholder="python3 /in/test_report.py /work/out/report.csv" spellcheck={false} />
          </Field>
          <div class="row">
            <Field id={`c-check-${n}-seconds`} label="Seconds it may run" hint={`1 to ${CHECK_SECONDS_MAX}.`}>
              <input type="text" inputMode="numeric" class="mono" {...described(`c-check-${n}-seconds`, { hint: true })} value={c.seconds} onInput={(e) => set(n, { seconds: e.currentTarget.value.trim() })} autoComplete="off" />
            </Field>
            <Button size="sm" kind="quiet" onClick={() => onChange(checks.filter((_, i) => i !== n))}>
              Remove check {n + 1}
            </Button>
          </div>
        </div>
      ))}
      {checks.length < CHECKS_MAX && (
        <div>
          <Button size="sm" onClick={() => onChange([...checks, emptyCheck()])}>
            {checks.length ? "Add another check" : "Add an acceptance check"}
          </Button>
        </div>
      )}
      {error && (
        <p class="field-error" id="c-checks" role="alert" tabIndex={-1}>
          {error}
        </p>
      )}
    </section>
  );
}

/**
 * A hire whose files this page no longer holds, as after a reload: the client picks again the ones the desk does not
 * have yet, and each is matched to the quote by its size and sha256 before anything is sent. `atDesk` names those the
 * desk has already.
 */
export function Repick({ listed, missing, atDesk, onPicked }: { listed: readonly InputFile[]; missing: readonly InputFile[]; atDesk: readonly InputFile[]; onPicked: () => void }) {
  const [reading, setReading] = useState(false);
  const [strangers, setStrangers] = useState<string[]>([]);
  const [problem, setProblem] = useState<unknown>(null);
  const pick = async (event: Event) => {
    const input = event.currentTarget as HTMLInputElement;
    const files = [...(input.files ?? [])];
    if (!files.length) return;
    setReading(true);
    setProblem(null);
    try {
      setStrangers(await repick(listed, files));
      onPicked();
    } catch (e) {
      setProblem(e);
    } finally {
      setReading(false);
      input.value = "";
    }
  };
  const one = missing.length === 1;
  return (
    <Notice tone="gold" role="status" title={one ? `Pick ${missing[0]!.name} again` : `Pick your ${missing.length} files again`}>
      <p>
        {atDesk.length > 0 && `The desk already has ${namesOf(atDesk)}. `}This page holds your files only while it is open, so after a reload it needs {namesOf(missing)} again. Pick the same {one ? "file" : "files"} you listed: {one ? "it is" : "each is"} matched to the quote by its size and sha256, and nothing is sent until you continue.
      </p>
      <div class="stack-sm">
        <label for="c-repick" class="btn">
          {one ? "Choose the file" : "Choose the files"}
        </label>
        <input id="c-repick" type="file" class="visually-hidden" multiple onChange={pick} />
        {reading && <Loading what="Reading your files" />}
        {problem !== null && <ProblemNotice error={problem} />}
        {strangers.length > 0 && (
          <p class="field-error" role="alert">
            {listOf(strangers)} {strangers.length === 1 ? "is not a file" : "are not files"} this quote lists. Pick the files you listed when you asked for it.
          </p>
        )}
      </div>
    </Notice>
  );
}

const LABEL: Record<CheckResult, string> = { passed: "Passed", failed: "Failed", stopped: "Stopped", not_run: "Not run" };
// The verdict panel's styles, which draw a check not run as one not checked.
const STATUS: Record<CheckResult, string> = { passed: "passed", failed: "failed", stopped: "stopped", not_run: "not checked" };
const GLYPH: Record<CheckResult, string> = { passed: "✓", failed: "✕", stopped: "■", not_run: "–" };
const STOPPED = "The workroom stopped while this check ran. It neither passed nor failed.";

/**
 * Acceptance checks by their place in the terms, each passed, failed, stopped or not run, with its command where the
 * page has it. A stopped check says what stopping means beside it.
 */
function CheckResults({ results, commands, detail }: { results: { position: number; result: CheckResult }[]; commands: readonly Check[] | null; detail?: (position: number) => ComponentChildren }) {
  return (
    <ul class="checks" aria-label="Acceptance checks">
      {results.map((r) => {
        const command = commands?.[r.position - 1]?.command;
        return (
          <li key={r.position} data-status={STATUS[r.result]}>
            <span class="glyph" aria-hidden="true">
              {GLYPH[r.result]}
            </span>
            <span class="check-name">
              Check {r.position}
              <span class="check-status">{LABEL[r.result]}</span>
            </span>
            <span class="check-detail">
              {command !== undefined && <span class="addr">{command}</span>}
              {r.result === "stopped" && <span class="check-meaning">{STOPPED}</span>}
              {detail?.(r.position)}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** A workroom hire's part of its report: the record's sentences, the delivered files and a job's acceptance checks. */
export function WorkroomReport({ task, part, terms }: { task: TaskView; part: WorkroomPart; terms: Pick<Shown, "checks"> | null }) {
  const { anon, session, connect, config } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const files = part.files;
  const save = async () => {
    const client = task.visibility === "parties" ? (session?.client ?? null) : anon;
    if (!client) return void connect();
    setBusy(true);
    setError(null);
    try {
      const { tar } = await client.deliveredFiles(task.id, { allowUnattested: config.runtime === "dev" });
      download(`task-${task.id}.tar`, new Uint8Array(tar), "application/x-tar");
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section class="section stack" aria-labelledby="workroom-head">
      <h2 id="workroom-head">The workroom</h2>
      <div class="stack-sm">
        <p>{part.record}</p>
        <p class="muted">{part.reported}</p>
      </div>
      <div class="stack-sm">
        <h3>Delivered files</h3>
        {files ? (
          <>
            <p>
              {plural(files.entries, "file or folder", "files and folders")} from /work/out, {sizeText(files.size)} as one tar archive. Its sha256 is{" "}
              <span class="addr" title={files.sha256}>
                {short(files.sha256)}
              </span>
              .{files.skipped > 0 ? ` ${plural(files.skipped, "link or special file was", "links and special files were")} left out.` : ""}
            </p>
            {error instanceof CheckFailed ? (
              <Notice tone="ink" role="alert" title="The files were not saved">
                <p>{error.message}</p>
              </Notice>
            ) : error !== null ? (
              <ProblemNotice error={error} onRetry={save} />
            ) : null}
            <div class="btn-row">
              <Button busy={busy} onClick={save}>
                Download the files
              </Button>
            </div>
            <p class="field-hint">This page checks the archive's size and sha256 against the report before it saves task-{task.id}.tar.{task.visibility === "parties" ? " Your wallet signs a read request first, as it did for the report." : ""}</p>
          </>
        ) : (
          !part.filesNote && <p class="muted">The agent left no files in /work/out.</p>
        )}
        {part.filesNote && <p>{part.filesNote}</p>}
      </div>
      {part.checks && (
        <div class="stack-sm">
          <h3>Acceptance checks</h3>
          <CheckResults results={part.checks.results} commands={terms?.checks ?? null} />
          <p>{part.checks.evidence}</p>
          {part.checks.note && <p class="muted">{part.checks.note}</p>}
        </div>
      )}
    </section>
  );
}

/** What step one shows of a workroom hire: the counts, the delivered archive and each acceptance check's result. */
export function WorkroomStepOne({ step, terms }: { step: WorkroomStep; terms: Pick<Shown, "checks"> | null }) {
  return (
    <section class="stack-sm" aria-labelledby="step-one-workroom">
      <h3 id="step-one-workroom">The workroom</h3>
      <dl class="terms">
        <dt>Commands the agent ran</dt>
        <dd>{step.commands}</dd>
        <dt>Workrooms used</dt>
        <dd>{step.workrooms}</dd>
        <dt>Delivered files</dt>
        <dd>
          {step.archive ? (
            <>
              Attached to the report.{" "}
              <span class="addr muted" title={step.archive}>
                {short(step.archive)}
              </span>
            </>
          ) : (
            "None attached"
          )}
        </dd>
      </dl>
      {step.checks.length > 0 && (
        <>
          <CheckResults
            results={step.checks}
            commands={terms?.checks ?? null}
            detail={(position) => {
              const c = step.checks.find((x) => x.position === position)!;
              return (
                <span class="check-hashes muted">
                  Command <span class="addr">{short(c.command)}</span>
                  {c.output ? (
                    <>
                      {" "}
                      · output <span class="addr">{short(c.output)}</span>
                    </>
                  ) : null}
                </span>
              );
            }}
          />
          <p>{EVIDENCE}</p>
        </>
      )}
      <p class="muted">Each hash is salted with the report's own salt. Once the report is released, this page checks every one against it.</p>
    </section>
  );
}
