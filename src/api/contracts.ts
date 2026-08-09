export type ViewerPhase =
  | "booting-api"
  | "loading-config"
  | "listing-sources"
  | "source-ready"
  | "importing"
  | "loading-manifest"
  | "fetching-artifacts"
  | "decoding"
  | "building-scene"
  | "ready"
  | "exporting-data"
  | "export-ready"
  | "error";

export interface ApiErrorPayload {
  error: { code: string; message: string; requestId?: string };
}

export class ApiError extends Error {
  readonly code: string;
  readonly requestId?: string;
  readonly status: number;

  constructor(status: number, payload?: ApiErrorPayload) {
    super(payload?.error.message ?? `Request failed (${status})`);
    this.name = "ApiError";
    this.status = status;
    this.code = payload?.error.code ?? "HTTP_ERROR";
    this.requestId = payload?.error.requestId;
  }
}

export interface ServerConfig {
  apiVersion: number;
  defaultMapDirectory: string;
  available: boolean;
  maxUploadBytes: number;
  maxExportBytes: number;
  exportTtlSeconds: number;
  acceptedExtensions: string[];
}

export interface MapSource {
  sourceId: string;
  name: string;
  relativePath?: string;
  directoryId?: string;
  size: number;
  modifiedAt: string;
}

export interface SourceDirectory {
  directoryId: string;
  rootId: string;
  name: string;
  relativePath: string;
  parentDirectoryId: string | null;
  isRoot: boolean;
}

export interface SourceRoot {
  rootId: string;
  directoryId: string | null;
  directory: string;
  name: string;
  available: boolean;
  isDefault: boolean;
}

export interface SourceDirectorySummary {
  directoryCount: number;
  sourceCount: number;
}

export interface SourceListing {
  directory: string;
  truncated: boolean;
  sources: MapSource[];
  directories: SourceDirectory[];
  breadcrumbs: SourceDirectory[];
  summary: SourceDirectorySummary;
}

export interface SourceDirectoryListing extends SourceListing {
  currentDirectory: SourceDirectory;
}

export interface SourceListResponse extends SourceListing {
  available: boolean;
  roots: SourceRoot[];
}

export type SourceBrowserListing = SourceListResponse | SourceDirectoryListing;

export interface ImportedMap {
  id: string;
  name: string;
  sourceSha256: string;
  sceneKey: string;
  revision: number;
  manifestUrl: string;
  dataExportSupported: boolean;
}

export interface ImportResponse {
  cached: boolean;
  catalogUrl: string;
  map: ImportedMap;
}

export interface DataExportResponse {
  exportId: string;
  fileName: string;
  byteLength: number;
  sha256: string;
  roundTripIdentical: boolean;
  downloadUrl: string;
  expiresAt: string;
}

export interface Bounds {
  min: [number, number, number];
  max: [number, number, number];
}

export interface SceneManifest {
  schemaVersion: 1;
  sceneKey: string;
  sourceSha256: string;
  mapName: string;
  displayName: string;
  gameMode: number;
  fileVersion: number;
  mapSize: number;
  actorCount: number;
  distinctItemIdCount: number;
  coordinateSystem: {
    world: "right-handed-y-up-meter";
    actors: "actor-to-three-v1";
    navmesh: "detour-to-three-v1";
  };
  bounds: {
    actorOrigins: Bounds;
    actors: Bounds;
    navmesh: Bounds | null;
    scene: Bounds;
  };
  actors: BinaryArtifact;
  navmesh: NavmeshArtifact | null;
}

export interface BinaryArtifact {
  url: string;
  format: "UGCA/2";
  count: number;
  stride: 60;
  byteLength: number;
  sha256: string;
}

export interface NavmeshArtifact {
  url: string;
  format: "UGCN/1";
  tileCount: number;
  triangleCount: number;
  stride: 44;
  byteLength: number;
  sha256: string;
}

export interface ActorRecord {
  recordIndex: number;
  actorId: number;
  itemId: number;
  transformMode: number;
  position: [number, number, number];
  quaternion: [number, number, number, number];
  scale: [number, number, number];
  /** Player paint colour from the actor's leading parameters, white when absent. */
  color: [number, number, number];
  hasColor: boolean;
}

/** One row of the cooked UGCItem table, published as `items-v1.json`. */
export interface ItemCatalogEntry {
  id: number;
  name: string;
  description: string;
  blueprint: string;
  category: string;
  colorable: boolean;
  order: number;
  maxCount: number;
  unlockType: string;
}

export interface ItemCatalog {
  schemaVersion: 1;
  sourceSha256: string;
  itemCount: number;
  items: ItemCatalogEntry[];
}

/** One StaticMeshComponent template an item's Blueprint places. */
export interface MeshPlacement {
  /** Geometry key; the baked library holds one mesh per distinct key. */
  assetKey: string;
  component: string;
  mesh: string;
  material: string;
  /** Unreal blend mode of this part's own material, e.g. BLEND_Opaque. */
  blendMode: string;
  opacity: number;
  diffuse: string;
  location: [number, number, number];
  rotation: [number, number, number];
  scale: [number, number, number];
}

export interface AssetMapEntry {
  id: number;
  name: string;
  blueprint: string;
  inheritedFrom: string;
  /** Non-empty when this reader knows it cannot produce the item's geometry. */
  incomplete: string;
  parts: MeshPlacement[];
  unresolved: string;
}

/** The ItemID to StaticMesh map published as `assets-v1.json`. */
export interface AssetMap {
  schemaVersion: 2;
  itemCount: number;
  assetCount: number;
  translucentAssetKeys: string[];
  meshCount: number;
  meshes: string[];
  exportDirectories: string[];
  items: AssetMapEntry[];
}

export interface ViewerMetrics {
  fps: number;
  drawCalls: number;
  triangles: number;
  visibleChunks: number;
  totalChunks: number;
  camera: [number, number, number];
}

/** One entry of the baked glTF asset library, published as `mesh-v1/index.json`. */
export interface MeshLibraryAsset {
  assetKey: string;
  mesh: string;
  vertexCount: number;
  triangleCount: number;
}

export interface MeshLibraryIndex {
  schemaVersion: 1;
  url: string;
  byteLength: number;
  sha256: string;
  assetCount: number;
  triangleCount: number;
  assets: MeshLibraryAsset[];
  unresolved: string[];
}

/** One entry of the baked diffuse library, published as `texture-v1/index.json`. */
export interface TextureLibraryMip {
  width: number;
  height: number;
  byteOffset: number;
  byteLength: number;
}

export interface TextureLibraryEntry {
  path: string;
  name: string;
  pixelFormat: string;
  width: number;
  height: number;
  mips: TextureLibraryMip[];
}

export interface TextureLibraryIndex {
  schemaVersion: 1;
  url: string;
  byteLength: number;
  sha256: string;
  mipCap: number;
  textureCount: number;
  textures: TextureLibraryEntry[];
  unresolved: string[];
}
