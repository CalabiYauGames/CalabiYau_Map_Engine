// @vitest-environment node
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decryptAesGcm } from "../data/ugc/aesGcm";
import { assembleKey } from "../generated/packKey";

const here = dirname(fileURLToPath(import.meta.url));
const PACK = resolve(here, "../generated/ugc.pack");

interface PackParts {
  key: Uint8Array<ArrayBuffer>;
  iv: Uint8Array<ArrayBuffer>;
  ciphertextAndTag: Uint8Array<ArrayBuffer>;
}

function currentPack(): PackParts {
  const bytes = Uint8Array.from(readFileSync(PACK));
  if (bytes.byteLength < 12 + 16) throw new Error(`encrypted UGC pack is too small: ${bytes.byteLength} bytes`);
  return {
    key: assembleKey(),
    iv: bytes.slice(0, 12),
    ciphertextAndTag: bytes.slice(12),
  };
}

async function decryptNatively(parts: PackParts): Promise<Uint8Array<ArrayBuffer>> {
  const cryptoKey = await webcrypto.subtle.importKey("raw", parts.key, "AES-GCM", false, ["decrypt"]);
  return new Uint8Array(await webcrypto.subtle.decrypt(
    { name: "AES-GCM", iv: parts.iv, tagLength: 128 },
    cryptoKey,
    parts.ciphertextAndTag,
  ));
}

describe("AES-GCM LAN fallback", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("matches native Web Crypto when decrypting the actual protected UGC pack", async () => {
    const parts = currentPack();
    const expected = await decryptNatively(parts);
    vi.stubGlobal("crypto", webcrypto);

    const actual = await decryptAesGcm(parts.key, parts.iv, parts.ciphertextAndTag);

    expect(actual).toEqual(expected);
    expect([...actual.subarray(0, 8)]).toEqual([0, 97, 115, 109, 1, 0, 0, 0]);
    expect(WebAssembly.Module.imports(new WebAssembly.Module(actual))).toEqual([]);
  });

  it.each([
    ["subtle", {}],
    ["importKey", { subtle: { decrypt: vi.fn() } }],
    ["decrypt", { subtle: { importKey: vi.fn() } }],
  ])("decrypts the actual pack when native %s is unavailable", async (_label, cryptoStub) => {
    const parts = currentPack();
    const expected = await decryptNatively(parts);
    vi.stubGlobal("crypto", cryptoStub);

    await expect(decryptAesGcm(parts.key, parts.iv, parts.ciphertextAndTag)).resolves.toEqual(expected);
  });

  it("rejects both ciphertext and authentication-tag tampering without Web Crypto", async () => {
    const parts = currentPack();
    vi.stubGlobal("crypto", {});
    const corruptedCiphertext = parts.ciphertextAndTag.slice();
    corruptedCiphertext[0] ^= 0x01;
    const corruptedTag = parts.ciphertextAndTag.slice();
    corruptedTag[corruptedTag.byteLength - 1] ^= 0x01;

    await expect(decryptAesGcm(parts.key, parts.iv, corruptedCiphertext)).rejects.toThrow(/invalid tag/i);
    await expect(decryptAesGcm(parts.key, parts.iv, corruptedTag)).rejects.toThrow(/invalid tag/i);
  });

  it("rejects malformed AES-256-GCM pack fields before selecting an implementation", async () => {
    const parts = currentPack();
    vi.stubGlobal("crypto", {});

    await expect(decryptAesGcm(new Uint8Array(31), parts.iv, parts.ciphertextAndTag))
      .rejects.toThrow("key must be 32 bytes");
    await expect(decryptAesGcm(parts.key, new Uint8Array(11), parts.ciphertextAndTag))
      .rejects.toThrow("IV must be 12 bytes");
    await expect(decryptAesGcm(parts.key, parts.iv, new Uint8Array(15)))
      .rejects.toThrow("include a 16-byte authentication tag");
  });

  it("never falls back after native authentication rejects with OperationError", async () => {
    const parts = currentPack();
    const operationError = new DOMException("authentication failed", "OperationError");
    const importKey = vi.fn().mockResolvedValue({} as CryptoKey);
    const decrypt = vi.fn().mockRejectedValue(operationError);
    vi.stubGlobal("crypto", { subtle: { importKey, decrypt } });

    await expect(decryptAesGcm(parts.key, parts.iv, parts.ciphertextAndTag)).rejects.toBe(operationError);
    expect(importKey).toHaveBeenCalledOnce();
    expect(decrypt).toHaveBeenCalledOnce();
  });
});
