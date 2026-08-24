import { act, createElement, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ItemCatalogEntry } from "../api/contracts";
import { ItemSelectionList } from "../ui/items/ItemSelectionList";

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

const ITEMS = [item(1, "结构金属块"), item(2, "木质模块"), item(3, "得分区", { category: "FunctionPrefab" })];

function itemButton(holder: HTMLElement, itemId: number): HTMLButtonElement {
  const id = [...holder.querySelectorAll<HTMLElement>(".palette-row-id")]
    .find((candidate) => candidate.textContent === String(itemId));
  const button = id?.closest<HTMLButtonElement>("button");
  if (!button) throw new Error(`missing item ${itemId}`);
  return button;
}

function mount(element: ReactElement): HTMLElement {
  const holder = document.body.appendChild(document.createElement("div"));
  const root = createRoot(holder);
  roots.push(root);
  act(() => root.render(element));
  return holder;
}

afterEach(() => {
  while (roots.length) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
});

describe("item selection list", () => {
  it("replaces the controlled value in single-selection mode", () => {
    const changes = vi.fn();
    function Harness() {
      const [selected, setSelected] = useState<number | null>(1);
      return createElement(ItemSelectionList, {
        selectionMode: "single",
        items: ITEMS,
        selectedItemId: selected,
        onSelect: (itemId: number) => {
          setSelected(itemId);
          changes(itemId);
        },
      });
    }
    const holder = mount(createElement(Harness));

    expect(itemButton(holder, 1).getAttribute("aria-pressed")).toBe("true");
    act(() => itemButton(holder, 2).click());
    expect(changes).toHaveBeenCalledWith(2);
    expect(itemButton(holder, 1).getAttribute("aria-pressed")).toBe("false");
    expect(itemButton(holder, 2).getAttribute("aria-pressed")).toBe("true");
  });

  it("toggles a deduplicated controlled list in multiple-selection mode", () => {
    const changes = vi.fn();
    function Harness() {
      const [selected, setSelected] = useState<number[]>([77, 1, 1]);
      return createElement(ItemSelectionList, {
        selectionMode: "multiple",
        items: ITEMS,
        recentItemIds: [3],
        selectedItemIds: selected,
        onSelectionChange: (itemIds: number[]) => {
          setSelected(itemIds);
          changes(itemIds);
        },
      });
    }
    const holder = mount(createElement(Harness));

    act(() => itemButton(holder, 3).click());
    expect(changes).toHaveBeenLastCalledWith([77, 1, 3]);
    expect(holder.querySelectorAll(".palette-row-selected")).toHaveLength(2);
    expect(holder.querySelector<HTMLButtonElement>(".palette-chip")?.getAttribute("aria-pressed")).toBe("true");

    act(() => itemButton(holder, 1).click());
    expect(changes).toHaveBeenLastCalledWith([77, 3]);
    expect(itemButton(holder, 1).getAttribute("aria-pressed")).toBe("false");
  });

  it("disables search, filters and selection without emitting changes", () => {
    const onSelectionChange = vi.fn();
    const holder = mount(createElement(ItemSelectionList, {
      selectionMode: "multiple",
      items: ITEMS,
      selectedItemIds: [],
      disabled: true,
      onSelectionChange,
    }));

    expect(holder.querySelector<HTMLInputElement>('input[aria-label="搜索物品"]')?.disabled).toBe(true);
    expect([...holder.querySelectorAll<HTMLButtonElement>("button")].every((button) => button.disabled)).toBe(true);
    act(() => itemButton(holder, 2).click());
    expect(onSelectionChange).not.toHaveBeenCalled();
  });
});
