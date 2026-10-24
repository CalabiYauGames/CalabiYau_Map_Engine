import { describe, expect, it } from "vitest";
import {
  cellsForMapSize,
  defaultSurfaceFor,
  gridForMapSize,
  MAP_HEIGHT_CELLS,
  MAP_SIZE_CELLS,
} from "../tools/imageMap/paintBlocks";
import type { PaintBlockSurface } from "../tools/imageMap/paintFormula";
import {
  checkBounds,
  fitAspect,
  maxCanvas,
  planImageMap,
  planSpan,
  type Orientation,
} from "../tools/imageMap/planImage";

const FULL: PaintBlockSurface = { base: [255, 255, 255], mask: 1 };
const ORIGIN = { x: 0, y: 0, z: 0 };
const LARGE = gridForMapSize(2);

/** A solid image of one colour, with an optional alpha per pixel. */
function image(width: number, height: number, rgb: [number, number, number], alpha: (x: number, y: number) => number = () => 255): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      pixels[at] = rgb[0];
      pixels[at + 1] = rgb[1];
      pixels[at + 2] = rgb[2];
      pixels[at + 3] = alpha(x, y);
    }
  }
  return pixels;
}

function plan(width: number, height: number, pixels: Uint8ClampedArray, overrides: Partial<Parameters<typeof planImageMap>[0]> = {}) {
  return planImageMap({
    pixels,
    width,
    height,
    palette: [{ itemId: 1, surface: FULL }],
    orientation: "wall-xz",
    origin: ORIGIN,
    flipHorizontal: false,
    mapping: "clip",
    grid: LARGE,
    alphaThreshold: 128,
    ...overrides,
  });
}

describe("map size limits", () => {
  it("matches the game's own MapSizeArray", () => {
    // paks/PM/Plugins/UGC/Config/DefaultUGC.ini declares 64*64, 96*96,
    // 128*128 and 256*256 -- four sizes, one more than the dumped enum names.
    expect(MAP_SIZE_CELLS).toEqual({ 0: 64, 1: 96, 2: 128, 3: 256 });
    // Cross-checked against the sample map, whose actors span indices 0-127.
    expect(cellsForMapSize(2)).toBe(128);
  });

  it("holds the build height at 128 whatever the footprint", () => {
    expect(MAP_HEIGHT_CELLS).toBe(128);
    for (const mapSize of [0, 1, 2, 3]) {
      const grid = gridForMapSize(mapSize);
      expect(grid.z, `map size ${mapSize}`).toBe(128);
      expect(grid.x).toBe(grid.y);
      expect(grid.x).toBe(MAP_SIZE_CELLS[mapSize]);
    }
  });

  it("falls back rather than producing NaN for an unknown size byte", () => {
    expect(cellsForMapSize(200)).toBe(128);
    expect(gridForMapSize(200)).toEqual({ x: 128, y: 128, z: 128 });
  });
});

describe("bounds", () => {
  it("measures the span each orientation occupies", () => {
    expect(planSpan("wall-xz", 40, 30)).toEqual({ x: 40, y: 1, z: 30 });
    expect(planSpan("wall-yz", 40, 30)).toEqual({ x: 1, y: 40, z: 30 });
    expect(planSpan("floor-xy", 40, 30)).toEqual({ x: 40, y: 30, z: 1 });
  });

  it("accepts a canvas that exactly fills the grid", () => {
    expect(checkBounds("wall-xz", 128, 128, ORIGIN, LARGE).ok).toBe(true);
  });

  it("rejects one block past the edge, naming the axis", () => {
    const result = checkBounds("wall-xz", 129, 128, ORIGIN, LARGE);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("X");
  });

  it("counts the origin against the limit", () => {
    expect(checkBounds("wall-xz", 100, 100, { x: 40, y: 0, z: 0 }, LARGE).ok).toBe(false);
    expect(checkBounds("wall-xz", 88, 100, { x: 40, y: 0, z: 0 }, LARGE).ok).toBe(true);
  });

  it("caps height at 128 on a map wider than that", () => {
    // The 256 map is 256*256 on the ground but still only 128 tall, so a wall
    // may be twice as wide as it is allowed to be high.
    const huge = gridForMapSize(3);
    expect(checkBounds("wall-xz", 256, 128, ORIGIN, huge).ok).toBe(true);
    const tooTall = checkBounds("wall-xz", 256, 129, ORIGIN, huge);
    expect(tooTall.ok).toBe(false);
    expect(tooTall.message).toContain("Z");
    // Laid flat, the same 256 x 129 picture fits: both its axes are footprint.
    expect(checkBounds("floor-xy", 256, 129, ORIGIN, huge).ok).toBe(true);
  });

  it("caps height at 128 on a map smaller than that", () => {
    // The 64 map is only 64 wide but still the full 128 tall.
    const small = gridForMapSize(0);
    expect(checkBounds("wall-xz", 64, 128, ORIGIN, small).ok).toBe(true);
    expect(checkBounds("wall-xz", 65, 128, ORIGIN, small).ok).toBe(false);
    expect(checkBounds("floor-xy", 64, 65, ORIGIN, small).ok).toBe(false);
  });

  it("rejects a negative or fractional origin", () => {
    expect(checkBounds("wall-xz", 4, 4, { x: -1, y: 0, z: 0 }, LARGE).ok).toBe(false);
    expect(checkBounds("wall-xz", 4, 4, { x: 1.5, y: 0, z: 0 }, LARGE).ok).toBe(false);
  });

  it("reports the room left at an origin", () => {
    expect(maxCanvas("wall-xz", { x: 8, y: 0, z: 20 }, LARGE)).toEqual({ width: 120, height: 108 });
    expect(maxCanvas("floor-xy", { x: 8, y: 20, z: 0 }, LARGE)).toEqual({ width: 120, height: 108 });
    // Wide footprint, standard height.
    expect(maxCanvas("wall-xz", ORIGIN, gridForMapSize(3))).toEqual({ width: 256, height: 128 });
  });

  it("refuses to plan a picture that does not fit", () => {
    expect(() => plan(200, 8, image(200, 8, [255, 0, 0]))).toThrow(/超出地图边界/);
  });
});

describe("placement", () => {
  it("builds the picture right way up: image row 0 is the top row", () => {
    // Two rows: the top row red, the bottom row blue.
    const pixels = image(1, 2, [0, 0, 0]);
    pixels.set([255, 0, 0, 255], 0);
    pixels.set([0, 0, 255, 255], 4);
    const result = plan(1, 2, pixels, { origin: { x: 3, y: 5, z: 7 } });
    expect(result.stats.blocks).toBe(2);
    // Row 0 (red) lands on the higher Z.
    expect([...result.cells.slice(0, 3)]).toEqual([3, 5, 8]);
    expect([...result.cells.slice(3, 6)]).toEqual([3, 5, 7]);
    expect(result.colors).toBeInstanceOf(Float32Array);
    expect(result.colors[0]).toBe(1);
    expect(result.colors[3 + 2]).toBe(1);
  });

  it("puts image columns on the orientation's own axis", () => {
    const cases: [Orientation, number[]][] = [
      ["wall-xz", [1, 0, 0]],
      ["wall-yz", [0, 1, 0]],
      ["floor-xy", [1, 0, 0]],
    ];
    for (const [orientation, expectedSecondCell] of cases) {
      const result = plan(2, 1, image(2, 1, [128, 128, 128]), { orientation });
      expect([...result.cells.slice(3, 6)], orientation).toEqual(expectedSecondCell);
    }
  });

  it("mirrors columns without moving the picture", () => {
    const pixels = image(2, 1, [0, 0, 0]);
    pixels.set([255, 0, 0, 255], 0);
    const result = plan(2, 1, pixels, { flipHorizontal: true });
    // The red pixel is column 0 of the image but lands on the right-hand cell.
    expect([...result.cells.slice(0, 3)]).toEqual([1, 0, 0]);
    expect(result.colors[0]).toBe(1);
  });

  it("leaves transparent pixels empty and counts them", () => {
    const result = plan(4, 1, image(4, 1, [255, 255, 255], (x) => (x < 2 ? 0 : 255)));
    expect(result.stats.blocks).toBe(2);
    expect(result.stats.transparent).toBe(2);
    expect(result.cells.length).toBe(6);
    expect(result.itemIds.length).toBe(2);
  });

  it("places every pixel when transparency is not skipped", () => {
    const result = plan(4, 1, image(4, 1, [255, 255, 255], () => 0), { alphaThreshold: -1 });
    expect(result.stats.blocks).toBe(4);
    expect(result.stats.transparent).toBe(0);
  });

  it("tags every block with the chosen item", () => {
    const result = plan(3, 3, image(3, 3, [10, 20, 30]), { palette: [{ itemId: 121, surface: FULL }] });
    expect([...result.itemIds]).toEqual(Array.from({ length: 9 }, () => 121));
    expect(result.stats.mix).toEqual([{ itemId: 121, count: 9 }]);
  });
});

/** A representative emissive surface with a dye-independent brightness floor. */
const SNOW: PaintBlockSurface = { base: [255, 255, 255], mask: 1, emissive: [0.3, 0.3, 0.3] };
/** A wooden block: fully dyeable, but its own colour is warm. */
const WOOD: PaintBlockSurface = { base: [176, 128, 84], mask: 1 };

describe("automatic block choice", () => {
  it("takes the block that reproduces each pixel closest", () => {
    // Independent emission prevents black on snow, not on the ordinary block.
    const pixels = image(2, 1, [0, 0, 0]);
    pixels.set([255, 255, 255, 255], 4);
    const result = plan(2, 1, pixels, {
      palette: [{ itemId: 121, surface: SNOW }, { itemId: 1, surface: FULL }],
    });
    expect(result.itemIds[0]).toBe(1);
    // White is reachable on both, and ties go to the earlier candidate.
    expect(result.itemIds[1]).toBe(121);
  });

  it("reaches colours no single block in the palette can", () => {
    // A warm mid-brown is far closer to wood's own base than to a grey block's.
    const brown = image(1, 1, [140, 100, 66]);
    const alone = plan(1, 1, brown, { palette: [{ itemId: 121, surface: SNOW }] });
    const mixed = plan(1, 1, brown, {
      palette: [{ itemId: 121, surface: SNOW }, { itemId: 2, surface: WOOD }],
    });
    expect(mixed.stats.meanError).toBeLessThan(alone.stats.meanError);
    expect(mixed.itemIds[0]).toBe(2);
  });

  it("never does worse than the best single block", () => {
    const pixels = image(8, 8, [90, 70, 50]);
    const errors = [FULL, SNOW, WOOD].map((surface, index) =>
      plan(8, 8, pixels, { palette: [{ itemId: index, surface }] }).stats.meanError);
    const mixed = plan(8, 8, pixels, {
      palette: [{ itemId: 0, surface: FULL }, { itemId: 1, surface: SNOW }, { itemId: 2, surface: WOOD }],
    });
    expect(mixed.stats.meanError).toBeLessThanOrEqual(Math.min(...errors) + 1e-4);
  });

  it("reports the union of the palette's reachable bands", () => {
    const result = plan(1, 1, image(1, 1, [128, 128, 128]), {
      palette: [{ itemId: 121, surface: SNOW }, { itemId: 2, surface: WOOD }],
    });
    // HDR dye reaches white on wood; emission restricts only the snow's darks.
    expect(result.stats.reachable).toEqual([0, 255]);
  });

  it("counts how many of each block it used", () => {
    const pixels = image(4, 1, [0, 0, 0]);
    pixels.set([255, 255, 255, 255], 4);
    pixels.set([255, 255, 255, 255], 8);
    const result = plan(4, 1, pixels, {
      palette: [{ itemId: 121, surface: SNOW }, { itemId: 1, surface: FULL }],
    });
    expect(result.stats.mix).toEqual([
      // Equal counts, so the tie breaks on item ID to keep the order stable.
      { itemId: 1, count: 2 },
      { itemId: 121, count: 2 },
    ]);
    expect(result.stats.mix.reduce((sum, entry) => sum + entry.count, 0)).toBe(result.stats.blocks);
  });

  it("refuses an empty palette rather than picking for you", () => {
    expect(() => plan(1, 1, image(1, 1, [0, 0, 0]), { palette: [] })).toThrow(/至少要选择/);
  });
});

describe("statistics", () => {
  it("reports a clean solve on a fully dyeable block", () => {
    const result = plan(8, 8, image(8, 8, [64, 96, 200]));
    expect(result.stats.clipped).toBe(0);
    expect(result.stats.meanError).toBeLessThan(1);
    expect(result.stats.reachable).toEqual([0, 255]);
  });

  it("reports every block as clipped when the picture is out of gamut", () => {
    const snow = SNOW;
    const result = plan(4, 4, image(4, 4, [0, 0, 0]), { palette: [{ itemId: 121, surface: snow }] });
    expect(defaultSurfaceFor(121).mask).toBe(1);
    expect(result.stats.clipped).toBe(16);
    expect(result.stats.reachable[0]).toBeGreaterThan(140);
    expect(result.stats.maxError).toBeGreaterThan(100);
  });

  it("carries a preview the size of the canvas", () => {
    const result = plan(5, 3, image(5, 3, [200, 100, 50]));
    expect(result.previewWidth).toBe(5);
    expect(result.previewHeight).toBe(3);
    expect(result.preview.length).toBe(5 * 3 * 4);
    expect(result.preview[3]).toBe(255);
  });

  it("retains HDR and negative float32 dye in generated actor batches", () => {
    const bright = plan(1, 1, image(1, 1, [255, 255, 255]), {
      palette: [{ itemId: 1, surface: WOOD }],
    });
    expect(bright.colors).toBeInstanceOf(Float32Array);
    expect([...bright.colors].every((value) => value > 1 && value === Math.fround(value))).toBe(true);
    expect([...bright.preview.slice(0, 3)]).toEqual([255, 255, 255]);
    const dark = plan(1, 1, image(1, 1, [0, 0, 0]), {
      palette: [{ itemId: 1, surface: { base: [188, 195, 202], mask: 0.25 } }],
    });
    expect([...dark.colors]).toEqual([-3, -3, -3]);
    expect(dark.stats.clipped).toBe(0);
  });
});

describe("fitAspect", () => {
  it("keeps the ratio and never exceeds the box", () => {
    expect(fitAspect(1920, 1080, 128, 128)).toEqual({ width: 128, height: 72 });
    expect(fitAspect(1080, 1920, 128, 128)).toEqual({ width: 72, height: 128 });
  });

  it("does not enlarge a picture already smaller than the box", () => {
    expect(fitAspect(30, 20, 128, 128)).toEqual({ width: 30, height: 20 });
  });

  it("never returns a degenerate canvas", () => {
    expect(fitAspect(4000, 1, 128, 128)).toEqual({ width: 128, height: 1 });
    expect(fitAspect(0, 0, 128, 128)).toEqual({ width: 1, height: 1 });
  });
});
