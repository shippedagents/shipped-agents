import { fetchDocument, NetError, type GuardOptions } from "../net.ts";
import { PROOF_PATH, proofNames } from "./wire.ts";

/** The most of a proof file the desk reads: a few wallet addresses, with room for comments. */
const PROOF_BYTES = 64 << 10;

/**
 * Why the client may not have a site tested, or null when every site's proof file names its wallet. Each file is read
 * over https through the desk's net guard, one request each, so only a public host is ever reached.
 */
export async function proofRefusal(sites: readonly string[], client: string, guard: Omit<GuardOptions, "limits"> = {}): Promise<string | null> {
  for (const site of sites) {
    const url = `https://${site}${PROOF_PATH}`;
    let text: string;
    try {
      text = await fetchDocument(url, { ...guard, limits: { maxBytes: PROOF_BYTES } });
    } catch (error) {
      const why = error instanceof NetError ? error.message : "the request failed";
      return `The desk could not read ${url} (${why.replace(/\.$/, "")}). Serve it over https with your wallet's address, ${client}, on a line of its own, then ask again.`;
    }
    if (!proofNames(text, client)) return `${url} does not name your wallet. Add a line with ${client} alone to that file, then ask again.`;
  }
  return null;
}
