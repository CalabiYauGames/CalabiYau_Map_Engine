import { Box3, PerspectiveCamera, Vector3 } from "three";
import type { Bounds } from "../../api/contracts";

export function boundsToBox(bounds: Bounds): Box3 {
  return new Box3(new Vector3(...bounds.min), new Vector3(...bounds.max));
}

export function frameBounds(camera: PerspectiveCamera, bounds: Bounds): void {
  const box = boundsToBox(bounds);
  const center = box.getCenter(new Vector3());
  const size = box.getSize(new Vector3());
  const radius = Math.max(size.length() / 2, 1);
  const halfFovY = camera.fov * Math.PI / 360;
  const halfFovX = Math.atan(Math.tan(halfFovY) * Math.max(camera.aspect, Number.EPSILON));
  const fitAngle = Math.min(halfFovX, halfFovY);
  const distance = radius / Math.sin(fitAngle) * 1.10;
  const direction = new Vector3(0.72, 0.5, 0.72).normalize();
  camera.position.copy(center).addScaledVector(direction, distance);
  camera.near = Math.max(size.length() * 0.0001, 0.01);
  camera.far = Math.max(distance + radius * 4, 1000);
  camera.lookAt(center);
  camera.updateProjectionMatrix();
}
