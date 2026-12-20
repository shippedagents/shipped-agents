/**
 * The server name in a TLS ClientHello (RFC 8446 section 4.1.2, the server_name extension of RFC 6066 section 3), read
 * from the first bytes a client sends through a tunnel. The proxy compares it with the host the tunnel was opened to, so
 * a tunnel to an allowed host cannot carry a TLS session to another name served at the same address.
 */

const HANDSHAKE = 22;
const CLIENT_HELLO = 1;
const SERVER_NAME = 0;
const HOST_NAME = 0;
/** The largest TLS record body (2^14) plus the most a record may grow by under protection. */
const RECORD_MAX = (1 << 14) + 2048;

export type Hello = { name: string | null } | "short" | "bad";

class Cut extends Error {}

/** Reads big-endian fields from one buffer, throwing `Cut` past its end. */
class Reader {
  at = 0;
  readonly bytes: Buffer;
  constructor(bytes: Buffer) {
    this.bytes = bytes;
  }
  get left() {
    return this.bytes.length - this.at;
  }
  take(n: number): Buffer {
    if (n > this.left) throw new Cut();
    const part = this.bytes.subarray(this.at, this.at + n);
    this.at += n;
    return part;
  }
  u8 = () => this.take(1)[0]!;
  u16 = () => this.take(2).readUInt16BE(0);
  vector = (lengthBytes: 1 | 2) => this.take(lengthBytes === 1 ? this.u8() : this.u16());
}

/**
 * The SNI host name a ClientHello carries, in lowercase with any trailing dot dropped, or null when it names none;
 * "short" while more bytes are needed; "bad" when the bytes are not a ClientHello, it names two hosts, or it would take
 * more than `max` bytes. The hello may span several records, and any records after it are left alone.
 */
export function helloName(bytes: Buffer, max: number): Hello {
  if (bytes.length > 0 && bytes[0] !== HANDSHAKE) return "bad";
  const parts: Buffer[] = [];
  for (let at = 0; ; ) {
    const handshake = Buffer.concat(parts);
    if (handshake.length >= 4) {
      const length = handshake.readUIntBE(1, 3);
      if (handshake[0] !== CLIENT_HELLO || length > max) return "bad";
      if (handshake.length >= 4 + length) return named(handshake.subarray(4, 4 + length));
    }
    const more = () => (bytes.length > max ? "bad" : "short");
    if (bytes.length - at < 5) return more();
    const length = bytes.readUInt16BE(at + 3);
    if (bytes[at] !== HANDSHAKE || bytes[at + 1] !== 3 || length === 0 || length > RECORD_MAX) return "bad";
    if (bytes.length - at - 5 < length) return more();
    parts.push(bytes.subarray(at + 5, at + 5 + length));
    at += 5 + length;
  }
}

function named(hello: Buffer): Hello {
  try {
    return { name: serverName(new Reader(hello)) };
  } catch (error) {
    if (error instanceof Cut) return "bad";
    throw error;
  }
}

function serverName(hello: Reader): string | null {
  hello.take(2 + 32);
  hello.vector(1);
  hello.vector(2);
  hello.vector(1);
  if (hello.left === 0) return null;
  const extensions = new Reader(hello.vector(2));
  let name: string | null = null;
  let named = false;
  while (extensions.left > 0) {
    const type = extensions.u16();
    const body = new Reader(extensions.vector(2));
    if (type !== SERVER_NAME) continue;
    if (named) throw new Cut();
    named = true;
    const list = new Reader(body.vector(2));
    while (list.left > 0) {
      const kind = list.u8();
      const value = list.vector(2);
      if (kind !== HOST_NAME) continue;
      if (name !== null) throw new Cut();
      name = value.toString("latin1");
    }
  }
  return name === null ? null : name.toLowerCase().replace(/\.$/, "");
}
