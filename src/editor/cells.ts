/**
 * The build grid, in the coordinates the viewport actually works in.
 *
 * A map's cells are Unreal's, but everything a pointer touches -- ray hits,
 * instance matrices, the camera -- is in the scene's right-handed, Y-up metres.
 * Rather than convert every hit back through the actor transform, the whole
 * mapping is stated once here, and it is unusually simple: one cell is one
 * metre, so cell `(cx, cy, cz)` is exactly the unit box
 *
 *     x in [-(cx + 1), -cx]   y in [cz, cz + 1]   z in [-(cy + 1), -cy]
 *
 * which falls straight out of `X = cx*100 + 50` and the protected compiler's
 * scene basis (`scene = [-X/100, Z/100, -Y/100]`). The editor transform tests
 * pin the app-side mapping and the WASM artifact tests pin the compiler side.
 *
 * The consequence worth remembering: the grid runs *negative* along the scene's
 * X and Z, so cell indices increase as the scene coordinate decreases.
 */

// 中文：网格单元坐标与包围盒运算，场景坐标与 Unreal 坐标的唯一定义处。
import type { MapGrid } from "../data/mapGrid";

/** A grid index triple in the game's own axes: X, Y (horizontal), Z (height). */
export type Cell = [number, number, number];

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

// 中文：求包含场景点的单元。
/** The cell containing a scene-space point. */
export function cellAt(point: Vec3Like): Cell {
  return [Math.floor(-point.x), Math.floor(-point.z), Math.floor(point.y)];
}

// 中文：单元对齐 actor 的原点位置，位于单元底面而非中心。
/**
 * Where a cell-aligned actor's origin sits in the scene.
 *
 * Not the cell's centre: the cooked cubes put their origin on the bottom face
 * (`(-0.5, 0, -0.5)..(0.5, 1, 0.5)`), which is the same place the compact
 * transform's `Z = cz * 100` with no half-cell puts it.
 */
export function cellOrigin(cell: Cell): [number, number, number] {
  return [-(cell[0] + 0.5), cell[2], -(cell[1] + 0.5)];
}

/**
 * A scene point in the game's own axes, in metres (= cells).
 *
 * The inverse of the scene basis above: X and Y run along the ground, Z is the
 * height, and `Math.floor` of each component is the cell `cellAt` would name.
 * It is what a readout should show, because every other coordinate the editor
 * prints -- 格坐标, 建造限位, the hover cell -- is in these axes.
 */
// 中文：场景点转换为游戏轴（X/Y 水平、Z 高度），单位为米即格。
export function gameAxesOf(point: readonly [number, number, number]): [number, number, number] {
  // `+ 0` folds the -0 that negating a zero produces, so a readout never shows "-0.0".
  return [-point[0] + 0, -point[2] + 0, point[1] + 0];
}

/** The middle of the cell's volume, for outlines and camera focus. */
export function cellCentre(cell: Cell): [number, number, number] {
  return [-(cell[0] + 0.5), cell[2] + 0.5, -(cell[1] + 0.5)];
}

/** The Unreal centimetre location the compact transform decodes to. */
export function cellLocation(cell: Cell): [number, number, number] {
  return [cell[0] * 100 + 50, cell[1] * 100 + 50, cell[2] * 100];
}

/**
 * The cell an Unreal location sits in.
 *
 * Rounded rather than floored: this is asked of locations that came *from* a
 * cell, and floor would answer one lower for a value a hair below the boundary.
 */
export function cellFromLocation(location: readonly [number, number, number]): Cell {
  return [
    Math.round((location[0] - 50) / 100),
    Math.round((location[1] - 50) / 100),
    Math.round(location[2] / 100),
  ];
}

/** Whether a location is exactly what `cellLocation` would have produced. */
export function isCellAligned(location: readonly [number, number, number]): boolean {
  const cell = cellFromLocation(location);
  const exact = cellLocation(cell);
  return exact[0] === location[0] && exact[1] === location[1] && exact[2] === location[2];
}

export function cellsEqual(a: Cell, b: Cell): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/* -------------------------------------------------------------------------- *
 * Boxes of cells, which is what every region operation acts on.
 * -------------------------------------------------------------------------- */

// 中文：两端都含的单元矩形块，是所有区域操作的基本单位。
/**
 * A rectangular block of cells, inclusive at both ends.
 *
 * Inclusive because a box is spanned by two cells a user pointed at, and "from
 * this block to that one" has to contain both of them. A single cell is the box
 * whose corners are equal, so one code path covers a click and a drag.
 */
export interface CellBox {
  min: Cell;
  max: Cell;
}

/** The box spanned by two corners, in either order. */
export function cellBox(a: Cell, b: Cell): CellBox {
  return {
    min: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])],
    max: [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])],
  };
}

export function boxSize(box: CellBox): [number, number, number] {
  return [box.max[0] - box.min[0] + 1, box.max[1] - box.min[1] + 1, box.max[2] - box.min[2] + 1];
}

export function boxVolume(box: CellBox): number {
  const [x, y, z] = boxSize(box);
  return x * y * z;
}

export function boxContains(box: CellBox, cell: Cell): boolean {
  return cell[0] >= box.min[0] && cell[0] <= box.max[0]
    && cell[1] >= box.min[1] && cell[1] <= box.max[1]
    && cell[2] >= box.min[2] && cell[2] <= box.max[2];
}

export function boxesEqual(a: CellBox, b: CellBox): boolean {
  return cellsEqual(a.min, b.min) && cellsEqual(a.max, b.max);
}

// 中文：把盒子裁剪到地图内，完全越界时返回 null。
/**
 * The part of a box the map can actually hold, or null when none of it can.
 *
 * A single placement outside the map is refused rather than moved, because
 * there is one cell and nobody pointed at a different one. A box is clipped
 * instead: dragging a floor out past the edge of the map means "as much floor
 * as fits", and refusing the whole thing over one stray column would be worse
 * than obeying the part that was legal.
 */
export function clipBox(box: CellBox, grid: MapGrid): CellBox | null {
  const min: Cell = [Math.max(0, box.min[0]), Math.max(0, box.min[1]), Math.max(0, box.min[2])];
  const max: Cell = [
    Math.min(grid.x - 1, box.max[0]),
    Math.min(grid.y - 1, box.max[1]),
    Math.min(grid.z - 1, box.max[2]),
  ];
  return min.every((axis, index) => axis <= max[index]) ? { min, max } : null;
}

// 中文：判断单元是否位于盒子表面而非内部。
/**
 * Whether a cell is on the box's boundary rather than buried inside it.
 *
 * Axes only one cell thick do not make every cell a boundary: a flat 3 x 3
 * region is a ring with an empty centre, just as a 3 x 3 x 3 region is a shell.
 */
export function onBoxShell(box: CellBox, cell: Cell): boolean {
  const extendedAxes = [0, 1, 2].filter((axis) => box.min[axis] < box.max[axis]);
  return extendedAxes.length === 0 || extendedAxes.some((axis) => (
    cell[axis] === box.min[axis] || cell[axis] === box.max[axis]
  ));
}

// 中文：逐单元遍历盒子，避免为大规模填充分配数组。
/**
 * Walk a box, one cell at a time.
 *
 * A callback rather than a returned array: a fill over a whole floor is tens of
 * thousands of cells, and most of them are decided and forgotten immediately.
 */
export function forEachCell(box: CellBox, visit: (cell: Cell) => void): void {
  for (let x = box.min[0]; x <= box.max[0]; x += 1) {
    for (let y = box.min[1]; y <= box.max[1]; y += 1) {
      for (let z = box.min[2]; z <= box.max[2]; z += 1) visit([x, y, z]);
    }
  }
}

// 中文：盒子的场景空间角点，供渲染轮廓使用。
/**
 * The scene-space corners of a cell box, for anything that has to draw it.
 *
 * The grid runs negative along the scene's X and Z, so the box's *max* cell
 * supplies the scene minimum on those two axes. Getting that backwards draws an
 * outline one cell off in each direction, which reads as a wobble rather than
 * as an error, so it is stated once here.
 */
export function boxBounds(box: CellBox): { min: [number, number, number]; max: [number, number, number] } {
  return {
    min: [-(box.max[0] + 1), box.min[2], -(box.max[1] + 1)],
    // Subtracted from zero rather than negated: `-0` is a real and distinct
    // value in JavaScript, and cell 0 is a perfectly ordinary cell to draw.
    max: [0 - box.min[0], box.max[2] + 1, 0 - box.min[1]],
  };
}

// 中文：把单元压成整数键，用作占用表索引。
export function cellKey(cell: Cell): number {
  // Packed rather than joined: this keys an occupancy map with one entry per
  // placed block, and on the sample map that is ninety thousand strings.
  return (cell[0] * 512 + cell[1]) * 512 + cell[2];
}

export function withinGrid(cell: Cell, grid: MapGrid): boolean {
  return cell[0] >= 0 && cell[0] < grid.x && cell[1] >= 0 && cell[1] < grid.y && cell[2] >= 0 && cell[2] < grid.z;
}

export function clampCell(cell: Cell, grid: MapGrid): Cell {
  const clamp = (value: number, limit: number) => Math.min(limit - 1, Math.max(0, Math.round(value)));
  return [clamp(cell[0], grid.x), clamp(cell[1], grid.y), clamp(cell[2], grid.z)];
}

export function offsetCell(cell: Cell, delta: Cell): Cell {
  return [cell[0] + delta[0], cell[1] + delta[1], cell[2] + delta[2]];
}

// 中文：沿法线偏移半格，避免面平面上 floor 的二义性。
/**
 * The cell a ray hit belongs to, on either side of the surface it struck.
 *
 * A hit lands exactly on a face plane, where `Math.floor` is a coin toss
 * between the two cells that share it, so the point is nudged half a cell along
 * the surface normal first: outwards to place a block against the face, inwards
 * to name the block that was hit. Half a cell rather than an epsilon because
 * the answer then does not depend on how thin the struck geometry is -- a
 * quarter-metre panel and a full cube both resolve to the cell they occupy.
 */
export function cellFromHit(point: Vec3Like, normal: Vec3Like, side: "adjacent" | "hit"): Cell {
  const step = side === "adjacent" ? 0.5 : -0.5;
  return cellAt({
    x: point.x + normal.x * step,
    y: point.y + normal.y * step,
    z: point.z + normal.z * step,
  });
}
