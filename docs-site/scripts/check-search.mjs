// Checks that a search on the built site leads with the page a reader is looking for. It loads Pagefind's own index
// and code from dist/pagefind, gives it the ranking the site's search box passes it, and runs each query as the search
// box does, so a change to the pages or to the search settings that sends a reader elsewhere fails the build.
//
// The build runs it after check-site. It needs only Node.
//
//   node scripts/check-search.mjs        exit 1 when a query leads with another page
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DIST = join(import.meta.dirname, "..", "dist");

/** Each query, the page its first result has to be and, where it matters, a section that result has to list. */
const LEADS = [
  { query: "install", page: "/tutorials/development-desk/", section: "#requirements-and-what-to-install" },
  { query: "requirements", page: "/tutorials/development-desk/", section: "#requirements-and-what-to-install" },
  { query: "price", page: "/ways-to-buy/", section: "#prices-and-costs" },
  { query: "cost", page: "/ways-to-buy/", section: "#prices-and-costs" },
  { query: "agent fails", page: "/hire/payments/", section: "#when-the-agent-fails" },
  { query: "bulk hire", page: "/hire/seat/" },
  { query: "hire a team", page: "/hire/seat/" },
  { query: "team-wide cap", page: "/hire/seat/", section: "#bulk-hiring-team-caps-and-the-dashboard" },
  { query: "team dashboard", page: "/hire/seat/", section: "#bulk-hiring-team-caps-and-the-dashboard" },
  { query: "message without signing", page: "/hire/seat/", section: "#bulk-hiring-team-caps-and-the-dashboard" },
  { query: "privacy", page: "/hire/privacy/" },
  { query: "refund", page: "/hire/payments/" },
];

if (!existsSync(join(DIST, "pagefind", "pagefind.js"))) {
  console.log("check-search: there is no search index in dist/pagefind; build the site first (npm run build).");
  process.exit(1);
}

/** The ranking the search box passes Pagefind, read from the built script, since Starlight fills in its own defaults. */
function ranking() {
  const dir = join(DIST, "_astro");
  for (const file of readdirSync(dir).filter((f) => f.startsWith("Search") && f.endsWith(".js"))) {
    const literal = /ranking:(\{(?:[^{}]|\{[^{}]*\})*\})/.exec(readFileSync(join(dir, file), "utf8"))?.[1];
    if (literal) return JSON.parse(literal.replace(/([{,])(\w+):/g, '$1"$2":').replace(/:\./g, ":0."));
  }
  console.log("check-search: the search box's ranking is not in dist/_astro; the site's search settings did not build.");
  process.exit(1);
}

// Pagefind fetches its index next to its own script; in Node that is a file: URL, which fetch does not read.
const fetchUrl = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  return url.protocol === "file:" ? new Response(readFileSync(fileURLToPath(url))) : fetchUrl(input, init);
};

const pagefind = await import(pathToFileURL(join(DIST, "pagefind", "pagefind.js")).href);
// baseUrl "/" gives results as site paths, as the search box shows them, instead of paths under dist/.
await pagefind.options({ baseUrl: "/", ranking: ranking() });
await pagefind.init();

const problems = [];
const found = [];
for (const lead of LEADS) {
  const { results } = await pagefind.search(lead.query);
  const top = await results[0]?.data();
  const page = top?.url ?? "nothing";
  const sections = (top?.sub_results ?? []).map((s) => s.url.slice(page.length));
  found.push(`"${lead.query}" ${page}${lead.section ?? ""}`);
  if (page !== lead.page) problems.push(`"${lead.query}" leads with ${page}, not ${lead.page}.`);
  else if (lead.section && !sections.includes(lead.section)) problems.push(`"${lead.query}" leads with ${page} without its section ${lead.section}.`);
}

if (problems.length) {
  console.log(`check-search: ${problems.length} ${problems.length === 1 ? "query leads" : "queries lead"} elsewhere:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  process.exit(1);
}
console.log(`check-search: ${LEADS.length} queries lead with their page: ${found.join(", ")}.`);
