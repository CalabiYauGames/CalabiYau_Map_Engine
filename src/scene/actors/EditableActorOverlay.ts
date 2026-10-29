// 中文：可编辑 actor 的增量覆盖层——用分页 BatchedMesh 支持稳定槽位更新。
import {
  BatchedMesh,
  Box3,
  Color,
  Frustum,
  Matrix4,
  Quaternion,
  Scene,
  Vector3,
  type BufferGeometry,
} from "three";
import type { AssetLookup, AssetPart } from "../../api/loadAssetMap";
import type { ItemLookup } from "../../api/loadItemCatalog";
import type { MeshLibrary } from "../../api/loadMeshLibrary";
import type { TextureLibrary } from "../../api/loadTextureLibrary";
import { scenePlacement, type EditorActor } from "../../editor/actors";
import { ACTOR_CHUNK_CELL_SIZE } from "../../workers/decodeActors";
import {
  createActorMaterial,
  isBlended,
  isShapeless,
  needsAnimation as surfaceNeedsAnimation,
  needsSceneDepth,
  surfaceKeyForTiling,
  type ActorMaterial,
} from "./ActorMaterial";
import {
  createMarkerCageGeometry,
  createMarkerParts,
  createPlaceholderGeometry,
  DEPTH_PREPASS_LAYER,
  MARKER_CAGE_ASSET_KEY,
  SHADOW_CASTER_LAYER,
  stabilizeActorMatrix,
  tilesByInstanceScale,
  zeroScaleGlassDisplayMatrix,
} from "./ActorBatch";
import { partScaleOf, partScaleRuleOf, partScales, type PartScaleRule } from "./partScale";

const DEFAULT_PAGE_CAPACITY = 256;
const PAGE_KEY_SEPARATOR = "\u0000";

const DRAW_ORDER: Record<AssetPart["mode"], number> = {
  opaque: 0,
  masked: 0,
  translucent: 1,
  additive: 2,
};
const SHAPELESS_DRAW_ORDER = 3;

const position = new Vector3();
const scale = new Vector3();
const quaternion = new Quaternion();
const uniformScale = new Vector3();
const white = new Color(1, 1, 1);
const AIR_WALL_GLASS_ITEM_ID = 63;

function sortFrontToBack(list: { z: number }[]): void {
  list.sort((a, b) => a.z - b.z);
}

export interface EditableActorOverlayResources {
  assets: AssetLookup | null;
  library: MeshLibrary | null;
  textures: TextureLibrary | null;
  catalog: ItemLookup | null;
}

export interface EditableActorOverlayOptions {
  pageCapacity?: number;
  chunkSize?: number;
}

interface ResolvedPart {
  groupKey: string;
  chunkKey: string;
  surfaceKey: string;
  surface: AssetPart;
  geometry: BufferGeometry;
  localBounds: Box3;
  matrix: Matrix4;
  worldBounds: Box3;
  color: Color;
  tileByInstanceScale: boolean;
}

interface PageSlot {
  actorId: number;
  worldBounds: Box3;
}

interface PageGroup {
  key: string;
  chunkKey: string;
  surfaceKey: string;
  surface: AssetPart;
  geometry: BufferGeometry;
  localBounds: Box3;
  material: ActorMaterial;
  pages: Page[];
  nextPage: number;
}

interface Page {
  group: PageGroup;
  mesh: BatchedMesh;
  geometryId: number;
  slots: Array<PageSlot | null>;
  active: number;
  bounds: Box3;
  inside: boolean;
  pickable: boolean;
}

interface SlotRef {
  groupKey: string;
  page: Page;
  instanceId: number;
}

interface ActorEntry {
  actor: EditorActor;
  slots: SlotRef[];
}

/**
 * Incremental rendering for edited actors.
 *
 * A page owns one fixed geometry and one material inside one spatial chunk.
 * Ordinary transform, parameter and dye edits therefore update stable instance
 * slots; a slot migrates only when the actor crosses a chunk or changes the
 * surface/asset it resolves to. Deleted slots are returned to BatchedMesh's
 * free list and reused before a page grows.
 */
// 中文：编辑态 actor 渲染：按页/分块管理实例槽位，避免编辑时重建整批。
export class EditableActorOverlay {
  private readonly builtins = new Map<string, BufferGeometry>([
    ["", createPlaceholderGeometry()],
    [MARKER_CAGE_ASSET_KEY, createMarkerCageGeometry()],
  ]);
  private readonly localBounds = new Map<string, Box3>();
  private readonly markerParts = new Map<number, readonly AssetPart[]>();
  private readonly scaleRules = new Map<number, PartScaleRule | null>();
  private readonly categoryByItemId: ReadonlyMap<number, string> | null;
  private readonly groups = new Map<string, PageGroup>();
  private readonly materialByKey = new Map<string, ActorMaterial>();
  private readonly pageByMesh = new Map<BatchedMesh, Page>();
  private readonly pages: Page[] = [];
  private readonly pickable: BatchedMesh[] = [];
  private readonly actors = new Map<number, ActorEntry>();
  private readonly frustum = new Frustum();
  private readonly viewProjection = new Matrix4();
  /** Last camera fully applied to all pages. */
  private readonly culledViewProjection = new Matrix4();
  private readonly pageCapacity: number;
  private readonly chunkSize: number;
  private shown = true;
  private zeroScaleGlassVisible = true;
  private frustumReady = false;
  private disposed = false;

  constructor(
    private readonly scene: Scene,
    private readonly resources: EditableActorOverlayResources,
    options: EditableActorOverlayOptions = {},
  ) {
    this.pageCapacity = Math.max(1, Math.floor(options.pageCapacity ?? DEFAULT_PAGE_CAPACITY));
    this.chunkSize = Number.isFinite(options.chunkSize) && (options.chunkSize ?? 0) > 0
      ? Number(options.chunkSize)
      : ACTOR_CHUNK_CELL_SIZE;
    this.categoryByItemId = resources.catalog
      ? new Map([...resources.catalog.byId].map(([id, item]) => [id, item.category]))
      : null;
  }

  private assertActive(): void {
    if (this.disposed) throw new Error("Editable actor overlay has been disposed");
  }

  private geometryFor(assetKey: string): BufferGeometry | null {
    return this.builtins.get(assetKey) ?? this.resources.library?.geometryByAssetKey.get(assetKey) ?? null;
  }

  private partsFor(actor: EditorActor): readonly AssetPart[] {
    const parts = this.resources.assets?.partsByItemId.get(actor.itemId);
    if (parts && parts.length > 0 && parts.every((part) => this.geometryFor(part.assetKey) !== null)) return parts;
    const existing = this.markerParts.get(actor.itemId);
    if (existing) return existing;
    const category = this.resources.catalog?.byId.get(actor.itemId)?.category;
    const markers = createMarkerParts(category);
    this.markerParts.set(actor.itemId, markers);
    return markers;
  }

  private localBoundsFor(assetKey: string, geometry: BufferGeometry): Box3 {
    const existing = this.localBounds.get(assetKey);
    if (existing) return existing;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const bounds = geometry.boundingBox?.clone() ?? new Box3().makeEmpty();
    this.localBounds.set(assetKey, bounds);
    return bounds;
  }

  private scaleRule(itemId: number): PartScaleRule | null {
    if (this.scaleRules.has(itemId)) return this.scaleRules.get(itemId) ?? null;
    const rule = partScaleRuleOf(this.resources.catalog?.byId.get(itemId));
    this.scaleRules.set(itemId, rule);
    return rule;
  }

  private actorColor(actor: EditorActor): Color {
    const item = this.resources.catalog?.byId.get(actor.itemId);
    if (actor.color === null || (this.resources.catalog !== null && item?.colorable !== true)) return white;
    return new Color().setRGB(actor.color[0], actor.color[1], actor.color[2]);
  }

  private resolve(actor: EditorActor): ResolvedPart[] {
    const placement = scenePlacement(actor.transform);
    const base = new Matrix4().compose(
      position.fromArray(placement.position),
      quaternion.fromArray(placement.quaternion),
      scale.fromArray(placement.scale),
    );
    const chunkKey = placement.position.map((axis) => Math.floor(axis / this.chunkSize)).join(":");
    const color = this.actorColor(actor);
    const rule = this.scaleRule(actor.itemId);
    return this.partsFor(actor).map((surface): ResolvedPart => {
      const geometry = this.geometryFor(surface.assetKey)!;
      const tileByInstanceScale = tilesByInstanceScale(actor.itemId, this.categoryByItemId, surface.component);
      const surfaceKey = surfaceKeyForTiling(surface, tileByInstanceScale);
      const groupKey = [chunkKey, surfaceKey, surface.assetKey].join(PAGE_KEY_SEPARATOR);
      const localBounds = this.localBoundsFor(surface.assetKey, geometry);
      let matrix = base.clone();
      const sourceScale = actor.transform.mode === 3 ? actor.transform.scale : null;
      const zeroScaleAxes = sourceScale?.filter((value) => value === 0).length ?? 0;
      if (
        this.zeroScaleGlassVisible &&
        actor.itemId === AIR_WALL_GLASS_ITEM_ID &&
        sourceScale !== null &&
        zeroScaleAxes === 2
      ) {
        matrix = zeroScaleGlassDisplayMatrix(matrix, sourceScale, localBounds);
      }
      if (rule && partScales(rule, surface.component)) matrix.scale(uniformScale.setScalar(partScaleOf(rule, actor.params)));
      stabilizeActorMatrix(matrix);
      return {
        groupKey,
        chunkKey,
        surfaceKey,
        surface,
        geometry,
        localBounds,
        matrix,
        worldBounds: localBounds.clone().applyMatrix4(matrix),
        color,
        tileByInstanceScale,
      };
    });
  }

  private materialFor(part: ResolvedPart): ActorMaterial {
    const key = [part.surfaceKey, part.surface.assetKey].join(PAGE_KEY_SEPARATOR);
    const existing = this.materialByKey.get(key);
    if (existing) return existing;
    const pivot = part.localBounds.getCenter(new Vector3());
    const textures = this.resources.textures?.byPath;
    const material = createActorMaterial(part.surface, {
      map: textures?.get(part.surface.diffuse) ?? null,
      normalMap: textures?.get(part.surface.normal) ?? null,
      orm: textures?.get(part.surface.orm) ?? null,
      mask: textures?.get(part.surface.mask) ?? null,
    }, pivot, part.tileByInstanceScale);
    this.materialByKey.set(key, material);
    return material;
  }

  private groupFor(part: ResolvedPart): PageGroup {
    const existing = this.groups.get(part.groupKey);
    if (existing) return existing;
    const group: PageGroup = {
      key: part.groupKey,
      chunkKey: part.chunkKey,
      surfaceKey: part.surfaceKey,
      surface: part.surface,
      geometry: part.geometry,
      localBounds: part.localBounds,
      material: this.materialFor(part),
      pages: [],
      nextPage: 0,
    };
    this.groups.set(group.key, group);
    return group;
  }

  private configureMesh(mesh: BatchedMesh, surface: AssetPart): { pickable: boolean } {
    const blended = isBlended(surface.mode) && !surface.characterSilhouette;
    if (surface.characterSilhouette) mesh.renderOrder = DRAW_ORDER.opaque;
    else if (isShapeless(surface)) {
      mesh.renderOrder = SHAPELESS_DRAW_ORDER;
      mesh.setCustomSort(sortFrontToBack);
    } else mesh.renderOrder = DRAW_ORDER[surface.mode];
    if (!blended) {
      mesh.layers.enable(DEPTH_PREPASS_LAYER);
      if (!surface.characterSilhouette) mesh.layers.enable(SHADOW_CASTER_LAYER);
      mesh.perObjectFrustumCulled = false;
      mesh.sortObjects = false;
    }
    // Page bounds own object-level culling and are kept current on every edit.
    mesh.frustumCulled = false;
    return { pickable: surface.rangeFade === null };
  }

  private createPage(group: PageGroup): Page {
    const vertices = group.geometry.getAttribute("position").count;
    const indices = group.geometry.getIndex()?.count ?? 0;
    const mesh = new BatchedMesh(this.pageCapacity, vertices, indices, group.material);
    const pageNumber = group.nextPage++;
    mesh.name = `editable:${group.chunkKey}:${group.surface.assetKey}:p${pageNumber}`;
    const geometryId = mesh.addGeometry(group.geometry);
    const { pickable } = this.configureMesh(mesh, group.surface);
    const page: Page = {
      group,
      mesh,
      geometryId,
      slots: [],
      active: 0,
      bounds: new Box3().makeEmpty(),
      inside: true,
      pickable,
    };
    group.pages.push(page);
    this.pages.push(page);
    this.pageByMesh.set(mesh, page);
    if (pickable) this.pickable.push(mesh);
    this.scene.add(mesh);
    this.updatePageVisibility(page);
    return page;
  }

  private allocate(actorId: number, part: ResolvedPart): SlotRef {
    const group = this.groupFor(part);
    const page = group.pages.find((candidate) => candidate.active < this.pageCapacity) ?? this.createPage(group);
    const instanceId = page.mesh.addInstance(page.geometryId);
    page.mesh.setMatrixAt(instanceId, part.matrix);
    page.mesh.setColorAt(instanceId, part.color);
    page.slots[instanceId] = { actorId, worldBounds: part.worldBounds.clone() };
    page.active += 1;
    page.bounds.union(part.worldBounds);
    this.updatePageVisibility(page);
    return { groupKey: part.groupKey, page, instanceId };
  }

  private updateSlot(ref: SlotRef, part: ResolvedPart): void {
    const slot = ref.page.slots[ref.instanceId];
    if (!slot) throw new Error("Editable actor overlay lost an active slot");
    ref.page.mesh.setMatrixAt(ref.instanceId, part.matrix);
    ref.page.mesh.setColorAt(ref.instanceId, part.color);
    slot.worldBounds.copy(part.worldBounds);
  }

  private recomputePageBounds(page: Page): void {
    page.bounds.makeEmpty();
    for (const slot of page.slots) if (slot) page.bounds.union(slot.worldBounds);
    this.updatePageVisibility(page);
  }

  private updatePageVisibility(page: Page): void {
    page.inside = !this.frustumReady || (!page.bounds.isEmpty() && this.frustum.intersectsBox(page.bounds));
    page.mesh.visible = this.shown && page.active > 0 && page.inside;
  }

  private removePage(page: Page): void {
    this.scene.remove(page.mesh);
    page.mesh.dispose();
    this.pageByMesh.delete(page.mesh);
    const pageIndex = this.pages.indexOf(page);
    if (pageIndex >= 0) this.pages.splice(pageIndex, 1);
    const pickIndex = this.pickable.indexOf(page.mesh);
    if (pickIndex >= 0) this.pickable.splice(pickIndex, 1);
    const groupIndex = page.group.pages.indexOf(page);
    if (groupIndex >= 0) page.group.pages.splice(groupIndex, 1);
    if (page.group.pages.length === 0) this.groups.delete(page.group.key);
  }

  private releaseSlots(refs: readonly SlotRef[]): void {
    const affected = new Set<Page>();
    for (const ref of refs) {
      const slot = ref.page.slots[ref.instanceId];
      if (!slot) continue;
      ref.page.mesh.deleteInstance(ref.instanceId);
      ref.page.slots[ref.instanceId] = null;
      ref.page.active -= 1;
      affected.add(ref.page);
    }
    for (const page of affected) {
      if (page.active === 0) this.removePage(page);
      else this.recomputePageBounds(page);
    }
  }

  /** Insert an actor, or update its stable slots in place when its page keys did not change. */
  // 中文：插入或就地更新 actor；分页 key 未变时复用原有槽位。
  upsert(actor: EditorActor): void {
    this.assertActive();
    const parts = this.resolve(actor);
    const existing = this.actors.get(actor.id);
    const stable = existing !== undefined
      && existing.slots.length === parts.length
      && existing.slots.every((slot, index) => slot.groupKey === parts[index].groupKey);
    if (stable) {
      const affected = new Set<Page>();
      existing!.slots.forEach((slot, index) => {
        this.updateSlot(slot, parts[index]);
        affected.add(slot.page);
      });
      for (const page of affected) this.recomputePageBounds(page);
      existing!.actor = actor;
      return;
    }

    const slots: SlotRef[] = [];
    try {
      for (const part of parts) slots.push(this.allocate(actor.id, part));
    } catch (error) {
      this.releaseSlots(slots);
      throw error;
    }
    if (existing) this.releaseSlots(existing.slots);
    this.actors.set(actor.id, { actor, slots });
  }

  remove(id: number): boolean {
    this.assertActive();
    const entry = this.actors.get(id);
    if (!entry) return false;
    this.actors.delete(id);
    this.releaseSlots(entry.slots);
    return true;
  }

  has(id: number): boolean {
    return this.actors.has(id);
  }

  /** Resolve one BatchedMesh raycast result back to its stable editor actor ID. */
  // 中文：将 BatchedMesh 的实例 id 反查为编辑器 actor id。
  idAt(mesh: BatchedMesh, instanceId: number): number | undefined {
    if (!Number.isInteger(instanceId) || instanceId < 0) return undefined;
    return this.pageByMesh.get(mesh)?.slots[instanceId]?.actorId;
  }

  matrixAt(mesh: BatchedMesh, instanceId: number, target: Matrix4): Matrix4 | null {
    const page = this.pageByMesh.get(mesh);
    if (!page?.slots[instanceId]) return null;
    page.mesh.getMatrixAt(instanceId, target);
    return target;
  }

  localBoundsAt(mesh: BatchedMesh, instanceId: number): Box3 | null {
    const page = this.pageByMesh.get(mesh);
    return page?.slots[instanceId] ? page.group.localBounds : null;
  }

  boundsOf(id: number, target: Box3): boolean {
    const entry = this.actors.get(id);
    if (!entry) return false;
    target.makeEmpty();
    for (const ref of entry.slots) {
      const slot = ref.page.slots[ref.instanceId];
      if (slot) target.union(slot.worldBounds);
    }
    return !target.isEmpty();
  }

  /** Unplaced part bounds keep the dimensions that a zero-scale matrix loses. */
  localBoundsOfActor(actor: EditorActor): Box3[] {
    const rule = this.scaleRule(actor.itemId);
    return this.partsFor(actor).map((surface) => {
      const geometry = this.geometryFor(surface.assetKey)!;
      const bounds = this.localBoundsFor(surface.assetKey, geometry).clone();
      if (rule && partScales(rule, surface.component)) {
        const value = partScaleOf(rule, actor.params);
        bounds.applyMatrix4(new Matrix4().makeScale(value, value, value));
      }
      return bounds;
    }).filter((bounds) => !bounds.isEmpty());
  }

  /** Union of every live overlay page, for standalone draft framing. */
  worldBounds(target: Box3 = new Box3()): Box3 | null {
    target.makeEmpty();
    for (const page of this.pages) {
      if (page.active > 0) target.union(page.bounds);
    }
    return target.isEmpty() ? null : target;
  }

  /** Physical actor bounds for placement, excluding visual effect parts. */
  placementBoundsOf(id: number, target: Box3): boolean {
    const entry = this.actors.get(id);
    if (!entry) return false;
    target.makeEmpty();
    for (const ref of entry.slots) {
      if (ref.page.group.surface.blocksPlacement === false) continue;
      const slot = ref.page.slots[ref.instanceId];
      if (slot) target.union(slot.worldBounds);
    }
    return !target.isEmpty();
  }

  // 中文：逐页做视锥剔除。
  updateCulling(camera: { projectionMatrix: Matrix4; matrixWorldInverse: Matrix4 }): void {
    this.viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    if (this.frustumReady && this.culledViewProjection.equals(this.viewProjection)) return;
    this.culledViewProjection.copy(this.viewProjection);
    this.frustum.setFromProjectionMatrix(this.viewProjection);
    this.frustumReady = true;
    for (const page of this.pages) this.updatePageVisibility(page);
  }

  setVisible(value: boolean): void {
    this.shown = value;
    for (const page of this.pages) this.updatePageVisibility(page);
  }

  setZeroScaleGlassVisible(value: boolean): void {
    if (this.zeroScaleGlassVisible === value) return;
    this.zeroScaleGlassVisible = value;
    for (const entry of this.actors.values()) this.upsert(entry.actor);
  }

  get meshes(): readonly BatchedMesh[] { return this.pages.map((page) => page.mesh); }
  get pickableMeshes(): readonly BatchedMesh[] { return this.pickable; }
  get actorCount(): number { return this.actors.size; }
  get instanceCount(): number { return this.pages.reduce((count, page) => count + page.active, 0); }
  get pageCount(): number { return this.pages.length; }
  get visiblePageCount(): number { return this.pages.reduce((count, page) => count + (page.mesh.visible ? 1 : 0), 0); }
  get needsSceneDepth(): boolean { return this.pages.some((page) => needsSceneDepth(page.group.surface)); }
  get needsAnimation(): boolean { return this.pages.some((page) => surfaceNeedsAnimation(page.group.surface)); }

  clear(): void {
    if (this.disposed) return;
    this.actors.clear();
    for (const page of [...this.pages]) this.removePage(page);
  }

  dispose(): void {
    if (this.disposed) return;
    this.clear();
    this.disposed = true;
    for (const material of this.materialByKey.values()) material.dispose();
    this.materialByKey.clear();
    for (const geometry of this.builtins.values()) geometry.dispose();
    this.builtins.clear();
    this.localBounds.clear();
    this.markerParts.clear();
    this.scaleRules.clear();
  }
}
