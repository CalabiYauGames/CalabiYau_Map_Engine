/**
 * AES-256 in ECB mode.
 *
 * The UGC envelope encrypts its payload with AES-256-ECB keyed by the 32 ASCII
 * bytes of `md5(stored_sha1).hexdigest()`.  WebCrypto exposes CBC/CTR/GCM but
 * not ECB, so a compact table-free implementation is vendored here and bundled
 * into the protected parser pack.
 */

const SBOX = new Uint8Array(256);
const INV_SBOX = new Uint8Array(256);
const RCON = new Uint8Array([0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36, 0x6c, 0xd8, 0xab, 0x4d]);

(function initTables(): void {
  // Build the S-box from the multiplicative inverse in GF(2^8) plus the affine
  // transform, following the FIPS-197 construction.
  const p = new Uint8Array(256);
  const inv = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    p[i] = x;
    // x = x * 3 in GF(2^8).
    x ^= (x << 1) ^ ((x & 0x80) ? 0x11b : 0);
    x &= 0xff;
  }
  let a = 1;
  let b = 1;
  do {
    // a = a * 3, b = b * inverse-of-3 -> inv[a] = b.
    a ^= (a << 1) ^ ((a & 0x80) ? 0x11b : 0);
    a &= 0xff;
    b ^= b << 1;
    b ^= b << 2;
    b ^= b << 4;
    b ^= (b & 0x80) ? 0x09 : 0;
    b &= 0xff;
    inv[a] = b;
  } while (a !== 1);
  inv[0] = 0;
  for (let i = 0; i < 256; i += 1) {
    let s = inv[i];
    s = s ^ ((s << 1) | (s >>> 7)) ^ ((s << 2) | (s >>> 6)) ^ ((s << 3) | (s >>> 5)) ^ ((s << 4) | (s >>> 4)) ^ 0x63;
    SBOX[i] = s & 0xff;
    INV_SBOX[SBOX[i]] = i;
  }
})();

function xtime(value: number): number {
  return ((value << 1) ^ ((value & 0x80) ? 0x11b : 0)) & 0xff;
}

function mul(a: number, b: number): number {
  let result = 0;
  let x = a;
  let y = b;
  while (y) {
    if (y & 1) result ^= x;
    x = xtime(x);
    y >>= 1;
  }
  return result & 0xff;
}

// Precomputed GF(2^8) products so the hot MixColumns paths are table lookups
// rather than per-byte multiply loops -- the difference between a multi-second
// and a sub-second decrypt of a multi-megabyte payload.
function buildMul(coefficient: number): Uint8Array {
  const table = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) table[i] = mul(i, coefficient);
  return table;
}
const M2 = buildMul(2);
const M3 = buildMul(3);
const M9 = buildMul(9);
const M11 = buildMul(11);
const M13 = buildMul(13);
const M14 = buildMul(14);

/** A prepared AES-256 key schedule (60 32-bit words). */
export interface AesKey {
  roundKeys: Uint8Array; // 240 bytes (15 round keys of 16 bytes)
}

export function expandKey(key: Uint8Array): AesKey {
  if (key.length !== 32) throw new Error("AES-256 key must be 32 bytes");
  const rounds = 14;
  const total = 16 * (rounds + 1); // 240
  const w = new Uint8Array(total);
  w.set(key);
  const nk = 8; // 256-bit key = 8 words
  let rcon = 0;
  for (let i = nk; i < total / 4; i += 1) {
    const prev = (i - 1) * 4;
    let t0 = w[prev];
    let t1 = w[prev + 1];
    let t2 = w[prev + 2];
    let t3 = w[prev + 3];
    if (i % nk === 0) {
      // RotWord([o0,o1,o2,o3]) = [o1,o2,o3,o0], then SubWord, then Rcon on byte 0.
      const o0 = t0;
      t0 = SBOX[t1] ^ RCON[rcon];
      t1 = SBOX[t2];
      t2 = SBOX[t3];
      t3 = SBOX[o0];
      rcon += 1;
    } else if (i % nk === 4) {
      // AES-256 applies SubWord on the middle words.
      t0 = SBOX[t0];
      t1 = SBOX[t1];
      t2 = SBOX[t2];
      t3 = SBOX[t3];
    }
    const back = (i - nk) * 4;
    const dst = i * 4;
    w[dst] = w[back] ^ t0;
    w[dst + 1] = w[back + 1] ^ t1;
    w[dst + 2] = w[back + 2] ^ t2;
    w[dst + 3] = w[back + 3] ^ t3;
  }
  return { roundKeys: w };
}

function addRoundKey(state: Uint8Array, roundKeys: Uint8Array, round: number): void {
  const base = round * 16;
  for (let i = 0; i < 16; i += 1) state[i] ^= roundKeys[base + i];
}

function invShiftRows(s: Uint8Array): void {
  let t = s[13];
  s[13] = s[9];
  s[9] = s[5];
  s[5] = s[1];
  s[1] = t;
  t = s[2];
  s[2] = s[10];
  s[10] = t;
  t = s[6];
  s[6] = s[14];
  s[14] = t;
  t = s[3];
  s[3] = s[7];
  s[7] = s[11];
  s[11] = s[15];
  s[15] = t;
}

function invSubBytes(s: Uint8Array): void {
  for (let i = 0; i < 16; i += 1) s[i] = INV_SBOX[s[i]];
}

function invMixColumns(s: Uint8Array): void {
  for (let c = 0; c < 4; c += 1) {
    const i = c * 4;
    const a0 = s[i];
    const a1 = s[i + 1];
    const a2 = s[i + 2];
    const a3 = s[i + 3];
    s[i] = M14[a0] ^ M11[a1] ^ M13[a2] ^ M9[a3];
    s[i + 1] = M9[a0] ^ M14[a1] ^ M11[a2] ^ M13[a3];
    s[i + 2] = M13[a0] ^ M9[a1] ^ M14[a2] ^ M11[a3];
    s[i + 3] = M11[a0] ^ M13[a1] ^ M9[a2] ^ M14[a3];
  }
}

function shiftRows(s: Uint8Array): void {
  let t = s[1];
  s[1] = s[5];
  s[5] = s[9];
  s[9] = s[13];
  s[13] = t;
  t = s[2];
  s[2] = s[10];
  s[10] = t;
  t = s[6];
  s[6] = s[14];
  s[14] = t;
  t = s[3];
  s[3] = s[15];
  s[15] = s[11];
  s[11] = s[7];
  s[7] = t;
}

function subBytes(s: Uint8Array): void {
  for (let i = 0; i < 16; i += 1) s[i] = SBOX[s[i]];
}

function mixColumns(s: Uint8Array): void {
  for (let c = 0; c < 4; c += 1) {
    const i = c * 4;
    const a0 = s[i];
    const a1 = s[i + 1];
    const a2 = s[i + 2];
    const a3 = s[i + 3];
    s[i] = M2[a0] ^ M3[a1] ^ a2 ^ a3;
    s[i + 1] = a0 ^ M2[a1] ^ M3[a2] ^ a3;
    s[i + 2] = a0 ^ a1 ^ M2[a2] ^ M3[a3];
    s[i + 3] = M3[a0] ^ a1 ^ a2 ^ M2[a3];
  }
}

/** Decrypt AES-256-ECB. `data.length` must be a multiple of 16. */
export function aes256EcbDecrypt(key: AesKey, data: Uint8Array): Uint8Array {
  if (data.length % 16 !== 0) throw new Error("AES-ECB input must be block-aligned");
  const out = new Uint8Array(data.length);
  const state = new Uint8Array(16);
  const rk = key.roundKeys;
  for (let offset = 0; offset < data.length; offset += 16) {
    state.set(data.subarray(offset, offset + 16));
    addRoundKey(state, rk, 14);
    for (let round = 13; round >= 1; round -= 1) {
      invShiftRows(state);
      invSubBytes(state);
      addRoundKey(state, rk, round);
      invMixColumns(state);
    }
    invShiftRows(state);
    invSubBytes(state);
    addRoundKey(state, rk, 0);
    out.set(state, offset);
  }
  return out;
}

/** Encrypt AES-256-ECB. `data.length` must be a multiple of 16. */
export function aes256EcbEncrypt(key: AesKey, data: Uint8Array): Uint8Array {
  if (data.length % 16 !== 0) throw new Error("AES-ECB input must be block-aligned");
  const out = new Uint8Array(data.length);
  const state = new Uint8Array(16);
  const rk = key.roundKeys;
  for (let offset = 0; offset < data.length; offset += 16) {
    state.set(data.subarray(offset, offset + 16));
    addRoundKey(state, rk, 0);
    for (let round = 1; round <= 13; round += 1) {
      subBytes(state);
      shiftRows(state);
      mixColumns(state);
      addRoundKey(state, rk, round);
    }
    subBytes(state);
    shiftRows(state);
    addRoundKey(state, rk, 14);
    out.set(state, offset);
  }
  return out;
}
