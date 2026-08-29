import {
  openArchiveEnvelopeInWorker,
  sealArchiveEnvelopeInWorker,
  type ArchiveEnvelopeKind,
} from "../compileInWorker";

export type { ArchiveEnvelopeKind };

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
export function setArchiveEnvelopeAdapterForTests(adapter: ArchiveEnvelopeAdapter | null): void {
  testAdapter = adapter;
}

export function sealArchiveEnvelope(
  kind: ArchiveEnvelopeKind,
  zip: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  return (testAdapter ?? workerAdapter).seal(kind, zip);
}

export function openArchiveEnvelope(
  kind: ArchiveEnvelopeKind,
  envelope: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  return (testAdapter ?? workerAdapter).open(kind, envelope);
}

