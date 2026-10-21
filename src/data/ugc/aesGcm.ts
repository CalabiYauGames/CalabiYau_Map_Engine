import { gcm } from "@noble/ciphers/aes.js";

// 中文：AES-256-GCM 解密；安全上下文用 WebCrypto，否则退回 noble。

/** Runtime shape needed from Web Crypto; some insecure contexts expose neither method. */
type AesGcmSubtle = Pick<SubtleCrypto, "decrypt" | "importKey">;

function nativeAesGcm(): AesGcmSubtle | null {
  // 中文：HTTP 局域网页面有 crypto 但没有 crypto.subtle。
  const subtle = globalThis.crypto?.subtle as Partial<AesGcmSubtle> | undefined;
  if (typeof subtle?.importKey !== "function" || typeof subtle.decrypt !== "function") return null;
  return subtle as AesGcmSubtle;
}

/**
 * Authenticate and decrypt ciphertext carrying Web Crypto's appended 128-bit GCM tag.
 *
 * LAN pages served over plain HTTP have `crypto`, but not `crypto.subtle`. Keep the
 * native implementation on secure origins and use noble's fixed-16-byte-tag GCM only
 * when the required native surface is absent. Once native decryption starts, every
 * rejection is final: falling back after an `OperationError` could turn an authentication
 * failure into a second, less predictable acceptance path.
 */
export async function decryptAesGcm(
  key: Uint8Array,
  iv: Uint8Array,
  ciphertextAndTag: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  if (key.byteLength !== 32) throw new Error(`AES-256-GCM key must be 32 bytes, got ${key.byteLength}`);
  if (iv.byteLength !== 12) throw new Error(`AES-GCM IV must be 12 bytes, got ${iv.byteLength}`);
  if (ciphertextAndTag.byteLength < 16) {
    throw new Error(`AES-GCM ciphertext must include a 16-byte authentication tag, got ${ciphertextAndTag.byteLength}`);
  }

  const subtle = nativeAesGcm();
  if (subtle) {
    const cryptoKey = await subtle.importKey("raw", key as BufferSource, "AES-GCM", false, ["decrypt"]);
    const plaintext = await subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource, tagLength: 128 },
      cryptoKey,
      ciphertextAndTag as BufferSource,
    );
    return new Uint8Array(plaintext);
  }

  // `gcm.decrypt` verifies the complete 16-byte tag before materialising plaintext.
  return gcm(key, iv).decrypt(ciphertextAndTag);
}
