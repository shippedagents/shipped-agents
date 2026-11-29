import { test } from "node:test";
import assert from "node:assert/strict";
import { hashDomain, hashStruct, hashTypedData, keccak256, toBytes, toHex } from "viem";
import { bindingOf, domainOf, engagementTypedData, engagementTypes, providerTypedData, providerTypes } from "../src/registry.ts";

// Reference values for the registry's typed data and binding. contracts/test/EngagementRegistry.t.sol checks the
// contract against the same values (test_publishedValues).
const registry = "0x1111111111111111111111111111111111111111";
const terms = keccak256(toBytes("terms"));

test("type hashes match the reference values", () => {
  assert.equal(keccak256(toHex("Provider(uint256 agentId,address provider,address owner,uint256 nonce,uint256 deadline)")), "0xdf718c73114de26554b9a09fb3d7a596901e7eb91a95f7d97bbac18ca8ab03b5");
  assert.equal(keccak256(toHex("Engagement(uint256 agentId,address client,address provider,uint64 start,uint64 end,bytes32 termsHash,uint256 nonce,uint256 deadline)")), "0x07fb3c430d85b05e91024a8c2c1a2d450a9e8417345ff2883366dde2bd99a6ad");
});

test("domain separator matches the reference value", () => {
  const separator = hashDomain({ domain: domainOf(1, registry) as never, types: { EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }] } });
  assert.equal(separator, "0x78a4a8c41198c1aca1cc57e59ea743642dc32a439c6bcb2b2641ac55669ef30c");
});

test("engagement struct hash and digest match the reference values", () => {
  const message = { agentId: 22n, client: "0x2222222222222222222222222222222222222222", provider: "0x3333333333333333333333333333333333333333", start: 0n, end: 1830000000n, termsHash: terms, nonce: 1n, deadline: 1800003600n } as const;
  assert.equal(hashStruct({ data: message, primaryType: "Engagement", types: engagementTypes }), "0x4cb401018a6f2d19d20baf7e2fd065014fbb24ad4900bc094984d2b1b6205f25");
  assert.equal(hashTypedData(engagementTypedData(1, registry, message)), "0x7a9751389de5515034a0eb9d46d0bd3f70bf6912d996561f80405cfec3a97aac");
});

test("provider struct hash and digest match the reference values", () => {
  const message = { agentId: 22n, provider: "0x3333333333333333333333333333333333333333", owner: "0x4444444444444444444444444444444444444444", nonce: 1n, deadline: 1800003600n } as const;
  assert.equal(hashStruct({ data: message, primaryType: "Provider", types: providerTypes }), "0x642c70f0003df2f8b35efbf24e404ea3b4b0569962e06b0a023a3878627998b8");
  assert.equal(hashTypedData(providerTypedData(1, registry, message)), "0xc22a0c25872dda110b01aefe1c831a9999de31eb7c32477f37043eecbe4d6258");
});

test("binding matches the reference value", () => {
  assert.equal(bindingOf(1, "0x5555555555555555555555555555555555555555", 22n, "0x6666666666666666666666666666666666666666"), "0x398cf991b3c68dbb4a3a498fb567b5f67fb3ef33cfcde29b8a66bee2787e2591");
});
