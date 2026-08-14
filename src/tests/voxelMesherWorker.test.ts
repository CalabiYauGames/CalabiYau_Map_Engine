// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  VoxelMesherWorkerClient,
  VoxelMesherWorkerPool,
  type VoxelMeshJob,
  type VoxelMesherWorkerEndpoint,
} from "../scene/voxels/meshInWorker";
import {
  isCurrentVoxelMeshResponse,
  runVoxelMeshRequest,
  voxelMeshRequestTransferList,
  voxelMeshTransferList,
  type HaloRevisionVector,
  type VoxelMeshRequest,
  type VoxelMeshSnapshot,
  type VoxelMeshSuccess,
} from "../scene/voxels/voxelMesherProtocol";

const HALO_REVISIONS: HaloRevisionVector = [1, 2, 3, 4, 5, 6];

function oneVoxelSnapshot(): VoxelMeshSnapshot {
  const halo = new Uint16Array(27);
  halo[13] = 1;
  const descriptorFaces = new Uint32Array(12);
  descriptorFaces.fill(7, 6);
  return {
    size: [1, 1, 1],
    halo,
    descriptorOcclusion: Uint8Array.of(0, 1),
    descriptorFaces,
  };
}

function job(overrides: Partial<VoxelMeshJob> = {}): VoxelMeshJob {
  return {
    chunkKey: "0,0,0",
    chunkRevision: 4,
    haloRevisions: HALO_REVISIONS,
    snapshot: oneVoxelSnapshot(),
    ...overrides,
  };
}

function successFor(
  request: VoxelMeshRequest,
  overrides: Partial<VoxelMeshSuccess> = {},
): VoxelMeshSuccess {
  return {
    type: "meshed",
    session: request.session,
    requestId: request.requestId,
    chunkKey: request.chunkKey,
    chunkRevision: request.chunkRevision,
    haloRevisions: request.haloRevisions,
    quadCount: 0,
    geometries: [],
    ...overrides,
  };
}

class FakeWorker implements VoxelMesherWorkerEndpoint {
  readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  readonly messages: { message: VoxelMeshRequest; transfer: Transferable[] }[] = [];
  terminated = false;

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const listeners = this.listeners.get(type) ?? new Set<EventListenerOrEventListenerObject>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    this.listeners.get(type)?.delete(listener);
  }

  postMessage(message: unknown, transfer: Transferable[] = []): void {
    this.messages.push({ message: message as VoxelMeshRequest, transfer });
  }

  terminate(): void {
    this.terminated = true;
  }

  emit(type: string, event: Event): void {
    for (const listener of this.listeners.get(type) ?? []) {
      if (typeof listener === "function") listener(event);
      else listener.handleEvent(event);
    }
  }

  reply(data: unknown): void {
    this.emit("message", new MessageEvent("message", { data }));
  }

  request(index = this.messages.length - 1): VoxelMeshRequest {
    return this.messages[index].message;
  }
}

function harness(initialSession = 1): {
  client: VoxelMesherWorkerClient;
  workers: FakeWorker[];
} {
  const workers: FakeWorker[] = [];
  return {
    client: new VoxelMesherWorkerClient(() => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    }, initialSession),
    workers,
  };
}

describe("voxel mesher worker protocol", () => {
  it("meshes a snapshot into a serializable geometry array", () => {
    const request: VoxelMeshRequest = {
      type: "mesh",
      session: 2,
      requestId: 9,
      ...job(),
    };

    const result = runVoxelMeshRequest(request);

    expect(result).toMatchObject({
      type: "meshed",
      session: 2,
      requestId: 9,
      chunkKey: "0,0,0",
      chunkRevision: 4,
      haloRevisions: HALO_REVISIONS,
      quadCount: 6,
    });
    expect(result.geometries).toHaveLength(1);
    expect(result.geometries[0].mergeKey).toBe(7);
    expect(result.geometries[0].positions).toHaveLength(6 * 4 * 3);
    expect(result.geometries[0].indices).toHaveLength(6 * 6);
  });

  it("transfers every emitted geometry buffer", () => {
    const result = runVoxelMeshRequest({ type: "mesh", session: 1, requestId: 1, ...job() });
    const geometry = result.geometries[0];

    expect(voxelMeshTransferList(result)).toEqual([
      geometry.positions.buffer,
      geometry.normals.buffer,
      geometry.uvs.buffer,
      geometry.indices.buffer,
    ]);
  });

  it("transfers each compact request buffer and remains meshable after cloning", () => {
    const request: VoxelMeshRequest = { type: "mesh", session: 1, requestId: 1, ...job() };
    const transfers = voxelMeshRequestTransferList(request);

    expect(transfers).toEqual([
      request.snapshot.halo.buffer,
      request.snapshot.descriptorOcclusion.buffer,
      request.snapshot.descriptorFaces.buffer,
    ]);
    const cloned = structuredClone(request, { transfer: transfers });
    expect(request.snapshot.halo.byteLength).toBe(0);
    expect(request.snapshot.descriptorOcclusion.byteLength).toBe(0);
    expect(request.snapshot.descriptorFaces.byteLength).toBe(0);
    expect(runVoxelMeshRequest(cloned).quadCount).toBe(6);
  });

  it("rejects inconsistent packed descriptor tables", () => {
    const request: VoxelMeshRequest = { type: "mesh", session: 1, requestId: 1, ...job() };
    const malformed: VoxelMeshRequest = {
      ...request,
      snapshot: { ...request.snapshot, descriptorFaces: new Uint32Array(1) },
    };

    expect(() => runVoxelMeshRequest(malformed)).toThrow(/inconsistent lengths/);
  });
});

describe("VoxelMesherWorkerClient", () => {
  it("hard-bounds messages posted without terminal Worker replies", async () => {
    const { client, workers } = harness();
    const pending = Array.from({ length: 4 }, (_, index) => client.mesh(job({ chunkKey: `${index}:0:0` })));

    await expect(client.mesh(job({ chunkKey: "4:0:0" }))).rejects.toThrow(/backpressure/);
    expect(workers[0].messages).toHaveLength(4);
    expect(client.pendingCount).toBe(4);

    for (let index = 0; index < 4; index += 1) {
      const request = workers[0].request(index);
      workers[0].reply(successFor(request));
    }
    await Promise.all(pending);
    expect(client.pendingCount).toBe(0);
  });

  it("keeps only the latest request for a chunk", async () => {
    const { client, workers } = harness();
    const first = client.mesh(job());
    const firstRejected = expect(first).rejects.toMatchObject({ name: "AbortError" });
    const second = client.mesh(job({ chunkRevision: 5 }));

    await firstRejected;
    expect(workers[0].messages).toHaveLength(2);
    expect(client.pendingCount).toBe(2);
    expect(workers[0].messages[1].transfer).toEqual([
      workers[0].request().snapshot.halo.buffer,
      workers[0].request().snapshot.descriptorOcclusion.buffer,
      workers[0].request().snapshot.descriptorFaces.buffer,
    ]);
    const currentRequest = workers[0].request();
    workers[0].reply(successFor(currentRequest));
    await expect(second).resolves.toMatchObject({ chunkRevision: 5 });
    expect(client.pendingCount).toBe(1);
    workers[0].reply(successFor(workers[0].request(0)));
    expect(client.pendingCount).toBe(0);
  });

  it("supersedes a request when only one halo revision changes", async () => {
    const { client, workers } = harness();
    const first = client.mesh(job());
    const firstRejected = expect(first).rejects.toMatchObject({ name: "AbortError" });
    const changedHalo: HaloRevisionVector = [1, 2, 30, 4, 5, 6];
    const second = client.mesh(job({ haloRevisions: changedHalo }));

    await firstRejected;
    expect(workers[0].request().chunkRevision).toBe(4);
    expect(workers[0].request().haloRevisions).toEqual(changedHalo);
    workers[0].reply(successFor(workers[0].request()));
    await expect(second).resolves.toMatchObject({ haloRevisions: changedHalo });
  });

  it("ignores a stale reply and resolves only the current request", async () => {
    const { client, workers } = harness(8);
    const stale = client.mesh(job());
    const staleRejected = expect(stale).rejects.toMatchObject({ name: "AbortError" });
    const current = client.mesh(job({ chunkRevision: 5 }));
    const staleRequest = workers[0].request(0);
    const currentRequest = workers[0].request(1);
    const resolved = vi.fn();
    void current.then(resolved);

    expect(isCurrentVoxelMeshResponse(successFor(staleRequest), client.session, currentRequest)).toBe(false);
    workers[0].reply(successFor(staleRequest));
    await Promise.resolve();
    expect(resolved).not.toHaveBeenCalled();

    workers[0].reply(successFor(currentRequest));
    await staleRejected;
    await expect(current).resolves.toMatchObject({ requestId: currentRequest.requestId });
    expect(resolved).toHaveBeenCalledOnce();
  });

  it("aborts a waiter while leaving the Worker available", async () => {
    const { client, workers } = harness();
    const controller = new AbortController();
    const pending = client.mesh(job(), controller.signal);
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(client.pendingCount).toBe(1);
    workers[0].reply(successFor(workers[0].request()));
    expect(client.pendingCount).toBe(0);
    expect(workers[0].terminated).toBe(false);
  });

  it("terminates the old Worker and rejects pending work on session replacement", async () => {
    const { client, workers } = harness(3);
    const old = client.mesh(job());
    const oldRejected = expect(old).rejects.toMatchObject({ name: "AbortError" });

    expect(client.replaceSession(4)).toBe(4);
    await oldRejected;
    expect(workers[0].terminated).toBe(true);
    expect(workers[0].listeners.get("message")?.size).toBe(0);

    const current = client.mesh(job());
    expect(workers).toHaveLength(2);
    expect(workers[1].request().session).toBe(4);
    workers[1].reply(successFor(workers[1].request()));
    await expect(current).resolves.toMatchObject({ session: 4 });
  });

  it("rejects protocol corruption instead of accepting mismatched metadata", async () => {
    const { client, workers } = harness();
    const pending = client.mesh(job());
    const request = workers[0].request();

    workers[0].reply(successFor(request, { chunkRevision: request.chunkRevision + 1 }));

    await expect(pending).rejects.toThrow(/protocol error: correlation mismatch/);
    expect(workers[0].terminated).toBe(true);
  });

  it("rejects all pending chunks when the Worker fails", async () => {
    const { client, workers } = harness();
    const first = client.mesh(job({ chunkKey: "0,0,0" }));
    const second = client.mesh(job({ chunkKey: "1,0,0" }));
    const firstRejected = expect(first).rejects.toThrow("out of memory");
    const secondRejected = expect(second).rejects.toThrow("out of memory");

    workers[0].emit("error", new ErrorEvent("error", { message: "out of memory" }));

    await firstRejected;
    await secondRejected;
    expect(workers[0].terminated).toBe(true);
    expect(client.pendingCount).toBe(0);
  });
});

describe("VoxelMesherWorkerPool", () => {
  it("runs one request on each Worker and keeps hard backpressure", async () => {
    const workers: FakeWorker[] = [];
    const pool = new VoxelMesherWorkerPool(() => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    }, 7, 4);
    const pending = Array.from({ length: 4 }, (_, index) => pool.mesh(job({ chunkKey: `${index}:0:0` })));

    expect(workers).toHaveLength(4);
    expect(workers.every((worker) => worker.messages.length === 1)).toBe(true);
    expect(pool.pendingCount).toBe(4);
    await expect(pool.mesh(job({ chunkKey: "4:0:0" }))).rejects.toThrow(/backpressure/);

    for (const worker of [...workers].reverse()) worker.reply(successFor(worker.request()));
    await Promise.all(pending);
    expect(pool.pendingCount).toBe(0);
    pool.terminate();
    expect(workers.every((worker) => worker.terminated)).toBe(true);
  });
});
