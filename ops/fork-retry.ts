// Runs a command that starts a fork of its own, and runs it once more when it fails on fork trouble alone: state the
// public endpoint no longer serves, an endpoint turning the machine away, a request to the fork timing out. A command
// that fails for any other reason fails at once. CI's fork job runs the smoke desk, the scripted desk's tours and each
// fork test file through it.
//
//   node --disable-warning=ExperimentalWarning ops/fork-retry.ts <command> [args...]

import { spawn } from "node:child_process";
import { forkTroubleIn } from "./anvil.ts";

/** Why a failed run is worth one more on a fresh fork, as one line, or null when it failed for another reason. */
export const retryReason = (code: number, output: string): string | null => (code === 0 ? null : forkTroubleIn(output));

/** Runs the command with its output passed through as it comes; resolves with its exit code and what it printed. */
function once(command: string, args: readonly string[]): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk;
      process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk;
      process.stderr.write(chunk);
    });
    child.on("close", (code) => resolve({ code: code ?? 1, output }));
  });
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  if (!command) {
    console.error("Give the command to run: node ops/fork-retry.ts <command> [args...]");
    process.exit(2);
  }
  const first = await once(command, args);
  const why = retryReason(first.code, first.output);
  if (!why) process.exit(first.code);
  console.log(`\nRetried: ${[command, ...args].join(" ")} failed on fork trouble, so it runs once more on a fresh fork: ${why}`);
  const second = await once(command, args);
  process.exit(second.code);
}
