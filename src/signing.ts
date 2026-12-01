/**
 * The texts a wallet signs (EIP-191, and EIP-712 for a payee's statements) to read or act on what it holds at the desk.
 * No Node-only import, so a browser client signs exactly what the desk checks.
 */
export const readMessage = (taskId: string, at: number) => `Shipped Agents\nRead task ${taskId}\nAt ${at}`;
export const seatReadMessage = (agentId: string, at: number) => `Shipped Agents\nRead seat ${agentId}\nAt ${at}`;
/** A wallet's list of its own hires on one desk, named by its public address: each nonce is taken once. */
export const hiresMessage = (wallet: string, desk: string, at: number, nonce: string) => `Shipped Agents\nRead the hires of ${wallet}\nDesk ${desk}\nAt ${at}\nNonce ${nonce}`;
/** An action on a seat: the seat, the unix time, and a hash of what the action asks for. */
export const seatMessage = (agentId: string, at: number, contentHash: string) => `Shipped Agents seat ${agentId}\n${at}\n${contentHash}`;
/** A product owner's submission, update or withdrawal. */
export const catalogMessage = (productId: string, at: number, contentHash: string) => `Shipped Agents catalog ${productId}\n${at}\n${contentHash}`;

const payeeDomain = (chainId: number) => ({ name: "Shipped Agents", version: "1", chainId }) as const;

/**
 * A payee wallet's statement (EIP-712) that payments to it count toward a catalog product its owner lists on this desk.
 * The desk takes it until `deadline`, in unix seconds.
 */
export const payeeTypedData = (chainId: number, message: { product: string; owner: `0x${string}`; desk: string; deadline: bigint }) =>
  ({
    domain: payeeDomain(chainId),
    types: { Payee: [{ name: "product", type: "string" }, { name: "owner", type: "address" }, { name: "desk", type: "string" }, { name: "deadline", type: "uint256" }] },
    primaryType: "Payee",
    message,
  }) as const;

/** A payee wallet's statement (EIP-712) that payments to it do not count toward a catalog product. */
export const payeeReleaseTypedData = (chainId: number, message: { product: string; desk: string; deadline: bigint }) =>
  ({
    domain: payeeDomain(chainId),
    types: { PayeeRelease: [{ name: "product", type: "string" }, { name: "desk", type: "string" }, { name: "deadline", type: "uint256" }] },
    primaryType: "PayeeRelease",
    message,
  }) as const;
