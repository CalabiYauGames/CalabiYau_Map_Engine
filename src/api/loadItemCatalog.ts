// 中文：加载 items-v1.json，构建物品、可染色列表与自定义参数查找表。
import { requestJson } from "./client";
import { failureFrom, invalid, isAbort, loaded, REVALIDATE, versionMismatch, type ArtifactResult } from "./artifact";
import type { ItemAttribute, ItemCatalog, ItemCatalogEntry } from "./contracts";
import type { ItemParamTable } from "../data/compileInWorker";

export const ITEM_CATALOG_URL = "/artifacts/items-v1.json";
const ITEM_CATALOG_SCHEMA = 6;

// 中文：物品表的 transformMode 只允许 1、2、3。
function isTransformMode(value: unknown): value is ItemCatalogEntry["transformMode"] {
  return value === 1 || value === 2 || value === 3;
}

// 中文：按 ItemID 查找物品及其可染色标记、默认参数与属性。
export interface ItemLookup {
  byId: Map<number, ItemCatalogEntry>;
  paintableItemIds: number[];
  /**
   * The floats each item's record carries after its dye, for the writer.
   *
   * Only items that have custom defaults are in here, so a missing ItemID means
   * "the dye is the whole array", which is the truth for every other item and
   * the safe answer for a catalog that failed to load.
   */
  itemParams: ItemParamTable;
  /** The gameplay attributes an item's `customProperty` indexes into. */
  attributeById: Map<number, ItemAttribute>;
}

// 中文：把物品表整理成按 ID 查找的结构，并过滤非有限的默认参数。
export function buildItemLookup(catalog: ItemCatalog): ItemLookup {
  const byId = new Map<number, ItemCatalogEntry>();
  const itemParams: ItemParamTable = {};
  for (const item of catalog.items) {
    if (!Number.isInteger(item.id)) continue;
    byId.set(item.id, item);
    const defaults = item.customDefaults;
    // Every entry has to be a real number: a NaN reaching here would be written
    // into a record as a gameplay value nothing downstream can sanity-check.
    if (Array.isArray(defaults) && defaults.length > 0 && defaults.every((value) => Number.isFinite(value))) {
      itemParams[item.id] = [...defaults];
    }
  }
  return {
    byId,
    paintableItemIds: catalog.items.filter((item) => item.colorable).map((item) => item.id),
    itemParams,
    attributeById: new Map((catalog.attributes ?? []).map((attribute) => [attribute.id, attribute])),
  };
}

/**
 * Load the cooked UGC item table.
 *
 * The catalog is game data extracted from the paks, not map data, so a viewer
 * running without it is a supported configuration: it falls back to raw
 * ItemIDs and per-ItemID hues rather than failing the scene load.
 */
// 中文：加载物品表；缺失时回退到原始 ItemID 与按 ID 推导的颜色。
export async function loadItemCatalog(signal?: AbortSignal): Promise<ArtifactResult<ItemLookup>> {
  try {
    const catalog = await requestJson<ItemCatalog>(ITEM_CATALOG_URL, REVALIDATE, signal);
    if (catalog?.schemaVersion !== ITEM_CATALOG_SCHEMA) {
      return invalid(versionMismatch("物品表", catalog, ITEM_CATALOG_SCHEMA, "items"));
    }
    if (!Array.isArray(catalog.items)) {
      return invalid("物品表缺少 items 字段，请重新运行 python -m tools.map_baker items");
    }
    const invalidModeIndex = catalog.items.findIndex((item) => (
      !item || typeof item !== "object" || !isTransformMode(item.transformMode)
    ));
    if (invalidModeIndex >= 0) {
      const item = catalog.items[invalidModeIndex] as Partial<ItemCatalogEntry> | null;
      const itemLabel = Number.isInteger(item?.id) ? `物品 ${item?.id}` : `第 ${invalidModeIndex + 1} 项`;
      return invalid(`物品表${itemLabel}的 transformMode 无效，请重新运行 python -m tools.map_baker items`);
    }
    return loaded(buildItemLookup(catalog));
  } catch (error) {
    if (isAbort(error)) throw error;
    return failureFrom(error, "物品表");
  }
}
