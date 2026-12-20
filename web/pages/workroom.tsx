import { deferred, type ModuleFile } from "./later.tsx";
import { useApp } from "../app.tsx";
import type { Build } from "../console.ts";
import { plural, short } from "../format.ts";
import type { Shown } from "../types.ts";
import { described, type LabelField } from "../ui.tsx";
import { fileLine, namesOf, type InputFile } from "../workroom.ts";
import { EVIDENCE } from "../../src/workroom/wording.ts";
import * as host from "./workroom-host.ts";

// A workroom hire in the app: the choice on the build sheet, its terms in words and the step that sends its files.
// The rest, the files and checks fields, the files picked again after a reload, and the report's and step one's
// workroom sections, is a module of its own (./workroom-parts.tsx) this page loads the first time it shows one.

declare const WORKROOM: ModuleFile;
type Parts = typeof import("./workroom-parts.tsx");
const Later = deferred<Parts>(WORKROOM, host);

/** What a workroom is, in one paragraph, wherever the client chooses one. */
const WHAT = "The agent works in a shell with no network, from the files you bring. It reads them in /in and delivers what it leaves in /work/out. Web search and web fetch are off for the whole hire.";

type FieldsProps = { build: Build; update: (patch: Partial<Build>) => void; err: (field: string) => string | null | undefined };

/** The workroom on a job's or run's Brief step: the choice and, once chosen, the files and a job's acceptance checks. */
export function WorkroomFields({ build, update, err }: FieldsProps) {
  const { config } = useApp();
  const product = build.product;
  if (product !== "job" && product !== "run") return null;
  // A build kept from a desk that offered workrooms still shows its choice here, so it can be turned off.
  if (config.workroom !== true && !build.workroom) return null;
  const job = product === "job";
  const specialist = product === "run" && build.run.mode === "task" && !!build.run.specialist;
  const turn = (on: boolean) => update(on ? { workroom: true, job: { ...build.job, visibility: "parties" }, run: { ...build.run, visibility: "parties" } } : { workroom: false });
  const error = err("workroom");
  return (
    <fieldset class="stack">
      <legend>Workroom</legend>
      <label class="check-row">
        <input type="checkbox" {...described("c-workroom", { hint: true, error })} checked={build.workroom} disabled={specialist && !build.workroom} onChange={(e) => turn(e.currentTarget.checked)} />
        <span>Have the agent work in a workroom</span>
      </label>
      <div class="field-hint" id="c-workroom-hint">
        {specialist && <p>To use a workroom, remove the specialist under Terms.</p>}
        <p>{WHAT}</p>
        <p>With a workroom, the {job ? "job" : "run"}'s brief and report are never published. They are shown to you{job ? " and your reviewer" : ""}, and the agent works from them, so the public choice under Terms is off.</p>
      </div>
      {error && (
        <p class="field-error" id="c-workroom-error" role="alert">
          {error}
        </p>
      )}
      {build.workroom && (
        <Later what="Loading the fields for your files">
          {(m) => <m.RoomForm inputs={build.inputs} checks={job ? build.job.checks : null} onInputs={(inputs) => update({ inputs })} onChecks={(checks) => update({ job: { ...build.job, checks } })} err={err} />}
        </Later>
      )}
    </fieldset>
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

type PropsOf<K extends "Repick" | "WorkroomReport" | "WorkroomStepOne"> = Parameters<Parts[K]>[0];

/** The files a hire needs again after a reload, picked and matched to the quote before anything is sent. */
export const Repick = (props: PropsOf<"Repick">) => <Later what="Loading the file picker">{(m) => <m.Repick {...props} />}</Later>;

/** A workroom hire's part of its report: the record's sentences, the delivered files and a job's acceptance checks. */
export const WorkroomReport = (props: PropsOf<"WorkroomReport">) => <Later what="Loading the workroom section">{(m) => <m.WorkroomReport {...props} />}</Later>;

/** What step one shows of a workroom hire: the counts, the delivered archive and each acceptance check's result. */
export const WorkroomStepOne = (props: PropsOf<"WorkroomStepOne">) => <Later what="Loading the workroom section">{(m) => <m.WorkroomStepOne {...props} />}</Later>;
