/**
 * Representative material samples from cooked texture averages and UGCBase
 * parameters. Diffuse samples are sRGB bytes; tint and emission are linear.
 * These authoring estimates do not include scene lighting or exposure.
 */

import type { AssetLookup, AssetPart } from "../../api/loadAssetMap";
import { clampByte, linearToSrgbByte, srgbByteToLinear, type PaintBlockSurface, type Rgb } from "./paintFormula";

// 中文：从烘焙贴图推导每个方块自身的基色，供涂装求解使用。

/** Solid first, then cut-out, then see-through: how much a part *is* the block. */
const MODE_RANK: Record<AssetPart["mode"], number> = {
  opaque: 0,
  masked: 1,
  translucent: 2,
  additive: 3,
};

/**
 * The part whose colour is the block's colour.
 *
 * An item is a prefab and can draw several pieces -- a door with a glowing
 * panel, a checkpoint with a translucent volume around it. The one a builder
 * means by "the block" is the solid one, and among equals the first, because
 * the asset map lists parts in the Blueprint's own order and the body comes
 * before its decorations. A part whose texture ships no average is skipped
 * rather than defaulted: no answer is better than the wrong one here.
 */
// 中文：从部件的多个零件中挑出代表方块本体颜色的那一个。
export function representativePart(
  parts: readonly AssetPart[],
  averageByPath: ReadonlyMap<string, Rgb>,
): AssetPart | null {
  let best: AssetPart | null = null;
  for (const part of parts) {
    if (!part.diffuse || !averageByPath.has(part.diffuse)) continue;
    if (best === null || MODE_RANK[part.mode] < MODE_RANK[best.mode]) best = part;
  }
  return best;
}

/** Apply a part's linear tint to its sRGB texture sample. */
// 中文：单部件基色 = 贴图均色 × 自身色调。
export function partBaseColor(part: AssetPart, average: Rgb): Rgb {
  return [
    clampByte(linearToSrgbByte(srgbByteToLinear(average[0]) * part.tint[0])),
    clampByte(linearToSrgbByte(srgbByteToLinear(average[1]) * part.tint[1])),
    clampByte(linearToSrgbByte(srgbByteToLinear(average[2]) * part.tint[2])),
  ];
}

/**
 * Every ItemID whose own colour is known, from the two baked artifacts.
 *
 * Empty when either is missing, which is the same state the app has always
 * supported: the paint model then falls back to its shipped table, and says so.
 */
// 中文：汇总所有已知 ItemID 的基色；缺少烘焙资源时返回空表。
export function blockBaseColors(
  assets: AssetLookup | null,
  averageByPath: ReadonlyMap<string, Rgb> | null,
): Map<number, Rgb> {
  const bases = new Map<number, Rgb>();
  if (!assets || !averageByPath) return bases;
  for (const [itemId, parts] of assets.partsByItemId) {
    const part = representativePart(parts, averageByPath);
    if (!part) continue;
    bases.set(itemId, partBaseColor(part, averageByPath.get(part.diffuse)!));
  }
  return bases;
}

/** Representative material samples for the image/model authoring solve. */
export function blockMaterialSurfaces(
  assets: AssetLookup | null,
  averageByPath: ReadonlyMap<string, Rgb> | null,
  averageAlphaByPath: ReadonlyMap<string, number> = new Map(),
): Map<number, PaintBlockSurface> {
  const surfaces = new Map<number, PaintBlockSurface>();
  if (!assets || !averageByPath) return surfaces;
  for (const [itemId, parts] of assets.partsByItemId) {
    const part = representativePart(parts, averageByPath);
    if (!part) continue;
    const average = averageByPath.get(part.diffuse)!;
    const ugc = part.ugcBase;
    if (!ugc) {
      surfaces.set(itemId, { base: partBaseColor(part, average), mask: 1 });
      continue;
    }
    const alpha = averageAlphaByPath.get(part.diffuse) ?? 1;
    const selection = ugc.selectionColor;
    const emissive = [0, 1, 2].map((channel) => {
      const emission = ugc.emissive
        ? alpha * (1 + ugc.emissive.color[3] * (srgbByteToLinear(average[channel]) - 1))
          * ugc.emissive.intensity * ugc.emissive.color[channel]
        : 0;
      return Math.max(0, ugc.emissive
        ? emission + selection[3] * (selection[channel] - emission)
        : selection[channel] * selection[3]);
    }) as Rgb;
    surfaces.set(itemId, {
      base: [...average] as Rgb,
      mask: averageAlphaByPath.get(part.orm) ?? 1,
      tint: [...ugc.dyeColor] as Rgb,
      emissive,
    });
  }
  return surfaces;
}
