import {
  openArchiveEnvelopeInWorker,
  sealArchiveEnvelopeInWorker,
  type ArchiveEnvelopeKind,
} from "../compileInWorker";

// 中文：归档加壳/解壳统一委托给 Worker，并留出测试替换点。

export type { ArchiveEnvelopeKind };

// 中文：加壳（加密）与解壳（解密）的适配接口。
export interface ArchiveEnvelopeAdapter {
  seal(kind: ArchiveEnvelopeKind, zip: Uint8Array): Promise<Uint8Array<ArrayBuffer>>;
  open(kind: ArchiveEnvelopeKind, envelope: Uint8Array): Promise<Uint8Array<ArrayBuffer>>;
}

const workerAdapter: ArchiveEnvelopeAdapter = Object.freeze({
  seal: sealArchiveEnvelopeInWorker,
  open: openArchiveEnvelopeInWorker,
});

let testAdapter: ArchiveEnvelopeAdapter | null = null;

/** Test-only seam; production always leaves this set to `null`. */
// 中文：仅测试使用，生产环境保持 null。
export function setArchiveEnvelopeAdapterForTests(adapter: ArchiveEnvelopeAdapter | null): void {
  testAdapter = adapter;
}

// 中文：为 .cugc/.ugcp 加密加壳。
export function sealArchiveEnvelope(
  kind: ArchiveEnvelopeKind,
  zip: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  return (testAdapter ?? workerAdapter).seal(kind, zip);
}

// 中文：解密并解开 .cugc/.ugcp 外壳。
export function openArchiveEnvelope(
  kind: ArchiveEnvelopeKind,
  envelope: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  return (testAdapter ?? workerAdapter).open(kind, envelope);
}

