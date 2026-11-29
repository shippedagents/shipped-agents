import type { ClientOptions } from "../src/client.ts";

/**
 * The Shipped SDK's jobs client the app funds and rules on jobs with. Undefined: the client's default, the SDK
 * itself. Only a test build replaces this module, for a local chain that has no Shipped contracts.
 */
export const jobs: ClientOptions["jobs"] = undefined;
