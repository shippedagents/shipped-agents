import { createHash } from "node:crypto";
import { erc20Abi, formatUnits, getAddress, parseAbi, parseEventLogs, type PublicClient } from "viem";
import { CHAIN_ID, USDG, type Chains } from "../chain.ts";
import { requireBoard, zeniJob } from "./contract.ts";
import { readersOf } from "./witness.ts";

const trade = "0x4e5890af34bbe6b91d31058a42eb1067d8a3ae8c17da0f438f1f9fb5b8f0f4ef";
const blockHash = "0xb1af480d4f8e93fea6f32b40c9943b84f1a73b6aca6cc13a3b8de4e5010cf04e";
const seaport = getAddress("0x0000000000000068f116a894984e2db1123eb395");
const guideHash = "f4ac96bb3802d94e009192aa81950ff289e0780eb06cea280e475c0081b15746";
const info = parseAbi(["function information() view returns (string,bytes32,address)"]);

// Only a reviewed guide revision can supply this description. Its commands never enter the prompt.
async function sellerGuide(load: typeof fetch) {
  const response = await load(zeniJob.origin + "/otc.md", {
    redirect: "error", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(10_000),
  });
  requireBoard(response.ok && !response.redirected && response.body, "The seller guide is unavailable.");
  const digest = createHash("sha256");
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    requireBoard(size <= 8192, "Unexpected seller guide length.");
    digest.update(chunk);
  }
  requireBoard(digest.digest("hex") === guideHash, "Review the changed seller guide before drafting.");
  return "The seller guide covers registration, finding buyer requests, quoting quantity and price, exact approval, sealed offers, the 30 minute maximum lifetime and final settlement. It does not explain how to check for partial fills or clear a remaining allowance after expiry.";
}

async function tradeRecord(client: PublicClient) {
  const [id, receipt, finalized, block, version, zeniDecimals, usdgDecimals] = await Promise.all([
    client.getChainId(), client.getTransactionReceipt({ hash: trade }), client.getBlock({ blockTag: "finalized" }),
    client.getBlock({ blockNumber: 136799082n }),
    client.readContract({ address: seaport, abi: info, functionName: "information" }),
    ...[zeniJob.token, USDG].map(address => client.readContract({ address, abi: erc20Abi, functionName: "decimals" })),
  ]);
  requireBoard(id === CHAIN_ID && finalized.number >= block.number && block.hash === blockHash
    && receipt.blockHash === blockHash && receipt.blockNumber === block.number && receipt.transactionHash === trade
    && block.transactions.includes(trade) && receipt.status === "success" && receipt.to && getAddress(receipt.to) === seaport
    && version[0] === "1.6" && zeniDecimals === 18 && usdgDecimals === 6, "Check the finalized Seaport receipt.");
  const buyer = getAddress(receipt.from);
  const transfers = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs, strict: true });
  const sales = transfers.filter(log => getAddress(log.address) === zeniJob.token);
  const payments = transfers.filter(log => getAddress(log.address) === getAddress(USDG));
  requireBoard(transfers.length === 6 && sales.length === 3 && payments.length === 3
    && new Set(sales.map(log => log.args.from)).size === 3, "Unexpected trade participants.");
  let quantity = 0n;
  let amount = 0n;
  const lines = sales.map(({ args }) => {
    const matches = payments.filter(({ args: p }) => p.from === buyer && p.to === args.from);
    requireBoard(args.to === buyer && args.from !== buyer && args.value > 0n && matches.length === 1
      && matches[0]!.args.value > 0n, "Unpaired sale or payment.");
    const paid = matches[0]!.args.value;
    amount += paid;
    quantity += args.value;
    return `Seller ${args.from} sent ${formatUnits(args.value, zeniDecimals)} ZENI and received ${formatUnits(paid, usdgDecimals)} USDG.`;
  });
  return [
    `Robinhood Chain 4663, block ${block.number}, ${new Date(Number(block.timestamp) * 1000).toISOString()}. One successful Seaport 1.6 transaction.`,
    `Buyer ${buyer} received ${formatUnits(quantity, zeniDecimals)} ZENI and paid ${formatUnits(amount, usdgDecimals)} USDG.`,
    ...lines,
  ].join("\n");
}

export async function confirmedTrade(readers: readonly PublicClient[]) {
  const results = await Promise.allSettled(readers.map(tradeRecord));
  const records = results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
  requireBoard(records.length >= 2 && records.every(record => record === records[0]), "Two matching finalized trade records are required.");
  return records[0]!;
}

export async function zeniSource(readers: readonly PublicClient[], load = fetch) {
  const [record, guide] = await Promise.all([confirmedTrade(readers), sellerGuide(load)]);
  return record + "\n" + guide;
}

export async function zeniBrief(source: string, chains: Chains) {
  requireBoard(chains.chain.id === CHAIN_ID && source === await zeniSource(readersOf(chains.urls)), "The trade reference changed.");
  return [
    "Check the claim that one buyer bought 900 ZENI from three sellers for 0.2121 USDG in one Seaport 1.6 transaction.",
    "Use the supplied receipt and seller guide summary. State whether each part matches. Include all four public wallet addresses and the exact amounts for each seller and the buyer.",
    "End with one or two lines about anything unclear in the guide for sellers. Plain text, work only.",
  ].join("\n");
}
