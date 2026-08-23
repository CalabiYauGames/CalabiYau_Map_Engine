import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const APP_SOURCE = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");

function sourceBetween(startText: string, endText: string): string {
  const start = APP_SOURCE.indexOf(startText);
  const end = APP_SOURCE.indexOf(endText, start);
  expect(start, startText).toBeGreaterThanOrEqual(0);
  expect(end, endText).toBeGreaterThan(start);
  return APP_SOURCE.slice(start, end);
}

describe("App special settings integration", () => {
  it("gates G and V behind an idle edit model and ignores repeated open commands", () => {
    const keyboard = sourceBetween("The editor's keyboard.", "const openEditMenu");
    const gestureGuard = keyboard.indexOf("EDIT_GESTURE_BLOCKED_COMMANDS.some");
    const editGate = keyboard.indexOf("if (!editor.enabled || !editor.model) return;");
    const towerCommand = keyboard.indexOf('if (matches("tower-module-settings"))');
    const selectionCommand = keyboard.indexOf('if (matches("selection-parameters"))');

    expect(gestureGuard).toBeGreaterThanOrEqual(0);
    expect(editGate).toBeGreaterThan(gestureGuard);
    expect(towerCommand).toBeGreaterThan(editGate);
    expect(selectionCommand).toBeGreaterThan(towerCommand);
    expect(keyboard).toMatch(
      /if \(matches\("tower-module-settings"\)\) \{[\s\S]*?event\.preventDefault\(\);[\s\S]*?if \(!event\.repeat\) openTowerModuleSettings\(\);[\s\S]*?return;/,
    );
    expect(keyboard).toMatch(
      /if \(matches\("selection-parameters"\)\) \{[\s\S]*?event\.preventDefault\(\);[\s\S]*?if \(!event\.repeat\) openSelectionParameters\(\);[\s\S]*?return;/,
    );
  });

  it("blocks model commands for every uncommitted drag while preserving two-point Esc cancellation", () => {
    const keyboard = sourceBetween("The editor's keyboard.", "const openEditMenu");
    const dragGate = keyboard.indexOf("const dragActive = editor.drag !== null");
    const pointCancel = keyboard.indexOf('if (pointRegionPending && matches("editor-cancel"))');
    const gestureGuard = keyboard.indexOf("EDIT_GESTURE_BLOCKED_COMMANDS.some");

    expect(dragGate).toBeGreaterThanOrEqual(0);
    expect(pointCancel).toBeGreaterThan(dragGate);
    expect(gestureGuard).toBeGreaterThan(pointCancel);
    expect(keyboard).toContain("controllerRef.current?.cancelPointRegion();");
    expect(keyboard).toContain("controllerRef.current?.hasActiveEditGesture() === true");
    expect(keyboard).toContain("dragActive || editor.editJobActive");
    expect(keyboard).not.toContain('editor.drag?.kind === "stroke"');
  });

  it("opens only supported G selections and valid push-tower mode settings", () => {
    const selection = sourceBetween("const openSelectionParameters", "const openTowerModuleSettings");
    const tower = sourceBetween("const openTowerModuleSettings", "/** Undo and redo wait");

    expect(selection).toContain("!editor.enabled || !model || !catalog || editor.drag || editor.editJobActive");
    expect(selection).toContain("const actors = model.selection");
    expect(selection).toContain("if (actors.length === 0) return false;");
    expect(selection).toContain("actors.every((actor) => actor.itemId === itemId)");
    expect(selection).toContain("!item || item.customProperty.length === 0");
    expect(selection).toContain("item.customDefaults[index]");
    expect(selection).toContain("setSelectionParametersSession({");
    expect(selection).toContain("model,");
    expect(selection).toContain("gameMode: effectiveSettingsRef.current.gameMode");

    expect(tower).toContain("!editor.enabled || !model || editor.drag || editor.editJobActive");
    expect(tower).toContain("if (effectiveSettingsRef.current.gameMode !== 21) return false;");
    expect(tower).toContain("const params = model.mosaSettingsParams();");
    expect(tower).toContain("initial = decodeMosaSettings(params);");
    expect(tower).toContain('setError(`模块设置读取失败：${messageFor(cause)}`);');
    expect(tower).toContain("return false;");
    expect(tower.indexOf("decodeMosaSettings(params)")).toBeLessThan(tower.indexOf("setTowerModuleSettingsSession"));
  });

  it("applies each frozen session once and refuses a replacement model", () => {
    const dialogs = sourceBetween("<SelectionParametersDialog", "<ConfirmDialog");
    const selectionEnd = dialogs.indexOf("<TowerModuleSettingsDialog");
    expect(selectionEnd).toBeGreaterThan(0);
    const selection = dialogs.slice(0, selectionEnd);
    const tower = dialogs.slice(selectionEnd);

    expect(selection).toContain("const session = selectionParametersSession;");
    expect(selection).toContain("if (!session || editor.model !== session.model) return;");
    expect(selection).toContain("model.setParams(actorIds, values)");
    expect(selection).toContain("gameMode={selectionParametersSession?.gameMode ?? effectiveMapSettings.gameMode}");
    expect(selection).not.toContain("model.setParams(model.selection");
    expect(selection.match(/model\.setParams\(/g)).toHaveLength(1);

    expect(tower).toContain("const session = towerModuleSettingsSession;");
    expect(tower).toContain(
      "if (!session || editor.model !== session.model || effectiveSettingsRef.current.gameMode !== 21) return false;",
    );
    expect(tower.indexOf("encodeMosaSettings(settings)")).toBeLessThan(tower.indexOf("model.setMosaSettingsParams(params)"));
    expect(tower.match(/model\.setMosaSettingsParams\(/g)).toHaveLength(1);
  });

  it("closes captured sessions when their model, edit mode, or game mode expires", () => {
    const lifecycle = sourceBetween("G captures one model and one selection", "const buildXValue");

    expect(lifecycle).toMatch(
      /useEffect\(\(\) => \{\s*setSelectionParametersSession\(null\);\s*setTowerModuleSettingsSession\(null\);\s*setMapOptimizationKind\(null\);\s*\}, \[editModel\]\);/,
    );
    expect(lifecycle).toMatch(
      /if \(!editing\) \{\s*setSelectionParametersSession\(null\);\s*setTowerModuleSettingsSession\(null\);\s*\}/,
    );
    expect(lifecycle).toContain("}, [editing]);");
    expect(lifecycle).toContain(
      "if (effectiveMapSettings.gameMode !== 21) setTowerModuleSettingsSession(null);",
    );
    expect(lifecycle).toContain("}, [effectiveMapSettings.gameMode]);");
  });
});
