import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { useApp } from "../app.tsx";
import type { Build } from "../console.ts";
import { plural, short } from "../format.ts";
import type { Shown } from "../types.ts";
import { Button, described, Loading, Notice, type LabelField } from "../ui.tsx";
import { fileLine, namesOf, type InputFile } from "../workroom.ts";
import { EVIDENCE } from "../../src/workroom/wording.ts";
import * as host from "./workroom-host.ts";

// A workroom hire in the app: the choice on the build sheet, its terms in words and the step that sends its files.
// The rest, the files and checks fields, the files picked again after a reload, and the report's and step one's
// workroom sections, is a module of its own (./workroom-parts.tsx) this page loads the first time it shows one.

/** The workroom module the build placed beside the app, by name and sha384 (`ops/build-web.ts`); null in the audit build. */
declare const WORKROOM: { src: string; integrity: string } | null;
// Named once, so the build writes the module's name and hash into the app once.
const MODULE = WORKROOM;

type Parts = typeof import("./workroom-parts.tsx");

let parts: Parts | null = null;
let loading: Promise<Parts> | null = null;

/**
 * The workroom module, fetched once per page and checked against its sha384 by a module preload, then handed the app's
 * own modules it takes its imports from.
 */
function loadParts(): Promise<Parts> {
  loading ??= (async () => {
    if (!MODULE) throw new Error("This build has no workroom module.");
    const preload = document.createElement("link");
    preload.rel = "modulepreload";
    preload.integrity = MODULE.integrity;
    preload.href = MODULE.src;
    document.head.append(preload);
    const loaded = (await import(MODULE.src)) as Parts & { bindHost: (modules: typeof host) => void };
    loaded.bindHost(host);
    return (parts = loaded);
  })();
  return loading;
}

/** One of the workroom module's parts, shown once the module is in: a status line until then. */
function Later({ what, children }: { what: string; children: (parts: Parts) => ComponentChildren }) {
  const [loaded, setLoaded] = useState(parts);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (loaded) return;
    let live = true;
    loadParts().then(
      (p) => live && setLoaded(p),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, []);
  if (loaded) return <>{children(loaded)}</>;
  if (failed) {
    return (
      <Notice tone="ink" role="alert" title="This part of the page did not load" actions={<Button onClick={() => location.reload()}>Reload the page</Button>}>
        <p>Check your connection, then reload the page to try again.</p>
      </Notice>
    );
  }
  return <Loading what={what} />;
}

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
