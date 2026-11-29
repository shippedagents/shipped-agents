import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderCompose, type Release } from "../ops/release-compose.ts";
import { DEV_PRICES } from "../src/config.ts";

const root = join(import.meta.dirname, "..");
const template = readFileSync(join(root, "deploy", "docker-compose.template.yml"), "utf8");
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", "dstack", name), "utf8");
const recorded = JSON.parse(fixture("release.json")) as Release;
// The recorded release predates the required prices, so they are added here as a release file now names them.
const release: Release = { ...recorded, settings: { ...recorded.settings, ...DEV_PRICES } };

test("the release compose is the one the simulator measured, plus the encrypted settings added since", () => {
  const rendered = renderCompose(template, release);
  // The recorded attestation predates the blocked payees, the per-chain RPC endpoints and the required prices. The
  // first two arrive as encrypted variables and the prices are measured settings; the next simulator recording
  // measures all of them and nothing else changes.
  const added = /^ {6}(SA_BLOCKED_PAYEES|SA_RPC_URL_\d+): \$\{\1\}\n|^ {6}SA_PRICE_[A-Z_]+: "\d+"\n/gm;
  assert.match(rendered, /^ {6}SA_BLOCKED_PAYEES: \$\{SA_BLOCKED_PAYEES\}$/m);
  assert.match(rendered, /^ {6}SA_RPC_URL_8453: \$\{SA_RPC_URL_8453\}$/m, "Base, a chain agents pay on, gets its RPC endpoints encrypted too");
  assert.equal(rendered.replace(added, ""), (JSON.parse(fixture("app-compose.json")) as { docker_compose_file: string }).docker_compose_file);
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
  assert.throws(with_({ settings: { SA_TREASURY: "${SA_TREASURY}" } }), /dollar signs/);
  assert.throws(with_({ settings: { SA_REVENUE_WALLET: "0x1234" } }), /not an address/);
  assert.throws(with_({ settings: { SA_PUBLIC_URL: "http://desk.shippedagents.com" } }), /https/);
  assert.throws(with_({ settings: { SA_TREASURY: "" } }), /SA_TREASURY is required/);
  assert.throws(with_({ gatewayDomain: "gateway domain" }), /not a domain/);
  assert.doesNotMatch(renderCompose(template, { ...release, settings: { ...release.settings, SA_BUY_SELLER_URL: "" } }), /SA_BUY_SELLER_URL/, "an empty setting is left out");
});
