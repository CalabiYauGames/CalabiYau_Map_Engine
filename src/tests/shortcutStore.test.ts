import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SHORTCUT_BINDINGS,
  migrateShortcutState,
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

  it("migrates only the former F2 help default and retains custom bindings", () => {
    const legacy = {
      bindings: {
        ...DEFAULT_SHORTCUT_BINDINGS,
        help: [{ code: "F2", primary: false, alt: false, shift: false }],
        "editor-save": [{ code: "KeyK", primary: true, alt: false, shift: false }],
      },
    };
    const migrated = migrateShortcutState(legacy, 1) as typeof legacy;
    expect(migrated.bindings.help).toEqual(DEFAULT_SHORTCUT_BINDINGS.help);
    expect(migrated.bindings["editor-save"]).toEqual([{ code: "KeyK", primary: true, alt: false, shift: false }]);

    const custom = {
      bindings: { ...legacy.bindings, help: [{ code: "F3", primary: false, alt: false, shift: false }] },
    };
    expect(migrateShortcutState(custom, 1)).toBe(custom);
    const migratedV2 = migrateShortcutState(legacy, 2) as typeof legacy;
    expect(migratedV2.bindings["selection-drill"]).toEqual(DEFAULT_SHORTCUT_BINDINGS["selection-drill"]);
    expect(migrateShortcutState(legacy, 3)).toBe(legacy);
  });

  it("moves untouched 3/4/5 tool keys to the 变换器-third order", () => {
    const digit = (n: number) => [{ code: `Digit${n}`, primary: false, alt: false, shift: false }];
    const legacy = {
      bindings: {
        ...DEFAULT_SHORTCUT_BINDINGS,
        "tool-paint": digit(3),
        "tool-erase": digit(4),
        "tool-transform": digit(5),
      },
    };
    const migrated = migrateShortcutState(legacy, 3) as typeof legacy;
    expect(migrated.bindings["tool-transform"]).toEqual(digit(3));
    expect(migrated.bindings["tool-paint"]).toEqual(digit(4));
    expect(migrated.bindings["tool-erase"]).toEqual(digit(5));

    // A key the user chose stays put, and a move that would collide with it is skipped.
    const custom = { bindings: { ...legacy.bindings, "tool-erase": digit(3) } };
    const kept = migrateShortcutState({ bindings: { ...legacy.bindings, "tool-paint": digit(9) } }, 3) as typeof legacy;
    expect(kept.bindings["tool-paint"]).toEqual(digit(9));
    expect(kept.bindings["tool-transform"]).toEqual(digit(3));
    expect(kept.bindings["tool-erase"]).toEqual(digit(5));
    expect(migrateShortcutState(custom, 3)).toBe(custom);
    expect(migrateShortcutState(legacy, 4)).toBe(legacy);
  });

  it("keeps legacy custom F1, G, and V bindings ahead of newly introduced defaults", () => {
    const legacy = {
      bindings: {
        ...Object.fromEntries(Object.entries(DEFAULT_SHORTCUT_BINDINGS).filter(([id]) => (
          id !== "selection-parameters" && id !== "tower-module-settings"
        ))),
        help: [{ code: "F2", primary: false, alt: false, shift: false }],
        home: [{ code: "F1", primary: false, alt: false, shift: false }],
        "viewer-focus": [{ code: "KeyG", primary: false, alt: false, shift: false }],
        "tool-place": [{ code: "KeyV", primary: false, alt: false, shift: false }],
      },
    };

    const migrated = migrateShortcutState(legacy, 1) as typeof legacy;
    const sanitized = sanitizeShortcutBindings(migrated.bindings);
    expect(sanitized.help).toEqual([{ code: "F2", primary: false, alt: false, shift: false }]);
    expect(sanitized.home).toEqual([{ code: "F1", primary: false, alt: false, shift: false }]);
    expect(sanitized["viewer-focus"]).toEqual([{ code: "KeyG", primary: false, alt: false, shift: false }]);
    expect(sanitized["tool-place"]).toEqual([{ code: "KeyV", primary: false, alt: false, shift: false }]);
    expect(sanitized["selection-parameters"]).toEqual([]);
    expect(sanitized["tower-module-settings"]).toEqual([]);
    expect(shortcutBindingConflicts("help", sanitized.help[0], sanitized)).not.toContain("tree-rename");
  });

  it("hydrates a version-1 store through the migration", async () => {
    const bindings = Object.fromEntries(Object.entries(DEFAULT_SHORTCUT_BINDINGS).filter(([id]) => (
      id !== "selection-parameters" && id !== "tower-module-settings"
    ))) as Record<string, unknown>;
    bindings.help = [{ code: "F2", primary: false, alt: false, shift: false }];
    bindings["editor-save"] = [{ code: "KeyK", primary: true, alt: false, shift: false }];
    localStorage.setItem("map-engine.shortcuts.v1", JSON.stringify({ state: { bindings }, version: 1 }));

    await useShortcutStore.persist.rehydrate();

    expect(useShortcutStore.getState().bindings.help).toEqual(DEFAULT_SHORTCUT_BINDINGS.help);
    expect(useShortcutStore.getState().bindings["editor-save"]).toEqual([
      { code: "KeyK", primary: true, alt: false, shift: false },
    ]);
    expect(useShortcutStore.getState().bindings["selection-parameters"]).toEqual(DEFAULT_SHORTCUT_BINDINGS["selection-parameters"]);
    expect(useShortcutStore.getState().bindings["tower-module-settings"]).toEqual(DEFAULT_SHORTCUT_BINDINGS["tower-module-settings"]);
  });

  it("provides separate defaults for selection attributes and tower modules", () => {
    expect(DEFAULT_SHORTCUT_BINDINGS["selection-drill"][0]?.code).toBe("KeyC");
    expect(DEFAULT_SHORTCUT_BINDINGS["selection-parameters"][0]?.code).toBe("KeyG");
    expect(DEFAULT_SHORTCUT_BINDINGS["tower-module-settings"][0]?.code).toBe("KeyV");
    expect(DEFAULT_SHORTCUT_BINDINGS.help[0]?.code).toBe("F1");
    expect(DEFAULT_SHORTCUT_BINDINGS["tree-rename"][0]?.code).toBe("F2");
  });

  it("keeps movement bindings modifier-free and reserves browser escape keys", () => {
    expect(shortcutBindingFromEvent(key("KeyI", { ctrlKey: true }), "camera-forward")).toEqual({
      code: "KeyI", primary: false, alt: false, shift: false,
    });
    expect(shortcutBindingFromEvent(key("Tab"), "help")).toBeNull();
    expect(shortcutBindingFromEvent(key("F11"), "help")).toBeNull();
    expect(shortcutBindingFromEvent(key("ShiftLeft", { shiftKey: true }), "editor-save")).toBeNull();
    expect(shortcutBindingFromEvent(key("ControlLeft", { ctrlKey: true }), "camera-forward")).toBeNull();
    expect(shortcutBindingFromEvent(key("KeyB", { ctrlKey: true, altKey: true, shiftKey: true }), "selection-drill")).toEqual({
      code: "KeyB", primary: false, alt: false, shift: false,
    });
  });

  it("does not claim the new drill default when a legacy custom binding already uses C", () => {
    const legacy = {
      bindings: {
        ...Object.fromEntries(Object.entries(DEFAULT_SHORTCUT_BINDINGS).filter(([id]) => id !== "selection-drill")),
        "viewer-focus": [{ code: "KeyC", primary: false, alt: false, shift: false }],
      },
    };
    const migrated = migrateShortcutState(legacy, 2) as { bindings: Record<string, unknown> };
    expect(migrated.bindings["selection-drill"]).toEqual([]);
    const sanitized = sanitizeShortcutBindings(migrated.bindings);
    expect(sanitized["viewer-focus"]).toEqual([{ code: "KeyC", primary: false, alt: false, shift: false }]);
    expect(sanitized["selection-drill"]).toEqual([]);
  });

  it("finds edited chord conflicts but keeps intentional default context reuse", () => {
    const bindings = sanitizeShortcutBindings(DEFAULT_SHORTCUT_BINDINGS);
    expect(shortcutBindingConflicts("help", {
      code: "KeyF", primary: false, alt: false, shift: false,
    }, bindings)).toContain("viewer-focus");
    expect(shortcutBindingConflicts("help", {
      code: "F1", primary: false, alt: false, shift: false,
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
