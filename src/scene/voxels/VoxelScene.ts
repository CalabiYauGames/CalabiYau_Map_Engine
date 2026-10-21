// 中文：体素场景运行时：Worker 网格生成 → 上传 GPU 页的调度桥梁。
import { Group, type Material, type Ray, type Scene } from "three";
import type { MapGrid } from "../../data/mapGrid";
import type { EditorActor } from "../../editor/actors";
import type { Cell } from "../../editor/cells";
import type { ActorRenderChange } from "../../editor/editDelta";
import { raycastCellGrid, type GridRayHit } from "../../editor/gridRaycast";
import { DEPTH_PREPASS_LAYER, SHADOW_CASTER_LAYER } from "../actors/ActorBatch";
import {
  MAX_VOXEL_MESH_IN_FLIGHT,
  VoxelMesherWorkerPool,
  type VoxelMesherWorkerFactory,
} from "./meshInWorker";
import { ThreeVoxelMeshPageAdapter, type ThreeVoxelMeshPage } from "./threeVoxelMeshPages";
import {
  VoxelMeshArena,
  voxelMeshChunkUpload,
  type VoxelMeshFlushResult,
} from "./voxelMeshArena";
import {
  VoxelChunkWorld,
  type VoxelSourceBatch,
  type VoxelSurfaceResolver,
} from "./voxelChunkWorld";

export const DEFAULT_VOXEL_SNAPSHOTS_PER_FRAME = 4;
export const DEFAULT_VOXEL_MESH_IN_FLIGHT = 4;
export const DEFAULT_VOXEL_SNAPSHOT_PUMP_BUDGET_MS = 2;
export const DEFAULT_VOXEL_UPLOAD_BACKLOG_LIMIT = 16 * 1024 * 1024;
const VOXEL_STALE_RECOVERY_RETRY_BASE_MS = 50;
const VOXEL_STALE_RECOVERY_RETRY_MAX_MS = 1000;

// 中文：体素场景选项：材质工厂、Worker 工厂与每帧预算。
export interface VoxelSceneOptions {
  readonly session?: number;
  readonly materialFactory: (assetKey: string, materialKey: string) => Material;
  readonly onError?: (error: unknown) => void;
  readonly workerFactory?: VoxelMesherWorkerFactory;
  readonly snapshotsPerFrame?: number;
  readonly maxMeshInFlight?: number;
}

function cancelled(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

/** Runtime bridge from editable voxel cells to revision-gated Worker and GPU pages. */
// 中文：连接可编辑体素单元与带版本门控的 Worker/GPU 页。
export class VoxelScene {
  readonly world: VoxelChunkWorld;
  readonly group = new Group();
  private readonly mesher: VoxelMesherWorkerPool;
  private readonly arena: VoxelMeshArena<ThreeVoxelMeshPage>;
  private readonly pending: Array<string | null> = [];
  private readonly queuedChunks = new Set<string>();
  private readonly expectedChunkKeys = new Set<string>();
  private readonly desiredTokenByChunk = new Map<string, number>();
  private readonly inFlightTokenByChunk = new Map<string, number>();
  private readonly snapshotsPerFrame: number;
  private snapshotPumpTimer: ReturnType<typeof setTimeout> | null = null;
  private queueHead = 0;
  private sequence = 0;
  private idleAuditPending = true;
  private staleRecoveryAttempt = 0;
  private staleRecoveryNotBefore = 0;
  private disposed = false;

  constructor(
    private readonly scene: Scene,
    grid: MapGrid,
    resolver: VoxelSurfaceResolver,
    source: VoxelSourceBatch | readonly VoxelSourceBatch[] | null,
    options: VoxelSceneOptions,
  ) {
    this.group.name = "voxel-actors";
    this.scene.add(this.group);
    this.world = new VoxelChunkWorld(grid, resolver, source);
    const adapter = new ThreeVoxelMeshPageAdapter(
      this.group,
      options.materialFactory,
      {
        namePrefix: "voxel",
        configureMesh: (mesh) => {
          mesh.layers.enable(DEPTH_PREPASS_LAYER);
          mesh.layers.enable(SHADOW_CASTER_LAYER);
        },
      },
    );
    const maxMeshInFlight = options.maxMeshInFlight ?? DEFAULT_VOXEL_MESH_IN_FLIGHT;
    if (!Number.isInteger(maxMeshInFlight)
      || maxMeshInFlight < 1
      || maxMeshInFlight > MAX_VOXEL_MESH_IN_FLIGHT) {
      throw new RangeError(`Voxel mesh in-flight limit must be between 1 and ${MAX_VOXEL_MESH_IN_FLIGHT}`);
    }
    this.snapshotsPerFrame = options.snapshotsPerFrame ?? DEFAULT_VOXEL_SNAPSHOTS_PER_FRAME;
    if (!Number.isInteger(this.snapshotsPerFrame)
      || this.snapshotsPerFrame < 1
      || this.snapshotsPerFrame > MAX_VOXEL_MESH_IN_FLIGHT) {
      throw new RangeError(`Voxel snapshots per frame must be between 1 and ${MAX_VOXEL_MESH_IN_FLIGHT}`);
    }
    this.mesher = new VoxelMesherWorkerPool(
      options.workerFactory,
      options.session ?? 1,
      maxMeshInFlight,
    );
    this.arena = new VoxelMeshArena(adapter, { session: this.mesher.session });
    this.onError = options.onError ?? (() => undefined);
    this.schedule(this.world.initialChunkKeys);
  }

  private readonly onError: (error: unknown) => void;

  private enqueue(key: string): void {
    if (this.disposed || this.queuedChunks.has(key) || this.inFlightTokenByChunk.has(key)) return;
    this.queuedChunks.add(key);
    this.pending.push(key);
  }

  private schedule(keys: readonly string[], staleRecovery = false): void {
    if (this.disposed || keys.length === 0) return;
    const uniqueKeys = new Set(keys);
    this.arena.invalidateChunks(uniqueKeys);
    if (!staleRecovery) {
      this.staleRecoveryAttempt = 0;
      this.staleRecoveryNotBefore = 0;
    }
    this.idleAuditPending = true;
    const token = ++this.sequence;
    for (const key of uniqueKeys) {
      this.expectedChunkKeys.add(key);
      this.desiredTokenByChunk.set(key, token);
      this.enqueue(key);
    }
  }

  private compactQueue(): void {
    if (this.queueHead === this.pending.length) {
      this.pending.length = 0;
      this.queueHead = 0;
    } else if (this.queueHead > 1024 && this.queueHead * 2 > this.pending.length) {
      this.pending.splice(0, this.queueHead);
      this.queueHead = 0;
    }
  }

  private startSnapshots(limit: number, timeBudgetMs = Number.POSITIVE_INFINITY): number {
    const startedAt = performance.now();
    let started = 0;
    while (this.queueHead < this.pending.length
      && started < limit
      && this.mesher.availableCapacity > 0
      && (started === 0 || performance.now() - startedAt < timeBudgetMs)) {
      const key = this.pending[this.queueHead];
      this.pending[this.queueHead] = null;
      this.queueHead += 1;
      if (!key) continue;
      this.queuedChunks.delete(key);
      if (this.inFlightTokenByChunk.has(key)) continue;
      const token = this.desiredTokenByChunk.get(key);
      if (token === undefined) continue;
      this.run(key, token);
      started += 1;
    }
    this.compactQueue();
    return started;
  }

  private hasPendingWork(): boolean {
    return this.queuedChunks.size !== 0
      || this.mesher.pendingCount !== 0
      || this.inFlightTokenByChunk.size !== 0
      || this.arena.pendingTransactionCount !== 0;
  }

  private findStaleChunkKeys(): string[] {
    const stale: string[] = [];
    for (const key of this.expectedChunkKeys) {
      const active = this.arena.activeVersionOf(key);
      if (!active || !this.world.correlationIsCurrent(active)) stale.push(key);
    }
    return stale;
  }

  private recoverStaleChunksIfIdle(): void {
    // Audit once after a requested batch drains; scanning every RAF would
    // rebuild six halo keys for every otherwise-settled chunk.
    if (!this.idleAuditPending || this.hasPendingWork()) return;
    const now = performance.now();
    if (now < this.staleRecoveryNotBefore) return;

    this.idleAuditPending = false;
    const stale = this.findStaleChunkKeys();
    if (stale.length === 0) {
      this.staleRecoveryAttempt = 0;
      this.staleRecoveryNotBefore = 0;
      return;
    }

    this.schedule(stale, true);
    const retryDelay = Math.min(
      VOXEL_STALE_RECOVERY_RETRY_MAX_MS,
      VOXEL_STALE_RECOVERY_RETRY_BASE_MS * (2 ** Math.min(this.staleRecoveryAttempt, 8)),
    );
    this.staleRecoveryAttempt += 1;
    this.staleRecoveryNotBefore = now + retryDelay;
  }

  private requestSnapshotPump(): void {
    if (this.disposed
      || this.snapshotPumpTimer !== null
      || this.queuedChunks.size === 0
      || this.mesher.availableCapacity === 0
      || this.arena.pendingUploadBytes >= DEFAULT_VOXEL_UPLOAD_BACKLOG_LIMIT) return;
    this.snapshotPumpTimer = setTimeout(() => {
      this.snapshotPumpTimer = null;
      if (this.disposed) return;
      this.startSnapshots(this.snapshotsPerFrame, DEFAULT_VOXEL_SNAPSHOT_PUMP_BUDGET_MS);
      this.requestSnapshotPump();
    }, 0);
  }

  private run(key: string, token: number): void {
    const chunk = this.world.meshJob(key);
    if (!chunk) {
      this.expectedChunkKeys.delete(key);
      this.desiredTokenByChunk.delete(key);
      return;
    }
    this.inFlightTokenByChunk.set(key, token);
    void this.mesher.mesh(chunk.job)
      .then((result) => {
        if (this.inFlightTokenByChunk.get(key) === token) this.inFlightTokenByChunk.delete(key);
        if (this.disposed) return;
        if (this.desiredTokenByChunk.get(key) !== token || !this.world.correlationIsCurrent(result)) {
          this.enqueue(key);
          return;
        }
        if (!this.arena.expectChunk(result)) {
          this.enqueue(key);
          return;
        }
        this.arena.stage([voxelMeshChunkUpload(
          result,
          (mergeKey) => this.world.surfaceFor(mergeKey),
          chunk.origin,
        )]);
      })
      .catch((error: unknown) => {
        if (this.inFlightTokenByChunk.get(key) === token) this.inFlightTokenByChunk.delete(key);
        if (!this.disposed && this.desiredTokenByChunk.get(key) !== token) this.enqueue(key);
        if (!cancelled(error) && !this.disposed) this.onError(error);
      })
      .finally(() => this.requestSnapshotPump());
  }

  /** Replace model overrides and remesh only chunks whose final cells changed. */
  // 中文：重建编辑覆盖数据，仅重网格化最终单元发生变化的块。
  resetEdits(overlayActors: readonly EditorActor[], hiddenSourceRecords: Iterable<number>): void {
    this.schedule(this.world.resetEdits(overlayActors, hiddenSourceRecords));
  }

  /** Apply final actor states; related chunks are independently revision-gated. */
  applyChanges(changes: readonly ActorRenderChange[]): void {
    this.schedule(this.world.applyChanges(changes));
  }

  /** Build a bounded number of snapshots and upload a bounded number of bytes. */
  // 中文：每帧限制快照生成数与上传字节数，避免卡顿。
  flushFrame(): VoxelMeshFlushResult {
    this.startSnapshots(this.snapshotsPerFrame);
    const result = this.arena.flush();
    this.recoverStaleChunksIfIdle();
    this.requestSnapshotPump();
    return result;
  }

  // 中文：对体素占用网格做 DDA 射线步进。
  raycast(ray: Ray, maxDistance = Number.POSITIVE_INFINITY): GridRayHit | null {
    return raycastCellGrid(
      this.world.occupancy,
      [ray.origin.x, ray.origin.y, ray.origin.z],
      [ray.direction.x, ray.direction.y, ray.direction.z],
      maxDistance,
    );
  }

  cellOf(id: number): Cell | null { return this.world.cellOf(id); }
  has(id: number): boolean { return this.world.cellOf(id) !== null; }
  setVisible(value: boolean): void { this.group.visible = value; }

  get actorCount(): number { return this.world.actorCount; }
  get expectedChunkCount(): number { return this.expectedChunkKeys.size; }
  get activeChunkCount(): number { return this.arena.activeChunkCount; }
  get activePageCount(): number { return this.arena.activePageCount; }
  get pendingUploadBytes(): number { return this.arena.pendingUploadBytes; }
  get pendingGroupCount(): number { return this.queuedChunks.size; }
  get pendingMeshCount(): number { return this.mesher.pendingCount; }
  /** Expected chunks whose active mesh is absent or no longer revision-current. */
  get staleChunkKeys(): readonly string[] { return this.findStaleChunkKeys(); }
  get staleChunkCount(): number { return this.findStaleChunkKeys().length; }
  get settled(): boolean {
    if (this.pendingGroupCount !== 0
      || this.pendingMeshCount !== 0
      || this.inFlightTokenByChunk.size !== 0
      || this.arena.pendingTransactionCount !== 0
      || this.activeChunkCount !== this.expectedChunkCount) return false;
    return this.staleChunkCount === 0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pending.length = 0;
    this.queuedChunks.clear();
    this.expectedChunkKeys.clear();
    this.desiredTokenByChunk.clear();
    this.inFlightTokenByChunk.clear();
    this.idleAuditPending = false;
    if (this.snapshotPumpTimer !== null) clearTimeout(this.snapshotPumpTimer);
    this.snapshotPumpTimer = null;
    this.mesher.terminate();
    this.arena.dispose();
    this.scene.remove(this.group);
  }
}
