import { beforeEach, describe, expect, it, vi } from "vitest";

const STORAGE_KEY = "map-engine.view-preferences.v1";

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

describe("view preferences", () => {
  it("starts with the grid disabled when no preference was saved", async () => {
    const { useViewPreferencesStore } = await import("../state/viewPreferencesStore");
    expect(useViewPreferencesStore.getState().gridVisible).toBe(false);
  });

  it("restores the saved grid choice", async () => {
    let module = await import("../state/viewPreferencesStore");
    module.useViewPreferencesStore.getState().setGridVisible(true);

    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null")).toEqual({
      state: { gridVisible: true },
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
});
