/**
 * The planner: a model in, blocks out.
 *
 * The claim worth testing hardest is the one the whole feature rests on -- that
 * a voxel which happens to be a plain one-metre cube on the lattice comes out
 * as the compact record the game itself writes, and that everything else comes
 * out as a scaled one that lands in the same place. So most of what follows
 * checks where a block ended up, in cells, against where the voxel it came from
 * was.
 */
import { describe, expect, it } from "vitest";
import type { MapGrid } from "../data/mapGrid";
import { PLATE_ITEM_ID } from "../tools/imageMap/plate";
import { boxLocation, boxScale, gridCellFor } from "../tools/modelVoxel/cube";
import {
  checkModelBounds,
  fittedModelHeight,
  MAX_ACTORS,
  MAX_RESOLUTION,
  orientedModelCounts,
  orientationPermutation,
  planBatches,
  planModel,
  type ModelPaintCandidate,
  type ModelPlanRequest,
  type PlanSource,
} from "../tools/modelVoxel/planModel";
import type { SparseVoxels } from "../tools/modelVoxel/voxelize";

type Vec3 = [number, number, number];

const GRID: MapGrid = { x: 128, y: 128, z: 128 };
const WHITE_BLOCK: ModelPaintCandidate = {
  itemId: 1,
  primitiveKind: "cube",
  transformMode: 1,
  surface: { base: [255, 255, 255], mask: 1 },
};
const WHITE_PLATE: ModelPaintCandidate = {
  itemId: PLATE_ITEM_ID,
  primitiveKind: "plate",
  transformMode: 2,
  surface: { base: [255, 255, 255], mask: 1 },
};
const WHITE_AXIS_ALIGNED: ModelPaintCandidate = {
  itemId: 63,
  primitiveKind: "cube",
  transformMode: 3,
  surface: { base: [255, 255, 255], mask: 1 },
};

/** A solid cuboid of voxels, one colour, as a `.vox` would arrive. */
function voxelBlock(size: Vec3, color: Vec3 = [255, 255, 255]): SparseVoxels {
  const cells: number[] = [];
  const colors: number[] = [];
  for (let z = 0; z < size[2]; z += 1) {
    for (let y = 0; y < size[1]; y += 1) {
      for (let x = 0; x < size[0]; x += 1) {
        cells.push(x, y, z);
        colors.push(...color);
      }
    }
  }
  return {
    size: { x: size[0], y: size[1], z: size[2] },
    cells: Uint16Array.from(cells),
    colors: Uint8Array.from(colors),
    count: cells.length / 3,
  };
}

function request(source: PlanSource, overrides: Partial<ModelPlanRequest> = {}): ModelPlanRequest {
  return {
    source,
    orientation: { upAxis: "z", yawTurns: 0, mirror: false },
    height: 4,
    resolution: 4,
    origin: { x: 0, y: 0, z: 0 },
    palette: [WHITE_BLOCK],
    mapping: "clip",
    grid: GRID,
    solid: false,
    merge: false,
    maxSpan: 0,
    levels: 0,
    alphaThreshold: -1,
    ...overrides,
  };
}

describe("the cube's placement maths", () => {
  it("puts a unit cube where the compact record would", () => {
    // X and Y are centres and Z is a floor, because the mesh grows upwards from
    // its origin rather than about it. That asymmetry is the grid's definition.
    expect(boxLocation([3, 4, 5], [1, 1, 1])).toEqual([350, 450, 500]);
    expect(boxScale([1, 1, 1])).toEqual([1, 1, 1]);
  });

  it("puts a stretched box at the centre of its own footprint", () => {
    expect(boxLocation([0, 0, 0], [4, 2, 8])).toEqual([200, 100, 0]);
    expect(boxScale([4, 2, 8])).toEqual([4, 2, 8]);
  });

  it("recognises only a plain, whole, on-lattice cube", () => {
    expect(gridCellFor([2, 3, 4], [1, 1, 1])).toEqual([2, 3, 4]);
    expect(gridCellFor([2, 3, 4], [1, 1, 2])).toBeNull();
    expect(gridCellFor([2.5, 3, 4], [1, 1, 1])).toBeNull();
    expect(gridCellFor([-1, 0, 0], [1, 1, 1])).toBeNull();
    // Accumulated float error is not an offset anyone meant.
    expect(gridCellFor([2.9999999999999996, 3, 4], [1, 1, 1])).toEqual([3, 3, 4]);
  });
});

describe("orientation", () => {
  it("preserves handedness, whichever axis is up", () => {
    for (const upAxis of ["y", "z"] as const) {
      for (let pitchTurns = 0; pitchTurns < 4; pitchTurns += 1) {
        for (let yawTurns = 0; yawTurns < 4; yawTurns += 1) {
          const { axis, sign } = orientationPermutation({ upAxis, pitchTurns, yawTurns, mirror: false });
          // A signed permutation's determinant is the sign product times the
          // permutation's own parity; Three.js is right-handed and Unreal is not,
          // so the whole thing has to come out at -1 or the model is mirrored.
          const parity = axis[0] === 0 ? (axis[1] === 1 ? 1 : -1) : axis[0] === 1 ? (axis[1] === 2 ? 1 : -1) : (axis[1] === 0 ? 1 : -1);
          expect(sign[0] * sign[1] * sign[2] * parity).toBe(-1);
        }
      }
    }
  });

  it("flips handedness when asked to mirror", () => {
    const { axis, sign } = orientationPermutation({ upAxis: "z", yawTurns: 0, mirror: true });
    const parity = axis[0] === 0 ? (axis[1] === 1 ? 1 : -1) : axis[0] === 1 ? (axis[1] === 2 ? 1 : -1) : (axis[1] === 0 ? 1 : -1);
    expect(sign[0] * sign[1] * sign[2] * parity).toBe(1);
  });

  it("keeps up as up under every quarter turn", () => {
    for (let yawTurns = 0; yawTurns < 4; yawTurns += 1) {
      const { axis, sign } = orientationPermutation({ upAxis: "y", yawTurns, mirror: false });
      // Y-up means the model's Y feeds the map's Z, unnegated: a figure that
      // came out upside down under one rotation would be unusable.
      expect(axis[2]).toBe(1);
      expect(sign[2]).toBe(1);
    }
  });

  it("applies vertical rotation before horizontal rotation", () => {
    expect(orientationPermutation({ upAxis: "z", pitchTurns: 1, yawTurns: 1, mirror: false })).toEqual({
      axis: [2, 0, 1],
      sign: [1, -1, 1],
    });
  });

  it("keeps source-up sampling density while pitch and yaw only exchange axes", () => {
    const size: Vec3 = [2, 3, 4];
    expect(orientedModelCounts(size, { upAxis: "z", pitchTurns: 0, yawTurns: 0, mirror: false }, 4)).toEqual({ x: 2, y: 3, z: 4 });
    expect(orientedModelCounts(size, { upAxis: "z", pitchTurns: 1, yawTurns: 0, mirror: false }, 4)).toEqual({ x: 2, y: 4, z: 3 });
    expect(orientedModelCounts(size, { upAxis: "z", pitchTurns: 1, yawTurns: 1, mirror: false }, 4)).toEqual({ x: 4, y: 2, z: 3 });
  });
});

describe("planning a voxel model", () => {
  it("keeps HDR and negative dye through compact, scaled and axis-aligned batches", () => {
    const source: PlanSource = { kind: "voxels", voxels: voxelBlock([1, 1, 1]) };
    for (const candidate of [WHITE_BLOCK, WHITE_PLATE, WHITE_AXIS_ALIGNED]) {
      for (const height of candidate.transformMode === 1 ? [1] : [1, 2]) {
        const plan = planModel(request(source, {
          height, resolution: 1,
          palette: [{ ...candidate, surface: { base: [111, 128, 84], mask: 1 } }],
        }));
        expect(plan.dyes).toBeInstanceOf(Float32Array);
        expect([...plan.dyes].every((value) => value > 1)).toBe(true);
        const batches = planBatches(plan);
        expect(batches).toHaveLength(1);
        expect(batches[0].colors).toBeInstanceOf(Float32Array);
        expect([...batches[0].colors]).toEqual([...plan.dyes]);
      }
    }
    const dark = planModel(request({ kind: "voxels", voxels: voxelBlock([1, 1, 1], [0, 0, 0]) }, {
      height: 1, resolution: 1,
      palette: [{ ...WHITE_BLOCK, surface: { base: [111, 128, 84], mask: 0.25 } }],
    }));
    expect([...planBatches(dark)[0].colors]).toEqual([-3, -3, -3]);
  });

  it("keeps native voxel sources on the classic path in adaptive mode", () => {
    const plan = planModel(request({ kind: "voxels", voxels: voxelBlock([1, 1, 1]) }, {
      height: 1,
      resolution: 1,
      generationMode: "adaptive",
      plateCandidate: WHITE_PLATE,
    }));
    expect(plan.generationMode).toBe("voxel");
    expect([...plan.itemIds]).toEqual([WHITE_BLOCK.itemId]);
    expect(plan.stats.compact).toBe(1);
  });

  it("writes one-metre voxels as compact grid records", () => {
    const plan = planModel(request({ kind: "voxels", voxels: voxelBlock([2, 2, 2]) }, { height: 2, resolution: 2 }));
    expect(plan.voxelSize).toBe(1);
    expect(plan.blocks).toBe(8);
    expect(plan.stats.compact).toBe(8);
    expect(plan.stats.scaled).toBe(0);
    expect(plan.stats.bytes).toBe(8 * 38);
  });

  it("refuses sub-metre voxels for a native mode-1 item", () => {
    expect(() => planModel(request(
      { kind: "voxels", voxels: voxelBlock([2, 2, 2]) },
      { height: 1, resolution: 2 },
    ))).toThrow(/没有适合当前体素尺寸的体素构件/);
  });

  it("keeps mode-1 voxels separate even when merging is enabled", () => {
    const plan = planModel(request({ kind: "voxels", voxels: voxelBlock([4, 4, 4]) }, { height: 4, resolution: 4, merge: true }));
    expect(plan.blocks).toBe(64);
    expect(plan.stats.compact).toBe(64);
    expect(plan.stats.scaled).toBe(0);
    expect([...plan.sizes].every((size) => size === 1)).toBe(true);
  });

  it("uses stretched Item 7 covers as a complete baseline outside full-size mode", () => {
    const forced = planModel(request(
      { kind: "voxels", voxels: voxelBlock([2, 2, 2]) },
      { height: 1, resolution: 2, palette: [WHITE_PLATE] },
    ));
    expect(forced.generationMode).toBe("voxel");
    expect(forced.blocks).toBe(1);
    expect([...forced.itemIds]).toEqual([PLATE_ITEM_ID]);
    expect([...forced.transformModes]).toEqual([2]);
    expect(forced.stats).toMatchObject({ compact: 0, axisAligned: 0, scaled: 1 });
    expect([...forced.sizes]).toEqual([1, 1, 1]);
    expect([...forced.scales]).toEqual([4, 1, 1]);
    expect([...forced.positions]).toEqual([1, 0.5, 0.5]);

    const split = planModel(request(
      { kind: "voxels", voxels: voxelBlock([2, 2, 2]) },
      { height: 1, resolution: 2, palette: [WHITE_PLATE], maxSpan: 1 },
    ));
    expect(split.blocks).toBe(8);
    expect([...split.itemIds].every((itemId) => itemId === PLATE_ITEM_ID)).toBe(true);
    expect(planBatches(forced).map((batch) => batch.kind)).toEqual(["boxes"]);
  });

  it("builds an arbitrary-size voxel model entirely from Item 7 in full-size mode", () => {
    const plan = planModel(request(
      { kind: "voxels", voxels: voxelBlock([2, 1, 2], [180, 90, 45]) },
      {
        height: 0.75,
        resolution: 2,
        generationMode: "full-size",
        plateCandidate: WHITE_PLATE,
        palette: [WHITE_BLOCK],
      },
    ));
    expect(plan.generationMode).toBe("full-size");
    expect(plan.voxelSize).toBe(0.375);
    expect(plan.span).toEqual({ x: 0.75, y: 0.375, z: 0.75 });
    expect([...plan.itemIds]).toEqual([PLATE_ITEM_ID]);
    expect([...plan.transformModes]).toEqual([2]);
    expect([...plan.compact]).toEqual([0]);
    expect([...plan.sizes]).toEqual([0.75, 0.375, 0.75]);
    expect([...plan.scales]).toEqual([3, 0.375, 0.75]);
    expect([...plan.positions]).toEqual([0.75, 0.1875, 0.375]);
    expect(plan.stats).toMatchObject({ compact: 0, axisAligned: 0, scaled: 1 });
    expect(plan.stats.mix).toEqual([{ itemId: PLATE_ITEM_ID, count: 1 }]);
    const batches = planBatches(plan);
    expect(batches).toHaveLength(1);
    expect(batches[0].kind).toBe("boxes");
    expect([...batches[0].itemIds]).toEqual([PLATE_ITEM_ID]);
  });

  it("maps a three-axis finished size exactly onto full-size Item 7 voxels", () => {
    const plan = planModel(request(
      { kind: "voxels", voxels: voxelBlock([2, 1, 2], [180, 90, 45]) },
      {
        targetSize: { x: 3, y: 0.5, z: 1.25 },
        resolution: 2,
        generationMode: "full-size",
        plateCandidate: WHITE_PLATE,
        merge: false,
      },
    ));

    expect(plan.counts).toEqual({ x: 2, y: 1, z: 2 });
    expect(plan.cellSize).toEqual({ x: 1.5, y: 0.5, z: 0.625 });
    expect(plan.voxelSize).toBe(0.5);
    expect(plan.span).toEqual({ x: 3, y: 0.5, z: 1.25 });
    // Full-size forces same-colour stretching even when a stale ordinary-mode
    // preference supplied merge=false.
    expect([...plan.sizes]).toEqual([3, 0.5, 1.25]);
    expect([...plan.scales]).toEqual([12, 0.5, 1.25]);
    expect([...plan.positions]).toEqual([3, 0.25, 0.625]);
  });

  it("rejects non-uniform finished sizes outside full-size mode", () => {
    const source = { kind: "voxels" as const, voxels: voxelBlock([2, 1, 2]) };
    for (const generationMode of ["voxel", "adaptive"] as const) {
      expect(() => planModel(request(source, {
        targetSize: { x: 2, y: 2, z: 2 },
        resolution: 2,
        generationMode,
        plateCandidate: generationMode === "adaptive" ? WHITE_PLATE : undefined,
      }))).toThrow(/只支持锁定比例/);
    }
  });

  it("accepts targetSize in classic mode when it preserves cubic voxels", () => {
    const plan = planModel(request(
      { kind: "voxels", voxels: voxelBlock([2, 1, 2]) },
      { targetSize: { x: 2, y: 1, z: 2 }, resolution: 2, generationMode: "voxel" },
    ));
    expect(plan.cellSize).toEqual({ x: 1, y: 1, z: 1 });
    expect(plan.stats.compact).toBe(4);
  });

  it("merges same-colour full-size voxels while preserving the Item 7 pivot", () => {
    const plan = planModel(request(
      { kind: "voxels", voxels: voxelBlock([4, 2, 1]) },
      {
        height: 0.5,
        resolution: 1,
        generationMode: "full-size",
        plateCandidate: WHITE_PLATE,
        merge: true,
      },
    ));
    expect(plan.blocks).toBe(1);
    expect([...plan.itemIds]).toEqual([PLATE_ITEM_ID]);
    expect([...plan.sizes]).toEqual([2, 1, 0.5]);
    expect([...plan.positions]).toEqual([2, 0.5, 0.25]);
    expect([...plan.scales]).toEqual([8, 1, 0.5]);
  });

  it("requires a native mode-2 Item 7 for full-size mode", () => {
    expect(() => planModel(request(
      { kind: "voxels", voxels: voxelBlock([1, 1, 1]) },
      { generationMode: "full-size" },
    ))).toThrow(/全尺寸模式需要原生 mode 2/);
  });

  it("does not require a normal-block palette in full-size mode", () => {
    const plan = planModel(request(
      { kind: "voxels", voxels: voxelBlock([1, 1, 1]) },
      {
        height: 0.2,
        resolution: 1,
        generationMode: "full-size",
        plateCandidate: WHITE_PLATE,
        palette: [],
      },
    ));
    expect([...plan.itemIds]).toEqual([PLATE_ITEM_ID]);
    expect(plan.scales[0]).toBeCloseTo(0.8, 6);
    expect(plan.scales[1]).toBeCloseTo(0.2, 6);
    expect(plan.scales[2]).toBeCloseTo(0.2, 6);
  });

  it("merges native mode-3 voxels only into integer byte scales", () => {
    const plan = planModel(request(
      { kind: "voxels", voxels: voxelBlock([4, 2, 3]) },
      { height: 3, resolution: 3, palette: [WHITE_AXIS_ALIGNED], merge: true },
    ));
    expect(plan.blocks).toBe(1);
    expect(plan.stats.axisAligned).toBe(1);
    expect(plan.stats.scaled).toBe(0);
    expect([...plan.scales]).toEqual([4, 2, 3]);
    const batches = planBatches(plan);
    expect(batches).toHaveLength(1);
    expect(batches[0].kind).toBe("axis-aligned");
    if (batches[0].kind !== "axis-aligned") throw new Error("unreachable");
    expect([...batches[0].scales]).toEqual([4, 2, 3]);
  });

  it("splits native mode-3 runs at the byte-scale limit", () => {
    const source = { kind: "voxels" as const, voxels: voxelBlock([256, 1, 1]) };
    const base = {
      height: 1,
      resolution: 1,
      grid: { x: 300, y: 8, z: 8 },
      palette: [WHITE_AXIS_ALIGNED],
      merge: true,
    };
    const cappedByActor = planModel(request(source, base));
    expect(cappedByActor.blocks).toBe(2);
    expect([...cappedByActor.scales.filter((_, index) => index % 3 === 0)].sort((a, b) => a - b)).toEqual([1, 255]);

    const cappedByOption = planModel(request(source, { ...base, maxSpan: 64 }));
    expect(cappedByOption.blocks).toBe(4);
    expect([...cappedByOption.scales.filter((_, index) => index % 3 === 0)]).toEqual(Array(4).fill(64));
  });

  it("refuses fractional mode-3 scales", () => {
    expect(() => planModel(request(
      { kind: "voxels", voxels: voxelBlock([1, 1, 1]) },
      { height: 0.5, resolution: 1, palette: [WHITE_AXIS_ALIGNED] },
    ))).toThrow(/没有适合当前体素尺寸的体素构件/);
  });

  it("normalizes tolerated mode-3 scale noise before merging and writing", () => {
    for (const edge of [1 - 0.5e-6, 1 + 0.5e-6, 255 - 0.5e-6, 255 + 0.5e-6]) {
      const plan = planModel(request(
        { kind: "voxels", voxels: voxelBlock([1, 1, 1]) },
        {
          targetSize: { x: edge, y: edge, z: edge },
          resolution: 1,
          grid: { x: 300, y: 300, z: 300 },
          palette: [WHITE_AXIS_ALIGNED],
          merge: true,
        },
      ));
      const expected = Math.round(edge);
      expect(plan.cellSize).toEqual({ x: expected, y: expected, z: expected });
      expect(plan.span).toEqual({ x: expected, y: expected, z: expected });
      expect([...plan.scales]).toEqual([expected, expected, expected]);
      const [batch] = planBatches(plan);
      if (batch.kind !== "axis-aligned") throw new Error("unreachable");
      expect([...batch.scales]).toEqual([expected, expected, expected]);
    }
  });

  it("normalizes unit-cell noise once so compact positions do not drift", () => {
    const plan = planModel(request(
      { kind: "voxels", voxels: voxelBlock([4, 1, 1]) },
      {
        targetSize: { x: 4.000002, y: 1.0000005, z: 1.0000005 },
        resolution: 1,
        palette: [WHITE_BLOCK],
      },
    ));
    expect(plan.cellSize).toEqual({ x: 1, y: 1, z: 1 });
    expect(plan.span).toEqual({ x: 4, y: 1, z: 1 });
    expect(plan.stats.compact).toBe(4);
    expect(planBatches(plan)[0]).toMatchObject({ kind: "blocks" });
  });

  it("anchors the figure at the origin cell", () => {
    const plan = planModel(request(
      { kind: "voxels", voxels: voxelBlock([1, 1, 1]) },
      { height: 1, resolution: 1, origin: { x: 10, y: 20, z: 30 } },
    ));
    expect(plan.blocks).toBe(1);
    expect(plan.stats.compact).toBe(1);
    expect([...plan.mins]).toEqual([10, 20, 30]);
    expect(plan.span).toEqual({ x: 1, y: 1, z: 1 });
  });

  it("reproduces a voxel model's own colours", () => {
    const voxels: SparseVoxels = {
      size: { x: 2, y: 1, z: 1 },
      cells: Uint16Array.from([0, 0, 0, 1, 0, 0]),
      colors: Uint8Array.from([255, 0, 0, 0, 0, 255]),
      count: 2,
    };
    const plan = planModel(request({ kind: "voxels", voxels }, { height: 1, resolution: 1, merge: true }));
    expect(plan.blocks).toBe(2);
    // A white block at full mask reaches every colour, so the rendered result
    // is the source colour back, give or take the dye's integer step.
    const shades = [...plan.rendered];
    expect(Math.max(shades[0], shades[3])).toBeGreaterThan(240);
    expect(Math.max(shades[2], shades[5])).toBeGreaterThan(240);
    expect(plan.stats.shades).toBe(2);
  });

  it("fills a closed shape when asked, with one flat colour inside", () => {
    const hollow = planModel(request({ kind: "voxels", voxels: voxelBlock([4, 4, 4]) }, { height: 4, resolution: 4 }));
    // A `.vox` block is solid to begin with, so filling changes nothing here;
    // what it must not do is add voxels that were never there.
    const solid = planModel(request({ kind: "voxels", voxels: voxelBlock([4, 4, 4]) }, { height: 4, resolution: 4, solid: true }));
    expect(solid.stats.voxels).toBe(hollow.stats.voxels);
    expect(solid.stats.interior).toBe(0);
  });

  it("quantises colour when asked, and merges more as a result", () => {
    const voxels: SparseVoxels = {
      size: { x: 4, y: 1, z: 1 },
      cells: Uint16Array.from([0, 0, 0, 1, 0, 0, 2, 0, 0, 3, 0, 0]),
      colors: Uint8Array.from([250, 250, 250, 252, 252, 252, 254, 254, 254, 255, 255, 255]),
      count: 4,
    };
    const exact = planModel(request(
      { kind: "voxels", voxels },
      { height: 1, resolution: 1, merge: true, palette: [WHITE_AXIS_ALIGNED] },
    ));
    const coarse = planModel(request(
      { kind: "voxels", voxels },
      { height: 1, resolution: 1, merge: true, levels: 4, palette: [WHITE_AXIS_ALIGNED] },
    ));
    expect(coarse.stats.shades).toBeLessThan(exact.stats.shades);
    expect(coarse.blocks).toBeLessThan(exact.blocks);
  });

  it("refuses a figure that does not fit rather than clipping it", () => {
    expect(() => planModel(request(
      { kind: "voxels", voxels: voxelBlock([2, 2, 2]) },
      { height: 8, resolution: 2, origin: { x: 0, y: 0, z: 126 } },
    ))).toThrow(/超出地图边界/);
  });

  it("refuses a resolution outside what a map could hold", () => {
    expect(() => planModel(request({ kind: "voxels", voxels: voxelBlock([1, 1, 1]) }, { resolution: 0 }))).toThrow(/分辨率/);
    expect(() => planModel(request({ kind: "voxels", voxels: voxelBlock([1, 1, 1]) }, { resolution: MAX_RESOLUTION + 1 }))).toThrow(/分辨率/);
  });

  it("refuses an empty palette", () => {
    expect(() => planModel(request({ kind: "voxels", voxels: voxelBlock([1, 1, 1]) }, { palette: [] }))).toThrow(/方块/);
  });

  it("rejects adaptive Item 7 when its native mode is not full transform", () => {
    expect(() => planModel(request(
      { kind: "voxels", voxels: voxelBlock([1, 1, 1]) },
      { plateCandidate: { ...WHITE_PLATE, transformMode: 1 } },
    ))).toThrow(/缺少已验证的可塑形平面能力/);
  });
});

describe("planning a mesh", () => {
  /** A closed unit box, wound outwards, in the file's own space. */
  function box(low: Vec3, high: Vec3) {
    const [x0, y0, z0] = low;
    const [x1, y1, z1] = high;
    const p = {
      a: [x0, y0, z0], b: [x1, y0, z0], c: [x1, y1, z0], d: [x0, y1, z0],
      e: [x0, y0, z1], f: [x1, y0, z1], g: [x1, y1, z1], h: [x0, y1, z1],
    };
    const faces = [
      [p.a, p.d, p.c], [p.a, p.c, p.b],
      [p.e, p.f, p.g], [p.e, p.g, p.h],
      [p.a, p.b, p.f], [p.a, p.f, p.e],
      [p.d, p.h, p.g], [p.d, p.g, p.c],
      [p.a, p.e, p.h], [p.a, p.h, p.d],
      [p.b, p.c, p.g], [p.b, p.g, p.f],
    ];
    return {
      kind: "mesh" as const,
      geometry: {
        positions: Float32Array.from(faces.flat(2)),
        uvs: null,
        vertexColors: null,
        materials: null,
        triangleCount: faces.length,
      },
      materials: [{ color: [200, 120, 60] as Vec3, opacity: 1, texture: null }],
    };
  }

  it("sizes the grid from the model's own proportions", () => {
    // Twice as wide as it is tall, cut into four layers: eight columns across.
    const plan = planModel(request(box([0, 0, 0], [2, 1, 1]), { height: 4, resolution: 4 }));
    expect(plan.counts).toEqual({ x: 8, y: 4, z: 4 });
    expect(plan.voxelSize).toBe(1);
    expect(plan.span).toEqual({ x: 8, y: 4, z: 4 });
  });

  it("leaves a closed mesh hollow unless filling is asked for", () => {
    const shell = planModel(request(box([0, 0, 0], [1, 1, 1]), { height: 4, resolution: 4 }));
    expect(shell.stats.voxels).toBe(64 - 8);
    expect(shell.stats.interior).toBe(0);
    const solid = planModel(request(box([0, 0, 0], [1, 1, 1]), { height: 4, resolution: 4, solid: true }));
    expect(solid.stats.voxels).toBe(64);
    expect(solid.stats.interior).toBe(8);
  });

  it("keeps a complete ordinary voxel body and atomically replaces only owned surface groups", () => {
    const plan = planModel(request(box([0, 0, 0], [1, 1, 1]), {
      height: 4,
      resolution: 4,
      solid: true,
      merge: true,
      generationMode: "adaptive",
      plateCandidate: WHITE_PLATE,
    }));

    expect(plan.generationMode).toBe("adaptive");
    expect(plan.stats).toMatchObject({ voxels: 64, surface: 56, interior: 8, scaled: 6 });
    const plateCount = [...plan.itemIds].filter((itemId) => itemId === PLATE_ITEM_ID).length;
    const ordinaryCount = plan.blocks - plateCount;
    expect(plateCount).toBe(6);
    // Shared edge/corner voxels remain ordinary; the old surface-first path
    // incorrectly discarded all of them and left only eight interior cubes.
    expect(ordinaryCount).toBeGreaterThan(plan.stats.interior);
    expect(plan.blocks).toBeLessThan(plan.stats.voxels);
    expect(plan.stats.compact).toBe(ordinaryCount);
    expect([...plan.itemIds.slice(0, plateCount)]).toEqual(Array(plateCount).fill(PLATE_ITEM_ID));
    expect([...plan.itemIds.slice(plateCount)]).toEqual(Array(ordinaryCount).fill(WHITE_BLOCK.itemId));
    expect([...plan.mins.slice(plateCount * 3)].some((value) => value === 0 || value === 3)).toBe(true);
    const batches = planBatches(plan);
    expect(batches.map((batch) => batch.kind)).toEqual(["blocks", "oriented-boxes"]);
    const compactBatch = batches[0];
    const orientedBatch = batches[1];
    if (compactBatch.kind !== "blocks" || orientedBatch.kind !== "oriented-boxes") throw new Error("unreachable");
    expect([...compactBatch.itemIds]).toEqual([...plan.itemIds.slice(plateCount)]);
    expect([...orientedBatch.itemIds]).toEqual([...plan.itemIds.slice(0, plateCount)]);
    expect([...orientedBatch.scales]).toEqual([...plan.scales.slice(0, plateCount * 3)]);
    expect([...orientedBatch.rotations]).toEqual([...plan.rotations.slice(0, plateCount * 3)]);
    expect(plan.stats.mix.reduce((count, entry) => count + entry.count, 0)).toBe(plan.blocks);
  });

  it("uses Item 7 for both the adaptive baseline and rotated surface replacements", () => {
    const source = box([0, 0, 0], [2, 1, 1]);
    const angle = Math.PI / 4;
    for (let at = 0; at < source.geometry.positions.length; at += 3) {
      const x = source.geometry.positions[at];
      const y = source.geometry.positions[at + 1];
      source.geometry.positions[at] = x * Math.cos(angle) - y * Math.sin(angle);
      source.geometry.positions[at + 1] = x * Math.sin(angle) + y * Math.cos(angle);
    }
    const adaptive = planModel(request(source, {
      height: 4,
      resolution: 4,
      generationMode: "adaptive",
      palette: [WHITE_PLATE],
      plateCandidate: WHITE_PLATE,
      merge: false,
    }));

    expect(adaptive.generationMode).toBe("adaptive");
    expect(adaptive.blocks).toBeLessThanOrEqual(MAX_ACTORS);
    expect([...adaptive.itemIds].every((itemId) => itemId === PLATE_ITEM_ID)).toBe(true);
    expect([...adaptive.transformModes].every((mode) => mode === 2)).toBe(true);
    expect([...adaptive.oriented]).toContain(1);
    expect([...adaptive.oriented]).toContain(0);
    expect(planBatches(adaptive).map((batch) => batch.kind)).toEqual(["boxes", "oriented-boxes"]);
  });

  it("remerges the textured Item 7 fallback after rotated surfaces claim part of the voxel body", () => {
    const plain = box([0, 0, 0], [2, 1, 1]);
    const source: Extract<PlanSource, { kind: "mesh" }> = {
      ...plain,
      geometry: {
        ...plain.geometry,
        uvs: Float32Array.from(
          Array.from({ length: plain.geometry.triangleCount }, () => [0, 0, 1, 0, 1, 1]).flat(),
        ),
      },
      materials: [{
        ...plain.materials[0],
        texture: {
          pixels: Uint8ClampedArray.from([255, 255, 255, 255]),
          width: 1,
          height: 1,
          repeat: false,
        },
        textureAlpha: false,
      }],
    };
    const angle = Math.PI / 4;
    for (let at = 0; at < source.geometry.positions.length; at += 3) {
      const x = source.geometry.positions[at];
      const y = source.geometry.positions[at + 1];
      source.geometry.positions[at] = x * Math.cos(angle) - y * Math.sin(angle);
      source.geometry.positions[at + 1] = x * Math.sin(angle) + y * Math.cos(angle);
    }

    const plan = planModel(request(source, {
      height: 6,
      resolution: 6,
      generationMode: "adaptive",
      palette: [WHITE_PLATE],
      plateCandidate: WHITE_PLATE,
      merge: false,
      alphaThreshold: 25,
    }));

    expect(plan.generationMode).toBe("adaptive");
    expect([...plan.itemIds].every((itemId) => itemId === PLATE_ITEM_ID)).toBe(true);
    expect([...plan.transformModes].every((mode) => mode === 2)).toBe(true);
    expect([...plan.oriented]).toContain(0);
    expect([...plan.oriented]).toContain(1);

    const batches = planBatches(plan);
    expect(batches.map((batch) => batch.kind)).toEqual(["boxes", "oriented-boxes"]);
    const orientedBatch = batches[1];
    if (orientedBatch.kind !== "oriented-boxes") throw new Error("unreachable");
    expect([...orientedBatch.rotations].some((rotation) => Math.abs(rotation) > 1)).toBe(true);

    const cellSize = plan.cellSize;
    if (!cellSize) throw new Error("planned model is missing its voxel cell size");
    const hasRemergedFallback = [...plan.oriented].some((oriented, index) => {
      if (oriented !== 0) return false;
      const at = index * 3;
      return plan.sizes[at] > cellSize.x
        || plan.sizes[at + 1] > cellSize.y
        || plan.sizes[at + 2] > cellSize.z;
    });
    // merge=false rules out the ordinary merge option: this larger fallback is
    // the residual voxel body being forcibly re-covered by stretchable Item 7.
    expect(hasRemergedFallback).toBe(true);
    expect(batches.reduce((count, batch) => count + batch.itemIds.length, 0)).toBe(plan.blocks);
  });

  it("builds an arbitrary-size mesh entirely from Item 7 in full-size mode", () => {
    const plan = planModel(request(box([0, 0, 0], [2, 1, 3]), {
      height: 2.5,
      resolution: 5,
      generationMode: "full-size",
      plateCandidate: WHITE_PLATE,
      merge: true,
    }));

    expect(plan.generationMode).toBe("full-size");
    expect(plan.span).toEqual({ x: 2, y: 1, z: 2.5 });
    expect(plan.blocks).toBeGreaterThan(0);
    expect([...plan.itemIds].every((itemId) => itemId === PLATE_ITEM_ID)).toBe(true);
    expect([...plan.transformModes].every((mode) => mode === 2)).toBe(true);
    expect(plan.stats).toMatchObject({ compact: 0, axisAligned: 0, scaled: plan.blocks });
  });

  it("uses rotated Item 7 features and stretched Item 7 fallback together in full-size mode", () => {
    const source = box([0, 0, 0], [2, 1, 1]);
    const angle = Math.PI / 4;
    for (let at = 0; at < source.geometry.positions.length; at += 3) {
      const x = source.geometry.positions[at];
      const y = source.geometry.positions[at + 1];
      source.geometry.positions[at] = x * Math.cos(angle) - y * Math.sin(angle);
      source.geometry.positions[at + 1] = x * Math.sin(angle) + y * Math.cos(angle);
    }
    const plan = planModel(request(source, {
      height: 6,
      resolution: 6,
      generationMode: "full-size",
      plateCandidate: WHITE_PLATE,
      merge: false,
    }));

    expect(plan.generationMode).toBe("full-size");
    expect([...plan.itemIds].every((itemId) => itemId === PLATE_ITEM_ID)).toBe(true);
    expect([...plan.oriented]).toContain(1);
    expect([...plan.oriented]).toContain(0);
    expect(planBatches(plan).map((batch) => batch.kind)).toEqual(["boxes", "oriented-boxes"]);
  });

  it("does not approximate anisotropic shear as a rotated Item 7 plate", () => {
    const geometry = {
      positions: Float32Array.from([
        1, 1, 1, 3, 1, 3, 1, 3, 5,
        1, 1, 1, 1, 3, 5, -1, 3, 3,
      ]),
      uvs: null,
      vertexColors: null,
      materials: null,
      triangleCount: 2,
    };
    const plan = planModel(request({ kind: "mesh", geometry, materials: [] }, {
      targetSize: { x: 8, y: 2, z: 4 },
      resolution: 4,
      generationMode: "full-size",
      plateCandidate: WHITE_PLATE,
      enhanceAdaptiveSurfaces: true,
      merge: true,
    }));

    expect(plan.generationMode).toBe("full-size");
    expect(plan.cellSize).toEqual({ x: 2, y: 1, z: 1 });
    expect([...plan.itemIds].every((itemId) => itemId === PLATE_ITEM_ID)).toBe(true);
    expect([...plan.oriented]).not.toContain(1);
    expect(planBatches(plan).map((batch) => batch.kind)).toEqual(["boxes"]);
  });

  it("gives the merged form the same voxels as the unmerged one", () => {
    const loose = planModel(request(box([0, 0, 0], [1, 1, 1]), {
      height: 8, resolution: 8, solid: true, palette: [WHITE_AXIS_ALIGNED],
    }));
    const tight = planModel(request(box([0, 0, 0], [1, 1, 1]), {
      height: 8, resolution: 8, solid: true, merge: true, palette: [WHITE_AXIS_ALIGNED],
    }));
    expect(tight.stats.voxels).toBe(loose.stats.voxels);
    expect(tight.blocks).toBeLessThan(loose.blocks);
    // The cover is a partition, so the merged boxes still fill the same volume.
    const volume = (plan: typeof tight) => {
      let sum = 0;
      for (let box_ = 0; box_ < plan.blocks; box_ += 1) {
        sum += plan.sizes[box_ * 3] * plan.sizes[box_ * 3 + 1] * plan.sizes[box_ * 3 + 2];
      }
      return sum;
    };
    expect(volume(tight)).toBeCloseTo(volume(loose), 6);
  });

  it("fits a rotated rectangular mesh with transformed Item 7 plates", () => {
    const source = box([0, 0, 0], [2, 1, 1]);
    const angle = Math.PI / 4;
    for (let at = 0; at < source.geometry.positions.length; at += 3) {
      const x = source.geometry.positions[at];
      const y = source.geometry.positions[at + 1];
      source.geometry.positions[at] = x * Math.cos(angle) - y * Math.sin(angle);
      source.geometry.positions[at + 1] = x * Math.sin(angle) + y * Math.cos(angle);
    }
    const classic = planModel(request(source, {
      height: 4,
      resolution: 4,
      merge: true,
      generationMode: "voxel",
    }));
    const plan = planModel(request(source, {
      height: 4,
      resolution: 4,
      merge: true,
      generationMode: "adaptive",
      plateCandidate: WHITE_PLATE,
    }));
    expect(plan.generationMode).toBe("adaptive");
    expect(plan.blocks).toBeLessThan(classic.blocks);
    expect([...plan.itemIds]).toContain(PLATE_ITEM_ID);
    expect([...plan.itemIds]).toContain(WHITE_BLOCK.itemId);
    expect([...plan.rotations].some((rotation) => Math.abs(rotation) > 1)).toBe(true);
    expect(plan.positions[0]).toBeGreaterThanOrEqual(0);
    expect(plan.positions[0]).toBeLessThanOrEqual(plan.span.x);
    const batches = planBatches(plan);
    expect(batches.map((batch) => batch.kind)).toEqual(["blocks", "oriented-boxes"]);
  });

  it("lets shaping reduce an over-budget ordinary baseline before actor materialization", () => {
    const largeFace = [
      1, 1, 1, 514, 1, 2, 514, 513, 2,
      1, 1, 1, 514, 513, 2, 1, 513, 1,
    ];
    const extentMarkers = [
      0, 0, 0, 0.25, 0, 0, 0, 0.25, 0,
      515, 514, 3, 514.75, 514, 3, 515, 513.75, 3,
    ];
    const geometry = {
      positions: Float32Array.from([...largeFace, ...extentMarkers]),
      uvs: null,
      vertexColors: null,
      materials: null,
      triangleCount: 4,
    };
    const plan = planModel(request({
      kind: "mesh",
      geometry,
      materials: [{ color: [255, 255, 255], opacity: 1, texture: null }],
    }, {
      height: 3,
      resolution: 3,
      generationMode: "adaptive",
      plateCandidate: WHITE_PLATE,
      grid: { x: 600, y: 600, z: 16 },
    }));

    expect(plan.stats.voxels).toBeGreaterThan(MAX_ACTORS);
    expect(plan.generationMode).toBe("adaptive");
    expect(plan.blocks).toBeLessThan(MAX_ACTORS);
    expect([...plan.itemIds]).toContain(PLATE_ITEM_ID);
    expect([...plan.itemIds]).toContain(WHITE_BLOCK.itemId);
  });

  it("falls back when coplanar triangles do not make a complete rectangle", () => {
    const geometry = {
      positions: Float32Array.from([
        0, 0, 0, 2, 0, 0, 2, 0, 1,
        0, 0, 0, 2, 0, 1, 1, 0, 1,
        0, 0, 0, 1, 0, 1, 1, 0, 2,
        0, 0, 0, 1, 0, 2, 0, 0, 2,
      ]),
      uvs: null,
      vertexColors: null,
      materials: null,
      triangleCount: 4,
    };
    const plan = planModel(request({ kind: "mesh", geometry, materials: [{ color: [255, 255, 255], opacity: 1, texture: null }] }, {
      generationMode: "adaptive",
      plateCandidate: WHITE_PLATE,
    }));
    expect(plan.generationMode).toBe("voxel");
    expect([...plan.itemIds].every((itemId) => itemId === WHITE_BLOCK.itemId)).toBe(true);
  });

  it("mixes fitted plates with voxel fallback for rejected components", () => {
    const source = box([0, 0, 0], [2, 2, 2]);
    const lShape = [
      1, 0, 0, 1, 2, 0, 1, 2, 1,
      1, 0, 0, 1, 2, 1, 1, 1, 1,
      1, 0, 0, 1, 1, 1, 1, 1, 2,
      1, 0, 0, 1, 1, 2, 1, 0, 2,
    ];
    source.geometry.positions = Float32Array.from([...source.geometry.positions, ...lShape]);
    source.geometry.triangleCount += 4;
    const plan = planModel(request(source, {
      generationMode: "adaptive",
      plateCandidate: WHITE_PLATE,
    }));
    expect(plan.generationMode).toBe("adaptive");
    expect([...plan.itemIds]).toContain(PLATE_ITEM_ID);
    expect([...plan.itemIds]).toContain(WHITE_BLOCK.itemId);
    expect([...plan.oriented]).toContain(1);
    expect([...plan.oriented]).toContain(0);
    const batches = planBatches(plan);
    expect(batches.map((batch) => batch.kind)).toContain("oriented-boxes");
    expect(batches.some((batch) => batch.kind === "blocks" || batch.kind === "boxes")).toBe(true);
    expect(batches.reduce((count, batch) => count + batch.itemIds.length, 0)).toBe(plan.blocks);
    expect(plan.stats.blocks).toBe(plan.blocks);
    expect(plan.stats.compact + plan.stats.axisAligned + plan.stats.scaled).toBe(plan.blocks);
    expect(plan.stats.mix.reduce((count, entry) => count + entry.count, 0)).toBe(plan.blocks);
  });
});

describe("splitting a plan into batches", () => {
  it("emits only the compact batch when every block is a grid cube", () => {
    const plan = planModel(request({ kind: "voxels", voxels: voxelBlock([2, 2, 2]) }, { height: 2, resolution: 2 }));
    const batches = planBatches(plan);
    expect(batches).toHaveLength(1);
    expect(batches[0].kind).toBe("blocks");
    expect(batches[0].itemIds).toHaveLength(8);
  });

  it("emits only the full-transform batch for full-size Item 7 voxels", () => {
    const plan = planModel(request(
      { kind: "voxels", voxels: voxelBlock([2, 2, 2]) },
      {
        height: 1,
        resolution: 2,
        generationMode: "full-size",
        plateCandidate: WHITE_PLATE,
      },
    ));
    const batches = planBatches(plan);
    expect(batches).toHaveLength(1);
    expect(batches[0].kind).toBe("boxes");
    if (batches[0].kind !== "boxes") throw new Error("unreachable");
    // The eight half-metre voxels are one same-colour region. Item 7 covers the
    // whole one-metre box with its measured face pivot and quarter-metre X.
    expect([...batches[0].scales]).toEqual([4, 1, 1]);
    expect([...batches[0].positions]).toEqual([100, 50, 50]);
  });

  it("lets ordinary cubes and Item 7 compete in one colour palette", () => {
    const voxels: SparseVoxels = {
      size: { x: 3, y: 1, z: 1 },
      cells: Uint16Array.from([0, 0, 0, 1, 0, 0, 2, 0, 0]),
      colors: Uint8Array.from([255, 255, 255, 255, 255, 255, 0, 0, 0]),
      count: 3,
    };
    const whiteMode1: ModelPaintCandidate = {
      ...WHITE_BLOCK,
      surface: { base: [255, 255, 255], mask: 0 },
    };
    const blackMode2: ModelPaintCandidate = {
      itemId: PLATE_ITEM_ID,
      primitiveKind: "plate",
      transformMode: 2,
      surface: { base: [0, 0, 0], mask: 0 },
    };
    const plan = planModel(request(
      { kind: "voxels", voxels },
      { height: 1, resolution: 1, merge: true, palette: [whiteMode1, blackMode2] },
    ));
    expect(plan.stats.compact).toBe(2);
    expect(plan.stats.scaled).toBe(1);
    expect([...plan.itemIds].filter((itemId) => itemId === WHITE_BLOCK.itemId)).toHaveLength(2);
    expect([...plan.itemIds].filter((itemId) => itemId === PLATE_ITEM_ID)).toHaveLength(1);
    const batches = planBatches(plan);
    expect(batches.map((batch) => batch.kind)).toEqual(["blocks", "boxes"]);
  });
});

describe("bounds", () => {
  it("shrinks a long model's initial height to fit the horizontal grid", () => {
    expect(fittedModelHeight([100, 10, 20], "y", 48, 48, { x: 0, y: 0, z: 0 }, GRID)).toBe(12);
    expect(fittedModelHeight([10, 20, 100], "z", 48, 48, { x: 64, y: 0, z: 0 }, GRID)).toBe(48);
    expect(fittedModelHeight([10, 10, 10], "y", 48, 48, { x: 0, y: 0, z: 120 }, GRID)).toBe(8);
  });

  it("measures in metres, not whole cells", () => {
    // A quarter-metre grid 96 voxels tall is 24 cells and change; refusing it
    // for not being a whole number of cells would be refusing the feature.
    expect(checkModelBounds({ x: 3.5, y: 3.5, z: 24.25 }, { x: 0, y: 0, z: 0 }, GRID).ok).toBe(true);
    expect(checkModelBounds({ x: 3.5, y: 3.5, z: 24.25 }, { x: 0, y: 0, z: 120 }, GRID).ok).toBe(false);
  });

  it("names the axis that does not fit", () => {
    expect(checkModelBounds({ x: 200, y: 1, z: 1 }, { x: 0, y: 0, z: 0 }, GRID).message).toContain("X");
  });

  it("checks exact three-axis target sizes rather than a height-derived span", () => {
    const source = { kind: "voxels" as const, voxels: voxelBlock([2, 1, 2]) };
    expect(() => planModel(request(source, {
      targetSize: { x: 1.25, y: 0.5, z: 1 },
      resolution: 2,
      origin: { x: 127, y: 0, z: 0 },
      generationMode: "full-size",
      plateCandidate: WHITE_PLATE,
    }))).toThrow(/X/);
  });

  it("rejects invalid target-size components", () => {
    const source = { kind: "voxels" as const, voxels: voxelBlock([1, 1, 1]) };
    expect(() => planModel(request(source, {
      targetSize: { x: 0, y: 1, z: 1 },
      generationMode: "full-size",
      plateCandidate: WHITE_PLATE,
    }))).toThrow(/X 尺寸必须/);
    expect(() => planModel(request(source, {
      targetSize: { x: 1, y: Number.NaN, z: 1 },
      generationMode: "full-size",
      plateCandidate: WHITE_PLATE,
    }))).toThrow(/Y 尺寸必须/);
  });
});
