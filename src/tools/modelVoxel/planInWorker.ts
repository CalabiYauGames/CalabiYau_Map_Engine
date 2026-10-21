/**
 * The app's side of one voxelizer-worker session.
 *
 * A session owns both its Worker and the transferred model buffers. Keeping it
 * instance-scoped lets the dialog end that ownership immediately when a model
 * is replaced or the tool closes, instead of leaving a module singleton
 * holding a potentially multi-hundred-megabyte source.
 */

import type { LoadedModel } from "./loadModel";
import type { ModelPlan, ModelPlanRequest } from "./planModel";

// 中文：应用侧的体素 Worker 客户端——一次会话独占 Worker 与被传输的模型缓冲。

interface WorkerReply {
  type: "ready" | "planned" | "error";
  id: number;
  message?: string;
  plan?: ModelPlan;
}

interface PendingRequest {
  read(reply: WorkerReply): unknown;
  resolve(value: unknown): void;
  reject(reason: unknown): void;
  fatalOnError: boolean;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface QueuedPlan {
  request: Omit<ModelPlanRequest, "source">;
  resolve(plan: ModelPlan): void;
  reject(reason: unknown): void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** Minimal worker surface, exported so lifecycle tests do not need a browser Worker. */
// 中文：Worker 的最小接口，便于测试时替换。
export interface ModelVoxelWorkerEndpoint {
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  postMessage(message: unknown, transfer: Transferable[]): void;
  terminate(): void;
}

export type ModelVoxelWorkerFactory = () => ModelVoxelWorkerEndpoint;

function createWorker(): ModelVoxelWorkerEndpoint {
  return new Worker(new URL("../../workers/modelVoxel.worker.ts", import.meta.url), { type: "module" });
}

function cancelled(message = "模型解算已停止。"): DOMException {
  return new DOMException(message, "AbortError");
}

/** Every unique backing buffer owned by a loaded source. */
// 中文：收集源模型中所有可转移的底层缓冲。
export function modelTransferList(model: LoadedModel): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>();
  const add = (view: ArrayBufferView | null | undefined): void => {
    if (view?.buffer instanceof ArrayBuffer) buffers.add(view.buffer);
  };
  if (model.voxels) {
    add(model.voxels.cells);
    add(model.voxels.colors);
  }
  if (model.geometry) {
    add(model.geometry.positions);
    add(model.geometry.uvs);
    add(model.geometry.vertexColors);
    add(model.geometry.materials);
  }
  for (const material of model.materials) add(material.texture?.pixels);
  return Array.from(buffers);
}

/** One loaded model and all solve requests made against it. */
// 中文：一个模型及其全部解算请求的会话客户端。
export class ModelVoxelWorkerClient {
  private worker: ModelVoxelWorkerEndpoint | null = null;
  private modelReady = false;
  private sequence = 0;
  private readonly pending = new Map<number, PendingRequest>();
  private activePlanId: number | null = null;
  private queuedPlan: QueuedPlan | null = null;

  constructor(private readonly workerFactory: ModelVoxelWorkerFactory = createWorker) {}

  private readonly onMessage: EventListener = (event) => {
    const reply = (event as MessageEvent<WorkerReply>).data;
    if (!reply || !Number.isInteger(reply.id)) return;
    const completesActivePlan = reply.id === this.activePlanId;
    const terminalPlanReply = reply.type === "planned" || reply.type === "error";
    const pending = this.take(reply.id);
    if (!pending) {
      if (completesActivePlan && terminalPlanReply) this.finishActivePlan(reply.id);
      return;
    }
    if (reply.type === "error") {
      const error = new Error(reply.message ?? "模型 Worker 请求失败");
      pending.reject(error);
      if (pending.fatalOnError) this.stop(error);
      if (completesActivePlan) this.finishActivePlan(reply.id);
      return;
    }
    try {
      pending.resolve(pending.read(reply));
    } catch (error) {
      pending.reject(error);
      if (pending.fatalOnError) this.stop(error);
    }
    if (completesActivePlan) this.finishActivePlan(reply.id);
  };

  private readonly onWorkerError: EventListener = (event) => {
    const message = event instanceof ErrorEvent && event.message
      ? event.message
      : "模型 Worker 意外停止";
    this.stop(new Error(message));
  };

  private ensureWorker(): ModelVoxelWorkerEndpoint {
    if (!this.worker) {
      const worker = this.workerFactory();
      worker.addEventListener("message", this.onMessage);
      worker.addEventListener("error", this.onWorkerError);
      worker.addEventListener("messageerror", this.onWorkerError);
      this.worker = worker;
    }
    return this.worker;
  }

  private take(id: number): PendingRequest | undefined {
    const pending = this.pending.get(id);
    if (!pending) return undefined;
    this.pending.delete(id);
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener("abort", pending.onAbort);
    }
    return pending;
  }

  private stop(reason: unknown): void {
    this.modelReady = false;
    this.activePlanId = null;
    this.rejectQueuedPlan(reason);
    const worker = this.worker;
    this.worker = null;
    if (worker) {
      worker.removeEventListener("message", this.onMessage);
      worker.removeEventListener("error", this.onWorkerError);
      worker.removeEventListener("messageerror", this.onWorkerError);
      worker.terminate();
    }
    for (const id of Array.from(this.pending.keys())) {
      this.take(id)?.reject(reason);
    }
  }

  private rejectQueuedPlan(reason: unknown): void {
    const queued = this.queuedPlan;
    if (!queued) return;
    this.queuedPlan = null;
    if (queued.signal && queued.onAbort) queued.signal.removeEventListener("abort", queued.onAbort);
    queued.reject(reason);
  }

  private finishActivePlan(id: number): void {
    if (this.activePlanId !== id) return;
    this.activePlanId = null;
    const queued = this.queuedPlan;
    if (!queued) return;
    this.queuedPlan = null;
    if (queued.signal && queued.onAbort) queued.signal.removeEventListener("abort", queued.onAbort);
    if (queued.signal?.aborted) {
      queued.reject(cancelled());
      return;
    }
    this.sendPlan(queued.request, queued.signal).then(queued.resolve, queued.reject);
  }

  private request<T>(
    message: Record<string, unknown>,
    read: (reply: WorkerReply) => T,
    signal?: AbortSignal,
    transfer: Transferable[] = [],
    fatalOnError = false,
    onPosted?: (id: number) => void,
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(cancelled());
    const active = this.ensureWorker();
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const pending: PendingRequest = {
        read,
        resolve: (value) => resolve(value as T),
        reject,
        fatalOnError,
        signal,
      };
      if (signal) {
        pending.onAbort = () => {
          const aborted = this.take(id);
          aborted?.reject(cancelled());
        };
        signal.addEventListener("abort", pending.onAbort, { once: true });
      }
      this.pending.set(id, pending);
      try {
        onPosted?.(id);
        active.postMessage({ ...message, id }, transfer);
      } catch (error) {
        this.take(id)?.reject(error);
        this.stop(error);
      }
    });
  }

  private sendPlan(
    request: Omit<ModelPlanRequest, "source">,
    signal?: AbortSignal,
  ): Promise<ModelPlan> {
    return this.request<ModelPlan>({ type: "plan", request }, (reply) => {
      if (reply.type !== "planned" || !reply.plan) throw new Error("模型 Worker 返回了无效的解算结果");
      return reply.plan;
    }, signal, [], false, (id) => { this.activePlanId = id; });
  }

  private queueLatestPlan(
    request: Omit<ModelPlanRequest, "source">,
    signal?: AbortSignal,
  ): Promise<ModelPlan> {
    if (signal?.aborted) return Promise.reject(cancelled());
    this.rejectQueuedPlan(cancelled("模型解算已被较新的请求替换。"));
    return new Promise<ModelPlan>((resolve, reject) => {
      const queued: QueuedPlan = { request, resolve, reject, signal };
      if (signal) {
        queued.onAbort = () => {
          if (this.queuedPlan !== queued) return;
          this.rejectQueuedPlan(cancelled());
        };
        signal.addEventListener("abort", queued.onAbort, { once: true });
      }
      this.queuedPlan = queued;
    });
  }

  /**
   * Transfer a model into a fresh worker, replacing and releasing the previous
   * worker even when it is in the middle of an expensive solve.
   */
// 中文：把模型转移给新 Worker，同时释放旧 Worker 与旧模型。
  sendModel(model: LoadedModel): Promise<void> {
    this.stop(cancelled("模型已替换。"));
    const source = model.voxels
      ? { kind: "voxels" as const, voxels: model.voxels }
      : { kind: "mesh" as const, geometry: model.geometry!, materials: model.materials };
    return this.request<void>(
      { type: "model", source },
      (reply) => {
        if (reply.type !== "ready") throw new Error("模型 Worker 返回了无效的载入结果");
        this.modelReady = true;
      },
      undefined,
      modelTransferList(model),
      true,
    );
  }

  /** Solve the model currently owned by this session. */
// 中文：解算当前模型；有任务进行中时只保留最新请求排队。
  plan(request: Omit<ModelPlanRequest, "source">, signal?: AbortSignal): Promise<ModelPlan> {
    if (!this.modelReady) return Promise.reject(new Error("还没有载入模型。"));
    return this.activePlanId === null
      ? this.sendPlan(request, signal)
      : this.queueLatestPlan(request, signal);
  }

  /** End all work, release the transferred model and reject every waiter. */
// 中文：结束所有工作、释放模型并拒绝全部等待者。
  terminate(): void {
    this.stop(cancelled());
  }

  /** False after termination or a worker failure, when the transferred source is gone. */
  get hasModel(): boolean {
    return this.modelReady;
  }
}
