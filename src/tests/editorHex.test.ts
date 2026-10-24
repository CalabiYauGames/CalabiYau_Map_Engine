import { describe, expect, it } from "vitest";
import { linearOf, hexOf } from "../ui/editor/hex";

describe("editor dye hex conversion", () => {
  it.each([
    ["#000000", [0, 0, 0]],
    ["#808080", [Math.fround(0.21586050011389926), Math.fround(0.21586050011389926), Math.fround(0.21586050011389926)]],
    ["#ffffff", [1, 1, 1]],
  ] as const)("decodes sRGB %s into native linear dye", (hex, linear) => {
    expect(linearOf(hex)).toEqual(linear);
  });

  it.each([
    [[0, 0, 0], "#000000"],
    [[Math.fround(0.21586050011389926), Math.fround(0.21586050011389926), Math.fround(0.21586050011389926)], "#808080"],
    [[1, 1, 1], "#ffffff"],
  ] as const)("encodes linear dye %j as sRGB", (linear, hex) => {
    expect(hexOf(linear)).toBe(hex);
  });

  it("round-trips all sRGB byte levels without quantising linear dye", () => {
    for (let level = 0; level < 256; level += 1) {
      const hex = `#${level.toString(16).padStart(2, "0").repeat(3)}`;
      expect(hexOf(linearOf(hex))).toBe(hex);
    }
  });

  it("keeps the existing white fallback for an incomplete hex value", () => {
    expect(linearOf("#80")).toEqual([1, 1, 1]);
  });

  it("clips only the colour swatch representation, not its source values", () => {
    const dye = [-2, 0.5, 100];
    expect(hexOf(dye)).toBe("#00bcff");
    expect(dye).toEqual([-2, 0.5, 100]);
  });
});
