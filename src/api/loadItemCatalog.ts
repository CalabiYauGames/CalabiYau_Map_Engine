import { requestJson } from "./client";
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
export async function loadItemCatalog(signal?: AbortSignal): Promise<ItemLookup | null> {
  try {
    const catalog = await requestJson<ItemCatalog>(ITEM_CATALOG_URL, undefined, signal);
    if (catalog?.schemaVersion !== 1 || !Array.isArray(catalog.items)) return null;
    return buildItemLookup(catalog);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    return null;
  }
}
