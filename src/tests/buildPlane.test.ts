import { Ray, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import {
  buildPlaneExtent,
  buildPlaneSceneNormal,
  buildPlaneScenePoint,
  cellOnBuildPlane,
  clampBuildPlaneValue,
  nearestBuildPlaneHit,
  normalizeBuildPlaneValue,
} from "../editor/buildPlane";

const GRID = { x: 64, y: 80, z: 128 };

describe("build plane mapping", () => {
  it("maps Z layers to horizontal scene planes", () => {
    expect(buildPlaneSceneNormal(2)).toEqual([0, 1, 0]);
    expect(buildPlaneScenePoint(2, 7)).toEqual([0, 7, 0]);
    expect(cellOnBuildPlane([3, 4, 99], 2, 7)).toEqual([3, 4, 7]);
  });

  it("maps X layers to vertical scene planes with increasing cell direction", () => {
    expect(buildPlaneSceneNormal(0)).toEqual([-1, 0, 0]);
    expect(buildPlaneScenePoint(0, 6)).toEqual([-6, 0, 0]);
    expect(cellOnBuildPlane([99, 4, 5], 0, 6)).toEqual([6, 4, 5]);
  });

  it("normalizes and clamps each axis against its own map extent", () => {
    expect(normalizeBuildPlaneValue(Number.NaN)).toBe(0);
    expect(normalizeBuildPlaneValue(4.6)).toBe(5);
    expect(buildPlaneExtent(GRID, 0)).toBe(64);
    expect(buildPlaneExtent(GRID, 2)).toBe(128);
    expect(clampBuildPlaneValue(100, GRID, 0)).toBe(63);
    expect(clampBuildPlaneValue(100, GRID, 2)).toBe(100);
  });
});

describe("dual build-plane ray hits", () => {
  const grid = { x: 20, y: 20, z: 30 };
  const values = { 0: 4, 2: 10 } as const;
  const ray = (origin: [number, number, number], direction: [number, number, number]) => new Ray(
    new Vector3(...origin),
    new Vector3(...direction).normalize(),
  );

  it("chooses whichever finite plane the ray reaches first", () => {
    expect(nearestBuildPlaneHit(ray([2, 20, -5.5], [-2, -1, 0]), grid, values)).toEqual({
      axis: 0,
      cell: [4, 5, 17],
    });
    expect(nearestBuildPlaneHit(ray([2, 20, -5.5], [-1, -2, 0]), grid, values)).toEqual({
      axis: 2,
      cell: [3, 5, 10],
    });
  });

  it("uses a stable axis when both limiters meet at the same ray distance", () => {
    expect(nearestBuildPlaneHit(ray([2, 20, -5.5], [-3, -5, 0]), grid, values)).toEqual({
      axis: 0,
      cell: [4, 5, 10],
    });
  });

  it("ignores a nearer intersection outside its plane's map rectangle", () => {
    expect(nearestBuildPlaneHit(ray([2, 20, 5], [-2, -1, -1]), grid, values)).toEqual({
      axis: 2,
      cell: [18, 5, 10],
    });
    expect(nearestBuildPlaneHit(ray([2, 20, 5], [-2, -1, 0]), grid, values)).toBeNull();
  });

  it("can hit either plane while parallel to the other", () => {
    expect(nearestBuildPlaneHit(ray([2, 15, -5.5], [-1, 0, 0]), grid, values)).toEqual({
      axis: 0,
      cell: [4, 5, 15],
    });
    expect(nearestBuildPlaneHit(ray([-3, 20, -5.5], [0, -1, 0]), grid, values)).toEqual({
      axis: 2,
      cell: [3, 5, 10],
    });
  });

  it("rejects parallel and backward-only rays", () => {
    expect(nearestBuildPlaneHit(ray([2, 20, -5.5], [0, 0, -1]), grid, values)).toBeNull();
    expect(nearestBuildPlaneHit(ray([-10, 5, -5.5], [-1, -1, 0]), grid, values)).toBeNull();
  });
});
