// 中文：网格 DDA 射线遍历，按场景方向找到第一个占用单元。
import type { ChunkedCellIndex } from "./chunkedCellIndex";
import type { Cell } from "./cells";

// 中文：网格命中结果，含命中/相邻单元与法线。
export interface GridRayHit {
  id: number;
  hitCell: Cell;
  adjacentCell: Cell;
  /** Distance from the ray origin in scene metres. */
  distance: number;
  /** Outward face normal in scene coordinates. */
  normal: [number, number, number];
}

type Vector3Tuple = readonly [number, number, number];

function sceneToGridPoint(value: Vector3Tuple): [number, number, number] {
  return [-value[0], -value[2], value[1]];
}

function sceneToGridDirection(value: Vector3Tuple): [number, number, number] {
  return [-value[0], -value[2], value[1]];
}

function gridToSceneDirection(value: Vector3Tuple): [number, number, number] {
  const clean = (component: number): number => component === 0 ? 0 : component;
  return [clean(-value[0]), clean(value[2]), clean(-value[1])];
}

// 中文：从场景射线逐单元遍历，返回最近的可接受命中。
/**
 * Traverse map cells front to back without touching render instances.
 *
 * `accept` lets the shared occupancy index contain non-voxel mode-1 actors;
 * those are skipped here and remain eligible for the free-actor broadphase.
 */
export function raycastCellGrid(
  index: ChunkedCellIndex,
  sceneOrigin: Vector3Tuple,
  sceneDirection: Vector3Tuple,
  maxDistance = Number.POSITIVE_INFINITY,
  accept: (id: number) => boolean = () => true,
): GridRayHit | null {
  const origin = sceneToGridPoint(sceneOrigin);
  const direction = sceneToGridDirection(sceneDirection);
  const length = Math.hypot(direction[0], direction[1], direction[2]);
  if (!Number.isFinite(length) || length === 0 || maxDistance < 0) return null;
  direction[0] /= length;
  direction[1] /= length;
  direction[2] /= length;

  const extents = [index.grid.x, index.grid.y, index.grid.z] as const;
  let enter = 0;
  let exit = maxDistance;
  let entryNormal: [number, number, number] = [0, 0, 0];
  for (let axis = 0; axis < 3; axis += 1) {
    const component = direction[axis];
    if (Math.abs(component) < 1e-12) {
      if (origin[axis] < 0 || origin[axis] >= extents[axis]) return null;
      continue;
    }
    let near = (0 - origin[axis]) / component;
    let far = (extents[axis] - origin[axis]) / component;
    let nearNormal = -1;
    if (near > far) {
      [near, far] = [far, near];
      nearNormal = 1;
    }
    if (near > enter) {
      enter = near;
      entryNormal = [0, 0, 0];
      entryNormal[axis] = nearNormal;
    }
    exit = Math.min(exit, far);
    if (exit < enter) return null;
  }
  if (exit < 0) return null;
  enter = Math.max(0, enter);

  // Move a tiny distance inside the entered cell so an exact boundary does
  // not floor to the cell on the opposite side of the face.
  const epsilon = 1e-7;
  const sample = origin.map((value, axis) => value + direction[axis] * (enter + epsilon)) as [number, number, number];
  const cell = sample.map((value, axis) => Math.min(extents[axis] - 1, Math.max(0, Math.floor(value)))) as Cell;
  const step = direction.map((value) => value < 0 ? -1 : value > 0 ? 1 : 0) as [number, number, number];
  const nextCrossing = [0, 0, 0] as [number, number, number];
  const crossingStep = [0, 0, 0] as [number, number, number];
  for (let axis = 0; axis < 3; axis += 1) {
    if (step[axis] === 0) {
      nextCrossing[axis] = Number.POSITIVE_INFINITY;
      crossingStep[axis] = Number.POSITIVE_INFINITY;
      continue;
    }
    const boundary = cell[axis] + (step[axis] > 0 ? 1 : 0);
    nextCrossing[axis] = (boundary - origin[axis]) / direction[axis];
    crossingStep[axis] = Math.abs(1 / direction[axis]);
  }

  // 中文：Amanatides-Woo 式逐轴跨越遍历。
  let distance = enter;
  let normal = entryNormal;
  const maxSteps = index.grid.x + index.grid.y + index.grid.z + 3;
  for (let count = 0; count < maxSteps && distance <= exit; count += 1) {
    const id = index.get(cell);
    if (id !== null && accept(id)) {
      const adjacent = cell.map((value, axis) => value + normal[axis]) as Cell;
      return {
        id,
        hitCell: [...cell],
        adjacentCell: adjacent,
        distance,
        normal: gridToSceneDirection(normal),
      };
    }

    let axis = 0;
    if (nextCrossing[1] < nextCrossing[axis]) axis = 1;
    if (nextCrossing[2] < nextCrossing[axis]) axis = 2;
    distance = nextCrossing[axis];
    if (distance > exit) break;
    cell[axis] += step[axis];
    if (cell[axis] < 0 || cell[axis] >= extents[axis]) break;
    nextCrossing[axis] += crossingStep[axis];
    normal = [0, 0, 0];
    normal[axis] = -step[axis];
  }
  return null;
}
