import { create } from "zustand";
import { persist } from "zustand/middleware";

interface ViewPreferencesState {
  gridVisible: boolean;
  setGridVisible(value: boolean): void;
}

export const VIEW_PREFERENCES_STORAGE_KEY = "map-engine.view-preferences.v1";

/** Durable viewport choices kept separate from the high-frequency viewer state. */
export const useViewPreferencesStore = create<ViewPreferencesState>()(
  persist(
    (set) => ({
      gridVisible: false,
      setGridVisible: (gridVisible) => set({ gridVisible }),
    }),
    {
      name: VIEW_PREFERENCES_STORAGE_KEY,
      version: 1,
      partialize: (state) => ({ gridVisible: state.gridVisible }),
      merge: (persisted, current) => ({
        ...current,
        gridVisible: (persisted as { gridVisible?: unknown } | null)?.gridVisible === true,
      }),
    },
  ),
);
