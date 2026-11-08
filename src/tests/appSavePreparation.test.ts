import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  createSourceFile, forEachChild, isCallExpression, isIdentifier, isVariableDeclaration,
  ModuleKind, ScriptKind, ScriptTarget, transpileModule, type Node,
} from "typescript";
import { describe, expect, it, vi } from "vitest";
import { isAbortError, messageFor } from "../api/errorMessage";
import type { SaveTarget } from "../project/saveCoordinator";

const APP_SOURCE = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");
const APP_AST = createSourceFile("App.tsx", APP_SOURCE, ScriptTarget.Latest, true, ScriptKind.TSX);

/** Execute the actual App callback with small dependencies, without mounting the 3D renderer. */
function appCallback(name: string, dependencies: Record<string, unknown>): (...args: unknown[]) => Promise<boolean> {
  let callback: string | undefined;
  function visit(node: Node): void {
    if (isVariableDeclaration(node) && isIdentifier(node.name) && node.name.text === name
      && node.initializer && isCallExpression(node.initializer)) {
      callback = node.initializer.arguments[0].getText(APP_AST);
      return;
    }
    forEachChild(node, visit);
  }
  visit(APP_AST);
  if (!callback) throw new Error(`Missing App callback ${name}`);
  // Vite substitutes this build-only value; the callback's control flow is unchanged.
  const code = transpileModule(`return (${callback.replace(/import\.meta\.env\.VITE_GIT_COMMIT/g, '"test-build"')});`, {
    compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.None },
  }).outputText;
  return new Function(...Object.keys(dependencies), code)(...Object.values(dependencies));
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, resolve, reject };
}

function saveHarness() {
  const events: string[] = [];
  const target: SaveTarget = { kind: "main", identity: "main", read: vi.fn(), write: vi.fn() };
  const recovery: SaveTarget = { kind: "recovery", identity: "recovery", read: vi.fn(), write: vi.fn() };
  const model = { contentRevision: 1, plan: vi.fn(() => { events.push("plan"); return {}; }) };
  const domain = { undoDepth: 0, currentRevision: 1, commands: { acknowledgeSaved: vi.fn() } };
  const session = {
    model: domain, target: target as SaveTarget | null, recoveryTarget: recovery,
    recoveryProtected: false, readOnlyReason: null, suggestedFileName: "test.cugc", baseEditPlanChain: [],
    baseline: {}, release: {}, actorProjection: new Map(), expectedFingerprint: null,
    coordinator: {
      dirty: true,
      save: vi.fn(async () => { events.push("write"); return { fingerprint: {}, acknowledged: true }; }),
      downloadCopy: vi.fn(async (request: { candidate: Uint8Array; download(bytes: Uint8Array): Promise<void> }) => {
        await request.download(request.candidate);
      }),
    },
  };
  const editor = { model, drag: null as unknown, editJobActive: false, markSaved: vi.fn() };
  const viewer = { currentMap: { sceneKey: "scene" }, error: null, phase: "ready" };
  const copyTarget = { write: vi.fn(async () => { events.push("download"); }) };
  const dependencies = {
    prefabEditSessionRef: { current: null },
    saveInFlightRef: { current: false },
    projectExchangeBusyRef: { current: false },
    projectSessionRef: { current: session as unknown },
    generatedUnsavedRef: { current: false },
    useEditorStore: { getState: () => editor },
    useViewerStore: { getState: () => viewer },
    setError: vi.fn(),
    setPhase: vi.fn((phase: string) => { viewer.phase = phase; }),
    setActiveSaveRevision: vi.fn(),
    saveSettledRef: { current: null as Promise<void> | null },
    prepareSaveTarget: vi.fn(async () => { events.push("prepare"); }),
    pickSaveFileTarget: vi.fn(async () => { events.push("picker"); return copyTarget as typeof copyTarget | null; }),
    cugcFileName: (name: string) => name,
    synchronizeProjectMaterialization: vi.fn(() => { events.push("sync"); return new Map(); }),
    replaceProjectProjectionCoverage: vi.fn(),
    projectHistoryBridgeRef: { current: {} },
    publishProjectSession: vi.fn(),
    authoringRevision: () => 1,
    randomUuid: () => "commit",
    buildVersionManifest: () => ({ packageVersion: "test" }),
    encodeCugcProject: vi.fn(async () => { events.push("encode"); return Uint8Array.of(1); }),
    pendingSaveJournal: null,
    isNewDirectoryCugcSaveTarget: () => false,
    setAutoSaveNotice: vi.fn(),
    window: { setTimeout: vi.fn() },
    isAbortError,
    messageFor,
  };
  return { events, target, session, model, editor, viewer, dependencies, save: appCallback("saveEdits", dependencies) };
}

function creationHarness(stopAtBaseline = true) {
  const events: string[] = [];
  const target = {
    kind: "main", identity: "new",
    createdSource: () => ({ sourceId: "root::地图.cugc", name: "地图.cugc" }),
  };
  const model = { project: { id: "new" }, commands: { acknowledgeSaved: vi.fn() } };
  const session = {
    model, release: {}, expectedFingerprint: null,
    coordinator: { save: vi.fn(async () => ({ fingerprint: {} })) },
  };
  let current = true;
  const dependencies = {
    prefabEditSessionRef: { current: null },
    captureSceneReplacement: () => ({}),
    replacementState: () => ({}),
    confirmDiscardEdits: vi.fn(async () => true),
    replacementCurrent: () => current,
    loadAbortRef: { current: null },
    importAbortRef: { current: null as AbortController | null },
    setError: vi.fn(), setPhase: vi.fn(),
    pickSaveFileTarget: vi.fn(async () => { events.push("picker"); return { write: vi.fn() } as unknown; }),
    cugcFileName: (name: string) => `${name}.cugc`,
    finishSourceListing: vi.fn(),
    newDirectoryCugcSaveTarget: vi.fn(() => target),
    prepareSaveTarget: vi.fn(async () => { events.push("prepare"); }),
    settleCancelledReplacement: vi.fn(),
    createNativeBaseline: vi.fn(async () => {
      events.push("baseline");
      // Stop at the expensive boundary; the real callback's error/finally path still runs.
      if (stopAtBaseline) throw new DOMException("Baseline reached", "AbortError");
      return { descriptor: {} };
    }),
    buildBlankNativeBaseline: vi.fn(),
    parseNativeBaselineBytes: vi.fn(),
    materializeProjectData: vi.fn(async () => ({ importedMap: { sceneKey: "created", name: "地图" } })),
    ProjectModel: { create: () => model },
    createAuthoringSession: () => session,
    authoringRevision: () => 0,
    randomUuid: () => "commit",
    buildVersionManifest: () => ({ packageVersion: "test" }),
    encodeCugcProject: vi.fn(async () => Uint8Array.of(1)),
    presentCompiled: vi.fn(async () => {
      // A successful presentation legitimately replaces the outgoing Editor model.
      current = false;
      return "loaded";
    }),
    attachEditorModel: vi.fn(),
    useEditorStore: { getState: () => ({ model: {} }) },
    publishProjectSession: vi.fn(),
    bindProjectRecovery: vi.fn(),
    writableSource: (origin: unknown) => origin,
    adoptOrigin: vi.fn(),
    openWorkspaceMap: vi.fn(),
    setRootsRevision: vi.fn(),
    setEditing: vi.fn(),
    isAbortError, messageFor,
  };
  const create = appCallback("createNewProject", dependencies);
  return {
    events, dependencies,
    replace: () => { current = false; },
    create: (directoryId: string | null = "directory") => create({ directoryId }, { mapName: "地图" }),
  };
}

describe("App foreground save preparation", () => {
  it("prepares the directory before synchronization, planning, encoding and writing", async () => {
    const h = saveHarness();
    await expect(h.save("overwrite")).resolves.toBe(true);
    expect(h.events).toEqual(["prepare", "sync", "plan", "encode", "write"]);
    expect(h.dependencies.prepareSaveTarget).toHaveBeenCalledWith(h.target);
    expect(h.editor.markSaved).toHaveBeenCalledWith(h.model, 1);
  });

  it.each(["SAVE_PERMISSION_REQUIRED", "SAVE_TARGET_EXISTS"])("stops %s before expensive work and displays its explanation", async (code) => {
    const h = saveHarness();
    const failure = Object.assign(new Error("Preparation failed"), { code, stage: "precondition" });
    h.dependencies.prepareSaveTarget.mockRejectedValue(failure);
    await expect(h.save("overwrite")).resolves.toBe(false);
    expect(h.dependencies.synchronizeProjectMaterialization).not.toHaveBeenCalled();
    expect(h.model.plan).not.toHaveBeenCalled();
    expect(h.dependencies.encodeCugcProject).not.toHaveBeenCalled();
    expect(h.session.coordinator.save).not.toHaveBeenCalled();
    expect(h.dependencies.setError).toHaveBeenLastCalledWith(messageFor(failure));
    expect(h.dependencies.saveInFlightRef.current).toBe(false);
    expect(h.dependencies.saveSettledRef.current).toBeNull();
  });

  it("holds the writer guard and settlement promise while authorization is pending", async () => {
    const h = saveHarness();
    const gate = deferred();
    h.dependencies.prepareSaveTarget.mockReturnValue(gate.promise);
    const pending = h.save("overwrite");
    const settled = h.dependencies.saveSettledRef.current;
    expect(h.dependencies.saveInFlightRef.current).toBe(true);
    expect(settled).toBeInstanceOf(Promise);
    await expect(h.save("overwrite")).resolves.toBe(false);
    expect(h.dependencies.prepareSaveTarget).toHaveBeenCalledTimes(1);
    gate.resolve();
    await expect(pending).resolves.toBe(true);
    await settled;
    expect(h.dependencies.saveInFlightRef.current).toBe(false);
  });

  it.each(["session", "model", "map"])("does not save after the %s changes during authorization", async (changed) => {
    const h = saveHarness();
    const gate = deferred();
    h.dependencies.prepareSaveTarget.mockReturnValue(gate.promise);
    const pending = h.save("overwrite");
    if (changed === "session") h.dependencies.projectSessionRef.current = {};
    if (changed === "model") h.editor.model = { ...h.model };
    if (changed === "map") h.viewer.currentMap = { sceneKey: "replacement" };
    h.dependencies.setError.mockClear();
    h.dependencies.setPhase.mockClear();
    gate.resolve();
    await expect(pending).resolves.toBe(false);
    expect(h.dependencies.synchronizeProjectMaterialization).not.toHaveBeenCalled();
    expect(h.dependencies.encodeCugcProject).not.toHaveBeenCalled();
    expect(h.dependencies.setError).not.toHaveBeenCalled();
    expect(h.dependencies.setPhase).not.toHaveBeenCalled();
  });

  it.each(["resolve", "reject"])("releases the busy phase when the same session changes its target before preparation can %s", async (outcome) => {
    const h = saveHarness();
    const gate = deferred();
    h.dependencies.prepareSaveTarget.mockReturnValue(gate.promise);
    const pending = h.save("overwrite");
    h.session.target = { ...h.target, identity: "replacement" };
    h.dependencies.setError.mockClear();
    h.dependencies.setPhase.mockClear();
    if (outcome === "resolve") gate.resolve();
    else gate.reject(new Error("Old target failed"));
    await expect(pending).resolves.toBe(false);
    expect(h.dependencies.synchronizeProjectMaterialization).not.toHaveBeenCalled();
    expect(h.dependencies.encodeCugcProject).not.toHaveBeenCalled();
    expect(h.editor.markSaved).not.toHaveBeenCalled();
    expect(h.dependencies.setError).not.toHaveBeenCalled();
    expect(h.dependencies.setPhase).toHaveBeenCalledTimes(1);
    expect(h.dependencies.setPhase).toHaveBeenCalledWith("ready");
    expect(h.dependencies.saveInFlightRef.current).toBe(false);
  });

  it("does not overwrite a newer loading phase when the target changes during preparation", async () => {
    const h = saveHarness();
    const gate = deferred();
    h.dependencies.prepareSaveTarget.mockReturnValue(gate.promise);
    const pending = h.save("overwrite");
    h.session.target = { ...h.target, identity: "replacement" };
    h.viewer.phase = "importing";
    h.dependencies.setPhase.mockClear();
    gate.resolve();
    await expect(pending).resolves.toBe(false);
    expect(h.dependencies.setPhase).not.toHaveBeenCalled();
    expect(h.viewer.phase).toBe("importing");
  });

  it("does not publish an old authorization failure into a replacement session", async () => {
    const h = saveHarness();
    const gate = deferred();
    h.dependencies.prepareSaveTarget.mockReturnValue(gate.promise);
    const pending = h.save("overwrite");
    h.dependencies.projectSessionRef.current = {};
    h.dependencies.setError.mockClear();
    h.dependencies.setPhase.mockClear();
    gate.reject(new Error("Old directory unavailable"));
    await expect(pending).resolves.toBe(false);
    expect(h.dependencies.setError).not.toHaveBeenCalled();
    expect(h.dependencies.setPhase).not.toHaveBeenCalled();
  });

  it("rechecks active edits after authorization instead of capturing a partial gesture", async () => {
    const h = saveHarness();
    const gate = deferred();
    h.dependencies.prepareSaveTarget.mockReturnValue(gate.promise);
    const pending = h.save("overwrite");
    h.editor.drag = {};
    gate.resolve();
    await expect(pending).resolves.toBe(false);
    expect(h.dependencies.synchronizeProjectMaterialization).not.toHaveBeenCalled();
  });

  it.each(["overwrite", "recovery"])("does not request a new grant for background %s", async (mode) => {
    const h = saveHarness();
    await expect(h.save(mode, { background: true })).resolves.toBe(true);
    expect(h.dependencies.prepareSaveTarget).not.toHaveBeenCalled();
    expect(h.dependencies.pickSaveFileTarget).not.toHaveBeenCalled();
  });

  it("does not open a picker for an unbound background project", async () => {
    const h = saveHarness();
    h.session.target = null;
    await expect(h.save("overwrite", { background: true })).resolves.toBe(false);
    expect(h.dependencies.pickSaveFileTarget).not.toHaveBeenCalled();
    expect(h.dependencies.encodeCugcProject).not.toHaveBeenCalled();
  });

  it("picks a copy destination before expensive work and keeps it separate from main saves", async () => {
    const h = saveHarness();
    await expect(h.save("copy")).resolves.toBe(true);
    expect(h.events).toEqual(["picker", "sync", "plan", "encode", "download"]);
    expect(h.dependencies.prepareSaveTarget).not.toHaveBeenCalled();
    expect(h.session.coordinator.save).not.toHaveBeenCalled();
    expect(h.editor.markSaved).not.toHaveBeenCalled();
  });

  it("releases the writer guard without encoding when the copy picker is cancelled", async () => {
    const h = saveHarness();
    h.dependencies.pickSaveFileTarget.mockResolvedValue(null);
    await expect(h.save("copy")).resolves.toBe(false);
    expect(h.dependencies.synchronizeProjectMaterialization).not.toHaveBeenCalled();
    expect(h.dependencies.encodeCugcProject).not.toHaveBeenCalled();
    expect(h.dependencies.saveInFlightRef.current).toBe(false);
    expect(h.dependencies.saveSettledRef.current).toBeNull();
    expect(h.dependencies.setPhase).toHaveBeenLastCalledWith("ready");
  });
});

describe("App new-project preparation", () => {
  it("publishes a created project after the renderer legitimately replaces the old model", async () => {
    const h = creationHarness(false);
    await expect(h.create()).resolves.toBe(true);
    expect(h.dependencies.presentCompiled).toHaveBeenCalledTimes(1);
    expect(h.dependencies.openWorkspaceMap).toHaveBeenCalledTimes(1);
    expect(h.dependencies.setPhase).toHaveBeenLastCalledWith("ready");
  });

  it("reports workspace persistence failures after presenting the new model", async () => {
    const h = creationHarness(false);
    const failure = new DOMException("Workspace storage quota exceeded", "QuotaExceededError");
    h.dependencies.openWorkspaceMap.mockImplementation(() => { throw failure; });
    await expect(h.create()).resolves.toBe(false);
    expect(h.dependencies.presentCompiled).toHaveBeenCalledTimes(1);
    expect(h.dependencies.setError).toHaveBeenLastCalledWith(messageFor(failure));
    expect(h.dependencies.setPhase).toHaveBeenLastCalledWith("error");
    expect(h.dependencies.settleCancelledReplacement).not.toHaveBeenCalled();
  });

  it("prepares a selected directory before generating the baseline", async () => {
    const h = creationHarness();
    await h.create();
    expect(h.events).toEqual(["prepare", "baseline"]);
    expect(h.dependencies.pickSaveFileTarget).not.toHaveBeenCalled();
  });

  it("does not generate, materialize or encode after preparation fails", async () => {
    const h = creationHarness();
    const failure = Object.assign(new Error("Name exists"), { code: "SAVE_TARGET_EXISTS", stage: "precondition" });
    h.dependencies.prepareSaveTarget.mockRejectedValue(failure);
    await expect(h.create()).resolves.toBe(false);
    expect(h.dependencies.createNativeBaseline).not.toHaveBeenCalled();
    expect(h.dependencies.materializeProjectData).not.toHaveBeenCalled();
    expect(h.dependencies.encodeCugcProject).not.toHaveBeenCalled();
    expect(h.dependencies.setError).toHaveBeenLastCalledWith(messageFor(failure));
  });

  it.each(["abort", "replace"])("stops after %s while the directory is being prepared", async (change) => {
    const h = creationHarness();
    const gate = deferred();
    h.dependencies.prepareSaveTarget.mockReturnValue(gate.promise);
    const pending = h.create();
    await Promise.resolve();
    expect(h.dependencies.prepareSaveTarget).toHaveBeenCalledTimes(1);
    if (change === "abort") h.dependencies.importAbortRef.current!.abort();
    else h.replace();
    gate.resolve();
    await expect(pending).resolves.toBe(false);
    expect(h.dependencies.createNativeBaseline).not.toHaveBeenCalled();
  });

  it("does not publish preparation errors after the approved project changes", async () => {
    const h = creationHarness();
    const gate = deferred();
    h.dependencies.prepareSaveTarget.mockReturnValue(gate.promise);
    const pending = h.create();
    await Promise.resolve();
    h.replace();
    h.dependencies.setError.mockClear();
    gate.reject(new Error("Old target failed"));
    await expect(pending).resolves.toBe(false);
    expect(h.dependencies.setError).not.toHaveBeenCalled();
    expect(h.dependencies.createNativeBaseline).not.toHaveBeenCalled();
  });

  it("keeps the download picker ahead of baseline generation", async () => {
    const h = creationHarness();
    await h.create(null);
    expect(h.events).toEqual(["picker", "baseline"]);
    expect(h.dependencies.prepareSaveTarget).not.toHaveBeenCalled();
  });

  it("does not generate a project after cancelling its download destination", async () => {
    const h = creationHarness();
    h.dependencies.pickSaveFileTarget.mockResolvedValue(null);
    await expect(h.create(null)).resolves.toBe(false);
    expect(h.dependencies.createNativeBaseline).not.toHaveBeenCalled();
  });
});
