// The skill checker (src/skills/check.ts) in the page: about 21 KB the first load does without. The page fetches it
// the first time it checks a skill, a folder picked or dropped or a catalog bundle, as one module the build placed
// beside the app, by name and sha384. Run outside a build, as the tests run the app's modules, it is imported directly.

import type * as Check from "../src/skills/check.ts";
import * as host from "./checker-host.ts";

/** The checker module the build placed beside the app, by name and sha384 (`ops/build-web.ts`); null in the audit build. */
declare const SKILL_CHECKER: { src: string; integrity: string } | null | undefined;
/** Where the checker's imports find the app's modules while it loads. */
export const HOST = Symbol.for("shipped-agents.skill-checker-host");
// A specifier the build leaves alone, so the checker is not bundled into the app for the path tests take.
const SOURCE = "../src/skills/check.ts";

/** What the page takes from the checker: the module the build makes exports these alone (`ops/build-web.ts`). */
export type Checker = Pick<typeof Check, "checkSkill" | "MAX_FILE" | "MAX_FILES">;

let loading: Promise<Checker> | null = null;

/** The checker, loaded once per page. */
export function checker(): Promise<Checker> {
  loading ??= (typeof SKILL_CHECKER === "undefined" ? (import(SOURCE) as Promise<Checker>) : fetched()).catch((error: unknown) => {
    loading = null;
    throw error;
  });
  return loading;
}

// The page's document, typed for the two things done with it here: this module is also type-checked with the tests,
// which have no DOM.
interface Page {
  createElement(tag: "link"): { rel: string; integrity: string; href: string };
  head: { append(node: unknown): void };
}

async function fetched(): Promise<Checker> {
  if (!SKILL_CHECKER) throw new Error("This build has no skill checker.");
  const document = (globalThis as unknown as { document: Page }).document;
  const preload = document.createElement("link");
  preload.rel = "modulepreload";
  preload.integrity = SKILL_CHECKER.integrity;
  preload.href = SKILL_CHECKER.src;
  document.head.append(preload);
  (globalThis as Record<symbol, unknown>)[HOST] = host;
  try {
    return (await import(SKILL_CHECKER.src)) as Checker;
  } finally {
    delete (globalThis as Record<symbol, unknown>)[HOST];
  }
}
