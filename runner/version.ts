/** The commit the bundle was built from: ops/runner-bundle.ts writes it in; running from a checkout, it is not set. */
declare const RUNNER_COMMIT: string | undefined;

/** The runner's version as its beats carry it, with the bundle's commit. */
export const VERSION = `0.1.0${typeof RUNNER_COMMIT === "string" && RUNNER_COMMIT ? `+${RUNNER_COMMIT.slice(0, 12)}` : ""}`;
