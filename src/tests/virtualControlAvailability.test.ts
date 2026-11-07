// 中文：虚拟按键可用性测试——查看器全隐藏、编辑门槛、只读禁用，以及手势进行中的例外。
import { describe, expect, it } from "vitest";
import { VIRTUAL_CONTROL_IDS } from "../ui/virtual/virtualControlCatalog";
import { virtualControlAvailability } from "../ui/virtual/virtualControlAvailability";
import type { VirtualControlId, VirtualControlsContext } from "../ui/virtual/virtualControlTypes";

/** A viewer with a scene loaded and nothing else going on. */
const VIEWING: VirtualControlsContext = {
  hasScene: true,
  editing: false,
  editable: false,
  editJobActive: false,
  canToggleEditing: true,
  tool: "select",
  selectionCount: 0,
  hasRegion: false,
  regionAvailable: true,
  dragActive: false,
  awaitingRegionPoint: false,
  canUndo: false,
  canRedo: false,
  canPaste: false,
  towerAvailable: false,
  menuAvailable: false,
  selectionPanelAvailable: false,
  canFocus: false,
};

/** Edit mode on, writable, empty selection. */
const EDITING: VirtualControlsContext = { ...VIEWING, editing: true, editable: true };

function ctx(overrides: Partial<VirtualControlsContext>): VirtualControlsContext {
  return { ...EDITING, ...overrides };
}

const CAMERA_ALWAYS: readonly VirtualControlId[] = [
  "move-stick", "look-pad", "fly-up", "fly-down", "boost", "speed", "home", "more",
];

describe("virtual control availability without a scene", () => {
  it("keeps the camera and more menu available before a map is loaded", () => {
    for (const id of CAMERA_ALWAYS) {
      expect(virtualControlAvailability(id, { ...VIEWING, hasScene: false }), id).toBe("enabled");
    }
    for (const id of VIRTUAL_CONTROL_IDS) {
      if (CAMERA_ALWAYS.includes(id) || id === "focus") continue;
      expect(virtualControlAvailability(id, { ...VIEWING, hasScene: false }), id).toBe("hidden");
    }
    expect(virtualControlAvailability("focus", { ...VIEWING, hasScene: false })).toBe("disabled");
  });
});

describe("virtual control availability in the viewer", () => {
  it("keeps the camera controls live and hides the editor ones", () => {
    for (const id of CAMERA_ALWAYS) expect(virtualControlAvailability(id, VIEWING), id).toBe("enabled");
    for (const id of ["tool-picker", "undo", "delete", "nudge-pad", "save", "shift"] as VirtualControlId[]) {
      expect(virtualControlAvailability(id, VIEWING), id).toBe("hidden");
    }
  });

  it("shows 编辑 only where edit mode can be entered", () => {
    expect(virtualControlAvailability("edit-toggle", VIEWING)).toBe("enabled");
    expect(virtualControlAvailability("edit-toggle", { ...VIEWING, canToggleEditing: false })).toBe("hidden");
    // A Prefab stage or a read-only map: still no door, even while editing.
    expect(virtualControlAvailability("edit-toggle", ctx({ canToggleEditing: false }))).toBe("hidden");
  });

  it("enables 聚焦 from a viewer pick only, as viewer-focus acts on nothing else", () => {
    expect(virtualControlAvailability("focus", VIEWING)).toBe("disabled");
    expect(virtualControlAvailability("focus", { ...VIEWING, canFocus: true })).toBe("enabled");
    // An editor selection is not a viewer pick: F would do nothing with it.
    expect(virtualControlAvailability("focus", ctx({ selectionCount: 2 }))).toBe("disabled");
  });
});

describe("virtual control availability while editing", () => {
  it("greys out every editor control on a read-only session", () => {
    const readOnly = ctx({ editable: false, canUndo: true, selectionCount: 3, hasRegion: true, canFocus: true });
    for (const id of VIRTUAL_CONTROL_IDS) {
      const expected = CAMERA_ALWAYS.includes(id) ? "enabled"
        : id === "focus" ? "enabled"
        : id === "edit-toggle" ? "enabled"
        : "disabled";
      expect(virtualControlAvailability(id, readOnly), id).toBe(expected);
    }
  });

  it("follows App's edit-job gate: everything blocked but 应用, and the controls that run no command", () => {
    const busy = ctx({
      editJobActive: true,
      selectionCount: 3,
      hasRegion: true,
      canPaste: true,
      menuAvailable: true,
      towerAvailable: true,
    });
    // App lets 应用 queue behind a running job, and 编辑 is refused like the rest.
    expect(virtualControlAvailability("region-apply", busy)).toBe("enabled");
    expect(virtualControlAvailability("edit-toggle", busy)).toBe("disabled");
    for (const id of ["tool-picker", "delete", "rotate-cw", "cancel", "nudge-pad", "copy", "cut", "paste",
      "duplicate", "params", "tower", "save"] as VirtualControlId[]) {
      expect(virtualControlAvailability(id, busy), id).toBe("disabled");
    }
    // Latches and 菜单 dispatch no blocked command.
    for (const id of ["shift", "ctrl", "drill", "region-mode", "menu"] as VirtualControlId[]) {
      expect(virtualControlAvailability(id, busy), id).toBe("enabled");
    }
    // The 选中内容 panel stays reachable: on a phone its rail is hidden and 详情 is the only way in.
    expect(virtualControlAvailability("inspector", ctx({ editJobActive: true, selectionPanelAvailable: true }))).toBe("enabled");
  });

  it("gates the history buttons on the history", () => {
    expect(virtualControlAvailability("undo", EDITING)).toBe("disabled");
    expect(virtualControlAvailability("redo", EDITING)).toBe("disabled");
    expect(virtualControlAvailability("undo", ctx({ canUndo: true }))).toBe("enabled");
    expect(virtualControlAvailability("redo", ctx({ canRedo: true }))).toBe("enabled");
  });

  it("gates the selection buttons on a selection, a region, or the clipboard", () => {
    const selected = ctx({ selectionCount: 1 });
    const region = ctx({ hasRegion: true });

    expect(virtualControlAvailability("delete", EDITING)).toBe("disabled");
    expect(virtualControlAvailability("delete", selected)).toBe("enabled");
    expect(virtualControlAvailability("delete", region)).toBe("enabled");

    // 复制 works on a region; 剪切 / 副本 / 属性 need real actors.
    expect(virtualControlAvailability("copy", region)).toBe("enabled");
    expect(virtualControlAvailability("cut", region)).toBe("disabled");
    expect(virtualControlAvailability("duplicate", region)).toBe("disabled");
    expect(virtualControlAvailability("params", region)).toBe("disabled");
    for (const id of ["copy", "cut", "duplicate", "params"] as VirtualControlId[]) {
      expect(virtualControlAvailability(id, selected), id).toBe("enabled");
    }

    expect(virtualControlAvailability("paste", EDITING)).toBe("disabled");
    expect(virtualControlAvailability("paste", ctx({ canPaste: true }))).toBe("enabled");
  });

  it("hides the controls that would have nothing to act on", () => {
    expect(virtualControlAvailability("region-apply", EDITING)).toBe("hidden");
    expect(virtualControlAvailability("region-apply", ctx({ hasRegion: true }))).toBe("enabled");

    expect(virtualControlAvailability("nudge-pad", EDITING)).toBe("hidden");
    expect(virtualControlAvailability("nudge-pad", ctx({ selectionCount: 1 }))).toBe("enabled");
    expect(virtualControlAvailability("nudge-pad", ctx({ hasRegion: true }))).toBe("enabled");

    expect(virtualControlAvailability("tower", EDITING)).toBe("hidden");
    expect(virtualControlAvailability("tower", ctx({ towerAvailable: true }))).toBe("enabled");

    expect(virtualControlAvailability("menu", EDITING)).toBe("hidden");
    expect(virtualControlAvailability("menu", ctx({ menuAvailable: true }))).toBe("enabled");
  });

  it("greys out 区域 while another gesture owns the press", () => {
    expect(virtualControlAvailability("region-mode", EDITING)).toBe("enabled");
    expect(virtualControlAvailability("region-mode", ctx({ regionAvailable: false }))).toBe("disabled");
  });

  it("keeps the always-on editor controls on", () => {
    for (const id of ["tool-picker", "rotate-cw", "rotate-ccw", "cancel", "shift", "ctrl", "drill", "save"] as VirtualControlId[]) {
      expect(virtualControlAvailability(id, EDITING), id).toBe("enabled");
    }
  });
});

describe("virtual control availability during a live gesture", () => {
  const dragging = ctx({
    dragActive: true,
    editing: true,
    editable: true,
    canUndo: true,
    canRedo: true,
    canPaste: true,
    selectionCount: 2,
    hasRegion: true,
    towerAvailable: true,
    menuAvailable: true,
  });

  it("disables the editor commands App refuses until the gesture commits", () => {
    for (const id of ["tool-picker", "undo", "redo", "delete", "rotate-cw", "rotate-ccw",
      "region-apply", "copy", "cut", "paste", "duplicate", "params", "tower", "save",
      "edit-toggle"] as VirtualControlId[]) {
      expect(virtualControlAvailability(id, dragging), id).toBe("disabled");
    }
  });

  it("keeps the nudge pad usable, and 取消 only while a corner is waiting, as App answers it", () => {
    expect(virtualControlAvailability("nudge-pad", dragging)).toBe("enabled");
    // A press-drag swallows editor-cancel in App, so the button must not look live.
    expect(virtualControlAvailability("cancel", dragging)).toBe("disabled");
    expect(virtualControlAvailability("cancel", { ...dragging, awaitingRegionPoint: true })).toBe("enabled");
    // The nudge pad appears for a drag even with nothing selected: that is how a
    // region corner is lifted on a phone.
    expect(virtualControlAvailability("nudge-pad", ctx({ dragActive: true }))).toBe("enabled");
  });

  it("keeps the latch toggles usable, since they only arm the next press", () => {
    for (const id of ["shift", "ctrl", "drill", "region-mode"] as VirtualControlId[]) {
      expect(virtualControlAvailability(id, dragging), id).toBe("enabled");
    }
  });

  it("leaves every camera control alone", () => {
    for (const id of CAMERA_ALWAYS) expect(virtualControlAvailability(id, dragging), id).toBe("enabled");
    expect(virtualControlAvailability("focus", { ...VIEWING, canFocus: true, dragActive: true })).toBe("enabled");
  });

  it("never upgrades a hidden or disabled control because of a drag", () => {
    const viewerDrag = { ...VIEWING, dragActive: true };
    expect(virtualControlAvailability("undo", viewerDrag)).toBe("hidden");
    expect(virtualControlAvailability("menu", ctx({ dragActive: true }))).toBe("hidden");
  });
});

describe("the 详情 stand-in for the 选中内容 rail", () => {
  it("appears only where the side panel exists, and only while editing", () => {
    expect(virtualControlAvailability("inspector", { ...VIEWING, selectionPanelAvailable: true })).toBe("hidden");
    expect(virtualControlAvailability("inspector", ctx({ selectionPanelAvailable: false }))).toBe("hidden");
    expect(virtualControlAvailability("inspector", ctx({ selectionPanelAvailable: true }))).toBe("enabled");
    // It runs no editor command, so a live drag does not disable it.
    expect(virtualControlAvailability("inspector", ctx({ selectionPanelAvailable: true, dragActive: true }))).toBe("enabled");
  });

  it("is the menu's counterpart: the 选中面板 setting offers exactly one of them", () => {
    const panel = ctx({ selectionPanelAvailable: true, menuAvailable: false });
    const menu = ctx({ selectionPanelAvailable: false, menuAvailable: true });
    expect([virtualControlAvailability("inspector", panel), virtualControlAvailability("menu", panel)]).toEqual(["enabled", "hidden"]);
    expect([virtualControlAvailability("inspector", menu), virtualControlAvailability("menu", menu)]).toEqual(["hidden", "enabled"]);
  });
});
