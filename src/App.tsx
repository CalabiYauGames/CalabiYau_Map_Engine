import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { browseForMapRoot } from "./api/addMapRoot";
import { isAbortError, messageFor } from "./api/errorMessage";
import { listMapDirectory, listMaps, getConfig } from "./api/listMaps";
import { loadAssetMap } from "./api/loadAssetMap";
import { loadItemCatalog } from "./api/loadItemCatalog";
import { loadMeshLibrary, type MeshLibrary } from "./api/loadMeshLibrary";
import { loadTextureLibrary, type TextureLibrary } from "./api/loadTextureLibrary";
import type { ImportedMap, MapSource, SourceListResponse } from "./api/contracts";
import { buildMapFile, compileMapFile, editMapFile, type ActorBatch, type CompiledMap } from "./data/compileInWorker";
import { gridForMapSize } from "./data/mapGrid";
import type { EditorActor } from "./editor/actors";
import type { Cell } from "./editor/cells";
import { boxSize, boxVolume, clipBox, withinGrid } from "./editor/cells";
import type { EditDrag, EditDragMode } from "./editor/drag";
import type { EditorModel } from "./editor/model";
import { REGION_FILL_LIMIT } from "./editor/model";
import { encodeOverlay } from "./editor/overlay";
import { rotateStamp, stampAnchor, stampBox, stampFrom, stampPlacements, STAMP_ACTOR_LIMIT } from "./editor/stamp";
import { readMapFile, saveMapFile, writeMapFile } from "./fs/mapRoots";
import { SceneController, type EditHit, type EditModifiers, type SceneControllerCallbacks } from "./scene/SceneController";
import { gpuReport } from "./scene/gpuSupport";
import { useClipboardStore } from "./state/clipboardStore";
import { useEditorStore, EDIT_TOOLS, type EditTool } from "./state/editorStore";
import { useMapSettingsStore } from "./state/mapSettingsStore";
import { usePaintBlockStore, partialDyeMasks } from "./state/paintBlockStore";
import { useSettingsStore } from "./state/settingsStore";
import { useViewerStore } from "./state/viewerStore";
import { useWorkspaceStore } from "./state/workspaceStore";
import { blockBaseColors } from "./tools/imageMap/blockBase";
import { mapFileName, mapNameError, showNameOf, PAYLOAD_MAP_NAME, type MapSettings } from "./tools/mapSettings";
import { EditorPanel } from "./ui/EditorPanel";
import { SelectionInspector } from "./ui/editor/SelectionInspector";
import { ErrorState } from "./ui/ErrorState";
import { Inspector } from "./ui/Inspector";
import { LoadingState } from "./ui/LoadingState";
import { OpenMapDialog } from "./ui/OpenMapDialog";
import { SceneViewport } from "./ui/SceneViewport";
import { SettingsDialog } from "./ui/SettingsDialog";
import { StatusBar } from "./ui/StatusBar";
import { TopToolbar } from "./ui/TopToolbar";
import { ToolsPanel } from "./ui/ToolsPanel";
import { ImageToMapDialog, type ImageToMapSubmission } from "./ui/tools/ImageToMapDialog";
import { ModelToBlocksDialog, type ModelToMapSubmission } from "./ui/tools/ModelToBlocksDialog";
import { WorkspacePanel } from "./ui/WorkspacePanel";
import { ActivityBar } from "./ui/ActivityBar";
import { PanelHandle } from "./ui/PanelHandle";
import { nextActiveAfterClose, type WorkspaceMapEntry } from "./ui/workspace/workspaceMaps";
import { requiresRootRefresh } from "./ui/sourceBrowser";
import { decodeScene } from "./workers/decodeScene";

/** Why a scene load stopped, so a caller can tell a cancelled load from a broken one. */
type LoadOutcome = "loaded" | "cancelled" | "failed";

/** Where the open map came from, when it came from a file we can write back to. */
interface MapOrigin {
  sourceId: string;
  relativePath: string;
}

/** Which hover colour each tool arms; the renderer only knows the colours. */
const TOOL_TONES = { select: "select", place: "add", paint: "paint", erase: "remove" } as const;

/**
 * How many blocks a pending paste previews as real geometry.
 *
 * The ghost is a batch rebuilt every time the anchor cell changes, so a big
 * stamp would rebuild thousands of instances per cell crossed. Past the limit
 * the outline alone says where it lands, which is the part that matters.
 */
const PASTE_PREVIEW_LIMIT = 512;

/** Number row to tool, derived so the keys cannot drift from the labels shown. */
const EDIT_TOOL_KEYS: Record<string, EditTool | undefined> = Object.fromEntries(EDIT_TOOLS.map((tool) => [tool.key, tool.id]));

/**
 * Which way each arrow nudges a selection, in grid cells.
 *
 * The horizontal pair follow the scene's own axes so a press moves the
 * selection the way it appears to move on screen from the default heading;
 * Page Up and Page Down are the vertical pair because a builder's third axis is
 * "up a layer", not "further along Y".
 */
const ARROW_DELTAS: Record<string, readonly [number, number, number] | undefined> = {
  ArrowLeft: [1, 0, 0],
  ArrowRight: [-1, 0, 0],
  ArrowUp: [0, 1, 0],
  ArrowDown: [0, -1, 0],
  PageUp: [0, 0, 1],
  PageDown: [0, 0, -1],
};

function exportStem(name: string): string {
  return name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/\.data$/i, "") || "map";
}

/** Whether a keystroke belongs to a field rather than to the viewport. */
function typingInto(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName);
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
  const generationRef = useRef(0);
  const meshLibraryRef = useRef<MeshLibrary | null>(null);
  const textureLibraryRef = useRef<TextureLibrary | null>(null);
  // The exact bytes of the map currently shown, kept so "export" re-saves it.
  const sourceBytesRef = useRef<Uint8Array | null>(null);
  /** The file the open map was read from, so an edit can be written back to it. */
  const originRef = useRef<MapOrigin | null>(null);
  /** Coalesces overlay rebuilds to one a frame, so a drag does not rebuild per block. */
  const syncFrameRef = useRef(0);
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
  const [dialogOpen, setDialogOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [imageToolOpen, setImageToolOpen] = useState(false);
  const [modelToolOpen, setModelToolOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  /** Set when the open map can be written back; mirrors `originRef` for React. */
  const [canOverwrite, setCanOverwrite] = useState(false);
  const [currentSourceDirectoryId, setCurrentSourceDirectoryId] = useState<string | null>(null);
  const [rootsRevision, setRootsRevision] = useState(0);
  const [navmeshAvailable, setNavmeshAvailable] = useState(false);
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
  const selectedActor = useViewerStore((state) => state.selectedActor);
  const metrics = useViewerStore((state) => state.metrics);
  const librariesMissing = useViewerStore((state) => state.librariesMissing);
  const navmeshVisible = useViewerStore((state) => state.navmeshVisible);
  const gridVisible = useViewerStore((state) => state.gridVisible);
  const actorsVisible = useViewerStore((state) => state.actorsVisible);
  const inspectorOpen = useViewerStore((state) => state.inspectorOpen);
  const error = useViewerStore((state) => state.error);
  const setPhase = useViewerStore((state) => state.setPhase);
  const setConfig = useViewerStore((state) => state.setConfig);
  const setSources = useViewerStore((state) => state.setSources);
  const setCurrentMap = useViewerStore((state) => state.setCurrentMap);
  const setItemCatalog = useViewerStore((state) => state.setItemCatalog);
  const setAssetMap = useViewerStore((state) => state.setAssetMap);
  const setSelectedActor = useViewerStore((state) => state.setSelectedActor);
  const setMetrics = useViewerStore((state) => state.setMetrics);
  const setLibrariesMissing = useViewerStore((state) => state.setLibrariesMissing);
  const setNavmeshVisible = useViewerStore((state) => state.setNavmeshVisible);
  const setGridVisible = useViewerStore((state) => state.setGridVisible);
  const setActorsVisible = useViewerStore((state) => state.setActorsVisible);
  const setInspectorOpen = useViewerStore((state) => state.setInspectorOpen);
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
  const setWorkspaceWidth = useWorkspaceStore((state) => state.setPanelWidth);
  const setLastActiveScene = useWorkspaceStore((state) => state.setLastActive);
  const settings = useSettingsStore((state) => state.settings);
  const patchSettings = useSettingsStore((state) => state.patch);
  const resetSettings = useSettingsStore((state) => state.reset);
  const mapSettings = useMapSettingsStore((state) => state.settings);
  const patchMapSettings = useMapSettingsStore((state) => state.patch);
  const replaceMapSettings = useMapSettingsStore((state) => state.replace);
  const editing = useEditorStore((state) => state.enabled);
  const editTool = useEditorStore((state) => state.tool);
  const editItemId = useEditorStore((state) => state.itemId);
  const editColor = useEditorStore((state) => state.color);
  const editRotation = useEditorStore((state) => state.rotationIndex);
  const buildHeight = useEditorStore((state) => state.buildHeight);
  const recentItemIds = useEditorStore((state) => state.recentItemIds);
  const editModel = useEditorStore((state) => state.model);
  const editRevision = useEditorStore((state) => state.revision);
  const editHover = useEditorStore((state) => state.hover);
  const editDrag = useEditorStore((state) => state.drag);
  const editRegion = useEditorStore((state) => state.region);
  const editFillMode = useEditorStore((state) => state.fillMode);
  const setEditing = useEditorStore((state) => state.setEnabled);
  const setEditTool = useEditorStore((state) => state.setTool);
  const setEditItemId = useEditorStore((state) => state.setItemId);
  const setEditColor = useEditorStore((state) => state.setColor);
  const setEditRotation = useEditorStore((state) => state.setRotationIndex);
  const setBuildHeight = useEditorStore((state) => state.setBuildHeight);
  const setEditRegion = useEditorStore((state) => state.setRegion);
  const setEditFillMode = useEditorStore((state) => state.setFillMode);
  const clipboardStamp = useClipboardStore((state) => state.stamp);
  const clipboardRotation = useClipboardStore((state) => state.rotation);
  const pasting = useClipboardStore((state) => state.pasting);

  /** The clipboard as it would land right now, turns and all. */
  const pasteStamp = useMemo(
    () => (pasting && clipboardStamp ? rotateStamp(clipboardStamp, clipboardRotation) : null),
    [pasting, clipboardStamp, clipboardRotation],
  );

  const mapGrid = useMemo(() => gridForMapSize(currentMapSettings?.mapSize ?? 2), [currentMapSettings]);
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
  const editCounts = useMemo(() => {
    if (!editModel) return null;
    void editRevision;
    return editModel.counts();
  }, [editModel, editRevision]);
  const editDirty = useMemo(() => {
    void editRevision;
    return editModel?.dirty === true;
  }, [editModel, editRevision]);

  // Preferences are durable, so the running controller is re-synced whenever the
  // settings page writes; a controller created later reads the store itself.
  useEffect(() => { controllerRef.current?.applySettings(settings); }, [settings]);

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
        if (!serverConfig.available) {
          setError("当前浏览器不支持本地目录访问（File System Access API）。请使用 Chrome 或 Edge 打开。");
        }
        // The baked libraries are optional game data: a missing library costs
        // labels, geometry or textures, never the scene itself, so it never
        // aborts boot.  It does have to be said out loud -- an unserved
        // /artifacts draws every actor as a placeholder box, which looks like a
        // renderer fault rather than a missing offline bake.
        const [catalog, assets, library, textures] = await Promise.all([
          loadItemCatalog(controller.signal),
          loadAssetMap(controller.signal),
          loadMeshLibrary(controller.signal),
          loadTextureLibrary(controller.signal),
        ]);
        setItemCatalog(catalog.value);
        setAssetMap(assets.value);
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
  }, [setAssetMap, setConfig, setError, setItemCatalog, setLibrariesMissing, setPhase, setSources]);

  useEffect(() => () => { sourceBrowseAbortRef.current?.abort(); }, []);

  useEffect(() => {
    const narrowViewport = window.matchMedia("(max-width: 820px)");
    const closePanelsForNarrowViewport = () => {
      if (!narrowViewport.matches) return;
      setInspectorOpen(false);
      setWorkspaceOpen(false);
    };
    closePanelsForNarrowViewport();
    narrowViewport.addEventListener("change", closePanelsForNarrowViewport);
    return () => narrowViewport.removeEventListener("change", closePanelsForNarrowViewport);
  }, [setInspectorOpen, setWorkspaceOpen]);

  /** Remember which file the open map can be written back to, if any. */
  const adoptOrigin = useCallback((origin: MapOrigin | null) => {
    originRef.current = origin;
    setCanOverwrite(origin !== null);
  }, []);

  /**
   * Ask before throwing away edits.
   *
   * Opening another map recompiles from disk and starts a new session, so an
   * unsaved edit is simply gone -- and unlike a text editor there is nothing on
   * screen afterwards to hint that there was ever anything to lose. The prompt
   * is the browser's own rather than a dialog of ours because it also has to
   * work from `beforeunload`, where only the browser's will do.
   */
  const confirmDiscardEdits = useCallback((): boolean => {
    const model = useEditorStore.getState().model;
    if (!model?.dirty) return true;
    const { added, removed, modified } = model.counts();
    return window.confirm(`当前地图有未保存的修改（新增 ${added}、删除 ${removed}、修改 ${modified}）。继续将丢弃这些修改。`);
  }, []);

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (!useEditorStore.getState().model?.dirty) return;
      event.preventDefault();
      // Chrome ignores the string and shows its own text, but returning one is
      // still what marks the event as "needs confirming" in older engines.
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  /**
   * Present an already-compiled scene: decode its actors and hand it to the
   * renderer.  Compilation happens beforehand (in the protected worker); this is
   * the shared tail of importing a file and reactivating a workspace entry.
   */
  const presentCompiled = useCallback(async (compiled: CompiledMap): Promise<LoadOutcome> => {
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
      const decoded = await decodeScene(
        compiled.loadedScene.actors,
        generation,
        abort.signal,
        useViewerStore.getState().itemCatalog?.paintableItemIds ?? null,
        partialDyeMasks(),
      );
      if (generation !== generationRef.current) return "cancelled";
      setPhase("building-scene");
      controller.load(
        compiled.loadedScene,
        decoded,
        useViewerStore.getState().assetMap,
        meshLibraryRef.current,
        textureLibraryRef.current,
        useViewerStore.getState().itemCatalog,
        partialDyeMasks(),
      );
      controller.setGridVisible(useViewerStore.getState().gridVisible);
      controller.setNavmeshVisible(useViewerStore.getState().navmeshVisible);
      controller.setActorsVisible(useViewerStore.getState().actorsVisible);
      sourceBytesRef.current = compiled.sourceBytes;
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
      // A fresh edit session per compile, over the very buffer the renderer is
      // drawing: the model only reads it, and sharing it means an edit session
      // costs nothing until the first edit lands.
      const grid = gridForMapSize(compiled.loadedScene.manifest.mapSize);
      useEditorStore.getState().beginSession(compiled.loadedScene.actors, grid);
      controller.setEditing(useEditorStore.getState().enabled, grid);
      // The clipboard survives the map -- that is the point of it -- but a
      // half-aimed paste does not: the cells it was hovering belong to a scene
      // that is no longer on screen.
      useClipboardStore.getState().endPaste();
      setPhase("ready");
      return "loaded";
    } catch (caught) {
      if (abort.signal.aborted || isAbortError(caught)) return "cancelled";
      setError(messageFor(caught));
      setPhase("error");
      return "failed";
    } finally {
      if (loadAbortRef.current === abort) loadAbortRef.current = null;
    }
  }, [setCurrentMap, setError, setLastActiveScene, setPhase]);

  /** Read a `.data` file and compile it inside the protected worker. */
  const compileSource = useCallback(async (sourceId: string, displayName: string, signal: AbortSignal): Promise<CompiledMap> => {
    const { bytes } = await readMapFile(sourceId);
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    return compileMapFile(bytes, displayName, signal);
  }, []);

  const importSource = useCallback(async (source: MapSource) => {
    if (!confirmDiscardEdits()) return;
    loadAbortRef.current?.abort();
    importAbortRef.current?.abort();
    const abort = new AbortController();
    importAbortRef.current = abort;
    setError(null);
    setPhase("importing");
    try {
      const compiled = await compileSource(source.sourceId, exportStem(source.name), abort.signal);
      if (abort.signal.aborted) return;
      if (await presentCompiled(compiled) !== "loaded") return;
      adoptOrigin({ sourceId: source.sourceId, relativePath: source.relativePath ?? source.name });
      openWorkspaceMap({
        map: compiled.importedMap,
        origin: { kind: "source", sourceId: source.sourceId, relativePath: source.relativePath ?? source.name },
        openedAt: Date.now(),
      });
      setDialogOpen(false);
    } catch (caught) {
      if (abort.signal.aborted || isAbortError(caught)) return;
      setError(messageFor(caught));
      setPhase("error");
    } finally {
      if (importAbortRef.current === abort) importAbortRef.current = null;
    }
  }, [adoptOrigin, compileSource, confirmDiscardEdits, openWorkspaceMap, presentCompiled, setError, setPhase]);

  /**
   * Show a workspace map.
   *
   * There is no server cache in the pure-frontend build, so a map is always
   * recompiled from its source file.  A `source` origin re-resolves the file
   * through its persisted root handle; any other origin can no longer be
   * rebuilt and is marked unavailable.
   */
  const activateWorkspaceMap = useCallback(async (entry: WorkspaceMapEntry) => {
    if (useViewerStore.getState().currentMap?.sceneKey === entry.map.sceneKey) return;
    if (!confirmDiscardEdits()) return;
    if (entry.origin.kind !== "source") {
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
      const compiled = await compileSource(entry.origin.sourceId, entry.map.name, abort.signal);
      if (abort.signal.aborted) return;
      if (await presentCompiled(compiled) !== "loaded") return;
      adoptOrigin({ sourceId: entry.origin.sourceId, relativePath: entry.origin.relativePath });
      openWorkspaceMap({ map: compiled.importedMap, origin: entry.origin, openedAt: entry.openedAt });
    } catch (caught) {
      if (abort.signal.aborted || isAbortError(caught)) return;
      markWorkspaceUnavailable(entry.map.sceneKey);
      setError(messageFor(caught));
      setPhase("error");
    } finally {
      if (importAbortRef.current === abort) importAbortRef.current = null;
    }
  }, [adoptOrigin, compileSource, confirmDiscardEdits, markWorkspaceUnavailable, openWorkspaceMap, presentCompiled, setError, setPhase]);

  const clearScene = useCallback(() => {
    generationRef.current += 1;
    loadAbortRef.current?.abort();
    importAbortRef.current?.abort();
    controllerRef.current?.clear();
    sourceBytesRef.current = null;
    originRef.current = null;
    setCanOverwrite(false);
    useEditorStore.getState().endSession();
    useClipboardStore.getState().endPaste();
    setCurrentMap(null);
    setSelectedActor(null);
    setNavmeshAvailable(false);
    setCurrentMapSettings(null);
    setLastActiveScene(null);
    setPhase("source-ready");
  }, [setCurrentMap, setLastActiveScene, setPhase, setSelectedActor]);

  const closeWorkspaceEntry = useCallback((entry: WorkspaceMapEntry) => {
    const entries = useWorkspaceStore.getState().maps;
    const wasActive = useViewerStore.getState().currentMap?.sceneKey === entry.map.sceneKey;
    if (wasActive && !confirmDiscardEdits()) return;
    const successorKey = wasActive ? nextActiveAfterClose(entries, entry.map.sceneKey) : null;
    removeWorkspaceMap(entry.map.sceneKey);
    if (!wasActive) return;
    const successor = useWorkspaceStore.getState().maps.find((current) => current.map.sceneKey === successorKey);
    if (successor) void activateWorkspaceMap(successor);
    else clearScene();
  }, [activateWorkspaceMap, clearScene, confirmDiscardEdits, removeWorkspaceMap]);

  const cancelActiveLoad = useCallback(() => {
    generationRef.current += 1;
    importAbortRef.current?.abort();
    loadAbortRef.current?.abort();
    setError(null);
    setPhase(useViewerStore.getState().currentMap ? "ready" : "source-ready");
  }, [setError, setPhase]);

  const doExport = useCallback(async () => {
    const bytes = sourceBytesRef.current;
    if (!currentMap || !bytes) return;
    setError(null);
    setPhase("exporting-data");
    try {
      await saveMapFile(bytes, `${exportStem(currentMap.name)}.data`);
      setPhase("export-ready");
      window.setTimeout(() => { if (useViewerStore.getState().phase === "export-ready") setPhase("ready"); }, 1200);
    } catch (caught) {
      setError(messageFor(caught));
      setPhase("error");
    }
  }, [currentMap, setError, setPhase]);

  /**
   * Run a generator: write a `.data` file, then either save it or show it.
   *
   * The bytes are written by the same protected worker that reads maps, and the
   * result is a normal map file from that point on -- "preview" just feeds it
   * back through the ordinary compile path. A generated scene deliberately does
   * not join the workspace: workspace entries are re-read from disk on
   * activation, and this one has no path until the user saves it.
   *
   * A new map is written with the panel's map settings; an append inherits
   * everything from the file it is spliced into.
   *
   * Shared by every generator, because none of this is about what was
   * generated: `batch` is one packed batch or several, which is how the model
   * tool mixes compact grid records with scaled ones in a single file.
   */
  const runGenerator = useCallback(async (
    submission: { batch: ActorBatch | ActorBatch[]; target: "blank" | "append"; action: "save" | "preview"; suggestedName: string },
    close: () => void,
  ): Promise<void> => {
    const source = sourceBytesRef.current;
    if (submission.target === "append" && !source) {
      setError("当前没有已打开的地图可供追加，请改为新建空白地图。");
      return;
    }
    const map = useMapSettingsStore.getState().settings;
    const nameProblem = mapNameError(map.mapName);
    if (submission.target === "blank" && nameProblem) {
      setError(`${nameProblem}（侧边栏「地图设置」）。`);
      return;
    }
    setError(null);
    setPhase("exporting-data");
    try {
      const written = await buildMapFile(
        submission.batch,
        submission.target === "append"
          // `source` is the retained original; the worker transfers what it gets,
          // so it receives a copy and the open map stays exportable.
          ? { sourceBytes: (source as Uint8Array).slice().buffer }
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
          },
      );
      // An append keeps the source map's identity, so it keeps its name too;
      // a new map is named the way the game names its own saves.
      const fileName = submission.target === "append"
        ? `${exportStem(submission.suggestedName)}.data`
        : mapFileName(map, new Date());
      if (submission.action === "save") {
        await saveMapFile(written.bytes, fileName);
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
      // settings panel and the file on disk all agree on what this map is called.
      const compiled = await compileMapFile(written.bytes.slice().buffer, fileName.replace(/\.data$/i, ""));
      if (await presentCompiled(compiled) === "loaded") {
        // A generated scene has no file yet, so nothing can be written back to
        // it until the user saves one.
        adoptOrigin(null);
        close();
      }
    } catch (caught) {
      if (isAbortError(caught)) return;
      setError(messageFor(caught));
      setPhase("error");
    }
  }, [adoptOrigin, presentCompiled, setError, setPhase]);

  const runImageTool = useCallback(
    (submission: ImageToMapSubmission): Promise<void> => runGenerator(submission, () => setImageToolOpen(false)),
    [runGenerator],
  );

  const runModelTool = useCallback(
    (submission: ModelToMapSubmission): Promise<void> =>
      runGenerator({ ...submission, batch: submission.batches }, () => setModelToolOpen(false)),
    [runGenerator],
  );

  /** Copy the open map's settings into the panel, ready to be edited. */
  const adoptMapSettings = useCallback(() => {
    if (currentMapSettings) replaceMapSettings(currentMapSettings);
  }, [currentMapSettings, replaceMapSettings]);

  /**
   * Write the panel's settings into a copy of the open map.
   *
   * Only the header is patched: every actor, the relationship maps and the
   * navigation blob are spliced from the source file, so this is the one edit
   * that cannot disturb what the map contains. The result is saved rather than
   * loaded -- the viewer renders none of these four fields, so re-importing it
   * would look identical and only cost the user their camera.
   */
  const applyMapSettings = useCallback(async () => {
    const bytes = sourceBytesRef.current;
    if (!bytes) {
      setError("当前没有已打开的地图。");
      return;
    }
    const map = useMapSettingsStore.getState().settings;
    const nameProblem = mapNameError(map.mapName);
    if (nameProblem) {
      setError(`${nameProblem}。`);
      return;
    }
    setError(null);
    setPhase("exporting-data");
    try {
      const written = await editMapFile(bytes.slice().buffer, {
        header: {
          gameMode: map.gameMode,
          mapSize: map.mapSize,
          skyLevelNameIndex: map.skyLevelNameIndex,
          groundNameIndex: map.groundNameIndex,
        },
      });
      await saveMapFile(written.bytes, mapFileName(map, new Date()));
      setPhase("export-ready");
      window.setTimeout(() => {
        if (useViewerStore.getState().phase !== "export-ready") return;
        setPhase(useViewerStore.getState().currentMap ? "ready" : "source-ready");
      }, 1200);
    } catch (caught) {
      if (isAbortError(caught)) return;
      setError(messageFor(caught));
      setPhase("error");
    }
  }, [setError, setPhase]);

  /* ------------------------------------------------------------------ *
   * Editing
   * ------------------------------------------------------------------ */

  /**
   * Push the model's state at the renderer.
   *
   * Coalesced to one animation frame because a drag lands an edit per pointer
   * move, and the overlay is rebuilt whole each time -- once a frame that is a
   * few hundred instances, once an event it is the same work several times over
   * with nothing drawn in between. Order matters: the base batch has to stop
   * drawing a record before the overlay's copy of it appears, and the selection
   * outlines are measured from whichever batch ends up holding each actor.
   */
  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    void editRevision;
    cancelAnimationFrame(syncFrameRef.current);
    syncFrameRef.current = requestAnimationFrame(() => {
      if (!editModel) {
        controller.setHiddenRecords([]);
        controller.setOverlay(null);
        controller.setEditSelection([]);
        return;
      }
      controller.setHiddenRecords(editModel.hiddenSourceIndices());
      controller.setOverlay(encodeOverlay(editModel.overlayActors()));
      controller.setEditSelection(editModel.selection);
    });
    return () => cancelAnimationFrame(syncFrameRef.current);
  }, [editModel, editRevision]);

  useEffect(() => { controllerRef.current?.setEditing(editing, mapGrid); }, [editing, mapGrid]);
  useEffect(() => { controllerRef.current?.setBuildHeight(buildHeight); }, [buildHeight]);
  // Pasting drops blocks whatever tool is armed, so it reads as adding while it
  // is up: green outline, ghost visible, and the cell against the hit face.
  useEffect(() => { controllerRef.current?.setHoverTone(pasting ? "add" : TOOL_TONES[editTool]); }, [editTool, pasting]);
  /**
   * What a held drag means.
   *
   * The renderer has no idea what a tool is, so the policy is worked out here
   * and pushed at it: a pending paste owns the click outright, the select tool
   * has its own two-way drag, and everything else strokes unless the region
   * switch says otherwise.
   */
  useEffect(() => {
    const mode: EditDragMode = pasting
      ? "single"
      : editTool === "select" ? "select" : editRegion ? "region" : "stroke";
    controllerRef.current?.setDragMode(mode);
  }, [editTool, editRegion, pasting]);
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
    if (!editing || !editHover) {
      controller.setGhost(null);
      return;
    }
    if (pasteStamp) {
      controller.setGhost(pasteStamp.actors.length <= PASTE_PREVIEW_LIMIT
        ? encodeOverlay(stampPlacements(pasteStamp, stampAnchor(pasteStamp, editHover.cell))
          .map((actor, index) => ({ ...actor, id: -1 - index })))
        : null);
      return;
    }
    if (editTool !== "place") {
      controller.setGhost(null);
      return;
    }
    controller.setGhost(encodeOverlay([{
      id: -1,
      itemId: editItemId,
      actorId: 0,
      color: [...editColor],
      transform: { mode: 1, cell: [...editHover.cell], rotationIndex: editRotation },
    }]));
  }, [editing, editTool, editHover, editItemId, editColor, editRotation, pasteStamp]);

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

  const handleEditHover = useCallback((hit: EditHit | null) => {
    useEditorStore.getState().setHover(hit === null ? null : { cell: hit.cell, id: hit.id, onSurface: hit.onSurface });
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
    if (drag?.kind === "stroke" && !strokeGroupRef.current) {
      strokeGroupRef.current = true;
      const label = editor.tool === "erase" ? "删除" : editor.tool === "paint" ? "涂装" : "放置";
      editor.model?.beginGroup(label);
    } else if (drag?.kind !== "stroke" && strokeGroupRef.current) {
      strokeGroupRef.current = false;
      editor.model?.endGroup();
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
      editor.mutate((current) => current.paste(stampPlacements(stamp, anchor)));
      return;
    }
    if (editor.tool === "place") {
      // Outside the map is not a placement to relocate, it is a miss: the game
      // will not build there, and quietly moving the block to the nearest legal
      // cell would put it somewhere nobody pointed at.
      if (!withinGrid(hit.cell, model.bounds)) return;
      const item = useViewerStore.getState().itemCatalog?.byId.get(editor.itemId);
      // An item the game will not dye gets no parameters at all: writing three
      // floats into a record that means something else by them is not paint.
      const color = item && !item.colorable ? null : ([...editor.color] as [number, number, number]);
      editor.mutate((current) => current.place({ cell: hit.cell, itemId: editor.itemId, rotationIndex: editor.rotationIndex, color }));
      return;
    }
    if (hit.id === null) {
      if (editor.tool === "select" && !modifiers.repeat && !modifiers.shift && !modifiers.ctrl) {
        editor.mutate((current) => current.clearSelection());
      }
      return;
    }
    const id = hit.id;
    if (editor.tool === "erase") {
      editor.mutate((current) => current.erase([id]));
      return;
    }
    if (editor.tool === "paint") {
      // Alt is the eyedropper, the way it is in every paint program; without it
      // matching an existing block's dye means reading it off the inspector.
      if (modifiers.alt) {
        const picked = model.actor(id)?.color;
        if (picked) editor.setColor([...picked]);
        return;
      }
      editor.mutate((current) => current.paint([id], [...editor.color]));
      return;
    }
    if (modifiers.repeat) return;
    editor.mutate((current) => current.select([id], modifiers.ctrl ? "toggle" : modifiers.shift ? "add" : "replace"));
  }, []);

  /**
   * A drag that finished: one box, or one move, applied whole.
   *
   * Nothing happened while the drag was under way -- the renderer only drew an
   * outline -- so this is the entire operation, and it is one entry in the undo
   * stack however many blocks it covers.
   */
  const handleEditCommit = useCallback((drag: EditDrag, modifiers: EditModifiers) => {
    const editor = useEditorStore.getState();
    const model = editor.model;
    if (!model) return;
    if (drag.kind === "move") {
      editor.mutate((current) => current.move(current.selection, [...drag.delta] as Cell));
      return;
    }
    // A stroke acted as it went and has nothing left to apply.
    if (drag.kind !== "region") return;
    // Clipped rather than refused: a floor dragged out past the edge of the map
    // means "as much floor as fits", and there is nothing ambiguous about it.
    const box = clipBox(drag.box, model.bounds);
    if (!box) return;
    if (editor.tool === "erase") {
      editor.mutate((current) => current.erase(current.idsInRegion(box)));
      return;
    }
    if (editor.tool === "paint") {
      editor.mutate((current) => current.paint(current.idsInRegion(box), [...editor.color]));
      return;
    }
    if (editor.tool === "select") {
      const mode = modifiers.ctrl ? "toggle" : modifiers.shift ? "add" : "replace";
      editor.mutate((current) => current.select(current.idsInRegion(box), mode));
      return;
    }
    const cells = boxVolume(box);
    if (cells > REGION_FILL_LIMIT) {
      setError(`区域太大：${cells.toLocaleString()} 格，一次最多填 ${REGION_FILL_LIMIT.toLocaleString()} 格。`);
      return;
    }
    const item = useViewerStore.getState().itemCatalog?.byId.get(editor.itemId);
    const color = item && !item.colorable ? null : ([...editor.color] as [number, number, number]);
    editor.mutate((current) => current.fill(
      box,
      { itemId: editor.itemId, rotationIndex: editor.rotationIndex, color },
      editor.fillMode,
    ));
  }, [setError]);

  /**
   * Put the selection on the clipboard, along with the map it came from.
   *
   * A stamp holds no record indices and no map (see `editor/stamp.ts`), which
   * is what lets it be pasted into a different one -- and why the clipboard
   * store outlives the model rather than being part of it.
   */
  const copySelection = useCallback((): boolean => {
    const model = useEditorStore.getState().model;
    if (!model) return false;
    const actors = model.selection
      .map((id) => model.actor(id))
      .filter((actor): actor is EditorActor => actor !== null);
    if (actors.length > STAMP_ACTOR_LIMIT) {
      setError(`选中的方块太多：${actors.length.toLocaleString()} 个，一次最多复制 ${STAMP_ACTOR_LIMIT.toLocaleString()} 个。`);
      return false;
    }
    const stamp = stampFrom(actors, useViewerStore.getState().currentMap?.name ?? "", Date.now());
    if (!stamp) return false;
    useClipboardStore.getState().copy(stamp);
    return true;
  }, [setError]);

  const cutSelection = useCallback(() => {
    if (!copySelection()) return;
    useEditorStore.getState().mutate((model) => model.erase(model.selection));
  }, [copySelection]);

  const runEdit = useCallback((run: (model: EditorModel) => unknown) => {
    useEditorStore.getState().mutate(run);
  }, []);

  /**
   * Write the plan out and reload what was written.
   *
   * Reloading is not belt and braces: it is what makes the next edit correct.
   * The model's indices name records in the file it was built from, so once the
   * file has changed the only honest baseline is the file that now exists --
   * and compiling it back is also the strongest check the bytes are readable.
   */
  const saveEdits = useCallback(async (mode: "overwrite" | "copy") => {
    const model = useEditorStore.getState().model;
    const source = sourceBytesRef.current;
    const map = useViewerStore.getState().currentMap;
    if (!model || !source || !map) return;
    const origin = originRef.current;
    if (mode === "overwrite" && !origin) return;
    setSaving(true);
    setError(null);
    setPhase("exporting-data");
    try {
      const written = await editMapFile(source.slice().buffer, model.plan());
      const fileName = origin ? origin.relativePath.split("/").pop() as string : `${exportStem(map.name)}.data`;
      if (mode === "overwrite") {
        await writeMapFile((origin as MapOrigin).sourceId, written.bytes);
      } else if (!await saveMapFile(written.bytes, fileName)) {
        setPhase("ready");
        return;
      }
      if (mode !== "overwrite") {
        // A copy went somewhere this app cannot address, so the session stays
        // as it was: still editing the file it started from, still unsaved.
        setPhase("export-ready");
        window.setTimeout(() => { if (useViewerStore.getState().phase === "export-ready") setPhase("ready"); }, 1200);
        return;
      }
      setPhase("importing");
      const compiled = await compileMapFile(written.bytes.slice().buffer, exportStem(map.name));
      const previousKey = map.sceneKey;
      if (await presentCompiled(compiled) !== "loaded") return;
      adoptOrigin(origin);
      // The saved file is a different scene key, so the workspace entry that
      // pointed at the old one is replaced rather than left beside it.
      if (previousKey !== compiled.importedMap.sceneKey) removeWorkspaceMap(previousKey);
      openWorkspaceMap({
        map: compiled.importedMap,
        origin: { kind: "source", sourceId: (origin as MapOrigin).sourceId, relativePath: (origin as MapOrigin).relativePath },
        openedAt: Date.now(),
      });
    } catch (caught) {
      if (isAbortError(caught)) {
        setPhase("ready");
        return;
      }
      setError(messageFor(caught));
      setPhase("error");
    } finally {
      setSaving(false);
    }
  }, [adoptOrigin, openWorkspaceMap, presentCompiled, removeWorkspaceMap, setError, setPhase]);

  /**
   * The editor's keyboard.
   *
   * On `window` and gated on edit mode, beside the camera's own listener rather
   * than inside it: these are commands against the model, and the camera has no
   * business knowing about a model. Nothing here uses a bare W/A/S/D/Q/E, which
   * the camera already owns -- the mode toggle is Ctrl+E for exactly that
   * reason, since E flies upwards.
   */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (typingInto(event.target)) return;
      const editor = useEditorStore.getState();
      const control = event.ctrlKey || event.metaKey;
      if (control && event.code === "KeyE") {
        event.preventDefault();
        if (useViewerStore.getState().currentMap) editor.setEnabled(!editor.enabled);
        return;
      }
      if (!editor.enabled || !editor.model) return;
      const selection = editor.model.selection;
      const clipboard = useClipboardStore.getState();
      if (control) {
        if (event.code === "KeyZ") {
          event.preventDefault();
          editor.mutate((model) => (event.shiftKey ? model.redo() : model.undo()));
          return;
        }
        if (event.code === "KeyY") {
          event.preventDefault();
          editor.mutate((model) => model.redo());
          return;
        }
        if (event.code === "KeyC" && selection.length) {
          event.preventDefault();
          copySelection();
          return;
        }
        if (event.code === "KeyX" && selection.length) {
          event.preventDefault();
          cutSelection();
          return;
        }
        if (event.code === "KeyV") {
          event.preventDefault();
          clipboard.beginPaste();
          return;
        }
        if (event.code === "KeyD" && selection.length) {
          event.preventDefault();
          editor.mutate((model) => model.duplicate(selection, [0, 0, 1]));
          return;
        }
        if (event.code === "KeyS") {
          event.preventDefault();
          void saveEdits(originRef.current ? "overwrite" : "copy");
          return;
        }
        return;
      }
      const tool = EDIT_TOOL_KEYS[event.key];
      if (tool) {
        event.preventDefault();
        editor.setTool(tool);
        return;
      }
      if (event.code === "KeyB") {
        event.preventDefault();
        editor.setRegion(!editor.region);
        return;
      }
      if (event.code === "KeyR") {
        event.preventDefault();
        // Turning the thing that is about to land, whichever that is: the
        // pending stamp, the selection, or the block on the cursor.
        if (clipboard.pasting) clipboard.rotatePaste(event.shiftKey ? -1 : 1);
        else if (selection.length) editor.mutate((model) => model.rotate(selection, event.shiftKey ? -1 : 1));
        else editor.rotatePlacement(event.shiftKey ? -1 : 1);
        return;
      }
      if (event.code === "Delete" || event.code === "Backspace") {
        if (!selection.length) return;
        event.preventDefault();
        editor.mutate((model) => model.erase(selection));
        return;
      }
      if (event.code === "Escape") {
        if (clipboard.pasting) clipboard.endPaste();
        else editor.mutate((model) => model.clearSelection());
        return;
      }
      // Page Up and Page Down belong to a drag while one is in progress: the
      // viewport is using them to lift its far corner off the ground, which is
      // the only way to reach a cell nothing has been built at yet.
      const delta = editor.drag ? undefined : ARROW_DELTAS[event.code];
      if (delta && selection.length) {
        event.preventDefault();
        editor.mutate((model) => model.move(selection, [...delta] as Cell));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [copySelection, cutSelection, saveEdits]);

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
  }), [handleEditCommit, handleEditDrag, handleEditHover, handleEditPick, setError, setMetrics, setSelectedActor]);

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

  const busy = ["listing-sources", "importing", "exporting-data"].includes(phase);
  const items = useMemo(() => (itemCatalog ? [...itemCatalog.byId.values()] : null), [itemCatalog]);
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
    if (editHover) parts.push(`格 ${editHover.cell.join(", ")}${editHover.onSurface ? "" : " · 平面"}`);
    if (editDrag?.kind === "region") parts.push(`区域 ${boxSize(editDrag.box).join("×")} · ${boxVolume(editDrag.box)} 格`);
    if (editDrag?.kind === "move") parts.push(`移动 ${editDrag.delta.join(", ")}`);
    if (pasteStamp) parts.push(`粘贴 ${pasteStamp.actors.length} 个`);
    if (selectedActors.length) parts.push(`选中 ${selectedActors.length}`);
    return parts.length ? parts.join(" · ") : null;
  }, [editing, editHover, editDrag, pasteStamp, selectedActors.length]);

  return <div className="app-shell">
    <TopToolbar
      phase={phase}
      hasScene={currentMap !== null}
      canExport={currentMap?.dataExportSupported === true}
      navmeshAvailable={navmeshAvailable}
      navmeshVisible={navmeshVisible}
      gridVisible={gridVisible}
      actorsVisible={actorsVisible}
      editing={editing}
      editDirty={editDirty}
      canUndo={editModel?.canUndo === true}
      canRedo={editModel?.canRedo === true}
      onOpen={() => setDialogOpen(true)}
      onExport={() => void doExport()}
      onRefresh={() => void refreshSources()}
      onFrame={() => controllerRef.current?.frame()}
      onToggleNavmesh={toggleNavmesh}
      onToggleGrid={toggleGrid}
      onToggleActors={toggleActors}
      onToggleEditing={() => setEditing(!editing)}
      onUndo={() => runEdit((model) => model.undo())}
      onRedo={() => runEdit((model) => model.redo())}
      onSave={() => void saveEdits(canOverwrite ? "overwrite" : "copy")}
    />
    <div className={`workspace${inspectorOpen ? " has-inspector" : ""}`}>
      <ActivityBar
        panelOpen={workspaceOpen}
        panelView={panelView}
        workspaceCount={workspaceEntries.length}
        settingsOpen={settingsOpen}
        editing={editing}
        onShowPanel={showPanel}
        onToggleSettings={() => setSettingsOpen(!settingsOpen)}
      />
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
        onClose={closeWorkspaceEntry}
        onImportSource={(source) => void importSource(source)}
        onOpenDialog={() => setDialogOpen(true)}
        onError={setError}
      /> : null}
      {workspaceOpen && panelView === "edit" ? <EditorPanel
        width={workspaceWidth}
        busy={busy}
        saving={saving}
        hasScene={currentMap !== null}
        enabled={editing}
        tool={editTool}
        itemId={editItemId}
        color={editColor}
        rotationIndex={editRotation}
        buildHeight={buildHeight}
        buildHeightMax={mapGrid.z}
        region={editRegion}
        fillMode={editFillMode}
        recentItemIds={recentItemIds}
        items={items}
        assets={assetMap}
        counts={editCounts}
        dirty={editDirty}
        canUndo={editModel?.canUndo === true}
        canRedo={editModel?.canRedo === true}
        undoLabel={editModel?.undoLabel ?? null}
        redoLabel={editModel?.redoLabel ?? null}
        canOverwrite={canOverwrite}
        selectionCount={selectedActors.length}
        stamp={clipboardStamp}
        pasting={pasting}
        onWidthChange={setWorkspaceWidth}
        onToggleEnabled={() => setEditing(!editing)}
        onTool={setEditTool}
        onItem={setEditItemId}
        onColor={setEditColor}
        onRotation={setEditRotation}
        onBuildHeight={setBuildHeight}
        onRegion={setEditRegion}
        onFillMode={setEditFillMode}
        onCopy={() => copySelection()}
        onCut={cutSelection}
        onPaste={() => useClipboardStore.getState().beginPaste()}
        onCancelPaste={() => useClipboardStore.getState().endPaste()}
        onRotatePaste={() => useClipboardStore.getState().rotatePaste(1)}
        onClearClipboard={() => useClipboardStore.getState().clear()}
        onUndo={() => runEdit((model) => model.undo())}
        onRedo={() => runEdit((model) => model.redo())}
        onSave={() => void saveEdits("overwrite")}
        onSaveAs={() => void saveEdits("copy")}
      /> : null}
      {workspaceOpen && panelView === "tools" ? <ToolsPanel
        width={workspaceWidth}
        busy={busy}
        librariesMissing={librariesMissing}
        mapSettings={mapSettings}
        currentMapSettings={currentMapSettings}
        onWidthChange={setWorkspaceWidth}
        onOpenImageToMap={() => setImageToolOpen(true)}
        onOpenModelToBlocks={() => setModelToolOpen(true)}
        onPatchMapSettings={patchMapSettings}
        onAdoptMapSettings={adoptMapSettings}
        onApplyMapSettings={() => void applyMapSettings()}
      /> : null}
      <div className="viewport-wrap">
        <SceneViewport controllerRef={controllerRef} callbacks={callbacks} />
        <LoadingState phase={phase} onCancel={cancelActiveLoad} />
      </div>
      <Inspector
        map={currentMap}
        actor={selectedActor}
        item={selectedActor ? itemCatalog?.byId.get(selectedActor.itemId) ?? null : null}
        open={inspectorOpen}
        editorSummary={selectedActors.length ? `选中 ${selectedActors.length}` : "未选择"}
        editor={editing ? <SelectionInspector
          actors={selectedActors}
          itemFor={(itemId) => itemCatalog?.byId.get(itemId) ?? null}
          onPaint={(color) => runEdit((model) => model.paint(model.selection, color))}
          onMoveTo={(id, cell) => runEdit((model) => model.moveTo(id, cell))}
          onTransform={(id, transform) => runEdit((model) => model.replaceTransform(id, transform))}
          onMove={(delta) => runEdit((model) => model.move(model.selection, delta))}
          onRotate={(turns) => runEdit((model) => model.rotate(model.selection, turns))}
          onDuplicate={() => runEdit((model) => model.duplicate(model.selection, [0, 0, 1]))}
          onCopy={() => copySelection()}
          onDelete={() => runEdit((model) => model.erase(model.selection))}
          onFocus={(id) => controllerRef.current?.focusOnActor(id)}
        /> : undefined}
        onCollapse={() => setInspectorOpen(false)}
      />
      {inspectorOpen ? null : <PanelHandle label="检查器" title="展开检查器" onExpand={() => setInspectorOpen(true)} />}
    </div>
    <StatusBar phase={phase} metrics={metrics} edit={hoverReadout} />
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
      onAddRoot={browseMapRoot}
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
      blankMapSize={mapSettings.mapSize}
      onBlankMapSizeChange={(mapSize) => patchMapSettings({ mapSize })}
      onClose={() => setModelToolOpen(false)}
      onSubmit={runModelTool}
    />
    <ErrorState error={error} onDismiss={() => setError(null)} />
  </div>;
}
