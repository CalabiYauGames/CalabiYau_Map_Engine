import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrushSettings, BrushTool } from "../editor/brush";
import { BrushSettingsSection } from "../ui/editor/BrushSettingsSection";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SETTINGS: BrushSettings = {
  shape: "square",
  dimension: "plane",
  size: 5,
  spacingMode: "edge",
  spacing: 2,
  continuous: true,
};

const roots: Root[] = [];

function mount(tool: BrushTool, overrides: Partial<Parameters<typeof BrushSettingsSection>[0]> = {}) {
  const holder = document.body.appendChild(document.createElement("div"));
  const root = createRoot(holder);
  const onSettings = vi.fn();
  const onPlacePolicy = vi.fn();
  roots.push(root);
  act(() => root.render(createElement(BrushSettingsSection, {
    tool,
    settings: SETTINGS,
    placePolicy: "replace",
    onSettings,
    onPlacePolicy,
    ...overrides,
  })));
  return { holder, onSettings, onPlacePolicy };
}

function button(holder: HTMLElement, label: string): HTMLButtonElement {
  const match = Array.from(holder.querySelectorAll("button"))
    .find((candidate) => candidate.textContent === label);
  if (!match) throw new Error(`missing button: ${label}`);
  return match;
}

function setRange(input: HTMLInputElement, value: number): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(input, String(value));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

afterEach(() => {
  while (roots.length) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
});

describe("editor brush controls", () => {
  it.each<BrushTool>(["place", "paint", "erase"])("shows the shared %s brush settings", (tool) => {
    const { holder } = mount(tool);

    expect(holder.querySelector("h3")?.textContent).toBe("笔刷");
    expect(button(holder, "方形").getAttribute("aria-pressed")).toBe("true");
    expect(button(holder, "平面").getAttribute("aria-pressed")).toBe("true");
    expect(button(holder, "外沿").getAttribute("aria-pressed")).toBe("true");
    expect(button(holder, "连续").getAttribute("aria-pressed")).toBe("true");
    expect(holder.querySelectorAll('input[type="range"]')).toHaveLength(2);
    expect(holder.querySelectorAll('input[type="number"]')).toHaveLength(2);
    expect(holder.textContent).toContain("大小");
    expect(holder.textContent).toContain("间距基准");
    expect(holder.textContent).toContain("间距");
    expect(holder.textContent).toContain("笔触");
    expect(holder.textContent?.includes("写入")).toBe(tool === "place");
  });

  it("uses map limits and accepts exact numeric size and spacing", () => {
    const { holder, onSettings } = mount("place", { maxSize: 127, maxSpacing: 128 });
    const ranges = holder.querySelectorAll<HTMLInputElement>('input[type="range"]');
    const numbers = holder.querySelectorAll<HTMLInputElement>('input[type="number"]');
    expect([...ranges].map((input) => input.max)).toEqual(["127", "128"]);
    expect([...numbers].map((input) => input.max)).toEqual(["127", "128"]);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    act(() => {
      numbers[0].focus();
      setter?.call(numbers[0], "63");
      numbers[0].dispatchEvent(new Event("input", { bubbles: true }));
      numbers[0].blur();
    });
    act(() => {
      numbers[1].focus();
      setter?.call(numbers[1], "100");
      numbers[1].dispatchEvent(new Event("input", { bubbles: true }));
      numbers[1].blur();
    });
    expect(onSettings).toHaveBeenCalledWith({ size: 63 });
    expect(onSettings).toHaveBeenCalledWith({ spacing: 100 });
  });

  it("reports shape, size, spacing, stroke and placement policy changes", () => {
    const { holder, onSettings, onPlacePolicy } = mount("place");
    const ranges = holder.querySelectorAll<HTMLInputElement>('input[type="range"]');

    act(() => button(holder, "圆形").click());
    act(() => button(holder, "立体").click());
    act(() => button(holder, "中心").click());
    setRange(ranges[0], 9);
    setRange(ranges[1], 4);
    act(() => button(holder, "单次").click());
    act(() => button(holder, "仅空格").click());

    expect(onSettings.mock.calls).toEqual([
      [{ shape: "circle" }],
      [{ dimension: "volume" }],
      [{ spacingMode: "center", spacing: 6 }],
      [{ size: 9 }],
      [{ spacing: 4 }],
      [{ continuous: false }],
    ]);
    expect(onPlacePolicy).toHaveBeenCalledOnce();
    expect(onPlacePolicy).toHaveBeenCalledWith("gaps");
  });

  it("adapts editable centre spacing when brush size changes", () => {
    const { holder, onSettings } = mount("paint", {
      settings: { ...SETTINGS, spacingMode: "center", spacing: 6 },
    });
    const ranges = holder.querySelectorAll<HTMLInputElement>('input[type="range"]');

    expect(button(holder, "中心").getAttribute("aria-pressed")).toBe("true");
    setRange(ranges[0], 9);
    expect(onSettings).toHaveBeenCalledWith({ size: 9, spacing: 10 });
    setRange(ranges[1], 3);
    expect(onSettings).toHaveBeenCalledWith({ spacing: 3 });
  });

  it("offers placement policy only to the place brush", () => {
    const place = mount("place");
    const paint = mount("paint");
    const erase = mount("erase");

    expect(button(place.holder, "覆盖").getAttribute("aria-pressed")).toBe("true");
    expect(place.holder.textContent).toContain("仅空格");
    expect(paint.holder.textContent).not.toContain("覆盖");
    expect(erase.holder.textContent).not.toContain("覆盖");
  });

  it("disables settings that do not affect the selected brush mode", () => {
    const point = mount("paint", {
      settings: { shape: "point", dimension: "plane", size: 9, spacingMode: "edge", spacing: 3, continuous: true },
    });
    const single = mount("erase", {
      settings: { shape: "circle", dimension: "volume", size: 7, spacingMode: "center", spacing: 4, continuous: false },
    });
    const pointRanges = point.holder.querySelectorAll<HTMLInputElement>('input[type="range"]');
    const singleRanges = single.holder.querySelectorAll<HTMLInputElement>('input[type="range"]');

    expect(pointRanges[0].disabled).toBe(true);
    expect(button(point.holder, "立体").disabled).toBe(true);
    expect(button(point.holder, "外沿").disabled).toBe(false);
    expect(pointRanges[0].value).toBe("9");
    expect(pointRanges[1].disabled).toBe(false);
    expect(singleRanges[0].disabled).toBe(false);
    expect(singleRanges[1].disabled).toBe(true);
    expect(singleRanges[1].value).toBe("4");
    expect(button(single.holder, "中心").disabled).toBe(true);
  });

  it("presents the effective single-point brush for constrained items", () => {
    const onSettings = vi.fn();
    const { holder } = mount("place", {
      settings: { shape: "circle", dimension: "volume", size: 11, spacingMode: "center", spacing: 6, continuous: true },
      constrained: true,
      onSettings,
    });
    const ranges = Array.from(holder.querySelectorAll<HTMLInputElement>('input[type="range"]'));
    const brushButtons = ["单点", "方形", "圆形", "平面", "立体", "外沿", "中心", "连续", "单次"]
      .map((label) => button(holder, label));

    expect(button(holder, "单点").getAttribute("aria-pressed")).toBe("true");
    expect(button(holder, "圆形").getAttribute("aria-pressed")).toBe("false");
    expect(button(holder, "单次").getAttribute("aria-pressed")).toBe("true");
    expect(button(holder, "平面").getAttribute("aria-pressed")).toBe("true");
    expect(button(holder, "外沿").getAttribute("aria-pressed")).toBe("true");
    expect(ranges[0].value).toBe("1");
    expect(ranges[1].value).toBe("1");
    expect(ranges.every((range) => range.disabled)).toBe(true);
    expect(brushButtons.every((control) => control.disabled)).toBe(true);
    expect(button(holder, "覆盖").disabled).toBe(false);
    expect(holder.textContent).toContain("套件物品仅支持单点放置");

    act(() => button(holder, "圆形").click());
    setRange(ranges[0], 7);
    expect(onSettings).not.toHaveBeenCalled();
  });
});
