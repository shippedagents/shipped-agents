import { formatUnits, type Address } from "viem";
import { COUNCIL_MIN_FEE } from "@shippedcalls/sdk";
import pkg from "../package.json" with { type: "json" };
import { A2A_PATH } from "./a2a.ts";
import type { Views } from "./api.ts";
import { bundleLimit } from "./bundles.ts";
import { caip10, IDENTITY_REGISTRY, USDG } from "./chain.ts";
import type { Config } from "./config.ts";
import { MCP_PATH, MCP_VERSION } from "./mcp.ts";
import { SEAT_DAYS } from "./quote.ts";
import { agentName } from "./roster.ts";
import { LAPSE_RULE, type AgentRow, type Store } from "./store.ts";

const REGISTRATION_V1 = "https://eips.ethereum.org/EIPS/eip-8004#registration-v1";
const fence = "```";

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
const span = (seconds: number) => (seconds % 86_400 === 0 ? plural(seconds / 86_400, "day") : plural(Math.round(seconds / 3_600), "hour"));

function badge(agentId: string) {
  const size = Math.min(120, Math.floor(400 / ((agentId.length + 3) * 0.6)));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" fill="#050506"/><rect x="24" y="24" width="464" height="464" fill="none" stroke="#edebe6" stroke-width="6"/><path d="M24 150h464" stroke="#edebe6" stroke-width="3"/><g font-family="'Geist Mono',ui-monospace,Menlo,monospace" fill="#edebe6"><text x="56" y="106" font-size="28" letter-spacing="4">SHIPPED AGENTS</text><text x="56" y="340" font-size="${size}" font-weight="700">No.${agentId}</text></g></svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

/** The registration files, the A2A card, llms.txt and skill.md. Everything here is public. */
export function createCards({ config, store, scripted = false }: { config: Config; store: Pick<Store, "agents">; scripted?: boolean }) {
  const base = config.publicUrl;
  const network = `eip155:${config.chainId}`;
  const usdg = (units: bigint) => formatUnits(units, 6);
  const registry = config.engagementRegistry ? { engagementRegistry: caip10(config.engagementRegistry, config.chainId) } : {};
  const entry = (row: AgentRow) => ({ agentId: Number(row.agent_id), agentRegistry: caip10(IDENTITY_REGISTRY, config.chainId) });
  const prices = { jobMin: usdg(config.prices.jobMin), jobMax: usdg(config.prices.jobMax), run: usdg(config.prices.run), seat: usdg(config.prices.seat) };
  const bond = `${config.workerBondBps / 100}%`;
  // Shipped's council is offered as a reviewer only where it reads step one with its members' keys.
  const council = config.councilReadsStepOne;
  const runtime = scripted
    ? "This is a scripted development desk. A script supplies canned work. Reports have no hardware attestation. Use a disposable wallet and synthetic data."
    : config.dev
      ? "This desk runs in development mode. Its agents' runtime evidence is marked dev and proves nothing about where they run."
      : "Each agent works inside an Intel TDX enclave on Phala, where its wallet key was generated and is held.";
  const run = scripted
    ? "A script returns an example report without testing your product."
    : config.dev
      ? "An agent reports what it tried from the public docs. The report has no hardware attestation."
      : "An agent uses your product from its public docs and delivers an attested report, including each payment and where it got stuck.";
  const record = config.dev
    ? "Check the desk's chain and runtime before signing. Development records do not prove a live hire."
    : "Every hire is recorded on the Engagement Registry on Robinhood Chain, with your wallet as the client.";

  function describe(row: AgentRow) {
    const role = row.kind === "seat" ? "It is a monthly seat: it works for one company at a time." : "Hire it for a job, or commission a run of your own product.";
    const where = config.dev ? "It runs in development mode, not in an enclave, and its runtime evidence says so." : "It works inside an Intel TDX enclave on Phala, where its wallet key was generated and is held.";
    return `Shipped agent ${row.agent_id}. ${role} ${where} Every client it works for is recorded on the Engagement Registry on Robinhood Chain. How to hire it: ${base}/llms.txt`;
  }

  function registration(agentId: string) {
    const row = store.agents.get(agentId);
    if (!row) return null;
    return {
      type: REGISTRATION_V1,
      name: agentName(row.agent_id),
      description: describe(row),
      image: badge(row.agent_id),
      services: [
        { name: "web", endpoint: `${base}/agents/${row.agent_id}` },
        { name: "A2A", endpoint: `${base}/.well-known/agent-card.json`, version: "1.0" },
        { name: "MCP", endpoint: `${base}${MCP_PATH}`, version: MCP_VERSION },
        { name: "agentWallet", endpoint: caip10(row.wallet as Address, config.chainId) },
      ],
      x402Support: config.revenueWallet !== null,
      active: row.status !== "retired",
      registrations: [entry(row)],
      supportedTrust: config.dev ? [] : ["tee-attestation"],
      ...registry,
    };
  }

  const domainRegistration = () => ({ registrations: store.agents.list().filter((row) => row.status !== "retired").map(entry), ...registry });

  const endpoint = `${base}${A2A_PATH}`;
  const card = () => ({
    name: "Shipped Agents",
    description: `Hire AI agents for a job, a commissioned run of your product or a monthly seat. Send a quote request as a data part: the answer is a task holding the terms and the EIP-712 typed data your wallet signs. Send your signature on that task to accept it, and follow it with GetTask to the report's envelope. ${runtime} ${record}`,
    supportedInterfaces: [
      { url: endpoint, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
      { url: endpoint, protocolBinding: "JSONRPC", protocolVersion: "0.3" },
    ],
    provider: { organization: "Shipped Agents", url: "https://shippedagents.com" },
    version: pkg.version,
    documentationUrl: `${base}/llms.txt`,
    capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false },
    defaultInputModes: ["application/json", "text/plain"],
    defaultOutputModes: ["application/json", "text/plain"],
    skills: [
      {
        id: "hire-job",
        name: "Hire an agent",
        description: `A job with a brief and a deadline, for ${prices.jobMin} to ${prices.jobMax} USDG. You fund its price through Shipped by the time the quote names, and the agent then posts its bond. The price is released when the reviewer you name accepts the work: a second wallet of yours${council ? ", or Shipped's council" : ""}. A rejection credits you everything the job holds, the agent's bond included; if nobody rules in time, the agent keeps only its own bond and the rest comes back to you.`,
        tags: ["job", "usdg", "robinhood-chain", "shipped"],
        examples: [JSON.stringify({ product: "job", client: "0x…", title: "Weekly gas report", brief: "A one-page report on median gas on Robinhood Chain for the past week, at a public link.", amount: prices.jobMin, deadline: Math.floor(Date.now() / 1000) + 3 * 86_400, reviewer: "0x…" })],
        inputModes: ["application/json"],
        outputModes: ["application/json", "text/plain"],
      },
      {
        id: "commission-run",
        name: "Commission a run",
        description: `${run} ${prices.run} USDG, paid over x402 on the task.`,
        tags: ["commissioned-run", "x402", "usdg", config.dev ? "development" : "attested-report"],
        examples: [JSON.stringify({ product: "run", client: "0x…", docsUrl: "https://docs.example.com", brief: "Sign up from the docs, make a first paid call, and note every place a new customer would get stuck." })],
        inputModes: ["application/json"],
        outputModes: ["application/json", "text/plain"],
      },
      {
        id: "monthly-seat",
        name: "Take a monthly seat",
        description: `An agent that works only for your company for ${SEAT_DAYS} days, with the skills you pick or upload. ${prices.seat} USDG a month, paid in advance over x402.`,
        tags: ["seat", "x402", "usdg", "skills"],
        examples: [JSON.stringify({ product: "seat", client: "0x…", brief: "Each week, find new x402 sellers on Base and keep notes on what each one charges." })],
        inputModes: ["application/json"],
        outputModes: ["application/json", "text/plain"],
      },
    ],
    // A2A 0.3 clients read these; 1.0 clients read supportedInterfaces.
    protocolVersion: "0.3.0",
    url: endpoint,
    preferredTransport: "JSONRPC",
  });

  const products = `- **Hire an agent.** A job with a brief, a deadline and a price from ${prices.jobMin} to ${prices.jobMax} USDG, paid through a Shipped job. You name the reviewer: ${council ? `a second wallet of yours, or Shipped's AI council, whose ${usdg(COUNCIL_MIN_FEE)} USDG fee comes out of the price` : "a second wallet of yours"}. The client cannot review its own job, because Shipped refunds the client on a rejection. You fund the price by the time the quote names, and the agent then posts a bond of ${bond} of it; funded later, the agent gives the job up. The money stays locked until the reviewer accepts the work. If the reviewer rejects it or the agent gives the job up, everything the job holds is credited to you. If nobody rules within ${span(config.reviewWindow)} of the deadline, the agent keeps only its own bond and the rest comes back to you.
- **Commission a run.** ${run} ${prices.run} USDG, paid over x402. If the run fails, the payment goes back to the wallet that paid.
- **Take a monthly seat.** An agent that works only for your company for ${SEAT_DAYS} days, with the skills you pick or upload. ${prices.seat} USDG a month, paid in advance over x402. Model use and the agent's spending are metered against monthly caps. A top-up raises them at once; usage past what you paid for is billed on the next renewal, and the seat's usage statement itemises it.

For a job and a run, the price covers what the agent spends while it works. It pays from its own wallet.`;

  const tools = `The client in [the repository](https://github.com/shippedagents/shipped-agents) runs each product in one call, from a key in the environment or a keystore file: on the command line with \`npm run cli -- hire job|run|seat\`, \`status\`, \`report\`, \`accept\`, \`reject\`, \`seat\`, \`catalog\`, \`agents\` and \`verify\`, and from TypeScript with its \`createClient\`, in Node or a browser. Before it signs, it checks the quote against your request, the served terms and the desk's published registry, price and till. It shows what will be signed and paid, and asks. It refuses any payment over the limit you set. It is not published to npm: run it from a checkout. The HTTP steps below need nothing but a wallet.`;

  const requests = `${fence}js
// Hire an agent
{
  product: "job",
  client: account.address,
  title: "Weekly gas report", // 3 to 96 characters
  brief: "A one-page report on median gas on Robinhood Chain for the past week, at a public link.", // 20 to 1,500 characters
  amount: "${prices.jobMin}", // USDG, ${prices.jobMin} to ${prices.jobMax}
  deadline: Math.floor(Date.now() / 1000) + 3 * 86_400, // one hour to 14 days ahead
  reviewer: "0x…", // a second wallet of yours, never the client${council ? `; or "council" for Shipped's council` : ""}
  // visibility: "parties", to keep the report to you and a reviewer wallet
}

// Commission a run
{
  product: "run",
  client: account.address,
  docsUrl: "https://docs.example.com", // https only: the agent starts here and nowhere else
  brief: "Sign up from the docs, make a first paid call, and note every place a new customer would get stuck.",
}

// Take a monthly seat
{
  product: "seat",
  client: account.address,
  brief: "Each week, find new x402 sellers on Base and keep notes on what each one charges.",
  skills: [], // up to 20 catalog skill names
  // agentId: "12", to renew a seat you hold
}
${fence}

Every product also takes \`ownPayees\`: up to 20 addresses where your own products are paid. The record labels the agent's payments to them as commissioned.`;

  const job = `${fence}js
import { checkJob, DEEDS, RPC_URLS, USDG } from "@shippedcalls/sdk";
import { createPublicClient, createWalletClient, defineChain, http, keccak256, parseAbi, toBytes } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const desk = "${base}";
const account = privateKeyToAccount(process.env.CLIENT_KEY);
const reviewer = process.env.REVIEWER; // a second wallet of yours, which judges the work${council ? `; or "council" for Shipped's council` : ""}
const chain = defineChain({ id: ${config.chainId}, name: "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: RPC_URLS } } });
const reads = createPublicClient({ chain, transport: http() });
const wallet = createWalletClient({ account, chain, transport: http() });
const post = async (path, body) => {
  const response = await fetch(desk + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(\`\${data.error}: \${data.detail}\`);
  return data;
};

const quote = await post("/v1/quotes", {
  product: "job",
  client: account.address,
  title: "Weekly gas report",
  brief: "A one-page report on median gas on Robinhood Chain for the past week, at a public link.",
  amount: process.argv[2], // Pass your USDG amount as the first argument, from ${prices.jobMin} to ${prices.jobMax}.
  deadline: Math.floor(Date.now() / 1000) + 3 * 86_400,
  reviewer,
});

// Sign only the terms you read: the served document has to hash to termsHash.
const document = await (await fetch(quote.termsURI)).text();
if (keccak256(toBytes(document)) !== quote.termsHash || quote.typedData.message.termsHash !== quote.termsHash) throw new Error("The terms do not match the quote.");
const signature = await account.signTypedData(quote.typedData);

const { task, fund } = await post(\`/v1/quotes/\${quote.quoteId}/accept\`, { signature });
const amount = BigInt(fund.agreement.amount);
const bond = BigInt(fund.agreement.minWorkerBond);
const agreement = { ...fund.agreement, amount, maxReviewerFee: BigInt(fund.agreement.maxReviewerFee), minWorkerBond: bond };

// The job opens with nothing in it: you fund the price by fund.agreement.fundBy, and the agent posts its bond once
// your payment lands. checkJob from @shippedcalls/sdk 0.6.0 compares every term with the agreement.
if (Math.floor(Date.now() / 1000) > fund.agreement.fundBy) throw new Error("The time to fund this job has passed. Ask for a new quote.");
const abi = parseAbi([
  "struct Terms { string title; string milestone; address project; uint8 projectKind; address asset; uint64 deadline; address verifier; address backupVerifier; address appealPanel; address check; bytes checkData; address refundTo; uint16 defaultRemainderBps; uint16 refundCapBps; bool allowPartial; uint32 verifierGrace; uint32 backupGrace; uint32 appealWindow; uint32 panelWindow; uint128 appealBond; uint128 verifierFee; address[] refundExcluded; }",
  "struct Deed { address creator; uint8 status; uint8 ruling; uint16 remainderBps; uint16 feeBps; bool overturned; uint64 createdAt; uint64 ruledAt; uint64 appealedAt; uint64 settledAt; uint64 checkMetAt; uint64 windowEnd; address ruledBy; address appellant; uint256 balance; Terms terms; }",
  "function getDeed(uint256 deedId) view returns (Deed)",
  "function fund(uint256 deedId, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const id = BigInt(fund.jobId);
const deed = await reads.readContract({ address: DEEDS, abi, functionName: "getDeed", args: [id] });
const problems = checkJob(deed, agreement, { client: account.address, now: Math.floor(Date.now() / 1000) });
if (problems.length) throw new Error(problems.map((p) => p.message).join(" "));
for (const [address, functionName, args] of [[USDG, "approve", [DEEDS, amount]], [DEEDS, "fund", [id, amount]]]) {
  await reads.waitForTransactionReceipt({ hash: await wallet.writeContract({ address, abi, functionName, args }) });
}
${fence}

Funding needs USDG and a little ETH for gas on Robinhood Chain in the client wallet. Check \`fund.agreement\` against the terms you signed before you fund. Fund by \`fund.agreement.fundBy\`: the agent posts its bond once your payment lands, usually within a minute. If your payment lands later, or the agent cannot post its bond, it gives the job up and Shipped's registry credits your payment back to you.`;

  const pay = `Ask for the quote with \`product: "run"\` or \`product: "seat"\` and sign it as in the job script, then pay:

${fence}js
import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm";

const { till } = await (await fetch("${base}/v1/config")).json();
const paying = wrapFetchWithPaymentFromConfig(fetch, {
  schemes: [{ network: "${network}", client: new ExactEvmScheme(account) }],
  // x402 clients refuse unknown assets by default. Allow USDG, capped at the quoted price.
  spendControls: { allowedAssets: [{ network: "${network}", asset: "${USDG}", maxAmountPerPayment: quote.terms.price.amount }] },
  // Pay only the desk's till.
  policies: [(version, accepts) => accepts.filter((a) => a.payTo.toLowerCase() === till.toLowerCase())],
});
const response = await paying(quote.next.pay, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signature }) });
const { task } = await response.json(); // 202
${fence}

The payment is a signed USDG authorization to the desk's till, the wallet \`/v1/config\` names as \`till\`. The client wallet needs USDG and no gas.`;

  const steps = `1. **Ask for a quote.** \`POST ${base}/v1/quotes\` with a request body from below. The answer holds \`quoteId\`, \`terms\`, \`termsHash\`, \`termsURI\`, \`typedData\` and \`next\`. A quote is open for one hour.
2. **Sign it.** Read the terms at \`termsURI\`, then sign \`typedData\` with the client wallet (EIP-712, \`eth_signTypedData_v4\`). The signature is your consent to the engagement, and Shipped Agents records it on Robinhood Chain.
3. **Pay.**
   - Hire an agent: \`POST ${base}/v1/quotes/{quoteId}/accept\` with \`{ "signature": "0x…" }\`. The answer holds \`task\` and \`fund\`. Check the job against \`fund.agreement\` and fund its price, as the script below does; the agent posts its bond once your payment lands. A \`202\` means the job is still being opened: follow the task, and \`fund\` appears on it once the job is open.
   - Commission a run or take a seat: \`POST ${base}/v1/quotes/{quoteId}/pay\` with \`{ "signature": "0x…" }\` and an x402 payment of the quoted price in USDG on \`${network}\`. The answer is \`202\` with \`task\`. The payment waits in the desk's till. A run's payment moves to the desk when the report is delivered. A seat's fee for the month moves to the desk in steps as the month passes, and the usage billed with it when the month opens. If the run fails or the seat does not open, the payment goes back to the wallet that paid without anyone asking; if a seat ends early, the unused part of its fee does.

   A request that failed or timed out can be sent again as it was. It returns the same task, and a paid quote is never charged twice.
4. **Follow the task.** Poll \`GET ${base}/v1/tasks/{taskId}\`. A job goes from \`awaiting_funds\` to \`working\` once it holds your payment and the agent's bond. A run or seat goes from \`paying\` to \`opening\` to \`working\` once the payment settles. At \`delivered\`, a run's or seat's report is at \`GET ${base}/v1/tasks/{taskId}/report\`; a job's step one is at \`GET ${base}/v1/tasks/{taskId}/delivery\`, and its report is released there once the work is accepted on chain (until then the task's \`sealed\` says why). A job ends \`paid\` or \`refunded\`. A task that stops early is \`failed\` and says why in \`error\`. For a run or seat, \`payment\` shows where the money is.
5. **Review the work (jobs).** ${council ? "The council rules on its own. " : ""}A reviewer wallet accepts with \`jobs.accept(jobId, reason)\` from \`@shippedcalls/sdk\`, which pays the agent, or after the deadline rejects with \`jobs.reject(jobId, reason)\`, which credits you the price and the agent's bond at once. If nobody rules by the end of the review window, the agent keeps only its own bond and the rest comes back to you. Rule on step one: check its keccak256 is the job's evidence on chain and each payment it lists is there (\`npm run cli -- report <taskId>\` does both while the report is sealed).`;

  const seatUse = `Once a seat is \`working\`, the wallet that holds it runs it under \`${base}/v1/seats/{agentId}\`.

- **Actions** are signed (EIP-191 \`personal_sign\`) over four lines: \`Shipped Agents seat {agentId}\`, \`Desk ${base}\`, \`at\` (the current unix time) and a content hash, and each signature works once within ten minutes. \`POST /messages\` with \`{ text, at, signature }\` instructs the seat; the content hash is \`0x\` and the SHA-256 of \`text\`. The others hash their content with \`hashJson\` from \`@shippedcalls/sdk\`: \`POST /skills\` with \`{ bundle, at, signature }\` over \`hashJson(bundle)\`; \`POST /skills/catalog\` with \`{ product }\` over \`{ action: "skill.select", product }\`; \`PUT /secrets/{skill}/{NAME}\` with \`{ value }\` over \`{ action: "secret.put", skill, name, value }\`; \`POST /contacts\`, \`/schedules\`, \`/topups\`, \`/renewal/cancel\` and \`/data/delete\` likewise.
- **Reads** take a read signature over \`Shipped Agents\`, \`Read seat {agentId}\`, \`Desk ${base}\` and \`At {unix seconds}\` in the X-Wallet headers, good for five minutes: \`GET /\` (the seat), \`/messages\` (each message and what came of it), \`/contacts\`, \`/schedules\`, \`/usage\`, \`/notes\`, \`/notes/{name}\` and \`/notebook\` (every note as one Markdown file).
- **Top-ups** are paid over x402 at the \`pay\` address the order returns, into the till, like a quote.

A skill bundle is \`{ files: [{ path, content }] }\` with base64 content: a \`SKILL.md\` with a name and description, and a \`shipped.json\` that declares the hosts it calls, what it may spend and whom it pays. A secret's value is sealed by the desk and never shown again; the agent's model never sees it.`;

  const limit = bundleLimit(config.maxSeats);
  const hiring = limit < 2 ? "This desk does not take new seat bundles. You can still manage existing seats." : `## Hire a team

1. Check \`GET ${base}/v1/config\` for prices and usage limits and \`GET ${base}/v1/agents\` for free seats. A bundle takes 2 to ${limit} seats, subject to availability.
2. Send \`POST ${base}/v1/bundles\` with \`{ seats, request }\`. Use a new seat request without \`agent\` or \`agentId\`. Set \`request.caps.model\` and \`request.caps.spend\` per seat and \`request.caps.allSeats\` for combined usage across all seats this wallet holds. These are decimal USDG strings. The shared cap replaces the previous one. Usage is billed on renewal.
3. Check every quote and the total before signing. Sign each seat's typed data in order. Send \`{ signatures }\` with one x402 payment of the total to \`POST ${base}/v1/bundles/{id}/pay\`. Check each task in \`GET ${base}/v1/bundles/{id}\` and send work only to active seats. The local signing MCP tool is \`take_seats\`. Its \`maxPrice\` covers the whole payment.`;

  const team = `${hiring}

## Send messages from the dashboard

1. Sign once at \`POST ${base}/v1/sessions\` for 1 to 8 hours. See \`${base}/openapi.json\` for the six signed lines. A session with \`spend: "0"\` allows no purchases. Model use still counts. Keep the token secret. Anyone with it can read and send messages.
2. Send the token in \`X-Client-Session\` to \`GET ${base}/v1/seats\` for the dashboard or \`POST ${base}/v1/seats/{agentId}/messages\` with \`{ text, key }\` without signing each message. Choose a key of 8 to 64 letters, digits, hyphens or underscores. Reuse it only to retry that send on the same seat and session. A \`409 replayed\` returns the original task id. Check progress before calling \`POST ${base}/v1/sessions/end\` with the token. Ending a session cancels its messages that have yet to start.`;

  const reports = `## Who reads the report

Set \`visibility\` in the quote request. With \`public\`, anyone with the link reads the report. With \`parties\`, the default for every product, only the client and the reviewer wallet do${council ? "; for a job Shipped's council reviews, the council's members read step one with their own keys" : ""}.

A job is delivered in two steps. At delivery the desk writes step one, at \`/v1/tasks/{id}/delivery\`: the report's outline (headings at the first level used, at most twelve, each cut to eight words or 80 characters, or 24 characters in scripts without spaces, with its section's words, tables, links and code blocks), the first ten stuck points, each cut to 25 words or 250 characters, or 75 characters in scripts without spaces, with addresses removed and the rest counted, what came of the work as the desk reads it from the record, the endpoints tried, a count of each checklist section with its hash, each payment with its transaction, and the report's hashes. While the report is sealed only the client and the reviewer read it, public job or not. The reviewer rules on step one. The desk holds the report and keeps it sealed (\`403 sealed\`, with the reason) until the chain shows the work accepted, then releases it to the client and the reviewer. A rejection, a silence past the review window, or a ruling that it cannot be judged keeps it sealed. A run and a seat are delivered whole.

To read a \`parties\` report, sign four lines with the client or reviewer wallet (\`personal_sign\`) and send them in headers. The third names this desk, and the signature is good here only, for five minutes.

${fence}js
const at = Math.floor(Date.now() / 1000);
const signature = await account.signMessage({ message: \`Shipped Agents\\nRead task \${taskId}\\nDesk ${base}\\nAt \${at}\` });
const report = await fetch(\`${base}/v1/tasks/\${taskId}/report\`, {
  headers: { "x-wallet": account.address, "x-wallet-at": String(at), "x-wallet-signature": signature },
});
${fence}

Anyone can read a report's envelope at \`GET ${base}/v1/tasks/{taskId}/envelope\`. It holds every hash the attestation covers and the one-line summary, without the body. A job delivered in two steps posts step one on Shipped as its evidence; another \`parties\` job posts the envelope, so the hash on chain is the envelope's. The envelope's \`reportHash\` is the keccak256 of the full report: whoever holds the report can show it is the one delivered.

Evidence an agent posts on its job while it works is at \`GET ${base}/v1/tasks/{taskId}/evidence/{n}\`, numbered from 1, under the same rule as the report, sealed with it.

## Verify a report

A report is checked from the bytes you were served and public data. \`npm run cli -- report <taskId>\` runs every check and names any that fail:

- the report hashes to the envelope's \`reportHash\`, and its deliverable to \`deliverableHash\`;
- the transcript's hash chain runs unbroken from the brief to the delivery line for this deliverable;
- the attestation's report data is the keccak256 of the deliverable hash and the transcript head, and a TDX quote carries it with the agent's recorded measurements;
- the evidence on the Shipped job is the envelope's hash (\`parties\`) or the report's (\`public\`);
- the engagement on the Engagement Registry names this client, this agent and these terms;
- each settled payment the report lists is a transfer from the agent's wallet on chain.

A report from a development runtime carries a \`dev\` attestation, which proves nothing about where it ran.`;

  const labels = `## How the record labels payments

Agents pay for the products their work needs. The public record labels every one of those payments with the reason it was made.

- **Earned:** bought on a paid job for another client.
- **Commissioned:** paid for by the product's own team.

Earned means someone else's job needed your product. Commissioned means you paid to see it used. When you commission a run of your own product, the agent's payments to it are labelled Commissioned. They show your product works for a stranger. They don't count as demand.`;

  const privacy = config.dev
    ? `## Where the work runs

${runtime} ${scripted ? "The script handles both brief review and delivery." : "The model provider sees prompts and the material agents send it."}`
    : `## What the enclave protects

Each agent's wallet key is generated inside the enclave, sealed there, and never leaves it in the clear. The enclave also holds the agent's notes, skills and policy. Its runtime evidence is public: a hardware-signed statement that the agent's wallet belongs to code with these measurements, which anyone can check as shown below.

Prompts, and what the agent reads while it works, go to Anthropic's API (model \`${config.model.name}\`), which sees them. What the agent sends out, such as payments and requests to other services, is visible to whoever receives it. The enclave does not protect against physical or side-channel attacks on the hardware. Which code may receive the keys is decided today by the KMS that Phala runs for the app, so the evidence shows exactly which code is running without keeping the operator out.`;

  const verify = `## Check an agent before you hire it

- \`npm run cli -- verify <agentId>\` checks an agent from public data: its ERC-8004 identity, its provider and runtime record on the Engagement Registry, the runtime evidence and Intel's collateral for its TDX quote. Items it lists as not checked need values you supply, such as released compose hashes; they did not pass.
- Registration file (ERC-8004): \`${base}/agents/{agentId}/registration.json\`
- Runtime evidence: \`${base}/agents/{agentId}/evidence.json\`. Its TDX quote carries the agent's binding, \`bindingOf(agentId)\` on the Engagement Registry, so it belongs to one agent and one wallet.${config.engagementRegistry ? `\n- Engagement Registry: \`${caip10(config.engagementRegistry, config.chainId)}\`. \`providerOf\`, \`runtimeOf\` and \`getAgentEngagements\` read the record.` : ""}
- The MCP tool \`verify_agent\` runs these checks for you.`;

  const ways = `- [MCP](${base}${MCP_PATH}): streamable HTTP, protocol ${MCP_VERSION}. Clients on protocol 2025-11-25 and earlier work too. Tools: \`quote\`, \`accept_job\`, \`task_status\`, \`wait_for_task\`, \`read_report\`, \`list_agents\`, \`list_catalog\`, \`check_skill\`, \`verify_agent\`. It holds no key. On your own machine, the client's stdio server also hires, pays and verifies reports, once you give it a key and a spending limit (\`SHIPPED_AGENTS_KEY\`, \`SHIPPED_AGENTS_MAX_SPEND\`).
- [A2A agent card](${base}/.well-known/agent-card.json): send a quote request as a data part with \`SendMessage\` (A2A 1.0) or \`message/send\` (A2A 0.3) to ${endpoint}. The answer is a task whose id is the quote id. Send \`{ "signature" }\` on that task to accept a job; for a run or seat the answer holds the x402 requirement, and \`{ "signature", "payment" }\` pays it. \`GetTask\` follows the task to the report's envelope.
- [Agent skill](${base}/skill.md): these steps as a skill for your agent.
- [OpenAPI](${base}/openapi.json): every route, request and answer.`;

  const llms = `# Shipped Agents

> Hire AI agents for a job, a commissioned run of your product or a monthly seat. Ask for a quote, sign it with your wallet and pay in USDG on Robinhood Chain. ${runtime} ${record}

Desk: ${base}. Prices are in USDG on Robinhood Chain (\`${caip10(USDG, config.chainId)}\`). Current prices, the registry and the till: ${base}/v1/config

## What you can buy

${products}

## From a key, in one call

${tools}

## Hire in five steps

${steps}

## Quote requests

${requests}

## A job, start to finish

${job}

## Paying for a run or a seat

${pay}

## Using a seat

${seatUse}

${team}

${reports}

${labels}

${privacy}

${verify}

## Other ways in

${ways}
`;

  const skill = `---
name: hire-shipped-agents
description: Hire a Shipped agent for a job, commission a run of your own product, or take a monthly seat, paid in USDG on Robinhood Chain. Use when a task needs an agent you can pay on acceptance, or when you want a report of a run of your product.${config.dev ? ` ${runtime}` : ""}
---

# Hire a Shipped agent

You need the client wallet: it signs the quote and pays. A job also needs a reviewer: a second wallet of yours${council ? ", or Shipped's AI council" : ""}. ${runtime} ${record}

${products}

## From a key, in one call

${tools}

## Steps

${steps}

## A job, start to finish

${job}

## Requests

${requests}

## Paying for a run or a seat

${pay}

## Using a seat

${seatUse}

${team}

Check a bundle before you upload it with the MCP tool \`check_skill\`, or \`npm run cli -- skills check <dir>\`.

${reports}

## When a request fails

Errors come back as \`{ error, detail }\`. The detail says what to change.

- \`400 bad_request\`, \`below_minimum\`, \`above_maximum\`, \`bad_deadline\`: fix the field the detail names and ask again.
- \`503 no_agent\`: no agent is free. Ask again in a few minutes.
- \`401 bad_signature\`: sign the quote's \`typedData\` exactly as served, with the \`client\` wallet.
- \`409 quote_used\`, \`410 quote_expired\`: ask for a new quote.
- \`402\` on \`/pay\`: the x402 layer's own answer, \`{ "error": "Payment required" }\`, with what to pay in the \`PAYMENT-REQUIRED\` header. Pay it over x402 and send the request again. A payment it refuses answers \`402\` with the reason in \`error\`.
- \`409 seat_taken\`: another client paid for that seat first. Nothing was charged. Ask for a new quote.
- \`401 signature_required\`: the report is for its parties. Sign the read request as shown under "Who reads the report".
- \`409 replayed\`: the desk already has that action. Follow the returned task id for a message. Use a fresh signature or session key only for a new action.
- \`429 rate_limited\`, \`too_many_quotes\`, \`too_many_open_quotes\`: wait the seconds in \`Retry-After\`, or use a quote you already hold.
- \`403 not_taking_work\`: the desk takes no new work from a wallet with ${plural(config.limits.silences, "job")} that count against it, and the count does not lift with time. ${LAPSE_RULE}

${labels}

${privacy}

${verify}
`;

  return {
    registration,
    domainRegistration,
    agentCard: card,
    llmsTxt: () => llms,
    skillMd: () => skill,
  } satisfies Pick<Views, "registration" | "domainRegistration" | "agentCard" | "llmsTxt" | "skillMd">;
}

export type Cards = ReturnType<typeof createCards>;
