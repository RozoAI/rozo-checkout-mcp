/**
 * Address checks for the bridge and gift tools. Pure, no I/O, no dependency.
 *
 * Same rules as the rozo.ai chat's Scan & Pay (rozo-checkout-agent src/lib/manual-pay-address.ts):
 *   evm      0x + 40 hex; mixed case must be a valid EIP-55 checksum
 *   solana   base58 of 32 bytes that is a point on the ed25519 curve (a wallet, not a program derived address)
 *   stellar  G account with a valid CRC16 checksum (no C contracts, no M muxed accounts)
 */
import { sha256HexOfBytes } from './sha256';

export type AddressFamily = 'evm' | 'solana' | 'stellar';

const MASK64 = (1n << 64n) - 1n;

/** Keccak-f[1600] round constants, from the standard LFSR. */
const ROUND_CONSTANTS: bigint[] = (() => {
  const out: bigint[] = [];
  let r = 1;
  for (let round = 0; round < 24; round++) {
    let c = 0n;
    for (let j = 0; j < 7; j++) {
      r = ((r << 1) ^ ((r >> 7) * 0x71)) % 256;
      if (r & 2) c ^= 1n << BigInt((1 << j) - 1);
    }
    out.push(c);
  }
  return out;
})();

const rotl = (v: bigint, n: number): bigint => ((v << BigInt(n)) | (v >> BigInt(64 - n))) & MASK64;

function keccakF(s: bigint[]): void {
  for (const rc of ROUND_CONSTANTS) {
    // theta
    const c = [0, 1, 2, 3, 4].map((x) => s[x]! ^ s[x + 5]! ^ s[x + 10]! ^ s[x + 15]! ^ s[x + 20]!);
    for (let x = 0; x < 5; x++) {
      const d = c[(x + 4) % 5]! ^ rotl(c[(x + 1) % 5]!, 1);
      for (let y = 0; y < 25; y += 5) s[x + y] = s[x + y]! ^ d;
    }
    // rho and pi
    let x = 1;
    let y = 0;
    let cur = s[1]!;
    for (let t = 0; t < 24; t++) {
      [x, y] = [y, (2 * x + 3 * y) % 5];
      const next = s[x + 5 * y]!;
      s[x + 5 * y] = rotl(cur, (((t + 1) * (t + 2)) / 2) % 64);
      cur = next;
    }
    // chi
    for (let row = 0; row < 25; row += 5) {
      const l = s.slice(row, row + 5);
      for (let i = 0; i < 5; i++) s[row + i] = l[i]! ^ (~l[(i + 1) % 5]! & MASK64 & l[(i + 2) % 5]!);
    }
    // iota
    s[0] = s[0]! ^ rc;
  }
}

/** Keccak-256 (the Ethereum variant, not SHA3-256) of a string, as hex. */
export function keccak256Hex(text: string): string {
  const RATE = 136;
  const input = new TextEncoder().encode(text);
  const padded = new Uint8Array((Math.floor(input.length / RATE) + 1) * RATE);
  padded.set(input);
  padded[input.length] = 0x01;
  padded[padded.length - 1] = padded[padded.length - 1]! | 0x80;
  const state: bigint[] = Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += RATE) {
    for (let i = 0; i < RATE; i++) state[i >> 3] = state[i >> 3]! ^ (BigInt(padded[off + i]!) << BigInt(8 * (i % 8)));
    keccakF(state);
  }
  let out = '';
  for (let i = 0; i < 32; i++) out += Number((state[i >> 3]! >> BigInt(8 * (i % 8))) & 0xffn).toString(16).padStart(2, '0');
  return out;
}

/** EIP-55 checksum form of a 0x address. */
export function toChecksumAddress(address: string): string {
  const lower = address.slice(2).toLowerCase();
  const hash = keccak256Hex(lower);
  return '0x' + [...lower].map((ch, i) => (parseInt(hash[i]!, 16) >= 8 ? ch.toUpperCase() : ch)).join('');
}

function canonicalEvm(address: string): string | null {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return null;
  const body = address.slice(2);
  if (body === body.toLowerCase()) return address;
  const checksummed = toChecksumAddress(address);
  return body === body.toUpperCase() || checksummed === address ? checksummed : null;
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

const hexBytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));

/** The bytes of a string of base58 characters (the caller checks the alphabet and length). */
function base58Bytes(text: string): Uint8Array {
  let n = 0n;
  for (const ch of text) n = n * 58n + BigInt(B58.indexOf(ch));
  const zeros = /^1*/.exec(text)![0].length;
  const hex = n === 0n ? '' : n.toString(16);
  return Uint8Array.from([...Array<number>(zeros).fill(0), ...hexBytes(hex.length % 2 ? `0${hex}` : hex)]);
}

/** The 32 bytes of a base58 Solana address (wallet, token account or program address), or null. */
export function solanaBytes(address: string): Uint8Array | null {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) return null;
  const bytes = base58Bytes(address);
  return bytes.length === 32 ? bytes : null;
}

/** A TRON address: base58check of the version byte 0x41 and 20 bytes, with a double SHA-256 checksum. */
export function isTronAddress(address: string): boolean {
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) return false;
  const bytes = base58Bytes(address);
  if (bytes.length !== 25 || bytes[0] !== 0x41) return false;
  const once = hexBytes(sha256HexOfBytes(bytes.slice(0, 21)));
  return hexBytes(sha256HexOfBytes(once)).slice(0, 4).every((b, i) => b === bytes[21 + i]);
}

const P = 2n ** 255n - 19n;
const mod = (a: bigint): bigint => ((a % P) + P) % P;
function pow(base: bigint, exp: bigint): bigint {
  let r = 1n;
  let b = mod(base);
  for (let e = exp; e > 0n; e >>= 1n) {
    if (e & 1n) r = (r * b) % P;
    b = (b * b) % P;
  }
  return r;
}
const D = mod(-121665n * pow(121666n, P - 2n));

/** Whether 32 bytes are a compressed ed25519 point: x^2 = (y^2 - 1) / (d*y^2 + 1) must have a root. */
export function isOnCurve(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i]!);
  const sign = y >> 255n;
  y &= (1n << 255n) - 1n;
  if (y >= P) return false;
  const y2 = (y * y) % P;
  const x2 = mod((y2 - 1n) * pow(D * y2 + 1n, P - 2n));
  if (x2 === 0n) return sign === 0n;
  return pow(x2, (P - 1n) / 2n) === 1n;
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** A Stellar account (G...): account version byte and a valid StrKey checksum. */
export function isStellarAccount(address: string): boolean {
  if (!/^G[A-Z2-7]{55}$/.test(address)) return false;
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of address) {
    value = ((value << 5) | B32.indexOf(ch)) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >> bits) & 0xff);
    }
  }
  // CRC16-XModem over the version byte and the key, stored little endian in the last two bytes.
  let crc = 0;
  for (const b of bytes.slice(0, 33)) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  // 6 << 3 is the account version byte. The leading G fixes only its first five bits.
  return bytes[0] === 6 << 3 && bytes[33] === (crc & 0xff) && bytes[34] === crc >> 8;
}

/** The address in canonical form for its family, or null when it is not a valid wallet address of that family. */
export function canonicalAddress(family: AddressFamily, address: string): string | null {
  if (family === 'evm') return canonicalEvm(address);
  if (family === 'stellar') return isStellarAccount(address) ? address : null;
  const bytes = solanaBytes(address);
  return bytes && isOnCurve(bytes) ? address : null;
}

/** Same address, compared the way its chain compares it (EVM ignores case). */
export function sameAddress(family: AddressFamily, a: unknown, b: string): boolean {
  return typeof a === 'string' && (family === 'evm' ? a.toLowerCase() === b.toLowerCase() : a === b);
}
