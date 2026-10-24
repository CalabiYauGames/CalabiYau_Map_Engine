/**
 * Generator recommendations and fallback surfaces when baked assets are absent.
 * Actual dye masks, material multipliers and emission come from cooked metadata.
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

/** Recommendations only; all material values below are asset-free fallbacks. */
export const PAINT_BLOCK_DEFAULTS: PaintBlockDefaults[] = [
  { itemId: 1, fallbackName: "结构金属块", base: [...WHITE] as Rgb, mask: 1, recommended: true },
  { itemId: 121, fallbackName: "积雪块", base: [...WHITE] as Rgb, mask: 1, recommended: true },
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
 * Without assets, assume white, a full mask and no independent emission.
 */
// 中文：缺少材质数据时使用白色、全遮罩、零发光。
export const UNMEASURED_SURFACE: PaintBlockSurface = { base: [...WHITE] as Rgb, mask: 1 };

// 中文：取方块的默认表面；未知方块使用白色假定。
export function defaultSurfaceFor(itemId: number): PaintBlockSurface {
  const known = BY_ITEM_ID.get(itemId);
  return known ? { base: [...known.base] as Rgb, mask: known.mask } : { base: [...UNMEASURED_SURFACE.base] as Rgb, mask: UNMEASURED_SURFACE.mask };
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
