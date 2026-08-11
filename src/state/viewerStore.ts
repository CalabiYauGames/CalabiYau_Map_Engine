import { create } from "zustand";
import type { ActorRecord, ImportedMap, MapSource, ServerConfig, SourceBrowserListing, ViewerMetrics, ViewerPhase } from "../api/contracts";
import type { AssetLookup } from "../api/loadAssetMap";
import type { IconLibrary } from "../api/loadIconLibrary";
import type { ItemLookup } from "../api/loadItemCatalog";

interface ViewerState {
  phase: ViewerPhase;
  config: ServerConfig | null;
  sources: MapSource[];
  sourcesAvailable: boolean;
  sourcesTruncated: boolean;
  sourceListing: SourceBrowserListing | null;
  currentMap: ImportedMap | null;
  itemCatalog: ItemLookup | null;
  assetMap: AssetLookup | null;
  /** The item icons, which only the palette wants; `null` when unbaked. */
  iconLibrary: IconLibrary | null;
  selectedActor: ActorRecord | null;
  metrics: ViewerMetrics;
  /** Baked libraries that failed to load at boot; `null` until boot checks. */
  librariesMissing: string[] | null;
  navmeshVisible: boolean;
  gridVisible: boolean;
  actorsVisible: boolean;
  inspectorOpen: boolean;
  error: string | null;
  setPhase(phase: ViewerPhase): void;
  setSources(data: SourceBrowserListing): void;
  setConfig(config: ServerConfig): void;
  setCurrentMap(map: ImportedMap | null): void;
  setItemCatalog(catalog: ItemLookup | null): void;
  setAssetMap(map: AssetLookup | null): void;
  setIconLibrary(library: IconLibrary | null): void;
  setSelectedActor(actor: ActorRecord | null): void;
  setMetrics(metrics: ViewerMetrics): void;
  setLibrariesMissing(names: string[]): void;
  setNavmeshVisible(value: boolean): void;
  setGridVisible(value: boolean): void;
  setActorsVisible(value: boolean): void;
  setInspectorOpen(value: boolean): void;
  setError(message: string | null): void;
}

const emptyMetrics: ViewerMetrics = { fps: 0, drawCalls: 0, triangles: 0, visibleChunks: 0, totalChunks: 0, camera: [0, 0, 0] };

export const useViewerStore = create<ViewerState>((set) => ({
  phase: "booting-api",
  config: null,
  sources: [],
  sourcesAvailable: false,
  sourcesTruncated: false,
  sourceListing: null,
  currentMap: null,
  itemCatalog: null,
  assetMap: null,
  iconLibrary: null,
  selectedActor: null,
  metrics: emptyMetrics,
  librariesMissing: null,
  navmeshVisible: false,
  gridVisible: true,
  actorsVisible: true,
  inspectorOpen: true,
  error: null,
  setPhase: (phase) => set({ phase }),
  setSources: (sourceListing) => set({
    sourceListing,
    sources: sourceListing.sources,
    sourcesAvailable: "available" in sourceListing ? sourceListing.available : true,
    sourcesTruncated: sourceListing.truncated,
  }),
  setConfig: (config) => set({ config }),
  setCurrentMap: (currentMap) => set({ currentMap }),
  setItemCatalog: (itemCatalog) => set({ itemCatalog }),
  setAssetMap: (assetMap) => set({ assetMap }),
  setIconLibrary: (iconLibrary) => set({ iconLibrary }),
  setSelectedActor: (selectedActor) => set({ selectedActor }),
  setMetrics: (metrics) => set({ metrics }),
  setLibrariesMissing: (librariesMissing) => set({ librariesMissing }),
  setNavmeshVisible: (navmeshVisible) => set({ navmeshVisible }),
  setGridVisible: (gridVisible) => set({ gridVisible }),
  setActorsVisible: (actorsVisible) => set({ actorsVisible }),
  setInspectorOpen: (inspectorOpen) => set({ inspectorOpen }),
  setError: (error) => set({ error }),
}));
