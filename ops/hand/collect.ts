// Sends our agent's wallet what Shipped's registry owes it: the price and the bond after an acceptance, less Shipped's
// fee, or the bond's share after a silence.
//
//   node ops/hand/collect.ts --key <file> --rpc <url> [--chain 4663] [--dry-run]
import { parseArgs } from "node:util";
import { deedsAbi } from "@shippedcalls/sdk";
import { DEEDS, USDG } from "../../src/chain.ts";
import { carry, connect, keyFrom, onRegistry, usdg } from "./job.ts";

export async function main(args: string[] = process.argv.slice(2), say = (line: string) => console.log(line)) {
  const { values } = parseArgs({ args, options: { key: { type: "string" }, rpc: { type: "string" }, chain: { type: "string" }, "dry-run": { type: "boolean", default: false } } });
  if (!values.rpc) throw new Error("--rpc is required: a Robinhood Chain endpoint, or a fork's.");
  const account = keyFrom(values.key);
  const { reads } = await connect(values.rpc, values.chain);
  const owed = (await reads.readContract({ address: DEEDS, abi: deedsAbi, functionName: "owed", args: [account.address, USDG] })) as bigint;
  if (owed === 0n) throw new Error(`The registry owes ${account.address} nothing in USDG.`);
  say(`The registry owes ${account.address} ${usdg(owed)}.\n`);
  await carry([onRegistry("Collect it", account.address, "withdrawFor", [account.address, USDG])], { reads, account, rpc: values.rpc, dryRun: values["dry-run"], say });
  return owed;
}

if (import.meta.main) {
  void main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
