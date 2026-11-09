import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ToolsPanel } from "../ui/ToolsPanel";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

function mount(overrides: Partial<React.ComponentProps<typeof ToolsPanel>> = {}) {
  const holder = document.body.appendChild(document.createElement("div"));
  const root = createRoot(holder);
  roots.push(root);
  const props: React.ComponentProps<typeof ToolsPanel> = {
    width: 240,
    busy: false,
    hasScene: true,
    librariesMissing: null,
    onWidthChange: vi.fn(),
    onOpenImageToMap: vi.fn(),
    onOpenTextToModel: vi.fn(),
    onOpenModelToBlocks: vi.fn(),
    onOpenDeduplicate: vi.fn(),
    onOpenModelOptimization: vi.fn(),
    ...overrides,
  };
  act(() => root.render(createElement(ToolsPanel, props)));
  return { holder, props };
}

function helpButton(holder: HTMLElement, name: string): HTMLButtonElement {
  const button = [...holder.querySelectorAll<HTMLButtonElement>(".context-help-trigger")]
    .find((candidate) => candidate.getAttribute("aria-label")?.includes(name));
  if (!button) throw new Error(`missing help button for ${name}`);
  return button;
}

afterEach(() => {
  while (roots.length) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
  vi.clearAllMocks();
});

describe("tools panel contextual help", () => {
  it("keeps long descriptions hidden in the compact default layout", () => {
    const { holder } = mount();

    expect(holder.textContent).toContain("图片转地图画");
    expect(holder.textContent).toContain("文字转模型");
    expect(holder.textContent).toContain("模型调优");
    expect(holder.textContent).not.toContain("把一张图片铺成一面染色方块墙");
    expect(holder.textContent).not.toContain("把一行文字逐像素铺成染色方块");
    expect(holder.textContent).not.toContain("抽空模型内部方块");
    expect(holder.querySelectorAll(".tool-card")).toHaveLength(5);
    expect(holder.querySelectorAll(".context-help-trigger")).toHaveLength(5);
  });

  it("shows help on hover and keyboard focus without flickering over its tooltip", () => {
    const { holder } = mount();
    const button = helpButton(holder, "图片转地图画");
    const help = button.closest<HTMLElement>(".context-help");
    if (!help) throw new Error("missing help wrapper");

    act(() => help.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body })));
    const tooltip = holder.querySelector<HTMLElement>('[role="tooltip"]');
    expect(tooltip?.textContent).toContain("把一张图片铺成一面染色方块墙");
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(button.getAttribute("aria-describedby")).toBe(tooltip?.id);

    act(() => button.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: tooltip })));
    expect(holder.querySelector('[role="tooltip"]')).not.toBeNull();

    act(() => help.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
    expect(holder.querySelector('[role="tooltip"]')).toBeNull();

    act(() => button.focus());
    expect(holder.querySelector('[role="tooltip"]')?.textContent).toContain("图片转地图画");
  });

  it("pins help by click on touch and closes it with Escape or an outside press", () => {
    const { holder } = mount();
    const button = helpButton(holder, "模型调优");

    act(() => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(holder.querySelector('[role="tooltip"]')?.textContent).toContain("抽空模型内部方块");

    act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(holder.querySelector('[role="tooltip"]')).toBeNull();

    act(() => button.click());
    act(() => document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps tool launch separate from help and help available for blocked tools", () => {
    const { holder, props } = mount({ hasScene: false });
    const toolButton = [...holder.querySelectorAll<HTMLButtonElement>(".tool-card-button")]
      .find((candidate) => candidate.textContent?.includes("图片转地图画"));
    const blockedTool = [...holder.querySelectorAll<HTMLButtonElement>(".tool-card-button")]
      .find((candidate) => candidate.textContent?.includes("模型调优"));
    if (!toolButton || !blockedTool) throw new Error("missing tool buttons");

    act(() => helpButton(holder, "图片转地图画").click());
    expect(props.onOpenImageToMap).not.toHaveBeenCalled();
    act(() => toolButton.click());
    expect(props.onOpenImageToMap).toHaveBeenCalledOnce();

    expect(blockedTool.disabled).toBe(true);
    const blockedHelp = helpButton(holder, "模型调优");
    act(() => blockedHelp.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    act(() => blockedHelp.click());
    expect(holder.querySelector('[role="tooltip"]')?.textContent).toContain("抽空模型内部方块");
  });
});
