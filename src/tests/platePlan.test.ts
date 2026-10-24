import { describe, expect, it } from "vitest";
import { gridForMapSize } from "../tools/imageMap/paintBlocks";
import type { PaintBlockSurface } from "../tools/imageMap/paintFormula";
import type { Orientation } from "../tools/imageMap/planImage";
import {
  CENTIMETRES_PER_CELL,
  PLATE_AIM,
  PLATE_ITEM_ID,
  PLATE_LOCAL_EXTENTS,
  PLATE_THICKNESS,
  plateCentre,
  plateScale,
  plateSpan,
} from "../tools/imageMap/plate";
import {
  checkPlateBounds,
  MAX_PLATES,
  maxPlateCanvas,
  planImagePlates,
  resolutionForImage,
} from "../tools/imageMap/planPlates";

const FULL: PaintBlockSurface = { base: [255, 255, 255], mask: 1 };
const ORIGIN = { x: 0, y: 0, z: 0 };
const LARGE = gridForMapSize(2);
const DEG = Math.PI / 180;

function image(width: number, height: number, alpha: (x: number, y: number) => number = () => 255): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      pixels[at] = 200;
      pixels[at + 1] = 100;
      pixels[at + 2] = 50;
      pixels[at + 3] = alpha(x, y);
    }
  }
  return pixels;
}

function plan(overrides: Partial<Parameters<typeof planImagePlates>[0]> = {}) {
  const width = overrides.width ?? 4;
  const height = overrides.height ?? 4;
  return planImagePlates({
    pixels: overrides.pixels ?? image(width, height),
    width,
    height,
    palette: [{ itemId: PLATE_ITEM_ID, surface: FULL }],
    orientation: "wall-xz",
    origin: ORIGIN,
    size: { width: 8, height: 8 },
    flipHorizontal: false,
    mapping: "clip",
    grid: LARGE,
    alphaThreshold: 128,
    ...overrides,
  });
}

/**
 * Unreal's rotation matrix, matching the protected WASM scene conversion.
 *
 * Duplicated rather than imported: the point of these tests is that the aim
 * table agrees with the engine's own convention, and sharing the helper the
 * placement code uses would only prove it agrees with itself.
 */
function rotationMatrix([pitch, yaw, roll]: [number, number, number]): number[][] {
  const sp = Math.sin(pitch * DEG);
  const cp = Math.cos(pitch * DEG);
  const sy = Math.sin(yaw * DEG);
  const cy = Math.cos(yaw * DEG);
  const sr = Math.sin(roll * DEG);
  const cr = Math.cos(roll * DEG);
  return [
    [cp * cy, sr * sp * cy - cr * sy, -(cr * sp * cy + sr * sy)],
    [cp * sy, sr * sp * sy + cr * cy, cy * sr - cr * sp * sy],
    [sp, -sr * cp, cr * cp],
  ];
}

/** World-space extents of one scaled, rotated plate about its own origin. */
function plateExtents(orientation: Orientation, scale: [number, number, number]): [number, number][] {
  const matrix = rotationMatrix(PLATE_AIM[orientation].rotation);
  const local = [PLATE_LOCAL_EXTENTS.x, PLATE_LOCAL_EXTENTS.y, PLATE_LOCAL_EXTENTS.z];
  const out: [number, number][] = [];
  for (let row = 0; row < 3; row += 1) {
    const values: number[] = [];
    for (const cx of local[0]) {
      for (const cy of local[1]) {
        for (const cz of local[2]) {
          values.push(matrix[row][0] * cx * scale[0] + matrix[row][1] * cy * scale[1] + matrix[row][2] * cz * scale[2]);
        }
      }
    }
    out.push([Math.min(...values), Math.max(...values)]);
  }
  return out;
}

describe("the plate", () => {
  it("is a quarter-metre panel with a 1x1 face centred on its origin", () => {
    // Measured from mesh-v1/assets.glb; the whole placement rests on this.
    expect(PLATE_THICKNESS).toBe(0.25);
    expect(PLATE_LOCAL_EXTENTS.x).toEqual([-0.25, 0]);
    expect(PLATE_LOCAL_EXTENTS.y).toEqual([-0.5, 0.5]);
    expect(PLATE_LOCAL_EXTENTS.z).toEqual([-0.5, 0.5]);
  });

  it("reads its scale directly in metres", () => {
    // A 1x1 m face at scale 1 makes scale and size the same number.
    const [, y, z] = plateExtents("wall-yz", plateScale("wall-yz", 3, 2));
    expect(y[1] - y[0]).toBeCloseTo(3, 10);
    expect(z[1] - z[0]).toBeCloseTo(2, 10);
  });
});

describe("aiming a plate", () => {
  const cases: [Orientation, "x" | "y" | "z"][] = [
    ["wall-xz", "y"],
    ["wall-yz", "x"],
    ["floor-xy", "z"],
  ];

  it.each(cases)("%s is thin along %s", (orientation, thinAxis) => {
    const [x, y, z] = plateExtents(orientation, plateScale(orientation, 3, 2));
    const byAxis = { x, y, z };
    const thin = byAxis[thinAxis];
    expect(thin[1] - thin[0]).toBeCloseTo(PLATE_THICKNESS, 10);
    // Thickness grows backwards from the origin plane, so the face is flush
    // with whatever coordinate the picture was aimed at.
    expect(thin[0]).toBeCloseTo(-PLATE_THICKNESS, 10);
    expect(thin[1]).toBeCloseTo(0, 10);
  });

  it("puts the picture's width and height on the right world axes", () => {
    const width = 3;
    const height = 2;
    const spans = (orientation: Orientation) => {
      const [x, y, z] = plateExtents(orientation, plateScale(orientation, width, height));
      return { x: x[1] - x[0], y: y[1] - y[0], z: z[1] - z[0] };
    };
    expect(spans("wall-xz").x).toBeCloseTo(width, 10);
    expect(spans("wall-xz").z).toBeCloseTo(height, 10);
    expect(spans("wall-yz").y).toBeCloseTo(width, 10);
    expect(spans("wall-yz").z).toBeCloseTo(height, 10);
    // Laid flat the picture's columns run along X and its rows along Y, the
    // same convention the block mode's floor uses.
    expect(spans("floor-xy").x).toBeCloseTo(width, 10);
    expect(spans("floor-xy").y).toBeCloseTo(height, 10);
  });

  it("converts cells to centimetres and offsets from the anchor", () => {
    expect(CENTIMETRES_PER_CELL).toBe(100);
    // Anchor cell (2, 3, 4), 1.5 m along the picture, 0.5 m up, 0.25 m deep.
    expect(plateCentre("wall-xz", { x: 2, y: 3, z: 4 }, 1.5, 0.5, 0.25)).toEqual([350, 325, 450]);
    expect(plateCentre("wall-yz", { x: 2, y: 3, z: 4 }, 1.5, 0.5, 0.25)).toEqual([225, 450, 450]);
    expect(plateCentre("floor-xy", { x: 2, y: 3, z: 4 }, 1.5, 0.5, 0.25)).toEqual([350, 350, 425]);
  });

  it("places and stretches a floor picture along the same axes", () => {
    // The bug this pins: scale said the width runs along X while the centre
    // and the span said it runs along Y, so a non-square floor picture came
    // out laid along one pair of axes and stretched along the other.
    const [x, y] = plateExtents("floor-xy", plateScale("floor-xy", 6, 2));
    expect(x[1] - x[0]).toBeCloseTo(6, 10);
    expect(y[1] - y[0]).toBeCloseTo(2, 10);
    expect(plateSpan("floor-xy", 6, 2)).toEqual({ x: 6, y: 2, z: PLATE_THICKNESS });
    // A tile one metre along the picture's width moves one metre in X.
    expect(plateCentre("floor-xy", ORIGIN, 1, 0, 0)).toEqual([100, 0, 0]);
  });
});

describe("full-size bounds", () => {
  it("measures the picture's span including the plate's thickness", () => {
    expect(plateSpan("wall-xz", 8, 5)).toEqual({ x: 8, y: PLATE_THICKNESS, z: 5 });
    expect(plateSpan("wall-yz", 8, 5)).toEqual({ x: PLATE_THICKNESS, y: 8, z: 5 });
    expect(plateSpan("floor-xy", 8, 5)).toEqual({ x: 8, y: 5, z: PLATE_THICKNESS });
  });

  it("measures in metres, so a fractional picture is legal", () => {
    expect(checkPlateBounds("wall-xz", { width: 12.5, height: 7.25 }, ORIGIN, LARGE).ok).toBe(true);
    expect(checkPlateBounds("wall-xz", { width: 128, height: 128 }, ORIGIN, LARGE).ok).toBe(true);
  });

  it("rejects a picture that runs off the edge", () => {
    const result = checkPlateBounds("wall-xz", { width: 128.5, height: 4 }, ORIGIN, LARGE);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("X");
  });

  it("counts the origin, and reports the room left", () => {
    expect(checkPlateBounds("wall-xz", { width: 100, height: 4 }, { x: 40, y: 0, z: 0 }, LARGE).ok).toBe(false);
    expect(maxPlateCanvas("wall-xz", { x: 40, y: 0, z: 12 }, LARGE)).toEqual({ width: 88, height: 116 });
  });

  it("rejects a zero-sized picture", () => {
    expect(checkPlateBounds("wall-xz", { width: 0, height: 4 }, ORIGIN, LARGE).ok).toBe(false);
  });
});

describe("planning a full-size picture", () => {
  it("covers the stated size exactly, whatever the resolution", () => {
    const result = plan({ width: 40, height: 20, size: { width: 8, height: 4 }, pixels: image(40, 20) });
    expect(result.stats.blocks).toBe(800);
    expect(result.tile.width).toBeCloseTo(0.2, 10);
    expect(result.tile.height).toBeCloseTo(0.2, 10);

    // First and last tile centres sit half a tile inside each edge, so the
    // painted area runs from 0 to exactly 8 m across and 0 to 4 m up.
    const xs = Array.from({ length: result.stats.blocks }, (_, i) => result.positions[i * 3]);
    const zs = Array.from({ length: result.stats.blocks }, (_, i) => result.positions[i * 3 + 2]);
    expect(Math.min(...xs) - result.tile.width / 2 * CENTIMETRES_PER_CELL).toBeCloseTo(0, 4);
    expect(Math.max(...xs) + result.tile.width / 2 * CENTIMETRES_PER_CELL).toBeCloseTo(800, 4);
    expect(Math.min(...zs) - result.tile.height / 2 * CENTIMETRES_PER_CELL).toBeCloseTo(0, 4);
    expect(Math.max(...zs) + result.tile.height / 2 * CENTIMETRES_PER_CELL).toBeCloseTo(400, 4);
  });

  it("decouples resolution from size: same wall, ten times the detail", () => {
    const coarse = plan({ width: 8, height: 8, size: { width: 8, height: 8 }, pixels: image(8, 8) });
    const fine = plan({ width: 80, height: 80, size: { width: 8, height: 8 }, pixels: image(80, 80) });
    expect(coarse.tile.width).toBeCloseTo(1, 10);
    expect(fine.tile.width).toBeCloseTo(0.1, 10);
    expect(fine.stats.blocks).toBe(100 * coarse.stats.blocks);
  });

  it("builds right way up, with row 0 on top", () => {
    const pixels = image(1, 2);
    pixels.set([255, 0, 0, 255], 0);
    pixels.set([0, 0, 255, 255], 4);
    const result = plan({ width: 1, height: 2, size: { width: 1, height: 2 }, pixels, origin: { x: 3, y: 5, z: 7 } });
    // Row 0 is red and lands on the higher Z.
    expect(result.positions[2]).toBeGreaterThan(result.positions[5]);
    expect(result.colors).toBeInstanceOf(Float32Array);
    expect(result.colors[0]).toBe(1);
    expect(result.colors[5]).toBe(1);
  });

  it("carries one shared scale and rotation", () => {
    const result = plan({ width: 4, height: 2, size: { width: 8, height: 2 } });
    expect(result.rotation).toEqual([0, 90, 0]);
    // wall-xz: scale slot 1 is the width, slot 2 the height, slot 0 thickness.
    expect(result.scale).toEqual([1, 2, 1]);
  });

  it("skips transparent tiles", () => {
    const result = plan({ width: 4, height: 1, pixels: image(4, 1, (x) => (x < 2 ? 0 : 255)), size: { width: 4, height: 1 } });
    expect(result.stats.blocks).toBe(2);
    expect(result.stats.transparent).toBe(2);
    expect(result.positions.length).toBe(6);
  });

  it("refuses a resolution past the plate budget", () => {
    expect(() => plan({ width: 1024, height: 1024, pixels: image(1, 1) })).toThrow(/超过上限/);
  });

  it("refuses a fractional resolution", () => {
    expect(() => plan({ width: 4.5, pixels: image(1, 1) })).toThrow(/整数/);
  });
});

describe("resolutionForImage", () => {
  it("uses the source's own pixels when they fit", () => {
    expect(resolutionForImage(320, 200)).toEqual({ width: 320, height: 200 });
  });

  it("shrinks proportionally when they do not", () => {
    const result = resolutionForImage(4000, 3000);
    expect(result.width * result.height).toBeLessThanOrEqual(MAX_PLATES);
    expect(result.width / result.height).toBeCloseTo(4000 / 3000, 2);
  });

  it("never returns a degenerate resolution", () => {
    expect(resolutionForImage(0, 0)).toEqual({ width: 1, height: 1 });
    expect(resolutionForImage(10000, 1).height).toBe(1);
  });
});
