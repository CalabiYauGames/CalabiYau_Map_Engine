/**
 * What a block's own colour is, read off the game's own textures.
 *
 * Paint in this game multiplies rather than replaces: a dyed block is its own
 * material seen through the dye, so the block's untinted colour is half of
 * every prediction the solver makes. Assuming white -- which is what this app
 * did until the base colours could be measured -- is assuming the dye *is* the
 * result, and the error is the block's own albedo: the structural block is
 * `(111, 111, 107)`, so a picture painted on it under that assumption comes out
 * at well under half the value it was solved for, and a picture on the brown
 * Ksmt wall comes out brown whatever it was solved for.
 *
 * The number itself is the 1x1 mip of the part's diffuse, decoded by the
 * texture baker: the cooker already averaged the whole image down to one texel,
 * and it lands in the same 0-255 display space the in-game colour picker and
 * the paint formula use.
 *
 * It is the block's *albedo*, not its appearance in a lit map -- the game will
 * light it, and this app cannot know by how much. So it carries the hue and the
 * relative brightness exactly and the absolute level only up to that unknown
 * factor, which is why the tone mapping is what decides how a picture is fitted
 * into it.
 */

import type { AssetLookup, AssetPart } from "../../api/loadAssetMap";
import { clampByte, type Rgb } from "./paintFormula";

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

/**
 * One part's colour: its texture's average, through its own tint.
 *
 * The tint is white on every lit material -- `loadAssetMap` refuses to read a
 * lit part's colour parameter, because in the game's graph it is not a base
 * colour -- so this only ever does anything for the unlit parts, where the
 * parameter is the output and the diffuse is what it scales.
 */
// 中文：单部件基色 = 贴图均色 × 自身色调。
export function partBaseColor(part: AssetPart, average: Rgb): Rgb {
  return [
    clampByte(average[0] * part.tint[0]),
    clampByte(average[1] * part.tint[1]),
    clampByte(average[2] * part.tint[2]),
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
