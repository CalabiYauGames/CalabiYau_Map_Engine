// 中文：接口与烘焙产物共用的类型契约；修改索引结构时需同步 schemaVersion。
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
  | "saving-project"
  | "exporting-data"
  | "export-ready"
  | "error";

// 中文：后端错误响应体的固定结构。
export interface ApiErrorPayload {
  error: { code: string; message: string; requestId?: string };
}

// 中文：携带 HTTP 状态码、业务 code 与请求 ID 的错误类型。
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

// 中文：前端启动时读取的静态配置。
export interface ServerConfig {
  apiVersion: number;
  defaultMapDirectory: string;
  available: boolean;
  maxUploadBytes: number;
  maxExportBytes: number;
  exportTtlSeconds: number;
  acceptedExtensions: string[];
}

// 中文：一个可供导入的地图源文件。
export interface MapSource {
  sourceId: string;
  name: string;
  /** Absent is the legacy/native `.data` source kind. */
  fileKind?: "data" | "cugc" | "ugcp";
  relativePath?: string;
  directoryId?: string;
  size: number;
  modifiedAt: string;
}

// 中文：地图源目录树中的一个目录节点。
export interface SourceDirectory {
  directoryId: string;
  rootId: string;
  name: string;
  relativePath: string;
  parentDirectoryId: string | null;
  isRoot: boolean;
}

// 中文：一个已挂载的地图根目录。
export interface SourceRoot {
  rootId: string;
  directoryId: string | null;
  directory: string;
  name: string;
  available: boolean;
  isDefault: boolean;
}

// 中文：目录列表的统计摘要。
export interface SourceDirectorySummary {
  directoryCount: number;
  sourceCount: number;
}

// 中文：一个目录下的地图源与子目录列表。
export interface SourceListing {
  directory: string;
  truncated: boolean;
  sources: MapSource[];
  directories: SourceDirectory[];
  breadcrumbs: SourceDirectory[];
  summary: SourceDirectorySummary;
}

// 中文：带当前目录信息的子目录列表。
export interface SourceDirectoryListing extends SourceListing {
  currentDirectory: SourceDirectory;
}

// 中文：根目录级的地图源列表响应。
export interface SourceListResponse extends SourceListing {
  available: boolean;
  roots: SourceRoot[];
}

// 中文：根目录或子目录列举结果的联合类型。
export type SourceBrowserListing = SourceListResponse | SourceDirectoryListing;

// 中文：一次导入完成后的地图元信息。
export interface ImportedMap {
  id: string;
  name: string;
  sourceSha256: string;
  sceneKey: string;
  revision: number;
  manifestUrl: string;
  dataExportSupported: boolean;
}

// 中文：导入接口的响应，包含是否命中缓存。
export interface ImportResponse {
  cached: boolean;
  catalogUrl: string;
  map: ImportedMap;
}

// 中文：数据导出的结果与校验信息。
export interface DataExportResponse {
  exportId: string;
  fileName: string;
  byteLength: number;
  sha256: string;
  roundTripIdentical: boolean;
  downloadUrl: string;
  expiresAt: string;
}

// 中文：轴对齐包围盒，单位与坐标系与场景一致。
export interface Bounds {
  min: [number, number, number];
  max: [number, number, number];
}

/** One main actor and the actors attached to it; the child order is meaningful. */
// 中文：一个主体及其附带子物体，子项顺序有意义。
export interface ActorGroup {
  main: number;
  children: number[];
}

/**
 * One actor's editable parameters, by its index in the record array.
 *
 * Ordinary items contain only the values past their three dye floats. Native
 * singleton settings actors whose first fields are not dye contain the full
 * parameter array as uint32 float words instead.
 */
// 中文：按记录下标保存的 actor 自定义参数。
export interface ActorCustomParams {
  index: number;
  values: number[];
  /** Item 999 carries exact float32 words; absent means ordinary numeric floats. */
  encoding?: "float32-bits";
}

/** The two relationship maps a `.data` file carries, by actor ID. */
// 中文：`.data` 文件中的两类关系映射（成对连接与主从分组）。
export interface MapLinks {
  pairs: [number, number][];
  groups: ActorGroup[];
}

// 中文：地图清单，描述场景数据、坐标系统与各类产物地址。
export interface SceneManifest {
  schemaVersion: 1;
  sceneKey: string;
  sourceSha256: string;
  mapName: string;
  displayName: string;
  gameMode: number;
  fileVersion: number;
  mapSize: number;
  /** Sky and ground presets, as the game's 地图设置 dialog set them. */
  skyLevelNameIndex: number;
  groundNameIndex: number;
  actorCount: number;
  distinctItemIdCount: number;
  /**
   * How placed actors are related to one another, by `actorId`.
   *
   * `pairs` is the one-to-one connect map -- 传送门 and 机关门套件, whose second
   * half has no menu entry of its own -- and `groups` is the one-to-many
   * main-child map, whose child order is the patrol route for a 小兵出生点.
   * Carried on the manifest rather than in the `UGCA/3` record because a record
   * is one actor and a link is two.
   */
  links: MapLinks;
  /**
   * Each actor's gameplay values, past the dye, for the ones that have any.
   *
   * Sparse and keyed by record index. A `UGCA/3` record has room for the dye
   * and nothing else, so the tail an item's `CustomProperty` adds -- 可摧毁方块's
   * 血量, 防御塔's seven -- rides here instead of widening a fixed-stride
   * artifact the Python exporter has goldens for.
   */
  customParams: ActorCustomParams[];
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

// 中文：固定步长的二进制 actor 记录文件描述。
export interface BinaryArtifact {
  url: string;
  format: "UGCA/3";
  count: number;
  stride: 60;
  byteLength: number;
  sha256: string;
}

// 中文：导航网格二进制产物描述。
export interface NavmeshArtifact {
  url: string;
  format: "UGCN/1";
  tileCount: number;
  triangleCount: number;
  stride: 44;
  byteLength: number;
  sha256: string;
}

// 中文：解码后的一条 actor 记录。
export interface ActorRecord {
  recordIndex: number;
  actorId: number;
  itemId: number;
  transformMode: number;
  position: [number, number, number];
  quaternion: [number, number, number, number];
  scale: [number, number, number];
  /** Raw linear float32 RGB from the leading parameters; white is [1, 1, 1]. */
  color: [number, number, number];
  hasColor: boolean;
}

/**
 * One row of `UGCCustomAttribute`: a gameplay value a player can set.
 *
 * The panel shows `stored / conversionRate` and writes back `shown * rate`, so
 * `default` here is already the *stored* form -- the float a freshly placed
 * actor's record carries -- while `min`, `max` and `step` are in shown units.
 * The two are not comparable, which is exactly the trap this table exists to
 * keep out of the UI: 防御塔's 攻击范围 runs 1..6 and stores 1000..6000.
 */
// 中文：一行自定义属性（玩家可修改的游戏数值）。
export interface ItemAttribute {
  id: number;
  /** The row's own name; the prefix the option labels are keyed by. */
  name: string;
  /** The localized label the panel puts beside the control. */
  description: string;
  /** 1 is a number with + / - ; 2 and 3 are one button per value. */
  kind: number;
  conversionRate: number;
  default: number;
  min: number;
  max: number;
  step: number;
  /** For a choice, every value and its label, ascending. Empty for a scalar. */
  options: { value: number; label: string }[];
}

/** One row of the cooked UGCItem table, published as `items-v1.json`. */
// 中文：烘焙物品表中的一行。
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
  /** Native map persistence mode used when this item is saved. */
  transformMode: 1 | 2 | 3;
  /** The cooked texture the game's build menu draws; `icon-v1` is baked from it. */
  icon: string;
  /**
   * `CustomProperty`: the gameplay attributes this item exposes, in the order
   * their floats follow the dye in an actor's parameter array.
   */
  customProperty: number[];
  /**
   * Those attributes' stored values before anyone changes them.
   *
   * An actor record is three dye floats followed by exactly these, and the game
   * indexes them without a bounds check -- so this is what a newly placed actor
   * of this item has to be written with. `colorable` decides whether the *dye*
   * is the player's or the constant white; it never removes it.
   */
  customDefaults: number[];
  /**
   * `ConnectItemID`: the ItemID of the partner placed alongside this item, or 0.
   *
   * Only 89 -> 92 (机关门套件) and 112 -> 113 (传送门) have one, and neither
   * partner has a display name -- they are never offered by the build menu, so
   * placing the parent is the only way either exists. Recorded in the file's
   * connect map, one-to-one.
   */
  connectItemId: number;
  /**
   * `ChildItemID`: the ItemID this item accepts as a group child, or 0.
   *
   * Unlike a connect partner, a child is an ordinary placeable item -- 得分区,
   * 移动路径, 复活点 -- so attaching is a separate act and a child with no
   * parent is still a legal actor. Recorded in the main-child map, one-to-many,
   * and the child order is the route order for 140 -> 141.
   */
  childItemId: number;
  /**
   * Part of this item's prefab whose size is one of its own parameters.
   *
   * `CyUGCTransformScene` carries `UGCCustomParamScaleName` and `ScaleRatio`
   * and scales itself and its whole subtree by `stored * ratio`. 防御塔 is the
   * only item that uses it, and it is what makes the twenty-metre attack-range
   * ball show the range the tower was actually set to.
   */
  paramScale: ItemParamScale | null;
}

/** See `ItemCatalogEntry.paramScale`. */
// 中文：随物品参数缩放的组件配置。
export interface ItemParamScale {
  attribute: string;
  /** Its `UGCCustomAttribute` row ID, to find the slot in `customProperty`. */
  attributeId: number;
  ratio: number;
  /** Component templates under the scaling node; an `AssetPart.component`
   *  matches when it equals one or is one of its emitters (`name/emitter`). */
  components: string[];
}

// 中文：完整的物品表，附带所有属性定义。
export interface ItemCatalog {
  schemaVersion: 6;
  sourceSha256: string;
  itemCount: number;
  items: ItemCatalogEntry[];
  /** Every attribute row, not only the referenced ones. */
  attributes: ItemAttribute[];
}

/** One item or MOSA card icon, decoded and re-encoded under `icon-v1/`. */
// 中文：一个已重新编码的物品或 MOSA 卡牌图标。
export interface IconLibraryEntry {
  /** The ItemID or CardId the icon belongs to; the file is named after it. */
  id: number;
  /** Relative to the artifact root, as in every other index. */
  url: string;
  width: number;
  height: number;
  byteLength: number;
}

// 中文：图标库索引，按 ID 指向各个图标文件。
export interface IconLibraryIndex {
  schemaVersion: 1;
  /** The longest side any published icon was shrunk to fit within. */
  sizeCap: number;
  iconCount: number;
  byteLength: number;
  icons: IconLibraryEntry[];
  unresolved: string[];
}

/**
 * What an emitter does to a particle over the second it is alive.
 *
 * Sampled onto a fixed grid over normalized life by `tools/ue_particle_system`.
 * Spin and velocity are in Unreal's own axes and units, like every other
 * transform in this artifact; `loadAssetMap` is where they cross into the
 * scene's.
 */
// 中文：一个发射器在粒子存活期内对粒子的作用，使用 Unreal 轴向。
export interface PartAnimation {
  /** Seconds a particle lives, which is the period of the loop. */
  lifetime: number;
  /** Cascade's repeat count; zero means forever. */
  loops: number;
  colorCurve: [number, number, number][];
  alphaCurve: number[];
  sizeCurve: number[];
  /** Degrees per second about the particle's own axes. */
  spin: [number, number, number];
  /** Unreal centimetres per second. */
  velocity: [number, number, number];
  drag: number;
}

/** One component template an item's Blueprint places, mesh or mesh particle. */
// 中文：蓝图中放置的一个组件模板，可能是网格或网格粒子。
export interface MeshPlacement {
  /** Geometry key; the baked library holds one mesh per distinct key. */
  assetKey: string;
  component: string;
  mesh: string;
  /** Which cooked format `mesh` is: "static" or "skeletal". Baker-only. */
  meshKind: string;
  /**
   * Which section of `mesh` this part draws, or -1 for all of it. Baker-only.
   *
   * A cooked StaticMesh slices its index buffer into sections with a material
   * slot each, and the carved models use two or three: 冰雕拱门 is ice
   * brickwork, a carved surround and snow. Every one is a part of its own.
   */
  section: number;
  material: string;
  /** Unreal blend mode of this part's own material, e.g. BLEND_Opaque. */
  blendMode: string;
  opacity: number;
  /** Whether the material draws its back faces, as foliage cards do. */
  twoSided: boolean;
  /** Alpha below which a masked material cuts the surface away. */
  opacityMaskClipValue: number;
  diffuse: string;
  /** Tangent-space normal map; the cooked ones are two-channel BC5. */
  normal: string;
  /** Occlusion, roughness and metalness packed into one map's channels. */
  orm: string;
  /** Which order those three channels are in: "ORM" or "RMO". */
  ormPacking: string;
  /** RGBA colour multiplier, unclamped: the effects run far above one. */
  tint: [number, number, number, number];
  /** Whether the material is `MSM_Unlit` and so ignores every light. */
  unlit: boolean;
  /** Verified M_UGCBase shader inputs; null for every other material family. */
  ugcBase: PartUGCBase | null;
  uvTiling: [number, number];
  /** Texture scroll in UV units per second. */
  uvPan: [number, number];
  /**
   * The opacity mask, which is what an effects card is cut to.
   *
   * The game's FX master multiplies its colour map by this before that becomes
   * opacity: the wind tunnel's mask is a soft oval that reaches black at every
   * border. Empty when the material shapes its opacity somewhere the baker
   * cannot follow.
   */
  mask: string;
  /** Which channel of that map carries the mask: "r" or "a". */
  maskChannel: string;
  maskIntensity: number;
  maskTiling: [number, number];
  maskOffset: [number, number];
  /** The mask's own scroll, in UV units per second. */
  maskPan: [number, number];
  /** Per axis, whether the mask's UV is clamped rather than wrapped. */
  maskClamp: [boolean, boolean];
  /**
   * Unreal centimetres of scene depth the surface fades in over.
   *
   * Unreal's `DepthFade`, and what keeps a card from cutting a razor line into
   * the floor it stands on. Zero for a surface that does not fade.
   */
  depthFade: number;
  /**
   * The hazard volumes' own terms, or null for every other material.
   *
   * `M_UGC_Flame` draws all six of the blocks that act on whoever stands in
   * them -- damage, instant kill, health, armour, ammunition, invisibility --
   * and each is an additive skirt around a flat translucent cube. Its graph is
   * stripped by the cook, so what survives is the ramp its colour runs through
   * and the remap of the mesh's V that gives the flame its height.
   */
  flame: PartFlame | null;
  /**
   * 禁弦块's own terms, or null for every other material.
   *
   * `M_UGC_Water` is the shader the ground presets lay over a whole map as
   * 水面, wrapped round one cell here. Its one texture is caustics, not a
   * colour map, so the colour and the light are published apart from it.
   */
  water: PartWater | null;
  /** The ParticleSystem this part came from, or "" for a placed mesh. */
  source: string;
  /** The emitter's own loop, or null when it places a still particle. */
  animation: PartAnimation | null;
  location: [number, number, number];
  rotation: [number, number, number];
  scale: [number, number, number];
}

/** Parameters of the cooked M_UGCBase shader, before instance dye is applied. */
export interface PartUGCBase {
  /** Diffuse_Color.rgb, multiplied with the raw instance RGB. */
  dyeColor: [number, number, number];
  /** The compiled shader samples alpha from the ORM texture. */
  dyeMask: "orm-alpha";
  /** Only the IsAlphaEmissive static permutation contains this branch. */
  emissive: {
    color: [number, number, number, number];
    intensity: number;
  } | null;
  selectionColor: [number, number, number, number];
}

/**
 * What `M_UGC_Flame` needs beyond an ordinary surface.
 *
 * Read from the instance's parameters by `tools/ugc_asset_map.read_flame_volume`,
 * which is also where the terms it deliberately leaves behind are listed.
 */
// 中文：M_UGC_Flame 除普通表面参数外需要的烘焙字段。
export interface PartFlame {
  /**
   * The three stops of the colour ramp: `Color`, `ColorB`, `ColorC`, dim to
   * bright. Empty on the flat inner cube, which has no ramp.
   */
  ramp: [number, number, number][];
  /**
   * `UV_Vscale` and `UV_Voffset`, which remap the mesh's own V into the
   * vertical falloff. `[0, 0]` on the flat inner cube.
   */
  gradient: [number, number];
  /**
   * `FireTexUV_Tiling`: the *size* of one tile of the noise in UV units, not
   * how many tiles there are. See `read_flame_volume` -- the sibling water
   * master spells the same parameter as a tile, and read as a repeat count the
   * skirt comes out a fine speckle instead of one soft blob to a block.
   */
  tiling: [number, number];
  /** `FireTexUV_Uspeed`/`_Vspeed`, applied before the tile divides. */
  pan: [number, number];
  /**
   * The exponent the noise is raised to before it drives the ramp, `1 / p`.
   *
   * The noise occupies about 0.55 to 1.0, so a ramp driven by the raw sample
   * never leaves its top third; this opens it back out. One leaves the sample
   * alone. See `read_flame_volume` for how firm a reading this is.
   */
  contrast: number;
  /** The material's `Alpha`; one when it states none, as the skirt does. */
  opacity: number;
}

/**
 * What `M_UGC_Water` needs beyond an ordinary surface.
 *
 * Read by `tools/ugc_asset_map.read_water_volume`, which is also where the
 * failure this exists to prevent is written down: the material's `diffuse` is
 * `T_Water_Caustics_03_C`, bright ripples on black, and drawing it as a colour
 * map turns 禁弦块 into an opaque box veined with dark red.
 */
// 中文：M_UGC_Water 除普通表面参数外需要的烘焙字段。
export interface PartWater {
  /** `WaterBaseColor`, linear RGB; its alpha is the part's `opacity`. */
  color: [number, number, number];
  /** `WaveColor`, authored above white because the ripples are light. */
  wave: [number, number, number];
  /** Metres of world the caustics repeat over, projected horizontally. */
  tileMetres: number;
}

// 中文：物品到其可绘制组件的映射条目。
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

/** The ItemID to asset map published as `assets-v1.json`. */
// 中文：ItemID 到资源描述的烘焙映射表。
export interface AssetMap {
  schemaVersion: 10;
  itemCount: number;
  assetCount: number;
  translucentAssetKeys: string[];
  meshCount: number;
  meshes: string[];
  exportDirectories: string[];
  items: AssetMapEntry[];
}

// 中文：视口性能与相机状态指标。
export interface ViewerMetrics {
  fps: number;
  drawCalls: number;
  triangles: number;
  visibleChunks: number;
  totalChunks: number;
  camera: [number, number, number];
}

/** One entry of the baked glTF asset library, published as `mesh-v1/index.json`. */
// 中文：几何库中的一个 asset 条目。
export interface MeshLibraryAsset {
  assetKey: string;
  mesh: string;
  vertexCount: number;
  triangleCount: number;
}

// 中文：几何库的索引，指向一个 glb 载荷。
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
// 中文：贴图库索引中的一个 mip 分级范围。
export interface TextureLibraryMip {
  width: number;
  height: number;
  byteOffset: number;
  byteLength: number;
}

// 中文：一张烘焙贴图在载荷中的位置与元数据。
export interface TextureLibraryEntry {
  /** What the map is for: "diffuse" is colour, the rest are shading data. */
  role: string;
  path: string;
  name: string;
  pixelFormat: string;
  width: number;
  height: number;
  /**
   * Faces packed into every mip: one for a plane, six for a cube.
   *
   * Absent on libraries baked before cubes existed, which is why every reader
   * treats it as one. The sky light's HDR probe is the only cube either baker
   * publishes, and its six faces sit end to end in each mip in Unreal's own
   * order, which is the order WebGL uploads them in.
   */
  slices?: number;
  /**
   * The whole texture averaged to one texel, in 0-255 display bytes.
   *
   * Decoded from the 1x1 mip the cooker already box-filtered, so a diffuse's
   * average is the block's own untinted colour -- the thing the game's paint
   * multiplies. Null when the cooked chain never reaches a single texel, which
   * is what the handful of single-mip UI and noise maps look like, and for the
   * BC5 normal maps, whose texels are not colour.
   */
  average: [number, number, number, number] | null;
  mips: TextureLibraryMip[];
}

// 中文：贴图库索引，指向一个共享的二进制载荷。
export interface TextureLibraryIndex {
  schemaVersion: 4;
  url: string;
  byteLength: number;
  sha256: string;
  mipCap: number;
  textureCount: number;
  textures: TextureLibraryEntry[];
  unresolved: string[];
}

/**
 * A level's exponential height fog, in Unreal's own units.
 *
 * Rates are per thousand world units and heights and distances are
 * centimetres; `scene/heightFog.ts` is the one place that converts them.
 */
// 中文：一个关卡的指数高度雾参数，使用 Unreal 单位。
export interface EnvironmentFog {
  /** Linear RGB the fog adds. */
  inscattering: [number, number, number];
  density: number;
  heightFalloff: number;
  /** The height the density is quoted at. */
  height: number;
  startDistance: number;
  /** The most of the scene the fog may replace; two of the three ship 0.8. */
  maxOpacity: number;
  /** A second layer, offset from the first; null when the level has none. */
  second: { density: number; heightFalloff: number; heightOffset: number } | null;
}

/**
 * One sky preset, published as `environment-v1/index.json`.
 *
 * `index` is the `skyLevelNameIndex` a map file stores, which is the N in the
 * `UGCMap_SkyRender_N` level this was read from.
 */
// 中文：一个天空预设（天空球、光照、雾与后处理）。
export interface EnvironmentSkyPreset {
  index: number;
  level: string;
  material: string;
  /** The equirectangular panorama the game paints its sky sphere with. */
  panorama: string;
  /** The sky material's own multiplier over that panorama, linear RGB. */
  tint: [number, number, number];
  /**
   * The wash the sky sphere shows where the panorama has nothing: below the
   * horizon.
   *
   * `falloff` is the game's own `Horizon Falloff`, unaltered -- see the dome's
   * shader for why it is read as a softness rather than as a power.
   */
  gradient: {
    zenith: [number, number, number];
    horizon: [number, number, number];
    falloff: number;
  };
  /** The level's key light; null for a level that ships without one. */
  sun: {
    /** Unreal's `FRotator`, in degrees: pitch, yaw, roll. */
    rotation: [number, number, number];
    /** Display bytes, 0-255, as Unreal stores an `FColor`. */
    color: [number, number, number];
    /** Unreal's own units, so only the ratio between presets is meaningful. */
    intensity: number;
    /**
     * Kelvin the colour above is multiplied by a blackbody of, or null.
     *
     * 晴天 lights at 4500K and 黄昏 at 3800K, and neither warmth is anywhere in
     * `LightColor` -- which is the same near-white on all three presets.
     */
    temperature: number | null;
    /** The cascade setup, in Unreal's units: `distance` is centimetres. */
    shadow: EnvironmentSunShadow;
  } | null;
  /** The ambient the level bathes its map in; null when it ships no sky light. */
  skyLight: {
    color: [number, number, number];
    intensity: number;
    /**
     * What the diffuse half of the ambient is scaled by, on top of `intensity`.
     *
     * Unreal's `IndirectLightingIntensity`, and for a stationary sky light it is
     * the diffuse it puts into the scene -- the engine counts that as indirect
     * lighting, which is what it is. The three skies ship 5, 3 and 5, and it is
     * the difference between a shaded surface that is part of the picture and
     * one that is black.
     */
    indirectIntensity: number;
    /** The HDR probe it is drawn from; empty when the level captures instead. */
    cubemap: string;
    /** Degrees that probe is turned about the vertical. */
    cubemapAngle: number;
    /** What the sky light returns from below; null when the level states none. */
    lowerHemisphere: [number, number, number] | null;
    /**
     * Whether that colour replaces the probe's own lower hemisphere.
     *
     * Unreal's flag is called `bLowerHemisphereIsBlack` and defaults on; the
     * colour beside it was added later, so "on" now means "replace with
     * `lowerHemisphere`" rather than "black". 黄昏 turns it off.
     */
    replaceLowerHemisphere: boolean;
  } | null;
  /** The level's height fog; null when it ships none. */
  fog: EnvironmentFog | null;
  /** Everything between the lit scene and the screen. */
  postProcess: EnvironmentPostProcess;
}

/** How far and how finely the sun's cascaded shadows reach. */
// 中文：太阳级联阴影的覆盖范围与分布。
export interface EnvironmentSunShadow {
  /** Centimetres of view distance the cascades cover; zero casts nothing. */
  distance: number;
  cascades: number;
  /** How the splits are spaced: 1 is even, higher packs them near the eye. */
  distributionExponent: number;
  /** How much of each cascade is spent fading into the next. */
  transitionFraction: number;
  /** How much of the far end is spent fading out of shadow entirely. */
  fadeoutFraction: number;
  /** Degrees the sun subtends, which is what softens a shadow with distance. */
  sourceAngle: number;
  casts: boolean;
}

/**
 * One tonal range's grading terms, each an Unreal `FVector4`.
 *
 * `xyz` is per channel and `w` multiplies all three, exactly as Unreal's
 * colour wheels present them.
 */
// 中文：一个影调区间的调色参数。
export interface EnvironmentGradingTerms {
  saturation: [number, number, number, number];
  contrast: [number, number, number, number];
  gamma: [number, number, number, number];
  gain: [number, number, number, number];
  offset: [number, number, number, number];
}

/**
 * The post-process chain a sky level sets up, already resolved.
 *
 * The baker merges every unbound volume in the level onto Unreal's own
 * defaults, so nothing here is an override to be interpreted: an absent
 * setting is not possible and a present one is what the game draws with.
 */
// 中文：已解析完成的整条后处理链。
export interface EnvironmentPostProcess {
  /** The filmic curve's five parameters; the game reshapes three of them. */
  film: {
    slope: number;
    toe: number;
    shoulder: number;
    blackClip: number;
    whiteClip: number;
  };
  grading: {
    ranges: {
      global: EnvironmentGradingTerms;
      shadows: EnvironmentGradingTerms;
      midtones: EnvironmentGradingTerms;
      highlights: EnvironmentGradingTerms;
    };
    /** Luma the shadow range has faded out by, and the highlights faded in by. */
    shadowsMax: number;
    highlightsMin: number;
  };
  /**
   * Six gaussians summed into one glow.
   *
   * Sizes are a percentage of the screen's width, all multiplied by
   * `sizeScale`. A negative `threshold` means the glow fades in below it
   * rather than being cut off, which is why the game blooms mid-greys.
   */
  bloom: {
    intensity: number;
    threshold: number;
    sizeScale: number;
    size1: number; size2: number; size3: number;
    size4: number; size5: number; size6: number;
    tint1: [number, number, number, number];
    tint2: [number, number, number, number];
    tint3: [number, number, number, number];
    tint4: [number, number, number, number];
    tint5: [number, number, number, number];
    tint6: [number, number, number, number];
  };
  /** Equal min and max is Unreal's way of switching eye adaptation off. */
  exposure: { minBrightness: number; maxBrightness: number; bias: number };
  ambientOcclusion: {
    intensity: number;
    /** How much of it also lands on lighting Unreal treats as already baked. */
    staticFraction: number;
    /** Centimetres. */
    radius: number;
    power: number;
    fadeDistance: number;
    fadeRadius: number;
    quality: number;
  };
  vignetteIntensity: number;
  sceneFringeIntensity: number;
  /** Which volumes were merged, in the order they were applied. Diagnostics. */
  volumes: string[];
}

/** The maps one ground preset's plane wears. */
// 中文：一个地面预设所用平面采样的贴图表。
export interface EnvironmentGroundSurface {
  material: string;
  diffuse: string;
  normal: string;
  orm: string;
  ormPacking: string;
  tint: [number, number, number];
  /** Repeats across the whole ground plane, from the material's `DiffusUV`. */
  uvTiling: [number, number];
}

/** The translucent sheet 水面 lays over its ground. */
// 中文：地面预设上方叠加的半透明水面。
export interface EnvironmentWaterSurface {
  material: string;
  /** Linear RGB, and the alpha the sheet is drawn at. */
  color: [number, number, number];
  opacity: number;
  /**
   * The caustics rippling over it, as light rather than as paint.
   *
   * The texture is bright ripples on black and its colour is authored above
   * white, so it is added to the sheet; multiplied in as a base map it would
   * drown the water in its own black.
   */
  wave: {
    texture: string;
    color: [number, number, number];
    /** Metres of water surface per repeat. */
    tileMetres: number;
  } | null;
}

/** One ground preset; `index` is the `groundNameIndex` a map file stores. */
// 中文：一个地面预设及其可选水面。
export interface EnvironmentGroundPreset {
  index: number;
  blueprint: string;
  surface: EnvironmentGroundSurface;
  water: EnvironmentWaterSurface | null;
}

// 中文：环境库索引，同时包含天空/地面预设与共享贴图列表。
export interface EnvironmentLibraryIndex {
  schemaVersion: 3;
  url: string;
  byteLength: number;
  sha256: string;
  skyMipCap: number;
  groundMipCap: number;
  dataMipCap: number;
  radianceMipCap: number;
  skies: EnvironmentSkyPreset[];
  grounds: EnvironmentGroundPreset[];
  textures: TextureLibraryEntry[];
  unresolved: string[];
}
