// Prints the value of SA_BLOCKED_WALLETS for a release: every EVM address on the US Treasury's list of Specially
// Designated Nationals and Blocked Persons (the SDN list), from the SDN.XML file OFAC publishes through its Sanctions
// List Service.
//
//   node --disable-warning=ExperimentalWarning ops/blocked-wallets.ts                       download the list from OFAC
//   node --disable-warning=ExperimentalWarning ops/blocked-wallets.ts --file <SDN.XML>      read a copy downloaded before
//
// SDN.XML gives each digital currency address as an <id> of its <sdnEntry>, typed "Digital Currency Address - <asset>",
// with the address as its idNumber. Every EVM address an idNumber holds is taken, beside a note or a second address too,
// whatever asset its type names: a key on the list is the same key on every EVM chain. The addresses are checksummed, kept once each and sorted, and printed on
// stdout comma-separated, the form the desk reads. stderr says how many there are, the publication date the file gives
// and the file's sha256, which the Sanctions List Service shows beside the file on its SDN List page.
//
// A file in any other format, a file holding fewer or more entries than its header counts, a download that fails and a
// list with no EVM address each stop the script with a non-zero exit, and nothing on stdout.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { getAddress, type Address } from "viem";

/** SDN.XML on OFAC's Sanctions List Service. The older www.treasury.gov/ofac/downloads/sdn.xml redirects here. */
export const SDN_URL = "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML";
const NAMESPACE = "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/XML";
const DIGITAL_CURRENCY = "Digital Currency Address - ";
// An address anywhere in the field, so one followed by a note or a second address is taken; more than 40 hex digits
// is no address, and no prefix of it is.
const EVM_ADDRESS = /(?<![0-9a-f])0x[0-9a-f]{40}(?![0-9a-f])/gi;
// A value meant as an EVM address: 0x at the start of a word, which a Bitcoin bech32 address holding "0x" does not have.
const EVM_LIKE = /(?<![0-9a-z])0x/i;

export interface SanctionedWallets {
  addresses: Address[];
  /** The publication date as the file states it, MM/DD/YYYY. */
  published: string;
  /** Digital currency values that hold a 0x word and no EVM address, which no wallet can have. */
  malformed: { type: string; value: string }[];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescape = (text: string) => text.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ENTITIES[name]!);
const field = (xml: string, tag: string) => {
  const found = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  return found ? unescape(found[1]!).trim() : null;
};
const unrecognised = (why: string) => new Error(`The file is not OFAC's SDN.XML in the format this script reads: ${why}`);

export function sanctionedWallets(xml: string): SanctionedWallets {
  const root = /^\s*(?:<\?xml[^>]*\?>\s*)?<sdnList\b([^>]*)>/.exec(xml);
  if (!root) throw unrecognised("it does not start with an sdnList element.");
  if (!root[1]!.includes(`xmlns="${NAMESPACE}"`)) throw unrecognised(`its sdnList is not in the namespace ${NAMESPACE}.`);
  if (!/<\/sdnList>\s*$/.test(xml)) throw unrecognised("it does not end with </sdnList>, so it was cut short.");
  const header = /<publshInformation>([\s\S]*?)<\/publshInformation>/.exec(xml)?.[1] ?? "";
  const published = field(header, "Publish_Date");
  const count = field(header, "Record_Count");
  if (!published || !/^\d{2}\/\d{2}\/\d{4}$/.test(published)) throw unrecognised("it has no publication date.");
  if (!count || !/^\d+$/.test(count)) throw unrecognised("it has no count of its entries.");
  // The closing tag shows the file arrived to its end; the header's count shows every entry is in it.
  const entries = xml.match(/<sdnEntry>/g)?.length ?? 0;
  if (entries !== Number(count)) throw unrecognised(`its header counts ${count} entries and it holds ${entries}.`);

  const found = new Set<Address>();
  const malformed: SanctionedWallets["malformed"] = [];
  let listed = 0;
  for (const [, id] of xml.matchAll(/<id>([\s\S]*?)<\/id>/g)) {
    const type = field(id!, "idType");
    if (!type?.startsWith(DIGITAL_CURRENCY)) continue;
    listed++;
    const value = field(id!, "idNumber") ?? "";
    const held = value.match(EVM_ADDRESS) ?? [];
    for (const address of held) found.add(getAddress(address));
    if (!held.length && EVM_LIKE.test(value)) malformed.push({ type, value });
  }
  if (!found.size) {
    const what = listed ? "no EVM address" : `no digital currency address, typed "${DIGITAL_CURRENCY}<asset>"`;
    throw new Error(`The SDN list published ${published} names ${what}, so there is no list to print.`);
  }
  const addresses = [...found].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1));
  return { addresses, published, malformed };
}

const reason = (error: unknown) => {
  const { message, cause } = error as Error;
  return cause instanceof Error ? `${message}: ${cause.message}` : message;
};

/** SDN.XML's bytes as the Sanctions List Service serves them. */
export async function download(url = SDN_URL): Promise<Uint8Array> {
  try {
    // The Sanctions List Service refuses a request that names no User-Agent.
    const res = await fetch(url, { headers: { "user-agent": "shipped-agents/blocked-wallets" }, signal: AbortSignal.timeout(300_000) });
    if (!res.ok) throw new Error(`it answered ${res.status} ${res.statusText}`.trim());
    return new Uint8Array(await res.arrayBuffer());
  } catch (error) {
    throw new Error(`Could not download the SDN list from ${url}: ${reason(error)}.`);
  }
}

function read(file: string): Uint8Array {
  try {
    return readFileSync(file);
  } catch (error) {
    throw new Error(`Could not read ${file}: ${(error as NodeJS.ErrnoException).code === "ENOENT" ? "there is no such file" : reason(error)}.`);
  }
}

function text(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw unrecognised("it is not UTF-8 text.");
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const file = args.length === 2 && args[0] === "--file" ? args[1]! : null;
  if (args.length && !file) {
    console.error("Usage: node ops/blocked-wallets.ts [--file <SDN.XML>]");
    process.exit(2);
  }
  try {
    const bytes = file ? read(file) : await download();
    const { addresses, published, malformed } = sanctionedWallets(text(bytes));
    for (const { type, value } of malformed) console.error(`Left out ${value}, listed as "${type}": it is not an EVM address.`);
    console.error(`${addresses.length} addresses from the SDN list published ${published}.`);
    console.error(`sha256 ${createHash("sha256").update(bytes).digest("hex")}  ${file ?? SDN_URL}`);
    process.stdout.write(`${addresses.join(",")}\n`);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
