/**
 * Full-size mode: a picture of an exact stated size, out of scaled plates.
 *
 * Grid mode is one cube per pixel, so a picture's resolution and its physical
 * size are the same number and a 128 cell map caps both. Full-size mode breaks
 * them apart. You say how big the picture is in metres and, separately, how
 * many tiles it is made of; each tile is a 斜板 scaled to `size / resolution`,
 * and the tiles butt up against each other to cover the stated area exactly.
 *
 * Twelve metres at 120 tiles gives 10 cm pixels -- ten times the detail the
 * grid can hold in the same wall. Twelve metres at 12 tiles gives back exactly
 * what grid mode would have built, only as plates.
 */

import {
  CENTIMETRES_PER_CELL,
  PLATE_AIM,
  PLATE_ITEM_ID,
  PLATE_THICKNESS,
  plateCentre,
  plateScale,
  plateSpan,
  type Vec3,
} from "./plate";
import type { MapGrid } from "./paintBlocks";
import type { PaintCandidate, ToneMapping } from "./paintFormula";
import { solvePixels, type BoundsCheck, type Orientation, type PlanStats } from "./planImage";

// 中文：图片转地图（全尺寸斜板模式）——分辨率和成品尺寸可以分开设定。

/**
 * The most tiles one picture may hold.
 *
 * A 512x512 picture is a quarter of a million actors and an 18 MB file -- three
 * times the largest real map seen. Past that the game, not this tool, is the
 * thing that will fail, so it is refused here where the number is still on
 * screen and easy to lower.
 */
export const MAX_PLATES = 262_144;

/** Above this the picture is legal but slow to build, load and edit. */
export const PLATE_WARNING_THRESHOLD = 65_536;

// 中文：全尺寸模式的输入：像素、分辨、成品尺寸与锚点。
export interface PlatePlanRequest {
  pixels: Uint8ClampedArray;
  /** Tile counts: the picture's resolution, independent of its size. */
  width: number;
  height: number;
  /** The blocks a tile may be made of; normally just the plate. */
  palette: readonly PaintCandidate[];
  orientation: Orientation;
  /** Anchor corner in grid cells, the same units grid mode aims with. */
  origin: { x: number; y: number; z: number };
  /** The finished picture's size in cells (metres). May be fractional. */
  size: { width: number; height: number };
  flipHorizontal: boolean;
  mapping: ToneMapping;
  grid: MapGrid;
  alphaThreshold: number;
}

// 中文：斜板方案输出：位置、共享缩放/旋转与预览。
export interface PlatePlan {
  kind: "plates";
  /** UE centimetre centres, three per plate. */
  positions: Float32Array;
  colors: Float32Array;
  itemIds: Uint16Array;
  /** Shared UE scale; every tile is the same size by construction. */
  scale: Vec3;
  /** Shared UE rotation in degrees. */
  rotation: Vec3;
  preview: Uint8ClampedArray<ArrayBuffer>;
  previewWidth: number;
  previewHeight: number;
  stats: PlanStats;
  /** One tile's size in metres, for display. */
  tile: { width: number; height: number };
}

/**
 * Whether a picture of this size fits at this origin.
 *
 * Continuous rather than per cell: a full-size picture is measured in metres
 * and may start or end part way through a cell, so the test is against the
 * map's real extent (`cells` metres per axis) rather than an integer index.
 */
// 中文：连续坐标下的边界检查，允许起点/终点落在格子内部。
export function checkPlateBounds(
  orientation: Orientation,
  size: { width: number; height: number },
  origin: { x: number; y: number; z: number },
  grid: MapGrid,
): BoundsCheck {
  const span = plateSpan(orientation, size.width, size.height);
  const axes: [keyof MapGrid, string][] = [["x", "X"], ["y", "Y"], ["z", "Z"]];
  if (!(size.width > 0) || !(size.height > 0)) return { ok: false, message: "画面尺寸必须大于 0。", span };
  for (const [axis, label] of axes) {
    const start = origin[axis];
    if (!Number.isFinite(start) || start < 0) return { ok: false, message: `${label} 起点必须是不小于 0 的数值。`, span };
    if (start + span[axis] > grid[axis] + 1e-6) {
      return {
        ok: false,
        message: `超出地图边界：${label} 需要 ${start.toFixed(2)} – ${(start + span[axis]).toFixed(2)} 格，地图只有 0 – ${grid[axis]}。`,
        span,
      };
    }
  }
  return { ok: true, message: "", span };
}

/** The largest picture, in cells, that still fits at this origin. */
// 中文：当前锚点下可用的最大成品尺寸（格）。
export function maxPlateCanvas(
  orientation: Orientation,
  origin: { x: number; y: number; z: number },
  grid: MapGrid,
): { width: number; height: number } {
  const room = { x: grid.x - origin.x, y: grid.y - origin.y, z: grid.z - origin.z };
  if (orientation === "wall-xz") return { width: Math.max(0, room.x), height: Math.max(0, room.z) };
  if (orientation === "wall-yz") return { width: Math.max(0, room.y), height: Math.max(0, room.z) };
  return { width: Math.max(0, room.x), height: Math.max(0, room.y) };
}

/**
 * Lay the picture out as scaled plates.
 *
 * Tile centres are computed from the tile index rather than accumulated, so the
 * last column lands exactly on the stated edge instead of a hundred additions'
 * worth of float drift short of it.
 */
// 中文：将图片铺为等比缩放的斜板，块心由索引直接计算以避免误差累积。
export function planImagePlates(request: PlatePlanRequest): PlatePlan {
  const { width, height, orientation, origin, size } = request;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error("分辨率必须是不小于 1 的整数。");
  }
  const bounds = checkPlateBounds(orientation, size, origin, request.grid);
  if (!bounds.ok) throw new Error(bounds.message);
  const total = width * height;
  if (total > MAX_PLATES) {
    throw new Error(`分辨率 ${width} × ${height} 需要 ${total.toLocaleString()} 块斜板，超过上限 ${MAX_PLATES.toLocaleString()}。`);
  }

  const tile = { width: size.width / width, height: size.height / height };
  const positions = new Float32Array(total * 3);
  const colors = new Float32Array(total * 3);
  const itemIds = new Uint16Array(total);
  let plates = 0;

  const { preview, stats } = solvePixels(request, (column, row, input, itemId) => {
    // Row 0 is the image's top row and v counts upwards from the anchor.
    const u = (column + 0.5) * tile.width;
    const v = (height - 1 - row + 0.5) * tile.height;
    const centre = plateCentre(orientation, origin, u, v, PLATE_THICKNESS);
    positions[plates * 3] = centre[0];
    positions[plates * 3 + 1] = centre[1];
    positions[plates * 3 + 2] = centre[2];
    colors[plates * 3] = input[0];
    colors[plates * 3 + 1] = input[1];
    colors[plates * 3 + 2] = input[2];
    itemIds[plates] = itemId;
    plates += 1;
  });

  return {
    kind: "plates",
    positions: positions.slice(0, plates * 3),
    colors: colors.slice(0, plates * 3),
    itemIds: itemIds.slice(0, plates),
    scale: plateScale(orientation, tile.width, tile.height),
    rotation: [...PLATE_AIM[orientation].rotation] as Vec3,
    preview,
    previewWidth: width,
    previewHeight: height,
    stats,
    tile,
  };
}

/**
 * The resolution that reproduces the source image pixel for pixel.
 *
 * Shrunk proportionally if that would blow the plate budget, so the answer is
 * always buildable. This is the sensible default: a full-size picture exists to
 * carry more detail than the grid can, and the source's own pixels are exactly
 * how much detail there is to carry.
 */
// 中文：图片原始像素对应的分辨率；超预算时按比例缩小。
export function resolutionForImage(
  imageWidth: number,
  imageHeight: number,
  maxTiles = MAX_PLATES,
): { width: number; height: number } {
  if (imageWidth < 1 || imageHeight < 1) return { width: 1, height: 1 };
  const shrink = Math.min(1, Math.sqrt(maxTiles / (imageWidth * imageHeight)));
  return {
    width: Math.max(1, Math.floor(imageWidth * shrink)),
    height: Math.max(1, Math.floor(imageHeight * shrink)),
  };
}

export { CENTIMETRES_PER_CELL, PLATE_ITEM_ID, PLATE_THICKNESS };
