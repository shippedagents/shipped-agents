export const GROK_SCOPE = "shipped-grok";
export const GROK_COST = "Grok receives launch details and may charge outside your seat's spending cap.";
export const isGrok = (text: string | null) => /^\/grok(?:\s|$)/.test(text ?? "");

const host = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const internal = /\.(localhost|local|internal|intranet|lan|corp|test|example|invalid|onion|home\.arpa)$/;
const environment = /^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,99}$/;
const taskId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

type Flow = "game" | "visit";
export type Command =
  | { type: "prove"; site: string }
  | { type: "bot"; site: string; flow: Flow }
  | { type: "build"; site: string; flow: Flow; environment?: string }
  | { type: "status" | "cancel"; launch: string };

export function grokCommand(text: string): Command | null {
  const [prefix, type, flow, site, ...rest] = text.split(" ");
  if (prefix !== "/grok" || !flow) return null;
  if (type === "status" || type === "cancel") return site === undefined && taskId.test(flow) ? { type, launch: flow } : null;
  if (type === "prove") return site === undefined && host.test(flow) && !internal.test(flow) ? { type, site: flow } : null;
  if (flow !== "visit" && flow !== "game") return null;
  if (!site || !host.test(site) || internal.test(site)) return null;
  if (type === "bot" && !rest.length) return { type, site, flow };
  if (type === "build" && !rest.length) return { type, site, flow };
  const name = rest.join(" ");
  if (type === "build" && environment.test(name) && name.trim() === name) return { type, site, flow, environment: name };
  return null;
}
