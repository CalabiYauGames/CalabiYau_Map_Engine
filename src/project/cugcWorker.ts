// 中文：CUGC 持久化 Worker 的协议桥接：序列化 DTO、恢复冻结与客户端封装。
import { CugcFormatError, type CugcCandidateIdentity, type CugcProjectPayload, type DecodeCugcOptions, type DecodedCugcProject, type EncodeCugcOptions } from "./cugc";
import { OpaqueNativeBaseline, type NativeBaselineDescriptor } from "./nativeBaseline";

export interface WireBaseline {
  readonly descriptor: NativeBaselineDescriptor;
  readonly bytes: Uint8Array;
}

// 中文：可结构化克隆的载荷类型；OpaqueNativeBaseline 需转为可传输字节。
export type WireCugcPayload = Omit<CugcProjectPayload, "nativeBaseline"> & { readonly nativeBaseline: WireBaseline };
export type WireDecodedCugc = Omit<DecodedCugcProject, "payload"> & { readonly payload: WireCugcPayload };
export type CugcWorkerJob =
  | { readonly type: "decode"; readonly bytes: Uint8Array; readonly options: Pick<DecodeCugcOptions, "limits" | "knownRequiredFeatures"> }
  | { readonly type: "verify"; readonly bytes: Uint8Array; readonly options: Pick<DecodeCugcOptions, "limits" | "knownRequiredFeatures"> }
  | { readonly type: "encode"; readonly payload: WireCugcPayload; readonly options: EncodeCugcOptions };

// 中文：Worker 请求/回复的消息形状，id 用于配对并发请求。
export interface CugcWorkerRequest {
  readonly id: number;
  readonly job: CugcWorkerJob;
}

export type CugcWorkerReply =
  | { readonly id: number; readonly type: "decoded"; readonly result: WireDecodedCugc }
  | { readonly id: number; readonly type: "encoded"; readonly result: Uint8Array<ArrayBuffer> }
  | { readonly id: number; readonly type: "verified"; readonly result: CugcCandidateIdentity }
  | { readonly id: number; readonly type: "error"; readonly message: string; readonly code?: string; readonly entryPath?: string };

export function wireBaseline(baseline: OpaqueNativeBaseline): WireBaseline {
  return { descriptor: baseline.descriptor, bytes: baseline.copyBytes() };
}

export function wirePayload(payload: CugcProjectPayload): WireCugcPayload {
  return { ...payload, nativeBaseline: wireBaseline(payload.nativeBaseline) };
}

export function ownedPayload(payload: WireCugcPayload): CugcProjectPayload {
  return Object.freeze({
    ...payload,
    createdBy: Object.freeze({ ...payload.createdBy }),
    ...(payload.requiredFeatures === undefined ? {} : {
      requiredFeatures: Object.freeze([...payload.requiredFeatures]),
    }),
    actorChunks: Object.freeze(payload.actorChunks.map((chunk) => Object.freeze({ ...chunk }))),
    ...(payload.optionalEntries === undefined ? {} : {
      optionalEntries: Object.freeze(payload.optionalEntries.map((entry) => Object.freeze({ ...entry }))),
    }),
    nativeBaseline: new OpaqueNativeBaseline(payload.nativeBaseline.descriptor, payload.nativeBaseline.bytes),
  });
}

/** Structured cloning drops freezing; restore metadata without walking Actor graphs. */
export function ownedDecoded(decoded: WireDecodedCugc): DecodedCugcProject {
  return Object.freeze({
    ...decoded,
    manifest: Object.freeze({
      ...decoded.manifest,
      createdBy: Object.freeze({ ...decoded.manifest.createdBy }),
      nativeBase: Object.freeze({ ...decoded.manifest.nativeBase }),
      requiredFeatures: Object.freeze([...decoded.manifest.requiredFeatures]),
      entries: Object.freeze(decoded.manifest.entries.map((entry) => Object.freeze({ ...entry }))),
    }),
    readOnlyReasons: Object.freeze(decoded.readOnlyReasons.map((reason) => Object.freeze({
      ...reason,
      ...(reason.code === "CUGC_REQUIRED_FEATURE_UNKNOWN" ? { features: Object.freeze([...reason.features]) } : {}),
    }))),
    payload: ownedPayload(decoded.payload),
  });
}

/** Never recurse into a Worker from the persistence Worker, or from node tests. */
export function canUseCugcWorker(): boolean {
  return typeof document !== "undefined" && typeof Worker !== "undefined";
}

interface Pending {
  readonly resolve: (reply: Exclude<CugcWorkerReply, { type: "error" }>) => void;
  readonly reject: (reason: unknown) => void;
}

// 中文：串行复用单个 Worker，并统一处理错误与终止。
export class CugcWorkerClient {
  private worker: Worker | null = null;
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();

  constructor(private readonly factory: () => Worker = () =>
    new Worker(new URL("../workers/cugcPersistence.worker.ts", import.meta.url), { type: "module" })) {}

  private readonly onMessage = (event: MessageEvent<CugcWorkerReply>): void => {
    const reply = event.data;
    const pending = this.pending.get(reply.id);
    if (!pending) return;
    this.pending.delete(reply.id);
    if (reply.type === "error") {
      pending.reject(reply.code?.startsWith("CUGC_")
        ? new CugcFormatError(reply.code as CugcFormatError["code"], reply.message, reply.entryPath)
        : new Error(reply.message));
    } else {
      pending.resolve(reply);
    }
  };

  private readonly onError = (event: Event): void => {
    event.preventDefault();
    this.stop(new Error((event as ErrorEvent).message || "CUGC persistence Worker stopped unexpectedly."));
  };

  private stop(reason: unknown): void {
    if (this.worker) {
      this.worker.removeEventListener("message", this.onMessage);
      this.worker.removeEventListener("error", this.onError);
      this.worker.removeEventListener("messageerror", this.onError);
      this.worker.terminate();
      this.worker = null;
    }
    for (const pending of this.pending.values()) pending.reject(reason);
    this.pending.clear();
  }

  request(job: CugcWorkerJob, transfer: Transferable[] = []): Promise<Exclude<CugcWorkerReply, { type: "error" }>> {
    return new Promise((resolve, reject) => {
      try {
        if (!this.worker) {
          this.worker = this.factory();
          this.worker.addEventListener("message", this.onMessage);
          this.worker.addEventListener("error", this.onError);
          this.worker.addEventListener("messageerror", this.onError);
        }
        const id = ++this.sequence;
        this.pending.set(id, { resolve, reject });
        try {
          this.worker.postMessage({ id, job } satisfies CugcWorkerRequest, transfer);
        } catch (error) {
          this.pending.delete(id);
          reject(error);
        }
      } catch (error) {
        reject(error);
      }
    });
  }
}

// 中文：全局共享的持久化 Worker 客户端实例。
export const cugcWorker = new CugcWorkerClient();
