import { create } from "zustand";
import { persist } from "zustand/middleware";

// 中文：持久化视口偏好——网格显隐与快捷键提示，与高频查看器状态分开。

// 中文：视口偏好状态：网格是否显示、是否显示快捷键提示。
interface ViewPreferencesState {
  gridVisible: boolean;
  setGridVisible(value: boolean): void;
  /**
   * Draw zero-thickness 空气墙 glass as thin panels. Off unless switched on,
   * and the 空气墙 tools only appear while it is on: walls nobody can see are
   * walls nobody can check.
   */
  zeroScaleGlassVisible: boolean;
  setZeroScaleGlassVisible(value: boolean): void;
  /** The 绑定关系 lines between connected actors; on unless switched off. */
  linksVisible: boolean;
  setLinksVisible(value: boolean): void;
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
      zeroScaleGlassVisible: false,
      setZeroScaleGlassVisible: (zeroScaleGlassVisible) => set({ zeroScaleGlassVisible }),
      linksVisible: true,
      setLinksVisible: (linksVisible) => set({ linksVisible }),
      showShortcutHints: true,
      setShowShortcutHints: (showShortcutHints) => set({ showShortcutHints }),
    }),
    {
      name: VIEW_PREFERENCES_STORAGE_KEY,
      version: 1,
      partialize: (state) => ({
        gridVisible: state.gridVisible,
        zeroScaleGlassVisible: state.zeroScaleGlassVisible,
        ...(state.linksVisible ? {} : { linksVisible: false }),
        showShortcutHints: state.showShortcutHints,
      }),
      merge: (persisted, current) => {
        const saved = persisted as {
          gridVisible?: unknown;
          zeroScaleGlassVisible?: unknown;
          linksVisible?: unknown;
          showShortcutHints?: unknown;
        } | null;
        return {
          ...current,
          gridVisible: saved?.gridVisible === true,
          zeroScaleGlassVisible: saved?.zeroScaleGlassVisible === true,
          linksVisible: saved?.linksVisible !== false,
          showShortcutHints: typeof saved?.showShortcutHints === "boolean"
            ? saved.showShortcutHints
            : true,
        };
      },
    },
  ),
);
