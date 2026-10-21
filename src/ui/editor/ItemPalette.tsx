// 中文：放置工具的物件选择器，复用共享列表并过滤不可单独放置的项。
import { useMemo } from "react";
import type { ItemCatalogEntry } from "../../api/contracts";
import type { AssetLookup } from "../../api/loadAssetMap";
import type { IconLibrary } from "../../api/loadIconLibrary";
import { MOSA_SETTINGS_ITEM_ID } from "../../editor/actors";
import { ItemSelectionList } from "../items/ItemSelectionList";

interface ItemPaletteProps {
  items: ItemCatalogEntry[] | null;
  assets: AssetLookup | null;
  icons: IconLibrary | null;
  selectedItemId: number;
  recentItemIds: number[];
  onSelect(itemId: number): void;
}

/**
 * Which item the place tool writes.
 *
 * The shared selection list owns search, filters, recent items and catalog row
 * rendering. This wrapper supplies the placement-only policy: suite partners
 * with no display name cannot stand alone, and Item 999 belongs to the push-
 * tower settings panel rather than the build menu.
 */
export function ItemPalette(props: ItemPaletteProps) {
  const placeable = useMemo(
    // 中文：剔除推塔设置项（Item 999）与无显示名的套件配件。
    () => props.items?.filter((item) => (
      item.id !== MOSA_SETTINGS_ITEM_ID && item.name.trim().length > 0
    )) ?? null,
    [props.items],
  );

  return <ItemSelectionList
    selectionMode="single"
    items={placeable}
    assets={props.assets}
    icons={props.icons}
    selectedItemId={props.selectedItemId}
    recentItemIds={props.recentItemIds}
    className="item-palette"
    ariaLabel="可放置物品"
    unavailableMessage="物品表未加载，只能按 ItemID 放置。"
    showModelAvailability
    showLibraryNotes
    onSelect={props.onSelect}
  />;
}
