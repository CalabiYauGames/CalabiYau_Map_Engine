import { act, createElement, StrictMode, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { combineHistoryTimeline } from "../editor/combinedHistory";
import type { EditorHistoryTimelineEntry } from "../editor/model";
import { encodeOverlay } from "../editor/overlay";
import { useEditorStore } from "../state/editorStore";
import {
  clampHistoryPanelPosition,
  HistoryPanel,
  type HistoryPanelProps,
  shouldDockHistoryPanel,
} from "../ui/editor/HistoryPanel";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const INITIAL_VIEWPORT = { width: window.innerWidth, height: window.innerHeight };
const ORIGINAL_SCROLL_INTO_VIEW = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");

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

function mount(overrides: Partial<HistoryPanelProps> = {}, strict = false) {
  const holder = document.body.appendChild(document.createElement("div"));
  const root = createRoot(holder);
  roots.push(root);
  let props: HistoryPanelProps = {
    counts: { total: 6, added: 3, removed: 0, modified: 3 },
    timeline: TIMELINE,
    cursor: 2,
    disabled: false,
    onJump: vi.fn(),
    ...overrides,
  };
  const render = (): void => {
    const panel = createElement("footer", { className: "status-bar" }, createElement(HistoryPanel, props));
    root.render(strict ? createElement(StrictMode, null, panel) : panel);
  };
  const rerender = (next: Partial<HistoryPanelProps>): void => {
    props = { ...props, ...next };
    act(render);
  };
  act(render);
  return { holder, get props() { return props; }, rerender };
}

function StoreHistoryProbe() {
  const model = useEditorStore((state) => state.model);
  const historyRevision = useEditorStore((state) => state.historyRevision);
  const history = useMemo(() => {
    void historyRevision;
    if (!model) return { timeline: [], cursor: 0, requiresCoordinatedTraversal: false };
    return combineHistoryTimeline(
      model.historyTimeline,
      model.historyCursor,
      [],
      [],
      (state) => model.historyCursorForState(state),
    );
  }, [historyRevision, model]);
  return createElement("footer", { className: "status-bar" }, createElement(HistoryPanel, {
    timeline: history.timeline,
    cursor: history.cursor,
    disabled: history.requiresCoordinatedTraversal,
    counts: null,
    onJump: () => {},
  }));
}

function mountStoreHistoryProbe(): HTMLElement {
  const holder = document.body.appendChild(document.createElement("div"));
  const root = createRoot(holder);
  roots.push(root);
  act(() => root.render(createElement(StoreHistoryProbe)));
  return holder;
}

function mockScrollIntoView(): { calls: Element[]; options: ScrollIntoViewOptions[] } {
  const calls: Element[] = [];
  const options: ScrollIntoViewOptions[] = [];
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value(this: Element, next?: ScrollIntoViewOptions) {
      calls.push(this);
      options.push(next ?? {});
    },
  });
  return { calls, options };
}

function fire(element: EventTarget, type: string, event: Event): void {
  act(() => element.dispatchEvent(event));
}

function openHistory(holder: HTMLElement): HTMLElement {
  const summary = holder.querySelector<HTMLButtonElement>(".editor-history-summary");
  if (!summary) throw new Error("missing history summary");
  fire(summary, "click", new MouseEvent("click", { bubbles: true }));
  const panel = holder.querySelector<HTMLElement>(".editor-history-panel");
  if (!panel || panel.hidden) throw new Error("missing expanded history panel");
  return panel;
}

function pointer(type: string, clientX: number, clientY: number, pointerId = 1): Event {
  const event = new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY });
  Object.defineProperty(event, "pointerId", { value: pointerId });
  return event;
}

function bounds(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON: () => ({}),
  };
}

function mockDockGeometry(
  holder: HTMLElement,
  initial = { left: 540, top: 492, width: 260, height: 200 },
) {
  const summary = holder.querySelector<HTMLButtonElement>(".editor-history-summary");
  const history = holder.querySelector<HTMLElement>(".editor-history-panel");
  const handle = holder.querySelector<HTMLButtonElement>(".editor-history-handle");
  if (!summary || !history || !handle) throw new Error("missing history panel");
  summary.getBoundingClientRect = () => bounds(600, 700, 200, 28);
  history.getBoundingClientRect = () => {
    const left = Number.parseFloat(history.style.left) || initial.left;
    const top = Number.parseFloat(history.style.top) || initial.top;
    const width = Number.parseFloat(history.style.width) || initial.width;
    return bounds(left, top, width, initial.height);
  };
  return { summary, history, handle };
}

function setViewportSize(width: number, height: number): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
}

afterEach(() => {
  while (roots.length > 0) act(() => roots.pop()?.unmount());
  useEditorStore.getState().endSession();
  document.body.replaceChildren();
  setViewportSize(INITIAL_VIEWPORT.width, INITIAL_VIEWPORT.height);
  if (ORIGINAL_SCROLL_INTO_VIEW) {
    Object.defineProperty(Element.prototype, "scrollIntoView", ORIGINAL_SCROLL_INTO_VIEW);
  } else {
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  }
});

describe("editor history panel", () => {
  it("publishes a completed grouped stroke without waiting for another edit", () => {
    const holder = mountStoreHistoryProbe();
    const { buffer } = encodeOverlay([]);
    act(() => {
      const editor = useEditorStore.getState();
      editor.beginSession(buffer, { x: 16, y: 16, z: 16 });
      editor.mutate((model) => model.beginGroup("放置"));
      editor.mutate((model) => model.place({
        cell: [0, 0, 0],
        itemId: 1,
        rotationIndex: 0,
        color: null,
      }));
    });
    expect(holder.querySelector(".editor-history-summary")?.textContent).toContain("0/0");

    act(() => useEditorStore.getState().mutate((model) => model.endGroup()));

    expect(holder.querySelector(".editor-history-summary")?.textContent).toContain("放置");
    expect(holder.querySelector(".editor-history-summary")?.textContent).toContain("1/1");
    openHistory(holder);
    expect(holder.querySelector(".editor-history-list .is-current")?.textContent).toContain("放置");
  });

  it("keeps the current row visible after new commands and history traversal", () => {
    const scroll = mockScrollIntoView();
    const { holder, rerender } = mount();

    expect(holder.querySelector<HTMLElement>(".editor-history-panel")?.hidden).toBe(true);
    openHistory(holder);
    expect(scroll.calls).toHaveLength(1);
    expect(scroll.calls[0]).toBe(holder.querySelector(".editor-history-list .is-current"));
    expect(scroll.options[0]).toEqual({ block: "nearest", inline: "nearest" });

    const extendedTimeline: readonly EditorHistoryTimelineEntry[] = [
      ...TIMELINE,
      {
        cursor: 3,
        kind: "command",
        label: "旋转 3 个",
        byteSize: 1_700,
        actorChangeCount: 3,
        selectionChanged: false,
        linksChanged: false,
      },
    ];
    rerender({ timeline: extendedTimeline, cursor: 3 });
    expect(scroll.calls).toHaveLength(2);
    expect(scroll.calls.at(-1)?.textContent).toContain("旋转 3 个");

    rerender({ cursor: 1 });
    expect(scroll.calls).toHaveLength(3);
    expect(scroll.calls.at(-1)?.textContent).toContain("放置 3 个");

    rerender({ cursor: 3 });
    expect(scroll.calls).toHaveLength(4);
    expect(scroll.calls.at(-1)?.textContent).toContain("旋转 3 个");

    const replacedTimeline = extendedTimeline.map((entry) => entry.cursor === 3
      ? { ...entry, label: "缩放 3 个" }
      : entry);
    rerender({ timeline: replacedTimeline });
    expect(scroll.calls).toHaveLength(5);
    expect(scroll.calls.at(-1)?.textContent).toContain("缩放 3 个");
  });

  it("does not disturb manual history browsing on unrelated renders", () => {
    const scroll = mockScrollIntoView();
    const { holder, rerender } = mount();
    openHistory(holder);
    const list = holder.querySelector<HTMLOListElement>(".editor-history-list");
    if (!list) throw new Error("missing history list");
    list.scrollTop = 24;

    rerender({
      counts: { total: 7, added: 4, removed: 0, modified: 3 },
      timeline: TIMELINE.map((entry) => ({ ...entry })),
    });

    expect(scroll.calls).toHaveLength(1);
    expect(list.scrollTop).toBe(24);
  });

  it("locates the current row once in StrictMode and again when the panel reopens", () => {
    const scroll = mockScrollIntoView();
    const { holder } = mount({}, true);
    const summary = holder.querySelector<HTMLButtonElement>(".editor-history-summary");
    if (!summary) throw new Error("missing history summary");

    fire(summary, "click", new MouseEvent("click", { bubbles: true }));
    expect(scroll.calls).toHaveLength(1);

    fire(summary, "click", new MouseEvent("click", { bubbles: true }));
    fire(summary, "click", new MouseEvent("click", { bubbles: true }));
    expect(scroll.calls).toHaveLength(2);
  });

  it("shows the current state in the status bar and opens the complete timeline", () => {
    const onJump = vi.fn();
    const { holder } = mount({ onJump });
    const summary = holder.querySelector<HTMLButtonElement>(".editor-history-summary");
    if (!summary) throw new Error("missing history summary");

    expect(holder.textContent).not.toContain("另存为");
    expect([...holder.querySelectorAll("button")].some((button) => button.textContent === "保存")).toBe(false);
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    expect(summary.textContent).toContain("移动 3 个");
    expect(summary.textContent).toContain("2/2");
    expect(holder.querySelector<HTMLElement>(".editor-history-panel")?.hidden).toBe(true);

    openHistory(holder);
    expect(summary.getAttribute("aria-expanded")).toBe("true");
    expect(holder.querySelectorAll(".editor-history-entry")).toHaveLength(3);
    expect(holder.querySelector('[aria-current="step"]')?.textContent).toContain("移动 3 个");
    expect(holder.textContent).toContain("2/2 · 右下角");

    const entries = holder.querySelectorAll(".editor-history-entry");
    fire(entries[1], "dblclick", new MouseEvent("dblclick", { bubbles: true }));
    expect(onJump).toHaveBeenLastCalledWith(1);

    fire(entries[0], "keydown", new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onJump).toHaveBeenLastCalledWith(0);

    onJump.mockClear();
    const touchJump = holder.querySelectorAll<HTMLButtonElement>(".editor-history-touch-jump")[1];
    expect(touchJump.textContent).toBe("跳转");
    fire(touchJump, "click", new MouseEvent("click", { bubbles: true }));
    expect(onJump).toHaveBeenCalledWith(1);
    expect(holder.querySelectorAll<HTMLButtonElement>(".editor-history-touch-jump")[2].disabled).toBe(true);
  });

  it("identifies Project-only records instead of showing an empty branch", () => {
    const projectTimeline: readonly EditorHistoryTimelineEntry[] = [
      TIMELINE[0],
      {
        cursor: 1,
        kind: "project",
        label: "创建对象",
        byteSize: 0,
        actorChangeCount: 0,
        selectionChanged: false,
        linksChanged: false,
      },
    ];
    const { holder } = mount({ timeline: projectTimeline, cursor: 1, disabled: true });

    expect(holder.querySelector(".editor-history-summary")?.textContent).toContain("创建对象");
    expect(holder.querySelector(".editor-history-summary")?.textContent).toContain("1/1");
    openHistory(holder);
    expect(holder.querySelector(".editor-history-empty")).toBeNull();
    expect(holder.querySelector(".editor-history-list .is-current")?.textContent).toContain("项目变更");
  });

  it("announces an empty branch and blocks activation during a stroke or edit job", () => {
    const onJump = vi.fn();
    const { holder } = mount({
      timeline: TIMELINE.slice(0, 1),
      cursor: 0,
      disabled: true,
      onJump,
    });

    openHistory(holder);
    expect(holder.querySelector(".editor-history-empty")?.getAttribute("role")).toBe("status");
    expect(holder.textContent).toContain("还没有历史操作");

    act(() => roots.pop()?.unmount());
    const mounted = mount({ disabled: true, onJump });
    openHistory(mounted.holder);
    const entry = mounted.holder.querySelectorAll(".editor-history-entry")[0];
    expect(entry.getAttribute("aria-disabled")).toBe("true");
    fire(entry, "dblclick", new MouseEvent("dblclick", { bubbles: true }));
    fire(entry, "keydown", new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onJump).not.toHaveBeenCalled();
  });

  it("moves by keyboard and docks with Home", () => {
    const { holder } = mount();
    openHistory(holder);
    const { history, handle } = mockDockGeometry(holder);

    fire(handle, "keydown", new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(history.classList.contains("is-floating")).toBe(true);
    expect(history.style.left).toBe("556px");

    fire(handle, "keydown", new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    expect(history.classList.contains("is-docked")).toBe(true);
    expect(history.style.left).toBe("");
  });

  it("drags into the viewport and snaps back above the status summary", () => {
    const { holder } = mount();
    openHistory(holder);
    const { history, handle } = mockDockGeometry(holder);

    fire(handle, "pointerdown", pointer("pointerdown", 550, 500));
    fire(handle, "pointermove", pointer("pointermove", 200, 200));
    fire(handle, "pointerup", pointer("pointerup", 200, 200));
    expect(history.classList.contains("is-floating")).toBe(true);
    expect(history.style.left).toBe("190px");
    expect(history.style.top).toBe("192px");

    fire(handle, "pointerdown", pointer("pointerdown", 200, 200, 2));
    fire(handle, "pointermove", pointer("pointermove", 550, 500, 2));
    fire(handle, "pointerup", pointer("pointerup", 550, 500, 2));
    expect(history.classList.contains("is-docked")).toBe(true);
    expect(holder.querySelector(".editor-history-summary")?.getAttribute("aria-expanded")).toBe("true");
  });

  it("captures one touch pointer and ends it cleanly on pointercancel", () => {
    const { holder } = mount();
    openHistory(holder);
    const { history, handle } = mockDockGeometry(holder);
    const captured = new Set<number>();
    handle.setPointerCapture = vi.fn((pointerId) => captured.add(pointerId));
    handle.hasPointerCapture = vi.fn((pointerId) => captured.has(pointerId));
    handle.releasePointerCapture = vi.fn((pointerId) => { captured.delete(pointerId); });

    fire(handle, "pointerdown", pointer("pointerdown", 550, 500, 7));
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
    openHistory(holder);
    const { history, handle } = mockDockGeometry(holder, {
      left: 100,
      top: 300,
      width: 260,
      height: 200,
    });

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
