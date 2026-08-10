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
import type { PaintCandidate } from "../tools/imageMap/paintFormula";
import { boxLocation, boxScale, gridCellFor } from "../tools/modelVoxel/cube";
import {
  checkModelBounds,
  MAX_RESOLUTION,
  orientationPermutation,
  planBatches,
  planModel,
  type ModelPlanRequest,
  type PlanSource,
} from "../tools/modelVoxel/planModel";
import type { SparseVoxels } from "../tools/modelVoxel/voxelize";

type Vec3 = [number, number, number];

const GRID: MapGrid = { x: 128, y: 128, z: 128 };
const WHITE_BLOCK: PaintCandidate = { itemId: 1, surface: { base: [255, 255, 255], mask: 1 } };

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
      for (let yawTurns = 0; yawTurns < 4; yawTurns += 1) {
        const { axis, sign } = orientationPermutation({ upAxis, yawTurns, mirror: false });
        // A signed permutation's determinant is the sign product times the
        // permutation's own parity; Three.js is right-handed and Unreal is not,
        // so the whole thing has to come out at -1 or the model is mirrored.
        const parity = axis[0] === 0 ? (axis[1] === 1 ? 1 : -1) : axis[0] === 1 ? (axis[1] === 2 ? 1 : -1) : (axis[1] === 0 ? 1 : -1);
        expect(sign[0] * sign[1] * sign[2] * parity).toBe(-1);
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
});

describe("planning a voxel model", () => {
  it("writes one-metre voxels as compact grid records", () => {
    const plan = planModel(request({ kind: "voxels", voxels: voxelBlock([2, 2, 2]) }, { height: 2, resolution: 2 }));
    expect(plan.voxelSize).toBe(1);
    expect(plan.blocks).toBe(8);
    expect(plan.stats.compact).toBe(8);
    expect(plan.stats.scaled).toBe(0);
    expect(plan.stats.bytes).toBe(8 * 38);
  });

  it("writes sub-metre voxels as scaled records", () => {
    const plan = planModel(request({ kind: "voxels", voxels: voxelBlock([2, 2, 2]) }, { height: 1, resolution: 2 }));
    expect(plan.voxelSize).toBe(0.5);
    expect(plan.stats.compact).toBe(0);
    expect(plan.stats.scaled).toBe(8);
    expect(plan.span).toEqual({ x: 1, y: 1, z: 1 });
  });

  it("collapses one colour into a single stretched block", () => {
    const plan = planModel(request({ kind: "voxels", voxels: voxelBlock([4, 4, 4]) }, { height: 4, resolution: 4, merge: true }));
    expect(plan.blocks).toBe(1);
    // A 4x4x4 block is not a unit cube, so it cannot be a compact record.
    expect(plan.stats.scaled).toBe(1);
    expect([...plan.sizes]).toEqual([4, 4, 4]);
    expect([...plan.mins]).toEqual([0, 0, 0]);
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
    const exact = planModel(request({ kind: "voxels", voxels }, { height: 1, resolution: 1, merge: true }));
    const coarse = planModel(request({ kind: "voxels", voxels }, { height: 1, resolution: 1, merge: true, levels: 4 }));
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

  it("gives the merged form the same voxels as the unmerged one", () => {
    const loose = planModel(request(box([0, 0, 0], [1, 1, 1]), { height: 8, resolution: 8, solid: true }));
    const tight = planModel(request(box([0, 0, 0], [1, 1, 1]), { height: 8, resolution: 8, solid: true, merge: true }));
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
});

describe("splitting a plan into batches", () => {
  it("emits only the compact batch when every block is a grid cube", () => {
    const plan = planModel(request({ kind: "voxels", voxels: voxelBlock([2, 2, 2]) }, { height: 2, resolution: 2 }));
    const batches = planBatches(plan);
    expect(batches).toHaveLength(1);
    expect(batches[0].kind).toBe("blocks");
    expect(batches[0].itemIds).toHaveLength(8);
  });

  it("emits only the scaled batch when nothing is", () => {
    const plan = planModel(request({ kind: "voxels", voxels: voxelBlock([2, 2, 2]) }, { height: 1, resolution: 2 }));
    const batches = planBatches(plan);
    expect(batches).toHaveLength(1);
    expect(batches[0].kind).toBe("boxes");
    if (batches[0].kind !== "boxes") throw new Error("unreachable");
    // Half-metre voxels: every scale is 0.5, and the first centre is a quarter
    // of a metre in on the two axes that measure from the middle.
    expect([...batches[0].scales.slice(0, 3)]).toEqual([0.5, 0.5, 0.5]);
    expect([...batches[0].positions.slice(0, 3)]).toEqual([25, 25, 0]);
  });

  it("emits both when the model mixes them", () => {
    // A 2x2x2 model at one metre a voxel, merged: the solid interior collapses
    // into one stretched box, so nothing is left that is a plain unit cube.
    // Splitting the colours puts one lone voxel back on the lattice.
    const voxels: SparseVoxels = {
      size: { x: 3, y: 1, z: 1 },
      cells: Uint16Array.from([0, 0, 0, 1, 0, 0, 2, 0, 0]),
      colors: Uint8Array.from([255, 255, 255, 255, 255, 255, 10, 10, 10]),
      count: 3,
    };
    const plan = planModel(request({ kind: "voxels", voxels }, { height: 1, resolution: 1, merge: true }));
    expect(plan.stats.compact).toBe(1);
    expect(plan.stats.scaled).toBe(1);
    const batches = planBatches(plan);
    expect(batches.map((batch) => batch.kind)).toEqual(["blocks", "boxes"]);
  });
});

describe("bounds", () => {
  it("measures in metres, not whole cells", () => {
    // A quarter-metre grid 96 voxels tall is 24 cells and change; refusing it
    // for not being a whole number of cells would be refusing the feature.
    expect(checkModelBounds({ x: 3.5, y: 3.5, z: 24.25 }, { x: 0, y: 0, z: 0 }, GRID).ok).toBe(true);
    expect(checkModelBounds({ x: 3.5, y: 3.5, z: 24.25 }, { x: 0, y: 0, z: 120 }, GRID).ok).toBe(false);
  });

  it("names the axis that does not fit", () => {
    expect(checkModelBounds({ x: 200, y: 1, z: 1 }, { x: 0, y: 0, z: 0 }, GRID).message).toContain("X");
  });
});
