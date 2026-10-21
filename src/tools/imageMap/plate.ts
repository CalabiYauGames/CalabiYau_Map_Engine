/**
 * The plate a full-size picture is built from, and how to aim it.
 *
 * A block picture is stuck to the metre grid: one cube, one pixel, so a 128
 * cell map caps the picture at 128 pixels across no matter how big the wall is
 * meant to be. The 斜板 (`SM_PlaneType`, item 7) is the way out. It is the one
 * common item the game writes with a full float transform, so it can be scaled
 * to any size at all -- the sample map uses it at 1x1x2, 1x1x√2, 1x1x√5 -- and
 * a picture made of scaled plates has its resolution decoupled from its size.
 *
 * Measured from the baked mesh (`mesh-v1/assets.glb`), converted back out of
 * the viewer's coordinates into Unreal's, the plate at scale 1 occupies:
 *
 *     X  -0.25 .. 0     a quarter-metre thick, growing towards -X
 *     Y  -0.5  .. +0.5  one metre, centred on the origin
 *     Z  -0.5  .. +0.5  one metre, centred on the origin
 *
 * So its origin sits in the middle of a 1x1 m face, and scale is read directly
 * in metres: scale Y 0.1 makes a plate 10 cm wide. That is the whole trick.
 */

import type { Orientation } from "./planImage";

// 中文：斜板（物品 7）的几何与朝阳——让图片分辨率与其尺寸解耦。

/** ItemID of 斜板 / `SM_PlaneType`. Its geometry is what this module encodes. */
export const PLATE_ITEM_ID = 7;

/** Plate thickness in metres at scale 1, along its own local X. */
export const PLATE_THICKNESS = 0.25;

/** The plate's local extents in Unreal metres at scale 1. */
export const PLATE_LOCAL_EXTENTS = {
  x: [-PLATE_THICKNESS, 0] as const,
  y: [-0.5, 0.5] as const,
  z: [-0.5, 0.5] as const,
};

export const CENTIMETRES_PER_CELL = 100;

export type Vec3 = [number, number, number];

/**
 * How a plate is aimed and scaled for one picture orientation.
 *
 * `rotation` is Unreal's (pitch, yaw, roll) in degrees. The scale axes say
 * which slot of the UE scale vector carries the picture's own width and height,
 * because rotating the plate also moves which local axis points along which
 * world axis:
 *
 *   wall-yz   (0,  0, 0)  local Y -> +Y (width), local Z -> +Z (height)
 *   wall-xz   (0, 90, 0)  local Y -> -X (width), local Z -> +Z (height)
 *   floor-xy  (90, 0, 0)  local Y -> +Y (rows),  local Z -> -X (columns)
 *
 * The two face axes are centred on the origin, so a sign flip only mirrors a
 * tile onto itself and never moves the picture. Thickness always grows towards
 * the negative of whichever world axis the plate is thin along, which is what
 * puts the picture's visible face flush with its stated bounds.
 */
// 中文：每种朝向下的旋转角与缩放轴映射。
export interface PlateAim {
  rotation: Vec3;
  /** Index into the UE scale vector that carries the picture's width. */
  widthAxis: 0 | 1 | 2;
  /** Index into the UE scale vector that carries the picture's height. */
  heightAxis: 0 | 1 | 2;
  /** Index into the UE scale vector that carries the plate's thickness. */
  thicknessAxis: 0 | 1 | 2;
}

// 中文：三种图片朝向的旋转与缩放轴槽位。
export const PLATE_AIM: Record<Orientation, PlateAim> = {
  "wall-yz": { rotation: [0, 0, 0], widthAxis: 1, heightAxis: 2, thicknessAxis: 0 },
  "wall-xz": { rotation: [0, 90, 0], widthAxis: 1, heightAxis: 2, thicknessAxis: 0 },
  // Pitched flat, the plate's local Z is what runs along world X, so the
  // picture's columns and rows land on the opposite scale slots.
  "floor-xy": { rotation: [90, 0, 0], widthAxis: 2, heightAxis: 1, thicknessAxis: 0 },
};

/**
 * The UE scale vector for one tile of a picture.
 *
 * `width` and `height` are the tile's size in metres; because the plate's face
 * is 1x1 m at scale 1, they are the scale factors unchanged.
 */
// 中文：单个瓦片的 UE 缩放向量；面尺寸直接等于缩放值。
export function plateScale(orientation: Orientation, width: number, height: number, thickness = 1): Vec3 {
  const aim = PLATE_AIM[orientation];
  const scale: Vec3 = [1, 1, 1];
  scale[aim.widthAxis] = width;
  scale[aim.heightAxis] = height;
  scale[aim.thicknessAxis] = thickness;
  return scale;
}

/**
 * Where one tile's centre goes, in Unreal centimetres.
 *
 * `originCell` is the picture's anchor corner in grid cells -- the same units
 * the block mode uses, so the two modes can be aimed at the same spot -- and
 * `u`/`v` are the tile's centre offsets in metres from that corner, along the
 * picture's own width and height. Which world axes those are must agree with
 * `plateScale`, or a picture would be laid out along one pair of axes and
 * stretched along another.
 */
// 中文：单个瓦片中心的 UE 厘米坐标；与 plateScale 的轴向必须一致。
export function plateCentre(
  orientation: Orientation,
  originCell: { x: number; y: number; z: number },
  u: number,
  v: number,
  depth: number,
): Vec3 {
  const cm = CENTIMETRES_PER_CELL;
  const x = originCell.x * cm;
  const y = originCell.y * cm;
  const z = originCell.z * cm;
  if (orientation === "wall-xz") return [x + u * cm, y + depth * cm, z + v * cm];
  if (orientation === "wall-yz") return [x + depth * cm, y + u * cm, z + v * cm];
  return [x + u * cm, y + v * cm, z + depth * cm];
}

/** The world-space span, in cells, a picture of this size covers. */
// 中文：图片在世界中占据的尺寸（格），含板厚。
export function plateSpan(orientation: Orientation, width: number, height: number): { x: number; y: number; z: number } {
  const thickness = PLATE_THICKNESS;
  if (orientation === "wall-xz") return { x: width, y: thickness, z: height };
  if (orientation === "wall-yz") return { x: thickness, y: width, z: height };
  return { x: width, y: height, z: thickness };
}
