import { describe, expect, it } from "vitest";
import {
  applyPaint,
  applyPaintChannel,
  fitToRange,
  linearToSrgbByte,
  reachableChannel,
  sharedReachableRange,
  solveMapped,
  solvePaint,
  solvePaintChannel,
  srgbByteToLinear,
  type PaintBlockSurface,
  type Rgb,
} from "../tools/imageMap/paintFormula";

const FULL: PaintBlockSurface = { base: [255, 255, 255], mask: 1 };
const WOOD: PaintBlockSurface = { base: [176, 128, 84], mask: 1 };
const GLOW: PaintBlockSurface = {
  base: [188, 195, 202], mask: 1, emissive: [0.3, 0.3, 0.3],
};

describe("native material-space paint", () => {
  it("evaluates linear BaseColor saturation before independent emission", () => {
    for (const [base, mask, dye, tint, emission] of [
      [255, 1, 0.25, 1, 0],
      [176, 0.3, -1, 0.8, 0.2],
      [84, 1, 100, 0.5, 0.1],
    ]) {
      const albedo = Math.max(0, Math.min(1, srgbByteToLinear(base) * (1 - mask + mask * dye * tint)));
      expect(applyPaintChannel(base, mask, dye, tint, emission))
        .toBeCloseTo(linearToSrgbByte(albedo + emission), 10);
    }
  });

  it("uses one as neutral dye, without a byte conversion or square root", () => {
    for (const base of [0, 84, 128, 176, 255]) {
      expect(applyPaintChannel(base, 1, 1)).toBeCloseTo(base, 10);
    }
    expect(applyPaintChannel(255, 1, 0.25)).toBeCloseTo(linearToSrgbByte(0.25), 10);
  });

  it("saturates different nonzero bases under a huge raw dye", () => {
    for (const base of [1, 84, 176, 255]) {
      expect(applyPaintChannel(base, 1, 1e6)).toBeCloseTo(255, 10);
    }
    expect(applyPaintChannel(0, 1, 1e6)).toBe(0);
  });

  it("can cancel the undyed term with a negative dye", () => {
    expect(applyPaintChannel(188, 0.25, -3)).toBe(0);
    expect(reachableChannel(188, 0.25)).toEqual([0, 255]);
    expect(solvePaintChannel(188, 0.25, 0)).toEqual({ input: -3, clipped: false });
  });

  it("does not erase independent emission when the dye is black or negative", () => {
    const floor = linearToSrgbByte(0.3);
    expect(applyPaint(GLOW, [0, 0, 0])).toEqual([floor, floor, floor]);
    expect(applyPaint(GLOW, [-1e6, -1e6, -1e6])).toEqual([floor, floor, floor]);
    expect(reachableChannel(188, 1, 1, 0.3)).toEqual([floor, 255]);
  });

  it("keeps zero-mask, zero-texture and zero-tint channels fixed", () => {
    expect(reachableChannel(200, 0)[0]).toBeCloseTo(200, 10);
    expect(reachableChannel(200, 0)[1]).toBeCloseTo(200, 10);
    expect(reachableChannel(0, 1)).toEqual([0, 0]);
    expect(reachableChannel(200, 1, 0, 0.2))
      .toEqual([linearToSrgbByte(0.2), linearToSrgbByte(0.2)]);
    expect(solvePaintChannel(200, 0, 0).clipped).toBe(true);
    expect(solvePaintChannel(0, 1, 0).clipped).toBe(false);
  });
});

describe("solving raw float32 dye", () => {
  it("reproduces all 256 greys without integer dye quantization", () => {
    for (let target = 0; target <= 255; target += 1) {
      const solved = solvePaint(FULL, [target, target, target]);
      expect(solved.clipped).toBe(false);
      for (const rendered of solved.rendered) expect(rendered).toBeCloseTo(target, 4);
      expect(solved.input[0]).toBe(Math.fround(srgbByteToLinear(target)));
    }
    expect(Number.isInteger(solvePaintChannel(255, 1, 8).input)).toBe(false);
  });

  it("also solves every grey with a partial mask and negative dye", () => {
    for (let target = 0; target <= 255; target += 1) {
      const solved = solvePaintChannel(176, 0.25, target);
      expect(solved.clipped).toBe(false);
      expect(applyPaintChannel(176, 0.25, solved.input)).toBeCloseTo(target, 3);
    }
  });

  it("uses HDR values to reach white on a coloured base", () => {
    const solved = solvePaint(WOOD, [255, 255, 255]);
    expect(solved.clipped).toBe(false);
    expect(solved.input.every((value) => value > 1)).toBe(true);
    for (const value of solved.rendered) expect(value).toBeCloseTo(255, 4);
    expect(solved.input[2]).toBeGreaterThan(solved.input[0]);
  });

  it("accounts for material tint in the inverse", () => {
    const surface: PaintBlockSurface = { ...WOOD, tint: [0.5, 2, 1] };
    const solved = solvePaint(surface, [70, 120, 230]);
    expect(solved.clipped).toBe(false);
    solved.rendered.forEach((value, channel) => expect(value).toBeCloseTo([70, 120, 230][channel], 4));
    expect(solved.input[0]).toBe(Math.fround(
      srgbByteToLinear(70) / srgbByteToLinear(WOOD.base[0]) / 0.5,
    ));
  });

  it("clips below an emission floor, not below a fabricated mask floor", () => {
    const solved = solvePaint(GLOW, [0, 0, 0]);
    expect(solved.clipped).toBe(true);
    expect(solved.input).toEqual([0, 0, 0]);
    expect(solved.rendered).toEqual(applyPaint(GLOW, [0, 0, 0]));
  });

  it("can reach display white even when HDR emission alone already saturates it", () => {
    for (const emission of [1, 2, 100]) {
      expect(reachableChannel(255, 1, 1, emission)).toEqual([255, 255]);
      const solved = solvePaintChannel(255, 1, 255, 1, emission);
      expect(solved.clipped).toBe(false);
      expect(applyPaintChannel(255, 1, solved.input, 1, emission)).toBeCloseTo(255, 10);
      expect(solvePaintChannel(255, 1, 254, 1, emission).clipped).toBe(true);
    }
  });

  it("does not promise unreachable white under a subnormal material multiplier", () => {
    const surface: PaintBlockSurface = { base: [1, 1, 1], mask: 1, tint: [1e-40, 1e-40, 1e-40] };
    const range = sharedReachableRange(surface);
    expect(range[0]).toBe(0);
    expect(range[1]).toBeGreaterThan(0);
    expect(range[1]).toBeLessThan(1);
    expect(solvePaint(surface, [255, 255, 255]).clipped).toBe(true);
    const fitted = solveMapped(surface, [255, 255, 255], "fit", range);
    expect(fitted.clipped).toBe(false);
    expect(fitted.rendered[0]).toBeCloseTo(range[1], 6);
  });

  it("always emits finite float32 words", () => {
    for (const surface of [FULL, GLOW, WOOD, { base: [0, 0, 0] as Rgb, mask: 0 }]) {
      for (const target of [[0, 0, 0], [255, 255, 255], [300, -20, 128]] as Rgb[]) {
        for (const value of solvePaint(surface, target).input) {
          expect(Number.isFinite(value)).toBe(true);
          expect(Math.fround(value)).toBe(value);
        }
      }
    }
  });
});

describe("tone mapping", () => {
  it("uses independent emission to determine the common lower bound", () => {
    expect(sharedReachableRange(GLOW)).toEqual([linearToSrgbByte(0.3), 255]);
    expect(sharedReachableRange(WOOD)).toEqual([0, 255]);
  });

  it("fits the complete image range into the shared band", () => {
    const [low, high] = sharedReachableRange(GLOW);
    expect(fitToRange(0, low, high)).toBe(low);
    expect(fitToRange(255, low, high)).toBe(high);
    expect(fitToRange(128, low, high)).toBeCloseTo(low + 128 / 255 * (high - low), 10);
    const clipped = solveMapped(GLOW, [0, 0, 0], "clip", [low, high]);
    const fitted = solveMapped(GLOW, [0, 0, 0], "fit", [low, high]);
    expect(clipped.clipped).toBe(true);
    expect(fitted.clipped).toBe(false);
    expect(fitted.rendered[0]).toBeCloseTo(low, 4);
  });

  it("preserves dark contrast that clipping at emission would flatten", () => {
    const range = sharedReachableRange(GLOW);
    const dark = solveMapped(GLOW, [0, 0, 0], "fit", range).rendered[0];
    const mid = solveMapped(GLOW, [96, 96, 96], "fit", range).rendered[0];
    expect(mid).toBeGreaterThan(dark + 10);
    expect(solveMapped(GLOW, [96, 96, 96], "clip", range).rendered[0])
      .toBeCloseTo(solveMapped(GLOW, [0, 0, 0], "clip", range).rendered[0], 10);
  });
});
