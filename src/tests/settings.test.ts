import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS,
  IMAGE_QUALITY_ORDER,
  IMAGE_QUALITY_PRESETS,
  SETTING_CHOICES,
  SETTING_RANGES,
  imageQualityOf,
  sanitizeSettings,
  settingsAreDefault,
  useSettingsStore,
} from "../state/settingsStore";

describe("viewer settings", () => {
  it("falls back to defaults for anything that is not a settings object", () => {
    expect(sanitizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings("28")).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings({})).toEqual(DEFAULT_SETTINGS);
  });

  it("keeps every numeric field inside its slider range", () => {
    const clamped = sanitizeSettings({
      moveSpeed: 10_000,
      boostMultiplier: 0,
      pointerSensitivity: -3,
      fieldOfView: 179,
      pixelRatioCap: 0.01,
    });
    expect(clamped.moveSpeed).toBe(SETTING_RANGES.moveSpeed.max);
    expect(clamped.boostMultiplier).toBe(SETTING_RANGES.boostMultiplier.min);
    expect(clamped.pointerSensitivity).toBe(SETTING_RANGES.pointerSensitivity.min);
    expect(clamped.fieldOfView).toBe(SETTING_RANGES.fieldOfView.max);
    expect(clamped.pixelRatioCap).toBe(SETTING_RANGES.pixelRatioCap.min);
  });

  // A NaN reaching camera.fov or setPixelRatio blanks the viewport with no error,
  // and a persisted payload is editable by hand, so the guard matters.
  it("rejects non-finite and wrongly typed values", () => {
    const repaired = sanitizeSettings({
      moveSpeed: Number.NaN,
      fieldOfView: Number.POSITIVE_INFINITY,
      pixelRatioCap: "2",
      showAxes: 1,
      frameOnLoad: null,
      gpuAcceleration: "yes",
      gpuPreference: "fastest",
    });
    expect(repaired.moveSpeed).toBe(DEFAULT_SETTINGS.moveSpeed);
    expect(repaired.fieldOfView).toBe(DEFAULT_SETTINGS.fieldOfView);
    expect(repaired.pixelRatioCap).toBe(DEFAULT_SETTINGS.pixelRatioCap);
    expect(repaired.showAxes).toBe(DEFAULT_SETTINGS.showAxes);
    expect(repaired.frameOnLoad).toBe(DEFAULT_SETTINGS.frameOnLoad);
    expect(repaired.gpuAcceleration).toBe(DEFAULT_SETTINGS.gpuAcceleration);
    expect(repaired.gpuPreference).toBe(DEFAULT_SETTINGS.gpuPreference);
  });

  // Everything a GPU is asked to pay for hangs off this one flag, and a payload
  // persisted before it existed has to come back with it on rather than absent.
  it("defaults GPU acceleration on, including for settings stored before it existed", () => {
    expect(DEFAULT_SETTINGS.gpuAcceleration).toBe(true);
    expect(sanitizeSettings({ moveSpeed: 30 }).gpuAcceleration).toBe(true);
    expect(sanitizeSettings({ gpuAcceleration: false }).gpuAcceleration).toBe(false);
  });

  it("keeps only the GPU adapter policies WebGL accepts", () => {
    expect(DEFAULT_SETTINGS.gpuPreference).toBe("high-performance");
    expect(sanitizeSettings({ gpuPreference: "default" }).gpuPreference).toBe("default");
    expect(sanitizeSettings({ gpuPreference: "low-power" }).gpuPreference).toBe("low-power");
    expect(sanitizeSettings({ gpuPreference: "high-performance" }).gpuPreference).toBe("high-performance");
    expect(sanitizeSettings({ gpuPreference: "NVIDIA GeForce RTX 4070" }).gpuPreference)
      .toBe(DEFAULT_SETTINGS.gpuPreference);
  });

  it("uses the requested default render settings", () => {
    expect(DEFAULT_SETTINGS.shadowResolution).toBe(0);
    expect(DEFAULT_SETTINGS.ambientOcclusion).toBe(true);
    expect(DEFAULT_SETTINGS.screenSpaceReflections).toBe(true);
  });

  it("accepts only #rrggbb colours, normalised to lower case", () => {
    expect(sanitizeSettings({ backgroundColor: "#1A2B3C" }).backgroundColor).toBe("#1a2b3c");
    expect(sanitizeSettings({ backgroundColor: "red" }).backgroundColor).toBe(DEFAULT_SETTINGS.backgroundColor);
    expect(sanitizeSettings({ backgroundColor: "#123" }).backgroundColor).toBe(DEFAULT_SETTINGS.backgroundColor);
  });

  it("preserves in-range values untouched", () => {
    const wanted = { ...DEFAULT_SETTINGS, moveSpeed: 42.5, fieldOfView: 75, invertPointerY: true, showAxes: false };
    expect(sanitizeSettings(wanted)).toEqual(wanted);
  });

  it("recognises the default set so the reset control can be disabled", () => {
    expect(settingsAreDefault(DEFAULT_SETTINGS)).toBe(true);
    expect(settingsAreDefault({ ...DEFAULT_SETTINGS, invertPointerY: true })).toBe(false);
  });
});

describe("quality settings", () => {
  it("keeps every choice setting to one of the values it offers", () => {
    for (const [key, choices] of Object.entries(SETTING_CHOICES)) {
      for (const choice of choices) {
        expect(sanitizeSettings({ [key]: choice })).toMatchObject({ [key]: choice });
      }
    }
  });

  // Not to the nearest offered value: a number from a build that offered a
  // different list, or one typed into devtools, describes no quality level at
  // all, and rounding it would silently pick one.
  it("falls back to the default for a value that is not offered", () => {
    const repaired = sanitizeSettings({ antialiasing: 3, bloomScale: 0.75, anisotropy: 32, softParticles: "yes" });
    expect(repaired.antialiasing).toBe(DEFAULT_SETTINGS.antialiasing);
    expect(repaired.bloomScale).toBe(DEFAULT_SETTINGS.bloomScale);
    expect(repaired.anisotropy).toBe(DEFAULT_SETTINGS.anisotropy);
    expect(repaired.softParticles).toBe(DEFAULT_SETTINGS.softParticles);
  });

  // The pane exists to let a builder trade quality away, not to have already
  // done it for them: a session that never opens it has to look exactly as it
  // did before the settings existed, including one persisted before they did.
  it("defaults to what the renderer drew with before the settings existed", () => {
    expect(DEFAULT_SETTINGS.antialiasing).toBe(4);
    expect(DEFAULT_SETTINGS.anisotropy).toBe(8);
    expect(DEFAULT_SETTINGS.bloomScale).toBe(1);
    expect(DEFAULT_SETTINGS.softParticles).toBe(true);
    expect(sanitizeSettings({ moveSpeed: 30 })).toMatchObject({
      antialiasing: 4,
      anisotropy: 8,
      bloomScale: 1,
      softParticles: true,
    });
  });

  // Zero is what makes the renderer drop the `antialias` context attribute, so
  // it has to survive the "falsy means missing" shape of the sanitizer.
  it("keeps antialiasing off once it has been switched off", () => {
    expect(sanitizeSettings({ antialiasing: 0 }).antialiasing).toBe(0);
    expect(SETTING_CHOICES.antialiasing).toContain(0);
  });
});

/**
 * 自动保存, the one preference here that writes to a file on disk.
 *
 * On by default, which is safe only because of how narrow the write is: it can
 * overwrite the open map's own file and nothing else, and the permission behind
 * it can only be granted by a click. What the default has to keep is the
 * period -- a payload from before the setting existed, or one carrying rubbish,
 * must not resolve to "every tick".
 */
describe("autosave settings", () => {
  it("comes on, at five minutes", () => {
    expect(DEFAULT_SETTINGS.autoSave).toBe(true);
    expect(DEFAULT_SETTINGS.autoSaveMinutes).toBe(5);
    expect(sanitizeSettings({ moveSpeed: 30 })).toMatchObject({ autoSave: true, autoSaveMinutes: 5 });
  });

  it("keeps a period it offers and refuses one it does not", () => {
    expect(sanitizeSettings({ autoSaveMinutes: 15 }).autoSaveMinutes).toBe(15);
    expect(sanitizeSettings({ autoSaveMinutes: 7 }).autoSaveMinutes).toBe(DEFAULT_SETTINGS.autoSaveMinutes);
    // Zero would be "every tick"; it is not on the list, and the sanitizer's
    // "falsy means missing" shape must not let it through as one either.
    expect(sanitizeSettings({ autoSaveMinutes: 0 }).autoSaveMinutes).toBe(DEFAULT_SETTINGS.autoSaveMinutes);
    expect(sanitizeSettings({ autoSave: "yes" }).autoSave).toBe(DEFAULT_SETTINGS.autoSave);
  });

  it("keeps a switch that was deliberately turned off", () => {
    // The one thing a default flip must not do: turn it back on for someone who
    // turned it off, which is exactly what a stored `false` means.
    expect(sanitizeSettings({ autoSave: false }).autoSave).toBe(false);
  });

  it("offers no period shorter than a minute", () => {
    // A save compiles the whole file and reads the result back -- seconds of
    // work on a large map -- so a sub-minute period would spend the edit session
    // in the writer.
    expect(Math.min(...SETTING_CHOICES.autoSaveMinutes)).toBeGreaterThanOrEqual(1);
  });
});

describe("selection panel trigger", () => {
  it("defaults to the right-hand sidebar and can fall back to the original menu", () => {
    expect(DEFAULT_SETTINGS.selectionPanelTrigger).toBe("box-selection");
    expect(sanitizeSettings({ moveSpeed: 30 }).selectionPanelTrigger).toBe("box-selection");
    expect(sanitizeSettings({ selectionPanelTrigger: "context-menu" }).selectionPanelTrigger).toBe("context-menu");
    expect(sanitizeSettings({ selectionPanelTrigger: "floating" }).selectionPanelTrigger).toBe("box-selection");
  });
});

describe("settings store", () => {
  beforeEach(() => useSettingsStore.getState().reset());

  it("merges a patch and hands back a new object so the scene re-syncs once", () => {
    const before = useSettingsStore.getState().settings;
    useSettingsStore.getState().patch({ fieldOfView: 90 });
    const after = useSettingsStore.getState().settings;
    expect(after).not.toBe(before);
    expect(after.fieldOfView).toBe(90);
    expect(after.moveSpeed).toBe(DEFAULT_SETTINGS.moveSpeed);
  });

  it("clamps a patched value rather than storing it raw", () => {
    useSettingsStore.getState().patch({ moveSpeed: -5 });
    expect(useSettingsStore.getState().settings.moveSpeed).toBe(SETTING_RANGES.moveSpeed.min);
  });

  it("restores every field on reset", () => {
    useSettingsStore.getState().patch({
      moveSpeed: 100,
      showAxes: false,
      backgroundColor: "#ffffff",
      gpuPreference: "low-power",
    });
    useSettingsStore.getState().reset();
    expect(useSettingsStore.getState().settings).toEqual(DEFAULT_SETTINGS);
  });
});

/**
 * The game's own 整体图像质量 row, which is derived rather than stored.
 *
 * A tier kept as its own field is a tier that goes on claiming 高 after any one
 * row below it has been moved, which is exactly what the game's own panel does
 * *not* do -- it flips to 自定义 the moment a row disagrees. Deriving it is the
 * only way that can stay true, and these pin both directions.
 */
describe("image quality tiers", () => {
  it("recognises each tier from the settings it sets", () => {
    for (const tier of IMAGE_QUALITY_ORDER) {
      const settings = sanitizeSettings({ ...DEFAULT_SETTINGS, ...IMAGE_QUALITY_PRESETS[tier] });
      expect(imageQualityOf(settings)).toBe(tier);
    }
  });

  it("falls to 自定义 as soon as one row disagrees", () => {
    const high = sanitizeSettings({ ...DEFAULT_SETTINGS, ...IMAGE_QUALITY_PRESETS.high });
    expect(imageQualityOf(high)).toBe("high");
    expect(imageQualityOf({ ...high, ambientOcclusion: !high.ambientOcclusion })).toBe(null);
    expect(imageQualityOf({ ...high, shadowResolution: 1024 })).toBe(null);
  });

  it("gives every tier a distinct set of rows", () => {
    const seen = new Set(IMAGE_QUALITY_ORDER.map((tier) => JSON.stringify(IMAGE_QUALITY_PRESETS[tier])));
    expect(seen.size).toBe(IMAGE_QUALITY_ORDER.length);
  });

  it("turns the picture down as the tier does", () => {
    // Monotonic in the two rows that cost the most, so "low" cannot quietly ask
    // for more work than "ultra" after someone edits the table.
    const shadows = IMAGE_QUALITY_ORDER.map((tier) => IMAGE_QUALITY_PRESETS[tier].shadowResolution);
    expect([...shadows].sort((a, b) => a - b)).toEqual(shadows);
    const samples = IMAGE_QUALITY_ORDER.map((tier) => IMAGE_QUALITY_PRESETS[tier].antialiasing);
    expect([...samples].sort((a, b) => a - b)).toEqual(samples);
  });

  it("matches the game's own screenshots at its lowest tier", () => {
    // The game ships 全屏泛光, 阴影 and 屏幕空间环境遮蔽 off in its graphics
    // panel, and its screenshots are what this viewer is compared against.
    const low = IMAGE_QUALITY_PRESETS.low;
    expect(low.bloom).toBe(false);
    expect(low.shadowResolution).toBe(0);
    expect(low.ambientOcclusion).toBe(false);
    // The curve and its correction are not settings in the game either.
    expect(low.colorGrading).toBe(true);
  });
});
