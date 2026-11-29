import { sha256 } from "viem";

/** The one use the skill checker makes of node:crypto: sha256 of a file's bytes, as hex. */
export function createHash(algorithm: string) {
  if (algorithm !== "sha256") throw new Error(`Only sha256 is available in the browser, not ${algorithm}.`);
  let bytes = new Uint8Array(0);
  const hash = {
    update(data: Uint8Array) {
      const next = new Uint8Array(bytes.length + data.length);
      next.set(bytes);
      next.set(data, bytes.length);
      bytes = next;
      return hash;
    },
    digest: (encoding: "hex") => {
      if (encoding !== "hex") throw new Error("Only hex digests are available in the browser.");
      return sha256(bytes).slice(2);
    },
  };
  return hash;
}
