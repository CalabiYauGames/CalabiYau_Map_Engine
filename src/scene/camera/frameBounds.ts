import { Box3, PerspectiveCamera, Vector3 } from "three";
import type { Bounds } from "../../api/contracts";
import { footprintOf, type MapGrid } from "../../data/mapGrid";

/**
 * Where the camera stands and what it points at, in world units.
 *
 * A pose rather than a position and a quaternion, because that is what the
 * controller takes back (`placeAt` looks at a point) and because a point on the
 * view ray survives being written down and read back without anyone having to
 * agree on an axis convention.
 */
export interface CameraPose {
  position: [number, number, number];
  target: [number, number, number];
}

/** The default eye is anchored just above the map's world-space origin. */
export const HOME_CAMERA_HEIGHT = 5;

/**
 * The shared Home and first-load view.
 *
 * A map starts at the origin and extends along negative X and Z. Keeping the
 * eye over that corner makes Home stable across maps, while aiming at the
 * footprint centre keeps every supported map size faced in the right direction.
 */
export function homeCameraPose(grid: MapGrid): CameraPose {
  const footprint = footprintOf(grid);
  return {
    position: [0, HOME_CAMERA_HEIGHT, 0],
    target: [footprint.centerX, 0, footprint.centerZ],
  };
}

/**
 * Whether something read back off disk is a pose worth using.
 *
 * Views persist across sessions, so this is the boundary a payload edited by
 * hand -- or written by an older build -- comes in through. A pose with a NaN
 * in it does not fail loudly: it puts the camera nowhere and the map appears
 * to be gone.
 */
export function isCameraPose(value: unknown): value is CameraPose {
  const pose = value as CameraPose | null;
  const triple = (axis: unknown): boolean =>
    Array.isArray(axis) && axis.length === 3 && axis.every((component) => typeof component === "number" && Number.isFinite(component));
  return typeof pose === "object" && pose !== null && triple(pose.position) && triple(pose.target);
}

export function boundsToBox(bounds: Bounds): Box3 {
  return new Box3(new Vector3(...bounds.min), new Vector3(...bounds.max));
}

/**
 * Fit the clip planes to a scene this size, seen from where the camera is now.
 *
 * Near and far belong to the map rather than to the view, which is why this is
 * separate from the framing: a camera put back on a remembered pose is looking
 * at a different map from the one whose planes it still carries, and a near
 * plane fitted to a 256 x 256 map will z-fight its way across a small one.
 */
export function fitClipPlanes(camera: PerspectiveCamera, bounds: Bounds): void {
  const box = boundsToBox(bounds);
  const size = box.getSize(new Vector3());
  const radius = Math.max(size.length() / 2, 1);
  const distance = camera.position.distanceTo(box.getCenter(new Vector3()));
  camera.near = Math.max(size.length() * 0.0001, 0.01);
  camera.far = Math.max(distance + radius * 4, 1000);
  camera.updateProjectionMatrix();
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
  camera.lookAt(center);
  fitClipPlanes(camera, bounds);
}
