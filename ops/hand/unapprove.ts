// Sets our wallet's USDG approval for Shipped's registry back to zero, as after a bond that was approved and then not
// posted because the job changed in between.
//
//   node ops/hand/unapprove.ts --key <file> --rpc <url> [--chain 4663] --out <panel folder> [--dry-run]
import { parseArgs } from "node:util";
import { erc20Abi } from "viem";
import { DEEDS, USDG } from "../../src/chain.ts";
import { carry, connect, onUsdg, readJob, signerFor, usdg } from "./job.ts";

export async function main(args: string[] = process.argv.slice(2), say = (line: string) => console.log(line)) {
  const { values } = parseArgs({ args, options: { key: { type: "string" }, rpc: { type: "string" }, chain: { type: "string" }, out: { type: "string" }, "dry-run": { type: "boolean", default: false } } });
  if (!values.rpc || !values.out) throw new Error("--rpc and --out are required: the endpoint, and the panel's folder with job.json.");
  const job = readJob(values.out);
  const { address, account } = signerFor({ dryRun: values["dry-run"], key: values.key, job });
  const { reads } = await connect(values.rpc, values.chain);
  const allowed = await reads.readContract({ address: USDG, abi: erc20Abi, functionName: "allowance", args: [address, DEEDS] });
  if (allowed === 0n) {
    say(`The registry may take nothing of ${address}'s USDG: there is nothing to set back.`);
    return 0n;
  }
  say(`The registry may still take ${usdg(allowed)} of ${address}'s USDG. This sets it back to zero.\n`);
  await carry([onUsdg("Set the approval back to zero", address, "approve", [DEEDS, 0n])], { reads, account, dryRun: values["dry-run"], say });
  return allowed;
}

if (import.meta.main) {
  void main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
