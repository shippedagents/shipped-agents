// A frozen copy of `shown` from `src/hostile.ts`, for text, as version 1 of the run report writes it: never edit it.

/** C0 and C1 controls except tab and newline, DEL, and the bidirectional controls. */
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** Controls that move a cursor or reorder a line, written out as `\u{XXXX}`. */
export const shown = (text: string) => text.replace(UNSAFE, (c) => `\\u{${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}}`);
