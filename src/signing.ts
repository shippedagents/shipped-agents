/**
 * The texts a wallet signs (EIP-191) to read or act on what it holds at the desk. No Node-only import, so a browser
 * client signs exactly what the desk checks.
 */
export const readMessage = (taskId: string, at: number) => `Shipped Agents\nRead task ${taskId}\nAt ${at}`;
export const seatReadMessage = (agentId: string, at: number) => `Shipped Agents\nRead seat ${agentId}\nAt ${at}`;
/** An action on a seat: the seat, the unix time, and a hash of what the action asks for. */
export const seatMessage = (agentId: string, at: number, contentHash: string) => `Shipped Agents seat ${agentId}\n${at}\n${contentHash}`;
/** A product owner's submission, update or withdrawal. */
export const catalogMessage = (productId: string, at: number, contentHash: string) => `Shipped Agents catalog ${productId}\n${at}\n${contentHash}`;
