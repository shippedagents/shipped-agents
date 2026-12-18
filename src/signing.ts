/**
 * The texts a wallet signs (EIP-191, and EIP-712 for a payee's statements) to read or act on what it holds at the desk.
 * Each names the desk by its public address, so another desk where the same ids mean something cannot take it. No
 * Node-only import, so a browser client signs exactly what the desk checks.
 */
/** A desk's public address as its messages name it, without a trailing slash: the desk and its clients both read it so. */
export const deskName = (url: string) => url.replace(/\/+$/, "");
export const readMessage = (taskId: string, desk: string, at: number) => `Shipped Agents\nRead task ${taskId}\nDesk ${desk}\nAt ${at}`;
/**
 * An invite code as a person may paste it: 26 characters of Crockford's base32 in any case, with or without the dashes
 * between groups of five. Nothing else gets into a signed message, so a code can never add a line to one.
 */
export const isInviteCode = (code: string) => /^[0-9A-TV-Za-tv-z]{5}(?:-?[0-9A-TV-Za-tv-z]{5}){4}-?[0-9A-TV-Za-tv-z]$/.test(code);

/** What a wallet signs to redeem an invite code on a desk: the code, the desk and the time, as every signed request here names them. */
export function inviteMessage(code: string, desk: string, at: number): string {
  if (!isInviteCode(code)) throw new Error("That is not an invite code.");
  return `Shipped Agents\nRedeem invite ${code}\nDesk ${desk}\nAt ${at}`;
}
/** How long, in seconds from its signed time, a wallet's signature over `briefsMessage` lasts. */
export const BRIEF_WINDOW = 3_600;
/**
 * What a wallet signs, once an hour, for full reviews of its draft briefs. Its
 * second line starts unlike any other message here, so it reads as nothing else and nothing else reads as it.
 */
export const briefsMessage = (desk: string, at: number) => `Shipped Agents\nReview briefs for one hour\nDesk ${desk}\nAt ${at}`;
export const seatReadMessage = (agentId: string, desk: string, at: number) => `Shipped Agents\nRead seat ${agentId}\nDesk ${desk}\nAt ${at}`;
/** A wallet's list of its own hires on one desk, named by its public address: each nonce is taken once. */
export const hiresMessage = (wallet: string, desk: string, at: number, nonce: string) => `Shipped Agents\nRead the hires of ${wallet}\nDesk ${desk}\nAt ${at}\nNonce ${nonce}`;
/**
 * How long a read session on a seat lasts, in hours: a working day in the seat console without a wallet prompt for
 * every list, and over the same day when a tab is left open on a shared or lost machine.
 */
export const SESSION_HOURS = 8;
/**
 * Opens a read session on a seat: the seat's lists, without a signature each, for `hours` hours from the signed time.
 * The nonce makes every opening its own message, so each is taken once.
 */
export const sessionMessage = (agentId: string, desk: string, hours: number, at: number, nonce: string) => `Shipped Agents\nRead seat ${agentId} for ${hours} hours\nDesk ${desk}\nAt ${at}\nNonce ${nonce}`;
/**
 * Opens a session over every seat `wallet` holds on a desk: their lists read, and messages sent to them, without a
 * signature each, for `hours` hours from the signed time. Its third line is what the messages it sends may pay in
 * all, in USDG units: nothing unless the client names an amount. It names what it allows, so a wallet never signs it
 * unawares, and the nonce makes every opening its own message.
 */
export const clientSessionMessage = (wallet: string, desk: string, hours: number, spend: bigint, at: number, nonce: string) =>
  `Shipped Agents\nRead and send messages to the seats of ${wallet} for ${hours === 1 ? "1 hour" : `${hours} hours`}\n${spend === 0n ? "Messages it sends may pay nothing" : `Messages it sends may pay at most ${usdgWords(spend)} USDG in all`}\nDesk ${desk}\nAt ${at}\nNonce ${nonce}`;
/** Ends every session on the seats `wallet` holds on a desk, wherever it was opened: sessions over all of them, and read sessions on each. */
export const endClientSessionsMessage = (wallet: string, desk: string, at: number) => `Shipped Agents\nEnd every session on the seats of ${wallet}, over all of them and on each\nDesk ${desk}\nAt ${at}`;
/** USDG units as the signed text writes them: whole and fractional parts, no trailing zeros, no grouping. */
const usdgWords = (units: bigint) => {
  const fraction = (units % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${units / 1_000_000n}${fraction ? `.${fraction}` : ""}`;
};
/** The most revision notes one job takes, from the client and the reviewer together. */
export const MAX_REVISIONS = 3;
/** The longest revision note, in characters. */
export const NOTE_MAX = 2_000;

/**
 * The part a note is about, from its first words, "Part 3: ", as the CLI and the web app write them. A hire worked by
 * subagents is revised one part at a time, by that part's subagent.
 */
export const partNamed = (note: string): number | null => {
  const n = /^\s*part (\d{1,3})\s*:/i.exec(note)?.[1];
  return n === undefined ? null : Number(n);
};
/** A note's length as the desk counts it: in characters, so a letter outside the basic plane counts once. */
export const noteLength = (note: string) => [...note].length;
/**
 * A job's client or reviewer asking its agent to revise the work: the revision's number on the task, so one signature
 * asks for one revision, then the desk and the time, then the note itself after a blank line, so the wallet shows
 * exactly what it sends.
 */
export const revisionMessage = (taskId: string, n: number, desk: string, at: number, note: string) => `Shipped Agents\nAsk for revision ${n} of task ${taskId}\nDesk ${desk}\nAt ${at}\n\n${note}`;
/** A client's action on its job or run: the task, the desk, the unix time, and a hash of what the action asks for. */
export const taskMessage = (taskId: string, desk: string, at: number, contentHash: string) => `Shipped Agents task ${taskId}\nDesk ${desk}\n${at}\n${contentHash}`;
/** An action on a seat: the seat, the desk, the unix time, and a hash of what the action asks for. */
export const seatMessage = (agentId: string, desk: string, at: number, contentHash: string) => `Shipped Agents seat ${agentId}\nDesk ${desk}\n${at}\n${contentHash}`;
/** A product owner's submission, update or withdrawal on one desk. */
export const catalogMessage = (productId: string, desk: string, at: number, contentHash: string) => `Shipped Agents catalog ${productId}\nDesk ${desk}\n${at}\n${contentHash}`;

const payeeDomain = (chainId: number) => ({ name: "Shipped Agents", version: "1", chainId }) as const;

/**
 * A payee wallet's statement (EIP-712) that payments to it count toward a catalog product its owner lists on this desk.
 * The desk takes it until `deadline`, in unix seconds.
 */
export const payeeTypedData = (chainId: number, message: { product: string; owner: `0x${string}`; desk: string; deadline: bigint }) =>
  ({
    domain: payeeDomain(chainId),
    types: { Payee: [{ name: "product", type: "string" }, { name: "owner", type: "address" }, { name: "desk", type: "string" }, { name: "deadline", type: "uint256" }] },
    primaryType: "Payee",
    message,
  }) as const;

/** A payee wallet's statement (EIP-712) that payments to it do not count toward a catalog product. */
export const payeeReleaseTypedData = (chainId: number, message: { product: string; desk: string; deadline: bigint }) =>
  ({
    domain: payeeDomain(chainId),
    types: { PayeeRelease: [{ name: "product", type: "string" }, { name: "desk", type: "string" }, { name: "deadline", type: "uint256" }] },
    primaryType: "PayeeRelease",
    message,
  }) as const;
