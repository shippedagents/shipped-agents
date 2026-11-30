// Deploys the Engagement Registry against Robinhood Chain's ERC-8004 Identity Registry.
//
//   (cd contracts && forge build) && DEPLOY_RPC_URL=<rpc> DEPLOYER_KEY=<key> node ops/deploy-registry.ts
//
// On any chain but an anvil node (a fork included) it refuses to send unless SHIPPED_MAINNET_GO=yes is set, so a deploy
// that spends real gas is always a deliberate step. The address and the block it was deployed in go to contracts/deployments/<chain>.json;
// the indexer's SA_REGISTRY_FROM_BLOCK comes from that receipt, never from block.number inside a contract.
//
// Sourcify rebuilds the contract from the metadata in contracts/out, so the script refuses to deploy bytecode from
// src/abi that differs from that build, and afterwards checks that the code on chain is the build's runtime code.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, createWalletClient, encodeAbiParameters, http, keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { engagementRegistryBytecode } from "../src/abi/engagement-registry.bytecode.ts";
import { engagementRegistryAbi } from "../src/abi/engagement-registry.ts";
import { chainOf, IDENTITY_REGISTRY } from "../src/chain.ts";

type Artifact = {
  bytecode: { object: `0x${string}` };
  deployedBytecode: { object: `0x${string}`; immutableReferences?: Record<string, { start: number; length: number }[]> };
  rawMetadata: string;
};

const rpc = process.env.DEPLOY_RPC_URL;
const key = process.env.DEPLOYER_KEY;
if (!rpc || !key) throw new Error("Set DEPLOY_RPC_URL and DEPLOYER_KEY.");

const probe = createPublicClient({ transport: http(rpc) });
const chainId = await probe.getChainId();
const client = String(await probe.request({ method: "web3_clientVersion" } as never)).toLowerCase();
const local = client.includes("anvil");
const account = privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as `0x${string}`);
if (!local && process.env.SHIPPED_MAINNET_GO !== "yes") throw new Error(`Chain ${chainId} is not an anvil node, so the deploy spends real gas from ${account.address}. Set SHIPPED_MAINNET_GO=yes to deploy here.`);

const contracts = join(import.meta.dirname, "..", "contracts");
const artifact = readArtifact(join(contracts, "out", "EngagementRegistry.sol", "EngagementRegistry.json"));
if (artifact.bytecode.object !== engagementRegistryBytecode) throw new Error("src/abi/engagement-registry.bytecode.ts is not the bytecode of the current build. Run npm run abi.");

const chain = chainOf(chainId, [rpc]);
const reads = createPublicClient({ chain, transport: http(rpc) });
const name = await reads.readContract({ address: IDENTITY_REGISTRY, abi: [{ type: "function", name: "name", inputs: [], outputs: [{ type: "string" }], stateMutability: "view" }], functionName: "name" });
if (name !== "AgentIdentity") throw new Error(`The Identity Registry answers name() = ${name}; expected AgentIdentity.`);

const hash = await createWalletClient({ account, chain, transport: http(rpc) }).deployContract({ abi: engagementRegistryAbi, bytecode: engagementRegistryBytecode, args: [IDENTITY_REGISTRY] });
const receipt = await reads.waitForTransactionReceipt({ hash });
if (receipt.status !== "success" || !receipt.contractAddress) throw new Error(`The deploy failed in ${hash}.`);
const bound = await reads.readContract({ address: receipt.contractAddress, abi: engagementRegistryAbi, functionName: "getIdentityRegistry" });
if (bound !== IDENTITY_REGISTRY) throw new Error("The registry is bound to the wrong Identity Registry.");

const code = (await reads.getCode({ address: receipt.contractAddress })) ?? "0x";
if (code.toLowerCase() !== runtimeCode(artifact, IDENTITY_REGISTRY)) throw new Error(`The code at ${receipt.contractAddress} is not the runtime code of contracts/out; Sourcify would not match it.`);

const metadata = JSON.parse(artifact.rawMetadata) as { compiler: { version: string }; settings: { evmVersion: string } };
const record = {
  chainId,
  address: receipt.contractAddress,
  identityRegistry: IDENTITY_REGISTRY,
  deployer: account.address,
  tx: hash,
  block: receipt.blockNumber.toString(),
  codeHash: keccak256(code),
  compiler: metadata.compiler.version,
  evmVersion: metadata.settings.evmVersion,
  local,
};
const dir = join(contracts, "deployments");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, `${local ? "local-" : ""}${chainId}.json`), `${JSON.stringify(record, null, 2)}\n`);
console.log(JSON.stringify(record, null, 2));
if (!local) {
  const args = encodeAbiParameters([{ type: "address" }], [IDENTITY_REGISTRY]);
  console.log(`\nVerify on Sourcify:\n  cd contracts && forge verify-contract --chain ${chainId} --verifier sourcify ${receipt.contractAddress} src/EngagementRegistry.sol:EngagementRegistry --constructor-args ${args}`);
}

function readArtifact(path: string): Artifact {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Artifact;
  } catch {
    throw new Error(`No build at ${path}. Run forge build in contracts/ first.`);
  }
}

// The deployed code is the build's runtime code with each immutable (here only the Identity Registry address)
// written in at the offsets the compiler reports.
function runtimeCode(built: Artifact, identityRegistry: `0x${string}`): string {
  const value = encodeAbiParameters([{ type: "address" }], [identityRegistry]).slice(2);
  const code = built.deployedBytecode.object.slice(2).split("");
  for (const refs of Object.values(built.deployedBytecode.immutableReferences ?? {})) {
    for (const { start, length } of refs) {
      if (length !== 32) throw new Error(`Unexpected immutable of ${length} bytes.`);
      code.splice(start * 2, 64, ...value);
    }
  }
  return `0x${code.join("")}`.toLowerCase();
}
