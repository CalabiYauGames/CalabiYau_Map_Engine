// @vitest-environment node
import { Box3, Ray, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import {
  FreeActorBVH,
  type FreeActorBounds,
  type FreeActorRaycastStats,
} from "../scene/actors/FreeActorBVH";

function box(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): Box3 {
  return new Box3(new Vector3(minX, minY, minZ), new Vector3(maxX, maxY, maxZ));
}

function ray(origin: [number, number, number], direction: [number, number, number]): Ray {
  return new Ray(new Vector3(...origin), new Vector3(...direction));
}

describe("FreeActorBVH", () => {
  it("bulk-builds a balanced tree and returns the nearest stable hit", () => {
    const tree = new FreeActorBVH();
    tree.build([
      { id: 8, bounds: box(5, -1, -1, 6, 1, 1) },
      { id: 3, bounds: box(2, -1, -1, 3, 1, 1) },
      { id: -1, bounds: box(2, -1, -1, 3, 1, 1) },
    ]);

    expect(tree.size).toBe(3);
    expect(tree.height).toBe(2);
    expect(tree.raycastNearest(ray([0, 0, 0], [2, 0, 0]))).toEqual({
      id: -1,
      distance: 2,
      normal: [-1, 0, 0],
    });
    expect(tree.raycastNearest(ray([0, 0, 0], [1, 0, 0]), 1.99)).toBeNull();
    expect(tree.raycastNearest(ray([0, 0, 0], [1, 0, 0]), 2, (id) => id !== -1)?.id).toBe(3);
  });

  it("returns the forward exit face when the ray starts inside", () => {
    const tree = new FreeActorBVH();
    tree.upsert(4, box(-1, -1, -1, 1, 1, 1));
    expect(tree.raycastNearest(ray([0, 0, 0], [0, 4, 0]))).toEqual({
      id: 4,
      distance: 1,
      normal: [0, 1, 0],
    });
  });

  it("handles parallel slabs, boundary hits and invalid rays", () => {
    const tree = new FreeActorBVH();
    tree.upsert(4, box(2, -1, -1, 3, 1, 1));

    expect(tree.raycastNearest(ray([0, -2, 0], [0, 1, 0]))).toBeNull();
    expect(tree.raycastNearest(ray([2.5, -2, 0], [0, 1, 0]))).toEqual({
      id: 4,
      distance: 1,
      normal: [0, -1, 0],
    });
    expect(tree.raycastNearest(ray([2, 0, 0], [-1, 0, 0]))).toEqual({
      id: 4,
      distance: 0,
      normal: [-1, 0, 0],
    });
    expect(tree.raycastNearest(ray([0, 0, 0], [0, 0, 0]))).toBeNull();
  });

  it("incrementally refits, reinserts, removes and reuses actor IDs", () => {
    const tree = new FreeActorBVH({ fatMargin: 0.5 });
    tree.upsert(1, box(5, -1, -1, 6, 1, 1));
    tree.upsert(2, box(10, -1, -1, 11, 1, 1));
    expect(tree.raycastNearest(ray([0, 0, 0], [1, 0, 0]))?.id).toBe(1);

    // This stays in the existing fat leaf; the next move crosses it and reinserts.
    expect(tree.refit(1, box(5.25, -1, -1, 6.25, 1, 1))).toBe(true);
    expect(tree.refit(1, box(20, -1, -1, 21, 1, 1))).toBe(true);
    expect(tree.raycastNearest(ray([0, 0, 0], [1, 0, 0]))?.id).toBe(2);
    expect(tree.remove(2)).toBe(true);
    expect(tree.remove(2)).toBe(false);
    expect(tree.raycastNearest(ray([0, 0, 0], [1, 0, 0]))?.id).toBe(1);

    tree.upsert(-7, box(3, -1, -1, 4, 1, 1));
    expect(tree.raycastNearest(ray([0, 0, 0], [1, 0, 0]))?.id).toBe(-7);
    const recovered = new Box3();
    expect(tree.boundsOf(-7, recovered)).toBe(true);
    expect(recovered).toEqual(box(3, -1, -1, 4, 1, 1));
    expect(tree.refit(99, box(0, 0, 0, 1, 1, 1))).toBe(false);

    tree.clear();
    expect(tree.size).toBe(0);
    expect(tree.raycastNearest(ray([0, 0, 0], [1, 0, 0]))).toBeNull();
  });

  it("keeps a large bulk query logarithmic instead of testing every actor", () => {
    const entries: FreeActorBounds[] = [];
    const width = 32;
    const height = 16;
    const depth = 16;
    for (let z = 0; z < depth; z += 1) {
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const id = (z * height + y) * width + x;
          entries.push({
            id,
            bounds: box(x * 3, y * 3, z * 3, x * 3 + 1, y * 3 + 1, z * 3 + 1),
          });
        }
      }
    }
    const tree = new FreeActorBVH({ fatMargin: 0.1 });
    tree.build(entries);
    const x = 7;
    const y = 8;
    const z = depth - 1;
    const expectedId = (z * height + y) * width + x;
    const stats: FreeActorRaycastStats = { nodeTests: 0, leafTests: 0 };
    const hit = tree.raycastNearest(
      ray([x * 3 + 0.5, y * 3 + 0.5, 100], [0, 0, -1]),
      Number.POSITIVE_INFINITY,
      () => true,
      stats,
    );

    expect(tree.size).toBe(8192);
    expect(tree.height).toBe(13);
    expect(hit?.id).toBe(expectedId);
    expect(hit?.distance).toBeCloseTo(54, 6);
    expect(stats.leafTests).toBeLessThan(8);
    expect(stats.nodeTests).toBeLessThan(256);
  });

  it("keeps sequential dynamic insertion balanced", () => {
    const tree = new FreeActorBVH({ fatMargin: 0 });
    for (let id = 0; id < 2048; id += 1) {
      tree.upsert(id, box(id * 2, 0, 0, id * 2 + 1, 1, 1));
    }
    const stats: FreeActorRaycastStats = { nodeTests: 0, leafTests: 0 };
    expect(tree.height).toBeLessThan(32);
    expect(tree.raycastNearest(ray([-1, 0.5, 0.5], [1, 0, 0]), Infinity, () => true, stats)?.id).toBe(0);
    expect(stats.leafTests).toBeLessThan(8);
    expect(stats.nodeTests).toBeLessThan(96);

    for (let id = 0; id < 1536; id += 1) expect(tree.remove(id)).toBe(true);
    expect(tree.size).toBe(512);
    expect(tree.height).toBeLessThan(24);
    expect(tree.raycastNearest(ray([-1, 0.5, 0.5], [1, 0, 0]))?.id).toBe(1536);
  });

  it("validates build input before replacing the current tree", () => {
    const tree = new FreeActorBVH();
    tree.upsert(1, box(1, 1, 1, 2, 2, 2));
    expect(() => tree.build([
      { id: 2, bounds: box(0, 0, 0, 1, 1, 1) },
      { id: 2, bounds: box(3, 3, 3, 4, 4, 4) },
    ])).toThrow(/Duplicate/);
    expect(tree.has(1)).toBe(true);
    expect(() => tree.upsert(3, new Box3())).toThrow(/Invalid world bounds/);
  });
});
