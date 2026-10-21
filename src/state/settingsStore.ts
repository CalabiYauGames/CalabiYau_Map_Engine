import { create } from "zustand";
import { persist } from "zustand/middleware";
import { isGpuPreference, type GpuPreference } from "../scene/gpuSupport";

// 中文：查看器持久化设置仓库——相机、画质、渲染开关与自动保存。

/**
 * What opens the editor's right-hand content panel.
 *
 * `context-menu` is the original behaviour: a right click opens the panel where
 * the hand already is. `box-selection` opens it as soon as a box is finished,
 * so a fresh selection is never hidden behind a second gesture.
 */
export type SelectionPanelTrigger = "context-menu" | "box-selection";

/**
 * Durable viewer preferences.
 *
 * The toolbar keeps transient NavMesh and Actor layer toggles in `viewerStore`;
 * the durable grid switch lives in `viewPreferencesStore`. Everything here is
 * changed through the settings page and applied to the scene controller as one
 * settings object.
 */
// 中文：全部查看器设置字段，由设置页统一修改后整体下发给场景控制器。
export interface ViewerSettings {
  /** Base keyboard travel speed in world units per second. The wheel overrides it live. */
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
  /** Which class of adapter WebGL should request when it creates a context. */
  gpuPreference: GpuPreference;
  /**
   * Draw with the GPU, at the quality a GPU affords.
   *
   * On, the context uses `gpuPreference` and the passes that only a GPU can
   * afford -- multisampling, bloom, anisotropic filtering, a pixel ratio above
   * one -- are allowed to run. Off is a compatibility mode: the low-power
   * adapter, one sample, one pixel per pixel, no post chain.
   *
   * It is also the one preference the machine can veto. When the browser is
   * rasterising in software there is no adapter to ask for, so the flag stays
   * as the user left it and the renderer runs in compatibility mode regardless
   * -- see `gpuSupport.ts`, which is what the settings page reports from.
   */
  gpuAcceleration: boolean;
  /**
   * Draw the map the way the game draws it.
   *
   * On, the whole of the sky preset's own pipeline runs: its sun with its
   * colour temperature and its shadow cascades, its sky light's HDR probe as
   * the ambient and the reflections, its height fog over everything, its
   * ambient occlusion, its six-gaussian glow and vignette, and its filmic
   * curve and colour grading. Every number in that list is one a cooked level
   * states, so this is the viewer's answer to "what does this map look like".
   *
   * Off is the editor rig this viewer had before any of it: a hemisphere light
   * with a warm key and a cool fill, no shadows, a quiet bloom and three's
   * neutral curve. Flat, bright, and easier to build in -- which is the reason
   * it is still here.
   */
  gameRendering: boolean;
  /**
   * The square atlas the sun's four cascades share, per side.
   *
   * The one number in the shadow setup that is about the machine rather than
   * about the picture: everything else -- how far the cascades reach, how many
   * there are, how they are spaced, how soft their edges are -- is read off the
   * level. Zero switches the shadows off entirely, which is a real choice on a
   * software rasteriser and a reasonable one on an old GPU: the caster pass
   * redraws the map's solid geometry once per cascade.
   */
  shadowResolution: number;
  /**
   * Darken where surfaces meet, as the game's post-process volume asks.
   *
   * The game calls this 屏幕空间环境遮蔽 and ships it *off* in its own graphics
   * panel, which is worth knowing before comparing screenshots: a map built out
   * of one-metre boxes is mostly right angles, and with this off every one of
   * them is lit from both sides by the full sky light. It costs the depth
   * prepass -- which the soft particles may already be paying for -- plus one
   * half-resolution pass and a blur.
   */
  ambientOcclusion: boolean;
  /**
   * Reflect the surroundings in the map's polished surfaces.
   *
   * The game calls this 屏幕空间反射 and, like the occlusion, ships it *off* in
   * its own graphics panel -- which is how its own screenshots were taken.
   *
   * What the viewer has is not a screen-space trace; it is the sky light's HDR
   * probe, which every reflective surface can see at any distance. That is the
   * one way it is *less* right than the game rather than cheaper: an SSR trace
   * can only reflect what is already on screen, so it dies away with distance
   * on its own, and a probe does not. `reflectionRange.ts` is what stands in
   * for that, and this row is what turns the whole thing off -- which is the
   * setting to be on when comparing against a screenshot.
   */
  screenSpaceReflections: boolean;
  /**
   * Grade the frame through the level's own colour correction.
   *
   * The game's 校色 row. What it turns off is the saturation, contrast, gamma,
   * gain and offset the post-process volume states -- a 5% contrast lift on
   * every shipped sky -- and *not* the film curve, which is not a setting in the
   * game either: without a curve an HDR frame has nowhere to put anything above
   * white.
   */
  colorGrading: boolean;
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
  /**
   * The bloom mip chain's resolution, as a fraction of the viewport.
   *
   * A glow is low-frequency by construction -- it is what a blur kernel leaves
   * behind -- so halving the resolution it is built at costs a quarter of the
   * pass's fragments and almost nothing visible. It is the cheapest of the
   * quality settings to give away, and the first one to try when the post chain
   * is what the frame is going into.
   */
  bloomScale: number;
  /**
   * Samples the scene pass is multisampled at.
   *
   * The map is nearly all hard axis-aligned edges, which is the geometry
   * multisampling helps most and the geometry that reads worst without it. It
   * is also the most expensive thing on this list: while bloom is on the scene
   * is drawn into a half-float target, and every sample is another copy of it
   * to write and resolve.
   *
   * Zero switches antialiasing off entirely, which costs a renderer -- the
   * `antialias` context attribute cannot be changed on a live one. Between the
   * non-zero counts nothing is rebuilt but the composer's own target, and with
   * bloom off the browser picks the count for the default framebuffer itself,
   * so the setting acts as on or off.
   */
  antialiasing: number;
  /**
   * Anisotropy the ground and wall maps are sampled with.
   *
   * A floor seen down its own plane is where trilinear filtering gives up, and
   * these maps tile several times per block, so the far half of every room is
   * grey mush without it. Eight is where the returns flatten on the tiling
   * patterns this map uses; the cost is paid per fetch at grazing angles, which
   * is exactly where a large map spends its fragments.
   */
  anisotropy: number;
  /**
   * Fade the effects where they meet the geometry behind them.
   *
   * Unreal's `DepthFade`, and what keeps a wind tunnel or a flame from ending in
   * a straight line where its card passes through the floor. It needs the opaque
   * scene's depth in a texture before the pass that reads it, which is a second
   * pass over the map's solid geometry -- so it is a real per-frame cost, gated
   * on a map that actually declares one and on a GPU to draw it with.
   */
  softParticles: boolean;
  /** Ceiling on `devicePixelRatio`; the device's own ratio is never exceeded. */
  pixelRatioCap: number;
  /** Return to the shared Home pose once a new map finishes loading. */
  frameOnLoad: boolean;
  /**
   * Take the shortcuts the browser keeps for itself, while fullscreen.
   *
   * `keyboardGuards` already cancels every browser command a page is allowed to
   * cancel. This is the remainder -- Ctrl+W, Ctrl+T, Ctrl+N, Ctrl+Tab, F11 --
   * which the browser acts on without telling the document at all. The Keyboard
   * Lock API is the one documented way to reach them and it charges fullscreen
   * for the privilege, so the flag only does anything once the viewer is
   * fullscreen, and only on the Chromium engines that implement it.
   *
   * Off by default: it is a real surprise to press Ctrl+W and stay where you
   * are, and it should be the builder who asks for that, not the app.
   */
  keyboardLock: boolean;
  /**
   * Write the open map back to its own file on a timer.
   *
   * On by default, which is only defensible because of how narrow it is: it can
   * *only* overwrite, never create, and only a map that came from a mounted
   * directory -- so it writes back exactly the file the builder opened, and
   * nothing else on the disk can be reached from here. A generated map has no
   * file yet, and the browser will only let a new one be chosen from a click,
   * which a timer does not have. The write permission has to be standing
   * already for the same reason, so the first save of a session is still the
   * user's own and the clock cannot start touching files before then.
   *
   * What it does cost is the undo stack, which cannot reach across a save. That
   * is the trade: an interrupted session keeps its work, and "undo everything
   * back to how it was an hour ago" stops being available. The switch is in
   * 设置 → 编辑与保存 for anyone who wants the other side of it.
   */
  autoSave: boolean;
  /** Minutes between autosaves, from `SETTING_CHOICES`; see `autoSave`. */
  autoSaveMinutes: number;
  /** Whether a right click or a finished box opens the editor's content panel. */
  selectionPanelTrigger: SelectionPanelTrigger;
}

// 中文：全新安装时的默认设置。
export const DEFAULT_SETTINGS: ViewerSettings = {
  moveSpeed: 28,
  boostMultiplier: 4,
  pointerSensitivity: 1,
  invertPointerY: false,
  fieldOfView: 58,
  showAxes: true,
  backgroundColor: "#101820",
  gpuPreference: "high-performance",
  gpuAcceleration: true,
  gameRendering: true,
  shadowResolution: 0,
  ambientOcclusion: true,
  screenSpaceReflections: true,
  colorGrading: true,
  bloom: true,
  bloomScale: 1,
  antialiasing: 4,
  anisotropy: 8,
  softParticles: true,
  pixelRatioCap: 1.5,
  frameOnLoad: true,
  keyboardLock: false,
  autoSave: true,
  autoSaveMinutes: 5,
  selectionPanelTrigger: "box-selection",
};

/** Every numeric setting, derived so a new field cannot miss its bounds. */
// 中文：所有数值型设置键，新增字段会自动纳入范围校验。
export type NumericSettingKey = {
  [Key in keyof ViewerSettings]: ViewerSettings[Key] extends number ? Key : never;
}[keyof ViewerSettings];

/**
 * The numeric settings picked from a fixed list rather than dragged.
 *
 * Sample counts, mip scales and anisotropy are all powers of two the hardware
 * either supports or rounds to, so a slider would offer values that quietly
 * become other values. The autosave period is on the list for a different
 * reason: a handful of round intervals is the whole of what anyone means by
 * "every few minutes", and a slider would invite 37. Every other numeric
 * setting is a range, and the two tables below are keyed so that neither can
 * miss a field.
 */
// 中文：从固定备选值中取值（采样数、各向异性、自动保存间隔等）。
export type ChoiceSettingKey = "bloomScale" | "antialiasing" | "anisotropy" | "shadowResolution" | "autoSaveMinutes";
export type SliderSettingKey = Exclude<NumericSettingKey, ChoiceSettingKey>;

export interface SettingRange {
  min: number;
  max: number;
  step: number;
}

/** The slider bounds, which double as the guard on incoming values. */
// 中文：滑杆边界，同时用作读入值的限幅依据。
export const SETTING_RANGES: Record<SliderSettingKey, SettingRange> = {
  moveSpeed: { min: 0.5, max: 200, step: 0.5 },
  boostMultiplier: { min: 1, max: 12, step: 0.5 },
  pointerSensitivity: { min: 0.2, max: 3, step: 0.05 },
  fieldOfView: { min: 40, max: 100, step: 1 },
  pixelRatioCap: { min: 0.5, max: 3, step: 0.25 },
};

/** What each choice setting is allowed to be; the quality lists run best first. */
// 中文：每个枚举型设置的允许值；画质类列表按由高到低排列。
export const SETTING_CHOICES: Record<ChoiceSettingKey, readonly number[]> = {
  bloomScale: [1, 0.5, 0.25],
  antialiasing: [8, 4, 2, 0],
  // Capped again at load against what the device reports it can do, which only
  // the live renderer knows.
  anisotropy: [16, 8, 4, 2, 1],
  // A side of the atlas all four cascades share, so 2048 gives each of them a
  // 1024 map. Zero is "no shadows", and it is last because it is a fallback
  // rather than a quality level.
  shadowResolution: [4096, 2048, 1024, 0],
  // Ascending, because none of these is the best one: the shortest period is the
  // most eager rather than the highest quality. One minute is here for a session
  // being watched, thirty for a long build where a save is a rest rather than a
  // reflex.
  autoSaveMinutes: [1, 2, 5, 10, 15, 30],
};

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

function clampNumeric(key: SliderSettingKey, value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_SETTINGS[key];
  const { min, max } = SETTING_RANGES[key];
  return Math.min(max, Math.max(min, value));
}

/**
 * Snap an incoming value to one of the offered ones.
 *
 * Anything else -- a value from a build that offered a different list, or one
 * typed into devtools -- falls back to the default rather than to the nearest,
 * because "nearest" to an arbitrary number is not a meaningful quality level.
 */
function choice(key: ChoiceSettingKey, value: unknown): number {
  return typeof value === "number" && SETTING_CHOICES[key].includes(value) ? value : DEFAULT_SETTINGS[key];
}

function flag(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function hexColor(value: unknown): string {
  return typeof value === "string" && HEX_COLOR.test(value) ? value.toLowerCase() : DEFAULT_SETTINGS.backgroundColor;
}

function gpuPreference(value: unknown): GpuPreference {
  return isGpuPreference(value) ? value : DEFAULT_SETTINGS.gpuPreference;
}

function selectionPanelTrigger(value: unknown): SelectionPanelTrigger {
  return value === "box-selection" || value === "context-menu"
    ? value
    : DEFAULT_SETTINGS.selectionPanelTrigger;
}

/**
 * Coerce an arbitrary payload into settings the renderer will accept.
 *
 * The store's contents survive across versions of the app and are editable by
 * hand in devtools, and a single NaN reaching `camera.fov` or `setPixelRatio`
 * blanks the viewport with no error. Range-checking once on the way in is
 * cheaper than defending every read site.
 */
// 中文：把持久化或手改的值收敛为渲染器可接受的设置。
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
    gpuPreference: gpuPreference(raw.gpuPreference),
    gpuAcceleration: flag(raw.gpuAcceleration, DEFAULT_SETTINGS.gpuAcceleration),
    gameRendering: flag(raw.gameRendering, DEFAULT_SETTINGS.gameRendering),
    shadowResolution: choice("shadowResolution", raw.shadowResolution),
    ambientOcclusion: flag(raw.ambientOcclusion, DEFAULT_SETTINGS.ambientOcclusion),
    screenSpaceReflections: flag(raw.screenSpaceReflections, DEFAULT_SETTINGS.screenSpaceReflections),
    colorGrading: flag(raw.colorGrading, DEFAULT_SETTINGS.colorGrading),
    bloom: flag(raw.bloom, DEFAULT_SETTINGS.bloom),
    bloomScale: choice("bloomScale", raw.bloomScale),
    antialiasing: choice("antialiasing", raw.antialiasing),
    anisotropy: choice("anisotropy", raw.anisotropy),
    softParticles: flag(raw.softParticles, DEFAULT_SETTINGS.softParticles),
    pixelRatioCap: clampNumeric("pixelRatioCap", raw.pixelRatioCap),
    frameOnLoad: flag(raw.frameOnLoad, DEFAULT_SETTINGS.frameOnLoad),
    keyboardLock: flag(raw.keyboardLock, DEFAULT_SETTINGS.keyboardLock),
    autoSave: flag(raw.autoSave, DEFAULT_SETTINGS.autoSave),
    autoSaveMinutes: choice("autoSaveMinutes", raw.autoSaveMinutes),
    selectionPanelTrigger: selectionPanelTrigger(raw.selectionPanelTrigger),
  };
}

/**
 * The game's own 整体图像质量 tiers, over the rows this viewer actually has.
 *
 * The game's graphics panel offers a preset above a dozen individual rows and
 * shows 自定义 the moment one of them is moved, which is a good shape and the
 * one this follows. Only the rows that exist here are set: the game also has
 * texture, material, animation, effect and model quality, none of which mean
 * anything to a viewer whose assets are baked once at a fixed resolution.
 *
 * 低 is not an arbitrary floor -- it is what the game's own screenshots were
 * taken at, with 全屏泛光, 阴影, 屏幕空间环境遮蔽 and 屏幕空间反射 all off.
 * Anyone comparing this viewer against one of them wants that tier.
 *
 * 屏幕空间反射 is the one row that is off everywhere but 极高, and that is on
 * purpose: what stands in for it here is a radiance probe rather than a trace,
 * so it reaches surfaces an SSR pass never would. See `screenSpaceReflections`.
 */
// 中文：整体图像质量档位，对应游戏画质面板的预设。
export type ImageQuality = "low" | "medium" | "high" | "ultra";

export type QualityFields = Pick<
  ViewerSettings,
  "shadowResolution" | "ambientOcclusion" | "screenSpaceReflections" | "colorGrading" | "bloom" | "bloomScale"
  | "antialiasing" | "anisotropy" | "softParticles" | "pixelRatioCap"
>;

// 中文：四档画质预设，只覆盖查看器实际存在的画质字段。
export const IMAGE_QUALITY_PRESETS: Record<ImageQuality, QualityFields> = {
  low: {
    shadowResolution: 0,
    ambientOcclusion: false,
    screenSpaceReflections: false,
    colorGrading: true,
    bloom: false,
    bloomScale: 0.25,
    antialiasing: 0,
    anisotropy: 1,
    softParticles: false,
    pixelRatioCap: 1,
  },
  medium: {
    shadowResolution: 1024,
    ambientOcclusion: false,
    screenSpaceReflections: false,
    colorGrading: true,
    bloom: true,
    bloomScale: 0.5,
    antialiasing: 2,
    anisotropy: 4,
    softParticles: true,
    pixelRatioCap: 1,
  },
  high: {
    shadowResolution: 2048,
    ambientOcclusion: true,
    screenSpaceReflections: false,
    colorGrading: true,
    bloom: true,
    bloomScale: 1,
    antialiasing: 4,
    anisotropy: 8,
    softParticles: true,
    pixelRatioCap: 1.5,
  },
  ultra: {
    shadowResolution: 4096,
    ambientOcclusion: true,
    screenSpaceReflections: true,
    colorGrading: true,
    bloom: true,
    bloomScale: 1,
    antialiasing: 8,
    anisotropy: 16,
    softParticles: true,
    pixelRatioCap: 2,
  },
};

export const IMAGE_QUALITY_ORDER: ImageQuality[] = ["low", "medium", "high", "ultra"];

/**
 * Which tier the settings are currently on, or null for 自定义.
 *
 * Derived rather than stored, which is the only way it can stay honest: a tier
 * kept as its own field would go on claiming 高 after any one row below it had
 * been moved.
 */
// 中文：当前设置对应的画质档位；不匹配任何预设时返回 null（自定义）。
export function imageQualityOf(settings: ViewerSettings): ImageQuality | null {
  return IMAGE_QUALITY_ORDER.find((tier) => {
    const preset = IMAGE_QUALITY_PRESETS[tier];
    return (Object.keys(preset) as (keyof QualityFields)[]).every((key) => settings[key] === preset[key]);
  }) ?? null;
}

// 中文：判断当前设置是否仍为出厂默认值。
export function settingsAreDefault(settings: ViewerSettings): boolean {
  const keys = Object.keys(DEFAULT_SETTINGS) as (keyof ViewerSettings)[];
  return keys.every((key) => settings[key] === DEFAULT_SETTINGS[key]);
}

interface SettingsState {
  settings: ViewerSettings;
  patch(values: Partial<ViewerSettings>): void;
  reset(): void;
}

// 中文：查看器设置仓库；设置整体替换，保证场景只同步一次。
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
      name: "map-engine.settings.v2",
      version: 2,
      // The trigger is new in v2 and defaults to the right-hand sidebar. A v1
      // blob cannot hold a deliberate choice for it, so the value it carries is
      // the old default and is dropped on the way in.
      migrate: (persisted, version) => {
        if (version >= 2) return persisted;
        const state = persisted as { settings?: Record<string, unknown> } | null;
        if (!state?.settings || typeof state.settings !== "object") return persisted;
        const settings = { ...state.settings };
        delete settings.selectionPanelTrigger;
        return { ...state, settings };
      },
      partialize: (state) => ({ settings: state.settings }),
      merge: (persisted, current) => ({
        ...current,
        settings: sanitizeSettings((persisted as { settings?: unknown } | null)?.settings),
      }),
    },
  ),
);
