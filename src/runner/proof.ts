import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { fetchDocument, NetError, type GuardOptions } from "../net.ts";
import { PROOF_PATH, proofNames } from "./wire.ts";

/** The most of a proof file the desk reads: a few wallet addresses, with room for comments. */
const PROOF_BYTES = 64 << 10;

/** Whether an address is IPv4, written plainly or as IPv6 (`::ffff:a.b.c.d`). */
const ipv4 = (address: string) => isIP(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1] ?? address) === 4;

/**
 * Why the client may not have a site tested, or null when every site's proof file names its wallet. A site with no
 * IPv4 address is refused before its file is read: the test machine reaches sites over IPv4 only, so it could never
 * open it. Each file is read over https through the desk's net guard, one request each, so only a public host is ever
 * reached.
 */
export async function proofRefusal(sites: readonly string[], client: string, guard: Omit<GuardOptions, "limits"> = {}): Promise<string | null> {
  const resolve = guard.resolve ?? ((host: string) => lookup(host, { all: true, verbatim: true }));
  for (const site of sites) {
    const url = `https://${site}${PROOF_PATH}`;
    // A name that does not resolve is left to the read below, which says so.
    const answers = await resolve(site).catch(() => []);
    if (answers.length && !answers.some((a) => ipv4(a.address))) return `${site} has no IPv4 address, and the test machine reaches sites over IPv4 only. Give it an A record, then ask again.`;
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
