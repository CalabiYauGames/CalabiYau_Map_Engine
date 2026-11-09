/**
 * Turn a resampled image into the blocks that reproduce it.
 *
 * Pure and DOM-free so it can be tested directly: the browser-only work of
 * decoding and resizing a file lives in `sampleImage.ts`, and everything about
 * the `.data` envelope lives in the protected pack. What is left here is the
 * decision made once per pixel -- where the block goes, what dye it gets, and
 * whether the answer was honest or the nearest available lie.
 */

import {
  cellsForMapSize,
  gridForMapSize,
  type MapGrid,
  type PaintBlockDefaults,
} from "./paintBlocks";
import {
  applyPaint,
  solveBest,
  unionReachableRange,
  type PaintCandidate,
  type Rgb,
  type ToneMapping,
} from "./paintFormula";

// 中文：图片转地图（逐格方块模式）——按像素求解方块与染料并生成方案。

/**
 * Which plane the picture occupies.
 *
 * The names are the world axes the two image dimensions run along, ordered
 * columns-then-rows. Both wall orientations put image rows on Z so the picture
 * stands up; the floor lays it flat, which is what a minimap wants.
 */
// 中文：图片占用平面：两侧墙或地面，名称即两条图像轴对应的世界轴。
export type Orientation = "wall-xz" | "wall-yz" | "floor-xy";

// 中文：图片所在平面的名称与方向说明。
export const ORIENTATION_LABELS: Record<Orientation, string> = {
  "wall-xz": "立面（横向沿 X，高度沿 Z）",
  "wall-yz": "立面（横向沿 Y，高度沿 Z）",
  "floor-xy": "平铺（横向沿 X，纵向沿 Y）",
};

// 中文：一次图片转方块的输入参数。
export interface PlanRequest {
  /** Straight RGBA bytes, `width * height * 4`, already resampled to size. */
  pixels: Uint8ClampedArray;
  width: number;
  height: number;
  /**
   * The blocks a pixel may be made of, in preference order.
   *
   * One entry is the ordinary case: every pixel is that block and only its dye
   * varies. More than one turns on per-pixel selection, where each pixel takes
   * whichever block reproduces it most closely.
   */
  palette: readonly PaintCandidate[];
  orientation: Orientation;
  /** Grid index of the picture's anchor: bottom-left for a wall, min corner flat. */
  origin: { x: number; y: number; z: number };
  /** Mirror the columns, for a wall meant to be read from the other side. */
  flipHorizontal: boolean;
  mapping: ToneMapping;
  /** The target map's buildable grid; anything outside it is rejected. */
  grid: MapGrid;
  /** Pixels at or below this alpha place no block at all. */
  alphaThreshold: number;
}

// 中文：求解统计：用块数、透明像素、裁剪数、误差与颜色分布。
export interface PlanStats {
  /** Blocks the plan places. */
  blocks: number;
  /** Pixels skipped for being transparent. */
  transparent: number;
  /** Blocks whose colour had to be clamped into the block's reachable range. */
  clipped: number;
  /** Mean absolute per-channel error between the picture and the result, 0-255. */
  meanError: number;
  /** Worst single-channel error, 0-255. */
  maxError: number;
  /** The band the palette as a whole can reach, 0-255. */
  reachable: [number, number];
  /** How many blocks of each item the plan uses, most-used first. */
  mix: { itemId: number; count: number }[];
}

// 中文：逐格方案的输出：格子、染料、物品 ID 与预览图像。
export interface ImageMapPlan {
  kind: "blocks";
  cells: Uint16Array;
  colors: Float32Array;
  itemIds: Uint16Array;
  rotation: number;
  /**
   * What the wall will look like in game, as RGBA for a preview canvas.
   *
   * Pinned to a plain `ArrayBuffer` rather than the default `ArrayBufferLike`
   * so it can be handed straight to `ImageData`, which rejects a view that
   * might be over shared memory.
   */
  preview: Uint8ClampedArray<ArrayBuffer>;
  /** The preview's dimensions, which are the canvas size in blocks. */
  previewWidth: number;
  previewHeight: number;
  stats: PlanStats;
}

// 中文：图幅尺寸与锚点的边界检查结果。
export interface BoundsCheck {
  ok: boolean;
  /** Human-readable reason, in the UI's language; empty when `ok`. */
  message: string;
  /** Per-axis span the picture would occupy, for the caller to display. */
  span: { x: number; y: number; z: number };
}

/** The world span a picture of this size covers, by orientation. */
// 中文：按朝向计算图片占据的世界尺寸（格）。
export function planSpan(orientation: Orientation, width: number, height: number): { x: number; y: number; z: number } {
  if (orientation === "wall-xz") return { x: width, y: 1, z: height };
  if (orientation === "wall-yz") return { x: 1, y: width, z: height };
  return { x: width, y: height, z: 1 };
}

/**
 * Whether a picture of this size fits at this origin.
 *
 * Checked per axis rather than against one limit: the build height is a fixed
 * 128 while the footprint follows the map size, so a 256-wide map is not a
 * 256-tall one and a picture that fits lying down may not fit standing up.
 *
 * Checked before any pixel work: a canvas that cannot be placed is a mistake to
 * report while the user is still editing the number, not after a full solve.
 */
// 中文：逐轴检查图片能否放在指定锚点，并给出错误文案。
export function checkBounds(
  orientation: Orientation,
  width: number,
  height: number,
  origin: { x: number; y: number; z: number },
  grid: MapGrid,
): BoundsCheck {
  const span = planSpan(orientation, width, height);
  const axes: [keyof MapGrid, string][] = [["x", "X"], ["y", "Y"], ["z", "Z"]];
  if (width < 1 || height < 1) return { ok: false, message: "画布尺寸至少为 1 × 1。", span };
  for (const [axis, label] of axes) {
    const start = origin[axis];
    if (!Number.isInteger(start) || start < 0) return { ok: false, message: `${label} 起点必须是不小于 0 的整数。`, span };
    if (start + span[axis] > grid[axis]) {
      return {
        ok: false,
        message: `超出地图边界：${label} 需要 ${start} – ${start + span[axis] - 1} 格，地图只有 0 – ${grid[axis] - 1}。`,
        span,
      };
    }
  }
  return { ok: true, message: "", span };
}

/** The largest canvas that still fits at this origin, per axis. */
// 中文：当前锚点下各轴可用的最大画布尺寸。
export function maxCanvas(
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
 * Where one pixel lands in the grid.
 *
 * Image row 0 is the top row, and both wall orientations count Z upwards from
 * the origin, so rows are flipped: without it every picture would be built
 * upside down.
 */
export function cellFor(
  orientation: Orientation,
  origin: { x: number; y: number; z: number },
  column: number,
  row: number,
  height: number,
): [number, number, number] {
  const up = height - 1 - row;
  if (orientation === "wall-xz") return [origin.x + column, origin.y, origin.z + up];
  if (orientation === "wall-yz") return [origin.x, origin.y + column, origin.z + up];
  return [origin.x + column, origin.y + up, origin.z];
}

/**
 * Solve every pixel of the picture, handing each placed one to `place`.
 *
 * The colour half of both modes: which block a pixel should be, what it should
 * be dyed, whether it was reproduced or merely approached, and what the wall
 * will look like. Where the result physically goes is the caller's business,
 * which is the only thing the grid and the full-size modes disagree about.
 *
 * `place` receives the image column already mirrored, so a caller maps it
 * straight to a position without repeating the flip.
 */
// 中文：逐像素求解，把每个已放置像素交给 place 回调。
export function solvePixels(
  request: Pick<PlanRequest, "pixels" | "width" | "height" | "palette" | "mapping" | "flipHorizontal" | "alphaThreshold">,
  place: (column: number, row: number, input: Rgb, itemId: number) => void,
): { preview: Uint8ClampedArray<ArrayBuffer>; stats: PlanStats } {
  const { pixels, width, height, palette, mapping } = request;
  if (pixels.length < width * height * 4) throw new Error("image data is smaller than its declared size");
  if (palette.length === 0) throw new Error("至少要选择一种方块。");
  const preview = new Uint8ClampedArray(width * height * 4);
  const reachable = unionReachableRange(palette);
  // The unpainted block, shown wherever the picture is transparent.
  const bare = applyPaint(palette[0].surface, [1, 1, 1]);
  const counts = new Map<number, number>();

  let blocks = 0;
  let transparent = 0;
  let clipped = 0;
  let errorSum = 0;
  let maxError = 0;

  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const at = (row * width + column) * 4;
      if (pixels[at + 3] <= request.alphaThreshold) {
        transparent += 1;
        preview[at] = bare[0];
        preview[at + 1] = bare[1];
        preview[at + 2] = bare[2];
        preview[at + 3] = 0;
        continue;
      }
      const target: Rgb = [pixels[at], pixels[at + 1], pixels[at + 2]];
      const solved = solveBest(palette, target, mapping, reachable);
      place(request.flipHorizontal ? width - 1 - column : column, row, solved.input, solved.itemId);
      counts.set(solved.itemId, (counts.get(solved.itemId) ?? 0) + 1);
      blocks += 1;

      preview[at] = solved.rendered[0];
      preview[at + 1] = solved.rendered[1];
      preview[at + 2] = solved.rendered[2];
      preview[at + 3] = 255;
      if (solved.clipped) clipped += 1;
      for (let channel = 0; channel < 3; channel += 1) {
        const error = Math.abs(solved.rendered[channel] - target[channel]);
        errorSum += error;
        if (error > maxError) maxError = error;
      }
    }
  }

  return {
    preview,
    stats: {
      blocks,
      transparent,
      clipped,
      meanError: blocks === 0 ? 0 : errorSum / (blocks * 3),
      maxError,
      reachable,
      mix: [...counts].map(([itemId, count]) => ({ itemId, count })).sort((a, b) => b.count - a.count || a.itemId - b.itemId),
    },
  };
}

/**
 * Solve every pixel of the picture onto the metre grid, one cube per pixel.
 *
 * Allocation is sized for the whole image and trimmed once at the end rather
 * than grown per block: a transparent-heavy PNG would otherwise reallocate
 * thousands of times, and the worst case here is a single 16k-element copy.
 */
// 中文：逐格模式主入口：输出每个像素一个立方体的方案。
export function planImageMap(request: PlanRequest): ImageMapPlan {
  const { width, height, orientation, origin } = request;
  const bounds = checkBounds(orientation, width, height, origin, request.grid);
  if (!bounds.ok) throw new Error(bounds.message);

  const total = width * height;
  const cells = new Uint16Array(total * 3);
  const colors = new Float32Array(total * 3);
  const itemIds = new Uint16Array(total);
  let blocks = 0;

  const { preview, stats } = solvePixels(request, (column, row, input, itemId) => {
    const [x, y, z] = cellFor(orientation, origin, column, row, height);
    cells[blocks * 3] = x;
    cells[blocks * 3 + 1] = y;
    cells[blocks * 3 + 2] = z;
    colors[blocks * 3] = input[0];
    colors[blocks * 3 + 1] = input[1];
    colors[blocks * 3 + 2] = input[2];
    itemIds[blocks] = itemId;
    blocks += 1;
  });

  return {
    kind: "blocks",
    cells: cells.slice(0, blocks * 3),
    colors: colors.slice(0, blocks * 3),
    itemIds: itemIds.slice(0, blocks),
    rotation: 0,
    preview,
    previewWidth: width,
    previewHeight: height,
    stats,
  };
}

/** Fit `width x height` into a box while keeping the aspect ratio, at least 1x1. */
// 中文：按宽高比缩放到给定框内，最小 1×1。
export function fitAspect(width: number, height: number, maxWidth: number, maxHeight: number): { width: number; height: number } {
  if (width <= 0 || height <= 0 || maxWidth <= 0 || maxHeight <= 0) return { width: 1, height: 1 };
  const scale = Math.min(maxWidth / width, maxHeight / height, 1);
  return {
    width: Math.max(1, Math.min(maxWidth, Math.round(width * scale))),
    height: Math.max(1, Math.min(maxHeight, Math.round(height * scale))),
  };
}

export type { MapGrid, PaintBlockDefaults };
export { cellsForMapSize, gridForMapSize };
