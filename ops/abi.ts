// Regenerates src/abi from the Foundry build. Run after `forge build` in contracts/.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const artifact = JSON.parse(readFileSync("contracts/out/EngagementRegistry.sol/EngagementRegistry.json", "utf8"));
const header = "// Generated from contracts/out by ops/abi.ts. Do not edit.\n";
mkdirSync("src/abi", { recursive: true });
writeFileSync("src/abi/engagement-registry.ts", `${header}export const engagementRegistryAbi = ${JSON.stringify(artifact.abi, null, 2)} as const;\n`);
writeFileSync("src/abi/engagement-registry.bytecode.ts", `${header}export const engagementRegistryBytecode = "${artifact.bytecode.object}" as const;\n`);
