// What the workroom module (./workroom-parts.tsx) takes from the app instead of carrying copies of its own: preact's
// runtime and hooks, the app's context, components and helpers, and the files and test secrets this page holds. The app hands this
// module to the workroom module when it loads it (./workroom.tsx). The build answers the workroom module's imports
// from here and refuses any other import, so nothing it uses is loaded twice or exists twice (ops/build-web.ts).

export { Fragment, jsx, jsxs } from "preact/jsx-runtime";
export { useState } from "preact/hooks";
export { CheckFailed } from "../../src/client/errors.ts";
export { CHECK_SECONDS_MAX, CHECKS_MAX, EVIDENCE, INPUT_BYTES_MAX, INPUT_FILES_MAX, sizeText } from "../../src/workroom/wording.ts";
export { useApp } from "../app.tsx";
export { plural, short } from "../format.ts";
export { Button, described, download, Field, Loading, Notice, ProblemNotice } from "../ui.tsx";
export { listOf } from "../verdict.ts";
export { addInputs, emptyCheck, holds, namesOf, readFiles, repick } from "../workroom.ts";
export { forgetSecrets, holdSecret, hostsOf, renameSecret, secretValue } from "../runner.ts";
export { PROOF_PATH, SECRET_BYTES_MAX } from "../../src/runner/names.ts";
export { TRUST, withheldNote } from "../../src/runner/wording.ts";
