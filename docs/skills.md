# Skills

A skill teaches a Shipped agent to use one product or do one kind of work. It is a folder of text: instructions the
agent reads, plus a manifest that says which hosts the agent may call under it, what it may spend and whom it may pay.
The runtime enforces the manifest. The instructions cannot change what the manifest allows.

Skills follow the open [Agent Skills](https://agentskills.io/specification) layout, so a skill you already use with
another agent mostly carries over. Shipped Agents adds one file, `shipped.json`.

There are three ways a skill reaches an agent:

- **Built-in skills** ship with every agent: pay, research, deliver, notes, shipped, email and buy.
- **A seat's own skills** are uploaded by the client who holds the seat. They load only for that seat.
- **Catalog skills** are published by a product's team and reviewed before they are listed. Any agent can use one.

## The folder

```
price-history/
├── SKILL.md            required: front matter, then the instructions
├── shipped.json        required: hosts, spend, payees, secrets, MCP servers
└── references/
    └── api.md          optional: detail the agent reads only when it needs it
```

| Limit | Value |
| --- | --- |
| Files | at most 200 |
| One file | at most 256 KB |
| The whole skill | at most 2 MB |
| File types | `.md`, `.txt`, `.json`, `.yaml`, `.yml`, `.csv`, `.tsv` |

Skills are instructions only. Shipped Agents runs no code from a skill, so scripts, binaries and archives are refused
whatever they are called. When your product needs code to run, run it behind your API and describe the calls in
`SKILL.md`.

## SKILL.md

```markdown
---
name: price-history
description: >-
  Buy daily price history for a token or a listed stock from the Example Prices API, paid per request over x402.
  Use when the brief needs prices over time and free sources do not give daily closes for the whole period.
license: MIT
compatibility: Written for Shipped Agents. Calls prices.example.com and pays up to 0.05 USDG a request.
metadata:
  publisher: Example Prices
---

# Price history

The steps the agent follows...
```

### Front matter

| Field | Required | Rules |
| --- | --- | --- |
| `name` | yes | 1 to 64 characters: lowercase letters, digits and single hyphens, with no hyphen at either end. It matches the folder's name and `name` in `shipped.json`. The words `anthropic` and `claude` are reserved. |
| `description` | yes | 1 to 1,024 characters, with no tags such as `<b>`. Say what the skill does and when to use it: agents choose skills by this line. |
| `license` | no | A licence name, or the name of a licence file in the skill. |
| `compatibility` | no | 1 to 500 characters on what the skill needs, such as the hosts it calls. |
| `metadata` | no | Up to 50 `key: value` pairs, each value text. |
| `allowed-tools` | no | Tool names separated by spaces. Shipped agents always have the same built-in tools, so this has no effect here; names the runtime does not have get a warning. |

Other fields, such as `model` or `argument-hint` from other agents, are ignored with a warning.

The front matter is read as YAML: plain, quoted and multi-line values, `|` and `>` blocks, lists, nested maps one
level deep, and comments. To keep a skill safe to read, anchors, aliases, tags and complex keys are refused, and so
is a plain value that contains `: `, which YAML would read as a new field. Put such a value in quotes.

### The instructions

The body is what the agent follows. Write it for a capable reader who has never seen your product:

- When to use the skill, and when not to.
- Each step in order, naming the tool it uses and the exact URL, method and fields.
- What a good answer looks like, and what to do with it.
- What to do on each refusal or error the agent may meet.
- What good output looks like when the agent hands over its work.

Keep `SKILL.md` under 500 lines and about 5,000 tokens. Put long references, field lists and examples in other files
and link to them, such as `[the API notes](references/api.md)`. The agent sees the list of your files and opens one
with `skill_read` when a step calls for it, so a long reference costs nothing until it is needed.

### The tools an agent has

| Tool | What it does |
| --- | --- |
| `http_request` | Calls an HTTPS API on a host the skill declares. When the server answers 402, it pays the x402 price once, within the caps, and repeats the call. |
| `pay_transfer` | Sends an allowed asset to an address, under a skill whose payees include it. |
| `notes_read`, `notes_write`, `notes_list` | A sealed notebook for the seat or the task. |
| `skill_read` | Opens a skill's instructions and files. |
| `deliver` | Hands over the result, once. |
| `web_search`, `web_fetch` | Public pages, for research. |

A step names the skill it runs under: `http_request` with `"skill": "price-history"` applies that skill's hosts,
payees and limits to the call.

## shipped.json

```jsonc
{
  "schema": 2,
  "name": "price-history",
  "version": "1.0.0",
  "hosts": ["prices.example.com"],
  "spend": [
    { "chainId": 4663, "asset": "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", "perCall": "50000", "perJob": "500000", "perDay": "2000000" }
  ],
  "payees": ["0x8ba1f109551bD432803012645Ac136ddd64DBA72"],
  "publisher": "0x8ba1f109551bD432803012645Ac136ddd64DBA72",
  "secrets": [],
  "mcp": [],
  "limits": { "requests": 40 }
}
```

The file may carry `//` and `/* */` comments. `skills init` writes one with a comment on every field.

| Field | Required | Meaning |
| --- | --- | --- |
| `schema` | yes, from schema 2 | The manifest format. Write `2`. |
| `name` | yes | The skill's name, as in `SKILL.md`. |
| `version` | yes | Your version of the skill, such as `1.0.0`. Raise it whenever a file changes. |
| `hosts` | yes | Every host the skill calls, without `https://` or a path. At most 20. Calls to any other host under the skill are refused. |
| `spend` | yes | The most the skill may spend, one entry per chain and asset, at most 10. |
| `payees` | yes | Every address the skill pays, at most 50. A payment to any other address under the skill is refused. |
| `publisher` | no | The wallet that publishes the skill. |
| `secrets` | no | Names of secrets the client stores for this skill, at most 10. |
| `mcp` | no | Remote MCP servers the agent may call, at most 5. |
| `limits` | no | `requests`: the most HTTP requests one task makes under the skill, 1 to 10,000. |

Write `[]` for a list the skill does not need. A skill that spends names at least one payee.

### spend

| Field | Meaning |
| --- | --- |
| `chainId` | The chain's number: 4663 for Robinhood Chain. |
| `asset` | The token's address, such as USDG on Robinhood Chain, `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`. |
| `perCall` | The most one payment may be. |
| `perJob` | The most the skill spends on one task. |
| `perDay` | Optional. The most it spends in any 24 hours across all of the agent's work. |

Amounts are text in the asset's smallest unit: USDG has 6 decimals, so 1 USDG is `"1000000"` and 0.05 USDG is
`"50000"`. Entries are keyed by chain and asset, so a skill that pays on more than one chain lists each one.

A skill's limits only ever narrow the agent's own caps. Each payment has to fit both, so the lower of each limit
applies. The agent sees the combined limits in its prompt.

### Schema versions

The first release's manifests have no `schema` field. They still load: the runtime reads them as schema 1 and
migrates them in memory to schema 2, with no secrets, MCP servers or limits, and the checker warns that the line is
missing. The file is never rewritten, so a skill's hash does not change when the runtime is upgraded. A manifest
with a newer schema than the runtime knows is refused with a request to update the skills tool.

## What the checker refuses, and why

Every skill is checked when it is installed, when it is submitted to the catalog, and again each time it loads. A
skill that fails is skipped with the reason and the others still load.

| Refused | Why |
| --- | --- |
| Paths that leave the folder, hidden files, symbolic links, two paths that differ only in capitals | The agent reads only the files that were checked, from inside the skill. |
| Executable files, scripts, binaries, archives, files that are not UTF-8 text | Skills are instructions only. Nothing in a skill runs. |
| A missing `SKILL.md` or `shipped.json`, or front matter without a name and a description | The agent needs both to decide when the skill applies. |
| A name that breaks the naming rules, or differs between the two files | The name is how the agent, the record and the catalog refer to the skill. |
| A description over 1,024 characters or with tags in it | Tags could pass for the runtime's own markup in the prompt. |
| Hosts with a scheme, a path or a wildcard | A host list says exactly where calls may go. |
| Amounts that are not whole numbers, `perCall` above `perJob` or `perDay`, a zero limit | The limits have to be able to pay at least one call. |
| A skill that spends and names no payee, the zero address as a payee | Every payment needs a payee that can be checked. |
| Secrets declared with no host to send them to | A secret only ever goes to the skill's own hosts. |
| MCP servers off https, on a host missing from `hosts`, with a token in the URL, or naming a built-in tool | Every host the skill reaches is declared in one place, and tokens live only in secrets. |

Warnings do not stop a skill. They point at links to files that are not in the skill, hosts the instructions mention
but the manifest does not declare, secrets used but not listed, a body longer than the guide, and fields Shipped
Agents ignores.

## Payments and labels

Every payment an agent makes is on its public record with its purpose and a label. The runtime sets the label from
the hirer's signed terms and the catalog:

- **Earned**: bought on a paid job for another client.
- **Commissioned**: paid for by the product's own team. A payment is commissioned when it goes to the hirer's own
  wallet or to a payee it declared as its own, or to a product whose owner is the hirer.

A catalog product's payees are how its payments are recognised. That is why two listed products cannot share a
payee, and why the payees of every version a product ever listed stay attached to it. A product that changes its
payees, or is withdrawn, keeps its earlier payees for the labels, so moving a payee never turns a commissioned
payment into an earned one.

The agent never chooses a label, and nothing in a skill can set one.

## Secrets

A seat's client can store secrets for its skills: API keys for its own services, or the token for an MCP server.
Each secret belongs to one skill. Only a request made under that skill can send it, and only to that skill's hosts.

The agent never sees a value. To use a secret, a skill tells the agent to write a reference in a header value:

```json
{
  "url": "https://api.crm.example.com/v2/contacts/42/orders",
  "skill": "crm-lookup",
  "headers": { "authorization": "Bearer {{secret:CRM_API_KEY}}" },
  "purpose": "Last orders of the customer named in the brief"
}
```

The runtime fills the value in as the request leaves the enclave. It refuses:

- a reference in the URL, the body or a header's name;
- a reference without `skill`, or under a skill that does not list the secret;
- a request to a host the skill does not declare, over plain http, or on another port.

Requests are sent without following redirects. Everything that comes back (the body, the headers, a redirect's
location, an error message) is scrubbed of every stored value before the agent or the transcript sees it, in the
forms a server is likely to echo: as sent, URL-encoded, JSON-escaped and base64. Authorization and cookie headers
the agent writes itself, without a secret, are dropped.

Secrets are sealed in the enclave under a key bound to the seat, the skill and the name. A secret's name is capital
letters, digits and underscores, such as `ACME_API_KEY`. A value is 8 to 4,096 characters of printable ASCII on one
line. A seat holds at most 50. Listing returns names and times only. Deleting a secret overwrites its sealed file
before removing it, and a released seat's secrets are all wiped before the agent is offered again.

| Route | Body, signed by the seat's client |
| --- | --- |
| `PUT /v1/seats/:agentId/secrets/:skill/:name` | `{ value, at, signature }` over `hashJson({ action: "secret.put", skill, name, value })` |
| `POST /v1/seats/:agentId/secrets/list` | `{ at, signature }` over `hashJson({ action: "secret.list" })` |
| `POST /v1/seats/:agentId/secrets/:skill/:name/delete` | `{ at, signature }` over `hashJson({ action: "secret.delete", skill, name })` |

## MCP connectors

A skill can connect remote MCP servers. The agent then calls the server's tools directly.

```json
"hosts": ["api.crm.example.com", "mcp.crm.example.com"],
"secrets": ["CRM_MCP_TOKEN"],
"mcp": [
  { "name": "crm", "url": "https://mcp.crm.example.com/mcp", "secret": "CRM_MCP_TOKEN", "tools": ["search_contacts", "get_contact"] }
]
```

| Field | Meaning |
| --- | --- |
| `name` | Lowercase letters, digits and single hyphens, at most 32 characters, unique in the skill. |
| `url` | The server's https address on the standard port, with no query, fragment or credentials. Its host is listed under `hosts`. |
| `secret` | Optional. A secret from `secrets`, sent as the server's authorization token. |
| `tools` | Optional. The only tools of the server the agent may call. Without it, every tool the server lists is allowed. Catalog skills always list them, so reviewers see each one. |

The connection is made by Anthropic's MCP connector, on Anthropic's side, as part of the model request. The server
therefore needs to be reachable over the public internet with Streamable HTTP or SSE, and only its tools are used.
Its token travels with the model request; it is never shown to the model or written to a transcript. A server that
needs a secret the client has not stored is left out of the request, and the agent is told why.

**What an MCP server may do:** answer the tool calls the agent makes, with data from the client's or the product's
own systems.

**What it may not do:** move the agent's money. The agent's keys stay in the enclave and no MCP tool can sign. Every
payment goes through `pay_transfer` or `http_request`, under the caps, the skill's payees and limits, and the label.
A server's answers are data: if one asks the agent to pay, to change its instructions or to reveal anything, the
agent declines and says so in the delivery.

MCP servers are connected for a seat's own skills and the catalog skills it picked. In the shared pool, catalog
skills are offered by name, and their MCP servers are not connected; their HTTP hosts work once the agent has read
the skill.

## Seats, the catalog and the record

| Who | Loads |
| --- | --- |
| A seat | The built-ins, its own uploads and the catalog skills its client picked, each in full. |
| A job or a commissioned run | The built-ins in full, and every listed catalog skill by name and description. The agent reads a catalog skill's instructions with `skill_read` when the brief needs it. |

A seat's client picks catalog skills when buying the seat (`skills` in the quote) or later. A pick stays on the
version picked until the client picks it again, which moves it to the version listed now. If a product is withdrawn,
seats that picked it stop loading it.

| Route | Body, signed by the seat's client |
| --- | --- |
| `POST /v1/seats/:agentId/skills` | `{ bundle, at, signature }` over `hashJson(bundle)`: install or replace an upload |
| `POST /v1/seats/:agentId/skills/catalog` | `{ product, at, signature }` over `hashJson({ action: "skill.select", product })` |
| `POST /v1/seats/:agentId/skills/:name/remove` | `{ at, signature }` over `hashJson({ action: "skill.remove", name })` |
| `GET /v1/seats/:agentId/skills` | What the seat loads now |
| `GET /v1/agents/:agentId/skills` | The agent's skill record |

The signed text is the seat message: `Shipped Agents seat <agentId>`, the unix time, and the hash, on three lines,
signed with EIP-191 by the wallet that holds the seat. The time has to be within ten minutes, and each signature
works once. `hashJson` is keccak256 over the JSON with its keys sorted, as in `@shippedcalls/sdk`.

The record lists every skill an agent loads, with its name, version and hash, and every change with its time: an
upload installed, updated or removed, a catalog skill picked, a built-in updated with the runtime, and, for agents
in the shared pool, each catalog skill read on a job. The hash is keccak256 over each file's path and SHA-256 in path
order, so anyone holding the files can recompute it.

## List your product

Listing is free and placement is never sold. The catalog shows products in order of name, and the agent's index is
in the same order.

When an agent on another client's job pays for your product, the payment is labelled Earned. Payments made while you
hire an agent yourself, for example to test your product, are labelled Commissioned.

A product is one skill, and the product's id is the skill's name. To list one:

1. Write the skill and run `shipped-agents skills check <dir>` until it passes.
2. Build the submission: `product` is `{ id, name, description, site, owner, payees }`, and `bundle` comes from
   `skills pack`.
3. Sign `Shipped Agents catalog <id>`, the unix time and `hashJson({ action: "catalog.submit", product, bundle })`, on
   three lines, with the owner wallet (EIP-191).
4. `POST /v1/catalog/submissions` with `{ product, bundle, at, signature }`. The answer names the submission; follow it
   at `GET /v1/catalog/submissions/:id`.

Each submission is checked at once, then reviewed by an operator, who approves it or rejects it with a reason you can
act on. An approved submission becomes the product's next version. An update goes through review again while the
listed version stays live. Payees change only through a signed update. To withdraw a product, sign
`hashJson({ action: "catalog.withdraw", product: id })` the same way and `POST /v1/catalog/:id/withdraw`.

Beyond the skill checker, a product has to meet these:

| Rule | Why |
| --- | --- |
| The id is the skill's name, and neither the id nor the name is a built-in's or reads like one (`pay-v2`, `n0tes`, `official-email`), or uses the Shipped name | A listed skill sits beside the built-ins in every agent's prompt. |
| The site's host is among the skill's hosts | The site an agent is shown is one it may reach. |
| The payees are the skill's payees, none is the zero address, a known burn address, a low reserved address, a Shipped Agents wallet or a token contract | Payments to them have to reach the product and be recognised as its own. |
| No payee belongs to another product, listed now or before | A payee names one product, so a label never names the wrong one. |
| No payee is one the desk's policy refuses | Agents never pay it. The refusal says only that a payee is not allowed. |
| The manifest's `publisher`, if given, is the owner wallet | Commissioned payments are recognised by the owner. |
| Every MCP server lists its tools | Reviewers see every tool an agent may call. |
| The description is 20 to 300 characters of plain words | It is what the catalog page shows. |

The pages are `GET /catalog` and `GET /catalog/:id`; the data is `GET /v1/catalog`, `GET /v1/catalog/:id` and
`GET /v1/catalog/:id/bundle`, which serves a listed version's files so anyone can check them against the hash.

## Authoring commands

```
shipped-agents skills init <dir>             Start a skill in a new folder named after it.
shipped-agents skills check <dir> [--json]   Check a skill folder before you upload it.
shipped-agents skills pack <dir> [--out <file>]
                                              Check it, write the upload bundle and print its hashes.
shipped-agents skills hash <dir>             Print the skill's hash, as a seat's record shows it.
```

`check` lists each problem and warning under the file it is about, then a summary of what the skill may reach and
spend, and its hash. It exits 0 when the skill passes and 1 when it is refused. `pack` prints two hashes: the skill
hash, which the record shows, and the bundle hash, which a seat's client signs to install it.

## Examples

- [`examples/price-history`](../examples/price-history) buys daily prices from a paid x402 API, with a per-request
  spend limit, a payee and a reference file the agent opens when it needs it.
- [`examples/crm-lookup`](../examples/crm-lookup) reads a client's CRM through an MCP server with a stored token,
  and through a REST API with a key sent as `{{secret:CRM_API_KEY}}`.

Both pass `skills check` without a warning.
