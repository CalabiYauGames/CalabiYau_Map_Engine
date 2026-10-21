import type { DecodeResult, DecodeResponse, DecodeFailure } from "./sceneDecoder.types";

// 中文：主线程侧的场景解码 Worker 生命周期、代数校验与取消处理。

/** Minimal one-shot Worker surface used by the browser and lifecycle tests. */
// 中文：浏览器与测试共用的最小 Worker 接口。
export interface SceneDecoderWorkerEndpoint {
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  postMessage(message: unknown, transfer: Transferable[]): void;
  terminate(): void;
}

export type SceneDecoderWorkerFactory = () => SceneDecoderWorkerEndpoint;

export interface DecodeSceneOutcome {
  result: DecodeResult;
  /** The source buffer returned by the Worker; the buffer passed in is detached. */
  actorBuffer: ArrayBuffer;
}

/** A normal decoder rejection that returned ownership of its source buffer. */
// 中文：解码被拒时仍带回源缓冲区所有权。
export class DecodeSceneError extends Error {
  constructor(message: string, readonly actorBuffer: ArrayBuffer) {
    super(message);
    this.name = "DecodeSceneError";
  }
}

function createWorker(): SceneDecoderWorkerEndpoint {
  return new Worker(new URL("./sceneDecoder.worker.ts", import.meta.url), { type: "module" });
}

function cancelled(): DOMException {
  return new DOMException("Decode cancelled", "AbortError");
}

// 中文：一次性 Worker；按 generation 丢弃过期结果，abort 直接终止。
export function decodeScene(
  actorBuffer: ArrayBuffer,
  generation: number,
  signal?: AbortSignal,
  paintableItemIds: number[] | null = null,
  dyeMasks: [number, number][] | null = null,
  eligibleItemIds: number[] | null = null,
  workerFactory: SceneDecoderWorkerFactory = createWorker,
): Promise<DecodeSceneOutcome> {
  // Nothing has been transferred yet, so a pre-aborted call leaves ownership
  // with its caller. Once posted, abort is deliberately consume-on-abort: hard
  // termination is the only way to stop this synchronous decoder immediately.
  if (signal?.aborted) return Promise.reject(cancelled());
  return new Promise((resolve, reject) => {
    const worker = workerFactory();
    let settled = false;
    const close = (): void => {
      signal?.removeEventListener("abort", abort);
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
      worker.terminate();
    };
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      close();
      settle();
    };
    const abort = (): void => finish(() => reject(cancelled()));
    const onMessage: EventListener = (rawEvent) => {
      const response = (rawEvent as MessageEvent<DecodeResponse | DecodeFailure>).data;
      if (response.generation !== generation) {
        finish(() => reject(new DecodeSceneError("Decoder returned the wrong generation", response.actorBuffer)));
        return;
      }
      if (response.type === "error") {
        finish(() => reject(new DecodeSceneError(response.message, response.actorBuffer)));
        return;
      }
      finish(() => resolve({ result: response.result, actorBuffer: response.actorBuffer }));
    };
    const onError: EventListener = (rawEvent) => {
      const event = rawEvent as ErrorEvent;
      finish(() => reject(event.error ?? new Error(event.message)));
    };
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      worker.postMessage(
        { type: "decode", generation, actorBuffer, paintableItemIds, dyeMasks, eligibleItemIds },
        [actorBuffer],
      );
    } catch (error) {
      finish(() => reject(error));
    }
  });
}
