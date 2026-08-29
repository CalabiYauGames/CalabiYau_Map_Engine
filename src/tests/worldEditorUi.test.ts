import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityBar } from "../ui/ActivityBar";
import { EditorPanel } from "../ui/EditorPanel";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

describe("world editor information architecture", () => {
  it("uses one accessible name and leaves mode switching to the top toolbar", () => {
    const holder = document.body.appendChild(document.createElement("div"));
    root = createRoot(holder);
    act(() => root?.render(createElement(Fragment, null,
      createElement(ActivityBar, {
        panelOpen: true,
        panelView: "edit",
        workspaceCount: 0,
        settingsOpen: false,
        editing: false,
        onShowPanel: vi.fn(),
        onToggleSettings: vi.fn(),
      }),
      createElement(EditorPanel, {
        width: 260,
        busy: false,
        hasScene: false,
        enabled: false,
        tool: "select",
        itemId: 1,
        recentItemIds: [],
        items: null,
        assets: null,
        icons: null,
        onWidthChange: vi.fn(),
        onToggleEnabled: vi.fn(),
        onItem: vi.fn(),
      }),
    )));

    const panel = holder.querySelector('aside[aria-label="世界编辑器"]');
    expect(panel?.querySelector(":scope > header")).toBeNull();
    expect(panel?.querySelector("h3")?.textContent).toBe("世界编辑器");
    expect(holder.querySelector('button[title^="隐藏世界编辑器"]')).not.toBeNull();
    expect(holder.textContent).not.toContain("进入编辑");
    expect(holder.textContent).not.toContain("退出编辑");
    expect(holder.querySelector('aside[aria-label="编辑器"]')).toBeNull();
  });

  it("places the palette in a third tab and follows the active edit tool", () => {
    const holder = document.body.appendChild(document.createElement("div"));
    root = createRoot(holder);
    const render = (tool: "select" | "place" | "paint") => act(() => root?.render(createElement(EditorPanel, {
      width: 260,
      busy: false,
      hasScene: true,
      enabled: true,
      tool,
      itemId: 1,
      recentItemIds: [],
      items: [],
      assets: null,
      icons: null,
      onWidthChange: vi.fn(),
      onToggleEnabled: vi.fn(),
      onItem: vi.fn(),
    })));
    render("select");

    const body = holder.querySelector(".editor-body");
    const previews = holder.querySelector(".project-previews");
    const history = holder.querySelector(".editor-history-panel");
    expect(body).not.toBeNull();
    expect(previews?.parentElement).toBe(body);
    expect(previews?.querySelector("h3")?.textContent).toBe("世界编辑器");
    expect(previews?.querySelectorAll('[role="tab"]')).toHaveLength(3);
    expect(previews?.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain("场景结构");

    render("place");
    expect(previews?.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain("放置物件");
    expect(previews?.querySelector('[role="tabpanel"][aria-label="放置物件"] .item-palette')).not.toBeNull();

    render("paint");
    expect(previews?.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain("场景结构");
    expect(holder.querySelector(".editor-placement-section")).toBeNull();
    expect(history).toBeNull();
  });
});
