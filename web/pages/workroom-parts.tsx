import type { ComponentChildren } from "preact";
import type { TaskView } from "../../src/client.ts";
import type { WorkroomStep } from "../../src/delivery.ts";
import type { WorkroomPart } from "../../src/envelope.ts";
import type { CheckResult, EvidenceFile } from "../../src/lines.ts";
import type { Check } from "../../src/quote.ts";
import type { RunnerPart } from "../../src/runner/part.ts";
import type { Egress } from "../../src/runner/wire.ts";
import type { RunnerForm, RunnerOffer } from "../runner.ts";
import type { Shown } from "../types.ts";
import type { CheckForm, InputFile } from "../workroom.ts";
import { addInputs, Button, CHECK_SECONDS_MAX, CheckFailed, CHECKS_MAX, described, download, emptyCheck, EVIDENCE, Field, forgetSecrets, holds, holdSecret, hostsOf, INPUT_BYTES_MAX, INPUT_FILES_MAX, listOf, Loading, namesOf, Notice, plural, ProblemNotice, PROOF_PATH, readFiles, renameSecret, repick, SECRET_BYTES_MAX, secretValue, short, sizeText, TRUST, useApp, useState, withheldNote } from "./workroom-host.ts";

// The parts of a workroom hire that only such a hire shows: the files, checks and test machine on the build sheet, the
// files picked and the test secrets entered again after a reload, and what its report and step one say of the
// delivered files, a job's checks and the test machine. The build makes this a module of its own, which takes
// everything it uses from the app through ./workroom-host.ts, and the app loads it the first time a page shows one of
// these parts (./workroom.tsx).

type RoomFormProps = {
  inputs: InputFile[];
  checks: CheckForm[] | null;
  onInputs: (inputs: InputFile[]) => void;
  onChecks: (checks: CheckForm[]) => void;
  runner: RunnerForm;
  offer: RunnerOffer | undefined;
  wallet: string | null;
  onRunner: (runner: RunnerForm) => void;
  err: (field: string) => string | null | undefined;
};

/**
 * The files, a job's acceptance checks and the test machine, once the client has chosen a workroom. A run has no
 * checks. The test machine shows only while the desk says it is checked in, or when the build already asks for it
 * from a desk that runs no workroom there, so it can be turned off.
 */
export function RoomForm({ inputs, checks, onInputs, onChecks, runner, offer, wallet, onRunner, err }: RoomFormProps) {
  return (
    <>
      <InputsField inputs={inputs} onChange={onInputs} error={err("inputs")} />
      {checks && <ChecksField checks={checks} onChange={onChecks} error={err("checks")} />}
      {(offer?.live || runner.on) && <MachineField runner={runner} offer={offer} wallet={wallet} onChange={onRunner} err={err} />}
    </>
  );
}

const utf8 = new TextEncoder();
const FieldError = ({ id, error }: { id: string; error: string | null | undefined }) =>
  error ? (
    <p class="field-error" id={id} role="alert" tabIndex={-1}>
      {error}
    </p>
  ) : null;

/**
 * The test machine: the sites the agent tests and the proof each must serve, the hosts under them, the browser, and the
 * test secrets by name and value. On a desk that offers it, every workroom runs there, so there is nothing to turn on;
 * a build kept from such a desk shows a switch to turn it off. A part the desk does not offer shows only when the
 * build already holds it, so it can be taken out. Values are typed into password fields and held in this page alone.
 */
function MachineField({ runner, offer, wallet, onChange, err }: { runner: RunnerForm; offer: RunnerOffer | undefined; wallet: string | null; onChange: (runner: RunnerForm) => void; err: (field: string) => string | null | undefined }) {
  const [, setTyped] = useState(0);
  const always = offer !== undefined;
  const set = (patch: Partial<RunnerForm>) => onChange({ ...runner, ...patch });
  const network = Boolean(offer?.network) || hostsOf(runner.sites).length > 0 || hostsOf(runner.hosts).length > 0;
  const browser = Boolean(offer?.browser) || runner.browser;
  const secrets = Boolean(offer?.secrets) || runner.secrets.length > 0;
  const rename = (n: number, to: string) => {
    renameSecret(runner.secrets[n]!, to);
    set({ secrets: runner.secrets.map((name, i) => (i === n ? to : name)) });
  };
  const remove = (n: number) => {
    forgetSecrets([runner.secrets[n]!]);
    set({ secrets: runner.secrets.filter((_, i) => i !== n) });
  };
  const codeHosts = offer?.codeHosts ?? [];
  return (
    <section class="stack-sm" aria-labelledby="c-runner-title">
      <h3 id="c-runner-title">
        Test machine
        {!always && (
          <>
            {" "}
            <span class="field-optional">Optional</span>
          </>
        )}
      </h3>
      {!always && (
        <label class="check-row">
          <input type="checkbox" {...described("c-runner", { hint: true, error: err("runner") })} checked={runner.on} onChange={(e) => set({ on: e.currentTarget.checked })} />
          <span>Run the workroom on Shipped's test machine</span>
        </label>
      )}
      <div class="field-hint" id="c-runner-hint">
        <p>{always ? "Every workroom on this desk runs on Shipped's test machine, a separate computer outside the attested enclave, and the report says so." : "The shell runs on a separate machine outside the attested enclave, and the report says so."} Commands there have network, and can run in the background, such as a local anvil.</p>
        {codeHosts.length > 0 && <p>It always reaches the public code hosts: {listOf([...codeHosts])}.</p>}
      </div>
      <FieldError id="c-runner-error" error={err("runner")} />
      {(always || runner.on) && (
        <div class="stack">
          {network && (
            <>
              <Field
                id="c-runnerSites"
                label="Your sites"
                optional
                hint={
                  <>
                    <p>Hosts the agent opens as pages and tests, one a line, up to {offer?.sitesMax ?? 5}, such as app.example.com.</p>
                    <p>
                      Each site must serve <span class="addr">https://&lt;site&gt;{PROOF_PATH}</span> with {wallet ? <span class="addr">{wallet}</span> : "your wallet's address"} on a line of its own. The desk reads it before it quotes, and the test machine reads it again when the work starts, so keep it there until the work is done.
                    </p>
                  </>
                }
                error={err("runnerSites")}
              >
                <textarea class="mono" {...described("c-runnerSites", { hint: true, error: err("runnerSites") })} rows={2} style={{ minHeight: "64px" }} value={runner.sites} onInput={(e) => set({ sites: e.currentTarget.value })} placeholder="app.example.com" spellcheck={false} autoComplete="off" />
              </Field>
              <Field id="c-runnerHosts" label="Other hosts" optional hint={`Hosts under your sites that the pages or commands need, such as api.app.example.com for app.example.com, one a line, up to ${offer?.hostsMax ?? 20}. They are never opened as pages.`} error={err("runnerHosts")}>
                <textarea class="mono" {...described("c-runnerHosts", { hint: true, error: err("runnerHosts") })} rows={2} style={{ minHeight: "64px" }} value={runner.hosts} onInput={(e) => set({ hosts: e.currentTarget.value })} placeholder="api.app.example.com" spellcheck={false} autoComplete="off" />
              </Field>
            </>
          )}
          {browser && (
            <div class="stack-sm">
              <label class="check-row">
                <input type="checkbox" {...described("c-runnerBrowser", { hint: true, error: err("runnerBrowser") })} checked={runner.browser} onChange={(e) => set({ browser: e.currentTarget.checked })} />
                <span>Give the agent a browser on your sites</span>
              </label>
              <p class="field-hint" id="c-runnerBrowser-hint">
                Chromium at desktop and phone sizes. Every step saves a screenshot for your report, and each session a video. Sign-ins use a test wallet made for the run, which signs sign-in messages and refuses every transaction.
              </p>
              <FieldError id="c-runnerBrowser-error" error={err("runnerBrowser")} />
            </div>
          )}
          {secrets && (
            <div class="stack-sm">
              <h4 id="c-runnerSecrets-title">Test secrets</h4>
              <div class="field-hint" id="c-runnerSecrets-hint">
                <p>Credentials for the test alone, such as a testnet key or a staging account's password, up to {offer?.secretsMax ?? 10}. Commands see each as an environment variable of its name, and the agent is given the name only.</p>
                <p>Values are never stored in your browser. They go to the desk, sealed, right after you sign. Wherever a value shows in the text the shell or the browser hands back, as it is, in hex or in base64, the record shows its name instead. A screenshot shows a page as it looks, and a command can still transform a value, so give only credentials worth nothing outside the test.</p>
              </div>
              {runner.secrets.map((name, n) => {
                const value = secretValue(name);
                return (
                  <div key={n} class="stack-sm">
                    <div class="row">
                      <Field id={`c-secret-${n}-name`} label={`Secret ${n + 1}: name`}>
                        <input type="text" class="mono" id={`c-secret-${n}-name`} value={name} onInput={(e) => rename(n, e.currentTarget.value.toUpperCase())} placeholder="DEPLOYER_KEY" spellcheck={false} autoComplete="off" />
                      </Field>
                      <Field id={`c-secret-${n}-value`} label={`Secret ${n + 1}: value`}>
                        <input
                          type="password"
                          class="mono"
                          id={`c-secret-${n}-value`}
                          value={value}
                          disabled={!name}
                          onInput={(e) => {
                            holdSecret(name, e.currentTarget.value);
                            setTyped((t) => t + 1);
                          }}
                          autoComplete="off"
                          spellcheck={false}
                        />
                      </Field>
                      <Button size="sm" kind="quiet" onClick={() => remove(n)}>
                        Remove secret {n + 1}
                      </Button>
                    </div>
                    {name && !value && <p class="field-hint">Enter its value before you sign.</p>}
                    {utf8.encode(value).byteLength > SECRET_BYTES_MAX && <p class="field-hint">The value is over the {SECRET_BYTES_MAX.toLocaleString("en-GB")} bytes a test secret may be.</p>}
                  </div>
                );
              })}
              {runner.secrets.length < (offer?.secretsMax ?? 10) && (
                <div>
                  <Button size="sm" onClick={() => set({ secrets: [...runner.secrets, ""] })}>
                    {runner.secrets.length ? "Add another test secret" : "Add a test secret"}
                  </Button>
                </div>
              )}
              <FieldError id="c-runnerSecrets" error={err("runnerSecrets")} />
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * A runner hire's test secrets after a reload, which this page no longer holds and the desk does not have yet: entered
 * again, and kept only once the client continues, so the fields stay put while they type. `atDesk` names those the
 * desk has already.
 */
export function ReenterSecrets({ missing, atDesk, onEntered }: { missing: readonly string[]; atDesk: readonly string[]; onEntered: () => void }) {
  const [typed, setTyped] = useState<Record<string, string>>({});
  const one = missing.length === 1;
  const ready = missing.every((name) => typed[name]);
  const keep = () => {
    for (const name of missing) holdSecret(name, typed[name] ?? "");
    setTyped({});
    onEntered();
  };
  return (
    <Notice tone="gold" role="status" title={one ? `Enter ${missing[0]} again` : `Enter your ${missing.length} test secrets again`}>
      <p>
        {atDesk.length > 0 && `The desk already has ${listOf([...atDesk])}. `}This page keeps the values of your test secrets only while it is open, so after a reload it needs {one ? "this one" : "these"} again. Nothing is sent until you continue.
      </p>
      <div class="stack-sm">
        {missing.map((name) => (
          <Field key={name} id={`c-reenter-${name}`} label={name}>
            <input type="password" class="mono" id={`c-reenter-${name}`} value={typed[name] ?? ""} onInput={(e) => setTyped({ ...typed, [name]: e.currentTarget.value })} autoComplete="off" spellcheck={false} />
          </Field>
        ))}
        <div>
          <Button onClick={keep} disabled={!ready}>
            {one ? "Use this value" : "Use these values"}
          </Button>
        </div>
      </div>
    </Notice>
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

/** Why the test machine refused a connection, in the client's words: every reason the runner reports. */
const REFUSED: Record<Egress["refused"][number]["reason"], string> = {
  not_listed: "not on this hire's list",
  private_address: "a private address",
  own_address: "an address of the test machine or its network",
  dns_failed: "the name did not resolve",
  port: "a port other than 443 or 80",
  rate: "over the connection rate",
  bytes: "over the data allowance",
  connect_failed: "the connection failed",
  bad_request: "a request the machine does not take",
  name_mismatch: "the connection named another host",
  proof: "the site's proof file was missing or did not name your wallet",
  no_ipv4: "the host has no IPv4 address, and the test machine reaches sites over IPv4 only",
};
const KIND: Record<EvidenceFile["kind"], string> = { screenshot: "Screenshot", video: "Video", log: "Log", manifest: "List of files" };
const times = (n: number) => (n === 1 ? "once" : `${n.toLocaleString("en-GB")} times`);

/** What the test machine reported of its network: each host it reached, each it refused and why, and the bytes in all. */
function Network({ egress }: { egress: NonNullable<RunnerPart["egress"]> }) {
  return (
    <>
      {egress.hosts.length ? (
        <table class="payments">
          <caption class="caps">Hosts it reached</caption>
          <thead>
            <tr>
              <th scope="col">Host</th>
              <th scope="col">Connections</th>
              <th scope="col">Received</th>
              <th scope="col">Sent</th>
            </tr>
          </thead>
          <tbody>
            {egress.hosts.map((h) => (
              <tr key={`${h.host}:${h.port}`}>
                <td data-label="Host" class="addr">
                  {h.host}
                  {h.port === 443 ? "" : `:${h.port}`}
                </td>
                <td data-label="Connections">{h.connections.toLocaleString("en-GB")}</td>
                <td data-label="Received">{sizeText(h.bytesIn)}</td>
                <td data-label="Sent">{sizeText(h.bytesOut)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p class="muted">It reached no host.</p>
      )}
      <p>
        In all, {sizeText(egress.bytesIn)} received and {sizeText(egress.bytesOut)} sent.
      </p>
      {egress.refused.length > 0 && (
        <>
          <h4>Connections it refused</h4>
          <ul class="stack-sm wraps" style={{ paddingLeft: "1.2em" }}>
            {egress.refused.map((r) => (
              <li key={`${r.host}:${r.port}:${r.reason}`}>
                <span class="addr">
                  {r.host}
                  {r.port && r.port !== 443 ? `:${r.port}` : ""}
                </span>
                , {REFUSED[r.reason as keyof typeof REFUSED] ?? r.reason}, {times(r.count)}
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

/**
 * A runner hire's part of its report: the sentence on what the report claims of the test machine, the test wallet, the
 * network it reported, and the evidence by file, with the archive saved only once it matches the report.
 */
export function RunnerReport({ task, part }: { task: TaskView; part: RunnerPart }) {
  const { anon, session, connect, config } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const evidence = part.evidence;
  const dropped = [part.dropped.screenshots && plural(part.dropped.screenshots, "screenshot"), part.dropped.videos && plural(part.dropped.videos, "video")].filter(Boolean) as string[];
  const save = async () => {
    const client = task.visibility === "parties" ? (session?.client ?? null) : anon;
    if (!client) return void connect();
    setBusy(true);
    setError(null);
    try {
      const { tar } = await client.evidence(task.id, { allowUnattested: config.runtime === "dev" });
      download(`evidence-${task.id}.tar`, new Uint8Array(tar), "application/x-tar");
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section class="section stack" aria-labelledby="runner-head">
      <h2 id="runner-head">The test machine</h2>
      <p>{TRUST}</p>
      <dl class="terms">
        <dt>Test wallet</dt>
        <dd>{part.wallet ? <span class="addr">{part.wallet}</span> : "None used"}</dd>
        <dt>Browser steps</dt>
        <dd>{part.steps.toLocaleString("en-GB")}</dd>
      </dl>
      <div class="stack-sm">
        <h3>Network</h3>
        {part.egress ? <Network egress={part.egress} /> : <p class="muted">The test machine reported no network record for this workroom.</p>}
      </div>
      <div class="stack-sm">
        <h3>Evidence</h3>
        {evidence ? (
          <>
            <p>
              {plural(evidence.files.length, "file")} from the browser, {sizeText(evidence.size)} as one tar archive. Its sha256 is{" "}
              <span class="addr" title={evidence.sha256}>
                {short(evidence.sha256)}
              </span>
              .
            </p>
            <ul class="files" aria-label="Evidence files">
              {evidence.files.map((f) => (
                <li key={f.name}>
                  <span class="path">{f.name}</span>
                  <span class="meta-line">
                    {KIND[f.kind]} · {sizeText(f.bytes)} · sha256{" "}
                    <span class="addr" title={f.sha256}>
                      {short(f.sha256)}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
            {error instanceof CheckFailed ? (
              <Notice tone="ink" role="alert" title="The evidence was not saved">
                <p>{error.message}</p>
              </Notice>
            ) : error !== null ? (
              <ProblemNotice error={error} onRetry={save} />
            ) : null}
            <div class="btn-row">
              <Button busy={busy} onClick={save}>
                Download the evidence
              </Button>
            </div>
            <p class="field-hint">This page checks the archive's size, its sha256 and each file's against the report before it saves evidence-{task.id}.tar.{task.visibility === "parties" ? " Your wallet signs a read request first, as it did for the report." : ""}</p>
          </>
        ) : (
          !part.evidenceNote && <p class="muted">No evidence is attached.</p>
        )}
        {part.evidenceNote && <p>{part.evidenceNote}</p>}
        {dropped.length > 0 && <p class="muted">The browser left out {listOf(dropped)} at its limits.</p>}
        {part.withheld > 0 && <p>{withheldNote(part.withheld)}</p>}
      </div>
    </section>
  );
}
