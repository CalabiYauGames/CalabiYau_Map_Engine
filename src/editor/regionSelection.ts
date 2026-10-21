// 中文：可持久化的区域选区（盒子 + 当前面），参与撤销历史。
import type { CellBox } from "./cells";
import type { RegionFace } from "./region";

// 中文：区域选区状态。
/** The persistent region selection that participates in editor history. */
export interface RegionSelection {
  box: CellBox;
  face: RegionFace | null;
}

// 中文：深拷贝，隔离 UI 可变元组与历史快照。
/** Keep model/history snapshots isolated from mutable UI tuples. */
export function cloneRegionSelection(selection: RegionSelection | null): RegionSelection | null {
  return selection === null
    ? null
    : {
      box: { min: [...selection.box.min], max: [...selection.box.max] },
      face: selection.face === null ? null : { ...selection.face },
    };
}

// 中文：比较盒子与当前面是否结构相等。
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
