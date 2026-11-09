// 中文：虚拟按键仓库测试——默认值、持久化外壳、脏数据净化、位置覆盖与镜像。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { VIRTUAL_CONTROL_IDS } from "../ui/virtual/virtualControlCatalog";
import { defaultPlacement, mirrorPlacement } from "../ui/virtual/virtualControlLayout";
import type { VirtualControlPlacement } from "../ui/virtual/virtualControlTypes";

const STORAGE_KEY = "map-engine.virtual-controls.v1";

const PLACEMENT: VirtualControlPlacement = {
  anchor: "top-right", x: 40, y: 60, scale: 1.5, opacity: 0.5, hidden: false,
};

function stored(): { state: Record<string, unknown>; version: number } | null {
  return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
}

async function load() {
  return import("../state/virtualControlsStore");
}

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

describe("virtual controls store defaults", () => {
  it("starts in auto with no layout overrides", async () => {
    const { useVirtualControlsStore } = await load();
    const state = useVirtualControlsStore.getState();
    expect(state.mode).toBe("auto");
    expect(state.globalScale).toBe(1);
    expect(state.globalOpacity).toBe(0.85);
    expect(state.layouts).toEqual({ landscape: {}, portrait: {} });
  });

  it("decides visibility from the device capability, never from the last key pressed", async () => {
    const { shouldShowVirtualControls } = await load();
    expect(shouldShowVirtualControls("auto", "desktop")).toBe(false);
    expect(shouldShowVirtualControls("auto", "touch")).toBe(true);
    expect(shouldShowVirtualControls("on", "desktop")).toBe(true);
    expect(shouldShowVirtualControls("off", "touch")).toBe(false);
    expect(shouldShowVirtualControls("auto", "desktop", true)).toBe(true);
    expect(shouldShowVirtualControls("off", "desktop", true)).toBe(false);
  });

  it("falls back to the shipped default placement with no override", async () => {
    const { effectivePlacement, useVirtualControlsStore } = await load();
    const { layouts } = useVirtualControlsStore.getState();
    expect(effectivePlacement(layouts, "landscape", "move-stick"))
      .toEqual(defaultPlacement("move-stick", "landscape"));
    expect(effectivePlacement(layouts, "portrait", "nudge-pad"))
      .toEqual(defaultPlacement("nudge-pad", "portrait"));
  });
});

describe("virtual controls store persistence", () => {
  it("writes exactly the versioned shell under the literal key", async () => {
    const { useVirtualControlsStore } = await load();
    useVirtualControlsStore.getState().setMode("on");
    useVirtualControlsStore.getState().setGlobalScale(1.25);
    useVirtualControlsStore.getState().setGlobalOpacity(0.5);
    useVirtualControlsStore.getState().setPlacement("portrait", "move-stick", PLACEMENT);

    expect(stored()).toEqual({
      state: {
        mode: "on",
        globalScale: 1.25,
        globalOpacity: 0.5,
        layouts: { landscape: {}, portrait: { "move-stick": PLACEMENT } },
      },
      version: 1,
    });
  });

  it("round-trips through local storage on re-import", async () => {
    let module = await load();
    module.useVirtualControlsStore.getState().setMode("off");
    module.useVirtualControlsStore.getState().setPlacement("landscape", "look-pad", PLACEMENT);

    vi.resetModules();
    module = await load();
    const state = module.useVirtualControlsStore.getState();
    expect(state.mode).toBe("off");
    expect(state.layouts.landscape["look-pad"]).toEqual(PLACEMENT);
    expect(state.layouts.portrait).toEqual({});
  });

  it("sanitizes garbage in the persisted payload", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      state: {
        mode: "sometimes",
        globalScale: Number.NaN,
        globalOpacity: 12,
        layouts: {
          landscape: {
            "move-stick": { anchor: "middle", x: 30, y: 40, scale: "big", opacity: 0.5, hidden: 1 },
            "not-a-control": { anchor: "top-left", x: 0, y: 0, scale: 1, opacity: 1, hidden: false },
            undo: "nope",
          },
          portrait: "nope",
          sideways: { undo: { anchor: "top-left", x: 1, y: 2, scale: 1, opacity: 1, hidden: false } },
        },
      },
      version: 1,
    }));

    const { useVirtualControlsStore } = await load();
    const state = useVirtualControlsStore.getState();
    expect(state.mode).toBe("auto");
    expect(state.globalScale).toBe(1);
    expect(state.globalOpacity).toBe(1);
    expect(Object.keys(state.layouts)).toEqual(["landscape", "portrait"]);
    expect(state.layouts.portrait).toEqual({});
    expect(Object.keys(state.layouts.landscape)).toEqual(["move-stick"]);
    expect(state.layouts.landscape["move-stick"]).toEqual({
      // An unreadable anchor / scale / hidden falls back on the neutral corner,
      // the offsets that were readable survive.
      anchor: "bottom-left", x: 30, y: 40, scale: 1, opacity: 0.5, hidden: false,
    });
  });

  it("treats a non-object payload as no saved state at all", async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ state: "nope", version: 1 }));
    const { useVirtualControlsStore } = await load();
    const state = useVirtualControlsStore.getState();
    expect(state.mode).toBe("auto");
    expect(state.layouts).toEqual({ landscape: {}, portrait: {} });
  });

  it("sanitizes a bare layout record on its own", async () => {
    const { sanitizeVirtualControlLayout } = await load();
    expect(sanitizeVirtualControlLayout(null, "landscape")).toEqual({});
    expect(sanitizeVirtualControlLayout(42, "landscape")).toEqual({});
    expect(sanitizeVirtualControlLayout([], "landscape")).toEqual({});
    expect(sanitizeVirtualControlLayout({ nonsense: {} }, "landscape")).toEqual({});
    expect(sanitizeVirtualControlLayout({ undo: PLACEMENT }, "landscape")).toEqual({ undo: PLACEMENT });
  });

  it("falls a broken field back on that control's own default for the orientation", async () => {
    const { sanitizeVirtualControlLayout } = await load();
    const { defaultPlacement } = await import("../ui/virtual/virtualControlLayout");
    // A corrupt anchor keeps the control in its own corner rather than the
    // move stick's, and a lost flag does not unhide a default-hidden control.
    const portrait = sanitizeVirtualControlLayout({
      cancel: { anchor: "middle", x: 30, y: 40 },
      save: { anchor: "top-left", x: 10, y: 10 },
    }, "portrait");
    expect(portrait.cancel?.anchor).toBe(defaultPlacement("cancel", "portrait").anchor);
    expect(portrait.cancel?.anchor).toBe("top-right");
    expect([portrait.cancel?.x, portrait.cancel?.y]).toEqual([30, 40]);
    expect(portrait.save?.hidden).toBe(true);
  });

  it("clamps the global scale and opacity to their ranges", async () => {
    const { useVirtualControlsStore } = await load();
    const store = useVirtualControlsStore.getState();
    store.setGlobalScale(99);
    expect(useVirtualControlsStore.getState().globalScale).toBe(1.5);
    store.setGlobalScale(0.1);
    expect(useVirtualControlsStore.getState().globalScale).toBe(0.8);
    store.setGlobalScale(Number.NaN);
    expect(useVirtualControlsStore.getState().globalScale).toBe(1);
    store.setGlobalOpacity(0);
    expect(useVirtualControlsStore.getState().globalOpacity).toBe(0.3);
    store.setGlobalOpacity(99);
    expect(useVirtualControlsStore.getState().globalOpacity).toBe(1);
  });
});

describe("virtual controls layout editing", () => {
  it("sanitizes a placement on the way in", async () => {
    const { useVirtualControlsStore } = await load();
    useVirtualControlsStore.getState().setPlacement("landscape", "undo", {
      anchor: "nowhere", x: -5, y: Number.NaN, scale: 99, opacity: -1, hidden: "yes",
    } as unknown as VirtualControlPlacement);

    const fallback = defaultPlacement("undo", "landscape");
    expect(useVirtualControlsStore.getState().layouts.landscape.undo).toEqual({
      anchor: fallback.anchor, x: 0, y: fallback.y, scale: 2, opacity: 0.2, hidden: false,
    });
  });

  it("resets one placement, one orientation, or everything", async () => {
    const { effectivePlacement, useVirtualControlsStore } = await load();
    const store = () => useVirtualControlsStore.getState();

    store().setPlacement("landscape", "undo", PLACEMENT);
    store().setPlacement("landscape", "redo", PLACEMENT);
    store().setPlacement("portrait", "undo", PLACEMENT);

    store().resetPlacement("landscape", "undo");
    expect(store().layouts.landscape).toEqual({ redo: PLACEMENT });
    expect(effectivePlacement(store().layouts, "landscape", "undo"))
      .toEqual(defaultPlacement("undo", "landscape"));

    store().resetLayout("landscape");
    expect(store().layouts.landscape).toEqual({});
    // The other orientation is independent: rotating back must not lose it.
    expect(store().layouts.portrait).toEqual({ undo: PLACEMENT });

    store().setMode("on");
    store().setGlobalScale(1.4);
    store().resetAll();
    expect(store().mode).toBe("auto");
    expect(store().globalScale).toBe(1);
    expect(store().globalOpacity).toBe(0.85);
    expect(store().layouts).toEqual({ landscape: {}, portrait: {} });
  });

  it("mirrors a whole orientation, including controls still on their default", async () => {
    const { effectivePlacement, useVirtualControlsStore } = await load();
    const store = () => useVirtualControlsStore.getState();
    store().setPlacement("landscape", "undo", PLACEMENT);
    store().mirrorLayout("landscape");

    const layout = store().layouts.landscape;
    expect(Object.keys(layout).sort()).toEqual([...VIRTUAL_CONTROL_IDS].sort());
    expect(layout.undo).toEqual(mirrorPlacement(PLACEMENT));
    expect(layout["move-stick"]).toEqual(mirrorPlacement(defaultPlacement("move-stick", "landscape")));
    expect(layout["move-stick"]?.anchor).toBe("bottom-right");
    // Untouched by the mirror.
    expect(store().layouts.portrait).toEqual({});

    // Mirroring twice is the identity on every control.
    store().mirrorLayout("landscape");
    for (const id of VIRTUAL_CONTROL_IDS) {
      expect(effectivePlacement(store().layouts, "landscape", id)).toEqual(
        id === "undo" ? PLACEMENT : defaultPlacement(id, "landscape"),
      );
    }
  });
});
