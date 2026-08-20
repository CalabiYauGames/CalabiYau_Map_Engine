// @vitest-environment node
import {
  ArrayCamera,
  BatchedMesh,
  Color,
  Matrix4,
  MeshBasicMaterial,
  PerspectiveCamera,
  Scene,
  Vector3,
  type BufferAttribute,
  type Camera,
} from "three";
import { describe, expect, it, vi } from "vitest";
import { ThreeVoxelMeshPageAdapter } from "../scene/voxels/threeVoxelMeshPages";
import {
  VoxelMeshArena,
  voxelMeshChunkUpload,
  voxelMeshPageByteLength,
  type VoxelMeshChunkUpload,
  type VoxelMeshGpuPageSource,
  type VoxelMeshPageAdapter,
  type VoxelMeshSurfaceGeometry,
} from "../scene/voxels/voxelMeshArena";
import type {
  HaloRevisionVector,
  VoxelMeshCorrelation,
  VoxelMeshGeometry,
  VoxelMeshSuccess,
} from "../scene/voxels/voxelMesherProtocol";

interface FakePage {
  readonly id: number;
  readonly source: VoxelMeshGpuPageSource;
  visible: boolean;
  disposed: boolean;
}

class FakeAdapter implements VoxelMeshPageAdapter<FakePage> {
  readonly pages: FakePage[] = [];
  compactCalls = 0;
  disposeCalls = 0;
  private sequence = 0;

  constructor(private readonly onUpload: () => void = () => undefined) {}

  uploadPage(source: VoxelMeshGpuPageSource): FakePage {
    this.onUpload();
    const page = { id: ++this.sequence, source, visible: true, disposed: false };
    this.pages.push(page);
    return page;
  }

  setPageVisible(page: FakePage, visible: boolean): void {
    if (!page.disposed) page.visible = visible;
  }

  disposePage(page: FakePage): void {
    if (page.disposed) return;
    page.visible = false;
    page.disposed = true;
  }

  compact(): number {
    this.compactCalls += 1;
    return 1;
  }

  dispose(): void {
    this.disposeCalls += 1;
    for (const page of this.pages) this.disposePage(page);
  }
}

function version(
  chunkKey: string,
  requestId: number,
  chunkRevision = requestId,
  halo = 0,
  session = 1,
): VoxelMeshCorrelation {
  const haloRevisions: HaloRevisionVector = [halo, 0, 0, 0, 0, 0];
  return { session, requestId, chunkKey, chunkRevision, haloRevisions };
}

function surface(
  mergeKey: number,
  assetKey = `asset-${mergeKey}`,
  materialKey = `material-${mergeKey}`,
  color?: readonly [number, number, number],
): VoxelMeshSurfaceGeometry {
  return {
    mergeKey,
    assetKey,
    materialKey,
    color,
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
    indices: new Uint16Array([0, 1, 2]),
  };
}

function gpuPage(
  chunkKey: string,
  requestId: number,
  geometry: VoxelMeshSurfaceGeometry,
): VoxelMeshGpuPageSource {
  return { ...version(chunkKey, requestId), origin: [0, 0, 0], ...geometry };
}

function chunk(
  correlation: VoxelMeshCorrelation,
  pages: readonly VoxelMeshSurfaceGeometry[],
  origin: readonly [number, number, number] = [0, 0, 0],
): VoxelMeshChunkUpload {
  return { ...correlation, origin, pages };
}

function updateCamera(camera: Camera): void {
  camera.updateMatrixWorld(true);
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
}

function invokeBeforeRender(mesh: BatchedMesh, camera: Camera): void {
  mesh.onBeforeRender(
    null as never,
    new Scene(),
    camera,
    mesh.geometry,
    mesh.material,
    null as never,
  );
}

function invokeBeforeShadow(mesh: BatchedMesh, camera: Camera, shadowCamera: Camera): void {
  mesh.onBeforeShadow(
    null as never,
    new Scene(),
    camera,
    shadowCamera,
    mesh.geometry,
    mesh.material,
    null as never,
  );
}

describe("VoxelMeshArena", () => {
  it("publishes a multi-chunk transaction only after every page is staged", () => {
    const adapter = new FakeAdapter();
    const bytesPerPage = voxelMeshPageByteLength(surface(1));
    const arena = new VoxelMeshArena(adapter, { byteBudget: bytesPerPage });
    const left = version("left", 1);
    const right = version("right", 2);
    arena.expectChunk(left);
    arena.expectChunk(right);
    const transaction = arena.stage([
      chunk(left, [surface(1)]),
      chunk(right, [surface(2)]),
    ])!;

    const firstFrame = arena.flush();
    expect(firstFrame).toMatchObject({ uploadedPages: 1, committedTransactions: [], remainingPages: 1 });
    expect(arena.activeChunkCount).toBe(0);
    expect(adapter.pages).toHaveLength(1);
    expect(adapter.pages[0].visible).toBe(false);

    const secondFrame = arena.flush();
    expect(secondFrame.committedTransactions).toEqual([transaction]);
    expect(arena.activeChunkCount).toBe(2);
    expect(arena.activePageCount).toBe(2);
    expect(adapter.pages.every((page) => page.visible)).toBe(true);
    arena.dispose();
  });

  it("keeps old pages visible until an atomic replacement is complete", () => {
    const adapter = new FakeAdapter();
    const pageBytes = voxelMeshPageByteLength(surface(1));
    const arena = new VoxelMeshArena(adapter);
    const oldLeft = version("left", 1);
    const oldRight = version("right", 2);
    arena.expectChunk(oldLeft);
    arena.expectChunk(oldRight);
    arena.stage([chunk(oldLeft, [surface(1)]), chunk(oldRight, [surface(2)])]);
    arena.flush({ byteBudget: Number.MAX_SAFE_INTEGER });
    const oldPages = [...arena.activePagesFor("left"), ...arena.activePagesFor("right")];

    const nextLeft = version("left", 3, 2);
    const nextRight = version("right", 4, 2);
    arena.expectChunk(nextLeft);
    arena.expectChunk(nextRight);
    arena.stage([chunk(nextLeft, [surface(3)]), chunk(nextRight, [surface(4)])]);
    arena.flush({ byteBudget: pageBytes });

    expect(oldPages.every((page) => page.visible && !page.disposed)).toBe(true);
    expect(adapter.pages.at(-1)).toMatchObject({ visible: false, disposed: false });

    arena.flush({ byteBudget: pageBytes });
    expect(oldPages.every((page) => page.disposed)).toBe(true);
    expect(arena.activePagesFor("left")[0]).toMatchObject({ visible: true, disposed: false });
    expect(arena.activePagesFor("right")[0]).toMatchObject({ visible: true, disposed: false });
    arena.dispose();
  });

  it("honours a deterministic time budget without starving the first page", () => {
    let now = 0;
    const adapter = new FakeAdapter(() => { now += 1.1; });
    const arena = new VoxelMeshArena(adapter, { now: () => now, timeBudgetMs: 2 });
    const current = version("three-pages", 1);
    arena.expectChunk(current);
    arena.stage([chunk(current, [surface(1), surface(2), surface(3)])]);

    const firstFrame = arena.flush({ byteBudget: Number.MAX_SAFE_INTEGER });

    expect(firstFrame.uploadedPages).toBe(2);
    expect(firstFrame.committedTransactions).toEqual([]);
    expect(firstFrame.remainingPages).toBe(1);
    expect(arena.activePageCount).toBe(0);
    expect(arena.flush({ byteBudget: Number.MAX_SAFE_INTEGER }).committedTransactions).toHaveLength(1);
    expect(arena.activePageCount).toBe(3);
    arena.dispose();
  });

  it("discards all staged pages when one chunk revision becomes stale", () => {
    const adapter = new FakeAdapter();
    const pageBytes = voxelMeshPageByteLength(surface(1));
    const arena = new VoxelMeshArena(adapter);
    const base = version("chunk", 1);
    arena.expectChunk(base);
    arena.stage([chunk(base, [surface(1)])]);
    arena.flush({ byteBudget: Number.MAX_SAFE_INTEGER, timeBudgetMs: Number.MAX_SAFE_INTEGER });
    const active = arena.activePagesFor("chunk")[0];

    const pending = version("chunk", 2, 2, 10);
    arena.expectChunk(pending);
    arena.stage([chunk(pending, [surface(2), surface(3)])]);
    arena.flush({ byteBudget: pageBytes });
    const partiallyStaged = adapter.pages.at(-1)!;
    expect(partiallyStaged.visible).toBe(false);

    const latest = version("chunk", 3, 2, 11);
    expect(arena.expectChunk(latest)).toBe(true);

    expect(partiallyStaged.disposed).toBe(true);
    expect(active).toMatchObject({ visible: true, disposed: false });
    expect(arena.pendingTransactionCount).toBe(0);
    expect(arena.pendingUploadCount).toBe(0);
    expect(arena.stage([chunk(pending, [surface(4)])])).toBeNull();
    expect(arena.activeVersionOf("chunk")).toMatchObject(base);
    arena.dispose();
  });

  it("invalidates staged work and accepts a restarted request-id sequence", () => {
    const adapter = new FakeAdapter();
    const arena = new VoxelMeshArena(adapter);
    const active = version("chunk", 10, 1);
    arena.expectChunk(active);
    arena.stage([chunk(active, [surface(1)])]);
    arena.flush();
    const activePage = arena.activePagesFor("chunk")[0];

    const staged = version("chunk", 11, 2);
    arena.expectChunk(staged);
    arena.stage([chunk(staged, [surface(2)])]);
    arena.invalidateChunks(["chunk"]);

    expect(arena.pendingTransactionCount).toBe(0);
    expect(activePage).toMatchObject({ visible: true, disposed: false });
    const restarted = version("chunk", 1, 3);
    expect(arena.expectChunk(restarted)).toBe(true);
    arena.stage([chunk(restarted, [surface(3)])]);
    arena.flush();
    expect(arena.activeVersionOf("chunk")).toMatchObject(restarted);
    expect(activePage.disposed).toBe(true);
    arena.dispose();
  });

  it("reopens every correlation gate when one staged transaction member is invalidated", () => {
    const arena = new VoxelMeshArena(new FakeAdapter());
    const left = version("left", 10, 1);
    const right = version("right", 20, 1);
    arena.expectChunk(left);
    arena.expectChunk(right);
    arena.stage([chunk(left, [surface(1)]), chunk(right, [surface(2)])]);

    arena.invalidateChunks(["left"]);

    expect(arena.pendingTransactionCount).toBe(0);
    expect(arena.expectChunk(version("left", 1, 2))).toBe(true);
    expect(arena.expectChunk(version("right", 1, 1))).toBe(true);
    arena.dispose();
  });

  it("commits an empty page set as a budget-free chunk removal", () => {
    const adapter = new FakeAdapter();
    const arena = new VoxelMeshArena(adapter);
    const present = version("chunk", 1);
    arena.expectChunk(present);
    arena.stage([chunk(present, [surface(1)])]);
    arena.flush();
    const removedPage = arena.activePagesFor("chunk")[0];

    const empty = version("chunk", 2, 2);
    arena.expectChunk(empty);
    const transaction = arena.stage([chunk(empty, [])])!;
    const result = arena.flush({ byteBudget: 0, timeBudgetMs: 0 });

    expect(result.committedTransactions).toEqual([transaction]);
    expect(result.uploadedPages).toBe(0);
    expect(removedPage.disposed).toBe(true);
    expect(arena.activePageCount).toBe(0);
    expect(arena.activeVersionOf("chunk")).toMatchObject(empty);
    arena.dispose();
  });

  it("releases active, staged, and adapter resources exactly once", () => {
    const adapter = new FakeAdapter();
    const pageBytes = voxelMeshPageByteLength(surface(1));
    const arena = new VoxelMeshArena(adapter);
    const activeVersion = version("active", 1);
    const stagedVersion = version("staged", 2);
    arena.expectChunk(activeVersion);
    arena.expectChunk(stagedVersion);
    arena.stage([chunk(activeVersion, [surface(1)])]);
    arena.flush();
    arena.stage([chunk(stagedVersion, [surface(2), surface(3)])]);
    arena.flush({ byteBudget: pageBytes });

    arena.dispose();
    arena.dispose();

    expect(adapter.pages).toHaveLength(2);
    expect(adapter.pages.every((page) => page.disposed)).toBe(true);
    expect(adapter.disposeCalls).toBe(1);
    expect(() => arena.flush()).toThrow(/disposed/);
  });

  it("only runs explicit adapter compaction after staged uploads settle", () => {
    const adapter = new FakeAdapter();
    const arena = new VoxelMeshArena(adapter);
    expect(arena.compact()).toBe(1);
    expect(adapter.compactCalls).toBe(1);

    const pending = version("pending", 1);
    arena.expectChunk(pending);
    arena.stage([chunk(pending, [surface(1)])]);

    expect(() => arena.compact()).toThrow(/uploads are pending/);
    expect(adapter.compactCalls).toBe(1);

    arena.flush({ byteBudget: Number.MAX_SAFE_INTEGER, timeBudgetMs: Number.MAX_SAFE_INTEGER });
    expect(arena.compact()).toBe(1);
    expect(adapter.compactCalls).toBe(2);
    arena.dispose();
  });
});

describe("voxel mesh page adapters", () => {
  it("resolves worker merge keys without copying transferred geometry", () => {
    const geometry: VoxelMeshGeometry = surface(7);
    const result: VoxelMeshSuccess = {
      type: "meshed",
      ...version("0,0,0", 5),
      quadCount: 1,
      geometries: [geometry],
    };

    const upload = voxelMeshChunkUpload(
      result,
      (mergeKey) => ({ assetKey: `asset/${mergeKey}`, materialKey: `material/${mergeKey}` }),
      [10, 20, 30],
    );

    expect(upload).toMatchObject({ chunkKey: "0,0,0", origin: [10, 20, 30] });
    expect(upload.pages[0]).toMatchObject({ mergeKey: 7, assetKey: "asset/7", materialKey: "material/7" });
    expect(upload.pages[0].positions).toBe(geometry.positions);
  });

  it("pools same-material chunk pages, keeps instance tint, and fully disposes them", () => {
    const scene = new Scene();
    const material = new MeshBasicMaterial();
    const materialDispose = vi.spyOn(material, "dispose");
    const adapter = new ThreeVoxelMeshPageAdapter(scene, () => material);
    const arena = new VoxelMeshArena(adapter);
    const first = version("2,3,4", 1);
    const second = version("2,3,5", 2);
    arena.expectChunk(first);
    arena.expectChunk(second);
    arena.stage([
      chunk(first, [surface(7, "stone", "opaque", [64, 128, 255])], [10, 20, 30]),
      chunk(second, [surface(8, "stone", "opaque", [255, 64, 32])], [11, 20, 30]),
    ]);

    arena.flush({ byteBudget: Number.MAX_SAFE_INTEGER, timeBudgetMs: Number.MAX_SAFE_INTEGER });
    const firstPage = arena.activePagesFor("2,3,4")[0];
    const secondPage = arena.activePagesFor("2,3,5")[0];
    const meshDispose = vi.spyOn(firstPage.mesh, "dispose");
    const placed = firstPage.mesh.getMatrixAt(firstPage.instanceId, new Matrix4());
    const tint = new Color();
    firstPage.mesh.getColorAt(firstPage.instanceId, tint);
    const range = firstPage.mesh.getGeometryRangeAt(firstPage.geometryId);

    expect(firstPage.mesh).toBe(secondPage.mesh);
    expect(scene.children).toEqual([firstPage.mesh]);
    expect(firstPage.mesh.maxInstanceCount).toBeGreaterThan(1);
    expect(range).toMatchObject({ vertexCount: 3, indexCount: 3 });
    expect(new Vector3().setFromMatrixPosition(placed).toArray()).toEqual([10, 20, 30]);
    expect(tint.r).toBeCloseTo(64 / 255, 6);
    expect(tint.g).toBeCloseTo(128 / 255, 6);
    expect(tint.b).toBe(1);

    adapter.disposePage(firstPage);
    expect(scene.children).toContain(secondPage.mesh);
    expect(meshDispose).not.toHaveBeenCalled();
    adapter.disposePage(secondPage);
    expect(scene.children).not.toContain(secondPage.mesh);
    expect(meshDispose).toHaveBeenCalledOnce();

    arena.dispose();
    expect(materialDispose).toHaveBeenCalledOnce();
  });

  it("reuses exact page culling until the camera or mesh transform changes", () => {
    const scene = new Scene();
    const adapter = new ThreeVoxelMeshPageAdapter(scene, () => new MeshBasicMaterial());
    const page = adapter.uploadPage(gpuPage("stable", 1, surface(1, "stone", "opaque")));
    adapter.setPageVisible(page, true);
    const camera = new PerspectiveCamera(60, 1, 0.1, 1000);
    updateCamera(camera);
    const baseRender = vi.spyOn(BatchedMesh.prototype, "onBeforeRender");

    try {
      invokeBeforeRender(page.mesh, camera);
      invokeBeforeRender(page.mesh, camera);
      expect(baseRender).toHaveBeenCalledTimes(1);

      camera.position.x = 1;
      updateCamera(camera);
      invokeBeforeRender(page.mesh, camera);
      expect(baseRender).toHaveBeenCalledTimes(2);

      page.mesh.position.y = 1;
      page.mesh.updateMatrixWorld(true);
      invokeBeforeRender(page.mesh, camera);
      expect(baseRender).toHaveBeenCalledTimes(3);
    } finally {
      baseRender.mockRestore();
      adapter.dispose();
    }
  });

  it("invalidates cached culling when adapter visibility changes", () => {
    const scene = new Scene();
    const adapter = new ThreeVoxelMeshPageAdapter(scene, () => new MeshBasicMaterial());
    const page = adapter.uploadPage(gpuPage("visible", 1, surface(1, "stone", "opaque")));
    const camera = new PerspectiveCamera(60, 1, 0.1, 1000);
    updateCamera(camera);
    const baseRender = vi.spyOn(BatchedMesh.prototype, "onBeforeRender");

    try {
      invokeBeforeRender(page.mesh, camera);
      invokeBeforeRender(page.mesh, camera);
      adapter.setPageVisible(page, true);
      invokeBeforeRender(page.mesh, camera);
      expect(baseRender).toHaveBeenCalledTimes(2);
    } finally {
      baseRender.mockRestore();
      adapter.dispose();
    }
  });

  it("caches the shadow camera through BatchedMesh's dynamic dispatch", () => {
    const scene = new Scene();
    const adapter = new ThreeVoxelMeshPageAdapter(scene, () => new MeshBasicMaterial());
    const page = adapter.uploadPage(gpuPage("shadow", 1, surface(1, "stone", "opaque")));
    adapter.setPageVisible(page, true);
    const camera = new PerspectiveCamera(60, 1, 0.1, 1000);
    const shadowCamera = new PerspectiveCamera(45, 1, 0.1, 1000);
    shadowCamera.position.z = 10;
    updateCamera(camera);
    updateCamera(shadowCamera);
    const baseRender = vi.spyOn(BatchedMesh.prototype, "onBeforeRender");

    try {
      invokeBeforeShadow(page.mesh, camera, shadowCamera);
      invokeBeforeShadow(page.mesh, camera, shadowCamera);
      expect(baseRender).toHaveBeenCalledTimes(1);
      invokeBeforeRender(page.mesh, camera);
      expect(baseRender).toHaveBeenCalledTimes(2);
    } finally {
      baseRender.mockRestore();
      adapter.dispose();
    }
  });

  it("conservatively rebuilds culling for every ArrayCamera render", () => {
    const scene = new Scene();
    const adapter = new ThreeVoxelMeshPageAdapter(scene, () => new MeshBasicMaterial());
    const page = adapter.uploadPage(gpuPage("array", 1, surface(1, "stone", "opaque")));
    adapter.setPageVisible(page, true);
    const ordinaryCamera = new PerspectiveCamera(60, 1, 0.1, 1000);
    const camera = new ArrayCamera([new PerspectiveCamera(60, 1, 0.1, 1000)]);
    updateCamera(ordinaryCamera);
    updateCamera(camera);
    const baseRender = vi.spyOn(BatchedMesh.prototype, "onBeforeRender");

    try {
      invokeBeforeRender(page.mesh, ordinaryCamera);
      invokeBeforeRender(page.mesh, camera);
      invokeBeforeRender(page.mesh, camera);
      invokeBeforeRender(page.mesh, ordinaryCamera);
      invokeBeforeRender(page.mesh, ordinaryCamera);
      expect(baseRender).toHaveBeenCalledTimes(4);
    } finally {
      baseRender.mockRestore();
      adapter.dispose();
    }
  });

  it("invalidates cached draw ranges after explicit compaction", () => {
    const scene = new Scene();
    const adapter = new ThreeVoxelMeshPageAdapter(scene, () => new MeshBasicMaterial());
    const first = adapter.uploadPage(gpuPage("first", 1, surface(1, "stone", "opaque")));
    const second = adapter.uploadPage(gpuPage("second", 2, surface(2, "stone", "opaque")));
    adapter.setPageVisible(first, true);
    adapter.setPageVisible(second, true);
    const camera = new PerspectiveCamera(60, 1, 0.1, 1000);
    updateCamera(camera);
    const baseRender = vi.spyOn(BatchedMesh.prototype, "onBeforeRender");

    try {
      invokeBeforeRender(second.mesh, camera);
      adapter.disposePage(first);
      invokeBeforeRender(second.mesh, camera);
      expect(baseRender).toHaveBeenCalledTimes(2);
      expect(adapter.compact()).toBe(1);
      invokeBeforeRender(second.mesh, camera);
      expect(baseRender).toHaveBeenCalledTimes(3);
    } finally {
      baseRender.mockRestore();
      adapter.dispose();
    }
  });

  it("opens a new pool instead of compacting fragmented storage during upload", () => {
    const scene = new Scene();
    const adapter = new ThreeVoxelMeshPageAdapter(scene, () => new MeshBasicMaterial());
    const pages = Array.from({ length: 128 }, (_, index) => adapter.uploadPage(
      gpuPage(`chunk-${index}`, index + 1, surface(index, "stone", "opaque")),
    ));
    const mesh = pages[0].mesh;

    expect(mesh.maxInstanceCount).toBe(128);
    expect(mesh.unusedVertexCount).toBe(0);
    expect(mesh.unusedIndexCount).toBe(0);
    adapter.disposePage(pages[64]);
    const optimize = vi.spyOn(mesh, "optimize");

    const replacement = adapter.uploadPage(
      gpuPage("replacement", 129, surface(129, "stone", "opaque")),
    );

    expect(optimize).not.toHaveBeenCalled();
    expect(replacement.mesh).not.toBe(mesh);
    expect(scene.children).toEqual([mesh, replacement.mesh]);
    adapter.dispose();
  });

  it("reclaims fragmented capacity only through the explicit idle pass", () => {
    const scene = new Scene();
    const adapter = new ThreeVoxelMeshPageAdapter(scene, () => new MeshBasicMaterial());
    const pages = Array.from({ length: 128 }, (_, index) => adapter.uploadPage(
      gpuPage(`chunk-${index}`, index + 1, surface(index, "stone", "opaque")),
    ));
    const fullMesh = pages[0].mesh;
    adapter.setPageVisible(pages[65], true);
    adapter.disposePage(pages[64]);
    const buffers = [
      ...Object.values(fullMesh.geometry.attributes),
      fullMesh.geometry.index!,
    ] as BufferAttribute[];
    const versionsBeforeCompaction = buffers.map((buffer) => buffer.version);
    const optimize = vi.spyOn(fullMesh, "optimize");

    expect(adapter.compact()).toBe(1);
    expect(optimize).toHaveBeenCalledOnce();
    expect(buffers.every(
      (buffer, index) => buffer.version > versionsBeforeCompaction[index],
    )).toBe(true);
    expect(fullMesh.getVisibleAt(pages[65].instanceId)).toBe(true);
    expect(fullMesh.getGeometryRangeAt(pages[65].geometryId)).toMatchObject({
      vertexCount: 3,
      indexCount: 3,
    });

    const replacement = adapter.uploadPage(
      gpuPage("replacement", 129, surface(129, "stone", "opaque")),
    );

    expect(replacement.mesh).toBe(fullMesh);
    expect(optimize).toHaveBeenCalledOnce();
    expect(adapter.compact()).toBe(0);
    expect(scene.children).toEqual([fullMesh]);
    adapter.dispose();
  });

  it("repeatedly replaces, deletes, and adds pages without compacting the upload path", () => {
    const scene = new Scene();
    const adapter = new ThreeVoxelMeshPageAdapter(scene, () => new MeshBasicMaterial());
    const arena = new VoxelMeshArena(adapter);
    const optimize = vi.spyOn(BatchedMesh.prototype, "optimize");
    const meshes = new Set<BatchedMesh>();
    let previous: ReturnType<typeof adapter.uploadPage> | undefined;

    try {
      for (let requestId = 1; requestId <= 300; requestId += 1) {
        const next = version("hot-chunk", requestId);
        expect(arena.expectChunk(next)).toBe(true);
        expect(arena.stage([
          chunk(next, [surface(requestId, "stone", "opaque")]),
        ])).not.toBeNull();
        expect(arena.flush({
          byteBudget: Number.MAX_SAFE_INTEGER,
          timeBudgetMs: Number.MAX_SAFE_INTEGER,
        }).committedTransactions).toHaveLength(1);

        const active = arena.activePagesFor("hot-chunk")[0];
        meshes.add(active.mesh);
        expect(active.disposed).toBe(false);
        expect(active.mesh.getVisibleAt(active.instanceId)).toBe(true);
        if (previous) expect(previous.disposed).toBe(true);
        expect(scene.children).toEqual([active.mesh]);
        previous = active;
      }

      expect(optimize).not.toHaveBeenCalled();
      expect(meshes.size).toBe(3);
      expect(adapter.pageCount).toBe(1);
      expect(arena.activePageCount).toBe(1);
    } finally {
      optimize.mockRestore();
      arena.dispose();
    }
  });
});
