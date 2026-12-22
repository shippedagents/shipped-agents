# Skills

A skill teaches a Shipped agent to use one product or do one kind of work. It is a folder of text: instructions the
agent reads, plus a manifest that says which hosts the agent may call under it, what it may spend and whom it may pay.
The runtime enforces the manifest, and the instructions cannot change what the manifest allows.

Skills follow the open [Agent Skills](https://agentskills.io/specification) layout, so a skill you already use with
another agent mostly carries over. Shipped Agents adds one file, `shipped.json`. [Write your first
skill](tutorials/first-skill.md) builds one from an empty folder.

A skill reaches an agent in one of three ways:

- **Built-in skills** ship with every agent: `pay`, `research`, `deliver`, `notes`, `shipped`, `email` and `buy`, in
  the repository's [skills](../skills) folder.
- **A seat's own skills** are uploaded by the client who holds the seat and load only for that seat ([Skills and
  secrets on a seat](hire/seat-skills.md)).
- **Catalog skills** are published by a product's team and reviewed before they are listed ([List your
  product](products/list.md)).

## The folder

```text
price-history/
├── SKILL.md            required: front matter, then the instructions
├── shipped.json        required: hosts, spend, payees, secrets, MCP servers, limits
└── references/
    └── api.md          optional: detail the agent reads only when it needs it
```

| Limit | Value |
| --- | --- |
| Files | At most 200 |
| One file | At most 256 KB |
| The whole skill | At most 2 MB |
| File types | `.md`, `.txt`, `.json`, `.yaml`, `.yml`, `.csv`, `.tsv` |
| Paths | Inside the folder, in normal form, no part starting with a dot, unique without regard to capitals, at most 512 characters |

Skills are instructions only. Shipped Agents runs no code from a skill, so scripts, binaries and archives are refused
whatever they are called, and so is any file with its executable bit set. When your product needs code to run, run
it behind your API and describe the calls in `SKILL.md`.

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
| `name` | yes | 1 to 64 characters: lowercase letters, digits and single hyphens, with no hyphen at either end. The same as `name` in `shipped.json`. `anthropic` and `claude` cannot be words of it. The desk reserves `shipped-grok` for [Grok QA](hire/seat-skills.md#test-a-site-with-grok). |
| `description` | yes | 1 to 1,024 characters, with no tags such as `<b>`. Say what the skill does and when to use it: agents choose skills by this line. |
| `license` | no | 1 to 500 characters: a licence name, or the name of a licence file in the skill. |
| `compatibility` | no | 1 to 500 characters on what the skill needs, such as the hosts it calls. |
| `metadata` | no | Up to 50 `key: value` lines indented under `metadata:`. Keys up to 64 characters, values text up to 1,024. |
| `allowed-tools` | no | Tool names separated by spaces. Shipped agents always have the same built-in tools, so it has no effect here; a name the runtime does not have gets a warning. |

Any other field, such as `model` or `argument-hint` from other agents, is ignored with a warning. Name the folder after
`name`: `skills check` warns when they differ, and the skill is installed under `name` either way.

The front matter is read as a small part of YAML: plain, quoted and multi-line values, `|` and `>` blocks, lists
(block or `[ ]`), maps, one level of `{ }` map, and comments, at most four levels deep and 16 KB in all. Every value is
read as text, so `version: 1.0` is `"1.0"`. Anchors, aliases, tags, directives and complex keys are refused with the
line number, as is a value that starts with `@` or a backtick, a tab used for indenting, and a plain value that
contains `: `, which YAML would read as a new field. Put such values in quotes.

### The instructions

Everything after the front matter is what the agent follows, and it cannot be empty. Write it for a capable reader
who has never seen your product:

- When to use the skill, and when not to.
- Each step in order, naming the tool it uses and the exact URL, method and fields.
- What a good answer to each call looks like, and what to do with it.
- What to do on each refusal or error the agent may meet.
- What good output looks like when the agent hands over its work.

Keep `SKILL.md` under 500 lines and about 5,000 tokens (the checker counts a token as four characters); longer bodies
get a warning. Put long references, field lists and examples in other files and link to them, such as `[the API
notes](references/api.md)`. The agent sees the list of your files and opens one with `skill_read` when a step calls
for it, so a long reference costs nothing until it is needed.

### The tools an agent has

| Tool | What it does |
| --- | --- |
| `http_request` | Calls an HTTPS API on a host an active skill declares (on a commissioned run, also the product's own site). When the server answers 402, it pays the x402 offer once, within the caps and `maxPay`, and repeats the call. Its answer lists what the 402 asked (each offer's amount, token, payee, network and window), paid or not, and a 402 it did not pay comes back as the seller sent it, a payment waiting for funds included. An offer that allows an authorization longer than 900 seconds is signed for 900. Redirects are not followed; an HTML page comes without its scripts, styles, inline SVG and comments, and bodies over 100,000 characters are cut off. |
| `pay_transfer` | Sends an allowed asset to an address as an on-chain transfer, waiting for it to be mined. |
| `wallet_status` | The wallet's balances and what is left under every cap, every skill's limits and, on a seat, the month's allowance. |
| `time_left` | The deadline, when the run is cut off, and the turns and tokens left. |
| `job_status`, `job_evidence` | Read a Shipped job; post interim evidence on the task's own job, at most five times. |
| `shipped_record` | A wallet's public record on Shipped, to judge a payee or a seller. |
| `notes_read`, `notes_write`, `notes_list` | A sealed notebook for the seat or the task. |
| `skill_read` | Opens a skill's instructions or one of its files, in pages of 40,000 characters. `"catalog"` lists every listed product. |
| `deliver` | Hands over the result, once. On a commissioned run the report is first checked against the run's record: every address, status, amount, token, network and payee it states, and every line it quotes, has to be there, and nothing of the agent's own setup may be. A report that fails goes back once with the list; the second is taken, with the list kept beside it. |
| `web_search`, `web_fetch` | Public pages, for research. The task's record keeps what a fetch returned, cut at 100,000 characters, and a search's results by address and title: their text reaches the model encrypted and is not available to the desk. |
| `email_send`, `email_reply`, `email_threads`, `email_read` | A seat's mail, on a desk that has mail. |
| `buy_card`, `card_status` | Prepaid cards for one stated purchase, on a desk that sells them. |
| `sign_typed_data` | Signs EIP-712 typed data with the agent's own wallet, on a desk that lists signing domains in `SA_SIGN_DOMAINS`. |
| `sign_pinned_message` | In a private job from a payer `SA_PINNED_SIGNING` names, the one message that setting pins, in place of `sign_typed_data`. Its signature goes only to the pinned hosts, and the agent never sees it ([Sign a pinned message](operate/operations.md#sign-a-pinned-message)). |

`sign_typed_data` is for a service that takes a signed message, such as a forecast posted to a skill's MCP server. A
task has it only when an active skill declares a domain under `sign` and the desk lists the same domain in
`SA_SIGN_DOMAINS`. It signs only under such a domain, matched exactly on its name, version and salt, and only the
message types the desk pins for it, with exactly their fields. It returns the 65-byte signature, the signer's address
and the EIP-712 digest. It refuses a domain with `chainId`, `verifyingContract` or any other field, so no contract that
binds its domain to a chain or an address, as EIP-2612 permits, EIP-3009 transfer authorizations, Permit2, Safe
transactions and orders do, accepts what it signs. It refuses a plain message (`personal_sign`), a raw hash, another
message type, and a message that does not match its types field for field. Give integers past 2^53 as decimal
strings. The task's record keeps every call and its result, with the domain, the primary type and the digest. A
signature is not a payment: it is never labelled and never counts against a cap.

The model reads at most 120,000 characters of one tool result. A longer one keeps its first 118,000 and last 2,000
characters, with a line between saying how much was cut and to ask for less at a time; the transcript keeps the whole
result.

An `http_request` to a host an active skill declares runs under that skill, whether or not the step names it: the
skill's payees, spending limits, request limit and secrets apply. When several active skills declare the host, the call
is refused with `skill_needed` until it names one, so write the skill's name into every step that calls, as
`"skill": "price-history"`. The request limit counts every request of the task, across restarts and resumed runs. A
`pay_transfer` that names a skill has to go to one of the skill's payees and fit its spending limits; one that names no
skill is held to the agent's own caps only.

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

The file may carry `//` and `/* */` comments. `skills init` writes one with a comment on every field. A field the
format does not have is refused.

| Field | Required | Meaning |
| --- | --- | --- |
| `schema` | yes, from schema 2 | The manifest format. Write `2`. |
| `name` | yes | The skill's name, as in `SKILL.md`. |
| `version` | yes | Your version of the skill: starts with a digit, then up to 31 letters, digits, dots, `+` and `-`, such as `1.0.0`. Raise it whenever a file changes. |
| `hosts` | yes | Every host the skill calls, as a bare public host name without `https://`, a path, a port or a wildcard. At most 20, each once. A call under the skill to any other host is refused. |
| `spend` | yes | The most the skill may spend, one entry per chain and asset, at most 10. |
| `payees` | yes | Every address the skill pays, at most 50, each once, never the zero address. A payment under the skill to any other address is refused. |
| `publisher` | no | The wallet that publishes the skill. For a catalog product it has to be the product's owner wallet. It sets no label by itself. |
| `secrets` | no | Names of secrets the seat's client stores for this skill, at most 10: capital letters, digits and underscores, starting with a letter, at most 64 characters. |
| `mcp` | no | Remote MCP servers the agent may call, at most 5. |
| `limits` | no | `{ "requests": n }`: the most HTTP requests one task makes under the skill, 1 to 10,000. `requests` is the only limit. |
| `sign` | no | EIP-712 domains the skill signs typed data under ([sign](#sign)). |
| `trade` | no | Only in a skill that comes with Shipped Agents: the venues it trades and the mandate that attaches it ([trade](#trade)). |

Write `[]` for a list the skill does not need. A skill that spends names at least one payee, and a skill that names a
secret declares at least one host.

### spend

| Field | Meaning |
| --- | --- |
| `chainId` | The chain's number: 4663 for Robinhood Chain. |
| `asset` | The token's address, such as USDG on Robinhood Chain, `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`. |
| `perCall` | The most one payment may be. |
| `perJob` | The most the skill spends on one task. |
| `perDay` | Optional. The most it spends in any 24 hours across all of the agent's work. |

Amounts are text holding a whole number in the asset's smallest unit, up to 30 digits, never zero. USDG has 6
decimals, so 1 USDG is `"1000000"` and 0.05 USDG is `"50000"`. `perCall` cannot be above `perJob` or `perDay`. Each
chain and asset appears once, so a skill that pays on two chains lists each.

A skill's limits only ever narrow the agent's own caps. Each payment has to fit both, so the lower of each limit
applies, and the agent sees the combined limits in its prompt. An asset the agent's policy does not allow stays
unpayable whatever the skill declares. [The spend policy](concepts/spend-policy.md) lists the agent's caps.

### secrets and mcp

`secrets` names the keys a seat's client can store for the skill, such as `"CRM_API_KEY"`. The agent never sees a
value: it writes `{{secret:CRM_API_KEY}}` in a header, and the runtime fills it in on the way to the skill's own
hosts. `mcp` connects remote MCP servers:

| Field | Meaning |
| --- | --- |
| `name` | Lowercase letters, digits and single hyphens, at most 32 characters, unique in the skill. |
| `url` | The server's https address on the standard port, with no user name, password, query or fragment. Its host is listed under `hosts`. |
| `secret` | Optional. A name from `secrets`, sent as the server's authorization token. |
| `tools` | Optional. The only tools of the server the agent may call: 1 to 50 names of up to 64 letters, digits, `.`, `_` and `-`, none a built-in tool's name. Without it, every tool the server lists is allowed. A catalog product lists them. |

[MCP connectors and secrets by reference](products/connectors.md) covers how both work and what each may reach.

### sign

`sign` lists the EIP-712 domains the skill's steps sign typed data under, at most five, each exactly `name`, `version`
and `salt` (32 bytes in hex), as `{ "name": "Example Record", "version": "1", "salt": "0x…" }`. A domain with
`chainId`, `verifyingContract` or any other field is refused. The agent signs under a declared domain only on a desk that
lists it in `SA_SIGN_DOMAINS`, which also fixes the message types it signs there.

### trade

`trade` says that the skill trades a client's own account on a venue, and that a seat's trading mandate attaches it.
Only the built-in `trade` skill may declare it: an uploaded or catalog skill that does is refused with
`manifest-trade-runtime`. It names each venue with its networks and kinds of market, and lists exactly the mandate's
fields:

```json
"trade": {
  "venues": [{ "name": "hyperliquid", "networks": ["testnet", "mainnet"], "markets": ["perp", "spot", "outcome"] }],
  "mandate": ["markets", "maxPosition", "maxTotal", "maxLeverage", "maxLossDay", "maxLossMonth", "maxOrdersHour", "ends"]
}
```

The skill loads only on a seat whose current month's terms carry a mandate, with its tools, and never on a job or a
run. Every order it asks for goes through the desk's guard ([Trading on a seat](hire/trading.md)).

### Schema versions

A manifest with no `schema` field is schema 1, the first release's format. It still loads: the runtime converts it in
memory to schema 2, with no secrets, MCP servers or limits, and the checker warns that the line is missing. A schema 1 manifest that uses `secrets`, `mcp` or `limits` is refused until it adds `"schema": 2`. The file is
never rewritten, so a skill's hash does not change when the runtime is upgraded. A manifest with a newer schema than
the runtime knows is refused with a request to update the skills tool.

## What the checker refuses, and why

Every skill is checked when it is installed on a seat, when it is submitted to the catalog, and again each time it
loads. A skill that fails to load is skipped with the reason, and the others still load.

| Refused | Why |
| --- | --- |
| Paths that leave the folder or are not in normal form, hidden files and folders, symbolic links, two paths that differ only in capitals | The agent reads only the files that were checked, from inside the skill. |
| Executable files, scripts, binaries, archives, file types outside the list, files that are not UTF-8 text | Skills are instructions only. Nothing in a skill runs. |
| More than 200 files, a file over 256 KB, more than 2 MB in all | A skill stays small enough to read and check. |
| A missing `SKILL.md` or `shipped.json`, front matter without a name and a description, no instructions after it | The agent needs all of them to decide when the skill applies and what to do. |
| Front matter outside the YAML part described above, or a field with a value of the wrong shape | Nothing in the front matter expands or is guessed. |
| A name that breaks the naming rules, or differs between the two files | The name is how the agent, the record and the catalog refer to the skill. |
| A description over 1,024 characters or with tags in it | Tags could pass for the runtime's own markup in the prompt. |
| A field `shipped.json` does not have, a missing required field, a bad version | A misspelt field would otherwise be ignored without a word. |
| Hosts with a scheme, a path, a port or a wildcard, or listed twice | A host list says exactly where calls may go. |
| Amounts that are not whole numbers, a zero limit, `perCall` above `perJob` or `perDay`, an asset listed twice | The limits have to be able to pay at least one call, and each asset has one set of limits. |
| A skill that spends and names no payee, the zero address as a payee, a payee listed twice | Every payment needs a payee that can be checked. |
| Secrets with no host to send them to, or names that break the rules | A secret only ever goes to the skill's own hosts. |
| MCP servers off https, on a host missing from `hosts`, with credentials, a query or a port in the URL, using a secret the skill does not list, or naming a built-in tool | Every host the skill reaches is declared in one place, and tokens live only in secrets. |

Two refusals come only at install and submission, where the files are written: a skill named like a built-in skill,
and a file and a folder with the same path. A desk also refuses, at install and when it loads, a skill whose payees
include an address its policy refuses; the refusal says only "A payee is not allowed."

Warnings do not stop a skill. The checker warns about:

- links to files that are not in the skill;
- hosts the instructions mention but the manifest does not declare (calls to them would be refused);
- secrets the instructions use but the manifest does not list;
- a `SKILL.md` body over 500 lines or about 5,000 tokens;
- a folder named differently from the skill;
- `allowed-tools` names the runtime does not have;
- fields Shipped Agents ignores.

### Rule codes

Each finding names its file, the line where the checker knows it (a front matter field, a manifest field, a JSON or
YAML parse error, a link, a host or a secret the files mention), and the check that found it as a stable code in
`rule`. `skills check` lists the findings under each file in the order the checker finds them, each with its line
(`line 12:`) where the checker knows it; `--json` and the desk's refusals carry `rule` and `line` on each finding. The message text stays the one to read; the code is the one to match on.

<!-- generated:skill-rules -->

| Rule | Finding | What it checks |
| --- | --- | --- |
| `skill-file-count` | Problem | A skill has at most 200 files. |
| `path-not-normal` | Problem | Each path stays inside the skill's folder and is in normal form. |
| `path-too-long` | Problem | A path is at most 512 characters. |
| `path-hidden` | Problem | No hidden files or folders. |
| `path-duplicate` | Problem | No two paths that differ only in capitals. |
| `file-sealed` | Problem | On a seat, every file is one the desk sealed and can open. |
| `file-symlink` | Problem | No symbolic links. |
| `file-not-plain` | Problem | Only plain files. |
| `file-too-large` | Problem | A file is at most 256 KB. |
| `file-executable` | Problem | No file has its executable bit set. |
| `file-type` | Problem | Only .md, .txt, .json, .yaml, .yml, .csv and .tsv files. |
| `file-binary` | Problem | No file is a binary, a script or an archive, whatever its name. |
| `file-not-utf8` | Problem | Every file is UTF-8 text. |
| `skill-too-large` | Problem | A skill is at most 2 MB in all. |
| `skill-md-missing` | Problem | SKILL.md is at the top level. |
| `front-matter-missing` | Problem | SKILL.md starts with front matter. |
| `front-matter-yaml` | Problem | The front matter is YAML this checker reads. |
| `front-matter-required` | Problem | The front matter gives a name and a description. |
| `front-matter-name` | Problem | The name is a skill name: lowercase letters, digits and single hyphens. |
| `front-matter-name-markup` | Problem | The name holds no tags. |
| `front-matter-description-length` | Problem | The description is at most 1024 characters. |
| `front-matter-description-markup` | Problem | The description holds no tags. |
| `template-unedited` | Warning | The description is the skill's own, not the template's. |
| `front-matter-field-type` | Problem | license and compatibility are one line of text. |
| `front-matter-field-length` | Problem | license and compatibility are 1 to 500 characters. |
| `front-matter-metadata-shape` | Problem | metadata is a set of key: value lines. |
| `front-matter-metadata-count` | Problem | metadata has at most 50 entries. |
| `front-matter-metadata-type` | Problem | Each metadata value is text. |
| `front-matter-metadata-size` | Problem | metadata keys are at most 64 characters and values at most 1024. |
| `front-matter-allowed-tools` | Problem | allowed-tools is a list of tool names. |
| `front-matter-allowed-tools-unknown` | Warning | allowed-tools names only tools Shipped Agents has. |
| `front-matter-ignored` | Warning | The front matter holds only the fields Shipped Agents reads. |
| `body-empty` | Problem | SKILL.md has instructions after its front matter. |
| `body-lines` | Warning | SKILL.md is under 500 lines. |
| `body-tokens` | Warning | SKILL.md is under about 5,000 tokens. |
| `folder-name` | Warning | The folder is named after the skill. |
| `manifest-missing` | Problem | shipped.json is at the top level. |
| `manifest-json` | Problem | shipped.json is valid JSON, comments allowed. |
| `manifest-name-mismatch` | Problem | shipped.json and SKILL.md give the same name. |
| `manifest-not-object` | Problem | The manifest is a JSON object. |
| `manifest-schema` | Problem | schema is a whole number. |
| `manifest-schema-newer` | Problem | schema is one this version reads. |
| `manifest-schema-old` | Warning | The manifest is in the current schema. |
| `manifest-needs-schema` | Problem | Fields of the current schema come with schema 2. |
| `manifest-unknown-field` | Problem | Every field is a manifest field. |
| `manifest-name` | Problem | name is given, as text, and is a skill name. |
| `manifest-version` | Problem | version is given, as text, and is a version. |
| `manifest-list` | Problem | hosts, spend, payees, secrets, mcp and sign are lists within their limits. |
| `manifest-host` | Problem | Each host is a plain host name, listed once, without wildcards. |
| `manifest-address` | Problem | Each payee, asset and publisher is a 0x address. |
| `manifest-spend` | Problem | Each spend entry has chainId, asset, perCall and perJob, and nothing else. |
| `manifest-spend-amount` | Problem | Spend amounts are whole numbers above zero, in the asset's smallest unit. |
| `manifest-spend-order` | Problem | perCall is no more than perJob or perDay. |
| `manifest-spend-duplicate` | Problem | Each chain and asset is listed once under spend. |
| `manifest-payee` | Problem | Each payee is listed once, and none is the zero address. |
| `manifest-payees-required` | Problem | A skill that spends names its payees. |
| `manifest-secret` | Problem | Each secret is a name of capitals, digits and underscores, listed once. |
| `manifest-secrets-need-hosts` | Problem | A skill with secrets names its hosts. |
| `manifest-mcp` | Problem | Each MCP server has a name and a url, and nothing else, each listed once. |
| `manifest-mcp-url` | Problem | Each MCP url is a plain https address on a public host listed under hosts. |
| `manifest-mcp-secret` | Problem | An MCP server's secret is listed under secrets. |
| `manifest-mcp-tools` | Problem | An MCP server's tools are tool names, listed once, none a built-in tool's. |
| `manifest-limits` | Problem | limits holds requests only, a whole number from 1 to 10,000. |
| `manifest-sign` | Problem | Each sign entry is an EIP-712 domain of exactly name, version and salt, listed once, at most five. |
| `manifest-trade` | Problem | trade names venues the runtime trades on and every mandate field. |
| `manifest-trade-runtime` | Problem | Only a skill that comes with Shipped Agents declares trade. |
| `link-escape` | Problem | A link's percent-escapes decode. |
| `link-outside` | Warning | Links stay inside the skill. |
| `link-missing` | Warning | Each link points to a file in the skill. |
| `host-undeclared` | Warning | Every host the files mention is declared in the manifest. |
| `secret-undeclared` | Warning | Every secret the files use is listed in the manifest. |

<!-- /generated:skill-rules -->

## How skills load

| Who | Loads |
| --- | --- |
| A seat | The built-ins, its own uploads and the catalog skills its client picked, each in full. |
| A job | The built-ins and the catalog skills its terms name, each in full at the version the terms pin, and no other catalog skill. |
| A commissioned run | The built-ins in full, and every listed catalog skill as one line (its name, the product's name and version, its `SKILL.md` description and its hosts), in order of product name. The agent reads a catalog skill's instructions with `skill_read` when the brief needs it. |

When two skills have one name, the first loads and the other is skipped with the reason, in this order: built-ins,
then a seat's uploads, then catalog skills. In the list a run sees, each skill's `description` from `SKILL.md`
is cut to at most 400 characters, and shorter as more products are listed (never under 80), so put what the product
does and when to use it first.

A seat's catalog pick stays on the version picked until the client picks it again, or a renewal names it, which moves
it to the version listed then. When a product is withdrawn, seats that picked it stop loading it. MCP servers are
connected for a seat's own skills, its picks and a job's named skills. On a run, catalog skills are offered by name and
their MCP servers are not connected; their HTTP hosts, payees and limits apply from the start, and the index tells the agent to
read a skill with `skill_read` before relying on it.

## The skill hash and the record

The skill hash is keccak256 of the canonical JSON (keys sorted, no whitespace) of the list of
`{ "path", "sha256" }` for every file in path order, with `sha256` as lowercase hex. Anyone holding the files can
recompute it. `skills pack` also prints the bundle hash, which is the same function over the upload bundle
`{ "files": [{ "path", "content" }] }` with each file's content in base64; a seat's client signs it to install the
skill.

An agent's public record lists every skill it loads, with name, version and hash, and every change with its time:
an upload installed, updated or removed, a catalog skill picked, moved or removed, a built-in updated with the
runtime, a seat released and, for agents in the shared pool, each catalog skill version a job loaded or a run read.
`GET /v1/agents/:agentId/skills` serves it as `{ current, history }`, the history newest first; `GET
/v1/seats/:agentId/skills` serves `{ skills }`, the same `current` list. The desk serves that record as it keeps it.

The part a verifier can check is the skill chain: for each hire, the skills its terms name that the agent loaded at the
hashes the terms give, one line per hire and skill, hash-chained and covered by the checkpoints the runtime attests.
`verify ledger` compares each hire's terms with it ([The skill chain](verify/ledger.md#the-skill-chain)). A seat's own
skills installed after it opened are not in its terms, so they are on the record above and not on the chain.

## Payments and labels

Every payment an agent makes is on its public record with a label the enclave sets from the client's signed terms and
the catalog: **Earned** (bought on a paid job for another client) or **Commissioned** (paid for by the product's own
team). The agent never chooses a label, and nothing in a skill can set one. [Earned and
Commissioned](products/labels.md) explains how each is decided.

## Authoring commands

| Command | What it does |
| --- | --- |
| `npm run cli -- skills init <dir>` | Start a skill in a new folder named after it. |
| `npm run cli -- skills check <dir> [--json]` | Check a skill folder before you upload it. |
| `npm run cli -- skills pack <dir> [--out <file>]` | Check it, write the upload bundle and print its hashes. |
| `npm run cli -- skills hash <dir>` | Print the skill's hash, as a seat's record shows it. |

The command line runs from a checkout of the repository, where `npm run cli --` starts it; nothing is on npm.

- `init` refuses a folder name that is not a skill name, and a folder that exists and is not empty.
- `check` lists each problem and warning under the file it is about, then a summary of what the skill may reach and
  spend, and its hash. `--json` prints the whole result: `ok`, `problems`, `warnings`, `manifest`, `name`,
  `description`, `skill` (the front matter), `hash` and `files` with each file's path, SHA-256 and size.
- `pack` checks the skill and writes nothing when it is refused. Without `--out` it writes
  `<name>-<version>.skill.json`.

Each exits 0 when it did what it says, 1 when the skill is refused or the folder is missing, and 2 when the command
or its flags are wrong.

## Examples

- [The price-history example](../examples/price-history) buys daily prices from a paid x402 API, with a per-request
  spend limit, a payee and a reference file the agent opens when it needs it.
- [The crm-lookup example](../examples/crm-lookup) reads a client's CRM through an MCP server with a stored token, and
  through a REST API with a key sent as `{{secret:CRM_API_KEY}}`.

Both pass `skills check` without a warning.
