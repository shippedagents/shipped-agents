import { chmodSync, closeSync, constants, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { queued } from "./chain.ts";
import { writeAtomic, type Sealer } from "./seal.ts";

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Wallet keys generated at random inside the runtime and kept on disk only in sealed form. dstack's SDK warns against
 * holding assets in a key derived with `getKey`, so the derived key only seals; it never signs.
 *
 * A retired key is kept, sealed, under `keys/retired/`: funds can still arrive at its address after a rotation, and only
 * the key can move them. A key that never holds funds, such as a seat's trading key, is destroyed instead. Names are
 * never reused. Every account it returns sends through the per-address queue.
 */
export function keystore(dir: string, sealer: Sealer) {
  const root = join(dir, "keys");
  const retired = join(root, "retired");
  for (const path of [root, retired]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    chmodSync(path, 0o700);
  }
  const check = (name: string) => {
    if (!NAME.test(name)) throw new Error(`Key name ${JSON.stringify(name)} is not allowed.`);
    return name;
  };
  const pathOf = (name: string) => join(root, `${check(name)}.sealed`);
  const retiredPath = (name: string) => join(retired, `${check(name)}.sealed`);
  const destroyedPath = (name: string) => join(retired, `${check(name)}.destroyed`);
  const label = (name: string) => `key:${name}`;

  function read(path: string, name: string): PrivateKeyAccount {
    const plain = sealer.open(readFileSync(path), label(name));
    try {
      return queued(privateKeyToAccount(plain.toString("utf8") as `0x${string}`));
    } finally {
      plain.fill(0);
    }
  }

  function create(name: string): PrivateKeyAccount {
    const path = pathOf(name);
    if (existsSync(path) || existsSync(retiredPath(name)) || existsSync(destroyedPath(name))) throw new Error(`Key ${name} already exists.`);
    const key = generatePrivateKey();
    const plain = Buffer.from(key);
    try {
      writeAtomic(path, sealer.seal(plain, label(name)));
    } finally {
      plain.fill(0);
    }
    return queued(privateKeyToAccount(key));
  }

  const names = (at: string) => readdirSync(at).filter((f) => f.endsWith(".sealed")).map((f) => f.slice(0, -".sealed".length)).sort();
  const sync = () => {
    for (const path of [root, retired]) {
      const fd = openSync(path, constants.O_RDONLY);
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
  };

  return {
    has: (name: string) => existsSync(pathOf(name)),
    load: (name: string) => read(pathOf(name), name),
    create,
    loadOrCreate: (name: string) => (existsSync(pathOf(name)) ? read(pathOf(name), name) : create(name)),
    list: () => names(root),
    retired: () => names(retired),
    loadRetired: (name: string) => read(retiredPath(name), name),
    /** Moves a key out of use. It stays sealed and readable with `loadRetired`. */
    retire(name: string) {
      const from = pathOf(name);
      if (!existsSync(from)) throw new Error(`Key ${name} does not exist.`);
      renameSync(from, retiredPath(name));
      sync();
    },
    /**
     * Deletes a key that never holds funds: its sealed file goes, so the desk can no longer sign with it, and an empty
     * marker keeps its name from being used again. A sealed backup of the data directory taken before keeps the key
     * until that backup is replaced.
     */
    destroy(name: string) {
      const path = pathOf(name);
      if (!existsSync(path)) throw new Error(`Key ${name} does not exist.`);
      writeAtomic(destroyedPath(name), Buffer.alloc(0));
      unlinkSync(path);
      sync();
    },
  };
}

export type Keystore = ReturnType<typeof keystore>;
