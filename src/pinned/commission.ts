import { domainSeparator, isAddress, isAddressEqual, keccak256, stringToBytes } from "viem";
import { z } from "zod";
import { caip10, USDG } from "../chain.ts";
import type { Config } from "../config.ts";
import { DeskError } from "../errors.ts";
import { fetchDocument } from "../net.ts";
import { privateHire, type Terms } from "../quote.ts";
import type { HoldingView } from "./holdings.ts";
import { utcWeek } from "./signing.ts";

const WEEK = 7 * 86_400;
const disclosure = z.strictObject({
  version: z.literal(1),
  page: z.string(),
  label: z.literal("Commissioned"),
  operator: z.literal("Shipped Agents"),
  compensation: z.literal("fixed-fee research"),
  holderRewards: z.literal(true),
  weeks: z.tuple([z.string(), z.string()]),
  wallets: z.array(z.strictObject({ id: z.string().regex(/^[0-9]+$/), wallet: z.string().refine((value) => isAddress(value)) })).min(1).max(10),
});

const readRoster = (url: string) => fetchDocument(url, { limits: { maxBytes: 8192, timeoutMs: 5000, idleMs: 3000 } });

/** After the desk verifies the signed quote and its live skill. No brief text or remote content enters the system prompt. */
export async function verifiedForecast(terms: Terms, config: Pick<Config, "pinnedSigning" | "pinnedHoldings" | "invitedSingleJobs" | "prices">, held: (agentId: string) => HoldingView | undefined, now: number, read = readRoster): Promise<boolean> {
  const { signs, agentId, agentWallet, catalog, deadline, brief } = terms;
  if (!signs?.skillHash) return false;
  const pin = config.pinnedSigning.find((p) => p.agentId === agentId);
  if (!pin?.skill || signs.skillHash.toLowerCase() !== pin.skill.hash) return false;
  if (!pin.fields.some((f) => f.path === "lines[].probabilityBps")) return false;
  const hold = config.pinnedHoldings.find((p) => p.agentId === agentId);
  const skill = catalog?.[0];
  const mismatch = () => new DeskError(409, "commission_mismatch", "The signed job, pinned wallet and disclosed commission must agree. Nothing was charged.");
  if (terms.product !== "job" || !privateHire(terms) || !config.invitedSingleJobs || !terms.invitedSingle || terms.parts || terms.subagents || terms.workroom || terms.trading) throw mismatch();
  if (terms.payment !== "shipped-job" || terms.price.amount !== config.prices.jobMin.toString() || terms.price.asset !== caip10(USDG, 4663)) throw mismatch();
  if (terms.skills.length !== 1 || catalog?.length !== 1 || !skill || skill.id !== terms.skills[0] || !skill.skillVersion || skill.hash.toLowerCase() !== pin.skill.hash) throw mismatch();
  if (!isAddressEqual(pin.wallet, agentWallet) || !pin.payers.some((payer) => isAddressEqual(payer, terms.client)) || !isAddressEqual(signs.signer, agentWallet)) throw mismatch();
  if (signs.domain !== domainSeparator({ domain: pin.domain }) || signs.type !== keccak256(stringToBytes(pin.encodeType)) || signs.perWeek !== 1 || pin.perWeek !== 1) throw mismatch();
  const field = (path: string) => pin.fields.find((f) => f.path === path)?.rule.kind;
  if (field("holder") !== "signer" || field("week") !== "utcWeek" || field("lines[].probabilityBps") !== "range") throw mismatch();
  const host = pin.hosts[0];
  if (!host?.startsWith("api.") || pin.hosts.length !== 1 || pin.skill.hosts.length !== 1 || pin.skill.hosts[0] !== host) throw mismatch();
  // Only the measured API host determines the public site. The brief cannot select the URL or send any data.
  const site = "https://" + host.slice(4) + "/payout";
  const page = site + "#commissioned";
  if (!hold || !isAddressEqual(hold.wallet, agentWallet) || hold.chainId !== 4663 || !deadline || deadline <= now || deadline > hold.holdUntil) throw mismatch();
  const receipt = held(agentId);
  if (receipt?.state !== "held" || receipt.agentId !== agentId || !isAddressEqual(receipt.wallet, agentWallet) || !isAddressEqual(receipt.token, hold.token) || receipt.holdUntil !== hold.holdUntil || !receipt.tx) throw mismatch();
  if (BigInt(receipt.bought ?? "0") < hold.minHold || (receipt.balance !== null && BigInt(receipt.balance) < hold.minHold)) throw mismatch();
  if (!brief.includes(receipt.tx) || !brief.includes(page) || !brief.includes("Commissioned")) throw mismatch();

  let roster: z.infer<typeof disclosure>;
  try {
    roster = disclosure.parse(JSON.parse(await read(site + "/commissions.json")));
  } catch {
    throw new DeskError(503, "commission_unavailable", "The desk could not verify the public commission. Nothing was charged. Try again in a minute.", 60);
  }
  const { wallets, weeks } = roster;
  const start = hold.holdUntil - 2 * WEEK;
  if (roster.page !== page || deadline <= start || Date.parse(utcWeek(start)) !== start * 1000 || weeks[0] !== utcWeek(start) || weeks[1] !== utcWeek(start + WEEK)) throw mismatch();
  const rosterById = new Map(wallets.map(({ id, wallet }) => [id, wallet.toLowerCase()]));
  if (rosterById.size !== wallets.length || new Set(rosterById.values()).size !== wallets.length || rosterById.get(agentId) !== agentWallet.toLowerCase()) throw mismatch();
  return true;
}
