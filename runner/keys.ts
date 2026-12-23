import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadRunnerKeys, newRunnerKeys, parseRunnerSecret } from "../src/runner/wire.ts";

/**
 * The runner's keys, in keys/ (0700), each file 0600: its Ed25519 signing key and X25519 sealing key (PKCS #8 PEM),
 * whose public halves the desk pins as `SA_RUNNER_KEYS`, and the secret it shares with the desk (`SA_RUNNER_SECRET`,
 * 32 bytes in hex), which keys the desk's MAC on every answer. The runner refuses to start with either looser.
 *
 * A Keychain would be no better here: a LaunchDaemon's user never logs in, so its login keychain stays locked, and a
 * keychain unlocked by a stored password protects nothing the file mode does not.
 */
export const KEY_FILES = { sign: "sign.pem", seal: "seal.pem", secret: "desk.secret" } as const;

export type RunnerKeys = ReturnType<typeof loadRunnerKeys> & { secret: Buffer };

/** Makes whichever keys are missing; never replaces one. Answers which files it wrote. */
export function makeKeys(dir: string): string[] {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const has = (name: string) => existsSync(join(dir, name));
  if (has(KEY_FILES.sign) !== has(KEY_FILES.seal)) throw new Error(`${dir} holds one of ${KEY_FILES.sign} and ${KEY_FILES.seal} without the other. Restore the missing one, or move ${dir} aside and make new keys (the desk then needs the new SA_RUNNER_KEYS).`);
  const written: string[] = [];
  const write = (name: string, text: string) => {
    writeFileSync(join(dir, name), text, { mode: 0o600, flag: "wx" });
    written.push(name);
  };
  if (!has(KEY_FILES.sign)) {
    const { signPem, sealPem } = newRunnerKeys();
    write(KEY_FILES.sign, signPem);
    write(KEY_FILES.seal, sealPem);
  }
  if (!has(KEY_FILES.secret)) write(KEY_FILES.secret, `${randomBytes(32).toString("hex")}\n`);
  return written;
}

/** Key files whose mode lets anyone but this user read them, by name. */
export function looseKeys(dir: string): string[] {
  return Object.values(KEY_FILES).filter((name) => (statSync(join(dir, name), { throwIfNoEntry: false })?.mode ?? 0) & 0o077);
}

export function loadKeys(dir: string): RunnerKeys {
  for (const name of Object.values(KEY_FILES)) if (!existsSync(join(dir, name))) throw new Error(`${join(dir, name)} is missing. Make the runner's keys with: shipped-runner keys`);
  if (statSync(dir).mode & 0o077) throw new Error(`${dir} can be opened by other users. Run chmod 700 on it.`);
  const loose = looseKeys(dir);
  if (loose.length) throw new Error(`${loose.map((name) => join(dir, name)).join(" and ")} can be read by other users. Run chmod 600 on ${loose.length === 1 ? "it" : "them"}.`);
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  return { ...loadRunnerKeys(read(KEY_FILES.sign), read(KEY_FILES.seal)), secret: parseRunnerSecret(read(KEY_FILES.secret).trim()) };
}
