import { z } from "zod";
import type { Net } from "../net.ts";
import { redactor, secretValueProblem } from "../secrets.ts";
import { ToolError } from "../tools.ts";

const endpoint = "https://api.cursor.com/v1/agents";
const agent = z.templateLiteral(["bc-", z.guid()]);
const status = z.enum(["CREATING", "RUNNING", "WAITING_FOR_BACKGROUND_WORK", "FINISHED", "ERROR", "CANCELLED", "EXPIRED"]);
const artifact = z.object({
  path: z.string().max(200).regex(/^(?:[a-z0-9_-][a-z0-9_.-]*\/)*[a-z0-9_-][a-z0-9_.-]*\.(?:png|jpe?g|webp|webm|mp4|mov|md|txt|json)$/i),
  sizeBytes: z.number().int().nonnegative(),
});
const maxArtifacts = 64;
const maxResult = 8_000;

type Action = { type: "start"; environment?: string; prompt: string } | { type: "status" | "cancel" };

export interface BuildReport {
  agentId: string;
  runId: string;
  status: z.infer<typeof status>;
  result?: string;
  resultTruncated?: boolean;
  artifacts?: z.infer<typeof artifact>[];
  artifactsTruncated?: boolean;
  artifactsUnavailable?: boolean;
}

export function buildActive(state: BuildReport["status"]) {
  return state === "CREATING" || state === "RUNNING" || state === "WAITING_FOR_BACKGROUND_WORK";
}

/** One cloud agent per signed launch. The provider keeps artifacts for the whole agent, across runs. */
export async function grokBuild(net: Net, key: string, agentId: string, action: Action, stopped = () => false): Promise<BuildReport> {
  if (!agent.safeParse(agentId).success || secretValueProblem(key)) throw new ToolError("build_failed", "Check the Grok Build agent ID and API key.");
  const scrub = redactor([{ name: "BUILD_KEY", value: key }]);
  if (scrub(agentId) !== agentId) throw new ToolError("build_failed", "The agent ID contains a secret.");
  const path = `/${agentId}`;
  const run = z.object({
    id: z.templateLiteral(["run-", z.guid()]),
    agentId: z.literal(agentId),
    status,
    result: z.string().optional(),
  }).refine((r) => scrub(r.id) === r.id && scrub(r.status) === r.status);

  async function request<T>(route: string, schema: z.ZodType<T>, method = "GET", data?: object): Promise<T> {
    if (stopped()) throw new ToolError("stopped", "The task stopped. Check the original run in Grok Build.");
    let response: Response;
    try {
      response = await net.fetch(endpoint + route, {
        method, redirect: "error", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        ...(data ? { body: JSON.stringify(data) } : {}),
      });
    } catch {
      throw new ToolError("build_failed", "The Grok Build request could not be confirmed. Check the run status before taking further action.");
    }
    if (!response.ok) throw new ToolError("build_failed", `Grok Build returned HTTP ${response.status}. Check the run status before taking further action.`);
    if (net.truncated(response)) throw new ToolError("build_failed", "The Grok Build response was cut short.");
    const body = await response.json().catch(() => null);
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new ToolError("build_failed", "Grok Build returned an unexpected response.");
    return parsed.data;
  }

  let current: z.infer<typeof run>;
  if (action.type === "start") {
    if (action.environment?.trim() === "" || !action.prompt.trim()) throw new ToolError("build_failed", "Check the Grok Build environment and prompt.");
    const created = await request("", z.object({ agent: z.object({ id: z.literal(agentId) }), run }), "POST", {
      agentId, prompt: { text: action.prompt },
      ...(action.environment ? { env: { type: "cloud", name: action.environment } } : {}),
      workOnCurrentBranch: false, autoCreatePR: false,
    });
    current = created.run;
  } else {
    // Runs list newest first. After a follow-up on the same agent, status and cancel act on the follow-up.
    const latest = (await request(`${path}/runs?limit=1`, z.object({ items: z.array(run).min(1), nextCursor: z.string().nullish() }))).items[0]!;
    const route = `${path}/runs/${latest.id}`;
    if (action.type === "cancel" && buildActive(latest.status)) {
      await request(`${route}/cancel`, z.object({ id: z.literal(latest.id) }), "POST");
      return { agentId, runId: latest.id, status: "CANCELLED" };
    }
    current = await request(route, run);
    if (current.id !== latest.id) throw new ToolError("build_failed", "Grok Build returned a different run.");
  }
  const report: BuildReport = { agentId, runId: current.id, status: current.status };
  if (buildActive(current.status)) return report;
  if (current.result) {
    const text = String(scrub(current.result)).replace(/(?:https?:)?\/\/\S+/gi, "[link omitted]");
    report.result = text.slice(0, maxResult);
    report.resultTruncated = text.length > maxResult;
  }
  if (current.status !== "FINISHED") return report;
  const listing = await request(`${path}/artifacts`, z.object({ items: z.array(z.unknown()), nextCursor: z.string().nullish() })).catch(() => null);
  if (!listing) return { ...report, artifactsUnavailable: true };
  const artifacts = [];
  for (const item of listing.items.slice(0, maxArtifacts)) {
    const parsed = artifact.safeParse(item);
    if (parsed.success && scrub(parsed.data.path) === parsed.data.path) artifacts.push(parsed.data);
  }
  return { ...report, artifacts, artifactsTruncated: Boolean(listing.nextCursor) || artifacts.length < listing.items.length };
}
