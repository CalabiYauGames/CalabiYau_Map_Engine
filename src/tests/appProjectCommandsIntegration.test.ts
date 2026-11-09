import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { saveMapFile } from "../fs/mapRoots";
import {
  NATIVE_V6_COMPAT_PROFILE,
  NATIVE_V7_DEFAULT_PROFILE,
  nativeProfileForDataFileVersion,
} from "../project/nativeBaseline";

const APP_SOURCE = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8").replace(/\r\n?/g, "\n");
const PROJECT_PREVIEWS_SOURCE = readFileSync(
  resolve(process.cwd(), "src/ui/project/ProjectPreviews.tsx"),
  "utf8",
).replace(/\r\n?/g, "\n");

function sourceBetween(source: string, startText: string, endText: string): string {
  const start = source.indexOf(startText);
  const end = source.indexOf(endText, start);
  expect(start, startText).toBeGreaterThanOrEqual(0);
  expect(end, endText).toBeGreaterThan(start);
  return source.slice(start, end);
}

function expectInOrder(source: string, snippets: readonly string[]): void {
  let previous = -1;
  for (const snippet of snippets) {
    const current = source.indexOf(snippet, previous + 1);
    expect(current, snippet).toBeGreaterThan(previous);
    previous = current;
  }
}

function appCallback(name: string, nextName: string): string {
  return sourceBetween(APP_SOURCE, `const ${name} = useCallback`, `const ${nextName}`);
}

function appConst(name: string): string {
  const startText = `  const ${name} =`;
  const start = APP_SOURCE.indexOf(startText);
  expect(start, startText).toBeGreaterThanOrEqual(0);
  const remaining = APP_SOURCE.slice(start + startText.length);
  const next = remaining.search(/\n  const [A-Za-z_$][\w$]*\s*=/);
  expect(next, `declaration following ${name}`).toBeGreaterThanOrEqual(0);
  return APP_SOURCE.slice(start, start + startText.length + next);
}

describe("App Project Object / Prefab command integration", () => {
  it("keeps empirical dye masks out of native scene and Prefab stage loading", () => {
    expect(APP_SOURCE).not.toContain("partialDyeMasks");
    expect(APP_SOURCE).toContain("controller.ensurePrefabStageOverlay(");
    expect(APP_SOURCE).toContain("controller.load(");
  });
  it("binds every ProjectPreviewCommands callback to the intended App command", () => {
    const interfaceSource = sourceBetween(
      PROJECT_PREVIEWS_SOURCE,
      "export interface ProjectPreviewCommands {",
      "\n}",
    );
    const interfaceCallbacks = [...interfaceSource.matchAll(/^\s*(on[A-Z]\w+)\??\(/gm)]
      .map((match) => match[1])
      .sort();
    const memo = sourceBetween(
      APP_SOURCE,
      "const projectCommands = useMemo<ProjectPreviewCommands>(() => ({",
      "/**\n   * Write the current edit snapshot.",
    );
    const objectLiteral = sourceBetween(
      memo,
      "const projectCommands = useMemo<ProjectPreviewCommands>(() => ({",
      "  }), [",
    );
    const bindings = Object.fromEntries(
      [...objectLiteral.matchAll(/^\s*(on[A-Z]\w+):\s*([A-Za-z_$][\w$]*),?$/gm)]
        .map((match) => [match[1], match[2]]),
    );

    expect(bindings).toEqual({
      onCreateObject: "createProjectObject",
      onCreatePrefabFromSelection: "createProjectPrefabFromSelection",
      onTransformObject: "transformProjectObject",
      onCopyObject: "copyProjectObject",
      onDeleteObject: "deleteProjectObject",
      onUnpackObject: "unpackProjectObject",
      onCreatePrefab: "createProjectPrefab",
      onReplaceObjectWithPrefab: "replaceProjectObjectWithPrefab",
      onBeginPrefabPlacement: "beginProjectPrefabPlacement",
      onDetachPrefabInstance: "detachProjectPrefabInstance",
      onCopyPrefabInstance: "copyProjectPrefabInstance",
      onTransformPrefabInstance: "transformProjectPrefabInstance",
      onDeletePrefabInstance: "deleteProjectPrefabInstance",
      onUpdatePrefabFromSelection: "updateProjectPrefabFromSelection",
      onEditPrefab: "beginProjectPrefabEditing",
      onPropagatePrefab: "propagateProjectPrefab",
      onDeletePrefab: "deleteProjectPrefab",
      onExportPrefabDefinition: "exportProjectPrefabDefinition",
      onImportUgcp: "importProjectUgcp",
    });
    expect(Object.keys(bindings).sort()).toEqual(interfaceCallbacks);
    expect(objectLiteral).toContain("selection: projectPreviewSelection");
    expect(objectLiteral).toContain("disabled: busy || !projectAuthoringAvailable");
    expect(APP_SOURCE).toContain("const projectAuthoringAvailable = Boolean(");
    expect(APP_SOURCE).toContain("projectSession?.model");
    expect(APP_SOURCE).toContain("&& editModel");
    expect(APP_SOURCE).toContain("&& !projectSession.readOnlyReason");
    expect(APP_SOURCE).toContain("&& !generatedUnsaved");
    expect(APP_SOURCE).toContain(
      "onImportPrefabPackage={projectAuthoringAvailable ? importProjectUgcp : undefined}",
    );
    expect(APP_SOURCE).toContain("onPreviewPrefabPackage={previewUgcpPrefabPackage}");
    expect(APP_SOURCE).toContain("projectCommands={projectCommands}");
    expect(APP_SOURCE).toContain("projectPreview={projectPreview}");
    expect(APP_SOURCE).toContain("onSelectMapEntity={selectCurrentMapEntity}");

    const dependencies = memo.slice(memo.indexOf("  }), ["));
    for (const callback of Object.values(bindings)) {
      expect(dependencies, `${callback} useMemo dependency`).toMatch(
        new RegExp(`\\b${callback}\\b`),
      );
    }
  });

  it("keeps derived Prefab children out of durable Object and clipboard commands", () => {
    const selection = sourceBetween(
      APP_SOURCE,
      "const selectedActors = useMemo<EditorActor[]>",
      "const mapOptimizationActors",
    );
    const clipboard = sourceBetween(APP_SOURCE, "const copyIds = useCallback", "const copySelection");
    const selectedProjectIds = sourceBetween(APP_SOURCE, "function selectedProjectActorIds", "function projectCommandMessage");

    expect(selection).toContain("!editModel?.isProjectedActor(actor.id)");
    expect(clipboard).toContain("ids.filter((id) => !model.isProjectedActor(id))");
    expect(clipboard).toContain(".filter((id) => !model.isProjectedActor(id))");
    expect(selectedProjectIds).toContain(".filter((id) => !editor.isProjectedActor(id))");
  });

  it("maps scene-tree Objects and Prefab instances back to the viewport selection", () => {
    const selectionFlow = sourceBetween(
      APP_SOURCE,
      "const selectCurrentMapEntity = useCallback",
      "const projectCommands = useMemo<ProjectPreviewCommands>",
    );
    expect(selectionFlow).toContain("editor.projectedActorIds(target.id)");
    expect(selectionFlow).toContain("projectedEditorIdsForPrefabObject(editor, target.instanceId, target.memberActorIds)");
    expect(selectionFlow).toContain("editorIdsForProjectActors(editor, actors, session.actorProjection)");
    expect(selectionFlow).toContain("current.select(editorIds)");
  });

  it("routes project entities through their semantic right-click details", () => {
    expect(APP_SOURCE).toContain("const prefabInstanceId = projectedSelectionOwnerId(model, selection);");
    expect(APP_SOURCE).toContain(
      "transformPrefabInstanceRef.current(prefabInstanceId, prefabOperationForTransformChange(change))",
    );
    expect(APP_SOURCE).toContain("delta: prefabTranslationForCellDelta(drag.delta)");
    expect(APP_SOURCE).toContain("domain.commands.transformPrefabInstance(instanceId, operation)");
    expect(APP_SOURCE).toContain("if (prefabInstanceId) deleteProjectPrefabInstance(prefabInstanceId)");
    expect(APP_SOURCE).toContain("selectedWholeObjectPreview(projectPreview, projectPreviewSelection)");
    expect(APP_SOURCE).toContain("details: selectedPrefabInstanceObject ? <PrefabInstanceObjectDetail");
    expect(APP_SOURCE).toContain(": selectedPrefabInstanceId ? <PrefabInstanceDetail");
    expect(APP_SOURCE).toContain(": selectedProjectObject ? <ObjectDetail");
    expect(APP_SOURCE).toContain("showClipboard: !selectedPrefabInstanceId && !selectedProjectObject");
  });
});

describe("App standalone Prefab editing integration", () => {
  it("cancels a draft without issuing a Project command", () => {
    const cancel = appCallback("closePrefabStage", "applyProjectPrefabEditing");
    const restore = appCallback("restoreMapFromPrefabStage", "beginProjectPrefabEditing");

    expectInOrder(cancel, [
      "if (stage.model.dirty)",
      "await askConfirm({",
      "prefabEditSessionRef.current !== stage",
      "return restoreMapFromPrefabStage(stage)",
    ]);
    expect(cancel).not.toContain("runProjectAction");
    expect(cancel).not.toContain("domain.commands");
    expectInOrder(restore, [
      "if (stage.mapModel)",
      "editor.activateSession(stage.mapModel)",
      "editor.endSession()",
      "controller.setPrefabStageActive(false)",
      "controller.restoreCamera(stage.mapCamera)",
    ]);
    expect(restore).toContain("controller.clearEditOverlay()");
  });

  it("applies the draft through one Project command and refreshes only affected instances", () => {
    const apply = appCallback("applyProjectPrefabEditing", "replaceProjectObjectWithPrefab");

    expect(apply.match(/runProjectAction\(/g)).toHaveLength(1);
    expect(apply).toContain('stage.kind !== "project"');
    expectInOrder(apply, [
      "prefabTemplateFromEditorDraft(stage)",
      "restoreMapFromPrefabStage(stage)",
      'runProjectAction("编辑预制件"',
      "domain.commands.updatePrefabDefinition(stage.definitionId, template)",
      "affectedInstanceIds = updated.affectedInstanceIds",
      "if (committed) return true",
      "activatePrefabStage(stage, stageCamera)",
    ]);
    expect(apply).toContain("singleCommandWhenMaterialized: true");
    expect(apply).toContain("affectedPrefabInstanceIds: () => affectedInstanceIds");
  });

  it("refuses stale drafts before leaving the stage and checks again inside the command", () => {
    const apply = appCallback("applyProjectPrefabEditing", "replaceProjectObjectWithPrefab");
    const earlyRevisionGate = sourceBetween(
      apply,
      "if (!definition || definition.contentRevision !== stage.baseContentRevision)",
      "let template:",
    );

    expect(earlyRevisionGate).toContain("当前草稿仍保留");
    expect(earlyRevisionGate).toContain("return false");
    expect(earlyRevisionGate).not.toContain("restoreMapFromPrefabStage");
    expect(earlyRevisionGate).not.toContain("runProjectAction");
    expect(apply).toContain(
      "domain.prefabDefinitionContentRevision(stage.definitionId) !== stage.baseContentRevision",
    );
    expect(apply).toContain('new ProjectDomainError("PROJECT_PLAN_STALE"');
  });
});

describe("App UGCP standalone draft preview integration", () => {
  const previewFlow = appCallback("previewUgcpPrefabPackage", "importProjectUgcp");

  it("decodes into the isolated Prefab stage without issuing a Project command", () => {
    expectInOrder(previewFlow, [
      "readBoundedUgcpArchive(input)",
      "prepareUgcpPrefabPreview(",
      "createPrefabEditorDraft(prepared.template",
      'kind: "ugcp-preview"',
      "activatePrefabStage(stage)",
    ]);
    expect(previewFlow).toContain("currentEditor.model !== mapModel");
    expect(previewFlow).toContain("layoutStandalonePrefabEditor(prepared.template)");
    expect(previewFlow).toContain("editorCellOffset: layout.editorCellOffset");
    expect(previewFlow).toContain("sourcePackage: prepared.sourcePackage");
    expect(previewFlow).toContain("mapEditing: currentEditor.enabled");
    expect(previewFlow).not.toContain("importProjectPrefabUgcp");
    expect(previewFlow).not.toContain("publishProjectSession");
    expect(previewFlow).not.toContain("runProjectAction");
    expect(previewFlow).not.toContain("domain.commands");
  });

  it("opens without a map or catalog and degrades missing resources to placeholders", () => {
    expect(previewFlow).not.toContain("请先打开一个 .data 或 .cugc 地图");
    expect(previewFlow).not.toContain("projectUgcpDependencyPolicy(domain, catalog)");
    expect(previewFlow).toContain("paintableItemIds: catalog?.paintableItemIds ?? null");
    expect(previewFlow).toContain("个物件资源不可用，当前以占位对象显示");
    expect(APP_SOURCE).toContain("onPreviewPrefabPackage={previewUgcpPrefabPackage}");
  });

  it("keeps renderer editing bounds pinned to the active standalone stage", () => {
    const renderSync = sourceBetween(
      APP_SOURCE,
      "const stage = prefabEditSessionRef.current;\n    controllerRef.current?.setEditing",
      "// The panel describes one interaction mode",
    );
    expect(renderSync).toContain("stage ? true : editing");
    expect(renderSync).toContain("activeEditGrid");
    const environmentSync = sourceBetween(
      APP_SOURCE,
      "controllerRef.current?.setEnvironmentPreview(",
      "// The build grid marks the same footprint",
    );
    expect(environmentSync).toContain("activeEditGrid");
    expect(environmentSync).not.toContain("mapGrid,");
  });

  it("does not let map-size synchronization overwrite standalone stage bounds", () => {
    const gridSync = sourceBetween(
      APP_SOURCE,
      "// A staged map-size change moves only the map editor's bounds.",
      "/**\n   * The selection, resolved.",
    );
    expectInOrder(gridSync, [
      "prefabEditSessionRef.current?.model === editModel",
      "editModel.setGrid(mapGrid)",
    ]);
    expect(gridSync).not.toContain("setGrid(activeEditGrid)");
  });

  it("projects the active standalone draft into the scene structure before requiring a map", () => {
    const structure = appConst("currentMapStructure");
    expectInOrder(structure, [
      "if (prefabEditSession && prefabStageStructure)",
      "actors: prefabStageStructure.actors",
      "sceneObjects: prefabStageStructure.objects",
      "if (!currentMap) return EMPTY_CURRENT_MAP_STRUCTURE",
    ]);
    expect(APP_SOURCE).toContain("const mapStructureEditor = prefabEditSession?.model ?? editModel");
    expect(APP_SOURCE).toContain("? `ugcp:${prefabEditSession.sourceId}`");
  });

  it("lets standalone Object and Actor rows drive the live EditorModel selection", () => {
    const selection = appCallback("selectCurrentMapEntity", "projectAuthoringAvailable");
    expect(selection).toContain("prefabEditorObjectIds(activeStage, target.id)");
    expect(selection).toContain('target.kind === "actor"');
    expect(selection).toContain("editor !== activeStage.model");
    expect(selection).not.toContain("if (prefabEditSessionRef.current) return");

    const hitSelection = appCallback("handleEditPick", "handleEditCommit");
    expect(hitSelection).toContain("const drillIntoObject = selectionDrillHeldCodeRef.current !== null");
    expect(hitSelection).toContain("prefabEditorSelectionForHit(prefabStage, id, { drillIntoObject })");
    expect(hitSelection).not.toContain("drillIntoObject: modifiers.alt");

    const drillKeyboard = sourceBetween(
      APP_SOURCE,
      "/** Keep the configurable Object-member drill key separate from click modifiers. */",
      "/** Keep the side column aligned with the interaction state. */",
    );
    expect(drillKeyboard).toContain('"selection-drill"');
    expect(drillKeyboard).toContain("{ ignoreModifiers: true }");
    expectInOrder(drillKeyboard, [
      'window.addEventListener("keydown", onKeyDown)',
      'window.addEventListener("keyup", onKeyUp)',
      'window.addEventListener("blur", reset)',
    ]);

    const hints = appConst("shortcutHints");
    expect(hints).toContain("hasScene: currentMap !== null || prefabEditSession !== null");
    expect(hints).toContain("objectDrillAvailable:");
  });

  it("encodes and conflict-checks the full candidate before overwriting the source", () => {
    const saveFlow = appCallback("saveUgcpPrefabDraft", "recordProjectExchangeHistory");
    expectInOrder(saveFlow, [
      "prepareUgcpPrefabDraftWrite(",
      "readMapFile(",
      "ugcpArchiveDigest(currentArchive)",
      "writeMapFile(stage.sourceId, prepared.archive)",
      "markSaved(stage.model, savedContentRevision)",
      "publishPrefabEditSession(nextStage)",
    ]);
    expect(saveFlow).toContain("原 UGCP 文件已在外部发生变化");
    expect(saveFlow).toContain("saveMapFile(prepared.archive, stage.sourceName)");
  });
});

describe("App interactive Prefab placement integration", () => {
  it("arms placement without creating an instance or dirtying project history", () => {
    const begin = appConst("beginProjectPrefabPlacement");

    expect(begin).toContain("definitionId");
    expect(begin).toContain("yawQuarterTurns: 0");
    expect(begin).toContain("setPendingPrefabPlacement");
    expect(begin).not.toContain("runProjectAction");
    expect(begin).not.toContain("createPrefabInstance");
  });

  it("prepares the Definition once and reuses the lightweight hover plan for the clicked target", () => {
    const revision = appConst("pendingPrefabDefinitionRevision");
    expect(revision).toContain("prefabDefinitionContentRevision(");

    const prepared = appConst("preparedPrefabPlacement");
    expect(prepared).toContain("preparePrefabPlacement(");
    expect(prepared).toContain("yawQuarterTurns: pendingPrefabPlacement.yawQuarterTurns");
    expect(prepared).toContain("pendingPrefabDefinitionRevision === null");

    const preview = appConst("prefabPlacementPlan");
    expect(preview).toContain("planPreparedPrefabPlacement(");
    expect(preview).toContain("preparedPrefabPlacement");
    expect(preview).toContain("editHover.cell");

    const pick = appConst("handleEditPick");
    expectInOrder(pick, [
      "pendingPrefabPlacementRef.current",
      "commitPrefabPlacementRef.current(hit, modifiers)",
      "return;",
    ]);

    const commit = appConst("commitProjectPrefabPlacement");
    expectInOrder(commit, [
      "pendingPrefabPlacementRef.current",
      "currentDefinitionRevision",
      "const reusableHoverPlan = prefabPlacementPlan",
      "prefabPlacementPlan.definitionRevision === currentDefinitionRevision",
      "const plan = reusableHoverPlan ?? planPreparedPrefabPlacement(",
      "hit.cell",
      "if (!plan.valid)",
    ]);
  });

  it("encodes a small Prefab ghost once and moves the cached batch by its full scene offset", () => {
    const ghost = sourceBetween(
      APP_SOURCE,
      "if (pendingPrefabPlacement) {\n      const previewActors",
      "if (pasteStamp) {",
    );
    expectInOrder(ghost, [
      "placementGhostActorsOrNull(prefabPlacementPlan.ghostActors)",
      "cached.actors !== previewActors",
      "artifact: encodeOverlay(previewActors)",
      "ueLocationToScene(prefabPlacementPlan.ghostTranslation)",
      "controller.setGhost(",
      "cached.artifact",
    ]);
  });

  it("commits the planned transform, selects the projection, and only keeps Shift placement armed", () => {
    const commit = appConst("commitProjectPrefabPlacement");

    expectInOrder(commit, [
      "domain.commands.createPrefabInstance(",
      "transform: plan.transform",
      "projectedSelectionOwnerAfter: placedInstanceId",
      "editor.projectedActorIds(",
      ".select(",
    ]);
    expect(commit).toContain("singleCommandWhenMaterialized: true");
    expect(commit).toContain("appendedPrefabInstanceId: () => instanceId");
    expect(commit).toContain("appendedPrefabPlacementPlan: () => committedPlan");
    expect(commit).toMatch(/if \(!modifiers\.shift\) \{[\s\S]*?setPendingPrefabPlacement\(null\)[\s\S]*?setEditTool\("transform"\)/);

    const history = appConst("runHistory");
    expectInOrder(history, [
      'if (direction === "redo" && scopedEntry.projectedSelectionOwnerAfter)',
      "liveModel.projectedActorIds(ownerId)",
      "liveModel.select(projectedIds)",
    ]);
  });

  it("cancels pending placement before other Escape and right-click behavior", () => {
    const keyboard = sourceBetween(
      APP_SOURCE,
      "* The editor's keyboard.",
      "window.addEventListener(\"keydown\", onKeyDown);",
    );
    const cancel = sourceBetween(
      keyboard,
      'if (matches("editor-cancel")) {',
      "// Page Up and Page Down belong to a drag",
    );
    expectInOrder(cancel, [
      "pendingPrefabPlacementRef.current",
      "event.preventDefault()",
      "cancelPrefabPlacement()",
      "else if (clipboard.pasting)",
    ]);

    const menu = appConst("openEditMenu");
    expectInOrder(menu, [
      "pendingPrefabPlacementRef.current",
      "cancelPrefabPlacement()",
      "return;",
      "setEditMenu(point)",
    ]);
  });

  it("gives pending placement a single-click gesture and hides transform handles", () => {
    const dragMode = sourceBetween(
      APP_SOURCE,
      "const mode: EditDragMode =",
      "controllerRef.current?.setDragMode(mode);",
    );
    expect(dragMode).toContain("pendingPrefabPlacement");
    expect(dragMode).toContain('? "single"');

    const gizmo = sourceBetween(
      APP_SOURCE,
      'const active = editing && editTool === "transform"',
      "const pivot = active && editModel",
    );
    expect(gizmo).toContain("!pendingPrefabPlacement");
  });

  it("bounds mixed or broad Prefab outlines instead of rebuilding every cell", () => {
    const outline = sourceBetween(
      APP_SOURCE,
      "if (pendingPrefabPlacement) {\n      if (!prefabPlacementPlan)",
      "if ((!editHover && !stroke)",
    );
    expect(outline).toContain("MAX_DETAILED_BRUSH_PREVIEW_CELLS");
    expect(outline).toContain("prefabPlacementPlan.footprintDetailed");
    expect(outline).toContain("prefabPlacementPlan.allVisibleActorsCompact");
    expect(outline).toContain("controller.setBrushBounds(prefabPlacementPlan.cellBounds");
  });
});

describe("App CUGC passive-entry persistence", () => {
  it("owns reopened optional bytes and supplies them to every project save candidate", () => {
    const prepare = sourceBetween(
      APP_SOURCE,
      "async function prepareCugcAuthoringBytes",
      "function createAuthoringSession",
    );
    const create = sourceBetween(
      APP_SOURCE,
      "function createAuthoringSession",
      "/** A removed main target",
    );
    const save = appCallback("saveEdits", "exportNativeData");
    expect(prepare).toContain("optionalEntries: restored.raw.optionalEntries");
    expect(create).toContain("optionalEntries: copyCugcOptionalEntries(prepared.optionalEntries)");
    expect(save).toContain("optionalEntries: session.optionalEntries");
  });
});

describe("App project save status", () => {
  it("marks editable migrated projects dirty without replacing their original source identity", () => {
    const prepare = sourceBetween(
      APP_SOURCE,
      "async function prepareCugcAuthoringBytes",
      "function createAuthoringSession",
    );
    const create = sourceBetween(
      APP_SOURCE,
      "function createAuthoringSession",
      "/** A removed main target",
    );

    expectInOrder(prepare, [
      "const owned = Uint8Array.from(sourceBytes)",
      "await decodeCugc(owned)",
      "await restoreProjectFromCugcAsync(decoded",
      "requiresFormatUpgrade: restored.migration !== undefined",
      "cugcSourceIdentity:",
      "sha256: await sha256Hex(owned.buffer)",
    ]);
    expect(prepare).not.toContain("encodeCugc(");
    expect(create).toContain(
      'lastSavedRevision: prepared.requiresFormatUpgrade && !prepared.readOnlyReason ? null : Object.hasOwn(options, "lastSavedRevision")',
    );
    expect(create).toContain("committedFingerprint: options.expectedFingerprint");
    expect(create).toContain("boundTargetIdentity: options.acknowledged ? options.target?.identity ?? null : null");
    expect(create).toContain("requiresFormatUpgrade: Boolean(prepared.requiresFormatUpgrade && !prepared.readOnlyReason)");

    for (const open of [
      appCallback("importSource", "importMobileFiles"),
      appCallback("activateWorkspaceMap", "restoreDraftRecovery"),
    ]) {
      expectInOrder(open, [
        "createAuthoringSession(prepared",
        "publishProjectSession(session)",
        "if (prepared.requiresFormatUpgrade && !prepared.readOnlyReason)",
        "旧版工程已升级为新格式，保存后生效。",
      ]);
    }
  });

  it("retains legacy upgrade dirty state while allowing an unedited source to recover newer work", () => {
    const upgrade = sourceBetween(APP_SOURCE, "function hasOnlyFormatUpgrade", "function copyCugcOptionalEntries");
    const recovery = appCallback("bindProjectRecovery", "importSource");
    expect(upgrade).toContain("session.requiresFormatUpgrade");
    expect(upgrade).toContain("session.coordinator.lastSavedRevision === null");
    expect(upgrade).toContain("authoringRevision(session) === session.persistedBaseRevision");
    expect(recovery).toContain("(!session.coordinator.dirty || hasOnlyFormatUpgrade(session))");
    expectInOrder(recovery, [
      "const currentRevision = authoringRevision(session)",
      "const canRestoreRecovery = (): boolean",
      "authoringRevision(session) === currentRevision",
      "const acceptRecovery = await askConfirm",
    ]);
    expect(recovery).toContain("if (!acceptRecovery || !canRestoreRecovery())");
    expect(recovery).toContain("const canReplace = canRestoreRecovery");
    expectInOrder(recovery, [
      "const mainReconciler = session.requiresFormatUpgrade && session.coordinator.lastSavedRevision === null",
      "? new SaveCoordinator({",
      ": session.coordinator",
      "await mainReconciler.reconcileAfterRestart(session.target, pending)",
    ]);
  });

  it("reads the mutable coordinator acknowledgement on every render", () => {
    const status = sourceBetween(
      APP_SOURCE,
      "const projectRevision = useMemo",
      "const projectStatus = useMemo",
    );

    expect(status).toContain(
      "const projectDirty = projectSession?.coordinator.dirty ?? editDirty;",
    );
    expect(status).not.toContain("const projectDirty = useMemo");
  });
});

describe("App native .data import compatibility routing", () => {
  it("loads .cugc directly and turns an opened .data map into an unsaved project", () => {
    const prepare = appCallback("prepareAuthoringSource", "bindProjectRecovery");
    expectInOrder(prepare, [
      'if (fileKind === "cugc")',
      "prepareCugcAuthoringBytes",
      "compileMapFile",
      "const model = ProjectModel.create",
    ]);

    const open = appCallback("importSource", "importMobileFiles");
    expect(open).toContain('const fileKind = source.fileKind ?? (/\\.cugc$/i.test(source.name) ? "cugc" : "data")');
    expect(open).toContain('if (fileKind === "data")');
    expect(open).toContain("newDirectoryCugcSaveTarget(");
    expect(open).toContain('acknowledged: fileKind === "cugc"');
  });

  it("uses the matching V6/V7 identity and leaves older or unknown versions on the read-only fallback", () => {
    expect(nativeProfileForDataFileVersion(6)).toEqual(NATIVE_V6_COMPAT_PROFILE);
    expect(nativeProfileForDataFileVersion(7)).toEqual(NATIVE_V7_DEFAULT_PROFILE);
    for (const version of [3, 4, 5, 8, 999]) {
      expect(nativeProfileForDataFileVersion(version), `native .data V${version}`).toBeNull();
    }

    const prepare = appCallback("prepareAuthoringSource", "bindProjectRecovery");
    expectInOrder(prepare, [
      "const facts = nativeFactsFromCompiled(compiled)",
      "nativeProfileForDataFileVersion(facts.dataFileVersion)",
      "?? NATIVE_V7_DEFAULT_PROFILE",
      "const descriptor =",
      "const baseline = new OpaqueNativeBaseline(descriptor, nativeBytes)",
      "await validateNativeBaseline(baseline",
      "readOnlyReason = projectReadOnlyMessage(caught)",
    ]);
    for (const field of [
      "profileId",
      "profileRevision",
      "gameBuildId",
      "writerBuildId",
      "parserBuildId",
    ]) {
      expect(prepare).toContain(`${field}: nativeProfile.${field}`);
    }
    expect(prepare).toContain("dataFileVersion: facts.dataFileVersion");
  });
});

describe("App location-first project creation", () => {
  it("persists and verifies the initial CUGC before publishing it to the viewport", () => {
    const create = appCallback("createNewProject", "activateWorkspaceMap");
    expectInOrder(create, [
      "pickSaveFileTarget(cugcFileName(settings.mapName))",
      "newDirectoryCugcSaveTarget",
      "await prepareSaveTarget(target)",
      "buildBlankNativeBaseline",
      "materializeProjectData",
      "encodeCugcProject",
      "session.coordinator.save",
      "target.createdSource()",
      "presentCompiled",
      "publishProjectSession(session)",
      "openWorkspaceMap",
    ]);
    expect(create).toContain("expectedFingerprint: null");
    expect(create).toContain("downloadTarget.write(candidate)");
    expect(create).toContain("model.commands.acknowledgeSaved(snapshotRevision)");
    expect(create).not.toContain("首次保存");
    expect(APP_SOURCE).toContain("<CreateProjectDialog");
    expect(APP_SOURCE).toContain("openCreateProject(directoryId)");
  });
});

describe("App UGCP import integration", () => {
  const importFlow = appCallback("importProjectUgcp", "projectPreview");

  it("rejects both declared and actual oversized archives before UGCP decoding or import", () => {
    const readFlow = sourceBetween(
      APP_SOURCE,
      "async function readBoundedUgcpArchive",
      "function projectUgcpDependencyPolicy",
    );
    expect(readFlow.match(/throw new UgcpError\("ARCHIVE_LIMIT"/g)).toHaveLength(2);
    expectInOrder(readFlow, [
      "if (input.size > MAX_UGCP_COMPRESSED_BYTES)",
      '"sourceId" in input',
      "readMapFile(input.sourceId, MAX_UGCP_COMPRESSED_BYTES)",
      "await input.arrayBuffer()",
      "if (archive.byteLength > MAX_UGCP_COMPRESSED_BYTES)",
    ]);
    expectInOrder(importFlow, [
      "requireReleaseFeature(session.release, \"ugcpExchange\")",
      "readBoundedUgcpArchive(input)",
      "const attempt = async",
      "importProjectPrefabUgcp(domain, archive, dependencyPolicy",
    ]);

    const declaredSizeGate = sourceBetween(
      readFlow,
      "if (input.size > MAX_UGCP_COMPRESSED_BYTES)",
      'const archive = "sourceId" in input',
    );
    const actualSizeGate = sourceBetween(
      readFlow,
      "if (archive.byteLength > MAX_UGCP_COMPRESSED_BYTES)",
      "return archive",
    );
    for (const gate of [declaredSizeGate, actualSizeGate]) {
      expect(gate).toContain('new UgcpError("ARCHIVE_LIMIT"');
      expect(gate).toContain("MAX_UGCP_COMPRESSED_BYTES");
    }
  });

  it("tries reject first, then exposes mutually exclusive Replace, Fork, and Cancel paths", () => {
    expect(importFlow.match(/attempt\("reject"\)/g)).toHaveLength(1);
    expect(importFlow.match(/attempt\("replace"\)/g)).toHaveLength(1);
    expect(importFlow.match(/attempt\("fork", randomUuid\(\)\)/g)).toHaveLength(1);
    expectInOrder(importFlow, [
      'committed = await attempt("reject")',
      'caught.code !== "LINEAGE_CONTENT_CONFLICT"',
      'title: "UGCP 来源内容冲突"',
      "if (replace)",
      'committed = await attempt("replace")',
      'title: "改为独立副本导入？"',
      "if (!fork || projectSessionRef.current !== session || session.model !== domain) return",
      'committed = await attempt("fork", randomUuid())',
      "recordProjectExchangeHistory(",
      "publishProjectSession(session)",
    ]);

    const conflictHandling = sourceBetween(
      importFlow,
      'if (!(caught instanceof UgcpError) || caught.code !== "LINEAGE_CONTENT_CONFLICT")',
      "if (projectSessionRef.current !== session || session.model !== domain\n          || useEditorStore",
    );
    expect(conflictHandling).toContain("throw caught;");
    expect(conflictHandling).toMatch(
      /if \(replace\) \{[\s\S]*?attempt\("replace"\);[\s\S]*?\} else \{[\s\S]*?askConfirm\(/,
    );
    expect(conflictHandling).toMatch(
      /if \(!fork \|\|[\s\S]*?\) return;[\s\S]*?attempt\("fork", randomUuid\(\)\);/,
    );
  });
});

describe("App UGCP export finalization boundary", () => {
  const exportFlow = appCallback("exportProjectPrefabDefinition", "previewUgcpPrefabPackage");

  it("finalizes only after a successful, confirmable File System Access write", () => {
    expect(exportFlow.match(/finalizeProjectPrefabUgcp\(/g)).toHaveLength(1);
    expectInOrder(exportFlow, [
      "pickSaveFileTarget(`${exportStem(definition.name)}.ugcp`)",
      "prepareProjectPrefabUgcp(domain, definitionId",
      "await target.write(prepared.archive)",
      "if (!target.confirmed)",
      "浏览器无法确认文件是否落盘，因此未记录导出结果",
      "return;",
      "projectSessionRef.current !== session",
      "finalizeProjectPrefabUgcp(domain, prepared, prepared.archive)",
      'recordProjectExchangeHistory(session, editor, "导出预制件 .ugcp"',
      "publishProjectSession(session)",
    ]);

    const fallback = sourceBetween(
      exportFlow,
      "if (!target.confirmed)",
      "if (projectSessionRef.current !== session",
    );
    expect(fallback).toContain("setAutoSaveNotice");
    expect(fallback).toContain("return;");
    expect(fallback).not.toContain("finalizeProjectPrefabUgcp");
  });

  it("maps picker cancellation to no write while download fallback stays unconfirmable", async () => {
    const originalPicker = Object.getOwnPropertyDescriptor(window, "showSaveFilePicker");
    try {
      Object.defineProperty(window, "showSaveFilePicker", {
        configurable: true,
        writable: true,
        value: vi.fn(async () => { throw new DOMException("cancelled", "AbortError"); }),
      });
      await expect(saveMapFile(Uint8Array.of(0x50, 0x4b), "cancel.ugcp"))
        .resolves.toBe(false);

      Object.defineProperty(window, "showSaveFilePicker", {
        configurable: true,
        writable: true,
        value: undefined,
      });
      const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
      const originalCreateObjectUrl = Object.getOwnPropertyDescriptor(URL, "createObjectURL");
      const originalRevokeObjectUrl = Object.getOwnPropertyDescriptor(URL, "revokeObjectURL");
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        value: vi.fn(() => "blob:test-ugcp"),
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        configurable: true,
        value: vi.fn(),
      });
      try {
        await expect(saveMapFile(Uint8Array.of(0x50, 0x4b), "download.ugcp"))
          .resolves.toBe(true);
        expect(click).toHaveBeenCalledOnce();
        expect(exportFlow).toContain("if (!target.confirmed)");
      } finally {
        click.mockRestore();
        if (originalCreateObjectUrl) Object.defineProperty(URL, "createObjectURL", originalCreateObjectUrl);
        else Reflect.deleteProperty(URL, "createObjectURL");
        if (originalRevokeObjectUrl) Object.defineProperty(URL, "revokeObjectURL", originalRevokeObjectUrl);
        else Reflect.deleteProperty(URL, "revokeObjectURL");
      }
    } finally {
      if (originalPicker) Object.defineProperty(window, "showSaveFilePicker", originalPicker);
      else Reflect.deleteProperty(window, "showSaveFilePicker");
    }
  });
});
