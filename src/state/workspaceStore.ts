import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";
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
import { WORKSPACE_STORE_VERSION } from "../project/versionRegistry";
import {
  closeWorkspaceMap,
  markWorkspaceMissing,
  reconcileWithCatalog,
  remapWorkspacePaths,
  upsertWorkspaceMap,
  type WorkspaceMapEntry,
} from "../ui/workspace/workspaceMaps";

// 中文：工作区仓库——已打开地图列表、目录树展开状态、面板布局与相机记忆。

// 中文：侧栏宽度上下限、默认宽度及新旧存储键。
export const WORKSPACE_MIN_WIDTH = 180;
export const WORKSPACE_MAX_WIDTH = 420;
export const WORKSPACE_DEFAULT_WIDTH = 244;
export const WORKSPACE_STORE_KEY = "map-engine.workspace.v3";
export const LEGACY_WORKSPACE_STORE_KEY = "map-engine.workspace.v2";
export const V1_WORKSPACE_STORE_KEY = "map-engine.workspace.v1";
export const CORRUPT_WORKSPACE_STORE_KEY = "map-engine.workspace.corrupt";

// 中文：右侧“选中内容”栏的宽度上下限与默认宽度。
export const SELECTION_PANEL_MIN_WIDTH = 240;
export const SELECTION_PANEL_MAX_WIDTH = 520;
export const SELECTION_PANEL_DEFAULT_WIDTH = 320;

// 中文：项目内各类结构节点的折叠状态，按项目分组。
export type StructureExpansionState = Record<string, Record<string, boolean>>;

/** Which panel the side column shows; the activity bar switches between them. */
// 中文：侧栏当前面板：地图、工具或编辑。
export type SidePanelView = "maps" | "tools" | "edit";

// 中文：将面板宽度限制在允许范围内并取整。
export function clampPanelWidth(value: number): number {
  if (!Number.isFinite(value)) return WORKSPACE_DEFAULT_WIDTH;
  return Math.min(WORKSPACE_MAX_WIDTH, Math.max(WORKSPACE_MIN_WIDTH, Math.round(value)));
}

// 中文：将右侧选中内容栏宽度限制在允许范围内并取整。
export function clampSelectionPanelWidth(value: number): number {
  if (!Number.isFinite(value)) return SELECTION_PANEL_DEFAULT_WIDTH;
  return Math.min(SELECTION_PANEL_MAX_WIDTH, Math.max(SELECTION_PANEL_MIN_WIDTH, Math.round(value)));
}

// 中文：工作区状态与操作；只存 UI 形状，不存场景数据。
interface WorkspaceState {
  maps: WorkspaceMapEntry[];
  lastActiveSceneKey: string | null;
  expandedPaths: string[];
  /** Per-project folding state for map-structure categories and nested groups. */
  structureExpansion: StructureExpansionState;
  /** Where the camera stood on each map; see `ui/workspace/cameraViews`. */
  cameraViews: CameraViews;
  panelOpen: boolean;
  panelView: SidePanelView;
  panelWidth: number;
  /**
   * Whether the editor's right-hand column is expanded. Like `panelOpen` it
   * answers to the user alone: a selection appearing or going away must not
   * change it, or the viewport would resize under every pick and delete.
   */
  selectionPanelOpen: boolean;
  selectionPanelWidth: number;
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
  setStructureExpanded(projectKey: string, nodeKey: string, expanded: boolean): void;
  setPanelOpen(value: boolean): void;
  /** Show this panel, opening the column if it was collapsed. */
  showPanel(view: SidePanelView): void;
  /** Select this panel without treating an already-selected view as a toggle. */
  openPanel(view: SidePanelView): void;
  setPanelWidth(value: number): void;
  setSelectionPanelOpen(value: boolean): void;
  setSelectionPanelWidth(value: number): void;
  setLastActive(sceneKey: string | null): void;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

// 中文：校验并限幅持久化的折叠状态，防止异常值迭到每次更新。
function structureExpansionState(value: unknown): StructureExpansionState | null {
  const projects = record(value);
  if (!projects) return null;
  const result: StructureExpansionState = {};
  // This is UI metadata, but still originates in localStorage. Bound it so a
  // malformed value cannot make every store update clone an unbounded object.
  for (const [projectKey, candidate] of Object.entries(projects).slice(0, 128)) {
    if (!projectKey || projectKey.length > 256) continue;
    const nodes = record(candidate);
    if (!nodes) continue;
    const valid: Record<string, boolean> = {};
    for (const [nodeKey, expanded] of Object.entries(nodes).slice(0, 10_000)) {
      if (nodeKey && nodeKey.length <= 512 && typeof expanded === "boolean") valid[nodeKey] = expanded;
    }
    result[projectKey] = valid;
  }
  return result;
}

/**
 * Migrate durable UI shape without ever touching a project file.  Unknown or
 * malformed fields are dropped so one bad localStorage value cannot prevent
 * the editor from opening.
 */
// 中文：迁移旧版本持久化数据，丢弃未知或非法字段。
export function migrateWorkspacePersistedState(
  persistedState: unknown,
  fromVersion: number,
): Record<string, unknown> {
  if (fromVersion > WORKSPACE_STORE_VERSION) return {};
  const source = record(persistedState);
  if (!source) return {};
  const migrated: Record<string, unknown> = {};
  if (Array.isArray(source.maps)) migrated.maps = source.maps;
  if (typeof source.lastActiveSceneKey === "string" || source.lastActiveSceneKey === null) {
    migrated.lastActiveSceneKey = source.lastActiveSceneKey;
  }
  if (Array.isArray(source.expandedPaths)) {
    migrated.expandedPaths = [...new Set(source.expandedPaths.filter((path): path is string => typeof path === "string"))];
  }
  const structureExpansion = structureExpansionState(source.structureExpansion);
  if (structureExpansion) migrated.structureExpansion = structureExpansion;
  if (record(source.cameraViews)) migrated.cameraViews = source.cameraViews;
  if (typeof source.panelOpen === "boolean") migrated.panelOpen = source.panelOpen;
  if (source.panelView === "maps" || source.panelView === "tools" || source.panelView === "edit") {
    migrated.panelView = source.panelView;
  }
  if (typeof source.panelWidth === "number") migrated.panelWidth = clampPanelWidth(source.panelWidth);
  if (typeof source.selectionPanelOpen === "boolean") migrated.selectionPanelOpen = source.selectionPanelOpen;
  if (typeof source.selectionPanelWidth === "number") {
    migrated.selectionPanelWidth = clampSelectionPanelWidth(source.selectionPanelWidth);
  }
  return migrated;
}

/**
 * Read the V1 key once when V2 has not been written yet.  Invalid JSON is
 * quarantined as opaque text and ignored; project data is never stored here.
 */
// 中文：新版键尚未写入时回落读取旧版数据，损坏 JSON 会被隔离。
function workspaceStateStorage(): StateStorage {
  const storage = window.localStorage;
  return {
    getItem: (name) => {
      const current = storage.getItem(name);
      if (current !== null || name !== WORKSPACE_STORE_KEY) return current;
      const legacy = storage.getItem(LEGACY_WORKSPACE_STORE_KEY) ?? storage.getItem(V1_WORKSPACE_STORE_KEY);
      if (legacy === null) return null;
      try {
        JSON.parse(legacy);
        return legacy;
      } catch {
        storage.setItem(CORRUPT_WORKSPACE_STORE_KEY, legacy);
        return null;
      }
    },
    setItem: (name, value) => storage.setItem(name, value),
    removeItem: (name) => storage.removeItem(name),
  };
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
// 中文：工作区仓库；唯一持久化会话布局的仓库，活动地图仍归 viewerStore。
export const useWorkspaceStore = create<WorkspaceState>()(
  persist(
    (set, get) => ({
      maps: [],
      lastActiveSceneKey: null,
      expandedPaths: [],
      structureExpansion: {},
      cameraViews: {},
      panelOpen: true,
      panelView: "maps",
      panelWidth: WORKSPACE_DEFAULT_WIDTH,
      selectionPanelOpen: true,
      selectionPanelWidth: SELECTION_PANEL_DEFAULT_WIDTH,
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
      setStructureExpanded: (projectKey, nodeKey, expanded) => set((state) => ({
        structureExpansion: {
          ...state.structureExpansion,
          [projectKey]: {
            ...state.structureExpansion[projectKey],
            [nodeKey]: expanded,
          },
        },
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
      setSelectionPanelOpen: (selectionPanelOpen) => set({ selectionPanelOpen }),
      setSelectionPanelWidth: (value) => set({ selectionPanelWidth: clampSelectionPanelWidth(value) }),
      setLastActive: (lastActiveSceneKey) => set({ lastActiveSceneKey }),
    }),
    {
      name: WORKSPACE_STORE_KEY,
      version: WORKSPACE_STORE_VERSION,
      storage: createJSONStorage(workspaceStateStorage),
      migrate: migrateWorkspacePersistedState,
      partialize: (state) => ({
        maps: state.maps,
        lastActiveSceneKey: state.lastActiveSceneKey,
        expandedPaths: state.expandedPaths,
        structureExpansion: state.structureExpansion,
        cameraViews: state.cameraViews,
        panelOpen: state.panelOpen,
        panelView: state.panelView,
        panelWidth: clampPanelWidth(state.panelWidth),
        selectionPanelOpen: state.selectionPanelOpen,
        selectionPanelWidth: clampSelectionPanelWidth(state.selectionPanelWidth),
      }),
    },
  ),
);
