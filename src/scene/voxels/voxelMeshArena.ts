// 中文：体素 GPU 页的版本门控与帧预算上传（旧页保持可见直到新页就绪）。
import {
  sameVoxelMeshCorrelation,
  type HaloRevisionVector,
  type VoxelMeshCorrelation,
  type VoxelMeshGeometry,
  type VoxelMeshSuccess,
} from "./voxelMesherProtocol";

export const DEFAULT_VOXEL_UPLOAD_BYTE_BUDGET = 1024 * 1024;
export const DEFAULT_VOXEL_UPLOAD_TIME_BUDGET_MS = 2;

export type VoxelChunkOrigin = readonly [number, number, number];

export interface VoxelMeshSurfaceGeometry extends VoxelMeshGeometry {
  readonly assetKey: string;
  readonly materialKey: string;
  /** Per-surface linear RGB tint. Omitted surfaces use white. */
  readonly color?: readonly [number, number, number];
}

/** One worker result after its merge keys have been resolved to render surfaces. */
// 中文：块上传载荷：块原点 + 已解析材质的几何页列表。
export interface VoxelMeshChunkUpload extends VoxelMeshCorrelation {
  readonly origin: VoxelChunkOrigin;
  readonly pages: readonly VoxelMeshSurfaceGeometry[];
}

/** Exact page payload seen by the GPU adapter. */
export interface VoxelMeshGpuPageSource extends VoxelMeshSurfaceGeometry, VoxelMeshCorrelation {
  readonly origin: VoxelChunkOrigin;
}

// 中文：GPU 页适配器抽象，便于 Three 实现与测试替身互换。
export interface VoxelMeshPageAdapter<Page> {
  /** Create the fixed-capacity GPU page. It is made invisible before staging completes. */
  uploadPage(source: VoxelMeshGpuPageSource): Page;
  setPageVisible(page: Page, visible: boolean): void;
  disposePage(page: Page): void;
  /** Optional synchronous maintenance pass. Call only when uploads are idle. */
  compact?(): number;
  /** Release adapter-owned shared resources after all pages have been returned. */
  dispose(): void;
}

export interface VoxelMeshArenaOptions {
  session?: number;
  byteBudget?: number;
  timeBudgetMs?: number;
  now?: () => number;
}

export interface VoxelMeshFlushOptions {
  byteBudget?: number;
  timeBudgetMs?: number;
}

export interface VoxelMeshFlushResult {
  readonly uploadedPages: number;
  readonly uploadedBytes: number;
  readonly committedTransactions: readonly number[];
  readonly discardedTransactions: readonly number[];
  readonly remainingPages: number;
  readonly remainingBytes: number;
}

interface StagedChunk<Page> {
  readonly version: VoxelMeshCorrelation;
  readonly origin: VoxelChunkOrigin;
  readonly pages: Page[];
}

interface ActiveChunk<Page> extends StagedChunk<Page> {}

interface StagedTransaction<Page> {
  readonly id: number;
  readonly chunks: StagedChunk<Page>[];
  state: "queued" | "committed" | "cancelled";
  remainingUploads: number;
  remainingBytes: number;
}

interface UploadJob<Page> {
  readonly transaction: StagedTransaction<Page>;
  readonly chunk: StagedChunk<Page>;
  readonly source: VoxelMeshGpuPageSource;
  readonly bytes: number;
}

function defaultNow(): number {
  return performance.now();
}

function assertBudget(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${label} must be a finite non-negative number`);
  return value;
}

function copyHaloRevisions(revisions: HaloRevisionVector): HaloRevisionVector {
  return [revisions[0], revisions[1], revisions[2], revisions[3], revisions[4], revisions[5]];
}

function copyCorrelation(source: VoxelMeshCorrelation): VoxelMeshCorrelation {
  return {
    session: source.session,
    requestId: source.requestId,
    chunkKey: source.chunkKey,
    chunkRevision: source.chunkRevision,
    haloRevisions: copyHaloRevisions(source.haloRevisions),
  };
}

function copyOrigin(origin: VoxelChunkOrigin): VoxelChunkOrigin {
  return [origin[0], origin[1], origin[2]];
}

export function voxelMeshPageByteLength(page: VoxelMeshGeometry): number {
  return page.positions.byteLength
    + page.normals.byteLength
    + page.uvs.byteLength
    + page.indices.byteLength;
}

export type VoxelMeshSurfaceResolver = (
  mergeKey: number,
) => { readonly assetKey: string; readonly materialKey: string };

/** Resolve a worker result into the arena's chunk upload shape without copying its buffers. */
export function voxelMeshChunkUpload(
  result: VoxelMeshSuccess,
  surfaceFor: VoxelMeshSurfaceResolver,
  origin: VoxelChunkOrigin = [0, 0, 0],
): VoxelMeshChunkUpload {
  return {
    session: result.session,
    requestId: result.requestId,
    chunkKey: result.chunkKey,
    chunkRevision: result.chunkRevision,
    haloRevisions: copyHaloRevisions(result.haloRevisions),
    origin: copyOrigin(origin),
    pages: result.geometries.map((geometry) => ({ ...geometry, ...surfaceFor(geometry.mergeKey) })),
  };
}

/**
 * Revision-gated, frame-budgeted ownership of fixed GPU pages.
 *
 * Call `expectChunk` as soon as an edit schedules a mesh. Worker results may
 * then be grouped into one `stage` transaction. Old pages stay visible until
 * every new page is uploaded and every chunk correlation is still current.
 */
// 中文：按版本门控、受帧预算限制的固定 GPU 页分配器。
export class VoxelMeshArena<Page> {
  private readonly expectedByChunk = new Map<string, VoxelMeshCorrelation>();
  private readonly activeByChunk = new Map<string, ActiveChunk<Page>>();
  private readonly stagedByChunk = new Map<string, StagedTransaction<Page>>();
  private readonly transactions = new Set<StagedTransaction<Page>>();
  private uploadQueue: Array<UploadJob<Page> | null> = [];
  private queueHead = 0;
  private sequence = 0;
  private currentSession: number;
  private readonly defaultByteBudget: number;
  private readonly defaultTimeBudgetMs: number;
  private readonly now: () => number;
  private disposed = false;

  constructor(
    private readonly adapter: VoxelMeshPageAdapter<Page>,
    options: VoxelMeshArenaOptions = {},
  ) {
    this.currentSession = options.session ?? 1;
    if (!Number.isSafeInteger(this.currentSession)) throw new TypeError("Voxel mesh arena session must be a safe integer");
    this.defaultByteBudget = assertBudget(
      options.byteBudget ?? DEFAULT_VOXEL_UPLOAD_BYTE_BUDGET,
      "Voxel upload byte budget",
    );
    this.defaultTimeBudgetMs = assertBudget(
      options.timeBudgetMs ?? DEFAULT_VOXEL_UPLOAD_TIME_BUDGET_MS,
      "Voxel upload time budget",
    );
    this.now = options.now ?? defaultNow;
  }

  private assertActive(): void {
    if (this.disposed) throw new Error("Voxel mesh arena has been disposed");
  }

  private isFresh(version: VoxelMeshCorrelation): boolean {
    const expected = this.expectedByChunk.get(version.chunkKey);
    return version.session === this.currentSession
      && expected !== undefined
      && sameVoxelMeshCorrelation(version, expected);
  }

  private transactionIsFresh(transaction: StagedTransaction<Page>): boolean {
    return transaction.chunks.every((chunk) => this.isFresh(chunk.version));
  }

  private releaseQueuedSources(transaction: StagedTransaction<Page>): void {
    for (let index = this.queueHead; index < this.uploadQueue.length; index += 1) {
      if (this.uploadQueue[index]?.transaction === transaction) this.uploadQueue[index] = null;
    }
  }

  private cancelTransaction(transaction: StagedTransaction<Page>): void {
    if (transaction.state !== "queued") return;
    transaction.state = "cancelled";
    this.transactions.delete(transaction);
    this.releaseQueuedSources(transaction);
    for (const chunk of transaction.chunks) {
      if (this.stagedByChunk.get(chunk.version.chunkKey) === transaction) {
        this.stagedByChunk.delete(chunk.version.chunkKey);
      }
      for (const page of chunk.pages) this.adapter.disposePage(page);
      chunk.pages.length = 0;
    }
    transaction.remainingUploads = 0;
    transaction.remainingBytes = 0;
  }

  private commitTransaction(transaction: StagedTransaction<Page>): void {
    if (transaction.state !== "queued") return;
    const oldPages: Page[] = [];
    for (const chunk of transaction.chunks) {
      const active = this.activeByChunk.get(chunk.version.chunkKey);
      if (active) oldPages.push(...active.pages);
    }

    // Rendering cannot interleave this synchronous visibility swap. No frame
    // can therefore observe a transaction with only some chunks replaced.
    for (const page of oldPages) this.adapter.setPageVisible(page, false);
    for (const chunk of transaction.chunks) {
      for (const page of chunk.pages) this.adapter.setPageVisible(page, true);
    }

    transaction.state = "committed";
    this.transactions.delete(transaction);
    for (const chunk of transaction.chunks) {
      this.activeByChunk.set(chunk.version.chunkKey, chunk);
      if (this.stagedByChunk.get(chunk.version.chunkKey) === transaction) {
        this.stagedByChunk.delete(chunk.version.chunkKey);
      }
    }
    for (const page of oldPages) this.adapter.disposePage(page);
  }

  private settleReadyTransactions(committed: number[], discarded: number[]): void {
    for (const transaction of Array.from(this.transactions)) {
      if (transaction.remainingUploads !== 0) continue;
      if (this.transactionIsFresh(transaction)) {
        this.commitTransaction(transaction);
        committed.push(transaction.id);
      } else {
        this.cancelTransaction(transaction);
        discarded.push(transaction.id);
      }
    }
  }

  /**
   * Register the exact result currently wanted for a chunk.
   *
   * Request ids are monotonic inside a session, so an out-of-order caller
   * cannot move the gate backwards even if its chunk revision is lower after
   * an undo.
   */
  // 中文：登记某块当前期望的结果版本；旧请求不能回溯。
  expectChunk(version: VoxelMeshCorrelation): boolean {
    this.assertActive();
    if (version.session !== this.currentSession) return false;
    const previous = this.expectedByChunk.get(version.chunkKey);
    if (previous) {
      if (version.requestId < previous.requestId) return false;
      if (version.requestId === previous.requestId) {
        return sameVoxelMeshCorrelation(version, previous);
      }
    }

    this.expectedByChunk.set(version.chunkKey, copyCorrelation(version));
    const staged = this.stagedByChunk.get(version.chunkKey);
    if (staged) this.cancelTransaction(staged);
    return true;
  }

  /** Cancel staged replacements and reopen gates for chunks whose desired state changed. */
  invalidateChunks(chunkKeys: Iterable<string>): void {
    this.assertActive();
    const staleTransactions = new Set<StagedTransaction<Page>>();
    for (const chunkKey of chunkKeys) {
      this.expectedByChunk.delete(chunkKey);
      const staged = this.stagedByChunk.get(chunkKey);
      if (staged) staleTransactions.add(staged);
    }
    for (const transaction of staleTransactions) {
      for (const chunk of transaction.chunks) this.expectedByChunk.delete(chunk.version.chunkKey);
      this.cancelTransaction(transaction);
    }
  }

  /** Queue one atomic update spanning one or more chunks. Returns null when stale. */
  // 中文：暂存一次跨块的原子更新；版本过期时返回 null。
  stage(chunks: readonly VoxelMeshChunkUpload[]): number | null {
    this.assertActive();
    if (chunks.length === 0) throw new RangeError("Voxel mesh transaction must contain at least one chunk");
    const uniqueChunks = new Set<string>();
    for (const chunk of chunks) {
      if (uniqueChunks.has(chunk.chunkKey)) throw new Error(`Voxel mesh transaction repeats chunk ${chunk.chunkKey}`);
      uniqueChunks.add(chunk.chunkKey);
      if (!this.isFresh(chunk)) return null;
    }

    for (const chunk of chunks) {
      const previous = this.stagedByChunk.get(chunk.chunkKey);
      if (previous) this.cancelTransaction(previous);
    }

    const transaction: StagedTransaction<Page> = {
      id: ++this.sequence,
      chunks: [],
      state: "queued",
      remainingUploads: 0,
      remainingBytes: 0,
    };
    for (const upload of chunks) {
      const version = copyCorrelation(upload);
      const origin = copyOrigin(upload.origin);
      const chunk: StagedChunk<Page> = { version, origin, pages: [] };
      transaction.chunks.push(chunk);
      this.stagedByChunk.set(version.chunkKey, transaction);
      for (const page of upload.pages) {
        const source: VoxelMeshGpuPageSource = { ...version, origin, ...page };
        const bytes = voxelMeshPageByteLength(page);
        this.uploadQueue.push({ transaction, chunk, source, bytes });
        transaction.remainingUploads += 1;
        transaction.remainingBytes += bytes;
      }
    }
    this.transactions.add(transaction);
    return transaction.id;
  }

  /** Perform one frame's bounded upload work, then publish any complete transactions. */
  // 中文：执行一帧有界上传，并发布已完整的更新事务。
  flush(options: VoxelMeshFlushOptions = {}): VoxelMeshFlushResult {
    this.assertActive();
    const byteBudget = assertBudget(options.byteBudget ?? this.defaultByteBudget, "Voxel upload byte budget");
    const timeBudgetMs = assertBudget(options.timeBudgetMs ?? this.defaultTimeBudgetMs, "Voxel upload time budget");
    const committed: number[] = [];
    const discarded: number[] = [];
    let uploadedPages = 0;
    let uploadedBytes = 0;
    const startedAt = this.now();

    // Empty chunks are valid removals and need no upload to become ready.
    this.settleReadyTransactions(committed, discarded);

    while (this.queueHead < this.uploadQueue.length) {
      const job = this.uploadQueue[this.queueHead];
      if (!job || job.transaction.state !== "queued") {
        this.uploadQueue[this.queueHead] = null;
        this.queueHead += 1;
        continue;
      }
      if (!this.transactionIsFresh(job.transaction)) {
        const id = job.transaction.id;
        this.cancelTransaction(job.transaction);
        discarded.push(id);
        continue;
      }
      if (byteBudget === 0 || timeBudgetMs === 0) break;
      if (uploadedPages > 0 && uploadedBytes + job.bytes > byteBudget) break;
      if (uploadedPages > 0 && this.now() - startedAt >= timeBudgetMs) break;

      this.uploadQueue[this.queueHead] = null;
      this.queueHead += 1;
      try {
        const page = this.adapter.uploadPage(job.source);
        job.chunk.pages.push(page);
        this.adapter.setPageVisible(page, false);
      } catch (error) {
        this.cancelTransaction(job.transaction);
        throw error;
      }
      job.transaction.remainingUploads -= 1;
      job.transaction.remainingBytes -= job.bytes;
      uploadedPages += 1;
      uploadedBytes += job.bytes;

      if (job.transaction.remainingUploads === 0) {
        if (this.transactionIsFresh(job.transaction)) {
          this.commitTransaction(job.transaction);
          committed.push(job.transaction.id);
        } else {
          const id = job.transaction.id;
          this.cancelTransaction(job.transaction);
          discarded.push(id);
        }
      }
    }

    if (this.queueHead === this.uploadQueue.length) {
      this.uploadQueue = [];
      this.queueHead = 0;
    } else if (this.queueHead > 1024 && this.queueHead * 2 > this.uploadQueue.length) {
      this.uploadQueue = this.uploadQueue.slice(this.queueHead);
      this.queueHead = 0;
    }

    return {
      uploadedPages,
      uploadedBytes,
      committedTransactions: committed,
      discardedTransactions: discarded,
      remainingPages: this.pendingUploadCount,
      remainingBytes: this.pendingUploadBytes,
    };
  }

  /** Drop all visible and staged pages before accepting a new ownership domain. */
  replaceSession(nextSession = this.currentSession + 1): number {
    this.assertActive();
    if (!Number.isSafeInteger(nextSession)) throw new TypeError("Voxel mesh arena session must be a safe integer");
    for (const transaction of Array.from(this.transactions)) this.cancelTransaction(transaction);
    for (const active of this.activeByChunk.values()) {
      for (const page of active.pages) this.adapter.disposePage(page);
    }
    this.activeByChunk.clear();
    this.expectedByChunk.clear();
    this.stagedByChunk.clear();
    this.uploadQueue = [];
    this.queueHead = 0;
    this.currentSession = nextSession;
    return nextSession;
  }

  activeVersionOf(chunkKey: string): VoxelMeshCorrelation | undefined {
    const version = this.activeByChunk.get(chunkKey)?.version;
    return version ? copyCorrelation(version) : undefined;
  }

  activePagesFor(chunkKey: string): readonly Page[] {
    return [...(this.activeByChunk.get(chunkKey)?.pages ?? [])];
  }

  get session(): number { return this.currentSession; }
  get activeChunkCount(): number { return this.activeByChunk.size; }
  get activePageCount(): number {
    let count = 0;
    for (const chunk of this.activeByChunk.values()) count += chunk.pages.length;
    return count;
  }
  get pendingTransactionCount(): number { return this.transactions.size; }
  get pendingUploadCount(): number {
    let count = 0;
    for (const transaction of this.transactions) count += transaction.remainingUploads;
    return count;
  }
  get pendingUploadBytes(): number {
    let bytes = 0;
    for (const transaction of this.transactions) bytes += transaction.remainingBytes;
    return bytes;
  }

  /** Explicitly compact adapter storage after all staged uploads have settled. */
  compact(): number {
    this.assertActive();
    if (this.transactions.size !== 0) {
      throw new Error("Cannot compact voxel mesh pages while uploads are pending");
    }
    return this.adapter.compact?.() ?? 0;
  }

  dispose(): void {
    if (this.disposed) return;
    for (const transaction of Array.from(this.transactions)) this.cancelTransaction(transaction);
    for (const active of this.activeByChunk.values()) {
      for (const page of active.pages) this.adapter.disposePage(page);
    }
    this.activeByChunk.clear();
    this.expectedByChunk.clear();
    this.stagedByChunk.clear();
    this.uploadQueue = [];
    this.queueHead = 0;
    this.adapter.dispose();
    this.disposed = true;
  }
}
