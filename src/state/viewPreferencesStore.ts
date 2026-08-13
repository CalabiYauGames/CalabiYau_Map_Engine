import { create } from "zustand";
import { persist } from "zustand/middleware";

interface ViewPreferencesState {
  gridVisible: boolean;
  setGridVisible(value: boolean): void;
  showShortcutHints: boolean;
  setShowShortcutHints(value: boolean): void;
}

export const VIEW_PREFERENCES_STORAGE_KEY = "map-engine.view-preferences.v1";

/** Durable viewport choices kept separate from the high-frequency viewer state. */
export const useViewPreferencesStore = create<ViewPreferencesState>()(
  persist(
    (set) => ({
      gridVisible: false,
      setGridVisible: (gridVisible) => set({ gridVisible }),
      showShortcutHints: true,
      setShowShortcutHints: (showShortcutHints) => set({ showShortcutHints }),
    }),
    {
      name: VIEW_PREFERENCES_STORAGE_KEY,
      version: 1,
      partialize: (state) => ({
        gridVisible: state.gridVisible,
        showShortcutHints: state.showShortcutHints,
      }),
      merge: (persisted, current) => {
        const saved = persisted as {
          gridVisible?: unknown;
          showShortcutHints?: unknown;
        } | null;
        return {
          ...current,
          gridVisible: saved?.gridVisible === true,
          showShortcutHints: typeof saved?.showShortcutHints === "boolean"
            ? saved.showShortcutHints
            : true,
        };
      },
    },
  ),
);
