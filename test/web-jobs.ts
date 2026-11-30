import type { ClientOptions } from "../src/client.ts";

/**
 * The jobs client a test build of the web app uses in place of the Shipped SDK: this anvil has no Shipped contracts,
 * so each call goes to the test through a route the test answers. Bigints travel as decimal strings.
 */
const call = async (op: string, ...args: unknown[]) => {
  const response = await fetch("/__test/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op, args }, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) });
  const answer = (await response.json()) as { result?: unknown; error?: string };
  if (answer.error) throw new Error(answer.error);
  return answer.result as never;
};

export const jobs: ClientOptions["jobs"] = (signer) =>
  ({
    get: (id: unknown) => call("get", id),
    check: (id: unknown, agreement: unknown) => call("check", id, agreement),
    fund: (id: unknown, agreement: unknown) => call("fund", id, agreement),
    accept: (id: unknown, reason?: string) => call("accept", id, reason),
    reject: (id: unknown, reason: string) => call("reject", id, reason),
    owed: () => call("owed", signer.address),
    collect: () => call("collect", signer.address),
  }) as never;
