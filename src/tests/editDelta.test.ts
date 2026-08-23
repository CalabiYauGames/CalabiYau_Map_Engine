import { afterEach, describe, expect, it } from "vitest";
import type { MapLinks } from "../api/contracts";
import { type EditorActor } from "../editor/actors";
import type { Cell, CellBox } from "../editor/cells";
import {
  ActorFieldMask,
  makeRenderDelta,
  mergeRenderDeltas,
  type RevisionVector,
} from "../editor/editDelta";
import { EditorModel } from "../editor/model";
import { encodeOverlay } from "../editor/overlay";
import { useEditorStore } from "../state/editorStore";

const GRID = { x: 32, y: 32, z: 32 };
const ZERO: RevisionVector = { actors: 0, selection: 0, links: 0, header: 0 };

function gridActor(
  cell: Cell,
  itemId = 1,
  actorId = 0,
  color: [number, number, number] | null = null,
): Omit<EditorActor, "id"> {
  return { itemId, actorId, color, params: [], transform: { mode: 1, cell, rotationIndex: 0 } };
}

function fixture(
  actors: Omit<EditorActor, "id">[],
  links: MapLinks = { pairs: [], groups: [] },
): { buffer: ArrayBuffer; model: EditorModel } {
  const { buffer } = encodeOverlay(actors.map((actor, id) => ({ ...actor, id })));
  return { buffer, model: new EditorModel(buffer, GRID, links) };
}

afterEach(() => useEditorStore.getState().endSession());

describe("model edit deltas", () => {
  it("emits source-to-overlay edits and the inverse on undo", () => {
    const { model } = fixture([gridActor([0, 0, 0])]);

    expect(model.move([0], [1, 0, 0])).toBe(true);
    const moved = model.drainDelta();
    expect(moved).toMatchObject({
      from: ZERO,
      to: { actors: 1, selection: 0, links: 0, header: 0 },
      actors: [{ id: 0, before: { kind: "source" }, after: { kind: "overlay" } }],
    });
    expect(model.drainDelta()).toBeNull();

    expect(model.undo()).toBe(true);
    expect(model.drainDelta()).toMatchObject({
      actors: [{ id: 0, before: { kind: "overlay" }, after: { kind: "source" } }],
      to: { actors: 2, selection: 0, links: 0, header: 0 },
    });
  });

  it("distinguishes source deletion from added-actor creation and removal", () => {
    const source = fixture([gridActor([0, 0, 0])]).model;
    expect(source.erase([0])).toBe(true);
    expect(source.drainDelta()?.actors[0]).toMatchObject({
      before: { kind: "source" },
      after: { kind: "absent" },
    });

    const added = fixture([]).model;
    const id = added.place({ cell: [2, 2, 2], itemId: 1, rotationIndex: 0, color: null });
    expect(id).toBeLessThan(0);
    expect(added.drainDelta()?.actors[0]).toMatchObject({
      id,
      before: { kind: "absent" },
      after: { kind: "overlay" },
    });
    expect(added.erase([id as number])).toBe(true);
    expect(added.drainDelta()?.actors[0]).toMatchObject({
      id,
      before: { kind: "overlay" },
      after: { kind: "absent" },
    });
  });

  it("canonicalizes source-equal writes without breaking undo", () => {
    const { model } = fixture([gridActor([4, 4, 4], 1, 7, [10, 20, 30])]);
    const source = model.actor(0);
    if (!source || source.transform.mode !== 1) throw new Error("grid source actor missing");
    const sourceClone: EditorActor = {
      ...source,
      color: source.color && [...source.color],
      params: [...source.params],
      transform: {
        mode: 1,
        cell: [...source.transform.cell] as Cell,
        rotationIndex: source.transform.rotationIndex,
      },
    };

    expect(model.transaction("clone", (draft) => draft.set(0, sourceClone))).toBe(false);
    expect(model.drainDelta()).toBeNull();

    expect(model.move([0], [1, 0, 0])).toBe(true);
    model.drainDelta();
    expect(model.transaction("restore", (draft) => draft.set(0, source))).toBe(true);
    expect(model.drainDelta()?.actors[0]).toMatchObject({
      before: { kind: "overlay" },
      after: { kind: "source" },
    });
    expect(model.hiddenSourceIndices()).toEqual([]);
    expect(model.overlayActors()).toEqual([]);

    expect(model.undo()).toBe(true);
    expect(model.overlayActors()).toHaveLength(1);
    expect(model.actor(0)?.transform).toEqual({ mode: 1, cell: [5, 4, 4], rotationIndex: 0 });
    expect(model.redo()).toBe(true);
    expect(model.overlayActors()).toEqual([]);
  });

  it("collapses edit-then-undo while retaining revision continuity", () => {
    const { model } = fixture([gridActor([0, 0, 0])]);
    model.move([0], [1, 0, 0]);
    model.undo();

    const delta = model.drainDelta();
    expect(delta?.actors).toEqual([]);
    expect(delta?.from).toEqual(ZERO);
    expect(delta?.to).toEqual({ actors: 2, selection: 0, links: 0, header: 0 });
    expect(delta?.requiresReset).toBe(false);
  });

  it("recomputes an overlay field mask from the merged endpoints", () => {
    const { model } = fixture([]);
    const id = model.place({ cell: [0, 0, 0], itemId: 1, rotationIndex: 0, color: [255, 255, 255] });
    if (id === null) throw new Error("placement failed");
    model.drainDelta();

    model.paint([id], [1, 2, 3]);
    model.move([id], [1, 0, 0]);
    model.paint([id], [255, 255, 255]);

    const delta = model.drainDelta();
    expect(delta?.actors).toHaveLength(1);
    expect(delta?.actors[0].fieldMask).toBe(ActorFieldMask.Transform);
  });

  it("tracks selection pruning and uses the live selection as replay before", () => {
    const { model } = fixture([gridActor([0, 0, 0]), gridActor([5, 0, 0])]);
    model.select([0]);
    model.drainDelta();
    model.move([0], [0, 0, 1]);
    model.drainDelta();
    model.select([1]);
    model.drainDelta();

    expect(model.undo()).toBe(true);
    expect(model.drainDelta()?.selection).toEqual({ before: [1], after: [0] });
    expect(model.undo()).toBe(true);
    expect(model.drainDelta()?.actors).toHaveLength(1);

    model.select([0, 1]);
    model.drainDelta();
    expect(model.erase([0])).toBe(true);
    const erased = model.drainDelta();
    expect(erased?.actors).toHaveLength(1);
    expect(erased?.selection).toEqual({ before: [0, 1], after: [1] });
  });

  it("moves only the link clock for a link-only transaction", () => {
    const { model } = fixture(
      [gridActor([0, 0, 0], 112, 10), gridActor([1, 0, 0], 113, 11)],
      { pairs: [[10, 11]], groups: [] },
    );

    expect(model.disconnect([0])).toBe(true);
    const delta = model.drainDelta();
    expect(delta?.actors).toEqual([]);
    expect(delta?.links?.before).toHaveLength(1);
    expect(delta?.links?.after).toEqual([]);
    expect(model.revisions).toEqual({ actors: 0, selection: 0, links: 1, header: 0 });
  });

  it("retains a deep-equal link replacement because link identity is the contract", () => {
    const { model } = fixture(
      [gridActor([0, 0, 0], 112, 10), gridActor([1, 0, 0], 113, 11)],
      { pairs: [[10, 11]], groups: [] },
    );
    const before = model.links;

    expect(model.transaction("replace links", (draft) => {
      draft.link(draft.links().map((link) => link.kind === "orphan"
        ? { ...link, nodes: [...link.nodes] }
        : { ...link, children: [...link.children] }));
    })).toBe(true);

    const delta = model.drainDelta();
    expect(delta?.links?.before).toBe(before);
    expect(delta?.links?.after).toEqual(before);
    expect(delta?.links?.after).not.toBe(before);
    expect(model.revisions).toEqual({ actors: 0, selection: 0, links: 1, header: 0 });
  });

  it("publishes child deltas immediately while grouping history once", () => {
    const { model } = fixture([gridActor([0, 0, 0])]);
    model.beginGroup("stroke");
    model.move([0], [1, 0, 0]);
    expect(model.drainDelta()?.actors).toHaveLength(1);
    model.move([0], [0, 1, 0]);
    expect(model.drainDelta()?.actors).toHaveLength(1);
    model.endGroup();
    expect(model.drainDelta()).toBeNull();

    expect(model.undo()).toBe(true);
    expect(model.actor(0)?.transform).toEqual({ mode: 1, cell: [0, 0, 0], rotationIndex: 0 });
    expect(model.canUndo).toBe(false);
  });

  it("collapses a net-zero group without suppressing its live child revisions", () => {
    const { model } = fixture([gridActor([0, 0, 0])]);
    model.beginGroup("round trip");
    model.move([0], [1, 0, 0]);
    model.move([0], [-1, 0, 0]);
    model.endGroup();

    const delta = model.drainDelta();
    expect(delta?.actors).toEqual([]);
    expect(delta?.to.actors).toBe(2);
    expect(model.overlayActors()).toEqual([]);
    expect(model.canUndo).toBe(false);
  });
});

describe("delta sequencing", () => {
  it("turns revision gaps and session mismatches into reset requests", () => {
    const first = makeRenderDelta(7, ZERO, { ...ZERO, actors: 1 });
    const gap = makeRenderDelta(7, { ...ZERO, actors: 2 }, { ...ZERO, actors: 3 });
    expect(mergeRenderDeltas(first, gap).requiresReset).toBe(true);

    const otherSession = makeRenderDelta(8, ZERO, { ...ZERO, selection: 1 });
    const reset = mergeRenderDeltas(first, otherSession);
    expect(reset.requiresReset).toBe(true);
    expect(reset.session).toBe(8);
  });
});

describe("Store render delta bridge", () => {
  it("publishes split revisions and skips render tokens for header-only changes", () => {
    const { buffer } = fixture([gridActor([0, 0, 0])]);
    const editor = useEditorStore.getState();
    editor.beginSession(buffer.slice(0), GRID);

    editor.mutate((model) => model.select([0]));
    let state = useEditorStore.getState();
    expect(state.revisions).toEqual({ actors: 0, selection: 1, links: 0, header: 0 });
    expect(state.renderToken).toBe(1);
    expect(state.takeRenderDelta()?.selection).toEqual({ before: [], after: [0] });

    state.mutate((model) => model.setHeader({ mapSize: 3 }));
    state = useEditorStore.getState();
    expect(state.revisions).toEqual({ actors: 0, selection: 1, links: 0, header: 1 });
    expect(state.renderToken).toBe(1);
    expect(state.takeRenderDelta()).toMatchObject({ headerChanged: true, requiresReset: false });
  });

  it("merges multiple mutations before one consumer drain", () => {
    const { buffer } = fixture([gridActor([0, 0, 0])]);
    const editor = useEditorStore.getState();
    editor.beginSession(buffer.slice(0), GRID);
    editor.mutate((model) => model.move([0], [1, 0, 0]));
    editor.mutate((model) => model.move([0], [0, 1, 0]));

    const state = useEditorStore.getState();
    const delta = state.takeRenderDelta();
    expect(delta?.actors).toHaveLength(1);
    expect(delta?.actors[0]).toMatchObject({ before: { kind: "source" }, after: { kind: "overlay" } });
    expect(delta?.to.actors).toBe(2);
    expect(state.renderToken).toBe(2);
  });

  it("keeps header-only sequencing contiguous until an actor patch arrives", () => {
    const { buffer } = fixture([gridActor([0, 0, 0])]);
    const editor = useEditorStore.getState();
    editor.beginSession(buffer.slice(0), GRID);
    editor.mutate((model) => model.setHeader({ mapSize: 2 }));
    editor.mutate((model) => model.move([0], [1, 0, 0]));

    const state = useEditorStore.getState();
    const delta = state.takeRenderDelta();
    expect(delta?.requiresReset).toBe(false);
    expect(delta?.from).toEqual(ZERO);
    expect(delta?.to).toEqual({ actors: 1, selection: 0, links: 0, header: 1 });
    expect(state.renderToken).toBe(1);
  });

  it("drains selection changes made by direct Store paths", () => {
    const { buffer } = fixture([gridActor([0, 0, 0])]);
    const editor = useEditorStore.getState();
    editor.beginSession(buffer.slice(0), GRID);
    editor.mutate((model) => model.select([0]));
    useEditorStore.getState().takeRenderDelta();

    const box: CellBox = { min: [0, 0, 0], max: [1, 1, 0] };
    useEditorStore.getState().setRegionBox(box);
    let state = useEditorStore.getState();
    expect(state.takeRenderDelta()?.selection).toEqual({ before: [0], after: [] });

    state.mutate((model) => model.select([0]));
    useEditorStore.getState().takeRenderDelta();
    useEditorStore.getState().setEnabled(false);
    state = useEditorStore.getState();
    expect(state.takeRenderDelta()?.selection).toEqual({ before: [0], after: [] });
  });

  it("clears pending deltas at session boundaries", () => {
    const { buffer } = fixture([gridActor([0, 0, 0])]);
    const editor = useEditorStore.getState();
    editor.beginSession(buffer.slice(0), GRID);
    editor.mutate((model) => model.move([0], [1, 0, 0]));

    useEditorStore.getState().beginSession(buffer.slice(0), GRID);
    expect(useEditorStore.getState().takeRenderDelta()).toBeNull();
    useEditorStore.getState().endSession();
    expect(useEditorStore.getState().takeRenderDelta()).toBeNull();
  });
});
