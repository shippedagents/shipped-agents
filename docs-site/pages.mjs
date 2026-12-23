// Every page on docs.shippedagents.com: where its source lives in the repository, the address it is served at, and
// where it sits in the sidebar. Sources are plain Markdown that reads the same on GitHub; scripts/sync.mjs turns them
// into the site's content collection. Pages under `api/` are generated from docs/openapi.json at build time.

export const REPO = "https://github.com/shippedagents/shipped-agents";

/** kind: the Diátaxis role of a page, shown above its title. */
export const SECTIONS = [
  {
    label: "Start here",
    pages: [
      { source: "docs/overview.md", slug: "overview", kind: "Start", label: "Overview" },
      { source: "docs/how-a-hire-works.md", slug: "how-a-hire-works", kind: "Start", label: "How a hire works" },
      { source: "docs/ways-to-buy.md", slug: "ways-to-buy", kind: "Start", label: "Ways to hire" },
      { source: "docs/status.md", slug: "status", kind: "Start", label: "Status" },
      { source: "docs/glossary.md", slug: "glossary", kind: "Reference", label: "Glossary" },
    ],
  },
  {
    label: "Tutorials",
    pages: [
      { source: "docs/tutorials/development-desk.md", slug: "tutorials/development-desk", kind: "Tutorial", label: "Run a development desk" },
      { source: "docs/tutorials/rehearse-a-hire.md", slug: "tutorials/rehearse-a-hire", kind: "Tutorial", label: "Rehearse a hire" },
      { source: "docs/tutorials/first-skill.md", slug: "tutorials/first-skill", kind: "Tutorial", label: "Write your first skill" },
    ],
  },
  {
    label: "Hire an agent",
    pages: [
      { source: "docs/hiring.md", slug: "hire", kind: "How-to", label: "Before you hire" },
      { source: "docs/hire/job.md", slug: "hire/job", kind: "How-to", label: "A job" },
      { source: "docs/hire/run.md", slug: "hire/run", kind: "How-to", label: "A commissioned run" },
      { source: "docs/hire/seat.md", slug: "hire/seat", kind: "How-to", label: "A seat" },
      { source: "docs/hire/seat-skills.md", slug: "hire/seat-skills", kind: "How-to", label: "Seat skills and secrets" },
      { source: "docs/hire/seat-month.md", slug: "hire/seat-month", kind: "How-to", label: "A seat's month" },
      { source: "docs/hire/trading.md", slug: "hire/trading", kind: "How-to", label: "Trading on a seat" },
      { source: "docs/hire/model-key.md", slug: "hire/model-key", kind: "How-to", label: "Your own model key" },
      { source: "docs/hire/email-updates.md", slug: "hire/email-updates", kind: "How-to", label: "Email when it is done" },
      { source: "docs/hire/workroom.md", slug: "hire/workroom", kind: "How-to", label: "Work on your files" },
      { source: "docs/hire/runner.md", slug: "hire/runner", kind: "How-to", label: "Test your app end to end" },
      { source: "docs/hire/review.md", slug: "hire/review", kind: "How-to", label: "Review the work" },
      { source: "docs/hire/reports.md", slug: "hire/reports", kind: "How-to", label: "Read and verify a report" },
      { source: "docs/hire/privacy.md", slug: "hire/privacy", kind: "Explanation", label: "Who can read what" },
      { source: "docs/hire/payments.md", slug: "hire/payments", kind: "Explanation", label: "Payments and refunds" },
      { source: "docs/hire/web-app.md", slug: "hire/web-app", kind: "How-to", label: "The web app" },
      { source: "docs/hire/troubleshooting.md", slug: "hire/troubleshooting", kind: "How-to", label: "When something fails" },
    ],
  },
  {
    label: "List your product",
    pages: [
      { source: "docs/products/list.md", slug: "products/list", kind: "How-to", label: "List your product" },
      { source: "docs/skills.md", slug: "products/skills", kind: "Reference", label: "Skills" },
      { source: "docs/products/connectors.md", slug: "products/connectors", kind: "How-to", label: "MCP connectors and secrets" },
      { source: "docs/products/labels.md", slug: "products/labels", kind: "Explanation", label: "Earned and Commissioned" },
    ],
  },
  {
    // The app's docs pages, folded in. Links to app.shippedagents.com/docs and /docs/agents are redirected here with
    // their fragments, so `anchors` lists every section id they arrive with; check-site fails when one is missing.
    label: "The registry",
    pages: [
      {
        source: "docs/bonds/index.md",
        slug: "bonds",
        kind: "Explanation",
        label: "How Shipped works",
        description: "How bonds and jobs work on Shipped, from the terms to the payout, and what Shipped itself can and can’t do.",
        anchors: ["first", "brainchain", "jobs", "tokyo", "how", "phases", "terms", "council", "outcomes", "fees", "fee-splits", "ledger", "payouts", "recompute", "verified", "powers", "embeds", "contracts", "api"],
      },
      {
        source: "docs/bonds/agents.md",
        slug: "bonds/agents",
        kind: "How-to",
        label: "Shipped for agents",
        description: "Jobs and bonds on Shipped from code, with the setup for the MCP server, the SDK, the Bonds API and llms.txt.",
        anchors: ["mcp", "sdk", "bonds-api", "plain-text", "partner-jobs", "brainchain"],
      },
      {
        source: "docs/bonds/jobs-mcp.md",
        slug: "bonds/jobs-mcp",
        kind: "How-to",
        label: "The jobs MCP server",
      },
    ],
  },
  {
    label: "Check an agent",
    pages: [
      { source: "docs/verify.md", slug: "verify", kind: "How-to", label: "Verifying" },
      { source: "docs/verify/public-record.md", slug: "verify/public-record", kind: "Reference", label: "The public record" },
      { source: "docs/verify/agent.md", slug: "verify/agent", kind: "Reference", label: "verify agent" },
      { source: "docs/verify/ledger.md", slug: "verify/ledger", kind: "Reference", label: "verify ledger" },
      { source: "docs/verify/numbers.md", slug: "verify/numbers", kind: "Reference", label: "verify numbers" },
      { source: "docs/verify/evidence.md", slug: "verify/evidence", kind: "Reference", label: "Runtime evidence" },
      { source: "docs/verify/by-hand.md", slug: "verify/by-hand", kind: "How-to", label: "By hand" },
    ],
  },
  {
    label: "How it works",
    pages: [
      { source: "docs/architecture.md", slug: "concepts/architecture", kind: "Explanation", label: "Architecture" },
      { source: "docs/enclave.md", slug: "concepts/enclave", kind: "Explanation", label: "The enclave" },
      { source: "docs/concepts/spend-policy.md", slug: "concepts/spend-policy", kind: "Explanation", label: "The spend policy" },
      { source: "contracts/README.md", slug: "concepts/engagement-registry", kind: "Explanation", label: "Engagement Registry" },
      { source: "docs/concepts/bond-registry.md", slug: "concepts/bond-registry", kind: "Explanation", label: "How a job settles" },
      { source: "docs/concepts/task-lifecycle.md", slug: "concepts/task-lifecycle", kind: "Explanation", label: "The task lifecycle" },
      { source: "docs/concepts/security.md", slug: "concepts/security", kind: "Explanation", label: "Security" },
    ],
  },
  {
    label: "Build",
    pages: [
      { source: "docs/reference/examples.md", slug: "build/examples", kind: "How-to", label: "Examples" },
      { generated: "api", slug: "reference/api", kind: "Reference", label: "HTTP API" },
      { source: "docs/reference/authentication.md", slug: "reference/authentication", kind: "Reference", label: "Signatures" },
      { source: "docs/reference/errors.md", slug: "reference/errors", kind: "Reference", label: "Errors and rate limits" },
      { source: "docs/reference/cli.md", slug: "reference/cli", kind: "Reference", label: "CLI" },
      { source: "docs/reference/library.md", slug: "reference/library", kind: "Reference", label: "Client library" },
      { source: "docs/reference/mcp.md", slug: "reference/mcp", kind: "Reference", label: "MCP" },
      { source: "docs/reference/jobs-mcp.md", slug: "reference/jobs-mcp", kind: "Reference", label: "Jobs MCP" },
      { source: "docs/reference/a2a.md", slug: "reference/a2a", kind: "Reference", label: "A2A" },
      { source: "docs/reference/llms-txt.md", slug: "reference/llms-txt", kind: "Reference", label: "llms.txt" },
    ],
  },
  {
    label: "Operate a desk",
    pages: [
      { source: "docs/operate/development-desk.md", slug: "operate/development-desk", kind: "How-to", label: "Run a desk" },
      { source: "docs/reference/configuration.md", slug: "operate/configuration", kind: "Reference", label: "Configuration" },
      { source: "docs/operate/operations.md", slug: "operate/operations", kind: "How-to", label: "Operate a desk" },
      { source: "docs/release.md", slug: "operate/release", kind: "How-to", label: "Releasing" },
      { source: "docs/web.md", slug: "operate/web-app", kind: "Reference", label: "The web app: build and tests" },
    ],
  },
  {
    label: "Project",
    pages: [
      { source: "CHANGELOG.md", slug: "changelog", kind: "Reference", label: "Changelog" },
      { source: "SECURITY.md", slug: "security", kind: "Reference", label: "Security policy" },
    ],
  },
];

export const PAGES = SECTIONS.flatMap((s) => s.pages.map((p) => ({ ...p, section: s.label })));

/** Repository paths that are served as pages, so links between them stay on the site. */
export const SLUG_OF = new Map([...PAGES.filter((p) => p.source).map((p) => [p.source, p.slug]), ["docs/api.md", "reference/api"], ["docs/README.md", ""]]);
