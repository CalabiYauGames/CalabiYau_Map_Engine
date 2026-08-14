import { describe, expect, it, vi } from "vitest";
import type { EditorActor } from "../editor/actors";
import type { Cell } from "../editor/cells";
import {
  EDIT_JOB_STREAM_THRESHOLD,
  EDIT_JOB_TIME_BUDGET_MS,
  EditJobRunner,
  type EditJobChunk,
} from "../editor/editJob";
import type { RenderDelta } from "../editor/editDelta";
import { EditorModel } from "../editor/model";
import { encodeOverlay } from "../editor/overlay";

const GRID = { x: 128, y: 8, z: 8 };

function gridActor(cell: Cell): Omit<EditorActor, "id"> {
  return {
    itemId: 1,
    actorId: 0,
    color: null,
    params: [],
    transform: { mode: 1, cell, rotationIndex: 0 },
  };
}

function modelOf(count: number): EditorModel {
  const actors = Array.from({ length: count }, (_, id) => gridActor([id, 0, 0]));
  const { buffer } = encodeOverlay(actors.map((actor, id) => ({ ...actor, id })));
  return new EditorModel(buffer, GRID);
}

describe("EditJobRunner scheduling", () => {
  it("uses a 4 ms production budget and streams at the 50,000-unit boundary", async () => {
    expect(EDIT_JOB_TIME_BUDGET_MS).toBeLessThanOrEqual(4);
    expect(EDIT_JOB_STREAM_THRESHOLD).toBe(50_000);

    const model = modelOf(0);
    let syncCalls = 0;
    let streamedCalls = 0;
    let yields = 0;
    const runner = new EditJobRunner({
      now: () => 0,
      yieldControl: () => { yields += 1; },
    });

    const below = await runner.run({
      model,
      label: "below threshold",
      totalUnits: EDIT_JOB_STREAM_THRESHOLD - 1,
      applyChunk: (start, end) => {
        syncCalls += 1;
        expect([start, end]).toEqual([0, EDIT_JOB_STREAM_THRESHOLD - 1]);
      },
    });
    expect(below).toMatchObject({ status: "completed", streamed: false, chunks: 1 });
    expect(syncCalls).toBe(1);
    expect(yields).toBe(0);

    const boundary = await runner.run({
      model,
      label: "at threshold",
      totalUnits: EDIT_JOB_STREAM_THRESHOLD,
      applyChunk: () => { streamedCalls += 1; },
    });
    expect(boundary).toMatchObject({ status: "completed", streamed: true });
    expect(streamedCalls).toBeGreaterThan(1);
    expect(yields).toBeGreaterThan(0);
  });

  it("checks a fake clock between bounded batches and yields at 4 ms", async () => {
    const model = modelOf(0);
    const calls: [number, number][] = [];
    const published: EditJobChunk[] = [];
    let clock = 0;
    let yields = 0;
    const runner = new EditJobRunner({
      streamThreshold: 1,
      timeBudgetMs: 4,
      batchUnits: 2,
      maxUnitsPerChunk: 100,
      now: () => clock,
      yieldControl: () => { yields += 1; },
    });

    const result = await runner.run({
      model,
      label: "fake-clock edit",
      totalUnits: 10,
      applyChunk: (start, end) => {
        calls.push([start, end]);
        clock += end - start;
      },
      publish: (chunk) => { published.push(chunk); },
    });

    expect(result).toMatchObject({ status: "completed", processedUnits: 10, chunks: 3 });
    expect(calls).toEqual([[0, 2], [2, 4], [4, 6], [6, 8], [8, 10]]);
    expect(published.map(({ start, end, elapsedMs }) => [start, end, elapsedMs])).toEqual([
      [0, 4, 4],
      [4, 8, 4],
      [8, 10, 2],
    ]);
    expect(published.every((chunk) => chunk.elapsedMs <= 4)).toBe(true);
    expect(yields).toBe(2);
  });

  it("uses the hard unit cap when the clock does not advance", async () => {
    const model = modelOf(0);
    const chunks: EditJobChunk[] = [];
    let yields = 0;
    const runner = new EditJobRunner({
      streamThreshold: 1,
      batchUnits: 3,
      maxUnitsPerChunk: 5,
      now: () => 0,
      yieldControl: () => { yields += 1; },
    });

    const result = await runner.run({
      model,
      label: "stalled clock",
      totalUnits: 12,
      applyChunk: () => undefined,
      publish: (chunk) => { chunks.push(chunk); },
    });

    expect(result.status).toBe("completed");
    expect(chunks.map(({ start, end }) => [start, end])).toEqual([[0, 5], [5, 10], [10, 12]]);
    expect(yields).toBe(2);
  });

  it("waits until after a browser paint before starting the next default chunk", async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    try {
      const calls: [number, number][] = [];
      const runner = new EditJobRunner({
        streamThreshold: 1,
        batchUnits: 1,
        maxUnitsPerChunk: 1,
        now: () => 0,
      });
      const pending = runner.run({
        model: modelOf(0),
        label: "frame-paced edit",
        totalUnits: 2,
        applyChunk: (start, end) => { calls.push([start, end]); },
      });

      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(calls).toEqual([[0, 1]]);
      expect(frames).toHaveLength(1);

      frames[0](16.7);
      // The rAF only queues continuation work. It must not run in the same
      // pre-paint callback that released it.
      expect(calls).toEqual([[0, 1]]);

      await expect(pending).resolves.toMatchObject({ status: "completed", chunks: 2 });
      expect(calls).toEqual([[0, 1], [1, 2]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not wait on throttled animation frames in a hidden document", async () => {
    const requestFrame = vi.fn();
    const yieldControl = vi.fn(async () => undefined);
    vi.stubGlobal("document", { visibilityState: "hidden" });
    vi.stubGlobal("requestAnimationFrame", requestFrame);
    vi.stubGlobal("scheduler", { yield: yieldControl });
    try {
      const runner = new EditJobRunner({
        streamThreshold: 1,
        batchUnits: 1,
        maxUnitsPerChunk: 1,
        now: () => 0,
      });
      await expect(runner.run({
        model: modelOf(0),
        label: "hidden edit",
        totalUnits: 2,
        applyChunk: () => undefined,
      })).resolves.toMatchObject({ status: "completed", chunks: 2 });

      expect(requestFrame).not.toHaveBeenCalled();
      expect(yieldControl).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("EditJobRunner model lifecycle", () => {
  it("publishes contiguous live deltas but records the whole job as one undo", async () => {
    const model = modelOf(6);
    const ids = [0, 1, 2, 3, 4, 5];
    const deltas: RenderDelta[] = [];
    let yields = 0;
    const begin = vi.spyOn(model, "beginGroup");
    const end = vi.spyOn(model, "endGroup");
    const runner = new EditJobRunner({
      streamThreshold: 1,
      batchUnits: 1,
      maxUnitsPerChunk: 2,
      now: () => 0,
      yieldControl: () => { yields += 1; },
    });

    const result = await runner.run({
      model,
      label: "stream erase",
      totalUnits: ids.length,
      applyChunk: (start, finish) => { model.erase(ids.slice(start, finish)); },
      publish: () => {
        const delta = model.drainDelta();
        if (delta) deltas.push(delta);
      },
    });

    expect(result).toMatchObject({
      status: "completed",
      processedUnits: 6,
      chunks: 3,
      commitPolicy: "commit-partial",
    });
    expect(begin).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
    expect(yields).toBe(2);
    expect(deltas.map((delta) => delta.actors.length)).toEqual([2, 2, 2]);
    expect(deltas[0].to).toEqual(deltas[1].from);
    expect(deltas[1].to).toEqual(deltas[2].from);
    expect(model.drainDelta()).toBeNull();
    expect(ids.every((id) => model.actor(id) === null)).toBe(true);
    expect(model.undoLabel).toBe("stream erase");

    expect(model.undo()).toBe(true);
    expect(ids.every((id) => model.actor(id) !== null)).toBe(true);
    expect(model.undo()).toBe(false);
  });

  it("commits completed chunks on cancellation and leaves one undo step", async () => {
    const model = modelOf(6);
    const controller = new AbortController();
    const begin = vi.spyOn(model, "beginGroup");
    const end = vi.spyOn(model, "endGroup");
    const deltas: RenderDelta[] = [];
    const runner = new EditJobRunner({
      streamThreshold: 1,
      batchUnits: 1,
      maxUnitsPerChunk: 2,
      now: () => 0,
      yieldControl: () => undefined,
    });

    const result = await runner.run({
      model,
      label: "cancelled erase",
      totalUnits: 6,
      signal: controller.signal,
      applyChunk: (start, endIndex) => {
        model.erase(Array.from({ length: endIndex - start }, (_, offset) => start + offset));
      },
      publish: () => {
        const delta = model.drainDelta();
        if (delta) deltas.push(delta);
        controller.abort("user cancelled");
      },
    });

    expect(result).toMatchObject({
      status: "cancelled",
      processedUnits: 2,
      chunks: 1,
      reason: "user cancelled",
      commitPolicy: "commit-partial",
    });
    expect(begin).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
    expect(deltas).toHaveLength(1);
    expect(deltas[0].actors).toHaveLength(2);
    expect(model.actor(0)).toBeNull();
    expect(model.actor(1)).toBeNull();
    expect(model.actor(2)).not.toBeNull();

    expect(model.undo()).toBe(true);
    expect(model.actor(0)).not.toBeNull();
    expect(model.actor(1)).not.toBeNull();
    expect(model.undo()).toBe(false);
  });

  it("does no work and opens no group when already cancelled", async () => {
    const model = modelOf(1);
    const controller = new AbortController();
    controller.abort("superseded");
    const begin = vi.spyOn(model, "beginGroup");
    const end = vi.spyOn(model, "endGroup");
    const apply = vi.fn();
    const publish = vi.fn();

    const result = await new EditJobRunner({ streamThreshold: 1 }).run({
      model,
      label: "pre-cancelled",
      totalUnits: 1,
      signal: controller.signal,
      applyChunk: apply,
      publish,
    });

    expect(result).toMatchObject({ status: "cancelled", processedUnits: 0, chunks: 0 });
    expect(begin).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(model.canUndo).toBe(false);
  });

  it("rolls back a failing child transaction but commits earlier chunks", async () => {
    const model = modelOf(3);
    const problem = new Error("chunk failed");
    const begin = vi.spyOn(model, "beginGroup");
    const end = vi.spyOn(model, "endGroup");
    const deltas: RenderDelta[] = [];
    const runner = new EditJobRunner({
      streamThreshold: 1,
      batchUnits: 1,
      maxUnitsPerChunk: 1,
      now: () => 0,
      yieldControl: () => undefined,
    });

    const result = await runner.run({
      model,
      label: "failed erase",
      totalUnits: 3,
      applyChunk: (start) => {
        if (start === 1) {
          model.transaction("broken child", (draft) => {
            draft.set(1, null);
            draft.create(gridActor([7, 0, 0]));
            throw problem;
          });
          return;
        }
        model.erase([start]);
      },
      publish: () => {
        const delta = model.drainDelta();
        if (delta) deltas.push(delta);
      },
    });

    expect(result.status).toBe("failed");
    if (result.status === "failed") expect(result.error).toBe(problem);
    expect(result).toMatchObject({ processedUnits: 1, commitPolicy: "commit-partial" });
    expect(begin).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
    expect(deltas).toHaveLength(1);
    expect(model.actor(0)).toBeNull();
    expect(model.actor(1)).not.toBeNull();
    expect(model.actor(-1)).toBeNull();
    expect(model.canUndo).toBe(true);

    expect(model.undo()).toBe(true);
    expect(model.actor(0)).not.toBeNull();
    expect(model.undo()).toBe(false);
    expect(model.place({ cell: [7, 0, 0], itemId: 1, rotationIndex: 0, color: null })).toBe(-1);
  });

  it("closes and commits the group when publishing fails", async () => {
    const model = modelOf(2);
    const problem = new Error("publisher failed");
    const end = vi.spyOn(model, "endGroup");
    const runner = new EditJobRunner({ streamThreshold: 1, maxUnitsPerChunk: 1, now: () => 0 });

    const result = await runner.run({
      model,
      label: "publish failure",
      totalUnits: 2,
      applyChunk: (start) => { model.erase([start]); },
      publish: () => { throw problem; },
    });

    expect(result.status).toBe("failed");
    if (result.status === "failed") expect(result.error).toBe(problem);
    expect(end).toHaveBeenCalledTimes(1);
    expect(model.actor(0)).toBeNull();
    expect(model.actor(1)).not.toBeNull();
    expect(model.undo()).toBe(true);
    expect(model.actor(0)).not.toBeNull();
    expect(model.undo()).toBe(false);
  });
});
