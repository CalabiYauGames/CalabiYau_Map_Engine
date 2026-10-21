import { create } from "zustand";
import { persist } from "zustand/middleware";

// 中文：持久化视口偏好——网格显隐与快捷键提示，与高频查看器状态分开。

// 中文：视口偏好状态：网格是否显示、是否显示快捷键提示。
interface ViewPreferencesState {
  gridVisible: boolean;
  setGridVisible(value: boolean): void;
  showShortcutHints: boolean;
  setShowShortcutHints(value: boolean): void;
}

export const VIEW_PREFERENCES_STORAGE_KEY = "map-engine.view-preferences.v1";

/** Durable viewport choices kept separate from the high-frequency viewer state. */
// 中文：偏好仓库使用独立的存储键，避免与查看器高频更新混在一起。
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
