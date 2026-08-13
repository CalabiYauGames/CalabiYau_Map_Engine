import { afterEach, describe, expect, it } from "vitest";
import type { CellBox } from "../editor/cells";
import { encodeOverlay } from "../editor/overlay";
import type { RegionFace } from "../editor/region";
import { useEditorStore } from "../state/editorStore";

const box: CellBox = { min: [2, 3, 0], max: [5, 8, 0] };
const face: RegionFace = { axis: 2, side: 1 };

afterEach(() => {
  useEditorStore.getState().setEnabled(false);
  useEditorStore.getState().endSession();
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
});
