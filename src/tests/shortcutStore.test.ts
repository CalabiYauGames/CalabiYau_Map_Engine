import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SHORTCUT_BINDINGS,
  sanitizeShortcutBindings,
  shortcutBindingConflicts,
  shortcutBindingFromEvent,
  shortcutBindingLabel,
  shortcutMatches,
  useShortcutStore,
} from "../state/shortcutStore";

function key(code: string, options: Partial<KeyboardEventInit> = {}): KeyboardEvent {
  return new KeyboardEvent("keydown", { code, key: code, ...options });
}

afterEach(() => {
  useShortcutStore.getState().resetAll();
  localStorage.clear();
});

describe("custom shortcut bindings", () => {
  it("captures chords as physical keys and matches Command as Ctrl", () => {
    const binding = shortcutBindingFromEvent(key("KeyK", { ctrlKey: true, shiftKey: true }), "editor-save");
    expect(binding).toEqual({ code: "KeyK", primary: true, alt: false, shift: true });
    const bindings = { ...sanitizeShortcutBindings(DEFAULT_SHORTCUT_BINDINGS), "editor-save": [binding!] };
    expect(shortcutMatches(key("KeyK", { metaKey: true, shiftKey: true }), "editor-save", bindings)).toBe(true);
    expect(shortcutMatches(key("KeyK", { ctrlKey: true }), "editor-save", bindings)).toBe(false);
    expect(shortcutBindingLabel(binding!)).toBe("Ctrl+Shift+K");
  });

  it("updates, persists, resets, and repairs incomplete stored data", () => {
    useShortcutStore.getState().setBinding("help", { code: "F3", primary: false, alt: false, shift: false });
    expect(useShortcutStore.getState().bindings.help[0]?.code).toBe("F3");
    expect(localStorage.getItem("map-engine.shortcuts.v1")).toContain("F3");
    useShortcutStore.getState().resetBinding("help");
    expect(useShortcutStore.getState().bindings.help).toEqual(DEFAULT_SHORTCUT_BINDINGS.help);

    const repaired = sanitizeShortcutBindings({ help: [], "editor-save": [{ code: "KeyK", primary: true, alt: false, shift: false }] });
    expect(repaired.help).toEqual(DEFAULT_SHORTCUT_BINDINGS.help);
    expect(repaired["editor-save"][0]?.code).toBe("KeyK");
    expect(repaired.home).toEqual(DEFAULT_SHORTCUT_BINDINGS.home);
  });

  it("keeps movement bindings modifier-free and reserves browser escape keys", () => {
    expect(shortcutBindingFromEvent(key("KeyI", { ctrlKey: true }), "camera-forward")).toEqual({
      code: "KeyI", primary: false, alt: false, shift: false,
    });
    expect(shortcutBindingFromEvent(key("Tab"), "help")).toBeNull();
    expect(shortcutBindingFromEvent(key("F11"), "help")).toBeNull();
    expect(shortcutBindingFromEvent(key("ShiftLeft", { shiftKey: true }), "editor-save")).toBeNull();
    expect(shortcutBindingFromEvent(key("ControlLeft", { ctrlKey: true }), "camera-forward")).toBeNull();
  });

  it("finds edited chord conflicts but keeps intentional default context reuse", () => {
    const bindings = sanitizeShortcutBindings(DEFAULT_SHORTCUT_BINDINGS);
    expect(shortcutBindingConflicts("help", {
      code: "KeyF", primary: false, alt: false, shift: false,
    }, bindings)).toContain("viewer-focus");
    expect(shortcutBindingConflicts("help", {
      code: "F2", primary: false, alt: false, shift: false,
    }, bindings)).toEqual([]);
    expect(shortcutBindingConflicts("editor-copy", {
      code: "KeyC", primary: true, alt: false, shift: false,
    }, bindings)).toEqual([]);
  });

  it("keeps store writes and single-command resets from creating conflicts", () => {
    const f3 = { code: "F3", primary: false, alt: false, shift: false };
    const keyF = { code: "KeyF", primary: false, alt: false, shift: false };
    useShortcutStore.getState().setBinding("viewer-focus", f3);
    useShortcutStore.getState().setBinding("help", keyF);
    expect(useShortcutStore.getState().bindings.help).toEqual([keyF]);

    useShortcutStore.getState().setBinding("home", keyF);
    expect(useShortcutStore.getState().bindings.home).toEqual(DEFAULT_SHORTCUT_BINDINGS.home);
    useShortcutStore.getState().resetBinding("viewer-focus");
    expect(useShortcutStore.getState().bindings["viewer-focus"]).toEqual([f3]);
  });

  it("repairs legacy persisted conflicts without dropping unrelated custom bindings", () => {
    const sanitized = sanitizeShortcutBindings({
      help: [{ code: "KeyF", primary: false, alt: false, shift: false }],
      home: [{ code: "F4", primary: false, alt: false, shift: false }],
      "viewer-focus": [{ code: "F4", primary: false, alt: false, shift: false }],
      "editor-save": [{ code: "KeyK", primary: true, alt: false, shift: false }],
    });
    expect(sanitized.help).toEqual(DEFAULT_SHORTCUT_BINDINGS.help);
    expect(sanitized["viewer-focus"]).toEqual(DEFAULT_SHORTCUT_BINDINGS["viewer-focus"]);
    expect(sanitized.home).toEqual([{ code: "F4", primary: false, alt: false, shift: false }]);
    expect(sanitized["editor-save"]).toEqual([{ code: "KeyK", primary: true, alt: false, shift: false }]);
    expect(sanitized["tree-rename"]).toEqual(DEFAULT_SHORTCUT_BINDINGS["tree-rename"]);
  });

  it("keeps a conflict-free reassignment after the old owner moved away", () => {
    const sanitized = sanitizeShortcutBindings({
      help: [{ code: "KeyF", primary: false, alt: false, shift: false }],
      "viewer-focus": [{ code: "F3", primary: false, alt: false, shift: false }],
    });
    expect(sanitized.help).toEqual([{ code: "KeyF", primary: false, alt: false, shift: false }]);
    expect(sanitized["viewer-focus"]).toEqual([{ code: "F3", primary: false, alt: false, shift: false }]);
  });
});
