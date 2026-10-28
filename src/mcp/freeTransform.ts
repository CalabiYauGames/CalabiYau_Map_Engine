/**
 * Where a freely placed actor's geometry actually reaches.
 *
 * A mode-2 record stores a pivot, a scale and an Euler rotation, and the pivot
 * is not a corner. Item 7's sits in the middle of its 1x1 m face and its
 * quarter-metre thickness grows towards local -X, so testing `location` against
 * the map would happily accept a plate hanging half off the edge -- or standing
 * entirely underground. Rotating the eight corners of the measured local box
 * into the world is the only honest test.
 *
 * Only Item 7 has a measured box, from `imageMap/plate.ts`, which read it back
 * out of the baked mesh. Everything else free-placed -- the groupable prefabs --
 * has a footprint nobody has measured, so it gets no extent check at all rather
 * than a guessed one: an invented box would reject placements that are fine.
 */

// 中文：自由变换物件的实测本地包围盒，以及它在地图里的世界范围。

import type { MapGrid } from "../data/mapGrid";
import { ueRotationToQuaternion, rotateVector, ueVectorToScene, sceneVectorToUe, type Vector3 } from "../editor/transform";
import type { EditorTransform } from "../editor/actors";
import { CENTIMETRES_PER_CELL, PLATE_ITEM_ID, PLATE_LOCAL_EXTENTS } from "../tools/imageMap/plate";

export type FreeTransform = Extract<EditorTransform, { mode: 2 }>;

/** One axis of a local box, in Unreal metres at scale 1. */
export type ExtentRange = readonly [number, number];

export interface LocalExtents {
  readonly x: ExtentRange;
  readonly y: ExtentRange;
  readonly z: ExtentRange;
}

const LOCAL_EXTENTS: ReadonlyMap<number, LocalExtents> = new Map<number, LocalExtents>([
  [PLATE_ITEM_ID, PLATE_LOCAL_EXTENTS],
]);

/** The measured local box for an item, or null when nobody has measured one. */
export function itemLocalExtents(itemId: number): LocalExtents | null {
  return LOCAL_EXTENTS.get(itemId) ?? null;
}

/** An axis-aligned box in Unreal centimetres. */
export interface BoundsCm {
  min: Vector3;
  max: Vector3;
}

/**
 * The world-space box a free transform sweeps, in Unreal centimetres.
 *
 * Null when the item has no measured local box: the caller then has nothing to
 * test and must fall back to the anchor cell.
 */
export function freeTransformBoundsCm(transform: FreeTransform, extents: LocalExtents): BoundsCm {
  const rotation = ueRotationToQuaternion(transform.rotation);
  const min: Vector3 = [Infinity, Infinity, Infinity];
  const max: Vector3 = [-Infinity, -Infinity, -Infinity];
  const [sx, sy, sz] = transform.scale;
  for (const x of extents.x) {
    for (const y of extents.y) {
      for (const z of extents.z) {
        // Scale is local, so it multiplies the local corner before the rotation
        // turns it into the world; the pivot then translates the whole box.
        const local: Vector3 = [x * sx * CENTIMETRES_PER_CELL, y * sy * CENTIMETRES_PER_CELL, z * sz * CENTIMETRES_PER_CELL];
        const world = sceneVectorToUe(rotateVector(rotation, ueVectorToScene(local)));
        for (let axis = 0; axis < 3; axis += 1) {
          min[axis] = Math.min(min[axis], world[axis]);
          max[axis] = Math.max(max[axis], world[axis]);
        }
      }
    }
  }
  return {
    min: [min[0] + transform.location[0], min[1] + transform.location[1], min[2] + transform.location[2]],
    max: [max[0] + transform.location[0], max[1] + transform.location[1], max[2] + transform.location[2]],
  };
}

/** The map's own volume in Unreal centimetres, measured from its min corner. */
export function gridBoundsCm(grid: MapGrid): BoundsCm {
  return {
    min: [0, 0, 0],
    max: [grid.x * CENTIMETRES_PER_CELL, grid.y * CENTIMETRES_PER_CELL, grid.z * CENTIMETRES_PER_CELL],
  };
}

/** The axes on which `bounds` pokes outside `limit`, or an empty list. */
export function axesOutsideGrid(bounds: BoundsCm, grid: MapGrid): string[] {
  const limit = gridBoundsCm(grid);
  const names = ["x", "y", "z"];
  return names.filter((_, axis) => (
    bounds.min[axis] < limit.min[axis] - 1e-6 || bounds.max[axis] > limit.max[axis] + 1e-6
  ));
}
