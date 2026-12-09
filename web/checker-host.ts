// What the skill checker module (src/skills/check.ts, built on its own) takes from the app instead of carrying copies
// of its own: the shims, zod, the SDK's hash and the manifest's parser, which the app holds anyway. The checker runs
// some of these as it loads, so the app puts this module where the checker's imports read it before it imports the
// checker (./checker.ts). The build answers those imports from here and refuses any other (ops/build-web.ts).

export { createHash } from "node:crypto";
export { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync } from "node:fs";
export { join, posix, relative, sep } from "node:path";
export { z } from "zod";
export { hashJson } from "@shippedcalls/sdk";
export { MANIFEST, parseManifest, RUNTIME_TOOLS, skillNameProblem } from "../src/skills/manifest.ts";
export { TEMPLATE_DESCRIPTION } from "../src/skills/template.ts";
