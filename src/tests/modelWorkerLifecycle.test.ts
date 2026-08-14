// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { LoadedModel } from "../tools/modelVoxel/loadModel";
import type { ModelPlan, ModelPlanRequest } from "../tools/modelVoxel/planModel";
import {
  ModelVoxelWorkerClient,
  type ModelVoxelWorkerEndpoint,
} from "../tools/modelVoxel/planInWorker";

class FakeWorker implements ModelVoxelWorkerEndpoint {
  readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  readonly messages: { message: Record<string, unknown>; transfer: Transferable[] }[] = [];
  terminated = false;

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const listeners = this.listeners.get(type) ?? new Set<EventListenerOrEventListenerObject>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    this.listeners.get(type)?.delete(listener);
  }

  postMessage(message: unknown, transfer: Transferable[]): void {
    this.messages.push({ message: message as Record<string, unknown>, transfer });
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

  reply(data: Record<string, unknown>): void {
    this.emit("message", new MessageEvent("message", { data }));
  }

  request(index = this.messages.length - 1): Record<string, unknown> {
    return this.messages[index].message;
  }
}

function model(name: string): LoadedModel {
  return {
    name,
    geometry: {
      positions: new Float32Array(9),
      uvs: null,
      vertexColors: null,
      materials: null,
      triangleCount: 1,
    },
    materials: [],
    voxels: null,
    upAxis: "y",
    nativeResolution: null,
    triangleCount: 1,
    size: [1, 1, 1],
    textures: 0,
    resources: 1,
    missingResources: [],
  };
}

const request = {} as Omit<ModelPlanRequest, "source">;
const plan = { kind: "model" } as ModelPlan;

function harness(): { client: ModelVoxelWorkerClient; workers: FakeWorker[] } {
  const workers: FakeWorker[] = [];
  return {
    client: new ModelVoxelWorkerClient(() => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    }),
    workers,
  };
}

async function ready(client: ModelVoxelWorkerClient, workers: FakeWorker[], source: LoadedModel): Promise<FakeWorker> {
  const pending = client.sendModel(source);
  const worker = workers.at(-1)!;
  const id = worker.request().id as number;
  worker.reply({ type: "ready", id });
  await pending;
  return worker;
}

describe("model voxel worker lifecycle", () => {
  it("transfers the source into a worker and releases it when the session ends", async () => {
    const { client, workers } = harness();
    const source = model("large.ply");
    const loaded = client.sendModel(source);
    expect(workers).toHaveLength(1);
    expect(workers[0].messages[0].transfer).toEqual([source.geometry!.positions.buffer]);
    workers[0].reply({ type: "ready", id: workers[0].request().id });
    await loaded;
    expect(client.hasModel).toBe(true);

    client.terminate();
    expect(client.hasModel).toBe(false);
    expect(workers[0].terminated).toBe(true);
    expect(workers[0].listeners.get("message")?.size).toBe(0);
  });

  it("terminates the old source and rejects its pending solve before replacing a model", async () => {
    const { client, workers } = harness();
    await ready(client, workers, model("first.ply"));
    const stale = client.plan(request);

    const replacement = client.sendModel(model("second.ply"));
    expect(workers[0].terminated).toBe(true);
    await expect(stale).rejects.toMatchObject({ name: "AbortError" });
    expect(workers).toHaveLength(2);
    workers[1].reply({ type: "ready", id: workers[1].request().id });
    await replacement;
  });

  it("can replace a model whose transfer acknowledgement is still pending", async () => {
    const { client, workers } = harness();
    const first = client.sendModel(model("first.ply"));
    const replacement = client.sendModel(model("second.ply"));

    expect(workers).toHaveLength(2);
    expect(workers[0].terminated).toBe(true);
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    workers[1].reply({ type: "ready", id: workers[1].request().id });
    await expect(replacement).resolves.toBeUndefined();
    expect(workers[1].terminated).toBe(false);
  });

  it("releases a transferred source when model setup reports an error", async () => {
    const { client, workers } = harness();
    const pending = client.sendModel(model("broken.ply"));
    workers[0].reply({ type: "error", id: workers[0].request().id, message: "cannot retain source" });

    await expect(pending).rejects.toThrow("cannot retain source");
    expect(workers[0].terminated).toBe(true);
  });

  it("releases a transferred source when model setup returns the wrong reply", async () => {
    const { client, workers } = harness();
    const pending = client.sendModel(model("wrong-reply.ply"));
    workers[0].reply({ type: "planned", id: workers[0].request().id, plan });

    await expect(pending).rejects.toThrow("无效的载入结果");
    expect(workers[0].terminated).toBe(true);
  });

  it("rejects every concurrent waiter when terminated", async () => {
    const { client, workers } = harness();
    await ready(client, workers, model("source.ply"));
    const first = client.plan(request);
    const second = client.plan(request);

    client.terminate();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    expect(workers[0].terminated).toBe(true);
  });

  it("settles an aborted request once and still accepts other replies", async () => {
    const { client, workers } = harness();
    await ready(client, workers, model("source.ply"));
    const controller = new AbortController();
    const aborted = client.plan(request, controller.signal);
    const abortedId = workers[0].request().id;
    const current = client.plan(request);
    expect(workers[0].request().id).toBe(abortedId);

    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    workers[0].reply({ type: "planned", id: abortedId, plan });
    const currentId = workers[0].request().id;
    expect(currentId).not.toBe(abortedId);
    workers[0].reply({ type: "planned", id: currentId, plan });
    await expect(current).resolves.toBe(plan);
    expect(workers[0].terminated).toBe(false);
  });

  it("keeps one active solve and only the latest queued request", async () => {
    const { client, workers } = harness();
    await ready(client, workers, model("source.ply"));
    const worker = workers[0];
    const first = client.plan(request);
    const firstId = worker.request().id as number;
    const second = client.plan(request);
    const third = client.plan(request);

    expect(worker.request().id).toBe(firstId);
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    worker.reply({ type: "planned", id: firstId, plan });
    await expect(first).resolves.toBe(plan);
    const thirdId = worker.request().id as number;
    expect(thirdId).not.toBe(firstId);
    worker.reply({ type: "planned", id: thirdId, plan });
    await expect(third).resolves.toBe(plan);
  });

  it("does not send a queued solve that is aborted before the active reply", async () => {
    const { client, workers } = harness();
    await ready(client, workers, model("source.ply"));
    const worker = workers[0];
    const first = client.plan(request);
    const firstId = worker.request().id as number;
    const controller = new AbortController();
    const queued = client.plan(request, controller.signal);

    controller.abort();
    await expect(queued).rejects.toMatchObject({ name: "AbortError" });
    worker.reply({ type: "planned", id: firstId, plan });
    await expect(first).resolves.toBe(plan);
    expect(worker.request().id).toBe(firstId);
  });

  it("keeps an aborted active slot until a terminal plan reply arrives", async () => {
    const { client, workers } = harness();
    await ready(client, workers, model("source.ply"));
    const worker = workers[0];
    const controller = new AbortController();
    const stale = client.plan(request, controller.signal);
    const staleId = worker.request().id as number;
    const current = client.plan(request);

    controller.abort();
    await expect(stale).rejects.toMatchObject({ name: "AbortError" });
    worker.reply({ type: "ready", id: staleId });
    expect(worker.request().id).toBe(staleId);
    worker.reply({ type: "planned", id: staleId, plan });
    const currentId = worker.request().id as number;
    expect(currentId).not.toBe(staleId);
    worker.reply({ type: "planned", id: currentId, plan });
    await expect(current).resolves.toBe(plan);
  });

  it("advances the latest queued solve after an ordinary plan error", async () => {
    const { client, workers } = harness();
    await ready(client, workers, model("source.ply"));
    const worker = workers[0];
    const failed = client.plan(request);
    const failedId = worker.request().id as number;
    const current = client.plan(request);

    worker.reply({ type: "error", id: failedId, message: "invalid settings" });
    await expect(failed).rejects.toThrow("invalid settings");
    const currentId = worker.request().id as number;
    expect(currentId).not.toBe(failedId);
    worker.reply({ type: "planned", id: currentId, plan });
    await expect(current).resolves.toBe(plan);
    expect(worker.terminated).toBe(false);
  });

  it("rejects all requests and terminates after a worker failure", async () => {
    const { client, workers } = harness();
    await ready(client, workers, model("source.ply"));
    const first = client.plan(request);
    const second = client.plan(request);
    const preventDefault = vi.fn();
    const error = new ErrorEvent("error", { message: "out of memory" });
    Object.defineProperty(error, "preventDefault", { value: preventDefault });

    workers[0].emit("error", error);
    await expect(first).rejects.toThrow("out of memory");
    await expect(second).rejects.toThrow("out of memory");
    expect(workers[0].terminated).toBe(true);
    expect(client.hasModel).toBe(false);
    await expect(client.plan(request)).rejects.toThrow("还没有载入模型");
    expect(workers).toHaveLength(1);
  });
});
