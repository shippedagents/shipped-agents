/**
 * A browser service that drives no browser, for the supervisor's protocol 2 tests: it answers each action the way the
 * test needs. A setup whose first site is `broken.test` fails to start; otherwise `look` answers with a secret in its
 * snapshot, `wait` answers too late, `scroll` answers with a snapshot far over the result's limit, `press` answers with
 * a fault of the service's own, and `back` ends the service.
 */
import { createInterface } from "node:readline";

const send = (line: Record<string, unknown>) => void process.stdout.write(`${JSON.stringify(line)}\n`);
const result = (step: number, snapshot: string) => ({ step, session: "s", url: "http://app.shipped.test/", title: "Stub", status: 200, snapshot, checks: { overflowX: false, brokenImages: 0, smallTargets: null, captcha: false }, console: [], failed: [], blocked: [], wallet: [], screenshot: null, video: null, address: null, error: null });

let setup: { sites: string[]; secrets: Record<string, string> } | null = null;
let step = 0;
for await (const text of createInterface({ input: process.stdin })) {
  const message = JSON.parse(text);
  if (!setup) {
    setup = message;
    if (setup!.sites[0] === "broken.test") {
      send({ id: 0, ready: false, why: `Chromium would not start, ${Object.values(setup!.secrets)[0] ?? "no secret"} and all` });
      process.exit(1);
    }
    send({ id: 0, ready: true, wallet: "0x00000000000000000000000000000000000000aa" });
    continue;
  }
  step++;
  const { id, action, timeoutMs } = message;
  if (action.action === "look") send({ id, result: result(step, `the page shows ${Object.values(setup.secrets).join(" and ")}`) });
  else if (action.action === "wait") setTimeout(() => send({ id, result: result(step, "too late") }), timeoutMs + 8_000);
  else if (action.action === "scroll") send({ id, result: { ...result(step, "x".repeat(600_000)), console: [{ level: "error", text: "kept" }] } });
  else if (action.action === "press") send({ id, failed: true });
  else if (action.action === "back") process.exit(3);
  else send({ id, result: result(step, JSON.stringify(action)) });
}
