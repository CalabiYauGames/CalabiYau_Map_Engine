import { BatchedMesh, Box3, BoxGeometry, BufferGeometry, Color, Frustum, Matrix4, Scene, Vector3, type Texture } from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { PLACEHOLDER_ASSET_KEY, type AssetPart } from "../../api/loadAssetMap";
import type { DecodedChunk } from "../../workers/sceneDecoder.types";
import {
  createActorMaterial,
  isBlended,
  isShapeless,
  needsSceneDepth,
  surfaceKey,
  type ActorMaterial,
  type ActorSurface,
} from "./ActorMaterial";

const matrix = new Matrix4();
const color = new Color();
/** Scratch for `worldBoundsOf`, which the editor calls once per selected actor. */
const boundsMatrix = new Matrix4();
const boundsBox = new Box3();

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
export const DEPTH_PREPASS_LAYER = 1;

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
    tint: cage ? [tint[0] * MARKER_CAGE_GAIN, tint[1] * MARKER_CAGE_GAIN, tint[2] * MARKER_CAGE_GAIN] : tint,
    unlit: true,
    uvTiling: [1, 1],
    uvPan: [0, 0],
  };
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

interface Layer {
  mesh: BatchedMesh;
  material: ActorMaterial;
  recordIndexes: Uint32Array;
  assetKeys: string[];
}

interface LayerPlan {
  surface: ActorSurface;
  keys: Set<string>;
  count: number;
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
export class ActorBatch {
  private readonly builtins = new Map<string, BufferGeometry>([
    [PLACEHOLDER_ASSET_KEY, createPlaceholderGeometry()],
    [MARKER_CAGE_ASSET_KEY, createMarkerCageGeometry()],
  ]);
  private readonly localBounds = new Map<string, Box3>();
  private layers: Layer[] = [];
  private chunks: ActorChunkRange[] = [];
  private instances = 0;
  private assets = 0;
  private markers = 0;
  /** Whether anything built here fades against the opaque scene's depth. */
  private fading = false;
  private readonly frustum = new Frustum();
  private readonly viewProjection = new Matrix4();

  constructor(private readonly scene: Scene) {}

  build(
    decoded: DecodedChunk[],
    partsByItemId: Map<number, AssetPart[]> | null,
    geometryByAssetKey: Map<string, BufferGeometry>,
    textureByPath: Map<string, Texture> = new Map(),
    categoryByItemId: Map<number, string> | null = null,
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
      const parts = [markerSurface(category, false), markerSurface(category, true)];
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
      for (const itemId of chunk.itemIds) {
        for (const part of partsFor(itemId)) {
          const key = surfaceKey(part);
          const plan = plans.get(key) ?? { surface: part, keys: new Set<string>(), count: 0 };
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
      }, pivot);
      const mesh = new BatchedMesh(plan.count, vertexBudget, indexBudget, material);
      mesh.name = `actors:${key}`;
      if (isShapeless(plan.surface)) {
        mesh.renderOrder = SHAPELESS_DRAW_ORDER;
        mesh.setCustomSort(sortFrontToBack);
      } else {
        mesh.renderOrder = DRAW_ORDER[plan.surface.mode];
      }
      if (!isBlended(plan.surface.mode)) mesh.layers.enable(DEPTH_PREPASS_LAYER);
      const ids = new Map<string, number>();
      for (const assetKey of plan.keys) ids.set(assetKey, mesh.addGeometry(geometryFor(assetKey)));
      layers.set(key, {
        mesh,
        material,
        recordIndexes: new Uint32Array(plan.count),
        assetKeys: new Array(plan.count),
      });
      geometryIds.set(key, ids);
      this.assets += plan.keys.size;
      if (needsSceneDepth(plan.surface)) this.fading = true;
    }

    const chunks: ActorChunkRange[] = [];
    for (const chunk of decoded) {
      for (let index = 0; index < chunk.recordIndexes.length; index += 1) {
        matrix.fromArray(chunk.matrices, index * 16);
        color.fromArray(chunk.colors, index * 3);
        const parts = partsFor(chunk.itemIds[index]);
        // Identity, not shape: `markerFor` hands back one cached array per
        // ItemID, so this is exactly "did the item fall back to a marker".
        if (markers.get(chunk.itemIds[index]) === parts) this.markers += 1;
        for (const part of parts) {
          const key = surfaceKey(part);
          const layer = layers.get(key);
          const ids = geometryIds.get(key);
          if (!layer || !ids) continue;
          // Each part's relative transform is already baked into its geometry,
          // so every part of an actor shares the actor's own matrix.
          const instanceId = layer.mesh.addInstance(ids.get(part.assetKey)!);
          layer.mesh.setMatrixAt(instanceId, matrix);
          layer.mesh.setColorAt(instanceId, color);
          layer.recordIndexes[instanceId] = chunk.recordIndexes[index];
          layer.assetKeys[instanceId] = part.assetKey;
          this.instances += 1;
        }
      }
      const [minX, minY, minZ, maxX, maxY, maxZ] = chunk.bounds;
      chunks.push({ key: chunk.key, bounds: new Box3().setFromArray([minX, minY, minZ, maxX, maxY, maxZ]) });
    }

    this.layers = [...layers.values()];
    for (const layer of this.layers) this.scene.add(layer.mesh);
    this.chunks = chunks;
  }

  get meshes(): BatchedMesh[] { return this.layers.map((layer) => layer.mesh); }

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
    return target;
  }

  /** The world-space extent of everything drawn, or null when nothing is. */
  worldBounds(): Box3 | null {
    const total = new Box3().makeEmpty();
    for (const layer of this.layers) {
      layer.mesh.computeBoundingBox();
      if (layer.mesh.boundingBox) total.union(layer.mesh.boundingBox);
    }
    return total.isEmpty() ? null : total;
  }

  /**
   * Count chunks intersecting the frustum.
   *
   * `BatchedMesh` culls per instance internally and reports nothing per chunk,
   * so the status bar's chunk metric is recomputed here. It runs on the metrics
   * tick rather than per frame, over a few dozen boxes.
   */
  visibleChunks(camera: { projectionMatrix: Matrix4; matrixWorldInverse: Matrix4 }): number {
    if (!this.layers.some((layer) => layer.mesh.visible)) return 0;
    this.viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.viewProjection);
    return this.chunks.reduce((count, chunk) => count + (this.frustum.intersectsBox(chunk.bounds) ? 1 : 0), 0);
  }

  setVisible(value: boolean): void {
    for (const layer of this.layers) layer.mesh.visible = value;
  }

  /* ---------------------------------------------------------------------- *
   * Editing
   * ---------------------------------------------------------------------- */

  /**
   * Where each record's instances ended up, packed as `layer * 2^24 + instance`.
   *
   * An actor becomes one instance per part, in whichever layers its surfaces
   * landed, and hiding it means finding all of them. Built on first use rather
   * than during `build`, because the viewer never asks: on the sample map this
   * is a hundred and eighty thousand entries that only an edit session needs.
   */
  private recordLookup: Map<number, number[]> | null = null;
  private hidden = new Set<number>();

  private lookup(): Map<number, number[]> {
    if (this.recordLookup) return this.recordLookup;
    const lookup = new Map<number, number[]>();
    this.layers.forEach((layer, layerIndex) => {
      for (let instanceId = 0; instanceId < layer.recordIndexes.length; instanceId += 1) {
        const record = layer.recordIndexes[instanceId];
        const packed = layerIndex * 0x1000000 + instanceId;
        const existing = lookup.get(record);
        if (existing) existing.push(packed);
        else lookup.set(record, [packed]);
      }
    });
    this.recordLookup = lookup;
    return lookup;
  }

  private setRecordVisible(record: number, visible: boolean): void {
    for (const packed of this.lookup().get(record) ?? []) {
      const layer = this.layers[Math.floor(packed / 0x1000000)];
      layer?.mesh.setVisibleAt(packed % 0x1000000, visible);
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
  setHiddenRecords(records: Iterable<number>): void {
    const next = new Set(records);
    for (const record of this.hidden) if (!next.has(record)) this.setRecordVisible(record, true);
    for (const record of next) if (!this.hidden.has(record)) this.setRecordVisible(record, false);
    this.hidden = next;
  }

  /**
   * The world-space extent of one record's instances.
   *
   * An actor is a prefab, so its outline is the union of every part it drew,
   * each in its own layer with its own geometry bounds. Returns false when the
   * record drew nothing, which is what an id from another batch looks like.
   */
  worldBoundsOf(record: number, target: Box3): boolean {
    const packed = this.lookup().get(record);
    if (!packed) return false;
    target.makeEmpty();
    for (const value of packed) {
      const layer = this.layers[Math.floor(value / 0x1000000)];
      if (!layer) continue;
      const instanceId = value % 0x1000000;
      const local = this.localBounds.get(layer.assetKeys[instanceId]);
      if (!local || local.isEmpty()) continue;
      layer.mesh.getMatrixAt(instanceId, boundsMatrix);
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
      layer.material.transparent = true;
      layer.material.opacity = layer.material.opacity * opacity;
      layer.material.depthWrite = false;
      layer.mesh.renderOrder = SHAPELESS_DRAW_ORDER + 1;
      layer.mesh.layers.disable(DEPTH_PREPASS_LAYER);
      layer.material.needsUpdate = true;
    }
  }

  /** Whether anything built here fades against the opaque scene's depth. */
  get needsSceneDepth(): boolean { return this.fading; }

  dispose(): void {
    for (const layer of this.layers) {
      this.scene.remove(layer.mesh);
      layer.mesh.dispose();
      layer.material.dispose();
    }
    this.layers = [];
    this.chunks = [];
    this.localBounds.clear();
    this.instances = 0;
    this.assets = 0;
    this.markers = 0;
    this.fading = false;
    // Instance ids belong to the layers that just went away, so both the map
    // and the set of records it was hiding are meaningless now.
    this.recordLookup = null;
    this.hidden = new Set();
  }

  disposeResources(): void {
    this.dispose();
    for (const geometry of this.builtins.values()) geometry.dispose();
    this.builtins.clear();
  }
}
