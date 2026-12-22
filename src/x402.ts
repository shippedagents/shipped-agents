import { publicActions, type LocalAccount } from "viem";
import { x402Facilitator } from "@x402/core/facilitator";
import type { FacilitatorClient } from "@x402/core/server";
import type { SupportedResponse } from "@x402/core/types";
import { toFacilitatorEvmSigner } from "@x402/evm";
import { registerExactEvmScheme as registerFacilitator } from "@x402/evm/exact/facilitator";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { x402ResourceServer } from "@x402/hono";
import type { Chains } from "./chain.ts";
import { spending } from "./gas.ts";
import { exactPayload, paymentIdOf } from "./settlement.ts";
import type { Config } from "./config.ts";

export const networkOf = (chainId: number) => `eip155:${chainId}` as const;

/**
 * What x402's exact EVM check says when its first read, the payer's code, failed: the chain did not answer, and the
 * signature was never checked. Its library does not export the reason.
 */
export const PAYER_UNREAD = "invalid_exact_evm_failed_to_verify_signature";

/**
 * Settles x402 payments on Robinhood Chain without a hosted facilitator: the desk's own wallet submits the client's
 * signed USDG authorization and pays its gas. A hosted facilitator would be one more party able to stall payments.
 */
export function localFacilitator(chains: Chains, account: LocalAccount): FacilitatorClient {
  const wallet = chains.writer(account).extend(publicActions);
  const signer = toFacilitatorEvmSigner(
    {
      address: account.address,
      readContract: (args: unknown) => wallet.readContract(args as never),
      verifyTypedData: (args: unknown) => wallet.verifyTypedData(args as never),
      writeContract: (args: unknown) => wallet.writeContract(args as never),
      sendTransaction: (args: unknown) => wallet.sendTransaction(args as never),
      waitForTransactionReceipt: (args: unknown) => wallet.waitForTransactionReceipt(args as never),
      getCode: (args: unknown) => wallet.getCode(args as never),
    } as never,
    { confirmationTimeoutMs: 120_000 },
  );
  const facilitator = registerFacilitator(new x402Facilitator(), { signer, networks: networkOf(chains.chain.id) });
  return {
    verify: (payload, requirements) => facilitator.verify(payload, requirements),
    settle: (payload, requirements) => {
      const paymentId = paymentIdOf(exactPayload.parse(payload.payload).authorization);
      return spending({ purpose: "till", paymentId }, () => facilitator.settle(payload, requirements));
    },
    getSupported: async () => facilitator.getSupported() as SupportedResponse,
  };
}

/**
 * Who settles the desk's x402 payments: the desk's own facilitator, on every network it takes payment on. Without a
 * revenue wallet the desk takes no x402 payments.
 */
export function facilitatorFor(config: Pick<Config, "revenueWallet" | "chainId">, chains: Chains, desk: LocalAccount): FacilitatorClient | null {
  if (!config.revenueWallet) return null;
  return localFacilitator(chains, desk);
}

export function resourceServer(chains: Chains, facilitator: FacilitatorClient) {
  return new x402ResourceServer(facilitator).register(networkOf(chains.chain.id), new ExactEvmScheme());
}
