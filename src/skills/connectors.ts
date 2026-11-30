import type { BetaMCPToolset, BetaRequestMCPServerURLDefinition } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { Skill } from "./load.ts";

/**
 * The MCP connector beta. The later `mcp-client-2026-09-15` adds pinned tool listings, which this request shape does
 * not use.
 */
export const MCP_BETA = "mcp-client-2025-11-20";

/** One MCP server a loaded skill declares. */
export interface Connector {
  skill: string;
  name: string;
  /** The name the request uses: skill and server joined by an underscore, which neither may contain, so it is unique. */
  server: string;
  url: string;
  secret: string | null;
  tools: string[] | null;
  /** False when the server needs a secret the seat has not stored. Such a server is left out of the request. */
  ready: boolean;
}

export function connectorsOf(skills: readonly Pick<Skill, "name" | "mcp">[], stored: (skill: string, name: string) => boolean): Connector[] {
  return skills.flatMap((skill) =>
    skill.mcp.map((m) => ({
      skill: skill.name,
      name: m.name,
      server: `${skill.name}_${m.name}`,
      url: m.url,
      secret: m.secret,
      tools: m.tools,
      ready: m.secret === null || stored(skill.name, m.secret),
    })),
  );
}

export interface McpRequest {
  mcp_servers: BetaRequestMCPServerURLDefinition[];
  /** `mcp_toolset` entries, one per server, to add to the request's `tools`. */
  tools: BetaMCPToolset[];
  betas: string[];
  /** Servers left out, with the reason, for the transcript. */
  skipped: { server: string; reason: string }[];
  /** Every token placed in the request, so the driver can redact them from anything it records. */
  tokens: string[];
}

/**
 * The part of a Messages API request that connects the loaded skills' MCP servers. `resolve` returns a stored secret's
 * value for the skill that declares it; the value goes into `authorization_token` and nowhere else. An empty result
 * (no servers) adds nothing to the request.
 *
 * A server with a tool list is attached in allowlist mode: every tool off by default, the listed ones on.
 */
export function mcpRequest(connectors: readonly Connector[], resolve: (skill: string, secret: string) => string | null): McpRequest {
  const out: McpRequest = { mcp_servers: [], tools: [], betas: [], skipped: [], tokens: [] };
  for (const c of connectors) {
    let token: string | null = null;
    if (c.secret !== null) {
      token = c.ready ? resolve(c.skill, c.secret) : null;
      if (token === null) {
        out.skipped.push({ server: c.server, reason: `The client has not stored ${c.secret}, which ${c.skill} needs to connect ${c.name}.` });
        continue;
      }
      out.tokens.push(token);
    }
    out.mcp_servers.push({ type: "url", url: c.url, name: c.server, ...(token === null ? {} : { authorization_token: token }) });
    out.tools.push(
      c.tools
        ? { type: "mcp_toolset", mcp_server_name: c.server, default_config: { enabled: false }, configs: Object.fromEntries(c.tools.map((t) => [t, { enabled: true }])) }
        : { type: "mcp_toolset", mcp_server_name: c.server },
    );
  }
  if (out.mcp_servers.length > 0) out.betas.push(MCP_BETA);
  return out;
}
