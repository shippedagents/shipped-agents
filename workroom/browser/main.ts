/**
 * The browser service's entry, started by the supervisor (workroom/supervisor.ts) with pipes for its stdin and stdout
 * and nothing else to reach it by. Its first line is the setup (sites, proxy, secrets, evidence folder); it answers
 * `{id: 0, ready, wallet}` once Chromium is up, or `{id: 0, ready: false, why}`. Then each line is an action,
 * `{id, action, timeoutMs}`, answered in order by `{id, result}`, or by `{id, failed: true}` on a fault of its own.
 * When its stdin closes it finishes what is open and exits.
 *
 * The image runs it bundled into one file (deploy/runner/Dockerfile), with playwright-core beside it.
 */
import { createInterface } from "node:readline";
import { configSchema, Service } from "./service.ts";

const send = (line: Record<string, unknown>) => void process.stdout.write(`${JSON.stringify(line)}\n`);

let service: Service | null = null;
for await (const text of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const message = JSON.parse(text) as Record<string, unknown>;
  if (!service) {
    const config = configSchema.safeParse(message);
    if (!config.success) {
      send({ id: 0, ready: false, why: `The browser's setup is not one it takes: ${config.error.issues[0]?.message}` });
      process.exit(1);
    }
    try {
      service = await Service.start(config.data);
    } catch (error) {
      send({ id: 0, ready: false, why: (error as Error).message.split("\n")[0] });
      process.exit(1);
    }
    send({ id: 0, ready: true, wallet: service.address });
    continue;
  }
  const { id, action, timeoutMs } = message;
  if (typeof id !== "number" || typeof timeoutMs !== "number") continue;
  try {
    send({ id, result: await service.run(action, timeoutMs) });
  } catch (error) {
    // run() answers every action it can, so this is a fault in the service: the supervisor answers for it.
    process.stderr.write(`browser: ${(error as Error).stack ?? error}\n`);
    send({ id, failed: true });
  }
}
await service?.close();
