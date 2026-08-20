import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ItemCatalogEntry } from "../api/contracts";
import { ItemPalette } from "../ui/editor/ItemPalette";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

function item(id: number, name: string, overrides: Partial<ItemCatalogEntry> = {}): ItemCatalogEntry {
  return {
    id,
    name,
    description: "",
    blueprint: `/Game/Item${id}.Item${id}`,
    category: "BaseAtom",
    colorable: false,
    order: id,
    maxCount: 0,
    unlockType: "DefaultUnlock",
    transformMode: 1,
    icon: "",
    customProperty: [],
    customDefaults: [],
    connectItemId: 0,
    childItemId: 0,
    paramScale: null,
    ...overrides,
  };
}

afterEach(() => {
  while (roots.length) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
});

describe("item palette", () => {
  it("filters player and official items while all keeps both visible", () => {
    const holder = document.body.appendChild(document.createElement("div"));
    const root = createRoot(holder);
    roots.push(root);

    act(() => root.render(createElement(ItemPalette, {
      items: [
        item(1, "玩家基础物品"),
        item(199, "防御塔", { category: "FunctionPrefab" }),
        item(200, "防御塔", { category: "FunctionPrefab", unlockType: "Official" }),
      ],
      assets: null,
      icons: null,
      selectedItemId: 1,
      recentItemIds: [199, 200],
      onSelect: vi.fn(),
    })));

    const visibleIds = () => Array.from(
      holder.querySelectorAll(".palette-row-id"),
      (node) => Number(node.textContent),
    );
    const recentIds = () => Array.from(
      holder.querySelectorAll(".palette-chip"),
      (node) => Number(node.getAttribute("title")?.match(/（(\d+)）$/)?.[1]),
    );
    const filterButton = (label: string) => Array.from(
      holder.querySelectorAll<HTMLButtonElement>(".palette-filters button"),
    ).find((button) => button.textContent === label) as HTMLButtonElement;

    expect(visibleIds()).toEqual([1, 199, 200]);
    expect(recentIds()).toEqual([199, 200]);

    act(() => filterButton("官方").click());
    expect(visibleIds()).toEqual([200]);
    expect(recentIds()).toEqual([200]);
    expect(filterButton("官方").getAttribute("aria-pressed")).toBe("true");

    act(() => filterButton("玩家").click());
    expect(visibleIds()).toEqual([1, 199]);
    expect(recentIds()).toEqual([199]);

    act(() => filterButton("全部").click());
    expect(visibleIds()).toEqual([1, 199, 200]);
    expect(recentIds()).toEqual([199, 200]);

    act(() => filterButton("功能件").click());
    expect(visibleIds()).toEqual([199, 200]);
    expect(filterButton("官方").getAttribute("aria-pressed")).toBe("false");
  });

  it("does not expose the named MOSA settings singleton as a placeable block", () => {
    const holder = document.body.appendChild(document.createElement("div"));
    const root = createRoot(holder);
    roots.push(root);
    const onSelect = vi.fn();

    act(() => root.render(createElement(ItemPalette, {
      items: [item(1, "基础方块"), item(999, "防御塔")],
      assets: null,
      icons: null,
      selectedItemId: 1,
      recentItemIds: [999],
      onSelect,
    })));

    expect(holder.textContent).toContain("基础方块");
    expect(holder.textContent).not.toContain("防御塔");
    expect(holder.textContent).not.toContain("999");
    expect(holder.querySelectorAll(".palette-row")).toHaveLength(1);
    expect(onSelect).not.toHaveBeenCalled();
  });
});
