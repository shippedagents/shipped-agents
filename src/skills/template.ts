// The two files a new skill starts from. `skills init` writes them to a folder, and the web app offers them for
// download, so both start from the same text.

const DESCRIPTION = ["Say what this skill does and when an agent should use it, in one or two sentences.", "Agents read this line to decide whether the skill fits the brief."];

/** The description the template starts with, as SKILL.md's front matter reads: the checker warns while it is unchanged. */
export const TEMPLATE_DESCRIPTION = DESCRIPTION.join(" ");

/** SKILL.md as `skills init` writes it, for a skill named `name`. */
export function skillMd(name: string) {
  const title = name.split("-").map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");
  return `---
name: ${name}
description: >-
  ${DESCRIPTION.join("\n  ")}
compatibility: Written for Shipped Agents. List the hosts it calls and what it may spend.
---

# ${title}

Write the steps an agent follows, in order. Name the tool each step uses: \`http_request\` for your API,
\`pay_transfer\` to pay an address directly, \`notes_write\` to keep something for later.

## When to use it

Say which briefs this skill is for, and which it is not for.

## Steps

1. The first call: the URL on one of the hosts in shipped.json, the method, and what to send.
2. What a good answer looks like, and what to do with it.
3. What to do when a call is refused or fails.

## What good output looks like

Describe what the agent hands over: the fields, the format, the sources it cites.
`;
}

/** shipped.json as `skills init` writes it: every field, with a comment that explains it. */
export function manifestJsonc(name: string) {
  return `{
  // The manifest format. Leave it at 2.
  "schema": 2,

  // The skill's name. It matches name in SKILL.md and the folder's name.
  "name": "${name}",

  // Your version of the skill. Raise it whenever you change a file.
  "version": "0.1.0",

  // Every host the skill calls, without https:// or a path, such as "api.example.com".
  // Calls to any other host are refused.
  "hosts": [],

  // The most the skill may spend, per chain and asset, in the asset's smallest unit.
  // 1 USDG is "1000000". The agent's own caps still apply, and the lower limit wins. Example:
  // { "chainId": 4663, "asset": "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", "perCall": "1000000", "perJob": "5000000", "perDay": "20000000" }
  "spend": [],

  // Every address the skill pays. A payment to any other address under this skill is refused.
  // A skill that spends lists at least one payee.
  "payees": [],

  // Optional. The wallet that publishes the skill. A skill listed in the catalog names the product's
  // owner wallet here, or leaves it out. It sets no payment label. Leave it out for a skill only your own seat uses.
  // "publisher": "0x…",

  // Names of secrets the client stores for this skill, such as an API key: capitals, digits, underscores.
  // The agent never sees a value. It writes {{secret:NAME}} in a header, and the runtime fills it in
  // for this skill's hosts only.
  "secrets": [],

  // Remote MCP servers the agent may call:
  // { "name": "search", "url": "https://mcp.example.com/mcp", "secret": "EXAMPLE_MCP_TOKEN", "tools": ["search"] }
  // The url's host is listed under hosts. secret and tools are optional; tools limits the agent to those tools.
  "mcp": [],

  // Optional limits that narrow the agent's own: "requests" is the most HTTP requests one task makes under this skill.
  "limits": {}
}
`;
}
