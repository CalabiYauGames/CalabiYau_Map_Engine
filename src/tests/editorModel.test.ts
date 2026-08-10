// @vitest-environment node
import { describe, expect, it } from "vitest";
import { readActorRecord } from "../data/ActorRecordReader";
import { compileUgcData } from "../data/ugc/compile";
import { applyEdits, writeMapFromSpecs, type ActorSpec } from "../data/ugc/writer";
import { actorFromRecord, transformsEqual, type EditorActor } from "../editor/actors";
import type { Cell } from "../editor/cells";
import { EditorModel } from "../editor/model";
import { encodeOverlay } from "../editor/overlay";

const GRID = { x: 128, y: 128, z: 128 };

function block(cell: Cell, itemId = 1, color: [number, number, number] | null = [255, 255, 255]): ActorSpec {
  return { transform: { mode: 1, cell, rotationIndex: 0 }, itemId, color };
}

/**
 * A model over actors described directly, without a file.
 *
 * The overlay encoder writes the same `UGCA/2` the compiler does, so it doubles
 * as the fixture builder here -- which keeps most of these cases from paying
 * for an AES round trip they are not testing.
 */
function modelOf(actors: Omit<EditorActor, "id">[]): EditorModel {
  const { buffer } = encodeOverlay(actors.map((actor, id) => ({ ...actor, id })));
  return new EditorModel(buffer, GRID);
}

function grid(cell: Cell, itemId = 1, color: [number, number, number] | null = [255, 255, 255]): Omit<EditorActor, "id"> {
  return { itemId, actorId: 0, color, transform: { mode: 1, cell, rotationIndex: 0 } };
}

describe("reading the open map", () => {
  const model = modelOf([grid([0, 0, 0]), grid([1, 0, 0], 121, [10, 20, 30]), grid([2, 0, 0])]);

  it("resolves every source actor", () => {
    expect(model.source.count).toBe(3);
    expect(model.actor(1)?.itemId).toBe(121);
    expect(model.actor(1)?.color).toEqual([10, 20, 30]);
    expect(model.actor(9)).toBeNull();
  });

  it("starts clean, with nothing to save and nothing to draw over", () => {
    expect(model.dirty).toBe(false);
    expect(model.overlayActors()).toEqual([]);
    expect(model.hiddenSourceIndices()).toEqual([]);
    expect(model.plan()).toEqual({ deleted: [], edited: [], added: [] });
  });

  it("indexes which cell each block occupies", () => {
    expect(model.occupantAt([1, 0, 0])).toBe(1);
    expect(model.occupantAt([9, 9, 9])).toBeNull();
  });
});

describe("editing", () => {
  it("places a block and reports it as new", () => {
    const model = modelOf([grid([0, 0, 0])]);
    const id = model.place({ cell: [5, 6, 7], itemId: 121, rotationIndex: 2, color: [1, 2, 3] });
    expect(id).not.toBeNull();
    expect(id as number).toBeLessThan(0);
    expect(model.counts()).toEqual({ added: 1, removed: 0, modified: 0, total: 2 });
    expect(model.actor(id as number)?.transform).toEqual({ mode: 1, cell: [5, 6, 7], rotationIndex: 2 });
    expect(model.plan().added).toHaveLength(1);
    // Only the new block is drawn over the compiled scene; the source is untouched.
    expect(model.overlayActors()).toHaveLength(1);
    expect(model.hiddenSourceIndices()).toEqual([]);
  });

  it("replaces rather than stacks when a cell is already taken", () => {
    const model = modelOf([grid([3, 3, 3])]);
    model.place({ cell: [3, 3, 3], itemId: 121, rotationIndex: 0, color: [9, 9, 9] });
    expect(model.counts()).toEqual({ added: 1, removed: 1, modified: 0, total: 1 });
    expect(model.occupantAt([3, 3, 3])).toBeLessThan(0);
    expect(model.plan().deleted).toEqual([0]);
  });

  it("keeps a placement inside the buildable volume", () => {
    const model = modelOf([]);
    const id = model.place({ cell: [200, -4, 500], itemId: 1, rotationIndex: 0, color: null }) as number;
    expect(model.actor(id)?.transform).toEqual({ mode: 1, cell: [127, 0, 127], rotationIndex: 0 });
  });

  it("deletes a source actor and a placed one differently but equally", () => {
    const model = modelOf([grid([0, 0, 0])]);
    const placed = model.place({ cell: [1, 1, 1], itemId: 1, rotationIndex: 0, color: null }) as number;
    model.erase([0, placed]);
    expect(model.actor(0)).toBeNull();
    expect(model.actor(placed)).toBeNull();
    // The source one becomes a deletion in the plan; the placed one simply
    // stops existing, because it never reached the file.
    expect(model.plan()).toEqual({ deleted: [0], edited: [], added: [] });
    expect(model.counts()).toEqual({ added: 0, removed: 1, modified: 0, total: 0 });
  });

  it("names only what changed when it edits a source actor", () => {
    const model = modelOf([grid([0, 0, 0], 1, [255, 255, 255]), grid([1, 0, 0])]);
    model.paint([0], [10, 20, 30]);
    expect(model.plan().edited).toEqual([{ index: 0, color: [10, 20, 30] }]);
    model.move([0], [0, 0, 1]);
    const edited = model.plan().edited as { index: number; color?: number[]; transform?: unknown }[];
    expect(edited).toHaveLength(1);
    expect(edited[0].color).toEqual([10, 20, 30]);
    expect(edited[0].transform).toEqual({ mode: 1, cell: [0, 0, 1], rotationIndex: 0 });
    // And the record it is drawn from stops being drawn twice.
    expect(model.hiddenSourceIndices()).toEqual([0]);
    expect(model.overlayActors()).toHaveLength(1);
  });

  it("drops an edit that puts an actor back where it started", () => {
    const model = modelOf([grid([4, 4, 4])]);
    model.move([0], [1, 0, 0]);
    expect(model.plan().edited).toHaveLength(1);
    model.move([0], [-1, 0, 0]);
    expect(model.plan().edited).toEqual([]);
    expect(model.counts().modified).toBe(0);
    expect(model.dirty).toBe(false);
  });

  it("copies a selection and selects the copies", () => {
    const model = modelOf([grid([0, 0, 0]), grid([1, 0, 0])]);
    model.select([0, 1]);
    const copies = model.duplicate([0, 1], [0, 0, 1]);
    expect(copies).toHaveLength(2);
    expect(model.selection).toEqual(copies);
    expect(model.actor(copies[0])?.transform).toEqual({ mode: 1, cell: [0, 0, 1], rotationIndex: 0 });
  });

  it("forgets a selected actor once it is deleted", () => {
    const model = modelOf([grid([0, 0, 0]), grid([1, 0, 0])]);
    model.select([0, 1]);
    model.erase([0]);
    expect(model.selection).toEqual([1]);
  });

  it("turns a selection about its own centre", () => {
    const model = modelOf([grid([10, 10, 0]), grid([12, 10, 0])]);
    model.rotate([0, 1], 1);
    // Pivot is the rounded centre, (11, 10); +90 sends (dx, dy) to (-dy, dx).
    expect(model.actor(0)?.transform).toEqual({ mode: 1, cell: [11, 9, 0], rotationIndex: 1 });
    expect(model.actor(1)?.transform).toEqual({ mode: 1, cell: [11, 11, 0], rotationIndex: 1 });
  });
});

describe("undo", () => {
  it("takes back each kind of change exactly", () => {
    const model = modelOf([grid([0, 0, 0], 1, [255, 255, 255])]);
    const before = model.actor(0) as EditorActor;

    model.place({ cell: [1, 1, 1], itemId: 121, rotationIndex: 0, color: [1, 2, 3] });
    model.paint([0], [9, 9, 9]);
    model.move([0], [0, 0, 5]);
    model.erase([0]);
    expect(model.counts()).toEqual({ added: 1, removed: 1, modified: 0, total: 1 });

    expect(model.undo()).toBe(true); // erase
    expect(model.actor(0)?.transform).toEqual({ mode: 1, cell: [0, 0, 5], rotationIndex: 0 });
    expect(model.undo()).toBe(true); // move
    expect(model.actor(0)?.color).toEqual([9, 9, 9]);
    expect(model.undo()).toBe(true); // paint
    expect(model.actor(0)).toEqual(before);
    expect(model.undo()).toBe(true); // place
    expect(model.counts()).toEqual({ added: 0, removed: 0, modified: 0, total: 1 });
    expect(model.dirty).toBe(false);
    expect(model.undo()).toBe(false);
  });

  it("redoes what it undid, and forgets the redo once something else happens", () => {
    const model = modelOf([grid([0, 0, 0])]);
    model.move([0], [1, 0, 0]);
    model.undo();
    expect(model.canRedo).toBe(true);
    model.redo();
    expect(model.actor(0)?.transform).toEqual({ mode: 1, cell: [1, 0, 0], rotationIndex: 0 });
    model.undo();
    model.paint([0], [1, 1, 1]);
    expect(model.canRedo).toBe(false);
  });

  it("keeps the cell index right across an undo", () => {
    const model = modelOf([grid([2, 2, 2])]);
    model.move([0], [1, 0, 0]);
    expect(model.occupantAt([2, 2, 2])).toBeNull();
    expect(model.occupantAt([3, 2, 2])).toBe(0);
    model.undo();
    expect(model.occupantAt([2, 2, 2])).toBe(0);
    expect(model.occupantAt([3, 2, 2])).toBeNull();
  });

  it("does not record an operation that changed nothing", () => {
    const model = modelOf([grid([0, 0, 0])]);
    expect(model.move([0], [0, 0, 0])).toBe(false);
    expect(model.erase([])).toBe(false);
    expect(model.canUndo).toBe(false);
  });
});

/**
 * The loop that matters: a real file in, edits, a real file out, and the same
 * actors on the other side.
 *
 * Everything else here tests the model against itself. This one tests it
 * against the writer and the compiler, which is the only way to know that what
 * the editor draws is what the file gets.
 */
describe("saving what the model shows", () => {
  it("round-trips through the writer and the compiler", async () => {
    const source = (await writeMapFromSpecs([
      block([0, 0, 0]),
      block([1, 0, 0], 121, [10, 20, 30]),
      block([2, 0, 0], 63, null),
      { transform: { mode: 2, location: [1234.5, -600, 250], scale: [1, 2, 0.5], rotation: [0, 45, 0] }, itemId: 7, color: [1, 2, 3] },
    ])).bytes;

    const compiled = await compileUgcData(source, "fixture");
    const model = new EditorModel(compiled.loadedScene.actors, GRID);
    expect(model.source.count).toBe(4);

    model.erase([0]);
    model.paint([1], [200, 100, 50]);
    model.move([2], [3, 4, 5]);
    model.place({ cell: [20, 21, 22], itemId: 121, rotationIndex: 3, color: [7, 8, 9] });
    const expected = model.savedActors();

    const written = await applyEdits(source, model.plan());
    expect(written.actorCount).toBe(expected.length);

    const after = await compileUgcData(written.bytes, "fixture");
    const actual = Array.from({ length: expected.length }, (_, index) => actorFromRecord(readActorRecord(after.loadedScene.actors, index)));

    expect(actual).toHaveLength(4);
    actual.forEach((saved, index) => {
      expect(saved.itemId).toBe(expected[index].itemId);
      expect(saved.color).toEqual(expected[index].color);
      expect(transformsEqual(saved.transform, expected[index].transform)).toBe(true);
    });

    // The mode 2 actor was never touched, so it survives as mode 2 with its own
    // scale -- the thing a whole-file rewrite would have been most likely to lose.
    const free = actual.find((saved) => saved.transform.mode === 2);
    expect(free?.itemId).toBe(7);
    if (free?.transform.mode !== 2) throw new Error("the free transform did not survive");
    expect(free.transform.scale[0]).toBeCloseTo(1, 5);
    expect(free.transform.scale[1]).toBeCloseTo(2, 5);
    expect(free.transform.rotation[1]).toBeCloseTo(45, 4);
  });

  it("writes nothing at all when nothing was edited", async () => {
    const source = (await writeMapFromSpecs([block([0, 0, 0]), block([1, 0, 0])])).bytes;
    const compiled = await compileUgcData(source, "fixture");
    const model = new EditorModel(compiled.loadedScene.actors, GRID);
    model.select([0]);
    model.move([0], [1, 0, 0]);
    model.undo();
    expect((await applyEdits(source, model.plan())).bytes).toEqual(source);
  });
});
