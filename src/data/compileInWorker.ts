import packUrl from "../generated/ugc.pack?url";
import { assembleKey } from "../generated/packKey";
import type { ImportedMap, SceneManifest } from "../api/contracts";
import type { LoadedScene } from "./loadScene";

export interface CompiledMap {
  importedMap: ImportedMap;
  loadedScene: LoadedScene;
  /** Exact original bytes, retained so the map can be re-saved unchanged. */
  sourceBytes: Uint8Array;
}

interface WorkerReply {
  type: "compiled" | "error";
  id: number;
  message?: string;
  importedMap?: ImportedMap;
  loadedScene?: { manifestUrl: string; manifest: SceneManifest; actors: ArrayBuffer; navmesh: ArrayBuffer | null };
  sourceBytes?: Uint8Array;
}

let worker: Worker | null = null;
let sequence = 0;

function ensureWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL("../workers/ugcCompiler.worker.ts", import.meta.url), { type: "module" });
  }
  return worker;
}

/**
 * Compile a `.data` file into a renderable scene inside the protected worker.
 *
 * `fileBytes` is transferred to the worker, so the caller must not reuse it; the
 * exact bytes come back as `sourceBytes` for re-saving.
 */
export function compileMapFile(fileBytes: ArrayBuffer, displayName: string, signal?: AbortSignal): Promise<CompiledMap> {
  const activeWorker = ensureWorker();
  const id = ++sequence;
  return new Promise<CompiledMap>((resolve, reject) => {
    const cleanup = (): void => {
      activeWorker.removeEventListener("message", onMessage);
      signal?.removeEventListener("abort", onAbort);
    };
    const onMessage = (event: MessageEvent<WorkerReply>): void => {
      if (event.data.id !== id) return;
      cleanup();
      if (event.data.type === "error") {
        reject(new Error(event.data.message ?? "地图编译失败"));
        return;
      }
      resolve({
        importedMap: event.data.importedMap!,
        loadedScene: event.data.loadedScene!,
        sourceBytes: event.data.sourceBytes!,
      });
    };
    const onAbort = (): void => {
      cleanup();
      reject(new DOMException("Compile cancelled", "AbortError"));
    };
    activeWorker.addEventListener("message", onMessage);
    signal?.addEventListener("abort", onAbort, { once: true });
    activeWorker.postMessage({ type: "compile", id, fileBytes, displayName, key: assembleKey(), packUrl }, [fileBytes]);
  });
}
