import { Frustum, Matrix4, PerspectiveCamera, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import type { Bounds } from "../api/contracts";
import { frameBounds } from "../scene/camera/frameBounds";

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
