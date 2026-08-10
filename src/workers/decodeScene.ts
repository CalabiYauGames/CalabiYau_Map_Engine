import type { DecodeResult, DecodeResponse, DecodeFailure } from "./sceneDecoder.types";

export function decodeScene(
  actorBuffer: ArrayBuffer,
  generation: number,
  signal?: AbortSignal,
  paintableItemIds: number[] | null = null,
  dyeMasks: [number, number][] | null = null,
): Promise<DecodeResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./sceneDecoder.worker.ts", import.meta.url), { type: "module" });
    const close = () => worker.terminate();
    const abort = () => {
      close();
      reject(new DOMException("Decode cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", abort, { once: true });
    worker.onmessage = (event: MessageEvent<DecodeResponse | DecodeFailure>) => {
      signal?.removeEventListener("abort", abort);
      close();
      if (event.data.generation !== generation) return;
      if (event.data.type === "error") {
        reject(new Error(event.data.message));
      } else {
        resolve(event.data.result);
      }
    };
    worker.onerror = (event) => {
      signal?.removeEventListener("abort", abort);
      close();
      reject(event.error ?? new Error(event.message));
    };
    // Do not transfer this buffer: it remains the source of truth for inspector records.
    worker.postMessage({ type: "decode", generation, actorBuffer, paintableItemIds, dyeMasks });
  });
}
