// The check of a run's report (`checkRun` in src/runreport.ts) and the renderer it re-renders with, in the page: about
// 18 KB the first load does without. The page fetches it the first time it reads a report with a run part, as one module
// the build placed beside the app, by name and sha384. It imports nothing. Run outside a build, as the tests run the
// app's modules, it is imported directly.

import type { RunCheck } from "../src/client.ts";

/** The run check's module the build placed beside the app, by name and sha384 (`ops/build-web.ts`); null in the audit build. */
declare const RUN_CHECK: { src: string; integrity: string } | null | undefined;
// A specifier the build leaves alone, so the check is not bundled into the app for the path tests take.
const SOURCE = "../src/runreport.ts";

let loading: Promise<RunCheck> | null = null;

/** The run check, loaded once per page. */
export function runCheck(): Promise<RunCheck> {
  loading ??= (typeof RUN_CHECK === "undefined" ? (import(SOURCE) as Promise<{ checkRun: RunCheck }>) : fetched()).then(
    (module) => module.checkRun,
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
}

// The page's document, typed for the two things done with it here: this module is also type-checked with the tests,
// which have no DOM.
interface Page {
  createElement(tag: "link"): { rel: string; integrity: string; href: string };
  head: { append(node: unknown): void };
}

async function fetched(): Promise<{ checkRun: RunCheck }> {
  if (!RUN_CHECK) throw new Error("This build has no run check.");
  const document = (globalThis as unknown as { document: Page }).document;
  const preload = document.createElement("link");
  preload.rel = "modulepreload";
  preload.integrity = RUN_CHECK.integrity;
  preload.href = RUN_CHECK.src;
  document.head.append(preload);
  return (await import(RUN_CHECK.src)) as { checkRun: RunCheck };
}
