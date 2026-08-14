import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditorActor } from "../editor/actors";
import { encodeOverlay } from "../editor/overlay";
import { useEditorStore } from "../state/editorStore";

const GRID = { x: 8, y: 8, z: 8 };

function bufferOf(cell: [number, number, number] = [0, 0, 0]): ArrayBuffer {
  const actor: EditorActor = {
    id: 0,
    itemId: 1,
    actorId: 0,
    color: [255, 255, 255],
    params: [],
    transform: { mode: 1, cell, rotationIndex: 0 },
  };
  return encodeOverlay([actor]).buffer;
}

afterEach(() => useEditorStore.getState().endSession());

describe("cooperative edit-job ownership", () => {
  it("keeps ordinary mutations, undo, and checkpoints out of an open job group", () => {
    const editor = useEditorStore.getState();
    const model = editor.beginSession(bufferOf(), GRID);
    const ordinaryMutation = vi.fn();

    expect(editor.beginEditJob(model)).toBe(true);
    expect(useEditorStore.getState().editJobActive).toBe(true);
    model.beginGroup("large erase");
    model.erase([0]);
    expect(editor.publishEditJob(model)).toBe(true);

    useEditorStore.getState().mutate((current) => {
      ordinaryMutation();
      current.undo();
    });
    expect(ordinaryMutation).not.toHaveBeenCalled();
    expect(model.actor(0)).toBeNull();
    expect(useEditorStore.getState().markSaved(model, model.contentRevision)).toBe(false);

    model.endGroup();
    useEditorStore.getState().endEditJob(model);
    expect(useEditorStore.getState().editJobActive).toBe(false);
    expect(model.canUndo).toBe(true);

    useEditorStore.getState().mutate((current) => current.undo());
    expect(model.actor(0)).not.toBeNull();
  });

  it("drops an abandoned job lease when a new editing session replaces its model", () => {
    const editor = useEditorStore.getState();
    const oldModel = editor.beginSession(bufferOf(), GRID);
    expect(editor.beginEditJob(oldModel)).toBe(true);

    const currentModel = useEditorStore.getState().beginSession(bufferOf([1, 0, 0]), GRID);
    expect(useEditorStore.getState().editJobActive).toBe(false);
    expect(useEditorStore.getState().publishEditJob(oldModel)).toBe(false);

    useEditorStore.getState().mutate((model) => model.erase([0]));
    expect(currentModel.actor(0)).toBeNull();
  });
});
