import { create } from "zustand";
import { persist } from "zustand/middleware";

/**
 * Durable viewer preferences.
 *
 * The toolbar keeps the per-session layer toggles (grid, navmesh, actors) in
 * `viewerStore`; everything here is a preference that should outlive a reload,
 * so the settings page is its only writer and the scene controller its only
 * reader.
 */
export interface ViewerSettings {
  /** Base WASD speed in world units per second. The wheel overrides it live. */
  moveSpeed: number;
  /** Speed multiplier while Shift is held. */
  boostMultiplier: number;
  /** Multiplier on the right-drag look speed. */
  pointerSensitivity: number;
  /** Drag down to look up, as flight sticks do. */
  invertPointerY: boolean;
  /** Vertical camera field of view, in degrees. */
  fieldOfView: number;
  /** The XYZ helper at the world origin. */
  showAxes: boolean;
  /** Viewport clear colour as `#rrggbb`. */
  backgroundColor: string;
  /**
   * Draw with the GPU, at the quality a GPU affords.
   *
   * On, the context is asked for the high-performance adapter and the passes
   * that only a GPU can afford -- multisampling, bloom, anisotropic filtering,
   * a pixel ratio above one -- are allowed to run. Off is a compatibility mode:
   * the low-power adapter, one sample, one pixel per pixel, no post chain.
   *
   * It is also the one preference the machine can veto. When the browser is
   * rasterising in software there is no adapter to ask for, so the flag stays
   * as the user left it and the renderer runs in compatibility mode regardless
   * -- see `gpuSupport.ts`, which is what the settings page reports from.
   */
  gpuAcceleration: boolean;
  /**
   * Bloom the surfaces the game authored brighter than white.
   *
   * The one setting here with a per-frame cost: it adds a full-screen pass over
   * several downsampled mips. Without it the effects still draw, they just stop
   * looking like light -- the beams and pickup rings carry colours far above
   * white specifically so that a bloom pass has something to spread.
   *
   * Ignored while `gpuAcceleration` is off or vetoed: a full-screen pass over
   * several mips is the first thing a software rasteriser cannot pay for.
   */
  bloom: boolean;
  /** Ceiling on `devicePixelRatio`; the device's own ratio is never exceeded. */
  pixelRatioCap: number;
  /** Frame the whole map once it finishes loading. */
  frameOnLoad: boolean;
}

export const DEFAULT_SETTINGS: ViewerSettings = {
  moveSpeed: 28,
  boostMultiplier: 4,
  pointerSensitivity: 1,
  invertPointerY: false,
  fieldOfView: 58,
  showAxes: true,
  backgroundColor: "#101820",
  gpuAcceleration: true,
  bloom: true,
  pixelRatioCap: 1.5,
  frameOnLoad: true,
};

/** Every numeric setting, derived so a new field cannot miss its range. */
export type NumericSettingKey = {
  [Key in keyof ViewerSettings]: ViewerSettings[Key] extends number ? Key : never;
}[keyof ViewerSettings];

export interface SettingRange {
  min: number;
  max: number;
  step: number;
}

/** The slider bounds, which double as the guard on incoming values. */
export const SETTING_RANGES: Record<NumericSettingKey, SettingRange> = {
  moveSpeed: { min: 0.5, max: 200, step: 0.5 },
  boostMultiplier: { min: 1, max: 12, step: 0.5 },
  pointerSensitivity: { min: 0.2, max: 3, step: 0.05 },
  fieldOfView: { min: 40, max: 100, step: 1 },
  pixelRatioCap: { min: 0.5, max: 3, step: 0.25 },
};

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

function clampNumeric(key: NumericSettingKey, value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_SETTINGS[key];
  const { min, max } = SETTING_RANGES[key];
  return Math.min(max, Math.max(min, value));
}

function flag(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function hexColor(value: unknown): string {
  return typeof value === "string" && HEX_COLOR.test(value) ? value.toLowerCase() : DEFAULT_SETTINGS.backgroundColor;
}

/**
 * Coerce an arbitrary payload into settings the renderer will accept.
 *
 * The store's contents survive across versions of the app and are editable by
 * hand in devtools, and a single NaN reaching `camera.fov` or `setPixelRatio`
 * blanks the viewport with no error. Range-checking once on the way in is
 * cheaper than defending every read site.
 */
export function sanitizeSettings(value: unknown): ViewerSettings {
  const raw = (typeof value === "object" && value !== null ? value : {}) as Partial<Record<keyof ViewerSettings, unknown>>;
  return {
    moveSpeed: clampNumeric("moveSpeed", raw.moveSpeed),
    boostMultiplier: clampNumeric("boostMultiplier", raw.boostMultiplier),
    pointerSensitivity: clampNumeric("pointerSensitivity", raw.pointerSensitivity),
    invertPointerY: flag(raw.invertPointerY, DEFAULT_SETTINGS.invertPointerY),
    fieldOfView: clampNumeric("fieldOfView", raw.fieldOfView),
    showAxes: flag(raw.showAxes, DEFAULT_SETTINGS.showAxes),
    backgroundColor: hexColor(raw.backgroundColor),
    gpuAcceleration: flag(raw.gpuAcceleration, DEFAULT_SETTINGS.gpuAcceleration),
    bloom: flag(raw.bloom, DEFAULT_SETTINGS.bloom),
    pixelRatioCap: clampNumeric("pixelRatioCap", raw.pixelRatioCap),
    frameOnLoad: flag(raw.frameOnLoad, DEFAULT_SETTINGS.frameOnLoad),
  };
}

export function settingsAreDefault(settings: ViewerSettings): boolean {
  const keys = Object.keys(DEFAULT_SETTINGS) as (keyof ViewerSettings)[];
  return keys.every((key) => settings[key] === DEFAULT_SETTINGS[key]);
}

interface SettingsState {
  settings: ViewerSettings;
  patch(values: Partial<ViewerSettings>): void;
  reset(): void;
}

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set) => ({
      settings: DEFAULT_SETTINGS,
      // One object rather than a field per setting: the scene controller applies
      // them as a set, so a single identity change is exactly one re-sync.
      patch: (values) => set((state) => ({ settings: sanitizeSettings({ ...state.settings, ...values }) })),
      reset: () => set({ settings: DEFAULT_SETTINGS }),
    }),
    {
      name: "map-engine.settings.v1",
      version: 1,
      partialize: (state) => ({ settings: state.settings }),
      merge: (persisted, current) => ({
        ...current,
        settings: sanitizeSettings((persisted as { settings?: unknown } | null)?.settings),
      }),
    },
  ),
);
