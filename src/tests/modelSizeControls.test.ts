import { describe, expect, it } from "vitest";
import type { ModelOrientation, ModelSize3 } from "../tools/modelVoxel/planModel";
import {
  clampPositiveSize,
  editModelSizeAxis,
  lockModelSizeToCounts,
  orientedModelSize,
  reorientModelSize,
  unitVoxelModelSize,
  unitVoxelModelSizeFits,
} from "../ui/tools/modelSizeControls";

const Z_UP: ModelOrientation = { upAxis: "z", yawTurns: 0, mirror: false };
const SOURCE: ModelSize3 = { x: 2, y: 3, z: 5 };

describe("model size orientation controls", () => {
  it("maps source axes into the selected up-axis basis", () => {
    expect(orientedModelSize(SOURCE, Z_UP)).toEqual({ x: 2, y: 3, z: 5 });
    expect(orientedModelSize(SOURCE, { ...Z_UP, upAxis: "y" })).toEqual({ x: 2, y: 5, z: 3 });
  });

  it("swaps non-uniform horizontal dimensions under quarter yaw turns", () => {
    expect(orientedModelSize(SOURCE, { ...Z_UP, yawTurns: 1 })).toEqual({ x: 3, y: 2, z: 5 });
    expect(orientedModelSize(SOURCE, { ...Z_UP, yawTurns: 2 })).toEqual(SOURCE);
    expect(orientedModelSize(SOURCE, { ...Z_UP, yawTurns: 3 })).toEqual({ x: 3, y: 2, z: 5 });
  });

  it("swaps depth and height under pitch before applying yaw", () => {
    expect(orientedModelSize(SOURCE, { ...Z_UP, pitchTurns: 1 })).toEqual({ x: 2, y: 5, z: 3 });
    expect(orientedModelSize(SOURCE, { ...Z_UP, pitchTurns: 1, yawTurns: 1 })).toEqual({ x: 5, y: 2, z: 3 });
    expect(orientedModelSize(SOURCE, { ...Z_UP, pitchTurns: 2, yawTurns: 1 })).toEqual({ x: 3, y: 2, z: 5 });
  });

  it("keeps dimensions attached to source axes through orientation changes", () => {
    const from: ModelOrientation = { upAxis: "y", pitchTurns: 1, yawTurns: 3, mirror: true };
    const to: ModelOrientation = { upAxis: "z", pitchTurns: 3, yawTurns: 1, mirror: false };
    const current = orientedModelSize(SOURCE, from);
    const turned = reorientModelSize(current, from, to);
    expect(turned).toEqual(orientedModelSize(SOURCE, to));
    expect(reorientModelSize(turned, to, from)).toEqual(current);
  });

  it("ignores mirror signs because extents are unsigned", () => {
    expect(orientedModelSize(SOURCE, { ...Z_UP, pitchTurns: 1, yawTurns: 1, mirror: true }))
      .toEqual(orientedModelSize(SOURCE, { ...Z_UP, pitchTurns: 1, yawTurns: 1, mirror: false }));
  });
});

describe("model size value controls", () => {
  it("clamps invalid and non-positive components without crossing per-axis maxima", () => {
    expect(clampPositiveSize(
      { x: -4, y: Number.NaN, z: 90 },
      { minimum: 0.25, maximum: { x: 8, y: 12, z: 16 } },
      { x: 3, y: 4, z: 5 },
    )).toEqual({ x: 3, y: 4, z: 16 });
  });

  it("edits only one dimension while the aspect lock is off", () => {
    expect(editModelSizeAxis(
      { x: 2, y: 3, z: 5 },
      "y",
      20,
      { lockAspect: false, aspect: SOURCE, minimum: 0.1, maximum: { x: 4, y: 8, z: 6 } },
    )).toEqual({ x: 2, y: 8, z: 5 });
  });

  it("clamps a finite non-positive edit to the configured minimum", () => {
    expect(editModelSizeAxis(
      { x: 2, y: 3, z: 5 },
      "x",
      -10,
      { lockAspect: false, aspect: SOURCE, minimum: 0.25 },
    )).toEqual({ x: 0.25, y: 3, z: 5 });
  });

  it("links all axes to the stable aspect instead of the current edited ratio", () => {
    expect(editModelSizeAxis(
      { x: 9, y: 9, z: 9 },
      "z",
      20,
      { lockAspect: true, aspect: { x: 2, y: 4, z: 10 } },
    )).toEqual({ x: 4, y: 8, z: 20 });
  });

  it("uniformly shrinks a locked edit to the tightest map axis", () => {
    expect(editModelSizeAxis(
      { x: 2, y: 4, z: 8 },
      "x",
      6,
      {
        lockAspect: true,
        aspect: { x: 2, y: 4, z: 8 },
        maximum: { x: 10, y: 10, z: 20 },
      },
    )).toEqual({ x: 5, y: 10, z: 20 });
  });

  it("keeps every linked dimension above the positive minimum", () => {
    expect(editModelSizeAxis(
      { x: 10, y: 1, z: 1 },
      "x",
      0,
      { lockAspect: true, aspect: { x: 1000, y: 1, z: 2 }, minimum: 0.25 },
    )).toEqual({ x: 250, y: 0.25, z: 0.5 });
  });

  it("uses the sparsest voxel axis to keep every locked dimension above the minimum", () => {
    expect(lockModelSizeToCounts(
      { x: 1, y: 1, z: 1 },
      { x: 1000, y: 1, z: 2 },
      { x: 1000, y: 1000, z: 1000 },
      "x",
      0.25,
    )).toEqual({ x: 250, y: 0.25, z: 0.5 });
  });

  it("prefers map limits when they conflict with a locked dimension minimum", () => {
    expect(lockModelSizeToCounts(
      { x: 250, y: 0.25, z: 0.5 },
      { x: 1000, y: 1, z: 2 },
      { x: 100, y: 100, z: 100 },
      "y",
      0.25,
    )).toEqual({ x: 100, y: 0.1, z: 0.2 });
  });

  it("turns oriented voxel counts directly into a one-cell target size", () => {
    expect(unitVoxelModelSize({ x: 7, y: 3, z: 11 })).toEqual({ x: 7, y: 3, z: 11 });
    expect(unitVoxelModelSize({ x: 2.2, y: 0, z: Number.NaN })).toEqual({ x: 2, y: 1, z: 1 });
  });

  it("accepts an exact one-cell voxel fit and rejects any overflowing axis", () => {
    const counts = { x: 64, y: 32, z: 128 };
    expect(unitVoxelModelSizeFits(counts, { x: 64, y: 32, z: 128 })).toBe(true);
    expect(unitVoxelModelSizeFits(counts, { x: 63.99, y: 32, z: 128 })).toBe(false);
    expect(unitVoxelModelSizeFits(counts, { x: 64, y: 31.99, z: 128 })).toBe(false);
    expect(unitVoxelModelSizeFits(counts, { x: 64, y: 32, z: 127.99 })).toBe(false);
  });
});
