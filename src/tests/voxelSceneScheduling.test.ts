// @vitest-environment node
import { MeshBasicMaterial, Scene } from "three";
import { describe, expect, it, vi } from "vitest";
import type { EditorActor } from "../editor/actors";
import { actorRenderChange } from "../editor/editDelta";
import type { VoxelMesherWorkerEndpoint } from "../scene/voxels/meshInWorker";
import { VoxelScene } from "../scene/voxels/VoxelScene";
import type { VoxelSourceBatch, VoxelSurfaceResolver } from "../scene/voxels/voxelChunkWorld";
import type { VoxelMeshRequest, VoxelMeshSuccess } from "../scene/voxels/voxelMesherProtocol";

const resolver: VoxelSurfaceResolver = {
  surfaceFor: (itemId) => itemId === 1 ? { assetKey: "cube", materialKey: "cube" } : null,
  colorForActor: (actor) => actor.color ?? [255, 255, 255],
};

function actor(id: number, cell: [number, number, number]): EditorActor {
  return { id, itemId: 1, actorId: 100 + Math.abs(id), transform: { mode: 1, cell, rotationIndex: 0 }, color: null, params: [] };
}

function source(cells: readonly [number, number, number][]): VoxelSourceBatch {
  return {
    recordIndexes: Uint32Array.from(cells.map((_, index) => index)),
    cells: Uint16Array.from(cells.flat()),
    itemIds: Uint16Array.from(cells.map(() => 1)),
    colors: Uint8Array.from(cells.flatMap(() => [255, 255, 255])),
  };
}

function success(request: VoxelMeshRequest): VoxelMeshSuccess {
  return {
    type: "meshed",
    session: request.session,
    requestId: request.requestId,
    chunkKey: request.chunkKey,
    chunkRevision: request.chunkRevision,
    haloRevisions: request.haloRevisions,
    quadCount: 0,
    geometries: [],
  };
}

class FakeWorker implements VoxelMesherWorkerEndpoint {
  private readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();

  constructor(
    private readonly record: (
      worker: FakeWorker,
      request: VoxelMeshRequest,
      transfer: Transferable[],
    ) => void,
  ) {}

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const listeners = this.listeners.get(type) ?? new Set<EventListenerOrEventListenerObject>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    this.listeners.get(type)?.delete(listener);
  }

  postMessage(message: unknown, transfer: Transferable[] = []): void {
    this.record(this, message as VoxelMeshRequest, transfer);
  }

  terminate(): void {}

  reply(request: VoxelMeshRequest): void {
    const event = new MessageEvent("message", { data: success(request) });
    for (const listener of this.listeners.get("message") ?? []) {
      if (typeof listener === "function") listener(event);
      else listener.handleEvent(event);
    }
  }

  fail(): void {
    const event = new Event("error");
    for (const listener of this.listeners.get("error") ?? []) {
      if (typeof listener === "function") listener(event);
      else listener.handleEvent(event);
    }
  }
}

interface FakeWorkerHarness {
  readonly messages: Array<{
    request: VoxelMeshRequest;
    transfer: Transferable[];
    worker: FakeWorker;
  }>;
  reply(index: number): void;
  fail(index?: number): void;
}

function makeScene(
  cells: readonly [number, number, number][],
  options: { maxMeshInFlight?: number; snapshotsPerFrame?: number } = {},
  onError: (error: unknown) => void = () => undefined,
): { voxels: VoxelScene; worker: FakeWorkerHarness } {
  const messages: FakeWorkerHarness["messages"] = [];
  const workers: FakeWorker[] = [];
  const worker: FakeWorkerHarness = {
    messages,
    reply: (index) => {
      const message = messages[index];
      message.worker.reply(message.request);
    },
    fail: (index = 0) => workers[index].fail(),
  };
  const voxels = new VoxelScene(
    new Scene(),
    { x: 128, y: 16, z: 16 },
    resolver,
    source(cells),
    {
      materialFactory: () => new MeshBasicMaterial(),
      workerFactory: () => {
        const endpoint = new FakeWorker((owner, request, transfer) => {
          messages.push({ worker: owner, request, transfer });
        });
        workers.push(endpoint);
        return endpoint;
      },
      onError,
      ...options,
    },
  );
  return { voxels, worker };
}

async function drainReplies(voxels: VoxelScene, worker: FakeWorkerHarness, from = 0): Promise<void> {
  for (let index = from; index < worker.messages.length; index += 1) worker.reply(index);
  await Promise.resolve();
  await Promise.resolve();
  voxels.flushFrame();
}

describe("VoxelScene scheduling", () => {
  it("keeps Workers fed after a completion without waiting for another render frame", async () => {
    const { voxels, worker } = makeScene(
      [[1, 0, 0], [33, 0, 0], [65, 0, 0]],
      { maxMeshInFlight: 2, snapshotsPerFrame: 2 },
    );
    voxels.flushFrame();
    expect(worker.messages).toHaveLength(2);

    worker.reply(0);
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(worker.messages).toHaveLength(3);
    voxels.dispose();
  });

  it("bounds snapshot construction and Worker messages while coalescing the latest revision", async () => {
    const { voxels, worker } = makeScene(
      Array.from({ length: 6 }, (_, index) => [index * 16, 0, 0] as [number, number, number]),
      { maxMeshInFlight: 2, snapshotsPerFrame: 2 },
    );
    const meshJob = vi.spyOn(voxels.world, "meshJob");
    const original = actor(0, [0, 0, 0]);
    const moved = actor(0, [1, 0, 0]);
    const latest = actor(0, [2, 0, 0]);
    voxels.applyChanges([actorRenderChange(0, original, moved)!]);
    voxels.applyChanges([actorRenderChange(0, moved, latest)!]);

    voxels.flushFrame();

    expect(meshJob).toHaveBeenCalledTimes(2);
    expect(worker.messages).toHaveLength(2);
    expect(voxels.pendingMeshCount).toBe(2);
    const firstChunkRequest = worker.messages.find(({ request }) => request.chunkKey === "0:0:0")!.request;
    expect(voxels.world.correlationIsCurrent(firstChunkRequest)).toBe(true);

    voxels.flushFrame();
    expect(meshJob).toHaveBeenCalledTimes(2);
    expect(worker.messages).toHaveLength(2);

    worker.reply(0);
    await Promise.resolve();
    await Promise.resolve();
    voxels.flushFrame();
    expect(meshJob).toHaveBeenCalledTimes(3);
    expect(worker.messages).toHaveLength(3);
    expect(voxels.pendingMeshCount).toBeLessThanOrEqual(2);
    voxels.dispose();
  });

  it("cancels a staged mesh when a direction change supersedes it before flush", async () => {
    const { voxels, worker } = makeScene([[1, 0, 0]], { maxMeshInFlight: 1, snapshotsPerFrame: 1 });
    voxels.flushFrame();
    await drainReplies(voxels, worker);
    expect(voxels.settled).toBe(true);

    type ArenaView = {
      arena: {
        readonly pendingTransactionCount: number;
        activeVersionOf(key: string): VoxelMeshSuccess | undefined;
      };
    };
    const arena = (voxels as unknown as ArenaView).arena;
    const initial = actor(0, [1, 0, 0]);
    const movedRight = actor(0, [2, 0, 0]);

    voxels.applyChanges([actorRenderChange(0, initial, movedRight)!]);
    voxels.flushFrame();
    const stagedRequest = worker.messages[1].request;
    worker.reply(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(arena.pendingTransactionCount).toBe(1);

    voxels.applyChanges([actorRenderChange(0, movedRight, initial)!]);
    expect(arena.pendingTransactionCount).toBe(0);
    const reversedFrame = voxels.flushFrame();
    const latestRequest = worker.messages[2].request;

    expect(reversedFrame.committedTransactions).toEqual([]);
    expect(arena.activeVersionOf("0:0:0")?.requestId).not.toBe(stagedRequest.requestId);
    expect(latestRequest.requestId).toBeGreaterThan(stagedRequest.requestId);

    worker.reply(2);
    await Promise.resolve();
    await Promise.resolve();
    const settledFrame = voxels.flushFrame();
    const active = arena.activeVersionOf("0:0:0");

    expect(settledFrame.committedTransactions).toHaveLength(1);
    expect(active).toMatchObject({ requestId: latestRequest.requestId });
    expect(voxels.world.correlationIsCurrent(active!)).toBe(true);
    expect(voxels.settled).toBe(true);
    voxels.dispose();
  });

  it("keeps unaffected members current when one chunk in an in-flight edit is superseded", async () => {
    const { voxels, worker } = makeScene([[1, 0, 0], [33, 0, 0]], { maxMeshInFlight: 2, snapshotsPerFrame: 2 });
    voxels.flushFrame();
    await drainReplies(voxels, worker);
    expect(voxels.settled).toBe(true);

    const left0 = actor(0, [1, 0, 0]);
    const left1 = actor(0, [2, 0, 0]);
    const left2 = actor(0, [3, 0, 0]);
    const right0 = actor(1, [33, 0, 0]);
    const right1 = actor(1, [34, 0, 0]);
    voxels.applyChanges([
      actorRenderChange(0, left0, left1)!,
      actorRenderChange(1, right0, right1)!,
    ]);
    voxels.flushFrame();
    const editStart = 2;
    expect(worker.messages.slice(editStart).map(({ request }) => request.chunkKey).sort())
      .toEqual(["0:0:0", "2:0:0"]);

    voxels.applyChanges([actorRenderChange(0, left1, left2)!]);
    worker.reply(editStart);
    worker.reply(editStart + 1);
    await Promise.resolve();
    await Promise.resolve();
    voxels.flushFrame();

    const rightRequest = worker.messages.slice(editStart, editStart + 2)
      .find(({ request }) => request.chunkKey === "2:0:0")!.request;
    type ArenaView = { arena: { activeVersionOf(key: string): VoxelMeshSuccess | undefined } };
    const rightActive = (voxels as unknown as ArenaView).arena.activeVersionOf("2:0:0");
    expect(rightActive).toMatchObject({ requestId: rightRequest.requestId });
    expect(voxels.world.correlationIsCurrent(rightActive!)).toBe(true);
    expect(worker.messages).toHaveLength(5);
    expect(worker.messages[4].request.chunkKey).toBe("0:0:0");
    expect(voxels.settled).toBe(false);

    worker.reply(4);
    await Promise.resolve();
    await Promise.resolve();
    voxels.flushFrame();
    expect(voxels.settled).toBe(true);
    voxels.dispose();
  });

  it("settles after a neighbouring chunk changes away from the shared boundary", async () => {
    const { voxels, worker } = makeScene([[1, 1, 1], [17, 1, 1]], { maxMeshInFlight: 2, snapshotsPerFrame: 2 });
    voxels.flushFrame();
    await drainReplies(voxels, worker);
    expect(voxels.settled).toBe(true);

    const original = actor(1, [17, 1, 1]);
    const moved = actor(1, [18, 1, 1]);
    voxels.applyChanges([actorRenderChange(1, original, moved)!]);
    voxels.flushFrame();

    expect(worker.messages).toHaveLength(3);
    expect(worker.messages[2].request.chunkKey).toBe("1:0:0");
    worker.reply(2);
    await Promise.resolve();
    await Promise.resolve();
    voxels.flushFrame();

    expect(voxels.pendingGroupCount).toBe(0);
    expect(voxels.pendingMeshCount).toBe(0);
    expect(voxels.settled).toBe(true);
    voxels.dispose();
  });

  it("tracks newly created chunks dynamically and rejects stale active revisions as settled", async () => {
    const { voxels, worker } = makeScene([[1, 0, 0]], { maxMeshInFlight: 1, snapshotsPerFrame: 1 });
    voxels.flushFrame();
    await drainReplies(voxels, worker);
    expect(voxels.expectedChunkCount).toBe(1);
    expect(voxels.settled).toBe(true);

    const added = actor(-1, [32, 0, 0]);
    voxels.applyChanges([actorRenderChange(-1, null, added)!]);
    expect(voxels.expectedChunkCount).toBe(2);
    expect(voxels.settled).toBe(false);
    voxels.flushFrame();
    worker.reply(1);
    await Promise.resolve();
    await Promise.resolve();
    voxels.flushFrame();
    expect(voxels.activeChunkCount).toBe(2);
    expect(voxels.settled).toBe(true);

    voxels.world.applyChanges([actorRenderChange(-1, added, actor(-1, [33, 0, 0]))!]);
    expect(voxels.pendingGroupCount).toBe(0);
    expect(voxels.settled).toBe(false);
    voxels.dispose();
  });

  it("recovers a stale active chunk after every pending queue has drained", async () => {
    const onError = vi.fn();
    const { voxels, worker } = makeScene(
      [[1, 0, 0]],
      { maxMeshInFlight: 1, snapshotsPerFrame: 1 },
      onError,
    );
    voxels.flushFrame();
    await drainReplies(voxels, worker);
    expect(voxels.settled).toBe(true);

    const original = actor(0, [1, 0, 0]);
    const moved = actor(0, [2, 0, 0]);
    voxels.applyChanges([actorRenderChange(0, original, moved)!]);
    voxels.flushFrame();
    expect(worker.messages).toHaveLength(2);

    worker.fail();
    await Promise.resolve();
    await Promise.resolve();

    expect(voxels.pendingGroupCount).toBe(0);
    expect(voxels.pendingMeshCount).toBe(0);
    expect(voxels.pendingUploadBytes).toBe(0);
    expect(voxels.staleChunkKeys).toEqual(["0:0:0"]);
    expect(voxels.staleChunkCount).toBe(1);

    voxels.flushFrame();
    expect(voxels.pendingGroupCount).toBe(1);
    voxels.flushFrame();
    expect(worker.messages).toHaveLength(3);

    // An in-flight recovery must not be enqueued again on every frame.
    voxels.flushFrame();
    expect(worker.messages).toHaveLength(3);

    worker.reply(2);
    await Promise.resolve();
    await Promise.resolve();
    voxels.flushFrame();

    expect(voxels.staleChunkKeys).toEqual([]);
    expect(voxels.staleChunkCount).toBe(0);
    expect(voxels.settled).toBe(true);
    expect(onError).toHaveBeenCalledOnce();
    voxels.dispose();
  });

  it("clears in-flight diagnostics and remains unsettled after a Worker failure", async () => {
    const onError = vi.fn();
    const { voxels, worker } = makeScene([[1, 0, 0]], { maxMeshInFlight: 1, snapshotsPerFrame: 1 }, onError);
    voxels.flushFrame();
    expect(voxels.pendingMeshCount).toBe(1);

    worker.fail();
    await Promise.resolve();
    await Promise.resolve();

    expect(voxels.pendingMeshCount).toBe(0);
    expect(voxels.pendingGroupCount).toBe(0);
    expect(voxels.settled).toBe(false);
    expect(onError).toHaveBeenCalledOnce();
    voxels.dispose();
  });
});
