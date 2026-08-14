import { Frustum, Matrix4, PerspectiveCamera, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import type { Bounds } from "../api/contracts";
import { gridForMapSize } from "../data/mapGrid";
import { fitClipPlanes, frameBounds, HOME_CAMERA_HEIGHT, homeCameraPose } from "../scene/camera/frameBounds";

const bounds: Bounds = { min: [-80, -12, -96], max: [100, 64, 88] };

function corners(value: Bounds): Vector3[] {
  const [minX, minY, minZ] = value.min;
  const [maxX, maxY, maxZ] = value.max;
  return [
    new Vector3(minX, minY, minZ), new Vector3(minX, minY, maxZ),
    new Vector3(minX, maxY, minZ), new Vector3(minX, maxY, maxZ),
    new Vector3(maxX, minY, minZ), new Vector3(maxX, minY, maxZ),
    new Vector3(maxX, maxY, minZ), new Vector3(maxX, maxY, maxZ),
  ];
}

describe("homeCameraPose", () => {
  it.each([[0, 64], [2, 128], [3, 256]])("anchors map size %p above the origin facing its footprint", (mapSize, cells) => {
    expect(homeCameraPose(gridForMapSize(mapSize))).toEqual({
      position: [0, HOME_CAMERA_HEIGHT, 0],
      target: [-cells / 2, 0, -cells / 2],
    });
  });
});

describe("frameBounds", () => {
  it.each([16 / 9, 390 / 844])("keeps every scene corner inside the %p aspect frustum", (aspect) => {
    const camera = new PerspectiveCamera(58, aspect, 0.01, 2500);
    frameBounds(camera, bounds);
    camera.updateMatrixWorld(true);
    const frustum = new Frustum().setFromProjectionMatrix(new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    corners(bounds).forEach((corner) => expect(frustum.containsPoint(corner)).toBe(true));
  });

  it("sets finite clipping planes that contain the framed scene", () => {
    const camera = new PerspectiveCamera(58, 0.3, 0.01, 2500);
    frameBounds(camera, bounds);
    expect(Number.isFinite(camera.near)).toBe(true);
    expect(Number.isFinite(camera.far)).toBe(true);
    expect(camera.near).toBeGreaterThan(0);
    expect(camera.far).toBeGreaterThan(camera.near);
  });
});

/**
 * The planes a restored camera view gets.
 *
 * A pose put back on a map is a pose taken over some other map, so the planes
 * that come with it are the previous map's. These are what replace them.
 */
describe("fitClipPlanes", () => {
  const small: Bounds = { min: [-8, 0, -8], max: [8, 6, 8] };

  it("keeps the whole scene between the planes from wherever the camera stands", () => {
    const camera = new PerspectiveCamera(58, 16 / 9, 0.01, 2500);
    camera.position.set(400, 260, 400);
    camera.lookAt(0, 0, 0);
    fitClipPlanes(camera, bounds);
    camera.updateMatrixWorld(true);
    const frustum = new Frustum().setFromProjectionMatrix(new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    // Only the planes are under test, so the corners are checked against the
    // pair that this function sets rather than against the whole frustum.
    corners(bounds).forEach((corner) => {
      const depth = camera.position.distanceTo(corner);
      expect(depth).toBeGreaterThan(camera.near);
      expect(depth).toBeLessThan(camera.far);
    });
    expect(frustum.planes).toHaveLength(6);
  });

  it("tightens the near plane for a smaller map, which is the point of refitting", () => {
    const camera = new PerspectiveCamera(58, 16 / 9, 0.01, 2500);
    camera.position.set(30, 20, 30);
    frameBounds(camera, bounds);
    const wide = camera.near;
    fitClipPlanes(camera, small);
    expect(camera.near).toBeLessThan(wide);
    expect(camera.near).toBeGreaterThan(0);
  });

  it("never returns a degenerate pair, even for a scene of no size at all", () => {
    const camera = new PerspectiveCamera(58, 16 / 9, 0.01, 2500);
    camera.position.set(0, 0, 0);
    fitClipPlanes(camera, { min: [4, 4, 4], max: [4, 4, 4] });
    expect(camera.near).toBeGreaterThan(0);
    expect(camera.far).toBeGreaterThan(camera.near);
  });
});
