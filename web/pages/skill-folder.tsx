import { useState } from "preact/hooks";
import { bytes, plural, short } from "../format.ts";
import { checkPicked, readPicked, type Picked, type Report } from "../skills.ts";
import { Loading, Notice, ProblemNotice } from "../ui.tsx";

/** Files from a folder input, with their paths inside the folder. */
export const pickedOf = (list: FileList): Picked[] => [...list].map((f) => ({ path: f.webkitRelativePath || f.name, size: f.size, read: async () => new Uint8Array(await f.arrayBuffer()) }));

/** The checker's findings, file by file, as the desk's own check would give them. */
export function Findings({ report, where = "on the seat's public record" }: { report: Report; where?: string }) {
  const { checked, files, skipped } = report;
  return (
    <div class="stack-sm">
      <Notice tone={checked.ok ? "gold" : "ink"} role="status" title={checked.ok ? `${checked.name ?? "The skill"} passes the check` : `${plural(checked.problems.length, "problem")} to fix before it can be sent`}>
        <p>
          {checked.ok ? `${plural(checked.files.length, "file")}, ${checked.warnings.length ? plural(checked.warnings.length, "warning") : "no warnings"}. Its hash ${where} will be ` : "Nothing was sent. Fix each problem below in the folder, then choose it again."}
          {checked.ok && <span class="addr">{short(checked.hash ?? "")}</span>}
          {checked.ok && "."}
        </p>
      </Notice>
      <ul class="files" aria-label="Files, problems and warnings">
        {files.map((f) => (
          <li key={f.path}>
            <span class="path">{f.path === "." ? "The skill as a whole" : f.path}</span>
            <span class="pill" data-tone={f.problems.length ? "bad" : f.warnings.length ? undefined : "ok"}>
              {f.problems.length ? "Refused" : f.warnings.length ? "Warning" : f.size !== null ? bytes(f.size) : "OK"}
            </span>
            {f.problems.map((p) => (
              <span key={p.message} class="finding" data-kind="problem">
                {p.line ? `Line ${p.line}: ` : ""}
                {p.message}
              </span>
            ))}
            {f.warnings.map((w) => (
              <span key={w.message} class="finding" data-kind="warning">
                {w.line ? `Line ${w.line}: ` : ""}
                {w.message}
              </span>
            ))}
          </li>
        ))}
      </ul>
      {skipped.length > 0 && <p class="field-hint">Left out, as files your computer adds by itself: {skipped.join(", ")}.</p>}
    </div>
  );
}

export function FolderPick({ id, onPicked, disabled }: { id: string; onPicked: (report: Report) => void; disabled?: boolean }) {
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const change = async (event: Event) => {
    const input = event.currentTarget as HTMLInputElement;
    if (!input.files?.length) return;
    setReading(true);
    setError(null);
    try {
      onPicked(await checkPicked(await readPicked(pickedOf(input.files))));
    } catch (e) {
      setError(e);
    } finally {
      setReading(false);
      input.value = "";
    }
  };
  return (
    <div class="stack-sm">
      <label for={id} class="btn" aria-disabled={disabled ? "true" : undefined}>
        Choose a skill folder
      </label>
      <input id={id} type="file" class="visually-hidden" onChange={change} disabled={disabled} {...{ webkitdirectory: true }} multiple />
      <p class="field-hint">The folder holds SKILL.md and shipped.json, and text files only. It is checked here, in this page, before anything is signed or sent.</p>
      {reading && <Loading what="Reading and checking the folder" />}
      {error !== null && <ProblemNotice error={error} />}
    </div>
  );
}
