import { afterEach, describe, expect, it } from "vitest";
import {
  committedRegion,
  regionGestureArmed,
  regionReleaseAction,
  twoPointRegionBox,
  type EditCommit,
} from "../editor/drag";
import type { CellBox } from "../editor/cells";
import { encodeOverlay } from "../editor/overlay";
import type { RegionFace } from "../editor/region";
import { TRANSFORM_MODES, useEditorStore } from "../state/editorStore";

const box: CellBox = { min: [2, 3, 0], max: [5, 8, 0] };
const face: RegionFace = { axis: 2, side: 1 };

afterEach(() => {
  useEditorStore.getState().setEnabled(false);
  useEditorStore.getState().endSession();
});

describe("edit drag policy", () => {
  it("uses only the middle button for region selection", () => {
    expect(regionGestureArmed("stroke", 1)).toBe(true);
    expect(regionGestureArmed("select", 1)).toBe(true);
    expect(regionGestureArmed("select", 0)).toBe(false);
    expect(regionGestureArmed("select", 2)).toBe(false);
  });

  it("does not let a pending single-click operation become a middle-button region", () => {
    expect(regionGestureArmed("single", 1)).toBe(false);
    expect(regionGestureArmed("single", 0)).toBe(false);
  });

  it("treats a middle click as the first point and preserves drag-to-commit", () => {
    expect(regionReleaseAction(false, true)).toBe("await-second-point");
    expect(regionReleaseAction(true, true)).toBe("commit");
    expect(regionReleaseAction(false, false)).toBe("discard");
    expect(regionReleaseAction(true, false)).toBe("discard");
  });

  it("builds a 3D box from either click order, including a one-cell box", () => {
    const grid = { x: 16, y: 16, z: 16 };
    expect(twoPointRegionBox([2, 3, 4], [7, 9, 10], grid)).toEqual({
      min: [2, 3, 4],
      max: [7, 9, 10],
    });
    expect(twoPointRegionBox([7, 9, 10], [2, 3, 4], grid)).toEqual({
      min: [2, 3, 4],
      max: [7, 9, 10],
    });
    expect(twoPointRegionBox([5, 6, 7], [5, 6, 7], grid)).toEqual({
      min: [5, 6, 7],
      max: [5, 6, 7],
    });
    expect(twoPointRegionBox([2, 3, 4], [20, -2, 30], grid)).toEqual({
      min: [2, 0, 4],
      max: [15, 3, 15],
    });
    expect(twoPointRegionBox([-4, -3, -2], [-2, -1, -1], grid)).toBeNull();
  });
});

describe("finished region gestures", () => {
  it.each(["region", "face"] as const)("persists a %s commit with its active face", (kind) => {
    const commit: EditCommit = { kind, box, face };
    expect(committedRegion(commit)).toEqual({ box, face });
  });

  it("does not mistake a selection move for a region", () => {
    expect(committedRegion({ kind: "move", delta: [1, 0, -2] })).toBeNull();
  });
});

describe("history publication", () => {
  it("publishes a grouped command when closing it changes only history metadata", () => {
    const { buffer } = encodeOverlay([]);
    const editor = useEditorStore.getState();
    const model = editor.beginSession(buffer, { x: 16, y: 16, z: 16 });

    editor.mutate((current) => current.beginGroup("放置"));
    editor.mutate((current) => current.place({
      cell: [0, 0, 0],
      itemId: 1,
      rotationIndex: 0,
      color: null,
    }));
    const contentRevision = useEditorStore.getState().revision;
    const openHistoryRevision = useEditorStore.getState().historyRevision;
    expect(model.historyTimeline).toHaveLength(1);

    editor.mutate((current) => current.endGroup());

    const closed = useEditorStore.getState();
    expect(closed.revision).toBe(contentRevision);
    expect(closed.historyRevision).toBeGreaterThan(openHistoryRevision);
    expect(closed.historyRevision).toBe(model.historyRevision);
    expect(model.historyTimeline.map((entry) => entry.label)).toEqual(["历史起点", "放置"]);
  });

  it("publishes redo-branch removal without changing rendered content", () => {
    const { buffer } = encodeOverlay([{
      id: 0,
      actorId: 0,
      itemId: 1,
      color: null,
      params: [],
      transform: { mode: 1 as const, cell: [0, 0, 0] as const, rotationIndex: 0 },
    }]);
    const editor = useEditorStore.getState();
    const model = editor.beginSession(buffer, { x: 16, y: 16, z: 16 });
    editor.mutate((current) => current.move([0], [1, 0, 0]));
    editor.mutate((current) => current.undo());
    const contentRevision = useEditorStore.getState().revision;
    const historyRevision = useEditorStore.getState().historyRevision;

    editor.mutate((current) => current.discardRedo());

    const discarded = useEditorStore.getState();
    expect(discarded.revision).toBe(contentRevision);
    expect(discarded.historyRevision).toBeGreaterThan(historyRevision);
    expect(model.canRedo).toBe(false);
  });
});

describe("one selection concept", () => {
  it("keeps an actor selection and a region box mutually exclusive", () => {
    const { buffer } = encodeOverlay([{
      id: 0,
      actorId: 0,
      itemId: 1,
      color: null,
      params: [],
      transform: { mode: 1 as const, cell: [0, 0, 0] as const, rotationIndex: 0 },
    }]);
    const editor = useEditorStore.getState();
    const model = editor.beginSession(buffer, { x: 16, y: 16, z: 16 });

    editor.mutate((current) => current.select([0]));
    editor.setRegionBox(box, face);
    expect(model.selection).toEqual([]);
    expect(useEditorStore.getState().regionBox).toEqual(box);

    editor.mutate((current) => current.select([0]));
    expect(model.selection).toEqual([0]);
    expect(useEditorStore.getState().regionBox).toBeNull();
  });

  it("drops the editable selection synchronously when edit mode ends", () => {
    const { buffer } = encodeOverlay([{
      id: 0,
      actorId: 0,
      itemId: 1,
      color: null,
      params: [],
      transform: { mode: 1 as const, cell: [0, 0, 0] as const, rotationIndex: 0 },
    }]);
    const editor = useEditorStore.getState();
    const model = editor.beginSession(buffer, { x: 16, y: 16, z: 16 });
    editor.setEnabled(true);
    editor.mutate((current) => current.select([0]));

    useEditorStore.getState().setEnabled(false);

    expect(model.selection).toEqual([]);
    expect(useEditorStore.getState().revision).toBe(model.revision);
  });

  it("records one step per committed region and mirrors undo, redo, and jump", () => {
    const { buffer } = encodeOverlay([]);
    const editor = useEditorStore.getState();
    const model = editor.beginSession(buffer, { x: 16, y: 16, z: 16 });
    const expanded: CellBox = { min: [2, 3, 0], max: [5, 8, 4] };
    const expandedFace: RegionFace = { axis: 2, side: 1 };

    editor.setDrag({ kind: "region", box: null, moved: false, awaitingSecondPoint: false });
    editor.setDrag({ kind: "region", box, moved: true, awaitingSecondPoint: false });
    expect(model.historyCursor).toBe(0);
    editor.setRegionBox(box, face);
    expect(model.historyCursor).toBe(1);

    editor.setDrag({ kind: "face", box, face });
    editor.setDrag({ kind: "face", box: expanded, face: expandedFace });
    expect(model.historyCursor).toBe(1);
    editor.setRegionBox(expanded, expandedFace);
    expect(model.historyCursor).toBe(2);
    const timelineLength = model.historyTimeline.length;
    editor.setRegionBox({ min: [...expanded.min], max: [...expanded.max] }, { ...expandedFace });
    expect(model.historyTimeline).toHaveLength(timelineLength);

    editor.mutate((current) => current.undo());
    expect(useEditorStore.getState().regionBox).toEqual(box);
    expect(useEditorStore.getState().regionFace).toEqual(face);
    editor.mutate((current) => current.redo());
    expect(useEditorStore.getState().regionBox).toEqual(expanded);
    expect(useEditorStore.getState().regionFace).toEqual(expandedFace);
    editor.mutate((current) => current.jumpHistory(0));
    expect(useEditorStore.getState().regionBox).toBeNull();
    expect(useEditorStore.getState().regionFace).toBeNull();
    editor.mutate((current) => current.jumpHistory(2));
    expect(useEditorStore.getState().regionBox).toEqual(expanded);
    expect(useEditorStore.getState().regionFace).toEqual(expandedFace);
  });
});

describe("autosave interaction state", () => {
  it("publishes a checkpoint without replacing the model or its live interaction state", () => {
    const { buffer } = encodeOverlay([{
      id: 0,
      actorId: 0,
      itemId: 1,
      color: null,
      params: [],
      transform: { mode: 1 as const, cell: [0, 0, 0] as const, rotationIndex: 0 },
    }]);
    const editor = useEditorStore.getState();
    const model = editor.beginSession(buffer, { x: 16, y: 16, z: 16 });
    editor.mutate((current) => current.move([0], [1, 0, 0]));
    editor.setRegionBox(box, face);
    const drag = { kind: "face" as const, box, face };
    editor.setDrag(drag);
    const renderRevision = useEditorStore.getState().revision;
    const checkpointRevision = useEditorStore.getState().checkpointRevision;

    expect(editor.markSaved(model, model.contentRevision)).toBe(true);
    const saved = useEditorStore.getState();
    expect(saved.model).toBe(model);
    expect(saved.revision).toBe(renderRevision);
    expect(saved.checkpointRevision).toBe(checkpointRevision + 1);
    expect(saved.drag).toBe(drag);
    expect(saved.regionBox).toEqual(box);
    expect(saved.regionFace).toEqual(face);
    expect(model.dirty).toBe(false);
    expect(model.canUndo).toBe(true);

    saved.mutate((current) => current.undo());
    expect(useEditorStore.getState().model).toBe(model);
    expect(model.canRedo).toBe(true);
    expect(useEditorStore.getState().regionBox).toBeNull();
    expect(model.dirty).toBe(false);

    useEditorStore.getState().mutate((current) => current.undo());
    expect(model.dirty).toBe(true);
  });

  it("ignores a checkpoint that completes after a different session has begun", () => {
    const { buffer } = encodeOverlay([{
      id: 0,
      actorId: 0,
      itemId: 1,
      color: null,
      params: [],
      transform: { mode: 1 as const, cell: [0, 0, 0] as const, rotationIndex: 0 },
    }]);
    const editor = useEditorStore.getState();
    const previous = editor.beginSession(buffer.slice(0), { x: 16, y: 16, z: 16 });
    editor.mutate((current) => current.move([0], [1, 0, 0]));
    const staleRevision = previous.contentRevision;

    const current = editor.beginSession(buffer.slice(0), { x: 16, y: 16, z: 16 });
    editor.setRegionBox(box, face);
    const checkpointRevision = useEditorStore.getState().checkpointRevision;

    expect(editor.markSaved(previous, staleRevision)).toBe(false);
    const state = useEditorStore.getState();
    expect(state.model).toBe(current);
    expect(state.checkpointRevision).toBe(checkpointRevision);
    expect(state.regionBox).toEqual(box);
    expect(state.regionFace).toEqual(face);
    expect(previous.dirty).toBe(true);
  });

  it("keeps selection and undo history when a foreground save publishes its checkpoint", () => {
    const { buffer } = encodeOverlay([{
      id: 0,
      actorId: 0,
      itemId: 1,
      color: null,
      params: [],
      transform: { mode: 1 as const, cell: [0, 0, 0] as const, rotationIndex: 0 },
    }]);
    const editor = useEditorStore.getState();
    const model = editor.beginSession(buffer, { x: 16, y: 16, z: 16 });
    editor.mutate((current) => current.move([0], [1, 0, 0]));
    editor.mutate((current) => current.select([0]));
    const selected = model.selection;
    const revision = useEditorStore.getState().revision;

    expect(editor.markSaved(model, model.contentRevision)).toBe(true);
    expect(useEditorStore.getState().model).toBe(model);
    expect(useEditorStore.getState().revision).toBe(revision);
    expect(model.selection).toEqual(selected);
    expect(model.dirty).toBe(false);
    expect(model.canUndo).toBe(true);

    useEditorStore.getState().mutate((current) => current.undo());
    expect(useEditorStore.getState().model).toBe(model);
    expect(model.canRedo).toBe(true);
    expect(model.selection).toEqual([]);
    expect(model.dirty).toBe(false);

    useEditorStore.getState().mutate((current) => current.undo());
    expect(model.dirty).toBe(true);
  });
});

describe("conflict-free transform shortcuts", () => {
  it("uses Q/E/R and leaves W to camera movement", () => {
    expect(TRANSFORM_MODES.map(({ id, key }) => [id, key])).toEqual([
      ["translate", "Q"],
      ["rotate", "E"],
      ["scale", "R"],
    ]);
    expect(TRANSFORM_MODES.some(({ key }) => key === "W")).toBe(false);
  });
});
