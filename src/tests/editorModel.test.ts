// @vitest-environment node
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { readActorRecord } from "../data/ActorRecordReader";
import type { SceneManifest } from "../api/contracts";
import type { ActorSpec } from "../data/compileInWorker";
import { actorFromRecord, transformsEqual, type EditorActor } from "../editor/actors";
import type { Cell } from "../editor/cells";
import { quaternionFromAxisAngle } from "../editor/transform";
import { EditorModel } from "../editor/model";
import { encodeOverlay } from "../editor/overlay";
import { loadWasmPack, type WasmPack } from "./wasmPackHarness";

const GRID = { x: 128, y: 128, z: 128 };
const PACK = resolve(dirname(fileURLToPath(import.meta.url)), "../generated/ugc.pack");

let pack: WasmPack;

beforeAll(async () => {
  pack = await loadWasmPack(PACK);
});

/** The plan always carries a link set, even when nothing is connected. */
const NO_LINKS = { pairs: [], groups: [] };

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
  // `UGCA/2` has no room for the custom tail, so it goes in the way the real
  // manifest carries it rather than being silently dropped by the fixture.
  const customParams = actors
    .map((actor, index) => ({ index, values: [...actor.params] }))
    .filter((entry) => entry.values.length > 0);
  return new EditorModel(buffer, GRID, undefined, customParams);
}

function grid(cell: Cell, itemId = 1, color: [number, number, number] | null = [255, 255, 255]): Omit<EditorActor, "id"> {
  return { itemId, actorId: 0, color, params: [], transform: { mode: 1, cell, rotationIndex: 0 } };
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
    expect(model.plan()).toEqual({ deleted: [], edited: [], added: [], links: NO_LINKS });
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

  /**
   * 伤害区 (10) is `IfNotColored` *and* carries one custom property, so it is
   * both halves of the crash at once: an undyed record still gets the three dye
   * floats -- an empty array is what the game cannot load -- and the item's
   * `ValueFactor` has to follow them or the game reads its damage multiplier
   * from past the end of the array.
   */
  it("gives an added actor the parameter tail its item needs", () => {
    const model = modelOf([]);
    model.place({ cell: [1, 1, 1], itemId: 10, rotationIndex: 0, color: null });
    model.place({ cell: [2, 1, 1], itemId: 1, rotationIndex: 0, color: [1, 2, 3] });
    const added = model.plan({ 10: [1], 134: [4000000, 1] }).added ?? [];
    expect(added.map((spec) => [spec.itemId, spec.color, spec.params])).toEqual([
      [10, null, [1]],
      // An item with no custom properties names none, so the writer stops at
      // the dye rather than being handed an empty array to think about.
      [1, [1, 2, 3], undefined],
    ]);
    // With no catalog loaded the tail is unknown, and the dye alone is the
    // answer -- short for this item, but never an unloadable record.
    expect((model.plan().added ?? [])[0].params).toBeUndefined();
  });

  it("deletes a source actor and a placed one differently but equally", () => {
    const model = modelOf([grid([0, 0, 0])]);
    const placed = model.place({ cell: [1, 1, 1], itemId: 1, rotationIndex: 0, color: null }) as number;
    model.erase([0, placed]);
    expect(model.actor(0)).toBeNull();
    expect(model.actor(placed)).toBeNull();
    // The source one becomes a deletion in the plan; the placed one simply
    // stops existing, because it never reached the file.
    expect(model.plan()).toEqual({ deleted: [0], edited: [], added: [], links: NO_LINKS });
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
 * The map's own settings, staged like any other pending edit.
 *
 * They are the one change that moves none of the three counts, so what has to
 * hold is that `dirty` and `plan` see them anyway -- otherwise a map staged for
 * a new sky would offer nothing to save and be thrown away without a word.
 */
describe("staging the map settings", () => {
  it("carries the staged header into the plan, and nothing else", () => {
    const model = modelOf([grid([0, 0, 0])]);
    expect(model.dirty).toBe(false);
    model.setHeader({ skyLevelNameIndex: 2 });
    expect(model.dirty).toBe(true);
    expect(model.header).toEqual({ skyLevelNameIndex: 2 });
    expect(model.plan()).toEqual({ deleted: [], edited: [], added: [], links: NO_LINKS, header: { skyLevelNameIndex: 2 } });
    // None of it is an edit to a block, so none of the counts move.
    expect(model.counts()).toMatchObject({ added: 0, removed: 0, modified: 0 });
  });

  it("replaces rather than merges, so a field put back stages nothing", () => {
    const model = modelOf([grid([0, 0, 0])]);
    model.setHeader({ mapSize: 3, gameMode: 27 });
    model.setHeader({ mapSize: 3 });
    expect(model.header).toEqual({ mapSize: 3 });
    model.setHeader({});
    expect(model.header).toEqual({});
    expect(model.dirty).toBe(false);
    expect(model.plan().header).toBeUndefined();
  });

  it("redraws nothing when an empty patch replaces an empty one", () => {
    const model = modelOf([grid([0, 0, 0])]);
    const before = model.revision;
    model.setHeader({});
    expect(model.revision).toBe(before);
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
    const source = pack.build({ target: "blank", actors: [
      block([0, 0, 0]),
      block([1, 0, 0], 121, [10, 20, 30]),
      block([2, 0, 0], 63, null),
      { transform: { mode: 2, location: [1234.5, -600, 250], scale: [1, 2, 0.5], rotation: [0, 45, 0] }, itemId: 7, color: [1, 2, 3] },
    ] }).bytes;

    const compiled = pack.compile(source, "fixture");
    const model = new EditorModel(compiled.loadedScene.actors, GRID);
    expect(model.source.count).toBe(4);

    model.erase([0]);
    model.paint([1], [200, 100, 50]);
    model.move([2], [3, 4, 5]);
    model.place({ cell: [20, 21, 22], itemId: 121, rotationIndex: 3, color: [7, 8, 9] });
    const expected = model.savedActors();

    const written = pack.build({ target: "edit", sourceBytes: source, plan: model.plan() });
    expect(written.actorCount).toBe(expected.length);

    const after = pack.compile(written.bytes, "fixture");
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
    const source = pack.build({ target: "blank", actors: [block([0, 0, 0]), block([1, 0, 0])] }).bytes;
    const compiled = pack.compile(source, "fixture");
    const model = new EditorModel(compiled.loadedScene.actors, GRID);
    model.select([0]);
    model.move([0], [1, 0, 0]);
    model.undo();
    expect(pack.build({ target: "edit", sourceBytes: source, plan: model.plan() }).bytes).toEqual(source);
  });
});

/**
 * What the transformer asks the model for.
 *
 * The primitives themselves are covered in `editorGizmo.test.ts`; what matters
 * here is that a whole selection moves together, about one shared pivot, in one
 * undoable step -- and that a flattened block survives all the way to the plan,
 * since the format has a float for it and nothing in between may round it away.
 */
describe("transforming a selection", () => {
  it("nudges a group off the grid and back onto it", () => {
    const model = modelOf([grid([0, 0, 0]), grid([1, 0, 0])]);
    expect(model.nudge([0, 1], [25, 0, 0])).toBe(true);
    expect(model.actor(0)?.transform.mode).toBe(2);
    expect(model.actor(1)?.transform.mode).toBe(2);
    expect(model.counts()).toEqual({ added: 0, removed: 0, modified: 2, total: 2 });
    // Back onto the grid, and back into the 38-byte record with it.
    expect(model.nudge([0, 1], [75, 0, 0])).toBe(true);
    expect(model.actor(0)?.transform).toEqual({ mode: 1, cell: [1, 0, 0], rotationIndex: 0 });
    expect(model.actor(1)?.transform).toEqual({ mode: 1, cell: [2, 0, 0], rotationIndex: 0 });
  });

  it("takes a whole gesture back in one press", () => {
    const model = modelOf([grid([0, 0, 0]), grid([1, 0, 0])]);
    model.beginGroup("微调");
    for (let step = 0; step < 5; step += 1) model.nudge([0, 1], [10, 0, 0]);
    model.endGroup();
    expect(model.undo()).toBe(true);
    expect(model.dirty).toBe(false);
    expect(model.actor(0)?.transform).toEqual({ mode: 1, cell: [0, 0, 0], rotationIndex: 0 });
  });

  it("turns a group about its own centre rather than each block's", () => {
    // Away from the origin on purpose: a turn about a pivot near the edge sends
    // half the group outside the map, where `clampToGrid` drags it back to the
    // nearest legal cell -- correct, but it would hide what this is testing.
    const model = modelOf([grid([10, 10, 0]), grid([12, 10, 0])]);
    // The pivot is the midpoint of the two, so a quarter turn swaps them onto
    // the other axis rather than leaving each spinning in place.
    expect(model.spin([0, 1], quaternionFromAxisAngle([0, 1, 0], Math.PI / 2))).toBe(true);
    const cells = [0, 1].map((id) => model.actor(id)?.transform).map((t) => t?.mode === 1 ? t.cell : null);
    expect(cells).toEqual([[11, 11, 0], [11, 9, 0]]);
  });

  it("scales a group about its own centre", () => {
    const model = modelOf([grid([10, 10, 0]), grid([12, 10, 0])]);
    expect(model.rescale([0, 1], [2, 1, 1])).toBe(true);
    // Each block doubles along X, and its distance from the shared centre
    // doubles with it -- so the pair ends up twice as far apart as well as
    // twice as wide.
    const scales = [0, 1].map((id) => model.actor(id)?.transform).map((t) => t?.mode === 2 ? t.scale : null);
    expect(scales).toEqual([[2, 1, 1], [2, 1, 1]]);
    const x = [0, 1].map((id) => model.actor(id)?.transform).map((t) => t?.mode === 2 ? t.location[0] : null);
    expect(x).toEqual([950, 1350]);
  });

  it("costs no undo step for a scale that changes nothing", () => {
    const model = modelOf([grid([0, 0, 0])]);
    expect(model.rescale([0], [1, 1, 1])).toBe(false);
    expect(model.canUndo).toBe(false);
    expect(model.dirty).toBe(false);
  });

  it("carries a flattened block through to the plan", () => {
    const model = modelOf([grid([0, 0, 0])]);
    expect(model.rescale([0], [1, 0, 1])).toBe(true);
    const edited = model.plan().edited ?? [];
    expect(edited).toHaveLength(1);
    const transform = edited[0]?.transform;
    if (transform?.mode !== 2) throw new Error("a flattened block has to be written as a free transform");
    expect(transform.scale).toEqual([1, 0, 1]);
  });

  it("has nothing to do without a selection", () => {
    const model = modelOf([grid([0, 0, 0])]);
    expect(model.spin([], quaternionFromAxisAngle([0, 1, 0], Math.PI / 2))).toBe(false);
    expect(model.rescale([], [2, 2, 2])).toBe(false);
    expect(model.nudge([], [10, 0, 0])).toBe(false);
  });
});

/**
 * 功能套件: the two ways one actor is attached to another.
 *
 * A pair (`ConnectItemID`) is a 传送门 and its exit, or a 机关门套件 and its
 * door -- neither partner has an entry in the build menu, so half of one is not
 * a smaller thing but a broken one. A group (`ChildItemID`) is a 计分板 and its
 * 得分区, whose children are ordinary items and whose order is the route order.
 */
describe("connecting actors", () => {
  const request = (cell: Cell, itemId: number) => ({ cell, itemId, rotationIndex: 0, color: null });

  it("places both halves of a kit and connects them", () => {
    const model = modelOf([]);
    const placed = model.placePair({ main: request([1, 1, 0], 112), partner: request([9, 9, 0], 113) });
    if (!placed) throw new Error("the pair was not placed");
    expect(model.actor(placed.main)?.itemId).toBe(112);
    expect(model.actor(placed.partner)?.itemId).toBe(113);
    // Both need an `Ord`: it is the only handle the connect map has.
    const ids = [placed.main, placed.partner].map((id) => model.actor(id)?.actorId);
    expect(ids.every((id) => typeof id === "number" && id > 0)).toBe(true);
    expect(new Set(ids).size).toBe(2);
    expect(model.links).toEqual([{ kind: "pair", main: placed.main, children: [placed.partner] }]);
    // One transaction, so one press of Ctrl+Z takes the whole kit back.
    expect(model.undo()).toBe(true);
    expect(model.actor(placed.main)).toBeNull();
    expect(model.actor(placed.partner)).toBeNull();
    expect(model.links).toEqual([]);
  });

  it("rejects both kit halves in one cell without changing the model", () => {
    const model = modelOf([]);
    const revision = model.revision;
    expect(model.placePair({
      main: request([3, 4, 0], 112),
      partner: request([3, 4, 0], 113),
    })).toBeNull();
    expect(model.revision).toBe(revision);
    expect(model.counts()).toEqual({ added: 0, removed: 0, modified: 0, total: 0 });
    expect(model.links).toEqual([]);
    expect(model.canUndo).toBe(false);
  });

  it.each([
    ["first", "pair main", "pair", "main"],
    ["second", "pair main", "pair", "main"],
    ["first", "pair partner", "pair", "child"],
    ["second", "pair partner", "pair", "child"],
    ["first", "group main", "group", "main"],
    ["second", "group main", "group", "main"],
    ["first", "group child", "group", "child"],
    ["second", "group child", "group", "child"],
  ] as const)("rejects a kit atomically when its %s half would replace a linked %s", (half, _label, kind, member) => {
    let model: EditorModel;
    let linked: { main: number; child: number };
    if (kind === "pair") {
      model = modelOf([]);
      const placed = model.placePair({
        main: request([1, 1, 0], 112),
        partner: request([2, 1, 0], 113),
      });
      if (!placed) throw new Error("the existing pair was not placed");
      linked = { main: placed.main, child: placed.partner };
    } else {
      model = modelOf([grid([1, 1, 0], 137), grid([2, 1, 0], 136)]);
      if (!model.connect(0, [1])) throw new Error("the existing group was not connected");
      linked = { main: 0, child: 1 };
    }

    const targetId = linked[member];
    const target = model.actor(targetId);
    if (!target || target.transform.mode !== 1) throw new Error("the linked target must occupy a cell");
    const emptyCell: Cell = [20, 20, 0];
    const linksBefore = model.links.map((link) => ({ ...link, children: [...link.children] }));
    const countsBefore = model.counts();
    const revisionBefore = model.revision;
    const undoLabelBefore = model.undoLabel;

    expect(model.placePair({
      main: request(half === "first" ? target.transform.cell : emptyCell, 112),
      partner: request(half === "second" ? target.transform.cell : emptyCell, 113),
    })).toBeNull();
    expect(model.occupantAt(emptyCell)).toBeNull();
    expect(model.actor(targetId)).toEqual(target);
    expect(model.links).toEqual(linksBefore);
    expect(model.counts()).toEqual(countsBefore);
    expect(model.revision).toBe(revisionBefore);
    expect(model.undoLabel).toBe(undoLabelBefore);
  });

  it("writes the pair into the plan by actor ID", () => {
    const model = modelOf([]);
    const placed = model.placePair({ main: request([1, 1, 0], 112), partner: request([9, 9, 0], 113) });
    if (!placed) throw new Error("the pair was not placed");
    const plan = model.plan();
    const [main, partner] = [placed.main, placed.partner].map((id) => model.actor(id)?.actorId);
    expect(plan.links).toEqual({ pairs: [[main, partner]], groups: [] });
    expect(plan.added?.map((spec) => spec.actorId)).toEqual([main, partner]);
  });

  it("takes the partner along when either half is deleted", () => {
    const model = modelOf([]);
    const placed = model.placePair({ main: request([1, 1, 0], 112), partner: request([9, 9, 0], 113) });
    if (!placed) throw new Error("the pair was not placed");
    // Deleting only the exit is asked for; deleting the whole kit is what has
    // to happen, because an entrance with nowhere to go is a live actor.
    model.erase([placed.partner]);
    expect(model.actor(placed.main)).toBeNull();
    expect(model.actor(placed.partner)).toBeNull();
    expect(model.links).toEqual([]);
    expect(model.undoLabel).toContain("配对件");
  });

  it("groups a main with children, in the order given", () => {
    const model = modelOf([grid([0, 0, 0], 137), grid([1, 0, 0], 136), grid([2, 0, 0], 136)]);
    expect(model.connect(0, [2, 1])).toBe(true);
    expect(model.links).toEqual([{ kind: "group", main: 0, children: [2, 1] }]);
    // A group member has to be nameable in the file too, so the three source
    // actors -- which carried `Ord` 0 -- are given one.
    expect([0, 1, 2].every((id) => (model.actor(id)?.actorId ?? 0) > 0)).toBe(true);
    const plan = model.plan();
    expect(plan.links?.groups).toEqual([{
      main: model.actor(0)?.actorId,
      children: [model.actor(2)?.actorId, model.actor(1)?.actorId],
    }]);
    // Giving an `Ord` to a source actor is a change to its record, so the plan
    // has to say so -- otherwise the saved links name IDs the file never wrote.
    // Sorted, because the plan lists them in the order they were given IDs --
    // main first, then the children as picked.
    expect([...(plan.edited ?? [])].sort((a, b) => a.index - b.index))
      .toEqual([0, 1, 2].map((id) => ({ index: id, actorId: model.actor(id)?.actorId })));
  });

  it("keeps a group going when a child is deleted, and dissolves it with the main", () => {
    const model = modelOf([grid([0, 0, 0], 137), grid([1, 0, 0], 136), grid([2, 0, 0], 136)]);
    model.connect(0, [1, 2]);
    model.erase([1]);
    // The other 得分区 is untouched -- a shorter group is a legal group.
    expect(model.links).toEqual([{ kind: "group", main: 0, children: [2] }]);
    expect(model.actor(2)).not.toBeNull();
    model.erase([0]);
    // And the surviving child outlives the group: it is an ordinary item.
    expect(model.links).toEqual([]);
    expect(model.actor(2)).not.toBeNull();
  });

  it("moves a child rather than sharing it when it is regrouped", () => {
    const model = modelOf([grid([0, 0, 0], 137), grid([1, 0, 0], 137), grid([2, 0, 0], 136)]);
    model.connect(0, [2]);
    model.connect(1, [2]);
    expect(model.links).toEqual([{ kind: "group", main: 1, children: [2] }]);
  });

  it("detaches without deleting", () => {
    const model = modelOf([grid([0, 0, 0], 137), grid([1, 0, 0], 136)]);
    model.connect(0, [1]);
    expect(model.disconnect([1])).toBe(true);
    expect(model.links).toEqual([]);
    expect(model.actor(0)).not.toBeNull();
    expect(model.actor(1)).not.toBeNull();
    expect(model.undo()).toBe(true);
    expect(model.links).toEqual([{ kind: "group", main: 0, children: [1] }]);
  });

  it("reads the file's maps and drops entries naming actors it does not have", () => {
    const { buffer } = encodeOverlay([
      { id: 0, itemId: 112, actorId: 7, color: null, params: [], transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 } },
      { id: 1, itemId: 113, actorId: 8, color: null, params: [], transform: { mode: 1, cell: [1, 0, 0], rotationIndex: 0 } },
    ]);
    const model = new EditorModel(buffer, GRID, {
      pairs: [[7, 8], [7, 999]],
      groups: [{ main: 8, children: [4242] }],
    });
    expect(model.links).toEqual([{ kind: "pair", main: 0, children: [1] }]);
    // Two dropped: the pair naming 999, and the group child naming 4242.
    expect(model.droppedLinkCount).toBe(2);
    expect(model.linkFor(1)).toEqual({ kind: "pair", main: 0, children: [1] });
  });
});

/**
 * The whole round trip for a 功能套件, through real bytes.
 *
 * `editorModel.test` already closes this loop for ordinary edits; connections
 * need their own pass because they live outside the actor array, and because
 * the only thing joining the two halves is an `Ord` the model invented.
 */
describe("saving connections", () => {
  it("writes a placed kit and a group, and reads them back attached", async () => {
    const source = pack.build({ target: "blank", actors: [block([0, 0, 0], 137), block([1, 0, 0], 136)] }).bytes;
    const compiled = pack.compile(source, "connect");
    const model = new EditorModel(compiled.loadedScene.actors, GRID, (compiled.loadedScene.manifest as SceneManifest).links);

    const placed = model.placePair({
      main: { cell: [4, 4, 0], itemId: 112, rotationIndex: 0, color: null },
      partner: { cell: [8, 8, 0], itemId: 113, rotationIndex: 0, color: null },
    });
    if (!placed) throw new Error("the pair was not placed");
    model.connect(0, [1]);

    const written = pack.build({ target: "edit", sourceBytes: source, plan: model.plan() });
    expect(written.pairCount).toBe(1);
    expect(written.groupCount).toBe(1);

    // Re-compiled rather than re-parsed: this is the path the app takes after a
    // save, so it is what the next edit session would actually be built from.
    const again = pack.compile(written.bytes, "connect");
    const reopened = new EditorModel(again.loadedScene.actors, GRID, (again.loadedScene.manifest as SceneManifest).links);
    expect(reopened.droppedLinkCount).toBe(0);
    const kinds = reopened.links.map((link) => [
      link.kind,
      reopened.actor(link.main)?.itemId,
      link.children.map((child) => reopened.actor(child)?.itemId),
    ]);
    expect(kinds).toEqual([["pair", 112, [113]], ["group", 137, [136]]]);
  });

  it("drops a connection whose partner the same save deleted", async () => {
    const source = pack.build({
      target: "blank",
      actors: [block([0, 0, 0], 137), block([1, 0, 0], 136), block([2, 0, 0], 136)],
    }).bytes;
    const compiled = pack.compile(source, "connect");
    const model = new EditorModel(compiled.loadedScene.actors, GRID, (compiled.loadedScene.manifest as SceneManifest).links);
    model.connect(0, [1, 2]);
    model.erase([2]);

    const written = pack.build({ target: "edit", sourceBytes: source, plan: model.plan() });
    expect(written.groupCount).toBe(1);
    const again = pack.compile(written.bytes, "connect");
    const reopened = new EditorModel(again.loadedScene.actors, GRID, (again.loadedScene.manifest as SceneManifest).links);
    // The group survives with one child, and nothing dangles -- which is what
    // `droppedLinkCount` would report if an ID had been written for an actor
    // the file no longer holds.
    expect(reopened.links).toEqual([{ kind: "group", main: 0, children: [1] }]);
    expect(reopened.droppedLinkCount).toBe(0);
  });
});

describe("duplicating a kit", () => {
  it("copies both halves and connects the copies to each other", () => {
    const model = modelOf([]);
    const placed = model.placePair({
      main: { cell: [1, 1, 0], itemId: 112, rotationIndex: 0, color: null },
      partner: { cell: [5, 5, 0], itemId: 113, rotationIndex: 0, color: null },
    });
    if (!placed) throw new Error("the pair was not placed");
    // Only the entrance is asked for; the exit has to come, or the copy is a
    // portal with nowhere to go.
    const copies = model.duplicate([placed.main], [0, 0, 1]);
    expect(copies).toHaveLength(2);
    expect(model.links).toHaveLength(2);
    const copied = model.linkFor(copies[0]);
    expect(copied).toEqual({ kind: "pair", main: copies[0], children: [copies[1]] });
    // Its own IDs, so the copy is joined to its own exit rather than to the
    // one it was copied from.
    const ords = [...copies, placed.main, placed.partner].map((id) => model.actor(id)?.actorId);
    expect(new Set(ords).size).toBe(4);
  });
});

/**
 * 参数: the gameplay values an item's `CustomProperty` adds after the dye.
 *
 * 可摧毁方块's 血量 and 防御塔's seven are per actor, not per item, so they have
 * to survive a round trip through the file and be editable one actor at a time.
 */
describe("custom parameters", () => {
  it("reads them off the manifest and hands them back to the plan", async () => {
    const source = pack.build({ target: "blank", actors: [
      { transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 }, itemId: 88, color: null, params: [500] },
      { transform: { mode: 1, cell: [1, 0, 0], rotationIndex: 0 }, itemId: 1, color: [1, 2, 3] },
    ] }).bytes;
    const compiled = pack.compile(source, "params");
    const manifest = compiled.loadedScene.manifest as SceneManifest;
    // Sparse: only the actor that has any is listed at all.
    expect(manifest.customParams).toEqual([{ index: 0, values: [500] }]);

    const model = new EditorModel(compiled.loadedScene.actors, GRID, manifest.links, manifest.customParams);
    expect(model.actor(0)?.params).toEqual([500]);
    expect(model.actor(1)?.params).toEqual([]);
    // Nothing touched, so nothing to say about it.
    expect(model.plan().edited).toEqual([]);
  });

  it("edits one actor's without disturbing its dye or its neighbour", async () => {
    const source = pack.build({ target: "blank", actors: [
      { transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 }, itemId: 88, color: [10, 20, 30], params: [200] },
      { transform: { mode: 1, cell: [1, 0, 0], rotationIndex: 0 }, itemId: 88, color: [10, 20, 30], params: [200] },
    ] }).bytes;
    const compiled = pack.compile(source, "params");
    const manifest = compiled.loadedScene.manifest as SceneManifest;
    const model = new EditorModel(compiled.loadedScene.actors, GRID, manifest.links, manifest.customParams);

    expect(model.setParams([0], [4000])).toBe(true);
    expect(model.plan().edited).toEqual([{ index: 0, params: [4000] }]);

    const edited = pack.build({ target: "edit", sourceBytes: source, plan: model.plan() });
    const again = pack.compile(edited.bytes, "params");
    const reread = again.loadedScene.manifest as SceneManifest;
    expect(reread.customParams).toEqual([{ index: 0, values: [4000] }, { index: 1, values: [200] }]);
    // The dye is what it was: setting a parameter must not round-trip a colour
    // through a byte, and must not reach the actor next door.
    const reopened = new EditorModel(again.loadedScene.actors, GRID, reread.links, reread.customParams);
    expect(reopened.actor(0)?.color).toEqual([10, 20, 30]);
    expect(reopened.actor(1)?.params).toEqual([200]);
  });

  it("costs no undo step when the values do not move", async () => {
    const model = modelOf([{ itemId: 88, actorId: 0, color: null, params: [200], transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 } }]);
    expect(model.setParams([0], [200])).toBe(false);
    expect(model.dirty).toBe(false);
    expect(model.setParams([0], [300])).toBe(true);
    expect(model.undo()).toBe(true);
    expect(model.actor(0)?.params).toEqual([200]);
  });

  it("sets a whole selection at once", () => {
    const model = modelOf([
      { itemId: 88, actorId: 0, color: null, params: [200], transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 } },
      { itemId: 88, actorId: 0, color: null, params: [50], transform: { mode: 1, cell: [1, 0, 0], rotationIndex: 0 } },
    ]);
    expect(model.setParams([0, 1], [1234])).toBe(true);
    expect([0, 1].map((id) => model.actor(id)?.params)).toEqual([[1234], [1234]]);
  });

  it("carries them through a copy", () => {
    const model = modelOf([{ itemId: 88, actorId: 0, color: null, params: [777], transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 } }]);
    const copies = model.duplicate([0], [0, 0, 1]);
    expect(model.actor(copies[0])?.params).toEqual([777]);
  });
});
