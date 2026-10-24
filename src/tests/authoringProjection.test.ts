// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ProjectModel, type NativeBaselineDescriptor } from "../project/model";

const BASELINE: NativeBaselineDescriptor = {
  source: "generated",
  path: "native/base.data",
  profileId: "native-v7-default",
  profileRevision: 1,
  gameBuildId: "projection-test",
  dataFileVersion: 7,
  baseGameMode: 13,
  baseMapSize: 128,
  byteLength: 64,
  sha256: "00".repeat(32),
  writerBuildId: "writer-test",
  parserBuildId: "parser-test",
  sourceActorCount: 1,
  sourceAnchorDigest: "11".repeat(32),
};

function model(): ProjectModel {
  return ProjectModel.create({
    id: "project-1",
    name: "Projection",
    settings: {
      mapName: "Projection",
      gameMode: 13,
      mapSize: 128,
      skyLevelNameIndex: 0,
      groundNameIndex: 0,
    },
    nativeBaseline: BASELINE,
    actors: [{
      id: "stable-actor",
      itemId: 7,
      actorId: 0,
      transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 },
      color: null,
      params: [],
    }],
  }, { idFactory: () => "unexpected-replacement" });
}

describe("authoring Actor projection", () => {
  it("lets the session projection preserve an Ord-zero Actor id after direct content edits", () => {
    const project = model();
    project.commands.createSceneObject({
      id: "object-1",
      name: "Stable object",
      memberActorIds: ["stable-actor"],
    });

    const synchronized = project.commands.synchronizeMaterializedActors([{
      sourceKey: -1,
      projectId: "stable-actor",
      itemId: 7,
      actorId: 0,
      transform: { mode: 1, cell: [5, 0, 0], rotationIndex: 0 },
      color: [12, 34, 56],
      params: [99],
    }]);

    expect(synchronized.actorIdBySourceKey).toEqual({ "-1": "stable-actor" });
    expect(synchronized.addedActorIds).toEqual([]);
    expect(synchronized.removedActorIds).toEqual([]);
    expect(project.actors.map((actor) => actor.id)).toEqual(["stable-actor"]);
    expect(project.actor("stable-actor")).toMatchObject({
      transform: { mode: 1, cell: [5, 0, 0], rotationIndex: 0 },
      color: [12, 34, 56],
      params: [99],
    });
    expect(project.sceneObject("object-1")?.memberActorIds).toEqual(["stable-actor"]);
  });

  it("wires projection, detached materialization and frozen save status through App", () => {
    const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    expect(app).toContain("actorProjection: Map<number, string>");
    expect(app).toContain("const savedActors = editor.savedActors()");
    expect(app).toContain("const projectId = projection.get(actor.id)");
    expect(app).toContain("return new Map(savedActors.flatMap((actor) =>");
    expect(app).toContain("session.actorProjection = synchronizeProjectMaterialization(");
    expect(app.match(/attachEditorModel\(session, useEditorStore\.getState\(\)\.model\)/g)).toHaveLength(4);
    expect(app).toContain("session.actorProjection.set(editorId, projectId)");
    expect(app).toContain("activeSaveRevision !== null");
    expect(app).toContain("`Saving r${activeSaveRevision}`");
  });

  it("preflights CUGC identity and isolates generator previews from the old session", () => {
    const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    const importStart = app.indexOf("const importSource = useCallback");
    const importEnd = app.indexOf("const importMobileFiles", importStart);
    const importing = app.slice(importStart, importEnd);
    expect(importing.indexOf("fingerprintSaveTarget(target, verifyCugcCandidate)"))
      .toBeLessThan(importing.indexOf("await presentCompiled(compiled"));
    expect(importing).toContain("assertCugcFingerprintMatchesPrepared(prepared, expectedFingerprint)");

    const generatorStart = app.indexOf("const runGenerator = useCallback");
    const generatorEnd = app.indexOf("const runImageTool", generatorStart);
    const generator = app.slice(generatorStart, generatorEnd);
    expect(generator).toContain("publishProjectSession(null)");
    expect(generator).toContain("adoptOrigin(null)");
    expect(generator).toContain("markGenerated(true)");
  });

  it("routes every history surface through the combined Project and Editor timeline", () => {
    const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    const keyboardStart = app.indexOf("The editor's keyboard.");
    const keyboardEnd = app.indexOf("const openEditMenu", keyboardStart);
    const keyboard = app.slice(keyboardStart, keyboardEnd);
    const hintsStart = app.indexOf("const shortcutHints = useMemo");
    const toolbarStart = app.indexOf("<TopToolbar", hintsStart);
    const toolbarEnd = app.indexOf("<div className=\"workspace\">", toolbarStart);
    const hintsAndToolbar = app.slice(hintsStart, toolbarEnd);
    const historyPanelStart = app.indexOf("<HistoryPanel", toolbarEnd);
    const historyPanelEnd = app.indexOf("</StatusBar>", historyPanelStart);
    const historyPanel = app.slice(historyPanelStart, historyPanelEnd);

    expect(keyboardStart).toBeGreaterThanOrEqual(0);
    expect(keyboardEnd).toBeGreaterThan(keyboardStart);
    expect(hintsStart).toBeGreaterThanOrEqual(0);
    expect(toolbarStart).toBeGreaterThan(hintsStart);
    expect(toolbarEnd).toBeGreaterThan(toolbarStart);
    expect(historyPanelStart).toBeGreaterThan(toolbarEnd);
    expect(historyPanelEnd).toBeGreaterThan(historyPanelStart);
    expect(keyboard).toMatch(
      /if \(matches\("editor-redo"\)\) \{[\s\S]*?runHistory\("redo"\);[\s\S]*?return;/,
    );
    expect(keyboard).toMatch(
      /if \(matches\("editor-undo"\)\) \{[\s\S]*?runHistory\("undo"\);[\s\S]*?return;/,
    );
    expect(keyboard).toMatch(
      /openTowerModuleSettings,\s*runHistory,\s*saveEdits,\s*saveUgcpPrefabDraft,\s*stepRegionFace,/,
    );
    expect(hintsAndToolbar).toContain("canUndo: !editJobActive && historyAvailable(editDrag) && combinedCanUndo");
    expect(hintsAndToolbar).toContain("canRedo: !editJobActive && historyAvailable(editDrag) && combinedCanRedo");
    expect(hintsAndToolbar).toContain(
      "canUndo={!projectReadOnly && !editJobActive && historyAvailable(editDrag) && combinedCanUndo}",
    );
    expect(hintsAndToolbar).toContain(
      "canRedo={!projectReadOnly && !editJobActive && historyAvailable(editDrag) && combinedCanRedo}",
    );
    expect(hintsAndToolbar).toContain('onUndo={() => runHistory("undo")}');
    expect(hintsAndToolbar).toContain('onRedo={() => runHistory("redo")}');
    expect(app).toContain("const visibleHistory = useMemo(() =>");
    expect(app).toContain("return combineHistoryTimeline(");
    expect(historyPanel).toContain("timeline={visibleHistory.timeline}");
    expect(historyPanel).toContain("cursor={visibleHistory.cursor}");
  });

  it("blocks timeline jumps and moves the Editor side before composite Project history", () => {
    const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    const historyStateStart = app.indexOf("function combinedHistoryState(");
    const historyStateEnd = app.indexOf("function isNewDirectoryCugcSaveTarget(", historyStateStart);
    const historyState = app.slice(historyStateStart, historyStateEnd);
    const adapterStart = app.indexOf("const mcpAdapter = useMemo");
    const adapterEnd = app.indexOf("useMapEngineMcpBridge(mcpAdapter)", adapterStart);
    const adapter = app.slice(adapterStart, adapterEnd);
    const runStart = app.indexOf("const runHistory = useCallback");
    const jumpStart = app.indexOf("const jumpHistory = useCallback", runStart);
    const actionStart = app.indexOf("const runProjectAction = useCallback", jumpStart);
    const runHistory = app.slice(runStart, jumpStart);
    const genericComposite = runHistory.slice(runHistory.indexOf("if (scopedEntry && domain) {"));
    const jumpHistory = app.slice(jumpStart, actionStart);

    expect(runStart).toBeGreaterThanOrEqual(0);
    expect(jumpStart).toBeGreaterThan(runStart);
    expect(actionStart).toBeGreaterThan(jumpStart);
    expect(app).toContain("disabled={projectReadOnly || visibleHistory.requiresCoordinatedTraversal");
    expect(jumpHistory).toContain("const currentView = combineHistoryTimeline(");
    expect(jumpHistory).toContain("if (currentView.requiresCoordinatedTraversal) return;");

    expect(runHistory).toContain("editor.historyStateToken === expectedState");
    expect(runHistory).toContain("editor.contentRevision === expectedContentRevision");
    expect(runHistory).toContain("moveEditorToCheckpoint(editorTarget, editorTargetContentRevision)");
    expect(runHistory).toContain("moveEditorToCheckpoint(expectedState, expectedContentRevision)");
    const targetMove = genericComposite.indexOf("moveEditorToCheckpoint(editorTarget, editorTargetContentRevision)");
    const projectionMove = genericComposite.indexOf("if (!domain.commands.undo())");
    const domainCheckpointStop = genericComposite.indexOf("if (!domainAtCheckpoint)");
    expect(targetMove).toBeGreaterThan(domainCheckpointStop);
    expect(targetMove).toBeLessThan(projectionMove);
    expect(targetMove).toBeLessThan(genericComposite.indexOf("domain.commands.undo() : domain.commands.redo()"));
    expect(genericComposite).toMatch(/if \(scopedEntry && domain\) \{[\s\S]*?if \(!editorAtCheckpoint\) \{[\s\S]*?if \(!moved\) setError\([\s\S]*?return;/);
    expect(runHistory.indexOf("if (scopedEntry && domain)"))
      .toBeLessThan(runHistory.indexOf("const domainLabel"));
    expect(genericComposite.slice(domainCheckpointStop, targetMove)).toContain("未移动场景或 Project");
    expect(runHistory).toContain("checkpointDomainLabel === scopedEntry.label");
    expect(runHistory).toContain("domainCommandLabel !== scopedEntry.label");
    expect(runHistory).toMatch(
      /if \(scopedEntry\?\.projectionCoverage[\s\S]*?while \(domain\.undoLabel === PROJECT_PROJECTION_HISTORY_LABEL\)[\s\S]*?domain\.commands\.undo\(\)/,
    );
    expect(runHistory).toContain("session.actorProjection = synchronizeProjectMaterialization(");
    expect(runHistory).toContain("const projectionRestored = restoreProjectionHistory(projectionUndoCount)");
    expect(runHistory).toContain("if (projectHistoryAttempted) publishProjectSession(session)");
    expect(runHistory).toContain("已停止以避免状态分叉");
    expect(historyStateStart).toBeGreaterThanOrEqual(0);
    expect(historyStateEnd).toBeGreaterThan(historyStateStart);
    expect(historyState).toContain("domain.undoLabel === undoEntry.label");
    expect(historyState).toContain("domain.redoLabel === redoEntry.label");
    expect(historyState).toContain("editor?.historyStateToken === undoEntry.editorStateAfter");
    expect(historyState).toContain("editor?.historyStateToken === redoEntry.editorStateBefore");
    expect(app).toContain(
      "} = combinedHistoryState(projectSession, editModel, prefabEditSession !== null, projectHistoryBridge);",
    );
    expect(adapterStart).toBeGreaterThan(actionStart);
    expect(adapterEnd).toBeGreaterThan(adapterStart);
    expect(adapter).toContain(
      "const history = combinedHistoryState(session, editor.model, prefabActive, projectHistoryBridgeRef.current);",
    );
    expect(adapter).toContain("...history,");
    expect(adapter).toContain("runHistory(direction);");
  });

  it("rolls failed composite actions back by opaque state and only then discards redo", () => {
    const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    const actionStart = app.indexOf("const runProjectAction = useCallback");
    const actionEnd = app.indexOf("const createProjectObject", actionStart);
    const action = app.slice(actionStart, actionEnd);

    expect(action).toContain("const editorStateBefore = editor.historyStateToken");
    expect(action).toContain("session.materializationBaseEditorState !== editor.historyStateToken");
    expect(action).toContain("liveModel.jumpHistoryState(editorStateBefore)");
    expect(action).toContain("liveModel.historyStateToken === editorStateBefore");
    expect(action.indexOf("if (editorRolledBack) liveModel.discardRedo()"))
      .toBeGreaterThan(action.indexOf("liveModel.contentRevision === editorContentRevisionBefore"));
  });

  it("treats successful Project-only commands as a new Editor history branch", () => {
    const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    const helperStart = app.indexOf("function discardEditorRedoBranch");
    const helperEnd = app.indexOf("function projectActorForEditor", helperStart);
    const actionStart = app.indexOf("const runProjectAction = useCallback");
    const actionEnd = app.indexOf("const createProjectObject", actionStart);
    const exchangeStart = app.indexOf("const recordProjectExchangeHistory = useCallback");
    const exchangeEnd = app.indexOf("const exportProjectPrefabDefinition", exchangeStart);
    const helper = app.slice(helperStart, helperEnd);
    const action = app.slice(actionStart, actionEnd);
    const exchange = app.slice(exchangeStart, exchangeEnd);

    expect(helperStart).toBeGreaterThanOrEqual(0);
    expect(helper).toContain("editorState.model !== editor || !editor.canRedo");
    expect(helper).toContain("liveModel.discardRedo()");
    expect(action).toContain("if (execution.changed) discardEditorRedoBranch(editor)");
    expect(action.indexOf("discardEditorRedoBranch(editor)"))
      .toBeLessThan(action.indexOf("projectHistoryBridgeRef.current.undo.push"));
    expect(exchange).toContain("if (!domain || !changed) return");
    expect(exchange).toContain("discardEditorRedoBranch(editor)");
    expect(exchange.indexOf("discardEditorRedoBranch(editor)"))
      .toBeLessThan(exchange.indexOf("projectHistoryBridgeRef.current.undo.push"));
  });

  it("covers save synchronization with the retained Editor branch before any I/O", () => {
    const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    const helperStart = app.indexOf("function replaceProjectProjectionCoverage");
    const helperEnd = app.indexOf("function projectActorForEditor", helperStart);
    const helper = app.slice(helperStart, helperEnd);
    const saveStart = app.indexOf("const saveEdits = useCallback");
    const saveEnd = app.indexOf("const exportNativeData = useCallback", saveStart);
    const save = app.slice(saveStart, saveEnd);
    const syncDepth = save.indexOf("const domainUndoDepthBeforeSync = session.model.undoDepth");
    const synchronization = save.indexOf("session.actorProjection = synchronizeProjectMaterialization(");
    const coverage = save.indexOf("replaceProjectProjectionCoverage(projectHistoryBridgeRef.current, session, model)");

    expect(syncDepth).toBeGreaterThanOrEqual(0);
    expect(syncDepth).toBeLessThan(synchronization);
    expect(synchronization).toBeLessThan(coverage);
    expect(save).toContain("session.model.undoDepth !== domainUndoDepthBeforeSync");
    expect(coverage).toBeLessThan(save.indexOf("const contentRevision = model.contentRevision"));
    expect(coverage).toBeLessThan(save.indexOf("await encodeCugcProject("));
    expect(helper).toContain("editor.persistentHistoryTransitionsFrom(base)");
    expect(helper).toContain("transition.applied");
    expect(helper).toContain("!transition.applied");
  });

  it("synchronizes Editor deletion into Project before freezing native export plans", () => {
    const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    const exportStart = app.indexOf("const exportNativeData = useCallback");
    const exportEnd = app.indexOf("const saveEditsRef", exportStart);
    const exporting = app.slice(exportStart, exportEnd);
    const synchronization = exporting.indexOf("session.actorProjection = synchronizeProjectMaterialization(");
    const editorPlan = exporting.indexOf("const plan = model.plan(");
    const domainPlan = exporting.indexOf("projectDomainExportPlan(");

    expect(synchronization).toBeGreaterThanOrEqual(0);
    expect(synchronization).toBeLessThan(editorPlan);
    expect(editorPlan).toBeLessThan(domainPlan);
    expect(exporting).toContain("replaceProjectProjectionCoverage(projectHistoryBridgeRef.current, session, model)");
  });
});
