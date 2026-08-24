import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditorActor } from "../editor/actors";
import {
  MapOptimizationDialog,
  type MapOptimizationDialogProps,
} from "../ui/tools/MapOptimizationDialog";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

function block(id: number, cell: [number, number, number], itemId = 1): EditorActor {
  return {
    id,
    actorId: id + 100,
    itemId,
    color: null,
    params: [],
    transform: { mode: 1, cell, rotationIndex: id & 3 },
  };
}

function mount(overrides: Partial<MapOptimizationDialogProps> = {}) {
  const holder = document.body.appendChild(document.createElement("div"));
  const root = createRoot(holder);
  roots.push(root);
  const props: MapOptimizationDialogProps = {
    open: true,
    kind: "deduplicate",
    actors: [block(1, [2, 2, 2], 10), block(2, [2, 2, 2], 11), block(3, [9, 9, 9], 12)],
    selectedIds: [1, 2],
    itemNames: new Map([[10, "红方块"], [11, "蓝方块"]]),
    busy: false,
    onClose: vi.fn(),
    onApply: vi.fn(() => true),
    ...overrides,
  };
  act(() => root.render(createElement(MapOptimizationDialog, props)));
  return { holder, props };
}

function click(element: Element | null): void {
  if (!element) throw new Error("missing element");
  act(() => (element as HTMLElement).click());
}

function button(holder: HTMLElement, text: string): HTMLButtonElement {
  const found = [...holder.querySelectorAll("button")].find((candidate) => candidate.textContent?.includes(text));
  if (!found) throw new Error(`missing button: ${text}`);
  return found;
}

function itemButton(holder: HTMLElement, itemId: number): HTMLButtonElement {
  const id = [...holder.querySelectorAll<HTMLElement>(".palette-row-id")]
    .find((candidate) => candidate.textContent === String(itemId));
  const found = id?.closest<HTMLButtonElement>("button");
  if (!found) throw new Error(`missing ItemID ${itemId}`);
  return found;
}

function helpButton(holder: HTMLElement, name: string): HTMLButtonElement {
  const found = [...holder.querySelectorAll<HTMLButtonElement>(".context-help-trigger")]
    .find((candidate) => candidate.getAttribute("aria-label")?.includes(name));
  if (!found) throw new Error(`missing help button: ${name}`);
  return found;
}

function setValue(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  const prototype = element instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  if (!setter) throw new Error("missing native value setter");
  act(() => {
    setter.call(element, value);
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}

function press(element: HTMLElement, key: string): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true });
  act(() => element.dispatchEvent(event));
  return event;
}

async function settleScan(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
  });
}

afterEach(() => {
  while (roots.length) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
});

describe("map optimization dialog", () => {
  it("keeps setting details behind compact contextual help rows", () => {
    const { holder } = mount({ kind: "model" });
    const settingRows = [...holder.querySelectorAll<HTMLElement>(".map-optimization-setting-row")];

    expect(settingRows).toHaveLength(2);
    expect(settingRows.every((row) => !row.classList.contains("setting-row--stacked"))).toBe(true);
    expect(holder.querySelectorAll(".map-optimization-context-help")).toHaveLength(2);
    expect(holder.textContent).not.toContain("抽空会删除封闭模型内部的方块");
    expect(holder.textContent).not.toContain("此设置不会改变视口中的选择");

    const scopeHelp = helpButton(holder, "检测范围");
    const wrapper = scopeHelp.closest<HTMLElement>(".context-help");
    if (!wrapper) throw new Error("missing scope help wrapper");
    act(() => wrapper.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    expect(holder.querySelector('[role="tooltip"]')?.textContent).toContain("不会改变视口中的选择");
  });

  it("closes open contextual help before closing the optimization dialog", () => {
    const onClose = vi.fn();
    const { holder } = mount({ kind: "model", onClose });
    const modeHelp = helpButton(holder, "模型处理模式");

    click(modeHelp);
    expect(holder.querySelector('[role="tooltip"]')?.textContent).toContain("抽空会删除封闭模型内部的方块");
    expect(modeHelp.closest(".context-help")?.getAttribute("data-context-help-open")).toBe("true");

    press(modeHelp, "Escape");
    expect(holder.querySelector('[role="tooltip"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    press(modeHelp, "Escape");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("paints a scan state before finding overlaps and applies one chosen keeper per group", async () => {
    const onApply = vi.fn(() => true);
    const onClose = vi.fn();
    const { holder } = mount({ onApply, onClose });

    expect(holder.querySelector('[data-map-optimization="deduplicate"]')).not.toBeNull();
    expect(button(holder, "选区 (2)").getAttribute("aria-checked")).toBe("true");
    expect(holder.textContent).toContain("正在扫描重叠方块");
    expect(button(holder, "正在扫描").disabled).toBe(true);

    await settleScan();

    expect(holder.textContent).toContain("命中 1 组");
    expect(holder.textContent).toContain("红方块");
    expect(holder.textContent).toContain("蓝方块");

    const keeper = holder.querySelector<HTMLSelectElement>(".map-optimization-keeper");
    if (!keeper) throw new Error("missing keeper select");
    setValue(keeper, "2");
    click(button(holder, "删除 1 个方块"));

    expect(onApply).toHaveBeenCalledWith([1], "方块重叠去重");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("updates overlap results for only-list and whole-map controls", async () => {
    const { holder } = mount({ selectedIds: [] });
    expect(button(holder, "全图 (3)").getAttribute("aria-checked")).toBe("true");
    expect(button(holder, "选区 (0)").disabled).toBe(true);

    click(button(holder, "仅名单"));
    click(itemButton(holder, 10));
    expect(holder.querySelector(".map-optimization-item-count")?.textContent).toContain("1 个");
    expect(holder.textContent).toContain("正在扫描重叠方块");
    await settleScan();
    expect(holder.textContent).toContain("没有找到符合当前筛选条件");

    click(itemButton(holder, 11));
    await settleScan();
    expect(holder.textContent).toContain("命中 1 组");

    click(itemButton(holder, 10));
    await settleScan();
    expect(holder.textContent).toContain("没有找到符合当前筛选条件");
  });

  it("uses a rectangular region as the current selection", async () => {
    const actors = [
      block(1, [2, 2, 2], 10),
      block(2, [2, 2, 2], 11),
      block(3, [8, 8, 8], 10),
      block(4, [8, 8, 8], 11),
    ];
    const onApply = vi.fn(() => true);
    const { holder } = mount({
      actors,
      selectedIds: [],
      regionBox: { min: [0, 0, 0], max: [4, 4, 4] },
      onApply,
    });

    expect(button(holder, "选区 (2)").getAttribute("aria-checked")).toBe("true");
    await settleScan();
    click(button(holder, "删除 1 个方块"));
    expect(onApply).toHaveBeenCalledWith([2], "方块重叠去重");
  });

  it("keeps a linked member but still deletes an ordinary actor in the same cell", async () => {
    const onApply = vi.fn(() => true);
    const { holder } = mount({ protectedIds: [2], onApply });

    await settleScan();
    expect(holder.textContent).toContain("已保留 1 个功能套件链接成员");
    expect(holder.querySelector(".map-optimization-keeper")).toBeNull();
    const kept = [...holder.querySelectorAll(".map-optimization-actors .is-kept")];
    expect(kept).toHaveLength(1);
    expect(kept[0].textContent).toContain("记录ID 2");

    click(button(holder, "删除 1 个方块"));
    expect(onApply).toHaveBeenCalledWith([1], "方块重叠去重");
  });

  it("previews a model hollow and applies its history label", async () => {
    const actors: EditorActor[] = [];
    let id = 1;
    for (let x = 0; x < 3; x += 1) {
      for (let y = 0; y < 3; y += 1) {
        for (let z = 0; z < 3; z += 1) actors.push(block(id++, [x, y, z]));
      }
    }
    const onApply = vi.fn(() => true);
    const { holder } = mount({ kind: "model", actors, selectedIds: [], onApply });

    expect(holder.textContent).toContain("正在扫描模型结构");
    await settleScan();
    expect(holder.textContent).toContain("将删除");
    expect(holder.textContent).toContain("1 个方块");
    click(button(holder, "删除 1 个方块"));

    expect(onApply).toHaveBeenCalledWith([14], "模型抽空");
  });

  it("uses arrow keys with wrapping and keeps one filter radio in the tab order", () => {
    const { holder } = mount();
    const group = holder.querySelector<HTMLElement>(".map-optimization-filter [role=\"radiogroup\"]");
    if (!group) throw new Error("missing filter radiogroup");
    const only = button(group, "仅名单");
    const exclude = button(group, "非名单");

    expect(exclude.getAttribute("aria-checked")).toBe("true");
    expect(exclude.tabIndex).toBe(0);
    expect(only.tabIndex).toBe(-1);

    exclude.focus();
    expect(press(exclude, "ArrowLeft").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(only);
    expect(only.getAttribute("aria-checked")).toBe("true");
    expect(only.tabIndex).toBe(0);
    expect(exclude.tabIndex).toBe(-1);

    press(only, "ArrowLeft");
    expect(document.activeElement).toBe(exclude);
    expect(exclude.getAttribute("aria-checked")).toBe("true");
    press(exclude, "ArrowUp");
    expect(document.activeElement).toBe(only);
    press(only, "ArrowDown");
    expect(document.activeElement).toBe(exclude);
    press(exclude, "ArrowRight");
    expect(document.activeElement).toBe(only);
  });

  it("supports Home and End and leaves a disabled scope radio out of roving focus", () => {
    const { holder } = mount({ selectedIds: [] });
    const filterGroup = holder.querySelector<HTMLElement>(".map-optimization-filter [role=\"radiogroup\"]");
    if (!filterGroup) throw new Error("missing filter radiogroup");
    const only = button(filterGroup, "仅名单");
    const exclude = button(filterGroup, "非名单");

    exclude.focus();
    press(exclude, "Home");
    expect(document.activeElement).toBe(only);
    expect(only.getAttribute("aria-checked")).toBe("true");
    press(only, "End");
    expect(document.activeElement).toBe(exclude);
    expect(exclude.getAttribute("aria-checked")).toBe("true");

    const scopeGroup = holder.querySelector<HTMLElement>(".map-optimization-scope [role=\"radiogroup\"]");
    if (!scopeGroup) throw new Error("missing scope radiogroup");
    const selection = button(scopeGroup, "选区 (0)");
    const all = button(scopeGroup, "全图 (3)");
    expect(selection.disabled).toBe(true);
    expect(selection.tabIndex).toBe(-1);
    expect(all.tabIndex).toBe(0);

    all.focus();
    press(all, "ArrowLeft");
    expect(document.activeElement).toBe(all);
    expect(all.getAttribute("aria-checked")).toBe("true");
  });
});
