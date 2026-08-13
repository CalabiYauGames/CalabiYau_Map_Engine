import { beforeEach, describe, expect, it, vi } from "vitest";

const STORAGE_KEY = "map-engine.view-preferences.v1";

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

describe("view preferences", () => {
  it("starts with the grid disabled and shortcut hints enabled", async () => {
    const { useViewPreferencesStore } = await import("../state/viewPreferencesStore");
    expect(useViewPreferencesStore.getState().gridVisible).toBe(false);
    expect(useViewPreferencesStore.getState().showShortcutHints).toBe(true);
  });

  it("restores the saved grid choice", async () => {
    let module = await import("../state/viewPreferencesStore");
    module.useViewPreferencesStore.getState().setGridVisible(true);

    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null")).toEqual({
      state: { gridVisible: true, showShortcutHints: true },
      version: 1,
    });

    vi.resetModules();
    module = await import("../state/viewPreferencesStore");
    expect(module.useViewPreferencesStore.getState().gridVisible).toBe(true);
  });

  it("persists an explicit switch back to the disabled default", async () => {
    let module = await import("../state/viewPreferencesStore");
    module.useViewPreferencesStore.getState().setGridVisible(true);
    module.useViewPreferencesStore.getState().setGridVisible(false);

    vi.resetModules();
    module = await import("../state/viewPreferencesStore");
    expect(module.useViewPreferencesStore.getState().gridVisible).toBe(false);
  });

  it("falls back to disabled for invalid persisted values", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      state: { gridVisible: "yes" },
      version: 1,
    }));

    const { useViewPreferencesStore } = await import("../state/viewPreferencesStore");
    expect(useViewPreferencesStore.getState().gridVisible).toBe(false);
  });

  it("restores an explicit choice to hide shortcut hints", async () => {
    let module = await import("../state/viewPreferencesStore");
    module.useViewPreferencesStore.getState().setShowShortcutHints(false);

    vi.resetModules();
    module = await import("../state/viewPreferencesStore");
    expect(module.useViewPreferencesStore.getState().showShortcutHints).toBe(false);
  });

  it("enables shortcut hints for old or invalid persisted preferences", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      state: { gridVisible: true, showShortcutHints: "no" },
      version: 1,
    }));

    let module = await import("../state/viewPreferencesStore");
    expect(module.useViewPreferencesStore.getState().showShortcutHints).toBe(true);

    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      state: { gridVisible: true },
      version: 1,
    }));
    vi.resetModules();
    module = await import("../state/viewPreferencesStore");
    expect(module.useViewPreferencesStore.getState().showShortcutHints).toBe(true);
  });
});
