import { describe, expect, it } from "vitest";
import { isLinearRgb, linearRgb } from "../editor/linearColor";

describe("native linear RGB", () => {
  it("keeps negative and out-of-range channels at float32 precision", () => {
    expect(linearRgb([-2, 0.1234567, 100])).toEqual([-2, Math.fround(0.1234567), 100]);
  });

  it.each([NaN, Infinity, -Infinity, 3.5e38])("rejects non-finite float32 channel %s", (value) => {
    expect(isLinearRgb([0, value, 1])).toBe(false);
    expect(() => linearRgb([0, value, 1])).toThrow("finite float32");
  });

  it("rejects sparse arrays instead of turning missing channels into NaN", () => {
    for (const color of [new Array<number>(3), [1, , 1]]) {
      expect(isLinearRgb(color)).toBe(false);
      expect(() => linearRgb(color as number[])).toThrow("finite float32");
    }
  });
});
