// Writes the compose file for one release from deploy/docker-compose.template.yml and a release file:
//
//   node ops/release-compose.ts deploy/releases/<release>/release.json
//
// The output, deploy/releases/<release>/docker-compose.yml, is the file `phala deploy -c` takes. Everything in it but
// the secrets is literal, so the compose hash dstack measures fixes the image and every setting. The script refuses an
// image that is not pinned by digest, a setting that is a secret or not one the desk reads, and values the desk's own
// config loader rejects. It prints the file's sha256; the compose hash itself is the one `phala deploy --prepare-only`
// prints for this file, recorded next to it as compose-hash.txt.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chainRegistry } from "../src/chains.ts";
import { loadConfig } from "../src/config.ts";
import { composeImages, isSecretSetting, measuredEnvironment, SERVICE } from "../src/evidence.ts";

const IMAGE = /^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?(?:\/[a-z0-9][a-z0-9._-]*)+(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?@sha256:[0-9a-f]{64}$/;
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const VALUE = /^[^\s"'$\\]*$/;

export interface Release {
  release: string;
  image: string;
  domain: string;
  gatewayDomain: string;
  settings: Record<string, string>;
}

export function renderCompose(template: string, release: Release): string {
  if (!/^[a-z0-9][a-z0-9.-]{0,63}$/.test(release.release)) throw new Error("release is a short lowercase name, such as a date.");
  if (!IMAGE.test(release.image)) throw new Error(`image must be pinned by digest (name@sha256:<64 hex>), not ${JSON.stringify(release.image)}.`);
  for (const [key, value] of [["domain", release.domain], ["gatewayDomain", release.gatewayDomain]] as const) {
    if (!DOMAIN.test(value)) throw new Error(`${key} ${JSON.stringify(value)} is not a domain name.`);
  }
  const settings = Object.entries(release.settings).filter(([, value]) => value !== "").sort(([a], [b]) => a.localeCompare(b));
  for (const [name, value] of settings) {
    if (!/^SA_[A-Z0-9_]+$/.test(name)) throw new Error(`${name} is not a desk setting.`);
    if (isSecretSetting(name)) throw new Error(`${name} is a secret: pass it as an encrypted variable, never in the release file.`);
    if (name === "SA_DEV") throw new Error("SA_DEV has no place in a release.");
    if (!VALUE.test(value)) throw new Error(`${name} has a value with spaces, quotes, dollar signs or backslashes.`);
  }
  const values = Object.fromEntries(settings);
  const config = loadConfig(values);
  if (config.dev) throw new Error("A release cannot run in development mode.");
  if (!config.publicUrl.startsWith("https://")) throw new Error("SA_PUBLIC_URL must be https.");
  for (const required of ["SA_PUBLIC_URL", "SA_CHAIN_ID", "SA_ENGAGEMENT_REGISTRY", "SA_REGISTRY_FROM_BLOCK", "SA_REVENUE_WALLET", "SA_TREASURY", "SA_DATA_DIR"]) {
    if (!values[required]) throw new Error(`${required} is required.`);
  }

  const block = settings.map(([name, value]) => `      ${name}: "${value}"`).join("\n");
  // Every chain agents pay on besides the home chain may have its own RPC endpoints, which are secrets like the home one.
  const rpcs = [...chainRegistry(values).chains.keys()].filter((id) => id !== config.chainId).sort((a, b) => a - b).map((id) => `      SA_RPC_URL_${id}: \${SA_RPC_URL_${id}}\n`).join("");
  const out = template
    .replace("{{IMAGE}}", release.image)
    .replace("{{SETTINGS}}", block)
    .replace("{{CHAIN_RPCS}}\n", rpcs)
    .replace("{{DOMAIN}}", release.domain)
    .replace("{{GATEWAY_DOMAIN}}", release.gatewayDomain);
  if (/\{\{[A-Z_]+\}\}/.test(out)) throw new Error("The template has a placeholder this script does not fill.");

  const environment = measuredEnvironment(out, SERVICE);
  if (!environment) throw new Error(`The rendered compose has no environment for ${SERVICE}.`);
  for (const [name, value] of environment) {
    if (name.startsWith("SA_") && !isSecretSetting(name) && value.includes("$")) throw new Error(`${name} would be read from the environment.`);
  }
  const loose = composeImages(out).filter((image) => !image.includes("@sha256:"));
  if (loose.length) throw new Error(`Images not pinned by digest: ${loose.join(", ")}.`);
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const file = process.argv[2];
  if (!file) {
    console.error("Usage: node ops/release-compose.ts deploy/releases/<release>/release.json");
    process.exit(2);
  }
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const release = JSON.parse(readFileSync(file, "utf8")) as Release;
  const compose = renderCompose(readFileSync(join(root, "deploy", "docker-compose.template.yml"), "utf8"), release);
  const target = join(dirname(file), "docker-compose.yml");
  writeFileSync(target, compose);
  console.log(`${target}\nsha256 ${createHash("sha256").update(compose).digest("hex")}`);
}
