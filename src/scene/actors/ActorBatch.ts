// 中文：场景 actor 批处理——按表面归并 BatchedMesh，含分块剔除与按记录显隐。
import { BatchedMesh, Box3, BoxGeometry, BufferGeometry, Color, Frustum, Matrix4, Quaternion, Scene, Vector3, type Texture } from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { PLACEHOLDER_ASSET_KEY, type AssetPart } from "../../api/loadAssetMap";
import type { DecodedChunk } from "../../workers/sceneDecoder.types";
import {
  createActorMaterial,
  applyPreviewOpacity,
  isBlended,
  isShapeless,
  needsAnimation as surfaceNeedsAnimation,
  needsSceneDepth,
  surfaceKeyForTiling,
  type ActorMaterial,
  type ActorSurface,
} from "./ActorMaterial";
import type { PartScaleResolver } from "./partScale";

const matrix = new Matrix4();
const color = new Color();
/** Scratch for a part the item scales; see `partScale.ts`. */
const scaled = new Matrix4();
const scaleVector = new Vector3();
/** Scratch for `worldBoundsOf`, which the editor calls once per selected actor. */
const boundsMatrix = new Matrix4();
const boundsBox = new Box3();
/** Small enough to read as flat, non-zero so Three's batch normal matrix is finite. */
const MIN_RENDER_SCALE = 1e-6;
const ZERO_SCALE_GLASS_DISPLAY_THICKNESS = 0.04;
const ZERO_SCALE_GLASS_VERTICAL_COLLISION_OFFSET = 0.5;

export function zeroScaleGlassDisplayMatrix(
  source: Matrix4,
  sourceScale: readonly [number, number, number],
  localBounds: Box3,
): Matrix4 {
  const nonZeroAxis = sourceScale.findIndex((value) => value !== 0);
  if (nonZeroAxis < 0) return source.clone();
  const collisionAxis = (nonZeroAxis + 2) % 3;
  const sceneAxis = collisionAxis === 0 ? 0 : collisionAxis === 1 ? 2 : 1;
  const displayScale = [ZERO_SCALE_GLASS_DISPLAY_THICKNESS, ZERO_SCALE_GLASS_DISPLAY_THICKNESS, ZERO_SCALE_GLASS_DISPLAY_THICKNESS];
  displayScale[sceneAxis] = sourceScale[nonZeroAxis];
  const position = new Vector3();
  const rotation = new Quaternion();
  stabilizeActorMatrix(source.clone()).decompose(position, rotation, new Vector3());
  if (collisionAxis === 1) {
    position.y += sourceScale[nonZeroAxis] * ZERO_SCALE_GLASS_VERTICAL_COLLISION_OFFSET;
  }
  const display = new Matrix4().compose(position, rotation, new Vector3(...displayScale));
  if (!localBounds.isEmpty()) {
    display.multiply(new Matrix4().makeTranslation(
      -(localBounds.min.x + localBounds.max.x) / 2,
      -(localBounds.min.y + localBounds.max.y) / 2,
      -(localBounds.min.z + localBounds.max.z) / 2,
    ));
  }
  return display;
}
/** One packed lookup entry reserves the high byte for its layer. */
const RECORD_INSTANCE_STRIDE = 0x1000000;
const MAX_PACKED_LAYERS = 0x100;

/**
 * Keep a transform drawable without handing the GPU a singular normal matrix.
 *
 * Three's batching shader divides each normal by the squared length of the
 * corresponding matrix column. An editor scale of zero consequently produces
 * `0 / 0`, and one NaN fragment is enough to contaminate every bloom level.
 * Preserve the column's direction and translation, changing only an exactly
 * degenerate axis into a sub-pixel thickness.
 */
// 中文：修正退化矩阵（零缩放），避免法线矩阵出现 NaN 污染后处理。
export function stabilizeActorMatrix(source: Matrix4, target: Matrix4 = source): Matrix4 {
  if (target !== source) target.copy(source);
  const elements = target.elements;
  for (let column = 0; column < 3; column += 1) {
    const offset = column * 4;
    const x = elements[offset];
    const y = elements[offset + 1];
    const z = elements[offset + 2];
    const length = Math.hypot(x, y, z);
    if (length >= MIN_RENDER_SCALE) continue;
    // A zero column has lost its direction. The corresponding basis axis is
    // the stable fallback; for a merely tiny column retain the authored one.
    const factor = length > 0 ? MIN_RENDER_SCALE / length : MIN_RENDER_SCALE;
    elements[offset] = length > 0 ? x * factor : column === 0 ? factor : 0;
    elements[offset + 1] = length > 0 ? y * factor : column === 1 ? factor : 0;
    elements[offset + 2] = length > 0 ? z * factor : column === 2 ? factor : 0;
  }
  return target;
}

/** The cage drawn around a marker; the shell is the shared placeholder box. */
export const MARKER_CAGE_ASSET_KEY = "marker-cage";

/**
 * The render layer the depth prepass draws.
 *
 * What that pass has to capture is the geometry a translucent surface fades
 * against, which is the solid batches and nothing else: a card that wrote its
 * own depth into that buffer would fade against itself and vanish, and the
 * grid, the axes, the navmesh and the selection outline are overlays that an
 * effect should not react to at all. Selecting by layer rather than by toggling
 * `visible` keeps the two passes independent of each other and of the toolbar,
 * which is the other thing that writes visibility.
 */
// 中文：深度预通道专用渲染层，只含实心几何体。
export const DEPTH_PREPASS_LAYER = 1;

/**
 * The render layer the sun's shadow cascades draw.
 *
 * Almost the same set as the prepass, and separate for one reason: the ground
 * plane belongs in the prepass -- the occlusion and the soft particles both
 * need it -- and must not be in the shadow map, where a flat sheet spanning the
 * whole map at a fixed height casts nothing on anything and self-shadows at
 * every grazing angle. Translucent volumes are out of both.
 */
// 中文：太阳阴影投射层（不含地面平面与半透明体）。
export const SHADOW_CASTER_LAYER = 2;

/**
 * What an item this viewer cannot draw looks like.
 *
 * A plain white box is indistinguishable from the white building blocks the
 * map is largely made of, so an unresolved item reads as a real wall in the
 * wrong place. A tinted shell inside a bright cage cannot: it is see-through,
 * it is coloured by what kind of item it is, and it still occupies exactly the
 * space the actor claims, which is the one thing the placeholder was always
 * right about.
 *
 * The categories are the cooked table's own. Anything outside them -- or an
 * ItemID the catalog does not know at all -- takes the warning colour, because
 * an item missing from the game's own table is a different problem from an item
 * this viewer merely cannot assemble.
 */
const MARKER_COLORS: Record<string, [number, number, number]> = {
  BaseAtom: [0.62, 0.68, 0.78],
  FunctionPrefab: [1, 0.66, 0.16],
  ConnectPrefab: [0.2, 0.68, 1],
  DecorationPrefab: [0.5, 0.82, 0.35],
};
const MARKER_UNKNOWN: [number, number, number] = [1, 0.28, 0.42];
/** Enough shell to read as a volume, little enough to see the map through it. */
const MARKER_SHELL_OPACITY = 0.18;
/** The cage is pushed above white so it survives the bloom-era exposure. */
const MARKER_CAGE_GAIN = 1.6;
const MARKER_CAGE_THICKNESS = 0.03;

/**
 * Draw order by blend mode.
 *
 * Every batch sits at the world origin, so three's own back-to-front sort
 * cannot separate them -- it compares object positions, and all of these are
 * the same point. Without an explicit order the glass, the air walls and the
 * additive glows interleave by whatever order the batches happened to be
 * created in, which changes with the map. Additive goes before the shapeless
 * volumes on purpose: it only ever adds to what it covers, so nothing it draws
 * over can be wrong, while the volumes write depth and have to come after
 * everything they might otherwise reject.
 */
const DRAW_ORDER: Record<AssetPart["mode"], number> = {
  opaque: 0,
  masked: 0,
  translucent: 1,
  additive: 2,
};
const SHAPELESS_DRAW_ORDER = 3;

/** Nearest first, so the depth a volume writes rejects the ones behind it. */
function sortFrontToBack(list: { z: number }[]): void {
  list.sort((a, b) => a.z - b.z);
}

function markerSurface(category: string | undefined, cage: boolean): AssetPart {
  const tint = (category && MARKER_COLORS[category]) || MARKER_UNKNOWN;
  return {
    assetKey: cage ? MARKER_CAGE_ASSET_KEY : PLACEHOLDER_ASSET_KEY,
    blocksPlacement: true,
    mode: cage ? "opaque" : "translucent",
    opacity: cage ? 1 : MARKER_SHELL_OPACITY,
    alphaTest: 0,
    twoSided: !cage,
    diffuse: "",
    normal: "",
    orm: "",
    ormPacking: "ORM",
    animation: null,
    mask: "",
    maskChannel: "r",
    maskIntensity: 1,
    maskTiling: [1, 1],
    maskOffset: [0, 0],
    maskPan: [0, 0],
    maskClamp: [false, false],
    depthFade: 0,
    flame: null,
    water: null,
    rangeFade: null,
    tint: cage ? [tint[0] * MARKER_CAGE_GAIN, tint[1] * MARKER_CAGE_GAIN, tint[2] * MARKER_CAGE_GAIN] : tint,
    unlit: true,
    characterSilhouette: false,
    uvTiling: [1, 1],
    uvPan: [0, 0],
  };
}

/** The same two-part fallback used by static and incrementally edited actors. */
export function createMarkerParts(category?: string): readonly AssetPart[] {
  return [markerSurface(category, false), markerSurface(category, true)];
}

/**
 * The unit box every actor falls back to until its asset has real geometry.
 *
 * `BatchedMesh` requires every geometry it holds to share one attribute set, and
 * the baked library carries positions, UVs and computed normals, so the box is
 * left with exactly those.
 */
export function createPlaceholderGeometry(): BufferGeometry {
  return new BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
}

/**
 * The twelve edges of that box, as solid bars.
 *
 * Real geometry rather than `LineSegments`: lines would need a second scene
 * object outside the batch, would not scale their width with the actor, and
 * would be drawn by a different material path than everything around them.
 */
export function createMarkerCageGeometry(): BufferGeometry {
  const half = MARKER_CAGE_THICKNESS / 2;
  const bars: BufferGeometry[] = [];
  for (const [x, z] of [[-0.5, -0.5], [-0.5, 0.5], [0.5, -0.5], [0.5, 0.5]] as const) {
    bars.push(new BoxGeometry(MARKER_CAGE_THICKNESS, 1, MARKER_CAGE_THICKNESS).translate(x, 0.5, z));
  }
  for (const y of [half, 1 - half]) {
    for (const z of [-0.5, 0.5]) {
      bars.push(new BoxGeometry(1 + MARKER_CAGE_THICKNESS, MARKER_CAGE_THICKNESS, MARKER_CAGE_THICKNESS).translate(0, y, z));
    }
    for (const x of [-0.5, 0.5]) {
      bars.push(new BoxGeometry(MARKER_CAGE_THICKNESS, MARKER_CAGE_THICKNESS, 1 + MARKER_CAGE_THICKNESS).translate(x, y, 0));
    }
  }
  const merged = mergeGeometries(bars);
  for (const bar of bars) bar.dispose();
  if (!merged) throw new Error("Marker cage bars could not be merged");
  return merged;
}

export interface ActorChunkRange {
  key: string;
  bounds: Box3;
}

/**
 * Grow a world box by one instance's own geometry.
 *
 * The world box of an axis-aligned local box under an affine transform is exact
 * from its centre and half-extents -- the extent taken through the absolute
 * value of the rotation -- and costs a fraction of transforming eight corners.
 * Which matters, because this runs once per instance over the whole map.
 */
function expandByInstance(target: Box3, local: Box3, matrix: Matrix4): void {
  const e = matrix.elements;
  const cx = (local.min.x + local.max.x) * 0.5;
  const cy = (local.min.y + local.max.y) * 0.5;
  const cz = (local.min.z + local.max.z) * 0.5;
  const hx = (local.max.x - local.min.x) * 0.5;
  const hy = (local.max.y - local.min.y) * 0.5;
  const hz = (local.max.z - local.min.z) * 0.5;
  const wx = e[0] * cx + e[4] * cy + e[8] * cz + e[12];
  const wy = e[1] * cx + e[5] * cy + e[9] * cz + e[13];
  const wz = e[2] * cx + e[6] * cy + e[10] * cz + e[14];
  const ex = Math.abs(e[0]) * hx + Math.abs(e[4]) * hy + Math.abs(e[8]) * hz;
  const ey = Math.abs(e[1]) * hx + Math.abs(e[5]) * hy + Math.abs(e[9]) * hz;
  const ez = Math.abs(e[2]) * hx + Math.abs(e[6]) * hy + Math.abs(e[10]) * hz;
  if (wx - ex < target.min.x) target.min.x = wx - ex;
  if (wy - ey < target.min.y) target.min.y = wy - ey;
  if (wz - ez < target.min.z) target.min.z = wz - ez;
  if (wx + ex > target.max.x) target.max.x = wx + ex;
  if (wy + ey > target.max.y) target.max.y = wy + ey;
  if (wz + ez > target.max.z) target.max.z = wz + ez;
}

interface Layer {
  mesh: BatchedMesh;
  material: ActorMaterial;
  /** Whether preview fading must retain the character mesh's self-occlusion. */
  characterSilhouette: boolean;
  /**
   * Whether a pointer can pick this layer's instances.
   *
   * False for 防御塔's range ball: it is a statement *about* the actor at its
   * centre rather than a thing in the world, and a readout the size of a
   * building will swallow every click aimed at the ground under it -- so a
   * builder cannot place a block inside the range of their own tower.
   */
  pickable: boolean;
  /** Whether this layer is physical geometry the place tool may build on. */
  blocksPlacement: boolean;
  recordIndexes: Uint32Array;
  assetKeys: string[];
  /** The first instance id each chunk contributed to this layer. */
  chunkStart: Int32Array;
  /** How many instances that was; zero for a chunk this layer draws nothing of. */
  chunkSpan: Int32Array;
  /** Which chunk each instance came from, so hiding one can respect culling. */
  chunkOf: Uint32Array;
}

interface LayerPlan {
  surface: ActorSurface;
  tileByInstanceScale: boolean;
  keys: Set<string>;
  count: number;
}

/**
 * Whether stretching an actor should repeat its surface once per world cell.
 *
 * Base atoms are authored as repeatable building material. Trigger components
 * are stretchable volumes even when their item is catalogued as a decoration:
 * glass is the important case, with diffuse, normal and packed surface detail
 * that must retain their density when a one-metre cube becomes a wall. Item 7
 * is the one stretchable plane catalogued as a function prefab. Every other
 * prefab is a complete UV-unwrapped object: multiplying those UVs by its
 * instance scale repeats arbitrary atlas regions across doors and signs.
 *
 * When the optional catalog is missing or has no row for an item, the baked
 * component name is the remaining source of that intent. Atom, trigger and
 * plane components are stretchable building surfaces; an unknown component is
 * treated as a UV-unwrapped prefab so a door cannot fall back to atlas repeats.
 */
export function tilesByInstanceScale(
  itemId: number,
  categoryByItemId: ReadonlyMap<number, string> | null,
  component?: string,
): boolean {
  if (component === "TriggerComponent") return true;
  const category = categoryByItemId?.get(itemId);
  if (category !== undefined) return category === "BaseAtom" || itemId === 7;
  return component === "AtomComponent" || component === "TriggerComponent" || component === "PlaneComponent";
}

/**
 * Every actor, batched as tightly as the materials allow.
 *
 * A `BatchedMesh` holds many distinct geometries and issues them as one
 * multi-draw, but it carries a single material -- so a single batch can only
 * ever sample one texture and blend one way. Parts are therefore grouped by
 * their whole surface, which for the target map is on the order of eighty
 * batches rather than one. That is a deliberate trade: drawing the game's own
 * materials is worth far more than the draw calls it costs, and a texture array
 * to collapse them again is a shader change that should follow a measurement,
 * not precede it.
 */
// 中文：将解码后的 actor 按表面类型合并成若干 BatchedMesh。
export class ActorBatch {
  private readonly builtins = new Map<string, BufferGeometry>([
    [PLACEHOLDER_ASSET_KEY, createPlaceholderGeometry()],
    [MARKER_CAGE_ASSET_KEY, createMarkerCageGeometry()],
  ]);
  private readonly localBounds = new Map<string, Box3>();
  private layers: Layer[] = [];
  /** `layers`' meshes minus the range readouts; see `pickableMeshes`. */
  private pickable: BatchedMesh[] = [];
  private chunks: ActorChunkRange[] = [];
  /** Exact layer bounds captured once after the batch is built. */
  private readonly builtBounds = new Box3().makeEmpty();
  /** Whole-batch translation used by cached placement previews. */
  private readonly sceneOffset = new Vector3();
  private readonly sceneOffsetMatrix = new Matrix4();
  private readonly offsetChunkBounds = new Box3();
  private instances = 0;
  private assets = 0;
  private markers = 0;
  /** Whether anything built here fades against the opaque scene's depth. */
  private fading = false;
  /** Whether a shared actor-time tick can change anything built here. */
  private animated = false;
  private readonly frustum = new Frustum();
  private readonly viewProjection = new Matrix4();
  /** Last camera used by the chunk culler; stable frames need no box walk. */
  private readonly culledViewProjection = new Matrix4();
  private cullingReady = false;
  /** Whether each chunk was inside the frustum; every chunk starts drawn. */
  private chunkVisible = new Uint8Array(0);
  /** Null draws every record; otherwise only records below this index draw. */
  private recordPrefix: number | null = null;
  /** How many of them were, as of the last `updateCulling`. */
  private visible = 0;
  /** CSR offsets by record, followed by packed `layer * 2^24 + instance` entries. */
  private recordOffsets = new Uint32Array(1);
  private recordEntries = new Uint32Array(0);
  private hidden = new Set<number>();
  constructor(private readonly scene: Scene) {}

  // 中文：构建批次：按表面 key 分组、分配顶点/索引预算，并生成分块。
  build(
    decoded: DecodedChunk[],
    partsByItemId: Map<number, AssetPart[]> | null,
    geometryByAssetKey: Map<string, BufferGeometry>,
    textureByPath: Map<string, Texture> = new Map(),
    categoryByItemId: Map<number, string> | null = null,
    /**
     * Per-actor size for the parts a Blueprint drives from a parameter.
     *
     * Null for every map with no 防御塔 in it, which keeps the inner loop
     * exactly as it was for all of them. See `partScale.ts`.
     */
    partScale: PartScaleResolver | null = null,
    excludedRecords: ReadonlySet<number> = new Set(),
  ): void {
    this.dispose();
    const geometryFor = (key: string): BufferGeometry =>
      this.builtins.get(key) ?? geometryByAssetKey.get(key)!;

    /**
     * The pieces to draw for one actor.
     *
     * An item is a prefab, so it can contribute several instances with
     * different blend modes. Anything whose geometry is missing -- unknown
     * ItemID, an item the reader flagged as incomplete, a part absent from the
     * baked library -- collapses to the marker, which is far less misleading
     * than drawing only the decorations that happened to load.
     */
    const markers = new Map<number, readonly AssetPart[]>();
    const markerFor = (itemId: number): readonly AssetPart[] => {
      const existing = markers.get(itemId);
      if (existing) return existing;
      const category = categoryByItemId?.get(itemId);
      const parts = createMarkerParts(category);
      markers.set(itemId, parts);
      return parts;
    };
    const partsFor = (itemId: number): readonly AssetPart[] => {
      const parts = partsByItemId?.get(itemId);
      if (!parts || parts.length === 0) return markerFor(itemId);
      const drawable = parts.filter((part) => geometryByAssetKey.has(part.assetKey));
      return drawable.length === parts.length ? drawable : markerFor(itemId);
    };

    // A BatchedMesh is sized up front, so every layer is planned before any is
    // allocated.
    const plans = new Map<string, LayerPlan>();
    for (const chunk of decoded) {
      for (let index = 0; index < chunk.itemIds.length; index += 1) {
        if (excludedRecords.has(chunk.recordIndexes[index])) continue;
        const itemId = chunk.itemIds[index];
        for (const part of partsFor(itemId)) {
          const tileByInstanceScale = tilesByInstanceScale(itemId, categoryByItemId, part.component);
          const key = surfaceKeyForTiling(part, tileByInstanceScale);
          const plan = plans.get(key) ?? {
            surface: part,
            tileByInstanceScale,
            keys: new Set<string>(),
            count: 0,
          };
          plan.keys.add(part.assetKey);
          plan.count += 1;
          plans.set(key, plan);
        }
      }
    }

    const layers = new Map<string, Layer>();
    const geometryIds = new Map<string, Map<string, number>>();
    const pivot = new Vector3();
    for (const [key, plan] of plans) {
      let vertexBudget = 0;
      let indexBudget = 0;
      // Spin and size act about the emitter's own centre. The particle's offset
      // is baked into its geometry, so the centre of what this batch draws is
      // the pivot -- turning a raw vertex about the origin would swing the mesh
      // around the actor instead of spinning it where it stands.
      const bounds = new Box3().makeEmpty();
      for (const assetKey of plan.keys) {
        const geometry = geometryFor(assetKey);
        vertexBudget += geometry.getAttribute("position").count;
        indexBudget += geometry.getIndex()?.count ?? 0;
        if (!geometry.boundingBox) geometry.computeBoundingBox();
        this.localBounds.set(assetKey, geometry.boundingBox!.clone());
        bounds.union(geometry.boundingBox!);
      }
      if (bounds.isEmpty()) pivot.set(0, 0, 0);
      else bounds.getCenter(pivot);
      const material = createActorMaterial(plan.surface, {
        map: textureByPath.get(plan.surface.diffuse) ?? null,
        normalMap: textureByPath.get(plan.surface.normal) ?? null,
        orm: textureByPath.get(plan.surface.orm) ?? null,
        mask: textureByPath.get(plan.surface.mask) ?? null,
      }, pivot, plan.tileByInstanceScale);
      const mesh = new BatchedMesh(plan.count, vertexBudget, indexBudget, material);
      mesh.name = `actors:${key}`;
      const blended = isBlended(plan.surface.mode) && !plan.surface.characterSilhouette;
      if (plan.surface.characterSilhouette) {
        mesh.renderOrder = DRAW_ORDER.opaque;
      } else if (isShapeless(plan.surface)) {
        mesh.renderOrder = SHAPELESS_DRAW_ORDER;
        mesh.setCustomSort(sortFrontToBack);
      } else {
        mesh.renderOrder = DRAW_ORDER[plan.surface.mode];
      }
      if (!blended) {
        mesh.layers.enable(DEPTH_PREPASS_LAYER);
        // These character markers were authored translucent and did not cast a
        // shadow. Solid colour/depth semantics should not change that intent.
        if (!plan.surface.characterSilhouette) mesh.layers.enable(SHADOW_CASTER_LAYER);
      }
      // A solid layer hands its culling to `updateCulling` and gives up three's
      // own, which is the whole point of the chunk ranges below: three tests
      // every instance in the map against the frustum on every frame, and then
      // sorts the survivors, where this tests a few dozen boxes and touches
      // nothing at all on a frame that did not cross a chunk boundary.
      //
      // A blended layer keeps both. Its instances have to reach the blend in
      // depth order, and that order is exactly what three's loop is computing;
      // it also skips whatever this has already hidden, so it still gets the
      // chunk cull, it just pays for the walk.
      if (!blended) {
        mesh.perObjectFrustumCulled = false;
        mesh.sortObjects = false;
      }
      const ids = new Map<string, number>();
      for (const assetKey of plan.keys) ids.set(assetKey, mesh.addGeometry(geometryFor(assetKey)));
      layers.set(key, {
        mesh,
        material,
        characterSilhouette: plan.surface.characterSilhouette,
        // A range readout is the one surface a pointer has to pass through.
        // `rangeFade` is what marks one, and it is part of `surfaceKey`, so a
        // readout always has a layer of its own to leave out.
        pickable: plan.surface.rangeFade === null,
        blocksPlacement: plan.surface.blocksPlacement !== false,
        recordIndexes: new Uint32Array(plan.count),
        assetKeys: new Array(plan.count),
        chunkStart: new Int32Array(decoded.length),
        chunkSpan: new Int32Array(decoded.length),
        chunkOf: new Uint32Array(plan.count),
      });
      geometryIds.set(key, ids);
      this.assets += plan.keys.size;
      if (needsSceneDepth(plan.surface)) this.fading = true;
      if (surfaceNeedsAnimation(plan.surface)) this.animated = true;
    }

    const chunks: ActorChunkRange[] = [];
    for (let chunkIndex = 0; chunkIndex < decoded.length; chunkIndex += 1) {
      const chunk = decoded[chunkIndex];
      // Built here rather than taken from the decoder, which has to estimate:
      // it works in the reader's worker, where the baked geometry is not, so it
      // sizes every actor as the placeholder box. That is the right answer for
      // the blocks and far too small for a tree or an effect card -- and a box
      // that does not contain what it stands for is a box that culls it away
      // while it is still on screen.
      const chunkBounds = new Box3().makeEmpty();
      for (let index = 0; index < chunk.recordIndexes.length; index += 1) {
        if (excludedRecords.has(chunk.recordIndexes[index])) continue;
        matrix.fromArray(chunk.matrices, index * 16);
        // The dye arrives from the decoder already linear, so it goes straight
        // in. Converting it as an sRGB display value -- which `paintFormula.ts`
        // stating its model in 0-255 bytes with "no linearisation" makes look
        // right -- overshoots badly: every saturated block came out visibly
        // darker and more saturated than the game. That formula describes the
        // *authoring* solve, which works in the space the in-game colour picker
        // uses; what the decoder writes is not that.
        color.fromArray(chunk.colors, index * 3);
        const parts = partsFor(chunk.itemIds[index]);
        // Identity, not shape: `markerFor` hands back one cached array per
        // ItemID, so this is exactly "did the item fall back to a marker".
        if (markers.get(chunk.itemIds[index]) === parts) this.markers += 1;
        for (const part of parts) {
          const tileByInstanceScale = tilesByInstanceScale(chunk.itemIds[index], categoryByItemId, part.component);
          const key = surfaceKeyForTiling(part, tileByInstanceScale);
          const layer = layers.get(key);
          const ids = geometryIds.get(key);
          if (!layer || !ids) continue;
          // Each part's relative transform is already baked into its geometry,
          // so every part of an actor shares the actor's own matrix.
          const instanceId = layer.mesh.addInstance(ids.get(part.assetKey)!);
          // A part whose component the item scales is drawn bigger or smaller
          // than it was baked. Uniform and about the actor's own origin, which
          // is where these components sit, so scaling the instance matrix is
          // the whole of it.
          const factor = partScale ? partScale(chunk.itemIds[index], chunk.recordIndexes[index], part.component) : 1;
          const local = this.localBounds.get(part.assetKey);
          const placed = factor === 1 ? matrix : scaled.copy(matrix).scale(scaleVector.setScalar(factor));
          stabilizeActorMatrix(placed);
          layer.mesh.setMatrixAt(instanceId, placed);
          layer.mesh.setColorAt(instanceId, color);
          layer.recordIndexes[instanceId] = chunk.recordIndexes[index];
          layer.assetKeys[instanceId] = part.assetKey;
          // Chunks are the outer loop, so a chunk's instances land in one
          // uninterrupted run of ids per layer -- which is what lets a chunk be
          // drawn or dropped by walking a range rather than a map.
          if (layer.chunkSpan[chunkIndex] === 0) layer.chunkStart[chunkIndex] = instanceId;
          layer.chunkSpan[chunkIndex] += 1;
          layer.chunkOf[instanceId] = chunkIndex;
          // The scaled matrix, or a tower whose ring reaches sixty metres is
          // culled by a box drawn for a ten-metre one.
          if (local && !local.isEmpty()) expandByInstance(chunkBounds, local, placed);
          this.instances += 1;
        }
      }
      // A chunk that drew nothing at all keeps the decoder's estimate, which is
      // still the right extent for the actors it holds.
      if (chunkBounds.isEmpty()) chunkBounds.setFromArray(chunk.bounds);
      chunks.push({ key: chunk.key, bounds: chunkBounds });
    }

    this.layers = [...layers.values()];
    this.buildRecordLookup();
    // Capture the same BatchedMesh bounds worldBounds used to recompute every
    // frame. Keeping Three's calculation here makes shadow fitting and camera
    // framing numerically identical while paying the O(instances) walk once.
    const builtBounds = new Box3().makeEmpty();
    for (const layer of this.layers) {
      layer.mesh.computeBoundingBox();
      if (layer.mesh.boundingBox) builtBounds.union(layer.mesh.boundingBox);
      this.scene.add(layer.mesh);
    }
    this.chunks = chunks;
    this.builtBounds.copy(builtBounds);
    // Every instance starts visible, which is what a batch is built as, so the
    // culler starts from "all drawn" and only has to publish the difference.
    this.chunkVisible = new Uint8Array(chunks.length).fill(1);
    this.visible = chunks.length;
    this.pickable = this.layers.filter((layer) => layer.pickable).map((layer) => layer.mesh);
  }

  get meshes(): BatchedMesh[] { return this.layers.map((layer) => layer.mesh); }

  /**
   * The meshes a pointer is allowed to hit.
   *
   * Everything except the range readouts, which a click has to reach through.
   * The same array identity while the batch stands, so a caller can raycast
   * against it every frame without rebuilding a list.
   */
  get pickableMeshes(): BatchedMesh[] { return this.pickable; }

  get totalChunks(): number { return this.chunks.length; }

  get instanceCount(): number { return this.instances; }

  get assetCount(): number { return this.assets; }

  /** Actors drawn as a marker because their item resolved to no geometry. */
  get markerCount(): number { return this.markers; }

  /**
   * What the batch built, per material.
   *
   * The textured count is what tells a missing or unsupported texture library
   * apart from a working one: both draw the same geometry, one of them white.
   */
  get layerCount(): number { return this.layers.length; }

  get texturedLayerCount(): number { return this.layers.reduce((count, layer) => count + (layer.material.map ? 1 : 0), 0); }

  private layerOf(mesh: BatchedMesh): Layer | undefined {
    return this.layers.find((candidate) => candidate.mesh === mesh);
  }

  /** Resolve a raycast hit back to the UGCA record it came from. */
  recordIndexAt(mesh: BatchedMesh, instanceId: number): number | undefined {
    const layer = this.layerOf(mesh);
    if (!layer || instanceId < 0 || instanceId >= layer.recordIndexes.length) return undefined;
    return layer.recordIndexes[instanceId];
  }

  /**
   * The picked asset's own bounding box, in the asset's local space.
   *
   * Selection highlighting and focus framing have to follow the geometry that
   * is actually drawn: a unit box around a tree or a sloped tile is visibly
   * wrong now that assets are no longer all cubes.
   */
  localBoundsAt(mesh: BatchedMesh, instanceId: number): Box3 | null {
    const key = this.layerOf(mesh)?.assetKeys[instanceId];
    return key === undefined ? null : this.localBounds.get(key) ?? null;
  }

  matrixAt(mesh: BatchedMesh, instanceId: number, target: Matrix4): Matrix4 | null {
    const layer = this.layerOf(mesh);
    if (!layer || instanceId < 0 || instanceId >= layer.recordIndexes.length) return null;
    layer.mesh.getMatrixAt(instanceId, target);
    target.premultiply(this.sceneOffsetMatrix);
    return target;
  }

  /** The world-space extent of everything drawn, or null when nothing is. */
  worldBounds(): Box3 | null {
    // Return a copy so callers cannot corrupt the cache shared by shadow fitting
    // and camera framing.
    return this.builtBounds.isEmpty() ? null : this.builtBounds.clone().translate(this.sceneOffset);
  }

  /** Move the complete batch without rewriting any per-instance matrices. */
  setSceneOffset(offset: readonly [number, number, number]): void {
    const [x, y, z] = offset;
    if (this.sceneOffset.x === x && this.sceneOffset.y === y && this.sceneOffset.z === z) return;
    this.sceneOffset.set(x, y, z);
    this.sceneOffsetMatrix.makeTranslation(x, y, z);
    for (const layer of this.layers) {
      layer.mesh.position.copy(this.sceneOffset);
      layer.mesh.updateMatrixWorld(true);
    }
    this.cullingReady = false;
  }

  /**
   * Draw only the chunks the camera can see.
   *
   * This replaces the per-instance frustum cull three does for a `BatchedMesh`,
   * which is a walk over every instance in the map on every frame -- reading a
   * matrix, transforming a bounding sphere and testing six planes apiece, then
   * sorting whatever survived. On a large map that is the frame: measured
   * against a batch shaped like the sample one it is upwards of twenty
   * milliseconds, which is most of the budget spent deciding what to draw
   * rather than drawing it, and it is why the GPU sits idle while the frame
   * rate falls.
   *
   * The chunks the reader already grouped the map into are the answer. There
   * are a few dozen of them, they are tested here instead, and because a
   * chunk's instances form one run of ids per layer, a chunk that changes its
   * mind costs one pass over that run. A frame that does not cross a chunk
   * boundary costs the box tests and nothing else -- and three's own loop,
   * which now has neither culling nor sorting left to do, returns immediately.
   *
   * Coarser than per instance, deliberately. A chunk is 32 cells across, so the
   * batch draws some geometry just outside the frustum; that costs a vertex
   * shader and a clip, which is the cheap half of the machine and the half that
   * currently has nothing to do.
   */
  // 中文：逐分块做视锥剔除；仅在相机变化时重新测试。
  updateCulling(camera: { projectionMatrix: Matrix4; matrixWorldInverse: Matrix4 }): void {
    if (this.chunks.length === 0) return;
    this.viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    if (this.cullingReady && this.culledViewProjection.equals(this.viewProjection)) return;
    this.culledViewProjection.copy(this.viewProjection);
    this.cullingReady = true;
    this.frustum.setFromProjectionMatrix(this.viewProjection);
    let visible = 0;
    for (let chunkIndex = 0; chunkIndex < this.chunks.length; chunkIndex += 1) {
      const inside = this.frustum.intersectsBox(
        this.offsetChunkBounds.copy(this.chunks[chunkIndex].bounds).translate(this.sceneOffset),
      );
      if (inside) visible += 1;
      if (inside === (this.chunkVisible[chunkIndex] === 1)) continue;
      this.chunkVisible[chunkIndex] = inside ? 1 : 0;
      for (const layer of this.layers) this.applyChunk(layer, chunkIndex);
    }
    this.visible = visible;
  }

  /** Publish one chunk's decision to one layer, without losing what is hidden. */
  private applyChunk(layer: Layer, chunkIndex: number): void {
    const span = layer.chunkSpan[chunkIndex];
    if (span === 0) return;
    const start = layer.chunkStart[chunkIndex];
    const visible = this.chunkVisible[chunkIndex] === 1;
    for (let instanceId = start; instanceId < start + span; instanceId += 1) {
      const record = layer.recordIndexes[instanceId];
      layer.mesh.setVisibleAt(instanceId, visible && this.inRecordPrefix(record) && !this.hidden.has(record));
    }
  }

  private inRecordPrefix(record: number): boolean {
    return this.recordPrefix === null || record < this.recordPrefix;
  }

  /**
   * Chunks inside the frustum as of the last `updateCulling`, for the readout.
   *
   * Zero while the actors are switched off, because none of them is being drawn
   * whatever the frustum thinks.
   */
  get visibleChunkCount(): number {
    return this.layers.some((layer) => layer.mesh.visible) ? this.visible : 0;
  }

  setVisible(value: boolean): void {
    for (const layer of this.layers) layer.mesh.visible = value;
  }

  /** Show every record, or only the leading records that remain meaningful. */
  showRecordPrefix(count: number | null): void {
    const next = count === null ? null : Math.max(0, Math.floor(count));
    if (this.recordPrefix === next) return;
    this.recordPrefix = next;
    for (const layer of this.layers) {
      layer.mesh.visible = this.recordPrefix === null || this.recordPrefix > 0;
      for (let instanceId = 0; instanceId < layer.recordIndexes.length; instanceId += 1) {
        const record = layer.recordIndexes[instanceId];
        const visible = this.inRecordPrefix(record) && !this.hidden.has(record);
        layer.mesh.setVisibleAt(instanceId, visible && this.chunkVisible[layer.chunkOf[instanceId]] === 1);
      }
    }
  }

  /* ---------------------------------------------------------------------- *
   * Editing
   * ---------------------------------------------------------------------- */

  /**
   * Where each record's instances ended up, packed as `layer * 2^24 + instance`.
   *
   * An actor becomes one instance per part, in whichever layers its surfaces
   * landed, and hiding it means finding all of them. The two typed arrays form a
   * compressed sparse row table: record N owns entries in
   * `[recordOffsets[N], recordOffsets[N + 1])`.
   *
   * Built with the batch so the first edit never has to walk every instance and
   * allocate hundreds of thousands of Map entries while the pointer is down.
   */
  private buildRecordLookup(): void {
    let maxRecord = -1;
    let entryCount = 0;
    this.layers.forEach((layer, layerIndex) => {
      if (layerIndex >= MAX_PACKED_LAYERS) throw new Error("Actor batch has too many material layers for its record lookup");
      entryCount += layer.recordIndexes.length;
      for (let instanceId = 0; instanceId < layer.recordIndexes.length; instanceId += 1) {
        if (instanceId >= RECORD_INSTANCE_STRIDE) throw new Error("Actor batch layer has too many instances for its record lookup");
        maxRecord = Math.max(maxRecord, layer.recordIndexes[instanceId]);
      }
    });
    if (entryCount === 0) {
      this.recordOffsets = new Uint32Array(1);
      this.recordEntries = new Uint32Array(0);
      return;
    }

    const offsets = new Uint32Array(maxRecord + 2);
    for (const layer of this.layers) {
      for (const record of layer.recordIndexes) offsets[record + 1] += 1;
    }
    for (let index = 1; index < offsets.length; index += 1) offsets[index] += offsets[index - 1];

    const entries = new Uint32Array(entryCount);
    const writeHeads = offsets.slice(0, -1);
    this.layers.forEach((layer, layerIndex) => {
      for (let instanceId = 0; instanceId < layer.recordIndexes.length; instanceId += 1) {
        const record = layer.recordIndexes[instanceId];
        entries[writeHeads[record]++] = layerIndex * RECORD_INSTANCE_STRIDE + instanceId;
      }
    });
    this.recordOffsets = offsets;
    this.recordEntries = entries;
  }

  private setRecordVisible(record: number, visible: boolean): void {
    if (!Number.isInteger(record) || record < 0 || record + 1 >= this.recordOffsets.length) return;
    const end = this.recordOffsets[record + 1];
    for (let index = this.recordOffsets[record]; index < end; index += 1) {
      const packed = this.recordEntries[index];
      const layer = this.layers[Math.floor(packed / RECORD_INSTANCE_STRIDE)];
      if (!layer) continue;
      const instanceId = packed % RECORD_INSTANCE_STRIDE;
      // Showing a record again restores it to whatever the culler had decided
      // about its chunk rather than to visible outright: dropping a selection
      // behind the camera should not bring the chunk it stands in back with it.
      layer.mesh.setVisibleAt(
        instanceId,
        visible && this.inRecordPrefix(record) && this.chunkVisible[layer.chunkOf[instanceId]] === 1,
      );
    }
  }

  /**
   * Draw everything except these records.
   *
   * The editor's overlay redraws an actor the moment it is touched, so the base
   * batch has to stop drawing the original -- otherwise a moved block leaves a
   * copy behind. Only the difference is applied, so dragging a selection costs
   * a handful of `setVisibleAt` calls rather than a walk over the whole map.
   */
  // 中文：隐藏指定记录集合（编辑删除后的可见性差分）。
  setHiddenRecords(records: Iterable<number>): void {
    const next = new Set(records);
    const show: number[] = [];
    const hide: number[] = [];
    for (const record of this.hidden) if (!next.has(record)) show.push(record);
    for (const record of next) if (!this.hidden.has(record)) hide.push(record);
    this.applyHiddenDiff(hide, show);
  }

  /**
   * The world-space extent of one record's instances.
   *
   * An actor is a prefab, so its outline is the union of every part it drew,
   * each in its own layer with its own geometry bounds. Returns false when the
   * record drew nothing, which is what an id from another batch looks like.
   */
  worldBoundsOf(record: number, target: Box3): boolean {
    if (!Number.isInteger(record) || record < 0 || record + 1 >= this.recordOffsets.length) return false;
    const end = this.recordOffsets[record + 1];
    if (this.recordOffsets[record] === end) return false;
    target.makeEmpty();
    for (let index = this.recordOffsets[record]; index < end; index += 1) {
      const value = this.recordEntries[index];
      const layer = this.layers[Math.floor(value / RECORD_INSTANCE_STRIDE)];
      if (!layer) continue;
      const instanceId = value % RECORD_INSTANCE_STRIDE;
      const local = this.localBounds.get(layer.assetKeys[instanceId]);
      if (!local || local.isEmpty()) continue;
      layer.mesh.getMatrixAt(instanceId, boundsMatrix);
      boundsMatrix.premultiply(this.sceneOffsetMatrix);
      target.union(boundsBox.copy(local).applyMatrix4(boundsMatrix));
    }
    return !target.isEmpty();
  }

  /**
   * The physical extent a placement ray may build against.
   *
   * Unlike `worldBoundsOf`, this deliberately omits particle/effect layers.
   * They still contribute to framing, selection, culling, and rendering; only
   * the place tool is allowed to pass through them.
   */
  placementBoundsOf(record: number, target: Box3): boolean {
    if (!Number.isInteger(record) || record < 0 || record + 1 >= this.recordOffsets.length) return false;
    const end = this.recordOffsets[record + 1];
    if (this.recordOffsets[record] === end) return false;
    target.makeEmpty();
    for (let index = this.recordOffsets[record]; index < end; index += 1) {
      const value = this.recordEntries[index];
      const layer = this.layers[Math.floor(value / RECORD_INSTANCE_STRIDE)];
      if (!layer?.blocksPlacement) continue;
      const instanceId = value % RECORD_INSTANCE_STRIDE;
      const local = this.localBounds.get(layer.assetKeys[instanceId]);
      if (!local || local.isEmpty()) continue;
      layer.mesh.getMatrixAt(instanceId, boundsMatrix);
      boundsMatrix.premultiply(this.sceneOffsetMatrix);
      target.union(boundsBox.copy(local).applyMatrix4(boundsMatrix));
    }
    return !target.isEmpty();
  }

  /**
   * Fade everything this batch draws, for a placement preview.
   *
   * Safe to mutate in place because these materials were created by this batch
   * and are shared with nothing else. Depth writing goes with the opacity: a
   * ghost that occludes the block it is about to sit on is worse than no ghost.
   */
  makePreview(opacity: number): void {
    for (const layer of this.layers) {
      applyPreviewOpacity(layer.material, opacity, layer.characterSilhouette);
      layer.mesh.renderOrder = SHAPELESS_DRAW_ORDER + 1;
      layer.mesh.layers.disable(DEPTH_PREPASS_LAYER);
      layer.mesh.layers.disable(SHADOW_CASTER_LAYER);
    }
  }

  /** Apply an already-computed visibility delta without comparing whole sets. */
  applyHiddenDiff(hide: Iterable<number>, show: Iterable<number>): void {
    for (const record of show) {
      if (!this.hidden.delete(record)) continue;
      this.setRecordVisible(record, true);
    }
    // Hide last so malformed overlapping inputs cannot expose a source actor
    // that its overlay still owns.
    for (const record of hide) {
      if (this.hidden.has(record)) continue;
      this.hidden.add(record);
      this.setRecordVisible(record, false);
    }
  }

  /** Whether anything built here fades against the opaque scene's depth. */
  get needsSceneDepth(): boolean { return this.fading; }

  /** Whether advancing the shared material clock changes this batch. */
  get needsAnimation(): boolean { return this.animated; }

  dispose(): void {
    for (const layer of this.layers) {
      this.scene.remove(layer.mesh);
      layer.mesh.dispose();
      layer.material.dispose();
    }
    this.layers = [];
    this.pickable = [];
    this.chunks = [];
    this.cullingReady = false;
    this.builtBounds.makeEmpty();
    this.sceneOffset.set(0, 0, 0);
    this.sceneOffsetMatrix.identity();
    this.chunkVisible = new Uint8Array(0);
    this.recordPrefix = null;
    this.visible = 0;
    this.localBounds.clear();
    this.instances = 0;
    this.assets = 0;
    this.markers = 0;
    this.fading = false;
    this.animated = false;
    // Instance ids belong to the layers that just went away, so both the map
    // and the set of records it was hiding are meaningless now.
    this.recordOffsets = new Uint32Array(1);
    this.recordEntries = new Uint32Array(0);
    this.hidden = new Set();
  }

  disposeResources(): void {
    this.dispose();
    for (const geometry of this.builtins.values()) geometry.dispose();
    this.builtins.clear();
  }
}
