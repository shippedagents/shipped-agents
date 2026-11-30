// The Safe Transaction Builder's own checks on an imported batch file, from safe-global/safe-react-apps at
// 118f25df89f781631386e6b279d812dfc837204a: apps/tx-builder/src/lib/checksum.ts, the transaction check and the
// import conversion of src/store/transactionLibraryContext.tsx, and the vector of src/lib/checksum.test.js.
// MIT License, Copyright (c) 2018-2022 Safe Ecosystem Foundation. web3.utils.sha3 is keccak256 of the string; viem's
// keccak256 stands in for it, and viem's encoder for the builder's web3 ABI coder.
import { encodeFunctionData, getAddress, keccak256, stringToBytes, type Abi, type Address, type Hex } from "viem";

export const stringifyReplacer = (_: string, value: any) => (value === undefined ? null : value);

const serializeJSONObject = (json: any): string => {
  if (Array.isArray(json)) {
    return `[${json.map((el) => serializeJSONObject(el)).join(",")}]`;
  }

  if (typeof json === "object" && json !== null) {
    let acc = "";
    const keys = Object.keys(json).sort();
    acc += `{${JSON.stringify(keys, stringifyReplacer)}`;

    for (let i = 0; i < keys.length; i++) {
      acc += `${serializeJSONObject(json[keys[i]!])},`;
    }

    return `${acc}}`;
  }

  return `${JSON.stringify(json, stringifyReplacer)}`;
};

const calculateChecksum = (batchFile: any): string | undefined => {
  const serialized = serializeJSONObject({
    ...batchFile,
    meta: { ...batchFile.meta, name: null },
  });
  const sha = keccak256(stringToBytes(serialized));

  return sha || undefined;
};

export const addChecksum = (batchFile: any) => {
  return {
    ...batchFile,
    meta: {
      ...batchFile.meta,
      checksum: calculateChecksum(batchFile),
    },
  };
};

export const validateChecksum = (batchFile: any): boolean => {
  const targetObj = { ...batchFile };
  const checksum = targetObj.meta.checksum;
  delete targetObj.meta.checksum;

  return calculateChecksum(targetObj) === checksum;
};

export const validateTransactionsInBatch = (batch: any) => {
  const { transactions } = batch;

  return transactions.every((tx: any) => {
    const valueEncodedAsString = typeof tx.value === "string";
    const contractInputsEncodingValid = tx.contractInputsValues === null || Object.values(tx.contractInputsValues || {}).every((input) => typeof input !== "number");

    return valueEncodedAsString && contractInputsEncodingValid;
  });
};

/** What the builder sends for one imported transaction: its `raw` in `convertToProposedTransactions`. */
export const rawOf = (transaction: any): { to: Address; value: bigint; data: Hex } => {
  const method = transaction.contractMethod;
  const encoded = method?.name
    ? encodeFunctionData({ abi: [{ type: "function", name: method.name, inputs: method.inputs, outputs: [], stateMutability: method.payable ? "payable" : "nonpayable" }] as Abi, functionName: method.name, args: method.inputs.map((input: any, i: number) => transaction.contractInputsValues[input.name || i]) })
    : undefined;
  return { to: getAddress(transaction.to), value: BigInt(transaction.value), data: transaction.data || encoded || "0x" };
};

export const vector = {
  checksum: "0x4ecbfd364aa6759983915644e73f8bd411e85a2dc306f252a387c2728c4db64c",
  file: {
    version: "1.0",
    chainId: "4",
    createdAt: 1646321521061,
    meta: {
      name: "test batch file",
      txBuilderVersion: "1.4.0",
      checksum: "",
      createdFromSafeAddress: "0xDF8a1Ce35c9a6ACE153B4e0767942f1E2291a1Aa",
      createdFromOwnerAddress: "0x49d4450977E2c95362C13D3a31a09311E0Ea26A6",
    },
    transactions: [
      {
        to: "0x49d4450977E2c95362C13D3a31a09311E0Ea26A6",
        value: "0",
        contractMethod: { inputs: [{ internalType: "address", name: "paramAddress", type: "address" }], name: "testAddress", payable: false },
        contractInputsValues: { paramAddress: "0x49d4450977E2c95362C13D3a31a09311E0Ea26A6" },
      },
      {
        to: "0x49d4450977E2c95362C13D3a31a09311E0Ea26A6",
        value: "0",
        contractMethod: { inputs: [{ internalType: "bool", name: "paramBool", type: "bool" }], name: "testBool", payable: false },
        contractInputsValues: { paramAddress: "", paramBool: "false" },
      },
      {
        to: "0x49d4450977E2c95362C13D3a31a09311E0Ea26A6",
        value: "2000000000000000000",
        data: "0x42f4579000000000000000000000000049d4450977e2c95362c13d3a31a09311e0ea26a6",
      },
    ],
  },
};
