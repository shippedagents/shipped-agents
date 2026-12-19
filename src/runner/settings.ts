import { parseRunnerKeys, parseRunnerSecret, type RunnerKey } from "./wire.ts";

/**
 * Env, read only with `SA_SHELL=1` and `SA_SHELL_LAUNCHER=runner`: `SA_RUNNER_KEYS` pins the runners by their two
 * public keys; `SA_RUNNER_IMAGE` is the one VM image id the desk takes; `SA_RUNNER_SECRET`, an encrypted variable, keys
 * the MAC on the desk's answers. `SA_RUNNER_BROWSER`, `SA_RUNNER_NETWORK` and `SA_RUNNER_SECRETS` (0) offer a hire the
 * browser, its own sites and hosts, and sealed test secrets; `SA_RUNNER_PROOF` (1) asks each site for its proof file.
 * `SA_RUNNER_STEPS` (300) is the most browser steps a run may take, `SA_RUNNER_PER_CLIENT_DAY` (3) and
 * `SA_RUNNER_PER_DAY` (20) the most runner hires accepted in a day for one client wallet and in all, and
 * `SA_RUNNER_WAIT_SECONDS` (600) the longest a workroom waits for a runner to check in.
 */
export function runnerSettings(env: NodeJS.ProcessEnv = process.env): RunnerSettings | null {
  if (env.SA_SHELL !== "1" || env.SA_SHELL_LAUNCHER !== "runner") return null;
  const flag = (key: string, fallback: "0" | "1") => {
    const value = env[key] ?? fallback;
    if (value !== "0" && value !== "1") throw new Error(`${key} is 1 or 0.`);
    return value === "1";
  };
  const int = (key: string, fallback: number, min: number, max: number) => {
    const n = Number(env[key] ?? fallback);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${key} is a whole number from ${min} to ${max}.`);
    return n;
  };
  const keys = env.SA_RUNNER_KEYS?.trim();
  if (!keys) throw new Error("SA_SHELL_LAUNCHER=runner needs SA_RUNNER_KEYS: each runner's <ed25519 public hex>.<x25519 public hex>, as shipped-runner keys prints them.");
  const image = env.SA_RUNNER_IMAGE?.trim() ?? "";
  if (!/^[0-9a-f]{64}$/.test(image)) throw new Error("SA_SHELL_LAUNCHER=runner needs SA_RUNNER_IMAGE: the runner's VM image id, 64 lowercase hex characters, the SHA-256 of its SHA256SUMS.");
  const secret = env.SA_RUNNER_SECRET?.trim();
  if (!secret) throw new Error("SA_SHELL_LAUNCHER=runner needs SA_RUNNER_SECRET, an encrypted variable: the 32 bytes in hex the runner also holds, which key the desk's answers to it.");
  /** The channel's own parse, its refusal said of the setting it read. */
  const named = <T>(key: string, parse: () => T): T => {
    try {
      return parse();
    } catch (error) {
      throw new Error(`${key}: ${(error as Error).message}`);
    }
  };
  return {
    keys: named("SA_RUNNER_KEYS", () => parseRunnerKeys(keys)),
    image,
    secret: named("SA_RUNNER_SECRET", () => parseRunnerSecret(secret)),
    browser: flag("SA_RUNNER_BROWSER", "0"),
    network: flag("SA_RUNNER_NETWORK", "0"),
    secrets: flag("SA_RUNNER_SECRETS", "0"),
    proof: flag("SA_RUNNER_PROOF", "1"),
    steps: int("SA_RUNNER_STEPS", 300, 1, 2_000),
    perClientDay: int("SA_RUNNER_PER_CLIENT_DAY", 3, 1, 1_000),
    perDay: int("SA_RUNNER_PER_DAY", 20, 1, 10_000),
    waitSeconds: int("SA_RUNNER_WAIT_SECONDS", 600, 1, 3_600),
  };
}

export interface RunnerSettings {
  keys: RunnerKey[];
  image: string;
  secret: Buffer;
  browser: boolean;
  network: boolean;
  secrets: boolean;
  proof: boolean;
  steps: number;
  perClientDay: number;
  perDay: number;
  waitSeconds: number;
}

/** Every setting `runnerSettings` reads, `SA_RUNNER_SECRET` aside: it arrives as an encrypted variable. */
export const RUNNER_SETTINGS: readonly string[] = ["SA_RUNNER_KEYS", "SA_RUNNER_IMAGE", "SA_RUNNER_BROWSER", "SA_RUNNER_NETWORK", "SA_RUNNER_SECRETS", "SA_RUNNER_PROOF", "SA_RUNNER_STEPS", "SA_RUNNER_PER_CLIENT_DAY", "SA_RUNNER_PER_DAY", "SA_RUNNER_WAIT_SECONDS"];
