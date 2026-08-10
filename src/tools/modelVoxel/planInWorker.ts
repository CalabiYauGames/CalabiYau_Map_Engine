/**
 * The app's side of the voxelizer worker.
 *
 * Mirrors `data/compileInWorker`: one long-lived worker, replies correlated by
 * id rather than by a one-shot listener, and a cancellation path. What differs
 * is that this worker is *stateful* -- it holds the loaded model -- so the
 * client has to remember what it sent, and re-send whenever the model changes.
 */

import type { LoadedModel } from "./loadModel";
import type { ModelPlan, ModelPlanRequest } from "./planModel";

interface WorkerReply {
  type: "ready" | "planned" | "error";
  id: number;
  message?: string;
  plan?: ModelPlan;
}

let worker: Worker | null = null;
let sequence = 0;

function ensureWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL("../../workers/modelVoxel.worker.ts", import.meta.url), { type: "module" });
  }
  return worker;
}

/** Post one request and await the reply that carries its id. */
function request<T>(
  message: Record<string, unknown>,
  read: (reply: WorkerReply) => T,
  failure: string,
  signal?: AbortSignal,
): Promise<T> {
  const active = ensureWorker();
  const id = ++sequence;
  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => {
      active.removeEventListener("message", onMessage);
      signal?.removeEventListener("abort", onAbort);
    };
    const onMessage = (event: MessageEvent<WorkerReply>): void => {
      if (event.data.id !== id) return;
      cleanup();
      if (event.data.type === "error") {
        reject(new Error(event.data.message ?? failure));
        return;
      }
      resolve(read(event.data));
    };
    const onAbort = (): void => {
      cleanup();
      reject(new DOMException("Request cancelled", "AbortError"));
    };
    active.addEventListener("message", onMessage);
    signal?.addEventListener("abort", onAbort, { once: true });
    active.postMessage({ ...message, id });
  });
}

/**
 * Hand the worker a model, replacing whatever it held.
 *
 * The typed arrays are cloned rather than transferred: the dialog keeps the
 * loaded model so it can re-send after a worker restart, and a transferred
 * buffer would leave it holding an empty one.
 */
export function sendModel(model: LoadedModel): Promise<void> {
  const source = model.voxels
    ? { kind: "voxels" as const, voxels: model.voxels }
    : { kind: "mesh" as const, geometry: model.geometry!, materials: model.materials };
  return request<void>({ type: "model", source }, () => undefined, "模型载入失败");
}

/** Solve the model the worker is holding. */
export function planInWorker(request_: Omit<ModelPlanRequest, "source">, signal?: AbortSignal): Promise<ModelPlan> {
  return request<ModelPlan>(
    { type: "plan", request: request_ },
    (reply) => reply.plan!,
    "模型解算失败",
    signal,
  );
}
