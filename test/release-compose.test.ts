import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DOCKER_SETTINGS, renderCompose, SETTINGS, type Release } from "../ops/release-compose.ts";
import { USDG } from "../src/chain.ts";
import { configWith, DEV_PRICES, loadConfig, sealedHash, SEALED_SETTINGS } from "../src/config.ts";
import { assertMeasured } from "../src/enclave.ts";
import { isSecretSetting, measuredEnvironment, SERVICE } from "../src/evidence.ts";
import { loadRunnerKeys, newRunnerKeys } from "../src/runner/wire.ts";
import { settingChecks, startRefusal } from "../src/server.ts";

const root = join(import.meta.dirname, "..");
const template = readFileSync(join(root, "deploy", "docker-compose.template.yml"), "utf8");
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", "dstack", name), "utf8");
const recorded = JSON.parse(fixture("release.json")) as Release;
// The recorded release predates the required prices, operators and invite setting, so they are added here as a release file now names them.
const release: Release = { ...recorded, settings: { ...recorded.settings, ...DEV_PRICES, SA_OPERATORS: "0x00000000000000000000000000000000000E1e04", SA_INVITE_ONLY: "1" } };
const edge = /^ {8}- subnet: (\S+)$/m.exec(template)![1]!;
const keys = newRunnerKeys();
const pinned = loadRunnerKeys(keys.signPem, keys.sealPem).pinned;
// The settings that turn the runner on, as a release names them.
const runner = { SA_SHELL: "1", SA_SHELL_LAUNCHER: "runner", SA_SHELL_DIR: "/files", SA_RUNNER_KEYS: pinned, SA_RUNNER_IMAGE: "ab".repeat(32) };

test("the release compose is the one the simulator measured, plus the encrypted settings added since", () => {
  const rendered = renderCompose(template, release);
  // The recorded attestation predates the blocked payees and wallets, the per-chain RPC endpoints, the alert webhook's
  // secret, the backup model key, the required prices, operators and invite setting, the ingress without tappd.sock, the PROXY protocol path that carries
  // each client's address to the desk and a /tmp large enough for a restore check. The first five arrive as encrypted variables and the rest is measured; comments
  // aside, the next simulator recording measures all of them and nothing else changes.
  const added =
    /^ {6}SA_BLOCKED_(?:PAYEES|WALLETS): \$\{SA_BLOCKED_(?:PAYEES|WALLETS)\?[^}]*\}\n|^ {6}SA_(?:ALERT_WEBHOOK_SECRET|ANTHROPIC_API_KEY_BACKUP): \$\{SA_(?:ALERT_WEBHOOK_SECRET|ANTHROPIC_API_KEY_BACKUP)\}\n|^ {6}(SA_RPC_URL_\d+): \$\{\1\}\n|^ {6}SA_PRICE_[A-Z_]+: "\d+"\n|^ {6}SA_OPERATORS: "0x[0-9a-fA-F]{40}"\n|^ {6}SA_INVITE_ONLY: "[01]"\n|^ {6}SA_(?:PROXY_PROTOCOL|TRUSTED_PROXIES): "[^"]*"\n|^ {6}(?:ACCEPT|SEND)_PROXY_PROTOCOL: "true"\n|^ {4}networks:\n {6}- edge\n|^networks:\n(?: .*\n)*/gm;
  const comments = /^ *#.*\n/gm;
  const recorded = (JSON.parse(fixture("app-compose.json")) as { docker_compose_file: string }).docker_compose_file;
  assert.match(rendered, /^ {6}SA_BLOCKED_PAYEES: \$\{SA_BLOCKED_PAYEES\?[^}]+\}$/m, "compose stops when the blocked payees are not set at all");
  assert.match(rendered, /^ {6}SA_BLOCKED_WALLETS: \$\{SA_BLOCKED_WALLETS\?[^}]+\}$/m, "and when the blocked wallets are not");
  assert.match(rendered, /^ {6}SA_RPC_URL_8453: \$\{SA_RPC_URL_8453\}$/m, "Base, a chain agents pay on, gets its RPC endpoints encrypted too");
  const tmp = (compose: string) => compose.replace("      - /tmp:size=64m,mode=1777\n", "      - /tmp:size=2048m,mode=1777\n");
  assert.equal(rendered.replace(added, "").replace(comments, ""), tmp(recorded.replace("      - /var/run/tappd.sock:/var/run/tappd.sock\n", "")).replace(comments, ""));
  assert.ok(!/\{\{/.test(rendered));
  assert.match(rendered, /SA_REVENUE_WALLET: "0x[0-9a-fA-F]{40}"/);
});

test("a release refuses tags, secrets, development mode and values the desk would reject", () => {
  const with_ = (change: Partial<Release> & { settings?: Record<string, string> }) => () => renderCompose(template, { ...release, ...change, settings: { ...release.settings, ...change.settings } });
  assert.throws(with_({ image: "shipped-agents.test/shipped-agents:latest" }), /pinned by digest/);
  assert.throws(with_({ settings: { SA_ANTHROPIC_API_KEY: "sk-live" } }), /is a secret/);
  assert.throws(with_({ settings: { SA_BLOCKED_PAYEES: "0x00000000000000000000000000000000000000ee" } }), /SA_BLOCKED_PAYEES is a secret/);
  assert.throws(with_({ settings: { SA_RPC_URL_8453: "https://base.example" } }), /SA_RPC_URL_8453 is a secret/);
  assert.throws(with_({ settings: { SA_DEV: "1" } }), /SA_DEV/);
  // Without the runner a release runs no workrooms, so it names none of the shell's settings, not even to turn it off.
  for (const [name, value] of [["SA_SHELL", "1"], ["SA_SHELL", "0"], ["SA_SHELL_COMMANDS", "50"], ["SA_SHELL_MAX_SECONDS", "600"], ["SA_SHELL_LAUNCHER", "docker"], ["SA_SHELL_IMAGE", `sha256:${"a".repeat(64)}`], ["SA_SHELL_SLOTS", "2"], ["SA_SHELL_UID_BASE", "20000"]] as const) {
    assert.throws(with_({ settings: { [name]: value } }), new RegExp(`^Error: ${name} has no place in a release without the runner: a release runs workrooms only on the runner, with SA_SHELL=1, SA_SHELL_LAUNCHER=runner and SA_RUNNER_KEYS\\.$`));
  }
  // Mainnet trading is never in a release file, set or unset; testnet trading may be.
  for (const value of ["1", "0"]) assert.throws(with_({ settings: { SA_TRADING_MAINNET: value } }), /^Error: SA_TRADING_MAINNET has no place in a release/);
  assert.throws(with_({ settings: { SA_TRADING: "1", SA_TRADING_NETWORK: "mainnet" } }), /Mainnet trading takes both settings/);
  assert.throws(with_({ settings: { SA_TREASURY: "${SA_TREASURY}" } }), /a dollar sign/);
  assert.throws(with_({ settings: { SA_REVENUE_WALLET: "0x1234" } }), /not an address/);
  assert.throws(with_({ settings: { SA_PUBLIC_URL: "http://desk.shippedagents.com" } }), /https/);
  assert.throws(with_({ settings: { SA_TREASURY: "" } }), /SA_TREASURY is required/);
  assert.throws(with_({ settings: { SA_OPERATORS: "" } }), /SA_OPERATORS is required/, "the desk would refuse to start without an operator");
  assert.throws(with_({ settings: { SA_INVITE_ONLY: "" } }), /SA_INVITE_ONLY is required/, "a release chooses invite only or open");
  assert.throws(with_({ settings: { SA_INVITE_ONLY: "true" } }), /SA_INVITE_ONLY is 1/);
  assert.throws(with_({ gatewayDomain: "gateway domain" }), /not a domain/);
  // The bare first nonce of the single-slot renewal is refused at build, as the desk refuses it at boot.
  for (const value of ["1398", "{}", '{"firstNonce":1656}']) assert.throws(with_({ settings: { SA_RELEASE_GAS: value } }), /SA_RELEASE_GAS is a JSON object/, value);
  const renewal = { firstNonce: 1656, wallet: "0x00000000000000000000000000000000000000d1", registry: "0x00000000000000000000000000000000000000e2",
    previous: [`0x${"1".repeat(64)}`], agents: 1100, wallets: 1102, capWei: "2529900000000000", txWei: "6000000000000" };
  assert.doesNotThrow(with_({ settings: { SA_RELEASE_GAS: JSON.stringify(renewal) } }));
  const board = { origin: "https://agents.board.example", site: "agents.board.example", title: "Board" };
  const auto = JSON.stringify({ ...board, agents: [{ agentId: 101, wallet: `0x${"11".repeat(20)}`, name: "Desk One" }] });
  assert.match(renderCompose(template, { ...release, settings: { ...release.settings, SA_BOARD_AUTO: auto } }), /SA_BOARD_AUTO/);
  const report = JSON.stringify({ ...board, mode: "identity", agentId: 7, wallet: `0x${"22".repeat(20)}`, name: "Desk Seven" });
  assert.throws(with_({ settings: { SA_BOARD_AUTO: auto, SA_REPORT_BOARD: report, SA_PAUSED: "1" } }), /SA_BOARD_AUTO or SA_REPORT_BOARD, not both/);
  assert.doesNotMatch(renderCompose(template, { ...release, settings: { ...release.settings, SA_CARD_SELLER: "" } }), /SA_CARD_SELLER/, "an empty setting is left out");
});

test("a release without the runner renders byte for byte the compose it rendered before the template knew the runner", () => {
  assert.equal(renderCompose(template, release), fixture("compose-without-runner.yml"));
});

test("a release with the runner mounts the hires' files at /files, measures the runner's settings and takes its secret encrypted", () => {
  const offered = { SA_RUNNER_BROWSER: "1", SA_RUNNER_NETWORK: "1", SA_RUNNER_SECRETS: "1", SA_RUNNER_STEPS: "300", SA_RUNNER_PER_CLIENT_DAY: "3", SA_RUNNER_PER_DAY: "20", SA_RUNNER_WAIT_SECONDS: "600" };
  const settings = { ...runner, ...offered };
  const rendered = renderCompose(template, { ...release, settings: { ...release.settings, ...settings } });
  assert.ok(rendered.includes("      - shipped-agents-data:/data\n      - shipped-agents-files:/files\n    networks:\n"), "the desk mounts the files volume beside its data");
  assert.match(rendered, /^volumes:\n {2}shipped-agents-data:\n {2}shipped-agents-files:\n/m);
  assert.match(rendered, /^ {6}SA_RUNNER_SECRET: \$\{SA_RUNNER_SECRET\?[^}]+\}$/m, "compose stops when the runner's secret is not set");
  assert.doesNotMatch(rendered, /^##/m, "the template's own notes stay out of the compose");
  const environment = measuredEnvironment(rendered, SERVICE)!;
  for (const [name, value] of Object.entries(settings)) assert.equal(environment.get(name), value, name);
  const added = [
    "      - shipped-agents-files:/files\n",
    "  shipped-agents-files:\n",
    /^ {6}SA_RUNNER_SECRET: .*\n/m,
    ...Object.keys(settings).map((name) => new RegExp(`^ {6}${name}: .*\\n`, "m")),
  ];
  assert.equal(added.reduce<string>((text, line) => text.replace(line, ""), rendered), fixture("compose-without-runner.yml"), "nothing else changes");

  const secrets = { SA_ANTHROPIC_API_KEY: "sk-test", SA_RPC_URL: "http://127.0.0.1:8545", SA_EMAIL_API_KEY: "", SA_EMAIL_WEBHOOK_SECRET: "", SA_BLOCKED_PAYEES: "", SA_BLOCKED_WALLETS: "", SA_RPC_URL_8453: "", SA_RUNNER_SECRET: "cd".repeat(32) };
  const env = { ...release.settings, ...settings, SA_PROXY_PROTOCOL: "1", SA_TRUSTED_PROXIES: edge, ...secrets };
  assert.doesNotThrow(() => assertMeasured(JSON.stringify({ docker_compose_file: rendered, allowed_envs: Object.keys(secrets) }), env), "the desk boots with exactly what the release wrote");
});

test("a release refuses the runner's settings without the runner, and the docker launcher's, a secret or a malformed value with it", () => {
  const with_ = (extra: Record<string, string>) => () => renderCompose(template, { ...release, settings: { ...release.settings, ...extra } });
  assert.doesNotThrow(with_(runner));
  assert.throws(with_({ SA_SHELL: "1", SA_SHELL_DIR: "/files", SA_RUNNER_KEYS: pinned }), /^Error: SA_RUNNER_KEYS has no place in a release without the runner/, "the keys without SA_SHELL_LAUNCHER=runner");
  assert.throws(with_({ ...runner, SA_SHELL_LAUNCHER: "docker" }), /^Error: SA_RUNNER_[A-Z_]+ has no place in a release without the runner/);
  assert.throws(with_({ ...runner, SA_SHELL: "0" }), /has no place in a release without the runner/, "the runner off");
  assert.throws(with_({ ...runner, SA_RUNNER_KEYS: "" }), /has no place in a release without the runner/, "the runner launcher without its keys");
  for (const dir of ["", "/data/files", "/files/", "/srv/files"]) assert.throws(with_({ ...runner, SA_SHELL_DIR: dir }), /^Error: SA_SHELL_DIR must be \/files with the runner on/, dir);
  for (const name of DOCKER_SETTINGS) assert.throws(with_({ ...runner, [name]: name === "SA_SHELL_IMAGE" ? `sha256:${"a".repeat(64)}` : "2" }), new RegExp(`^Error: ${name} belongs to the docker launcher, which no release runs`));
  for (const extra of [runner, {}]) assert.throws(with_({ ...extra, SA_RUNNER_SECRET: "cd".repeat(32) }), /^Error: SA_RUNNER_SECRET is a secret/);
  for (const image of ["", `sha256:${"ab".repeat(32)}`, "AB".repeat(32), "ab".repeat(31)]) assert.throws(with_({ ...runner, SA_RUNNER_IMAGE: image }), /SA_SHELL_LAUNCHER=runner needs SA_RUNNER_IMAGE/, image);
  assert.throws(with_({ ...runner, SA_RUNNER_KEYS: pinned.split(".")[0]! }), /SA_RUNNER_KEYS: The pinned runners are <ed25519 public hex>\.<x25519 public hex> entries/);
  assert.throws(with_({ ...runner, SA_RUNNER_BROWSER: "yes" }), /SA_RUNNER_BROWSER is 1 or 0/);
  // Each site's proof file is always read: no release can turn that off.
  assert.throws(with_({ ...runner, SA_RUNNER_PROOF: "0" }), /^Error: SA_RUNNER_PROOF is not a setting the desk reads\.$/);
  assert.throws(with_({ ...runner, SA_DEADLINE_MARGIN_SECONDS: "600" }), /SA_DEADLINE_MARGIN_SECONDS is 600; with workrooms it must be above/, "the desk's own refusal of a workroom it could not finish in time");
});

test("a release made from the example takes a sealed backup every day", () => {
  const example = JSON.parse(readFileSync(join(root, "deploy", "release.example.json"), "utf8")) as Release;
  const settings = Object.fromEntries(Object.entries(example.settings).map(([name, value]) => [name, value.includes("<") ? release.settings[name]! : value]));
  const rendered = renderCompose(template, { ...release, settings });
  assert.match(rendered, /^ {6}SA_BACKUP_EVERY: "86400"$/m);
});

test("a release sets JSON settings, and the desk boots with exactly the values it wrote", () => {
  const settings = {
    SA_CAPS: JSON.stringify([{ chainId: 4663, asset: USDG, symbol: "USDG", decimals: 6, perPayment: "1000000", perJob: "2000000", perDay: "3000000" }]),
    SA_CAPS_TOTAL: '{"perPayment": "1", "perJob": "2", "perDay": "3"}',
    SA_LIMITS: '{"quoteIp": {"burst": 5, "perMinute": 0.5}, "openQuotes": 3}',
    SA_CHAINS: '[{"id": 8453, "name": "Base"}]',
    SA_MODEL: "claude opus",
  };
  const rendered = renderCompose(template, { ...release, settings: { ...release.settings, ...settings } });
  assert.match(rendered, /^ {6}SA_CAPS: '\[\{"chainId":4663,/m, "a value with double quotes is single-quoted");
  assert.match(rendered, /^ {6}SA_MODEL: "claude opus"$/m);
  const environment = measuredEnvironment(rendered, SERVICE)!;
  for (const [name, value] of Object.entries(settings)) assert.equal(environment.get(name), value, name);
  const secrets = { SA_ANTHROPIC_API_KEY: "sk-test", SA_RPC_URL: "http://127.0.0.1:8545", SA_EMAIL_API_KEY: "", SA_EMAIL_WEBHOOK_SECRET: "", SA_BLOCKED_PAYEES: "", SA_BLOCKED_WALLETS: "", SA_RPC_URL_8453: "" };
  const env = { ...release.settings, ...settings, SA_PROXY_PROTOCOL: "1", SA_TRUSTED_PROXIES: edge, ...secrets };
  assert.doesNotThrow(() => assertMeasured(JSON.stringify({ docker_compose_file: rendered, allowed_envs: Object.keys(secrets) }), env));

  const with_ = (extra: Record<string, string>) => () => renderCompose(template, { ...release, settings: { ...release.settings, ...extra } });
  assert.throws(with_({ SA_CAPS: JSON.stringify([{ chainId: 4663, asset: USDG, symbol: "USDG", decimals: 6, perPayment: "3", perJob: "2", perDay: "1" }]) }), /grow from a payment to a job to a day/, "caps the desk's policy refuses");
  for (const value of ["it's", "a\\b", "line\nbreak", "tab\there", "caf\u00e9"]) assert.throws(with_({ SA_MODEL: value }), /single quote, a dollar sign, a backslash or a character outside printable ASCII/, value);
});

test("a release turns on report-ready emails with mail's provider and domain, whose key and webhook secret arrive encrypted", () => {
  const notices = { SA_CLIENT_NOTICES: "1" };
  const mail = { SA_EMAIL_PROVIDER: "resend", SA_EMAIL_DOMAIN: "mail.example.com" };
  const rendered = renderCompose(template, { ...release, settings: { ...release.settings, ...mail, ...notices } });
  assert.equal(measuredEnvironment(rendered, SERVICE)!.get("SA_CLIENT_NOTICES"), "1");
  assert.match(rendered, /^ {6}SA_EMAIL_API_KEY: \$\{SA_EMAIL_API_KEY\}$/m);
  assert.throws(() => renderCompose(template, { ...release, settings: { ...release.settings, ...notices } }), /SA_CLIENT_NOTICES needs mail set up/);
  assert.throws(() => renderCompose(template, { ...release, settings: { ...release.settings, SA_EMAIL_PROVIDER: "resend", ...notices } }), /SA_CLIENT_NOTICES needs mail set up/);
});

test("a release refuses names the desk does not read, a data directory off the volume and a port the template does not route to", () => {
  const with_ = (extra: Record<string, string>) => () => renderCompose(template, { ...release, settings: { ...release.settings, ...extra } });
  for (const name of ["SA_CAP", "SA_EFORT", "SA_NOT_A_SETTING", "SA_OPERATOR_KEY", "NODE_OPTIONS"]) assert.throws(with_({ [name]: "x" }), new RegExp(`${name} is not a setting the desk reads`));
  assert.throws(with_({ BLOCKED_PAYEES: "0x00000000000000000000000000000000000000ee" }), /BLOCKED_PAYEES is a secret/);
  assert.throws(with_({ SA_BLOCKED_WALLETS: "0x00000000000000000000000000000000000000ee" }), /SA_BLOCKED_WALLETS is a secret/);
  for (const dir of ["/tmp/data", "./data", "/data/../tmp", "/database"]) assert.throws(with_({ SA_DATA_DIR: dir }), /SA_DATA_DIR must be on the volume mounted at \/data/, dir);
  assert.doesNotThrow(with_({ SA_DATA_DIR: "/data/desk" }));
  assert.throws(with_({ SA_BACKUP_EVERY: "86400", SA_BACKUP_DIR: "/tmp/backups" }), /SA_BACKUP_DIR must be on the volume mounted at \/data/, "scheduled backups off the volume would be gone after a restart");
  assert.doesNotThrow(with_({ SA_BACKUP_EVERY: "86400", SA_BACKUP_DIR: "/data/backups" }));
  assert.throws(with_({ SA_PORT: "9090" }), /SA_PORT must be 8080/);
  assert.doesNotThrow(with_({ SA_PORT: "" }), "an empty setting is left out and the desk listens on 8080");
  assert.throws(with_({ SA_HOST: "127.0.0.1" }), /SA_HOST is left out of a release/);
  assert.match(template, /^ {6}- shipped-agents-data:\/data$/m, "the volume the data directory has to be on");
  assert.match(template, /TARGET_ENDPOINT: "shipped-agents:8080"/);
  assert.match(template, /http:\/\/127\.0\.0\.1:8080\/health/);
});

test("the desk takes each client's address from the PROXY protocol header of the ingress in front of it, and a release cannot change whom it trusts", () => {
  const rendered = renderCompose(template, release);
  const environment = measuredEnvironment(rendered, SERVICE)!;
  assert.equal(environment.get("SA_PROXY_PROTOCOL"), "1");
  assert.equal(environment.get("SA_TRUSTED_PROXIES"), edge, "the network the template puts the ingress and the desk on");
  assert.equal((rendered.match(/^ {4}networks:\n {6}- edge$/gm) ?? []).length, 2, "the desk and the ingress, and nothing else");
  assert.match(rendered, /^ {6}ACCEPT_PROXY_PROTOCOL: "true"$/m, "the ingress reads the client's address from the gateway");
  assert.match(rendered, /^ {6}SEND_PROXY_PROTOCOL: "true"$/m, "and passes it on to the desk");
  const config = loadConfig(Object.fromEntries([...environment].filter(([name]) => !isSecretSetting(name))));
  assert.equal(config.proxyProtocol, true);
  assert.deepEqual(config.trustedProxies, [edge]);
  assert.equal(settingChecks(configWith(config, { blocked: [] })).proxies!.ok, true);
  for (const [name, value] of [["SA_TRUSTED_PROXIES", "0.0.0.0/0"], ["SA_PROXY_PROTOCOL", "0"]] as const) {
    assert.throws(() => renderCompose(template, { ...release, settings: { ...release.settings, [name]: value } }), new RegExp(`${name} is set by the template`));
  }
});

test("the release settings are every name the desk reads but SA_DEV, the docker launcher's and the secrets", () => {
  const read = new Set<string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".ts")) for (const [name] of readFileSync(path, "utf8").matchAll(/\bSA_[A-Z0-9_]*[A-Z0-9]\b/g)) read.add(name);
    }
  };
  walk(join(root, "src"));
  // The operator CLI signs with SA_OPERATOR_KEY; the desk never reads it.
  // The docker launcher runs workrooms beside the desk, on development desks alone, and a release refuses its settings.
  // Mainnet trading is refused in a release, like the docker launcher's settings.
  // The pinned settings travel sealed in SA_PINNED, whose hash the release names.
  const desk = [...read].filter((name) => name !== "SA_DEV" && name !== "SA_OPERATOR_KEY" && !DOCKER_SETTINGS.includes(name) && name !== "SA_TRADING_MAINNET" && !isSecretSetting(name) && !(SEALED_SETTINGS as readonly string[]).includes(name)).sort();
  assert.deepEqual(desk, [...SETTINGS].sort());
});

test("every setting the desk does not start without is passed by the documented deploys or named in the release file", () => {
  const composeFile = renderCompose(template, release);
  const environment = measuredEnvironment(composeFile, SERVICE)!;
  const secrets = [...composeFile.matchAll(/\$\{([A-Z0-9_]+)/g)].map((m) => m[1]!).sort();
  const filled: Record<string, string> = { SA_ANTHROPIC_API_KEY: "sk-test", SA_RPC_URL: "https://rpc.example", SA_RPC_URL_8453: "https://base.example" };
  const env: Record<string, string> = Object.fromEntries([...environment].map(([name, value]) => [name, value.startsWith("${") ? (filled[name] ?? "") : value]));
  const starts = (e: Record<string, string>) => {
    try {
      return startRefusal(loadConfig(e)) === null;
    } catch {
      return false;
    }
  };
  assert.ok(starts(env), "the desk starts on a release made as the page says");
  const required = Object.keys(env).filter((name) => {
    const without = { ...env };
    delete without[name];
    return !starts(without);
  });
  assert.ok(["SA_BLOCKED_PAYEES", "SA_BLOCKED_WALLETS", "SA_OPERATORS", "SA_PUBLIC_URL", "SA_PRICE_RUN", "SA_INVITE_ONLY"].every((name) => required.includes(name)), `the desk's own refusals are found: ${required.join(", ")}`);
  const page = readFileSync(join(root, "docs", "release.md"), "utf8");
  // Initial creation lists the allowed names in an API request. Only an upgrade uses the CLI's prepare flag.
  const first = page.slice(page.indexOf("2. **First CVM"), page.indexOf("3. **DNS for"));
  assert.match(first, /POST \/cvms` without a commit token/);
  const names = /compose_file\.allowed_envs`[^\n]*\n\s*```json\n([\s\S]*?)```/.exec(first);
  assert.ok(names, "the first deploy needs an explicit allow-list");
  assert.deepEqual(JSON.parse(names[1]!).sort(), secrets);
  assert.match(first, /SA_BLOCKED_WALLETS="\$\{blocked:\?\}"/);
  assert.match(first, /commit once with `POST \/cvms`/);

  const upgrade = /```sh\n(phala deploy --cvm-id <id> -c deploy\/releases\/<release>\/docker-compose\.yml[\s\S]*?)```/.exec(page);
  assert.ok(upgrade, "expected a prepare command for an existing CVM");
  const command = upgrade[1]!;
  assert.deepEqual([...command.matchAll(/-e ([A-Z0-9_]+)=/g)].map((m) => m[1]!).sort(), secrets);
  assert.match(command, /-e SA_BLOCKED_WALLETS="\$\{blocked:\?\}"/);
  assert.match(command, /--prepare-only\s*$/);
  const example = JSON.parse(readFileSync(join(root, "deploy", "release.example.json"), "utf8")) as Release;
  const compose = page.slice(page.indexOf("### Write the release compose"));
  // The template writes some settings itself, such as the proxies the desk trusts: no release file names those.
  const written = new Set([...template.matchAll(/^ {6}(SA_[A-Z0-9_]+): "[^"]*"$/gm)].map((m) => m[1]!));
  for (const name of required.filter((n) => !secrets.includes(n) && !written.has(n))) {
    assert.ok(name in example.settings, `the desk does not start without ${name}, and deploy/release.example.json leaves it out`);
    assert.ok(compose.includes(`\`${name}\``), `the desk does not start without ${name}, and the page does not name it where the release file is written`);
  }
});

test("a release measures the pinned settings' hash alone, refuses them in the open, and passes SA_PINNED as a secret", () => {
  assert.ok(SETTINGS.has("SA_PINNED_SHA256"));
  for (const name of ["SA_PINNED_HOLDINGS", "SA_PINNED_HOLDINGS_CAP", "SA_PINNED_SIGNING", "SA_INVITED_SINGLE_JOBS", "SA_OTC_URL", "SA_PINNED"]) assert.equal(SETTINGS.has(name), false, name);
  assert.equal(isSecretSetting("SA_PINNED"), true);
  const hash = sealedHash("{}");
  const environment = measuredEnvironment(renderCompose(template, { ...release, settings: { ...release.settings, SA_PINNED_SHA256: hash } }), SERVICE)!;
  assert.equal(environment.get("SA_PINNED"), "${SA_PINNED}");
  assert.equal(environment.get("SA_PINNED_SHA256"), hash);
  assert.equal(measuredEnvironment(renderCompose(template, release), SERVICE)!.has("SA_PINNED"), false, "a release that pins nothing admits no sealed settings");
  for (const name of ["SA_PINNED_HOLDINGS", "SA_PINNED_SIGNING"]) assert.throws(() => renderCompose(template, { ...release, settings: { ...release.settings, [name]: "[]" } }), new RegExp(`${name} travels sealed in SA_PINNED`));
  assert.throws(() => renderCompose(template, { ...release, settings: { ...release.settings, SA_PINNED: "{}" } }), /is a secret/);
});
