import { describe, expect, it } from "vitest";
import { bytesOf, hexOf } from "../ui/editor/hex";

describe("editor dye hex conversion", () => {
  it.each([
    ["#000000", [0, 0, 0]],
    ["#808080", [55, 55, 55]],
    ["#ffffff", [255, 255, 255]],
  ] as const)("decodes sRGB %s into quantised linear dye", (hex, linear) => {
    expect(bytesOf(hex)).toEqual(linear);
  });

  it.each([
    [[0, 0, 0], "#000000"],
    [[55, 55, 55], "#373737"],
    [[255, 255, 255], "#ffffff"],
  ] as const)("writes linear dye %j directly to the legacy hex display", (linear, hex) => {
    expect(hexOf(linear)).toBe(hex);
  });

  it("preserves the game's asymmetric mid-grey input and display behaviour", () => {
    expect(hexOf(bytesOf("#808080"))).toBe("#373737");
  });

  it("keeps the existing white fallback for an incomplete hex value", () => {
    expect(bytesOf("#80")).toEqual([255, 255, 255]);
  });
});
