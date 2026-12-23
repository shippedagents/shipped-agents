import { BlockList, isIP } from "node:net";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

/**
 * Addresses a workroom may never reach though they are public: this Mac's own, every network it sits on, and the
 * address the desk sees its beats come from. src/net.ts refuses only what is not on the public internet, so without
 * this a job could open the router's admin page at the network's public IPv4, or any device on the LAN at its global
 * IPv6, which shares the Mac's prefix. Workrooms dial IPv4 alone (egress.ts), so the router's internet-side IPv6, which
 * the runner cannot learn, is never reached; the IPv6 ranges here refuse a host that lists one of the Mac's addresses.
 */
export interface OwnAddresses {
  /** Whether `address` is this Mac's, on one of its networks, or one it is seen from. */
  has(address: string): boolean;
  /** The address the desk saw a beat come from, as each beat answer says. */
  seen(address: string | null | undefined): void;
}

/** How long one reading of the interfaces is trusted: an address the Mac takes on counts within this. */
export const INTERFACES_MS = 2_000;
/**
 * An IPv6 network as the runner refuses it: a home router is delegated a /56 and may number other networks from it, so
 * the whole /56, whatever longer prefix an interface reports.
 */
export const V6_PREFIX = 56;

type Interfaces = () => NodeJS.Dict<NetworkInterfaceInfo[]>;

/** An IPv4 address written as IPv6 (`::ffff:a.b.c.d`), unwrapped; any other address as it is. */
const unwrap = (address: string) => /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1] ?? address;

/** `address` as plain IPv4, unwrapped from IPv6 if need be, or null when it is not IPv4. */
export const ipv4Of = (address: string | null | undefined): string | null => {
  const plain = address ? unwrap(address) : "";
  return isIP(plain) === 4 ? plain : null;
};

/**
 * Global unicast IPv6 (2000::/3), the only kind widened to its /56. Any other, widened, could swallow more than a
 * network: ::1 as ::/56 holds every IPv4-mapped address (::ffff:0:0/96), and Node's BlockList checks an IPv4 address
 * against those too, so every address on the internet would count as the Mac's own.
 */
const globalV6 = (address: string) => /^[23][0-9a-f]{0,3}:/i.test(address);

/** The subnet an address stands for: an IPv4 address alone, or a global IPv6 address's /56, any other alone. */
function addExact(list: BlockList, address: string) {
  const plain = unwrap(address.split("%")[0]!);
  const family = isIP(plain);
  if (family === 4) list.addAddress(plain, "ipv4");
  else if (family === 6) list.addSubnet(plain, globalV6(plain) ? V6_PREFIX : 128, "ipv6");
}

/**
 * Every interface's network: its IPv4 subnet, and its global IPv6 prefix, never narrower than a /56. Loopback and
 * other internal interfaces are left out: src/net.ts refuses their addresses already, and ::1 widened would match
 * everything (globalV6). Link-local and unique-local IPv6 stay as the interface reports them; src/net.ts refuses
 * those ranges whole.
 */
export function interfaceNetworks(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): BlockList {
  const list = new BlockList();
  for (const info of Object.values(interfaces).flat()) {
    if (!info || info.internal) continue;
    const address = info.address.split("%")[0]!;
    const prefix = info.cidr ? Number(info.cidr.split("/")[1]) : NaN;
    if (!Number.isInteger(prefix)) addExact(list, address);
    else if (info.family === "IPv4") list.addSubnet(address, prefix, "ipv4");
    else list.addSubnet(address, globalV6(address) ? Math.min(prefix, V6_PREFIX) : prefix, "ipv6");
  }
  return list;
}

/**
 * The Mac's own addresses, its interfaces read again once `INTERFACES_MS` has passed. The seen address is kept for
 * each family apart, the latest of each: a Mac with IPv4 and IPv6 may beat over either, and both are its own.
 */
export function ownAddresses({ interfaces = networkInterfaces, now = Date.now }: { interfaces?: Interfaces; now?: () => number } = {}): OwnAddresses {
  let read = -Infinity;
  let networks = new BlockList();
  const seen = new Map<4 | 6, string>();
  let seenList = new BlockList();

  const current = () => {
    if (now() - read < INTERFACES_MS) return networks;
    networks = interfaceNetworks(interfaces());
    read = now();
    return networks;
  };

  return {
    has(address) {
      const plain = unwrap(address.split("%")[0]!);
      const family = isIP(plain);
      if (family === 0) return false;
      const type = family === 4 ? "ipv4" : "ipv6";
      return seenList.check(plain, type) || current().check(plain, type);
    },
    seen(address) {
      if (!address) return;
      const plain = unwrap(address);
      const family = isIP(plain);
      if (family === 0 || seen.get(family as 4 | 6) === plain) return;
      seen.set(family as 4 | 6, plain);
      seenList = new BlockList();
      for (const kept of seen.values()) addExact(seenList, kept);
    },
  };
}

/** No address is the Mac's: for tests whose servers listen on loopback. */
export const NO_OWN: OwnAddresses = { has: () => false, seen: () => {} };
