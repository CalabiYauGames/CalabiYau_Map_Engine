// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { editorRenderStateChanged, editorUiRevision } from "../state/editorSubscriptions";

describe("streamed editor subscriptions", () => {
  it("keeps the React UI snapshot stable across partial job publishes", () => {
    const states = [
      { revision: 0, editJobActive: false },
      { revision: 0, editJobActive: true },
      ...Array.from({ length: 2_052 }, (_, index) => ({
        revision: index + 1,
        editJobActive: true,
      })),
      { revision: 2_052, editJobActive: false },
    ];
    const snapshots = states.map(editorUiRevision);
    const transitions = snapshots.filter((snapshot, index) => index === 0 || snapshot !== snapshots[index - 1]);

    expect(transitions).toEqual([0, -1, 2_052]);
  });

  it("still invalidates the imperative renderer for every token and model swap", () => {
    const model = {};
    expect(editorRenderStateChanged(
      { model, renderToken: 8 },
      { model, renderToken: 7 },
    )).toBe(true);
    expect(editorRenderStateChanged(
      { model: {}, renderToken: 0 },
      { model, renderToken: 0 },
    )).toBe(true);
    expect(editorRenderStateChanged(
      { model, renderToken: 8 },
      { model, renderToken: 8 },
    )).toBe(false);
  });

  it("wires render tokens outside React and cleans up the subscriber and frame", () => {
    const source = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");
    const start = source.indexOf("Streamed jobs publish faster than React can commit");
    const end = source.indexOf("useEffect(() => { controllerRef.current?.setEditing", start);
    const integration = source.slice(start, end);

    expect(source).toContain("useEditorStore(editorUiRevision)");
    expect(source).not.toContain("useEditorStore((state) => state.renderToken)");
    expect(integration).toContain("useEditorStore.subscribe");
    expect(integration).toContain("if (frame !== 0) return;");
    expect(integration).toContain("unsubscribe();");
    expect(integration).toContain("cancelAnimationFrame(frame)");
  });

  it("subscribes history-only revisions and publishes stroke group boundaries", () => {
    const source = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");
    const historyStart = source.indexOf("const visibleHistory = useMemo");
    const historyEnd = source.indexOf("// Preferences are durable", historyStart);
    const visibleHistory = source.slice(historyStart, historyEnd);
    const dragStart = source.indexOf("const handleEditDrag = useCallback");
    const dragEnd = source.indexOf("One click, interpreted by whichever tool", dragStart);
    const drag = source.slice(dragStart, dragEnd);

    expect(source).toContain("const editHistoryRevision = useEditorStore((state) => state.historyRevision);");
    expect(visibleHistory).toContain("editHistoryRevision");
    expect(drag).toContain("editor.mutate((model) => model.beginGroup(label));");
    expect(drag).toContain("editor.mutate((model) => model.endGroup());");
  });
});
