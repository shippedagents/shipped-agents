import { createWalletClient, custom, getAddress, type Account, type Address, type Hex, type Transport, type TypedDataDefinition } from "viem";
import { ShippedError } from "./errors.ts";

/** Any EIP-1193 provider: a browser wallet, WalletConnect, a hardware wallet bridge. */
export interface Eip1193 {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
}

/** A viem account that signs locally (`privateKeyToAccount`, a keystore account), or an EIP-1193 wallet. */
export type Wallet = Account | Eip1193;

/** One wallet, behind the three things the client asks of it. */
export interface Signer {
  address: Address;
  /** For transactions through the Shipped SDK and viem: a local account, or the wallet's address as a JSON-RPC account. */
  account: Account;
  /** The wallet's own transport, for an EIP-1193 wallet; transactions go through it so the wallet signs them. */
  transport: Transport | null;
  signMessage(message: string): Promise<Hex>;
  signTypedData(data: TypedDataDefinition): Promise<Hex>;
}

export const isProvider = (wallet: Wallet): wallet is Eip1193 => typeof (wallet as Eip1193).request === "function" && !("address" in wallet);

export async function signerOf(wallet: Wallet): Promise<Signer> {
  if (!isProvider(wallet)) {
    const account = wallet;
    if (account.type !== "local" || !account.signMessage || !account.signTypedData) throw new ShippedError("bad_wallet", "The wallet cannot sign. Pass a local viem account, such as privateKeyToAccount(key), or an EIP-1193 wallet.");
    return {
      address: getAddress(account.address),
      account,
      transport: null,
      signMessage: (message) => account.signMessage!({ message }),
      signTypedData: (data) => account.signTypedData!(data as never),
    };
  }
  const transport = custom(wallet);
  const client = createWalletClient({ transport });
  const [first] = await client.requestAddresses().catch((error: unknown) => {
    throw new ShippedError("wallet_refused", "The wallet did not share an address. Open it, allow this site, and try again.", { cause: error });
  });
  if (!first) throw new ShippedError("wallet_refused", "The wallet has no account. Add one, then try again.");
  const address = getAddress(first);
  return {
    address,
    account: { address, type: "json-rpc" },
    transport,
    signMessage: (message) => client.signMessage({ account: address, message }),
    signTypedData: (data) => client.signTypedData({ account: address, ...(data as object) } as never),
  };
}
