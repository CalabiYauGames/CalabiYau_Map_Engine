import { beforeEach, describe, expect, it, vi } from "vitest";

const STORAGE_KEY = "map-engine.editor.v1";

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

describe("persisted transformer movement step", () => {
  it("defaults to one cell and restores a two-decimal value", async () => {
    let module = await import("../state/editorStore");
    expect(module.useEditorStore.getState().transformMoveStep).toBe(1);

    module.useEditorStore.getState().setTransformMoveStep(2.349);
    expect(module.useEditorStore.getState().transformMoveStep).toBe(2.35);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}").state.transformMoveStep).toBe(2.35);

    vi.resetModules();
    module = await import("../state/editorStore");
    expect(module.useEditorStore.getState().transformMoveStep).toBe(2.35);
  });

  it("normalizes malformed and out-of-range stored or setter values", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      state: { transformMoveStep: "not-a-number" },
      version: 1,
    }));
    const { useEditorStore } = await import("../state/editorStore");
    expect(useEditorStore.getState().transformMoveStep).toBe(1);

    useEditorStore.getState().setTransformMoveStep(0);
    expect(useEditorStore.getState().transformMoveStep).toBe(0.01);
    useEditorStore.getState().setTransformMoveStep(999);
    expect(useEditorStore.getState().transformMoveStep).toBe(256);
    useEditorStore.getState().setTransformMoveStep(Number.NaN);
    expect(useEditorStore.getState().transformMoveStep).toBe(1);
  });
});
