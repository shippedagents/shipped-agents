import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const workflow = read(".github/workflows/release-image.yml");
const release = read("docs/release.md");

test("the release image is built and pushed only by hand, from main, with the least permissions", () => {
  assert.match(workflow, /^on:\n {2}workflow_dispatch:\n/m);
  assert.doesNotMatch(workflow, /^ {2}(push|pull_request|schedule|workflow_run):/m);
  assert.match(workflow, /^permissions: \{\}$/m);
  assert.match(workflow, /\n {4}if: github\.ref == 'refs\/heads\/main'\n/);
  assert.match(workflow, /\n {4}permissions:\n {6}contents: read\n {6}packages: write\n {4}env:/);
  assert.match(workflow, /persist-credentials: false/);
});

test("every action the release workflow uses is pinned by its commit", () => {
  const uses = [...workflow.matchAll(/uses: (\S+)/g)].map((m) => m[1]!);
  assert.ok(uses.length >= 3);
  for (const action of uses) assert.match(action, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, action);
});

test("the workflow builds with docs/release.md's command, twice from scratch, before it pushes", () => {
  const documented = /docker buildx build (.+) \\\n\s+--output type=image,name=<registry>\/shipped-agents:<release>,(rewrite-timestamp=true),push=true \./.exec(release);
  assert.ok(documented, "docs/release.md gives the build command");
  const builds = [...workflow.matchAll(/docker buildx build ((?:[^\n]*\\\n)*[^\n]*)/g)].map((m) => m[1]!);
  assert.equal(builds.length, 2, "one build in the loop that runs twice, one that pushes");
  for (const build of builds) {
    for (const flag of documented[1]!.split(" ")) assert.ok(build.includes(flag), `${flag} in ${build}`);
    assert.match(build, /--output "type=image,name=\$IMAGE:\$RELEASE,rewrite-timestamp=true,push=(true|false)"/);
  }
  assert.match(builds[0]!, /--no-cache/);
  assert.match(builds[0]!, /push=false/);
  assert.match(builds[1]!, /push=true/);
  const compare = workflow.indexOf("cmp -s");
  const login = workflow.indexOf("docker/login-action");
  const push = workflow.indexOf("push=true");
  assert.ok(compare > 0 && compare < login && login < push, "the two builds are compared before the registry login and the push");
  assert.match(workflow, /for n in a b; do/);
  assert.match(workflow, /IMAGE: ghcr\.io\/shippedagents\/shipped-agents\n/);
});
