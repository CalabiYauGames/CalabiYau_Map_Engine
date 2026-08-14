// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { EditorActor } from "../editor/actors";
import {
  boxBounds,
  boxContains,
  boxSize,
  boxVolume,
  cellBox,
  clipBox,
  onBoxShell,
  type Cell,
} from "../editor/cells";
import { EditorModel } from "../editor/model";
import { encodeOverlay } from "../editor/overlay";
import { applyRegionAction } from "../editor/regionAction";

const GRID = { x: 128, y: 128, z: 128 };

function grid(cell: Cell, itemId = 1, color: [number, number, number] | null = [255, 255, 255]): Omit<EditorActor, "id"> {
  return { itemId, actorId: 0, color, params: [], transform: { mode: 1, cell, rotationIndex: 0 } };
}

/** An actor placed off the lattice, which no cell index can reach. */
function free(location: [number, number, number]): Omit<EditorActor, "id"> {
  return { itemId: 7, actorId: 0, color: null, params: [], transform: { mode: 2, location, scale: [1, 1, 2], rotation: [0, 45, 0] } };
}

function modelOf(actors: Omit<EditorActor, "id">[]): EditorModel {
  const { buffer } = encodeOverlay(actors.map((actor, id) => ({ ...actor, id })));
  return new EditorModel(buffer, GRID);
}

describe("boxes of cells", () => {
  it("spans two corners in either order", () => {
    const box = cellBox([5, 1, 9], [2, 4, 3]);
    expect(box).toEqual({ min: [2, 1, 3], max: [5, 4, 9] });
    expect(boxSize(box)).toEqual([4, 4, 7]);
    expect(boxVolume(box)).toBe(112);
    expect(boxContains(box, [2, 1, 3])).toBe(true);
    expect(boxContains(box, [5, 4, 9])).toBe(true);
    expect(boxContains(box, [6, 4, 9])).toBe(false);
  });

  it("clips to what the map can hold, and says so when nothing fits", () => {
    expect(clipBox(cellBox([-4, -4, -4], [3, 3, 3]), GRID)).toEqual({ min: [0, 0, 0], max: [3, 3, 3] });
    expect(clipBox(cellBox([126, 126, 126], [200, 200, 200]), GRID)).toEqual({ min: [126, 126, 126], max: [127, 127, 127] });
    expect(clipBox(cellBox([-9, 0, 0], [-2, 4, 4]), GRID)).toBeNull();
  });

  it("knows its own shell", () => {
    const box = cellBox([0, 0, 0], [2, 2, 2]);
    expect(onBoxShell(box, [0, 1, 1])).toBe(true);
    expect(onBoxShell(box, [2, 2, 2])).toBe(true);
    expect(onBoxShell(box, [1, 1, 1])).toBe(false);
  });

  /**
   * The grid runs negative along the scene's X and Z, so the box's *max* cell
   * supplies the scene minimum on those two axes. Getting it backwards draws an
   * outline one cell out, which reads as a wobble rather than as a bug.
   */
  it("maps to the scene box the renderer draws", () => {
    expect(boxBounds(cellBox([0, 0, 0], [0, 0, 0]))).toEqual({ min: [-1, 0, -1], max: [0, 1, 0] });
    expect(boxBounds(cellBox([2, 3, 4], [5, 7, 9]))).toEqual({ min: [-6, 4, -8], max: [-2, 10, -3] });
  });
});

describe("filling a region", () => {
  it("puts a block in every cell, as one undoable step", () => {
    const model = modelOf([]);
    const box = cellBox([0, 0, 0], [3, 2, 1]);
    const placed = model.fill(box, { itemId: 121, rotationIndex: 1, color: [1, 2, 3] });
    expect(placed).toHaveLength(24);
    expect(model.counts()).toEqual({ added: 24, removed: 0, modified: 0, total: 24 });
    expect(model.actor(placed[0])?.transform).toEqual({ mode: 1, cell: [0, 0, 0], rotationIndex: 1 });
    // One press of Ctrl+Z takes the whole thing back, which is the point of
    // doing it in a single transaction.
    expect(model.undo()).toBe(true);
    expect(model.counts().added).toBe(0);
    expect(model.canUndo).toBe(false);
  });

  it("fills regions larger than twenty thousand cells", () => {
    const model = modelOf([]);
    applyRegionAction(
      model,
      cellBox([0, 0, 0], [112, 58, 2]),
      {
        action: "fill",
        placement: { itemId: 1, rotationIndex: 0, color: null },
        mode: "solid",
      },
    );
    expect(model.counts().total).toBe(20_001);
  });

  it("leaves the inside empty when asked for a shell", () => {
    const model = modelOf([]);
    const placed = model.fill(cellBox([0, 0, 0], [2, 2, 2]), { itemId: 1, rotationIndex: 0, color: null }, "shell");
    expect(placed).toHaveLength(26);
    expect(model.occupantAt([1, 1, 1])).toBeNull();
    expect(model.occupantAt([1, 1, 0])).not.toBeNull();
  });

  it.each([
    [[2, 2, 0], [1, 1, 0]],
    [[0, 2, 2], [0, 1, 1]],
    [[2, 0, 2], [1, 0, 1]],
  ] as const)("leaves the centre of a flat %j shell empty", (maximum, centre) => {
    const model = modelOf([]);
    applyRegionAction(model, cellBox([0, 0, 0], [...maximum]), {
      action: "fill",
      placement: { itemId: 1, rotationIndex: 0, color: null },
      mode: "shell",
    });
    expect(model.counts().total).toBe(8);
    expect(model.occupantAt([...centre])).toBeNull();
  });

  it("keeps what is already there when asked to fill only the gaps", () => {
    const model = modelOf([grid([1, 1, 0], 121)]);
    const placed = model.fill(cellBox([0, 0, 0], [1, 1, 0]), { itemId: 1, rotationIndex: 0, color: null }, "gaps");
    expect(placed).toHaveLength(3);
    expect(model.actor(0)?.itemId).toBe(121);
    expect(model.counts()).toEqual({ added: 3, removed: 0, modified: 0, total: 4 });
  });

  it("replaces a different block but leaves an identical one alone", () => {
    const model = modelOf([grid([0, 0, 0], 121), grid([1, 0, 0], 1)]);
    // The second cell already holds exactly what is being filled with, so its
    // record survives untouched -- and re-running the same fill changes nothing
    // at all, which is what keeps a repeated drag out of the undo stack.
    model.fill(cellBox([0, 0, 0], [1, 0, 0]), { itemId: 1, rotationIndex: 0, color: [255, 255, 255] });
    expect(model.counts()).toEqual({ added: 1, removed: 1, modified: 0, total: 2 });
    expect(model.actor(1)).not.toBeNull();
    const revision = model.revision;
    model.fill(cellBox([0, 0, 0], [1, 0, 0]), { itemId: 1, rotationIndex: 0, color: [255, 255, 255] });
    expect(model.revision).toBe(revision);
  });
});

describe("one gesture, one undo", () => {
  /**
   * A stroke places a block per cell it crosses, but the hand made one sweep.
   * A region fill gets this for free by being a single transaction; a stroke
   * has to be told, which is what the group is for.
   */
  it("collapses a stroke's placements into a single step", () => {
    const model = modelOf([]);
    model.beginGroup("放置");
    model.place({ cell: [0, 0, 0], itemId: 1, rotationIndex: 0, color: null });
    model.place({ cell: [1, 0, 0], itemId: 1, rotationIndex: 0, color: null });
    model.place({ cell: [2, 0, 0], itemId: 1, rotationIndex: 0, color: null });
    expect(model.counts().added).toBe(3);
    model.endGroup();
    expect(model.undoLabel).toBe("放置");
    expect(model.undo()).toBe(true);
    expect(model.counts().added).toBe(0);
    expect(model.canUndo).toBe(false);
    expect(model.redo()).toBe(true);
    expect(model.counts().added).toBe(3);
  });

  it("keeps the first state and the last, not the ones in between", () => {
    const model = modelOf([grid([0, 0, 0], 1, [1, 1, 1])]);
    model.beginGroup("涂装");
    model.paint([0], [50, 50, 50]);
    model.paint([0], [90, 90, 90]);
    model.endGroup();
    expect(model.actor(0)?.color).toEqual([90, 90, 90]);
    model.undo();
    expect(model.actor(0)?.color).toEqual([1, 1, 1]);
    expect(model.canUndo).toBe(false);
  });

  it("records nothing for a gesture that changed nothing", () => {
    const model = modelOf([grid([0, 0, 0])]);
    model.beginGroup("放置");
    model.place({ cell: [0, 0, 0], itemId: 1, rotationIndex: 0, color: [255, 255, 255] });
    model.endGroup();
    expect(model.canUndo).toBe(false);
    expect(model.dirty).toBe(false);
  });

  it("closes an open gesture before undoing it", () => {
    const model = modelOf([]);
    model.beginGroup("放置");
    model.place({ cell: [4, 4, 4], itemId: 1, rotationIndex: 0, color: null });
    // Ctrl+Z with the button still down: the half-finished sweep is what an
    // undo should take back, so it is closed rather than left dangling.
    expect(model.undo()).toBe(true);
    expect(model.counts().added).toBe(0);
  });
});

describe("finding what a region holds", () => {  const build = () => modelOf([
    grid([0, 0, 0]),
    grid([1, 0, 0]),
    grid([5, 5, 5]),
    // Sits at cell (12, 6, 2) but fills none of it, so only the free index
    // knows about it.
    free([1250, 650, 200]),
  ]);

  it("reaches grid-aligned and freely placed actors alike", () => {
    const model = build();
    expect(model.idsInRegion(cellBox([0, 0, 0], [1, 0, 0]))).toEqual([0, 1]);
    expect(model.idsInRegion(cellBox([12, 6, 2], [12, 6, 2]))).toEqual([3]);
    expect(model.idsInRegion(cellBox([0, 0, 0], [20, 20, 20]))).toEqual([0, 1, 2, 3]);
    expect(model.idsInRegion(cellBox([40, 40, 40], [50, 50, 50]))).toEqual([]);
  });

  /**
   * The query walks whichever of the two is smaller -- the box's cells or the
   * map's occupied ones -- so both paths have to give the same answer.
   */
  it("answers the same whether it walks the box or the map", () => {
    const model = build();
    const wide = cellBox([0, 0, 0], [127, 127, 127]);
    expect(boxVolume(wide)).toBeGreaterThan(4);
    expect(model.idsInRegion(wide)).toEqual([0, 1, 2, 3]);
  });

  it("follows a block that has been moved out of the region", () => {
    const model = build();
    model.move([0], [30, 0, 0]);
    expect(model.idsInRegion(cellBox([0, 0, 0], [1, 0, 0]))).toEqual([1]);
    expect(model.idsInRegion(cellBox([30, 0, 0], [30, 0, 0]))).toEqual([0]);
  });

  it("keeps free-actor cell buckets correct through move, erase, and history", () => {
    const model = build();
    expect(model.idsInCells([[12, 6, 2]])).toEqual([3]);

    expect(model.move([3], [1, 2, 3])).toBe(true);
    expect(model.idsInCells([[12, 6, 2]])).toEqual([]);
    expect(model.idsInCells([[13, 8, 5]])).toEqual([3]);
    expect(model.undo()).toBe(true);
    expect(model.idsInCells([[12, 6, 2]])).toEqual([3]);
    expect(model.redo()).toBe(true);
    expect(model.idsInCells([[13, 8, 5]])).toEqual([3]);

    expect(model.erase([3])).toBe(true);
    expect(model.idsInCells([[13, 8, 5]])).toEqual([]);
    expect(model.undo()).toBe(true);
    expect(model.idsInCells([[13, 8, 5]])).toEqual([3]);
  });

  it("erases and selects by region", () => {
    const model = build();
    const inside = model.idsInRegion(cellBox([0, 0, 0], [1, 0, 0]));
    model.select(inside);
    expect(model.selection).toEqual([0, 1]);
    model.erase(inside);
    expect(model.counts()).toEqual({ added: 0, removed: 2, modified: 0, total: 2 });
    expect(model.idsInRegion(cellBox([0, 0, 0], [1, 0, 0]))).toEqual([]);
  });
});
