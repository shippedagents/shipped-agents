import { parseSignature, type Hex } from "viem";

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/**
 * The other spellings of one 65-byte signature: upper-case hex, v as 0 or 1, the high-s twin with either v, the last
 * hex digit dropped, and the 64-byte compact form (EIP-2098). viem verifies all but the compact form as the signer's.
 */
export function spellings(signature: Hex): Hex[] {
  const { r, s, yParity } = parseSignature(signature);
  const twin = (N - BigInt(s)).toString(16).padStart(64, "0");
  const flip = 1 - yParity;
  const short = (`${r}${s.slice(2)}${yParity === 1 ? "1c" : "00"}`).slice(0, 131);
  const compact = (BigInt(s) | (BigInt(yParity) << 255n)).toString(16).padStart(64, "0");
  return [
    `0x${signature.slice(2).toUpperCase()}`,
    `${r}${s.slice(2)}0${yParity}`,
    `${r}${twin}${(27 + flip).toString(16)}`,
    `${r}${twin}0${flip}`,
    short as Hex,
    `${r}${compact}`,
  ];
}
