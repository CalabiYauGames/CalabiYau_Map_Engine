// @vitest-environment node
import { describe, expect, it } from "vitest";
import { CugcFormatError } from "../project/cugc";
import { CugcWorkerClient, ownedDecoded, ownedPayload, wirePayload, type CugcWorkerReply, type CugcWorkerRequest } from "../project/cugcWorker";
import { OpaqueNativeBaseline } from "../project/nativeBaseline";

class FakeWorker extends EventTarget {
  readonly requests: CugcWorkerRequest[] = [];
  readonly transfers: Transferable[][] = [];
  terminated = false;
  failPost = false;
  postMessage(request: CugcWorkerRequest, transfer: Transferable[] = []): void {
    if (this.failPost) throw new Error("post failed");
    this.requests.push(request);
    this.transfers.push(transfer);
  }
  terminate(): void { this.terminated = true; }
  reply(reply: CugcWorkerReply): void { this.dispatchEvent(new MessageEvent("message", { data: reply })); }
}

describe("CUGC persistence Worker lifecycle", () => {
  it("correlates concurrent replies and preserves structured format errors", async () => {
    const worker = new FakeWorker();
    const client = new CugcWorkerClient(() => worker as unknown as Worker);
    const bytes = Uint8Array.of(1, 2, 3);
    const first = client.request({ type: "verify", bytes, options: {} }, [bytes.buffer]);
    const second = client.request({ type: "decode", bytes, options: {} });
    const rejected = expect(second).rejects.toMatchObject({
      code: "CUGC_ENTRY_DIGEST_MISMATCH", entryPath: "actors/chunk-000000.bin",
    });
    worker.reply({
      id: worker.requests[1].id, type: "error", code: "CUGC_ENTRY_DIGEST_MISMATCH",
      entryPath: "actors/chunk-000000.bin", message: "invalid digest",
    });
    worker.reply({ id: worker.requests[0].id, type: "encoded", result: bytes });
    expect((await first).result).toBe(bytes);
    await rejected;
    expect(worker.transfers[0]).toEqual([bytes.buffer]);
    expect(new CugcFormatError("CUGC_ZIP_INVALID", "invalid")).toBeInstanceOf(Error);
  });

  it("rejects all requests after a Worker crash and recreates it for retry", async () => {
    const workers: FakeWorker[] = [];
    const client = new CugcWorkerClient(() => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker as unknown as Worker;
    });
    const job = { type: "decode" as const, bytes: Uint8Array.of(1), options: {} };
    const first = client.request(job);
    const second = client.request(job);
    const expectations = [expect(first).rejects.toThrow("stopped unexpectedly"), expect(second).rejects.toThrow("stopped unexpectedly")];
    workers[0].dispatchEvent(new Event("messageerror", { cancelable: true }));
    await Promise.all(expectations);
    expect(workers[0].terminated).toBe(true);
    const retry = client.request(job);
    expect(workers).toHaveLength(2);
    workers[1].reply({ id: workers[1].requests[0].id, type: "encoded", result: Uint8Array.of(2) });
    await retry;
  });

  it("settles a synchronous postMessage failure", async () => {
    const worker = new FakeWorker();
    worker.failPost = true;
    const client = new CugcWorkerClient(() => worker as unknown as Worker);
    await expect(client.request({ type: "decode", bytes: Uint8Array.of(1), options: {} })).rejects.toThrow("post failed");
  });

  it("reconstitutes an opaque baseline and restores immutable message metadata", () => {
    const baseline = new OpaqueNativeBaseline({
      source: "generated", path: "native/base.data", profileId: "native-v7-default",
      profileRevision: 1, gameBuildId: "ugc-data-v7", dataFileVersion: 7, baseGameMode: 13,
      byteLength: 3, sha256: "00".repeat(32), writerBuildId: "writer", parserBuildId: "parser",
    }, Uint8Array.of(1, 2, 3));
    const payload = {
      projectId: "project", commitId: "commit", persistedRevision: 0,
      createdBy: { app: "test", packageVersion: "1", commit: "test" },
      project: {}, actorChunks: [], nativeBaseline: baseline,
    };
    const wire = wirePayload(payload);
    const restored = ownedPayload(structuredClone(wire));
    wire.nativeBaseline.bytes.fill(9);
    expect(restored.nativeBaseline.copyBytes()).toEqual(Uint8Array.of(1, 2, 3));
    expect(baseline.copyBytes()).toEqual(Uint8Array.of(1, 2, 3));
    const decoded = ownedDecoded(structuredClone({
      manifest: {
        format: "cugc",
        containerVersion: 1,
        schemaVersion: "1.0.0",
        projectId: payload.projectId,
        persistedRevision: payload.persistedRevision,
        commitId: payload.commitId,
        createdBy: payload.createdBy,
        nativeBase: baseline.descriptor,
        requiredFeatures: ["unknown-feature"],
        entries: [{ path: "native/base.data", kind: "native", bytes: 3, sha256: "00".repeat(32) }],
      },
      access: "read-only",
      readOnlyReasons: [{ code: "CUGC_REQUIRED_FEATURE_UNKNOWN", features: ["unknown-feature"] }],
      payload: {
        ...wire,
        actorChunks: [{ actorCount: 1, bytes: Uint8Array.of(1) }],
        optionalEntries: [{ path: "meta/note.json", bytes: Uint8Array.of(2) }],
      },
    }));
    for (const metadata of [
      decoded, decoded.manifest, decoded.manifest.createdBy, decoded.manifest.nativeBase,
      decoded.manifest.requiredFeatures, decoded.manifest.entries, decoded.manifest.entries[0],
      decoded.readOnlyReasons, decoded.payload, decoded.payload.createdBy, decoded.payload.actorChunks,
      decoded.payload.actorChunks[0], decoded.payload.optionalEntries, decoded.payload.optionalEntries?.[0],
    ]) expect(Object.isFrozen(metadata)).toBe(true);
    expect(Object.isFrozen(decoded.payload.actorChunks[0].bytes)).toBe(false);
    expect(decoded.readOnlyReasons[0]).toMatchObject({ features: ["unknown-feature"] });
    if (decoded.readOnlyReasons[0].code === "CUGC_REQUIRED_FEATURE_UNKNOWN") {
      expect(Object.isFrozen(decoded.readOnlyReasons[0].features)).toBe(true);
    }
  });
});
