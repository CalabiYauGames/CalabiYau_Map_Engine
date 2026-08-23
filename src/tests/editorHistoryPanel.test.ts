import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditorHistoryTimelineEntry } from "../editor/model";
import { EditorPanel, type EditorPanelProps } from "../ui/EditorPanel";
import {
  clampHistoryPanelPosition,
  shouldDockHistoryPanel,
} from "../ui/editor/HistoryPanel";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const INITIAL_VIEWPORT = { width: window.innerWidth, height: window.innerHeight };

const TIMELINE: readonly EditorHistoryTimelineEntry[] = [
  {
    cursor: 0,
    kind: "origin",
    label: "历史起点",
    byteSize: 0,
    actorChangeCount: 0,
    selectionChanged: false,
    linksChanged: false,
  },
  {
    cursor: 1,
    kind: "command",
    label: "放置 3 个",
    byteSize: 900,
    actorChangeCount: 3,
    selectionChanged: true,
    linksChanged: false,
  },
  {
    cursor: 2,
    kind: "command",
    label: "移动 3 个",
    byteSize: 1_500,
    actorChangeCount: 3,
    selectionChanged: false,
    linksChanged: false,
  },
];

function mount(overrides: Partial<EditorPanelProps> = {}) {
  const holder = document.body.appendChild(document.createElement("div"));
  const root = createRoot(holder);
  roots.push(root);
  const props: EditorPanelProps = {
    width: 260,
    busy: false,
    hasScene: true,
    enabled: true,
    itemId: 1,
    recentItemIds: [],
    items: null,
    assets: null,
    icons: null,
    counts: { total: 6, added: 3, removed: 0, modified: 3 },
    historyTimeline: TIMELINE,
    historyCursor: 2,
    historyDisabled: false,
    onWidthChange: vi.fn(),
    onToggleEnabled: vi.fn(),
    onItem: vi.fn(),
    onHistoryJump: vi.fn(),
    ...overrides,
  };
  act(() => root.render(createElement(EditorPanel, props)));
  return { holder, props };
}

function fire(element: EventTarget, type: string, event: Event): void {
  act(() => element.dispatchEvent(event));
}

function pointer(type: string, clientX: number, clientY: number, pointerId = 1): Event {
  const event = new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY });
  Object.defineProperty(event, "pointerId", { value: pointerId });
  return event;
}

function setViewportSize(width: number, height: number): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
}

afterEach(() => {
  while (roots.length > 0) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
  setViewportSize(INITIAL_VIEWPORT.width, INITIAL_VIEWPORT.height);
});

describe("editor history panel", () => {
  it("replaces the footer save actions with a complete, current timeline", () => {
    const onHistoryJump = vi.fn();
    const { holder } = mount({ onHistoryJump });

    expect(holder.textContent).not.toContain("另存为");
    expect([...holder.querySelectorAll("button")].some((button) => button.textContent === "保存")).toBe(false);
    expect(holder.querySelectorAll(".editor-history-entry")).toHaveLength(3);
    expect(holder.querySelector('[aria-current="step"]')?.textContent).toContain("移动 3 个");
    expect(holder.textContent).toContain("2/2 · 已停靠");

    const entries = holder.querySelectorAll(".editor-history-entry");
    fire(entries[1], "dblclick", new MouseEvent("dblclick", { bubbles: true }));
    expect(onHistoryJump).toHaveBeenLastCalledWith(1);

    fire(entries[0], "keydown", new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onHistoryJump).toHaveBeenLastCalledWith(0);

    onHistoryJump.mockClear();
    const touchJump = holder.querySelectorAll<HTMLButtonElement>(".editor-history-touch-jump")[1];
    expect(touchJump.textContent).toBe("跳转");
    fire(touchJump, "click", new MouseEvent("click", { bubbles: true }));
    expect(onHistoryJump).toHaveBeenCalledWith(1);
    expect(holder.querySelectorAll<HTMLButtonElement>(".editor-history-touch-jump")[2].disabled).toBe(true);
  });

  it("announces an empty branch and blocks activation during a stroke or edit job", () => {
    const onHistoryJump = vi.fn();
    const { holder } = mount({
      historyTimeline: TIMELINE.slice(0, 1),
      historyCursor: 0,
      historyDisabled: true,
      onHistoryJump,
    });

    expect(holder.querySelector(".editor-history-empty")?.getAttribute("role")).toBe("status");
    expect(holder.textContent).toContain("还没有历史操作");

    act(() => roots.pop()?.unmount());
    const mounted = mount({ historyDisabled: true, onHistoryJump });
    const entry = mounted.holder.querySelectorAll(".editor-history-entry")[0];
    expect(entry.getAttribute("aria-disabled")).toBe("true");
    fire(entry, "dblclick", new MouseEvent("dblclick", { bubbles: true }));
    fire(entry, "keydown", new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onHistoryJump).not.toHaveBeenCalled();
  });

  it("moves by keyboard and docks with Home", () => {
    const { holder } = mount();
    const panel = holder.querySelector<HTMLElement>(".workspace-panel");
    const history = holder.querySelector<HTMLElement>(".editor-history-panel");
    const handle = holder.querySelector<HTMLElement>(".editor-history-handle");
    if (!panel || !history || !handle) throw new Error("missing history panel");
    panel.getBoundingClientRect = () => ({
      x: 100, y: 50, left: 100, top: 50, right: 360, bottom: 700, width: 260, height: 650,
      toJSON: () => ({}),
    });
    history.getBoundingClientRect = () => ({
      x: 100, y: 500, left: 100, top: 500, right: 360, bottom: 700, width: 260, height: 200,
      toJSON: () => ({}),
    });

    fire(handle, "keydown", new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(history.classList.contains("is-floating")).toBe(true);
    expect(history.style.left).toBe("116px");

    fire(handle, "keydown", new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    expect(history.classList.contains("is-docked")).toBe(true);
    expect(history.style.left).toBe("");
  });

  it("drags into the viewport and snaps back near the original footer slot", () => {
    const { holder } = mount();
    const panel = holder.querySelector<HTMLElement>(".workspace-panel");
    const history = holder.querySelector<HTMLElement>(".editor-history-panel");
    const handle = holder.querySelector<HTMLElement>(".editor-history-handle");
    if (!panel || !history || !handle) throw new Error("missing history panel");
    panel.getBoundingClientRect = () => ({
      x: 100, y: 50, left: 100, top: 50, right: 360, bottom: 700, width: 260, height: 650,
      toJSON: () => ({}),
    });
    history.getBoundingClientRect = () => {
      const left = Number.parseFloat(history.style.left) || 100;
      const top = Number.parseFloat(history.style.top) || 500;
      return {
        x: left, y: top, left, top, right: left + 260, bottom: top + 200, width: 260, height: 200,
        toJSON: () => ({}),
      };
    };

    fire(handle, "pointerdown", pointer("pointerdown", 110, 510));
    fire(handle, "pointermove", pointer("pointermove", 500, 200));
    fire(handle, "pointerup", pointer("pointerup", 500, 200));
    expect(history.classList.contains("is-floating")).toBe(true);
    expect(history.style.left).toBe("490px");
    expect(history.style.top).toBe("190px");

    fire(handle, "pointerdown", pointer("pointerdown", 500, 200, 2));
    fire(handle, "pointermove", pointer("pointermove", 110, 510, 2));
    fire(handle, "pointerup", pointer("pointerup", 110, 510, 2));
    expect(history.classList.contains("is-docked")).toBe(true);
  });

  it("captures one touch pointer and ends it cleanly on pointercancel", () => {
    const { holder } = mount();
    const panel = holder.querySelector<HTMLElement>(".workspace-panel");
    const history = holder.querySelector<HTMLElement>(".editor-history-panel");
    const handle = holder.querySelector<HTMLButtonElement>(".editor-history-handle");
    if (!panel || !history || !handle) throw new Error("missing history panel");
    panel.getBoundingClientRect = () => ({
      x: 100, y: 50, left: 100, top: 50, right: 360, bottom: 700, width: 260, height: 650,
      toJSON: () => ({}),
    });
    history.getBoundingClientRect = () => {
      const left = Number.parseFloat(history.style.left) || 100;
      const top = Number.parseFloat(history.style.top) || 500;
      return {
        x: left, y: top, left, top, right: left + 260, bottom: top + 200, width: 260, height: 200,
        toJSON: () => ({}),
      };
    };
    const captured = new Set<number>();
    handle.setPointerCapture = vi.fn((pointerId) => captured.add(pointerId));
    handle.hasPointerCapture = vi.fn((pointerId) => captured.has(pointerId));
    handle.releasePointerCapture = vi.fn((pointerId) => { captured.delete(pointerId); });

    fire(handle, "pointerdown", pointer("pointerdown", 110, 510, 7));
    expect(handle.setPointerCapture).toHaveBeenCalledWith(7);
    fire(handle, "pointermove", pointer("pointermove", 420, 220, 7));
    const cancelledPosition = { left: history.style.left, top: history.style.top };
    fire(handle, "pointercancel", pointer("pointercancel", 420, 220, 7));
    expect(handle.releasePointerCapture).toHaveBeenCalledWith(7);

    fire(handle, "pointermove", pointer("pointermove", 700, 100, 7));
    expect({ left: history.style.left, top: history.style.top }).toEqual(cancelledPosition);
  });

  it("reclamps a floating panel after a phone orientation resize", () => {
    setViewportSize(800, 600);
    const { holder } = mount();
    const history = holder.querySelector<HTMLElement>(".editor-history-panel");
    const handle = holder.querySelector<HTMLElement>(".editor-history-handle");
    if (!history || !handle) throw new Error("missing history panel");
    history.getBoundingClientRect = () => {
      const left = Number.parseFloat(history.style.left) || 100;
      const top = Number.parseFloat(history.style.top) || 300;
      const width = Number.parseFloat(history.style.width) || 260;
      return {
        x: left, y: top, left, top, right: left + width, bottom: top + 200, width, height: 200,
        toJSON: () => ({}),
      };
    };

    fire(handle, "keydown", new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(history.classList.contains("is-floating")).toBe(true);

    history.style.setProperty("--history-safe-area-top", "20px");
    history.style.setProperty("--history-safe-area-right", "10px");
    history.style.setProperty("--history-safe-area-bottom", "24px");
    history.style.setProperty("--history-safe-area-left", "12px");
    setViewportSize(320, 480);
    fire(window, "resize", new Event("resize"));

    expect(Number.parseFloat(history.style.left)).toBeGreaterThanOrEqual(20);
    expect(Number.parseFloat(history.style.left) + Number.parseFloat(history.style.width)).toBeLessThanOrEqual(302);
    expect(Number.parseFloat(history.style.top)).toBeGreaterThanOrEqual(28);
    expect(Number.parseFloat(history.style.top) + 200).toBeLessThanOrEqual(448);

    setViewportSize(180, 320);
    fire(window, "resize", new Event("resize"));
    expect(Number.parseFloat(history.style.width)).toBeLessThanOrEqual(142);
    expect(Number.parseFloat(history.style.left) + Number.parseFloat(history.style.width)).toBeLessThanOrEqual(162);
  });
});

describe("history panel drag geometry", () => {
  it("keeps every edge visible, including panels wider than the viewport", () => {
    expect(clampHistoryPanelPosition(
      { left: -100, top: 900, width: 300, height: 200 },
      800,
      600,
    )).toEqual({ left: 8, top: 392, width: 300 });
    expect(clampHistoryPanelPosition(
      { left: 20, top: 20, width: 1_000, height: 900 },
      800,
      600,
    )).toEqual({ left: 8, top: 8, width: 784 });
  });

  it("honours visual viewport offsets and phone safe-area insets", () => {
    expect(clampHistoryPanelPosition(
      { left: -100, top: 900, width: 500, height: 200 },
      320,
      480,
      8,
      { top: 24, right: 12, bottom: 30, left: 16 },
      5,
      7,
    )).toEqual({ left: 29, top: 249, width: 276 });
    expect(clampHistoryPanelPosition(
      { left: -100, top: -100, width: 300, height: 300 },
      10,
      10,
      8,
      { top: 20, right: 20, bottom: 20, left: 20 },
    )).toEqual({ left: 9, top: 9, width: 1 });
  });

  it("snaps only when the floating panel returns near its bottom slot", () => {
    expect(shouldDockHistoryPanel({ left: 112, top: 516 }, { left: 100, top: 500 })).toBe(true);
    expect(shouldDockHistoryPanel({ left: 133, top: 500 }, { left: 100, top: 500 })).toBe(false);
    expect(shouldDockHistoryPanel({ left: 100, top: 533 }, { left: 100, top: 500 })).toBe(false);
  });
});
