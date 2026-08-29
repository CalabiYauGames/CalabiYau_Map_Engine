import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PrefabStageBar } from "../ui/project/PrefabStageBar";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Root[] = [];

afterEach(() => {
  while (mounted.length) act(() => mounted.pop()?.unmount());
  document.body.replaceChildren();
});

function mountStageBar(props: Parameters<typeof PrefabStageBar>[0]): HTMLElement {
  const holder = document.body.appendChild(document.createElement("div"));
  const root = createRoot(holder);
  mounted.push(root);
  act(() => root.render(createElement(PrefabStageBar, props)));
  return holder;
}

describe("Prefab standalone stage bar", () => {
  it("presents UGCP drafts as directly savable independent edits", () => {
    const onCancel = vi.fn();
    const onSave = vi.fn();
    const holder = mountStageBar({
      name: "桥梁",
      dirty: true,
      mode: "preview",
      onSave,
      onCancel,
    });

    expect(holder.querySelector('[role="region"]')?.getAttribute("aria-label")).toBe("UGCP 预制件独立编辑");
    expect(holder.textContent).toContain("UGCP 独立编辑");
    expect(holder.textContent).toContain("有未保存修改");
    expect(holder.querySelector('[aria-label="应用预制件修改"]')).toBeNull();
    const save = holder.querySelector<HTMLButtonElement>('[aria-label="保存 UGCP 原文件"]');
    expect(save?.disabled).toBe(false);
    act(() => save?.click());
    expect(onSave).toHaveBeenCalledOnce();
    const close = holder.querySelector<HTMLButtonElement>('[aria-label="关闭 UGCP 独立编辑"]');
    act(() => close?.click());
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("keeps the apply and cancel commands for project Prefab editing", () => {
    const onApply = vi.fn();
    const holder = mountStageBar({
      name: "城门",
      dirty: true,
      mode: "edit",
      onApply,
      onCancel: vi.fn(),
    });

    const apply = holder.querySelector<HTMLButtonElement>('[aria-label="应用预制件修改"]');
    expect(apply?.disabled).toBe(false);
    act(() => apply?.click());
    expect(onApply).toHaveBeenCalledOnce();
    expect(holder.querySelector('[aria-label="取消预制件编辑"]')).not.toBeNull();
  });
});
