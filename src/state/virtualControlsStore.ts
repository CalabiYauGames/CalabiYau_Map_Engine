// 中文：虚拟按键的持久化仓库——显示模式、全局缩放/透明度，以及按横竖屏分别保存的位置覆盖。
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { isVirtualControlId, VIRTUAL_CONTROL_IDS } from "../ui/virtual/virtualControlCatalog";
import {
  clampRange,
  defaultPlacement,
  mirrorPlacement,
  sanitizePlacement,
} from "../ui/virtual/virtualControlLayout";
import {
  VIRTUAL_GLOBAL_OPACITY_RANGE,
  VIRTUAL_GLOBAL_SCALE_RANGE,
  type VirtualControlId,
  type VirtualControlLayout,
  type VirtualControlPlacement,
  type VirtualControlsMode,
  type VirtualLayoutOrientation,
} from "../ui/virtual/virtualControlTypes";

export const VIRTUAL_CONTROLS_STORAGE_KEY = "map-engine.virtual-controls.v1";

const DEFAULT_MODE: VirtualControlsMode = "auto";
const DEFAULT_GLOBAL_SCALE = 1;
/**
 * The overlay sits on top of the scene, so it is translucent by default: the
 * block under a button has to stay judgeable while the finger is over it.
 */
const DEFAULT_GLOBAL_OPACITY = 0.85;

const MODES: readonly VirtualControlsMode[] = ["auto", "on", "off"];
const ORIENTATIONS: readonly VirtualLayoutOrientation[] = ["landscape", "portrait"];

export interface VirtualControlsState {
  /** `auto` follows the device's input capability; `on`/`off` are the user's override. */
  mode: VirtualControlsMode;
  globalScale: number;
  globalOpacity: number;
  /**
   * Per-orientation OVERRIDES only, never a full layout.
   *
   * Storing just what the user moved is what lets a later release re-position
   * the shipped defaults — and it keeps a stored layout from pinning controls
   * that were hidden by default when they were saved.
   */
  layouts: Record<VirtualLayoutOrientation, VirtualControlLayout>;
  setMode(mode: VirtualControlsMode): void;
  setGlobalScale(value: number): void;
  setGlobalOpacity(value: number): void;
  setPlacement(
    orientation: VirtualLayoutOrientation,
    id: VirtualControlId,
    placement: VirtualControlPlacement,
  ): void;
  resetPlacement(orientation: VirtualLayoutOrientation, id: VirtualControlId): void;
  resetLayout(orientation: VirtualLayoutOrientation): void;
  /** Flip the whole layout left/right, for a left-handed player. */
  mirrorLayout(orientation: VirtualLayoutOrientation): void;
  resetAll(): void;
}

function emptyLayouts(): Record<VirtualLayoutOrientation, VirtualControlLayout> {
  return { landscape: {}, portrait: {} };
}

/**
 * Read one stored layout, dropping anything that is not a known control.
 *
 * The id set is a closed union, so an unknown key is either a renamed control
 * or junk; either way the shipped default is the better answer than a box the
 * overlay cannot render. That also means no entry cap is needed — the record
 * can never grow past the catalog.
 */
// 中文：净化单个方向的布局；未知 ID 直接丢弃，因此无需条目上限；坏字段回退到该方向的默认值。
export function sanitizeVirtualControlLayout(
  value: unknown,
  orientation: VirtualLayoutOrientation,
): VirtualControlLayout {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const layout: VirtualControlLayout = {};
  for (const [key, placement] of Object.entries(value as Record<string, unknown>)) {
    if (!isVirtualControlId(key)) continue;
    if (typeof placement !== "object" || placement === null) continue;
    // A broken field falls back on this control's own default for this
    // orientation, exactly as `setPlacement` does: a bad anchor must not throw
    // the control onto the move stick, nor a lost flag unhide a hidden one.
    layout[key] = sanitizePlacement(placement, defaultPlacement(key, orientation));
  }
  return layout;
}

function sanitizeLayouts(value: unknown): Record<VirtualLayoutOrientation, VirtualControlLayout> {
  const raw = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const layouts = emptyLayouts();
  for (const orientation of ORIENTATIONS) {
    layouts[orientation] = sanitizeVirtualControlLayout(raw[orientation], orientation);
  }
  return layouts;
}

function sanitizeMode(value: unknown): VirtualControlsMode {
  return MODES.includes(value as VirtualControlsMode) ? (value as VirtualControlsMode) : DEFAULT_MODE;
}

/** The placement in force: the user's override, else what the app ships. */
// 中文：生效位置——有覆盖取覆盖，否则取默认。
export function effectivePlacement(
  layouts: VirtualControlsState["layouts"],
  orientation: VirtualLayoutOrientation,
  id: VirtualControlId,
): VirtualControlPlacement {
  return layouts[orientation]?.[id] ?? defaultPlacement(id, orientation);
}

/**
 * Whether the touch overlay renders at all.
 *
 * `capabilityMode` is the device's pointer capability, not the input the user
 * last used: a desktop with a touchscreen keeps its keyboard and mouse, and a
 * phone must not lose its buttons the moment a Bluetooth keyboard sends a key.
 */
// 中文：是否显示虚拟按键——auto 依设备能力，on/off 由用户强制。
export function shouldShowVirtualControls(
  mode: VirtualControlsMode,
  capabilityMode: "desktop" | "touch",
  mobileDevice = false,
): boolean {
  if (mode === "on") return true;
  if (mode === "off") return false;
  return mobileDevice || capabilityMode === "touch";
}

// 中文：仓库本体；默认 auto + 空覆盖，所以桌面端读到的值与从前完全一致。
export const useVirtualControlsStore = create<VirtualControlsState>()(
  persist(
    (set) => ({
      mode: DEFAULT_MODE,
      globalScale: DEFAULT_GLOBAL_SCALE,
      globalOpacity: DEFAULT_GLOBAL_OPACITY,
      layouts: emptyLayouts(),
      setMode: (mode) => set({ mode: sanitizeMode(mode) }),
      setGlobalScale: (value) => set({
        globalScale: clampRange(value, VIRTUAL_GLOBAL_SCALE_RANGE, DEFAULT_GLOBAL_SCALE),
      }),
      setGlobalOpacity: (value) => set({
        globalOpacity: clampRange(value, VIRTUAL_GLOBAL_OPACITY_RANGE, DEFAULT_GLOBAL_OPACITY),
      }),
      setPlacement: (orientation, id, placement) => set((state) => ({
        layouts: {
          ...state.layouts,
          [orientation]: {
            ...state.layouts[orientation],
            [id]: sanitizePlacement(placement, defaultPlacement(id, orientation)),
          },
        },
      })),
      resetPlacement: (orientation, id) => set((state) => {
        const next = { ...state.layouts[orientation] };
        delete next[id];
        return { layouts: { ...state.layouts, [orientation]: next } };
      }),
      resetLayout: (orientation) => set((state) => ({
        layouts: { ...state.layouts, [orientation]: {} },
      })),
      // Mirroring writes every control as an override, including the ones still
      // on their default: a mirrored layout is a complete statement, so a later
      // change to a shipped default must not half-unmirror it.
      mirrorLayout: (orientation) => set((state) => {
        const mirrored: VirtualControlLayout = {};
        for (const id of VIRTUAL_CONTROL_IDS) {
          mirrored[id] = mirrorPlacement(effectivePlacement(state.layouts, orientation, id));
        }
        return { layouts: { ...state.layouts, [orientation]: mirrored } };
      }),
      resetAll: () => set({
        mode: DEFAULT_MODE,
        globalScale: DEFAULT_GLOBAL_SCALE,
        globalOpacity: DEFAULT_GLOBAL_OPACITY,
        layouts: emptyLayouts(),
      }),
    }),
    {
      name: VIRTUAL_CONTROLS_STORAGE_KEY,
      version: 1,
      partialize: (state) => ({
        mode: state.mode,
        globalScale: state.globalScale,
        globalOpacity: state.globalOpacity,
        layouts: state.layouts,
      }),
      merge: (persisted, current) => {
        const saved = persisted as {
          mode?: unknown;
          globalScale?: unknown;
          globalOpacity?: unknown;
          layouts?: unknown;
        } | null;
        return {
          ...current,
          mode: sanitizeMode(saved?.mode),
          globalScale: clampRange(saved?.globalScale, VIRTUAL_GLOBAL_SCALE_RANGE, DEFAULT_GLOBAL_SCALE),
          globalOpacity: clampRange(saved?.globalOpacity, VIRTUAL_GLOBAL_OPACITY_RANGE, DEFAULT_GLOBAL_OPACITY),
          layouts: sanitizeLayouts(saved?.layouts),
        };
      },
    },
  ),
);
