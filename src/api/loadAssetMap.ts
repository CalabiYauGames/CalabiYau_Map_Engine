import { requestJson } from "./client";
import type { AssetMap } from "./contracts";

export const ASSET_MAP_URL = "/artifacts/assets-v1.json";

/** The shared placeholder box, used for any item with no resolved geometry. */
export const PLACEHOLDER_ASSET_KEY = "";

/** One drawable piece of an item: its geometry, how it blends, what it samples. */
export interface AssetPart {
  assetKey: string;
  translucent: boolean;
  /** Diffuse object path, or "" when the part has no readable texture. */
  diffuse: string;
}

export interface AssetLookup {
  /**
   * The parts to draw per ItemID.
   *
   * An item is a prefab: a damage zone pairs an additive trigger volume with a
   * translucent emitter, so parts are kept separate rather than merged into one
   * geometry that could only carry a single blend mode. An empty list means the
   * item has no readable geometry and falls back to the placeholder box.
   */
  partsByItemId: Map<number, AssetPart[]>;
}

const TRANSLUCENT_BLEND_MODES = new Set(["BLEND_Translucent", "BLEND_Additive", "BLEND_AlphaComposite"]);

export function buildAssetLookup(map: AssetMap): AssetLookup {
  const partsByItemId = new Map<number, AssetPart[]>();
  for (const item of map.items) {
    if (!Number.isInteger(item.id)) continue;
    const parts = Array.isArray(item.parts) ? item.parts : [];
    partsByItemId.set(
      item.id,
      parts
        .filter((part) => typeof part?.assetKey === "string" && part.assetKey !== PLACEHOLDER_ASSET_KEY)
        .map((part) => ({
          assetKey: part.assetKey,
          translucent: TRANSLUCENT_BLEND_MODES.has(part.blendMode),
          diffuse: typeof part.diffuse === "string" ? part.diffuse : "",
        })),
    );
  }
  return { partsByItemId };
}

/**
 * Load the ItemID to asset map.
 *
 * Geometry keys are derived once in `tools/ugc_asset_map` and published rather
 * than recomputed here: the baked library is keyed by the same strings, and two
 * independent derivations would be free to drift apart.
 *
 * Like the item catalog this is extracted game data, so a viewer without it is
 * supported: every item then falls back to the placeholder box. It must never
 * fail a scene load.
 */
export async function loadAssetMap(signal?: AbortSignal): Promise<AssetLookup | null> {
  try {
    const map = await requestJson<AssetMap>(ASSET_MAP_URL, undefined, signal);
    if (map?.schemaVersion !== 2 || !Array.isArray(map.items)) return null;
    return buildAssetLookup(map);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    return null;
  }
}
