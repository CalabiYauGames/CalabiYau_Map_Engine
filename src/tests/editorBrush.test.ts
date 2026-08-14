import { describe, expect, it } from "vitest";
import {
  BrushStrokeSampler,
  BrushCellTracker,
  DEFAULT_BRUSH_SETTINGS,
  BRUSH_DIRECT_SEGMENT_THRESHOLD,
  brushAnchorSpacing,
  brushCellBounds,
  brushCells,
  brushFootprintCellUpperBound,
  brushLimitsForGrid,
  brushCellsForAnchors,
  brushPlaneAxes,
  placementBrushCellsForAnchors,
  placementBrushCellBounds,
  brushSettingsForGrid,
  defaultBrushSettings,
  normalizeBrushSettings,
  normalizePlaceBrushPolicy,
  sampleBrushAnchors,
  supercoverLineAnchors,
  transitionBrushSettings,
  type BrushSettings,
  type PlaneAxis,
} from "../editor/brush";
import type { Cell } from "../editor/cells";

const GRID = { x: 256, y: 256, z: 128 };

const settings = (
  shape: BrushSettings["shape"],
  size: number,
  spacing = 1,
  spacingMode: BrushSettings["spacingMode"] = "edge",
): BrushSettings => ({
  shape,
  dimension: "plane",
  size,
  spacingMode,
  spacing,
  continuous: true,
});

const keys = (cells: readonly Cell[]) => cells.map((cell) => cell.join(","));

describe("brush settings", () => {
  it("provides an independent, backward-compatible default for every brush tool", () => {
    expect(DEFAULT_BRUSH_SETTINGS).toEqual({
      place: { shape: "point", dimension: "plane", size: 1, spacingMode: "edge", spacing: 1, continuous: true },
      paint: { shape: "point", dimension: "plane", size: 1, spacingMode: "edge", spacing: 1, continuous: true },
      erase: { shape: "point", dimension: "plane", size: 1, spacingMode: "edge", spacing: 1, continuous: true },
    });
    const place = defaultBrushSettings("place");
    place.size = 9;
    expect(defaultBrushSettings("place").size).toBe(1);
  });

  it("normalizes persisted and partially entered values", () => {
    expect(normalizeBrushSettings({
      shape: "circle",
      size: 4,
      spacing: 99,
      continuous: false,
    })).toEqual({ shape: "circle", dimension: "plane", size: 5, spacingMode: "edge", spacing: 99, continuous: false });
    expect(normalizeBrushSettings({
      shape: "triangle" as BrushSettings["shape"],
      size: -100,
      spacing: Number.NaN,
    }, "paint")).toEqual(DEFAULT_BRUSH_SETTINGS.paint);
    expect(normalizeBrushSettings({ size: 14.4, spacing: 2.6 })).toEqual({
      shape: "point",
      dimension: "plane",
      size: 15,
      spacingMode: "edge",
      spacing: 3,
      continuous: true,
    });
  });

  it("derives centred size and spacing limits from the current map", () => {
    expect(brushLimitsForGrid({ x: 64, y: 64, z: 128 })).toEqual({ size: 127, spacing: 128 });
    expect(brushLimitsForGrid({ x: 256, y: 256, z: 128 })).toEqual({ size: 255, spacing: 256 });
    expect(brushSettingsForGrid({
      shape: "square",
      dimension: "volume",
      size: 255,
      spacingMode: "edge",
      spacing: 256,
      continuous: true,
    }, { x: 64, y: 64, z: 128 })).toEqual({
      shape: "square",
      dimension: "volume",
      size: 127,
      spacingMode: "edge",
      spacing: 128,
      continuous: true,
    });
    expect(brushSettingsForGrid({
      shape: "circle",
      dimension: "volume",
      size: 255,
      spacingMode: "center",
      spacing: 255,
      continuous: true,
    }, { x: 64, y: 64, z: 128 })).toEqual({
      shape: "circle",
      dimension: "volume",
      size: 127,
      spacingMode: "center",
      spacing: 127,
      continuous: true,
    });
  });

  it("normalizes placement collision policy", () => {
    expect(normalizePlaceBrushPolicy("gaps")).toBe("gaps");
    expect(normalizePlaceBrushPolicy("replace")).toBe("replace");
    expect(normalizePlaceBrushPolicy("unknown")).toBe("replace");
  });

  it("normalizes spacing modes and keeps the same outer clearance across transitions", () => {
    expect(normalizeBrushSettings({ spacingMode: "unknown" as BrushSettings["spacingMode"] }).spacingMode)
      .toBe("edge");

    const edge = settings("square", 5, 2);
    const center = transitionBrushSettings(edge, { spacingMode: "center" }, 128);
    expect(center).toEqual({ ...edge, spacingMode: "center", spacing: 6 });
    expect(transitionBrushSettings(center, { size: 9 }, 128)).toEqual({
      ...center,
      size: 9,
      spacing: 10,
    });
    expect(transitionBrushSettings(center, { spacing: 3 }, 128).spacing).toBe(3);
    expect(transitionBrushSettings(center, { spacingMode: "edge" }, 128).spacing).toBe(2);
    expect(transitionBrushSettings(settings("square", 5, 2, "center"), { spacingMode: "edge" }, 128).spacing)
      .toBe(1);
    expect(transitionBrushSettings(settings("square", 127, 128), { spacingMode: "center" }, 128).spacing)
      .toBe(128);
    expect(transitionBrushSettings(settings("square", 5, 126, "center"), { size: 9 }, 128).spacing)
      .toBe(128);
  });
});

describe("brush footprints", () => {
  it.each([
    [0, [1, 2]],
    [1, [0, 2]],
    [2, [0, 1]],
  ] as const)("expands a square along the two free axes when plane axis is %s", (axis, freeAxes) => {
    const anchor: Cell = [7, 8, 9];
    const cells = brushCells(anchor, axis, settings("square", 3));
    expect(brushPlaneAxes(axis)).toEqual(freeAxes);
    expect(cells).toHaveLength(9);
    expect(cells.every((cell) => cell[axis] === anchor[axis])).toBe(true);
    for (const freeAxis of freeAxes) {
      expect(new Set(cells.map((cell) => cell[freeAxis]))).toEqual(new Set([
        anchor[freeAxis] - 1,
        anchor[freeAxis],
        anchor[freeAxis] + 1,
      ]));
    }
  });

  it("keeps a point to one cell regardless of its stored size", () => {
    expect(brushCells([3, 4, 5], 1, settings("point", 15))).toEqual([[3, 4, 5]]);
  });

  it("uses a centre-distance disk for circles", () => {
    expect(keys(brushCells([4, 4, 0], 2, settings("circle", 3)))).toEqual([
      "3,4,0",
      "4,3,0", "4,4,0", "4,5,0",
      "5,4,0",
    ]);
    expect(brushCells([4, 4, 0], 2, settings("circle", 5))).toHaveLength(13);
  });

  it("expands square and circle as a cube and sphere in volume mode", () => {
    const cube = brushCells([4, 4, 4], 2, { ...settings("square", 3), dimension: "volume" });
    const sphere = brushCells([4, 4, 4], 0, { ...settings("circle", 3), dimension: "volume" });
    expect(cube).toHaveLength(27);
    expect(new Set(cube.map((cell) => cell[0]))).toEqual(new Set([3, 4, 5]));
    expect(new Set(cube.map((cell) => cell[1]))).toEqual(new Set([3, 4, 5]));
    expect(new Set(cube.map((cell) => cell[2]))).toEqual(new Set([3, 4, 5]));
    expect(keys(sphere)).toEqual([
      "3,4,4",
      "4,3,4", "4,4,3", "4,4,4", "4,4,5", "4,5,4",
      "5,4,4",
    ]);
    expect(brushCells([4, 4, 4], 2, { ...settings("circle", 5), dimension: "volume" })).toHaveLength(33);
  });

  it("generates editable planar outlines and volume shells directly", () => {
    const square = settings("square", 5);
    const circle = settings("circle", 5);
    const cube = { ...square, dimension: "volume" as const };
    const sphere = { ...circle, dimension: "volume" as const };

    const squareShell = brushCells([4, 4, 4], 2, square, null, "shell");
    const circleShell = brushCells([4, 4, 4], 2, circle, null, "shell");
    const cubeShell = brushCells([4, 4, 4], 2, cube, null, "shell");
    const sphereShell = brushCells([4, 4, 4], 2, sphere, null, "shell");

    expect(squareShell).toHaveLength(16);
    expect(circleShell).toHaveLength(8);
    expect(cubeShell).toHaveLength(98);
    expect(sphereShell).toHaveLength(26);
    for (const shell of [squareShell, circleShell, cubeShell, sphereShell]) {
      expect(shell).not.toContainEqual([4, 4, 4]);
      expect(new Set(keys(shell)).size).toBe(shell.length);
    }
    expect(cubeShell).toContainEqual([2, 4, 4]);
    expect(sphereShell).toContainEqual([2, 4, 4]);
  });

  it("closes a hollow footprint on clipped map edges", () => {
    const grid = { x: 5, y: 5, z: 5 };
    const cube = { ...settings("square", 5), dimension: "volume" as const };
    const shell = placementBrushCellsForAnchors([[0, 2, 2]], 2, cube, grid, "shell");
    expect(shell).toHaveLength(66);
    expect(shell).toContainEqual([0, 2, 2]);
    expect(shell).not.toContainEqual([1, 2, 2]);
    expect(shell.every((cell) => cell.every((value) => value >= 0 && value < 5))).toBe(true);
  });

  it("matches the discrete neighbour boundary for every shape, dimension and plane", () => {
    const grid = { x: 7, y: 8, z: 6 };
    const anchor: Cell = [0, 4, 3];
    for (const shape of ["square", "circle"] as const) {
      for (const dimension of ["plane", "volume"] as const) {
        for (const size of [1, 3, 5, 7]) {
          for (const planeAxis of [0, 1, 2] as const) {
            const brush = { ...settings(shape, size), dimension };
            const solid = brushCells(anchor, planeAxis, brush, grid);
            const solidKeys = new Set(keys(solid));
            const affectedAxes = dimension === "volume"
              ? [0, 1, 2] as const
              : brushPlaneAxes(planeAxis);
            const expected = solid.filter((cell) => affectedAxes.some((axis) => (
              !solidKeys.has(cell.map((value, index) => value + (index === axis ? -1 : 0)).join(","))
              || !solidKeys.has(cell.map((value, index) => value + (index === axis ? 1 : 0)).join(","))
            )));
            expect(
              keys(brushCells(anchor, planeAxis, brush, grid, "shell")).sort(),
              `${shape}/${dimension}/size-${size}/axis-${planeAxis}`,
            ).toEqual(keys(expected).sort());
          }
        }
      }
    }
  });

  it("filters each hollow footprint before stroke-wide deduplication", () => {
    const tracker = new BrushCellTracker();
    const cube = { ...settings("square", 3), dimension: "volume" as const };
    const first = tracker.take(brushCells([3, 3, 3], 2, cube, null, "shell"));
    const second = tracker.take(brushCells([4, 3, 3], 2, cube, null, "shell"));
    expect(first).not.toContainEqual([3, 3, 3]);
    expect(second).toContainEqual([3, 3, 3]);
  });

  it("expands footprints beyond the former 65,536-cell operation cap", () => {
    const cube = { ...settings("square", 41), dimension: "volume" as const };
    expect(placementBrushCellsForAnchors(
      [[20, 20, 20]],
      2,
      cube,
      { x: 41, y: 41, z: 41 },
    )).toHaveLength(68_921);
  });

  it("keeps volume footprints independent of the stroke plane and clips all three axes", () => {
    const volume = { ...settings("square", 3), dimension: "volume" as const };
    expect(brushCells([2, 2, 2], 0, volume)).toEqual(brushCells([2, 2, 2], 2, volume));
    const clipped = brushCells([0, 0, 0], 1, volume, { x: 2, y: 2, z: 2 });
    expect(clipped).toHaveLength(8);
    expect(clipped.every((cell) => cell.every((value) => value === 0 || value === 1))).toBe(true);
  });

  it("estimates large footprints without expanding their cells", () => {
    expect(brushFootprintCellUpperBound(settings("square", 255))).toBe(65_025);
    expect(brushFootprintCellUpperBound({ ...settings("square", 255), dimension: "volume" }))
      .toBe(16_581_375);
    const broad = { ...settings("square", 255), dimension: "volume" as const };
    expect(brushCellBounds([32, 32, 64], 2, broad, { x: 64, y: 64, z: 128 })).toEqual({
      min: [0, 0, 0],
      max: [63, 63, 127],
    });
    expect(placementBrushCellBounds([-1, 32, 64], 2, broad, { x: 64, y: 64, z: 128 })).toBeNull();
  });

  it("clips the footprint at all map boundaries when a grid is supplied", () => {
    const grid = { x: 3, y: 3, z: 2 };
    const clipped = brushCells([0, 1, 0], 2, settings("square", 5), grid);
    expect(clipped).toHaveLength(9);
    expect(clipped.every(([x, y, z]) => x >= 0 && x < 3 && y >= 0 && y < 3 && z === 0)).toBe(true);
    expect(brushCells([-4, -4, 0], 2, settings("point", 1), grid)).toEqual([]);
  });

  it("deduplicates overlap from consecutive brush anchors", () => {
    const cells = brushCellsForAnchors(
      [[2, 2, 0], [3, 2, 0]],
      2,
      settings("square", 3),
    );
    expect(cells).toHaveLength(12);
    expect(new Set(keys(cells)).size).toBe(cells.length);
    expect(cells.slice(0, 9)).toEqual(brushCells([2, 2, 0], 2, settings("square", 3)));
  });

  it("provides a stable key for stroke-wide volume-footprint deduplication", () => {
    const applied = new BrushCellTracker();
    const volume = { ...settings("square", 3), dimension: "volume" as const };
    const first = applied.take(brushCells([3, 3, 3], 2, volume));
    const second = applied.take(brushCells([4, 3, 3], 2, volume));
    expect(first).toHaveLength(27);
    expect(second).toHaveLength(9);
    expect(applied.take([...first, ...second].reverse())).toEqual([]);
    applied.reset();
    expect(applied.take([[3, 3, 3]])).toEqual([[3, 3, 3]]);
  });

  it.each(["plane", "volume"] as const)("does not consume an edge footprint from an invalid %s placement anchor", (dimension) => {
    const grid = { x: 4, y: 4, z: 2 };
    const brush = { ...settings("square", 3), dimension };
    const applied = new BrushCellTracker();

    expect(applied.take(placementBrushCellsForAnchors([[-1, 1, 0]], 2, brush, grid))).toEqual([]);
    const entered = applied.take(placementBrushCellsForAnchors([[0, 1, 0]], 2, brush, grid));

    expect(entered).toEqual(brushCells([0, 1, 0], 2, brush, grid));
    expect(entered.filter(([x]) => x === 0)).toHaveLength(dimension === "volume" ? 6 : 3);
  });

  it.each(["plane", "volume"] as const)("does not let an invalid %s placement anchor consume the sampler phase", (dimension) => {
    const grid = { x: 4, y: 4, z: 2 };
    const brush = { ...settings("square", 3), dimension };
    const sampler = new BrushStrokeSampler(2, brush, grid, "place");

    expect(placementBrushCellsForAnchors(sampler.push([-1, 1, 0]), 2, brush, grid)).toEqual([]);
    const enteredAnchors = sampler.push([0, 1, 0]);

    expect(enteredAnchors).toEqual([[0, 1, 0]]);
    expect(placementBrushCellsForAnchors(enteredAnchors, 2, brush, grid))
      .toEqual(brushCells([0, 1, 0], 2, brush, grid));
  });

  it("keeps the legal prefix of a sparse placement sample that exits the map", () => {
    const grid = { x: 4, y: 4, z: 2 };
    const sampler = new BrushStrokeSampler(2, 1, grid, "place");
    const applied = new BrushCellTracker();
    const brush = settings("point", 1);

    expect(applied.take(placementBrushCellsForAnchors(sampler.push([3, 1, 0]), 2, brush, grid)))
      .toEqual([[3, 1, 0]]);
    expect(applied.take(placementBrushCellsForAnchors(sampler.push([-2, 1, 0]), 2, brush, grid)))
      .toEqual([[2, 1, 0], [1, 1, 0], [0, 1, 0]]);
  });
});

describe("stroke interpolation", () => {
  it("fills every cell between sparse pointer events", () => {
    expect(supercoverLineAnchors([1, 4, 2], [7, 4, 2], 1)).toEqual([
      [1, 4, 2], [2, 4, 2], [3, 4, 2], [4, 4, 2], [5, 4, 2], [6, 4, 2], [7, 4, 2],
    ]);
  });

  it.each([
    [0, [5, 1, 1], [5, 4, 3]],
    [1, [1, 5, 1], [4, 5, 3]],
    [2, [1, 1, 5], [4, 3, 5]],
  ] as const)("keeps supercover anchors on plane axis %s", (axis, from, to) => {
    const cells = supercoverLineAnchors([...from], [...to], axis);
    expect(cells[0]).toEqual(from);
    expect(cells.at(-1)).toEqual(to);
    expect(cells.every((cell) => cell[axis] === from[axis])).toBe(true);
  });

  it("covers both cells beside an exact corner and is symmetric in reverse", () => {
    const forward = supercoverLineAnchors([0, 0, 6], [3, 3, 6], 2);
    expect(forward).toEqual([
      [0, 0, 6],
      [1, 0, 6], [0, 1, 6], [1, 1, 6],
      [2, 1, 6], [1, 2, 6], [2, 2, 6],
      [3, 2, 6], [2, 3, 6], [3, 3, 6],
    ]);
    expect(supercoverLineAnchors([3, 3, 6], [0, 0, 6], 2)).toEqual([...forward].reverse());
  });

  it("keeps traversal exactly reversible for steep, shallow and negative lines", () => {
    for (let x = -4; x <= 4; x += 1) {
      for (let y = -4; y <= 4; y += 1) {
        const from: Cell = [-2, 3, 7];
        const to: Cell = [x, y, 7];
        const forward = supercoverLineAnchors(from, to, 2);
        const reverse = supercoverLineAnchors(to, from, 2);
        expect(reverse, `${keys([from, to]).join(" -> ")}`).toEqual([...forward].reverse());
        expect(new Set(keys(forward)).size).toBe(forward.length);
      }
    }
  });

  it("projects a drifting pointer back onto the stroke's original layer", () => {
    const cells = supercoverLineAnchors([2, 3, 4], [5, 7, 99], 2);
    expect(cells.every((cell) => cell[2] === 4)).toBe(true);
    expect(cells.at(-1)).toEqual([5, 7, 4]);
  });
});

describe("stroke spacing and lifetime", () => {
  it("returns the first anchor and has no gaps at spacing one", () => {
    const sampler = new BrushStrokeSampler(2, 1, GRID);
    expect(sampler.push([0, 0, 3])).toEqual([[0, 0, 3]]);
    expect(sampler.push([5, 0, 3])).toEqual([
      [1, 0, 3], [2, 0, 3], [3, 0, 3], [4, 0, 3], [5, 0, 3],
    ]);
    expect(sampler.last).toEqual([5, 0, 3]);
  });

  it("carries spacing across short pointer events", () => {
    const sampler = new BrushStrokeSampler(2, 3, GRID);
    expect(sampler.push([0, 0, 0])).toEqual([[0, 0, 0]]);
    expect(sampler.push([1, 0, 0])).toEqual([]);
    expect(sampler.push([2, 0, 0])).toEqual([]);
    expect(sampler.push([4, 0, 0])).toEqual([[3, 0, 0]]);
    expect(sampler.push([7, 0, 0])).toEqual([[6, 0, 0]]);
  });

  it.each([
    ["square", "plane"],
    ["circle", "plane"],
    ["square", "volume"],
    ["circle", "volume"],
  ] as const)("measures %s %s spacing from the footprint outer cells", (shape, dimension) => {
    const brush: BrushSettings = { ...settings(shape, 3, 1), dimension };
    const sampler = new BrushStrokeSampler(2, brush, GRID);
    expect(brushAnchorSpacing(brush)).toBe(3);
    expect(sampler.push([0, 0, 0])).toEqual([[0, 0, 0]]);
    expect(sampler.push([8, 0, 0])).toEqual([[3, 0, 0], [6, 0, 0]]);
  });

  it.each([
    ["square", "plane"],
    ["circle", "plane"],
    ["square", "volume"],
    ["circle", "volume"],
  ] as const)("measures %s %s spacing directly between centres in center mode", (shape, dimension) => {
    const brush: BrushSettings = { ...settings(shape, 5, 2, "center"), dimension };
    const sampler = new BrushStrokeSampler(2, brush, GRID);
    expect(brushAnchorSpacing(brush)).toBe(2);
    expect(sampler.push([0, 0, 0])).toEqual([[0, 0, 0]]);
    expect(sampler.push([6, 0, 0])).toEqual([[2, 0, 0], [4, 0, 0], [6, 0, 0]]);
  });

  it("uses Chebyshev centre distance and permits overlapping round footprints", () => {
    const brush = settings("circle", 7, 4, "center");
    const sampler = new BrushStrokeSampler(2, brush, GRID);
    sampler.push([0, 0, 0]);
    expect(sampler.push([3, 3, 0])).toEqual([]);
    const next = sampler.push([4, 4, 0]);
    expect(next[0]).toEqual([4, 3, 0]);
    const firstCells = new Set(keys(brushCells([0, 0, 0], 2, brush)));
    expect(keys(brushCells(next[0], 2, brush)).some((key) => firstCells.has(key))).toBe(true);
  });

  it("leaves the requested empty-cell gap between broad footprints", () => {
    const brush = settings("square", 3, 2);
    const sampler = new BrushStrokeSampler(2, brush, GRID);
    expect(brushAnchorSpacing(brush)).toBe(4);
    expect(sampler.push([0, 0, 0])).toEqual([[0, 0, 0]]);
    expect(sampler.push([10, 0, 0])).toEqual([[4, 0, 0], [8, 0, 0]]);
  });

  it("keeps diagonal broad footprints disjoint", () => {
    const brush = settings("square", 3, 1);
    const sampler = new BrushStrokeSampler(2, brush, GRID);
    const anchors = [...sampler.push([0, 0, 0]), ...sampler.push([10, 10, 0])];
    for (let index = 1; index < anchors.length; index += 1) {
      const before = new Set(keys(brushCells(anchors[index - 1], 2, brush)));
      expect(keys(brushCells(anchors[index], 2, brush)).some((key) => before.has(key))).toBe(false);
    }
  });

  it("uses the round outer edge instead of a circle's bounding square", () => {
    const brush = settings("circle", 3, 1);
    const sampler = new BrushStrokeSampler(2, brush, GRID);
    sampler.push([0, 0, 0]);
    const next = sampler.push([3, 3, 0])[0];
    expect(next).toEqual([2, 1, 0]);
    if (!next) throw new Error("circle spacing did not emit a second anchor");
    const firstCells = brushCells([0, 0, 0], 2, brush);
    const nextCells = brushCells(next, 2, brush);
    const edgeDistance = Math.min(...firstCells.flatMap((first) => nextCells.map((second) => Math.max(
      Math.abs(first[0] - second[0]),
      Math.abs(first[1] - second[1]),
    ))));
    expect(edgeDistance).toBe(1);
  });

  it.each(["plane", "volume"] as const)("uses the exact discrete %s circle edge at size five", (dimension) => {
    const brush: BrushSettings = { ...settings("circle", 5, 1), dimension };
    const sampler = new BrushStrokeSampler(2, brush, GRID);
    sampler.push([0, 0, 0]);

    const next = sampler.push([8, 5, 0])[0];

    expect(next).toEqual([3, 2, 0]);
    if (!next) throw new Error("circle spacing did not emit a second anchor");
    const before = brushCells([0, 0, 0], 2, brush);
    const after = brushCells(next, 2, brush);
    expect(Math.min(...before.flatMap((first) => after.map((second) => Math.max(
      Math.abs(first[0] - second[0]),
      Math.abs(first[1] - second[1]),
    ))))).toBe(1);
  });

  it.each(["paint", "erase"] as const)("keeps an external exact %s hit while starting map spacing at the current boundary", (tool) => {
    const grid = { x: 64, y: 64, z: 128 };
    const brush = settings("point", 1, 5);
    const sampler = new BrushStrokeSampler(2, brush, grid, tool);

    expect(sampler.push([1_000, 20, 0])).toEqual([[1_000, 20, 0]]);
    expect(sampler.push([0, 20, 0])).toEqual(
      Array.from({ length: 13 }, (_, index): Cell => [63 - 5 * index, 20, 0]),
    );
  });

  it("clips a round brush at its discrete footprint rather than its bounding-square corner", () => {
    const brush = settings("circle", 5, 1);
    const sampler = new BrushStrokeSampler(2, brush, GRID, "paint");
    sampler.push([-100, -100, 0]);

    expect(sampler.push([10, 10, 0])[0]).toEqual([-1, -1, 0]);
  });

  it("does not emit an anchor twice after reversing or turning", () => {
    const sampler = new BrushStrokeSampler(2, 1, GRID);
    expect(sampler.push([0, 0, 0])).toEqual([[0, 0, 0]]);
    expect(sampler.push([3, 0, 0])).toEqual([[1, 0, 0], [2, 0, 0], [3, 0, 0]]);
    expect(sampler.push([0, 0, 0])).toEqual([]);
    expect(sampler.push([0, 2, 0])).toEqual([[0, 1, 0], [0, 2, 0]]);
  });

  it("continues from a visited reversal cell instead of cutting across the turn", () => {
    const sampler = new BrushStrokeSampler(2, 1, GRID);
    sampler.push([0, 0, 0]);
    sampler.push([3, 0, 0]);
    expect(sampler.push([1, 0, 0])).toEqual([]);
    expect(sampler.last).toEqual([1, 0, 0]);
    expect(sampler.push([1, 2, 0])).toEqual([[1, 1, 0], [1, 2, 0]]);
  });

  it("resets its layer, spacing counter and deduplication", () => {
    const sampler = new BrushStrokeSampler(2, 2, GRID);
    sampler.push([1, 1, 4]);
    sampler.push([3, 1, 4]);
    sampler.reset();
    expect(sampler.last).toBeNull();
    expect(sampler.push([1, 1, 9])).toEqual([[1, 1, 9]]);
    expect(sampler.push([3, 1, 99])).toEqual([[3, 1, 9]]);
  });

  it("offers the same interpolation as a one-shot helper", () => {
    expect(sampleBrushAnchors([[0, 0, 0], [2, 0, 0], [5, 0, 0]], 2, 2, GRID)).toEqual([
      [0, 0, 0], [2, 0, 0], [4, 0, 0],
    ]);
  });

  it("keeps every legal map diagonal and its brush-edge margin continuous", () => {
    const legal = new BrushStrokeSampler(2, 1, GRID);
    legal.push([0, 0, 0]);
    expect(legal.push([255, 255, 0])).toEqual(
      supercoverLineAnchors([0, 0, 0], [255, 255, 0], 2).slice(1),
    );

    const broadEdged = new BrushStrokeSampler(2, settings("square", 15), GRID);
    broadEdged.push([-7, -7, 0]);
    const expected = supercoverLineAnchors([-7, -7, 0], [255, 255, 0], 2)
      .filter(([x, y]) => x >= -7 && x <= 262 && y >= -7 && y <= 262)
      .filter((cell, index, cells) => index === 0 || Math.max(
        Math.abs(cell[0] - cells[0][0]),
        Math.abs(cell[1] - cells[0][1]),
      ) >= 15);
    expect(expected.length).toBeLessThanOrEqual(BRUSH_DIRECT_SEGMENT_THRESHOLD - 1);
    const broadAnchors = broadEdged.push([255, 255, 0]);
    expect(broadAnchors.length).toBeGreaterThan(0);
    expect(broadAnchors.every(([x, y]) => x >= -7 && x <= 262 && y >= -7 && y <= 262)).toBe(true);
  });

  it("keeps the map-relevant edge of an extreme locked-plane jump", () => {
    const sampler = new BrushStrokeSampler(2, 1, GRID);
    sampler.push([0, 0, 0]);

    const anchors = sampler.push([100_000, 100_000, 0]);
    expect(anchors).toEqual(
      supercoverLineAnchors([0, 0, 0], [255, 255, 0], 2).slice(1),
    );
    expect(anchors.length).toBeLessThanOrEqual(BRUSH_DIRECT_SEGMENT_THRESHOLD);
    expect(sampler.last).toEqual([100_000, 100_000, 0]);
  });

  it("covers the entry path when an extreme segment returns to the map", () => {
    const sampler = new BrushStrokeSampler(2, 1, GRID);
    sampler.push([100_000, 100_000, 0]);

    const anchors = sampler.push([0, 0, 0]);
    expect(anchors).toEqual(supercoverLineAnchors([255, 255, 0], [0, 0, 0], 2));
    expect(anchors.length).toBeLessThanOrEqual(BRUSH_DIRECT_SEGMENT_THRESHOLD);
    expect(sampler.last).toEqual([0, 0, 0]);
  });

  it("covers a map crossed by two far-outside endpoints", () => {
    const sampler = new BrushStrokeSampler(2, 1, GRID);
    sampler.push([-100_000, 128, 0]);

    const anchors = sampler.push([100_000, 128, 0]);
    expect(anchors).toEqual(
      Array.from({ length: 256 }, (_, offset): Cell => [offset, 128, 0]),
    );
    expect(anchors.length).toBeLessThanOrEqual(BRUSH_DIRECT_SEGMENT_THRESHOLD);
  });

  it("keeps spacing fresh while short samples walk back through external space", () => {
    const sampler = new BrushStrokeSampler(2, 3, GRID);
    expect(sampler.push([1_000, 20, 0])).toEqual([[1_000, 20, 0]]);
    expect(sampler.push([700, 20, 0])).toEqual([]);
    expect(sampler.push([400, 20, 0])).toEqual([]);
    expect(sampler.push([255, 20, 0])).toEqual([[255, 20, 0]]);
    expect(sampler.push([257, 20, 0])).toEqual([]);
    expect(sampler.push([255, 20, 0])).toEqual([]);
    expect(sampler.push([252, 20, 0])).toEqual([[252, 20, 0]]);
  });

  it("includes an exact relevant-bound corner but rejects the neighbouring miss", () => {
    const tangent = new BrushStrokeSampler(2, 1, GRID);
    tangent.push([-1, 0, 0]);
    expect(tangent.push([0, -1, 0])).toEqual([[0, 0, 0]]);

    const miss = new BrushStrokeSampler(2, 1, GRID);
    miss.push([-2, 0, 0]);
    expect(miss.push([-1, -1, 0])).toEqual([]);
  });

  it("skips an extreme segment whose locked plane is outside every map", () => {
    const sampler = new BrushStrokeSampler(0, 1, GRID);
    expect(sampler.push([256, -100_000, 64])).toEqual([[256, -100_000, 64]]);
    expect(sampler.push([256, 100_000, 64])).toEqual([]);
    expect(sampler.last).toEqual([256, 100_000, 64]);
  });

  it("preserves the original slope while clipping an extreme segment", () => {
    const from: Cell = [-500, -300, 0];
    const to: Cell = [800, 700, 0];
    const sampler = new BrushStrokeSampler(2, 1, GRID);
    sampler.push(from);

    const expected = supercoverLineAnchors(from, to, 2).filter(([x, y]) => (
      x >= 0 && x <= 255 && y >= 0 && y <= 255
    ));
    expect(sampler.push(to)).toEqual(expected);
    expect(expected.length).toBeLessThanOrEqual(BRUSH_DIRECT_SEGMENT_THRESHOLD);
  });

  it("matches a full supercover across extreme slopes and directions", () => {
    const planeCases = [
      [[-900, -80, 4], [700, 310, 4], 2],
      [[500, 6, -700], [-400, 6, 900], 1],
      [[3, 800, 500], [3, -600, -300], 0],
    ] as const;

    for (const [from, to, axis] of planeCases) {
      for (const [start, end] of [[from, to], [to, from]] as const) {
        const sampler = new BrushStrokeSampler(axis, 1, GRID);
        sampler.push([...start]);
        const freeAxes = brushPlaneAxes(axis);
        const expected = supercoverLineAnchors([...start], [...end], axis).filter((cell) => (
          cell[freeAxes[0]] >= 0 && cell[freeAxes[0]] <= (freeAxes[0] === 2 ? 127 : 255)
          && cell[freeAxes[1]] >= 0 && cell[freeAxes[1]] <= (freeAxes[1] === 2 ? 127 : 255)
        ));
        expect(sampler.push([...end]), `${start.join(",")} -> ${end.join(",")}`).toEqual(expected);
      }
    }
  });

  it("starts a fresh spacing phase after skipped external distance", () => {
    const sampler = new BrushStrokeSampler(2, 3, GRID);
    expect(sampler.push([-100_000, 10, 0])).toEqual([[-100_000, 10, 0]]);
    expect(sampler.push([10, 10, 0])).toEqual([
      [0, 10, 0], [3, 10, 0], [6, 10, 0], [9, 10, 0],
    ]);
    expect(sampler.push([12, 10, 0])).toEqual([[12, 10, 0]]);
  });
});
