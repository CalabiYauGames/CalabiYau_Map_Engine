// @vitest-environment node
import { describe, expect, it } from "vitest";
import { md5, toHex } from "../data/ugc/md5";
import { aes256EcbDecrypt, aes256EcbEncrypt, expandKey } from "../data/ugc/aesEcb";

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

describe("crypto primitives", () => {
  it("md5 matches known vectors", () => {
    expect(toHex(md5(new TextEncoder().encode("")))).toBe("d41d8cd98f00b204e9800998ecf8427e");
    expect(toHex(md5(new TextEncoder().encode("abc")))).toBe("900150983cd24fb0d6963f7d28e17f72");
    expect(toHex(md5(new TextEncoder().encode("The quick brown fox jumps over the lazy dog")))).toBe(
      "9e107d9d372bb6826bd81d3542a419d6",
    );
  });

  it("derives the sample UGC AES key", () => {
    const sha1 = hexToBytes("dc172e4ec47f6aff04244e23a53931ce3852be9a");
    expect(toHex(md5(sha1))).toBe("922b0928958388ca81ec2b5bc68f3c6c");
  });

  it("aes-256 matches FIPS-197 vector", () => {
    const key = hexToBytes("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f");
    const plain = hexToBytes("00112233445566778899aabbccddeeff");
    const cipher = hexToBytes("8ea2b7ca516745bfeafc49904b496089");
    const schedule = expandKey(key);
    expect(toHex(aes256EcbEncrypt(schedule, plain))).toBe(toHex(cipher));
    expect(toHex(aes256EcbDecrypt(schedule, cipher))).toBe(toHex(plain));
  });
});
