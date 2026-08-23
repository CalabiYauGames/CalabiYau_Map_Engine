import type { CellBox } from "./cells";
import type { RegionFace } from "./region";

/** The persistent region selection that participates in editor history. */
export interface RegionSelection {
  box: CellBox;
  face: RegionFace | null;
}

/** Keep model/history snapshots isolated from mutable UI tuples. */
export function cloneRegionSelection(selection: RegionSelection | null): RegionSelection | null {
  return selection === null
    ? null
    : {
      box: { min: [...selection.box.min], max: [...selection.box.max] },
      face: selection.face === null ? null : { ...selection.face },
    };
}

/** Structural equality for the box and its currently armed face. */
export function regionSelectionsEqual(
  a: RegionSelection | null,
  b: RegionSelection | null,
): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  const sameFace = a.face === b.face || (
    a.face !== null
    && b.face !== null
    && a.face.axis === b.face.axis
    && a.face.side === b.face.side
  );
  return sameFace
    && a.box.min.every((value, axis) => value === b.box.min[axis])
    && a.box.max.every((value, axis) => value === b.box.max[axis]);
}
