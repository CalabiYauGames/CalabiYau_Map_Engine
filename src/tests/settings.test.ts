import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS,
  SETTING_RANGES,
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
    });
    expect(repaired.moveSpeed).toBe(DEFAULT_SETTINGS.moveSpeed);
    expect(repaired.fieldOfView).toBe(DEFAULT_SETTINGS.fieldOfView);
    expect(repaired.pixelRatioCap).toBe(DEFAULT_SETTINGS.pixelRatioCap);
    expect(repaired.showAxes).toBe(DEFAULT_SETTINGS.showAxes);
    expect(repaired.frameOnLoad).toBe(DEFAULT_SETTINGS.frameOnLoad);
    expect(repaired.gpuAcceleration).toBe(DEFAULT_SETTINGS.gpuAcceleration);
  });

  // Everything a GPU is asked to pay for hangs off this one flag, and a payload
  // persisted before it existed has to come back with it on rather than absent.
  it("defaults GPU acceleration on, including for settings stored before it existed", () => {
    expect(DEFAULT_SETTINGS.gpuAcceleration).toBe(true);
    expect(sanitizeSettings({ moveSpeed: 30 }).gpuAcceleration).toBe(true);
    expect(sanitizeSettings({ gpuAcceleration: false }).gpuAcceleration).toBe(false);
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
    useSettingsStore.getState().patch({ moveSpeed: 100, showAxes: false, backgroundColor: "#ffffff" });
    useSettingsStore.getState().reset();
    expect(useSettingsStore.getState().settings).toEqual(DEFAULT_SETTINGS);
  });
});
