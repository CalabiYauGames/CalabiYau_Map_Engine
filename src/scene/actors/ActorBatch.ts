import { BatchedMesh, Box3, BoxGeometry, BufferGeometry, Color, Frustum, Matrix4, MeshLambertMaterial, Scene, type Texture } from "three";
import { PLACEHOLDER_ASSET_KEY, type AssetPart } from "../../api/loadAssetMap";
import type { DecodedChunk } from "../../workers/sceneDecoder.types";
import { createPlaceholderMaterial, createTranslucentMaterial } from "./PlaceholderMaterial";

const matrix = new Matrix4();
const color = new Color();
const PLACEHOLDER_PARTS: readonly AssetPart[] = [
  { assetKey: PLACEHOLDER_ASSET_KEY, translucent: false, diffuse: "" },
];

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

export interface ActorChunkRange {
  key: string;
  bounds: Box3;
}

interface Layer {
  mesh: BatchedMesh;
  material: MeshLambertMaterial;
  recordIndexes: Uint32Array;
  assetKeys: string[];
}

interface LayerPlan {
  translucent: boolean;
  diffuse: string;
  keys: Set<string>;
  count: number;
}

/** Which batch a part belongs in: one per texture, per blend mode. */
function layerKey(part: AssetPart): string {
  return `${part.translucent ? "t" : "o"}|${part.diffuse}`;
}

/**
 * Every actor, batched as tightly as the materials allow.
 *
 * A `BatchedMesh` holds many distinct geometries and issues them as one
 * multi-draw, but it carries a single material -- so a single batch can only
 * ever sample one texture. Parts are therefore grouped by (diffuse, blend mode),
 * which for the target map is on the order of seventy batches rather than one.
 * That is a deliberate trade: sampling the game's own textures is worth far more
 * than the draw calls it costs, and a texture array to collapse them again is a
 * shader change that should follow a measurement, not precede it.
 */
export class ActorBatch {
  private readonly placeholder = createPlaceholderGeometry();
  private readonly localBounds = new Map<string, Box3>();
  private layers: Layer[] = [];
  private chunks: ActorChunkRange[] = [];
  private instances = 0;
  private assets = 0;
  private readonly frustum = new Frustum();
  private readonly viewProjection = new Matrix4();

  constructor(private readonly scene: Scene) {}

  build(
    decoded: DecodedChunk[],
    partsByItemId: Map<number, AssetPart[]> | null,
    geometryByAssetKey: Map<string, BufferGeometry>,
    textureByPath: Map<string, Texture> = new Map(),
  ): void {
    this.dispose();
    const geometryFor = (key: string): BufferGeometry =>
      key === PLACEHOLDER_ASSET_KEY ? this.placeholder : geometryByAssetKey.get(key)!;

    /**
     * The pieces to draw for one actor.
     *
     * An item is a prefab, so it can contribute several instances with
     * different blend modes. Anything whose geometry is missing -- unknown
     * ItemID, an item the reader flagged as incomplete, a part absent from the
     * baked library -- collapses to one placeholder box, which is far less
     * misleading than drawing only the decorations that happened to load.
     */
    const partsFor = (itemId: number): readonly AssetPart[] => {
      const parts = partsByItemId?.get(itemId);
      if (!parts || parts.length === 0) return PLACEHOLDER_PARTS;
      const drawable = parts.filter((part) => geometryByAssetKey.has(part.assetKey));
      return drawable.length === parts.length ? drawable : PLACEHOLDER_PARTS;
    };

    // A BatchedMesh is sized up front, so every layer is planned before any is
    // allocated.
    const plans = new Map<string, LayerPlan>();
    for (const chunk of decoded) {
      for (const itemId of chunk.itemIds) {
        for (const part of partsFor(itemId)) {
          const key = layerKey(part);
          const plan = plans.get(key) ?? { translucent: part.translucent, diffuse: part.diffuse, keys: new Set<string>(), count: 0 };
          plan.keys.add(part.assetKey);
          plan.count += 1;
          plans.set(key, plan);
        }
      }
    }

    const layers = new Map<string, Layer>();
    const geometryIds = new Map<string, Map<string, number>>();
    for (const [key, plan] of plans) {
      let vertexBudget = 0;
      let indexBudget = 0;
      for (const assetKey of plan.keys) {
        const geometry = geometryFor(assetKey);
        vertexBudget += geometry.getAttribute("position").count;
        indexBudget += geometry.getIndex()?.count ?? 0;
        if (!geometry.boundingBox) geometry.computeBoundingBox();
        this.localBounds.set(assetKey, geometry.boundingBox!.clone());
      }
      const map = textureByPath.get(plan.diffuse) ?? null;
      const material = plan.translucent ? createTranslucentMaterial(map) : createPlaceholderMaterial(map);
      const mesh = new BatchedMesh(plan.count, vertexBudget, indexBudget, material);
      mesh.name = `actors:${key}`;
      mesh.renderOrder = plan.translucent ? 1 : 0;
      const ids = new Map<string, number>();
      for (const assetKey of plan.keys) ids.set(assetKey, mesh.addGeometry(geometryFor(assetKey)));
      layers.set(key, { mesh, material, recordIndexes: new Uint32Array(plan.count), assetKeys: new Array(plan.count) });
      geometryIds.set(key, ids);
      this.assets += plan.keys.size;
    }

    const chunks: ActorChunkRange[] = [];
    for (const chunk of decoded) {
      for (let index = 0; index < chunk.recordIndexes.length; index += 1) {
        matrix.fromArray(chunk.matrices, index * 16);
        color.fromArray(chunk.colors, index * 3);
        for (const part of partsFor(chunk.itemIds[index])) {
          const key = layerKey(part);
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
  }

  disposeResources(): void {
    this.dispose();
    this.placeholder.dispose();
  }
}
