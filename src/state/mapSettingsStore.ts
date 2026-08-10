import { create } from "zustand";
import { persist } from "zustand/middleware";
import { DEFAULT_MAP_SETTINGS, MAP_NAME_MAX_LENGTH, sanitizeMapSettings, type MapSettings } from "../tools/mapSettings";

/**
 * The map-wide settings a generated map is written with.
 *
 * Durable rather than dialog state: they describe how this user builds maps --
 * which mode they author for, how big, what the ground and sky look like -- and
 * that answer is the same next session. They are also read by more than one
 * surface (the tools panel edits them, the generator dialog mirrors the size,
 * the app writes them into the file), which is the other reason they are a
 * store rather than props threaded through a dialog.
 */
interface MapSettingsState {
  settings: MapSettings;
  patch(patch: Partial<MapSettings>): void;
  /** Adopt a whole set, e.g. the settings read back from the open map. */
  replace(settings: MapSettings): void;
  reset(): void;
}

export const useMapSettingsStore = create<MapSettingsState>()(
  persist(
    (set) => ({
      settings: { ...DEFAULT_MAP_SETTINGS },
      patch: (patch) => set((state) => {
        const settings = sanitizeMapSettings({ ...state.settings, ...patch });
        // A name is kept exactly as typed, empty included: an input has to be
        // able to hold a half-written value, and the panel says what is wrong
        // with it. Sanitizing here would fight the keyboard.
        if (typeof patch.mapName === "string") settings.mapName = patch.mapName.slice(0, MAP_NAME_MAX_LENGTH);
        return { settings };
      }),
      replace: (settings) => set({ settings: sanitizeMapSettings(settings) }),
      reset: () => set({ settings: { ...DEFAULT_MAP_SETTINGS } }),
    }),
    {
      name: "map-engine.map-settings.v1",
      version: 1,
      partialize: (state) => ({ settings: state.settings }),
      merge: (persisted, current) => ({
        ...current,
        settings: sanitizeMapSettings((persisted as { settings?: unknown } | null)?.settings),
      }),
    },
  ),
);
