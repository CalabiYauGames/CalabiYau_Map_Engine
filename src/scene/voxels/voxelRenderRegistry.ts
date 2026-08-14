import { Vector3, type Material } from "three";
import type { AssetLookup, AssetPart } from "../../api/loadAssetMap";
import type { ItemLookup } from "../../api/loadItemCatalog";
import type { MeshLibrary } from "../../api/loadMeshLibrary";
import type { TextureLibrary } from "../../api/loadTextureLibrary";
import type { EditorActor } from "../../editor/actors";
import { createActorMaterial } from "../actors/ActorMaterial";
import { buildVoxelEligibleItemIds } from "./voxelEligibility";
import type { VoxelSurfaceRef, VoxelSurfaceResolver } from "./voxelChunkWorld";

interface MaterialSpec {
  readonly part: AssetPart;
}

export interface VoxelRenderRegistryResources {
  readonly assets: AssetLookup | null;
  readonly library: MeshLibrary | null;
  readonly textures: TextureLibrary | null;
  readonly catalog: ItemLookup | null;
  readonly dyeMasks?: readonly (readonly [number, number])[] | null;
}

/** Strict voxel eligibility plus render-style/material resolution. */
export class VoxelRenderRegistry implements VoxelSurfaceResolver {
  readonly eligibleItemIds: readonly number[];
  private readonly eligible: ReadonlySet<number>;
  private readonly partByItemId = new Map<number, AssetPart>();
  private readonly specs = new Map<string, MaterialSpec>();
  private readonly dyeMasks: ReadonlyMap<number, number>;

  constructor(private readonly resources: VoxelRenderRegistryResources) {
    this.eligibleItemIds = buildVoxelEligibleItemIds(resources.assets, resources.library, resources.catalog);
    this.eligible = new Set(this.eligibleItemIds);
    this.dyeMasks = new Map(resources.dyeMasks ?? []);
    for (const itemId of this.eligibleItemIds) {
      const part = resources.assets?.partsByItemId.get(itemId)?.[0];
      if (part) this.partByItemId.set(itemId, part);
    }
  }

  colorForActor(actor: EditorActor): [number, number, number] {
    const item = this.resources.catalog?.byId.get(actor.itemId);
    if (actor.color === null || (this.resources.catalog !== null && item?.colorable !== true)) return [255, 255, 255];
    const mask = Math.max(0, Math.min(1, this.dyeMasks.get(actor.itemId) ?? 1));
    const kept = 255 * (1 - mask);
    return actor.color.map((channel) => Math.round(kept + mask * channel)) as [number, number, number];
  }

  surfaceFor(itemId: number, color: readonly [number, number, number]): VoxelSurfaceRef | null {
    if (!this.eligible.has(itemId)) return null;
    const part = this.partByItemId.get(itemId);
    if (!part) return null;
    // Dye is an instance colour on the shared BatchedMesh. Keeping it out of
    // the material key lets thousands of distinct colours remain one draw.
    const materialKey = `${itemId}`;
    if (!this.specs.has(materialKey)) {
      this.specs.set(materialKey, { part });
    }
    return { assetKey: part.assetKey, materialKey, color: [color[0], color[1], color[2]] };
  }

  createMaterial = (assetKey: string, materialKey: string): Material => {
    const spec = this.specs.get(materialKey);
    if (!spec || spec.part.assetKey !== assetKey) throw new Error(`Unknown voxel material ${materialKey}`);
    const textures = this.resources.textures?.byPath;
    const geometry = this.resources.library?.geometryByAssetKey.get(assetKey);
    if (!geometry) throw new Error(`Missing voxel geometry ${assetKey}`);
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    const pivot = geometry.boundingBox?.getCenter(new Vector3()) ?? new Vector3(0, 0.5, 0);
    const material = createActorMaterial(spec.part, {
      map: textures?.get(spec.part.diffuse) ?? null,
      normalMap: textures?.get(spec.part.normal) ?? null,
      orm: textures?.get(spec.part.orm) ?? null,
      mask: textures?.get(spec.part.mask) ?? null,
    }, pivot, false);
    return material;
  };
}
