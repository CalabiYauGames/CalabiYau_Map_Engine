import { afterEach, describe, expect, it } from "vitest";
import { EDIT_TOOLS, TRANSFORM_MODES, type EditTool } from "../state/editorStore";
import { DEFAULT_SHORTCUT_BINDINGS } from "../state/shortcutStore";
import {
  SHORTCUT_SECTIONS,
  contextualShortcuts,
  shouldOpenShortcutHelp,
  type ShortcutContext,
  type ShortcutHelpKeystroke,
} from "../ui/shortcuts";

const base: ShortcutContext = {
  hasScene: true,
  editing: true,
  tool: "select",
  selectionCount: 0,
  viewerSelection: false,
  hasRegion: false,
  dragKind: null,
  awaitingRegionPoint: false,
  pasting: false,
  hasClipboard: false,
  pendingPair: false,
  connecting: false,
  canUndo: false,
  canRedo: false,
  canOpenSelectionParameters: false,
  canOpenTowerModuleSettings: false,
};

function context(patch: Partial<ShortcutContext> = {}): ShortcutContext {
  return { ...base, ...patch };
}

function ids(patch: Partial<ShortcutContext> = {}): string[] {
  return contextualShortcuts(context(patch)).map((entry) => entry.id);
}

function keystroke(patch: Partial<ShortcutHelpKeystroke> = {}): ShortcutHelpKeystroke {
  return {
    key: "F1",
    code: "F1",
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    target: document.body,
    ...patch,
  };
}

afterEach(() => { document.body.replaceChildren(); });

describe("complete shortcut reference", () => {
  it("takes edit-tool and transformer bindings from their runtime tables", () => {
    const entries = SHORTCUT_SECTIONS.flatMap((section) => section.entries);
    for (const tool of EDIT_TOOLS) {
      expect(entries.find((entry) => entry.id === `tool-${tool.id}`)?.keys).toEqual([tool.key]);
    }
    for (const mode of TRANSFORM_MODES) {
      expect(entries.find((entry) => entry.id === `transform-${mode.id}`)?.keys).toEqual([mode.key]);
    }
  });

  it("documents global, editor, region, clipboard, and workspace commands", () => {
    const ids = new Set(SHORTCUT_SECTIONS.flatMap((section) => section.entries.map((entry) => entry.id)));
    for (const id of [
      "help", "fullscreen", "close-overlay", "edit-mode", "home", "viewer-focus", "editor-undo", "editor-redo", "editor-save",
      "editor-copy", "editor-cut", "editor-paste", "editor-delete", "region-draw", "region-resize",
      "region-apply", "selection-parameters", "tower-module-settings", "transform-snap", "tree-open", "tree-rename", "tree-delete", "tree-all",
    ]) expect(ids.has(id), id).toBe(true);
  });
});

describe("contextual shortcut hints", () => {
  it("leaves only the persistent F1 button before a scene exists", () => {
    expect(ids({ hasScene: false, editing: false })).toEqual([]);
  });

  it("adds focus and details only for a viewer selection", () => {
    expect(ids({ editing: false })).toEqual([
      "viewer-select", "camera-look", "camera-move", "edit-mode",
    ]);
    expect(ids({ editing: false, viewerSelection: true })).toEqual([
      "viewer-select", "viewer-focus", "viewer-menu", "camera-look",
    ]);
  });

  it("lets transient editor operations replace generic hints", () => {
    expect(ids({ pasting: true, pendingPair: true, connecting: true })).toEqual([
      "paste-place", "paste-rotate", "editor-cancel",
    ]);
    expect(ids({ pendingPair: true, connecting: true })).toEqual(["pair-place", "editor-cancel"]);
    expect(ids({ connecting: true })).toEqual(["connect-pick", "editor-cancel"]);
  });

  it("shows the controls that can act on a standing or dragged region", () => {
    expect(ids({ hasRegion: true })).toEqual([
      "region-apply", "region-resize", "editor-copy", "editor-cancel",
    ]);
    expect(ids({ hasRegion: true, dragKind: "region" })).toEqual(["region-drag-height"]);
    expect(ids({ hasRegion: true, dragKind: "face" })).toEqual(["region-drag-height"]);
    expect(ids({
      hasRegion: true,
      dragKind: "region",
      awaitingRegionPoint: true,
    })).toEqual(["region-second-point", "editor-cancel"]);
    const pending = contextualShortcuts(context({
      hasRegion: true,
      dragKind: "region",
      awaitingRegionPoint: true,
    }));
    expect(pending[0]).toMatchObject({
      id: "region-second-point",
      keys: ["中键单击"],
      action: "确定区域选框第二点",
    });
  });

  it("uses transformer modes only in transformer context", () => {
    expect(ids({ tool: "transform", selectionCount: 1 })).toEqual([
      "transform-modes", "transform-drag", "transform-snap", "editor-delete",
    ]);
    expect(ids({ tool: "select", selectionCount: 1 })).toEqual([
      "editor-move", "editor-rotate", "editor-copy", "editor-delete",
    ]);
  });

  it("surfaces G and V only when their current editor context supports them", () => {
    expect(ids({ selectionCount: 1, canOpenSelectionParameters: true })).toEqual([
      "selection-parameters", "editor-move", "editor-rotate", "editor-copy",
    ]);
    expect(ids({ canOpenTowerModuleSettings: true })).toEqual([
      "tower-module-settings", "tool-primary", "region-draw", "editor-save",
    ]);
    expect(ids({
      selectionCount: 1,
      canOpenSelectionParameters: true,
      canOpenTowerModuleSettings: true,
    })).toEqual([
      "selection-parameters", "tower-module-settings", "editor-move", "editor-rotate",
    ]);
  });

  it.each(EDIT_TOOLS.map((tool) => tool.id))("offers a primary action for the %s tool", (tool) => {
    const hints = contextualShortcuts(context({ tool: tool as EditTool }));
    expect(hints[0]?.id).toBe("tool-primary");
    expect(hints[0]?.action.length).toBeGreaterThan(0);
  });

  it("only offers stateful history and clipboard commands when usable", () => {
    expect(ids()).not.toContain("editor-paste");
    expect(ids()).not.toContain("editor-undo");
    expect(ids({ hasClipboard: true, canUndo: true })).toEqual([
      "tool-primary", "region-draw", "editor-paste", "editor-undo",
    ]);
    expect(ids({ canRedo: true })).toContain("editor-redo");
  });

  it("keeps every contextual set compact enough for the viewport corner", () => {
    const variants: Partial<ShortcutContext>[] = [
      { editing: false, viewerSelection: true },
      { pasting: true },
      { pendingPair: true },
      { connecting: true },
      { hasRegion: true },
      { dragKind: "region" },
      { tool: "transform", selectionCount: 1 },
      { selectionCount: 1 },
      { selectionCount: 1, canOpenSelectionParameters: true, canOpenTowerModuleSettings: true },
      { hasClipboard: true, canUndo: true },
    ];
    for (const variant of variants) expect(ids(variant).length, JSON.stringify(variant)).toBeLessThanOrEqual(4);
  });
});

describe("F1 help routing", () => {
  it("accepts an unmodified, non-repeating F1", () => {
    expect(shouldOpenShortcutHelp(keystroke())).toBe(true);
    expect(shouldOpenShortcutHelp(keystroke({ key: "Unidentified" }))).toBe(true);
  });

  it("does not rely on the target being a viewport", () => {
    const input = document.body.appendChild(document.createElement("input"));
    const tree = document.body.appendChild(document.createElement("div"));
    tree.className = "workspace-tree";
    expect(shouldOpenShortcutHelp(keystroke({ target: input }))).toBe(true);
    // An actionable tree rename stops propagation in WorkspacePanel. If it did
    // bubble, it was unclaimed and therefore remains the global help shortcut.
    expect(shouldOpenShortcutHelp(keystroke({ target: tree }))).toBe(true);
  });

  it("keeps F2 available to file-tree rename after help moves to F1", () => {
    const tree = document.body.appendChild(document.createElement("div"));
    const row = tree.appendChild(document.createElement("button"));
    let opened = 0;
    const global = (event: KeyboardEvent): void => { if (shouldOpenShortcutHelp(event)) opened += 1; };
    const rename = (event: KeyboardEvent): void => {
      if (event.key === "F2") event.stopPropagation();
    };
    tree.addEventListener("keydown", rename);
    window.addEventListener("keydown", global);
    row.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", code: "F2", bubbles: true }));
    expect(opened).toBe(0);

    tree.removeEventListener("keydown", rename);
    row.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", code: "F2", bubbles: true }));
    expect(opened).toBe(0);
    row.dispatchEvent(new KeyboardEvent("keydown", { key: "F1", code: "F1", bubbles: true }));
    expect(opened).toBe(1);
    window.removeEventListener("keydown", global);
  });

  it("rejects modified, held, and unrelated keys", () => {
    expect(shouldOpenShortcutHelp(keystroke({ ctrlKey: true }))).toBe(false);
    expect(shouldOpenShortcutHelp(keystroke({ shiftKey: true }))).toBe(false);
    expect(shouldOpenShortcutHelp(keystroke({ repeat: true }))).toBe(false);
    expect(shouldOpenShortcutHelp(keystroke({ key: "F3", code: "F3" }))).toBe(false);
  });

  it("uses the persisted binding instead of keeping F1 hard-coded", () => {
    const bindings = { ...DEFAULT_SHORTCUT_BINDINGS, help: [{ code: "F3", primary: false, alt: false, shift: false }] };
    expect(shouldOpenShortcutHelp(keystroke(), bindings)).toBe(false);
    expect(shouldOpenShortcutHelp(keystroke({ key: "F3", code: "F3" }), bindings)).toBe(true);
  });

  it("does not turn a bare-letter help binding into text input", () => {
    const bindings = { ...DEFAULT_SHORTCUT_BINDINGS, help: [{ code: "KeyH", primary: false, alt: false, shift: false }] };
    const input = document.body.appendChild(document.createElement("input"));
    const textarea = document.body.appendChild(document.createElement("textarea"));
    const editable = document.body.appendChild(document.createElement("div"));
    editable.setAttribute("contenteditable", "true");
    const child = editable.appendChild(document.createElement("span"));
    const letter = { key: "h", code: "KeyH" };

    expect(shouldOpenShortcutHelp(keystroke({ ...letter, target: input }), bindings)).toBe(false);
    expect(shouldOpenShortcutHelp(keystroke({ ...letter, target: textarea }), bindings)).toBe(false);
    expect(shouldOpenShortcutHelp(keystroke({ ...letter, target: child }), bindings)).toBe(false);
    expect(shouldOpenShortcutHelp(keystroke({ ...letter, target: document.body }), bindings)).toBe(true);
  });

  it("keeps function keys and modified letter bindings available from fields", () => {
    const input = document.body.appendChild(document.createElement("input"));
    expect(shouldOpenShortcutHelp(keystroke({ target: input }))).toBe(true);
    const bindings = { ...DEFAULT_SHORTCUT_BINDINGS, help: [{ code: "KeyH", primary: true, alt: false, shift: false }] };
    expect(shouldOpenShortcutHelp(keystroke({
      key: "h", code: "KeyH", ctrlKey: true, target: input,
    }), bindings)).toBe(true);
  });

  it("opens above another modal so help remains global", () => {
    const modal = document.body.appendChild(document.createElement("section"));
    modal.setAttribute("aria-modal", "true");
    expect(shouldOpenShortcutHelp(keystroke())).toBe(true);
  });

  it("ignores defaultPrevented because the keyboard guard claims browser F-keys in capture", () => {
    const event = keystroke() as ShortcutHelpKeystroke & { defaultPrevented: boolean };
    event.defaultPrevented = true;
    expect(shouldOpenShortcutHelp(event)).toBe(true);
  });
});
