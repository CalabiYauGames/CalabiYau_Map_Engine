import { describe, expect, it } from "vitest";
import type { EditorActor } from "../editor/actors";
import type { Cell } from "../editor/cells";
import { EditorModel } from "../editor/model";
import { encodeOverlay } from "../editor/overlay";
import {
  ByteBudgetHistory,
  HISTORY_COMMAND_BUDGET_BYTES,
  HISTORY_ENTRY_LIMIT,
  HISTORY_TOTAL_BUDGET_BYTES,
  PackedEditCommand,
  type HistoryLimits,
} from "../editor/packedHistory";

const GRID = { x: 32, y: 32, z: 32 };

function gridActor(cell: Cell, itemId = 1): Omit<EditorActor, "id"> {
  return {
    itemId,
    actorId: 0,
    color: null,
    params: [],
    transform: { mode: 1, cell, rotationIndex: 0 },
  };
}

function modelOf(
  actors: Omit<EditorActor, "id">[],
  historyLimits: Partial<HistoryLimits> = {},
): EditorModel {
  const { buffer } = encodeOverlay(actors.map((actor, id) => ({ ...actor, id })));
  return new EditorModel(buffer, GRID, undefined, undefined, null, null, historyLimits);
}

describe("packed edit commands", () => {
  it("uses the production 64 MiB total and 32 MiB command budgets", () => {
    expect(HISTORY_TOTAL_BUDGET_BYTES).toBe(64 * 1024 * 1024);
    expect(HISTORY_COMMAND_BUDGET_BYTES).toBe(32 * 1024 * 1024);
    const model = modelOf([]);
    expect(model.historyLimits).toMatchObject({
      totalBytes: HISTORY_TOTAL_BUDGET_BYTES,
      commandBytes: HISTORY_COMMAND_BUDGET_BYTES,
      maxEntries: HISTORY_ENTRY_LIMIT,
    });
  });

  it("round-trips every entry state and transform mode", () => {
    const compact: EditorActor = {
      ...gridActor([1, 2, 3]),
      id: 0,
      actorId: 17,
      color: [1, 2, 3],
      params: [4, 5],
    };
    const slope: EditorActor = {
      id: 1,
      itemId: 7,
      actorId: 18,
      color: null,
      params: [9],
      transform: {
        mode: 2,
        location: [10.25, 20.5, 30.75],
        scale: [1, 2, 3],
        rotation: [0.1, 188.7, -92.1],
      },
    };
    const scaled: EditorActor = {
      id: 2,
      itemId: 63,
      actorId: 19,
      color: [100, Math.fround(0.1234567), -2],
      params: [],
      transform: { mode: 3, location: [40, 50, 60], scale: [2, 7, 255] },
    };
    const command = new PackedEditCommand({
      label: "round trip",
      changes: [
        { id: 0, before: undefined, after: compact },
        { id: 1, before: slope, after: null },
        { id: 2, before: null, after: scaled },
      ],
      selectionBefore: [0, 1],
      selectionAfter: [2],
      actorContentBefore: 1,
      actorContentAfter: 2,
      linksBefore: [],
      linksAfter: [],
    });

    expect(command.entry(0, "before")).toBeUndefined();
    expect(command.entry(0, "after")).toEqual(compact);
    expect(command.entry(1, "before")).toBe(slope);
    expect(command.entry(1, "after")).toBeNull();
    expect(command.entry(2, "before")).toBeNull();
    expect(command.entry(2, "after")).toEqual(scaled);
    expect([...command.selectionBefore]).toEqual([0, 1]);
    expect([...command.selectionAfter]).toEqual([2]);
  });

  it("reports the exact compact payload size", () => {
    const command = new PackedEditCommand({
      label: "x",
      changes: [],
      selectionBefore: [1],
      selectionAfter: [2],
      actorContentBefore: 0,
      actorContentAfter: 1,
      linksBefore: [],
      linksAfter: [],
    });

    expect(command.byteSize).toBe(79);
  });

  it("round-trips packed region selections and isolates decoded tuples", () => {
    const command = new PackedEditCommand({
      label: "region round trip",
      changes: [],
      selectionBefore: [],
      selectionAfter: [],
      regionBefore: {
        box: { min: [-4, 2, 9], max: [8, 6, 12] },
        face: null,
      },
      regionAfter: {
        box: { min: [1, 3, 5], max: [7, 11, 13] },
        face: { axis: 2, side: 1 },
      },
      actorContentBefore: 0,
      actorContentAfter: 0,
      linksBefore: [],
      linksAfter: [],
    });

    expect(command.regionBefore).toEqual({
      box: { min: [-4, 2, 9], max: [8, 6, 12] },
      face: null,
    });
    expect(command.regionAfter).toEqual({
      box: { min: [1, 3, 5], max: [7, 11, 13] },
      face: { axis: 2, side: 1 },
    });
    const decoded = command.regionAfter;
    if (decoded) decoded.box.min[0] = 99;
    expect(command.regionAfter?.box.min[0]).toBe(1);
  });

  it("detects a region-only selection change", () => {
    const command = new PackedEditCommand({
      label: "arm face",
      changes: [],
      selectionBefore: [3],
      selectionAfter: [3],
      regionBefore: {
        box: { min: [1, 2, 3], max: [4, 5, 6] },
        face: null,
      },
      regionAfter: {
        box: { min: [1, 2, 3], max: [4, 5, 6] },
        face: { axis: 0, side: 1 },
      },
      actorContentBefore: 0,
      actorContentAfter: 0,
      linksBefore: [],
      linksAfter: [],
    });

    expect(command.selectionChanged).toBe(true);
  });

  it("charges tags and only the non-null packed region values", () => {
    const base = {
      label: "x",
      changes: [],
      selectionBefore: [],
      selectionAfter: [],
      actorContentBefore: 0,
      actorContentAfter: 0,
      linksBefore: [],
      linksAfter: [],
    };
    const noRegions = new PackedEditCommand(base);
    const oneRegion = new PackedEditCommand({
      ...base,
      regionAfter: { box: { min: [0, 1, 2], max: [3, 4, 5] }, face: null },
    });
    const twoRegions = new PackedEditCommand({
      ...base,
      regionBefore: { box: { min: [0, 0, 0], max: [1, 1, 1] }, face: null },
      regionAfter: { box: { min: [2, 2, 2], max: [3, 3, 3] }, face: { axis: 1, side: 0 } },
    });

    expect(noRegions.byteSize).toBe(71);
    expect(oneRegion.byteSize).toBe(noRegions.byteSize + 8 * Int32Array.BYTES_PER_ELEMENT);
    expect(twoRegions.byteSize).toBe(noRegions.byteSize + 16 * Int32Array.BYTES_PER_ELEMENT);
  });
});

describe("byte-budget history", () => {
  const item = (name: string, byteSize: number) => ({ name, byteSize });

  it("evicts the oldest undo entries to stay within the total budget", () => {
    const history = new ByteBudgetHistory<{ name: string; byteSize: number }>({
      totalBytes: 10,
      commandBytes: 10,
      maxEntries: 200,
    });
    history.record(item("first", 6));
    history.record(item("second", 6));

    expect(history.totalBytes).toBe(6);
    expect(history.undoCount).toBe(1);
    expect(history.undoTop?.name).toBe("second");
  });

  it("makes an oversized command a barrier and clears both directions", () => {
    const history = new ByteBudgetHistory<{ name: string; byteSize: number }>({
      totalBytes: 20,
      commandBytes: 7,
      maxEntries: 200,
    });
    history.record(item("old", 6));
    history.takeUndo();
    expect(history.canRedo).toBe(true);

    expect(history.record(item("oversized", 8))).toBe("oversized");
    expect(history.canUndo).toBe(false);
    expect(history.canRedo).toBe(false);
    expect(history.totalBytes).toBe(0);
  });

  it("clears redo bytes when a new branch is recorded", () => {
    const history = new ByteBudgetHistory<{ name: string; byteSize: number }>({
      totalBytes: 20,
      commandBytes: 10,
      maxEntries: 200,
    });
    history.record(item("first", 4));
    history.record(item("second", 5));
    history.takeUndo();
    expect(history.redoBytes).toBe(5);

    history.record(item("branch", 6));
    expect(history.canRedo).toBe(false);
    expect(history.redoBytes).toBe(0);
    expect(history.totalBytes).toBe(10);
  });

  it("exposes one complete retained branch and jumps without creating a new one", () => {
    const history = new ByteBudgetHistory<{ name: string; byteSize: number }>({
      totalBytes: 100,
      commandBytes: 100,
      maxEntries: 200,
    });
    history.record(item("first", 4));
    history.record(item("second", 5));
    history.record(item("third", 6));
    history.takeUndo();
    history.takeUndo();
    const bytes = history.totalBytes;

    expect(history.cursor).toBe(1);
    expect(history.length).toBe(3);
    expect(history.timeline.map(({ cursor, item: entry }) => [cursor, entry.name])).toEqual([
      [1, "first"],
      [2, "second"],
      [3, "third"],
    ]);

    const replayed: string[] = [];
    expect(history.jumpTo(3, (entry, direction) => replayed.push(`${direction}:${entry.name}`))).toBe(true);
    expect(replayed).toEqual(["after:second", "after:third"]);
    expect(history.cursor).toBe(3);
    expect(history.totalBytes).toBe(bytes);

    replayed.length = 0;
    expect(history.jumpTo(0, (entry, direction) => replayed.push(`${direction}:${entry.name}`))).toBe(true);
    expect(replayed).toEqual(["before:third", "before:second", "before:first"]);
    expect(history.timeline.map(({ item: entry }) => entry.name)).toEqual(["first", "second", "third"]);
    expect(history.totalBytes).toBe(bytes);
    expect(history.jumpTo(-1, () => undefined)).toBe(false);
    expect(history.jumpTo(4, () => undefined)).toBe(false);
    expect(history.cursor).toBe(0);
  });
});

describe("EditorModel history budgets", () => {
  it("applies an oversized edit but prevents undo from crossing it", () => {
    const model = modelOf([gridActor([0, 0, 0]), gridActor([4, 0, 0])], {
      totalBytes: 1_000,
      commandBytes: 150,
    });
    expect(model.erase([0])).toBe(true);
    expect(model.canUndo).toBe(true);
    model.drainDelta();

    // A deletion stores two tags; a move also stores the full resulting actor.
    expect(model.move([1], [0, 0, 1])).toBe(true);
    expect(model.actor(1)?.transform).toEqual({ mode: 1, cell: [4, 0, 1], rotationIndex: 0 });
    expect(model.canUndo).toBe(false);
    expect(model.canRedo).toBe(false);
    expect(model.historyBytes).toBe(0);
    expect(model.drainDelta()?.actors).toHaveLength(1);
  });

  it("evicts only the oldest model commands under the total budget", () => {
    const model = modelOf([
      gridActor([0, 0, 0]),
      gridActor([1, 0, 0]),
      gridActor([2, 0, 0]),
    ], { totalBytes: 200, commandBytes: 200 });
    model.erase([0]);
    model.erase([1]);
    model.erase([2]);
    expect(model.historyBytes).toBeLessThanOrEqual(200);

    expect(model.undo()).toBe(true);
    expect(model.actor(2)).not.toBeNull();
    expect(model.undo()).toBe(true);
    expect(model.actor(1)).not.toBeNull();
    expect(model.undo()).toBe(false);
    expect(model.actor(0)).toBeNull();
  });

  it("clears redo when a new model edit branches", () => {
    const model = modelOf([gridActor([0, 0, 0]), gridActor([1, 0, 0])], {
      totalBytes: 1_000,
      commandBytes: 500,
    });
    model.erase([0]);
    expect(model.undo()).toBe(true);
    expect(model.canRedo).toBe(true);

    model.erase([1]);
    expect(model.canRedo).toBe(false);
    expect(model.redoHistoryBytes).toBe(0);
  });

  it("packs and charges a group once when the group closes", () => {
    const model = modelOf([gridActor([0, 0, 0]), gridActor([1, 0, 0])], {
      totalBytes: 1_000,
      commandBytes: 500,
    });
    model.beginGroup("group delete");
    model.erase([0]);
    model.erase([1]);
    expect(model.canUndo).toBe(false);
    expect(model.historyBytes).toBe(0);

    model.endGroup();
    expect(model.canUndo).toBe(true);
    expect(model.historyBytes).toBeGreaterThan(0);
    expect(model.historyBytes).toBeLessThanOrEqual(500);
    expect(model.undo()).toBe(true);
    expect(model.actor(0)).not.toBeNull();
    expect(model.actor(1)).not.toBeNull();
    expect(model.canUndo).toBe(false);
  });

  it("turns an oversized open group into a barrier before packing it", () => {
    const model = modelOf([
      gridActor([0, 0, 0]),
      gridActor([1, 0, 0]),
      gridActor([2, 0, 0]),
    ], { totalBytes: 1_000, commandBytes: 100 });
    model.erase([2]);
    expect(model.canUndo).toBe(true);

    model.beginGroup("group delete");
    model.erase([0]);
    model.erase([1]);
    expect(model.canUndo).toBe(false);
    expect(model.historyBytes).toBe(0);
    model.endGroup();

    expect(model.undo()).toBe(false);
    expect(model.actor(0)).toBeNull();
    expect(model.actor(1)).toBeNull();
    expect(model.actor(2)).toBeNull();
  });

  it("publishes lightweight state metadata and jumps across the retained branch", () => {
    const model = modelOf([
      gridActor([0, 0, 0]),
      gridActor([1, 0, 0]),
      gridActor([2, 0, 0]),
    ], { totalBytes: 2_000, commandBytes: 1_000 });
    model.erase([0], "first delete");
    model.erase([1], "second delete");
    model.erase([2], "third delete");
    const bytes = model.historyBytes;

    expect(model.historyCursor).toBe(3);
    expect(model.historyTimeline.map((entry) => [entry.cursor, entry.kind, entry.label])).toEqual([
      [0, "origin", "历史起点"],
      [1, "command", "first delete"],
      [2, "command", "second delete"],
      [3, "command", "third delete"],
    ]);
    expect(model.historyTimeline.slice(1).map((entry) => entry.actorChangeCount)).toEqual([1, 1, 1]);

    expect(model.undo()).toBe(true);
    expect(model.undo()).toBe(true);
    model.drainDelta();
    expect(model.historyCursor).toBe(1);
    expect(model.historyTimeline).toHaveLength(4);

    expect(model.jumpHistory(3)).toBe(true);
    expect([0, 1, 2].map((id) => model.actor(id))).toEqual([null, null, null]);
    expect(model.canRedo).toBe(false);
    expect(model.historyBytes).toBe(bytes);

    expect(model.jumpHistory(0)).toBe(true);
    expect([0, 1, 2].every((id) => model.actor(id) !== null)).toBe(true);
    expect(model.canRedo).toBe(true);
    expect(model.historyCursor).toBe(0);
    expect(model.historyTimeline.map((entry) => entry.label)).toEqual([
      "历史起点", "first delete", "second delete", "third delete",
    ]);
    expect(model.historyBytes).toBe(bytes);
    expect(model.drainDelta()).not.toBeNull();
  });

  it("describes applied and redo transitions after an opaque checkpoint", () => {
    const historyItem = (name: string, byteSize: number) => ({ name, byteSize });
    const history = new ByteBudgetHistory<{ name: string; byteSize: number }>({
      totalBytes: 100,
      commandBytes: 100,
      maxEntries: 200,
    });
    const base = history.stateToken;
    history.record(historyItem("first", 4));
    const afterFirst = history.stateToken;
    history.record(historyItem("second", 5));
    const afterSecond = history.stateToken;
    history.takeUndo();

    expect(history.transitionsFrom(base)).toEqual([
      {
        item: historyItem("first", 4),
        beforeStateToken: base,
        afterStateToken: afterFirst,
        applied: true,
      },
      {
        item: historyItem("second", 5),
        beforeStateToken: afterFirst,
        afterStateToken: afterSecond,
        applied: false,
      },
    ]);
    expect(history.transitionsFrom(afterFirst)?.map(({ item: entry }) => entry.name)).toEqual(["second"]);
  });

  it("keeps an opaque state checkpoint reachable when maxEntries evicts the head", () => {
    const model = modelOf([
      gridActor([0, 0, 0]),
      gridActor([1, 0, 0]),
      gridActor([2, 0, 0]),
    ], { maxEntries: 2, totalBytes: 10_000, commandBytes: 2_000 });
    model.erase([0], "first delete");
    model.erase([1], "second delete");
    const beforeThird = model.historyStateToken;
    const beforeThirdContent = model.contentRevision;
    const cursorAtCapacity = model.historyCursor;

    model.erase([2], "third delete");
    const afterThird = model.historyStateToken;

    // The display cursor did not move: adding the third command evicted the
    // first. The state tokens still distinguish both sides of this transaction.
    expect(model.historyCursor).toBe(cursorAtCapacity);
    expect(afterThird).not.toBe(beforeThird);
    expect(model.hasHistoryState(beforeThird)).toBe(true);
    expect(model.jumpHistoryState(beforeThird)).toBe(true);
    expect(model.historyStateToken).toBe(beforeThird);
    expect(model.contentRevision).toBe(beforeThirdContent);
    expect([0, 1, 2].map((id) => model.actor(id) !== null)).toEqual([false, false, true]);

    expect(model.jumpHistoryState(afterThird)).toBe(true);
    expect(model.actor(2)).toBeNull();
  });

  it("exposes the earliest retained state after the materialization base is evicted", () => {
    const model = modelOf([
      gridActor([0, 0, 0]),
      gridActor([1, 0, 0]),
    ], { maxEntries: 1, totalBytes: 10_000, commandBytes: 2_000 });
    const materializationBase = model.historyStateToken;
    model.erase([0], "evicted content edit");
    const afterEvictedEdit = model.historyStateToken;
    model.erase([1], "retained content edit");

    expect(model.hasHistoryState(materializationBase)).toBe(false);
    expect(model.retainedHistoryOriginStateToken).toBe(afterEvictedEdit);
    expect(model.persistentHistoryTransitionsFrom(model.retainedHistoryOriginStateToken)
      ?.map(({ label, applied }) => [label, applied])).toEqual([
      ["retained content edit", true],
    ]);
  });

  it("exposes every persistent Editor transition since a materialization base", () => {
    const model = modelOf([gridActor([0, 0, 0]), gridActor([1, 0, 0])]);
    const base = model.historyStateToken;
    model.erase([0], "first content edit");
    model.select([1]);
    model.erase([1], "second content edit");
    expect(model.undo()).toBe(true);

    const transitions = model.persistentHistoryTransitionsFrom(base);
    expect(transitions?.map(({ label, applied }) => [label, applied])).toEqual([
      ["first content edit", true],
      ["second content edit", false],
    ]);
    expect(transitions?.[0].beforeStateToken).toBe(base);
    expect(transitions?.[0].beforeContentRevision).not.toBe(transitions?.[0].afterContentRevision);
  });

  it("refuses to jump while a grouped stroke or edit job command is incomplete", () => {
    const model = modelOf([gridActor([0, 0, 0])], { totalBytes: 1_000, commandBytes: 500 });
    model.beginGroup("active stroke");
    model.erase([0]);

    expect(model.historyJumpAvailable).toBe(false);
    expect(model.jumpHistory(0)).toBe(false);
    expect(model.actor(0)).toBeNull();
    expect(model.historyTimeline).toEqual([expect.objectContaining({ cursor: 0, kind: "origin" })]);

    model.endGroup();
    expect(model.historyJumpAvailable).toBe(true);
    expect(model.historyTimeline).toHaveLength(2);
    expect(model.jumpHistory(0)).toBe(true);
    expect(model.actor(0)).not.toBeNull();
  });
});
