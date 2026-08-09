/** SHA-1 / SHA-256 helpers over WebCrypto, shared by the parser and compiler. */

import { toHex } from "./md5";

async function digest(algorithm: "SHA-1" | "SHA-256", data: Uint8Array): Promise<Uint8Array> {
  // WebCrypto respects a view's byteOffset/byteLength, so no copy is needed.
  const result = await crypto.subtle.digest(algorithm, data as BufferSource);
  return new Uint8Array(result);
}

export async function sha1Bytes(data: Uint8Array): Promise<Uint8Array> {
  return digest("SHA-1", data);
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  return toHex(await digest("SHA-256", data));
}

export async function sha256HexOfString(text: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(text));
}

/** Constant-time-ish comparison of two equal-length byte arrays. */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}
