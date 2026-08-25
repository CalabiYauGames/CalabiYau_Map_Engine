import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { browseForMapRoot } from "./api/addMapRoot";
import { isAbortError, messageFor } from "./api/errorMessage";
import { listMapDirectory, listMaps, getConfig } from "./api/listMaps";
import { loadAssetMap } from "./api/loadAssetMap";
import { loadEnvironmentLibrary, type EnvironmentLibrary } from "./api/loadEnvironmentLibrary";
import { loadIconLibrary } from "./api/loadIconLibrary";
import { loadItemCatalog } from "./api/loadItemCatalog";
import { loadMeshLibrary, type MeshLibrary } from "./api/loadMeshLibrary";
import { loadTextureLibrary, type TextureLibrary } from "./api/loadTextureLibrary";
import type { ImportedMap, ItemCatalogEntry, MapSource, SourceListResponse } from "./api/contracts";
import { buildMapFile, compileMapFile, editMapFile, type ActorBatch, type CompiledMap } from "./data/compileInWorker";
import { gridForMapSize } from "./data/mapGrid";
import { actorCell, transformCapabilities, type EditorActor, type PersistentTransformMode } from "./editor/actors";
import {
  BrushStrokeSampler,
  BrushCellTracker,
  MAX_DETAILED_BRUSH_PREVIEW_CELLS,
  brushCellBounds,
  brushCellsForAnchors,
  brushFootprintCellUpperBound,
  brushSettingsForGrid,
  placementBrushCellBounds,
  placementBrushCellsForAnchors,
  defaultBrushSettings,
  type BrushFillPattern,
  type BrushSettings,
  type BrushTool,
} from "./editor/brush";
import {
  placementBrushPreviewActors,
  placementGhostActorsOrNull,
  placementPairCellAvailable,
} from "./editor/brushPreview";
import { clampBuildPlaneValue } from "./editor/buildPlane";
import type { Cell } from "./editor/cells";
import { boxSize, boxVolume, clipBox, withinGrid } from "./editor/cells";
import { quaternionFromAxisAngle, sceneToUeLocation, swapScaleAxes, ueLocationToScene } from "./editor/transform";
import { committedRegion, type EditCommit, type EditDrag, type EditDragMode } from "./editor/drag";
import { EDIT_GESTURE_BLOCKED_COMMANDS, historyAvailable, historyJumpAvailable } from "./editor/history";
import { linkMembers } from "./editor/links";
import type { EditorModel } from "./editor/model";
import { scaledMoveDelta } from "./editor/moveCommands";
import { encodeOverlay } from "./editor/overlay";
import { runRegionActionJob, type RegionActionRequest } from "./editor/regionAction";
import { resizeFace, type RegionAction } from "./editor/region";
import {
  captureSceneReplacement,
  sceneReplacementCurrent,
  type SceneReplacementCheckpoint,
  type SceneReplacementState,
} from "./editor/sceneReplacement";
import { rotateStamp, stampAnchor, stampBox, stampFrom, stampPlacements } from "./editor/stamp";
import {
  createMapFile,
  parentDirectoryId,
  readAllowed,
  readMapFile,
  registerMobileMapFiles,
  releaseMobileMapFile,
  saveMapFile,
  splitEntryId,
  writeAllowed,
  writeMapFile,
  type PathChange,
} from "./fs/mapRoots";
import { SceneController, type EditHit, type EditModifiers, type SceneControllerCallbacks, type TransformChange } from "./scene/SceneController";
import { buildVoxelEligibleItemIds } from "./scene/voxels/voxelEligibility";
import type { HoverTone } from "./scene/edit/EditGizmos";
import type { CameraPose } from "./scene/camera/frameBounds";
import { gpuReport } from "./scene/gpuSupport";
import { useClipboardStore } from "./state/clipboardStore";
import { askConfirm } from "./state/confirmStore";
import { useEditorStore, type EditTool } from "./state/editorStore";
import { editorRenderStateChanged, editorUiRevision } from "./state/editorSubscriptions";
import { useMapSettingsStore } from "./state/mapSettingsStore";
import { usePaintBlockStore, partialDyeMasks } from "./state/paintBlockStore";
import { useSettingsStore } from "./state/settingsStore";
import { shortcutMatches, useShortcutStore, type ShortcutCommandId } from "./state/shortcutStore";
import { useViewPreferencesStore } from "./state/viewPreferencesStore";
import { useViewerStore } from "./state/viewerStore";
import { useWorkspaceStore } from "./state/workspaceStore";
import { blockBaseColors } from "./tools/imageMap/blockBase";
import type { BuildTarget, GeneratorAction } from "./tools/generatorOutput";
import { mapFileName, mapNameError, mapSettingsEqual, copyMapName, headerPatchFor, showNameOf, DEFAULT_MAP_SETTINGS, PAYLOAD_MAP_NAME, type MapSettings } from "./tools/mapSettings";
import { decodeMosaSettings, encodeMosaSettings, type MosaSettings } from "./tools/mosaSettings";
import { EditorPanel } from "./ui/EditorPanel";
import { panelForEditState } from "./ui/editPanelNavigation";
import { EditMenu } from "./ui/editor/EditMenu";
import { SelectionParametersDialog } from "./ui/editor/SelectionParametersDialog";
import { TowerModuleSettingsDialog } from "./ui/editor/TowerModuleSettingsDialog";
import { TransformToggle } from "./ui/editor/TransformToggle";
import { SelectionInspector } from "./ui/editor/SelectionInspector";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { ContextShortcutHints } from "./ui/ContextShortcutHints";
import { ErrorState } from "./ui/ErrorState";
import { ActorInspector } from "./ui/Inspector";
import { KeyboardHelpDialog } from "./ui/KeyboardHelpDialog";
import { useInputInterfaceMode } from "./ui/inputInterface";
import { installKeyboardLock, viewportKeyboardBlocked } from "./ui/keyboardGuards";
import { LoadingState } from "./ui/LoadingState";
import { MapTabs } from "./ui/MapTabs";
import { importMobileMapSourcesSequentially } from "./ui/mobileMapImport";
import { MapSettingsDialog } from "./ui/MapSettingsDialog";
import { MobileFullscreenGuide } from "./ui/MobileFullscreenGuide";
import { OpenMapDialog } from "./ui/OpenMapDialog";
import { SceneViewport } from "./ui/SceneViewport";
import { SettingsDialog } from "./ui/SettingsDialog";
import { contextualShortcuts, shortcutSections, shouldOpenShortcutHelp } from "./ui/shortcuts";
import { StatusBar } from "./ui/StatusBar";
import { Toast, type ToastNotice } from "./ui/Toast";
import { TopToolbar } from "./ui/TopToolbar";
import { ToolsPanel } from "./ui/ToolsPanel";
import { ImageToMapDialog, type ImageToMapSubmission } from "./ui/tools/ImageToMapDialog";
import { MapOptimizationDialog, type MapOptimizationKind } from "./ui/tools/MapOptimizationDialog";
import { ModelToBlocksDialog, type ModelToMapSubmission } from "./ui/tools/ModelToBlocksDialog";
import { WorkspacePanel } from "./ui/WorkspacePanel";
import { ActivityBar } from "./ui/ActivityBar";
import { RestorePrompt } from "./ui/RestorePrompt";
import {
  nextActiveAfterClose,
  readableSourceId,
  writableSource,
  type WorkspaceMapEntry,
  type WorkspaceMapOrigin,
} from "./ui/workspace/workspaceMaps";
import { isUnderId, remapIdThrough } from "./ui/workspace/treeSelection";
import { requiresRootRefresh } from "./ui/sourceBrowser";
import { decodeScene, DecodeSceneError } from "./workers/decodeScene";

/** Why a scene load stopped, so a caller can tell a cancelled load from a broken one. */
type LoadOutcome = "loaded" | "cancelled" | "failed";

/** Where the open map came from, when it came from a file we can write back to. */
interface MapOrigin {
  sourceId: string;
  relativePath: string;
}

interface SelectionParametersSession {
  /** The mutable model and selection resolved at the instant G was pressed. */
  model: EditorModel;
  item: Pick<ItemCatalogEntry, "id" | "name" | "customProperty" | "customDefaults">;
  actors: EditorActor[];
  draft: number[];
  /** The effective header mode at the same instant, including staged edits. */
  gameMode: number;
}

interface TowerModuleSettingsSession {
  model: EditorModel;
  /** Null means applying should create the native settings singleton. */
  initial: MosaSettings | null;
}

/** Which hover colour each tool arms; the renderer only knows the colours. */
const TOOL_TONES: Record<EditTool, HoverTone> = {
  select: "select",
  place: "add",
  paint: "paint",
  erase: "remove",
  // The transformer acts on what is already selected rather than on what is
  // under the cursor, so it reads as selecting: the outline it draws is there
  // to say "this is the block you would pick up", not "this is about to change".
  transform: "select",
  // 连接 picks two actors that already exist and changes neither, so it reads
  // as selecting too.
  connect: "select",
};

const EDIT_TOOL_COMMANDS: readonly [ShortcutCommandId, EditTool][] = [
  ["tool-select", "select"], ["tool-place", "place"], ["tool-paint", "paint"],
  ["tool-erase", "erase"], ["tool-transform", "transform"], ["tool-connect", "connect"],
];

const TRANSFORM_MODE_COMMANDS = [
  ["transform-translate", "translate"], ["transform-rotate", "rotate"], ["transform-scale", "scale"],
] as const;

/**
 * What can be done to the region box.
 *
 * The same four verbs as the tools, but named separately because the box is
 * pointed at one of them explicitly -- from the panel, or with Enter, which
 * uses whichever tool is armed.
 */
const REGION_ACTION_OF_TOOL: Record<EditTool, RegionAction> = {
  select: "select",
  place: "fill",
  paint: "paint",
  erase: "erase",
  // Neither the transformer nor 连接 has a verb of its own to point at a box:
  // both act on actors that are already there, one at a time.
  connect: "select",
  // The transformer has no verb of its own to point at a box: it acts on a
  // selection, so the useful thing a box can do for it is make one.
  transform: "select",
};

function exportStem(name: string): string {
  return name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/\.data$/i, "") || "map";
}

/**
 * What a map's remembered camera view is filed under.
 *
 * The file it came from, rather than its scene key: a scene key is a hash of
 * the contents, so saving an edit mints a new one, and a view filed under the
 * old key would be lost by the very save that takes care to keep the camera
 * still. A scene with no file yet -- a generated preview -- is filed under its
 * scene key, which is the only name it has.
 */
function cameraViewKey(sourceId: string | null, sceneKey: string): string {
  return sourceId ?? `scene:${sceneKey}`;
}

/**
 * Clone the live source for the compiler worker without monopolising one task.
 *
 * `editMapFile` transfers its input buffer. The editor model continues to index
 * this original source after a checkpoint, so one clone is required here; the
 * source buffer itself must never be transferred or replaced independently.
 */
async function copyMapSnapshot(source: Uint8Array): Promise<ArrayBuffer> {
  const copy = new Uint8Array(source.byteLength);
  const chunkSize = 4 * 1024 * 1024;
  for (let offset = 0; offset < source.byteLength; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, source.byteLength);
    copy.set(source.subarray(offset, end), offset);
    if (end < source.byteLength) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    }
  }
  return copy.buffer;
}

/** `14:32:05`, for a notice whose whole job is "just now". */
function clockLabel(at: Date): string {
  return at.toLocaleTimeString("zh-CN", { hour12: false });
}

/**
 * The name a copy of `map` is offered under, by the game's own copy rule.
 *
 * `UGCCopyMap` gives a copy a fresh timestamp and -- only when its name is still
 * the one the original carries -- the `(N)` suffix, so that the two do not sit
 * in 草稿箱 under one name. A name the settings panel has since been given is
 * taken as typed, which is the same test the game makes.
 *
 * `settings` is what the copy is being *written* with, not the durable template:
 * the game mode leads the file name and it is read back out of it, so a copy of
 * an open map named from the template would land in 草稿箱 under whichever mode
 * a new map happened to be set to rather than its own.
 *
 * The names counted against are the workspace's, this app's nearest thing to the
 * game's 草稿箱 listing. It cannot be the folder the copy is about to land in:
 * that is the save picker's business and is not known until after it closes.
 */
function copyFileNameFor(map: ImportedMap, settings: MapSettings): string {
  const original = showNameOf(map.name);
  const known = useWorkspaceStore.getState().maps.map((entry) => showNameOf(entry.map.name));
  const mapName = settings.mapName === original ? copyMapName(original, known) : settings.mapName;
  return mapFileName({ ...settings, mapName }, new Date());
}

/** A promise and the call that resolves it, for one run of a startup step. */
interface Gate {
  ready: Promise<void>;
  settled(): void;
}

function openable(): Gate {
  let settled = (): void => {};
  const ready = new Promise<void>((resolve) => { settled = resolve; });
  return { ready, settled };
}

export function App() {
  const controllerRef = useRef<SceneController | null>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const importAbortRef = useRef<AbortController | null>(null);
  const sourceBrowseAbortRef = useRef<AbortController | null>(null);
  /** The tail of the ordered region-command queue and its shared session abort. */
  const regionJobAbortRef = useRef<AbortController | null>(null);
  const regionJobSettledRef = useRef<Promise<void> | null>(null);
  const generationRef = useRef(0);
  const meshLibraryRef = useRef<MeshLibrary | null>(null);
  const textureLibraryRef = useRef<TextureLibrary | null>(null);
  /** The one in-flight fetch of the environment library, so it is asked for once. */
  const environmentRequestRef = useRef<Promise<EnvironmentLibrary | null> | null>(null);
  // The exact bytes of the map currently shown, kept so "export" re-saves it.
  const sourceBytesRef = useRef<Uint8Array | null>(null);
  /** The file the open map was read from, so an edit can be written back to it. */
  const originRef = useRef<MapOrigin | null>(null);
  /** Coalesces overlay rebuilds to one a frame, so a drag does not rebuild per block. */
  /** Whether the session has already been offered back; see the restore effect. */
  const restoreTriedRef = useRef(false);
  /**
   * Resolves once the baked libraries have settled, however that went.
   *
   * The shell is interactive long before they land -- they are two dozen
   * megabytes of mesh and texture data -- and a scene built in that window gets
   * `partsByItemId` of null, which draws *every* actor as a placeholder cage:
   * a see-through lattice with fourteen times the triangles and none of the
   * geometry. Nothing rebuilds it afterwards, so the map stays wrong for the
   * rest of the session. Generating a picture is exactly the flow that hits it,
   * because the tools panel is usable while the viewport is still empty.
   *
   * It resolves rather than rejects on failure: a library that is genuinely
   * absent is a supported state, already reported at boot, and waiting forever
   * would be worse than the placeholders. An absent gate means the same thing.
   */
  const librariesRef = useRef<Gate | null>(null);
  /** Whether a stroke's edits are currently being collected into one undo step. */
  const strokeGroupRef = useRef(false);
  /** Stable interpolation state and settings snapshot for the held brush. */
  const brushStrokeRef = useRef<{
    sampler: BrushStrokeSampler;
    tool: BrushTool;
    settings: BrushSettings;
    fillPattern: BrushFillPattern;
    /** Footprints overlap between pointer events; each cell is edited once per press. */
    appliedCells: BrushCellTracker;
  } | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  const openShortcutHelp = useCallback(() => setShortcutHelpOpen(true), []);
  const closeShortcutHelp = useCallback(() => setShortcutHelpOpen(false), []);
  const [mapSettingsOpen, setMapSettingsOpen] = useState(false);
  const [imageToolOpen, setImageToolOpen] = useState(false);
  const [modelToolOpen, setModelToolOpen] = useState(false);
  const [mapOptimizationKind, setMapOptimizationKind] = useState<MapOptimizationKind | null>(null);
  const [selectionParametersSession, setSelectionParametersSession] = useState<SelectionParametersSession | null>(null);
  const [towerModuleSettingsSession, setTowerModuleSettingsSession] = useState<TowerModuleSettingsSession | null>(null);
  const [saving, setSaving] = useState(false);
  /** Serialises every map write, including generators; React state is not a mutex. */
  const saveInFlightRef = useRef(false);
  /** Lets navigation settle the write already in progress before it asks about loss. */
  const saveSettledRef = useRef<Promise<void> | null>(null);
  const [autoSaveNotice, setAutoSaveNotice] = useState<ToastNotice | null>(null);
  /** Set once boot has listed the roots, which is when a session can be resumed. */
  const [booted, setBooted] = useState(false);
  /**
   * The map the last session was on, waiting for the click that may re-read it.
   *
   * Only set when the browser has *not* kept the directory grant: with the
   * grant in hand the map is simply reopened and nothing is asked.
   */
  const [restorable, setRestorable] = useState<WorkspaceMapEntry | null>(null);
  /** Set when the open map can be written back; mirrors `originRef` for React. */
  const [canOverwrite, setCanOverwrite] = useState(false);
  /**
   * Whether the scene on screen holds generated blocks that no file has yet.
   *
   * A generator's preview is not an edit -- the blocks are already inside the
   * bytes the viewer was built from, so the edit model has nothing staged and
   * `dirty` is false -- and it is not saved either. Without this the app would
   * be sure there was nothing to lose: 保存 disabled, 自动保存 asleep, and
   * clicking another map in the tree throwing the whole generated result away
   * without a word. Mirrored onto a ref because the callbacks that ask are
   * built once and must not be rebuilt every time it changes.
   */
  const [generatedUnsaved, setGeneratedUnsaved] = useState(false);
  const generatedUnsavedRef = useRef(false);
  /** Distinguishes a newer generated preview from one an in-flight save captured. */
  const generatedUnsavedRevisionRef = useRef(0);
  const [currentSourceDirectoryId, setCurrentSourceDirectoryId] = useState<string | null>(null);
  const [rootsRevision, setRootsRevision] = useState(0);
  const [navmeshAvailable, setNavmeshAvailable] = useState(false);
  /**
   * The baked sky and ground presets, once something has asked for them.
   *
   * Held in state rather than on a ref so that the effect below hands them to
   * whichever controller is live: React's development double-invoke throws the
   * first `SceneController` away and builds a second, and a library pushed from
   * inside the fetch's own callback would have gone to the one that is gone.
   */
  const [environmentLibrary, setEnvironmentLibrary] = useState<EnvironmentLibrary | null>(null);
  const [environmentLoading, setEnvironmentLoading] = useState(false);
  /** Why the environment cannot be previewed, once we have found out. */
  const [environmentBlocked, setEnvironmentBlocked] = useState<string | null>(null);
  /**
   * The open map's own settings, as the game would show them.
   *
   * Four fields come from the file; the name comes from the file name, which is
   * where the game keeps it -- the payload's own name field is the constant
   * "UGCMap" in every file the game writes.
   */
  const [currentMapSettings, setCurrentMapSettings] = useState<MapSettings | null>(null);
  const phase = useViewerStore((state) => state.phase);
  const config = useViewerStore((state) => state.config);
  const sourceListing = useViewerStore((state) => state.sourceListing);
  const currentMap = useViewerStore((state) => state.currentMap);
  const itemCatalog = useViewerStore((state) => state.itemCatalog);
  const assetMap = useViewerStore((state) => state.assetMap);
  const iconLibrary = useViewerStore((state) => state.iconLibrary);
  const selectedActor = useViewerStore((state) => state.selectedActor);
  const metrics = useViewerStore((state) => state.metrics);
  const librariesMissing = useViewerStore((state) => state.librariesMissing);
  const navmeshVisible = useViewerStore((state) => state.navmeshVisible);
  const gridVisible = useViewPreferencesStore((state) => state.gridVisible);
  const actorsVisible = useViewerStore((state) => state.actorsVisible);
  const error = useViewerStore((state) => state.error);
  const setPhase = useViewerStore((state) => state.setPhase);
  const setConfig = useViewerStore((state) => state.setConfig);
  const setSources = useViewerStore((state) => state.setSources);
  const setCurrentMap = useViewerStore((state) => state.setCurrentMap);
  const setItemCatalog = useViewerStore((state) => state.setItemCatalog);
  const setAssetMap = useViewerStore((state) => state.setAssetMap);
  const setIconLibrary = useViewerStore((state) => state.setIconLibrary);
  const setSelectedActor = useViewerStore((state) => state.setSelectedActor);
  const setMetrics = useViewerStore((state) => state.setMetrics);
  const setLibrariesMissing = useViewerStore((state) => state.setLibrariesMissing);
  const setNavmeshVisible = useViewerStore((state) => state.setNavmeshVisible);
  const setGridVisible = useViewPreferencesStore((state) => state.setGridVisible);
  const setActorsVisible = useViewerStore((state) => state.setActorsVisible);
  const setError = useViewerStore((state) => state.setError);
  const workspaceEntries = useWorkspaceStore((state) => state.maps);
  const workspaceOpen = useWorkspaceStore((state) => state.panelOpen);
  const panelView = useWorkspaceStore((state) => state.panelView);
  const workspaceWidth = useWorkspaceStore((state) => state.panelWidth);
  const workspaceExpanded = useWorkspaceStore((state) => state.expandedPaths);
  const openWorkspaceMap = useWorkspaceStore((state) => state.openMap);
  const removeWorkspaceMap = useWorkspaceStore((state) => state.closeMap);
  const markWorkspaceUnavailable = useWorkspaceStore((state) => state.markUnavailable);
  const setWorkspaceExpanded = useWorkspaceStore((state) => state.setExpanded);
  const setWorkspaceOpen = useWorkspaceStore((state) => state.setPanelOpen);
  const showPanel = useWorkspaceStore((state) => state.showPanel);
  const openPanel = useWorkspaceStore((state) => state.openPanel);
  const setWorkspaceWidth = useWorkspaceStore((state) => state.setPanelWidth);
  const setLastActiveScene = useWorkspaceStore((state) => state.setLastActive);
  const settings = useSettingsStore((state) => state.settings);
  const patchSettings = useSettingsStore((state) => state.patch);
  const resetSettings = useSettingsStore((state) => state.reset);
  const shortcutBindings = useShortcutStore((state) => state.bindings);
  const inputInterfaceMode = useInputInterfaceMode();
  const mapSettings = useMapSettingsStore((state) => state.settings);
  const patchMapSettings = useMapSettingsStore((state) => state.patch);
  const environmentPreview = useMapSettingsStore((state) => state.preview);
  const setEnvironmentPreview = useMapSettingsStore((state) => state.setPreview);
  const editing = useEditorStore((state) => state.enabled);
  const previousEditingRef = useRef<boolean | null>(null);
  const editTool = useEditorStore((state) => state.tool);
  const editItemId = useEditorStore((state) => state.itemId);
  const editColor = useEditorStore((state) => state.color);
  const editRotation = useEditorStore((state) => state.rotationIndex);
  const buildHeight = useEditorStore((state) => state.buildHeight);
  const buildX = useEditorStore((state) => state.buildX);
  const recentItemIds = useEditorStore((state) => state.recentItemIds);
  const editModel = useEditorStore((state) => state.model);
  const editRevision = useEditorStore(editorUiRevision);
  const editCheckpointRevision = useEditorStore((state) => state.checkpointRevision);
  const editJobActive = useEditorStore((state) => state.editJobActive);
  const editHover = useEditorStore((state) => state.hover);
  const pendingPair = useEditorStore((state) => state.pendingPair);
  const connecting = useEditorStore((state) => state.connecting);
  const editDrag = useEditorStore((state) => state.drag);
  const regionBox = useEditorStore((state) => state.regionBox);
  const regionFace = useEditorStore((state) => state.regionFace);
  const editFillMode = useEditorStore((state) => state.fillMode);
  const editBrushes = useEditorStore((state) => state.brushes);
  const placeBrushPolicy = useEditorStore((state) => state.placeBrushPolicy);
  const transformMode = useEditorStore((state) => state.transformMode);
  const transformSnap = useEditorStore((state) => state.transformSnap);
  const transformSnapping = useEditorStore((state) => state.transformSnapping);
  const transformMoveStep = useEditorStore((state) => state.transformMoveStep);
  const setTransformMode = useEditorStore((state) => state.setTransformMode);
  const setTransformSnapping = useEditorStore((state) => state.setTransformSnapping);
  const setTransformMoveStep = useEditorStore((state) => state.setTransformMoveStep);
  const setEditing = useEditorStore((state) => state.setEnabled);
  const setEditTool = useEditorStore((state) => state.setTool);
  const setEditItemId = useEditorStore((state) => state.setItemId);
  const setEditColor = useEditorStore((state) => state.setColor);
  const setEditRotation = useEditorStore((state) => state.setRotationIndex);
  const setBuildHeight = useEditorStore((state) => state.setBuildHeight);
  const setBuildX = useEditorStore((state) => state.setBuildX);
  const setRegionBox = useEditorStore((state) => state.setRegionBox);
  const setEditFillMode = useEditorStore((state) => state.setFillMode);
  const setEditBrush = useEditorStore((state) => state.setBrush);
  const setPlaceBrushPolicy = useEditorStore((state) => state.setPlaceBrushPolicy);
  const clipboardStamp = useClipboardStore((state) => state.stamp);
  const clipboardRotation = useClipboardStore((state) => state.rotation);
  const pasting = useClipboardStore((state) => state.pasting);
  /** Where the right-click panel is standing, or null when it is not up. */
  const [editMenu, setEditMenu] = useState<{ x: number; y: number } | null>(null);
  // Stable, because the panel subscribes the window to it: a fresh identity on
  // every render would re-hang the outside-click listener every frame the
  // pointer moves over the viewport.
  const closeEditMenu = useCallback(() => setEditMenu(null), []);
  /** UI commands must not alter state while any pointer gesture still owns its final commit. */
  const withoutActiveGesture = useCallback((run: () => void): boolean => {
    const editor = useEditorStore.getState();
    if (editor.drag || editor.editJobActive) return false;
    run();
    return true;
  }, []);

  /**
   * A region job belongs to exactly one mutable model. Abort it synchronously
   * when the store swaps that model, rather than waiting for React's next
   * effect pass, and also when the component is unmounted.
   */
  useEffect(() => {
    let currentModel = useEditorStore.getState().model;
    const abortCurrent = (): void => {
      const current = regionJobAbortRef.current;
      if (!current) return;
      current.abort();
      if (regionJobAbortRef.current === current) regionJobAbortRef.current = null;
    };
    const unsubscribe = useEditorStore.subscribe((state) => {
      if (state.model === currentModel) return;
      currentModel = state.model;
      abortCurrent();
    });
    return () => {
      unsubscribe();
      abortCurrent();
    };
  }, []);

  /** The clipboard as it would land right now, turns and all. */
  const pasteStamp = useMemo(
    () => (pasting && clipboardStamp ? rotateStamp(clipboardStamp, clipboardRotation) : null),
    [pasting, clipboardStamp, clipboardRotation],
  );

  /**
   * What the settings dialog shows, which is not always what it writes.
   *
   * With a map open these are *that map's*: read straight off the file when it
   * loaded, with whatever has since been staged laid over the top -- so the
   * dialog needs no "read" button, because it was never showing anything else.
   * With nothing open they are the durable template a generated map is written
   * from.
   *
   * The name is the one field that comes from the template either way. It is
   * not in the payload -- the file name carries it, and an overwrite writes back
   * to the file it came from -- so there is nothing an open map could do with a
   * new one, while a generated map is named by it. The open map's own name is
   * shown below the fields instead.
   */
  const effectiveMapSettings = useMemo<MapSettings>(() => {
    if (!currentMapSettings) return mapSettings;
    void editRevision;
    return { ...currentMapSettings, ...(editModel?.header ?? {}), mapName: mapSettings.mapName };
  }, [currentMapSettings, editModel, editRevision, mapSettings]);
  /**
   * The same, for the callbacks that name a file being written.
   *
   * A ref rather than a dependency: a copy is named at the moment it is saved,
   * and rebuilding `saveEdits` -- and with it the Ctrl+S listener and the
   * autosave clock's view of it -- on every edit revision would be a high price
   * for a string nobody reads until then.
   */
  const effectiveSettingsRef = useRef(effectiveMapSettings);
  useEffect(() => { effectiveSettingsRef.current = effectiveMapSettings; }, [effectiveMapSettings]);
  /** Whether a header change is waiting on the pending edit. */
  const stagedHeader = useMemo(() => {
    void editRevision;
    return Object.keys(editModel?.header ?? {}).length > 0;
  }, [editModel, editRevision]);
  /**
   * Whether anything is staged, typed over, or moved off the defaults.
   *
   * The name counts even though it is never staged: with a map open it was read
   * off that map like everything else, so "put it back the way you found it"
   * has to put it back too.
   */
  const canResetMapSettings = useMemo(() => (currentMapSettings
    ? stagedHeader || mapSettings.mapName !== currentMapSettings.mapName
    : !mapSettingsEqual(mapSettings, DEFAULT_MAP_SETTINGS)),
  [currentMapSettings, mapSettings, stagedHeader]);
  /**
   * The footprint everything is measured against: the build grid, the marked
   * ground, and the volume an edit is clamped into.
   *
   * Read off the dialog rather than off the file, because once a new size is
   * staged the grid you are building in is the one you are about to save, not
   * the one on disk. With nothing open it is the size a new map would be
   * written at, which is what a preview with no map is asking about.
   */
  const mapGrid = useMemo(() => gridForMapSize(effectiveMapSettings.mapSize), [effectiveMapSettings.mapSize]);
  // A staged size change moves the bounds the model clamps into with it, so a
  // block cannot be placed where the map is about to stop existing.
  useEffect(() => { useEditorStore.getState().model?.setGrid(mapGrid); }, [mapGrid, editModel]);
  /**
   * The selection, resolved.
   *
   * Recomputed from the revision rather than stored, because the model is
   * mutable by design: an actor object handed out earlier is not guaranteed to
   * still be the one the model holds.
   */
  const selectedActors = useMemo<EditorActor[]>(() => {
    if (!editModel) return [];
    void editRevision;
    return editModel.selection
      .map((id) => editModel.actor(id))
      .filter((actor): actor is EditorActor => actor !== null);
  }, [editModel, editRevision]);
  const mapOptimizationActors = useMemo<EditorActor[]>(() => {
    if (!mapOptimizationKind || !editModel) return [];
    void editRevision;
    return editModel.actors();
  }, [editModel, editRevision, mapOptimizationKind]);
  const mapOptimizationProtectedIds = useMemo(() => {
    if (!mapOptimizationKind || !editModel) return [];
    void editRevision;
    return [...new Set(editModel.links.flatMap((link) => linkMembers(link)))];
  }, [editModel, editRevision, mapOptimizationKind]);
  const mapOptimizationItemNames = useMemo(() => {
    if (!itemCatalog) return null;
    return new Map([...itemCatalog.byId].map(([id, item]) => [id, item.name]));
  }, [itemCatalog]);
  const canOpenSelectionParameters = useMemo(() => {
    if (!editing || editDrag !== null || editJobActive || selectedActors.length === 0) return false;
    const itemId = selectedActors[0].itemId;
    if (!selectedActors.every((actor) => actor.itemId === itemId)) return false;
    return (itemCatalog?.byId.get(itemId)?.customProperty.length ?? 0) > 0;
  }, [editDrag, editJobActive, editing, itemCatalog, selectedActors]);
  const canOpenTowerModuleSettings = editing && editModel !== null
    && editDrag === null && !editJobActive && effectiveMapSettings.gameMode === 21;
  const selectedTransformCapabilities = useMemo(
    () => transformCapabilities(selectedActors.map((actor) => editModel?.persistentTransformOf(actor) ?? actor.transform)),
    [editModel, selectedActors],
  );

  const activeBrushTool: BrushTool | null = editTool === "place" || editTool === "paint" || editTool === "erase"
    ? editTool
    : null;
  const selectedItem = itemCatalog?.byId.get(editItemId) ?? null;
  const brushConstrained = editTool === "place" && Boolean(selectedItem?.connectItemId);
  const activeBrush = useMemo(() => activeBrushTool
    ? brushSettingsForGrid(
      brushConstrained
        ? { ...defaultBrushSettings("place"), continuous: false }
        : editBrushes[activeBrushTool],
      mapGrid,
    )
    : null, [activeBrushTool, brushConstrained, editBrushes, mapGrid]);
  const selectedModes = useMemo(
    () => new Set(selectedActors.map((actor) => editModel?.transformModeOf(actor) ?? actor.transform.mode)),
    [editModel, selectedActors],
  );
  useEffect(() => {
    if (selectedActors.length === 0) return;
    const supported = transformMode === "rotate"
      ? selectedTransformCapabilities.rotateAxes.some(Boolean)
      : transformMode !== "scale" || selectedTransformCapabilities.scale;
    if (!supported) setTransformMode("translate");
  }, [selectedActors.length, selectedTransformCapabilities, setTransformMode, transformMode]);
  const editCounts = useMemo(() => {
    if (!editModel) return null;
    void editRevision;
    return editModel.counts();
  }, [editModel, editRevision]);
  const editDirty = useMemo(() => {
    void editRevision;
    void editCheckpointRevision;
    return editModel?.dirty === true;
  }, [editCheckpointRevision, editModel, editRevision]);
  /**
   * Whether anything on screen would be lost by opening another map.
   *
   * Staged edits or a generated preview that has not reached a file; the save
   * button, the tab's dot and the discard prompt all mean this rather than the
   * model's own `dirty`, because from the builder's side the two are the same
   * thing -- work the file does not have yet.
   */
  const unsavedWork = editDirty || generatedUnsaved;

  // Preferences are durable, so the running controller is re-synced whenever the
  // settings page writes; a controller created later reads the store itself.
  useEffect(() => { controllerRef.current?.applySettings(settings); }, [settings]);

  /**
   * Fetch the sky and ground presets, once per session and only if asked.
   *
   * Four megabytes of panorama and ground maps that nothing needs until one of
   * the preview switches is turned on, so this is not part of boot. The promise
   * is memoised on a ref rather than the result, so two switches flipped in the
   * same breath share one request.
   */
  const ensureEnvironment = useCallback((): Promise<EnvironmentLibrary | null> => {
    if (!environmentRequestRef.current) {
      setEnvironmentLoading(true);
      environmentRequestRef.current = loadEnvironmentLibrary()
        .then((result) => {
          if (result.value) return result.value;
          // The bake is optional like every other library, so a missing one is
          // told apart from a broken one: only the first is fixed by running the
          // baker, and only the second has a detail worth repeating.
          const detail = result.failure?.kind === "absent"
            ? "尚未烘焙天空与地板素材，请运行 python -m tools.map_baker environment。"
            : result.failure?.detail ?? "环境库读取失败。";
          setEnvironmentBlocked(detail);
          setError(`无法预览地板与天空：${detail}`);
          return null;
        })
        .catch((caught: unknown) => {
          const detail = messageFor(caught);
          setEnvironmentBlocked(detail);
          setError(`无法预览地板与天空：${detail}`);
          return null;
        })
        .finally(() => setEnvironmentLoading(false));
    }
    return environmentRequestRef.current;
  }, [setError]);

  // Asked for by the switch rather than at boot -- which now means at boot,
  // since the switch is up by default: the game's own sky, ground, sun, fog and
  // post-process all ride on this library, and the viewer's default answer to
  // "what does this map look like" is the game's. A load that fails puts the
  // switch back down, since none of it can be drawn without the library.
  useEffect(() => {
    if (!environmentPreview.world) return;
    void ensureEnvironment().then((library) => {
      setEnvironmentLibrary(library);
      if (!library) useMapSettingsStore.getState().setPreview({ world: false });
    });
  }, [ensureEnvironment, environmentPreview.world]);

  // Both of these push at whichever controller is live, which is why the library
  // is state: the effect re-runs when React rebuilds the viewport.
  useEffect(() => { controllerRef.current?.setEnvironmentLibrary(environmentLibrary); }, [environmentLibrary]);
  useEffect(() => {
    controllerRef.current?.setEnvironmentPreview(
      environmentPreview.world ? effectiveMapSettings.skyLevelNameIndex : null,
      environmentPreview.world ? effectiveMapSettings.groundNameIndex : null,
      mapGrid,
    );
  }, [environmentPreview, effectiveMapSettings.skyLevelNameIndex, effectiveMapSettings.groundNameIndex, mapGrid]);
  // The build grid marks the same footprint the previewed ground covers, and
  // does so whether or not anything is being previewed or edited.
  useEffect(() => { controllerRef.current?.setMapGrid(mapGrid); }, [mapGrid]);

  const finishSourceListing = useCallback(() => {
    setPhase(useViewerStore.getState().currentMap ? "ready" : "source-ready");
  }, [setPhase]);

  const browseSourceDirectory = useCallback(async (directoryId: string | null) => {
    sourceBrowseAbortRef.current?.abort();
    const abort = new AbortController();
    sourceBrowseAbortRef.current = abort;
    setError(null);
    setPhase("listing-sources");
    try {
      const listed = directoryId ? await listMapDirectory(directoryId, abort.signal) : await listMaps(abort.signal);
      if (abort.signal.aborted) return;
      setSources(listed);
      setCurrentSourceDirectoryId(directoryId);
      finishSourceListing();
    } catch (caught) {
      if (abort.signal.aborted || isAbortError(caught)) return;
      if (directoryId && requiresRootRefresh(caught)) {
        try {
          const roots = await listMaps(abort.signal);
          if (abort.signal.aborted) return;
          setSources(roots);
          setCurrentSourceDirectoryId(null);
          setError("目录内容已更新，已回到地图目录。");
          finishSourceListing();
          return;
        } catch (fallbackError) {
          if (abort.signal.aborted || isAbortError(fallbackError)) return;
          setError(messageFor(fallbackError));
          setPhase("error");
          return;
        }
      }
      setError(messageFor(caught));
      setPhase("error");
    } finally {
      if (sourceBrowseAbortRef.current === abort) sourceBrowseAbortRef.current = null;
    }
  }, [finishSourceListing, setError, setPhase, setSources]);

  const refreshSources = useCallback(() => browseSourceDirectory(currentSourceDirectoryId), [browseSourceDirectory, currentSourceDirectoryId]);

  /**
   * Adopt a fresh roots listing after a map root was mounted or unmounted.
   *
   * The view jumps back to the roots level unconditionally: the directory the
   * user was browsing may have belonged to the root that just went away, and the
   * roots listing is the one view that is certainly still valid.
   */
  const adoptRootsListing = useCallback((listing: SourceListResponse) => {
    sourceBrowseAbortRef.current?.abort();
    setSources(listing);
    setCurrentSourceDirectoryId(null);
    setRootsRevision((revision) => revision + 1);
    finishSourceListing();
  }, [finishSourceListing, setSources]);

  /**
   * Add a map root through the browser's folder picker.
   *
   * The page opens the picker directly (File System Access API) and persists the
   * chosen directory handle, then jumps back to the roots view where the new
   * directory is already listed.
   */
  const browseMapRoot = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const result = await browseForMapRoot();
      if (result.cancelled || !result.listing) return;
      adoptRootsListing(result.listing);
    } catch (caught) {
      if (isAbortError(caught)) return;
      setError(messageFor(caught));
    }
  }, [adoptRootsListing, setError]);

  useEffect(() => {
    const controller = new AbortController();
    // A fresh gate per run, published before the first await: React's
    // development double-invoke aborts the first bootstrap, and a gate that
    // run's cleanup opened would wave through the very scene this exists to
    // protect.
    const gate = openable();
    librariesRef.current = gate;
    async function bootstrap(): Promise<void> {
      setPhase("loading-config");
      try {
        const serverConfig = await getConfig(controller.signal);
        if (serverConfig.apiVersion !== 1) throw new Error("查看器配置版本不受支持");
        setConfig(serverConfig);
        // The baked libraries are optional game data: a missing library costs
        // labels, geometry or textures, never the scene itself, so it never
        // aborts boot.  It does have to be said out loud -- an unserved
        // /artifacts draws every actor as a placeholder box, which looks like a
        // renderer fault rather than a missing offline bake.
        const [catalog, assets, library, textures, icons] = await Promise.all([
          loadItemCatalog(controller.signal),
          loadAssetMap(controller.signal),
          loadMeshLibrary(controller.signal),
          loadTextureLibrary(controller.signal),
          loadIconLibrary(controller.signal),
        ]);
        setItemCatalog(catalog.value);
        setAssetMap(assets.value);
        setIconLibrary(icons.value);
        meshLibraryRef.current = library.value;
        textureLibraryRef.current = textures.value;
        // What a block's own colour is, joined out of the two artifacts that
        // between them know it: the asset map says which texture a block wears,
        // the texture index carries that texture's average. Without them the
        // paint model falls back to white, which is the old behaviour and the
        // one the dialog labels as an assumption.
        usePaintBlockStore.getState().setBaseColors(
          blockBaseColors(assets.value, textures.value?.averageByPath ?? null),
        );
        // Whatever the outcome, anything waiting to build a scene may go now.
        gate.settled();
        const failed = [
          { label: "物品表", failure: catalog.failure },
          { label: "资源映射", failure: assets.failure },
          { label: "模型库", failure: library.failure },
          { label: "贴图库", failure: textures.failure },
        ].filter((entry) => entry.failure !== null);
        // The icon library is not among them. Everything this list feeds says
        // some form of "actors will draw as placeholder boxes", which is true
        // of the four above and of nothing else: an unbaked icon library costs
        // the palette its pictures and the scene nothing at all. The palette
        // says so itself, where the loss is.
        setLibrariesMissing(failed.map((entry) => entry.label));
        // One boot notice, most damaging first. A missing library means the
        // scene is wrong; no GPU means it is right but too slow to fly through;
        // an unsupported texture format costs a few surfaces their paint.
        const gpu = gpuReport();
        if (failed.length) {
          // Only an artifact that is genuinely not published is the baker's
          // fault. One that answered and was rejected has its own reason, and
          // repeating the bake instruction there sends the user to re-run a
          // tool that has already done its job.
          const names = failed.map((entry) => entry.label).join("、");
          const faults = failed.filter((entry) => entry.failure?.kind === "invalid");
          setError(faults.length
            ? `未能加载${names}（/artifacts）：${faults.map((entry) => entry.failure?.detail).join("；")}。`
            : `未能加载${names}（/artifacts）。请先用 tools.map_baker 生成 Map_Engine/generated，否则场景只会显示占位方块。`);
        } else if (gpu.status !== "hardware" && useSettingsStore.getState().settings.gpuAcceleration) {
          setError(`无法启用 GPU 加速：${gpu.reason}。${gpu.remedy}`);
        } else if (textures.value?.unsupportedFormats.length) {
          setError(`此浏览器不支持压缩纹理格式 ${textures.value.unsupportedFormats.join("、")}，相关表面将保持无贴图。`);
        }
        setPhase("listing-sources");
        // Mounted roots are shown but not auto-opened: reading a persisted
        // directory needs a fresh permission grant, which only a click provides.
        setSources(await listMaps(controller.signal));
        setCurrentSourceDirectoryId(null);
        setPhase("source-ready");
        // Everything the workspace remembers is now on screen, so the session
        // can be picked up again; see the effect that does it.
        if (!controller.signal.aborted) setBooted(true);
      } catch (caught) {
        if (controller.signal.aborted) return;
        setError(messageFor(caught));
        setPhase("error");
      } finally {
        // Belt and braces: a boot that threw before the libraries were even
        // asked for must not leave a scene load waiting on them for ever. A
        // run that was cancelled has already been replaced as the live gate,
        // so opening its own is harmless.
        gate.settled();
      }
    }
    void bootstrap();
    return () => controller.abort();
  }, [setAssetMap, setConfig, setError, setIconLibrary, setItemCatalog, setLibrariesMissing, setPhase, setSources]);

  useEffect(() => () => { sourceBrowseAbortRef.current?.abort(); }, []);

  useEffect(() => {
    const narrowViewport = window.matchMedia("(max-width: 900px)");
    const closePanelsForNarrowViewport = () => {
      if (!narrowViewport.matches) return;
      setWorkspaceOpen(false);
    };
    closePanelsForNarrowViewport();
    narrowViewport.addEventListener("change", closePanelsForNarrowViewport);
    return () => narrowViewport.removeEventListener("change", closePanelsForNarrowViewport);
  }, [setWorkspaceOpen]);

  /** Remember which file the open map can be written back to, if any. */
  const adoptOrigin = useCallback((origin: MapOrigin | null) => {
    originRef.current = origin;
    setCanOverwrite(origin !== null);
  }, []);

  /** Note whether the scene holds generated blocks no file has; see the state. */
  const markGenerated = useCallback((unsaved: boolean) => {
    if (generatedUnsavedRef.current !== unsaved) generatedUnsavedRevisionRef.current += 1;
    generatedUnsavedRef.current = unsaved;
    setGeneratedUnsaved(unsaved);
  }, []);

  /** State that a destructive scene load must not replace after it changes. */
  const replacementState = useCallback((): SceneReplacementState => {
    const { model, drag } = useEditorStore.getState();
    return { model, drag, generatedRevision: generatedUnsavedRevisionRef.current };
  }, []);

  const replacementCurrent = useCallback((checkpoint: SceneReplacementCheckpoint): boolean => (
    sceneReplacementCurrent(checkpoint, replacementState())
  ), [replacementState]);

  /** Leave a cancelled destructive load showing the scene it declined to replace. */
  const settleCancelledReplacement = useCallback(() => {
    const viewer = useViewerStore.getState();
    if (!["importing", "decoding", "building-scene", "exporting-data"].includes(viewer.phase)) return;
    setPhase(viewer.currentMap ? "ready" : "source-ready");
  }, [setPhase]);

  /** Drain consecutive map writers before inspecting or replacing their session. */
  const waitForMapWrites = useCallback(async (): Promise<void> => {
    while (saveInFlightRef.current) await saveSettledRef.current;
  }, []);

  /**
   * Follow the open map when its file is renamed or moved in the tree.
   *
   * The origin is how 保存 finds the file to overwrite, and it is a path, so a
   * rename in the panel would otherwise leave this pointing at somewhere
   * nothing is -- and the next save writing a map back to a name the user had
   * just taken away. The workspace entries and the unfolded folders move with
   * it, in the store.
   */
  const adoptPathChanges = useCallback((changes: readonly PathChange[]) => {
    if (!changes.length) return;
    // The store carries the entries, the unfolded folders and the remembered
    // camera views across the rename together.
    useWorkspaceStore.getState().applyPathChanges(changes);
    const origin = originRef.current;
    if (!origin) return;
    const sourceId = remapIdThrough(origin.sourceId, changes);
    if (sourceId === origin.sourceId) return;
    adoptOrigin({ sourceId, relativePath: splitEntryId(sourceId).relativePath });
  }, [adoptOrigin]);

  /**
   * Let go of a file the tree has just deleted.
   *
   * The scene stays on screen -- it is still a map, and the user may well want
   * to save it somewhere else -- but it has no file behind it any more, so 保存
   * becomes 另存为 rather than silently recreating what was deleted.
   */
  const adoptPathRemovals = useCallback((removedIds: readonly string[]) => {
    if (!removedIds.length) return;
    useWorkspaceStore.getState().applyPathRemovals(removedIds);
    const origin = originRef.current;
    if (origin && removedIds.some((removed) => isUnderId(origin.sourceId, removed))) adoptOrigin(null);
  }, [adoptOrigin]);

  /**
   * Ask before throwing away edits.
   *
   * Opening another map recompiles from disk and starts a new session, so an
   * unsaved edit is simply gone -- and unlike a text editor there is nothing on
   * screen afterwards to hint that there was ever anything to lose. A generated
   * preview counts for exactly the same reason and is the easier one to lose:
   * nothing about it is staged in the model, so it has to be asked about here or
   * nowhere.
   *
   * The prompt is the app's own (`confirmStore`), which is why every caller of
   * this awaits it. `beforeunload` below is the one place left to the browser:
   * a page that is already leaving cannot be held by a dialog of ours.
  */
  const confirmDiscardEdits = useCallback(async (): Promise<boolean> => {
    await waitForMapWrites();
    const model = useEditorStore.getState().model;
    const generated = generatedUnsavedRef.current;
    if (!model?.dirty && !generated) return true;
    const { added, removed, modified } = model?.counts() ?? { added: 0, removed: 0, modified: 0 };
    // Named rather than counted, because the settings are the one pending change
    // that moves none of the three numbers: a map staged for a new sky would
    // otherwise be described as "新增 0、删除 0、修改 0" and read as nothing.
    const changes = [
      generated ? "生成的方块还没有写入文件" : null,
      added ? `新增 ${added} 个方块` : null,
      removed ? `删除 ${removed} 个方块` : null,
      modified ? `修改 ${modified} 个方块` : null,
      Object.keys(model?.header ?? {}).length ? "改动了地图设置" : null,
    ].filter((part): part is string => part !== null);
    const confirmed = await askConfirm({
      title: "放弃未保存的修改？",
      message: "当前地图有未保存的修改，继续将丢弃它们。",
      details: changes,
      note: "先使用顶部的保存按钮，或用「另存为」留一份副本。",
      confirmLabel: "放弃修改并继续",
      danger: true,
    });
    // The autosave timer can fire while the question is on screen. Once the
    // user confirms, let that write finish before its session can be replaced.
    if (confirmed) await waitForMapWrites();
    return confirmed;
  }, [waitForMapWrites]);

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (!useEditorStore.getState().model?.dirty && !generatedUnsavedRef.current) return;
      event.preventDefault();
      // Chrome ignores the string and shows its own text, but returning one is
      // still what marks the event as "needs confirming" in older engines.
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  // The rest of the browser's keyboard, which only fullscreen can buy back.
  // `keyboardGuards` has already taken everything a page is allowed to take.
  useEffect(() => installKeyboardLock(settings.keyboardLock), [settings.keyboardLock]);

  /**
   * The configured help key belongs to the complete reference everywhere
   * except an actionable file-tree command using the same chord. The tree
   * stops its press before it reaches this bubbled listener.
   */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!shouldOpenShortcutHelp(event, useShortcutStore.getState().bindings)) return;
      event.preventDefault();
      setShortcutHelpOpen((open) => !open);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  /** Keep the side column aligned with the interaction state. */
  useEffect(() => {
    const previous = previousEditingRef.current;
    previousEditingRef.current = editing;
    const view = panelForEditState(previous, editing, useWorkspaceStore.getState().panelView);
    if (view) openPanel(view);
  }, [editing, openPanel]);

  /**
   * Write down where the camera is standing on the map that is open now.
   *
   * Taken on the way out of a scene rather than kept up to date continuously:
   * the pose only matters at the moment it is about to be replaced, and a
   * camera that moves every frame is not something to mirror into React.
   */
  const rememberCameraView = useCallback(() => {
    const controller = controllerRef.current;
    const open = useViewerStore.getState().currentMap;
    if (!controller || !open) return;
    useWorkspaceStore.getState().rememberView(
      cameraViewKey(originRef.current?.sourceId ?? null, open.sceneKey),
      controller.cameraPose(),
    );
  }, []);

  /**
   * Write the view down before the page goes away.
   *
   * Views are otherwise only taken on the way out of a scene, and a refresh is
   * not one -- so without this the map you were inside when you pressed F5 is
   * the one map whose view is lost. `pagehide` rather than `beforeunload`
   * alone: it fires for a tab being frozen or restored from the back/forward
   * cache too, and `visibilitychange` covers the platforms that end a session
   * without firing either.
   */
  useEffect(() => {
    const onHide = (): void => rememberCameraView();
    const onVisibility = (): void => { if (document.visibilityState === "hidden") rememberCameraView(); };
    window.addEventListener("pagehide", onHide);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", onHide);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [rememberCameraView]);

  /**
   * Present an already-compiled scene: decode its actors and hand it to the
   * renderer.  Compilation happens beforehand (in the protected worker); this is
   * the shared tail of importing a file and reactivating a workspace entry.
   *
   * `sourceId` names the file this scene came from, which is what its remembered
   * camera view is filed under; a scene with no file yet passes none.
   */
  const presentCompiled = useCallback(async (
    compiled: CompiledMap,
    options: { keepCamera?: boolean; sourceId?: string | null; canReplace?: () => boolean } = {},
  ): Promise<LoadOutcome> => {
    const controller = controllerRef.current;
    if (!controller) throw new Error("查看器尚未初始化");
    const generation = ++generationRef.current;
    loadAbortRef.current?.abort();
    const abort = new AbortController();
    loadAbortRef.current = abort;
    setError(null);
    try {
      setPhase("decoding");
      // The libraries decide what every actor is made of, and this is the only
      // door into the renderer, so it is the one place that has to wait for
      // them. Already settled on every load but the first few seconds of a
      // session, where it is the difference between a map and a wireframe.
      await librariesRef.current?.ready;
      if (generation !== generationRef.current) return "cancelled";
      const assetMap = useViewerStore.getState().assetMap;
      const itemCatalog = useViewerStore.getState().itemCatalog;
      const voxelEligibleItemIds = buildVoxelEligibleItemIds(assetMap, meshLibraryRef.current, itemCatalog);
      const decodedScene = await decodeScene(
        compiled.loadedScene.actors,
        generation,
        abort.signal,
        itemCatalog?.paintableItemIds ?? null,
        partialDyeMasks(),
        voxelEligibleItemIds,
      );
      // The input object was detached when it entered the Worker. Restore the
      // returned object before any cancellation boundary can leave this
      // CompiledMap observable with a detached actor source.
      compiled.loadedScene.actors = decodedScene.actorBuffer;
      const decoded = decodedScene.result;
      if (generation !== generationRef.current) return "cancelled";
      // Compilation and decoding both yield to the browser. A stroke may have
      // changed the outgoing map since the user approved replacing it, so this
      // check belongs at the last synchronous boundary before `controller.load`.
      if (options.canReplace && !options.canReplace()) {
        settleCancelledReplacement();
        return "cancelled";
      }
      setPhase("building-scene");
      // Everything below replaces what is on screen, so this is the last moment
      // the outgoing map's view exists to be written down -- and the first at
      // which the incoming one's can be asked for.
      rememberCameraView();
      const restored = options.keepCamera
        ? null
        : useWorkspaceStore.getState().viewFor(cameraViewKey(options.sourceId ?? null, compiled.importedMap.sceneKey));
      setAutoSaveNotice(null);
      controller.load(
        compiled.loadedScene,
        decoded,
        assetMap,
        meshLibraryRef.current,
        textureLibraryRef.current,
        itemCatalog,
        partialDyeMasks(),
        // Framing a map we are about to put the camera back on would be work
        // thrown away, and one frame of the wrong view.
        options.keepCamera === true || restored !== null,
      );
      if (restored) controller.restoreCamera(restored);
      controller.setGridVisible(useViewPreferencesStore.getState().gridVisible);
      controller.setNavmeshVisible(useViewerStore.getState().navmeshVisible);
      controller.setActorsVisible(useViewerStore.getState().actorsVisible);
      sourceBytesRef.current = compiled.sourceBytes;
      // Whatever was generated and unsaved belonged to the scene being replaced.
      // Cleared here rather than at each call site because this is the one door
      // into the renderer; the generator sets it again on the way out.
      markGenerated(false);
      setCurrentMap(compiled.importedMap);
      setLastActiveScene(compiled.importedMap.sceneKey);
      setNavmeshAvailable(compiled.loadedScene.navmesh !== null);
      setCurrentMapSettings({
        mapName: showNameOf(compiled.importedMap.name),
        mapSize: compiled.loadedScene.manifest.mapSize,
        gameMode: compiled.loadedScene.manifest.gameMode,
        groundNameIndex: compiled.loadedScene.manifest.groundNameIndex,
        skyLevelNameIndex: compiled.loadedScene.manifest.skyLevelNameIndex,
      });
      // The name is the one field the dialog cannot stage -- it lives in the
      // file name, and an overwrite writes back to the file it came from -- so
      // it is read into the template instead: whatever is made next is named
      // after what is open, which is nearly always what was wanted, and it is
      // still a field the user can type over.
      useMapSettingsStore.getState().patch({ mapName: showNameOf(compiled.importedMap.name) });
      // A fresh edit session per compile, over the very buffer the renderer is
      // drawing: the model only reads it, and sharing it means an edit session
      // costs nothing until the first edit lands.
      const grid = gridForMapSize(compiled.loadedScene.manifest.mapSize);
      const catalog = useViewerStore.getState().itemCatalog;
      useEditorStore.getState().beginSession(
        compiled.loadedScene.actors,
        grid,
        compiled.loadedScene.manifest.links,
        compiled.loadedScene.manifest.customParams,
        catalog?.paintableItemIds ?? null,
        catalog ? new Map([...catalog.byId].map(([itemId, item]) => [itemId, item.transformMode] as [number, PersistentTransformMode])) : null,
      );
      controller.setEditing(useEditorStore.getState().enabled, grid);
      // The clipboard survives the map -- that is the point of it -- but a
      // half-aimed paste does not: the cells it was hovering belong to a scene
      // that is no longer on screen.
      useClipboardStore.getState().endPaste();
      setPhase("ready");
      return "loaded";
    } catch (caught) {
      if (caught instanceof DecodeSceneError) compiled.loadedScene.actors = caught.actorBuffer;
      if (abort.signal.aborted || isAbortError(caught)) return "cancelled";
      setError(messageFor(caught));
      setPhase("error");
      return "failed";
    } finally {
      if (loadAbortRef.current === abort) loadAbortRef.current = null;
    }
  }, [rememberCameraView, markGenerated, setCurrentMap, setError, setLastActiveScene, setPhase, settleCancelledReplacement]);

  /** Read a `.data` file and compile it inside the protected worker. */
  const compileSource = useCallback(async (sourceId: string, displayName: string, signal: AbortSignal): Promise<CompiledMap> => {
    const { bytes } = await readMapFile(sourceId);
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    return compileMapFile(bytes, displayName, signal);
  }, []);

  const importSource = useCallback(async (
    source: MapSource,
    sourceKind: "directory" | "mobile" = "directory",
  ): Promise<boolean> => {
    // Capture before the confirmation awaits: edits made while a save settles
    // or the question is open were not part of what the user approved.
    const replacement = captureSceneReplacement(replacementState());
    if (!replacement) return false;
    if (!await confirmDiscardEdits()) return false;
    const canReplace = (): boolean => replacementCurrent(replacement);
    if (!canReplace()) return false;
    loadAbortRef.current?.abort();
    importAbortRef.current?.abort();
    const abort = new AbortController();
    importAbortRef.current = abort;
    setError(null);
    setPhase("importing");
    try {
      const compiled = await compileSource(source.sourceId, exportStem(source.name), abort.signal);
      if (abort.signal.aborted) return false;
      // Avoid decoding a result that can no longer replace the approved state;
      // `presentCompiled` repeats this at its own final destructive boundary.
      if (!canReplace()) {
        settleCancelledReplacement();
        return false;
      }
      if (await presentCompiled(compiled, {
        sourceId: sourceKind === "directory" ? source.sourceId : null,
        canReplace,
      }) !== "loaded") return false;
      const workspaceOrigin: WorkspaceMapOrigin = sourceKind === "directory"
        ? { kind: "source", sourceId: source.sourceId, relativePath: source.relativePath ?? source.name }
        : { kind: "mobile", sourceId: source.sourceId, fileName: source.name };
      // A mobile `File` is readable for this page session but is not a writable
      // handle. Keeping it out of `originRef` is what makes 保存 use download /
      // 另存 and keeps 自动保存 from ever pretending it can overwrite it.
      adoptOrigin(writableSource(workspaceOrigin));
      const replaced = useWorkspaceStore.getState().maps.find((entry) => entry.map.sceneKey === compiled.importedMap.sceneKey);
      openWorkspaceMap({
        map: compiled.importedMap,
        origin: workspaceOrigin,
        openedAt: Date.now(),
      });
      if (replaced?.origin.kind === "mobile" && replaced.origin.sourceId !== source.sourceId) {
        releaseMobileMapFile(replaced.origin.sourceId);
      }
      setDialogOpen(false);
      return true;
    } catch (caught) {
      if (abort.signal.aborted || isAbortError(caught)) return false;
      setError(messageFor(caught));
      setPhase("error");
      return false;
    } finally {
      if (importAbortRef.current === abort) importAbortRef.current = null;
    }
  }, [
    adoptOrigin, compileSource, confirmDiscardEdits, openWorkspaceMap, presentCompiled,
    replacementCurrent, replacementState, setError, setPhase, settleCancelledReplacement,
  ]);

  /** Import one or more mobile picker files without inventing directory access. */
  const importMobileFiles = useCallback(async (files: readonly File[]): Promise<void> => {
    if (files.length === 0) return;
    let sources: MapSource[];
    try {
      sources = registerMobileMapFiles(files);
    } catch (caught) {
      setError(messageFor(caught));
      return;
    }
    const completed = await importMobileMapSourcesSequentially(
      sources,
      (source) => importSource(source, "mobile"),
    );
    if (completed < sources.length) {
      // Anything not opened has no workspace entry capable of reaching it. Do
      // not retain large File blobs on a phone after a rejected or failed load.
      for (const source of sources.slice(completed)) releaseMobileMapFile(source.sourceId);
    }
  }, [importSource, setError]);

  /**
   * Open a map the tree has just written.
   *
   * A blank project has nothing in it to look at, so the only useful next step
   * is to start building: edit mode comes up with it, which is also what the
   * new-project dialog says it will do.
   */
  const openNewProject = useCallback(async (source: MapSource): Promise<void> => {
    if (await importSource(source)) setEditing(true);
  }, [importSource, setEditing]);

  /**
   * Show a workspace map.
   *
   * There is no server cache in the pure-frontend build, so a map is always
   * recompiled from its source file. A `source` origin re-resolves the file
   * through its persisted root handle; a `mobile` origin can be re-read only
   * while the selected File remains in this page session.
   */
  const activateWorkspaceMap = useCallback(async (
    entry: WorkspaceMapEntry,
    approvedReplacement?: SceneReplacementCheckpoint,
  ) => {
    if (useViewerStore.getState().currentMap?.sceneKey === entry.map.sceneKey) return;
    const replacement = approvedReplacement ?? captureSceneReplacement(replacementState());
    if (!replacement) return;
    if (!approvedReplacement && !await confirmDiscardEdits()) return;
    const canReplace = (): boolean => replacementCurrent(replacement);
    if (!canReplace()) return;
    const sourceId = readableSourceId(entry.origin);
    if (!sourceId) {
      markWorkspaceUnavailable(entry.map.sceneKey);
      setError("该地图来自旧版上传来源，已无法重新加载，请从地图目录重新导入。");
      setPhase("error");
      return;
    }
    loadAbortRef.current?.abort();
    importAbortRef.current?.abort();
    const abort = new AbortController();
    importAbortRef.current = abort;
    setError(null);
    setPhase("importing");
    try {
      const compiled = await compileSource(sourceId, entry.map.name, abort.signal);
      if (abort.signal.aborted) return;
      if (!canReplace()) {
        settleCancelledReplacement();
        return;
      }
      if (await presentCompiled(compiled, {
        sourceId: entry.origin.kind === "source" ? sourceId : null,
        canReplace,
      }) !== "loaded") return;
      adoptOrigin(writableSource(entry.origin));
      // An entry is keyed by the content hash of the file it was read from, so a
      // file that has changed since -- by the game, by another tool, or by a
      // generated preview this session has not written back yet -- compiles to a
      // key the entry does not carry. Replaced rather than added beside, or the
      // tab strip would grow a second entry for one file on every such open.
      if (compiled.importedMap.sceneKey !== entry.map.sceneKey) removeWorkspaceMap(entry.map.sceneKey);
      openWorkspaceMap({ map: compiled.importedMap, origin: entry.origin, openedAt: entry.openedAt });
    } catch (caught) {
      if (abort.signal.aborted || isAbortError(caught)) return;
      markWorkspaceUnavailable(entry.map.sceneKey);
      setError(messageFor(caught));
      setPhase("error");
    } finally {
      if (importAbortRef.current === abort) importAbortRef.current = null;
    }
  }, [
    adoptOrigin, compileSource, confirmDiscardEdits, markWorkspaceUnavailable, openWorkspaceMap,
    presentCompiled, removeWorkspaceMap, replacementCurrent, replacementState, setError, setPhase,
    settleCancelledReplacement,
  ]);

  /**
   * Pick the last session back up.
   *
   * The workspace list is persisted, so after a reload it says a map is open
   * while the viewport is empty -- which looks like the app has lost it. It has
   * not: an entry is re-read from its file on activation, and this does that
   * activation for the map that was on screen.
   *
   * The permission is the whole reason it is not simply unconditional.
   * `requestPermission` refuses to run without a user gesture, so a boot that
   * asked would be turned down by the browser rather than answered by anyone:
   * with the grant still standing the map comes straight back, and without it
   * the prompt in the viewport offers the click that can ask for it.
   */
  useEffect(() => {
    if (!booted || restoreTriedRef.current) return;
    restoreTriedRef.current = true;
    const { maps, lastActiveSceneKey } = useWorkspaceStore.getState();
    // Browser `File` objects selected through a mobile input are deliberately
    // not persisted. Their tab metadata may survive, but reload cannot recreate
    // the read grant, so say that immediately instead of offering a fake restore.
    for (const mobile of maps.filter((current) => current.origin.kind === "mobile")) {
      markWorkspaceUnavailable(mobile.map.sceneKey);
    }
    const entry = maps.find((current) => current.map.sceneKey === lastActiveSceneKey);
    if (!entry || entry.unavailable || entry.origin.kind !== "source") return;
    const sourceId = entry.origin.sourceId;
    void (async () => {
      if (await readAllowed(sourceId)) void activateWorkspaceMap(entry);
      else setRestorable(entry);
    })();
  }, [activateWorkspaceMap, booted, markWorkspaceUnavailable]);

  const clearScene = useCallback(() => {
    generationRef.current += 1;
    loadAbortRef.current?.abort();
    importAbortRef.current?.abort();
    // Closing a map is also leaving a view behind, and reopening it later is
    // the same request as switching back to it.
    rememberCameraView();
    controllerRef.current?.clear();
    sourceBytesRef.current = null;
    originRef.current = null;
    setAutoSaveNotice(null);
    setCanOverwrite(false);
    markGenerated(false);
    useEditorStore.getState().endSession();
    useClipboardStore.getState().endPaste();
    setCurrentMap(null);
    setSelectedActor(null);
    setNavmeshAvailable(false);
    setCurrentMapSettings(null);
    setLastActiveScene(null);
    setPhase("source-ready");
  }, [rememberCameraView, markGenerated, setCurrentMap, setLastActiveScene, setPhase, setSelectedActor]);

  const closeWorkspaceEntry = useCallback(async (entry: WorkspaceMapEntry): Promise<void> => {
    const wasActive = useViewerStore.getState().currentMap?.sceneKey === entry.map.sceneKey;
    const replacement = wasActive ? captureSceneReplacement(replacementState()) : null;
    if (wasActive && !replacement) return;
    if (wasActive && !await confirmDiscardEdits()) return;
    if (replacement && !replacementCurrent(replacement)) return;
    // Read after the question, not before it: the dialog is on screen for as
    // long as the user takes to answer, and a map can be opened or closed
    // behind it.
    const entries = useWorkspaceStore.getState().maps;
    const successorKey = wasActive ? nextActiveAfterClose(entries, entry.map.sceneKey) : null;
    if (!wasActive) {
      removeWorkspaceMap(entry.map.sceneKey);
      if (entry.origin.kind === "mobile") releaseMobileMapFile(entry.origin.sourceId);
      return;
    }
    if (!replacement) return;
    const successor = useWorkspaceStore.getState().maps.find((current) => current.map.sceneKey === successorKey);
    if (successor) {
      // Activate first: if the outgoing session changes while the successor is
      // loading, its tab must remain available with the scene we preserved.
      await activateWorkspaceMap(successor, replacement);
      if (useViewerStore.getState().currentMap?.sceneKey !== entry.map.sceneKey) {
        removeWorkspaceMap(entry.map.sceneKey);
        if (entry.origin.kind === "mobile") releaseMobileMapFile(entry.origin.sourceId);
      }
    } else {
      removeWorkspaceMap(entry.map.sceneKey);
      clearScene();
      if (entry.origin.kind === "mobile") releaseMobileMapFile(entry.origin.sourceId);
    }
  }, [
    activateWorkspaceMap, clearScene, confirmDiscardEdits, removeWorkspaceMap,
    replacementCurrent, replacementState,
  ]);

  const cancelActiveLoad = useCallback(() => {
    generationRef.current += 1;
    importAbortRef.current?.abort();
    loadAbortRef.current?.abort();
    setError(null);
    setPhase(useViewerStore.getState().currentMap ? "ready" : "source-ready");
  }, [setError, setPhase]);

  /**
   * Show a file that has just been written, and hand the session over to it.
   *
   * The shared tail of generator writes that intentionally replace the open
   * scene. Reading the bytes back is not belt and braces: an append changes the
   * record layout outside the live edit model, so the only honest baseline is
   * the file that now exists, and compiling it is also the strongest check the
   * bytes are readable. Ordinary edit saves stay on their cumulative plan and
   * publish a checkpoint without coming through here.
   *
   * `replaced` is the scene key of a workspace entry the write has invalidated:
   * the map that was overwritten, whose content hash has just moved. A write
   * that landed *beside* it passes null, because that entry still describes a
   * real file and keeps its tab.
   */
  const adoptWrittenFile = useCallback(async (
    origin: MapOrigin,
    bytes: Uint8Array,
    displayName: string,
    options: { keepCamera?: boolean; replaced?: string | null; canReplace?: () => boolean } = {},
  ): Promise<boolean> => {
    setPhase("importing");
    const compiled = await compileMapFile(bytes.slice().buffer, displayName);
    if (options.canReplace && !options.canReplace()) {
      settleCancelledReplacement();
      return false;
    }
    if (await presentCompiled(compiled, {
      keepCamera: options.keepCamera,
      sourceId: origin.sourceId,
      canReplace: options.canReplace,
    }) !== "loaded") return false;
    adoptOrigin(origin);
    if (options.replaced && options.replaced !== compiled.importedMap.sceneKey) removeWorkspaceMap(options.replaced);
    openWorkspaceMap({
      map: compiled.importedMap,
      origin: { kind: "source", sourceId: origin.sourceId, relativePath: origin.relativePath },
      openedAt: Date.now(),
    });
    return true;
  }, [adoptOrigin, openWorkspaceMap, presentCompiled, removeWorkspaceMap, setPhase, settleCancelledReplacement]);

  /**
   * The bytes an append is spliced into: the open map as it stands on screen.
   *
   * Pending edits are written into them first rather than dropped. Appending
   * starts a fresh edit session over the file it produces, so a placement made a
   * minute ago and not yet saved would otherwise be silently gone -- and "追加到
   * 当前地图" can only sensibly mean the map the user is looking at.
  */
  const appendBaseBytes = useCallback(async (source: Uint8Array): Promise<ArrayBuffer> => {
    const model = useEditorStore.getState().model;
    if (!model) return source.slice().buffer;
    // A checkpoint save marks the live content revision clean without swapping
    // this old source baseline. Its cumulative plan is still what turns that
    // baseline into the map on screen, so `dirty` cannot decide whether to apply it.
    const written = await editMapFile(
      source.slice().buffer,
      model.plan(useViewerStore.getState().itemCatalog?.itemParams),
    );
    return written.bytes.slice().buffer;
  }, []);

  /**
   * Run a generator: write a `.data` file, then put it somewhere.
   *
   * The bytes are written by the same protected worker that reads maps, and the
   * result is a normal map file from that point on -- "preview" just feeds it
   * back through the ordinary compile path.
   *
   * A new map is written with the panel's map settings; an append inherits
   * everything from the file it is spliced into, and -- unlike a new map -- has
   * a file of its own to go back to. That is what the three actions are:
   * `overwrite` writes it back over that file, exactly as 保存 does for an edit;
   * `save` puts it in a new file beside it and opens that instead; `preview`
   * writes nothing and leaves the choice for later, which is why the scene it
   * leaves behind keeps the map's identity and is marked unsaved rather than
   * being cast adrift with no file to be saved to.
   *
   * Shared by every generator, because none of this is about what was
   * generated: `batch` is one packed batch or several, which is how the model
   * tool mixes compact grid records with scaled ones in a single file.
   */
  const runGenerator = useCallback(async (
    submission: { batch: ActorBatch | ActorBatch[]; target: BuildTarget; action: GeneratorAction },
    close: () => void,
  ): Promise<void> => {
    const appending = submission.target === "append";
    const blankPreview = !appending && submission.action === "preview";
    // Capture the exact scene the confirmation is about. If anything changes
    // while the prompt is open or while this run waits for a writer, the result
    // must not silently broaden that earlier approval to include the new work.
    if (blankPreview) await waitForMapWrites();
    const approvedReplacement = blankPreview ? captureSceneReplacement(replacementState()) : null;
    if (blankPreview && !approvedReplacement) return;
    // Only a preview of a new map discards the outgoing content. An append
    // carries it into the generated file, but still needs the same checkpoint
    // so edits made while the worker runs cannot be replaced afterwards.
    if (blankPreview && !await confirmDiscardEdits()) return;

    // Autosave deliberately leaves the viewer in `ready`, so phase alone is
    // not a write lock. Wait for any older snapshot, then claim the same mutex
    // saves use before taking references that the generator will write/reload.
    while (saveInFlightRef.current) await saveSettledRef.current;
    saveInFlightRef.current = true;
    let settleWrite = (): void => undefined;
    const writeSettled = new Promise<void>((resolve) => { settleWrite = resolve; });
    saveSettledRef.current = writeSettled;
    try {
      const source = sourceBytesRef.current;
      const shown = useViewerStore.getState().currentMap;
      if (appending && (!source || !shown)) {
        setError("当前没有已打开的地图可供追加，请改为新建空白地图。");
        return;
      }
      const map = useMapSettingsStore.getState().settings;
      const nameProblem = mapNameError(map.mapName);
      // A new map is named from the panel; an append is named by the file it goes
      // into, which already exists and already has a name the game accepts.
      if (!appending && nameProblem) {
        setError(`${nameProblem}（右上角「地图设置」）。`);
        return;
      }
      const replacement = approvedReplacement ?? (appending ? captureSceneReplacement(replacementState()) : null);
      if ((blankPreview || appending) && !replacement) return;
      const canReplace = replacement
        ? (): boolean => replacementCurrent(replacement)
        : undefined;
      if (canReplace && !canReplace()) return;
      const origin = appending ? originRef.current : null;
      setError(null);
      setPhase("exporting-data");
      const written = await buildMapFile(
        submission.batch,
        appending
          // The worker transfers what it gets, so it receives a copy and the
          // open map stays exportable.
          ? {
            sourceBytes: await appendBaseBytes(source as Uint8Array),
            itemParams: useViewerStore.getState().itemCatalog?.itemParams,
          }
          : {
            blankOptions: {
              gameMode: map.gameMode,
              mapSize: map.mapSize,
              // The payload name is the constant the game itself writes; the
              // player-visible name rides on the file name below.
              mapName: PAYLOAD_MAP_NAME,
              skyLevelNameIndex: map.skyLevelNameIndex,
              groundNameIndex: map.groundNameIndex,
            },
            // A batch names only an ItemID per actor, so the floats a record
            // has to carry after its dye are looked up rather than carried.
            itemParams: useViewerStore.getState().itemCatalog?.itemParams,
          },
      );
      // Both targets are named the way the game names its own saves. An append
      // that goes back into its own file keeps that file's name instead: the
      // name is the file, so renaming it here would be a rename nobody asked
      // for, and 保存 does not rename either.
      const fileName = mapFileName(map, new Date());

      if (submission.action === "overwrite" && origin) {
        if (canReplace && !canReplace()) {
          settleCancelledReplacement();
          return;
        }
        await writeMapFile(origin.sourceId, written.bytes);
        if (canReplace && !canReplace()) {
          settleCancelledReplacement();
          return;
        }
        if (!await adoptWrittenFile(origin, written.bytes, exportStem((shown as ImportedMap).name), {
          keepCamera: true,
          replaced: (shown as ImportedMap).sceneKey,
          canReplace,
        })) return;
        setAutoSaveNotice({ text: `已写回 ${splitEntryId(origin.sourceId).relativePath}` });
        close();
        return;
      }

      if (submission.action === "save" && origin) {
        // Beside the map it was appended to, under the game's own copy rule, and
        // opened in its place: a copy the app cannot address is a copy the next
        // 保存 cannot write to, which is the whole complaint this path answers.
        const copyName = copyFileNameFor(shown as ImportedMap, effectiveSettingsRef.current);
        if (canReplace && !canReplace()) {
          settleCancelledReplacement();
          return;
        }
        const created = await createMapFile(parentDirectoryId(origin.sourceId), copyName, written.bytes);
        if (canReplace && !canReplace()) {
          settleCancelledReplacement();
          return;
        }
        if (!await adoptWrittenFile(
          { sourceId: created.sourceId, relativePath: created.relativePath ?? created.name },
          written.bytes,
          exportStem(created.name),
          { keepCamera: true, canReplace },
        )) return;
        setAutoSaveNotice({ text: `已另存为 ${created.name}` });
        setRootsRevision((revision) => revision + 1);
        close();
        return;
      }

      if (submission.action !== "preview") {
        // A new map, or an append onto a scene with no file of its own: there is
        // nowhere of ours to put it, so the picker decides. A cancelled picker
        // is a normal answer and leaves the dialog up.
        if (!await saveMapFile(written.bytes, fileName)) {
          setPhase(useViewerStore.getState().currentMap ? "ready" : "source-ready");
          return;
        }
        setPhase("export-ready");
        // Back to whichever idle state is true: a generator can run with no
        // scene open, and "ready" would claim one is.
        window.setTimeout(() => {
          if (useViewerStore.getState().phase !== "export-ready") return;
          setPhase(useViewerStore.getState().currentMap ? "ready" : "source-ready");
        }, 1200);
        close();
        return;
      }

      setPhase("importing");
      // Preview under the name the save would have used, so the viewer, the
      // settings panel and the file on disk all agree on what this map is
      // called -- except an append, which is still the map it was appended to.
      const compiled = await compileMapFile(
        written.bytes.slice().buffer,
        appending ? exportStem((shown as ImportedMap).name) : fileName.replace(/\.data$/i, ""),
      );
      if (canReplace && !canReplace()) {
        settleCancelledReplacement();
        return;
      }
      const previousKey = shown?.sceneKey ?? null;
      // An append is the same map with more in it, so the camera stays where it
      // was standing; a new map is a new place and gets framed.
      if (await presentCompiled(compiled, {
        keepCamera: appending,
        sourceId: origin?.sourceId,
        canReplace,
      }) !== "loaded") return;
      // The file behind an append is still the map's own, and keeping it is what
      // lets 保存, Ctrl+S and 自动保存 write this result back. A new map has no
      // file at all until the user saves one.
      adoptOrigin(origin);
      // Nothing has reached a file yet either way, and none of it is staged in
      // the edit model, so this is the only thing standing between the result
      // and the next click that replaces the scene.
      markGenerated(true);
      if (origin && previousKey) {
        // The entry now holds a key no file carries; it is put right by the save
        // that follows, and until then it is what keeps the map's own tab active.
        if (previousKey !== compiled.importedMap.sceneKey) removeWorkspaceMap(previousKey);
        openWorkspaceMap({
          map: compiled.importedMap,
          origin: { kind: "source", sourceId: origin.sourceId, relativePath: origin.relativePath },
          openedAt: Date.now(),
        });
      }
      close();
    } catch (caught) {
      if (isAbortError(caught)) {
        settleCancelledReplacement();
        return;
      }
      setError(messageFor(caught));
      setPhase("error");
    } finally {
      saveInFlightRef.current = false;
      if (saveSettledRef.current === writeSettled) saveSettledRef.current = null;
      settleWrite();
    }
  }, [
    adoptOrigin, adoptWrittenFile, appendBaseBytes, confirmDiscardEdits, markGenerated,
    openWorkspaceMap, presentCompiled, removeWorkspaceMap, replacementCurrent,
    replacementState, setError, setPhase, settleCancelledReplacement,
  ]);

  const runImageTool = useCallback(
    (submission: ImageToMapSubmission): Promise<void> => runGenerator(submission, () => setImageToolOpen(false)),
    [runGenerator],
  );

  const runModelTool = useCallback(
    (submission: ModelToMapSubmission): Promise<void> =>
      runGenerator({ ...submission, batch: submission.batches }, () => setModelToolOpen(false)),
    [runGenerator],
  );

  /**
   * Edit the map settings, and stage the change against the open map.
   *
   * With a map open, what a field change means is not "remember this" but "the
   * file should say this": the difference against the map's own header is
   * handed to the model whole, joins the same pending edit the blocks are in,
   * and is written by the same save. Nothing is written from the dialog itself.
   *
   * The name goes to the template either way, because that is the only thing it
   * can name -- see `effectiveMapSettings`. With nothing open, so does the rest.
   */
  const editMapSettings = useCallback((patch: Partial<MapSettings>) => {
    if (useEditorStore.getState().editJobActive) return;
    const original = currentMapSettings;
    if (!original) {
      patchMapSettings(patch);
      return;
    }
    if (patch.mapName !== undefined) patchMapSettings({ mapName: patch.mapName });
    const next = { ...effectiveMapSettings, ...patch };
    useEditorStore.getState().mutate((model) => model.setHeader(headerPatchFor(next, original)));
  }, [currentMapSettings, effectiveMapSettings, patchMapSettings]);

  /**
   * Put the settings back the way they were found.
   *
   * The open map's own header, which means dropping what is staged; or, with
   * nothing open, the defaults a fresh install starts from. One button for
   * both, because in both cases it is the same question -- what did this say
   * before I started? -- and in neither is it "apply", which is now what saving
   * the map is.
   */
  const resetMapSettings = useCallback(() => {
    if (useEditorStore.getState().editJobActive) return;
    if (currentMapSettings) {
      useEditorStore.getState().mutate((model) => model.setHeader({}));
      patchMapSettings({ mapName: currentMapSettings.mapName });
      return;
    }
    useMapSettingsStore.getState().reset();
  }, [currentMapSettings, patchMapSettings]);

  /* ------------------------------------------------------------------ *
   * Editing
   * ------------------------------------------------------------------ */

  /**
   * Push contiguous editor patches into the stable scene instance slots.
   *
   * Streamed jobs publish faster than React can commit. Subscribing to their
   * render token through a hook makes useSyncExternalStore repeatedly schedule
   * passive consistency updates. Keep that hot path imperative and coalesce it
   * to one overlay sync per animation frame instead.
   */
  useEffect(() => {
    let frame = 0;
    const sync = (): void => {
      frame = 0;
      const controller = controllerRef.current;
      if (!controller) return;
      const editor = useEditorStore.getState();
      controller.setEditJobActive(editor.editJobActive);
      const model = editor.model;
      if (!model) {
        controller.clearEditOverlay();
        controller.setEditSelection([]);
        controller.setEditLinks([]);
        return;
      }

      const delta = editor.takeRenderDelta();
      const incremental = controller.applyEditDelta(delta);
      if (!incremental) {
        const reset = controller.resetEditOverlay(
          model.editSessionId,
          model.revisions,
          model.overlayActors(),
          model.hiddenSourceIndices(),
        );
        if (!reset) return;
      }

      const selection = model.selection;
      const changedIds = new Set(delta?.actors.map((change) => change.id) ?? []);
      const selectionAffected = !incremental
        || delta?.selection !== null
        || selection.some((id) => changedIds.has(id));
      if (selectionAffected) {
        controller.setEditSelection(selection, selection.map((id) => {
          const actor = model.actor(id);
          const transform = actor ? model.persistentTransformOf(actor) : null;
          return transform?.mode === 3 ? swapScaleAxes(transform.scale) : null;
        }), selection.flatMap((id) => {
          const actor = model.actor(id);
          return actor ? [actorCell(model.persistentTransformOf(actor))] : [];
        }));
      }

      const links = model.links;
      const linksAffected = !incremental
        || delta?.links !== null
        || (changedIds.size > 0 && links.some((link) =>
          linkMembers(link).some((id) => changedIds.has(id))));
      if (linksAffected) controller.setEditLinks(links);
    };
    const schedule = (): void => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(sync);
    };
    const unsubscribe = useEditorStore.subscribe((state, previous) => {
      if (state.editJobActive !== previous.editJobActive) {
        controllerRef.current?.setEditJobActive(state.editJobActive);
      }
      if (editorRenderStateChanged(state, previous)) schedule();
    });
    schedule();
    return () => {
      unsubscribe();
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, [editModel]);

  useEffect(() => { controllerRef.current?.setEditing(editing, mapGrid); }, [editing, mapGrid]);
  // The panel describes one interaction mode and one map. Do not carry its old
  // coordinates or controls across either boundary.
  useEffect(() => { closeEditMenu(); }, [editing, currentMap?.sceneKey, closeEditMenu]);
  // G captures one model and one selection. A scene swap or leaving edit mode
  // invalidates that snapshot even if a record with the same numeric id exists.
  useEffect(() => {
    setSelectionParametersSession(null);
    setTowerModuleSettingsSession(null);
    setMapOptimizationKind(null);
  }, [editModel]);
  useEffect(() => {
    if (!editing) {
      setSelectionParametersSession(null);
      setTowerModuleSettingsSession(null);
    }
  }, [editing]);
  useEffect(() => {
    if (effectiveMapSettings.gameMode !== 21) setTowerModuleSettingsSession(null);
  }, [effectiveMapSettings.gameMode]);
  const buildXValue = clampBuildPlaneValue(buildX, mapGrid, 0);
  const buildZValue = clampBuildPlaneValue(buildHeight, mapGrid, 2);
  useEffect(() => {
    controllerRef.current?.setBuildPlanes(buildXValue, buildZValue);
  }, [buildXValue, buildZValue]);
  /**
   * Where the region box stands.
   *
   * This is the authoritative copy: the viewport draws it, and a handle drag
   * proposes a new one through `onEditCommit` rather than keeping its own. The
   * one exception is the drag itself, which the controller refuses to have
   * overwritten while a face is being held -- see `SceneController.setRegionBox`.
   */
  useEffect(() => {
    controllerRef.current?.setRegionBox(editing ? regionBox : null, regionFace);
  }, [editing, regionBox, regionFace]);
  // Pasting drops blocks whatever tool is armed, so it reads as adding while it
  // is up: green outline, ghost visible, and the cell against the hit face.
  useEffect(() => { controllerRef.current?.setHoverTone(pasting ? "add" : TOOL_TONES[editTool]); }, [editTool, pasting]);
  /**
   * What a held drag means.
   *
   * The renderer has no idea what a tool is, so the policy is worked out here
   * and pushed at it: a pending paste owns the click outright, while selection
   * picks or moves an already-selected group. Region selection is not another
   * mode here; holding the middle button temporarily owns that gesture in the
   * controller.
   */
  useEffect(() => {
    const mode: EditDragMode = pasting || pendingPair !== null || connecting !== null
      ? "single"
      : editTool === "select" || editTool === "transform" ? "select" : "stroke";
    controllerRef.current?.setDragMode(mode);
  }, [connecting, editTool, pasting, pendingPair]);

  /**
   * Where the transformer stands.
   *
   * At the selection's own centre, which is also what a turn and a scale work
   * about -- so the handles are on the thing they act on rather than off at an
   * origin nobody chose. Only while its tool is armed: three sets of handles
   * standing over every selection would be furniture in the way of the four
   * tools that do not use them.
   *
   * The centre comes out of the model in Unreal centimetres, because that is
   * what an actor's transform is stored in, and crosses into the scene's metres
   * here -- the renderer draws in metres and has no idea the file exists.
   */
  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    const active = editing && editTool === "transform" && !pasting;
    const pivot = active && editModel ? editModel.pivotLocationOf(editModel.selection) : null;
    controller.setTransformGizmo(
      pivot ? ueLocationToScene(pivot) : null,
      transformMode,
      selectedTransformCapabilities,
    );
  }, [
    editing, editTool, editModel, editRevision, pasting, transformMode,
    selectedTransformCapabilities,
  ]);

  useEffect(() => {
    const forced = {
      ...(selectedModes.has(1) ? { translate: 1, rotate: 90 } : {}),
    };
    controllerRef.current?.setTransformSnap(transformSnap, transformSnapping, forced);
  }, [transformSnap, transformSnapping, selectedModes]);

  /**
   * A transformer handle let go of.
   *
   * The controller reports in the scene's axes because that is what the pointer
   * produced; each of the three crosses into the file's own terms here. A move
   * is a basis change away from centimetres, a scale is the same two axes
   * traded that every other scale in the editor goes through, and a turn is
   * built back into a quaternion for `spin` to compose with what the actor
   * already carries.
   */
  const handleTransformCommit = useCallback((change: TransformChange) => {
    const editor = useEditorStore.getState();
    const model = editor.model;
    if (!model) return;
    const selection = model.selection;
    if (selection.length === 0) return;
    if (change.kind === "translate") {
      editor.mutate((current) => current.nudge(selection, sceneToUeLocation(change.delta)));
      return;
    }
    if (change.kind === "rotate") {
      editor.mutate((current) => current.spin(selection, quaternionFromAxisAngle(change.axis, change.angle)));
      return;
    }
    editor.mutate((current) => current.rescale(selection, swapScaleAxes(change.factor)));
  }, []);
  // Leaving edit mode drops the selection outline with it: a highlighted block
  // you can no longer act on is furniture.
  useEffect(() => {
    if (editing) return;
    useEditorStore.getState().mutate((model) => model.clearSelection());
    useClipboardStore.getState().endPaste();
  }, [editing]);

  /**
   * The preview of what the next click would write.
   *
   * Rebuilt from the same encoder the overlay uses, so a ghost is the real
   * item's real geometry -- a slope previews as a slope -- rather than a box
   * that turns out to be the wrong shape once placed. A pending paste previews
   * the same way, up to the point where rebuilding the batch per cell crossed
   * would cost more than the preview is worth.
   */
  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    if (!editing) {
      controller.setGhost(null);
      return;
    }
    if (pasteStamp) {
      const previewActors = placementGhostActorsOrNull(pasteStamp.actors);
      controller.setGhost(editHover && previewActors
        ? encodeOverlay(stampPlacements(pasteStamp, stampAnchor(pasteStamp, editHover.cell))
          .map((actor, index) => ({ ...actor, id: -1 - index })))
        : null);
      return;
    }
    if (editTool !== "place") {
      controller.setGhost(null);
      return;
    }
    const stroke = editDrag?.kind === "stroke" ? editDrag : null;
    const previewCenter = stroke?.cell ?? editHover?.cell ?? null;
    const previewAxis = stroke?.planeAxis ?? editHover?.planeAxis ?? null;
    const previewUpperBound = activeBrush ? brushFootprintCellUpperBound(activeBrush) : 0;
    const canExpandPreview = previewUpperBound <= MAX_DETAILED_BRUSH_PREVIEW_CELLS;
    const previewCells = canExpandPreview && previewCenter && previewAxis !== null && editModel && activeBrush
      ? placementBrushCellsForAnchors(
        [previewCenter],
        previewAxis,
        activeBrush,
        editModel.bounds,
        editFillMode === "shell" ? "shell" : "solid",
      )
      : [];
    const strokeTargetValid = stroke && previewCenter && editModel
      ? withinGrid(previewCenter, editModel.bounds)
      : null;
    const preview = editModel && canExpandPreview ? placementBrushPreviewActors({
        cells: previewCells,
        itemId: editItemId,
        rotationIndex: editRotation,
        color: editColor,
        pendingPair,
        pairConstrained: brushConstrained,
        policy: placeBrushPolicy,
        model: editModel,
        itemParams: itemCatalog?.itemParams,
        transformModeFor: (itemId) => itemCatalog?.byId.get(itemId)?.transformMode ?? 1,
      })
      : { actors: [], persistentCount: 0, targetValid: Boolean(previewCenter && editModel && withinGrid(previewCenter, editModel.bounds)) };
    const ghostActors = placementGhostActorsOrNull(preview.actors);
    // Broad brushes deliberately omit Actor ghosts. Their aggregate extent and
    // eventual commit still cover the requested footprint.
    controller.setGhost(
      ghostActors?.length ? encodeOverlay(ghostActors) : null,
      preview.persistentCount,
      stroke ? strokeTargetValid === true && preview.targetValid : null,
    );
  }, [editing, editTool, editHover, editDrag, editItemId, editColor, editRotation, editModel, editRevision, pasteStamp, pendingPair, itemCatalog, activeBrush, editFillMode, placeBrushPolicy, brushConstrained]);
  /**
   * Where a paste would land.
   *
   * The same outline a dragged region uses, which is safe because the two can
   * never be on screen together -- a pending paste takes the drag away from the
   * tools entirely. The cleanup is what puts it away again, whether the paste
   * was committed, cancelled or simply left behind by closing the map.
   */
  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller || !pasteStamp) return;
    controller.setRegionOutline(editing && editHover
      ? stampBox(pasteStamp, stampAnchor(pasteStamp, editHover.cell))
      : null);
    return () => controller.setRegionOutline(null);
  }, [editing, editHover, pasteStamp]);

  /** The exact footprint, including the missing corners of a circular brush. */
  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    const stroke = editDrag?.kind === "stroke" ? editDrag : null;
    if (!editing || pasteStamp || (!editHover && !stroke) || !editModel || !activeBrushTool || !activeBrush) {
      controller.setBrushOutline(null);
      return;
    }
    const center = stroke?.cell
      ?? (activeBrushTool === "place" ? editHover!.cell : editHover!.hitCell);
    const axis = stroke?.planeAxis ?? editHover!.planeAxis;
    // A point paint/erase hit acts on the whole Actor, whose bounds the scene
    // already knows. Larger footprints keep their cells beside those bounds.
    const exactActorOnly = !stroke
      && activeBrushTool !== "place"
      && activeBrush.shape === "point"
      && editHover?.id != null;
    const aggregatePreview = !exactActorOnly
      && brushFootprintCellUpperBound(activeBrush) > MAX_DETAILED_BRUSH_PREVIEW_CELLS;
    if (aggregatePreview) {
      const bounds = activeBrushTool === "place"
        ? placementBrushCellBounds(center, axis, activeBrush, editModel.bounds)
        : brushCellBounds(center, axis, activeBrush, editModel.bounds);
      const targetValid = stroke && activeBrushTool === "place" ? bounds !== null : null;
      if (activeBrush.shape === "circle") {
        controller.setRoundBrushOutline(center, axis, activeBrush.dimension, activeBrush.size, bounds, targetValid);
      } else {
        controller.setBrushBounds(bounds, targetValid);
      }
      return () => controller.setBrushOutline(null);
    }
    const outlineCells = exactActorOnly
      ? null
      : activeBrushTool === "place"
        ? placementBrushCellsForAnchors(
          [center],
          axis,
          activeBrush,
          editModel.bounds,
          editFillMode === "shell" ? "shell" : "solid",
        )
        : brushCellsForAnchors([center], axis, activeBrush, editModel.bounds);
    controller.setBrushOutline(
      outlineCells,
      stroke && activeBrushTool === "place" ? Boolean(outlineCells?.length) : null,
    );
    return () => controller.setBrushOutline(null);
  }, [editing, pasteStamp, editHover, editModel, editDrag, activeBrushTool, activeBrush, editFillMode]);

  const handleEditHover = useCallback((hit: EditHit | null) => {
    useEditorStore.getState().setHover(hit === null ? null : {
      cell: hit.cell,
      hitCell: hit.hitCell,
      id: hit.id,
      onSurface: hit.onSurface,
      planeAxis: hit.planeAxis,
    });
  }, []);

  /**
   * The drag in progress, for the readout -- and for the undo stack.
   *
   * A stroke reports itself the moment the button goes down so that everything
   * it goes on to do collapses into one undoable step: thirty blocks dragged
   * out in one sweep is one gesture, and taking it back should be one press.
   */
  const handleEditDrag = useCallback((drag: EditDrag | null) => {
    const editor = useEditorStore.getState();
    // A job may begin while the first point is waiting. Its controller-side
    // cancellation must still clear the mirrored store state.
    if (editor.editJobActive && drag !== null) return;
    if (drag?.kind === "region" && drag.awaitingSecondPoint) setEditMenu(null);
    if (drag?.kind === "stroke" && !strokeGroupRef.current) {
      strokeGroupRef.current = true;
      const label = editor.tool === "erase" ? "删除" : editor.tool === "paint" ? "涂装" : "放置";
      editor.model?.beginGroup(label);
    } else if (drag?.kind !== "stroke" && strokeGroupRef.current) {
      strokeGroupRef.current = false;
      editor.model?.endGroup();
      brushStrokeRef.current = null;
    }
    editor.setDrag(drag);
  }, []);

  /**
   * One click, interpreted by whichever tool is armed.
   *
   * Read from the store rather than closed over, because this is handed to the
   * renderer once and then called from its animation loop: a captured tool or
   * colour would be whatever was armed when the scene was built.
   */
  const handleEditPick = useCallback((hit: EditHit, modifiers: EditModifiers) => {
    const editor = useEditorStore.getState();
    if (editor.editJobActive) return;
    const model = editor.model;
    if (!model) return;
    const clipboard = useClipboardStore.getState();
    // A pending paste outranks the armed tool: the stamp is what is under the
    // cursor, and it stays armed afterwards so a shape can be stamped repeatedly.
    if (clipboard.pasting && clipboard.stamp) {
      const stamp = rotateStamp(clipboard.stamp, clipboard.rotation);
      const anchor = stampAnchor(stamp, hit.cell);
      const box = stampBox(stamp, anchor);
      // Refused rather than clipped, unlike a dragged region: half a pasted
      // group is not a smaller version of what was asked for.
      if (!withinGrid(box.min, model.bounds) || !withinGrid(box.max, model.bounds)) return;
      editor.mutate((current) => current.paste(stampPlacements(stamp, anchor), stamp.links));
      return;
    }
    const brushTool = editor.tool === "place" || editor.tool === "paint" || editor.tool === "erase"
      ? editor.tool
      : null;
    const catalog = useViewerStore.getState().itemCatalog;
    const constrained = brushTool === "place" && Boolean(catalog?.byId.get(editor.itemId)?.connectItemId);
    const brushSettings = brushTool
      ? constrained
        ? { ...defaultBrushSettings("place"), continuous: false }
        : brushSettingsForGrid(editor.brushes[brushTool], model.bounds)
      : null;
    let brushCells: Cell[] | null = null;
    if (brushTool && brushSettings) {
      const center = brushTool === "place" ? hit.cell : hit.hitCell;
      if (modifiers.repeat && !brushSettings.continuous) return;
      let stroke = brushStrokeRef.current;
      if (!modifiers.repeat || !stroke || stroke.tool !== brushTool || stroke.sampler.planeAxis !== hit.planeAxis) {
        stroke = {
          sampler: new BrushStrokeSampler(hit.planeAxis, brushSettings, model.bounds, brushTool),
          tool: brushTool,
          settings: { ...brushSettings },
          fillPattern: editor.fillMode === "shell" ? "shell" : "solid",
          appliedCells: new BrushCellTracker(),
        };
        brushStrokeRef.current = stroke;
      }
      const anchors = stroke.sampler.push(center);
      if (anchors.length === 0) return;
      brushCells = brushTool === "place"
        ? placementBrushCellsForAnchors(
          anchors,
          hit.planeAxis,
          stroke.settings,
          model.bounds,
          stroke.fillPattern,
        )
        : brushCellsForAnchors(anchors, hit.planeAxis, stroke.settings, model.bounds);
      brushCells = stroke.appliedCells.take(brushCells);
      // Paint and erase still honour an exact Actor hit when its rounded cell
      // lies beyond the grid. Placement has no legal target in that case.
      if (brushCells.length === 0 && brushTool === "place") return;
    }
    if (editor.tool === "place") {
      // The second click of a 功能套件: the first only aimed the main half, and
      // both go down together so the undo stack never sees a lone 传送门.
      const pending = editor.pendingPair;
      if (pending) {
        let placed = false;
        editor.mutate((current) => {
          placed = current.placePair({
            main: {
              cell: pending.cell,
              itemId: pending.itemId,
              rotationIndex: pending.rotationIndex,
              transformMode: catalog?.byId.get(pending.itemId)?.transformMode ?? 1,
              color: pending.color,
              params: catalog?.itemParams[pending.itemId],
            },
            partner: {
              cell: hit.cell,
              itemId: pending.partnerItemId,
              rotationIndex: editor.rotationIndex,
              transformMode: catalog?.byId.get(pending.partnerItemId)?.transformMode ?? 1,
              color: pending.color,
              params: catalog?.itemParams[pending.partnerItemId],
            },
          }, editor.placeBrushPolicy) !== null;
        });
        if (placed) editor.setPendingPair(null);
        return;
      }
      const item = catalog?.byId.get(editor.itemId);
      // An item the game will not dye still gets the three dye floats -- the
      // game stores white for those and reads them back regardless. Null here
      // means "not the user's colour", which the writer turns into that white.
      const color = item && !item.colorable ? null : ([...editor.color] as [number, number, number]);
      // A 传送门 or a 机关门套件 needs its partner aimed before either exists,
      // the way the game's own build flow asks for it.
      if (item?.connectItemId) {
        // Keep the first endpoint on the same occupancy contract as preview
        // and commit. Otherwise a kit can enter a state no second click can
        // complete: occupied in gaps mode, or already linked in replace mode.
        if (!placementPairCellAvailable(model, hit.cell, editor.placeBrushPolicy)) return;
        editor.setPendingPair({
          itemId: editor.itemId,
          partnerItemId: item.connectItemId,
          cell: [...hit.cell] as Cell,
          rotationIndex: editor.rotationIndex,
          color,
        });
        return;
      }
      editor.mutate((current) => current.placeBrush(brushCells ?? [hit.cell], {
        itemId: editor.itemId,
        rotationIndex: editor.rotationIndex,
        transformMode: item?.transformMode ?? 1,
        color,
        params: catalog?.itemParams[editor.itemId],
      }, editor.placeBrushPolicy));
      return;
    }
    if (hit.id === null && editor.tool !== "paint" && editor.tool !== "erase") {
      if (editor.tool === "select" && !modifiers.repeat && !modifiers.shift && !modifiers.ctrl) {
        editor.setRegionBox(null);
        editor.mutate((current) => current.clearSelection());
      }
      return;
    }
    const id = hit.id;
    if (editor.tool === "connect") {
      if (id === null) return;
      const catalog = useViewerStore.getState().itemCatalog;
      const actor = model.actor(id);
      if (!actor) return;
      const session = editor.connecting;
      // No main yet: this click chooses one, and only an item whose Blueprint
      // declares a `ChildItemID` can be one.
      if (!session) {
        const childItemId = catalog?.byId.get(actor.itemId)?.childItemId ?? 0;
        if (!childItemId) {
          setError(`${catalog?.byId.get(actor.itemId)?.name || `物品 ${actor.itemId}`} 不能作为连接的主件。先点击计分板、小兵出生点、检查点这类主件。`);
          return;
        }
        const existing = model.linkFor(id);
        editor.setConnecting({
          main: id,
          childItemId,
          children: existing?.kind === "group" && existing.main === id ? [...existing.children] : [],
        });
        editor.mutate((current) => current.select([id]));
        return;
      }
      // Clicking the main again ends the session, which is how a group of the
      // size you wanted is finished without reaching for a second control.
      if (id === session.main) {
        editor.setConnecting(null);
        return;
      }
      if (actor.itemId !== session.childItemId) {
        setError(`只能连接 ${catalog?.byId.get(session.childItemId)?.name || `物品 ${session.childItemId}`}。`);
        return;
      }
      // Removing a path node also disconnects everything after it. Keeping the
      // later ids here would bridge the two sides of the gap on the next render.
      const existingIndex = session.children.indexOf(id);
      const children = existingIndex >= 0
        ? session.children.slice(0, existingIndex)
        : [...session.children, id];
      editor.setConnecting({ ...session, children });
      editor.mutate((current) => current.connect(session.main, children));
      return;
    }
    if (editor.tool === "erase") {
      const exactOnly = brushSettings?.shape === "point" && id !== null && !modifiers.repeat;
      const ids = model.idsInCells(brushCells ?? [hit.hitCell], modifiers.repeat ? null : id, exactOnly);
      if (ids.length) editor.mutate((current) => current.erase(ids));
      return;
    }
    if (editor.tool === "paint") {
      // Ctrl is the eyedropper while the paint tool is armed; without it
      // matching an existing block's dye means reading it off the inspector.
      if (modifiers.ctrl) {
        const picked = id === null ? null : model.actor(id)?.color;
        if (picked) editor.setColor([...picked]);
        return;
      }
      const exactOnly = brushSettings?.shape === "point" && id !== null && !modifiers.repeat;
      const ids = model.idsInCells(brushCells ?? [hit.hitCell], modifiers.repeat ? null : id, exactOnly);
      if (ids.length) editor.mutate((current) => current.paint(ids, [...editor.color]));
      return;
    }
    if (id === null) return;
    if (modifiers.repeat) return;
    editor.mutate((current) => current.select([id], modifiers.ctrl ? "toggle" : modifiers.shift ? "add" : "replace"));
  }, []);

  /**
   * A drag that finished: a move applied whole, or a region box stood up.
   *
   * A move is the whole operation and lands here. A box is not an operation at
   * all any more -- it is a thing put on screen, to be adjusted by its handles
   * and then pointed at a verb. That separation is the point of the redesign:
   * three axes cannot be got right in one press, so getting one of them wrong
   * should cost a second drag rather than an undo.
   */
  const handleEditCommit = useCallback((drag: EditCommit, modifiers: EditModifiers) => {
    void modifiers;
    const editor = useEditorStore.getState();
    const model = editor.model;
    if (!model) return;
    if (drag.kind === "move") {
      editor.mutate((current) => current.move(current.selection, [...drag.delta] as Cell));
      return;
    }
    // A box freshly dragged out and a face freshly pushed leave the same thing:
    // where the region box now is, and which of its faces is armed.
    // Clipped rather than refused, as a dragged floor always was: running off
    // the edge of the map means "as much of it as fits".
    const region = committedRegion(drag);
    if (!region) return;
    editor.setRegionBox(clipBox(region.box, model.bounds), region.face);
  }, []);

  /**
   * Point a verb at the region box.
   *
   * The four verbs are the four tools, but they are taken as an argument rather
   * than read off whatever is armed, because the panel offers all four at once:
   * having drawn a box, "fill it" and "select what is in it" are equally likely
   * next thoughts, and making one of them cost a trip to the tool row would be
   * a strange thing to charge for. The box survives, so the same volume can be
   * filled, then painted, then copied.
   */
  const applyRegion = useCallback((action: RegionAction, modifiers?: { ctrl?: boolean; shift?: boolean }) => {
    const editor = useEditorStore.getState();
    if (editor.drag) return;
    if (saveInFlightRef.current) return;
    const model = editor.model;
    const region = editor.regionBox;
    if (!model || !region) return;

    let request: RegionActionRequest;
    if (action === "erase") {
      request = { action };
    } else if (action === "paint") {
      request = {
        action,
        color: [...editor.color],
      };
    } else if (action === "select") {
      const mode = modifiers?.ctrl ? "toggle" : modifiers?.shift ? "add" : "replace";
      request = { action, mode };
    } else {
      const catalog = useViewerStore.getState().itemCatalog;
      const item = catalog?.byId.get(editor.itemId);
      const color = item && !item.colorable ? null : ([...editor.color] as [number, number, number]);
      request = {
        action,
        placement: {
          itemId: editor.itemId,
          rotationIndex: editor.rotationIndex,
          transformMode: item?.transformMode ?? 1,
          color,
          params: catalog?.itemParams[editor.itemId],
        },
        mode: editor.fillMode,
      };
    }

    const previousSettled = regionJobSettledRef.current;
    let abort = regionJobAbortRef.current;
    if (!previousSettled) {
      if (!editor.beginEditJob(model)) return;
      abort = new AbortController();
      regionJobAbortRef.current = abort;
    }
    if (!abort || abort.signal.aborted) return;

    const execute = async (): Promise<void> => {
      if (abort.signal.aborted || useEditorStore.getState().model !== model) return;
      try {
        const result = await runRegionActionJob(model, region, request, {
          signal: abort.signal,
          publish: () => {
            const current = useEditorStore.getState();
            if (abort.signal.aborted || current.model !== model) return;
            current.publishEditJob(model);
          },
        });
        if (result?.status === "failed"
          && !abort.signal.aborted
          && useEditorStore.getState().model === model) {
          setError(messageFor(result.error));
        }
      } catch (caught) {
        if (abort.signal.aborted
          || isAbortError(caught)
          || useEditorStore.getState().model !== model) return;
        setError(messageFor(caught));
      }
    };

    // Region commands run in click order. Cancelling a streamed command commits
    // completed chunks, so replacing it with another verb could otherwise leave
    // half of the first command underneath the second one.
    const settled = previousSettled
      ? previousSettled.then(execute, execute)
      : execute();
    regionJobSettledRef.current = settled;
    const clearIfCurrent = (): void => {
      if (regionJobSettledRef.current !== settled) return;
      regionJobSettledRef.current = null;
      if (regionJobAbortRef.current === abort) regionJobAbortRef.current = null;
      useEditorStore.getState().endEditJob(model);
    };
    void settled.then(clearIfCurrent, clearIfCurrent);
  }, [setError]);

  /** Push the armed face of the box out or in by one layer. */
  const stepRegionFace = useCallback((delta: number) => {
    const editor = useEditorStore.getState();
    const model = editor.model;
    if (!model || !editor.regionBox || !editor.regionFace) return;
    // Outwards for a step forwards, whichever end of the axis is armed, so that
    // Page Up always means a bigger box.
    const outward = delta * (editor.regionFace.side === 1 ? 1 : -1);
    const next = resizeFace(editor.regionBox, editor.regionFace, outward, model.bounds);
    editor.setRegionBox(next.box, next.face);
  }, []);

  /**
   * Put some blocks on the clipboard, along with the map they came from.
   *
   * A stamp holds no record indices and no map (see `editor/stamp.ts`), which
   * is what lets it be pasted into a different one -- and why the clipboard
   * store outlives the model rather than being part of it.
   */
  const copyIds = useCallback((ids: readonly number[]): boolean => {
    const editor = useEditorStore.getState();
    if (editor.drag || editor.editJobActive) return false;
    const model = editor.model;
    if (!model) return false;
    // A connect partner comes along whether it was selected or not: 传送门's
    // exit has no entry in the build menu, so pasting the entrance alone would
    // create a portal nothing can come out of.
    const whole = [...ids, ...model.pairPartners(ids)];
    const actors = whole
      .map((id) => model.actor(id))
      .filter((actor): actor is EditorActor => actor !== null)
      .map((actor) => ({ ...actor, transform: model.persistentTransformOf(actor) }));
    const stamp = stampFrom(actors, model.links, useViewerStore.getState().currentMap?.name ?? "", Date.now());
    if (!stamp) return false;
    useClipboardStore.getState().copy(stamp);
    return true;
  }, []);

  const copySelection = useCallback((): boolean => {
    const model = useEditorStore.getState().model;
    return model ? copyIds(model.selection) : false;
  }, [copyIds]);

  /** Copy what stands inside the region box, without selecting it first. */
  const copyRegion = useCallback((): boolean => {
    const editor = useEditorStore.getState();
    const model = editor.model;
    if (!model || !editor.regionBox) return false;
    const box = clipBox(editor.regionBox, model.bounds);
    return box ? copyIds(model.idsInRegion(box)) : false;
  }, [copyIds]);

  const cutSelection = useCallback(() => {
    if (!copySelection()) return;
    useEditorStore.getState().mutate((model) => model.erase(model.selection));
  }, [copySelection]);

  const runEdit = useCallback((run: (model: EditorModel) => unknown) => {
    const editor = useEditorStore.getState();
    if (!editor.drag && !editor.editJobActive) editor.mutate(run);
  }, []);

  const openSelectionParameters = useCallback((): boolean => {
    const editor = useEditorStore.getState();
    const catalog = useViewerStore.getState().itemCatalog;
    const model = editor.model;
    if (!editor.enabled || !model || !catalog || editor.drag || editor.editJobActive) return false;
    const actors = model.selection
      .map((id) => model.actor(id))
      .filter((actor): actor is EditorActor => actor !== null);
    if (actors.length === 0) return false;
    const itemId = actors[0].itemId;
    if (!actors.every((actor) => actor.itemId === itemId)) return false;
    const item = catalog.byId.get(itemId);
    if (!item || item.customProperty.length === 0) return false;
    const draft = item.customProperty.map((attributeId, index) => (
      actors[0].params[index] ?? item.customDefaults[index]
        ?? catalog.attributeById.get(attributeId)?.default ?? 0
    ));
    setSelectionParametersSession({
      model,
      item: {
        id: item.id,
        name: item.name,
        customProperty: [...item.customProperty],
        customDefaults: [...item.customDefaults],
      },
      actors: [...actors],
      draft,
      gameMode: effectiveSettingsRef.current.gameMode,
    });
    setEditMenu(null);
    return true;
  }, []);

  const openTowerModuleSettings = useCallback((): boolean => {
    const editor = useEditorStore.getState();
    const model = editor.model;
    if (!editor.enabled || !model || editor.drag || editor.editJobActive) return false;
    if (effectiveSettingsRef.current.gameMode !== 21) return false;
    let initial: MosaSettings | null = null;
    try {
      const params = model.mosaSettingsParams();
      if (params !== null) {
        initial = decodeMosaSettings(params);
      }
    } catch (cause) {
      setError(`模块设置读取失败：${messageFor(cause)}`);
      return false;
    }
    setTowerModuleSettingsSession({ model, initial });
    setEditMenu(null);
    return true;
  }, [setError]);

  /** Undo and redo wait for a held brush to finish its single transaction. */
  const runHistory = useCallback((direction: "undo" | "redo") => {
    const editor = useEditorStore.getState();
    if (!historyAvailable(editor.drag)) return;
    editor.mutate((model) => model[direction]());
  }, []);

  /** A timeline jump is history traversal, but never closes a live stroke/job. */
  const jumpHistory = useCallback((cursor: number) => {
    const editor = useEditorStore.getState();
    if (!historyJumpAvailable(editor.drag, editor.editJobActive)) return;
    editor.mutate((model) => model.jumpHistory(cursor));
  }, []);

  /**
   * Write the current edit snapshot.
   *
   * Both a manual overwrite and autosave are write-only checkpoints: they keep
   * the live model, selection and undo stack, and record only which content
   * revision successfully reached disk. Later saves still apply the cumulative
   * plan to the original source, so the model's source record indices remain
   * valid. A foreground save differs only in the progress and error UI it owns.
   */
  const saveEdits = useCallback(async (
    mode: "overwrite" | "copy",
    options: {
      background?: boolean;
      expectedModel?: EditorModel;
      onRepaired?: (count: number) => void;
    } = {},
  ): Promise<boolean> => {
    if (saveInFlightRef.current) return false;
    const editor = useEditorStore.getState();
    if (editor.drag || editor.editJobActive) return false;
    const model = editor.model;
    const source = sourceBytesRef.current;
    const map = useViewerStore.getState().currentMap;
    if (!model || !source || !map) return false;
    if (options.expectedModel && options.expectedModel !== model) return false;
    const origin = originRef.current;
    if (mode === "overwrite" && !origin) return false;
    const generated = generatedUnsavedRef.current;
    const generatedRevision = generatedUnsavedRevisionRef.current;
    // A checkpoint already known to be on disk needs neither a whole-file copy
    // nor a worker round trip. Copies still export clean maps by definition.
    if (mode === "overwrite" && !model.dirty && !generated) return true;
    const contentRevision = model.contentRevision;
    const plan = model.plan(useViewerStore.getState().itemCatalog?.itemParams);
    const background = options.background === true;
    const sessionCurrent = (): boolean => useEditorStore.getState().model === model
      && sourceBytesRef.current === source
      && originRef.current?.sourceId === origin?.sourceId
      && useViewerStore.getState().currentMap?.sceneKey === map.sceneKey;
    saveInFlightRef.current = true;
    let settleSave = (): void => undefined;
    const settled = new Promise<void>((resolve) => { settleSave = resolve; });
    saveSettledRef.current = settled;
    if (!background) {
      setSaving(true);
      setError(null);
      setPhase("exporting-data");
    }
    try {
      const written = await editMapFile(
        await copyMapSnapshot(source),
        plan,
      );
      if (mode === "overwrite") {
        // Encoding runs off-thread and can finish after the session changes. A
        // stale snapshot must never reach the file, regardless of who started it.
        if (!sessionCurrent()) return false;
        await writeMapFile((origin as MapOrigin).sourceId, written.bytes);
      } else if (!await saveMapFile(written.bytes, copyFileNameFor(map, effectiveSettingsRef.current))) {
        if (!background) setPhase("ready");
        return false;
      }
      if (mode !== "overwrite") {
        // A directory-backed map stays dirty after exporting a copy: 保存 still
        // means its mounted original. A picker-only/mobile map has no original
        // we could write, so a successful download *is* its checkpoint. Keep
        // origin null (future saves still download), while remembering exactly
        // the revision that reached the copy so edits made during export remain.
        if (!origin && sessionCurrent()) {
          useEditorStore.getState().markSaved(model, contentRevision);
          if (generated && generatedUnsavedRevisionRef.current === generatedRevision) markGenerated(false);
        }
        if (written.repairedCount) {
          setAutoSaveNotice({ text: `已修复 ${written.repairedCount} 个游戏无法加载的方块记录` });
        }
        setPhase("export-ready");
        window.setTimeout(() => { if (useViewerStore.getState().phase === "export-ready") setPhase("ready"); }, 1200);
        return true;
      }
      const editor = useEditorStore.getState();
      if (!sessionCurrent() || !editor.markSaved(model, contentRevision)) return false;
      // Do not clear a generated result that appeared while this snapshot was
      // being encoded; only the generated state captured above reached disk.
      if (generated && generatedUnsavedRevisionRef.current === generatedRevision) markGenerated(false);
      if (written.repairedCount) {
        if (background) options.onRepaired?.(written.repairedCount);
        else setAutoSaveNotice({ text: `已修复 ${written.repairedCount} 个游戏无法加载的方块记录` });
      }
      if (!background) setPhase("ready");
      return true;
    } catch (caught) {
      if (!sessionCurrent()) return false;
      if (isAbortError(caught)) {
        if (!background) setPhase("ready");
        return false;
      }
      if (!background) {
        setError(messageFor(caught));
        setPhase("error");
      } else if (useViewerStore.getState().error === null) {
        // Do not erase or replace an unrelated error just because a background
        // checkpoint failed. The usable scene remains in the ready phase.
        setError(`自动保存失败：${messageFor(caught)}`);
      }
      return false;
    } finally {
      saveInFlightRef.current = false;
      if (saveSettledRef.current === settled) saveSettledRef.current = null;
      settleSave();
      if (!background) setSaving(false);
    }
  }, [markGenerated, setError, setPhase]);

  /** The latest `saveEdits`, so the autosave clock is never rebuilt under itself. */
  const saveEditsRef = useRef(saveEdits);
  useEffect(() => { saveEditsRef.current = saveEdits; }, [saveEdits]);
  /** Sources whose missing write permission has already been reported. */
  const autoSaveBlockedRef = useRef<Set<string>>(new Set());

  // The autosave notice fades on its own; a save still running keeps its line up
  // until the save that follows replaces it.
  useEffect(() => {
    if (!autoSaveNotice || autoSaveNotice.pending) return;
    const timer = window.setTimeout(() => {
      setAutoSaveNotice((current) => current === autoSaveNotice ? null : current);
    }, 2600);
    return () => window.clearTimeout(timer);
  }, [autoSaveNotice]);

  /**
   * 自动保存: write the open map back to its own file on the period set.
   *
   * A clock rather than a debounce on the model: a save here rewrites the whole
   * file in the worker, so it belongs on a period the builder chose and not on
   * the tail of their last click.
   *
   * Each guard is a case where saving would be wrong rather than merely
   * unnecessary -- nothing changed, no file of its own to write to, or another
   * read or write already in flight. The permission check is the one that has to
   * happen here rather than in `writeMapFile`: granting it needs a click, so a
   * timer that asked would be turned down by the browser rather than answered by
   * anyone. It says so once and leaves the first save of a session to the user.
   *
   * It is a write-only checkpoint: the scene, live gesture, selection and undo
   * stack remain in place; only the corner notice changes.
   */
  useEffect(() => {
    if (!settings.autoSave) return;
    const timer = window.setInterval(() => {
      const origin = originRef.current;
      const model = useEditorStore.getState().model;
      const map = useViewerStore.getState().currentMap;
      const source = sourceBytesRef.current;
      if (saveInFlightRef.current || !origin || !model || !map || !source) return;
      if (useEditorStore.getState().editJobActive) return;
      if (useViewerStore.getState().phase !== "ready") return;
      // A save is deliberately allowed while normal editing continues, but it
      // should not start in the middle of a pointer gesture.
      if (useEditorStore.getState().drag) return;
      // A generated preview is unsaved without being staged in the model, and
      // it is the change most worth writing back on its own: nothing else in
      // the session remembers it.
      if (!model.dirty && !generatedUnsavedRef.current) return;
      void (async () => {
        const allowed = await writeAllowed(origin.sourceId);
        // The permission query yields to the browser. A result for the map that
        // used to be open must not start or report a save against the new one.
        if (originRef.current?.sourceId !== origin.sourceId
          || useEditorStore.getState().model !== model
          || useViewerStore.getState().currentMap?.sceneKey !== map.sceneKey
          || sourceBytesRef.current !== source) return;
        if (saveInFlightRef.current || useViewerStore.getState().phase !== "ready") return;
        if (!allowed) {
          if (autoSaveBlockedRef.current.has(origin.sourceId)) return;
          // Leave an existing, unrelated error alone and try this notice again
          // on a later tick after that error has been dealt with.
          if (useViewerStore.getState().error !== null) return;
          autoSaveBlockedRef.current.add(origin.sourceId);
          setError("自动保存需要该地图目录的写入授权：使用顶部的保存按钮手动保存一次即可授予，之后自动保存会照常进行。");
          return;
        }
        autoSaveBlockedRef.current.delete(origin.sourceId);
        // Re-checked after the round trip the permission query costs: a click can
        // have started its own save, or undone the last edit, inside it.
        if (saveInFlightRef.current || useViewerStore.getState().phase !== "ready") return;
        if (useEditorStore.getState().model !== model || useEditorStore.getState().drag) return;
        if (!model.dirty && !generatedUnsavedRef.current) return;
        const pendingNotice: ToastNotice = { text: "正在自动保存…", pending: true };
        setAutoSaveNotice(pendingNotice);
        let repairedCount = 0;
        const saved = await saveEditsRef.current("overwrite", {
          background: true,
          expectedModel: model,
          onRepaired: (count) => { repairedCount = count; },
        });
        const sameSession = originRef.current?.sourceId === origin.sourceId
          && useEditorStore.getState().model === model
          && useViewerStore.getState().currentMap?.sceneKey === map.sceneKey
          && sourceBytesRef.current === source;
        // Only the save that published this pending notice may replace it. A
        // repair, a newer command, or a new session owns whatever it put there.
        setAutoSaveNotice((current) => current === pendingNotice
          ? !saved || !sameSession
            ? null
            : repairedCount
              ? { text: `已修复 ${repairedCount} 个游戏无法加载的方块记录` }
              : { text: `已自动保存 ${clockLabel(new Date())}` }
          : current);
      })();
    }, settings.autoSaveMinutes * 60_000);
    return () => window.clearInterval(timer);
  }, [settings.autoSave, settings.autoSaveMinutes, setError]);

  /**
   * The editor's keyboard.
   *
   * On `window` and gated on edit mode, beside the camera's own listener rather
   * than inside it: these are commands against the model, and the camera has no
   * business knowing about a model. Transform mode uses Q/E/R, outside the
   * camera's WASD + Space/LAlt movement set, so one press has one owner.
   */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (viewportKeyboardBlocked(event.target)) return;
      const editor = useEditorStore.getState();
      const bindings = useShortcutStore.getState().bindings;
      const matches = (command: ShortcutCommandId): boolean => shortcutMatches(event, command, bindings);
      // The controller is authoritative from pointer-down. Store mirroring is
      // intentionally frame-sized for some previews, so it cannot by itself
      // guard the first key pressed while a face, move or transform is held.
      const dragActive = editor.drag !== null || controllerRef.current?.hasActiveEditGesture() === true;
      const pointRegionPending = editor.drag?.kind === "region" && editor.drag.awaitingSecondPoint;
      // Every held gesture has an uncommitted final state. Do not let a
      // keyboard command swap the tool, clear its original region or start a
      // region job underneath it; pointer release still owns the commit. The
      // two-click region is the one exception: Esc explicitly cancels it.
      if (pointRegionPending && matches("editor-cancel")) {
        event.preventDefault();
        controllerRef.current?.cancelPointRegion();
        return;
      }
      if (EDIT_GESTURE_BLOCKED_COMMANDS.some((command) => (
        matches(command)
        && (dragActive || editor.editJobActive && command !== "region-apply")
      ))) {
        event.preventDefault();
        return;
      }
      if (matches("edit-mode")) {
        event.preventDefault();
        if (useViewerStore.getState().currentMap) editor.setEnabled(!editor.enabled);
        return;
      }
      if (!editor.enabled || !editor.model) return;
      if (pointRegionPending) {
        // Camera and global help bindings still reach their own listeners; no
        // model command may act on the preserved old selection or region box.
        return;
      }
      if (matches("tower-module-settings")) {
        event.preventDefault();
        if (!event.repeat) openTowerModuleSettings();
        return;
      }
      if (matches("selection-parameters")) {
        event.preventDefault();
        if (!event.repeat) openSelectionParameters();
        return;
      }
      const selection = editor.model.selection;
      const clipboard = useClipboardStore.getState();
      if (matches("editor-redo")) {
        event.preventDefault();
        if (historyAvailable(editor.drag)) editor.mutate((model) => model.redo());
        return;
      }
      if (matches("editor-undo")) {
        event.preventDefault();
        if (historyAvailable(editor.drag)) editor.mutate((model) => model.undo());
        return;
      }
      if (matches("editor-copy") && selection.length) {
        event.preventDefault();
        copySelection();
        return;
      }
      if (matches("editor-copy") && editor.regionBox) {
        event.preventDefault();
        copyRegion();
        return;
      }
      if (matches("editor-cut") && selection.length) {
        event.preventDefault();
        cutSelection();
        return;
      }
      if (matches("editor-paste")) {
        event.preventDefault();
        clipboard.beginPaste();
        return;
      }
      if (matches("editor-duplicate") && selection.length) {
        event.preventDefault();
        editor.mutate((model) => model.duplicate(selection, [0, 0, 1]));
        return;
      }
      if (matches("editor-save")) {
        event.preventDefault();
        void saveEdits(originRef.current ? "overwrite" : "copy");
        return;
      }
      const tool = EDIT_TOOL_COMMANDS.find(([command]) => matches(command))?.[1];
      if (tool) {
        event.preventDefault();
        editor.setTool(tool);
        return;
      }
      // The transformer's own three, and only while it is armed. R already
      // means "turn this a quarter" for every other tool, and taking that away
      // from four tools to give one of them a mode switch would be a bad trade;
      // scoping the chord to the mode that needs it costs nobody anything.
      if (editor.tool === "transform") {
        const unshifted = event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey
          ? {
            code: event.code,
            key: event.key,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
          }
          : null;
        const mode = TRANSFORM_MODE_COMMANDS.find(([command]) => (
          matches(command) || (unshifted && shortcutMatches(unshifted, command, bindings))
        ))?.[1];
        if (mode) {
          event.preventDefault();
          editor.setTransformMode(mode);
          return;
        }
      }
      const rotateDirection = matches("editor-rotate-counterclockwise") ? -1
        : matches("editor-rotate-clockwise") ? 1 : 0;
      if (rotateDirection !== 0) {
        event.preventDefault();
        // Turning the thing that is about to land, whichever that is: the
        // pending stamp, the selection, or the block on the cursor.
        if (clipboard.pasting) clipboard.rotatePaste(rotateDirection);
        else if (selection.length) editor.mutate((model) => model.rotate(selection, rotateDirection));
        else editor.rotatePlacement(rotateDirection);
        return;
      }
      if (matches("editor-delete")) {
        if (!selection.length) return;
        event.preventDefault();
        editor.mutate((model) => model.erase(selection));
        return;
      }
      // A box does nothing to the map until it is pointed at a verb, and this
      // is the verb: whichever tool is armed, applied to the whole box at once.
      if (matches("region-apply")) {
        if (!editor.regionBox) return;
        event.preventDefault();
        const bindingModifiers = bindings["region-apply"].find((binding) => binding.code === event.code);
        applyRegion(REGION_ACTION_OF_TOOL[editor.tool], {
          ctrl: (event.ctrlKey || event.metaKey) && bindingModifiers?.primary !== true,
          shift: event.shiftKey && bindingModifiers?.shift !== true,
        });
        return;
      }
      // Innermost first: the stamp on the cursor, then the half-aimed kit or
      // half-built group, then the box standing in the map, then the selection.
      // Each is one press further from being gone.
      if (matches("editor-cancel")) {
        if (clipboard.pasting) clipboard.endPaste();
        else if (editor.pendingPair) editor.setPendingPair(null);
        else if (editor.connecting) editor.setConnecting(null);
        else if (editor.drag?.kind === "region" && editor.drag.awaitingSecondPoint) {
          controllerRef.current?.cancelPointRegion();
        }
        else if (editor.regionBox) editor.setRegionBox(null);
        else editor.mutate((model) => model.clearSelection());
        return;
      }
      // Page Up and Page Down belong to a drag while one is in progress: the
      // viewport is using them to lift its far corner off the ground, which is
      // the only way to reach a cell nothing has been built at yet. With no
      // drag but a box standing, they push its armed face -- the box is the
      // thing being shaped, and the selection can still be nudged with arrows.
      const verticalStep = matches("editor-move-up") ? 1 : matches("editor-move-down") ? -1 : 0;
      if (!editor.drag && editor.regionBox && verticalStep !== 0) {
        event.preventDefault();
        stepRegionFace(verticalStep);
        return;
      }
      const delta = dragActive ? null : controllerRef.current?.editorMoveDelta(matches);
      if (delta && selection.length) {
        event.preventDefault();
        const step = editor.tool === "transform" ? editor.transformMoveStep : 1;
        const compactSelection = editor.tool === "transform" && selection.some((id) => {
          const actor = editor.model?.actor(id);
          return actor !== null && actor !== undefined && editor.model?.transformModeOf(actor) === 1;
        });
        editor.mutate((model) => model.move(selection, scaledMoveDelta(delta, step, compactSelection)));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    applyRegion, copyRegion, copySelection, cutSelection, openSelectionParameters,
    openTowerModuleSettings, saveEdits, stepRegionFace,
  ]);

  const openEditMenu = useCallback((point: { x: number; y: number }) => {
    // The editor's existing right-click tools remain reachable without a
    // selection. In the read-only viewer there is nothing useful to show until
    // an Actor has first been selected with the primary button.
    if (!useEditorStore.getState().enabled && !useViewerStore.getState().selectedActor) return;
    setEditMenu(point);
  }, []);

  const callbacks = useMemo<SceneControllerCallbacks>(() => ({
    onMetrics: setMetrics,
    onSelection: setSelectedActor,
    onContextState: (state) => {
      if (state === "lost") setError("WebGL 上下文已丢失，正在等待浏览器恢复。");
      if (state === "restored") setError(null);
    },
    onEditHover: handleEditHover,
    onEditPick: handleEditPick,
    onEditDrag: handleEditDrag,
    onEditCommit: handleEditCommit,
    onEditMenu: openEditMenu,
    onTransformCommit: handleTransformCommit,
  }), [handleEditCommit, handleEditDrag, handleEditHover, handleEditPick, handleTransformCommit, openEditMenu, setError, setMetrics, setSelectedActor]);

  const toggleNavmesh = useCallback(() => {
    const next = !navmeshVisible;
    setNavmeshVisible(next);
    controllerRef.current?.setNavmeshVisible(next);
  }, [navmeshVisible, setNavmeshVisible]);
  const toggleGrid = useCallback(() => {
    const next = !gridVisible;
    setGridVisible(next);
    controllerRef.current?.setGridVisible(next);
  }, [gridVisible, setGridVisible]);
  const toggleActors = useCallback(() => {
    const next = !actorsVisible;
    setActorsVisible(next);
    controllerRef.current?.setActorsVisible(next);
  }, [actorsVisible, setActorsVisible]);

  const busy = editJobActive || ["listing-sources", "importing", "exporting-data"].includes(phase);
  const items = useMemo(() => (itemCatalog ? [...itemCatalog.byId.values()] : null), [itemCatalog]);
  /**
   * The box as it is right now.
   *
   * A drag's own copy while one is under way, and the store's the rest of the
   * time. The drag is already published per frame for the readout, so reading
   * the live numbers off it costs nothing extra -- and it keeps the panel's
   * fields moving with the hand rather than only at the end of the gesture.
   */
  const liveRegionBox = useMemo(() => {
    if (editDrag?.kind === "face") return editDrag.box;
    if (editDrag?.kind === "region") return editDrag.box;
    return regionBox;
  }, [editDrag, regionBox]);
  /**
   * The one readout being watched while building: what the next click does.
   *
   * Assembled from parts rather than one template because a drag adds to it
   * rather than replacing it -- the cell under the cursor still matters while a
   * box is being dragged out of it.
   */
  const hoverReadout = useMemo(() => {
    if (!editing) return null;
    const parts: string[] = [];
    if (editHover) parts.push(`格 ${editHover.cell.join(", ")}${editHover.onSurface
      ? ""
      : editHover.planeAxis === 0 ? " · YZ 面（X 限位）" : " · XY 面（Z 限位）"}`);
    if (liveRegionBox) parts.push(`区域 ${boxSize(liveRegionBox).join("×")} · ${boxVolume(liveRegionBox)} 格`);
    // The one thing that reshapes a box without the hand doing it, so it says
    // so rather than leaving a box that has turned ninety degrees unexplained.
    if (editDrag?.kind === "region" && editDrag.replanted) parts.push("已贴到新面");
    if (editDrag?.kind === "region" && editDrag.awaitingSecondPoint) {
      parts.push(inputInterfaceMode === "touch"
        ? "已确定区域选框第一点"
        : "已确定第一点，中键单击确定第二点，Esc 取消");
    }
    if (editDrag?.kind === "move") parts.push(`移动 ${editDrag.delta.join(", ")}`);
    if (pasteStamp) parts.push(`粘贴 ${pasteStamp.actors.length} 个`);
    // The two states where a click means something other than what the armed
    // tool usually means, so the bar says what the next click will do.
    if (pendingPair) {
      const partner = itemCatalog?.byId.get(pendingPair.partnerItemId);
      const main = itemCatalog?.byId.get(pendingPair.itemId);
      parts.push(inputInterfaceMode === "touch"
        ? `单指轻触场景，放置${main?.name ?? pendingPair.itemId}的配对件${partner?.name ? `（${partner.name}）` : ""}`
        : `放置${main?.name ?? pendingPair.itemId}的配对件${partner?.name ? `（${partner.name}）` : ""}，Esc 取消`);
    }
    if (connecting) {
      const child = itemCatalog?.byId.get(connecting.childItemId);
      parts.push(`连接中：已选 ${connecting.children.length} 个${child?.name ?? ""}，再次${inputInterfaceMode === "touch" ? "轻触" : "点击"}主件结束`);
    }
    if (selectedActors.length) parts.push(`选中 ${selectedActors.length}`);
    return parts.length ? parts.join(" · ") : null;
  }, [editing, editHover, editDrag, liveRegionBox, pasteStamp, selectedActors.length, pendingPair, connecting, itemCatalog, inputInterfaceMode]);

  const shortcutHints = useMemo(() => contextualShortcuts({
    hasScene: currentMap !== null,
    editing,
    tool: editTool,
    selectionCount: selectedActors.length,
    viewerSelection: selectedActor !== null,
    hasRegion: liveRegionBox !== null,
    dragKind: editDrag?.kind ?? null,
    awaitingRegionPoint: editDrag?.kind === "region" && editDrag.awaitingSecondPoint,
    pasting,
    hasClipboard: clipboardStamp !== null,
    pendingPair: pendingPair !== null,
    connecting: connecting !== null,
    canUndo: !editJobActive && historyAvailable(editDrag) && editModel?.canUndo === true,
    canRedo: !editJobActive && historyAvailable(editDrag) && editModel?.canRedo === true,
    canOpenSelectionParameters,
    canOpenTowerModuleSettings,
  }, shortcutBindings, inputInterfaceMode), [
    canOpenSelectionParameters, canOpenTowerModuleSettings, clipboardStamp, connecting, currentMap,
    editDrag?.kind, editDrag?.kind === "region" && editDrag.awaitingSecondPoint,
    editJobActive, editModel?.canRedo, editModel?.canUndo, editTool, editing,
    liveRegionBox, pasting, pendingPair, selectedActor, selectedActors.length, shortcutBindings, inputInterfaceMode,
  ]);
  const shortcutReference = useMemo(
    () => shortcutSections(shortcutBindings, inputInterfaceMode),
    [shortcutBindings, inputInterfaceMode],
  );

  return <div className="app-shell" data-input-mode={inputInterfaceMode}>
    <TopToolbar
      phase={phase}
      hasScene={currentMap !== null}
      mapSettingsOpen={mapSettingsOpen}
      navmeshAvailable={navmeshAvailable}
      navmeshVisible={navmeshVisible}
      gridVisible={gridVisible}
      actorsVisible={actorsVisible}
      editing={editing}
      editDirty={unsavedWork}
      canOverwrite={canOverwrite}
      tool={editTool}
      canUndo={!editJobActive && historyAvailable(editDrag) && editModel?.canUndo === true}
      canRedo={!editJobActive && historyAvailable(editDrag) && editModel?.canRedo === true}
      undoLabel={editModel?.undoLabel ?? null}
      redoLabel={editModel?.redoLabel ?? null}
      onOpen={() => setDialogOpen(true)}
      onMapSettings={() => setMapSettingsOpen(!mapSettingsOpen)}
      onRefresh={() => void refreshSources()}
      onHome={() => controllerRef.current?.home()}
      onToggleNavmesh={toggleNavmesh}
      onToggleGrid={toggleGrid}
      onToggleActors={toggleActors}
      onToggleEditing={() => withoutActiveGesture(() => setEditing(!editing))}
      onTool={(tool) => withoutActiveGesture(() => setEditTool(tool))}
      onUndo={() => runHistory("undo")}
      onRedo={() => runHistory("redo")}
      onSave={() => void saveEdits(canOverwrite ? "overwrite" : "copy")}
    />
    <div className="workspace">
      <ActivityBar
        panelOpen={workspaceOpen}
        panelView={panelView}
        workspaceCount={workspaceEntries.length}
        settingsOpen={settingsOpen}
        editing={editing}
        onShowPanel={showPanel}
        onToggleSettings={() => setSettingsOpen(!settingsOpen)}
      />
      {workspaceOpen ? <button
        className="workspace-drawer-scrim"
        type="button"
        aria-label="关闭侧边面板"
        onClick={() => setWorkspaceOpen(false)}
      /> : null}
      {workspaceOpen && panelView === "maps" ? <WorkspacePanel
        entries={workspaceEntries}
        activeSceneKey={currentMap?.sceneKey ?? null}
        expandedPaths={workspaceExpanded}
        width={workspaceWidth}
        busy={busy}
        rootsRevision={rootsRevision}
        onToggleExpanded={setWorkspaceExpanded}
        onWidthChange={setWorkspaceWidth}
        onActivate={(entry) => void activateWorkspaceMap(entry)}
        onClose={(entry) => void closeWorkspaceEntry(entry)}
        onImportSource={(source) => void importSource(source)}
        onOpenDialog={() => setDialogOpen(true)}
        onError={setError}
        onPathsChanged={adoptPathChanges}
        onPathsRemoved={adoptPathRemovals}
        onOpenProject={(source) => void openNewProject(source)}
      /> : null}
      {workspaceOpen && panelView === "edit" ? <EditorPanel
        width={workspaceWidth}
        busy={busy}
        hasScene={currentMap !== null}
        enabled={editing}
        itemId={editItemId}
        recentItemIds={recentItemIds}
        items={items}
        assets={assetMap}
        icons={iconLibrary}
        counts={editCounts}
        historyTimeline={editModel?.historyTimeline ?? []}
        historyCursor={editModel?.historyCursor ?? 0}
        historyDisabled={!historyJumpAvailable(editDrag, editJobActive) || editModel?.historyJumpAvailable !== true}
        onWidthChange={setWorkspaceWidth}
        onToggleEnabled={() => withoutActiveGesture(() => setEditing(!editing))}
        onItem={(itemId) => withoutActiveGesture(() => setEditItemId(itemId))}
        onHistoryJump={jumpHistory}
      /> : null}
      {workspaceOpen && panelView === "tools" ? <ToolsPanel
        width={workspaceWidth}
        busy={busy}
        hasScene={editModel !== null}
        librariesMissing={librariesMissing}
        onWidthChange={setWorkspaceWidth}
        onOpenImageToMap={() => setImageToolOpen(true)}
        onOpenModelToBlocks={() => setModelToolOpen(true)}
        onOpenDeduplicate={() => setMapOptimizationKind("deduplicate")}
        onOpenModelOptimization={() => setMapOptimizationKind("model")}
      /> : null}
      {/* The tab strip is a row of the wrap's own grid rather than an overlay:
          `.scene-viewport` is absolutely positioned, so an in-flow sibling
          would be drawn over rather than make room, and the canvas would sit
          under the tabs. The stage is what the canvas now fills. */}
      <div className="viewport-wrap">
        <MapTabs
          entries={workspaceEntries}
          activeSceneKey={currentMap?.sceneKey ?? null}
          dirty={unsavedWork}
          busy={busy}
          onActivate={(entry) => void activateWorkspaceMap(entry)}
          onClose={(entry) => void closeWorkspaceEntry(entry)}
        />
        <div className="viewport-stage">
          <SceneViewport controllerRef={controllerRef} callbacks={callbacks} />
          <MobileFullscreenGuide />
          <LoadingState phase={phase} onCancel={cancelActiveLoad} />
          {/* Only while the viewport really is empty: opening anything at all,
              including a different map, answers the question it asks. */}
          {restorable && !currentMap ? <RestorePrompt
            name={restorable.map.name}
            detail={restorable.origin.kind === "source"
              ? restorable.origin.relativePath
              : restorable.origin.kind === "mobile" ? restorable.origin.fileName : restorable.map.name}
            busy={busy}
            onRestore={() => { setRestorable(null); void activateWorkspaceMap(restorable); }}
            onDismiss={() => setRestorable(null)}
          /> : null}
          {editing && editTool === "transform" ? <TransformToggle
            mode={transformMode}
            snapping={transformSnapping}
            snap={transformSnap}
            moveStep={transformMoveStep}
            compactSelection={selectedModes.has(1)}
            selectionCount={selectedActors.length}
            capabilities={selectedTransformCapabilities}
            onMode={(mode) => withoutActiveGesture(() => setTransformMode(mode))}
            onSnapping={(snapping) => withoutActiveGesture(() => setTransformSnapping(snapping))}
            onMoveStep={(step) => withoutActiveGesture(() => setTransformMoveStep(step))}
          /> : null}
          <ContextShortcutHints items={shortcutHints} onOpen={openShortcutHelp} />
        </div>
      </div>
    </div>
    <StatusBar phase={phase} metrics={metrics} edit={hoverReadout} />
    <KeyboardHelpDialog open={shortcutHelpOpen} sections={shortcutReference} onClose={closeShortcutHelp} />
    <OpenMapDialog
      open={dialogOpen}
      listing={sourceListing}
      currentDirectoryId={currentSourceDirectoryId}
      busy={busy}
      onClose={() => setDialogOpen(false)}
      onRefresh={() => void refreshSources()}
      onBrowseDirectory={(directoryId) => void browseSourceDirectory(directoryId)}
      onBrowseRoots={() => void browseSourceDirectory(null)}
      onSelect={(source) => void importSource(source)}
      onSelectFiles={(files) => void importMobileFiles(files)}
      onAddRoot={browseMapRoot}
    />
    <MapSettingsDialog
      open={mapSettingsOpen}
      settings={effectiveMapSettings}
      current={currentMapSettings}
      map={currentMap}
      staged={stagedHeader}
      canReset={canResetMapSettings}
      busy={busy}
      preview={environmentPreview}
      previewLoading={environmentLoading}
      previewBlocked={environmentBlocked}
      onPatch={editMapSettings}
      onPreview={setEnvironmentPreview}
      onReset={resetMapSettings}
      onClose={() => setMapSettingsOpen(false)}
    />
    <SettingsDialog
      open={settingsOpen}
      settings={settings}
      busy={busy}
      fileSystemSupported={config === null ? null : config.available}
      librariesMissing={librariesMissing}
      onPatch={patchSettings}
      onReset={resetSettings}
      onClose={() => setSettingsOpen(false)}
      onRootsChanged={adoptRootsListing}
    />
    <ImageToMapDialog
      open={imageToolOpen}
      busy={busy}
      itemCatalog={itemCatalog}
      currentMap={currentMap}
      currentMapSize={currentMapSettings?.mapSize ?? null}
      currentMapWritable={canOverwrite}
      blankMapSize={mapSettings.mapSize}
      onBlankMapSizeChange={(mapSize) => patchMapSettings({ mapSize })}
      onClose={() => setImageToolOpen(false)}
      onSubmit={runImageTool}
    />
    <ModelToBlocksDialog
      open={modelToolOpen}
      busy={busy}
      itemCatalog={itemCatalog}
      currentMap={currentMap}
      currentMapSize={currentMapSettings?.mapSize ?? null}
      currentMapWritable={canOverwrite}
      blankMapSize={mapSettings.mapSize}
      onBlankMapSizeChange={(mapSize) => patchMapSettings({ mapSize })}
      onClose={() => setModelToolOpen(false)}
      onSubmit={runModelTool}
    />
    <MapOptimizationDialog
      open={mapOptimizationKind !== null}
      kind={mapOptimizationKind ?? "deduplicate"}
      actors={mapOptimizationActors}
      selectedIds={editModel?.selection ?? []}
      regionBox={regionBox}
      protectedIds={mapOptimizationProtectedIds}
      items={items}
      assets={assetMap}
      icons={iconLibrary}
      recentItemIds={recentItemIds}
      itemNames={mapOptimizationItemNames}
      busy={busy || editJobActive}
      onClose={() => setMapOptimizationKind(null)}
      onApply={(ids, label) => {
        const editor = useEditorStore.getState();
        if (!editor.model || editor.editJobActive) return false;
        let changed = false;
        editor.mutate((model) => { changed = model.erase([...ids], label); });
        return changed;
      }}
    />
    <SelectionParametersDialog
      open={selectionParametersSession !== null}
      item={selectionParametersSession?.item ?? null}
      actors={selectionParametersSession?.actors ?? []}
      gameMode={selectionParametersSession?.gameMode ?? effectiveMapSettings.gameMode}
      attributeFor={(id) => itemCatalog?.attributeById.get(id) ?? null}
      draft={selectionParametersSession?.draft ?? []}
      onDraftChange={(draft) => setSelectionParametersSession((current) => (
        current ? { ...current, draft } : null
      ))}
      onApply={(actorIds, values) => {
        const session = selectionParametersSession;
        const editor = useEditorStore.getState();
        if (!session || editor.model !== session.model) return;
        editor.mutate((model) => model.setParams(actorIds, values));
      }}
      onClose={() => setSelectionParametersSession(null)}
    />
    <TowerModuleSettingsDialog
      open={towerModuleSettingsSession !== null}
      initial={towerModuleSettingsSession?.initial ?? null}
      onApply={(settings) => {
        const session = towerModuleSettingsSession;
        const editor = useEditorStore.getState();
        if (!session || editor.model !== session.model || effectiveSettingsRef.current.gameMode !== 21) return false;
        try {
          const params = encodeMosaSettings(settings);
          editor.mutate((model) => model.setMosaSettingsParams(params));
          return true;
        } catch (cause) {
          setError(`模块设置保存失败：${messageFor(cause)}`);
          return false;
        }
      }}
      onClose={() => setTowerModuleSettingsSession(null)}
    />
    <ConfirmDialog />
    {/* Anchored to the click that opened it, so details appear where the pointer
        already is instead of permanently taking a column from the viewport. */}
    {editMenu && !editing && selectedActor ? <EditMenu
      editing={false}
      x={editMenu.x}
      y={editMenu.y}
      details={<ActorInspector
        actor={selectedActor}
        item={itemCatalog?.byId.get(selectedActor.itemId) ?? null}
      />}
      onClose={closeEditMenu}
    /> : null}
    {editing && editMenu ? <EditMenu
      editing
      x={editMenu.x}
      y={editMenu.y}
      details={selectedActors.length ? <SelectionInspector
        actors={selectedActors}
        itemFor={(itemId) => itemCatalog?.byId.get(itemId) ?? null}
        transformModeFor={(actor) => itemCatalog?.byId.get(actor.itemId)?.transformMode ?? actor.transform.mode}
        linkFor={(id) => editModel?.linkFor(id) ?? null}
        onDisconnect={(id) => runEdit((model) => model.disconnect([id]))}
        onPaint={(color) => runEdit((model) => model.paint(model.selection, color))}
        onMoveTo={(id, cell) => runEdit((model) => model.moveTo(id, cell))}
        onTransform={(id, transform) => runEdit((model) => model.replaceTransform(id, transform))}
        onMove={(delta) => runEdit((model) => model.move(model.selection, delta))}
        onRotate={(turns) => runEdit((model) => model.rotate(model.selection, turns))}
        onFlip={(axis) => runEdit((model) => model.flip(model.selection, axis))}
        onMirrorSlopeHorizontal={() => runEdit((model) => model.mirrorSlopeHorizontal(model.selection))}
        onDuplicate={() => runEdit((model) => model.duplicate(model.selection, [0, 0, 1]))}
        onCopy={() => copySelection()}
        onDelete={() => runEdit((model) => model.erase(model.selection))}
        onClearSelection={() => runEdit((model) => model.clearSelection())}
        onFocus={(id) => controllerRef.current?.focusOnActor(id)}
      /> : undefined}
      tool={editTool}
      itemId={editItemId}
      color={editColor}
      rotationIndex={editRotation}
      buildX={buildXValue}
      buildZ={buildZValue}
      fillMode={editFillMode}
      brushSettings={activeBrush ?? defaultBrushSettings("place")}
      placeBrushPolicy={placeBrushPolicy}
      brushConstrained={brushConstrained}
      regionBox={liveRegionBox}
      regionFace={regionFace}
      grid={mapGrid}
      selectionCount={selectedActors.length}
      stamp={clipboardStamp}
      pasting={pasting}
      onColor={(color) => withoutActiveGesture(() => setEditColor(color))}
      onRotation={(rotation) => withoutActiveGesture(() => setEditRotation(rotation))}
      onBuildPlaneValue={(axis, value) => withoutActiveGesture(() => {
        if (axis === 0) setBuildX(clampBuildPlaneValue(value, mapGrid, 0));
        else setBuildHeight(clampBuildPlaneValue(value, mapGrid, 2));
      })}
      onFillMode={(mode) => withoutActiveGesture(() => setEditFillMode(mode))}
      onBrushSettings={(patch) => {
        if (activeBrushTool) withoutActiveGesture(() => setEditBrush(activeBrushTool, patch));
      }}
      onPlaceBrushPolicy={(policy) => withoutActiveGesture(() => setPlaceBrushPolicy(policy))}
      onRegionBox={(box, face) => withoutActiveGesture(() => setRegionBox(box, face))}
      onRegionApply={applyRegion}
      onCopy={() => copySelection()}
      onCut={cutSelection}
      onPaste={() => withoutActiveGesture(() => useClipboardStore.getState().beginPaste())}
      onCancelPaste={() => withoutActiveGesture(() => useClipboardStore.getState().endPaste())}
      onRotatePaste={() => withoutActiveGesture(() => useClipboardStore.getState().rotatePaste(1))}
      onClearClipboard={() => withoutActiveGesture(() => useClipboardStore.getState().clear())}
      onClose={closeEditMenu}
    /> : null}
    {/* One stack in the corner, so a notice and an error cannot draw over each
        other -- and so neither of them is ever over the map. */}
    <div className="notice-stack">
      <Toast notice={autoSaveNotice} />
      <ErrorState error={error} onDismiss={() => setError(null)} />
    </div>
  </div>;
}
