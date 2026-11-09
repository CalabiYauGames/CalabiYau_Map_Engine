import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualControls } from "../ui/virtual/VirtualControls";
import { panelStyle } from "../ui/virtual/VirtualMoreSheet";
import { effectivePlacement, useVirtualControlsStore } from "../state/virtualControlsStore";
import { useVirtualInputStore } from "../state/virtualInputStore";
import { controlSize, placedRect, placementFromRect, snapToGrid } from "../ui/virtual/virtualControlLayout";
import type {
  VirtualCameraHost,
  VirtualControlsActions,
  VirtualControlsContext,
} from "../ui/virtual/virtualControlTypes";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const STAGE = { width: window.innerWidth, height: window.innerHeight };

const BASE_CONTEXT: VirtualControlsContext = {
  hasScene: true,
  editing: true,
  editable: true,
  editJobActive: false,
  canToggleEditing: true,
  tool: "select",
  selectionCount: 1,
  hasRegion: false,
  regionAvailable: true,
  dragActive: false,
  awaitingRegionPoint: false,
  canUndo: true,
  canRedo: true,
  canPaste: true,
  towerAvailable: false,
  menuAvailable: true,
  selectionPanelAvailable: false,
  canFocus: true,
};

type CameraHostMock = {
  setVirtualMove: ReturnType<typeof vi.fn>;
  setVirtualVertical: ReturnType<typeof vi.fn>;
  virtualLook: ReturnType<typeof vi.fn>;
  setVirtualStickActive: ReturnType<typeof vi.fn>;
  nudgeCameraSpeed: ReturnType<typeof vi.fn>;
  speed: number;
};

function cameraHost(): CameraHostMock {
  return {
    setVirtualMove: vi.fn(),
    setVirtualVertical: vi.fn(),
    virtualLook: vi.fn(),
    setVirtualStickActive: vi.fn(),
    nudgeCameraSpeed: vi.fn(),
    speed: 12,
  };
}

interface Harness {
  holder: HTMLElement;
  host: CameraHostMock;
  actions: {
    runCommand: ReturnType<typeof vi.fn>;
    openMenu: ReturnType<typeof vi.fn>;
    openHelp: ReturnType<typeof vi.fn>;
    toggleSelectionPanel: ReturnType<typeof vi.fn>;
  };
  rerender(next: Partial<VirtualControlsContext>): void;
}

function mount(overrides: Partial<VirtualControlsContext> = {}): Harness {
  const host = cameraHost();
  const hostRef = { current: host as VirtualCameraHost };
  const actions = { runCommand: vi.fn(), openMenu: vi.fn(), openHelp: vi.fn(), toggleSelectionPanel: vi.fn() };
  const holder = document.body.appendChild(document.createElement("div"));
  const root = createRoot(holder);
  roots.push(root);
  let context: VirtualControlsContext = { ...BASE_CONTEXT, ...overrides };
  const render = (): void => {
    root.render(createElement(VirtualControls, {
      host: hostRef,
      context,
      actions: actions as VirtualControlsActions,
    }));
  };
  act(render);
  return {
    holder,
    host,
    actions,
    rerender: (next) => {
      context = { ...context, ...next };
      act(render);
    },
  };
}

function query(holder: HTMLElement, selector: string): HTMLElement | null {
  return holder.querySelector<HTMLElement>(selector);
}

function require_(holder: HTMLElement, selector: string): HTMLElement {
  const node = query(holder, selector);
  if (!node) throw new Error(`missing element ${selector}`);
  return node;
}

/** A top-level discrete control (tap, toggle, hold, speed, dpad, panel buttons). */
function control(holder: HTMLElement, id: string): HTMLElement {
  return require_(holder, `.virtual-controls > .virtual-control[data-virtual-control="${id}"]`);
}

function pointer(type: string, clientX: number, clientY: number, pointerId = 1): Event {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY, detail: 1 });
  Object.defineProperty(event, "pointerId", { value: pointerId });
  return event;
}

function fire(target: EventTarget, event: Event): void {
  act(() => {
    target.dispatchEvent(event);
  });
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

/** Press and keep holding, as a finger resting on a stick or a fly button does. */
function hold(element: HTMLElement, x = 0, y = 0, pointerId = 1): void {
  fire(element, pointer("pointerdown", x, y, pointerId));
}

/** A browser tap also synthesises a click after releasing the pointer. */
function tap(element: HTMLElement, x = 0, y = 0, pointerId = 1): void {
  hold(element, x, y, pointerId);
  fire(element, pointer("pointerup", x, y, pointerId));
  fire(element, new MouseEvent("click", { bubbles: true, detail: 1 }));
}

function resetStores(): void {
  useVirtualControlsStore.getState().resetAll();
  const input = useVirtualInputStore.getState();
  input.setLayoutEditing(false);
  input.setLatch("boost", false);
  input.resetEditLatches();
}

const CAPTURE_METHODS = ["setPointerCapture", "releasePointerCapture", "hasPointerCapture"] as const;

beforeEach(() => {
  resetStores();
  for (const method of CAPTURE_METHODS) {
    Object.defineProperty(Element.prototype, method, {
      configurable: true,
      writable: true,
      value: vi.fn(() => false),
    });
  }
});

afterEach(() => {
  while (roots.length > 0) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
  for (const method of CAPTURE_METHODS) {
    delete (Element.prototype as unknown as Record<string, unknown>)[method];
  }
  vi.useRealTimers();
  resetStores();
});

describe("virtual controls overlay", () => {
  it("reports a clamped, dead-zoned move vector while the stick is held", () => {
    const { holder, host } = mount();
    const stick = require_(holder, '.virtual-stick[data-virtual-control="move-stick"]');
    stick.getBoundingClientRect = () => bounds(0, 0, 132, 132);
    // Centre (66, 66), travel radius 40% of the box = 52.8 px.
    hold(stick, 66, 66);
    expect(host.setVirtualStickActive).toHaveBeenCalledWith(true);

    fire(stick, pointer("pointermove", 118.8, 66));
    const right = host.setVirtualMove.mock.calls.at(-1) ?? [];
    expect(right[0]).toBeCloseTo(1, 5);
    expect(right[1]).toBeCloseTo(0, 5);

    // Screen up is forward, so z is the negated vertical component.
    fire(stick, pointer("pointermove", 66, 13.2));
    const forward = host.setVirtualMove.mock.calls.at(-1) ?? [];
    expect(forward[0]).toBeCloseTo(0, 5);
    expect(forward[1]).toBeCloseTo(1, 5);

    // Half travel, rescaled above the 0.12 dead zone.
    fire(stick, pointer("pointermove", 66 + 26.4, 66));
    const half = host.setVirtualMove.mock.calls.at(-1) ?? [];
    expect(half[0]).toBeCloseTo((0.5 - 0.12) / 0.88, 4);

    // Inside the dead zone nothing moves, so a resting thumb cannot drift.
    fire(stick, pointer("pointermove", 66 + 5, 66));
    const resting = host.setVirtualMove.mock.calls.at(-1) ?? [];
    expect(resting[0]).toBeCloseTo(0, 5);

    // Past the rim the vector is clamped, never longer than 1.
    fire(stick, pointer("pointermove", 400, 66));
    const beyond = host.setVirtualMove.mock.calls.at(-1) ?? [];
    expect(beyond[0]).toBeCloseTo(1, 5);
  });

  it.each(["pointerup", "pointercancel", "lostpointercapture"])("zeroes the stick on %s", (type) => {
    const { holder, host } = mount();
    const stick = require_(holder, '.virtual-stick[data-virtual-control="move-stick"]');
    stick.getBoundingClientRect = () => bounds(0, 0, 132, 132);
    hold(stick, 66, 66);
    fire(stick, pointer("pointermove", 118.8, 66));
    host.setVirtualMove.mockClear();
    host.setVirtualStickActive.mockClear();

    fire(stick, pointer(type, 118.8, 66));
    expect(host.setVirtualMove).toHaveBeenCalledWith(0, 0);
    expect(host.setVirtualStickActive).toHaveBeenLastCalledWith(false);

    // A move after the release must not keep steering.
    fire(stick, pointer("pointermove", 400, 66));
    expect(host.setVirtualMove).toHaveBeenLastCalledWith(0, 0);
  });

  it("turns the view by pointer deltas on the look pad", () => {
    const { holder, host } = mount();
    const pad = require_(holder, '.virtual-pad[data-virtual-control="look-pad"]');
    hold(pad, 10, 10);
    fire(pad, pointer("pointermove", 30, 25));
    expect(host.virtualLook).toHaveBeenLastCalledWith(20, 15);
    // The captured pointer may leave the pad and keep turning.
    fire(pad, pointer("pointermove", 35, 20));
    expect(host.virtualLook).toHaveBeenLastCalledWith(5, -5);
    fire(pad, pointer("pointerup", 35, 20));
    host.virtualLook.mockClear();
    fire(pad, pointer("pointermove", 90, 90));
    expect(host.virtualLook).not.toHaveBeenCalled();
  });

  it("combines the two fly buttons into one vertical value", () => {
    const { holder, host } = mount();
    const up = control(holder, "fly-up");
    const down = control(holder, "fly-down");
    hold(up, 0, 0, 1);
    expect(host.setVirtualVertical).toHaveBeenLastCalledWith(1);
    hold(down, 0, 0, 2);
    expect(host.setVirtualVertical).toHaveBeenLastCalledWith(0);
    fire(up, pointer("pointerup", 0, 0, 1));
    expect(host.setVirtualVertical).toHaveBeenLastCalledWith(-1);
    fire(down, pointer("pointercancel", 0, 0, 2));
    expect(host.setVirtualVertical).toHaveBeenLastCalledWith(0);
  });

  it("runs a command on pointerdown and never on a pointer click", () => {
    const { holder, actions } = mount();
    const undo = control(holder, "undo");
    tap(undo);
    expect(actions.runCommand).toHaveBeenCalledWith("editor-undo", { repeat: false });
    actions.runCommand.mockClear();
    // The browser's synthesised click after the press must not run it twice.
    fire(undo, new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(actions.runCommand).not.toHaveBeenCalled();
    // A keyboard or assistive activation carries no pointer at all.
    fire(undo, new MouseEvent("click", { bubbles: true, detail: 0 }));
    expect(actions.runCommand).toHaveBeenCalledWith("editor-undo", { repeat: false });
  });

  it("auto-repeats a held command after the hold delay", () => {
    vi.useFakeTimers();
    const { holder, actions } = mount();
    const undo = control(holder, "undo");
    hold(undo);
    expect(actions.runCommand).toHaveBeenCalledTimes(1);
    act(() => void vi.advanceTimersByTime(399));
    expect(actions.runCommand).toHaveBeenCalledTimes(1);
    act(() => void vi.advanceTimersByTime(1));
    expect(actions.runCommand).toHaveBeenLastCalledWith("editor-undo", { repeat: true });
    act(() => void vi.advanceTimersByTime(110 * 3));
    expect(actions.runCommand).toHaveBeenCalledTimes(5);
    fire(undo, pointer("pointerup", 0, 0));
    act(() => void vi.advanceTimersByTime(1_000));
    expect(actions.runCommand).toHaveBeenCalledTimes(5);
  });

  it("keeps a disabled control on screen without running its command", () => {
    const { holder, actions } = mount({ canUndo: false });
    const undo = control(holder, "undo");
    expect(undo.getAttribute("aria-disabled")).toBe("true");
    tap(undo);
    fire(undo, new MouseEvent("click", { bubbles: true, detail: 0 }));
    expect(actions.runCommand).not.toHaveBeenCalled();
  });

  it("flips a latch, the boost latch included (the scene reads that one itself)", () => {
    const { holder } = mount();
    const shift = control(holder, "shift");
    expect(shift.getAttribute("aria-pressed")).toBe("false");
    tap(shift);
    expect(useVirtualInputStore.getState().shift).toBe(true);
    expect(control(holder, "shift").getAttribute("aria-pressed")).toBe("true");
    tap(control(holder, "shift"));
    expect(useVirtualInputStore.getState().shift).toBe(false);

    tap(control(holder, "boost"));
    expect(useVirtualInputStore.getState().boost).toBe(true);
    expect(control(holder, "boost").getAttribute("aria-pressed")).toBe("true");
  });

  it("steps the camera speed from the two halves and shows the readout", () => {
    const { holder, host } = mount();
    const speed = control(holder, "speed");
    expect(speed.textContent).toContain("12");
    tap(require_(speed, '[aria-label="降低飞行速度"]'));
    expect(host.nudgeCameraSpeed).toHaveBeenLastCalledWith(-1);
    tap(require_(speed, '[aria-label="提高飞行速度"]'));
    expect(host.nudgeCameraSpeed).toHaveBeenLastCalledWith(1);
  });

  it("nudges the selection from the six pad directions", () => {
    const { holder, actions } = mount();
    const pad = control(holder, "nudge-pad");
    const buttons = pad.querySelectorAll(".virtual-dpad-button");
    expect(buttons).toHaveLength(6);
    tap(require_(pad, '[aria-label="向前一格"]'));
    expect(actions.runCommand).toHaveBeenLastCalledWith("editor-move-forward", { repeat: false });
    tap(require_(pad, '[aria-label="向上一层；拖动中抬高框角"]'));
    expect(actions.runCommand).toHaveBeenLastCalledWith("editor-move-up", { repeat: false });
  });

  it("hides 应用 until a region exists", () => {
    const harness = mount();
    expect(query(harness.holder, '[data-virtual-control="region-apply"]')).toBeNull();
    harness.rerender({ hasRegion: true });
    tap(control(harness.holder, "region-apply"));
    expect(harness.actions.runCommand).toHaveBeenCalledWith("region-apply", { repeat: false });
  });

  it("opens the edit menu at the button it was pressed on", () => {
    const { holder, actions } = mount();
    // 菜单 is hidden by default, so it is reached through the 更多 sheet.
    tap(control(holder, "more"));
    const sheet = require_(holder, ".virtual-sheet");
    const menu = require_(sheet, '[data-virtual-control="menu"]');
    menu.getBoundingClientRect = () => bounds(100, 200, 40, 20);
    tap(menu);
    expect(actions.openMenu).toHaveBeenCalledWith({ x: 120, y: 210 });
    expect(query(holder, ".virtual-sheet")).toBeNull();
  });

  it("toggles the 选中内容 panel from 详情, once per press", () => {
    vi.useFakeTimers();
    try {
      const { holder, actions } = mount({ menuAvailable: false, selectionPanelAvailable: true });
      const inspector = control(holder, "inspector");
      tap(inspector);
      expect(actions.toggleSelectionPanel).toHaveBeenCalledTimes(1);
      expect(actions.runCommand).not.toHaveBeenCalled();
      expect(actions.openMenu).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists the available commands in the 更多 sheet and opens layout editing", () => {
    const { holder, actions } = mount({ canPaste: false });
    tap(control(holder, "more"));
    const sheet = require_(holder, ".virtual-sheet");
    // Default-hidden controls are still reachable here.
    expect(query(sheet, '[data-virtual-control="save"]')).not.toBeNull();
    expect(require_(sheet, '[data-virtual-control="paste"]').getAttribute("aria-disabled")).toBe("true");
    // Hidden availability is omitted entirely.
    expect(query(sheet, '[data-virtual-control="region-apply"]')).toBeNull();
    // A latch keeps the sheet open; a command closes it.
    tap(require_(sheet, '[data-virtual-control="ctrl"]'));
    expect(useVirtualInputStore.getState().ctrl).toBe(true);
    expect(query(holder, ".virtual-sheet")).not.toBeNull();

    // An outside touch closes it without any modal backdrop in the way.
    tap(require_(holder, '.virtual-stick[data-virtual-control="move-stick"]'));
    expect(query(holder, ".virtual-sheet")).toBeNull();

    tap(control(holder, "more"));
    tap(require_(holder, '.virtual-sheet [aria-label="操作说明"]'));
    expect(actions.openHelp).toHaveBeenCalledTimes(1);
    expect(query(holder, ".virtual-sheet")).toBeNull();

    tap(control(holder, "more"));
    tap(require_(holder, '.virtual-sheet [aria-label="自定义按键布局"]'));
    expect(useVirtualInputStore.getState().layoutEditing).toBe(true);
    expect(query(holder, ".virtual-layout-bar")).not.toBeNull();
  });

  it("leaves sheet gestures available for scrolling and runs only completed clicks", () => {
    const { holder, actions } = mount({ canUndo: false });
    tap(control(holder, "more"));
    const sheet = require_(holder, ".virtual-sheet");
    const ctrl = require_(sheet, '[data-virtual-control="ctrl"]');
    vi.mocked(ctrl.setPointerCapture).mockClear();
    const down = pointer("pointerdown", 60, 200);
    fire(ctrl, down);
    expect(down.defaultPrevented).toBe(false);
    expect(ctrl.setPointerCapture).not.toHaveBeenCalled();
    expect(useVirtualInputStore.getState().ctrl).toBe(false);
    fire(ctrl, pointer("pointermove", 60, 100));
    fire(ctrl, pointer("pointercancel", 60, 100));
    expect(useVirtualInputStore.getState().ctrl).toBe(false);
    expect(actions.runCommand).not.toHaveBeenCalled();
    expect(query(holder, ".virtual-sheet")).toBe(sheet);

    tap(require_(sheet, '[data-virtual-control="undo"]'));
    expect(actions.runCommand).not.toHaveBeenCalled();
    tap(ctrl);
    expect(useVirtualInputStore.getState().ctrl).toBe(true);
    tap(require_(sheet, '[data-virtual-control="home"]'));
    expect(actions.runCommand).toHaveBeenCalledTimes(1);
    expect(actions.runCommand).toHaveBeenCalledWith("home", { repeat: false });
    expect(query(holder, ".virtual-sheet")).toBeNull();
  });

  it("picks a tool from the 工具 popover", () => {
    const { holder, actions } = mount();
    // 工具 is default-hidden, so pin it first.
    act(() => useVirtualControlsStore.getState().setPlacement("landscape", "tool-picker", {
      anchor: "top-left",
      x: 120,
      y: 8,
      scale: 1,
      opacity: 1,
      hidden: false,
    }));
    tap(control(holder, "tool-picker"));
    const popover = require_(holder, ".virtual-popover");
    tap(require_(popover, '[aria-label="工具：涂装"]'));
    expect(actions.runCommand).toHaveBeenCalledWith("tool-paint", { repeat: false });
    expect(query(holder, ".virtual-popover")).toBeNull();
  });

  it("zeroes the camera and swallows touches when layout editing opens", () => {
    const { holder, host } = mount();
    host.setVirtualMove.mockClear();
    act(() => useVirtualInputStore.getState().setLayoutEditing(true));
    expect(host.setVirtualMove).toHaveBeenCalledWith(0, 0);
    expect(host.setVirtualVertical).toHaveBeenLastCalledWith(0);
    expect(host.setVirtualStickActive).toHaveBeenLastCalledWith(false);
    // No live control is left in the tree to drive the camera.
    expect(query(holder, ".virtual-stick")).toBeNull();
    const backdrop = require_(holder, ".virtual-layout-backdrop");
    const event = pointer("pointerdown", 400, 300);
    fire(backdrop, event);
    expect(event.defaultPrevented).toBe(true);
  });

  it("writes a dragged placement for the current orientation", () => {
    const { holder } = mount();
    act(() => useVirtualInputStore.getState().setLayoutEditing(true));
    const ghost = require_(holder, '[data-layout-ghost="undo"]');
    const placement = effectivePlacement(useVirtualControlsStore.getState().layouts, "landscape", "undo");
    const size = controlSize("undo", placement.scale, useVirtualControlsStore.getState().globalScale);
    const rect = placedRect(placement, size, STAGE);
    const expected = placementFromRect({
      left: snapToGrid(rect.left + 200),
      top: snapToGrid(rect.top + 100),
      width: size.width,
      height: size.height,
    }, STAGE, { scale: placement.scale, opacity: placement.opacity, hidden: placement.hidden });

    hold(ghost, 500, 500);
    fire(ghost, pointer("pointermove", 700, 600));
    expect(ghost.style.left).toBe(`${snapToGrid(rect.left + 200)}px`);
    fire(ghost, pointer("pointerup", 700, 600));

    expect(useVirtualControlsStore.getState().layouts.landscape.undo).toEqual(expected);
    expect(useVirtualControlsStore.getState().layouts.portrait.undo).toBeUndefined();
  });

  it("selects hidden controls from the list without crowding the draggable controls", () => {
    const { holder } = mount();
    act(() => useVirtualInputStore.getState().setLayoutEditing(true));
    expect(query(holder, '[data-layout-ghost="save"]')).toBeNull();
    const picker = require_(holder, '[aria-label="选择要调整的按键"]') as HTMLSelectElement;
    act(() => {
      picker.value = "save";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const hiddenGhost = require_(holder, '[data-layout-ghost="save"]');
    expect(hiddenGhost.className).toContain("is-hidden");
    expect(hiddenGhost.textContent).toContain("已隐藏");

    tap(hiddenGhost, 10, 10);
    const inspector = require_(holder, ".virtual-layout-inspector");
    tap(require_(inspector, '[aria-label="显示此按键"]'));
    expect(useVirtualControlsStore.getState().layouts.landscape.save?.hidden).toBe(false);
    tap(require_(holder, '.virtual-layout-inspector [aria-label="增大此按键尺寸"]'));
    expect(useVirtualControlsStore.getState().layouts.landscape.save?.scale).toBeCloseTo(1.1, 5);
    tap(require_(holder, '.virtual-layout-inspector [aria-label="重置此按键"]'));
    expect(useVirtualControlsStore.getState().layouts.landscape.save).toBeUndefined();

    tap(require_(holder, '.virtual-layout-bar [aria-label="减小全局尺寸"]'));
    expect(useVirtualControlsStore.getState().globalScale).toBeCloseTo(0.9, 5);
    tap(require_(holder, '.virtual-layout-bar [aria-label="左右镜像当前布局"]'));
    expect(useVirtualControlsStore.getState().layouts.landscape.undo?.anchor).toBe("top-right");
    tap(require_(holder, '.virtual-layout-bar [aria-label="重置当前方向的按键布局"]'));
    expect(useVirtualControlsStore.getState().layouts.landscape.undo).toBeUndefined();
    tap(require_(holder, '.virtual-layout-bar [aria-label="完成按键布局编辑"]'));
    expect(useVirtualInputStore.getState().layoutEditing).toBe(false);
  });

  it("floats the toolbar by its handle, restores a cancelled drag, and keeps docking available", () => {
    const { holder, actions } = mount();
    act(() => useVirtualInputStore.getState().setLayoutEditing(true));
    const bar = require_(holder, ".virtual-layout-bar");
    bar.getBoundingClientRect = () => bounds(8, 8, 700, 50);
    fire(window, new Event("resize"));
    const handle = require_(bar, '[aria-label="拖动布局工具栏"]');
    hold(handle, 20, 20);
    fire(handle, pointer("pointermove", 150, 120));
    fire(handle, pointer("pointerup", 150, 120));
    expect(bar.style.left).toBe("138px");
    expect(bar.style.top).toBe("108px");
    expect(require_(holder, ".virtual-layout-surface").style.top).toBe("0px");

    hold(handle, 150, 120);
    fire(handle, pointer("pointermove", 150, 300));
    expect(bar.style.top).toBe("288px");
    fire(handle, pointer("pointercancel", 150, 300));
    expect(bar.style.top).toBe("108px");

    tap(require_(bar, '[aria-label="把工具栏移到底部"]'));
    expect(bar.style.top).toBe(`${STAGE.height - 58}px`);
    expect(require_(holder, ".virtual-layout-surface").style.bottom).toBe("66px");
    expect(actions.runCommand).not.toHaveBeenCalled();
  });

  it("waits for clicks on layout settings so swiping never changes a saved layout", () => {
    const { holder } = mount();
    act(() => useVirtualInputStore.getState().setLayoutEditing(true));
    tap(require_(holder, '[data-layout-ghost="undo"]'));
    const saved = JSON.stringify(useVirtualControlsStore.getState());
    for (const selector of ['[aria-label="减小全局尺寸"]', '[aria-label="增大此按键尺寸"]']) {
      const button = require_(holder, selector);
      const down = pointer("pointerdown", 80, 120);
      fire(button, down);
      expect(down.defaultPrevented).toBe(false);
      fire(button, pointer("pointermove", 40, 60));
      fire(button, pointer("pointercancel", 40, 60));
      expect(JSON.stringify(useVirtualControlsStore.getState())).toBe(saved);
    }
    tap(require_(holder, '[aria-label="减小全局尺寸"]'));
    expect(useVirtualControlsStore.getState().globalScale).toBeCloseTo(0.9, 5);
  });

  it("collapses the toolbar to a draggable side bubble and expands it without changing the layout", () => {
    const { holder, host } = mount();
    act(() => useVirtualInputStore.getState().setLayoutEditing(true));
    const savedLayout = JSON.stringify(useVirtualControlsStore.getState().layouts);
    const bar = require_(holder, ".virtual-layout-bar");
    tap(require_(bar, '[aria-label="收起布局工具栏至侧边"]'));
    expect(bar.hidden).toBe(true);
    expect(require_(holder, ".virtual-layout-surface").style.top).toBe("0px");
    const bubble = require_(holder, '[aria-label="展开布局工具栏"]');
    hold(bubble, 20, 20);
    fire(bubble, pointer("pointermove", STAGE.width - 20, 200));
    fire(bubble, pointer("pointerup", STAGE.width - 20, 200));
    expect(bubble.style.left).toBe(`${STAGE.width - 52}px`);
    expect(bar.hidden).toBe(true);
    tap(bubble);
    expect(query(holder, ".virtual-layout-bubble")).toBeNull();
    expect(bar.hidden).toBe(false);
    expect(JSON.stringify(useVirtualControlsStore.getState().layouts)).toBe(savedLayout);
    expect(host.virtualLook).not.toHaveBeenCalled();
    tap(require_(bar, '[aria-label="收起布局工具栏至侧边"]'));
    fire(require_(holder, ".virtual-layout-bubble"), new MouseEvent("click", { bubbles: true, detail: 0 }));
    expect(bar.hidden).toBe(false);
    tap(require_(bar, '[aria-label="完成按键布局编辑"]'));
    expect(useVirtualInputStore.getState().layoutEditing).toBe(false);
  });

  it("marks every surface as a virtual control and never as a modal", () => {
    const { holder } = mount({ hasRegion: true });
    const root = require_(holder, ".virtual-controls");
    expect(root.dataset.orientation).toBe("landscape");
    const surfaces = holder.querySelectorAll(".virtual-control, .virtual-stick, .virtual-pad");
    expect(surfaces.length).toBeGreaterThan(8);
    for (const surface of surfaces) {
      expect(surface.getAttribute("data-virtual-control")).toBeTruthy();
    }
    expect(query(holder, "[aria-modal]")).toBeNull();
    expect(query(holder, "[tabindex]")).toBeNull();

    tap(control(holder, "more"));
    expect(query(holder, "[aria-modal]")).toBeNull();
    act(() => useVirtualInputStore.getState().setLayoutEditing(true));
    expect(query(holder, "[aria-modal]")).toBeNull();
  });

  it("renders the default camera controls and opens the layout editor before a scene is loaded", () => {
    const { holder } = mount({ hasScene: false });
    expect(query(holder, '[data-virtual-control="move-stick"]')).not.toBeNull();
    expect(query(holder, '[data-virtual-control="look-pad"]')).not.toBeNull();
    expect(query(holder, '[data-virtual-control="undo"]')).toBeNull();
    tap(control(holder, "more"));
    tap(require_(holder, '[aria-label="自定义按键布局"]'));
    expect(query(holder, ".virtual-layout-bar")).not.toBeNull();
  });
});

describe("review fixes", () => {
  it("keeps the canvas guard armed until the last held camera control lets go", () => {
    const { holder, host } = mount();
    const stick = require_(holder, '.virtual-stick[data-virtual-control="move-stick"]');
    const pad = require_(holder, '.virtual-pad[data-virtual-control="look-pad"]');
    hold(stick, 10, 10, 1);
    hold(pad, 10, 10, 2);
    expect(host.setVirtualStickActive).toHaveBeenLastCalledWith(true);
    // The look pad alone also arms it: a thumb turning the view leaves the
    // other hand resting on the canvas just as the stick does.
    fire(stick, pointer("pointerup", 10, 10, 1));
    expect(host.setVirtualStickActive).toHaveBeenLastCalledWith(true);
    fire(pad, pointer("pointerup", 10, 10, 2));
    expect(host.setVirtualStickActive).toHaveBeenLastCalledWith(false);
  });

  it("measures the stick on every move, so a box that moved mid-press cannot saturate the vector", () => {
    const { holder, host } = mount();
    const stick = require_(holder, '.virtual-stick[data-virtual-control="move-stick"]');
    stick.getBoundingClientRect = () => bounds(0, 0, 132, 132);
    hold(stick, 66, 66, 1);
    // A rotation moves the stick 300px to the right while the thumb stays on it.
    stick.getBoundingClientRect = () => bounds(300, 0, 132, 132);
    // 10px above the new centre: past the dead zone, far from full travel.
    fire(stick, pointer("pointermove", 366, 56, 1));
    const [x, z] = host.setVirtualMove.mock.calls.at(-1) as [number, number];
    expect(Math.abs(x)).toBeLessThan(0.05);
    expect(z).toBeGreaterThan(0);
    expect(z).toBeLessThan(0.2);
  });

  it("tells the scene whether the overlay is on screen", () => {
    expect(useVirtualInputStore.getState().overlayMounted).toBe(false);
    mount();
    expect(useVirtualInputStore.getState().overlayMounted).toBe(true);
    while (roots.length > 0) act(() => roots.pop()?.unmount());
    expect(useVirtualInputStore.getState().overlayMounted).toBe(false);
  });

  it("caps a panel to the room on the side it opens towards and lets it scroll", () => {
    const stage = { width: 780, height: 300 };
    // A control low on a shallow stage: more room above, and only that much.
    const low = panelStyle({ left: 12, top: 156, width: 132, height: 132 }, stage, 188);
    expect(low.bottom).toBe("152px");
    expect(low.maxHeight).toBe(`${156 - 8 - 8}px`);
    expect(low.overflowY).toBe("auto");
    // A control at the top opens downwards, capped to what is left below it.
    const high = panelStyle({ left: 600, top: 8, width: 48, height: 48 }, stage, 188);
    expect(high.top).toBe("64px");
    expect(high.maxHeight).toBe(`${300 - 56 - 8 - 8}px`);
  });
});

describe("second review fixes", () => {
  function pin(id: "tool-picker", x: number, y: number): void {
    act(() => useVirtualControlsStore.getState().setPlacement("landscape", id, {
      anchor: "top-left", x, y, scale: 1, opacity: 1, hidden: false,
    }));
  }

  it("ignores a right or middle press, so a desk click cannot run a command", () => {
    const { holder, actions } = mount();
    const undo = control(holder, "undo");
    for (const button of [1, 2]) {
      const event = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button, detail: 1 });
      Object.defineProperty(event, "pointerId", { value: 7 });
      fire(undo, event);
    }
    expect(actions.runCommand).not.toHaveBeenCalled();
    tap(undo);
    expect(actions.runCommand).toHaveBeenCalledTimes(1);
  });

  it("keeps a focused button's Enter and Space from also reaching the viewport", () => {
    const { holder } = mount();
    const seen: string[] = [];
    const onKey = (event: KeyboardEvent): void => void seen.push(event.key);
    window.addEventListener("keydown", onKey);
    try {
      const undo = control(holder, "undo");
      for (const keyName of ["Enter", " ", "w"]) {
        fire(undo, new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: keyName }));
      }
    } finally {
      window.removeEventListener("keydown", onKey);
    }
    // Only the camera key goes on to the window listeners.
    expect(seen).toEqual(["w"]);
  });

  it("closes a panel whose opener disappears instead of reopening it later", () => {
    const { holder, rerender } = mount();
    pin("tool-picker", 120, 64);
    tap(control(holder, "tool-picker"));
    expect(query(holder, ".virtual-popover")).not.toBeNull();
    rerender({ editing: false, editable: false });
    expect(query(holder, ".virtual-popover")).toBeNull();
    rerender({ editing: true, editable: true });
    expect(query(holder, ".virtual-popover")).toBeNull();
  });

  it("puts a ghost back, unsaved, when the browser cancels its drag", () => {
    const { holder } = mount();
    act(() => useVirtualInputStore.getState().setLayoutEditing(true));
    const ghost = require_(holder, '[data-layout-ghost="undo"]');
    const before = ghost.style.left;
    hold(ghost, 500, 500);
    fire(ghost, pointer("pointermove", 700, 600));
    expect(ghost.style.left).not.toBe(before);
    fire(ghost, pointer("pointercancel", 700, 600));
    expect(ghost.style.left).toBe(before);
    expect(useVirtualControlsStore.getState().layouts.landscape.undo).toBeUndefined();
  });

  it("tells the stage how much of the top edge the controls hold, for the viewport dock", () => {
    const { holder } = mount();
    // Landscape defaults on the jsdom stage: 撤销..旋转 end at 224 on the left;
    // 速度 starts 176 from the right edge.
    expect(holder.style.getPropertyValue("--virtual-dock-left")).toBe("232px");
    expect(holder.style.getPropertyValue("--virtual-dock-right")).toBe("184px");
    act(() => roots.pop()?.unmount());
    expect(holder.style.getPropertyValue("--virtual-dock-left")).toBe("");
  });
});
