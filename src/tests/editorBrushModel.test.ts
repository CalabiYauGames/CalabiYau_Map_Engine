// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { MapLinks } from "../api/contracts";
import type { EditorActor } from "../editor/actors";
import { BrushCellTracker, BrushStrokeSampler, brushCellsForAnchors } from "../editor/brush";
import type { Cell } from "../editor/cells";
import { EditorModel } from "../editor/model";
import { encodeOverlay } from "../editor/overlay";

const GRID = { x: 16, y: 16, z: 16 };

function grid(
  cell: Cell,
  itemId = 1,
  actorId = 0,
  color: [number, number, number] | null = null,
): Omit<EditorActor, "id"> {
  return { itemId, actorId, color, params: [], transform: { mode: 1, cell, rotationIndex: 0 } };
}

function free(location: [number, number, number], itemId = 7): Omit<EditorActor, "id"> {
  return {
    itemId,
    actorId: 0,
    color: null,
    params: [],
    transform: { mode: 2, location, scale: [1, 1, 1], rotation: [0, 0, 0] },
  };
}

function modelOf(actors: Omit<EditorActor, "id">[], links?: MapLinks): EditorModel {
  const { buffer } = encodeOverlay(actors.map((actor, id) => ({ ...actor, id })));
  return new EditorModel(buffer, GRID, links);
}

const request = (itemId = 9) => ({ itemId, rotationIndex: 0, color: null });

describe("brush actor lookup", () => {
  it("finds grid and free actors once, sorts them, and includes an exact hit", () => {
    const model = modelOf([
      grid([4, 0, 0]),
      free([250, 50, 0]), // actorCell -> [2, 0, 0]
      grid([2, 0, 0]),
      free([950, 950, 900]),
    ]);

    expect(model.idsInCells([[2, 0, 0], [4, 0, 0], [2, 0, 0]], 3)).toEqual([0, 1, 2, 3]);
    expect(model.idsInCells([], [3, 3, 999])).toEqual([3]);
  });

  it("can restrict a point brush to the exact actor under the ray", () => {
    const model = modelOf([
      grid([2, 0, 0]),
      free([250, 50, 0]), // actorCell -> [2, 0, 0]
    ]);

    expect(model.idsInCells([[2, 0, 0]], 0, true)).toEqual([0]);
    expect(model.idsInCells([[2, 0, 0]], 1, true)).toEqual([1]);
    expect(model.idsInCells([[2, 0, 0]], 999, true)).toEqual([]);
  });
});

describe("placing with a brush", () => {
  it("fills only gaps, deduplicates cells, and undoes the whole brush at once", () => {
    const model = modelOf([grid([1, 0, 0], 3)]);
    const placed = model.placeBrush([[0, 0, 0], [1, 0, 0], [0, 0, 0]], request(), "gaps");

    expect(placed).toHaveLength(1);
    expect(model.actor(0)?.itemId).toBe(3);
    expect(model.occupantAt([0, 0, 0])).toBe(placed[0]);
    expect(model.undo()).toBe(true);
    expect(model.occupantAt([0, 0, 0])).toBeNull();
    expect(model.actor(0)?.itemId).toBe(3);
    expect(model.canUndo).toBe(false);
  });

  it("replaces occupied cells and restores every cell with one undo", () => {
    const model = modelOf([grid([0, 0, 0], 1), grid([1, 0, 0], 2)]);
    const placed = model.placeBrush([[0, 0, 0], [1, 0, 0], [2, 0, 0]], request(), "replace");

    expect(placed).toHaveLength(3);
    expect([0, 1].map((id) => model.actor(id))).toEqual([null, null]);
    expect([0, 1, 2].map((x) => model.actor(model.occupantAt([x, 0, 0]) as number)?.itemId))
      .toEqual([9, 9, 9]);

    expect(model.undo()).toBe(true);
    expect(model.actor(0)?.itemId).toBe(1);
    expect(model.actor(1)?.itemId).toBe(2);
    expect(model.occupantAt([2, 0, 0])).toBeNull();
    expect(model.canUndo).toBe(false);
  });

  it("does not create an undo entry when every requested placement is a no-op", () => {
    const model = modelOf([grid([0, 0, 0], 9)]);
    expect(model.placeBrush([], request(), "replace")).toEqual([]);
    expect(model.placeBrush([[0, 0, 0]], request(), "replace")).toEqual([]);
    expect(model.canUndo).toBe(false);
  });

  it("undoes a continuous overlapping volume stroke as one gesture", () => {
    const model = modelOf([]);
    const applied = new BrushCellTracker();
    const brush = {
      shape: "square" as const,
      dimension: "volume" as const,
      size: 3,
      spacingMode: "edge" as const,
      spacing: 1,
      continuous: true,
    };
    const sampler = new BrushStrokeSampler(2, brush, GRID, "place");

    model.beginGroup("放置");
    for (const cell of [[4, 4, 4], [5, 4, 4], [7, 4, 4]] as Cell[]) {
      const anchors = sampler.push(cell);
      const cells = applied.take(brushCellsForAnchors(anchors, sampler.planeAxis, brush, model.bounds));
      model.placeBrush(cells, request(), "gaps");
    }
    model.endGroup();

    expect(model.counts().total).toBe(54);
    expect(model.undo()).toBe(true);
    expect(model.counts().total).toBe(0);
    expect(model.canUndo).toBe(false);
    expect(model.redo()).toBe(true);
    expect(model.counts().total).toBe(54);
  });

  it("replaces a pair as a unit and restores both actors and their link", () => {
    const model = modelOf(
      [grid([1, 0, 0], 112, 10), grid([8, 0, 0], 113, 11)],
      { pairs: [[10, 11]], groups: [] },
    );

    const placed = model.placeBrush([[1, 0, 0]], request(), "replace");
    expect(placed).toHaveLength(1);
    expect(model.actor(0)).toBeNull();
    expect(model.actor(1)).toBeNull();
    expect(model.occupantAt([8, 0, 0])).toBeNull();
    expect(model.links).toEqual([]);

    expect(model.undo()).toBe(true);
    expect(model.occupantAt([1, 0, 0])).toBe(0);
    expect(model.occupantAt([8, 0, 0])).toBe(1);
    expect(model.links).toEqual([{ kind: "pair", main: 0, children: [1] }]);
    expect(model.canUndo).toBe(false);
  });

  it("breaks a replaced path without deleting or reconnecting its tail", () => {
    const model = modelOf(
      [
        grid([0, 0, 0], 137, 20),
        grid([1, 0, 0], 136, 21),
        grid([2, 0, 0], 136, 22),
        grid([3, 0, 0], 136, 23),
      ],
      { pairs: [], groups: [{ main: 20, children: [21, 22, 23] }] },
    );

    model.placeBrush([[1, 0, 0]], request(), "replace");
    expect(model.actor(1)).toBeNull();
    expect(model.actor(0)).not.toBeNull();
    expect(model.actor(2)).not.toBeNull();
    expect(model.actor(3)).not.toBeNull();
    expect(model.links).toEqual([{ kind: "orphan", nodes: [2, 3] }]);

    model.undo();
    expect(model.links).toEqual([{ kind: "group", main: 0, children: [1, 2, 3] }]);
  });
});

describe("placing a paired kit into gaps", () => {
  const pair = (main: Cell, partner: Cell) => ({
    main: { ...request(112), cell: main },
    partner: { ...request(113), cell: partner },
  });

  it.each([
    ["main", [2, 2, 0], [6, 2, 0]],
    ["partner", [6, 2, 0], [2, 2, 0]],
  ] as const)("rejects the whole kit when its %s cell is occupied", (_half, occupied, empty) => {
    const model = modelOf([grid([...occupied], 4)]);
    const revision = model.revision;
    const counts = model.counts();
    const undoLabel = model.undoLabel;

    expect(model.placePair(pair(
      _half === "main" ? [...occupied] : [...empty],
      _half === "partner" ? [...occupied] : [...empty],
    ), "gaps")).toBeNull();
    expect(model.actor(0)?.itemId).toBe(4);
    expect(model.occupantAt([...empty])).toBeNull();
    expect(model.links).toEqual([]);
    expect(model.counts()).toEqual(counts);
    expect(model.revision).toBe(revision);
    expect(model.undoLabel).toBe(undoLabel);
    expect(model.canUndo).toBe(false);

    const placed = model.placePair(pair([9, 9, 0], [10, 9, 0]), "gaps");
    if (!placed) throw new Error("the empty fallback cells should accept the kit");
    expect([model.actor(placed.main)?.actorId, model.actor(placed.partner)?.actorId]).toEqual([1, 2]);
  });

  it("places and undoes both halves when both cells are empty", () => {
    const model = modelOf([]);
    const placed = model.placePair(pair([2, 2, 0], [6, 2, 0]), "gaps");
    expect(placed).not.toBeNull();
    expect(model.links).toHaveLength(1);
    expect(model.undo()).toBe(true);
    expect(model.counts().total).toBe(0);
    expect(model.links).toEqual([]);
  });
});
