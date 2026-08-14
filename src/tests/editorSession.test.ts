import { afterEach, describe, expect, it } from "vitest";
import { encodeOverlay } from "../editor/overlay";
import { captureSceneReplacement, sceneReplacementCurrent, type SceneReplacementState } from "../editor/sceneReplacement";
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

  it("leaves edit mode when the last map session closes", () => {
    const { buffer } = encodeOverlay([]);
    const editor = useEditorStore.getState();
    editor.beginSession(buffer.slice(0), { x: 16, y: 16, z: 16 });
    editor.setEnabled(true);
    editor.endSession();
    expect(useEditorStore.getState().enabled).toBe(false);
  });
});

describe("destructive scene replacement", () => {
  function state(
    model: SceneReplacementState["model"],
    overrides: Partial<Omit<SceneReplacementState, "model">> = {},
  ): SceneReplacementState {
    return { model, drag: null, generatedRevision: 0, ...overrides };
  }

  it("accepts only the unchanged session the user approved", () => {
    const model = { contentRevision: "0:[]" };
    const checkpoint = captureSceneReplacement(state(model));

    expect(checkpoint).not.toBeNull();
    expect(sceneReplacementCurrent(checkpoint!, state(model))).toBe(true);
    expect(sceneReplacementCurrent(checkpoint!, state({ contentRevision: "0:[]" }))).toBe(false);
  });

  it("rejects edits and generated previews that arrive while approval or compilation waits", () => {
    let contentRevision = "0:[]";
    const model = { get contentRevision() { return contentRevision; } };
    const checkpoint = captureSceneReplacement(state(model));
    expect(checkpoint).not.toBeNull();

    contentRevision = "1:[]";
    expect(sceneReplacementCurrent(checkpoint!, state(model))).toBe(false);
    contentRevision = "0:[]";
    expect(sceneReplacementCurrent(checkpoint!, state(model, { generatedRevision: 1 }))).toBe(false);
  });

  it("never captures or replaces through an active gesture", () => {
    const model = { contentRevision: "0:[]" };
    const stroke: SceneReplacementState["drag"] = { kind: "stroke", cell: [2, 3, 0], planeAxis: 2 };

    expect(captureSceneReplacement(state(model, { drag: stroke }))).toBeNull();
    const checkpoint = captureSceneReplacement(state(model));
    expect(checkpoint).not.toBeNull();
    expect(sceneReplacementCurrent(checkpoint!, state(model, { drag: stroke }))).toBe(false);
  });
});
