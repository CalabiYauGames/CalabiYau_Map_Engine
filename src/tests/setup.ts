import {
  setArchiveEnvelopeAdapterForTests,
  type ArchiveEnvelopeAdapter,
  type ArchiveEnvelopeKind,
} from "../data/ugc/archiveEnvelope";

const TEST_MAGIC = new TextEncoder().encode("TESTENV1");
const TEST_HEADER_BYTES = TEST_MAGIC.byteLength + 1 + 4;

function kindCode(kind: ArchiveEnvelopeKind): number {
  return kind === "cugc" ? 1 : 2;
}

const adapter: ArchiveEnvelopeAdapter = Object.freeze({
  async seal(kind: ArchiveEnvelopeKind, zip: Uint8Array) {
    const output = new Uint8Array(TEST_HEADER_BYTES + zip.byteLength);
    output.set(TEST_MAGIC);
    output[TEST_MAGIC.byteLength] = kindCode(kind);
    new DataView(output.buffer).setUint32(TEST_MAGIC.byteLength + 1, zip.byteLength, true);
    output.set(zip, TEST_HEADER_BYTES);
    return output;
  },
  async open(kind: ArchiveEnvelopeKind, envelope: Uint8Array) {
    if (envelope.byteLength < TEST_HEADER_BYTES
      || TEST_MAGIC.some((byte, index) => envelope[index] !== byte)
      || envelope[TEST_MAGIC.byteLength] !== kindCode(kind)) {
      throw new Error("test archive envelope kind or header mismatch");
    }
    const length = new DataView(
      envelope.buffer,
      envelope.byteOffset,
      envelope.byteLength,
    ).getUint32(TEST_MAGIC.byteLength + 1, true);
    if (TEST_HEADER_BYTES + length !== envelope.byteLength) {
      throw new Error("test archive envelope length mismatch");
    }
    return Uint8Array.from(envelope.subarray(TEST_HEADER_BYTES));
  },
});

setArchiveEnvelopeAdapterForTests(adapter);
