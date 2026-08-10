import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ImportedMap } from "../api/contracts";
import { toggleExpandedPaths } from "../ui/workspace/sourceTree";
import {
  closeWorkspaceMap,
  reconcileWithCatalog,
  upsertWorkspaceMap,
  type WorkspaceMapEntry,
} from "../ui/workspace/workspaceMaps";

export const WORKSPACE_MIN_WIDTH = 180;
export const WORKSPACE_MAX_WIDTH = 420;
export const WORKSPACE_DEFAULT_WIDTH = 244;

/** Which panel the side column shows; the activity bar switches between them. */
export type SidePanelView = "maps" | "tools" | "edit";

export function clampPanelWidth(value: number): number {
  if (!Number.isFinite(value)) return WORKSPACE_DEFAULT_WIDTH;
  return Math.min(WORKSPACE_MAX_WIDTH, Math.max(WORKSPACE_MIN_WIDTH, Math.round(value)));
}

interface WorkspaceState {
  maps: WorkspaceMapEntry[];
  lastActiveSceneKey: string | null;
  expandedPaths: string[];
  panelOpen: boolean;
  panelView: SidePanelView;
  panelWidth: number;
  openMap(entry: WorkspaceMapEntry): void;
  closeMap(sceneKey: string): void;
  markUnavailable(sceneKey: string): void;
  reconcile(catalog: ReadonlyMap<string, ImportedMap> | null): void;
  setExpanded(pathKey: string, expanded: boolean): void;
  setPanelOpen(value: boolean): void;
  /** Show this panel, opening the column if it was collapsed. */
  showPanel(view: SidePanelView): void;
  setPanelWidth(value: number): void;
  setLastActive(sceneKey: string | null): void;
}

/**
 * The workspace: which maps are open, how the map tree is unfolded and how the
 * panel is sized.
 *
 * Everything here is durable session shape rather than scene data, so it is the
 * one store that persists. The active map itself stays in `viewerStore` so
 * there is a single source of truth for what is rendered; only the key needed
 * to restore it on boot is kept here.
 */
export const useWorkspaceStore = create<WorkspaceState>()(
  persist(
    (set) => ({
      maps: [],
      lastActiveSceneKey: null,
      expandedPaths: [],
      panelOpen: true,
      panelView: "maps",
      panelWidth: WORKSPACE_DEFAULT_WIDTH,
      openMap: (entry) => set((state) => ({ maps: upsertWorkspaceMap(state.maps, entry) })),
      closeMap: (sceneKey) => set((state) => ({
        maps: closeWorkspaceMap(state.maps, sceneKey),
        lastActiveSceneKey: state.lastActiveSceneKey === sceneKey ? null : state.lastActiveSceneKey,
      })),
      markUnavailable: (sceneKey) => set((state) => ({
        maps: state.maps.map((entry) => entry.map.sceneKey === sceneKey ? { ...entry, unavailable: true } : entry),
      })),
      reconcile: (catalog) => set((state) => ({ maps: reconcileWithCatalog(state.maps, catalog) })),
      setExpanded: (pathKey, expanded) => set((state) => ({
        expandedPaths: toggleExpandedPaths(state.expandedPaths, pathKey, expanded),
      })),
      setPanelOpen: (panelOpen) => set({ panelOpen }),
      // Clicking the active view's button collapses the column, matching how the
      // same button behaves as a plain toggle when only one panel existed.
      showPanel: (view) => set((state) => (
        state.panelOpen && state.panelView === view ? { panelOpen: false } : { panelOpen: true, panelView: view }
      )),
      setPanelWidth: (value) => set({ panelWidth: clampPanelWidth(value) }),
      setLastActive: (lastActiveSceneKey) => set({ lastActiveSceneKey }),
    }),
    {
      name: "map-engine.workspace.v1",
      version: 1,
      partialize: (state) => ({
        maps: state.maps,
        lastActiveSceneKey: state.lastActiveSceneKey,
        expandedPaths: state.expandedPaths,
        panelOpen: state.panelOpen,
        panelView: state.panelView,
        panelWidth: clampPanelWidth(state.panelWidth),
      }),
    },
  ),
);
