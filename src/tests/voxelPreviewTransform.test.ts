import { describe, expect, it } from "vitest";
import { expandPreviewBounds, previewPrimitiveMatrix, type PreviewTransformPlan } from "../ui/tools/voxelPreviewTransform";

function expectVector(actual: readonly number[], expected: readonly number[]): void {
  expect(actual).toHaveLength(expected.length);
  for (let axis = 0; axis < expected.length; axis += 1) expect(actual[axis]).toBeCloseTo(expected[axis], 6);
}

function bounds(plan: PreviewTransformPlan, itemId: number): { low: number[]; high: number[] } {
  const low = [Infinity, Infinity, Infinity];
  const high = [-Infinity, -Infinity, -Infinity];
  expandPreviewBounds(previewPrimitiveMatrix(plan, 0), itemId, low, high);
  return { low, high };
}

describe("voxel preview primitive transforms", () => {
  it("keeps the cube pivot on the centre of its bottom face", () => {
    const result = bounds({
      mins: Float32Array.of(10, 20, 30),
      sizes: Float32Array.of(2, 4, 6),
      itemIds: Uint16Array.of(1),
      positions: Float32Array.of(11, 22, 30),
      scales: Float32Array.of(2, 4, 6),
      rotations: Float32Array.of(0, 0, 0),
    }, 1);

    expectVector(result.low, [-12, 30, -24]);
    expectVector(result.high, [-10, 36, -20]);
  });

  it("uses Item 7's offset quarter-thickness geometry", () => {
    const result = bounds({
      mins: new Float32Array(3),
      sizes: new Float32Array(3),
      itemIds: Uint16Array.of(7),
      positions: Float32Array.of(10, 20, 30),
      scales: Float32Array.of(4, 2, 6),
      rotations: Float32Array.of(0, 0, 0),
    }, 7);

    expectVector(result.low, [-10, 27, -21]);
    expectVector(result.high, [-9, 33, -19]);
  });

  it("frames a plate from its rotated corners instead of its unrotated size", () => {
    const result = bounds({
      mins: new Float32Array(3),
      sizes: new Float32Array(3),
      itemIds: Uint16Array.of(7),
      positions: Float32Array.of(10, 20, 30),
      scales: Float32Array.of(4, 2, 6),
      rotations: Float32Array.of(0, 90, 0),
    }, 7);

    expectVector(result.low, [-11, 27, -20]);
    expectVector(result.high, [-9, 33, -19]);
  });

  it("still understands a plan produced before explicit transforms", () => {
    const result = bounds({
      mins: Float32Array.of(10, 20, 30),
      sizes: Float32Array.of(2, 4, 6),
      itemIds: Uint16Array.of(1),
    }, 1);

    expectVector(result.low, [-12, 30, -24]);
    expectVector(result.high, [-10, 36, -20]);
  });
});
