/**
 * Which blocks a picture can be painted on, and how much dye each one takes.
 *
 * `mask` (M in the paint formula) is a property of the block's material that
 * has to be measured per item: it is the fraction of the surface the dye can
 * reach. Fully dyeable blocks sit at 1; the snow cube is roughly 0.48, so
 * slightly over half of what you see is always its own colour. It lives in the
 * game's shader graph, which is not in the cooked data, so this table is the
 * only place it can come from.
 *
 * `base` -- the block's undyed colour -- is no longer one of those. It is the
 * average of the block's own diffuse, decoded from the 1x1 mip the cooker
 * shipped and joined to the ItemID in `blockBase.ts`, so the value below is
 * only the fallback for an app running without its baked libraries. White is
 * the honest fallback there: it is the assumption that the dye is the result,
 * which is wrong for every real block but is at least obvious.
 *
 * User edits to either number are persisted (see `state/paintBlockStore`), so
 * measurements accumulate instead of being retyped.
 */

import type { Mask, PaintBlockSurface, Rgb } from "./paintFormula";

// 中文：可涂装方块表——每个方块的染料遮罩 M、备选名与推荐标记。

// 中文：方块的涂装默认值及选择器需要的附加信息。
export interface PaintBlockDefaults extends PaintBlockSurface {
  itemId: number;
  /** Shown when the item catalog is missing; otherwise the catalog name wins. */
  fallbackName: string;
  /** Ranked first in the picker: known to be a plain, full-cell, dyeable block. */
  recommended: boolean;
  /** Override whether a fresh auto-pick pool includes this recommended block. */
  autoSelected?: boolean;
}

export const WHITE: Rgb = [255, 255, 255];

/** The block a fresh canvas starts on. */
export const DEFAULT_PAINT_ITEM_ID = 1;

/** Blocks whose mask has actually been measured; `base` is only a fallback. */
// 中文：已实测遮罩的方块；base 字段仅作为无烘焙资源时的回退。
export const PAINT_BLOCK_DEFAULTS: PaintBlockDefaults[] = [
  { itemId: 1, fallbackName: "结构金属块", base: [...WHITE] as Rgb, mask: 1, recommended: true },
  { itemId: 121, fallbackName: "积雪块", base: [...WHITE] as Rgb, mask: 0.48, recommended: true },
  { itemId: 4, fallbackName: "可贴墙模块", base: [...WHITE] as Rgb, mask: 1, recommended: true },
  { itemId: 29, fallbackName: "可贴墙金属模块", base: [...WHITE] as Rgb, mask: 1, recommended: true },
  { itemId: 63, fallbackName: "玻璃块", base: [...WHITE] as Rgb, mask: 1, recommended: true, autoSelected: false },
  { itemId: 11, fallbackName: "空气墙", base: [...WHITE] as Rgb, mask: 1, recommended: false },
];

const BY_ITEM_ID = new Map(PAINT_BLOCK_DEFAULTS.map((block) => [block.itemId, block]));
const KNOWN_FALLBACK_NAMES = new Map<number, string>([[7, "斜坡"]]);

/**
 * The surface to assume for an item nobody has measured.
 *
 * A full mask, so the formula reduces to the square-root curve over whatever
 * base colour the block turns out to have. That is the behaviour of the
 * ordinary building blocks, so it is the least surprising assumption -- and it
 * is visibly wrong on a block that keeps part of its own colour, which is the
 * point: it prompts a measurement rather than hiding one.
 */
// 中文：未实测方块的默认表面：全可染，因此公式退化为平方根曲线。
export const UNMEASURED_SURFACE: PaintBlockSurface = { base: [...WHITE] as Rgb, mask: 1 };

// 中文：取方块的默认表面；未知方块使用白色假定。
export function defaultSurfaceFor(itemId: number): PaintBlockSurface {
  const known = BY_ITEM_ID.get(itemId);
  return known ? { base: [...known.base] as Rgb, mask: known.mask } : { base: [...UNMEASURED_SURFACE.base] as Rgb, mask: UNMEASURED_SURFACE.mask };
}

/** Whether this block's mask M is a measurement rather than an assumption. */
export function isMeasured(itemId: number): boolean {
  return BY_ITEM_ID.has(itemId);
}

// 中文：推荐方块列表，供选择器优先展示。
export function recommendedItemIds(): number[] {
  return PAINT_BLOCK_DEFAULTS.filter((block) => block.recommended).map((block) => block.itemId);
}

/** Recommended blocks checked in a generator's auto-pick pool by default. */
// 中文：生成器自动选块池默认勾选的方块。
export function defaultAutoBlockItemIds(): number[] {
  return PAINT_BLOCK_DEFAULTS
    .filter((block) => block.autoSelected ?? block.recommended)
    .map((block) => block.itemId);
}

// 中文：目录缺失时使用的方块显示名。
export function fallbackNameFor(itemId: number): string {
  return BY_ITEM_ID.get(itemId)?.fallbackName ?? KNOWN_FALLBACK_NAMES.get(itemId) ?? `物品 ${itemId}`;
}

/**
 * Cells along X and Y for each `EUGCMapSizeByTile` value -- the footprint.
 *
 * Defined in `data/mapGrid` now that the editor places actors against the same
 * bounds, and re-exported here so the generators keep one import.
 */
export {
  MAP_SIZE_CELLS,
  FALLBACK_MAP_CELLS,
  MAP_HEIGHT_CELLS,
  MAP_SIZE_LABELS,
  cellsForMapSize,
  gridForMapSize,
  mapSizeLabel,
  type MapGrid,
} from "../../data/mapGrid";

/** The dyeable mask as a whole percentage, for display and for parsing back. */
// 中文：遮罩的百分数表示，用于界面展示与回解析。
export function maskPercent(mask: Mask): number {
  return Math.round(mask * 1000) / 10;
}
