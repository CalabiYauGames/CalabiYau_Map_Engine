import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  DEFAULT_ENVIRONMENT_PREVIEW,
  DEFAULT_MAP_SETTINGS,
  MAP_NAME_MAX_LENGTH,
  sanitizeEnvironmentPreview,
  sanitizeMapSettings,
  type EnvironmentPreview,
  type MapSettings,
} from "../tools/mapSettings";

// 中文：全局地图设置仓库——新生成地图的模式、尺寸、地面、天空与环境预览。

/**
 * The map-wide settings a generated map is written with.
 *
 * Durable rather than dialog state: they describe how this user builds maps --
 * which mode they author for, how big, what the ground and sky look like -- and
 * that answer is the same next session. They are also read by more than one
 * surface (the settings dialog edits them, the generator dialog mirrors the
 * size, the app writes them into the file), which is the other reason they are a
 * store rather than props threaded through a dialog.
 *
 * They are the template for maps that do not exist yet, and only that. An *open*
 * map's settings are the map's own: the dialog reads them off the file and
 * stages a change onto the pending edit (`EditorModel.setHeader`), so nothing
 * here is touched by opening or editing a map -- which is what keeps "the size
 * the next generated map gets" from being quietly reset by opening someone
 * else's.
 *
 * The preview switches ride alongside rather than inside `settings`, because
 * `settings` is what gets written into a `.data` file and a view preference has
 * no business anywhere near that. They are durable for the same reason the
 * settings are: a builder who wants to see their sky wants to see it tomorrow.
 */
// 中文：新建地图的模板设置与预览开关（两者分开持久化）。
interface MapSettingsState {
  settings: MapSettings;
  preview: EnvironmentPreview;
  patch(patch: Partial<MapSettings>): void;
  setPreview(patch: Partial<EnvironmentPreview>): void;
  /** Back to the defaults a fresh install starts from. */
  reset(): void;
}

// 中文：地图设置仓库；不随打开的地图变化，仅作为新建地图的模板。
export const useMapSettingsStore = create<MapSettingsState>()(
  persist(
    (set) => ({
      settings: { ...DEFAULT_MAP_SETTINGS },
      preview: { ...DEFAULT_ENVIRONMENT_PREVIEW },
      patch: (patch) => set((state) => {
        const settings = sanitizeMapSettings({ ...state.settings, ...patch });
        // A name is kept exactly as typed, empty included: an input has to be
        // able to hold a half-written value, and the panel says what is wrong
        // with it. Sanitizing here would fight the keyboard.
        if (typeof patch.mapName === "string") settings.mapName = patch.mapName.slice(0, MAP_NAME_MAX_LENGTH);
        return { settings };
      }),
      setPreview: (patch) => set((state) => ({ preview: sanitizeEnvironmentPreview({ ...state.preview, ...patch }) })),
      reset: () => set({ settings: { ...DEFAULT_MAP_SETTINGS } }),
    }),
    {
      name: "map-engine.map-settings.v1",
      version: 1,
      partialize: (state) => ({ settings: state.settings, preview: state.preview }),
      merge: (persisted, current) => ({
        ...current,
        settings: sanitizeMapSettings((persisted as { settings?: unknown } | null)?.settings),
        preview: sanitizeEnvironmentPreview((persisted as { preview?: unknown } | null)?.preview),
      }),
    },
  ),
);
