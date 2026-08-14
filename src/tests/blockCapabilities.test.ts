import { describe, expect, it } from "vitest";
import type { PaintCandidate } from "../tools/imageMap/paintFormula";
import {
  capabilityForCandidate,
  makeModelPaintCandidate,
  maximumOrdinaryVoxelScale,
  maxVoxelSpans,
  modelBlockCapability,
  modelBlockItemIds,
  modelBoxTransform,
  verifiedModelBlockCapability,
  voxelCandidateIssue,
  voxelScaleConstraint,
  type ModelPaintCandidate,
} from "../tools/modelVoxel/blockCapabilities";

const PAINT: PaintCandidate = {
  itemId: 1,
  surface: { base: [255, 255, 255], mask: 1 },
};

const FIXED_CUBE: ModelPaintCandidate = {
  ...PAINT,
  primitiveKind: "cube",
  transformMode: 1,
};

const AXIS_ALIGNED_CUBE: ModelPaintCandidate = {
  ...PAINT,
  itemId: 63,
  primitiveKind: "cube",
  transformMode: 3,
};

const PLATE: ModelPaintCandidate = {
  ...PAINT,
  itemId: 7,
  primitiveKind: "plate",
  transformMode: 2,
};

describe("model block capabilities", () => {
  it("exposes only explicitly measured model primitives", () => {
    expect(modelBlockItemIds("ordinary")).toEqual([1, 2, 4, 7, 29, 37, 45, 63, 121]);
    expect(modelBlockItemIds("surface")).toEqual([7]);
    expect(modelBlockItemIds()).toEqual([1, 2, 4, 7, 29, 37, 45, 63, 121]);

    for (const unsupported of [3, 11, 17, 60, 88, 133, 140]) {
      expect(modelBlockCapability(unsupported)).toBeNull();
    }
  });

  it("models baseline and adaptive roles independently from persistence modes", () => {
    expect(modelBlockCapability(1)).toMatchObject({
      primitiveKind: "cube",
      transformMode: 1,
      scaleKind: "fixed",
      rotationKind: "quarter-turn",
      ordinarySelectable: true,
      adaptiveSurface: false,
    });
    expect(modelBlockCapability(63)).toMatchObject({
      primitiveKind: "cube",
      transformMode: 3,
      scaleKind: "integer",
      rotationKind: "none",
      maxScale: 255,
    });
    expect(modelBlockCapability(7)).toMatchObject({
      primitiveKind: "plate",
      transformMode: 2,
      scaleKind: "continuous",
      rotationKind: "continuous",
      ordinarySelectable: true,
      adaptiveSurface: true,
    });
    const plateCapability = modelBlockCapability(7)!;
    expect(Object.isFrozen(plateCapability)).toBe(true);
    expect(Reflect.set(plateCapability, "ordinarySelectable", false)).toBe(false);
    expect(modelBlockCapability(7)?.ordinarySelectable).toBe(true);
    expect(Object.isFrozen(capabilityForCandidate(PLATE))).toBe(true);
  });

  it("requires cooked catalog evidence to agree with the measured capability", () => {
    expect(verifiedModelBlockCapability(63, 3)?.itemId).toBe(63);
    expect(verifiedModelBlockCapability(63, 2)).toBeNull();
    expect(verifiedModelBlockCapability(63, null)).toBeNull();
    expect(verifiedModelBlockCapability(63)?.itemId).toBe(63);
    expect(makeModelPaintCandidate({ ...PAINT, itemId: 7 }, 2)).toEqual(PLATE);
    expect(makeModelPaintCandidate({ ...PAINT, itemId: 7 }, 1)).toBeNull();
    expect(makeModelPaintCandidate({ ...PAINT, itemId: 7 }, null)).toBeNull();
    expect(makeModelPaintCandidate({ ...PAINT, itemId: 88 }, 2)).toBeNull();
  });

  it("rejects candidates that forge an item's geometry or transform mode", () => {
    expect(capabilityForCandidate(FIXED_CUBE)?.itemId).toBe(1);
    expect(capabilityForCandidate({ ...FIXED_CUBE, primitiveKind: "plate" })).toBeNull();
    expect(capabilityForCandidate({ ...FIXED_CUBE, transformMode: 2 })).toBeNull();
    expect(capabilityForCandidate({ ...PLATE, primitiveKind: "cube" })).toBeNull();
  });

  it("checks one-voxel sizes against the selected cube's native scale", () => {
    const unit = { cellSize: { x: 1, y: 1, z: 1 }, origin: { x: 3, y: 4, z: 5 } };
    expect(voxelCandidateIssue(FIXED_CUBE, unit)).toBeNull();
    expect(voxelCandidateIssue(FIXED_CUBE, {
      ...unit,
      cellSize: { x: 0.5, y: 0.5, z: 0.5 },
    })).not.toBeNull();
    expect(voxelCandidateIssue(FIXED_CUBE, {
      ...unit,
      origin: { x: 3.5, y: 4, z: 5 },
    })).not.toBeNull();
    expect(voxelCandidateIssue(PLATE, {
      ...unit,
      cellSize: { x: 0.125, y: 2.5, z: 17.75 },
    })).toBeNull();

    expect(voxelCandidateIssue(AXIS_ALIGNED_CUBE, {
      ...unit,
      cellSize: { x: 1, y: 3, z: 255 },
    })).toBeNull();
    expect(voxelCandidateIssue(AXIS_ALIGNED_CUBE, {
      ...unit,
      cellSize: { x: 1, y: 2.5, z: 3 },
    })).not.toBeNull();
    expect(voxelCandidateIssue(AXIS_ALIGNED_CUBE, {
      ...unit,
      cellSize: { x: 1, y: 2, z: 256 },
    })).not.toBeNull();
    for (const delta of [-0.5e-6, 0.5e-6]) {
      expect(voxelCandidateIssue(AXIS_ALIGNED_CUBE, {
        ...unit,
        cellSize: { x: 1 + delta, y: 255 + delta, z: 2 + delta },
      })).toBeNull();
    }
    expect(voxelCandidateIssue(AXIS_ALIGNED_CUBE, {
      ...unit,
      cellSize: { x: 1 - 2e-6, y: 2, z: 3 },
    })).not.toBeNull();
    expect(voxelCandidateIssue(AXIS_ALIGNED_CUBE, {
      ...unit,
      cellSize: { x: 1, y: 2, z: 255 + 2e-6 },
    })).not.toBeNull();
  });

  it("lets a baseline plate expand the UI size range to continuous scales", () => {
    expect(voxelScaleConstraint([FIXED_CUBE])).toBe("unit");
    expect(voxelScaleConstraint([AXIS_ALIGNED_CUBE])).toBe("integer");
    expect(voxelScaleConstraint([FIXED_CUBE, AXIS_ALIGNED_CUBE])).toBe("integer");
    expect(voxelScaleConstraint([FIXED_CUBE, PLATE])).toBe("free");
    expect(voxelScaleConstraint([AXIS_ALIGNED_CUBE, PLATE])).toBe("free");
    expect(voxelScaleConstraint([PLATE])).toBe("free");
    expect(maximumOrdinaryVoxelScale([FIXED_CUBE])).toBe(1);
    expect(maximumOrdinaryVoxelScale([FIXED_CUBE, AXIS_ALIGNED_CUBE])).toBe(255);
    expect(maximumOrdinaryVoxelScale([FIXED_CUBE, PLATE])).toBe(Number.POSITIVE_INFINITY);
    expect(maximumOrdinaryVoxelScale([PLATE])).toBe(Number.POSITIVE_INFINITY);
  });

  it("caps mode-3 merge spans independently on each axis", () => {
    expect(maxVoxelSpans(AXIS_ALIGNED_CUBE, { x: 1, y: 3, z: 2 })).toEqual([255, 85, 127]);
    expect(maxVoxelSpans(AXIS_ALIGNED_CUBE, { x: 255, y: 1, z: 17 })).toEqual([1, 255, 15]);
    expect(maxVoxelSpans(AXIS_ALIGNED_CUBE, { x: 1 + 0.5e-6, y: 1, z: 1 })).toEqual([255, 255, 255]);
    expect(maxVoxelSpans(FIXED_CUBE, { x: 1, y: 1, z: 1 })).toBeNull();
    expect(maxVoxelSpans(PLATE, { x: 1, y: 1, z: 1 })).toBeNull();
  });

  it("uses the measured cube and plate pivots", () => {
    expect(modelBoxTransform(FIXED_CUBE, [10, 20, 30], [1, 1, 1])).toEqual({
      position: [10.5, 20.5, 30],
      scale: [1, 1, 1],
    });
    expect(modelBoxTransform(AXIS_ALIGNED_CUBE, [10, 20, 30], [2, 4, 6])).toEqual({
      position: [11, 22, 30],
      scale: [2, 4, 6],
    });
    expect(modelBoxTransform(PLATE, [10, 20, 30], [2, 4, 6])).toEqual({
      position: [12, 22, 33],
      scale: [8, 4, 6],
    });
  });
});
