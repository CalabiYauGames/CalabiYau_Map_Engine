// 中文：Three 侧体素页适配器：按材质分池的固定容量 BatchedMesh。
import {
  BatchedMesh,
  BufferAttribute,
  BufferGeometry,
  type Camera,
  Color,
  Matrix4,
  type Material,
  type Object3D,
} from "three";
import type {
  VoxelMeshGpuPageSource,
  VoxelMeshPageAdapter,
} from "./voxelMeshArena";

const MATERIAL_KEY_SEPARATOR = "\u0000";
const TARGET_POOL_BYTES = 1024 * 1024;
const MAX_POOL_INSTANCES = 128;

// 中文：体素材质工厂（资产 key + 材质 key → 材质）。
export type VoxelMeshMaterialFactory = (
  assetKey: string,
  materialKey: string,
) => Material;

export interface ThreeVoxelMeshPageAdapterOptions {
  /** Materials returned by the factory are arena-owned by default. */
  disposeMaterials?: boolean;
  namePrefix?: string;
  configureMesh?: (mesh: BatchedMesh, source: VoxelMeshGpuPageSource) => void;
}

// 中文：单个体素块页的句柄（几何槽位 + 实例槽位）。
export interface ThreeVoxelMeshPage {
  readonly mesh: BatchedMesh;
  readonly geometryId: number;
  readonly instanceId: number;
  readonly chunkKey: string;
  readonly assetKey: string;
  readonly materialKey: string;
  disposed: boolean;
}

interface MeshPool {
  readonly key: string;
  readonly mesh: CullCachedBatchedMesh;
  readonly vertexCapacity: number;
  readonly indexCapacity: number;
  usedVertices: number;
  usedIndices: number;
  pages: number;
  fragmented: boolean;
}

interface CullCacheState {
  readonly cachedCullMatrix: Matrix4;
  readonly nextCullMatrix: Matrix4;
  cachedCoordinateSystem: Camera["coordinateSystem"] | null;
  cachedReversedDepth: boolean;
  ready: boolean;
  dirty: boolean;
}

const cullCacheByMesh = new WeakMap<BatchedMesh, CullCacheState>();

function invalidateCullCache(mesh: CullCachedBatchedMesh): void {
  const cache = cullCacheByMesh.get(mesh);
  if (cache) cache.dirty = true;
}

/** Preserve Three's exact per-page culling without rebuilding its draw list for a stable view. */
// 中文：缓存剔除矩阵，避免稳定视角下重建 BatchedMesh 绘制列表。
class CullCachedBatchedMesh extends BatchedMesh {
  constructor(...args: ConstructorParameters<typeof BatchedMesh>) {
    super(...args);
    cullCacheByMesh.set(this, {
      cachedCullMatrix: new Matrix4(),
      nextCullMatrix: new Matrix4(),
      cachedCoordinateSystem: null,
      cachedReversedDepth: false,
      ready: false,
      dirty: true,
    });
  }

  override onBeforeRender(...args: Parameters<BatchedMesh["onBeforeRender"]>): void {
    const camera = args[2];
    const cache = cullCacheByMesh.get(this)!;
    // Three builds an ArrayCamera frustum from its child cameras outside this
    // hook, so a single matrix cannot describe all state that affects culling.
    if ((camera as Camera & { isArrayCamera?: boolean }).isArrayCamera === true) {
      super.onBeforeRender(...args);
      // The shared indirect table now describes the ArrayCamera, not the last
      // ordinary camera signature retained below.
      cache.ready = false;
      cache.dirty = true;
      return;
    }

    cache.nextCullMatrix
      .multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
      .multiply(this.matrixWorld);
    if (
      cache.ready
      && !cache.dirty
      && cache.cachedCoordinateSystem === camera.coordinateSystem
      && cache.cachedReversedDepth === camera.reversedDepth
      && cache.cachedCullMatrix.equals(cache.nextCullMatrix)
    ) return;

    super.onBeforeRender(...args);
    cache.cachedCullMatrix.copy(cache.nextCullMatrix);
    cache.cachedCoordinateSystem = camera.coordinateSystem;
    cache.cachedReversedDepth = camera.reversedDepth;
    cache.ready = true;
    cache.dirty = false;
  }
}

interface PageAllocation {
  readonly pool: MeshPool;
  readonly vertices: number;
  readonly indices: number;
}

function validateGeometry(source: VoxelMeshGpuPageSource): number {
  if (source.positions.length === 0 || source.positions.length % 3 !== 0) {
    throw new Error("Voxel mesh page positions must contain complete vertices");
  }
  const vertices = source.positions.length / 3;
  if (source.normals.length !== source.positions.length) {
    throw new Error("Voxel mesh page normal count does not match its positions");
  }
  if (source.uvs.length !== vertices * 2) {
    throw new Error("Voxel mesh page UV count does not match its positions");
  }
  if (source.indices.length === 0) throw new Error("Voxel mesh page must contain indices");
  return vertices;
}

function poolCapacity(vertices: number, indices: number): {
  instances: number;
  vertices: number;
  indices: number;
} {
  const bytes = vertices * (3 + 3 + 2) * Float32Array.BYTES_PER_ELEMENT
    + indices * Uint32Array.BYTES_PER_ELEMENT;
  const instances = Math.max(1, Math.min(MAX_POOL_INSTANCES, Math.floor(TARGET_POOL_BYTES / Math.max(bytes, 1))));
  return {
    instances,
    vertices: vertices * instances,
    indices: indices * instances,
  };
}

function markCompactedGeometryForUpload(mesh: BatchedMesh): void {
  for (const attribute of Object.values(mesh.geometry.attributes)) {
    attribute.needsUpdate = true;
  }
  if (mesh.geometry.index) mesh.geometry.index.needsUpdate = true;
}

/** Three r180 adapter: fixed-capacity BatchedMesh pools shared by material. */
// 中文：Three r180 适配器：BatchedMesh 按材质共享固定容量池。
export class ThreeVoxelMeshPageAdapter implements VoxelMeshPageAdapter<ThreeVoxelMeshPage> {
  private readonly materialByKey = new Map<string, Material>();
  private readonly pages = new Set<ThreeVoxelMeshPage>();
  private readonly allocationByPage = new Map<ThreeVoxelMeshPage, PageAllocation>();
  private readonly poolsByKey = new Map<string, Set<MeshPool>>();
  private readonly disposeMaterials: boolean;
  private readonly namePrefix: string;
  private disposed = false;

  constructor(
    private readonly scene: Object3D,
    private readonly materialFactory: VoxelMeshMaterialFactory,
    private readonly options: ThreeVoxelMeshPageAdapterOptions = {},
  ) {
    this.disposeMaterials = options.disposeMaterials ?? true;
    this.namePrefix = options.namePrefix ?? "voxel";
  }

  private assertActive(): void {
    if (this.disposed) throw new Error("Three voxel mesh page adapter has been disposed");
  }

  private materialFor(source: VoxelMeshGpuPageSource): Material {
    const key = `${source.assetKey}${MATERIAL_KEY_SEPARATOR}${source.materialKey}`;
    let material = this.materialByKey.get(key);
    if (!material) {
      material = this.materialFactory(source.assetKey, source.materialKey);
      this.materialByKey.set(key, material);
    }
    return material;
  }

  private poolFor(source: VoxelMeshGpuPageSource, vertices: number): MeshPool {
    const key = `${source.assetKey}${MATERIAL_KEY_SEPARATOR}${source.materialKey}`;
    const indices = source.indices.length;
    const pools = this.poolsByKey.get(key);
    if (pools) {
      for (const pool of pools) {
        if (pool.mesh.instanceCount >= pool.mesh.maxInstanceCount) continue;
        if (pool.mesh.unusedVertexCount >= vertices && pool.mesh.unusedIndexCount >= indices) return pool;
      }
    }

    const capacity = poolCapacity(vertices, indices);
    const mesh = new CullCachedBatchedMesh(
      capacity.instances,
      capacity.vertices,
      capacity.indices,
      this.materialFor(source),
    );
    mesh.perObjectFrustumCulled = true;
    mesh.frustumCulled = false;
    mesh.sortObjects = false;
    mesh.name = `${this.namePrefix}:${source.assetKey}:${source.materialKey}`;
    this.options.configureMesh?.(mesh, source);
    this.scene.add(mesh);
    const pool: MeshPool = {
      key,
      mesh,
      vertexCapacity: capacity.vertices,
      indexCapacity: capacity.indices,
      usedVertices: 0,
      usedIndices: 0,
      pages: 0,
      fragmented: false,
    };
    if (pools) pools.add(pool);
    else this.poolsByKey.set(key, new Set([pool]));
    return pool;
  }

  private disposePool(pool: MeshPool): void {
    this.scene.remove(pool.mesh);
    pool.mesh.dispose();
    const pools = this.poolsByKey.get(pool.key);
    pools?.delete(pool);
    if (pools?.size === 0) this.poolsByKey.delete(pool.key);
  }

  // 中文：上传网格到合适的池；满则新建池。
  uploadPage(source: VoxelMeshGpuPageSource): ThreeVoxelMeshPage {
    this.assertActive();
    const vertexCount = validateGeometry(source);
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(source.positions, 3));
    geometry.setAttribute("normal", new BufferAttribute(source.normals, 3));
    geometry.setAttribute("uv", new BufferAttribute(source.uvs, 2));
    geometry.setIndex(new BufferAttribute(source.indices, 1));
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();

    let pool: MeshPool | null = null;
    let geometryId: number | null = null;
    try {
      pool = this.poolFor(source, vertexCount);
      geometryId = pool.mesh.addGeometry(geometry);
      const instanceId = pool.mesh.addInstance(geometryId);
      pool.mesh.setMatrixAt(instanceId, new Matrix4().makeTranslation(...source.origin));
      const color = source.color ?? [255, 255, 255];
      pool.mesh.setColorAt(instanceId, new Color(color[0] / 255, color[1] / 255, color[2] / 255));
      pool.mesh.setVisibleAt(instanceId, false);
      invalidateCullCache(pool.mesh);
      pool.usedVertices += vertexCount;
      pool.usedIndices += source.indices.length;
      pool.pages += 1;

      const page: ThreeVoxelMeshPage = {
        mesh: pool.mesh,
        geometryId,
        instanceId,
        chunkKey: source.chunkKey,
        assetKey: source.assetKey,
        materialKey: source.materialKey,
        disposed: false,
      };
      this.pages.add(page);
      this.allocationByPage.set(page, {
        pool,
        vertices: vertexCount,
        indices: source.indices.length,
      });
      return page;
    } catch (error) {
      if (pool && geometryId !== null) {
        pool.mesh.deleteGeometry(geometryId);
        invalidateCullCache(pool.mesh);
        pool.fragmented = true;
      }
      if (pool?.pages === 0) this.disposePool(pool);
      throw error;
    } finally {
      // BatchedMesh copied every attribute into its fixed backing buffers.
      geometry.dispose();
    }
  }

  setPageVisible(page: ThreeVoxelMeshPage, visible: boolean): void {
    if (page.disposed) return;
    page.mesh.setVisibleAt(page.instanceId, visible);
    const pool = this.allocationByPage.get(page)?.pool;
    if (pool) invalidateCullCache(pool.mesh);
  }

  disposePage(page: ThreeVoxelMeshPage): void {
    if (page.disposed) return;
    page.disposed = true;
    this.pages.delete(page);
    const allocation = this.allocationByPage.get(page);
    this.allocationByPage.delete(page);
    page.mesh.deleteGeometry(page.geometryId);
    if (allocation) {
      const { pool } = allocation;
      invalidateCullCache(pool.mesh);
      pool.usedVertices -= allocation.vertices;
      pool.usedIndices -= allocation.indices;
      pool.pages -= 1;
      pool.fragmented = true;
      if (pool.pages === 0) this.disposePool(pool);
    }
  }

  get pageCount(): number {
    return this.pages.size;
  }

  /**
   * Synchronously reclaim fragmented geometry ranges during an explicit idle
   * maintenance pass. Page geometry and instance IDs remain stable.
   */
  // 中文：空闲时同步整理碎片化几何区间。
  compact(): number {
    this.assertActive();
    let compactedPools = 0;
    for (const pools of this.poolsByKey.values()) {
      for (const pool of pools) {
        if (!pool.fragmented) continue;
        pool.mesh.optimize();
        invalidateCullCache(pool.mesh);
        // Three.js r180 records update ranges while moving CPU-side data but
        // does not increment the buffer versions needed to upload them.
        markCompactedGeometryForUpload(pool.mesh);
        if (
          pool.mesh.unusedVertexCount !== pool.vertexCapacity - pool.usedVertices
          || pool.mesh.unusedIndexCount !== pool.indexCapacity - pool.usedIndices
        ) {
          throw new Error("Voxel mesh pool capacity accounting diverged after compaction");
        }
        pool.fragmented = false;
        compactedPools += 1;
      }
    }
    return compactedPools;
  }

  dispose(): void {
    if (this.disposed) return;
    for (const page of Array.from(this.pages)) this.disposePage(page);
    for (const pools of this.poolsByKey.values()) {
      for (const pool of pools) {
        this.scene.remove(pool.mesh);
        pool.mesh.dispose();
      }
    }
    this.poolsByKey.clear();
    this.allocationByPage.clear();
    if (this.disposeMaterials) {
      for (const material of new Set(this.materialByKey.values())) material.dispose();
    }
    this.materialByKey.clear();
    this.disposed = true;
  }
}
