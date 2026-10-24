import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PAINT_ITEM_ID } from "../tools/imageMap/paintBlocks";

const STORAGE_KEY = "map-engine.editor.v1";

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

describe("persisted editor brushes", () => {
  it("persists native float32 RGB without quantising or limiting its range", async () => {
    let module = await import("../state/editorStore");
    module.useEditorStore.getState().setColor([-2, 0.1234567, 100]);
    expect(() => module.useEditorStore.getState().setColor([0, 3.5e38, 1])).toThrow("finite float32");
    vi.resetModules();
    module = await import("../state/editorStore");
    expect(module.useEditorStore.getState().color).toEqual([-2, Math.fround(0.1234567), 100]);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!).version).toBe(2);
  });

  it("does not reinterpret byte-era persisted colours as linear RGB", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      state: { color: [255, 128, 64] },
      version: 1,
    }));
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { useEditorStore } = await import("../state/editorStore");
      expect(useEditorStore.getState().color).toEqual([1, 1, 1]);
    } finally {
      error.mockRestore();
    }
  });

  it("keeps separate settings for place, paint and erase", async () => {
    let module = await import("../state/editorStore");
    const editor = module.useEditorStore.getState();
    editor.setBrush("place", { shape: "square", dimension: "volume", size: 9, spacingMode: "center", spacing: 2 });
    editor.setBrush("paint", { shape: "circle", dimension: "plane", size: 5, continuous: false });
    editor.setBrush("erase", { size: 3 });
    editor.setPlaceBrushPolicy("gaps");

    vi.resetModules();
    module = await import("../state/editorStore");
    const restored = module.useEditorStore.getState();
    expect(restored.brushes).toEqual({
      place: { shape: "square", dimension: "volume", size: 9, spacingMode: "center", spacing: 2, continuous: true },
      paint: { shape: "circle", dimension: "plane", size: 5, spacingMode: "edge", spacing: 1, continuous: false },
      erase: { shape: "point", dimension: "plane", size: 3, spacingMode: "edge", spacing: 1, continuous: true },
    });
    expect(restored.placeBrushPolicy).toBe("gaps");
  });

  it("adds safe single-cell defaults when current brush preferences are missing", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      state: { tool: "paint", color: [3, 5, 8], rotationIndex: 2 },
      version: 2,
    }));

    const { useEditorStore } = await import("../state/editorStore");
    const editor = useEditorStore.getState();
    expect(editor.tool).toBe("paint");
    expect(editor.color).toEqual([3, 5, 8]);
    expect(editor.brushes).toEqual({
      place: { shape: "point", dimension: "plane", size: 1, spacingMode: "edge", spacing: 1, continuous: true },
      paint: { shape: "point", dimension: "plane", size: 1, spacingMode: "edge", spacing: 1, continuous: true },
      erase: { shape: "point", dimension: "plane", size: 1, spacingMode: "edge", spacing: 1, continuous: true },
    });
  });

  it("drops the hidden MOSA settings actor from persisted and direct palette choices", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      state: { itemId: 999, recentItemIds: [7, 999, 1] },
      version: 2,
    }));

    const { useEditorStore } = await import("../state/editorStore");
    expect(useEditorStore.getState().itemId).toBe(DEFAULT_PAINT_ITEM_ID);
    expect(useEditorStore.getState().recentItemIds).toEqual([7, 1]);

    useEditorStore.getState().setItemId(999);
    expect(useEditorStore.getState().itemId).toBe(DEFAULT_PAINT_ITEM_ID);
    expect(useEditorStore.getState().recentItemIds).not.toContain(999);
  });

  it("normalizes malformed stored and setter values", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      state: {
        brushes: {
          place: { shape: "triangle", dimension: "depth", size: 200, spacingMode: "diagonal", spacing: -4, continuous: "yes" },
          paint: { shape: "circle", size: 4, spacing: 99, continuous: false },
        },
        placeBrushPolicy: "destroy",
      },
      version: 2,
    }));

    const { useEditorStore } = await import("../state/editorStore");
    let editor = useEditorStore.getState();
    expect(editor.brushes.place).toEqual({ shape: "point", dimension: "plane", size: 201, spacingMode: "edge", spacing: 1, continuous: true });
    expect(editor.brushes.paint).toEqual({ shape: "circle", dimension: "plane", size: 5, spacingMode: "edge", spacing: 99, continuous: false });
    expect(editor.brushes.erase.size).toBe(1);
    expect(editor.placeBrushPolicy).toBe("replace");

    editor.setBrush("erase", { size: 8, spacing: Number.NaN });
    editor = useEditorStore.getState();
    expect(editor.brushes.erase.size).toBe(9);
    expect(editor.brushes.erase.spacing).toBe(1);
  });

  it("adapts centre spacing to brush size while keeping direct edits authoritative", async () => {
    const { useEditorStore } = await import("../state/editorStore");
    let editor = useEditorStore.getState();
    editor.setBrush("erase", { shape: "square", size: 5, spacingMode: "center" });
    expect(useEditorStore.getState().brushes.erase.spacing).toBe(5);

    editor = useEditorStore.getState();
    editor.setBrush("erase", { size: 9 });
    expect(useEditorStore.getState().brushes.erase.spacing).toBe(9);

    editor = useEditorStore.getState();
    editor.setBrush("erase", { spacing: 3 });
    expect(useEditorStore.getState().brushes.erase.spacing).toBe(3);
  });

  it("persists independent X and Z build limits while dropping the legacy plane selector", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      state: { buildHeight: 7, buildPlaneAxis: 0 },
      version: 2,
    }));
    let module = await import("../state/editorStore");
    let editor = module.useEditorStore.getState();
    expect({ x: editor.buildX, z: editor.buildHeight }).toEqual({ x: 0, z: 7 });
    expect("buildPlaneAxis" in editor).toBe(false);

    editor.setBuildX(11);
    const persisted = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}").state;
    expect(persisted).not.toHaveProperty("buildPlaneAxis");
    vi.resetModules();
    module = await import("../state/editorStore");
    editor = module.useEditorStore.getState();
    expect({ x: editor.buildX, z: editor.buildHeight }).toEqual({ x: 11, z: 7 });
  });
});
