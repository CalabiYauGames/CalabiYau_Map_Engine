import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ImportedMap } from "../api/contracts";
import type { PathChange } from "../fs/mapRoots";
import type { CameraPose } from "../scene/camera/frameBounds";
import {
  cameraViewFor,
  rememberCameraView,
  remapCameraViews,
  type CameraViews,
} from "../ui/workspace/cameraViews";
import { pathKeyForEntryId, remapExpandedPaths, toggleExpandedPaths } from "../ui/workspace/sourceTree";
import {
  closeWorkspaceMap,
  markWorkspaceMissing,
  reconcileWithCatalog,
  remapWorkspacePaths,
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
  /** Where the camera stood on each map; see `ui/workspace/cameraViews`. */
  cameraViews: CameraViews;
  panelOpen: boolean;
  panelView: SidePanelView;
  panelWidth: number;
  openMap(entry: WorkspaceMapEntry): void;
  closeMap(sceneKey: string): void;
  markUnavailable(sceneKey: string): void;
  reconcile(catalog: ReadonlyMap<string, ImportedMap> | null): void;
  /** Follow renamed or moved files, unfolded folders and camera views included. */
  applyPathChanges(changes: readonly PathChange[]): void;
  /** Flag the open maps whose files have just been deleted. */
  applyPathRemovals(removedIds: readonly string[]): void;
  rememberView(key: string, pose: CameraPose): void;
  /** The remembered view for a map, if what was persisted is usable. */
  viewFor(key: string): CameraPose | null;
  setExpanded(pathKey: string, expanded: boolean): void;
  setPanelOpen(value: boolean): void;
  /** Show this panel, opening the column if it was collapsed. */
  showPanel(view: SidePanelView): void;
  /** Select this panel without treating an already-selected view as a toggle. */
  openPanel(view: SidePanelView): void;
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
    (set, get) => ({
      maps: [],
      lastActiveSceneKey: null,
      expandedPaths: [],
      cameraViews: {},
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
      applyPathChanges: (changes) => set((state) => ({
        maps: remapWorkspacePaths(state.maps, changes),
        cameraViews: remapCameraViews(state.cameraViews, changes),
        expandedPaths: changes.reduce(
          (paths, change) => remapExpandedPaths(paths, pathKeyForEntryId(change.from), pathKeyForEntryId(change.to)),
          [...state.expandedPaths],
        ),
      })),
      applyPathRemovals: (removedIds) => set((state) => ({
        maps: markWorkspaceMissing(state.maps, removedIds),
        // A folder that is gone cannot be unfolded, and a key that matches
        // nothing would still be asked for on the next boot.
        expandedPaths: state.expandedPaths.filter((path) => !removedIds.some((id) => {
          const removedKey = pathKeyForEntryId(id);
          return path === removedKey || path.startsWith(`${removedKey}/`);
        })),
      })),
      setExpanded: (pathKey, expanded) => set((state) => ({
        expandedPaths: toggleExpandedPaths(state.expandedPaths, pathKey, expanded),
      })),
      rememberView: (key, pose) => set((state) => ({ cameraViews: rememberCameraView(state.cameraViews, key, pose) })),
      viewFor: (key) => cameraViewFor(get().cameraViews, key),
      setPanelOpen: (panelOpen) => set({ panelOpen }),
      // Clicking the active view's button collapses the column, matching how the
      // same button behaves as a plain toggle when only one panel existed.
      showPanel: (view) => set((state) => (
        state.panelOpen && state.panelView === view ? { panelOpen: false } : { panelOpen: true, panelView: view }
      )),
      openPanel: (view) => set({ panelOpen: true, panelView: view }),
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
        cameraViews: state.cameraViews,
        panelOpen: state.panelOpen,
        panelView: state.panelView,
        panelWidth: clampPanelWidth(state.panelWidth),
      }),
    },
  ),
);
