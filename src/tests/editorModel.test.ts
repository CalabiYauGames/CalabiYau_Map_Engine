// @vitest-environment node
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { readActorRecord } from "../data/ActorRecordReader";
import type { SceneManifest } from "../api/contracts";
import type { ActorSpec } from "../data/compileInWorker";
import { actorFromRecord, mirrorSlopeHorizontalTransform, transformsEqual, type EditorActor } from "../editor/actors";
import type { Cell } from "../editor/cells";
import { quaternionFromAxisAngle, ueRotationToQuaternion } from "../editor/transform";
import { EditorModel, SourceActors } from "../editor/model";
import { encodeOverlay } from "../editor/overlay";
import type { RegionSelection } from "../editor/regionSelection";
import { loadWasmPack, type WasmPack } from "./wasmPackHarness";

const GRID = { x: 128, y: 128, z: 128 };
const PACK = resolve(dirname(fileURLToPath(import.meta.url)), "../generated/ugc.pack");

let pack: WasmPack;

beforeAll(async () => {
  pack = await loadWasmPack(PACK);
});

/** The plan always carries a link set, even when nothing is connected. */
const NO_LINKS = { pairs: [], groups: [] };

function block(cell: Cell, itemId = 1, color: [number, number, number] | null = [1, 1, 1]): ActorSpec {
  return { transform: { mode: 1, cell, rotationIndex: 0 }, itemId, color };
}

/**
 * A model over actors described directly, without a file.
 *
 * The overlay encoder writes the same `UGCA/3` the compiler does, so it doubles
 * as the fixture builder here -- which keeps most of these cases from paying
 * for an AES round trip they are not testing.
 */
function modelOf(actors: Omit<EditorActor, "id">[], paintableItemIds: readonly number[] | null = null): EditorModel {
  const { buffer } = encodeOverlay(actors.map((actor, id) => ({ ...actor, id })));
  // `UGCA/3` has no room for the custom tail, so it goes in the way the real
  // manifest carries it rather than being silently dropped by the fixture.
  const customParams = actors
    .map((actor, index) => ({ index, values: [...actor.params] }))
    .filter((entry) => entry.values.length > 0);
  return new EditorModel(buffer, GRID, undefined, customParams, paintableItemIds);
}

const NATIVE_MODES = new Map<number, 1 | 2 | 3>([[1, 1], [5, 3], [7, 2], [63, 3], [121, 1]]);

function grid(cell: Cell, itemId = 1, color: [number, number, number] | null = [1, 1, 1]): Omit<EditorActor, "id"> {
  return { itemId, actorId: 0, color, params: [], transform: { mode: 1, cell, rotationIndex: 0 } };
}

describe("raw linear dye edits", () => {
  it("preserves float32 precision, negative values and values over one through undo and redo", () => {
    const original: [number, number, number] = [-2, Math.fround(0.1234567), 100];
    const model = modelOf([grid([0, 0, 0], 1, original)]);
    const next: [number, number, number] = [1e6, -0.1, 0.02];
    const stored = next.map(Math.fround);
    expect(model.paint([0], next)).toBe(true);
    expect(model.actor(0)?.color).toEqual(stored);
    expect(model.plan().edited).toEqual([{ index: 0, color: stored }]);
    model.undo();
    expect(model.actor(0)?.color).toEqual(original);
    model.redo();
    expect(model.actor(0)?.color).toEqual(stored);
  });

  it("rejects overflowing and non-finite paint before creating history", () => {
    const model = modelOf([grid([0, 0, 0])]);
    for (const value of [Infinity, NaN, 3.5e38]) {
      expect(() => model.paint([0], [value, 0, 1])).toThrow("finite float32");
    }
    expect(model.dirty).toBe(false);
    expect(model.actor(0)?.color).toEqual([1, 1, 1]);
  });
});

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

  it("enumerates every live record even when compact blocks overlap", () => {
    const model = modelOf([grid([3, 3, 3]), grid([3, 3, 3], 121)]);

    expect(model.actors().map((actor) => [actor.id, actor.itemId])).toEqual([
      [0, 1],
      [1, 121],
    ]);
  });
});

describe("editing", () => {
  it("keeps outliner structure stable during transform and paint, including undo", () => {
    const model = modelOf([grid([0, 0, 0])]);
    const revision = model.structureRevision;
    model.transaction("move", (draft) => {
      const actor = draft.get(0)!;
      draft.set(0, { ...actor, transform: { mode: 1, cell: [1, 0, 0], rotationIndex: 0 } });
    });
    model.transaction("paint", (draft) => {
      const actor = draft.get(0)!;
      draft.set(0, { ...actor, color: [10, 20, 30] });
    });
    expect(model.structureRevision).toBe(revision);
    model.undo();
    model.undo();
    expect(model.structureRevision).toBe(revision);
    model.transaction("type", (draft) => draft.set(0, { ...draft.get(0)!, itemId: 121 }));
    expect(model.structureRevision).toBeGreaterThan(revision);
    const changed = model.structureRevision;
    model.undo();
    expect(model.structureRevision).toBeGreaterThan(changed);
  });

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

  it("omits authoring projections consistently from every part of a plan", () => {
    const model = modelOf([grid([0, 0, 0]), grid([1, 0, 0])]);
    model.paint([0], [10, 20, 30]);
    model.erase([1]);
    const pair = model.placePair({
      main: { cell: [2, 0, 0], itemId: 112, rotationIndex: 0, color: null },
      partner: { cell: [3, 0, 0], itemId: 113, rotationIndex: 0, color: null },
    });
    if (!pair) throw new Error("the projected pair was not placed");
    const ordinary = model.place({ cell: [4, 0, 0], itemId: 1, rotationIndex: 0, color: null });
    if (ordinary === null) throw new Error("the ordinary actor was not placed");

    const unfiltered = model.plan();
    expect(unfiltered.deleted).toEqual([1]);
    expect(unfiltered.edited).toEqual([{ index: 0, color: [10, 20, 30] }]);
    expect(unfiltered.added).toHaveLength(3);
    expect(unfiltered.links?.pairs).toHaveLength(1);

    const filtered = model.plan(undefined, new Set([0, 1, pair.main]));
    expect(filtered.deleted).toEqual([]);
    expect(filtered.edited).toEqual([]);
    expect(filtered.added?.map((actor) => actor.actorId)).toEqual([
      model.actor(pair.partner)?.actorId,
      model.actor(ordinary)?.actorId,
    ]);
    expect(filtered.links).toEqual(NO_LINKS);
  });

  it("names only what changed when it edits a source actor", () => {
    const model = modelOf([grid([0, 0, 0], 1, [1, 1, 1]), grid([1, 0, 0])]);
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

  it("does not clamp an untouched transform while editing another field", () => {
    const { buffer } = encodeOverlay([{
      id: 0,
      itemId: 7,
      actorId: 0,
      color: [1, 1, 1] as [number, number, number],
      params: [100],
      transform: {
        mode: 2 as const,
        location: [50, 50, 20_000] as [number, number, number],
        scale: [1.25, 2.5, 0.75] as [number, number, number],
        rotation: [10, 20, 30] as [number, number, number],
      },
    }]);
    const model = new EditorModel(buffer, GRID, undefined, [{ index: 0, values: [100] }], null, NATIVE_MODES);

    expect(model.paint([0], [10, 20, 30])).toBe(true);
    expect(model.setParams([0], [200])).toBe(true);
    expect(model.plan().edited).toEqual([{ index: 0, color: [10, 20, 30], params: [200] }]);
    expect(model.actor(0)?.transform).toEqual({
      mode: 2,
      location: [50, 50, 20_000],
      scale: [1.25, 2.5, 0.75],
      rotation: [10, 20, 30],
    });
  });

  it("paints only items the cooked catalog marks as colorable", () => {
    const model = modelOf([
      grid([0, 0, 0], 1, [1, 1, 1]),
      grid([1, 0, 0], 10, [1, 1, 1]),
    ], [1]);

    expect(model.paint([0, 1], [55, 12, 255])).toBe(true);
    expect(model.actor(0)?.color).toEqual([55, 12, 255]);
    expect(model.actor(1)?.color).toEqual([1, 1, 1]);
    expect(model.plan().edited).toEqual([{ index: 0, color: [55, 12, 255] }]);
  });

  it("keeps an unavailable catalog permissive but makes a known fixed item a no-op", () => {
    const compatible = modelOf([grid([0, 0, 0], 10)]);
    expect(compatible.paint([0], [1, 2, 3])).toBe(true);

    const catalogued = modelOf([grid([0, 0, 0], 10)], [1]);
    expect(catalogued.paint([0], [1, 2, 3])).toBe(false);
    expect(catalogued.dirty).toBe(false);
    expect(catalogued.plan().edited).toEqual([]);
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

  it("atomically rejects a move into an unselected compact actor", () => {
    const model = modelOf([grid([4, 4, 4]), grid([5, 4, 4]), grid([6, 4, 4])]);
    model.select([0, 1]);
    model.drainDelta();
    const revision = model.revision;
    const historyBytes = model.historyBytes;
    const undoLabel = model.undoLabel;

    expect(model.move([0, 1], [1, 0, 0])).toBe(false);
    expect(model.revision).toBe(revision);
    expect(model.historyBytes).toBe(historyBytes);
    expect(model.undoLabel).toBe(undoLabel);
    expect(model.drainDelta()).toBeNull();
    expect(model.selection).toEqual([0, 1]);
    expect([4, 5, 6].map((x) => model.occupantAt([x, 4, 4]))).toEqual([0, 1, 2]);
    expect([0, 1, 2].map((id) => model.actor(id)?.transform)).toEqual([
      { mode: 1, cell: [4, 4, 4], rotationIndex: 0 },
      { mode: 1, cell: [5, 4, 4], rotationIndex: 0 },
      { mode: 1, cell: [6, 4, 4], rotationIndex: 0 },
    ]);

    expect(model.move([0, 1], [-1, 0, 0])).toBe(true);
    expect([3, 4, 6].map((x) => model.occupantAt([x, 4, 4]))).toEqual([0, 1, 2]);
  });

  it("requires callers to make compact step quantisation explicit", () => {
    const model = modelOf([grid([4, 4, 4]), grid([5, 4, 4])]);

    expect(model.move([0], [-0.5, 0, 0])).toBe(false);
    expect(model.actor(0)?.transform).toEqual({ mode: 1, cell: [4, 4, 4], rotationIndex: 0 });

    expect(model.move([0], [-1, 0, 0])).toBe(true);
    expect(model.actor(0)?.transform).toEqual({ mode: 1, cell: [3, 4, 4], rotationIndex: 0 });
    // An explicit whole-cell target is still checked against occupancy.
    expect(model.move([0], [2, 0, 0])).toBe(false);
    expect(model.actor(0)?.transform).toEqual({ mode: 1, cell: [3, 4, 4], rotationIndex: 0 });
    expect(model.move([0], [1, 0, 0])).toBe(true);
    expect(model.actor(0)?.transform).toEqual({ mode: 1, cell: [4, 4, 4], rotationIndex: 0 });
    expect(model.occupantAt([5, 4, 4])).toBe(1);
  });

  it("keeps hundredth-cell movement exact when every selected transform is free", () => {
    const model = modelOf([
      { ...grid([10, 10, 1], 7), transform: { mode: 2, location: [1050, 1050, 100], scale: [1, 2, 3], rotation: [10, 20, 30] } },
      { ...grid([20, 20, 2], 63), transform: { mode: 3, location: [2050, 2050, 200], scale: [2, 3, 4] } },
    ]);

    expect(model.move([0, 1], [0.29, -1.25, 0.01])).toBe(true);
    expect(model.actor(0)?.transform).toEqual({
      mode: 2,
      location: [1079, 925, 101],
      scale: [1, 2, 3],
      rotation: [10, 20, 30],
    });
    expect(model.actor(1)?.transform).toEqual({
      mode: 3,
      location: [2079, 1925, 201],
      scale: [2, 3, 4],
    });
  });

  it("uses one persistable shared delta for a mixed compact/free selection", () => {
    const model = modelOf([
      { ...grid([10, 10, 1], 7), transform: { mode: 2, location: [1050, 1050, 100], scale: [1, 2, 3], rotation: [10, 20, 30] } },
      grid([30, 30, 3]),
    ]);

    // Every sub-half-cell component quantizes to zero, so neither actor drifts.
    expect(model.move([0, 1], [0.29, 0.01, 0.49])).toBe(false);
    expect(model.actor(0)?.transform).toMatchObject({ location: [1050, 1050, 100] });
    expect(model.actor(1)?.transform).toEqual({ mode: 1, cell: [30, 30, 3], rotationIndex: 0 });

    expect(model.move([0, 1], [0.29, -1.25, 0.01])).toBe(false);
    expect(model.move([0, 1], [0, -1, 0])).toBe(true);
    expect(model.actor(0)?.transform).toMatchObject({ location: [1050, 950, 100] });
    expect(model.actor(1)?.transform).toEqual({ mode: 1, cell: [30, 29, 3], rotationIndex: 0 });
  });

  it("uses exact free-record anchors for shared movement at map edges", () => {
    const actorAt = (location: [number, number, number]): Omit<EditorActor, "id"> => ({
      ...grid([0, 0, 0], 7),
      transform: { mode: 2, location, scale: [1, 1, 1], rotation: [0, 0, 0] },
    });
    const legal = modelOf([
      actorAt([12750, 50, 12700]),
      actorAt([12650, 150, 12600]),
    ]);

    expect(legal.move([0, 1], [0.25, -0.25, 0.25])).toBe(true);
    expect(legal.actor(0)?.transform).toMatchObject({ location: [12775, 25, 12725] });
    expect(legal.actor(1)?.transform).toMatchObject({ location: [12675, 125, 12625] });

    const clamped = modelOf([
      actorAt([12750, 50, 12700]),
      actorAt([12650, 150, 12600]),
    ]);
    expect(clamped.move([0, 1], [0.51, -0.51, 0.51])).toBe(true);
    expect(clamped.actor(0)?.transform).toMatchObject({ location: [12799, 0, 12749] });
    expect(clamped.actor(1)?.transform).toMatchObject({ location: [12699, 100, 12649] });
  });

  it("keeps an adjacent selection rigid when it reaches the map boundary", () => {
    const model = modelOf([grid([126, 4, 4]), grid([127, 4, 4])]);
    model.select([0, 1]);
    model.drainDelta();
    const revision = model.revision;
    const historyBytes = model.historyBytes;

    expect(model.move([0, 1], [1, 0, 0])).toBe(false);
    expect(model.revision).toBe(revision);
    expect(model.historyBytes).toBe(historyBytes);
    expect(model.drainDelta()).toBeNull();
    expect(model.occupantAt([126, 4, 4])).toBe(0);
    expect(model.occupantAt([127, 4, 4])).toBe(1);

    expect(model.move([0, 1], [-1, 0, 0])).toBe(true);
    expect(model.actor(0)?.transform).toEqual({ mode: 1, cell: [125, 4, 4], rotationIndex: 0 });
    expect(model.actor(1)?.transform).toEqual({ mode: 1, cell: [126, 4, 4], rotationIndex: 0 });
    expect(model.occupantAt([125, 4, 4])).toBe(0);
    expect(model.occupantAt([126, 4, 4])).toBe(1);
    expect(model.occupantAt([127, 4, 4])).toBeNull();
  });

  it("moves an adjacent chain in both directions independent of duplicate ids", () => {
    const model = modelOf([grid([10, 4, 4]), grid([11, 4, 4]), grid([12, 4, 4])]);
    const chain = [0, 1, 1, 2, 0];

    expect(model.move(chain, [1, 0, 0])).toBe(true);
    expect([11, 12, 13].map((x) => model.occupantAt([x, 4, 4]))).toEqual([0, 1, 2]);
    expect(model.undoLabel).toBe("移动 3 个");

    expect(model.move(chain, [-1, 0, 0])).toBe(true);
    expect([10, 11, 12].map((x) => model.occupantAt([x, 4, 4]))).toEqual([0, 1, 2]);
    expect(model.plan().edited).toEqual([]);
  });

  it("keeps move-to collision failures atomic and accepts the next free target", () => {
    const model = modelOf([grid([4, 4, 4]), grid([5, 4, 4])]);
    const revision = model.revision;

    expect(model.moveTo(0, [5, 4, 4])).toBe(false);
    expect(model.revision).toBe(revision);
    expect(model.occupantAt([4, 4, 4])).toBe(0);
    expect(model.occupantAt([5, 4, 4])).toBe(1);
    expect(model.drainDelta()).toBeNull();

    expect(model.moveTo(0, [3, 4, 4])).toBe(true);
    expect(model.occupantAt([3, 4, 4])).toBe(0);
    expect(model.occupantAt([4, 4, 4])).toBeNull();
    expect(model.occupantAt([5, 4, 4])).toBe(1);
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

  it("uses a caller label for one undoable bulk deletion", () => {
    const model = modelOf([grid([0, 0, 0]), grid([1, 0, 0])]);

    expect(model.erase([0, 1], "模型壳化：删除 2 个")).toBe(true);
    expect(model.undoLabel).toBe("模型壳化：删除 2 个");
    expect(model.undo()).toBe(true);
    expect(model.actors()).toHaveLength(2);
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
  it("records selection changes without making map content dirty", () => {
    const model = modelOf([grid([0, 0, 0]), grid([1, 0, 0])]);

    model.select([0]);
    expect(model.undoLabel).toBe("选择 1 个");
    expect(model.dirty).toBe(false);

    model.select([1], "add");
    expect(model.selection).toEqual([0, 1]);
    expect(model.undoLabel).toBe("追加选择 2 个");
    expect(model.undo()).toBe(true);
    expect(model.selection).toEqual([0]);
    expect(model.redo()).toBe(true);
    expect(model.selection).toEqual([0, 1]);

    model.clearSelection();
    expect(model.undoLabel).toBe("清除选择");
    expect(model.dirty).toBe(false);
    expect(model.undo()).toBe(true);
    expect(model.selection).toEqual([0, 1]);
  });

  it("restores a created and adjusted region, including its armed face", () => {
    const model = modelOf([]);
    const first: RegionSelection = {
      box: { min: [1, 2, 3], max: [4, 5, 3] },
      face: null,
    };
    const adjusted: RegionSelection = {
      box: { min: [1, 2, 3], max: [4, 5, 8] },
      face: { axis: 2, side: 1 },
    };

    expect(model.setRegionSelection(first)).toBe(true);
    expect(model.undoLabel).toBe("创建区域选择");
    expect(model.setRegionSelection(adjusted)).toBe(true);
    expect(model.undoLabel).toBe("调整区域选择");
    expect(model.historyTimeline).toHaveLength(3);
    expect(model.dirty).toBe(false);

    expect(model.undo()).toBe(true);
    expect(model.regionSelection).toEqual(first);
    expect(model.redo()).toBe(true);
    expect(model.regionSelection).toEqual(adjusted);
    expect(model.jumpHistory(0)).toBe(true);
    expect(model.regionSelection).toBeNull();
    expect(model.jumpHistory(2)).toBe(true);
    expect(model.regionSelection).toEqual(adjusted);
  });

  it("does not record an unchanged region or discard its redo branch", () => {
    const model = modelOf([]);
    const first: RegionSelection = {
      box: { min: [1, 1, 1], max: [2, 2, 2] },
      face: { axis: 0, side: 0 },
    };
    const adjusted: RegionSelection = {
      box: { min: [0, 1, 1], max: [2, 2, 2] },
      face: { axis: 0, side: 0 },
    };
    model.setRegionSelection(first);
    model.setRegionSelection(adjusted);
    model.undo();
    const timelineLength = model.historyTimeline.length;

    expect(model.setRegionSelection({
      box: { min: [...first.box.min], max: [...first.box.max] },
      face: first.face === null ? null : { ...first.face },
    })).toBe(false);
    expect(model.historyTimeline).toHaveLength(timelineLength);
    expect(model.canRedo).toBe(true);
  });

  it("switches atomically between actor ids and a region selection", () => {
    const model = modelOf([grid([0, 0, 0]), grid([1, 0, 0])]);
    const region: RegionSelection = {
      box: { min: [3, 3, 3], max: [6, 6, 6] },
      face: { axis: 1, side: 1 },
    };
    model.select([0]);
    model.setRegionSelection(region);

    expect(model.selection).toEqual([]);
    expect(model.regionSelection).toEqual(region);
    expect(model.undo()).toBe(true);
    expect(model.selection).toEqual([0]);
    expect(model.regionSelection).toBeNull();
    expect(model.redo()).toBe(true);
    expect(model.selection).toEqual([]);
    expect(model.regionSelection).toEqual(region);

    model.select([1]);
    expect(model.selection).toEqual([1]);
    expect(model.regionSelection).toBeNull();
    expect(model.undo()).toBe(true);
    expect(model.selection).toEqual([]);
    expect(model.regionSelection).toEqual(region);
  });

  it("keeps duplicate creation and its resulting selection in one history entry", () => {
    const model = modelOf([grid([0, 0, 0])]);
    model.select([0]);
    const copies = model.duplicate([0], [0, 0, 1]);

    expect(model.undoLabel).toBe("复制 1 个");
    expect(model.selection).toEqual(copies);
    expect(model.undo()).toBe(true);
    expect(model.selection).toEqual([0]);
    expect(model.actor(copies[0])).toBeNull();
  });

  it("groups a region-style selection into one history entry", () => {
    const model = modelOf([grid([0, 0, 0]), grid([1, 0, 0])]);
    model.beginGroup("区域选择");
    model.select([0, 1]);
    expect(model.canUndo).toBe(false);
    model.endGroup();

    expect(model.undoLabel).toBe("区域选择");
    expect(model.undo()).toBe(true);
    expect(model.selection).toEqual([]);
  });

  it("restores a region when a grouped region action selects actors", () => {
    const model = modelOf([grid([0, 0, 0]), grid([1, 0, 0])]);
    const region: RegionSelection = {
      box: { min: [0, 0, 0], max: [1, 0, 0] },
      face: { axis: 1, side: 0 },
    };
    model.setRegionSelection(region);
    model.beginGroup("区域选择");
    model.select([0, 1]);
    model.endGroup();

    expect(model.historyTimeline).toHaveLength(3);
    expect(model.selection).toEqual([0, 1]);
    expect(model.regionSelection).toBeNull();
    expect(model.undo()).toBe(true);
    expect(model.selection).toEqual([]);
    expect(model.regionSelection).toEqual(region);
  });

  it("keeps a selection-only group clean when its content edits cancel out", () => {
    const model = modelOf([grid([0, 0, 0])]);
    model.beginGroup("往返移动并选择");
    model.move([0], [1, 0, 0]);
    model.move([0], [-1, 0, 0]);
    model.select([0]);
    model.endGroup();

    expect(model.dirty).toBe(false);
    expect(model.undo()).toBe(true);
    expect(model.selection).toEqual([]);
    expect(model.dirty).toBe(false);
    expect(model.redo()).toBe(true);
    expect(model.selection).toEqual([0]);
    expect(model.dirty).toBe(false);
  });

  it("takes back each kind of change exactly", () => {
    const model = modelOf([grid([0, 0, 0], 1, [1, 1, 1])]);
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
    model.paint([0], [0.5, 0.5, 0.5]);
    expect(model.canRedo).toBe(false);
  });

  it("discards only the alternate redo branch without moving current content", () => {
    const model = modelOf([grid([0, 0, 0])]);
    model.move([0], [1, 0, 0]);
    model.move([0], [1, 0, 0]);
    expect(model.undo()).toBe(true);
    expect(model.actor(0)?.transform).toEqual({ mode: 1, cell: [1, 0, 0], rotationIndex: 0 });
    expect(model.historyCursor).toBe(1);
    expect(model.historyTimeline).toHaveLength(3);
    expect(model.canUndo).toBe(true);
    expect(model.canRedo).toBe(true);

    const revision = model.revision;
    const contentRevision = model.contentRevision;
    model.discardRedo();

    expect(model.actor(0)?.transform).toEqual({ mode: 1, cell: [1, 0, 0], rotationIndex: 0 });
    expect(model.revision).toBe(revision);
    expect(model.contentRevision).toBe(contentRevision);
    expect(model.historyCursor).toBe(1);
    expect(model.historyTimeline).toHaveLength(2);
    expect(model.canUndo).toBe(true);
    expect(model.canRedo).toBe(false);
    expect(model.redo()).toBe(false);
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

describe("source actor indexing", () => {
  it("retains only requested Ords while still indexing every actor and the maximum Ord", () => {
    const { buffer } = encodeOverlay([
      { id: 0, ...grid([0, 0, 0]), actorId: 7 },
      { id: 1, ...grid([1, 0, 0]), actorId: 7 },
      { id: 2, ...grid([2, 0, 0]), actorId: 9_000 },
    ]);
    const source = new SourceActors(buffer);

    const linked = source.index(new Set([7, 404]));
    expect([...linked.byActorId]).toEqual([[7, 0]]);
    expect(linked.maxActorId).toBe(9_000);
    expect(linked.cells.get([2, 0, 0])).toBe(2);

    const unlinked = source.index(new Set());
    expect(unlinked.byActorId.size).toBe(0);
    expect(unlinked.maxActorId).toBe(9_000);
    expect(unlinked.cells.size).toBe(3);
  });
});

describe("autosave checkpoints", () => {
  it("marks content clean without changing selection, undo history, or render revision", () => {
    const model = modelOf([grid([0, 0, 0])]);
    model.move([0], [1, 0, 0]);
    model.select([0]);
    const checkpoint = model.contentRevision;
    const renderRevision = model.revision;

    expect(model.dirty).toBe(true);
    expect(model.markSaved(checkpoint)).toBe(true);
    expect(model.dirty).toBe(false);
    expect(model.revision).toBe(renderRevision);
    expect(model.canUndo).toBe(true);
    expect(model.selection).toEqual([0]);

    model.clearSelection();
    expect(model.contentRevision).toBe(checkpoint);
    expect(model.dirty).toBe(false);
    expect(model.selection).toEqual([]);
    expect(model.canUndo).toBe(true);
  });

  it("restores a checkpoint made after a grouped gesture through undo and redo", () => {
    const model = modelOf([grid([0, 0, 0])]);
    model.beginGroup("连续移动");
    model.move([0], [1, 0, 0]);
    model.move([0], [0, 1, 0]);
    model.endGroup();
    const checkpoint = model.contentRevision;

    model.markSaved(checkpoint);
    expect(model.dirty).toBe(false);
    expect(model.undo()).toBe(true);
    expect(model.dirty).toBe(true);
    expect(model.redo()).toBe(true);
    expect(model.contentRevision).toBe(checkpoint);
    expect(model.dirty).toBe(false);
  });

  it("maintains counts without rescanning growing source overrides", () => {
    const model = modelOf(Array.from({ length: 256 }, (_, id) => grid([id, 0, 0])));
    const ids = Array.from({ length: 256 }, (_, id) => id);
    expect(model.paint(ids, [1, 2, 3])).toBe(true);
    expect(model.counts()).toEqual({ added: 0, removed: 0, modified: 256, total: 256 });

    const sourceAt = vi.spyOn(model.source, "at");
    for (let index = 0; index < 1_000; index += 1) {
      expect(model.counts().modified).toBe(256);
      expect(model.dirty).toBe(true);
    }
    expect(sourceAt).not.toHaveBeenCalled();

    expect(model.erase(ids.slice(0, 64))).toBe(true);
    expect(model.counts()).toEqual({ added: 0, removed: 64, modified: 192, total: 192 });
    expect(model.undo()).toBe(true);
    expect(model.counts()).toEqual({ added: 0, removed: 0, modified: 256, total: 256 });
    expect(model.undo()).toBe(true);
    expect(model.counts()).toEqual({ added: 0, removed: 0, modified: 0, total: 256 });
    expect(model.redo()).toBe(true);
    expect(model.counts()).toEqual({ added: 0, removed: 0, modified: 256, total: 256 });
  });

  it("keeps edits made after an in-flight snapshot dirty", () => {
    const model = modelOf([grid([0, 0, 0])]);
    model.move([0], [1, 0, 0]);
    const inFlight = model.contentRevision;
    model.move([0], [0, 1, 0]);

    model.markSaved(inFlight);
    expect(model.dirty).toBe(true);
    expect(model.actor(0)?.transform).toEqual({ mode: 1, cell: [1, 1, 0], rotationIndex: 0 });

    expect(model.undo()).toBe(true);
    expect(model.dirty).toBe(false);
    expect(model.actor(0)?.transform).toEqual({ mode: 1, cell: [1, 0, 0], rotationIndex: 0 });

    expect(model.redo()).toBe(true);
    expect(model.dirty).toBe(true);
  });

  it("includes staged header values in the saved checkpoint", () => {
    const model = modelOf([grid([0, 0, 0])]);
    model.setHeader({ mapSize: 3, skyLevelNameIndex: 2 });
    const checkpoint = model.contentRevision;

    model.markSaved(checkpoint);
    expect(model.dirty).toBe(false);

    model.setHeader({ mapSize: 3, skyLevelNameIndex: 1 });
    expect(model.dirty).toBe(true);
    model.setHeader({ mapSize: 3, skyLevelNameIndex: 2 });
    expect(model.dirty).toBe(false);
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
  it("uses the item's native mode when an artificial record is transformed", () => {
    const source = pack.build({ target: "blank", actors: [
      { transform: { mode: 2, location: [150, 250, 300], scale: [4, 5, 6], rotation: [10, 40, 20] }, itemId: 1, color: null },
      { transform: { mode: 1, cell: [4, 5, 6], rotationIndex: 1 }, itemId: 7, color: null },
      { transform: { mode: 2, location: [750, 850, 900], scale: [2.9, 7.8, 300], rotation: [0, 90, 0] }, itemId: 63, color: null },
    ] }).bytes;
    const compiled = pack.compile(source, "artificial modes");
    const model = new EditorModel(compiled.loadedScene.actors, GRID, undefined, undefined, null, NATIVE_MODES);

    expect(model.rescale([0], [2, 2, 2])).toBe(false);
    expect(model.actor(0)?.transform.mode).toBe(2);

    expect(model.rescale([1], [2, 3, 4])).toBe(true);
    expect(model.actor(1)?.transform).toMatchObject({ mode: 2, scale: [3, 2, 4], rotation: [0, 90, 0] });

    expect(model.rotate([2], 1)).toBe(false);
    expect(model.replaceTransform(2, model.actor(2)!.transform)).toBe(true);
    expect(model.actor(2)?.transform).toEqual({ mode: 3, location: [750, 850, 900], scale: [2, 7, 255] });
  });

  it("saves repeated world-axis shrinkage of rotated slopes with undo and redo", () => {
    const source = pack.build({ target: "blank", actors: [5000, 5200].map((y) => ({
      itemId: 7,
      color: null,
      transform: {
        mode: 2 as const,
        location: [5050, y, 300] as [number, number, number],
        scale: [1, 0.0125, 0.0125] as [number, number, number],
        rotation: [0, 90, 0] as [number, number, number],
      },
    })) }).bytes;
    const compiled = pack.compile(source, "thin rotated slopes");
    const model = new EditorModel(compiled.loadedScene.actors, GRID, undefined, undefined, null, NATIVE_MODES);

    expect(model.rescale([0, 1], [1, 0.5, 1])).toBe(true);
    const first = model.savedActors();
    expect(model.rescale([0, 1], [1, 0.5, 1])).toBe(true);
    const final = model.savedActors();
    final.forEach((actor, index) => {
      const transform = actor.transform;
      expect(transform).toMatchObject({
        mode: 2,
        location: [5050, index === 0 ? 5075 : 5125, 300],
        rotation: [0, 90, 0],
      });
      if (transform.mode !== 2) throw new Error("slope changed persistence mode");
      transform.scale.forEach((value, axis) =>
        expect(value).toBeCloseTo([0.25, 0.0125, 0.0125][axis], 7));
    });
    model.undo();
    expect(model.savedActors()).toEqual(first);
    model.redo();
    expect(model.savedActors()).toEqual(final);

    const written = pack.build({ target: "edit", sourceBytes: source, plan: model.plan() });
    const reopened = pack.compile(written.bytes, "shrunk rotated slopes");
    final.forEach((expected, index) => {
      const actual = actorFromRecord(readActorRecord(reopened.loadedScene.actors, index));
      const actualTransform = actual.transform;
      const expectedTransform = expected.transform;
      expect(actual.itemId).toBe(7);
      expect(actualTransform.mode).toBe(2);
      if (actualTransform.mode !== 2 || expectedTransform.mode !== 2) throw new Error("slope changed persistence mode");
      for (const field of ["location", "scale", "rotation"] as const) {
        actualTransform[field].forEach((value, axis) =>
          expect(value).toBeCloseTo(expectedTransform[field][axis], 5));
      }
    });
  });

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
    model.paint([1], [1e6, -0.1, 0.02]);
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

  it("preserves native non-finite parameter tails through editor movement and undo", () => {
    const actor: ActorSpec = {
      ...block([0, 0, 0], 1, null),
      rawParamBits: [0x8000_0000, 0x3eaa_aaab, 0x4b80_0001, 0x8000_0000, 0x7fc0_1234, 0xff80_0000],
    };
    const source = pack.build({ target: "blank", actors: [actor] }).bytes;
    const compiled = pack.compile(source, "native parameter tail");
    const manifest = compiled.loadedScene.manifest;
    const model = new EditorModel(compiled.loadedScene.actors, GRID, manifest.links, manifest.customParams);
    const transform = { mode: 1 as const, cell: [1, 2, 3] as Cell, rotationIndex: 0 };

    expect(model.move([0], [1, 2, 3])).toBe(true);
    const written = pack.build({ target: "edit", sourceBytes: source, plan: model.plan() });
    expect(model.plan().edited).toEqual([{ index: 0, transform }]);
    const expected = pack.build({ target: "blank", actors: [{ ...actor, transform }] });
    expect(written.bytes).toEqual(expected.bytes);

    model.undo();
    expect(model.dirty).toBe(false);
    expect(model.plan().edited).toEqual([]);
    expect(pack.build({ target: "edit", sourceBytes: source, plan: model.plan() }).bytes).toEqual(source);
    model.redo();
    expect(pack.build({ target: "edit", sourceBytes: source, plan: model.plan() }).bytes).toEqual(expected.bytes);
  });

  it("round-trips edited mode-2 and mode-3 transform fields", () => {
    const source = pack.build({ target: "blank", actors: [
      { transform: { mode: 2, location: [10, 20, 30], scale: [1, 1, 1], rotation: [0, 0, 0] }, itemId: 7, color: null },
      { transform: { mode: 3, location: [40, 50, 60], scale: [1, 1, 1] }, itemId: 63, color: null },
    ] }).bytes;
    const compiled = pack.compile(source, "transform source");
    const model = new EditorModel(compiled.loadedScene.actors, GRID);
    const free = { mode: 2 as const, location: [123.125, 456.5, 789.75] as [number, number, number], scale: [1.125, 2.5, 0.375] as [number, number, number], rotation: [12, 34, 56] as [number, number, number] };
    const integer = { mode: 3 as const, location: [50.25, 75.5, 125.75] as [number, number, number], scale: [2, 7, 255] as [number, number, number] };

    expect(model.replaceTransform(0, free)).toBe(true);
    expect(model.replaceTransform(1, integer)).toBe(true);

    const written = pack.build({ target: "edit", sourceBytes: source, plan: model.plan() });
    const after = pack.compile(written.bytes, "transform result");
    const actualFree = actorFromRecord(readActorRecord(after.loadedScene.actors, 0)).transform;
    const actualInteger = actorFromRecord(readActorRecord(after.loadedScene.actors, 1)).transform;

    expect(actualFree.mode).toBe(2);
    if (actualFree.mode !== 2) throw new Error("mode-2 edit changed persistence mode");
    for (const field of ["location", "scale", "rotation"] as const) {
      actualFree[field].forEach((value, axis) => expect(value).toBeCloseTo(free[field][axis], 4));
    }
    expect(actualInteger.mode).toBe(3);
    if (actualInteger.mode !== 3) throw new Error("mode-3 edit changed persistence mode");
    actualInteger.location.forEach((value, axis) => expect(value).toBeCloseTo(integer.location[axis], 4));
    expect(actualInteger.scale).toEqual(integer.scale);
    expect("rotation" in actualInteger).toBe(false);
  });

  it("round-trips hundredth-cell key movement for mode 2 and mode 3", () => {
    const source = pack.build({ target: "blank", actors: [
      { transform: { mode: 2, location: [1050, 2050, 300], scale: [1, 1, 1], rotation: [0, 0, 0] }, itemId: 7, color: null },
      { transform: { mode: 3, location: [4050, 5050, 600], scale: [2, 3, 4] }, itemId: 63, color: null },
    ] }).bytes;
    const compiled = pack.compile(source, "precise movement source");
    const model = new EditorModel(compiled.loadedScene.actors, GRID);

    expect(model.move([0, 1], [0.29, -1.25, 0.01])).toBe(true);
    const written = pack.build({ target: "edit", sourceBytes: source, plan: model.plan() });
    const reopened = pack.compile(written.bytes, "precise movement result");
    const transforms = [0, 1].map((index) => actorFromRecord(
      readActorRecord(reopened.loadedScene.actors, index),
    ).transform);

    expect(transforms[0]?.mode).toBe(2);
    expect(transforms[1]?.mode).toBe(3);
    for (const [index, expected] of [[0, [1079, 1925, 301]], [1, [4079, 4925, 601]]] as const) {
      const transform = transforms[index];
      if (!transform || transform.mode === 1) throw new Error("precise movement changed persistence mode");
      // Locations are stored as floats; centimetres survive with only the
      // expected sub-millimetre IEEE-754 tail after a save/reopen round trip.
      transform.location.forEach((value, axis) => expect(value).toBeCloseTo(expected[axis], 3));
    }
  });

  it("saves and reopens a slope mirrored through the editor plan", () => {
    const source = pack.build({ target: "blank", actors: [{
      transform: {
        mode: 2,
        location: [5050, 9950, 1408.1585],
        scale: [1, 1, 3.2666],
        rotation: [0.0932, 351.2779, 92.1474],
      },
      itemId: 7,
      color: [12, 34, 56],
      params: [4, 5],
    }] }).bytes;
    const compiled = pack.compile(source, "slope mirror source");
    const manifest = compiled.loadedScene.manifest as SceneManifest;
    const model = new EditorModel(
      compiled.loadedScene.actors,
      GRID,
      manifest.links,
      manifest.customParams,
      null,
      NATIVE_MODES,
    );

    expect(model.mirrorSlopeHorizontal([0])).toBe(true);
    const mirrored = model.actor(0);
    if (!mirrored || mirrored.transform.mode !== 2) throw new Error("mirrored slope changed persistence mode");
    const mirroredTransform = mirrored.transform;
    expect(model.plan().edited).toMatchObject([{ index: 0, transform: { mode: 2 } }]);

    const written = pack.build({ target: "edit", sourceBytes: source, plan: model.plan() });
    const reopened = pack.compile(written.bytes, "slope mirror result");
    const record = readActorRecord(reopened.loadedScene.actors, 0);
    const reopenedManifest = reopened.loadedScene.manifest as SceneManifest;

    expect(record).toMatchObject({ itemId: 7, transformMode: 2, hasColor: true });
    expect(record.scale.every((axis) => axis > 0)).toBe(true);
    record.quaternion.forEach((value, axis) =>
      expect(value).toBeCloseTo(ueRotationToQuaternion(mirroredTransform.rotation)[axis], 5));
    expect(reopenedManifest.customParams).toEqual([{ index: 0, values: [4, 5] }]);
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
  it("snaps a compact group to whole cells without promoting it", () => {
    const model = modelOf([grid([0, 0, 0]), grid([1, 0, 0])]);
    expect(model.nudge([0, 1], [75, 0, 0])).toBe(true);
    expect(model.actor(0)?.transform).toEqual({ mode: 1, cell: [1, 0, 0], rotationIndex: 0 });
    expect(model.actor(1)?.transform).toEqual({ mode: 1, cell: [2, 0, 0], rotationIndex: 0 });
    expect(model.counts()).toEqual({ added: 0, removed: 0, modified: 2, total: 2 });
  });

  it("keeps a sub-cell nudge in mode 2", () => {
    const free = (cell: Cell): Omit<EditorActor, "id"> => ({
      ...grid(cell),
      transform: { mode: 2, location: [cell[0] * 100 + 50, cell[1] * 100 + 50, cell[2] * 100], scale: [1, 1, 1], rotation: [0, 0, 0] },
    });
    const model = modelOf([free([0, 0, 0]), free([1, 0, 0])]);
    expect(model.nudge([0, 1], [25, 0, 0])).toBe(true);
    expect(model.actor(0)?.transform).toEqual({ mode: 2, location: [75, 50, 0], scale: [1, 1, 1], rotation: [0, 0, 0] });
    expect(model.actor(1)?.transform).toEqual({ mode: 2, location: [175, 50, 0], scale: [1, 1, 1], rotation: [0, 0, 0] });
  });

  it("takes a whole gesture back in one press", () => {
    const model = modelOf([
      { ...grid([0, 0, 0]), transform: { mode: 2, location: [50, 50, 0], scale: [1, 1, 1], rotation: [0, 0, 0] } },
      { ...grid([1, 0, 0]), transform: { mode: 2, location: [150, 50, 0], scale: [1, 1, 1], rotation: [0, 0, 0] } },
    ]);
    model.beginGroup("微调");
    for (let step = 0; step < 5; step += 1) model.nudge([0, 1], [10, 0, 0]);
    model.endGroup();
    expect(model.undo()).toBe(true);
    expect(model.dirty).toBe(false);
    expect(model.actor(0)?.transform).toEqual({ mode: 2, location: [50, 50, 0], scale: [1, 1, 1], rotation: [0, 0, 0] });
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
    const model = modelOf([
      { ...grid([10, 10, 0]), transform: { mode: 2, location: [1050, 1050, 0], scale: [1, 1, 1], rotation: [0, 0, 0] } },
      { ...grid([12, 10, 0]), transform: { mode: 2, location: [1250, 1050, 0], scale: [1, 1, 1], rotation: [0, 0, 0] } },
    ]);
    expect(model.rescale([0, 1], [2, 1, 1])).toBe(true);
    // Each block doubles along X, and its distance from the shared centre
    // doubles with it -- so the pair ends up twice as far apart as well as
    // twice as wide.
    const scales = [0, 1].map((id) => model.actor(id)?.transform).map((t) => t?.mode === 2 ? t.scale : null);
    expect(scales).toEqual([[2, 1, 1], [2, 1, 1]]);
    const x = [0, 1].map((id) => model.actor(id)?.transform).map((t) => t?.mode === 2 ? t.location[0] : null);
    expect(x).toEqual([950, 1350]);
  });

  it("flips a skewed compact layout inside its cell bounds in one undo step", () => {
    const model = modelOf([
      { ...grid([1, 0, 0]), transform: { mode: 1, cell: [1, 0, 0], rotationIndex: 1 } },
      { ...grid([2, 1, 0]), transform: { mode: 1, cell: [2, 1, 0], rotationIndex: 2 } },
      { ...grid([5, 3, 2]), transform: { mode: 1, cell: [5, 3, 2], rotationIndex: 3 } },
    ]);

    expect(model.flip([0, 1, 2], 0)).toBe(true);
    expect([0, 1, 2].map((id) => model.actor(id)?.transform)).toEqual([
      { mode: 1, cell: [5, 0, 0], rotationIndex: 1 },
      { mode: 1, cell: [4, 1, 0], rotationIndex: 2 },
      { mode: 1, cell: [1, 3, 2], rotationIndex: 3 },
    ]);
    expect(model.undoLabel).toBe("左右翻转 3 个");

    expect(model.undo()).toBe(true);
    expect([0, 1, 2].map((id) => model.actor(id)?.transform)).toEqual([
      { mode: 1, cell: [1, 0, 0], rotationIndex: 1 },
      { mode: 1, cell: [2, 1, 0], rotationIndex: 2 },
      { mode: 1, cell: [5, 3, 2], rotationIndex: 3 },
    ]);
    expect(model.redo()).toBe(true);
  });

  it("flips mixed transform modes without changing offsets, rotations, or scales", () => {
    const model = modelOf([
      { ...grid([1, 2, 1], 7), transform: { mode: 2, location: [125, 275, 50], scale: [1.25, 2.5, 0.75], rotation: [12, 34, 56] } },
      { ...grid([4, 6, 3], 63), transform: { mode: 3, location: [425, 675, 250], scale: [2, 7, 255] } },
      { ...grid([2, 4, 5]), transform: { mode: 1, cell: [2, 4, 5], rotationIndex: 3 } },
    ]);

    expect(model.flip([0, 1, 2], 1)).toBe(true);
    expect(model.actor(0)?.transform).toEqual({
      mode: 2,
      location: [125, 675, 50],
      scale: [1.25, 2.5, 0.75],
      rotation: [12, 34, 56],
    });
    expect(model.actor(1)?.transform).toEqual({
      mode: 3,
      location: [425, 275, 250],
      scale: [2, 7, 255],
    });
    expect(model.actor(2)?.transform).toEqual({ mode: 1, cell: [2, 4, 5], rotationIndex: 3 });

    expect(model.flip([0, 1, 2], 1)).toBe(true);
    expect(model.dirty).toBe(false);
  });

  it("horizontally mirrors one Item 7 slope in one undoable step", () => {
    const source = {
      ...grid([50, 99, 14], 7, [12, 34, 56]),
      params: [4, 5],
      transform: {
        mode: 2 as const,
        location: [5050, 9950, 1408.1585] as [number, number, number],
        scale: [1, 1, 3.2666] as [number, number, number],
        rotation: [0.0932, 351.2779, 92.1474] as [number, number, number],
      },
    };
    const model = modelOf([source]);
    const before = model.actor(0);
    if (!before || before.transform.mode !== 2) throw new Error("slope fixture must decode as mode 2");
    const mirroredTransform = mirrorSlopeHorizontalTransform(before.transform);

    expect(model.mirrorSlopeHorizontal([0])).toBe(true);
    expect(model.actor(0)).toEqual({ ...before, transform: mirroredTransform });
    if (mirroredTransform.mode !== 2) throw new Error("mirrored slope changed persistence mode");
    mirroredTransform.rotation.forEach((value, axis) =>
      expect(value).toBeCloseTo([0.0932, 188.7221, -92.1474][axis], 5));
    expect(model.undoLabel).toBe("水平翻转斜坡");

    expect(model.undo()).toBe(true);
    expect(model.actor(0)).toEqual(before);
    expect(model.redo()).toBe(true);
    expect(model.actor(0)?.transform).toEqual(mirroredTransform);

    expect(model.mirrorSlopeHorizontal([0])).toBe(true);
    expect(model.actor(0)).toEqual(before);
    expect(model.dirty).toBe(false);
  });

  it("restores decoded high-precision angles exactly after two slope mirrors", () => {
    const model = modelOf([{
      ...grid([1, 2, 3], 7),
      transform: {
        mode: 2,
        location: [150, 250, 350],
        scale: [1, 2, 3],
        // This quaternion round-trips through the overlay to a roll whose old
        // double-mirror path retained a 2.8e-14 degree tail and stayed dirty.
        rotation: [73.45740893444956, 28.065703456537427, -153.73255161759306],
      },
    }]);
    const before = model.actor(0);
    if (!before) throw new Error("slope fixture did not decode");

    expect(model.mirrorSlopeHorizontal([0])).toBe(true);
    expect(model.mirrorSlopeHorizontal([0])).toBe(true);
    expect(model.actor(0)?.transform).toBe(before.transform);
    expect(model.dirty).toBe(false);
    expect(model.plan().edited).toEqual([]);
  });

  it("does not reinterpret ordinary or multiple actors as slope mirrors", () => {
    const model = modelOf([grid([0, 0, 0]), grid([1, 0, 0], 7)]);
    expect(model.mirrorSlopeHorizontal([0])).toBe(false);
    expect(model.mirrorSlopeHorizontal([1])).toBe(false);
    expect(model.mirrorSlopeHorizontal([0, 1])).toBe(false);
    expect(model.canUndo).toBe(false);
  });

  it("costs no undo step for a scale that changes nothing", () => {
    const model = modelOf([grid([0, 0, 0])]);
    expect(model.rescale([0], [1, 1, 1])).toBe(false);
    expect(model.canUndo).toBe(false);
    expect(model.dirty).toBe(false);
  });

  it("carries a flattened block through to the plan", () => {
    const model = modelOf([{
      ...grid([0, 0, 0]),
      transform: { mode: 2, location: [50, 50, 0], scale: [1, 1, 1], rotation: [12, 34, 56] },
    }]);
    expect(model.rescale([0], [1, 0, 1])).toBe(true);
    const edited = model.plan().edited ?? [];
    expect(edited).toHaveLength(1);
    const transform = edited[0]?.transform;
    if (transform?.mode !== 2) throw new Error("a flattened block has to be written as a free transform");
    expect(transform.scale).toEqual([1, 0, 1]);
    expect(transform.rotation).toEqual([12, 34, 56]);
  });

  it("recovers a collapsed rotated slope with one reversible history step", () => {
    const model = modelOf([{
      ...grid([0, 0, 0], 7),
      transform: { mode: 2, location: [50, 50, 50], scale: [1, 0.0125, 0.0125], rotation: [0, 90, 0] },
    }]);
    expect(model.rescale([0], [1, 0, 1])).toBe(true);
    const flat = model.actor(0)?.transform;
    expect(flat).toMatchObject({ mode: 2, scale: [0, expect.any(Number), expect.any(Number)] });
    expect(model.rescale([0], [1, 1, 1])).toBe(false);
    expect(model.rescale([0], [1, 1.25, 1])).toBe(true);
    const grown = model.actor(0)?.transform;
    expect(grown).toMatchObject({ mode: 2, scale: [0.25, expect.any(Number), expect.any(Number)], rotation: [0, 90, 0] });
    expect(model.undo()).toBe(true);
    expect(model.actor(0)?.transform).toEqual(flat);
    expect(model.redo()).toBe(true);
    expect(model.actor(0)?.transform).toEqual(grown);
    expect(model.plan().edited?.[0]?.transform).toEqual(grown);
  });

  it.each([2, 3] as const)("grows zero scales loaded from a saved mode-%s source", (mode) => {
    const model = modelOf([{
      ...grid([0, 0, 0], mode === 2 ? 7 : 5),
      transform: mode === 2
        ? { mode: 2, location: [50, 50, 0], scale: [0, 0, 3], rotation: [0, 0, 0] }
        : { mode: 3, location: [50, 50, 0], scale: [0, 0, 3] },
    }]);
    expect(model.rescale([0], [1, 1, 1])).toBe(false);
    expect(model.canUndo).toBe(false);
    expect(model.rescale([0], [1.25, 1, 1])).toBe(true);
    expect(model.plan().edited?.[0]?.transform).toMatchObject({ mode, scale: [mode === 2 ? 0.25 : 1, 0, 3] });
    expect(model.undo()).toBe(true);
    expect(model.actor(0)?.transform).toMatchObject({ mode, scale: [0, 0, 3] });
    expect(model.dirty).toBe(false);
  });

  it("writes mode 3 with integer scale and no rotation field", () => {
    const model = modelOf([{
      ...grid([0, 0, 0]),
      transform: { mode: 3, location: [50.25, 50.75, 0.5], scale: [2, 3, 254] },
    }]);
    expect(model.rescale([0], [1.9, 0.5, 2])).toBe(true);
    const transform = model.plan().edited?.[0]?.transform;
    if (transform?.mode !== 3) throw new Error("integer scale must stay in mode 3");
    transform.location.forEach((value, axis) => expect(value).toBeCloseTo([50.25, 50.75, 0.5][axis], 5));
    expect(transform.scale).toEqual([3, 1, 255]);
    expect("rotation" in transform).toBe(false);
  });

  it("scales each mode-3 actor from its own starting integers", () => {
    const model = modelOf([
      { ...grid([5, 0, 0]), transform: { mode: 3, location: [500, 0, 0], scale: [3, 5, 7] } },
      { ...grid([7, 0, 0]), transform: { mode: 3, location: [700, 0, 0], scale: [8, 10, 12] } },
    ]);

    expect(model.rescale([0, 1], [1.34, 1.26, 1.18])).toBe(true);
    expect(model.actor(0)?.transform).toMatchObject({ mode: 3, scale: [4, 6, 8] });
    expect(model.actor(1)?.transform).toMatchObject({ mode: 3, scale: [10, 12, 14] });
    expect(model.actor(0)?.transform).toMatchObject({ location: [1400 / 3, 0, 0] });
    expect(model.actor(1)?.transform).toMatchObject({ location: [725, 0, 0] });
  });

  it("keeps mode-2 floats while integerising mode 3 in a mixed selection", () => {
    const model = modelOf([
      { ...grid([5, 0, 0]), transform: { mode: 2, location: [500, 0, 0], scale: [1.2, 2.3, 3.4], rotation: [12, 34, 56] } },
      { ...grid([7, 0, 0]), transform: { mode: 3, location: [700, 0, 0], scale: [3, 5, 7] } },
    ]);

    expect(model.rescale([0, 1], [1.25, 1.34, 1.1])).toBe(true);
    const free = model.actor(0)?.transform;
    const integer = model.actor(1)?.transform;
    expect(free?.mode).toBe(2);
    if (free?.mode !== 2) throw new Error("free actor changed persistence mode");
    free.scale.forEach((value, axis) => expect(value).toBeCloseTo([1.5, 3.082, 3.74][axis], 6));
    expect(free.location[0]).toBeCloseTo(475, 6);
    expect(free.rotation).toEqual([12, 34, 56]);
    expect(integer).toMatchObject({ mode: 3, scale: [3, 6, 7] });
    if (integer?.mode !== 3) throw new Error("integer actor changed persistence mode");
    expect(integer.location[0]).toBeCloseTo(700, 6);
  });

  it("has nothing to do without a selection", () => {
    const model = modelOf([grid([0, 0, 0])]);
    expect(model.spin([], quaternionFromAxisAngle([0, 1, 0], Math.PI / 2))).toBe(false);
    expect(model.rescale([], [2, 2, 2])).toBe(false);
    expect(model.nudge([], [10, 0, 0])).toBe(false);
    expect(model.flip([], 0)).toBe(false);
    expect(model.mirrorSlopeHorizontal([])).toBe(false);
  });

  it("does not record a layout flip without span on that axis", () => {
    const model = modelOf([grid([2, 1, 0]), grid([2, 5, 0])]);
    expect(model.flip([0, 1], 0)).toBe(false);
    expect(model.canUndo).toBe(false);
  });

  it("rejects a flip that would overlap an unselected compact actor", () => {
    const model = modelOf([
      grid([0, 0, 0]),
      grid([1, 0, 0]),
      grid([2, 0, 0]),
      grid([3, 0, 0]),
    ]);

    expect(model.flip([0, 1, 3], 0)).toBe(false);
    expect([0, 1, 2, 3].map((id) => model.actor(id)?.transform)).toEqual([
      { mode: 1, cell: [0, 0, 0], rotationIndex: 0 },
      { mode: 1, cell: [1, 0, 0], rotationIndex: 0 },
      { mode: 1, cell: [2, 0, 0], rotationIndex: 0 },
      { mode: 1, cell: [3, 0, 0], rotationIndex: 0 },
    ]);
    expect(model.occupantAt([2, 0, 0])).toBe(2);
    expect(model.canUndo).toBe(false);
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
    const linksBefore = model.links.map((link) => link.kind === "orphan"
      ? { ...link, nodes: [...link.nodes] }
      : { ...link, children: [...link.children] });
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

  it("breaks an ordered group at a deleted child and restores it with undo", () => {
    const model = modelOf([
      grid([0, 0, 0], 137),
      grid([1, 0, 0], 136),
      grid([2, 0, 0], 136),
      grid([3, 0, 0], 136),
      grid([4, 0, 0], 136),
    ]);
    model.connect(0, [1, 2, 3, 4]);
    model.erase([2]);

    expect(model.actor(2)).toBeNull();
    expect(model.actor(3)).not.toBeNull();
    expect(model.actor(4)).not.toBeNull();
    expect(model.links).toEqual([
      { kind: "group", main: 0, children: [1] },
      { kind: "orphan", nodes: [3, 4] },
    ]);
    expect(model.plan().links?.groups).toEqual([{
      main: model.actor(0)?.actorId,
      children: [model.actor(1)?.actorId],
    }]);

    expect(model.undo()).toBe(true);
    expect(model.actor(2)).not.toBeNull();
    expect(model.links).toEqual([{ kind: "group", main: 0, children: [1, 2, 3, 4] }]);

    model.erase([0]);
    expect(model.links).toEqual([{ kind: "orphan", nodes: [1, 2, 3, 4] }]);
    expect(model.actor(1)).not.toBeNull();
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
      { id: 2, itemId: 137, actorId: 9_000, color: null, params: [], transform: { mode: 1, cell: [2, 0, 0], rotationIndex: 0 } },
      { id: 3, itemId: 136, actorId: 0, color: null, params: [], transform: { mode: 1, cell: [3, 0, 0], rotationIndex: 0 } },
    ]);
    const model = new EditorModel(buffer, GRID, {
      pairs: [[7, 8], [7, 999]],
      groups: [{ main: 8, children: [4242] }],
    });
    expect(model.links).toEqual([{ kind: "pair", main: 0, children: [1] }]);
    // Two dropped: the pair naming 999, and the group child naming 4242.
    expect(model.droppedLinkCount).toBe(2);
    expect(model.linkFor(1)).toEqual({ kind: "pair", main: 0, children: [1] });
    // The unreferenced high Ord is absent from the sparse lookup but still
    // reserves the next value, so a new relationship cannot reuse it.
    expect(model.connect(2, [3])).toBe(true);
    expect(model.actor(3)?.actorId).toBe(9_001);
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
    const kinds = reopened.links.filter((link) => link.kind !== "orphan").map((link) => [
      link.kind,
      reopened.actor(link.main)?.itemId,
      link.children.map((child) => reopened.actor(child)?.itemId),
    ]);
    expect(kinds).toEqual([["pair", 112, [113]], ["group", 137, [136]]]);
  });

  it("saves only the rooted prefix after a middle path node was deleted", async () => {
    const source = pack.build({
      target: "blank",
      actors: [
        block([0, 0, 0], 137),
        block([1, 0, 0], 136),
        block([2, 0, 0], 136),
        block([3, 0, 0], 136),
        block([4, 0, 0], 136),
      ],
    }).bytes;
    const compiled = pack.compile(source, "connect");
    const model = new EditorModel(compiled.loadedScene.actors, GRID, (compiled.loadedScene.manifest as SceneManifest).links);
    model.connect(0, [1, 2, 3, 4]);
    model.erase([2]);

    const written = pack.build({ target: "edit", sourceBytes: source, plan: model.plan() });
    expect(written.groupCount).toBe(1);
    const again = pack.compile(written.bytes, "connect");
    const reopened = new EditorModel(again.loadedScene.actors, GRID, (again.loadedScene.manifest as SceneManifest).links);
    // The red orphan tail is editor-only. The native file keeps its actors but
    // only the continuous path prefix rooted at the real main.
    expect(reopened.links).toEqual([{ kind: "group", main: 0, children: [1] }]);
    expect(reopened.actor(2)).not.toBeNull();
    expect(reopened.actor(3)).not.toBeNull();
    expect(reopened.linkFor(2)).toBeNull();
    expect(reopened.linkFor(3)).toBeNull();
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
