import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { browseForMapRoot } from "./api/addMapRoot";
import { isAbortError, messageFor } from "./api/errorMessage";
import { listMapDirectory, listMaps, getConfig } from "./api/listMaps";
import { loadAssetMap } from "./api/loadAssetMap";
import { loadItemCatalog } from "./api/loadItemCatalog";
import { loadMeshLibrary, type MeshLibrary } from "./api/loadMeshLibrary";
import { loadTextureLibrary, type TextureLibrary } from "./api/loadTextureLibrary";
import type { ImportedMap, MapSource } from "./api/contracts";
import { compileMapFile, type CompiledMap } from "./data/compileInWorker";
import { readMapFile, saveMapFile } from "./fs/mapRoots";
import { SceneController, type SceneControllerCallbacks } from "./scene/SceneController";
import { useViewerStore } from "./state/viewerStore";
import { useWorkspaceStore } from "./state/workspaceStore";
import { ErrorState } from "./ui/ErrorState";
import { Inspector } from "./ui/Inspector";
import { LoadingState } from "./ui/LoadingState";
import { OpenMapDialog } from "./ui/OpenMapDialog";
import { SceneViewport } from "./ui/SceneViewport";
import { StatusBar } from "./ui/StatusBar";
import { TopToolbar } from "./ui/TopToolbar";
import { WorkspacePanel } from "./ui/WorkspacePanel";
import { ActivityBar } from "./ui/ActivityBar";
import { PanelHandle } from "./ui/PanelHandle";
import { nextActiveAfterClose, type WorkspaceMapEntry } from "./ui/workspace/workspaceMaps";
import { requiresRootRefresh } from "./ui/sourceBrowser";
import { decodeScene } from "./workers/decodeScene";

/** Why a scene load stopped, so a caller can tell a cancelled load from a broken one. */
type LoadOutcome = "loaded" | "cancelled" | "failed";

function exportStem(name: string): string {
  return name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/\.data$/i, "") || "map";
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
  const [dialogOpen, setDialogOpen] = useState(false);
  const [currentSourceDirectoryId, setCurrentSourceDirectoryId] = useState<string | null>(null);
  const [rootsRevision, setRootsRevision] = useState(0);
  const [navmeshAvailable, setNavmeshAvailable] = useState(false);
  const phase = useViewerStore((state) => state.phase);
  const sourceListing = useViewerStore((state) => state.sourceListing);
  const currentMap = useViewerStore((state) => state.currentMap);
  const itemCatalog = useViewerStore((state) => state.itemCatalog);
  const selectedActor = useViewerStore((state) => state.selectedActor);
  const metrics = useViewerStore((state) => state.metrics);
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
  const setNavmeshVisible = useViewerStore((state) => state.setNavmeshVisible);
  const setGridVisible = useViewerStore((state) => state.setGridVisible);
  const setActorsVisible = useViewerStore((state) => state.setActorsVisible);
  const setInspectorOpen = useViewerStore((state) => state.setInspectorOpen);
  const setError = useViewerStore((state) => state.setError);
  const workspaceEntries = useWorkspaceStore((state) => state.maps);
  const workspaceOpen = useWorkspaceStore((state) => state.panelOpen);
  const workspaceWidth = useWorkspaceStore((state) => state.panelWidth);
  const workspaceExpanded = useWorkspaceStore((state) => state.expandedPaths);
  const openWorkspaceMap = useWorkspaceStore((state) => state.openMap);
  const removeWorkspaceMap = useWorkspaceStore((state) => state.closeMap);
  const markWorkspaceUnavailable = useWorkspaceStore((state) => state.markUnavailable);
  const setWorkspaceExpanded = useWorkspaceStore((state) => state.setExpanded);
  const setWorkspaceOpen = useWorkspaceStore((state) => state.setPanelOpen);
  const setWorkspaceWidth = useWorkspaceStore((state) => state.setPanelWidth);
  const setLastActiveScene = useWorkspaceStore((state) => state.setLastActive);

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
      sourceBrowseAbortRef.current?.abort();
      setSources(result.listing);
      setCurrentSourceDirectoryId(null);
      setRootsRevision((revision) => revision + 1);
      finishSourceListing();
    } catch (caught) {
      if (isAbortError(caught)) return;
      setError(messageFor(caught));
    }
  }, [finishSourceListing, setError, setSources]);

  useEffect(() => {
    const controller = new AbortController();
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
        // aborts boot.
        const [catalog, assets, library, textures] = await Promise.all([
          loadItemCatalog(controller.signal),
          loadAssetMap(controller.signal),
          loadMeshLibrary(controller.signal),
          loadTextureLibrary(controller.signal),
        ]);
        setItemCatalog(catalog);
        setAssetMap(assets);
        meshLibraryRef.current = library;
        textureLibraryRef.current = textures;
        if (textures?.unsupportedFormats.length) {
          setError(`此浏览器不支持压缩纹理格式 ${textures.unsupportedFormats.join("、")}，相关表面将保持无贴图。`);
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
      }
    }
    void bootstrap();
    return () => controller.abort();
  }, [setAssetMap, setConfig, setError, setItemCatalog, setPhase, setSources]);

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
      const decoded = await decodeScene(
        compiled.loadedScene.actors,
        generation,
        abort.signal,
        useViewerStore.getState().itemCatalog?.paintableItemIds ?? null,
      );
      if (generation !== generationRef.current) return "cancelled";
      setPhase("building-scene");
      controller.load(
        compiled.loadedScene,
        decoded,
        useViewerStore.getState().assetMap,
        meshLibraryRef.current,
        textureLibraryRef.current,
      );
      controller.setGridVisible(useViewerStore.getState().gridVisible);
      controller.setNavmeshVisible(useViewerStore.getState().navmeshVisible);
      controller.setActorsVisible(useViewerStore.getState().actorsVisible);
      sourceBytesRef.current = compiled.sourceBytes;
      setCurrentMap(compiled.importedMap);
      setLastActiveScene(compiled.importedMap.sceneKey);
      setNavmeshAvailable(compiled.loadedScene.navmesh !== null);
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
  }, [compileSource, openWorkspaceMap, presentCompiled, setError, setPhase]);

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
      openWorkspaceMap({ map: compiled.importedMap, origin: entry.origin, openedAt: entry.openedAt });
    } catch (caught) {
      if (abort.signal.aborted || isAbortError(caught)) return;
      markWorkspaceUnavailable(entry.map.sceneKey);
      setError(messageFor(caught));
      setPhase("error");
    } finally {
      if (importAbortRef.current === abort) importAbortRef.current = null;
    }
  }, [compileSource, markWorkspaceUnavailable, openWorkspaceMap, presentCompiled, setError, setPhase]);

  const clearScene = useCallback(() => {
    generationRef.current += 1;
    loadAbortRef.current?.abort();
    importAbortRef.current?.abort();
    controllerRef.current?.clear();
    sourceBytesRef.current = null;
    setCurrentMap(null);
    setSelectedActor(null);
    setNavmeshAvailable(false);
    setLastActiveScene(null);
    setPhase("source-ready");
  }, [setCurrentMap, setLastActiveScene, setPhase, setSelectedActor]);

  const closeWorkspaceEntry = useCallback((entry: WorkspaceMapEntry) => {
    const entries = useWorkspaceStore.getState().maps;
    const wasActive = useViewerStore.getState().currentMap?.sceneKey === entry.map.sceneKey;
    const successorKey = wasActive ? nextActiveAfterClose(entries, entry.map.sceneKey) : null;
    removeWorkspaceMap(entry.map.sceneKey);
    if (!wasActive) return;
    const successor = useWorkspaceStore.getState().maps.find((current) => current.map.sceneKey === successorKey);
    if (successor) void activateWorkspaceMap(successor);
    else clearScene();
  }, [activateWorkspaceMap, clearScene, removeWorkspaceMap]);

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

  const callbacks = useMemo<SceneControllerCallbacks>(() => ({
    onMetrics: setMetrics,
    onSelection: setSelectedActor,
    onContextState: (state) => {
      if (state === "lost") setError("WebGL 上下文已丢失，正在等待浏览器恢复。");
      if (state === "restored") setError(null);
    },
  }), [setError, setMetrics, setSelectedActor]);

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

  return <div className="app-shell">
    <TopToolbar
      phase={phase}
      hasScene={currentMap !== null}
      canExport={currentMap?.dataExportSupported === true}
      navmeshAvailable={navmeshAvailable}
      navmeshVisible={navmeshVisible}
      gridVisible={gridVisible}
      actorsVisible={actorsVisible}
      onOpen={() => setDialogOpen(true)}
      onExport={() => void doExport()}
      onRefresh={() => void refreshSources()}
      onFrame={() => controllerRef.current?.frame()}
      onToggleNavmesh={toggleNavmesh}
      onToggleGrid={toggleGrid}
      onToggleActors={toggleActors}
    />
    <div className={`workspace${inspectorOpen ? " has-inspector" : ""}`}>
      <ActivityBar
        workspaceOpen={workspaceOpen}
        workspaceCount={workspaceEntries.length}
        onToggleWorkspace={() => setWorkspaceOpen(!workspaceOpen)}
      />
      {workspaceOpen ? <WorkspacePanel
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
      <div className="viewport-wrap">
        <SceneViewport controllerRef={controllerRef} callbacks={callbacks} />
        <LoadingState phase={phase} onCancel={cancelActiveLoad} />
      </div>
      <Inspector
        map={currentMap}
        actor={selectedActor}
        item={selectedActor ? itemCatalog?.byId.get(selectedActor.itemId) ?? null : null}
        open={inspectorOpen}
        onCollapse={() => setInspectorOpen(false)}
      />
      {inspectorOpen ? null : <PanelHandle label="检查器" title="展开检查器" onExpand={() => setInspectorOpen(true)} />}
    </div>
    <StatusBar phase={phase} metrics={metrics} />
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
    <ErrorState error={error} onDismiss={() => setError(null)} />
  </div>;
}
