import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const APP_SOURCE = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8").replace(/\r\n?/g, "\n");

describe("scene replacement flow", () => {
  it("settles guarded generator cancellations after entering the busy phase", () => {
    const settleStart = APP_SOURCE.indexOf("const settleCancelledReplacement");
    const settleEnd = APP_SOURCE.indexOf("}, [setPhase]);", settleStart);
    expect(settleStart).toBeGreaterThanOrEqual(0);
    expect(settleEnd).toBeGreaterThan(settleStart);
    expect(APP_SOURCE.slice(settleStart, settleEnd)).toContain('"exporting-data"');

    const generatorStart = APP_SOURCE.indexOf("const runGenerator");
    const generatorEnd = APP_SOURCE.indexOf("const runImageTool", generatorStart);
    const generator = APP_SOURCE.slice(generatorStart, generatorEnd);
    const busyStart = generator.indexOf('setPhase("exporting-data")');
    expect(generatorStart).toBeGreaterThanOrEqual(0);
    expect(generatorEnd).toBeGreaterThan(generatorStart);
    expect(busyStart).toBeGreaterThanOrEqual(0);

    const guardedReturns = [...generator.slice(busyStart).matchAll(
      /if \(canReplace && !canReplace\(\)\)([\s\S]{0,100}?return;)/g,
    )];
    expect(guardedReturns.length).toBeGreaterThan(0);
    for (const guard of guardedReturns) {
      expect(guard[1]).toContain("settleCancelledReplacement();");
    }
  });

  it("serializes a generator with saves and releases the shared write lock", () => {
    const generatorStart = APP_SOURCE.indexOf("const runGenerator");
    const generatorEnd = APP_SOURCE.indexOf("const runImageTool", generatorStart);
    const generator = APP_SOURCE.slice(generatorStart, generatorEnd);
    const captureSource = generator.indexOf("const source = sourceBytesRef.current");

    expect(generator).toContain("while (saveInFlightRef.current) await saveSettledRef.current;");
    expect(generator.indexOf("saveInFlightRef.current = true;")).toBeLessThan(captureSource);
    expect(generator.indexOf("saveSettledRef.current = writeSettled;")).toBeLessThan(captureSource);
    expect(generator).toContain("if (isAbortError(caught)) {\n        settleCancelledReplacement();");
    expect(generator).toContain("finally {");
    expect(generator).toContain("saveInFlightRef.current = false;");
    expect(generator).toContain("settleWrite();");
  });

  it("freezes blank-preview approval before confirming and claiming the lock", () => {
    const generatorStart = APP_SOURCE.indexOf("const runGenerator");
    const generatorEnd = APP_SOURCE.indexOf("const runImageTool", generatorStart);
    const generator = APP_SOURCE.slice(generatorStart, generatorEnd);
    const capture = generator.indexOf("const approvedReplacement");
    const confirm = generator.indexOf("if (blankPreview && !await confirmDiscardEdits()) return;");
    const acquire = generator.indexOf("saveInFlightRef.current = true;");

    expect(capture).toBeGreaterThanOrEqual(0);
    expect(capture).toBeLessThan(confirm);
    expect(confirm).toBeLessThan(acquire);
    expect(generator).toContain("const replacement = approvedReplacement ??");
  });

  it("drains consecutive writers before discard checks continue", () => {
    const waitStart = APP_SOURCE.indexOf("const waitForMapWrites");
    const waitEnd = APP_SOURCE.indexOf("const adoptPathChanges", waitStart);
    const wait = APP_SOURCE.slice(waitStart, waitEnd);

    expect(wait).toContain("while (saveInFlightRef.current) await saveSettledRef.current;");
    expect(APP_SOURCE).toContain("if (confirmed) await waitForMapWrites();");
  });

  it("reuses one approved checkpoint when closing into a successor tab", () => {
    const activationStart = APP_SOURCE.indexOf("const activateWorkspaceMap");
    const activationEnd = APP_SOURCE.indexOf("const clearScene", activationStart);
    const activation = APP_SOURCE.slice(activationStart, activationEnd);
    const closeStart = APP_SOURCE.indexOf("const closeWorkspaceEntry");
    const closeEnd = APP_SOURCE.indexOf("const cancelActiveLoad", closeStart);
    const close = APP_SOURCE.slice(closeStart, closeEnd);

    expect(activation).toContain("approvedReplacement?: SceneReplacementCheckpoint");
    expect(activation).toContain("if (!approvedReplacement && !await confirmDiscardEdits()) return;");
    expect(close).toContain("await activateWorkspaceMap(successor, replacement);");
  });

  it("keeps the live edit plan in append snapshots after autosave", () => {
    const appendStart = APP_SOURCE.indexOf("const appendBaseBytes");
    const appendEnd = APP_SOURCE.indexOf("const runGenerator", appendStart);
    const append = APP_SOURCE.slice(appendStart, appendEnd);

    expect(append).not.toContain("model?.dirty");
    expect(append).toContain("model.plan(");
    expect(append).toContain("projectDomainExportPlan(");
    expect(append).toContain("session.actorProjection");
    expect(append.match(/await editMapFile\(/g)).toHaveLength(2);
  });

  it("treats foreground overwrite as a write-only checkpoint", () => {
    const saveStart = APP_SOURCE.indexOf("const saveEdits");
    const saveEnd = APP_SOURCE.indexOf("const saveEditsRef", saveStart);
    const save = APP_SOURCE.slice(saveStart, saveEnd);

    expect(saveStart).toBeGreaterThanOrEqual(0);
    expect(saveEnd).toBeGreaterThan(saveStart);
    expect(save).toContain('if (mode === "overwrite" && !session.coordinator.dirty) return true;');
    expect(save.indexOf('if (mode === "overwrite" && !session.coordinator.dirty) return true;'))
      .toBeLessThan(save.indexOf("await encodeCugcProject("));
    expect(save).toContain("useEditorStore.getState().markSaved(model, contentRevision)");
    expect(save).toContain("await encodeCugcProject(");
    expect(save).not.toContain("adoptWrittenFile(");
    expect(save).not.toContain("compileMapFile(");
    expect(save).not.toMatch(/\bsourceBytesRef\.current\s*=(?!=)/);
    expect(save).not.toContain("beginSession(");
  });
});
