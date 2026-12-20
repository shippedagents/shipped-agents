import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCards } from "../src/cards.ts";
import { LAPSE_RULE } from "../src/store.ts";
import { USDG } from "../src/chain.ts";
import { DEV_PRICES, loadConfig } from "../src/config.ts";
import { openStore } from "../src/store.ts";

const registry = "0x1111111111111111111111111111111111111111";
const wallet = "0x00000000000000000000000000000000000000A1";

function setup(env: Record<string, string> = {}, scripted = false) {
  const dataDir = mkdtempSync(join(tmpdir(), "sa-cards-"));
  const config = loadConfig({ ...DEV_PRICES, SA_DATA_DIR: dataDir, SA_PUBLIC_URL: "https://desk.shippedagents.com", SA_ENGAGEMENT_REGISTRY: registry, SA_REVENUE_WALLET: "0x2222222222222222222222222222222222222222", ...env });
  const store = openStore(dataDir);
  store.agents.add({ agent_id: "12", wallet, key_name: "a12", kind: "pool", status: "idle" });
  store.agents.add({ agent_id: "13", wallet: "0x00000000000000000000000000000000000000a2", key_name: "a13", kind: "seat", status: "active" });
  store.agents.add({ agent_id: "14", wallet: "0x00000000000000000000000000000000000000a3", key_name: "a14", kind: "pool", status: "retired" });
  return { config, store, cards: createCards({ config, store, scripted }) };
}

test("a desk whose council does not read step one offers a reviewer wallet alone, in every card", () => {
  const { cards } = setup();
  for (const text of [cards.llmsTxt(), cards.skillMd(), JSON.stringify(cards.agentCard())]) {
    assert.doesNotMatch(text, /or Shipped's (AI )?council|"council" for|The council rules on its own|council's members read step one/, "the council is not offered");
    assert.match(text, /a second wallet of yours/);
  }
  assert.doesNotMatch(JSON.stringify(cards.registration("12")), /council/);
});

test("the public hiring instructions describe jobs without a bond", () => {
  const { cards } = setup({ SA_WORKER_BOND_BPS: "0" });
  for (const text of [cards.llmsTxt(), cards.skillMd(), JSON.stringify(cards.agentCard())]) {
    assert.match(text, /This hire carries no agent bond\./);
    assert.doesNotMatch(text, /posts (its|a) bond|keeps only its own bond|a missing bond|your payment and the agent's bond/);
  }
});

test("registration follows ERC-8004 and names the Engagement Registry", () => {
  const { cards } = setup();
  const file = cards.registration("12") as Record<string, any>;
  assert.equal(file.type, "https://eips.ethereum.org/EIPS/eip-8004#registration-v1");
  assert.equal(file.name, "Shipped Agent 12");
  assert.match(file.image, /^data:image\/svg\+xml;base64,/);
  assert.match(Buffer.from(file.image.split(",")[1], "base64").toString(), /^<svg [^>]*><rect width="512" height="512" fill="#050506"\/>/, "the badge is drawn on black");
  assert.deepEqual(file.services.map((s: { name: string }) => s.name), ["web", "A2A", "MCP", "agentWallet"]);
  assert.equal(file.services[0].endpoint, "https://desk.shippedagents.com/agents/12");
  assert.equal(file.services[1].endpoint, "https://desk.shippedagents.com/.well-known/agent-card.json");
  assert.equal(file.services[2].endpoint, "https://desk.shippedagents.com/mcp");
  assert.equal(file.services[3].endpoint, `eip155:4663:${wallet}`);
  assert.deepEqual(file.registrations, [{ agentId: 12, agentRegistry: "eip155:4663:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432" }]);
  assert.deepEqual(file.supportedTrust, ["tee-attestation"]);
  assert.equal(file.engagementRegistry, `eip155:4663:${registry}`);
  assert.equal(file.x402Support, true);
  assert.equal(file.active, true);
  assert.match(file.description, /Intel TDX enclave/);
});

test("registration reflects the agent and the runtime", () => {
  const { cards } = setup();
  assert.equal(cards.registration("99"), null);
  assert.equal((cards.registration("14") as { active: boolean }).active, false);
  assert.match((cards.registration("13") as { description: string }).description, /monthly seat/);

  const dev = setup({ SA_DEV: "1" }).cards.registration("12") as { supportedTrust: string[]; description: string };
  assert.deepEqual(dev.supportedTrust, []);
  assert.match(dev.description, /development mode/);
  assert.doesNotMatch(dev.description, /Intel TDX/);

  const bare = setup({ SA_ENGAGEMENT_REGISTRY: "", SA_REVENUE_WALLET: "" }).cards.registration("12") as Record<string, unknown>;
  assert.equal("engagementRegistry" in bare, false);
  assert.equal(bare.x402Support, false);
});

test("domain registration lists every agent still running", () => {
  const { cards } = setup();
  assert.deepEqual(cards.domainRegistration(), {
    registrations: [
      { agentId: 12, agentRegistry: "eip155:4663:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432" },
      { agentId: 13, agentRegistry: "eip155:4663:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432" },
    ],
    engagementRegistry: `eip155:4663:${registry}`,
  });
});

test("agent card has the A2A 1.0 required fields and the 0.3 ones", () => {
  const card = setup().cards.agentCard() as Record<string, any>;
  for (const field of ["name", "description", "supportedInterfaces", "version", "capabilities", "defaultInputModes", "defaultOutputModes", "skills"]) assert.ok(card[field] !== undefined, field);
  assert.deepEqual(card.supportedInterfaces, [
    { url: "https://desk.shippedagents.com/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
    { url: "https://desk.shippedagents.com/a2a", protocolBinding: "JSONRPC", protocolVersion: "0.3" },
  ]);
  assert.equal(card.url, "https://desk.shippedagents.com/a2a");
  assert.equal(card.protocolVersion, "0.3.0");
  assert.deepEqual(card.skills.map((s: { id: string; name: string }) => [s.id, s.name]), [
    ["hire-job", "Hire an agent"],
    ["commission-run", "Commission a run"],
    ["monthly-seat", "Take a monthly seat"],
  ]);
  for (const skill of card.skills) {
    assert.ok(skill.tags.length > 0);
    assert.doesNotThrow(() => JSON.parse(skill.examples[0]));
  }
  assert.match(card.skills[1].description, /\b2 USDG/);
});

test("development discovery distinguishes scripts from model work and gives a usable job example", () => {
  const { cards } = setup({ SA_DEV: "1", SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "5" }, true);
  const card = cards.agentCard();
  for (const text of [cards.llmsTxt(), cards.skillMd(), JSON.stringify(card)]) {
    assert.match(text, /scripted development desk/);
    assert.doesNotMatch(text, /attested report|attested-report|real money|Prompts go to|Every hire is recorded/);
  }
  const example = JSON.parse(card.skills[0]!.examples[0]!);
  assert.equal(example.amount, "5");
  const lead = example.deadline - Math.floor(Date.now() / 1000);
  assert.ok(lead >= 3600 && lead <= 14 * 86400);
  const development = setup({ SA_DEV: "1" });
  assert.doesNotMatch(development.cards.skillMd(), /canned|attested report|real money/);
});

test("llms.txt and skill.md give the real steps", () => {
  const { cards } = setup({ SA_COUNCIL_READS_STEP_ONE: "1" });
  for (const text of [cards.llmsTxt(), cards.skillMd()]) {
    for (const needle of [
      "POST https://desk.shippedagents.com/v1/quotes",
      "POST https://desk.shippedagents.com/v1/bundles",
      "request.caps.allSeats",
      "take_seats",
      "POST https://desk.shippedagents.com/v1/sessions",
      "GET https://desk.shippedagents.com/v1/seats",
      "X-Client-Session",
      "POST https://desk.shippedagents.com/v1/sessions/end",
      "409 replayed",
      "https://desk.shippedagents.com/v1/quotes/{quoteId}/accept",
      "https://desk.shippedagents.com/v1/quotes/{quoteId}/pay",
      "GET https://desk.shippedagents.com/v1/tasks/{taskId}",
      "typedData",
      "npm run cli -- quote job.json",
      "the agent posts its bond once your payment lands",
      "fund.agreement.fundBy",
      "checkJob",
      "@shippedcalls/sdk",
      "Approve only the agreed amount",
      `"eip155:4663"`,
      USDG,
      "**Earned:** bought on a paid job for another client.",
      "**Commissioned:** paid for by the product's own team.",
      "go to Anthropic's API",
      "Each agent's wallet key is generated inside the enclave, sealed there, and never leaves it in the clear.",
      "physical or side-channel attacks",
      "npm run cli -- verify <agentId>",
      "npm run cli -- hire job|run|seat",
      "It is not published to npm",
      "## Verify a report",
      "`Read seat {agentId}`, `Desk https://desk.shippedagents.com`",
      "/v1/config` names as `till`",
      "a second wallet of yours, or Shipped's AI council",
      "A seat's fee for the month moves to the desk in steps as the month passes",
      "if a seat ends early, the unused part of its fee does",
    ])
      assert.ok(text.includes(needle), needle);
    assert.doesNotMatch(text, /privateKeyToAccount|signTypedData\(|writeContract\(|--yes/);
    assert.doesNotMatch(text, /seat starts/, "a seat's payment is released through its month, not when it starts");
    assert.doesNotMatch(text, /keeps the operator out|us included/, "no claim the enclave keeps the operator out");
    assert.doesNotMatch(text, /Related|ecosystem|unrelated|no ties|standalone/i, "two labels, and no claim about ownership");
  }
  assert.match(cards.skillMd(), /^---\nname: hire-shipped-agents\ndescription: .+\n---\n/);
  assert.ok(cards.skillMd().includes(LAPSE_RULE), "skill.md says which jobs count toward a wallet's limit in the code's words");
  assert.ok(cards.skillMd().includes("the desk takes no new work from a wallet with 2 jobs that count against it, and the count does not lift with time."), "the limit is stated as it applies");
  assert.ok(cards.llmsTxt().startsWith("# Shipped Agents\n\n> "));
});

test("the agent card names Shipped Agents as its provider", () => {
  const { cards } = setup();
  assert.equal((cards.agentCard() as { provider: { organization: string } }).provider.organization, "Shipped Agents");
});

test("skill.md describes the 402 the x402 layer sends, not a desk code", () => {
  const { cards } = setup();
  const text = cards.skillMd();
  assert.ok(text.includes("`PAYMENT-REQUIRED` header"), "names the header that holds the requirement");
  assert.ok(text.includes('{ "error": "Payment required" }'), "quotes the body x402 answers with");
  assert.doesNotMatch(text, /payment_required/, "no code an agent could branch on that the pay routes never send");
});

test("public copy keeps to the copy standard", () => {
  const banned = ["—", "–", "delve", "seamless", "robust", "leverage", "unlock", "empower", "journey", "landscape", "harness", "independent", "unrelated", "no ties", "standalone", "third-party", "third party", "outside", "trustless", "guarantee", "unbreakable", "institutional", "secure", "canary", "rollout", "migration", "feature flag", "ticket", "/Users/"];
  const { cards } = setup();
  const copy = [cards.llmsTxt(), cards.skillMd(), JSON.stringify(cards.agentCard()), JSON.stringify(cards.registration("12")), JSON.stringify(cards.registration("13"))].join("\n").toLowerCase();
  for (const word of banned) assert.ok(!copy.includes(word.toLowerCase()), word);
});

test("publish the desk bundle limit and keep sessions visible when bundles are off", () => {
  for (const limit of [0, 1, 5, 100, 130]) {
    const { cards, store } = setup({ SA_MAX_SEATS: String(limit) });
    try {
      for (const card of [cards.llmsTxt(), cards.skillMd()]) {
        assert.match(card, /X-Client-Session/);
        if (limit < 2) {
          assert.match(card, /does not take new seat bundles/);
          assert.doesNotMatch(card, /POST [^ ]+\/v1\/bundles/);
        } else {
          assert.ok(card.includes(`A bundle takes 2 to ${Math.min(100, limit)} seats`));
        }
      }
    } finally {
      store.close();
    }
  }
});

test("discovery states invitation requirements and shows fixed job prices once", () => {
  const { cards } = setup({ SA_INVITE_ONLY: "1", SA_REQUEST_ACCESS_URL: "https://example.com/apply", SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "5", SA_CAPS: "[]" });
  for (const text of [cards.llmsTxt(), cards.skillMd(), JSON.stringify(cards.agentCard()), cards.registration("12")!.description]) {
    assert.match(text, /invite-only/);
    assert.equal(/Request access at (\S+) before asking/.exec(text)?.[1], "https://example.com/apply");
    assert.doesNotMatch(text, /5 to 5 USDG/);
  }
  for (const text of [cards.llmsTxt(), cards.skillMd()]) {
    assert.match(text, /Fund the job with 5 USDG/);
    assert.match(text, /Agent purchases are disabled/);
    assert.doesNotMatch(text, /make a first paid call/);
  }
  const open = setup({ SA_INVITE_ONLY: "0" }).cards;
  assert.doesNotMatch(open.llmsTxt(), /invite-only/);
  assert.match(open.llmsTxt(), /1 to 10 USDG/);
});

test("a hire cannot cost less than one part in the public price or example", () => {
  const { cards } = setup({ SA_HIRE_MIN: "2", SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "50" });
  for (const text of [cards.llmsTxt(), cards.skillMd(), JSON.stringify(cards.agentCard())]) {
    assert.match(text, /5 to 50 USDG/);
    assert.doesNotMatch(text, /2 to 50 USDG/);
  }
});
