import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The anvil the fork scripts start: ANVIL_BIN, or the stable one foundryup installs. The scripts print `line`, since
 * forks of Robinhood Chain are tested on anvil 1.5.1 and the default is easy to miss.
 */
export function anvilBin(env: NodeJS.ProcessEnv = process.env, home = homedir()): { path: string; line: string } {
  const path = env.ANVIL_BIN || join(home, ".foundry/versions/stable/anvil");
  const source = env.ANVIL_BIN ? "from ANVIL_BIN" : "the default while ANVIL_BIN is not set";
  const run = spawnSync(path, ["--version"], { encoding: "utf8" });
  if (run.error || run.status !== 0) throw new Error(`No anvil runs at ${path} (${source}). Set ANVIL_BIN to an anvil binary; 1.5.1 is the version tested.`);
  const version = /Version:\s*(\S+)/.exec(run.stdout)?.[1] ?? run.stdout.split("\n")[0]!.trim();
  return { path, line: `anvil ${version} at ${path} (${source})` };
}
