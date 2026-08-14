/**
 * The voxelizer, the merger, and the planner that puts them together.
 *
 * The awkward cases here are all the same case: a surface lying exactly on a
 * voxel boundary. Every axis-aligned model has six of them per box and a naive
 * overlap test doubles the thickness of all of them, so most of what follows is
 * spent proving that a flat wall is one voxel thick and that the voxel next to
 * it kept its own colour.
 */
import { describe, expect, it } from "vitest";
import {
  averageSurfaceColor,
  fillInterior,
  resampleVoxels,
  voxelizeMesh,
  VOXEL_EMPTY,
  VOXEL_INTERIOR,
  VOXEL_SURFACE,
  type ModelGeometry,
  type SparseVoxels,
  type SurfaceMaterial,
  type VoxelField,
} from "../tools/modelVoxel/voxelize";
import { mergeVoxelBoxes } from "../tools/modelVoxel/mergeBoxes";

type Vec3 = [number, number, number];

/** A closed axis-aligned box, wound so every face's normal points outwards. */
function boxMesh(low: Vec3, high: Vec3, material = 0): { positions: number[]; materials: number[] } {
  const [x0, y0, z0] = low;
  const [x1, y1, z1] = high;
  const p = {
    a: [x0, y0, z0], b: [x1, y0, z0], c: [x1, y1, z0], d: [x0, y1, z0],
    e: [x0, y0, z1], f: [x1, y0, z1], g: [x1, y1, z1], h: [x0, y1, z1],
  };
  const faces: number[][][] = [
    [p.a, p.d, p.c], [p.a, p.c, p.b], // -Z
    [p.e, p.f, p.g], [p.e, p.g, p.h], // +Z
    [p.a, p.b, p.f], [p.a, p.f, p.e], // -Y
    [p.d, p.h, p.g], [p.d, p.g, p.c], // +Y
    [p.a, p.e, p.h], [p.a, p.h, p.d], // -X
    [p.b, p.c, p.g], [p.b, p.g, p.f], // +X
  ];
  return {
    positions: faces.flat(2),
    materials: faces.map(() => material),
  };
}

function geometryOf(parts: { positions: number[]; materials: number[] }[]): ModelGeometry {
  const positions = parts.flatMap((part) => part.positions);
  const materials = parts.flatMap((part) => part.materials);
  return {
    positions: Float32Array.from(positions),
    uvs: null,
    vertexColors: null,
    materials: Uint16Array.from(materials),
    triangleCount: materials.length,
  };
}

function flat(color: Vec3): SurfaceMaterial {
  return { color, opacity: 1, texture: null };
}

function at(field: VoxelField, x: number, y: number, z: number): number {
  return field.kind[x + y * field.size.x + z * field.size.x * field.size.y];
}

function colorAt(field: VoxelField, x: number, y: number, z: number): Vec3 {
  const index = (x + y * field.size.x + z * field.size.x * field.size.y) * 3;
  return [field.colors[index], field.colors[index + 1], field.colors[index + 2]];
}

const OPAQUE = { alphaThreshold: -1 };

describe("voxelizing a mesh", () => {
  it("fills exactly the one voxel a unit cube occupies", () => {
    const field = voxelizeMesh(geometryOf([boxMesh([0, 0, 0], [1, 1, 1])]), [flat([255, 255, 255])], { x: 1, y: 1, z: 1 }, OPAQUE);
    expect(field.surface).toBe(1);
    expect(at(field, 0, 0, 0)).toBe(VOXEL_SURFACE);
  });

  it("does not spill into the voxel on the far side of a flat face", () => {
    // The whole point of the strict test plus the inward nudge: the box ends at
    // x = 1, and voxel 1 is a different voxel. A non-strict overlap test marks
    // it too and every wall in every model comes out two blocks thick.
    const field = voxelizeMesh(geometryOf([boxMesh([0, 0, 0], [1, 1, 1])]), [flat([255, 255, 255])], { x: 3, y: 3, z: 3 }, OPAQUE);
    expect(field.surface).toBe(1);
    expect(at(field, 1, 0, 0)).toBe(VOXEL_EMPTY);
    expect(at(field, 0, 1, 0)).toBe(VOXEL_EMPTY);
    expect(at(field, 0, 0, 1)).toBe(VOXEL_EMPTY);
  });

  it("leaves a closed box hollow: the surface is a shell, not a solid", () => {
    const field = voxelizeMesh(geometryOf([boxMesh([0, 0, 0], [4, 4, 4])]), [flat([255, 255, 255])], { x: 4, y: 4, z: 4 }, OPAQUE);
    // 4^3 voxels, of which the 2^3 in the middle touch no face.
    expect(field.surface).toBe(64 - 8);
    expect(at(field, 1, 1, 1)).toBe(VOXEL_EMPTY);
    expect(at(field, 0, 1, 1)).toBe(VOXEL_SURFACE);
  });

  it("keeps each side of a shared wall on its own colour", () => {
    const field = voxelizeMesh(
      geometryOf([boxMesh([0, 0, 0], [1, 1, 1], 0), boxMesh([1, 0, 0], [2, 1, 1], 1)]),
      [flat([255, 0, 0]), flat([0, 0, 255])],
      { x: 2, y: 1, z: 1 },
      OPAQUE,
    );
    expect(colorAt(field, 0, 0, 0)).toEqual([255, 0, 0]);
    expect(colorAt(field, 1, 0, 0)).toEqual([0, 0, 255]);
  });

  it("averages the samples that land in one voxel", () => {
    // Two boxes inside a single voxel: the result is their mean in linear light,
    // which for black and white is the mid grey of the transfer curve, not 128.
    const field = voxelizeMesh(
      geometryOf([boxMesh([0, 0, 0], [0.5, 1, 1], 0), boxMesh([0.5, 0, 0], [1, 1, 1], 1)]),
      [flat([0, 0, 0]), flat([255, 255, 255])],
      { x: 1, y: 1, z: 1 },
      OPAQUE,
    );
    const [red] = colorAt(field, 0, 0, 0);
    expect(red).toBeGreaterThan(150);
    expect(red).toBeLessThan(210);
  });

  it("drops triangles with no area rather than guessing their normal", () => {
    const field = voxelizeMesh(
      { positions: Float32Array.from([0, 0, 0, 1, 1, 1, 2, 2, 2]), uvs: null, vertexColors: null, materials: null, triangleCount: 1 },
      [flat([255, 255, 255])],
      { x: 2, y: 2, z: 2 },
      OPAQUE,
    );
    expect(field.degenerate).toBe(1);
    expect(field.surface).toBe(0);
  });

  it("reads a texture through the interpolated UVs", () => {
    // Two texels side by side; the quad's UVs put the left half on the first.
    const pixels = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255]);
    const material: SurfaceMaterial = { color: [255, 255, 255], opacity: 1, texture: { pixels, width: 2, height: 1, repeat: false } };
    const geometry: ModelGeometry = {
      positions: Float32Array.from([
        0, 0, 0, 2, 0, 0, 2, 0, 1,
        0, 0, 0, 2, 0, 1, 0, 0, 1,
      ]),
      uvs: Float32Array.from([0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1]),
      vertexColors: null,
      materials: null,
      triangleCount: 2,
    };
    const field = voxelizeMesh(geometry, [material], { x: 2, y: 1, z: 1 }, OPAQUE);
    // Relative rather than absolute: a voxel centre outside the triangle it
    // overlaps samples the nearest point on it, which for the quad's diagonal
    // is a little way along the texture, so each side carries a few per cent of
    // the other's texel. What has to hold is which one dominates.
    const [leftRed, , leftBlue] = colorAt(field, 0, 0, 0);
    const [rightRed, , rightBlue] = colorAt(field, 1, 0, 0);
    expect(leftRed).toBeGreaterThan(200);
    expect(leftRed).toBeGreaterThan(leftBlue * 3);
    expect(rightBlue).toBeGreaterThan(200);
    expect(rightBlue).toBeGreaterThan(rightRed * 3);
  });

  it("skips samples the alpha threshold cuts out", () => {
    const pixels = new Uint8ClampedArray([255, 255, 255, 0]);
    const material: SurfaceMaterial = { color: [255, 255, 255], opacity: 1, texture: { pixels, width: 1, height: 1, repeat: false } };
    const geometry = geometryOf([boxMesh([0, 0, 0], [1, 1, 1])]);
    const cutout = voxelizeMesh({ ...geometry, uvs: new Float32Array(geometry.triangleCount * 6) }, [material], { x: 1, y: 1, z: 1 }, { alphaThreshold: 128 });
    expect(cutout.surface).toBe(0);
    const kept = voxelizeMesh({ ...geometry, uvs: new Float32Array(geometry.triangleCount * 6) }, [material], { x: 1, y: 1, z: 1 }, OPAQUE);
    expect(kept.surface).toBe(1);
  });

  it("keeps packed alpha on a material declared opaque", () => {
    const pixels = new Uint8ClampedArray([255, 255, 255, 0]);
    const material: SurfaceMaterial = {
      color: [255, 255, 255], opacity: 1, textureAlpha: false,
      texture: { pixels, width: 1, height: 1, repeat: false },
    };
    const geometry = geometryOf([boxMesh([0, 0, 0], [1, 1, 1])]);
    const field = voxelizeMesh(
      { ...geometry, uvs: new Float32Array(geometry.triangleCount * 6) },
      [material],
      { x: 1, y: 1, z: 1 },
      { alphaThreshold: 128 },
    );
    expect(field.surface).toBe(1);
  });
});

describe("filling what the surface encloses", () => {
  it("fills the hollow of a closed box and nothing outside it", () => {
    const shell = voxelizeMesh(geometryOf([boxMesh([0, 0, 0], [4, 4, 4])]), [flat([200, 100, 50])], { x: 4, y: 4, z: 4 }, OPAQUE);
    const solid = fillInterior(shell, [1, 2, 3]);
    expect(solid.interior).toBe(8);
    expect(at(solid, 1, 1, 1)).toBe(VOXEL_INTERIOR);
    expect(colorAt(solid, 1, 1, 1)).toEqual([1, 2, 3]);
    expect(solid.surface + solid.interior).toBe(64);
  });

  it("leaves an open mesh hollow instead of flooding it", () => {
    // One face of a box, alone in a larger grid: the flood reaches everywhere,
    // so nothing is enclosed and nothing is filled.
    const wall: ModelGeometry = {
      positions: Float32Array.from([0, 0, 0, 4, 0, 0, 4, 4, 0, 0, 0, 0, 4, 4, 0, 0, 4, 0]),
      uvs: null,
      vertexColors: null,
      materials: null,
      triangleCount: 2,
    };
    const field = fillInterior(voxelizeMesh(wall, [flat([255, 255, 255])], { x: 4, y: 4, z: 4 }, OPAQUE), [0, 0, 0]);
    expect(field.interior).toBe(0);
  });

  it("averages the surface for a fill colour", () => {
    const field = voxelizeMesh(geometryOf([boxMesh([0, 0, 0], [2, 2, 2])]), [flat([120, 120, 120])], { x: 2, y: 2, z: 2 }, OPAQUE);
    expect(averageSurfaceColor(field)).toEqual([120, 120, 120]);
  });
});

describe("resampling a voxel model", () => {
  const source: SparseVoxels = {
    size: { x: 2, y: 1, z: 2 },
    cells: Uint16Array.from([0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 1]),
    colors: Uint8Array.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]),
    count: 4,
  };

  it("reproduces the model exactly at its own resolution", () => {
    const field = resampleVoxels(source, { x: 2, y: 1, z: 2 });
    expect(field.surface).toBe(4);
    expect(colorAt(field, 0, 0, 0)).toEqual([255, 0, 0]);
    expect(colorAt(field, 1, 0, 0)).toEqual([0, 255, 0]);
    expect(colorAt(field, 1, 0, 1)).toEqual([255, 255, 255]);
  });

  it("keeps a voxel when the target is finer than the source", () => {
    const field = resampleVoxels(source, { x: 4, y: 2, z: 4 });
    expect(field.surface).toBe(4 * 2 * 4);
    expect(colorAt(field, 0, 0, 0)).toEqual([255, 0, 0]);
    expect(colorAt(field, 3, 1, 0)).toEqual([0, 255, 0]);
  });

  it("keeps a voxel that shares its target with empty ones", () => {
    // Downsampling must not vote a thin feature away: one occupied source voxel
    // in the box is enough. A figure's fingers depend on it.
    const sparse: SparseVoxels = {
      size: { x: 4, y: 4, z: 4 },
      cells: Uint16Array.from([0, 0, 0]),
      colors: Uint8Array.from([10, 20, 30]),
      count: 1,
    };
    const field = resampleVoxels(sparse, { x: 2, y: 2, z: 2 });
    expect(field.surface).toBe(1);
    expect(colorAt(field, 0, 0, 0)).toEqual([10, 20, 30]);
  });
});

describe("merging voxels into boxes", () => {
  const size = { x: 4, y: 4, z: 4 };

  function labelled(fill: (x: number, y: number, z: number) => number): Int32Array {
    const labels = new Int32Array(size.x * size.y * size.z).fill(-1);
    for (let z = 0; z < size.z; z += 1) {
      for (let y = 0; y < size.y; y += 1) {
        for (let x = 0; x < size.x; x += 1) labels[x + y * size.x + z * size.x * size.y] = fill(x, y, z);
      }
    }
    return labels;
  }

  /** Every occupied voxel is covered once, by a box of its own label. */
  function partitions(labels: Int32Array, boxes: ReturnType<typeof mergeVoxelBoxes>): void {
    const seen = new Int32Array(labels.length).fill(-1);
    for (let box = 0; box < boxes.count; box += 1) {
      for (let dz = 0; dz < boxes.sizes[box * 3 + 2]; dz += 1) {
        for (let dy = 0; dy < boxes.sizes[box * 3 + 1]; dy += 1) {
          for (let dx = 0; dx < boxes.sizes[box * 3]; dx += 1) {
            const index = (boxes.mins[box * 3] + dx)
              + (boxes.mins[box * 3 + 1] + dy) * size.x
              + (boxes.mins[box * 3 + 2] + dz) * size.x * size.y;
            expect(seen[index]).toBe(-1);
            expect(labels[index]).toBe(boxes.labels[box]);
            seen[index] = box;
          }
        }
      }
    }
    for (let index = 0; index < labels.length; index += 1) {
      expect(seen[index] >= 0).toBe(labels[index] >= 0);
    }
  }

  it("collapses one solid colour into a single block", () => {
    const labels = labelled(() => 0);
    const boxes = mergeVoxelBoxes(size, labels);
    expect(boxes.count).toBe(1);
    expect([...boxes.sizes]).toEqual([4, 4, 4]);
    partitions(labels, boxes);
  });

  it("runs a column into one block when it cannot spread sideways", () => {
    const labels = labelled((x, y) => (x === 1 && y === 2 ? 0 : -1));
    const boxes = mergeVoxelBoxes(size, labels);
    expect(boxes.count).toBe(1);
    expect([...boxes.sizes]).toEqual([1, 1, 4]);
  });

  it("never merges across a label boundary", () => {
    const labels = labelled((x) => (x < 2 ? 0 : 1));
    const boxes = mergeVoxelBoxes(size, labels);
    expect(boxes.count).toBe(2);
    partitions(labels, boxes);
  });

  it("partitions an awkward shape without overlaps or gaps", () => {
    const labels = labelled((x, y, z) => ((x * 7 + y * 5 + z * 3) % 4 === 0 ? (x + z) % 3 : -1));
    const boxes = mergeVoxelBoxes(size, labels);
    partitions(labels, boxes);
    expect(boxes.count).toBeGreaterThan(0);
  });

  it("honours a span limit", () => {
    const boxes = mergeVoxelBoxes(size, labelled(() => 0), { maxSpan: 2 });
    expect(boxes.count).toBe(8);
    for (let box = 0; box < boxes.count; box += 1) {
      expect(Math.max(boxes.sizes[box * 3], boxes.sizes[box * 3 + 1], boxes.sizes[box * 3 + 2])).toBeLessThanOrEqual(2);
    }
  });

  it("honours independent axis limits for each label", () => {
    const labels = labelled((x) => (x < 2 ? 0 : 1));
    const boxes = mergeVoxelBoxes(size, labels, {
      maxSpansByLabel: Uint16Array.from([
        1, 0, 2, // Label 0: split X and Z, leave Y unrestricted.
        0, 2, 1, // Label 1: leave X unrestricted, split Y and Z.
      ]),
    });

    expect(boxes.count).toBe(12);
    for (let box = 0; box < boxes.count; box += 1) {
      const label = boxes.labels[box];
      const spans = [...boxes.sizes.subarray(box * 3, box * 3 + 3)];
      if (label === 0) {
        expect(spans[0]).toBeLessThanOrEqual(1);
        expect(spans[1]).toBeLessThanOrEqual(4);
        expect(spans[2]).toBeLessThanOrEqual(2);
      } else {
        expect(label).toBe(1);
        expect(spans[0]).toBeLessThanOrEqual(2);
        expect(spans[1]).toBeLessThanOrEqual(2);
        expect(spans[2]).toBeLessThanOrEqual(1);
      }
    }
    partitions(labels, boxes);
  });

  it("combines global and per-label limits using the smaller span", () => {
    const labels = labelled(() => 0);
    const boxes = mergeVoxelBoxes(size, labels, {
      maxSpan: 3,
      maxSpansByLabel: Uint16Array.from([2, 0, 4]),
    });

    expect(boxes.count).toBe(8);
    for (let box = 0; box < boxes.count; box += 1) {
      expect(boxes.sizes[box * 3]).toBeLessThanOrEqual(2);
      expect(boxes.sizes[box * 3 + 1]).toBeLessThanOrEqual(3);
      expect(boxes.sizes[box * 3 + 2]).toBeLessThanOrEqual(3);
    }
    partitions(labels, boxes);
  });

  it("treats zero and missing per-label spans as unrestricted", () => {
    const labels = labelled(() => 0);
    const boxes = mergeVoxelBoxes(size, labels, { maxSpansByLabel: Uint8Array.from([0]) });
    expect(boxes.count).toBe(1);
    expect([...boxes.sizes]).toEqual([4, 4, 4]);
    partitions(labels, boxes);
  });

  it("falls back to one box per voxel when merging is off", () => {
    const labels = labelled(() => 0);
    const boxes = mergeVoxelBoxes(size, labels, { merge: false });
    expect(boxes.count).toBe(64);
    partitions(labels, boxes);
  });

  it("can force selected labels to stretch while ordinary labels stay split", () => {
    const labels = labelled((x) => (x < 2 ? 0 : 1));
    const boxes = mergeVoxelBoxes(size, labels, {
      merge: false,
      forceMergeLabels: Uint8Array.from([0, 1]),
    });
    const first = [...boxes.labels].filter((label) => label === 0);
    const second = [...boxes.labels].filter((label) => label === 1);
    expect(first).toHaveLength(32);
    expect(second).toHaveLength(1);
    partitions(labels, boxes);
  });

  it("stops at the box budget before allocating an unbounded result", () => {
    const labels = labelled((x, y, z) => (x + y + z) % 2);
    for (const merge of [false, true]) {
      expect(() => mergeVoxelBoxes(size, labels, { merge, maxBoxes: 63 }))
        .toThrow(/需要至少 64 个方块，超过上限 63/);
      expect(mergeVoxelBoxes(size, labels, { merge, maxBoxes: 64 }).count).toBe(64);
    }
  });
});
