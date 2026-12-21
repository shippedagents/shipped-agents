import { usdgToUnits } from "@shippedcalls/sdk";
import type { ShippedAgents } from "./client.ts";
import { formatUsdg, type Product } from "./client/checks.ts";
import { DeskError } from "./errors.ts";
import type { RosterEntry } from "./shapes.ts";

const approvals = {
  job: ["Review the deadline, reviewer, price and bond.", "Sign the engagement and fund the job after its agreement checks pass.", "The reviewer rules on the delivery before the agent is paid."],
  run: ["Review the docs URL, brief, agent and price.", "Sign the engagement and authorize one x402 payment.", "Check the report and the final settlement. A failed run returns the full payment."],
  seat: ["Review skills and set monthly caps before signing.", "Sign the engagement and authorize one x402 payment for the month.", "Approve any schedules separately. Usage is billed on renewal."],
};

interface PlanInput {
  product: Product;
  mode?: "task";
  minutes?: number;
  apiBudget?: string;
  skills?: string[];
  agent?: string;
  specialist?: { agent: string; fee: string; brief?: string };
  maxPrice?: string;
}

const decimal = /^\d{1,12}(\.\d{1,6})?$/;
const agentId = /^\d{1,20}$/;

export async function planHire(client: Pick<ShippedAgents, "config" | "roster" | "capacity">, { product, mode, minutes, apiBudget, skills, agent, specialist, maxPrice }: PlanInput) {
  const config = await client.config();
  const { prices, runMeter } = config;
  const min = config.hire && BigInt(config.hire.min) > BigInt(prices.jobMin) ? config.hire.min : prices.jobMin;
  let amount = BigInt(product === "job" ? min : prices[product]);
  const query = new URLSearchParams({ product });
  if (mode === "task") {
    if (product !== "run" || runMeter?.tasks !== true) throw new DeskError(400, "task_unavailable", "One-off tasks need a run on a desk that supports them.");
    if (minutes === undefined) throw new DeskError(400, "bad_minutes", "Choose a minute limit for this task.");
    query.set("mode", mode);
  } else if (apiBudget !== undefined || skills !== undefined || specialist !== undefined || agent !== undefined) {
    throw new DeskError(400, "bad_request", "Choose task mode to plan with agents, catalog skills or an API budget.");
  }
  if (minutes !== undefined) {
    if (product !== "run" || !runMeter) throw new DeskError(400, "meter_unavailable", "Minute pricing requires a run on a desk that offers it.");
    if (!Number.isInteger(minutes) || minutes < runMeter.minMinutes || minutes > runMeter.maxMinutes) throw new DeskError(400, "bad_minutes", `Choose a limit from ${runMeter.minMinutes} to ${runMeter.maxMinutes} minutes.`);
    amount = BigInt(minutes) * BigInt(runMeter.perMinute);
    query.set("minutes", String(minutes));
  }
  let task: { apiBudgetUSDG: string; apiMaxUSDG: string } | undefined;
  let specialistPlan: { agentId: string; feeUSDG: string } | undefined;
  if (mode === "task" && runMeter) {
    if (skills && (skills.length > 20 || new Set(skills).size !== skills.length || skills.some(id => id.length > 64 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)))) {
      throw new DeskError(400, "bad_skills", "Choose up to 20 distinct catalog skill IDs.");
    }
    const cap = BigInt(runMeter.apiMax ?? "0");
    const max = cap < BigInt(runMeter.perMinute) ? cap : BigInt(runMeter.perMinute);
    if (apiBudget !== undefined && !decimal.test(apiBudget)) throw new DeskError(400, "bad_api_budget", "Give the API limit in USDG with up to six decimals.");
    const budget = usdgToUnits(apiBudget ?? "0");
    if (budget > max) throw new DeskError(400, "bad_api_budget", `This task can spend at most ${formatUsdg(max)} USDG on APIs.`);
    if (budget && !skills?.length) throw new DeskError(400, "bad_api_budget", "Choose a catalog skill or set the API limit to zero.");
    task = { apiBudgetUSDG: formatUsdg(budget), apiMaxUSDG: formatUsdg(max) };
    if (budget) query.set("apiBudget", task.apiBudgetUSDG);
    if (skills?.length) query.set("skills", skills.join(","));
    if (agent !== undefined && !agentId.test(agent)) throw new DeskError(400, "bad_agent_id", "Give a decimal lead agent ID.");
    if (specialist) {
      if (runMeter.specialists !== true || runMeter.payout !== "agent") throw new DeskError(400, "specialist_unavailable", "This desk does not offer specialists.");
      if (!/^[1-9]\d{0,19}$/.test(specialist.agent) || (agent && BigInt(agent) === BigInt(specialist.agent))) {
        throw new DeskError(400, "bad_specialist", "Choose a specialist by ID, distinct from the lead agent.");
      }
      if (!decimal.test(specialist.fee) || !/[1-9]/.test(specialist.fee)) throw new DeskError(400, "bad_specialist", "Give a positive specialist fee in USDG with up to six decimals.");
      const fee = usdgToUnits(specialist.fee);
      amount += fee + budget;
      specialistPlan = { agentId: specialist.agent, feeUSDG: formatUsdg(fee) };
      query.set("specialist", specialistPlan.agentId);
      query.set("specialistFee", specialistPlan.feeUSDG);
    }
    if (agent) query.set("agent", BigInt(agent).toString());
  }
  const blockers: string[] = [];
  if (minutes !== undefined && runMeter?.remaining === 0) blockers.push("No metered runs remain. Fixed-price runs are still available.");
  if (minutes !== undefined && runMeter?.pilot) blockers.push("Only the pilot wallet can request and pay for metered work.");
  let available: number;
  const trackRecords: Partial<Record<"lead" | "specialist", RosterEntry["record"]["runs"]>> = {};
  if (product === "job") {
    available = (await client.capacity()).agents;
  } else {
    const { agents } = await client.roster();
    const free = new Map<string, RosterEntry>();
    const lead = query.get("agent");
    for (const a of agents) {
      if (!a.takes.includes(product)) continue;
      if (a.free) free.set(a.agentId, a);
      if (!a.record?.runs) continue;
      if (a.agentId === lead) trackRecords.lead = a.record.runs;
      if (a.agentId === specialistPlan?.agentId) trackRecords.specialist = a.record.runs;
    }
    if (specialistPlan) {
      const chosen = free.get(specialistPlan.agentId);
      if (!chosen || chosen.specialistFree === false) blockers.push("The selected specialist is unavailable.");
      free.delete(specialistPlan.agentId);
    }
    available = lead ? Number(free.has(lead)) : free.size;
  }
  if (config.paused) blockers.push("The desk has paused new hires.");
  if (!config.takesWork) blockers.push("The desk cannot start work.");
  if (product !== "job" && !config.till) blockers.push("The desk has no payment till.");
  if (!available) blockers.push(specialistPlan ? "A separate lead agent must be available." : "No agent is available for this hire right now.");
  if (maxPrice !== undefined && amount > usdgToUnits(maxPrice, "maxPrice")) blockers.push("The up-front payment exceeds your budget.");
  return {
    product, ...(mode ? { mode, skills: skills ?? [] } : {}), ...(agent ? { agent } : {}), available, inviteOnly: config.inviteOnly ?? false, blockers,
    ...(trackRecords.lead || trackRecords.specialist ? { trackRecords } : {}),
    upFrontUSDG: formatUsdg(amount),
    basis: specialistPlan ? "ceiling for minutes, API calls and the specialist fee" : product === "job" ? "ordinary minimum, plus network gas" : product === "seat" ? "first month before usage" : minutes ? "ceiling, unused minutes refunded on delivery" : "fixed price",
    ...(product === "run" && runMeter ? {
      meter: {
        minutes: minutes ?? null, perMinuteUSDG: formatUsdg(BigInt(runMeter.perMinute)),
        minMinutes: runMeter.minMinutes, maxMinutes: runMeter.maxMinutes,
        ...(runMeter.remaining !== undefined ? { remaining: runMeter.remaining } : {}),
        ...(minutes && runMeter.payout ? { payout: runMeter.payout } : {}), ...task,
        ...(specialistPlan ? { specialist: specialistPlan } : {}),
      },
    } : {}),
    ...(product === "seat" ? { monthlyCapsUSDG: { model: formatUsdg(BigInt(config.seats.modelCap)), spend: formatUsdg(BigInt(config.seats.spendCap)) }, markupBps: config.seats.markupBps } : {}),
    approvals: specialistPlan ? [
      "Approve the specialist's exact brief and fee. The lead decides whether to use that brief.",
      "Prepay the minute ceiling, API budget and specialist fee in one x402 payment.",
      "Check the total charge. Unused minutes, unused API funds and any unused specialist fee come back to you.",
    ] : mode ? ["Review the task, skills and minute limit. The API budget is included in the price.", ...approvals.run.slice(1)] : approvals[product],
    console: `${config.publicUrl}/hire#${query}`,
    reserved: false,
  };
}
