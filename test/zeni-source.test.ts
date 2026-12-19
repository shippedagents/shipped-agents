import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters, encodeEventTopics, erc20Abi, getAddress, type Address, type PublicClient } from "viem";
import { zeniJob } from "../src/board/contract.ts";
import { confirmedTrade, zeniSource } from "../src/board/zeni-source.ts";
import { USDG } from "../src/chain.ts";

const buyer = getAddress("0x1111111111111111111111111111111111111111");
const trade = "0x4e5890af34bbe6b91d31058a42eb1067d8a3ae8c17da0f438f1f9fb5b8f0f4ef";
const block = {
  number: 136799082n, timestamp: 1797132640n, transactions: [trade],
  hash: "0xb1af480d4f8e93fea6f32b40c9943b84f1a73b6aca6cc13a3b8de4e5010cf04e",
};
function transfer(address: Address, from: Address, to: Address, value: bigint) {
  return {
    address, topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to } }),
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
  };
}
const logs = [69000n, 70800n, 72300n].flatMap((pay, i) => {
  const seller = getAddress("0x" + String(2 + i).repeat(40));
  return [transfer(zeniJob.token, seller, buyer, 300n * 10n ** 18n), transfer(USDG, buyer, seller, pay)];
});
function reader(changes: object = {}) {
  return {
    getChainId: async () => 4663,
    getTransactionReceipt: async () => ({
      transactionHash: trade, from: buyer, to: "0x0000000000000068f116a894984e2db1123eb395", status: "success",
      blockHash: block.hash, blockNumber: block.number, logs, ...changes,
    }),
    getBlock: async () => block,
    readContract: async ({ address, functionName }: { address: string; functionName: string }) =>
      functionName === "information" ? ["1.6"] : address === zeniJob.token ? 18 : 6,
  } as unknown as PublicClient;
}

test("the receipt pairs each payment to a distinct seller using token decimals", async () => {
  const record = await confirmedTrade([reader(), reader()]);
  assert.ok(record.includes(`Buyer ${buyer} received 900 ZENI and paid 0.2121 USDG`));
  assert.equal(record.match(/sent 300 ZENI/g)?.length, 3);
  assert.match(record, /received 0.0723 USDG/);
});

test("incomplete receipts, conflicting readers and changed guide content stop a draft", async () => {
  const wrong = [...logs.slice(0, -1), logs[1]];
  for (const changes of [{ status: "reverted" }, { blockHash: trade }, { logs: wrong }]) {
    await assert.rejects(confirmedTrade([reader(), reader(changes)]), /matching finalized/);
  }
  await assert.rejects(confirmedTrade([reader()]), /matching finalized/);
  await assert.rejects(zeniSource([reader(), reader()], async () => new Response("changed")), /changed seller guide/);
});
