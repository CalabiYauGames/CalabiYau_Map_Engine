/**
 * The block a voxel becomes, and where to put it.
 *
 * A picture is made of 斜板 because it wants to be thin; a model is made of
 * cubes because it wants to be solid. The cube (`SM_TileType0`, item 1) is the
 * one item whose geometry the grid itself is defined by, so its placement maths
 * is the placement maths of the whole map:
 *
 *     X  -0.5 .. +0.5   one metre, centred on the origin
 *     Y  -0.5 .. +0.5   one metre, centred on the origin
 *     Z   0   .. +1     one metre, growing upwards from the origin
 *
 * Note the asymmetry: the origin sits at the centre of the *bottom* face, not
 * at the centre of the block. That is the same fact the compact transform
 * records -- `X = cell * 100 + 50` on the two horizontal axes and `Z = cell *
 * 100` with no half-cell on the vertical one -- and it is why a scaled block
 * grows upwards rather than about its middle.
 *
 * Because the cube is exactly one metre on a side at scale 1, an Unreal scale
 * is read directly as a size in metres, exactly as it is for the plate.
 */

import { CENTIMETRES_PER_CELL } from "../imageMap/plate";

// 中文：体素立方体的几何与落位：原点在底面中心，因此缩放只向上生长。

/** ItemID of 结构金属块 / `SM_TileType0`, the plain full-cell cube. */
export const CUBE_ITEM_ID = 1;

export type Vec3 = [number, number, number];

/** The cube's local extents in Unreal metres at scale 1. */
export const CUBE_LOCAL_EXTENTS = {
  x: [-0.5, 0.5] as const,
  y: [-0.5, 0.5] as const,
  z: [0, 1] as const,
};

/**
 * How far a value may miss a whole cell and still count as being on one.
 *
 * Box corners are accumulated as `origin + index * voxelSize`, so a voxel size
 * of 0.1 lands on 2.9999999999999996 rather than 3. The tolerance is far above
 * that noise and far below any offset a user could have meant.
 */
export const GRID_EPSILON = 1e-6;

/**
 * The Unreal location, in centimetres, of a box covering `[min, min + size)`.
 *
 * Horizontally that is the box's centre; vertically it is its floor, because
 * the mesh grows upwards from its origin rather than about it.
 */
// 中文：覆盖盒在 UE 中的厘米坐标：水平取中心，垂直取底面。
export function boxLocation(min: Vec3, size: Vec3): Vec3 {
  return [
    (min[0] + size[0] / 2) * CENTIMETRES_PER_CELL,
    (min[1] + size[1] / 2) * CENTIMETRES_PER_CELL,
    min[2] * CENTIMETRES_PER_CELL,
  ];
}

/** The Unreal scale for a box of this size in metres -- the size unchanged. */
// 中文：盒子尺寸直接作为 UE 缩放值（1 缩放 = 1 米）。
export function boxScale(size: Vec3): Vec3 {
  return [size[0], size[1], size[2]];
}

/**
 * The grid cell this box is, or null when it is not a plain one.
 *
 * A box that happens to be a single unit cube sitting on the lattice is exactly
 * what the compact mode 1 record describes, and writing it that way costs 38
 * bytes instead of 67 and produces the same record the game writes when a
 * player places a block by hand. Everything else -- anything stretched, or
 * anything at a sub-metre voxel size -- has to be a mode 2 record.
 */
// 中文：单位整格盒可写成更紧凑的 mode 1 记录，否则返回 null。
export function gridCellFor(min: Vec3, size: Vec3): Vec3 | null {
  const cell: Vec3 = [0, 0, 0];
  for (let axis = 0; axis < 3; axis += 1) {
    if (Math.abs(size[axis] - 1) > GRID_EPSILON) return null;
    const rounded = Math.round(min[axis]);
    if (Math.abs(min[axis] - rounded) > GRID_EPSILON) return null;
    if (rounded < 0 || rounded > 0xffff) return null;
    cell[axis] = rounded;
  }
  return cell;
}

export { CENTIMETRES_PER_CELL };
