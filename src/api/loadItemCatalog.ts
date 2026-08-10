import { requestJson } from "./client";
import { failureFrom, invalid, isAbort, loaded, REVALIDATE, versionMismatch, type ArtifactResult } from "./artifact";
import type { ItemCatalog, ItemCatalogEntry } from "./contracts";

export const ITEM_CATALOG_URL = "/artifacts/items-v1.json";

export interface ItemLookup {
  byId: Map<number, ItemCatalogEntry>;
  paintableItemIds: number[];
}

export function buildItemLookup(catalog: ItemCatalog): ItemLookup {
  const byId = new Map<number, ItemCatalogEntry>();
  for (const item of catalog.items) {
    if (Number.isInteger(item.id)) byId.set(item.id, item);
  }
  return {
    byId,
    paintableItemIds: catalog.items.filter((item) => item.colorable).map((item) => item.id),
  };
}

/**
 * Load the cooked UGC item table.
 *
 * The catalog is game data extracted from the paks, not map data, so a viewer
 * running without it is a supported configuration: it falls back to raw
 * ItemIDs and per-ItemID hues rather than failing the scene load.
 */
export async function loadItemCatalog(signal?: AbortSignal): Promise<ArtifactResult<ItemLookup>> {
  try {
    const catalog = await requestJson<ItemCatalog>(ITEM_CATALOG_URL, REVALIDATE, signal);
    if (catalog?.schemaVersion !== 1) return invalid(versionMismatch("物品表", catalog, 1, "items"));
    if (!Array.isArray(catalog.items)) {
      return invalid("物品表缺少 items 字段，请重新运行 python -m tools.map_baker items");
    }
    return loaded(buildItemLookup(catalog));
  } catch (error) {
    if (isAbort(error)) throw error;
    return failureFrom(error, "物品表");
  }
}
