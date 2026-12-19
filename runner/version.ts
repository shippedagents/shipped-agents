/** The runner's version as its beats carry it; the bundle adds the commit it was built from. */
export const VERSION = `0.1.0${process.env.SHIPPED_RUNNER_COMMIT ? `+${process.env.SHIPPED_RUNNER_COMMIT.slice(0, 12)}` : ""}`;
