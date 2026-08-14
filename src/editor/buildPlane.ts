import type { Ray } from "three";
import type { MapGrid } from "../data/mapGrid";
import { cellAt, withinGrid, type Cell } from "./cells";

/** Cell axis pinned when the pointer falls through to an empty-space working plane. */
export type BuildPlaneAxis = 0 | 2;

export function normalizeBuildPlaneValue(value: unknown): number {
  return Math.max(0, Math.round(typeof value === "number" && Number.isFinite(value) ? value : 0));
}

export function buildPlaneExtent(grid: MapGrid, axis: BuildPlaneAxis): number {
  return axis === 0 ? grid.x : grid.z;
}

export function clampBuildPlaneValue(value: unknown, grid: MapGrid, axis: BuildPlaneAxis): number {
  return Math.min(Math.max(0, buildPlaneExtent(grid, axis) - 1), normalizeBuildPlaneValue(value));
}

/** Scene normal points into increasing cell indices for both supported axes. */
export function buildPlaneSceneNormal(axis: BuildPlaneAxis): readonly [number, number, number] {
  return axis === 0 ? [-1, 0, 0] : [0, 1, 0];
}

/** A point on the cell boundary used as the working plane. */
export function buildPlaneScenePoint(axis: BuildPlaneAxis, value: number): readonly [number, number, number] {
  return axis === 0 ? [-value, 0, 0] : [0, value, 0];
}

export function cellOnBuildPlane(cell: Cell, axis: BuildPlaneAxis, value: number): Cell {
  const result: Cell = [...cell];
  result[axis] = value;
  return result;
}

export interface BuildPlaneHit {
  axis: BuildPlaneAxis;
  cell: Cell;
}

/**
 * Find the first finite working surface reached by a ray.
 *
 * The two limiters are mathematical planes, but only their map-sized rectangles
 * are interactive. Filtering before comparing distance prevents an infinite
 * extension of the nearer plane from stealing a click from the other surface.
 */
export function nearestBuildPlaneHit(
  ray: Ray,
  grid: MapGrid,
  values: Readonly<Record<BuildPlaneAxis, number>>,
): BuildPlaneHit | null {
  let nearest: (BuildPlaneHit & { distance: number }) | null = null;

  for (const axis of [0, 2] as const) {
    const value = normalizeBuildPlaneValue(values[axis]);
    const origin = axis === 0 ? ray.origin.x : ray.origin.y;
    const direction = axis === 0 ? ray.direction.x : ray.direction.y;
    if (direction === 0) continue;

    const coordinate = axis === 0 ? -value : value;
    const distance = (coordinate - origin) / direction;
    if (!Number.isFinite(distance) || distance < 0) continue;

    const cell = cellOnBuildPlane(cellAt({
      x: ray.origin.x + ray.direction.x * distance,
      y: ray.origin.y + ray.direction.y * distance,
      z: ray.origin.z + ray.direction.z * distance,
    }), axis, value);
    if (!withinGrid(cell, grid)) continue;

    // Axis 0 wins an exact tie, giving the perpendicular planes a stable seam.
    if (!nearest || distance < nearest.distance) nearest = { axis, cell, distance };
  }

  return nearest ? { axis: nearest.axis, cell: nearest.cell } : null;
}
