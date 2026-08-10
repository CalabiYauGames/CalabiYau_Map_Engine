import { describe, expect, it } from "vitest";
import {
  applyPaint,
  applyPaintChannel,
  fitToRange,
  reachableChannel,
  sharedReachableRange,
  solveMapped,
  solvePaint,
  solvePaintChannel,
  type PaintBlockSurface,
  type Rgb,
} from "../tools/imageMap/paintFormula";

/** Fully dyeable, white -- the ordinary building block. */
const FULL: PaintBlockSurface = { base: [255, 255, 255], mask: 1 };
/** The snow cube: 48% dyeable, so 52% of its own colour always shows. */
const SNOW: PaintBlockSurface = { base: [255, 255, 255], mask: 0.48 };
/** A block whose own colour is not neutral, where the base term really bites. */
const WOOD: PaintBlockSurface = { base: [176, 128, 84], mask: 1 };

describe("the paint formula", () => {
  it("matches base x [(1 - M) + M x sqrt(input / 255)]", () => {
    for (const [base, mask, input] of [[255, 1, 64], [255, 0.48, 200], [176, 0.3, 17]] as const) {
      expect(applyPaintChannel(base, mask, input)).toBeCloseTo(base * (1 - mask + mask * Math.sqrt(input / 255)), 10);
    }
  });

  it("is the identity at full dye and full input", () => {
    expect(applyPaintChannel(255, 1, 255)).toBeCloseTo(255, 10);
    expect(applyPaintChannel(176, 1, 255)).toBeCloseTo(176, 10);
  });

  it("keeps 52% of the snow block no matter the dye", () => {
    expect(applyPaintChannel(255, 0.48, 0)).toBeCloseTo(255 * 0.52, 10);
    expect(reachableChannel(255, 0.48)).toEqual([255 * 0.52, 255]);
  });

  it("cannot be dyed at all at a zero mask", () => {
    const [low, high] = reachableChannel(200, 0);
    expect(low).toBe(200);
    expect(high).toBe(200);
  });
});

describe("solving for the dye", () => {
  /**
   * No other dye byte renders closer than the one chosen.
   *
   * The right property to test: an exact hit is frequently impossible, because
   * the dye is an integer and the square root spaces the dark end sixteen
   * levels apart. What the solver owes is the best of what exists.
   */
  function expectOptimal(surface: PaintBlockSurface, target: number): void {
    const { input } = solvePaintChannel(surface.base[0], surface.mask, target);
    const error = Math.abs(applyPaintChannel(surface.base[0], surface.mask, input) - target);
    for (const other of [input - 1, input + 1]) {
      if (other < 0 || other > 255) continue;
      const otherError = Math.abs(applyPaintChannel(surface.base[0], surface.mask, other) - target);
      expect(otherError, `dye ${other} beats ${input} for target ${target}`).toBeGreaterThanOrEqual(error - 1e-9);
    }
  }

  it("picks the closest available dye for every grey on a fully dyeable block", () => {
    for (let target = 0; target <= 255; target += 1) {
      expectOptimal(FULL, target);
      expect(solvePaint(FULL, [target, target, target]).clipped).toBe(false);
    }
  });

  it("picks the closest available dye across the snow block's reachable band", () => {
    for (let target = 133; target <= 255; target += 1) {
      expectOptimal(SNOW, target);
      expect(solvePaint(SNOW, [target, target, target]).clipped).toBe(false);
    }
  });

  it("rounds by the rendered result, not by the dye", () => {
    // Target 8 sits between dye 0 (renders 0) and dye 1 (renders 15.97).
    // Rounding 255 * (8/255)^2 = 0.25 would take dye 0 and land 8 away;
    // dye 1 lands 7.97 away and is the better answer.
    expect(solvePaintChannel(255, 1, 8).input).toBe(1);
    expect(solvePaintChannel(255, 1, 7).input).toBe(0);
  });

  it("stays within a dye of the algebraic solution", () => {
    for (const target of [0, 32, 128, 200, 255]) {
      expect(solvePaintChannel(255, 1, target).input).toBeCloseTo(255 * (target / 255) ** 2, -0.31);
    }
  });

  it("is exact wherever an exact dye exists", () => {
    // Every dye byte's own rendered value must solve back to that same byte.
    for (let input = 0; input <= 255; input += 1) {
      const rendered = applyPaintChannel(255, 1, input);
      expect(solvePaintChannel(255, 1, rendered).input).toBe(input);
    }
  });

  it("reports a clip, and lands on the edge, below the snow block's floor", () => {
    const solved = solvePaint(SNOW, [0, 0, 0]);
    expect(solved.clipped).toBe(true);
    expect(solved.input).toEqual([0, 0, 0]);
    expect(solved.rendered[0]).toBeCloseTo(255 * 0.52, 6);
  });

  it("respects a coloured base: no dye makes a wooden block blue", () => {
    const solved = solvePaint(WOOD, [0, 0, 255]);
    expect(solved.clipped).toBe(true);
    // Blue is capped by the base's own 84, and the other channels go to black.
    expect(solved.rendered[2]).toBeCloseTo(84, 6);
    expect(solved.input[2]).toBe(255);
    expect(solved.input[0]).toBe(0);
  });

  it("never emits a dye outside 0-255", () => {
    for (const surface of [FULL, SNOW, WOOD]) {
      for (const target of [[0, 0, 0], [255, 255, 255], [300, -20, 128]] as Rgb[]) {
        for (const channel of solvePaint(surface, target).input) {
          expect(channel).toBeGreaterThanOrEqual(0);
          expect(channel).toBeLessThanOrEqual(255);
          expect(Number.isInteger(channel)).toBe(true);
        }
      }
    }
  });
});

describe("tone mapping", () => {
  it("shares one band across the channels so neutrals stay neutral", () => {
    expect(sharedReachableRange(SNOW)).toEqual([255 * 0.52, 255]);
    // Wood's tightest channel is blue's 84, which is below red's floor of 176.
    const [low, high] = sharedReachableRange(WOOD);
    expect(high).toBe(84);
    expect(low).toBeLessThanOrEqual(high);
  });

  it("compresses the whole range into what the block can reach", () => {
    const [low, high] = sharedReachableRange(SNOW);
    expect(fitToRange(0, low, high)).toBeCloseTo(low, 10);
    expect(fitToRange(255, low, high)).toBeCloseTo(high, 10);
    expect(fitToRange(128, low, high)).toBeCloseTo(low + (128 / 255) * (high - low), 10);
  });

  it("turns a clipping black into an unclipped darkest available", () => {
    const range = sharedReachableRange(SNOW);
    const clipped = solveMapped(SNOW, [0, 0, 0], "clip", range);
    const fitted = solveMapped(SNOW, [0, 0, 0], "fit", range);
    expect(clipped.clipped).toBe(true);
    expect(fitted.clipped).toBe(false);
    expect(fitted.rendered[0]).toBeCloseTo(range[0], 4);
  });

  it("keeps contrast that clipping would flatten", () => {
    const range = sharedReachableRange(SNOW);
    const mid = solveMapped(SNOW, [96, 96, 96], "fit", range).rendered[0];
    const dark = solveMapped(SNOW, [0, 0, 0], "fit", range).rendered[0];
    expect(mid).toBeGreaterThan(dark + 10);
    // Clipping cannot tell them apart at all: both are below the block's floor.
    expect(solveMapped(SNOW, [96, 96, 96], "clip", range).rendered[0])
      .toBeCloseTo(solveMapped(SNOW, [0, 0, 0], "clip", range).rendered[0], 10);
  });
});

describe("applyPaint", () => {
  it("works channel by channel", () => {
    expect(applyPaint(WOOD, [255, 0, 64])).toEqual([
      applyPaintChannel(176, 1, 255),
      applyPaintChannel(128, 1, 0),
      applyPaintChannel(84, 1, 64),
    ]);
  });
});
