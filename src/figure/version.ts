// The version of the picture an order is pinned to, and every version a saved build or a link may name; any other
// version gets a new figure. It rises whenever the vendored figure module (`web/figure3d/`) changes what a seed draws.
export const FIGURE_VERSION = 33;
export const FIGURE_VERSIONS: readonly number[] = [FIGURE_VERSION];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A figure's seed: a draft's id, a lowercase UUID. */
export const isSeed = (seed: unknown): seed is string => typeof seed === "string" && UUID.test(seed);
