import { afterEach, describe, expect, it } from "vitest";
import { encodeOverlay } from "../editor/overlay";
import { useEditorStore } from "../state/editorStore";

afterEach(() => useEditorStore.getState().endSession());

describe("editor sessions", () => {
  it("drops transient placement and connection state when a different map begins", () => {
    const { buffer } = encodeOverlay([]);
    const editor = useEditorStore.getState();
    editor.beginSession(buffer.slice(0), { x: 16, y: 16, z: 16 });
    editor.setPendingPair({
      itemId: 112,
      partnerItemId: 113,
      cell: [4, 5, 0],
      rotationIndex: 1,
      color: null,
    });
    editor.setConnecting({ main: 7, childItemId: 8, children: [9] });

    editor.beginSession(buffer.slice(0), { x: 16, y: 16, z: 16 });

    expect(useEditorStore.getState().pendingPair).toBeNull();
    expect(useEditorStore.getState().connecting).toBeNull();
  });
});
