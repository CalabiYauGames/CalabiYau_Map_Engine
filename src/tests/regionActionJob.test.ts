import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditorActor } from "../editor/actors";
import { cellBox, type Cell } from "../editor/cells";
import type { RevisionVector } from "../editor/editDelta";
import { EditJobRunner } from "../editor/editJob";
import { EditorModel } from "../editor/model";
import { encodeOverlay } from "../editor/overlay";
import { runRegionActionJob } from "../editor/regionAction";
import { useEditorStore } from "../state/editorStore";

const GRID = { x: 128, y: 128, z: 8 };

function grid(
  cell: Cell,
  itemId = 1,
  color: [number, number, number] | null = [255, 255, 255],
): Omit<EditorActor, "id"> {
  return { itemId, actorId: 0, color, params: [], transform: { mode: 1, cell, rotationIndex: 0 } };
}

function free(
  location: [number, number, number],
  color: [number, number, number] | null = null,
): Omit<EditorActor, "id"> {
  return {
    itemId: 7,
    actorId: 0,
    color,
    params: [],
    transform: { mode: 2, location, scale: [1, 1, 1], rotation: [0, 0, 0] },
  };
}

function bufferOf(actors: Omit<EditorActor, "id">[]): ArrayBuffer {
  return encodeOverlay(actors.map((actor, id) => ({ ...actor, id }))).buffer;
}

function modelOf(actors: Omit<EditorActor, "id">[], bounds = GRID): EditorModel {
  return new EditorModel(bufferOf(actors), bounds);
}

afterEach(() => useEditorStore.getState().endSession());

describe("streamed region fill", () => {
  it("rejects an air wall region wider than the mode-3 limit", async () => {
    const model = modelOf([], { x: 256, y: 1, z: 1 });
    await expect(runRegionActionJob(model, cellBox([0, 0, 0], [255, 0, 0]), {
      action: "air-wall",
      placement: { itemId: 63, rotationIndex: 0, transformMode: 3, color: null, params: [] },
      optimization: "merge",
    })).rejects.toThrow("255");
    expect(model.counts().total).toBe(0);
  });

  it("streams more than 50k cells through the store and keeps one undo step", async () => {
    const editor = useEditorStore.getState();
    const model = editor.beginSession(bufferOf([]), GRID);
    const begin = vi.spyOn(model, "beginGroup");
    const end = vi.spyOn(model, "endGroup");
    const yieldControl = vi.fn(() => undefined);
    const runner = new EditJobRunner({
      streamThreshold: 50_000,
      batchUnits: 256,
      maxUnitsPerChunk: 2_048,
      now: () => 0,
      yieldControl,
    });
    let publishes = 0;
    let actorChanges = 0;
    let previousTo: RevisionVector | null = null;

    const result = await runRegionActionJob(
      model,
      cellBox([0, 0, 0], [119, 104, 3]),
      {
        action: "fill",
        placement: { itemId: 121, rotationIndex: 1, color: [1, 2, 3], params: [4, 5] },
        mode: "solid",
      },
      {
        runner,
        label: "large region fill",
        publish: () => {
          // The caller, rather than the job runner, owns the Store delta bridge.
          useEditorStore.getState().mutate(() => undefined);
          const delta = useEditorStore.getState().takeRenderDelta();
          expect(delta).not.toBeNull();
          if (!delta) return;
          if (previousTo) expect(delta.from).toEqual(previousTo);
          previousTo = delta.to;
          actorChanges += delta.actors.length;
          publishes += 1;
        },
      },
    );

    expect(result).toMatchObject({
      status: "completed",
      totalUnits: 50_400,
      processedUnits: 50_400,
      streamed: true,
    });
    expect(begin).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
    expect(publishes).toBeGreaterThan(1);
    expect(actorChanges).toBe(50_400);
    expect(yieldControl).toHaveBeenCalledTimes(publishes - 1);
    expect(useEditorStore.getState().renderToken).toBe(publishes);
    expect(useEditorStore.getState().takeRenderDelta()).toBeNull();
    expect(model.drainDelta()).toBeNull();
    expect(model.counts().total).toBe(50_400);
    expect(model.undoLabel).toBe("large region fill");

    expect(model.undo()).toBe(true);
    expect(model.counts().total).toBe(0);
    expect(model.undo()).toBe(false);
  }, 20_000);

  it("preserves shell and gaps semantics using only bounded actor batches", async () => {
    const runner = new EditJobRunner({
      streamThreshold: 1,
      batchUnits: 2,
      maxUnitsPerChunk: 4,
      now: () => 0,
      yieldControl: () => undefined,
    });

    const shell = modelOf([]);
    const shellPlaceAll = vi.spyOn(shell, "placeAll");
    const shellResult = await runRegionActionJob(shell, cellBox([0, 0, 0], [2, 2, 2]), {
      action: "fill",
      placement: { itemId: 1, rotationIndex: 0, color: null },
      mode: "shell",
    }, {
      runner,
      publish: () => { shell.drainDelta(); },
    });

    expect(shellResult?.status).toBe("completed");
    expect(shell.counts().total).toBe(26);
    expect(shell.occupantAt([1, 1, 1])).toBeNull();
    expect(shell.occupantAt([1, 1, 0])).not.toBeNull();
    expect(shellPlaceAll.mock.calls.every(([actors]) => actors.length <= 2)).toBe(true);
    expect(shell.undo()).toBe(true);
    expect(shell.counts().total).toBe(0);
    expect(shell.undo()).toBe(false);

    const gaps = modelOf([grid([1, 1, 0], 121)]);
    const gapsPlaceAll = vi.spyOn(gaps, "placeAll");
    const gapsResult = await runRegionActionJob(gaps, cellBox([0, 0, 0], [1, 1, 0]), {
      action: "fill",
      placement: { itemId: 1, rotationIndex: 0, color: null },
      mode: "gaps",
    }, {
      runner,
      publish: () => { gaps.drainDelta(); },
    });

    expect(gapsResult?.status).toBe("completed");
    expect(gaps.actor(0)?.itemId).toBe(121);
    expect(gaps.counts()).toEqual({ added: 3, removed: 0, modified: 0, total: 4 });
    expect(gapsPlaceAll.mock.calls.every(([actors]) => actors.length <= 2)).toBe(true);
    expect(gaps.undo()).toBe(true);
    expect(gaps.counts()).toEqual({ added: 0, removed: 0, modified: 0, total: 1 });
    expect(gaps.undo()).toBe(false);
  });
});

describe("streamed non-fill region actions", () => {
  const runner = () => new EditJobRunner({
    streamThreshold: 1,
    batchUnits: 1,
    maxUnitsPerChunk: 1,
    now: () => 0,
    yieldControl: () => undefined,
  });
  const actors = () => [
    grid([0, 0, 0], 1, [10, 10, 10]),
    // UE location [150, 50, 0] resolves to cell [1, 0, 0].
    free([150, 50, 0], [20, 20, 20]),
    grid([5, 0, 0], 1, [30, 30, 30]),
  ];

  it("paints grid and free actors through bounded idsInCells queries", async () => {
    const model = modelOf(actors());
    const idsInRegion = vi.spyOn(model, "idsInRegion");
    const idsInCells = vi.spyOn(model, "idsInCells");
    const deltas: number[] = [];

    const result = await runRegionActionJob(model, cellBox([0, 0, 0], [1, 0, 0]), {
      action: "paint",
      color: [1, 2, 3],
    }, {
      runner: runner(),
      publish: () => { deltas.push(model.drainDelta()?.actors.length ?? 0); },
    });

    expect(result?.status).toBe("completed");
    expect(idsInRegion).not.toHaveBeenCalled();
    expect(idsInCells).toHaveBeenCalledTimes(2);
    expect(idsInCells.mock.calls.every(([cells]) => cells.length === 1)).toBe(true);
    expect(deltas).toEqual([1, 1]);
    expect(model.actor(0)?.color).toEqual([1, 2, 3]);
    expect(model.actor(1)?.color).toEqual([1, 2, 3]);
    expect(model.actor(2)?.color).toEqual([30, 30, 30]);
    expect(model.undo()).toBe(true);
    expect(model.actor(0)?.color).toEqual([10, 10, 10]);
    expect(model.actor(1)?.color).toEqual([20, 20, 20]);
    expect(model.undo()).toBe(false);
  });

  it("does not rescan thousands of free actors for every cell batch", async () => {
    const freeActors = Array.from({ length: 4_096 }, (_, index) => free(
      index === 0 ? [50, 50, 0] : [10_050, 10_050, 0],
      [20, 20, 20],
    ));
    const model = modelOf(freeActors);
    const idsInCells = vi.spyOn(model, "idsInCells");
    const actor = vi.spyOn(model, "actor");

    const result = await runRegionActionJob(model, cellBox([0, 0, 0], [63, 0, 0]), {
      action: "paint",
      color: [1, 2, 3],
    }, {
      runner: runner(),
      publish: () => { model.drainDelta(); },
    });

    expect(result).toMatchObject({
      status: "completed",
      totalUnits: 64,
      processedUnits: 64,
      streamed: true,
    });
    expect(idsInCells).toHaveBeenCalledTimes(64);
    // A linear freeIds scan would perform 4,096 * 64 reads here. Bucket lookup
    // only resolves the single actor that actually needs painting.
    expect(actor.mock.calls.length).toBeLessThan(32);
    expect(model.actor(0)?.color).toEqual([1, 2, 3]);
    expect(model.actor(1)?.color).toEqual([20, 20, 20]);
  });

  it("walks actor indexes instead of 8.4m empty cells and bounds chunk time", async () => {
    const bounds = { x: 256, y: 256, z: 128 };
    const indexedActors = [
      ...Array.from({ length: 960 }, (_, index) => grid(
        [index & 255, (index >> 8) & 255, 0],
        1,
        [20, 20, 20],
      )),
      ...Array.from({ length: 64 }, (_, index) => free(
        [19_250 + index * 100, 20_050, 0],
        [20, 20, 20],
      )),
    ];
    const model = modelOf(indexedActors, bounds);
    const idsInCells = vi.spyOn(model, "idsInCells");
    let clock = 0;
    const originalPaint = model.paint.bind(model);
    const paint = vi.spyOn(model, "paint").mockImplementation((ids, color) => {
      clock += 1;
      return originalPaint(ids, color);
    });
    const elapsed: number[] = [];
    const sparseRunner = new EditJobRunner({
      streamThreshold: 1,
      batchUnits: 64,
      maxUnitsPerChunk: 256,
      timeBudgetMs: 2,
      now: () => clock,
      yieldControl: () => undefined,
    });

    const result = await runRegionActionJob(
      model,
      cellBox([0, 0, 0], [255, 255, 127]),
      { action: "paint", color: [1, 2, 3] },
      {
        runner: sparseRunner,
        publish: (chunk) => {
          elapsed.push(chunk.elapsedMs);
          model.drainDelta();
        },
      },
    );

    expect(result).toMatchObject({
      status: "completed",
      totalUnits: indexedActors.length,
      processedUnits: indexedActors.length,
      streamed: true,
    });
    expect(result?.totalUnits).toBeLessThan(8_388_608 / 1_000);
    expect(idsInCells).not.toHaveBeenCalled();
    expect(paint.mock.calls).toHaveLength(indexedActors.length / 64);
    expect(paint.mock.calls.every(([ids]) => ids.length <= 64)).toBe(true);
    expect(Math.max(...elapsed)).toBe(2);
    expect(model.actor(0)?.color).toEqual([1, 2, 3]);
    expect(model.actor(indexedActors.length - 1)?.color).toEqual([1, 2, 3]);
    expect(model.undo()).toBe(true);
    expect(model.actor(0)?.color).toEqual([20, 20, 20]);
  });

  it("accumulates replace selection and erases as one grouped command", async () => {
    const sparseRegion = cellBox([0, 0, 0], [4, 127, 7]);
    const selected = modelOf(actors());
    selected.select([2]);
    selected.drainDelta();
    const select = vi.spyOn(selected, "select");
    const selectResult = await runRegionActionJob(selected, sparseRegion, {
      action: "select",
      mode: "replace",
    }, {
      runner: runner(),
      publish: () => { selected.drainDelta(); },
    });
    expect(selectResult?.totalUnits).toBe(3);
    expect(select).toHaveBeenCalledTimes(1);
    expect(select.mock.calls[0]?.[1]).toBe("replace");
    expect([...selected.selection].sort((a, b) => a - b)).toEqual([0, 1]);

    const erased = modelOf(actors());
    const result = await runRegionActionJob(erased, sparseRegion, {
      action: "erase",
    }, {
      runner: runner(),
      publish: () => { erased.drainDelta(); },
    });
    expect(result?.status).toBe("completed");
    expect(erased.actor(0)).toBeNull();
    expect(erased.actor(1)).toBeNull();
    expect(erased.actor(2)).not.toBeNull();
    expect(erased.undo()).toBe(true);
    expect(erased.actor(0)).not.toBeNull();
    expect(erased.actor(1)).not.toBeNull();
    expect(erased.undo()).toBe(false);
  });

  it("commits one partial replace selection when an actor-index walk is cancelled", async () => {
    const model = modelOf(Array.from({ length: 16 }, (_, id) => grid([id, 0, 0])));
    model.select([15]);
    model.drainDelta();
    const select = vi.spyOn(model, "select");
    const abort = new AbortController();
    let publishes = 0;

    const result = await runRegionActionJob(model, cellBox([0, 0, 0], [7, 127, 7]), {
      action: "select",
      mode: "replace",
    }, {
      runner: runner(),
      signal: abort.signal,
      publish: () => {
        publishes += 1;
        model.drainDelta();
        abort.abort("stop after one index unit");
      },
    });

    expect(result).toMatchObject({
      status: "cancelled",
      totalUnits: 16,
      processedUnits: 1,
      commitPolicy: "commit-partial",
    });
    expect(select).toHaveBeenCalledTimes(1);
    expect(model.selection).toEqual([0]);
    expect(publishes).toBe(2);
  });

  it("returns null without opening a job when clipping rejects the region", async () => {
    const model = modelOf([]);
    const begin = vi.spyOn(model, "beginGroup");
    const result = await runRegionActionJob(model, cellBox([-4, 0, 0], [-1, 1, 1]), {
      action: "erase",
    });
    expect(result).toBeNull();
    expect(begin).not.toHaveBeenCalled();
  });
});
