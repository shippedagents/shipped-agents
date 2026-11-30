import { createHash } from "node:crypto";
import { join } from "node:path";

/** Bump when the theme in scripts/diagrams.mjs changes, so every diagram is drawn again. */
export const THEME_VERSION = 1;
export const MERMAID_VERSION = "12.4.0";

export const diagramKey = (source) => createHash("sha256").update(`${MERMAID_VERSION}\n${THEME_VERSION}\n${source.trim()}\n`).digest("hex").slice(0, 16);
export const diagramFile = (source) => join(import.meta.dirname, "..", "diagrams", `${diagramKey(source)}.svg`);
