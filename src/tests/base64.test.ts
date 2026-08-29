// @vitest-environment node
import { describe, expect, it } from "vitest";
import { isBase64Bytes } from "../project/base64";

describe("base64 byte validation", () => {
  it("accepts standard padding and rejects malformed input", () => {
    expect(["", "TQ==", "TWE=", "TWFu", "+///"].every(isBase64Bytes)).toBe(true);
    expect(["A", "T===", "TQ=A", "TQ=", "TQ==\n", "TW*u"].some(isBase64Bytes)).toBe(false);
  });

  it("handles canonical metadata-sized strings without recursive regexp state", () => {
    const value = "QUJD".repeat(2_600_000);
    expect(value).toHaveLength(10_400_000);
    expect(isBase64Bytes(value)).toBe(true);
  });
});
