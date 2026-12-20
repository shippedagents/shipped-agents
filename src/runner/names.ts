/**
 * What a runner hire may name, and the limits on it: the hosts it reaches and the names of its test secrets. The
 * channel's own file (./wire.ts) exports all of this too; it lives here, with no Node-only import, so the web app and
 * the library check a hire the same way the desk does.
 */

/** Public code hosts every runner workroom with network may reach, whatever the hire names. */
export const CODE_HOSTS: readonly string[] = [
  "github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "raw.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "gitlab.com",
  "codeberg.org",
  "bitbucket.org",
  "registry.npmjs.org",
  "binaries.soliditylang.org",
];
export const SITES_MAX = 5;
export const HOSTS_MAX = 20;
export const SECRETS_MAX = 10;
export const SECRET_BYTES_MAX = 4096;
/** A secret's name, as the agent and the commands refer to it: an environment variable's name. */
export const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Names a secret may not take: the job's own environment, and the proxy's. */
export const RESERVED_NAMES: ReadonlySet<string> = new Set(["PATH", "HOME", "TMPDIR", "LANG", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY", "PYTHONSAFEPATH", "PYTHONNOUSERSITE"]);
/** Where a site says which wallets may have it tested: one wallet address per line. */
export const PROOF_PATH = "/.well-known/shipped-agents.txt";

const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const INTERNAL = /(^|\.)(localhost|local|internal|intranet|lan|home\.arpa|corp|test|example|invalid|onion)$/;

/** Why a name may not go on a hire's list, or null when it may: a public DNS name in lowercase, never an address. */
export function hostRefusal(name: string): string | null {
  if (!HOST.test(name)) return `${JSON.stringify(name.slice(0, 80))} is not a host name in lowercase, such as app.example.com.`;
  if (INTERNAL.test(name)) return `${name} is not a public internet host.`;
  return null;
}
