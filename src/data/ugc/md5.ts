/**
 * Minimal MD5 for UGC AES key derivation.
 *
 * The game derives its AES-256 key as `md5(stored_sha1).hexdigest()` -- the 32
 * lowercase hex characters become the 32 ASCII key bytes.  WebCrypto does not
 * offer MD5, so it is vendored here (and bundled into the protected parser
 * pack) rather than pulled from an un-obfuscated dependency.
 */

const S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const K = new Int32Array(64);
for (let i = 0; i < 64; i += 1) {
  // K[i] = floor(2^32 * abs(sin(i + 1))), kept as a signed 32-bit word.
  K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;
}

function rotl(value: number, count: number): number {
  return (value << count) | (value >>> (32 - count));
}

/** Return the 16-byte MD5 digest of `input`. */
export function md5(input: Uint8Array): Uint8Array {
  const length = input.length;
  const bitLength = length * 8;
  // Padded length: message + 0x80 + zeros to 56 mod 64 + 8-byte length.
  const paddedLength = ((length + 8) >> 6) * 64 + 64;
  const bytes = new Uint8Array(paddedLength);
  bytes.set(input);
  bytes[length] = 0x80;
  // 64-bit little-endian bit length (high word omitted; inputs never exceed 2^32 bits here).
  bytes[paddedLength - 8] = bitLength & 0xff;
  bytes[paddedLength - 7] = (bitLength >>> 8) & 0xff;
  bytes[paddedLength - 6] = (bitLength >>> 16) & 0xff;
  bytes[paddedLength - 5] = (bitLength >>> 24) & 0xff;

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const words = new Int32Array(16);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      words[i] = bytes[j] | (bytes[j + 1] << 8) | (bytes[j + 2] << 16) | (bytes[j + 3] << 24);
    }

    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let i = 0; i < 64; i += 1) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) & 15;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) & 15;
      }
      const sum = (a + f + K[i] + words[g]) | 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotl(sum, S[i])) | 0;
    }

    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }

  const digest = new Uint8Array(16);
  const write = (value: number, at: number): void => {
    digest[at] = value & 0xff;
    digest[at + 1] = (value >>> 8) & 0xff;
    digest[at + 2] = (value >>> 16) & 0xff;
    digest[at + 3] = (value >>> 24) & 0xff;
  };
  write(a0, 0);
  write(b0, 4);
  write(c0, 8);
  write(d0, 12);
  return digest;
}

const HEX = "0123456789abcdef";

/** Lowercase hex of a byte array, matching Python's `bytes.hex()`. */
export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += HEX[bytes[i] >>> 4] + HEX[bytes[i] & 0x0f];
  }
  return out;
}
