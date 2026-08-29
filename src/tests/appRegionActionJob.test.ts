import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const APP_SOURCE = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");

function sourceBetween(startText: string, endText: string): string {
  const start = APP_SOURCE.indexOf(startText);
  const end = APP_SOURCE.indexOf(endText, start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return APP_SOURCE.slice(start, end);
}

describe("App streamed region action integration", () => {
  it("cancels jobs on model replacement and component unmount", () => {
    const lifecycle = sourceBetween(
      "A region job belongs to exactly one mutable model",
      "/** The clipboard as it would land right now",
    );

    expect(lifecycle).toContain("useEditorStore.subscribe");
    expect(lifecycle).toContain("if (state.model === currentModel) return;");
    expect(lifecycle).toContain("current.abort();");
    expect(lifecycle).toContain("return () => {");
    expect(lifecycle).toContain("unsubscribe();");
    expect(lifecycle.match(/abortCurrent\(\);/g)).toHaveLength(2);
  });

  it("serializes commands and limits publishing and errors to the captured model", () => {
    const apply = sourceBetween("const applyRegion = useCallback", "/** Push the armed face");

    expect(apply).not.toContain("regionJobAbortRef.current?.abort();");
    expect(apply).toContain("editor.beginEditJob(model)");
    expect(apply).toContain("current.publishEditJob(model);");
    expect(apply).toContain("useEditorStore.getState().endEditJob(model);");
    expect(apply.indexOf("const previousSettled = regionJobSettledRef.current;"))
      .toBeLessThan(apply.indexOf("const settled = previousSettled"));
    expect(apply).toContain("previousSettled.then(execute, execute)");
    expect(apply).toContain("abort.signal.aborted || current.model !== model");
    expect(apply).toContain('result?.status === "failed"');
    expect(apply).toContain("setError(messageFor(result.error));");
  });

  it("does not let an older completion clear the replacement job", () => {
    const apply = sourceBetween("const applyRegion = useCallback", "/** Push the armed face");

    expect(apply).toContain("if (regionJobAbortRef.current === abort) regionJobAbortRef.current = null;");
    expect(apply).toContain("if (regionJobSettledRef.current !== settled) return;");
    expect(apply).toContain("regionJobSettledRef.current = null;");
    expect(apply).not.toContain("applyRegionAction(");
    expect(APP_SOURCE).toContain('import { runRegionActionJob, type RegionActionRequest } from "./editor/regionAction";');
  });

  it("routes Delete to a standing region without queuing repeated scans", () => {
    const keyboard = sourceBetween("The editor's keyboard.", "const openEditMenu = useCallback");
    const start = keyboard.indexOf('if (matches("editor-delete"))');
    const end = keyboard.indexOf("// A box does nothing", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const deletion = keyboard.slice(start, end);

    expect(deletion).toContain("if (!selection.length && !editor.regionBox) return;");
    expect(deletion).toContain("event.preventDefault();");
    expect(deletion).toContain("if (editor.regionBox)");
    expect(deletion).toContain('if (!event.repeat) applyRegion("erase");');
    expect(deletion.indexOf("if (editor.regionBox)"))
      .toBeLessThan(deletion.indexOf("deleteProjectPrefabInstance(prefabInstanceId)"));
  });

  it("rejects save and ordinary editor commands while a region job owns the model", () => {
    const save = sourceBetween("const saveEdits = useCallback", "/** The latest `saveEdits`");

    expect(save).toContain("editor.drag || editor.editJobActive");
    expect(save.indexOf("editor.editJobActive")).toBeLessThan(save.indexOf("const plan = model.plan"));
    expect(APP_SOURCE).toContain('editor.editJobActive && command !== "region-apply"');
    expect(APP_SOURCE).toContain("if (editor.editJobActive) return;");
  });
});
