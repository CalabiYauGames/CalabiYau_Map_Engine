// 中文：体素网格化 Worker 客户端/池：请求版本关联与背压控制。
import {
  hasVoxelMeshCorrelation,
  isCurrentVoxelMeshResponse,
  sameVoxelMeshCorrelation,
  voxelMeshRequestTransferList,
  type HaloRevisionVector,
  type VoxelMeshGeometry,
  type VoxelMeshRequest,
  type VoxelMeshResponse,
  type VoxelMeshSuccess,
} from "./voxelMesherProtocol";

export type VoxelMeshJob = Omit<VoxelMeshRequest, "type" | "session" | "requestId">;
export const MAX_VOXEL_MESH_IN_FLIGHT = 4;

/** Minimal surface used by the browser Worker and lifecycle-test doubles. */
// 中文：Worker 最小接口，便于测试替身的接入。
export interface VoxelMesherWorkerEndpoint {
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
}

export type VoxelMesherWorkerFactory = () => VoxelMesherWorkerEndpoint;

interface PendingMesh {
  readonly request: VoxelMeshRequest;
  readonly resolve: (result: VoxelMeshSuccess) => void;
  readonly reject: (reason: unknown) => void;
  readonly signal?: AbortSignal;
  onAbort?: () => void;
}

function createWorker(): VoxelMesherWorkerEndpoint {
  return new Worker(new URL("../../workers/voxelMesher.worker.ts", import.meta.url), { type: "module" });
}

function abortError(message = "Voxel mesh request cancelled"): DOMException {
  return new DOMException(message, "AbortError");
}

function protocolError(message: string): Error {
  return new Error(`Voxel mesher protocol error: ${message}`);
}

function copyHaloRevisions(revisions: HaloRevisionVector): HaloRevisionVector {
  return [
    revisions[0],
    revisions[1],
    revisions[2],
    revisions[3],
    revisions[4],
    revisions[5],
  ];
}

function hasSuccessPayload(response: VoxelMeshResponse): response is VoxelMeshSuccess {
  if (response.type !== "meshed" || !Number.isSafeInteger(response.quadCount) || response.quadCount < 0) return false;
  if (!Array.isArray(response.geometries)) return false;
  return response.geometries.every((geometry: VoxelMeshGeometry) => Number.isSafeInteger(geometry?.mergeKey)
    && geometry.positions instanceof Float32Array
    && geometry.normals instanceof Float32Array
    && geometry.uvs instanceof Float32Array
    && geometry.indices instanceof Uint16Array);
}

/**
 * Owns one lazy Worker and accepts a result only while it is still the newest
 * request for the exact chunk and six-face halo revision tuple.
 */
// 中文：单 Worker 客户端：只接受最新请求（同块同 halo 版本）的回复。
export class VoxelMesherWorkerClient {
  private worker: VoxelMesherWorkerEndpoint | null = null;
  private sequence = 0;
  private currentSession: number;
  private readonly pending = new Map<number, PendingMesh>();
  /** Includes superseded/aborted messages that the Worker still has to consume. */
  private readonly postedRequestIds = new Set<number>();
  private readonly latestByChunk = new Map<string, VoxelMeshRequest>();

  constructor(
    private readonly workerFactory: VoxelMesherWorkerFactory = createWorker,
    initialSession = 1,
    private readonly maxInFlight = MAX_VOXEL_MESH_IN_FLIGHT,
  ) {
    if (!Number.isSafeInteger(initialSession)) throw new TypeError("Voxel mesh session must be a safe integer");
    if (!Number.isInteger(maxInFlight) || maxInFlight < 1 || maxInFlight > MAX_VOXEL_MESH_IN_FLIGHT) {
      throw new RangeError(`Voxel mesh in-flight limit must be between 1 and ${MAX_VOXEL_MESH_IN_FLIGHT}`);
    }
    this.currentSession = initialSession;
  }

  private readonly onMessage: EventListener = (event) => {
    const raw = (event as MessageEvent<unknown>).data;
    if (!raw || typeof raw !== "object") {
      this.stop(protocolError("malformed response"));
      return;
    }
    const requestId = (raw as { requestId?: unknown }).requestId;
    if (!Number.isSafeInteger(requestId)) {
      this.stop(protocolError("response has no valid request id"));
      return;
    }
    this.postedRequestIds.delete(requestId as number);
    const pending = this.pending.get(requestId as number);
    if (!pending) return;

    const type = (raw as { type?: unknown }).type;
    if ((type !== "meshed" && type !== "error") || !hasVoxelMeshCorrelation(raw)) {
      this.stop(protocolError(`malformed response for request ${requestId}`));
      return;
    }
    const response = raw as VoxelMeshResponse;
    if (!sameVoxelMeshCorrelation(response, pending.request)) {
      this.stop(protocolError(`correlation mismatch for request ${requestId}`));
      return;
    }

    const latest = this.latestByChunk.get(pending.request.chunkKey);
    if (!isCurrentVoxelMeshResponse(response, this.currentSession, latest)) {
      this.take(pending.request.requestId);
      return;
    }
    if (response.type === "meshed" && !hasSuccessPayload(response)) {
      this.stop(protocolError(`invalid geometry payload for request ${requestId}`));
      return;
    }
    if (response.type === "error" && typeof response.message !== "string") {
      this.stop(protocolError(`invalid error payload for request ${requestId}`));
      return;
    }

    const settled = this.take(pending.request.requestId);
    if (!settled) return;
    if (this.latestByChunk.get(pending.request.chunkKey)?.requestId === pending.request.requestId) {
      this.latestByChunk.delete(pending.request.chunkKey);
    }
    if (response.type === "error") settled.reject(new Error(response.message));
    else settled.resolve(response);
  };

  private readonly onWorkerError: EventListener = (event) => {
    const eventMessage = (event as Event & { message?: unknown }).message;
    const message = typeof eventMessage === "string" && eventMessage
      ? eventMessage
      : "Voxel mesher Worker stopped unexpectedly";
    event.preventDefault?.();
    this.stop(new Error(message));
  };

  private ensureWorker(): VoxelMesherWorkerEndpoint {
    if (!this.worker) {
      const worker = this.workerFactory();
      worker.addEventListener("message", this.onMessage);
      worker.addEventListener("error", this.onWorkerError);
      worker.addEventListener("messageerror", this.onWorkerError);
      this.worker = worker;
    }
    return this.worker;
  }

  private take(requestId: number): PendingMesh | undefined {
    const pending = this.pending.get(requestId);
    if (!pending) return undefined;
    this.pending.delete(requestId);
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener("abort", pending.onAbort);
    }
    return pending;
  }

  private rejectLatest(chunkKey: string, reason: unknown): void {
    const latest = this.latestByChunk.get(chunkKey);
    if (!latest) return;
    this.latestByChunk.delete(chunkKey);
    this.take(latest.requestId)?.reject(reason);
  }

  private stop(reason: unknown): void {
    const worker = this.worker;
    this.worker = null;
    if (worker) {
      worker.removeEventListener("message", this.onMessage);
      worker.removeEventListener("error", this.onWorkerError);
      worker.removeEventListener("messageerror", this.onWorkerError);
      worker.terminate();
    }
    this.latestByChunk.clear();
    this.postedRequestIds.clear();
    for (const requestId of Array.from(this.pending.keys())) {
      this.take(requestId)?.reject(reason);
    }
  }

  // 中文：将任务快照转移（零拷贝）给 Worker 并返回结果 Promise。
  /** Transfer a job-owned compact snapshot to the Worker. */
  mesh(job: VoxelMeshJob, signal?: AbortSignal): Promise<VoxelMeshSuccess> {
    if (signal?.aborted) return Promise.reject(abortError());
    if (this.postedRequestIds.size >= this.maxInFlight) {
      return Promise.reject(new Error("Voxel mesher backpressure limit reached"));
    }
    this.rejectLatest(job.chunkKey, abortError("Voxel mesh request superseded"));

    const request: VoxelMeshRequest = {
      type: "mesh",
      session: this.currentSession,
      requestId: ++this.sequence,
      chunkKey: job.chunkKey,
      chunkRevision: job.chunkRevision,
      haloRevisions: copyHaloRevisions(job.haloRevisions),
      snapshot: job.snapshot,
    };

    return new Promise<VoxelMeshSuccess>((resolve, reject) => {
      let worker: VoxelMesherWorkerEndpoint;
      try {
        worker = this.ensureWorker();
      } catch (error) {
        reject(error);
        return;
      }

      const pending: PendingMesh = { request, resolve, reject, signal };
      if (signal) {
        pending.onAbort = () => {
          const aborted = this.take(request.requestId);
          if (!aborted) return;
          const latest = this.latestByChunk.get(request.chunkKey);
          if (latest?.requestId === request.requestId) this.latestByChunk.delete(request.chunkKey);
          aborted.reject(abortError());
        };
        signal.addEventListener("abort", pending.onAbort, { once: true });
      }
      this.pending.set(request.requestId, pending);
      this.latestByChunk.set(request.chunkKey, request);
      this.postedRequestIds.add(request.requestId);
      try {
        worker.postMessage(request, voxelMeshRequestTransferList(request));
      } catch (error) {
        this.stop(error);
      }
    });
  }

  /** End the old ownership domain so no reply from it can enter the new scene. */
  replaceSession(nextSession = this.currentSession + 1): number {
    if (!Number.isSafeInteger(nextSession)) throw new TypeError("Voxel mesh session must be a safe integer");
    this.stop(abortError("Voxel mesh session replaced"));
    this.currentSession = nextSession;
    return nextSession;
  }

  /** Release the Worker and reject every outstanding mesh request. */
  terminate(): void {
    this.stop(abortError());
  }

  get session(): number {
    return this.currentSession;
  }

  /** Requests posted to the Worker that have not produced a terminal reply. */
  get pendingCount(): number {
    return this.postedRequestIds.size;
  }

  get availableCapacity(): number { return this.maxInFlight - this.postedRequestIds.size; }
}

/**
 * Runs one single-flight client per Worker so CPU meshing actually uses more
 * than one core. `VoxelMesherWorkerClient` remains the correlation/lifecycle
 * boundary for each endpoint; this class only assigns independent chunks.
 */
// 中文：多 Worker 池：按空闲容量分配块，并行生成网格。
export class VoxelMesherWorkerPool {
  private readonly clients: VoxelMesherWorkerClient[] = [];
  private currentSession: number;

  constructor(
    private readonly workerFactory: VoxelMesherWorkerFactory = createWorker,
    initialSession = 1,
    private readonly maxWorkers = MAX_VOXEL_MESH_IN_FLIGHT,
  ) {
    if (!Number.isSafeInteger(initialSession)) throw new TypeError("Voxel mesh session must be a safe integer");
    if (!Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > MAX_VOXEL_MESH_IN_FLIGHT) {
      throw new RangeError(`Voxel mesh worker count must be between 1 and ${MAX_VOXEL_MESH_IN_FLIGHT}`);
    }
    this.currentSession = initialSession;
  }

  mesh(job: VoxelMeshJob, signal?: AbortSignal): Promise<VoxelMeshSuccess> {
    let client = this.clients.find((candidate) => candidate.availableCapacity > 0);
    if (!client && this.clients.length < this.maxWorkers) {
      client = new VoxelMesherWorkerClient(this.workerFactory, this.currentSession, 1);
      this.clients.push(client);
    }
    if (!client) return Promise.reject(new Error("Voxel mesher backpressure limit reached"));
    return client.mesh(job, signal);
  }

  replaceSession(nextSession = this.currentSession + 1): number {
    if (!Number.isSafeInteger(nextSession)) throw new TypeError("Voxel mesh session must be a safe integer");
    for (const client of this.clients) client.terminate();
    this.clients.length = 0;
    this.currentSession = nextSession;
    return nextSession;
  }

  terminate(): void {
    for (const client of this.clients) client.terminate();
    this.clients.length = 0;
  }

  get session(): number { return this.currentSession; }
  get pendingCount(): number {
    return this.clients.reduce((total, client) => total + client.pendingCount, 0);
  }
  get availableCapacity(): number { return this.maxWorkers - this.pendingCount; }
}
