// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  decodeScene,
  DecodeSceneError,
  type SceneDecoderWorkerEndpoint,
} from "../workers/decodeScene";
import type {
  DecodeFailure,
  DecodeRequest,
  DecodeResponse,
  DecodeResult,
} from "../workers/sceneDecoder.types";

class FakeWorker implements SceneDecoderWorkerEndpoint {
  readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  readonly messages: Array<{ request: DecodeRequest; transfer: Transferable[] }> = [];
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
    const request = structuredClone(message, { transfer }) as DecodeRequest;
    this.messages.push({ request, transfer: [...transfer] });
  }

  terminate(): void {
    this.terminated = true;
  }

  request(): DecodeRequest {
    return this.messages.at(-1)!.request;
  }

  replyDecoded(result: DecodeResult): void {
    const request = this.request();
    const response: DecodeResponse = {
      type: "decoded",
      generation: request.generation,
      actorBuffer: request.actorBuffer,
      result,
    };
    this.emit(structuredClone(response, {
      transfer: [request.actorBuffer, ...decodedBuffers(result)],
    }));
  }

  replyError(message: string): void {
    const request = this.request();
    const response: DecodeFailure = {
      type: "error",
      generation: request.generation,
      actorBuffer: request.actorBuffer,
      message,
    };
    this.emit(structuredClone(response, { transfer: [request.actorBuffer] }));
  }

  private emit(data: DecodeResponse | DecodeFailure): void {
    const event = new MessageEvent("message", { data });
    for (const listener of this.listeners.get("message") ?? []) {
      if (typeof listener === "function") listener(event);
      else listener.handleEvent(event);
    }
  }
}

function decodedBuffers(result: DecodeResult): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>();
  const add = (view: ArrayBufferView): void => {
    if (view.buffer instanceof ArrayBuffer) buffers.add(view.buffer);
  };
  for (const chunk of result.chunks) {
    add(chunk.matrices);
    add(chunk.colors);
    add(chunk.recordIndexes);
    add(chunk.itemIds);
  }
  for (const batch of result.voxelBatches ?? []) {
    add(batch.recordIndexes);
    add(batch.cells);
    add(batch.itemIds);
    add(batch.colors);
    add(batch.rotations);
  }
  return [...buffers];
}

function decodedFixture(): DecodeResult {
  return {
    count: 2,
    chunks: [{
      key: "0:0:0",
      matrices: new Float32Array([1, 2, 3, 4]),
      colors: new Float32Array([0.25, 0.5, 0.75]),
      recordIndexes: new Uint32Array([1]),
      itemIds: new Uint16Array([27]),
      bounds: [0, 1, 2, 3, 4, 5],
    }],
    voxelBatches: [{
      key: "1:2:3",
      origin: [16, 32, 48],
      recordIndexes: new Uint32Array([0]),
      cells: new Uint16Array([2, 4, 6]),
      itemIds: new Uint16Array([9]),
      colors: new Uint8Array([10, 20, 30]),
      rotations: new Uint8Array([0]),
    }],
  };
}

function harness(): { worker: FakeWorker; factory: () => FakeWorker } {
  const worker = new FakeWorker();
  return { worker, factory: () => worker };
}

describe("scene decoder Worker ownership", () => {
  it("transfers the source in and restores it with every decoded buffer", async () => {
    const { worker, factory } = harness();
    const expectedSource = [11, 22, 33, 44];
    const source = new Uint8Array(expectedSource).buffer;
    const pending = decodeScene(source, 7, undefined, null, null, null, factory);

    expect(source.byteLength).toBe(0);
    expect(worker.messages[0].transfer).toEqual([source]);
    const workerSource = worker.request().actorBuffer;
    expect(Array.from(new Uint8Array(workerSource))).toEqual(expectedSource);

    const workerResult = decodedFixture();
    const workerResultBuffers = decodedBuffers(workerResult);
    worker.replyDecoded(workerResult);
    expect(workerSource.byteLength).toBe(0);
    expect(workerResultBuffers.every((buffer) => buffer.byteLength === 0)).toBe(true);

    const outcome = await pending;
    expect(Array.from(new Uint8Array(outcome.actorBuffer))).toEqual(expectedSource);
    expect(Array.from(outcome.result.chunks[0].matrices)).toEqual([1, 2, 3, 4]);
    expect(Array.from(outcome.result.voxelBatches![0].colors)).toEqual([10, 20, 30]);
    expect(worker.terminated).toBe(true);
    expect(worker.listeners.get("message")?.size).toBe(0);
    expect(worker.listeners.get("error")?.size).toBe(0);
  });

  it("returns source ownership with an ordinary decoder failure", async () => {
    const { worker, factory } = harness();
    const expectedSource = [5, 6, 7];
    const source = new Uint8Array(expectedSource).buffer;
    const pending = decodeScene(source, 8, undefined, null, null, null, factory);
    const workerSource = worker.request().actorBuffer;

    expect(source.byteLength).toBe(0);
    worker.replyError("invalid actor artifact");
    expect(workerSource.byteLength).toBe(0);

    const error = await pending.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DecodeSceneError);
    expect(error).toMatchObject({ name: "DecodeSceneError", message: "invalid actor artifact" });
    expect(Array.from(new Uint8Array((error as DecodeSceneError).actorBuffer))).toEqual(expectedSource);
    expect(worker.terminated).toBe(true);
  });

  it("consumes a posted source when abort terminates its Worker", async () => {
    const { worker, factory } = harness();
    const abort = new AbortController();
    const source = new Uint8Array([1, 3, 5, 7]).buffer;
    const pending = decodeScene(source, 9, abort.signal, null, null, null, factory);

    expect(source.byteLength).toBe(0);
    abort.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(source.byteLength).toBe(0);
    expect(worker.terminated).toBe(true);
    expect(worker.listeners.get("message")?.size).toBe(0);
    expect(worker.listeners.get("error")?.size).toBe(0);
  });

  it("does not consume a source when the signal was already aborted", async () => {
    const abort = new AbortController();
    abort.abort();
    const source = new Uint8Array([2, 4, 6]).buffer;
    let workerCreated = false;

    await expect(decodeScene(source, 10, abort.signal, null, null, null, () => {
      workerCreated = true;
      return new FakeWorker();
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(Array.from(new Uint8Array(source))).toEqual([2, 4, 6]);
    expect(workerCreated).toBe(false);
  });
});
