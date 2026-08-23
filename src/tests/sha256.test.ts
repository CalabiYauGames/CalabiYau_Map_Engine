import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../api/sha256";

function bytesOf(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer;
}

function nodeDigest(buffer: ArrayBuffer): string {
  return createHash("sha256").update(new Uint8Array(buffer)).digest("hex");
}

describe("sha256Hex", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("hashes an empty input when crypto itself is absent", async () => {
    vi.stubGlobal("crypto", undefined);
    await expect(sha256Hex(bytesOf(""))).resolves.toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  it("uses standard ASCII, Chinese and binary vectors when subtle is absent", async () => {
    vi.stubGlobal("crypto", {});
    await expect(sha256Hex(bytesOf("abc"))).resolves.toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    await expect(sha256Hex(bytesOf("卡拉彼丘"))).resolves.toBe(
      "656c468fe731919cd37b49b7c6cab0ee328eec0cc6a71120e281d131d1ae737c",
    );
    await expect(sha256Hex(new Uint8Array([0x00, 0xff, 0x80, 0x7f, 1, 2, 3, 4]).buffer)).resolves.toBe(
      "3251151520486455d01fe3d9b76550b6e93f0505cf434acfbb474932c8fc0605",
    );
  });

  it("matches Node across every padding and block boundary", async () => {
    vi.stubGlobal("crypto", {});
    for (const length of [55, 56, 63, 64, 65, 127, 128, 129, 4097, 14 * 1024 * 1024 + 13]) {
      const bytes = new Uint8Array(new ArrayBuffer(length));
      for (let index = 0; index < length; index += 1) bytes[index] = (index * 131 + length) & 0xff;
      await expect(sha256Hex(bytes.buffer)).resolves.toBe(nodeDigest(bytes.buffer));
    }
  });

  it("prefers native Web Crypto when digest is available", async () => {
    const nativeDigest = new Uint8Array(32).fill(0xab).buffer;
    const digest = vi.fn().mockResolvedValue(nativeDigest);
    vi.stubGlobal("crypto", { subtle: { digest } });
    await expect(sha256Hex(bytesOf("native"))).resolves.toBe("ab".repeat(32));
    expect(digest).toHaveBeenCalledOnce();
  });

  it("falls back when an exposed subtle implementation rejects", async () => {
    const digest = vi.fn().mockRejectedValue(new DOMException("Not supported", "NotSupportedError"));
    vi.stubGlobal("crypto", { subtle: { digest } });
    const buffer = bytesOf("LAN HTTP fallback");
    await expect(sha256Hex(buffer)).resolves.toBe(nodeDigest(buffer));
    expect(digest).toHaveBeenCalledOnce();
  });
});
