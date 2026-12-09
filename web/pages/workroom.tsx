import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import type { TaskView } from "../../src/client.ts";
import { CheckFailed } from "../../src/client/errors.ts";
import type { WorkroomStep } from "../../src/delivery.ts";
import type { WorkroomPart } from "../../src/envelope.ts";
import type { Check } from "../../src/quote.ts";
import { CHECK_SECONDS_MAX, CHECKS_MAX, EVIDENCE, INPUT_BYTES_MAX, INPUT_FILES_MAX, sizeText } from "../../src/workroom/wording.ts";
import { useApp } from "../app.tsx";
import type { Build } from "../console.ts";
import { plural, short } from "../format.ts";
import type { Shown } from "../types.ts";
import { listOf } from "../verdict.ts";
import { Button, described, download, Field, Loading, Notice, ProblemNotice, type LabelField } from "../ui.tsx";
import { addInputs, emptyCheck, fileLine, holds, namesOf, readFiles, repick, type CheckForm, type InputFile } from "../workroom.ts";

// A workroom hire in the app: the choice and what goes with it on the build sheet, its terms in words, the files picked
// again after a reload, and what its report and step one say of the record, the delivered files and a job's checks.

/** What a workroom is, in one paragraph, wherever the client chooses one. */
const WHAT = "The agent works in a shell with no network, from the files you bring. It reads them in /in and delivers what it leaves in /work/out. Web search and web fetch are off for the whole hire.";

type FieldsProps = { build: Build; update: (patch: Partial<Build>) => void; err: (field: string) => string | null | undefined };

/** The workroom on a job's or run's Brief step: the choice, the files, and a job's acceptance checks. */
export function WorkroomFields({ build, update, err }: FieldsProps) {
  const { config } = useApp();
  const product = build.product;
  if (product !== "job" && product !== "run") return null;
  // A build kept from a desk that offered workrooms still shows its choice here, so it can be turned off.
  if (config.workroom !== true && !build.workroom) return null;
  const job = product === "job";
  const turn = (on: boolean) => update(on ? { workroom: true, job: { ...build.job, visibility: "parties" }, run: { ...build.run, visibility: "parties" } } : { workroom: false });
  const error = err("workroom");
  return (
    <fieldset class="stack">
      <legend>Workroom</legend>
      <label class="check-row">
        <input type="checkbox" {...described("c-workroom", { hint: true, error })} checked={build.workroom} onChange={(e) => turn(e.currentTarget.checked)} />
        <span>Have the agent work in a workroom</span>
      </label>
      <div class="field-hint" id="c-workroom-hint">
        <p>{WHAT}</p>
        <p>{job ? "With a workroom, the job's brief and report are for you and your reviewer only" : "With a workroom, the run's brief and report are for you only"}, so the public choice under Terms is off.</p>
      </div>
      {error && (
        <p class="field-error" id="c-workroom-error" role="alert">
          {error}
        </p>
      )}
      {build.workroom && <InputsField inputs={build.inputs} onChange={(inputs) => update({ inputs })} error={err("inputs")} />}
      {build.workroom && job && <ChecksField checks={build.job.checks} onChange={(checks) => update({ job: { ...build.job, checks } })} error={err("checks")} />}
    </fieldset>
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
        <p>Commands that test the delivered work, up to {CHECKS_MAX}. After the agent delivers, each one runs in a fresh workroom from /work, with the delivered files in /work/out and yours in /in, all read-only. A check passes when it exits with 0 in its time.</p>
        <p>{EVIDENCE} The checks go in the private part of the terms, with your files. The agent can read them once its work in the workroom has started, so it can aim for them, and it cannot change them.</p>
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

/** The quote's workroom, its files and a job's checks, as the terms rows a client reads before signing. */
export function roomFields(terms: Pick<Shown, "workroom" | "inputs" | "checks">): LabelField[] {
  if (!terms.workroom) return [];
  const fields: LabelField[] = [{ k: "Workroom", v: "A shell with no network. Your files are in /in, and the agent delivers what it leaves in /work/out.", wide: true }];
  const inputs = terms.inputs ?? [];
  fields.push({
    k: "Your files",
    v: inputs.length ? (
      <ul class="pins">
        {inputs.map((f) => (
          <li key={f.name}>
            {fileLine(f)}{" "}
            <span class="addr" title={f.sha256}>
              {short(f.sha256)}
            </span>
          </li>
        ))}
      </ul>
    ) : (
      "None"
    ),
    wide: true,
  });
  const checks = terms.checks ?? [];
  if (checks.length) {
    fields.push({
      k: "Acceptance checks",
      v: (
        <div class="stack-sm">
          <ol class="pins">
            {checks.map((c, n) => (
              <li key={n}>
                <span class="muted">{n + 1}.</span> <span class="addr">{c.command}</span> <span class="muted">up to {plural(c.timeoutSeconds, "second")}</span>
              </li>
            ))}
          </ol>
          <span class="muted">{EVIDENCE}</span>
        </div>
      ),
      wide: true,
    });
  }
  return fields;
}

/** The step that sends a workroom hire's files, between the signature and the money. */
export function sendStep(inputs: readonly InputFile[]): { title: string; body: string } | null {
  if (!inputs.length) return null;
  const one = inputs.length === 1;
  return { title: `Send your ${one ? "file" : `${inputs.length} files`}`, body: `Once you sign, this page sends ${namesOf(inputs)} to the desk, ${one ? "checked" : "each checked"} first against the size and sha256 in the terms. The agent reads ${one ? "it" : "them"} in /in. Keep this page open until ${one ? "it is" : "they are"} sent. It moves no money and asks for no signature.` };
}

/**
 * A hire whose files this page no longer holds, as after a reload: the client picks them again, and each is matched to
 * the quote by its size and sha256 before anything is sent.
 */
export function Repick({ listed, missing, onPicked }: { listed: readonly InputFile[]; missing: readonly InputFile[]; onPicked: () => void }) {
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
        This page holds your files only while it is open, so after a reload it needs {namesOf(missing)} again. Pick the same {one ? "file" : "files"} you listed: {one ? "it is" : "each is"} matched to the quote by its size and sha256, and nothing is sent until you continue.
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

const RESULT: Record<"passed" | "failed" | "not checked", string> = { passed: "Passed", failed: "Failed", "not checked": "Not run" };
const statusOf = (pass: boolean | null) => (pass === true ? "passed" : pass === false ? "failed" : "not checked");

/** Acceptance checks by their place in the terms, each passed, failed or not run, with its command where the page has it. */
function CheckResults({ results, commands, detail }: { results: { position: number; pass: boolean | null }[]; commands: readonly Check[] | null; detail?: (position: number) => ComponentChildren }) {
  return (
    <ul class="checks" aria-label="Acceptance checks">
      {results.map((r) => {
        const status = statusOf(r.pass);
        const command = commands?.[r.position - 1]?.command;
        return (
          <li key={r.position} data-status={status}>
            <span class="glyph" aria-hidden="true">
              {status === "passed" ? "✓" : status === "failed" ? "✕" : "–"}
            </span>
            <span class="check-name">
              Check {r.position}
              <span class="check-status">{RESULT[status]}</span>
            </span>
            <span class="check-detail">
              {command !== undefined && <span class="addr">{command}</span>}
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
                <span class="muted" style={{ display: "block", fontSize: "12.5px" }}>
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
