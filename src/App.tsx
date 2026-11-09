import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { browseForMapRoot } from "./api/addMapRoot";
import { isAbortError, messageFor } from "./api/errorMessage";
import { listMapDirectory, listMaps, getConfig } from "./api/listMaps";
import { loadAssetMap } from "./api/loadAssetMap";
import { loadEnvironmentLibrary, type EnvironmentLibrary } from "./api/loadEnvironmentLibrary";
import { loadIconLibrary } from "./api/loadIconLibrary";
import { loadItemCatalog, type ItemLookup } from "./api/loadItemCatalog";
import { loadMeshLibrary, type MeshLibrary } from "./api/loadMeshLibrary";
import { loadTextureLibrary, type TextureLibrary } from "./api/loadTextureLibrary";
import { sha256Hex } from "./api/sha256";
import { randomUuid } from "./api/randomUuid";
import { createMapEngineAdapter, MapEngineAdapterError } from "./mcp/adapter";
import { useMapEngineMcpBridge } from "./mcp/useMapEngineMcpBridge";
import type { ImportedMap, ItemCatalogEntry, MapLinks, MapSource, SourceListResponse } from "./api/contracts";
import {
  buildMapFile,
  compileMapFile,
  editMapFile,
  type ActorBatch,
  type ActorSpec,
  type CompiledMap,
  type EditPlan,
} from "./data/compileInWorker";
import { gridForMapSize, type MapGrid } from "./data/mapGrid";
import {
  actorCell,
  MOSA_SETTINGS_ITEM_ID,
  transformCapabilities,
  type EditorActor,
  type PersistentTransformMode,
} from "./editor/actors";
import { actorsFromBatch } from "./editor/fromBatch";
import {
  BrushStrokeSampler,
  BrushCellTracker,
  MAX_DETAILED_BRUSH_PREVIEW_CELLS,
  brushCellBounds,
  brushCellsForAnchors,
  brushFootprintCellUpperBound,
  brushSettingsForGrid,
  placementBrushCellBounds,
  placementBrushCellsForAnchors,
  defaultBrushSettings,
  type BrushFillPattern,
  type BrushSettings,
  type BrushTool,
  type PlaceBrushPolicy,
} from "./editor/brush";
import {
  placementBrushPreviewActors,
  placementGhostActorsOrNull,
  placementPairCellAvailable,
} from "./editor/brushPreview";
import { clampBuildPlaneValue, type BuildPlaneAxis } from "./editor/buildPlane";
import type { Cell, CellBox } from "./editor/cells";
import { boxSize, boxVolume, cellsEqual, clipBox, withinGrid } from "./editor/cells";
import {
  quaternionFromAxisAngle,
  quaternionToUeRotation,
  sceneToUeLocation,
  swapScaleAxes,
  ueLocationToScene,
} from "./editor/transform";
import { committedRegion, type EditCommit, type EditDrag, type EditDragMode } from "./editor/drag";
import { EDIT_GESTURE_BLOCKED_COMMANDS, historyAvailable, historyJumpAvailable } from "./editor/history";
import { combineHistoryTimeline } from "./editor/combinedHistory";
import { linkMembers } from "./editor/links";
import type { EditorModel, FillMode } from "./editor/model";
import { scaledMoveDelta } from "./editor/moveCommands";
import { encodeOverlay } from "./editor/overlay";
import type { HistoryStateToken } from "./editor/packedHistory";
import { runRegionActionJob, type RegionActionRequest } from "./editor/regionAction";
import { AIR_WALL_MAX_SPAN, airWallSpanTooLarge, planAirWall, type AirWallFaces } from "./editor/airWall";
import { resizeFace, type RegionAction, type RegionFace } from "./editor/region";
import {
  planPreparedPrefabPlacement,
  preparePrefabPlacement,
  type PrefabPlacementPreviewPlan,
} from "./editor/prefabPlacement";
import {
  captureSceneReplacement,
  sceneReplacementCurrent,
  type SceneReplacementCheckpoint,
  type SceneReplacementState,
} from "./editor/sceneReplacement";
import { rotateStamp, stampAnchor, stampBox, stampFrom, stampPlacements } from "./editor/stamp";
import {
  createMapFile,
  parentDirectoryId,
  pickSaveFileTarget,
  readAllowed,
  readMapFile,
  registerMobileMapFiles,
  releaseMobileMapFile,
  saveMapFile,
  splitEntryId,
  writeAllowed,
  writeMapFile,
  type PathChange,
} from "./fs/mapRoots";
import { SceneController, type EditHit, type EditModifiers, type SceneControllerCallbacks, type TransformChange } from "./scene/SceneController";
import { buildVoxelEligibleItemIds } from "./scene/voxels/voxelEligibility";
import type { HoverTone } from "./scene/edit/EditGizmos";
import type { CameraPose } from "./scene/camera/frameBounds";
import { gpuReport, type GpuReport } from "./scene/gpuSupport";
import { useClipboardStore } from "./state/clipboardStore";
import { askConfirm } from "./state/confirmStore";
import { useEditorStore, type EditTool } from "./state/editorStore";
import { editorRenderStateChanged, editorUiRevision } from "./state/editorSubscriptions";
import { useMapSettingsStore } from "./state/mapSettingsStore";
import { usePaintBlockStore } from "./state/paintBlockStore";
import { useSettingsStore } from "./state/settingsStore";
import { shortcutMatches, useShortcutStore, type ShortcutBindings, type ShortcutCommandId } from "./state/shortcutStore";
import { shouldShowVirtualControls, useVirtualControlsStore } from "./state/virtualControlsStore";
import { useVirtualInputStore, virtualModifierLatches } from "./state/virtualInputStore";
import { useViewPreferencesStore } from "./state/viewPreferencesStore";
import {
  resolveTemporaryHidden,
  temporaryHiddenIsEmpty,
  useTemporaryVisibilityStore,
} from "./state/temporaryVisibilityStore";
import { useViewerStore } from "./state/viewerStore";
import { useWorkspaceStore } from "./state/workspaceStore";
import { blockMaterialSurfaces } from "./tools/imageMap/blockBase";
import type { BuildTarget, GeneratorAction } from "./tools/generatorOutput";
import { mapFileName, mapNameError, mapSettingsEqual, copyMapName, headerPatchFor, showNameOf, DEFAULT_MAP_SETTINGS, PAYLOAD_MAP_NAME, type MapSettings } from "./tools/mapSettings";
import { decodeMosaSettings, encodeMosaSettings, type MosaSettings } from "./tools/mosaSettings";
import { PanelRightClose, PanelRightOpen } from "lucide-react";
import { EditorPanel } from "./ui/EditorPanel";
import { panelForEditState } from "./ui/editPanelNavigation";
import { EditMenu } from "./ui/editor/EditMenu";
import { HistoryPanel } from "./ui/editor/HistoryPanel";
import { SelectionParametersDialog } from "./ui/editor/SelectionParametersDialog";
import { TowerModuleSettingsDialog } from "./ui/editor/TowerModuleSettingsDialog";
import { TransformToggle } from "./ui/editor/TransformToggle";
import { SelectionInspector } from "./ui/editor/SelectionInspector";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { ContextShortcutHints } from "./ui/ContextShortcutHints";
import { VirtualControls } from "./ui/virtual/VirtualControls";
import { virtualCommandEvent, type EditorCommandEvent } from "./ui/virtual/virtualCommandEvent";
import type { VirtualControlsActions, VirtualControlsContext } from "./ui/virtual/virtualControlTypes";
import { CreateProjectDialog, type CreateProjectLocation } from "./ui/CreateProjectDialog";
import { ErrorState } from "./ui/ErrorState";
import { ActorInspector } from "./ui/Inspector";
import { KeyboardHelpDialog } from "./ui/KeyboardHelpDialog";
import { PanelResizer } from "./ui/PanelResizer";
import { currentInputInterfaceMode, useDefaultInputInterfaceMode, useInputInterfaceMode } from "./ui/inputInterface";
import { installKeyboardLock, modalOpen, viewportKeyboardBlocked } from "./ui/keyboardGuards";
import { LoadingState } from "./ui/LoadingState";
import { MapTabs } from "./ui/MapTabs";
import { importMobileMapSourcesSequentially } from "./ui/mobileMapImport";
import { MapSettingsDialog } from "./ui/MapSettingsDialog";
import { isMobileDevice, MobileFullscreenGuide } from "./ui/MobileFullscreenGuide";
import { OpenMapDialog } from "./ui/OpenMapDialog";
import { SceneViewport } from "./ui/SceneViewport";
import { SettingsDialog } from "./ui/SettingsDialog";
import { contextualShortcuts, shortcutSections, shouldOpenShortcutHelp } from "./ui/shortcuts";
import { StatusBar } from "./ui/StatusBar";
import { Toast, type ToastNotice } from "./ui/Toast";
import { TopToolbar, type TemporaryVisibilityToolbarState } from "./ui/TopToolbar";
import { ToolsPanel } from "./ui/ToolsPanel";
import { ImageToMapDialog, type ImageToMapSubmission } from "./ui/tools/ImageToMapDialog";
import { MapOptimizationDialog, type MapOptimizationKind } from "./ui/tools/MapOptimizationDialog";
import { ModelToBlocksDialog, type ModelToMapSubmission } from "./ui/tools/ModelToBlocksDialog";
import { TextToModelDialog } from "./ui/tools/TextToModelDialog";
import { WorkspacePanel } from "./ui/WorkspacePanel";
import { ActivityBar } from "./ui/ActivityBar";
import { RestorePrompt } from "./ui/RestorePrompt";
import {
  nextActiveAfterClose,
  readableSourceId,
  writableSource,
  workspaceDraftProjectId,
  workspaceOriginFileKind,
  type WorkspaceMapEntry,
  type WorkspaceMapOrigin,
} from "./ui/workspace/workspaceMaps";
import { isUnderId, remapIdThrough } from "./ui/workspace/treeSelection";
import { requiresRootRefresh } from "./ui/sourceBrowser";
import { decodeScene, DecodeSceneError } from "./workers/decodeScene";
import { cugcFileName, existingCugcSaveTarget, newDirectoryCugcSaveTarget, type NewDirectoryCugcSaveTarget } from "./project/browserSaveTarget";
import { decodeCugc, verifyCugcCandidate, type CugcOptionalEntry } from "./project/cugc";
import {
  ProjectDomainError,
  ProjectModel,
  type ActorRecord as ProjectActorRecord,
  type ProjectLink,
  type ResolvedPrefab,
  type SceneObjectTransformOperation,
} from "./project/model";
import {
  appendProjectPrefabInstanceProjection,
  authoringSelectionForHit,
  projectedEditorIdsForPrefabObject,
  projectedSelectionOwnerId,
  reconcileProjectPrefabInstanceProjection,
  reconcileProjectPrefabProjection,
} from "./project/editorProjection";
import {
  createPrefabEditorDraft,
  layoutStandalonePrefabEditor,
  prefabEditorObjectIds,
  prefabEditorSelectionForHit,
  prefabEditorStructure,
  prefabTemplateFromEditorDraft,
  type PrefabEditorDraft,
} from "./project/prefabEditor";
import {
  discardUnreachableProjectionCoverage,
  projectionCoverageTarget,
} from "./project/editorHistoryCoverage";
import {
  NATIVE_V7_DEFAULT_PROFILE,
  OpaqueNativeBaseline,
  createNativeBaseline,
  nativeProfileForDataFileVersion,
  validateNativeBaseline,
  type ParsedNativeBaselineFacts,
} from "./project/nativeBaseline";
import { encodeCugcProject, restoreProjectFromCugcAsync } from "./project/projectPersistence";
import {
  MAX_UGCP_COMPRESSED_BYTES,
  PROJECT_UGCP_GROUP_LINK_FEATURE_ID,
  PROJECT_UGCP_PAIR_LINK_FEATURE_ID,
  PROJECT_UGCP_PARAMETER_SCHEMA_ID,
  PROJECT_UGCP_PARAMETER_SCHEMA_VERSION,
  UGCP_SCHEMA_VERSION,
  UgcpError,
  finalizeProjectPrefabUgcp,
  importProjectPrefabUgcp,
  prepareUgcpPrefabDraftWrite,
  prepareUgcpPrefabPreview,
  prepareProjectPrefabUgcp,
  type DecodedUgcpPackage,
  type UgcpDependencyPolicy,
} from "./project/ugcp";
import { discoverOpfsRecoverySaveTarget, rebindOpfsRecoverySaveTarget } from "./project/opfsRecoveryTarget";
import { browserPendingSaveJournal } from "./project/pendingSaveJournal";
import {
  SaveCoordinator,
  fingerprintSaveTarget,
  navigatorSaveExternalLock,
  prepareSaveTarget,
  type SaveTarget,
  type TargetFingerprint,
} from "./project/saveCoordinator";
import {
  buildVersionManifest,
  CURRENT_PRODUCT_RELEASE,
  requireReleaseFeature,
  type ProductRelease,
} from "./project/versionRegistry";
import { buildBlankNativeBaseline } from "./ui/workspace/newProject";
import {
  buildCurrentMapStructure,
  EMPTY_CURRENT_MAP_STRUCTURE,
  prefabInstanceObjectSelectionKey,
  type CurrentMapStructureSelectionTarget,
} from "./ui/workspace/currentMapStructureModel";
import { projectPreviewFromModel } from "./ui/project/projectPreviewModel";
import {
  ObjectDetail,
  PrefabInstanceDetail,
  PrefabInstanceObjectDetail,
  selectedWholeObjectPreview,
  type PrefabInstanceObjectPreviewSelection,
  type ProjectPreviewCommands,
  type ProjectPreviewSelection,
} from "./ui/project/ProjectPreviews";
import { PrefabStageBar } from "./ui/project/PrefabStageBar";

/*
 * 中文导读：本文件是应用主壳，负责把各层拼起来，不实现具体算法。
 *  - 启动：bootstrap()
 *  - 打开/新建/切换地图：importSource / createNewProject / activateWorkspaceMap
 *  - 保存与导出：saveEdits / exportNativeData
 *  - 编辑命令：handleEditPick / applyRegion / runHistory
 *  - 界面接线：文件末尾的 return（工具栏、面板、对话框、SceneViewport）
 * 算法分别位于 editor/、project/、scene/。
 */

/** Why a scene load stopped, so a caller can tell a cancelled load from a broken one. */
type LoadOutcome = "loaded" | "cancelled" | "failed";

/** Where the open map came from, when it came from a file we can write back to. */
interface MapOrigin {
  sourceId: string;
  relativePath: string;
}

interface AuthoringProjectSession {
  readonly release: ProductRelease;
  readonly baseline: OpaqueNativeBaseline;
  readonly model: ProjectModel | null;
  readonly domainBaseRevision: number;
  readonly persistedBaseRevision: number;
  readonly baseEditPlanChain: readonly EditPlan[];
  /** Owned passive assets/meta carried byte-for-byte through overwrite and Recovery saves. */
  readonly optionalEntries: readonly CugcOptionalEntry[];
  readonly readOnlyReason: string | null;
  readonly requiresFormatUpgrade: boolean;
  readonly suggestedFileName: string;
  target: SaveTarget | NewDirectoryCugcSaveTarget | null;
  expectedFingerprint: TargetFingerprint | null;
  /** OPFS-only autosave slot; never aliases or acknowledges the main target. */
  recoveryTarget: SaveTarget | null;
  recoveryFingerprint: TargetFingerprint | null;
  /** A declined recovery is a divergent branch and stays locked this session. */
  recoveryProtected: boolean;
  editorModel: EditorModel | null;
  /** Stable live Editor id -> durable Project Actor id for this one session. */
  actorProjection: Map<number, string>;
  /** Editor history state aligned with the nearest non-projection Project command. */
  materializationBaseEditorState: HistoryStateToken | null;
  coordinator: SaveCoordinator;
}

interface PrefabStageSession extends PrefabEditorDraft {
  readonly definitionName: string;
  readonly mapModel: EditorModel | null;
  readonly mapGrid: MapGrid;
  readonly mapCamera: CameraPose;
  readonly mapEditing: boolean;
}

interface ProjectPrefabEditSession extends PrefabStageSession {
  readonly kind: "project";
  readonly definitionId: string;
  readonly baseContentRevision: number;
}

interface UgcpPrefabPreviewSession extends PrefabStageSession {
  readonly kind: "ugcp-preview";
  readonly packageId: string;
  readonly sourceId: string;
  readonly sourceName: string;
  readonly sourcePackage: DecodedUgcpPackage;
  readonly packageLocalIdByTemplateActorId: ReadonlyMap<string, string>;
}

type PrefabEditSession = ProjectPrefabEditSession | UgcpPrefabPreviewSession;

interface ProjectHistoryBridgeEntry {
  readonly session: AuthoringProjectSession;
  readonly editor: EditorModel;
  readonly label: string;
  readonly domainUndoDepthBefore: number;
  readonly domainUndoDepthAfter: number;
  readonly editorStateBefore: HistoryStateToken;
  readonly editorStateAfter: HistoryStateToken;
  readonly editorContentRevisionBefore: string;
  readonly editorContentRevisionAfter: string;
  readonly domainChanged: boolean;
  /** Dynamically re-synchronize Project around this ordinary Editor command. */
  readonly projectionCoverage?: boolean;
  readonly materializationBaseBefore?: HistoryStateToken | null;
  readonly materializationBaseAfter?: HistoryStateToken | null;
  /** Projected selection is transient; restore this owner explicitly after Redo. */
  readonly projectedSelectionOwnerAfter?: string;
}

interface ProjectHistoryBridge {
  undo: ProjectHistoryBridgeEntry[];
  redo: ProjectHistoryBridgeEntry[];
}

const PROJECT_PROJECTION_HISTORY_LABEL = "Synchronize editor projection";

function combinedHistoryState(
  session: AuthoringProjectSession | null,
  editor: EditorModel | null,
  prefabActive: boolean,
  bridge: ProjectHistoryBridge,
) {
  const domain = session?.model ?? null;
  const undoEntry = bridge.undo.at(-1);
  const redoEntry = bridge.redo.at(-1);
  const undoPending = Boolean(undoEntry && undoEntry.session === session
    && undoEntry.editor === editor && domain
    && (!undoEntry.projectionCoverage || (editor?.hasHistoryState(
      projectionCoverageTarget(undoEntry, "undo"),
    ) ?? false)));
  const redoPending = Boolean(redoEntry && redoEntry.session === session
    && redoEntry.editor === editor && domain
    && (!redoEntry.projectionCoverage || (editor?.hasHistoryState(
      projectionCoverageTarget(redoEntry, "redo"),
    ) ?? false)));
  const undoReady = Boolean(undoEntry && undoEntry.session === session
    && undoEntry.editor === editor && domain
    && editor?.historyStateToken === undoEntry.editorStateAfter
    && editor.contentRevision === undoEntry.editorContentRevisionAfter
    && (!undoEntry.projectionCoverage || editor.hasHistoryState(
      projectionCoverageTarget(undoEntry, "undo"),
    ))
    && (undoEntry.projectionCoverage || (domain.undoDepth === undoEntry.domainUndoDepthAfter
      && (!undoEntry.domainChanged || domain.undoLabel === undoEntry.label))
      || (domain.undoDepth > undoEntry.domainUndoDepthAfter
        && domain.undoLabel === PROJECT_PROJECTION_HISTORY_LABEL)));
  const redoReady = Boolean(redoEntry && redoEntry.session === session
    && redoEntry.editor === editor && domain
    && editor?.historyStateToken === redoEntry.editorStateBefore
    && editor.contentRevision === redoEntry.editorContentRevisionBefore
    && (!redoEntry.projectionCoverage || editor.hasHistoryState(
      projectionCoverageTarget(redoEntry, "redo"),
    ))
    && (redoEntry.projectionCoverage || (domain.undoDepth === redoEntry.domainUndoDepthBefore
      && (!redoEntry.domainChanged || domain.redoLabel === redoEntry.label))));
  const domainUndoLabel = domain?.undoLabel === PROJECT_PROJECTION_HISTORY_LABEL ? null : domain?.undoLabel ?? null;
  const domainRedoLabel = domain?.redoLabel === PROJECT_PROJECTION_HISTORY_LABEL ? null : domain?.redoLabel ?? null;
  return {
    canUndo: prefabActive
      ? editor?.canUndo === true
      : undoReady || editor?.canUndo === true || (!undoPending && domainUndoLabel !== null),
    canRedo: prefabActive
      ? editor?.canRedo === true
      : redoReady || editor?.canRedo === true || (!redoPending && domainRedoLabel !== null),
    undoLabel: prefabActive
      ? editor?.undoLabel ?? null
      : undoReady
        ? undoEntry?.label ?? null
        : editor?.canUndo ? editor.undoLabel : undoPending ? null : domainUndoLabel,
    redoLabel: prefabActive
      ? editor?.redoLabel ?? null
      : redoReady
        ? redoEntry?.label ?? null
        : editor?.canRedo ? editor.redoLabel : redoPending ? null : domainRedoLabel,
    requiresCoordinatedTraversal: false,
  };
}

function isNewDirectoryCugcSaveTarget(
  target: SaveTarget,
): target is NewDirectoryCugcSaveTarget {
  return "createdSource" in target
    && typeof (target as Partial<NewDirectoryCugcSaveTarget>).createdSource === "function";
}

interface PreparedCugcSourceIdentity {
  readonly projectId: string;
  readonly persistedRevision: number;
  readonly commitId: string;
  readonly byteLength: number;
  readonly sha256: string;
}

interface PreparedAuthoringProject {
  readonly projectId: string;
  readonly compiled: CompiledMap;
  readonly baseline: OpaqueNativeBaseline;
  readonly model: ProjectModel | null;
  readonly persistedRevision: number;
  readonly editPlanChain: readonly EditPlan[];
  readonly optionalEntries?: readonly CugcOptionalEntry[];
  readonly readOnlyReason: string | null;
  readonly requiresFormatUpgrade?: boolean;
  /** Identity of the exact bytes decoded by prepareAuthoringSource. */
  readonly cugcSourceIdentity?: PreparedCugcSourceIdentity;
}

interface DraftRecoveryOffer {
  readonly entry: WorkspaceMapEntry;
  readonly intendedTarget: NewDirectoryCugcSaveTarget;
  readonly recoveryTarget: SaveTarget;
  readonly candidate: Uint8Array;
  readonly fingerprint: TargetFingerprint;
}

function editorContentSequence(model: EditorModel | null): number {
  return model?.persistentRevisionSequence ?? 0;
}

function authoringRevision(session: AuthoringProjectSession): number {
  const domainDelta = session.model
    ? Math.max(0, session.model.currentRevision - session.domainBaseRevision)
    : 0;
  return session.persistedBaseRevision + editorContentSequence(session.editorModel) + domainDelta;
}

function hasOnlyFormatUpgrade(session: AuthoringProjectSession): boolean {
  return session.requiresFormatUpgrade
    && session.coordinator.lastSavedRevision === null
    && authoringRevision(session) === session.persistedBaseRevision;
}

function copyCugcOptionalEntries(entries: readonly CugcOptionalEntry[] | undefined): readonly CugcOptionalEntry[] {
  return Object.freeze((entries ?? []).map((entry) => Object.freeze({
    path: entry.path,
    bytes: Uint8Array.from(entry.bytes),
  })));
}

function nativeFactsFromCompiled(compiled: CompiledMap): ParsedNativeBaselineFacts {
  const manifest = compiled.loadedScene.manifest;
  return Object.freeze({
    dataFileVersion: manifest.fileVersion,
    gameMode: manifest.gameMode,
    actorCount: manifest.actorCount,
    parserBuildId: NATIVE_V7_DEFAULT_PROFILE.parserBuildId,
    mapSize: manifest.mapSize,
    sourceAnchorDigest: compiled.importedMap.sourceSha256,
  });
}

function projectReadOnlyMessage(error: unknown): string {
  return error instanceof Error ? error.message : "NativeBaseline 与当前写入配置不兼容。";
}

async function parseNativeBaselineBytes(bytes: Uint8Array): Promise<ParsedNativeBaselineFacts> {
  const compiled = await compileMapFile(Uint8Array.from(bytes).buffer, "NativeBaseline validation");
  return nativeFactsFromCompiled(compiled);
}

async function materializeProjectData(
  baseline: OpaqueNativeBaseline,
  editPlanChain: readonly EditPlan[],
  displayName: string,
  signal?: AbortSignal,
): Promise<CompiledMap> {
  let bytes = baseline.copyBytes();
  for (const plan of editPlanChain) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const written = await editMapFile(bytes.buffer, plan, signal);
    bytes = Uint8Array.from(written.bytes);
  }
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  return compileMapFile(bytes.buffer, displayName, signal);
}

/** Restore one already-owned CUGC byte snapshot without a second filesystem read. */
async function prepareCugcAuthoringBytes(
  sourceBytes: Uint8Array,
  displayName: string,
  signal?: AbortSignal,
): Promise<PreparedAuthoringProject> {
  const owned = Uint8Array.from(sourceBytes);
  const decoded = await decodeCugc(owned);
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const restored = await restoreProjectFromCugcAsync(decoded, {}, signal);
  // A future project-schema minor deliberately withholds both its parsed graph
  // and its edit plans. Materializing only native/base.data would therefore
  // show a plausible but false old scene. Reject before touching the viewport;
  // the import caller will preserve the scene it was asked to replace.
  if (restored.projectModel === null && restored.editPlanChain === null) {
    throw new Error("项目内容由更新版本定义，当前版本无法安全预览；未展示 NativeBaseline 占位场景。");
  }
  const editPlanChain = restored.editPlanChain ?? [];
  const compiled = await materializeProjectData(
    restored.nativeBaseline,
    editPlanChain,
    displayName,
    signal,
  );
  let nativeReadOnly: string | null = null;
  try {
    await validateNativeBaseline(restored.nativeBaseline, {
      parser: parseNativeBaselineBytes,
      projectSettings: restored.snapshot
        ? { gameMode: restored.snapshot.project.projectSettings.gameMode }
        : {},
    });
  } catch (caught) {
    nativeReadOnly = projectReadOnlyMessage(caught);
  }
  const containerReadOnly = restored.access === "read-only"
    ? restored.readOnlyReasons.map((reason) => reason.code).join("、") || "项目使用了当前版本未知的能力"
    : null;
  return {
    projectId: decoded.manifest.projectId,
    compiled,
    baseline: restored.nativeBaseline,
    model: restored.projectModel,
    persistedRevision: decoded.manifest.persistedRevision,
    editPlanChain,
    optionalEntries: restored.raw.optionalEntries,
    readOnlyReason: nativeReadOnly ?? containerReadOnly,
    requiresFormatUpgrade: restored.migration !== undefined,
    cugcSourceIdentity: {
      projectId: decoded.manifest.projectId,
      persistedRevision: decoded.manifest.persistedRevision,
      commitId: decoded.manifest.commitId,
      byteLength: owned.byteLength,
      sha256: await sha256Hex(owned.buffer),
    },
  };
}

function createAuthoringSession(
  prepared: PreparedAuthoringProject,
  options: {
    readonly target: SaveTarget | NewDirectoryCugcSaveTarget | null;
    readonly expectedFingerprint: TargetFingerprint | null;
    readonly suggestedFileName: string;
    readonly acknowledged: boolean;
    readonly lastSavedRevision?: number | null;
    readonly lastRecoveryRevision?: number | null;
  },
): AuthoringProjectSession {
  const session: AuthoringProjectSession = {
    release: CURRENT_PRODUCT_RELEASE,
    baseline: prepared.baseline,
    model: prepared.model,
    domainBaseRevision: prepared.model?.currentRevision ?? prepared.persistedRevision,
    persistedBaseRevision: prepared.persistedRevision,
    baseEditPlanChain: Object.freeze([...prepared.editPlanChain]),
    optionalEntries: copyCugcOptionalEntries(prepared.optionalEntries),
    readOnlyReason: prepared.readOnlyReason,
    requiresFormatUpgrade: Boolean(prepared.requiresFormatUpgrade && !prepared.readOnlyReason),
    suggestedFileName: cugcFileName(options.suggestedFileName),
    target: options.target,
    expectedFingerprint: options.expectedFingerprint,
    recoveryTarget: null,
    recoveryFingerprint: null,
    recoveryProtected: false,
    editorModel: null,
    actorProjection: new Map(),
    materializationBaseEditorState: null,
    coordinator: null as unknown as SaveCoordinator,
  };
  session.coordinator = new SaveCoordinator({
    projectId: prepared.projectId,
    currentRevision: () => authoringRevision(session),
    verifier: verifyCugcCandidate,
    lastSavedRevision: prepared.requiresFormatUpgrade && !prepared.readOnlyReason ? null : Object.hasOwn(options, "lastSavedRevision")
      ? options.lastSavedRevision ?? null
      : options.acknowledged ? prepared.persistedRevision : null,
    lastRecoveryRevision: options.lastRecoveryRevision ?? null,
    committedFingerprint: options.expectedFingerprint,
    boundTargetIdentity: options.acknowledged ? options.target?.identity ?? null : null,
    externalLock: navigatorSaveExternalLock(),
  });
  return session;
}

/** A removed main target is no longer a saved checkpoint for loss/Save UI. */
function unbindDeletedSaveTarget(session: AuthoringProjectSession): void {
  const previous = session.coordinator;
  session.target = null;
  session.expectedFingerprint = null;
  session.coordinator = new SaveCoordinator({
    projectId: previous.projectId,
    currentRevision: () => authoringRevision(session),
    verifier: verifyCugcCandidate,
    lastSavedRevision: null,
    lastRecoveryRevision: previous.lastRecoveryRevision,
    committedFingerprint: null,
    boundTargetIdentity: null,
    externalLock: navigatorSaveExternalLock(),
  });
}

function assertCugcFingerprintMatchesPrepared(
  prepared: PreparedAuthoringProject,
  fingerprint: TargetFingerprint | null,
): asserts fingerprint is TargetFingerprint {
  const source = prepared.cugcSourceIdentity;
  if (!source || !fingerprint
    || fingerprint.projectId !== source.projectId
    || fingerprint.persistedRevision !== source.persistedRevision
    || fingerprint.commitId !== source.commitId
    || fingerprint.byteLength !== source.byteLength
    || fingerprint.sha256 !== source.sha256) {
    throw new Error("项目文件在读取期间发生变化；为避免覆盖外部修改，已取消打开。请刷新目录后重试。");
  }
}

function sameCugcFingerprintContent(left: TargetFingerprint, right: TargetFingerprint): boolean {
  return left.byteLength === right.byteLength
    && left.sha256 === right.sha256
    && left.projectId === right.projectId
    && left.persistedRevision === right.persistedRevision
    && left.commitId === right.commitId;
}

interface SelectionParametersSession {
  /** The mutable model and selection resolved at the instant G was pressed. */
  model: EditorModel;
  item: Pick<ItemCatalogEntry, "id" | "name" | "customProperty" | "customDefaults">;
  actors: EditorActor[];
  draft: number[];
  /** The effective header mode at the same instant, including staged edits. */
  gameMode: number;
}

interface TowerModuleSettingsSession {
  model: EditorModel;
  /** Null means applying should create the native settings singleton. */
  initial: MosaSettings | null;
}

interface PendingPrefabPlacement {
  readonly definitionId: string;
  readonly yawQuarterTurns: number;
}

/** Which hover colour each tool arms; the renderer only knows the colours. */
const TOOL_TONES: Record<EditTool, HoverTone> = {
  select: "select",
  place: "add",
  paint: "paint",
  erase: "remove",
  // The transformer acts on what is already selected rather than on what is
  // under the cursor, so it reads as selecting: the outline it draws is there
  // to say "this is the block you would pick up", not "this is about to change".
  transform: "select",
  // 连接 picks two actors that already exist and changes neither, so it reads
  // as selecting too.
  connect: "select",
};

const EDIT_TOOL_COMMANDS: readonly [ShortcutCommandId, EditTool][] = [
  ["tool-select", "select"], ["tool-place", "place"], ["tool-paint", "paint"],
  ["tool-erase", "erase"], ["tool-transform", "transform"], ["tool-connect", "connect"],
];

const TRANSFORM_MODE_COMMANDS = [
  ["transform-translate", "translate"], ["transform-rotate", "rotate"], ["transform-scale", "scale"],
] as const;

/**
 * What can be done to the region box.
 *
 * The same four verbs as the tools, but named separately because the box is
 * pointed at one of them explicitly -- from the panel, or with Enter, which
 * uses whichever tool is armed.
 */
const REGION_ACTION_OF_TOOL: Record<EditTool, RegionAction> = {
  select: "select",
  place: "fill",
  paint: "paint",
  erase: "erase",
  // Neither the transformer nor 连接 has a verb of its own to point at a box:
  // both act on actors that are already there, one at a time.
  connect: "select",
  // The transformer has no verb of its own to point at a box: it acts on a
  // selection, so the useful thing a box can do for it is make one.
  transform: "select",
};

function exportStem(name: string): string {
  return name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").replace(/\.(?:data|cugc|ugcp)$/i, "") || "map";
}

/**
 * What a map's remembered camera view is filed under.
 *
 * The file it came from, rather than its scene key: a scene key is a hash of
 * the contents, so saving an edit mints a new one, and a view filed under the
 * old key would be lost by the very save that takes care to keep the camera
 * still. A scene with no file yet -- a generated preview -- is filed under its
 * scene key, which is the only name it has.
 */
function cameraViewKey(sourceId: string | null, sceneKey: string): string {
  return sourceId ?? `scene:${sceneKey}`;
}

/**
 * Clone the live source for the compiler worker without monopolising one task.
 *
 * `editMapFile` transfers its input buffer. The editor model continues to index
 * this original source after a checkpoint, so one clone is required here; the
 * source buffer itself must never be transferred or replaced independently.
 */
async function copyMapSnapshot(source: Uint8Array): Promise<ArrayBuffer> {
  const copy = new Uint8Array(source.byteLength);
  const chunkSize = 4 * 1024 * 1024;
  for (let offset = 0; offset < source.byteLength; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, source.byteLength);
    copy.set(source.subarray(offset, end), offset);
    if (end < source.byteLength) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    }
  }
  return copy.buffer;
}

/** `14:32:05`, for a notice whose whole job is "just now". */
function clockLabel(at: Date): string {
  return at.toLocaleTimeString("zh-CN", { hour12: false });
}

function sameNumberArray(left: readonly number[], right: readonly number[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** Exact content fallback for legacy/project Actors that do not yet carry an Ord. */
function projectActorMatchesEditor(project: ProjectActorRecord, editor: EditorActor): boolean {
  if (project.itemId !== editor.itemId
    || (project.actorId > 0 && editor.actorId > 0 && project.actorId !== editor.actorId)) return false;
  if (!sameNumberArray(project.params, editor.params)) return false;
  if (project.color === null || editor.color === null) {
    if (project.color !== editor.color) return false;
  } else if (!sameNumberArray(project.color, editor.color)) return false;
  const left = project.transform;
  const right = editor.transform;
  if (left.mode !== right.mode) return false;
  if (left.mode === 1 && right.mode === 1) {
    return left.rotationIndex === right.rotationIndex && sameNumberArray(left.cell, right.cell);
  }
  if (left.mode === 2 && right.mode === 2) {
    return sameNumberArray(left.location, right.location)
      && sameNumberArray(left.rotation, right.rotation)
      && sameNumberArray(left.scale, right.scale);
  }
  return left.mode === 3 && right.mode === 3
    && sameNumberArray(left.location, right.location)
    && sameNumberArray(left.scale, right.scale);
}

/**
 * Resolve durable Project Actors onto one live EditorModel without reusing a
 * physical actor. Native record index wins, then positive Ord, then an exact
 * content match for old/unlinked additions whose native Ord is zero.
 */
function editorIdsForProjectActors(
  editor: EditorModel,
  actors: readonly ProjectActorRecord[],
  projection: ReadonlyMap<number, string> = new Map(),
): ReadonlyMap<string, number> {
  const resolved = new Map<string, number>();
  const used = new Set<number>();
  const live = editor.savedActors();
  const persistentIds = new Set(live.map((actor) => actor.id));
  const accept = (actor: ProjectActorRecord, candidate: EditorActor | null): boolean => {
    if (!candidate || !persistentIds.has(candidate.id) || used.has(candidate.id)) return false;
    resolved.set(actor.id, candidate.id);
    used.add(candidate.id);
    return true;
  };
  const actorById = new Map(actors.map((actor) => [actor.id, actor]));
  for (const [editorId, projectId] of projection) {
    const actor = actorById.get(projectId);
    if (actor) accept(actor, editor.actor(editorId));
  }
  for (const actor of actors) {
    if (resolved.has(actor.id)) continue;
    if (actor.nativeId === undefined) continue;
    const candidate = editor.actor(actor.nativeId);
    if (candidate && candidate.itemId === actor.itemId
      && (actor.actorId <= 0 || candidate.actorId === actor.actorId)) accept(actor, candidate);
  }
  const byOrd = new Map<number, EditorActor[]>();
  if (actors.some((actor) => !resolved.has(actor.id) && actor.actorId > 0)) {
    for (const actor of live) {
      if (used.has(actor.id) || actor.actorId <= 0) continue;
      const bucket = byOrd.get(actor.actorId);
      if (bucket) bucket.push(actor);
      else byOrd.set(actor.actorId, [actor]);
    }
  }
  for (const actor of actors) {
    if (resolved.has(actor.id) || actor.actorId <= 0) continue;
    // Native Ord values can be duplicated; retain first-unused matching semantics.
    const candidates = byOrd.get(actor.actorId);
    accept(actor, candidates?.find((candidate) => !used.has(candidate.id)) ?? null);
  }
  const unmatched = actors.filter((actor) => !resolved.has(actor.id));
  const payloadKey = (actor: ProjectActorRecord | EditorActor): string => {
    const transform = actor.transform;
    return JSON.stringify([
      actor.itemId, actor.color, actor.params, transform.mode,
      ...(transform.mode === 1
        ? [transform.cell, transform.rotationIndex]
        : transform.mode === 2
          ? [transform.location, transform.scale, transform.rotation]
          : [transform.location, transform.scale]),
    ]);
  };
  const byPayload = new Map<string, { actors: EditorActor[]; cursor: number }>();
  if (unmatched.length > 0) {
    for (const actor of live) {
      if (used.has(actor.id)) continue;
      const key = payloadKey(actor);
      const bucket = byPayload.get(key);
      if (bucket) bucket.actors.push(actor);
      else byPayload.set(key, { actors: [actor], cursor: 0 });
    }
  }
  for (const actor of unmatched) {
    if (resolved.has(actor.id)) continue;
    const bucket = byPayload.get(payloadKey(actor));
    if (!bucket) continue;
    while (bucket.cursor < bucket.actors.length && used.has(bucket.actors[bucket.cursor].id)) bucket.cursor += 1;
    let candidate: EditorActor | undefined;
    for (let index = bucket.cursor; index < bucket.actors.length; index += 1) {
      const entry = bucket.actors[index];
      if (!used.has(entry.id) && projectActorMatchesEditor(actor, entry)) {
        candidate = entry;
        break;
      }
    }
    if (candidate) accept(actor, candidate);
  }
  return resolved;
}

// 中文：笔刷擦除/上色跳过临时隐藏的物件——看不见的东西不应被顺手改掉。
/** Drop ids the 临时显示开关 has hidden: a brush acts on what the builder can see. */
function withoutTemporaryHidden(model: EditorModel, ids: number[]): number[] {
  const hidden = useTemporaryVisibilityStore.getState().hiddenFor(model);
  if (temporaryHiddenIsEmpty(hidden)) return ids;
  const resolved = resolveTemporaryHidden(model, hidden);
  return ids.filter((id) => !resolved.has(id));
}

function actorProjectionForEditor(
  model: ProjectModel | null,
  editor: EditorModel | null,
  previous: ReadonlyMap<number, string> = new Map(),
): Map<number, string> {
  if (!model || !editor) return new Map();
  return new Map([...editorIdsForProjectActors(editor, model.actors, previous)]
    .map(([projectId, editorId]) => [editorId, projectId]));
}

function attachEditorModel(session: AuthoringProjectSession, editor: EditorModel | null): void {
  session.editorModel = editor;
  session.actorProjection = actorProjectionForEditor(session.model, editor, session.actorProjection);
  session.materializationBaseEditorState = editor?.historyStateToken ?? null;
}

/** A committed Project command is a new branch even when it writes no Editor bytes. */
function discardEditorRedoBranch(editor: EditorModel): void {
  const editorState = useEditorStore.getState();
  if (editorState.model !== editor || !editor.canRedo) return;
  editorState.mutate((liveModel) => {
    if (liveModel === editor) liveModel.discardRedo();
  });
}

function clearProjectProjectionCoverage(
  bridge: ProjectHistoryBridge,
  session: AuthoringProjectSession,
  editor: EditorModel,
): void {
  const keep = (entry: ProjectHistoryBridgeEntry): boolean => !(
    entry.projectionCoverage && entry.session === session && entry.editor === editor
  );
  bridge.undo = bridge.undo.filter(keep);
  bridge.redo = bridge.redo.filter(keep);
}

/**
 * Cover every retained persistent Editor command since the last user Project
 * command. Save/export synchronization is derived state: traversing one of
 * these entries rolls all consecutive projection commands back to that stable
 * Project baseline and re-synchronizes the Editor target, so the save itself
 * never becomes a visible history operation.
 */
function replaceProjectProjectionCoverage(
  bridge: ProjectHistoryBridge,
  session: AuthoringProjectSession,
  editor: EditorModel,
): boolean {
  clearProjectProjectionCoverage(bridge, session, editor);
  // A Project synchronization is a new Project branch. Non-projection redo
  // entries can no longer be reached, while Editor redo transitions are
  // rebuilt below as projection coverage.
  bridge.redo = [];
  const base = session.materializationBaseEditorState;
  const domain = session.model;
  if (!base || !domain) return false;
  const transitions = editor.persistentHistoryTransitionsFrom(base)
    ?? editor.persistentHistoryTransitionsFrom(editor.retainedHistoryOriginStateToken);
  if (transitions === null) return false;
  const entry = (
    transition: (typeof transitions)[number],
  ): ProjectHistoryBridgeEntry => ({
    session,
    editor,
    label: transition.label,
    domainUndoDepthBefore: domain.undoDepth,
    domainUndoDepthAfter: domain.undoDepth,
    editorStateBefore: transition.beforeStateToken,
    editorStateAfter: transition.afterStateToken,
    editorContentRevisionBefore: transition.beforeContentRevision,
    editorContentRevisionAfter: transition.afterContentRevision,
    domainChanged: false,
    projectionCoverage: true,
  });
  bridge.undo.push(...transitions.filter((transition) => transition.applied).map(entry));
  bridge.redo.push(...transitions.filter((transition) => !transition.applied).reverse().map(entry));
  return transitions.length > 0;
}

function projectActorForEditor(
  model: ProjectModel,
  editor: EditorActor,
  projection: ReadonlyMap<number, string> = new Map(),
): ProjectActorRecord | null {
  const projectedId = projection.get(editor.id);
  if (projectedId) {
    const projected = model.actor(projectedId);
    if (projected) return projected;
  }
  if (editor.id >= 0) {
    const native = model.actors.find((actor) => actor.nativeId === editor.id);
    if (native) return native;
  }
  if (editor.actorId > 0) {
    const byOrd = model.actors.find((actor) => actor.actorId === editor.actorId);
    if (byOrd) return byOrd;
  }
  return model.actors.find((actor) => projectActorMatchesEditor(actor, editor)) ?? null;
}

function selectedProjectActorIds(
  model: ProjectModel,
  editor: EditorModel,
  projection: ReadonlyMap<number, string>,
): string[] {
  const selectedEditorIds = editor.selection.filter((id) => !editor.isProjectedActor(id));
  const actorIds: string[] = [];
  const seen = new Set<string>();
  for (const editorId of selectedEditorIds) {
    const actor = editor.actor(editorId);
    if (!actor) continue;
    const projectActor = projectActorForEditor(model, actor, projection);
    if (!projectActor) {
      throw new ProjectDomainError("PROJECT_ENTITY_NOT_FOUND", `结构体 ${editorId} 尚未同步到项目。`);
    }
    if (seen.has(projectActor.id)) {
      throw new ProjectDomainError("PROJECT_INVALID_INPUT", "所选结构体无法唯一映射到项目内容。");
    }
    seen.add(projectActor.id);
    actorIds.push(projectActor.id);
  }
  return actorIds;
}

function projectCommandMessage(error: unknown): string {
  if (!(error instanceof ProjectDomainError)) return messageFor(error);
  switch (error.code) {
    case "OBJECT_MEMBER_ALREADY_OWNED": return "所选结构体已属于另一个对象；请先解散原对象。";
    case "OBJECT_TRANSFORM_UNSUPPORTED": return `对象的成员能力不兼容：${error.message}`;
    case "PREFAB_DEFINITION_IN_USE": return "该预制件仍有实例引用；请先解除关联或删除实例。";
    case "PREFAB_BROKEN_REFERENCE": return "预制件引用已损坏，无法执行此操作。";
    default: return error.message;
  }
}

async function readBoundedUgcpArchive(input: File | MapSource): Promise<Uint8Array> {
  if (input.size > MAX_UGCP_COMPRESSED_BYTES) {
    throw new UgcpError("ARCHIVE_LIMIT", `UGCP 文件超过 ${MAX_UGCP_COMPRESSED_BYTES} 字节的压缩包上限。`);
  }
  const archive = "sourceId" in input
    ? new Uint8Array((await readMapFile(input.sourceId, MAX_UGCP_COMPRESSED_BYTES)).bytes)
    : new Uint8Array(await input.arrayBuffer());
  if (archive.byteLength > MAX_UGCP_COMPRESSED_BYTES) {
    throw new UgcpError("ARCHIVE_LIMIT", `UGCP 文件超过 ${MAX_UGCP_COMPRESSED_BYTES} 字节的压缩包上限。`);
  }
  return archive;
}

function ugcpArchiveDigest(bytes: Uint8Array): Promise<string> {
  return sha256Hex(Uint8Array.from(bytes).buffer);
}

function projectUgcpDependencyPolicy(
  domain: ProjectModel,
  catalog: ItemLookup | null,
): UgcpDependencyPolicy {
  const compatibility = domain.project.compatibilityIdentity;
  return {
    nativeProfiles: [{
      profileId: compatibility.profileId,
      dataFileVersion: compatibility.dataFileVersion,
      gameModes: [domain.project.projectSettings.gameMode],
    }],
    itemIds: catalog ? [...catalog.byId.keys()] : [],
    actorClassIds: [],
    parameterSchemas: [{
      schemaId: PROJECT_UGCP_PARAMETER_SCHEMA_ID,
      schemaVersion: PROJECT_UGCP_PARAMETER_SCHEMA_VERSION,
    }],
    linkFeatureIds: [PROJECT_UGCP_PAIR_LINK_FEATURE_ID, PROJECT_UGCP_GROUP_LINK_FEATURE_ID],
    featureIds: [],
  };
}

function prefabStageBlockingMessage(stage: PrefabEditSession, action: string): string {
  return stage.kind === "ugcp-preview"
    ? `请先关闭当前 UGCP 独立编辑，再${action}。`
    : `请先应用或取消当前预制件编辑，再${action}。`;
}

function prefabOperationForTransformChange(change: TransformChange): SceneObjectTransformOperation {
  if (change.kind === "translate") {
    return { kind: "translate", delta: sceneToUeLocation(change.delta) };
  }
  if (change.kind === "rotate") {
    return {
      kind: "rotate",
      rotation: quaternionToUeRotation(quaternionFromAxisAngle(change.axis, change.angle)),
    };
  }
  return { kind: "scale", factor: swapScaleAxes(change.factor) };
}

function prefabTranslationForCellDelta(delta: readonly number[]): [number, number, number] {
  return delta.map((value) => value * 100) as [number, number, number];
}

export function synchronizeProjectMaterialization(
  domain: ProjectModel,
  editor: EditorModel,
  projection: ReadonlyMap<number, string>,
): Map<number, string> {
  const savedActors = editor.savedActors();
  const changedSourceIds = new Set(editor.hiddenSourceIndices());
  const ordOccurrences = new Map<number, number>();
  for (const actor of domain.actors) {
    if (actor.actorId > 0) ordOccurrences.set(actor.actorId, (ordOccurrences.get(actor.actorId) ?? 0) + 1);
  }
  for (const actor of savedActors) {
    if (actor.actorId > 0) ordOccurrences.set(actor.actorId, (ordOccurrences.get(actor.actorId) ?? 0) + 1);
  }
  const actors = savedActors.map((actor) => {
    const projectId = projection.get(actor.id);
    // Native preview floats are quantized; unchanged source records retain
    // authoring precision only when the identity or full payload is unambiguous.
    const candidate = projectId && actor.id >= 0 && !changedSourceIds.has(actor.id)
      ? domain.actor(projectId)
      : null;
    const pristine = candidate && candidate.itemId === actor.itemId && candidate.actorId === actor.actorId
      && ((actor.actorId > 0 && ordOccurrences.get(actor.actorId) === 2) || projectActorMatchesEditor(candidate, actor))
      ? candidate
      : null;
    return {
      sourceKey: actor.id,
      ...(projectId ? { projectId } : {}),
      ...(actor.id >= 0 ? { nativeId: actor.id } : {}),
      itemId: pristine?.itemId ?? actor.itemId,
      actorId: pristine?.actorId ?? actor.actorId,
      transform: pristine?.transform ?? editor.persistentTransformOf(actor),
      color: pristine ? pristine.color : actor.color,
      params: pristine?.params ?? actor.params,
      ...(pristine ? { capabilities: pristine.capabilities } : {}),
    };
  });
  const links = editor.links.flatMap((link) => {
    if (linkMembers(link).some((id) => editor.isProjectedActor(id))) return [];
    return link.kind === "orphan" ? [] : [{
      kind: link.kind,
      mainSourceKey: link.main,
      childSourceKeys: [...link.children],
    }];
  });
  const { result: synchronized } = domain.commands.transaction("Synchronize editor projection", () => {
    const result = domain.commands.synchronizeMaterializedActors(actors, links);
    const header = editor.header;
    domain.commands.updateProjectSettings({
      ...(header.gameMode === undefined ? {} : { gameMode: header.gameMode }),
      ...(header.mapSize === undefined ? {} : { mapSize: header.mapSize }),
      ...(header.skyLevelNameIndex === undefined ? {} : { skyLevelNameIndex: header.skyLevelNameIndex }),
      ...(header.groundNameIndex === undefined ? {} : { groundNameIndex: header.groundNameIndex }),
    });
    return result;
  });
  const actorIdBySourceKey = synchronized.actorIdBySourceKey;
  return new Map(savedActors.flatMap((actor) => {
    const projectId = actorIdBySourceKey[String(actor.id)];
    return projectId ? [[actor.id, projectId] as const] : [];
  }));
}

/** Realize domain actors into the live Editor projection in one undoable step. */
function materializeProjectActors(
  editor: EditorModel,
  label: string,
  actors: readonly ProjectActorRecord[],
  links: readonly ProjectLink[],
): readonly number[] {
  const linked = new Set(links.flatMap((link) => [link.mainActorId, ...link.childActorIds]));
  const createdIds: number[] = [];
  editor.transaction(label, (draft) => {
    const editorIdByProjectId = new Map<string, number>();
    for (const actor of actors) {
      const id = draft.create({
        itemId: actor.itemId,
        actorId: linked.has(actor.id) ? draft.allocateActorId() : actor.actorId,
        transform: structuredClone(actor.transform),
        color: actor.color === null ? null : [...actor.color],
        params: [...actor.params],
      });
      editorIdByProjectId.set(actor.id, id);
      createdIds.push(id);
    }
    const nextLinks = links.map((link) => ({
      kind: link.kind,
      main: editorIdByProjectId.get(link.mainActorId) as number,
      children: link.childActorIds.map((id) => editorIdByProjectId.get(id) as number),
    }));
    if (nextLinks.length > 0) draft.link([...draft.links(), ...nextLinks]);
    draft.select([...editorIdByProjectId.values()]);
  });
  return createdIds;
}

/** Realize a detached prefab into the live editor in one undoable transaction. */
function materializeDetachedPrefab(editor: EditorModel, resolved: ResolvedPrefab): readonly number[] {
  return materializeProjectActors(
    editor,
    "解除预制件实例关联",
    resolved.actors,
    resolved.links,
  );
}

function removeEditorActors(editor: EditorModel, label: string, ids: readonly number[]): boolean {
  const removed = new Set(ids);
  if (removed.size === 0) return false;
  return editor.transaction(label, (draft) => {
    for (const id of removed) {
      if (draft.get(id)) draft.set(id, id < 0 ? undefined : null);
    }
    const nextLinks = draft.links().filter((link) => link.kind === "orphan"
      ? link.nodes.every((id) => !removed.has(id))
      : !removed.has(link.main) && link.children.every((id) => !removed.has(id)));
    if (nextLinks.length !== draft.links().length) draft.link(nextLinks);
    draft.select(editor.selection.filter((id) => !removed.has(id)));
  });
}

function actorSpecForProjectExport(actor: ProjectActorRecord, actorId: number): ActorSpec {
  return {
    transform: structuredClone(actor.transform),
    itemId: actor.itemId,
    actorId,
    color: actor.color === null ? null : [...actor.color],
    params: [...actor.params],
  };
}

/**
 * Materialize domain-only Object copies, detached Prefabs and live Prefab
 * instances after the EditorModel plan. Actors already represented by a native
 * index/Ord stay owned by the editor plan, preventing duplicate export records.
 */
export function projectDomainExportPlan(
  domain: ProjectModel,
  editor: EditorModel,
  baseLinks: MapLinks,
  projection: ReadonlyMap<number, string> = new Map(),
): EditPlan | null {
  const flattened = domain.flattenForExport();
  const physical = editorIdsForProjectActors(editor, domain.actors, projection);
  const domainOnly = flattened.actors.filter((actor) => (
    actor.source.kind === "prefab-instance"
      || (actor.nativeId === undefined && !physical.has(actor.id))
  ));
  if (domainOnly.length === 0) return null;

  let nextActorId = Math.max(0, ...editor.savedActors().map((actor) => actor.actorId)) + 1;
  const actorIdByProjectId = new Map<string, number>();
  for (const actor of flattened.actors) {
    if (domainOnly.some((candidate) => candidate.id === actor.id)) {
      actorIdByProjectId.set(actor.id, nextActorId++);
      continue;
    }
    const editorId = physical.get(actor.id);
    const live = editorId === undefined ? null : editor.actor(editorId);
    if (live && live.actorId > 0) actorIdByProjectId.set(actor.id, live.actorId);
  }

  const links: MapLinks = {
    pairs: baseLinks.pairs.map(([main, child]) => [main, child]),
    groups: baseLinks.groups.map((group) => ({ main: group.main, children: [...group.children] })),
  };
  const domainOnlyIds = new Set(domainOnly.map((actor) => actor.id));
  const pairKeys = new Set(links.pairs.map(([main, child]) => `${main}:${child}`));
  const groupKeys = new Set(links.groups.map((group) => `${group.main}:${group.children.join(",")}`));
  for (const link of flattened.links) {
    const members = [link.mainActorId, ...link.childActorIds];
    if (!members.some((id) => domainOnlyIds.has(id))) continue;
    const ids = members.map((id) => actorIdByProjectId.get(id) ?? 0);
    if (ids.some((id) => id <= 0)) {
      throw new ProjectDomainError(
        "PROJECT_INVALID_INPUT",
        "Project link cannot be exported because one endpoint has no stable native Actor id.",
        { members },
      );
    }
    if (link.kind === "pair") {
      const key = `${ids[0]}:${ids[1]}`;
      if (!pairKeys.has(key)) {
        pairKeys.add(key);
        links.pairs.push([ids[0], ids[1]]);
      }
    } else {
      const key = `${ids[0]}:${ids.slice(1).join(",")}`;
      if (!groupKeys.has(key)) {
        groupKeys.add(key);
        links.groups.push({ main: ids[0], children: ids.slice(1) });
      }
    }
  }
  return {
    added: domainOnly.map((actor) => actorSpecForProjectExport(actor, actorIdByProjectId.get(actor.id) as number)),
    links,
  };
}

/**
 * The name a copy of `map` is offered under, by the game's own copy rule.
 *
 * `UGCCopyMap` gives a copy a fresh timestamp and -- only when its name is still
 * the one the original carries -- the `(N)` suffix, so that the two do not sit
 * in 草稿箱 under one name. A name the settings panel has since been given is
 * taken as typed, which is the same test the game makes.
 *
 * `settings` is what the copy is being *written* with, not the durable template:
 * the game mode leads the file name and it is read back out of it, so a copy of
 * an open map named from the template would land in 草稿箱 under whichever mode
 * a new map happened to be set to rather than its own.
 *
 * The names counted against are the workspace's, this app's nearest thing to the
 * game's 草稿箱 listing. It cannot be the folder the copy is about to land in:
 * that is the save picker's business and is not known until after it closes.
 */
function copyFileNameFor(map: ImportedMap, settings: MapSettings): string {
  const original = showNameOf(map.name);
  const known = useWorkspaceStore.getState().maps.map((entry) => showNameOf(entry.map.name));
  const mapName = settings.mapName === original ? copyMapName(original, known) : settings.mapName;
  return mapFileName({ ...settings, mapName }, new Date());
}

/** A promise and the call that resolves it, for one run of a startup step. */
interface Gate {
  ready: Promise<void>;
  settled(): void;
}

function openable(): Gate {
  let settled = (): void => {};
  const ready = new Promise<void>((resolve) => { settled = resolve; });
  return { ready, settled };
}

// 中文：应用根组件——持有会话与命令，向下传状态和回调。
export function App() {
  const controllerRef = useRef<SceneController | null>(null);
  /** Physical hold key used to select one member instead of its owning Object. */
  const selectionDrillHeldCodeRef = useRef<string | null>(null);
  /** The editor keyboard's command body, reachable by the touch overlay's buttons. */
  const virtualEditorCommandRef = useRef<((event: EditorCommandEvent, command: ShortcutCommandId) => void) | null>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const importAbortRef = useRef<AbortController | null>(null);
  const sourceBrowseAbortRef = useRef<AbortController | null>(null);
  /** The tail of the ordered region-command queue and its shared session abort. */
  const regionJobAbortRef = useRef<AbortController | null>(null);
  const regionJobSettledRef = useRef<Promise<void> | null>(null);
  const generationRef = useRef(0);
  const meshLibraryRef = useRef<MeshLibrary | null>(null);
  const textureLibraryRef = useRef<TextureLibrary | null>(null);
  /** The one in-flight fetch of the environment library, so it is asked for once. */
  const environmentRequestRef = useRef<Promise<EnvironmentLibrary | null> | null>(null);
  // The exact bytes of the map currently shown, kept so "export" re-saves it.
  const sourceBytesRef = useRef<Uint8Array | null>(null);
  /** Product-authoring state; `.data` is only its immutable native/render boundary. */
  const projectSessionRef = useRef<AuthoringProjectSession | null>(null);
  const bindProjectRecoveryRef = useRef<(
    session: AuthoringProjectSession,
    displayName: string,
  ) => Promise<void>>(async () => {});
  /** Orders Project-only and composite actions alongside EditorModel history. */
  const projectHistoryBridgeRef = useRef<ProjectHistoryBridge>({ undo: [], redo: [] });
  const [projectSession, setProjectSessionState] = useState<AuthoringProjectSession | null>(null);
  const projectReadOnly = Boolean(projectSession?.readOnlyReason);
  const [projectDomainUiRevision, setProjectDomainUiRevision] = useState(0);
  const prefabEditSessionRef = useRef<PrefabEditSession | null>(null);
  const [prefabEditSession, setPrefabEditSessionState] = useState<PrefabEditSession | null>(null);
  const publishPrefabEditSession = useCallback((session: PrefabEditSession | null): void => {
    prefabEditSessionRef.current = session;
    setPrefabEditSessionState(session);
  }, []);
  /** Metadata-only crash journal; candidate bytes live solely in CUGC/OPFS targets. */
  const pendingSaveJournal = useMemo(() => browserPendingSaveJournal(), []);
  /** Invalidates late OPFS discovery/reconciliation from an older session. */
  const recoveryBindingGenerationRef = useRef(0);
  /** The file the open map was read from, so an edit can be written back to it. */
  const originRef = useRef<MapOrigin | null>(null);
  /** Invalidates late async fingerprints from an older rename/removal. */
  const pathRebindGenerationRef = useRef(0);
  /** Coalesces overlay rebuilds to one a frame, so a drag does not rebuild per block. */
  /** Whether the session has already been offered back; see the restore effect. */
  const restoreTriedRef = useRef(false);
  /**
   * Resolves once the baked libraries have settled, however that went.
   *
   * The shell is interactive long before they land -- they are two dozen
   * megabytes of mesh and texture data -- and a scene built in that window gets
   * `partsByItemId` of null, which draws *every* actor as a placeholder cage:
   * a see-through lattice with fourteen times the triangles and none of the
   * geometry. Nothing rebuilds it afterwards, so the map stays wrong for the
   * rest of the session. Generating a picture is exactly the flow that hits it,
   * because the tools panel is usable while the viewport is still empty.
   *
   * It resolves rather than rejects on failure: a library that is genuinely
   * absent is a supported state, already reported at boot, and waiting forever
   * would be worse than the placeholders. An absent gate means the same thing.
   */
  const librariesRef = useRef<Gate | null>(null);
  /** Whether a stroke's edits are currently being collected into one undo step. */
  const strokeGroupRef = useRef(false);
  /** Stable interpolation state and settings snapshot for the held brush. */
  const brushStrokeRef = useRef<{
    sampler: BrushStrokeSampler;
    tool: BrushTool;
    settings: BrushSettings;
    fillPattern: BrushFillPattern;
    /** Footprints overlap between pointer events; each cell is edited once per press. */
    appliedCells: BrushCellTracker;
  } | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialSection, setSettingsInitialSection] = useState<"camera" | "display" | "quality" | "editing" | "roots" | "mcp" | "about">();
  const [activeGpu, setActiveGpu] = useState<{ report: GpuReport; accelerated: boolean } | null>(null);
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  const openShortcutHelp = useCallback(() => setShortcutHelpOpen(true), []);
  const closeShortcutHelp = useCallback(() => setShortcutHelpOpen(false), []);
  const [mapSettingsOpen, setMapSettingsOpen] = useState(false);
  const [imageToolOpen, setImageToolOpen] = useState(false);
  const [textToolOpen, setTextToolOpen] = useState(false);
  const [modelToolOpen, setModelToolOpen] = useState(false);
  const [mapOptimizationKind, setMapOptimizationKind] = useState<MapOptimizationKind | null>(null);
  const [selectionParametersSession, setSelectionParametersSession] = useState<SelectionParametersSession | null>(null);
  const [towerModuleSettingsSession, setTowerModuleSettingsSession] = useState<TowerModuleSettingsSession | null>(null);
  /** Frozen revision owned by the project save currently encoding/writing. */
  const [activeSaveRevision, setActiveSaveRevision] = useState<number | null>(null);
  /** UGCP import/export is serialized separately from native/CUGC writes. */
  const projectExchangeBusyRef = useRef(false);
  const [projectExchangeBusy, setProjectExchangeBusy] = useState(false);
  /** Serialises every map write, including generators; React state is not a mutex. */
  const saveInFlightRef = useRef(false);
  /** Lets navigation settle the write already in progress before it asks about loss. */
  const saveSettledRef = useRef<Promise<void> | null>(null);
  const [autoSaveNotice, setAutoSaveNotice] = useState<ToastNotice | null>(null);
  /** Set once boot has listed the roots, which is when a session can be resumed. */
  const [booted, setBooted] = useState(false);
  /**
   * The map the last session was on, waiting for the click that may re-read it.
   *
   * Only set when the browser has *not* kept the directory grant: with the
   * grant in hand the map is simply reopened and nothing is asked.
   */
  const [restorable, setRestorable] = useState<WorkspaceMapEntry | null>(null);
  /** Exact-slot, verified Recovery for one persisted unsaved draft. */
  const [draftRecoveryOffer, setDraftRecoveryOffer] = useState<DraftRecoveryOffer | null>(null);
  /** Set when the open map can be written back; mirrors `originRef` for React. */
  const [canOverwrite, setCanOverwrite] = useState(false);
  /**
   * Whether the scene on screen holds generated blocks that no file has yet.
   *
   * A generator's preview is not an edit -- the blocks are already inside the
   * bytes the viewer was built from, so the edit model has nothing staged and
   * `dirty` is false -- and it is not saved either. Without this the app would
   * be sure there was nothing to lose: 保存 disabled, 自动保存 asleep, and
   * clicking another map in the tree throwing the whole generated result away
   * without a word. Mirrored onto a ref because the callbacks that ask are
   * built once and must not be rebuilt every time it changes.
   */
  const [generatedUnsaved, setGeneratedUnsaved] = useState(false);
  const generatedUnsavedRef = useRef(false);
  /** Distinguishes a newer generated preview from one an in-flight save captured. */
  const generatedUnsavedRevisionRef = useRef(0);
  const [currentSourceDirectoryId, setCurrentSourceDirectoryId] = useState<string | null>(null);
  const [rootsRevision, setRootsRevision] = useState(0);
  const [navmeshAvailable, setNavmeshAvailable] = useState(false);
  /**
   * The baked sky and ground presets, once something has asked for them.
   *
   * Held in state rather than on a ref so that the effect below hands them to
   * whichever controller is live: React's development double-invoke throws the
   * first `SceneController` away and builds a second, and a library pushed from
   * inside the fetch's own callback would have gone to the one that is gone.
   */
  const [environmentLibrary, setEnvironmentLibrary] = useState<EnvironmentLibrary | null>(null);
  const [environmentLoading, setEnvironmentLoading] = useState(false);
  /** Why the environment cannot be previewed, once we have found out. */
  const [environmentBlocked, setEnvironmentBlocked] = useState<string | null>(null);
  /**
   * The open map's own settings, as the game would show them.
   *
   * Four fields come from the file; the name comes from the file name, which is
   * where the game keeps it -- the payload's own name field is the constant
   * "UGCMap" in every file the game writes.
   */
  const [currentMapSettings, setCurrentMapSettings] = useState<MapSettings | null>(null);
  const phase = useViewerStore((state) => state.phase);
  const config = useViewerStore((state) => state.config);
  const sourceListing = useViewerStore((state) => state.sourceListing);
  const currentMap = useViewerStore((state) => state.currentMap);
  const itemCatalog = useViewerStore((state) => state.itemCatalog);
  const assetMap = useViewerStore((state) => state.assetMap);
  const iconLibrary = useViewerStore((state) => state.iconLibrary);
  const selectedActor = useViewerStore((state) => state.selectedActor);
  const metrics = useViewerStore((state) => state.metrics);
  const librariesMissing = useViewerStore((state) => state.librariesMissing);
  const navmeshVisible = useViewerStore((state) => state.navmeshVisible);
  const gridVisible = useViewPreferencesStore((state) => state.gridVisible);
  const zeroScaleGlassVisible = useViewPreferencesStore((state) => state.zeroScaleGlassVisible);
  const linksVisible = useViewPreferencesStore((state) => state.linksVisible);
  const actorsVisible = useViewerStore((state) => state.actorsVisible);
  const temporaryVisibilityRevision = useTemporaryVisibilityStore((state) => state.revision);
  /**
   * The read-only viewer's pick, promoted to its authoring owner (the whole
   * Object or Prefab instance). Outside edit mode this, not the editor's
   * selection, is what the 临时显示开关 acts on.
   */
  const [viewPickedIds, setViewPickedIds] = useState<readonly number[]>([]);
  const viewPickedIdsRef = useRef<readonly number[]>([]);
  const error = useViewerStore((state) => state.error);
  const setPhase = useViewerStore((state) => state.setPhase);
  const setConfig = useViewerStore((state) => state.setConfig);
  const setSources = useViewerStore((state) => state.setSources);
  const setCurrentMap = useViewerStore((state) => state.setCurrentMap);
  const setItemCatalog = useViewerStore((state) => state.setItemCatalog);
  const setAssetMap = useViewerStore((state) => state.setAssetMap);
  const setIconLibrary = useViewerStore((state) => state.setIconLibrary);
  const setSelectedActor = useViewerStore((state) => state.setSelectedActor);
  const setMetrics = useViewerStore((state) => state.setMetrics);
  const setLibrariesMissing = useViewerStore((state) => state.setLibrariesMissing);
  const setNavmeshVisible = useViewerStore((state) => state.setNavmeshVisible);
  const setGridVisible = useViewPreferencesStore((state) => state.setGridVisible);
  const setZeroScaleGlassVisible = useViewPreferencesStore((state) => state.setZeroScaleGlassVisible);
  const setError = useViewerStore((state) => state.setError);
  const workspaceEntries = useWorkspaceStore((state) => state.maps);
  const workspaceOpen = useWorkspaceStore((state) => state.panelOpen);
  const panelView = useWorkspaceStore((state) => state.panelView);
  const workspaceWidth = useWorkspaceStore((state) => state.panelWidth);
  const workspaceExpanded = useWorkspaceStore((state) => state.expandedPaths);
  const openWorkspaceMap = useWorkspaceStore((state) => state.openMap);
  const removeWorkspaceMap = useWorkspaceStore((state) => state.closeMap);
  const markWorkspaceUnavailable = useWorkspaceStore((state) => state.markUnavailable);
  const setWorkspaceExpanded = useWorkspaceStore((state) => state.setExpanded);
  const setWorkspaceOpen = useWorkspaceStore((state) => state.setPanelOpen);
  const showPanel = useWorkspaceStore((state) => state.showPanel);
  const openPanel = useWorkspaceStore((state) => state.openPanel);
  const setWorkspaceWidth = useWorkspaceStore((state) => state.setPanelWidth);
  const setLastActiveScene = useWorkspaceStore((state) => state.setLastActive);
  const settings = useSettingsStore((state) => state.settings);
  const patchSettings = useSettingsStore((state) => state.patch);
  const resetSettings = useSettingsStore((state) => state.reset);
  const shortcutBindings = useShortcutStore((state) => state.bindings);
  const inputInterfaceMode = useInputInterfaceMode();
  const mapSettings = useMapSettingsStore((state) => state.settings);
  const patchMapSettings = useMapSettingsStore((state) => state.patch);
  const environmentPreview = useMapSettingsStore((state) => state.preview);
  const setEnvironmentPreview = useMapSettingsStore((state) => state.setPreview);
  const editing = useEditorStore((state) => state.enabled);
  const previousEditingRef = useRef<boolean | null>(null);
  const editTool = useEditorStore((state) => state.tool);
  const editItemId = useEditorStore((state) => state.itemId);
  const editColor = useEditorStore((state) => state.color);
  const editRotation = useEditorStore((state) => state.rotationIndex);
  const buildHeight = useEditorStore((state) => state.buildHeight);
  const buildX = useEditorStore((state) => state.buildX);
  const recentItemIds = useEditorStore((state) => state.recentItemIds);
  const editModel = useEditorStore((state) => state.model);
  const editRevision = useEditorStore(editorUiRevision);
  const editHistoryRevision = useEditorStore((state) => state.historyRevision);
  const editCheckpointRevision = useEditorStore((state) => state.checkpointRevision);
  const editJobActive = useEditorStore((state) => state.editJobActive);
  const editHover = useEditorStore((state) => state.hover);
  const pendingPair = useEditorStore((state) => state.pendingPair);
  const connecting = useEditorStore((state) => state.connecting);
  const editDrag = useEditorStore((state) => state.drag);
  const regionBox = useEditorStore((state) => state.regionBox);
  const regionFace = useEditorStore((state) => state.regionFace);
  const editFillMode = useEditorStore((state) => state.fillMode);
  const editBrushes = useEditorStore((state) => state.brushes);
  const placeBrushPolicy = useEditorStore((state) => state.placeBrushPolicy);
  const transformMode = useEditorStore((state) => state.transformMode);
  const transformSnap = useEditorStore((state) => state.transformSnap);
  const transformSnapping = useEditorStore((state) => state.transformSnapping);
  const transformMoveStep = useEditorStore((state) => state.transformMoveStep);
  const setTransformMode = useEditorStore((state) => state.setTransformMode);
  const setTransformSnapping = useEditorStore((state) => state.setTransformSnapping);
  const setTransformMoveStep = useEditorStore((state) => state.setTransformMoveStep);
  const setEditing = useEditorStore((state) => state.setEnabled);
  const setEditTool = useEditorStore((state) => state.setTool);
  const setEditItemId = useEditorStore((state) => state.setItemId);
  const setEditColor = useEditorStore((state) => state.setColor);
  const setEditRotation = useEditorStore((state) => state.setRotationIndex);
  const setBuildHeight = useEditorStore((state) => state.setBuildHeight);
  const setBuildX = useEditorStore((state) => state.setBuildX);
  const setRegionBox = useEditorStore((state) => state.setRegionBox);
  const setEditFillMode = useEditorStore((state) => state.setFillMode);
  const setEditBrush = useEditorStore((state) => state.setBrush);
  const setPlaceBrushPolicy = useEditorStore((state) => state.setPlaceBrushPolicy);
  const clipboardStamp = useClipboardStore((state) => state.stamp);
  const clipboardRotation = useClipboardStore((state) => state.rotation);
  const pasting = useClipboardStore((state) => state.pasting);
  /** Where the right-click panel is standing, or null when it is not up. */
  const [editMenu, setEditMenu] = useState<{ x: number; y: number } | null>(null);
  const [airWallPreviewFaces, setAirWallPreviewFaces] = useState<AirWallFaces | null>(null);
  /** The editor's right-hand selection column: expanded or collapsed by hand only, and persisted. */
  const selectionSidebarOpen = useWorkspaceStore((state) => state.selectionPanelOpen);
  const setSelectionSidebarOpen = useWorkspaceStore((state) => state.setSelectionPanelOpen);
  const selectionSidebarWidth = useWorkspaceStore((state) => state.selectionPanelWidth);
  const setSelectionSidebarWidth = useWorkspaceStore((state) => state.setSelectionPanelWidth);
  const selectionSidebarRef = useRef<HTMLElement>(null);
  const [pendingPrefabPlacement, setPendingPrefabPlacementState] = useState<PendingPrefabPlacement | null>(null);
  const pendingPrefabPlacementRef = useRef<PendingPrefabPlacement | null>(null);
  const prefabGhostCacheRef = useRef<{
    actors: readonly EditorActor[];
    artifact: ReturnType<typeof encodeOverlay>;
  } | null>(null);
  const commitPrefabPlacementRef = useRef<(
    hit: EditHit,
    modifiers: EditModifiers,
  ) => boolean>(() => false);
  const setPendingPrefabPlacement = useCallback((next: PendingPrefabPlacement | null): void => {
    pendingPrefabPlacementRef.current = next;
    setPendingPrefabPlacementState(next);
  }, []);
  const cancelPrefabPlacement = useCallback((): void => setPendingPrefabPlacement(null), [setPendingPrefabPlacement]);
  const rotatePrefabPlacement = useCallback((quarterTurns: number): boolean => {
    const current = pendingPrefabPlacementRef.current;
    if (!current) return false;
    setPendingPrefabPlacement({
      ...current,
      yawQuarterTurns: ((current.yawQuarterTurns + quarterTurns) % 4 + 4) % 4,
    });
    return true;
  }, [setPendingPrefabPlacement]);
  const transformPrefabInstanceRef = useRef<(
    instanceId: string,
    operation: SceneObjectTransformOperation,
  ) => boolean>(() => false);
  const [prefabObjectPreviewTarget, setPrefabObjectPreviewTarget] = useState<
    Extract<CurrentMapStructureSelectionTarget, { readonly kind: "prefab-instance-object" }> | null
  >(null);
  // Stable, because the panel subscribes the window to it: a fresh identity on
  // every render would re-hang the outside-click listener every frame the
  // pointer moves over the viewport.
  const closeEditMenu = useCallback(() => {
    setEditMenu(null);
    setAirWallPreviewFaces(null);
    controllerRef.current?.setAirWallPreview(null);
  }, []);
  /** UI commands must not alter state while any pointer gesture still owns its final commit. */
  const withoutActiveGesture = useCallback((run: () => void): boolean => {
    if (projectSessionRef.current?.readOnlyReason) return false;
    const editor = useEditorStore.getState();
    if (editor.drag || editor.editJobActive) return false;
    run();
    return true;
  }, []);

  /**
   * A region job belongs to exactly one mutable model. Abort it synchronously
   * when the store swaps that model, rather than waiting for React's next
   * effect pass, and also when the component is unmounted.
   */
  useEffect(() => {
    let currentModel = useEditorStore.getState().model;
    const abortCurrent = (): void => {
      const current = regionJobAbortRef.current;
      if (!current) return;
      current.abort();
      if (regionJobAbortRef.current === current) regionJobAbortRef.current = null;
    };
    const unsubscribe = useEditorStore.subscribe((state) => {
      if (state.model === currentModel) return;
      currentModel = state.model;
      abortCurrent();
    });
    return () => {
      unsubscribe();
      abortCurrent();
    };
  }, []);

  /** The clipboard as it would land right now, turns and all. */
  const pasteStamp = useMemo(
    () => (pasting && clipboardStamp ? rotateStamp(clipboardStamp, clipboardRotation) : null),
    [pasting, clipboardStamp, clipboardRotation],
  );

  /**
   * What the settings dialog shows, which is not always what it writes.
   *
   * With a map open these are *that map's*: read straight off the file when it
   * loaded, with whatever has since been staged laid over the top -- so the
   * dialog needs no "read" button, because it was never showing anything else.
   * With nothing open they are the durable template a generated map is written
   * from.
   *
   * The name is the one field that comes from the template either way. It is
   * not in the payload -- the file name carries it, and an overwrite writes back
   * to the file it came from -- so there is nothing an open map could do with a
   * new one, while a generated map is named by it. The open map's own name is
   * shown below the fields instead.
   */
  const effectiveMapSettings = useMemo<MapSettings>(() => {
    if (!currentMapSettings) return mapSettings;
    void editRevision;
    return { ...currentMapSettings, ...(editModel?.header ?? {}), mapName: mapSettings.mapName };
  }, [currentMapSettings, editModel, editRevision, mapSettings]);
  /**
   * The same, for the callbacks that name a file being written.
   *
   * A ref rather than a dependency: a copy is named at the moment it is saved,
   * and rebuilding `saveEdits` -- and with it the Ctrl+S listener and the
   * autosave clock's view of it -- on every edit revision would be a high price
   * for a string nobody reads until then.
   */
  const effectiveSettingsRef = useRef(effectiveMapSettings);
  useEffect(() => { effectiveSettingsRef.current = effectiveMapSettings; }, [effectiveMapSettings]);
  /** Whether a header change is waiting on the pending edit. */
  const stagedHeader = useMemo(() => {
    void editRevision;
    return Object.keys(editModel?.header ?? {}).length > 0;
  }, [editModel, editRevision]);
  /**
   * Whether anything is staged, typed over, or moved off the defaults.
   *
   * The name counts even though it is never staged: with a map open it was read
   * off that map like everything else, so "put it back the way you found it"
   * has to put it back too.
   */
  const canResetMapSettings = useMemo(() => (currentMapSettings
    ? stagedHeader || mapSettings.mapName !== currentMapSettings.mapName
    : !mapSettingsEqual(mapSettings, DEFAULT_MAP_SETTINGS)),
  [currentMapSettings, mapSettings, stagedHeader]);
  /**
   * The footprint everything is measured against: the build grid, the marked
   * ground, and the volume an edit is clamped into.
   *
   * Read off the dialog rather than off the file, because once a new size is
   * staged the grid you are building in is the one you are about to save, not
   * the one on disk. With nothing open it is the size a new map would be
   * written at, which is what a preview with no map is asking about.
  */
  const mapGrid = useMemo(() => gridForMapSize(effectiveMapSettings.mapSize), [effectiveMapSettings.mapSize]);
  const activeEditGrid = prefabEditSession?.model.bounds ?? mapGrid;
  const pendingPrefabDefinitionRevision = useMemo(() => {
    void projectDomainUiRevision;
    if (!pendingPrefabPlacement || !projectSession?.model) return null;
    return projectSession.model.prefabDefinitionContentRevision(pendingPrefabPlacement.definitionId);
  }, [pendingPrefabPlacement?.definitionId, projectDomainUiRevision, projectSession]);
  const preparedPrefabPlacement = useMemo(() => {
    if (!editing || !pendingPrefabPlacement || !projectSession?.model
      || pendingPrefabDefinitionRevision === null) return null;
    return preparePrefabPlacement(projectSession.model, {
      definitionId: pendingPrefabPlacement.definitionId,
      yawQuarterTurns: pendingPrefabPlacement.yawQuarterTurns,
    });
  }, [
    editing, pendingPrefabDefinitionRevision, pendingPrefabPlacement, projectSession,
  ]);
  const prefabPlacementPlan = useMemo<PrefabPlacementPreviewPlan | null>(() => {
    if (!editHover || !editModel || !preparedPrefabPlacement || !projectSession?.model) return null;
    void editRevision;
    return planPreparedPrefabPlacement(
      projectSession.model,
      editModel,
      preparedPrefabPlacement,
      editHover.cell,
      { detailedCellLimit: MAX_DETAILED_BRUSH_PREVIEW_CELLS },
    );
  }, [
    editHover, editModel, editRevision, preparedPrefabPlacement, projectSession,
  ]);
  useEffect(() => {
    cancelPrefabPlacement();
  }, [cancelPrefabPlacement, currentMap?.sceneKey, editModel, projectSession]);
  useEffect(() => {
    if (!editing || projectReadOnly) cancelPrefabPlacement();
  }, [cancelPrefabPlacement, editing, projectReadOnly]);
  useEffect(() => {
    if (pendingPrefabPlacementRef.current && pendingPrefabDefinitionRevision === null) cancelPrefabPlacement();
  }, [cancelPrefabPlacement, pendingPrefabDefinitionRevision]);
  // A staged map-size change moves only the map editor's bounds. A standalone
  // Prefab owns an isolated grid chosen before its actors are centred; letting
  // the map settings write into that model would leave those actors at the old
  // centre and move the stage out from under them during session activation.
  useEffect(() => {
    if (!editModel || prefabEditSessionRef.current?.model === editModel) return;
    editModel.setGrid(mapGrid);
  }, [editModel, mapGrid]);
  /**
   * The selection, resolved.
   *
   * Recomputed from the revision rather than stored, because the model is
   * mutable by design: an actor object handed out earlier is not guaranteed to
   * still be the one the model holds.
   */
  const selectedActors = useMemo<EditorActor[]>(() => {
    if (!editModel) return [];
    void editRevision;
    return editModel.selection
      .map((id) => editModel.actor(id))
      .filter((actor): actor is EditorActor => actor !== null);
  }, [editModel, editRevision]);
  const selectedPrefabInstanceId = useMemo(() => {
    if (!editModel) return null;
    void editRevision;
    return projectedSelectionOwnerId(editModel);
  }, [editModel, editRevision]);
  const transformSelectionActors = useMemo<EditorActor[]>(() => {
    if (!editModel || !selectedPrefabInstanceId) return selectedActors;
    void editRevision;
    return editModel.projectedActorIds(selectedPrefabInstanceId)
      .map((id) => editModel.actor(id))
      .filter((actor): actor is EditorActor => actor !== null);
  }, [editModel, editRevision, selectedActors, selectedPrefabInstanceId]);
  const selectedPrefabInstanceObject = useMemo<PrefabInstanceObjectPreviewSelection | undefined>(() => {
    if (!editModel || !prefabObjectPreviewTarget) return undefined;
    const editorIds = projectedEditorIdsForPrefabObject(
      editModel,
      prefabObjectPreviewTarget.instanceId,
      prefabObjectPreviewTarget.memberActorIds,
    );
    const selectedIds = new Set(selectedActors.map((actor) => actor.id));
    if (editorIds.length === 0 || editorIds.length !== selectedIds.size
      || !editorIds.every((editorId) => selectedIds.has(editorId))) return undefined;
    return {
      key: prefabInstanceObjectSelectionKey(
        prefabObjectPreviewTarget.instanceId,
        prefabObjectPreviewTarget.objectId,
      ),
      instanceId: prefabObjectPreviewTarget.instanceId,
      objectId: prefabObjectPreviewTarget.objectId,
      name: prefabObjectPreviewTarget.name,
      memberCount: prefabObjectPreviewTarget.memberActorIds.length,
    };
  }, [editModel, prefabObjectPreviewTarget, selectedActors]);
  useEffect(() => {
    if (!prefabObjectPreviewTarget) return;
    if (!editModel) {
      setPrefabObjectPreviewTarget(null);
      return;
    }
    const editorIds = projectedEditorIdsForPrefabObject(
      editModel,
      prefabObjectPreviewTarget.instanceId,
      prefabObjectPreviewTarget.memberActorIds,
    );
    const selectedIds = new Set(editModel.selection);
    if (editorIds.length === 0 || editorIds.length !== selectedIds.size
      || !editorIds.every((editorId) => selectedIds.has(editorId))) {
      setPrefabObjectPreviewTarget(null);
    }
  }, [editModel, editRevision, prefabObjectPreviewTarget]);
  const prefabStageStructure = useMemo(() => {
    if (!prefabEditSession) return null;
    void editRevision;
    return prefabEditorStructure(prefabEditSession);
  }, [editRevision, prefabEditSession]);
  const projectPreviewSelection = useMemo<ProjectPreviewSelection>(() => {
    void projectDomainUiRevision;
    const selectableActors = selectedActors.filter((actor) => !editModel?.isProjectedActor(actor.id));
    const selectedProjectedIdsByOwner = new Map<string, number[]>();
    for (const actor of selectedActors) {
      const ownerId = editModel?.projectedOwnerId(actor.id) ?? null;
      if (ownerId === null) continue;
      const ids = selectedProjectedIdsByOwner.get(ownerId);
      if (ids) ids.push(actor.id);
      else selectedProjectedIdsByOwner.set(ownerId, [actor.id]);
    }
    const touchedPrefabInstanceIds = [...selectedProjectedIdsByOwner.keys()];
    const selectedPrefabInstanceIds = touchedPrefabInstanceIds.filter((ownerId) => {
      if (selectedPrefabInstanceObject?.instanceId === ownerId) return false;
      const allIds = editModel?.projectedActorIds(ownerId) ?? [];
      return allIds.length > 0 && allIds.length === selectedProjectedIdsByOwner.get(ownerId)?.length;
    });
    if (prefabStageStructure) {
      const selectedActorIds = selectableActors.map((actor) => (
        prefabStageStructure.actorIdByEditorId.get(actor.id) ?? `editor:${actor.id}`
      ));
      const selectedActorIdSet = new Set(selectedActorIds);
      const ownerByActorId = new Map(prefabStageStructure.objects.flatMap((object) => (
        object.memberActorIds.map((actorId) => [actorId, object] as const)
      )));
      const touchedObjectIds = new Set<string>();
      let looseStructureCount = 0;
      for (const actorId of selectedActorIds) {
        const owner = ownerByActorId.get(actorId);
        if (owner) touchedObjectIds.add(owner.id);
        else looseStructureCount += 1;
      }
      let objectCount = 0;
      let partialObjectCount = 0;
      const selectedObjectIds: string[] = [];
      for (const object of prefabStageStructure.objects) {
        if (!touchedObjectIds.has(object.id)) continue;
        if (object.memberActorIds.every((actorId) => selectedActorIdSet.has(actorId))) {
          objectCount += 1;
          selectedObjectIds.push(object.id);
        } else {
          partialObjectCount += 1;
        }
      }
      return {
        actorCount: selectableActors.length,
        objectCount,
        looseStructureCount,
        partialObjectCount,
        prefabInstanceCount: 0,
        selectedActorIds,
        selectedObjectIds,
        selectedPrefabInstanceIds: [],
      };
    }
    const model = projectSession?.model;
    if (!model) {
      return {
        actorCount: selectableActors.length,
        objectCount: 0,
        looseStructureCount: selectableActors.length,
        partialObjectCount: 0,
        prefabInstanceCount: touchedPrefabInstanceIds.length,
        selectedActorIds: selectableActors.map((actor) => `editor:${actor.id}`),
        selectedObjectIds: [],
        selectedPrefabInstanceIds,
        ...(selectedPrefabInstanceObject ? { selectedPrefabInstanceObject } : {}),
      };
    }

    const selectedActorIds = new Set<string>();
    let looseStructureCount = 0;
    for (const actor of selectableActors) {
      const durable = projectActorForEditor(model, actor, projectSession.actorProjection);
      if (!durable || selectedActorIds.has(durable.id)) {
        looseStructureCount += 1;
      } else {
        selectedActorIds.add(durable.id);
      }
    }

    const ownerByActorId = new Map(model.sceneObjects.flatMap((object) => (
      object.memberActorIds.map((actorId) => [actorId, object] as const)
    )));
    const touchedObjectIds = new Set<string>();
    for (const actorId of selectedActorIds) {
      const owner = ownerByActorId.get(actorId);
      if (owner) touchedObjectIds.add(owner.id);
      else looseStructureCount += 1;
    }

    let objectCount = 0;
    let partialObjectCount = 0;
    const selectedObjectIds: string[] = [];
    for (const object of model.sceneObjects) {
      if (!touchedObjectIds.has(object.id)) continue;
      if (object.memberActorIds.every((actorId) => selectedActorIds.has(actorId))) {
        objectCount += 1;
        selectedObjectIds.push(object.id);
      }
      else partialObjectCount += 1;
    }
    return {
      actorCount: selectableActors.length,
      objectCount,
      looseStructureCount,
      partialObjectCount,
      prefabInstanceCount: touchedPrefabInstanceIds.length,
      selectedActorIds: [...selectedActorIds],
      selectedObjectIds,
      selectedPrefabInstanceIds,
      ...(selectedPrefabInstanceObject ? { selectedPrefabInstanceObject } : {}),
    };
  }, [
    editModel, prefabStageStructure, projectDomainUiRevision, projectSession,
    selectedActors, selectedPrefabInstanceObject,
  ]);
  const mapOptimizationActors = useMemo<EditorActor[]>(() => {
    if (!mapOptimizationKind || !editModel) return [];
    void editRevision;
    return editModel.savedActors();
  }, [editModel, editRevision, mapOptimizationKind]);
  const mapOptimizationProtectedIds = useMemo(() => {
    if (!mapOptimizationKind || !editModel) return [];
    void editRevision;
    return [...new Set(editModel.links.flatMap((link) => linkMembers(link)))];
  }, [editModel, editRevision, mapOptimizationKind]);
  const mapOptimizationItemNames = useMemo(() => {
    if (!itemCatalog) return null;
    return new Map([...itemCatalog.byId].map(([id, item]) => [id, item.name]));
  }, [itemCatalog]);
  const canOpenSelectionParameters = useMemo(() => {
    if (projectReadOnly || !editing || editDrag !== null || editJobActive || selectedActors.length === 0) return false;
    if (selectedActors.some((actor) => editModel?.isProjectedActor(actor.id))) return false;
    const itemId = selectedActors[0].itemId;
    if (!selectedActors.every((actor) => actor.itemId === itemId)) return false;
    return (itemCatalog?.byId.get(itemId)?.customProperty.length ?? 0) > 0;
  }, [editDrag, editJobActive, editModel, editing, itemCatalog, projectReadOnly, selectedActors]);
  const canOpenTowerModuleSettings = !projectReadOnly && editing && editModel !== null
    && editDrag === null && !editJobActive && effectiveMapSettings.gameMode === 21;
  const selectedTransformCapabilities = useMemo(
    () => transformCapabilities(transformSelectionActors.map((actor) => editModel?.persistentTransformOf(actor) ?? actor.transform)),
    [editModel, transformSelectionActors],
  );

  const activeBrushTool: BrushTool | null = editTool === "place" || editTool === "paint" || editTool === "erase"
    ? editTool
    : null;
  const selectedItem = itemCatalog?.byId.get(editItemId) ?? null;
  const brushConstrained = editTool === "place" && Boolean(selectedItem?.connectItemId);
  const activeBrush = useMemo(() => activeBrushTool
    ? brushSettingsForGrid(
      brushConstrained
        ? { ...defaultBrushSettings("place"), continuous: false }
        : editBrushes[activeBrushTool],
      activeEditGrid,
    )
    : null, [activeBrushTool, activeEditGrid, brushConstrained, editBrushes]);
  const selectedModes = useMemo(
    () => new Set(transformSelectionActors.map((actor) => editModel?.transformModeOf(actor) ?? actor.transform.mode)),
    [editModel, transformSelectionActors],
  );
  useEffect(() => {
    if (transformSelectionActors.length === 0) return;
    const supported = transformMode === "rotate"
      ? selectedTransformCapabilities.rotateAxes.some(Boolean)
      : transformMode !== "scale" || selectedTransformCapabilities.scale;
    if (!supported) setTransformMode("translate");
  }, [selectedTransformCapabilities, setTransformMode, transformMode, transformSelectionActors.length]);
  const editCounts = useMemo(() => {
    if (!editModel) return null;
    void editRevision;
    return editModel.counts();
  }, [editModel, editRevision]);
  const editDirty = useMemo(() => {
    void editRevision;
    void editCheckpointRevision;
    return editModel?.dirty === true;
  }, [editCheckpointRevision, editModel, editRevision]);
  const prefabEditDirty = useMemo(() => {
    void editRevision;
    return prefabEditSession?.model.dirty === true;
  }, [editRevision, prefabEditSession]);
  const projectRevision = useMemo(() => {
    void editRevision;
    void projectDomainUiRevision;
    return projectSession ? authoringRevision(projectSession) : null;
  }, [editRevision, projectDomainUiRevision, projectSession]);
  // SaveCoordinator mutates its acknowledgement in place. Project-only saves
  // leave the authoring revision unchanged, so memoizing by that revision would
  // keep the pre-save Dirty value even after publishProjectSession rerenders.
  const projectDirty = projectSession?.coordinator.dirty ?? editDirty;
  const projectStatus = useMemo(() => {
    if (!projectSession || projectRevision === null) return null;
    if (projectSession.readOnlyReason) return "只读";
    if (activeSaveRevision !== null) return `Saving r${activeSaveRevision}`;
    if (projectSession.coordinator.dirty
      && projectSession.coordinator.lastRecoveryRevision === projectRevision) {
      return `Recovery r${projectRevision}`;
    }
    return `${projectSession.coordinator.dirty ? "Dirty" : "Clean"} r${projectRevision}`;
  }, [activeSaveRevision, projectRevision, projectSession, projectDomainUiRevision]);
  /**
   * Whether anything on screen would be lost by opening another map.
   *
   * Staged edits or a generated preview that has not reached a file; the save
   * button, the tab's dot and the discard prompt all mean this rather than the
   * model's own `dirty`, because from the builder's side the two are the same
   * thing -- work the file does not have yet.
   */
  const unsavedWork = projectDirty || generatedUnsaved;
  const busy = projectExchangeBusy || editJobActive
    || ["listing-sources", "importing", "saving-project", "exporting-data"].includes(phase);
  const projectHistoryBridge = projectHistoryBridgeRef.current;
  const {
    canUndo: combinedCanUndo,
    canRedo: combinedCanRedo,
    undoLabel: combinedUndoLabel,
    redoLabel: combinedRedoLabel,
  } = combinedHistoryState(projectSession, editModel, prefabEditSession !== null, projectHistoryBridge);
  const visibleHistory = useMemo(() => {
    if (!editModel) {
      return { timeline: [], cursor: 0, requiresCoordinatedTraversal: false };
    }
    const scoped = (entry: ProjectHistoryBridgeEntry): boolean => (
      entry.session === projectSession && entry.editor === editModel
    );
    return combineHistoryTimeline(
      editModel.historyTimeline,
      editModel.historyCursor,
      projectHistoryBridge.undo.filter(scoped),
      projectHistoryBridge.redo.filter(scoped),
      (state) => editModel.historyCursorForState(state),
    );
  }, [editHistoryRevision, editModel, projectDomainUiRevision, projectSession]);

  // Preferences are durable, so the running controller is re-synced whenever the
  // settings page writes; a controller created later reads the store itself.
  useEffect(() => { controllerRef.current?.applySettings(settings); }, [settings]);

  /**
   * Fetch the sky and ground presets, once per session and only if asked.
   *
   * Four megabytes of panorama and ground maps that nothing needs until one of
   * the preview switches is turned on, so this is not part of boot. The promise
   * is memoised on a ref rather than the result, so two switches flipped in the
   * same breath share one request.
   */
  const ensureEnvironment = useCallback((): Promise<EnvironmentLibrary | null> => {
    if (!environmentRequestRef.current) {
      setEnvironmentLoading(true);
      const viewerSettings = useSettingsStore.getState().settings;
      const gpu = gpuReport(viewerSettings.gpuPreference);
      const rendererGpu = viewerSettings.gpuAcceleration && gpu.status === "hardware"
        ? viewerSettings.gpuPreference
        : "low-power";
      environmentRequestRef.current = loadEnvironmentLibrary(
        undefined,
        rendererGpu,
      )
        .then((result) => {
          if (result.value) return result.value;
          // The bake is optional like every other library, so a missing one is
          // told apart from a broken one: only the first is fixed by running the
          // baker, and only the second has a detail worth repeating.
          const detail = result.failure?.kind === "absent"
            ? "尚未烘焙天空与地板素材，请运行 python -m tools.map_baker environment。"
            : result.failure?.detail ?? "环境库读取失败。";
          setEnvironmentBlocked(detail);
          setError(`无法预览地板与天空：${detail}`);
          return null;
        })
        .catch((caught: unknown) => {
          const detail = messageFor(caught);
          setEnvironmentBlocked(detail);
          setError(`无法预览地板与天空：${detail}`);
          return null;
        })
        .finally(() => setEnvironmentLoading(false));
    }
    return environmentRequestRef.current;
  }, [setError]);

  // Asked for by the switch rather than at boot -- which now means at boot,
  // since the switch is up by default: the game's own sky, ground, sun, fog and
  // post-process all ride on this library, and the viewer's default answer to
  // "what does this map look like" is the game's. A load that fails puts the
  // switch back down, since none of it can be drawn without the library.
  useEffect(() => {
    if (!environmentPreview.world) return;
    void ensureEnvironment().then((library) => {
      setEnvironmentLibrary(library);
      if (!library) useMapSettingsStore.getState().setPreview({ world: false });
    });
  }, [ensureEnvironment, environmentPreview.world]);

  // Both of these push at whichever controller is live, which is why the library
  // is state: the effect re-runs when React rebuilds the viewport.
  useEffect(() => { controllerRef.current?.setEnvironmentLibrary(environmentLibrary); }, [environmentLibrary]);
  useEffect(() => {
    controllerRef.current?.setEnvironmentPreview(
      environmentPreview.world ? effectiveMapSettings.skyLevelNameIndex : null,
      environmentPreview.world ? effectiveMapSettings.groundNameIndex : null,
      activeEditGrid,
    );
  }, [activeEditGrid, environmentPreview, effectiveMapSettings.skyLevelNameIndex, effectiveMapSettings.groundNameIndex]);
  // The build grid marks the same footprint the previewed ground covers, and
  // does so whether or not anything is being previewed or edited.
  useEffect(() => { controllerRef.current?.setMapGrid(activeEditGrid); }, [activeEditGrid]);

  const finishSourceListing = useCallback(() => {
    setPhase(useViewerStore.getState().currentMap ? "ready" : "source-ready");
  }, [setPhase]);

  const browseSourceDirectory = useCallback(async (directoryId: string | null) => {
    sourceBrowseAbortRef.current?.abort();
    const abort = new AbortController();
    sourceBrowseAbortRef.current = abort;
    setError(null);
    setPhase("listing-sources");
    try {
      const listed = directoryId ? await listMapDirectory(directoryId, abort.signal) : await listMaps(abort.signal);
      if (abort.signal.aborted) return;
      setSources(listed);
      setCurrentSourceDirectoryId(directoryId);
      finishSourceListing();
    } catch (caught) {
      if (abort.signal.aborted || isAbortError(caught)) return;
      if (directoryId && requiresRootRefresh(caught)) {
        try {
          const roots = await listMaps(abort.signal);
          if (abort.signal.aborted) return;
          setSources(roots);
          setCurrentSourceDirectoryId(null);
          setError("目录内容已更新，已回到文件目录。");
          finishSourceListing();
          return;
        } catch (fallbackError) {
          if (abort.signal.aborted || isAbortError(fallbackError)) return;
          setError(messageFor(fallbackError));
          setPhase("error");
          return;
        }
      }
      setError(messageFor(caught));
      setPhase("error");
    } finally {
      if (sourceBrowseAbortRef.current === abort) sourceBrowseAbortRef.current = null;
    }
  }, [finishSourceListing, setError, setPhase, setSources]);

  const refreshSources = useCallback(() => browseSourceDirectory(currentSourceDirectoryId), [browseSourceDirectory, currentSourceDirectoryId]);

  /**
   * Adopt a fresh roots listing after a map root was mounted or unmounted.
   *
   * The view jumps back to the roots level unconditionally: the directory the
   * user was browsing may have belonged to the root that just went away, and the
   * roots listing is the one view that is certainly still valid.
   */
  const adoptRootsListing = useCallback((listing: SourceListResponse) => {
    sourceBrowseAbortRef.current?.abort();
    setSources(listing);
    setCurrentSourceDirectoryId(null);
    setRootsRevision((revision) => revision + 1);
    finishSourceListing();
  }, [finishSourceListing, setSources]);

  /**
   * Add a map root through the browser's folder picker.
   *
   * The page opens the picker directly (File System Access API) and persists the
   * chosen directory handle, then jumps back to the roots view where the new
   * directory is already listed.
   */
  const browseMapRoot = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      const result = await browseForMapRoot();
      if (result.cancelled || !result.listing) return;
      adoptRootsListing(result.listing);
    } catch (caught) {
      if (isAbortError(caught)) return;
      setError(messageFor(caught));
    }
  }, [adoptRootsListing, setError]);

  /** Open the shared creation flow at the roots view or at a workspace folder. */
  const openCreateProject = useCallback((directoryId: string | null): void => {
    const activeStage = prefabEditSessionRef.current;
    if (activeStage) {
      setError(prefabStageBlockingMessage(activeStage, "创建项目"));
      return;
    }
    setDialogOpen(false);
    setCreateProjectOpen(true);
    void browseSourceDirectory(directoryId);
  }, [browseSourceDirectory]);

  useEffect(() => {
    const controller = new AbortController();
    // A fresh gate per run, published before the first await: React's
    // development double-invoke aborts the first bootstrap, and a gate that
    // run's cleanup opened would wave through the very scene this exists to
    // protect.
    const gate = openable();
    librariesRef.current = gate;
    // 中文：启动流程——加载烘焙库与目录列表；缺库只降级，不阻断。
    async function bootstrap(): Promise<void> {
      setPhase("loading-config");
      try {
        const serverConfig = await getConfig(controller.signal);
        if (serverConfig.apiVersion !== 1) throw new Error("查看器配置版本不受支持");
        setConfig(serverConfig);
        const viewerSettings = useSettingsStore.getState().settings;
        const gpu = gpuReport(viewerSettings.gpuPreference);
        const rendererGpu = viewerSettings.gpuAcceleration && gpu.status === "hardware"
          ? viewerSettings.gpuPreference
          : "low-power";
        // The baked libraries are optional game data: a missing library costs
        // labels, geometry or textures, never the scene itself, so it never
        // aborts boot.  It does have to be said out loud -- an unserved
        // /artifacts draws every actor as a placeholder box, which looks like a
        // renderer fault rather than a missing offline bake.
        const [catalog, assets, library, textures, icons] = await Promise.all([
          loadItemCatalog(controller.signal),
          loadAssetMap(controller.signal),
          loadMeshLibrary(controller.signal),
          loadTextureLibrary(controller.signal, rendererGpu),
          loadIconLibrary(controller.signal),
        ]);
        setItemCatalog(catalog.value);
        setAssetMap(assets.value);
        setIconLibrary(icons.value);
        meshLibraryRef.current = library.value;
        textureLibraryRef.current = textures.value;
        // What a block's own colour is, joined out of the two artifacts that
        // between them know it: the asset map says which texture a block wears,
        // the texture index carries that texture's average. Without them the
        // paint model falls back to white, which is the old behaviour and the
        // one the dialog labels as an assumption.
        usePaintBlockStore.getState().setMaterialSurfaces(
          blockMaterialSurfaces(
            assets.value, textures.value?.averageByPath ?? null, textures.value?.averageAlphaByPath,
          ),
        );
        // Whatever the outcome, anything waiting to build a scene may go now.
        gate.settled();
        const failed = [
          { label: "物品表", failure: catalog.failure },
          { label: "资源映射", failure: assets.failure },
          { label: "模型库", failure: library.failure },
          { label: "贴图库", failure: textures.failure },
        ].filter((entry) => entry.failure !== null);
        // The icon library is not among them. Everything this list feeds says
        // some form of "actors will draw as placeholder boxes", which is true
        // of the four above and of nothing else: an unbaked icon library costs
        // the palette its pictures and the scene nothing at all. The palette
        // says so itself, where the loss is.
        setLibrariesMissing(failed.map((entry) => entry.label));
        // One boot notice, most damaging first. A missing library means the
        // scene is wrong; no GPU means it is right but too slow to fly through;
        // an unsupported texture format costs a few surfaces their paint.
        if (failed.length) {
          // Only an artifact that is genuinely not published is the baker's
          // fault. One that answered and was rejected has its own reason, and
          // repeating the bake instruction there sends the user to re-run a
          // tool that has already done its job.
          const names = failed.map((entry) => entry.label).join("、");
          const faults = failed.filter((entry) => entry.failure?.kind === "invalid");
          setError(faults.length
            ? `未能加载${names}（/artifacts）：${faults.map((entry) => entry.failure?.detail).join("；")}。`
            : `未能加载${names}（/artifacts）。请先用 tools.map_baker 生成 Map_Engine/generated，否则场景只会显示占位方块。`);
        } else if (gpu.status !== "hardware" && viewerSettings.gpuAcceleration) {
          setError(`无法启用 GPU 加速：${gpu.reason}。${gpu.remedy}`);
        } else if (textures.value?.unsupportedFormats.length) {
          setError(`当前可切换 GPU 策略未共同支持压缩纹理格式 ${textures.value.unsupportedFormats.join("、")}，相关表面将保持无贴图。`);
        }
        setPhase("listing-sources");
        // Mounted roots are shown but not auto-opened: reading a persisted
        // directory needs a fresh permission grant, which only a click provides.
        setSources(await listMaps(controller.signal));
        setCurrentSourceDirectoryId(null);
        setPhase("source-ready");
        // Everything the workspace remembers is now on screen, so the session
        // can be picked up again; see the effect that does it.
        if (!controller.signal.aborted) setBooted(true);
      } catch (caught) {
        if (controller.signal.aborted) return;
        setError(messageFor(caught));
        setPhase("error");
      } finally {
        // Belt and braces: a boot that threw before the libraries were even
        // asked for must not leave a scene load waiting on them for ever. A
        // run that was cancelled has already been replaced as the live gate,
        // so opening its own is harmless.
        gate.settled();
      }
    }
    void bootstrap();
    return () => controller.abort();
  }, [setAssetMap, setConfig, setError, setIconLibrary, setItemCatalog, setLibrariesMissing, setPhase, setSources]);

  useEffect(() => () => { sourceBrowseAbortRef.current?.abort(); }, []);

  useEffect(() => {
    const narrowViewport = window.matchMedia("(max-width: 900px)");
    const shortViewport = window.matchMedia("(max-height: 520px)");
    const closePanelsForNarrowViewport = () => {
      if (!narrowViewport.matches && !(shortViewport.matches && currentInputInterfaceMode() === "touch")) return;
      setWorkspaceOpen(false);
      useWorkspaceStore.getState().setSelectionPanelOpen(false);
    };
    closePanelsForNarrowViewport();
    narrowViewport.addEventListener("change", closePanelsForNarrowViewport);
    shortViewport.addEventListener("change", closePanelsForNarrowViewport);
    return () => {
      narrowViewport.removeEventListener("change", closePanelsForNarrowViewport);
      shortViewport.removeEventListener("change", closePanelsForNarrowViewport);
    };
  }, [setWorkspaceOpen]);

  /** Remember which file the open map can be written back to, if any. */
  const adoptOrigin = useCallback((origin: MapOrigin | null) => {
    originRef.current = origin;
    const session = projectSessionRef.current;
    setCanOverwrite(session ? Boolean(session.target) : origin !== null);
  }, []);

  // 中文：发布当前工程会话，并同步编辑器投影与撤销桥。
  const publishProjectSession = useCallback((
    session: AuthoringProjectSession | null,
    options: {
      readonly appendPrefabInstanceId?: string;
      readonly appendPrefabPlacementPlan?: PrefabPlacementPreviewPlan;
      readonly reconcilePrefabInstanceIds?: readonly string[];
    } = {},
  ) => {
    const previousSession = projectSessionRef.current;
    if (previousSession !== session) {
      projectHistoryBridgeRef.current = { undo: [], redo: [] };
      setPendingPrefabPlacement(null);
    }
    const editorState = useEditorStore.getState();
    const liveEditor = editorState.model;
    if (liveEditor && previousSession && previousSession !== session
      && previousSession.editorModel === liveEditor) {
      editorState.mutate((model) => model.reconcileProjectedActors([], []));
    }
    if (liveEditor && session?.model && session.editorModel === liveEditor) {
      // Rebuild the durable mapping after Project Undo/Redo before resolving
      // authoring-owner selection. Prefab children remain a derived viewport
      // layer and are reconciled separately, never into this durable map.
      session.actorProjection = actorProjectionForEditor(
        session.model,
        liveEditor,
        session.actorProjection,
      );
      try {
        editorState.mutate((model) => {
          if (options.appendPrefabInstanceId) {
            appendProjectPrefabInstanceProjection(
              session.model!,
              model,
              options.appendPrefabInstanceId,
              options.appendPrefabPlacementPlan,
            );
          } else if (options.reconcilePrefabInstanceIds !== undefined) {
            for (const instanceId of options.reconcilePrefabInstanceIds) {
              reconcileProjectPrefabInstanceProjection(session.model!, model, instanceId);
            }
          } else {
            reconcileProjectPrefabProjection(session.model!, model);
          }
        });
      } catch (caught) {
        try {
          // The append path is an optimization only. If its precondition was
          // invalidated, recover through the complete authoritative rebuild.
          editorState.mutate((model) => reconcileProjectPrefabProjection(session.model!, model));
        } catch (fallbackCaught) {
          // A malformed/broken authoring reference must not leave an older,
          // plausible-looking instance on the canvas.
          editorState.mutate((model) => model.reconcileProjectedActors([], []));
          setError(`预制件场景投影失败：${projectCommandMessage(fallbackCaught ?? caught)}`);
        }
      }
    }
    projectSessionRef.current = session;
    if (session?.readOnlyReason) {
      // Enforce the capability boundary synchronously with publication. The
      // toolbar effect is useful feedback, but pointer callbacks and stale
      // dialogs must not get one event-loop turn in which they can still edit.
      useEditorStore.getState().setEnabled(false);
      useClipboardStore.getState().endPaste();
      setPendingPrefabPlacement(null);
      setMapSettingsOpen(false);
      setMapOptimizationKind(null);
      setSelectionParametersSession(null);
      setTowerModuleSettingsSession(null);
      setEditMenu(null);
    }
    setProjectSessionState(session);
    setCanOverwrite(Boolean(session?.target));
    setProjectDomainUiRevision((revision) => revision + 1);
  }, [setError, setPendingPrefabPlacement]);

  /** Note whether the scene holds generated blocks no file has; see the state. */
  const markGenerated = useCallback((unsaved: boolean) => {
    if (generatedUnsavedRef.current !== unsaved) generatedUnsavedRevisionRef.current += 1;
    generatedUnsavedRef.current = unsaved;
    setGeneratedUnsaved(unsaved);
  }, []);

  /** State that a destructive scene load must not replace after it changes. */
  const replacementState = useCallback((): SceneReplacementState => {
    const { model, drag } = useEditorStore.getState();
    return { model, drag, generatedRevision: generatedUnsavedRevisionRef.current };
  }, []);

  const replacementCurrent = useCallback((checkpoint: SceneReplacementCheckpoint): boolean => (
    sceneReplacementCurrent(checkpoint, replacementState())
  ), [replacementState]);

  /** Leave a cancelled destructive load showing the scene it declined to replace. */
  const settleCancelledReplacement = useCallback(() => {
    const viewer = useViewerStore.getState();
    if (!["importing", "decoding", "building-scene", "exporting-data"].includes(viewer.phase)) return;
    setPhase(viewer.currentMap ? "ready" : "source-ready");
  }, [setPhase]);

  /** Drain consecutive map writers before inspecting or replacing their session. */
  const waitForMapWrites = useCallback(async (): Promise<void> => {
    while (saveInFlightRef.current) await saveSettledRef.current;
  }, []);

  /**
   * Follow the open map when its file is renamed or moved in the tree.
   *
   * The origin is how 保存 finds the file to overwrite, and it is a path, so a
   * rename in the panel would otherwise leave this pointing at somewhere
   * nothing is -- and the next save writing a map back to a name the user had
   * just taken away. The workspace entries and the unfolded folders move with
   * it, in the store.
   */
  const adoptPathChanges = useCallback((changes: readonly PathChange[]) => {
    if (!changes.length) return;
    const rebindGeneration = ++pathRebindGenerationRef.current;
    // The store carries the entries, the unfolded folders and the remembered
    // camera views across the rename together.
    useWorkspaceStore.getState().applyPathChanges(changes);
    const origin = originRef.current;
    if (!origin) return;
    const sourceId = remapIdThrough(origin.sourceId, changes);
    if (sourceId === origin.sourceId) return;
    adoptOrigin({ sourceId, relativePath: splitEntryId(sourceId).relativePath });
    const session = projectSessionRef.current;
    if (session && !session.readOnlyReason && session.target && /\.cugc$/i.test(sourceId)) {
      const previousFingerprint = session.expectedFingerprint;
      const target = existingCugcSaveTarget(sourceId);
      // Never leave the old path writable while the renamed handle is being
      // verified. A late result may only fill this deliberately empty binding.
      session.target = null;
      session.expectedFingerprint = null;
      publishProjectSession(session);
      void fingerprintSaveTarget(target, verifyCugcCandidate).then((fingerprint) => {
        if (pathRebindGenerationRef.current !== rebindGeneration
          || projectSessionRef.current !== session
          || session.target !== null
          || originRef.current?.sourceId !== sourceId) return;
        if (!fingerprint || fingerprint.projectId !== session.coordinator.projectId
          || (previousFingerprint && !sameCugcFingerprintContent(previousFingerprint, fingerprint))) {
          throw new Error("重命名后的文件内容与当前项目保存点不一致。");
        }
        session.target = target;
        session.expectedFingerprint = fingerprint;
        publishProjectSession(session);
        void bindProjectRecoveryRef.current(session, session.model!.project.name);
      }).catch((caught) => {
        if (pathRebindGenerationRef.current === rebindGeneration
          && projectSessionRef.current === session
          && originRef.current?.sourceId === sourceId) {
          unbindDeletedSaveTarget(session);
          publishProjectSession(session);
          setError(`重命名后无法重新绑定项目保存目标：${messageFor(caught)}`);
        }
      });
    }
  }, [adoptOrigin, publishProjectSession, setError]);

  /**
   * Let go of a file the tree has just deleted.
   *
   * The scene stays on screen -- it is still a map, and the user may well want
   * to save it somewhere else -- but it has no file behind it any more, so 保存
   * becomes 另存为 rather than silently recreating what was deleted.
   */
  const adoptPathRemovals = useCallback((removedIds: readonly string[]) => {
    if (!removedIds.length) return;
    pathRebindGenerationRef.current += 1;
    useWorkspaceStore.getState().applyPathRemovals(removedIds);
    const origin = originRef.current;
    const originRemoved = Boolean(origin
      && removedIds.some((removed) => isUnderId(origin.sourceId, removed)));
    if (originRemoved) adoptOrigin(null);

    const session = projectSessionRef.current;
    const directoryTarget = session?.target as Partial<NewDirectoryCugcSaveTarget> | null | undefined;
    const directoryTargetRemoved = typeof directoryTarget?.directoryId === "string"
      && removedIds.some((removed) => isUnderId(directoryTarget.directoryId as string, removed));
    const existingCugcTargetRemoved = originRemoved && Boolean(origin && /\.cugc$/i.test(origin.sourceId));
    if (session && (directoryTargetRemoved || existingCugcTargetRemoved)) {
      unbindDeletedSaveTarget(session);
      publishProjectSession(session);
    }
  }, [adoptOrigin, publishProjectSession]);

  /**
   * Ask before throwing away edits.
   *
   * Opening another map recompiles from disk and starts a new session, so an
   * unsaved edit is simply gone -- and unlike a text editor there is nothing on
   * screen afterwards to hint that there was ever anything to lose. A generated
   * preview counts for exactly the same reason and is the easier one to lose:
   * nothing about it is staged in the model, so it has to be asked about here or
   * nowhere.
   *
   * The prompt is the app's own (`confirmStore`), which is why every caller of
   * this awaits it. `beforeunload` below is the one place left to the browser:
   * a page that is already leaving cannot be held by a dialog of ours.
  */
  const confirmDiscardEdits = useCallback(async (): Promise<boolean> => {
    await waitForMapWrites();
    const model = useEditorStore.getState().model;
    const session = projectSessionRef.current;
    const generated = generatedUnsavedRef.current;
    if (!(session?.coordinator.dirty ?? model?.dirty) && !generated) return true;
    const { added, removed, modified } = model?.counts() ?? { added: 0, removed: 0, modified: 0 };
    // Named rather than counted, because the settings are the one pending change
    // that moves none of the three numbers: a map staged for a new sky would
    // otherwise be described as "新增 0、删除 0、修改 0" and read as nothing.
    const changes = [
      generated ? "生成的方块还没有写入文件" : null,
      session?.coordinator.lastSavedRevision === null
        ? session.requiresFormatUpgrade ? "旧版工程的格式升级尚未保存" : "项目还没有保存为 .cugc"
        : null,
      added ? `新增 ${added} 个方块` : null,
      removed ? `删除 ${removed} 个方块` : null,
      modified ? `修改 ${modified} 个方块` : null,
      Object.keys(model?.header ?? {}).length ? "改动了地图设置" : null,
    ].filter((part): part is string => part !== null);
    const confirmed = await askConfirm({
      title: "放弃未保存的修改？",
      message: "当前地图有未保存的修改，继续将丢弃它们。",
      details: changes,
      note: "先使用顶部的保存按钮，或用「另存为」留一份副本。",
      confirmLabel: "放弃修改并继续",
      danger: true,
    });
    // The autosave timer can fire while the question is on screen. Once the
    // user confirms, let that write finish before its session can be replaced.
    if (confirmed) await waitForMapWrites();
    return confirmed;
  }, [waitForMapWrites]);

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (prefabEditSessionRef.current?.model.dirty) {
        event.preventDefault();
        event.returnValue = "";
        return;
      }
      const sessionDirty = projectSessionRef.current?.coordinator.dirty;
      if (!(sessionDirty ?? useEditorStore.getState().model?.dirty) && !generatedUnsavedRef.current) return;
      event.preventDefault();
      // Chrome ignores the string and shows its own text, but returning one is
      // still what marks the event as "needs confirming" in older engines.
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  // The rest of the browser's keyboard, which only fullscreen can buy back.
  // `keyboardGuards` has already taken everything a page is allowed to take.
  useEffect(() => installKeyboardLock(settings.keyboardLock), [settings.keyboardLock]);

  /**
   * The configured help key belongs to the complete reference everywhere
   * except an actionable file-tree command using the same chord. The tree
   * stops its press before it reaches this bubbled listener.
   */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!shouldOpenShortcutHelp(event, useShortcutStore.getState().bindings)) return;
      event.preventDefault();
      setShortcutHelpOpen((open) => !open);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  /** Keep the configurable Object-member drill key separate from click modifiers. */
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.repeat || viewportKeyboardBlocked(event.target)) return;
      const editor = useEditorStore.getState();
      if (!editor.enabled || !editor.model) return;
      if (!shortcutMatches(
        event,
        "selection-drill",
        useShortcutStore.getState().bindings,
        { ignoreModifiers: true },
      )) return;
      selectionDrillHeldCodeRef.current = event.code;
      event.preventDefault();
    };
    const onKeyUp = (event: KeyboardEvent): void => {
      if (event.code === selectionDrillHeldCodeRef.current) selectionDrillHeldCodeRef.current = null;
    };
    const reset = (): void => { selectionDrillHeldCodeRef.current = null; };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", reset);
    };
  }, []);

  /** Keep the side column aligned with the interaction state. */
  useEffect(() => {
    const previous = previousEditingRef.current;
    previousEditingRef.current = editing;
    const view = panelForEditState(previous, editing, useWorkspaceStore.getState().panelView);
    if (view) openPanel(view);
  }, [editing, openPanel]);

  /**
   * Write down where the camera is standing on the map that is open now.
   *
   * Taken on the way out of a scene rather than kept up to date continuously:
   * the pose only matters at the moment it is about to be replaced, and a
   * camera that moves every frame is not something to mirror into React.
   */
  const rememberCameraView = useCallback(() => {
    const controller = controllerRef.current;
    const open = useViewerStore.getState().currentMap;
    if (!controller || !open) return;
    useWorkspaceStore.getState().rememberView(
      cameraViewKey(originRef.current?.sourceId ?? null, open.sceneKey),
      controller.cameraPose(),
    );
  }, []);

  /**
   * Write the view down before the page goes away.
   *
   * Views are otherwise only taken on the way out of a scene, and a refresh is
   * not one -- so without this the map you were inside when you pressed F5 is
   * the one map whose view is lost. `pagehide` rather than `beforeunload`
   * alone: it fires for a tab being frozen or restored from the back/forward
   * cache too, and `visibilitychange` covers the platforms that end a session
   * without firing either.
   */
  useEffect(() => {
    const onHide = (): void => rememberCameraView();
    const onVisibility = (): void => { if (document.visibilityState === "hidden") rememberCameraView(); };
    window.addEventListener("pagehide", onHide);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", onHide);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [rememberCameraView]);

  /**
   * Present an already-compiled scene: decode its actors and hand it to the
   * renderer.  Compilation happens beforehand (in the protected worker); this is
   * the shared tail of importing a file and reactivating a workspace entry.
   *
   * `sourceId` names the file this scene came from, which is what its remembered
   * camera view is filed under; a scene with no file yet passes none.
   */
  const presentCompiled = useCallback(async (
    compiled: CompiledMap,
    options: { keepCamera?: boolean; sourceId?: string | null; canReplace?: () => boolean } = {},
  ): Promise<LoadOutcome> => {
    const controller = controllerRef.current;
    if (!controller) throw new Error("查看器尚未初始化");
    const generation = ++generationRef.current;
    loadAbortRef.current?.abort();
    const abort = new AbortController();
    loadAbortRef.current = abort;
    setError(null);
    try {
      setPhase("decoding");
      // The libraries decide what every actor is made of, and this is the only
      // door into the renderer, so it is the one place that has to wait for
      // them. Already settled on every load but the first few seconds of a
      // session, where it is the difference between a map and a wireframe.
      await librariesRef.current?.ready;
      if (generation !== generationRef.current) return "cancelled";
      const assetMap = useViewerStore.getState().assetMap;
      const itemCatalog = useViewerStore.getState().itemCatalog;
      const voxelEligibleItemIds = buildVoxelEligibleItemIds(assetMap, meshLibraryRef.current, itemCatalog);
      const decodedScene = await decodeScene(
        compiled.loadedScene.actors,
        generation,
        abort.signal,
        itemCatalog?.paintableItemIds ?? null,
        voxelEligibleItemIds,
      );
      // The input object was detached when it entered the Worker. Restore the
      // returned object before any cancellation boundary can leave this
      // CompiledMap observable with a detached actor source.
      compiled.loadedScene.actors = decodedScene.actorBuffer;
      const decoded = decodedScene.result;
      if (generation !== generationRef.current) return "cancelled";
      // Compilation and decoding both yield to the browser. A stroke may have
      // changed the outgoing map since the user approved replacing it, so this
      // check belongs at the last synchronous boundary before `controller.load`.
      if (options.canReplace && !options.canReplace()) {
        settleCancelledReplacement();
        return "cancelled";
      }
      setPhase("building-scene");
      // Everything below replaces what is on screen, so this is the last moment
      // the outgoing map's view exists to be written down -- and the first at
      // which the incoming one's can be asked for.
      rememberCameraView();
      const restored = options.keepCamera
        ? null
        : useWorkspaceStore.getState().viewFor(cameraViewKey(options.sourceId ?? null, compiled.importedMap.sceneKey));
      setAutoSaveNotice(null);
      controller.load(
        compiled.loadedScene,
        decoded,
        assetMap,
        meshLibraryRef.current,
        textureLibraryRef.current,
        itemCatalog,
        // Framing a map we are about to put the camera back on would be work
        // thrown away, and one frame of the wrong view.
        options.keepCamera === true || restored !== null,
      );
      if (restored) controller.restoreCamera(restored);
      controller.setGridVisible(useViewPreferencesStore.getState().gridVisible);
      controller.setZeroScaleGlassVisible(useViewPreferencesStore.getState().zeroScaleGlassVisible);
      controller.setLinksVisible(useViewPreferencesStore.getState().linksVisible);
      controller.setNavmeshVisible(useViewerStore.getState().navmeshVisible);
      controller.setActorsVisible(useViewerStore.getState().actorsVisible);
      sourceBytesRef.current = compiled.sourceBytes;
      // Whatever was generated and unsaved belonged to the scene being replaced.
      // Cleared here rather than at each call site because this is the one door
      // into the renderer; the generator sets it again on the way out.
      markGenerated(false);
      setCurrentMap(compiled.importedMap);
      setLastActiveScene(compiled.importedMap.sceneKey);
      setNavmeshAvailable(compiled.loadedScene.navmesh !== null);
      setCurrentMapSettings({
        mapName: showNameOf(compiled.importedMap.name),
        mapSize: compiled.loadedScene.manifest.mapSize,
        gameMode: compiled.loadedScene.manifest.gameMode,
        groundNameIndex: compiled.loadedScene.manifest.groundNameIndex,
        skyLevelNameIndex: compiled.loadedScene.manifest.skyLevelNameIndex,
      });
      // The name is the one field the dialog cannot stage -- it lives in the
      // file name, and an overwrite writes back to the file it came from -- so
      // it is read into the template instead: whatever is made next is named
      // after what is open, which is nearly always what was wanted, and it is
      // still a field the user can type over.
      useMapSettingsStore.getState().patch({ mapName: showNameOf(compiled.importedMap.name) });
      // A fresh edit session per compile, over the very buffer the renderer is
      // drawing: the model only reads it, and sharing it means an edit session
      // costs nothing until the first edit lands.
      const grid = gridForMapSize(compiled.loadedScene.manifest.mapSize);
      const catalog = useViewerStore.getState().itemCatalog;
      useEditorStore.getState().beginSession(
        compiled.loadedScene.actors,
        grid,
        compiled.loadedScene.manifest.links,
        compiled.loadedScene.manifest.customParams,
        catalog?.paintableItemIds ?? null,
        catalog ? new Map([...catalog.byId].map(([itemId, item]) => [itemId, item.transformMode] as [number, PersistentTransformMode])) : null,
      );
      controller.setEditing(useEditorStore.getState().enabled, grid);
      // The clipboard survives the map -- that is the point of it -- but a
      // half-aimed paste does not: the cells it was hovering belong to a scene
      // that is no longer on screen.
      useClipboardStore.getState().endPaste();
      setPhase("ready");
      return "loaded";
    } catch (caught) {
      if (caught instanceof DecodeSceneError) compiled.loadedScene.actors = caught.actorBuffer;
      if (abort.signal.aborted || isAbortError(caught)) return "cancelled";
      setError(messageFor(caught));
      setPhase("error");
      return "failed";
    } finally {
      if (loadAbortRef.current === abort) loadAbortRef.current = null;
    }
  }, [rememberCameraView, markGenerated, setCurrentMap, setError, setLastActiveScene, setPhase, settleCancelledReplacement]);

  /** Open either authoring container or native import without conflating them. */
  const prepareAuthoringSource = useCallback(async (
    sourceId: string,
    displayName: string,
    fileKind: "data" | "cugc",
    signal: AbortSignal,
  ): Promise<PreparedAuthoringProject> => {
    const loaded = await readMapFile(sourceId);
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    if (fileKind === "cugc") {
      return prepareCugcAuthoringBytes(new Uint8Array(loaded.bytes), displayName, signal);
    }

    const compiled = await compileMapFile(loaded.bytes, displayName, signal);
    const nativeBytes = Uint8Array.from(compiled.sourceBytes);
    const facts = nativeFactsFromCompiled(compiled);
    const nativeProfile = nativeProfileForDataFileVersion(facts.dataFileVersion)
      ?? NATIVE_V7_DEFAULT_PROFILE;
    const descriptor = {
      source: "imported" as const,
      profileId: nativeProfile.profileId,
      profileRevision: nativeProfile.profileRevision,
      gameBuildId: nativeProfile.gameBuildId,
      dataFileVersion: facts.dataFileVersion,
      baseGameMode: facts.gameMode,
      baseMapSize: facts.mapSize,
      path: "native/base.data" as const,
      byteLength: nativeBytes.byteLength,
      sha256: await sha256Hex(nativeBytes.buffer),
      writerBuildId: nativeProfile.writerBuildId,
      parserBuildId: nativeProfile.parserBuildId,
      sourceActorCount: facts.actorCount,
      sourceAnchorDigest: compiled.importedMap.sourceSha256,
    };
    const baseline = new OpaqueNativeBaseline(descriptor, nativeBytes);
    let readOnlyReason: string | null = null;
    try {
      await validateNativeBaseline(baseline, {
        parser: parseNativeBaselineBytes,
        projectSettings: { gameMode: facts.gameMode },
      });
    } catch (caught) {
      readOnlyReason = projectReadOnlyMessage(caught);
    }
    const model = ProjectModel.create({
      name: displayName,
      settings: {
        mapName: displayName,
        gameMode: compiled.loadedScene.manifest.gameMode,
        mapSize: compiled.loadedScene.manifest.mapSize,
        skyLevelNameIndex: compiled.loadedScene.manifest.skyLevelNameIndex,
        groundNameIndex: compiled.loadedScene.manifest.groundNameIndex,
      },
      nativeBaseline: descriptor,
    });
    return {
      projectId: model.project.id,
      compiled,
      baseline,
      model,
      persistedRevision: 0,
      editPlanChain: [],
      readOnlyReason,
    };
  }, []);

  /**
   * Bind the isolated OPFS recovery slot, reconcile crash journals, and offer a
   * newer valid recovery snapshot without ever overwriting the main target.
   */
  const bindProjectRecovery = useCallback(async (
    session: AuthoringProjectSession,
    displayName: string,
  ): Promise<void> => {
    if (!session.model || session.readOnlyReason) return;
    const bindingGeneration = ++recoveryBindingGenerationRef.current;
    const stillCurrent = (): boolean => (
      recoveryBindingGenerationRef.current === bindingGeneration
      && projectSessionRef.current === session
    );
    const clearPendingJournal = (targetIdentity: string): void => {
      try {
        pendingSaveJournal?.clear(session.coordinator.projectId, targetIdentity);
      } catch {
        if (stillCurrent()) {
          setAutoSaveNotice({ text: "保存结果已调和，但浏览器无法清理崩溃恢复日志。" });
        }
      }
    };
    // An already-bound slot belongs to the previous main-target scope until
    // rebind and candidate validation both succeed. Keep it readable but stop
    // every later autosave from writing through that stale binding meanwhile.
    if (session.recoveryTarget) {
      session.recoveryProtected = true;
      publishProjectSession(session);
    }
    const mainScopeIdentity = session.target?.identity ?? `unbound:${session.coordinator.projectId}`;
    let recoveryTarget: SaveTarget | null;
    try {
      const rebound = await rebindOpfsRecoverySaveTarget(
        session.coordinator.projectId,
        mainScopeIdentity,
        session.recoveryTarget,
        { verifier: verifyCugcCandidate },
      );
      if (rebound.status === "conflict") {
        if (stillCurrent()) {
          session.recoveryTarget = rebound.target;
          session.recoveryFingerprint = rebound.fingerprint;
          session.recoveryProtected = true;
          publishProjectSession(session);
          setAutoSaveNotice({ text: "新旧路径各有不同 Recovery；已继续保护旧槽且不会自动覆盖。请先另存主项目副本。" });
        }
        return;
      }
      recoveryTarget = rebound.target;
    } catch (caught) {
      if (stillCurrent()) {
        session.recoveryProtected = true;
        publishProjectSession(session);
        setAutoSaveNotice({ text: `恢复槽重新绑定失败；旧 Recovery 已保留：${messageFor(caught)}` });
      }
      return;
    }
    if (!stillCurrent()) return;
    if (!recoveryTarget) {
      session.recoveryProtected = true;
      publishProjectSession(session);
      setAutoSaveNotice({ text: "恢复槽不可用；旧 Recovery 已保留且不会被自动保存覆盖。" });
      return;
    }

    // A main-target journal can survive write/close -> acknowledgement. The
    // bytes just opened are authoritative evidence for reconciliation.
    if (session.target && pendingSaveJournal) {
      const pending = pendingSaveJournal.read(session.coordinator.projectId, session.target.identity);
      if (pending) {
        // An old-format save receipt cannot acknowledge the pending format upgrade.
        const mainReconciler = session.requiresFormatUpgrade && session.coordinator.lastSavedRevision === null
          ? new SaveCoordinator({
            projectId: session.coordinator.projectId,
            currentRevision: () => authoringRevision(session),
            verifier: verifyCugcCandidate,
          })
          : session.coordinator;
        const reconciled = await mainReconciler.reconcileAfterRestart(session.target, pending);
        if (!stillCurrent()) return;
        if (reconciled.status === "uncertain") {
          setAutoSaveNotice({ text: "上次主项目保存结果无法确认；项目保持 Dirty，请先另存副本。" });
        } else {
          clearPendingJournal(session.target.identity);
          if (reconciled.status === "committed" && reconciled.fingerprint) {
            session.expectedFingerprint = reconciled.fingerprint;
          }
        }
      }
    }

    const snapshot = await recoveryTarget.read();
    if (!stillCurrent()) return;
    if (!snapshot) {
      session.recoveryTarget = recoveryTarget;
      session.recoveryFingerprint = null;
      session.recoveryProtected = false;
      publishProjectSession(session);
      return;
    }
    if (snapshot.identity !== recoveryTarget.identity) {
      session.recoveryProtected = true;
      publishProjectSession(session);
      setAutoSaveNotice({ text: "恢复槽身份异常，已停用本项目的自动恢复写入。" });
      return;
    }

    let recovered: PreparedAuthoringProject;
    try {
      recovered = await prepareCugcAuthoringBytes(
        snapshot.bytes,
        `${displayName}（Recovery）`,
      );
    } catch (caught) {
      if (stillCurrent()) {
        session.recoveryProtected = true;
        publishProjectSession(session);
        setAutoSaveNotice({ text: `恢复槽不可用且已停止覆盖：${messageFor(caught)}` });
      }
      return;
    }
    if (!stillCurrent()) return;
    const identity = recovered.cugcSourceIdentity;
    if (!identity
      || recovered.projectId !== session.coordinator.projectId
      || recovered.readOnlyReason
      || !recovered.model) {
      session.recoveryProtected = true;
      publishProjectSession(session);
      setAutoSaveNotice({ text: "恢复槽不属于当前可编辑项目，已保留但不会覆盖。" });
      return;
    }
    const recoveryFingerprint: TargetFingerprint = Object.freeze({
      identity: recoveryTarget.identity,
      byteLength: identity.byteLength,
      lastModifiedHint: snapshot.lastModifiedHint ?? null,
      sha256: identity.sha256,
      projectId: identity.projectId,
      persistedRevision: identity.persistedRevision,
      commitId: identity.commitId,
    });

    // Reconcile the recovery journal even when it is newer than the main file:
    // a temporary coordinator has exactly the candidate revision as its current
    // history and performs no write.
    if (pendingSaveJournal) {
      const pending = pendingSaveJournal.read(session.coordinator.projectId, recoveryTarget.identity);
      if (pending) {
        const reconciler = new SaveCoordinator({
          projectId: session.coordinator.projectId,
          currentRevision: () => Math.max(identity.persistedRevision, pending.persistedRevision),
          verifier: verifyCugcCandidate,
        });
        const result = await reconciler.reconcileAfterRestart(recoveryTarget, pending);
        if (!stillCurrent()) return;
        if (result.status !== "uncertain") {
          clearPendingJournal(recoveryTarget.identity);
        }
      }
    }

    const currentRevision = authoringRevision(session);
    const canRestoreRecovery = (): boolean => stillCurrent()
      && authoringRevision(session) === currentRevision
      && (!session.coordinator.dirty || hasOnlyFormatUpgrade(session))
      && !generatedUnsavedRef.current;
    if (identity.persistedRevision < currentRevision) {
      session.recoveryTarget = recoveryTarget;
      session.recoveryFingerprint = recoveryFingerprint;
      session.recoveryProtected = false;
      publishProjectSession(session);
      return;
    }
    if (identity.persistedRevision === currentRevision) {
      const matchesMainCheckpoint = session.expectedFingerprint !== null
        && sameCugcFingerprintContent(session.expectedFingerprint, recoveryFingerprint);
      session.recoveryTarget = recoveryTarget;
      session.recoveryFingerprint = recoveryFingerprint;
      session.recoveryProtected = !matchesMainCheckpoint;
      publishProjectSession(session);
      if (!matchesMainCheckpoint) {
        setAutoSaveNotice({ text: `Recovery r${identity.persistedRevision} 与主项目同 revision 但内容不同；已作为分叉保留，自动保存不会覆盖。请先另存主项目副本。` });
      }
      return;
    }

    const acceptRecovery = await askConfirm({
      title: "发现较新的自动恢复快照",
      message: `主项目为 r${currentRevision}，恢复槽为 r${identity.persistedRevision}。是否恢复较新的本地修改？`,
      note: "恢复后项目仍为 Dirty；只有手动保存主 .cugc 才会标记为 Clean。",
      confirmLabel: "恢复本地修改",
      cancelLabel: "暂不恢复",
    });
    if (!stillCurrent()) return;
    if (!acceptRecovery || !canRestoreRecovery()) {
      session.recoveryTarget = recoveryTarget;
      session.recoveryFingerprint = recoveryFingerprint;
      session.recoveryProtected = true;
      publishProjectSession(session);
      setAutoSaveNotice({ text: `已保留 Recovery r${identity.persistedRevision}；自动保存不会覆盖它。` });
      return;
    }

    const previousMap = useViewerStore.getState().currentMap;
    const previousEntry = previousMap
      ? useWorkspaceStore.getState().maps.find((entry) => entry.map.sceneKey === previousMap.sceneKey)
      : undefined;
    const canReplace = canRestoreRecovery;
    if (await presentCompiled(recovered.compiled, { canReplace }) !== "loaded") return;
    const recoveredSession = createAuthoringSession(recovered, {
      target: session.target,
      expectedFingerprint: session.expectedFingerprint,
      suggestedFileName: session.suggestedFileName,
      acknowledged: false,
      lastSavedRevision: session.coordinator.lastSavedRevision,
      lastRecoveryRevision: identity.persistedRevision,
    });
    recoveredSession.recoveryTarget = recoveryTarget;
    recoveredSession.recoveryFingerprint = recoveryFingerprint;
    attachEditorModel(recoveredSession, useEditorStore.getState().model);
    publishProjectSession(recoveredSession);
    if (previousEntry) {
      if (previousMap?.sceneKey !== recovered.compiled.importedMap.sceneKey) {
        removeWorkspaceMap(previousMap!.sceneKey);
      }
      openWorkspaceMap({
        map: recovered.compiled.importedMap,
        origin: previousEntry.origin,
        openedAt: previousEntry.openedAt,
      });
    }
    setAutoSaveNotice({ text: `已恢复 Recovery r${identity.persistedRevision}；请手动保存主项目。` });
  }, [
    openWorkspaceMap, pendingSaveJournal, presentCompiled, publishProjectSession,
    removeWorkspaceMap,
  ]);
  useEffect(() => {
    bindProjectRecoveryRef.current = bindProjectRecovery;
  }, [bindProjectRecovery]);

  // 中文：打开一个地图源（目录或移动端文件），成功则替换当前场景。
  const importSource = useCallback(async (
    source: MapSource,
    sourceKind: "directory" | "mobile" = "directory",
  ): Promise<boolean> => {
    const activeStage = prefabEditSessionRef.current;
    if (activeStage) {
      setError(prefabStageBlockingMessage(activeStage, "打开其他项目"));
      return false;
    }
    // UGCP is an exchange package for an already-open authoring project, never
    // a workspace map. Its dedicated directory action routes around this path.
    if (source.fileKind === "ugcp" || /\.ugcp$/i.test(source.name)) {
      setError(".ugcp 是预制件包，请从文件目录将它导入当前项目。");
      return false;
    }
    // Capture before the confirmation awaits: edits made while a save settles
    // or the question is open were not part of what the user approved.
    const replacement = captureSceneReplacement(replacementState());
    if (!replacement) return false;
    if (!await confirmDiscardEdits()) return false;
    const canReplace = (): boolean => replacementCurrent(replacement);
    if (!canReplace()) return false;
    loadAbortRef.current?.abort();
    importAbortRef.current?.abort();
    const abort = new AbortController();
    importAbortRef.current = abort;
    setError(null);
    setPhase("importing");
    try {
      const fileKind = source.fileKind ?? (/\.cugc$/i.test(source.name) ? "cugc" : "data");
      const prepared = await prepareAuthoringSource(
        source.sourceId,
        exportStem(source.name),
        fileKind,
        abort.signal,
      );
      const compiled = prepared.compiled;
      if (abort.signal.aborted) return false;
      const workspaceOrigin: WorkspaceMapOrigin = sourceKind === "directory"
        ? {
            kind: "source",
            sourceId: source.sourceId,
            relativePath: source.relativePath ?? source.name,
            fileKind,
          }
        : { kind: "mobile", sourceId: source.sourceId, fileName: source.name, fileKind };
      let target: SaveTarget | NewDirectoryCugcSaveTarget | null = null;
      let expectedFingerprint: TargetFingerprint | null = null;
      if (sourceKind === "directory") {
        if (fileKind === "data") {
          target = newDirectoryCugcSaveTarget(
            source.directoryId ?? parentDirectoryId(source.sourceId),
            cugcFileName(source.name),
          );
        } else if (!prepared.readOnlyReason && prepared.model) {
          target = existingCugcSaveTarget(source.sourceId);
          expectedFingerprint = await fingerprintSaveTarget(target, verifyCugcCandidate);
          if (abort.signal.aborted) return false;
          assertCugcFingerprintMatchesPrepared(prepared, expectedFingerprint);
        }
      }
      // Avoid decoding a result that can no longer replace the approved state;
      // `presentCompiled` repeats this at its own final destructive boundary.
      if (!canReplace()) {
        settleCancelledReplacement();
        return false;
      }
      if (await presentCompiled(compiled, {
        sourceId: sourceKind === "directory" ? source.sourceId : null,
        canReplace,
      }) !== "loaded") return false;
      const session = createAuthoringSession(prepared, {
        target,
        expectedFingerprint,
        suggestedFileName: source.name,
        acknowledged: fileKind === "cugc",
      });
      attachEditorModel(session, useEditorStore.getState().model);
      publishProjectSession(session);
      if (prepared.requiresFormatUpgrade && !prepared.readOnlyReason) {
        setAutoSaveNotice({ text: "旧版工程已升级为新格式，保存后生效。" });
      }
      void bindProjectRecovery(session, exportStem(source.name));
      // A mobile `File` is readable for this page session but is not a writable
      // handle. Keeping it out of `originRef` is what makes 保存 use download /
      // 另存 and keeps 自动保存 from ever pretending it can overwrite it.
      adoptOrigin(writableSource(workspaceOrigin));
      const replaced = useWorkspaceStore.getState().maps.find((entry) => entry.map.sceneKey === compiled.importedMap.sceneKey);
      openWorkspaceMap({
        map: compiled.importedMap,
        origin: workspaceOrigin,
        openedAt: Date.now(),
      });
      if (replaced?.origin.kind === "mobile" && replaced.origin.sourceId !== source.sourceId) {
        releaseMobileMapFile(replaced.origin.sourceId);
      }
      setDialogOpen(false);
      return true;
    } catch (caught) {
      if (abort.signal.aborted || isAbortError(caught)) return false;
      setError(messageFor(caught));
      setPhase("error");
      return false;
    } finally {
      if (importAbortRef.current === abort) importAbortRef.current = null;
    }
  }, [
    adoptOrigin, bindProjectRecovery, confirmDiscardEdits, openWorkspaceMap, prepareAuthoringSource, presentCompiled,
    publishProjectSession,
    replacementCurrent, replacementState, setError, setPhase, settleCancelledReplacement,
  ]);

  /** Import one or more mobile picker files without inventing directory access. */
  const importMobileFiles = useCallback(async (files: readonly File[]): Promise<void> => {
    if (files.length === 0) return;
    let sources: MapSource[];
    try {
      sources = registerMobileMapFiles(files);
    } catch (caught) {
      setError(messageFor(caught));
      return;
    }
    const completed = await importMobileMapSourcesSequentially(
      sources,
      (source) => importSource(source, "mobile"),
    );
    if (completed < sources.length) {
      // Anything not opened has no workspace entry capable of reaching it. Do
      // not retain large File blobs on a phone after a rejected or failed load.
      for (const source of sources.slice(completed)) releaseMobileMapFile(source.sourceId);
    }
  }, [importSource, setError]);

  /** Build, persist, read back and only then publish a new `.cugc` project. */
  // 中文：先写盘、再回读，最后才对外发布，避免半成品会话。
  const createNewProject = useCallback(async (
    location: CreateProjectLocation,
    settings: MapSettings,
  ): Promise<boolean> => {
    const activeStage = prefabEditSessionRef.current;
    if (activeStage) {
      setError(prefabStageBlockingMessage(activeStage, "创建项目"));
      return false;
    }
    const replacement = captureSceneReplacement(replacementState());
    if (!replacement || !await confirmDiscardEdits() || !replacementCurrent(replacement)) return false;
    loadAbortRef.current?.abort();
    importAbortRef.current?.abort();
    const abort = new AbortController();
    importAbortRef.current = abort;
    setError(null);
    setPhase("importing");
    let scenePresented = false;
    try {
      // Without a mounted directory the project leaves through a download, so
      // the destination is chosen now: the baseline build and encode below can
      // outlast the click that asked for it.
      const downloadTarget = location.directoryId
        ? null
        : await pickSaveFileTarget(cugcFileName(settings.mapName));
      if (!location.directoryId && !downloadTarget) {
        finishSourceListing();
        return false;
      }
      const fileName = cugcFileName(settings.mapName);
      const target = location.directoryId
        ? newDirectoryCugcSaveTarget(location.directoryId, fileName)
        : null;
      // Check permission and name availability before building the new project.
      if (target) await prepareSaveTarget(target);
      if (abort.signal.aborted || !replacementCurrent(replacement)) {
        if (importAbortRef.current === abort) settleCancelledReplacement();
        return false;
      }
      const baseline = await createNativeBaseline({
        gameMode: settings.gameMode,
        source: "generated",
        builder: async ({ gameMode }) => {
          const written = await buildBlankNativeBaseline({ ...settings, gameMode });
          return Uint8Array.from(written.bytes);
        },
        parser: parseNativeBaselineBytes,
        requireEmpty: true,
      });
      const compiled = await materializeProjectData(baseline, [], settings.mapName, abort.signal);
      if (abort.signal.aborted || !replacementCurrent(replacement)) {
        settleCancelledReplacement();
        return false;
      }
      const model = ProjectModel.create({
        name: settings.mapName,
        settings: {
          mapName: settings.mapName,
          gameMode: settings.gameMode,
          mapSize: settings.mapSize,
          skyLevelNameIndex: settings.skyLevelNameIndex,
          groundNameIndex: settings.groundNameIndex,
        },
        nativeBaseline: baseline.descriptor,
      });
      const prepared: PreparedAuthoringProject = {
        projectId: model.project.id,
        compiled,
        baseline,
        model,
        persistedRevision: 0,
        editPlanChain: [],
        readOnlyReason: null,
      };
      let session = createAuthoringSession(prepared, {
        target,
        expectedFingerprint: null,
        suggestedFileName: settings.mapName,
        acknowledged: false,
      });

      // Freeze the initial revision into the same CUGC envelope an ordinary
      // project Save uses. The expensive baseline work above remains in memory;
      // no viewport or workspace state changes until this write is confirmed.
      const snapshotRevision = authoringRevision(session);
      const commitId = randomUuid();
      const versions = buildVersionManifest(session.release);
      setPhase("saving-project");
      const candidate = await encodeCugcProject(model, [], baseline, {
        persistedRevision: snapshotRevision,
        commitId,
        createdBy: {
          app: "calabiyau-map-engine",
          packageVersion: versions.packageVersion,
          commit: import.meta.env.VITE_GIT_COMMIT || "development",
        },
      });
      if (abort.signal.aborted || !replacementCurrent(replacement)) {
        settleCancelledReplacement();
        return false;
      }

      let createdSource: MapSource | null = null;
      if (target) {
        const result = await session.coordinator.save({
          snapshotRevision,
          commitId,
          candidate,
          target,
          expectedFingerprint: null,
        });
        session.expectedFingerprint = result.fingerprint;
        createdSource = target.createdSource();
        if (!createdSource) throw new Error("项目文件写入完成，但没有取得可重新打开的文件来源。");
      } else {
        // A touch/browser fallback cannot retain a writable directory handle,
        // but creation still produces the project file now rather than leaving
        // an unnamed draft for a later Save command.
        if (!downloadTarget) return false;
        await downloadTarget.write(candidate);
        session = createAuthoringSession(prepared, {
          target: null,
          expectedFingerprint: null,
          suggestedFileName: settings.mapName,
          acknowledged: true,
        });
      }
      model.commands.acknowledgeSaved(snapshotRevision);

      const loadOutcome = await presentCompiled(compiled, { canReplace: () => replacementCurrent(replacement) });
      scenePresented = loadOutcome === "loaded";
      if (loadOutcome !== "loaded") {
        // The persisted project is still a successful creation and will appear
        // in the tree after refresh even if this device cannot build its scene.
        if (createdSource) setRootsRevision((revision) => revision + 1);
        return true;
      }
      attachEditorModel(session, useEditorStore.getState().model);
      publishProjectSession(session);
      void bindProjectRecovery(session, settings.mapName);
      const workspaceOrigin: WorkspaceMapOrigin = createdSource
        ? {
            kind: "source",
            sourceId: createdSource.sourceId,
            relativePath: createdSource.relativePath ?? createdSource.name,
            fileKind: "cugc",
          }
        : {
            kind: "draft",
            directoryId: null,
            fileName,
            fileKind: "cugc",
            projectId: session.coordinator.projectId,
          };
      adoptOrigin(writableSource(workspaceOrigin));
      openWorkspaceMap({
        map: compiled.importedMap,
        origin: workspaceOrigin,
        openedAt: Date.now(),
      });
      if (createdSource) setRootsRevision((revision) => revision + 1);
      setEditing(true);
      setPhase("ready");
      return true;
    } catch (caught) {
      if (abort.signal.aborted || isAbortError(caught)) return false;
      if (!scenePresented && !replacementCurrent(replacement)) {
        if (importAbortRef.current === abort) settleCancelledReplacement();
        return false;
      }
      setError(messageFor(caught));
      setPhase("error");
      return false;
    } finally {
      if (importAbortRef.current === abort) importAbortRef.current = null;
    }
  }, [
    adoptOrigin, bindProjectRecovery, confirmDiscardEdits, finishSourceListing, openWorkspaceMap, presentCompiled,
    publishProjectSession, replacementCurrent, replacementState, setEditing, setError, setPhase,
    settleCancelledReplacement,
  ]);

  /**
   * Show a workspace map.
   *
   * There is no server cache in the pure-frontend build, so a map is always
   * recompiled from its source file. A `source` origin re-resolves the file
   * through its persisted root handle; a `mobile` origin can be re-read only
   * while the selected File remains in this page session.
   */
  // 中文：切换工作区标签对应的地图，必要时先确认丢弃未保存改动。
  const activateWorkspaceMap = useCallback(async (
    entry: WorkspaceMapEntry,
    approvedReplacement?: SceneReplacementCheckpoint,
  ) => {
    const activeStage = prefabEditSessionRef.current;
    if (activeStage) {
      setError(prefabStageBlockingMessage(activeStage, "切换地图"));
      return;
    }
    if (useViewerStore.getState().currentMap?.sceneKey === entry.map.sceneKey) return;
    const replacement = approvedReplacement ?? captureSceneReplacement(replacementState());
    if (!replacement) return;
    if (!approvedReplacement && !await confirmDiscardEdits()) return;
    const canReplace = (): boolean => replacementCurrent(replacement);
    if (!canReplace()) return;
    const sourceId = readableSourceId(entry.origin);
    if (!sourceId) {
      markWorkspaceUnavailable(entry.map.sceneKey);
      setError("该地图来自旧版上传来源，已无法重新加载，请从文件目录重新导入。");
      setPhase("error");
      return;
    }
    loadAbortRef.current?.abort();
    importAbortRef.current?.abort();
    const abort = new AbortController();
    importAbortRef.current = abort;
    setError(null);
    setPhase("importing");
    try {
      const fileKind = workspaceOriginFileKind(entry.origin);
      const prepared = await prepareAuthoringSource(sourceId, entry.map.name, fileKind, abort.signal);
      const compiled = prepared.compiled;
      if (abort.signal.aborted) return;
      let target: SaveTarget | NewDirectoryCugcSaveTarget | null = null;
      let expectedFingerprint: TargetFingerprint | null = null;
      if (entry.origin.kind === "source") {
        if (fileKind === "data") {
          target = newDirectoryCugcSaveTarget(parentDirectoryId(sourceId), cugcFileName(entry.map.name));
        } else if (!prepared.readOnlyReason && prepared.model) {
          target = existingCugcSaveTarget(sourceId);
          expectedFingerprint = await fingerprintSaveTarget(target, verifyCugcCandidate);
          if (abort.signal.aborted) return;
          assertCugcFingerprintMatchesPrepared(prepared, expectedFingerprint);
        }
      }
      if (!canReplace()) {
        settleCancelledReplacement();
        return;
      }
      if (await presentCompiled(compiled, {
        sourceId: entry.origin.kind === "source" ? sourceId : null,
        canReplace,
      }) !== "loaded") return;
      const session = createAuthoringSession(prepared, {
        target,
        expectedFingerprint,
        suggestedFileName: entry.map.name,
        acknowledged: fileKind === "cugc",
      });
      attachEditorModel(session, useEditorStore.getState().model);
      publishProjectSession(session);
      if (prepared.requiresFormatUpgrade && !prepared.readOnlyReason) {
        setAutoSaveNotice({ text: "旧版工程已升级为新格式，保存后生效。" });
      }
      void bindProjectRecovery(session, entry.map.name);
      adoptOrigin(writableSource(entry.origin));
      // An entry is keyed by the content hash of the file it was read from, so a
      // file that has changed since -- by the game, by another tool, or by a
      // generated preview this session has not written back yet -- compiles to a
      // key the entry does not carry. Replaced rather than added beside, or the
      // tab strip would grow a second entry for one file on every such open.
      if (compiled.importedMap.sceneKey !== entry.map.sceneKey) removeWorkspaceMap(entry.map.sceneKey);
      openWorkspaceMap({ map: compiled.importedMap, origin: entry.origin, openedAt: entry.openedAt });
    } catch (caught) {
      if (abort.signal.aborted || isAbortError(caught)) return;
      markWorkspaceUnavailable(entry.map.sceneKey);
      setError(messageFor(caught));
      setPhase("error");
    } finally {
      if (importAbortRef.current === abort) importAbortRef.current = null;
    }
  }, [
    adoptOrigin, bindProjectRecovery, confirmDiscardEdits, markWorkspaceUnavailable, openWorkspaceMap,
    prepareAuthoringSource, publishProjectSession,
    presentCompiled, removeWorkspaceMap, replacementCurrent, replacementState, setError, setPhase,
    settleCancelledReplacement,
  ]);

  /** Publish a user-selected, exact-slot draft Recovery as a still-Dirty session. */
  const restoreDraftRecovery = useCallback(async (offer: DraftRecoveryOffer): Promise<void> => {
    if (useViewerStore.getState().currentMap) return;
    const replacement = captureSceneReplacement(replacementState());
    if (!replacement) return;
    loadAbortRef.current?.abort();
    importAbortRef.current?.abort();
    const abort = new AbortController();
    importAbortRef.current = abort;
    setDraftRecoveryOffer((current) => current === offer ? null : current);
    setError(null);
    setPhase("importing");
    try {
      const prepared = await prepareCugcAuthoringBytes(
        offer.candidate,
        `${offer.entry.map.name}（Recovery）`,
        abort.signal,
      );
      const identity = prepared.cugcSourceIdentity;
      if (!identity
        || identity.projectId !== offer.fingerprint.projectId
        || identity.persistedRevision !== offer.fingerprint.persistedRevision
        || identity.commitId !== offer.fingerprint.commitId
        || identity.byteLength !== offer.fingerprint.byteLength
        || identity.sha256 !== offer.fingerprint.sha256
        || prepared.readOnlyReason
        || !prepared.model) {
        throw new Error("未保存项目的 Recovery 在完整校验时身份不一致或不可编辑。");
      }
      if (!replacementCurrent(replacement)) {
        settleCancelledReplacement();
        return;
      }
      if (await presentCompiled(prepared.compiled, {
        canReplace: () => replacementCurrent(replacement),
      }) !== "loaded") return;
      const session = createAuthoringSession(prepared, {
        target: offer.intendedTarget,
        expectedFingerprint: null,
        suggestedFileName: offer.entry.origin.kind === "draft"
          ? offer.entry.origin.fileName
          : offer.entry.map.name,
        acknowledged: false,
        lastSavedRevision: null,
        lastRecoveryRevision: offer.fingerprint.persistedRevision,
      });
      session.recoveryTarget = offer.recoveryTarget;
      session.recoveryFingerprint = offer.fingerprint;
      attachEditorModel(session, useEditorStore.getState().model);
      publishProjectSession(session);
      adoptOrigin(null);
      if (prepared.compiled.importedMap.sceneKey !== offer.entry.map.sceneKey) {
        removeWorkspaceMap(offer.entry.map.sceneKey);
      }
      openWorkspaceMap({
        map: prepared.compiled.importedMap,
        origin: offer.entry.origin,
        openedAt: offer.entry.openedAt,
      });
      setEditing(true);
    } catch (caught) {
      if (abort.signal.aborted || isAbortError(caught)) return;
      markWorkspaceUnavailable(offer.entry.map.sceneKey);
      setError(messageFor(caught));
      setPhase("error");
    } finally {
      if (importAbortRef.current === abort) importAbortRef.current = null;
    }
  }, [
    adoptOrigin, markWorkspaceUnavailable, openWorkspaceMap, presentCompiled, publishProjectSession,
    removeWorkspaceMap, replacementCurrent, replacementState, setEditing, setError, setPhase,
    settleCancelledReplacement,
  ]);

  /**
   * Pick the last session back up.
   *
   * The workspace list is persisted, so after a reload it says a map is open
   * while the viewport is empty -- which looks like the app has lost it. It has
   * not: an entry is re-read from its file on activation, and this does that
   * activation for the map that was on screen.
   *
   * The permission is the whole reason it is not simply unconditional.
   * `requestPermission` refuses to run without a user gesture, so a boot that
   * asked would be turned down by the browser rather than answered by anyone:
   * with the grant still standing the map comes straight back, and without it
   * the prompt in the viewport offers the click that can ask for it.
   */
  useEffect(() => {
    if (!booted || restoreTriedRef.current) return;
    restoreTriedRef.current = true;
    const { maps, lastActiveSceneKey } = useWorkspaceStore.getState();
    // Browser `File` objects selected through a mobile input are deliberately
    // not persisted. Their tab metadata may survive, but reload cannot recreate
    // the read grant, so say that immediately instead of offering a fake restore.
    for (const ephemeral of maps.filter((current) => current.origin.kind === "mobile")) {
      markWorkspaceUnavailable(ephemeral.map.sceneKey);
    }
    const entry = maps.find((current) => current.map.sceneKey === lastActiveSceneKey);
    for (const staleDraft of maps.filter((current) => current.origin.kind === "draft" && current !== entry)) {
      markWorkspaceUnavailable(staleDraft.map.sceneKey);
    }
    if (entry?.origin.kind === "draft") {
      const projectId = workspaceDraftProjectId(entry.origin);
      const directoryId = entry.origin.directoryId;
      if (!projectId || !directoryId) {
        markWorkspaceUnavailable(entry.map.sceneKey);
        return;
      }
      let intendedTarget: NewDirectoryCugcSaveTarget;
      try {
        intendedTarget = newDirectoryCugcSaveTarget(directoryId, entry.origin.fileName);
      } catch {
        markWorkspaceUnavailable(entry.map.sceneKey);
        return;
      }
      void (async () => {
        const discovered = await discoverOpfsRecoverySaveTarget(projectId, intendedTarget.identity, {
          verifier: verifyCugcCandidate,
        });
        const workspace = useWorkspaceStore.getState();
        if (useViewerStore.getState().currentMap
          || workspace.lastActiveSceneKey !== entry.map.sceneKey) return;
        if (discovered.status !== "available"
          || !discovered.target
          || !discovered.candidate
          || !discovered.fingerprint) {
          markWorkspaceUnavailable(entry.map.sceneKey);
          return;
        }
        setDraftRecoveryOffer({
          entry,
          intendedTarget,
          recoveryTarget: discovered.target,
          candidate: discovered.candidate,
          fingerprint: discovered.fingerprint,
        });
      })().catch(() => markWorkspaceUnavailable(entry.map.sceneKey));
      return;
    }
    if (!entry || entry.unavailable || entry.origin.kind !== "source") return;
    const sourceId = entry.origin.sourceId;
    void (async () => {
      if (await readAllowed(sourceId)) void activateWorkspaceMap(entry);
      else setRestorable(entry);
    })();
  }, [activateWorkspaceMap, booted, markWorkspaceUnavailable]);

  const clearScene = useCallback(() => {
    generationRef.current += 1;
    loadAbortRef.current?.abort();
    importAbortRef.current?.abort();
    // Closing a map is also leaving a view behind, and reopening it later is
    // the same request as switching back to it.
    rememberCameraView();
    controllerRef.current?.clear();
    sourceBytesRef.current = null;
    originRef.current = null;
    publishProjectSession(null);
    setAutoSaveNotice(null);
    setCanOverwrite(false);
    markGenerated(false);
    useEditorStore.getState().endSession();
    useClipboardStore.getState().endPaste();
    setCurrentMap(null);
    setSelectedActor(null);
    setNavmeshAvailable(false);
    setCurrentMapSettings(null);
    setLastActiveScene(null);
    setPhase("source-ready");
  }, [rememberCameraView, markGenerated, publishProjectSession, setCurrentMap, setLastActiveScene, setPhase, setSelectedActor]);

  const closeWorkspaceEntry = useCallback(async (entry: WorkspaceMapEntry): Promise<void> => {
    const activeStage = prefabEditSessionRef.current;
    if (activeStage) {
      setError(prefabStageBlockingMessage(activeStage, "关闭地图"));
      return;
    }
    const wasActive = useViewerStore.getState().currentMap?.sceneKey === entry.map.sceneKey;
    const replacement = wasActive ? captureSceneReplacement(replacementState()) : null;
    if (wasActive && !replacement) return;
    if (wasActive && !await confirmDiscardEdits()) return;
    if (replacement && !replacementCurrent(replacement)) return;
    // Read after the question, not before it: the dialog is on screen for as
    // long as the user takes to answer, and a map can be opened or closed
    // behind it.
    const entries = useWorkspaceStore.getState().maps;
    const successorKey = wasActive ? nextActiveAfterClose(entries, entry.map.sceneKey) : null;
    if (!wasActive) {
      removeWorkspaceMap(entry.map.sceneKey);
      if (entry.origin.kind === "mobile") releaseMobileMapFile(entry.origin.sourceId);
      return;
    }
    if (!replacement) return;
    const successor = useWorkspaceStore.getState().maps.find((current) => current.map.sceneKey === successorKey);
    if (successor) {
      // Activate first: if the outgoing session changes while the successor is
      // loading, its tab must remain available with the scene we preserved.
      await activateWorkspaceMap(successor, replacement);
      if (useViewerStore.getState().currentMap?.sceneKey !== entry.map.sceneKey) {
        removeWorkspaceMap(entry.map.sceneKey);
        if (entry.origin.kind === "mobile") releaseMobileMapFile(entry.origin.sourceId);
      }
    } else {
      removeWorkspaceMap(entry.map.sceneKey);
      clearScene();
      if (entry.origin.kind === "mobile") releaseMobileMapFile(entry.origin.sourceId);
    }
  }, [
    activateWorkspaceMap, clearScene, confirmDiscardEdits, removeWorkspaceMap,
    replacementCurrent, replacementState,
  ]);

  const cancelActiveLoad = useCallback(() => {
    generationRef.current += 1;
    importAbortRef.current?.abort();
    loadAbortRef.current?.abort();
    setError(null);
    setPhase(useViewerStore.getState().currentMap ? "ready" : "source-ready");
  }, [setError, setPhase]);

  /**
   * Show a file that has just been written, and hand the session over to it.
   *
   * The shared tail of generator writes that intentionally replace the open
   * scene. Reading the bytes back is not belt and braces: an append changes the
   * record layout outside the live edit model, so the only honest baseline is
   * the file that now exists, and compiling it is also the strongest check the
   * bytes are readable. Ordinary edit saves stay on their cumulative plan and
   * publish a checkpoint without coming through here.
   *
   * `replaced` is the scene key of a workspace entry the write has invalidated:
   * the map that was overwritten, whose content hash has just moved. A write
   * that landed *beside* it passes null, because that entry still describes a
   * real file and keeps its tab.
   */
  const adoptWrittenFile = useCallback(async (
    origin: MapOrigin,
    bytes: Uint8Array,
    displayName: string,
    options: { keepCamera?: boolean; replaced?: string | null; canReplace?: () => boolean } = {},
  ): Promise<boolean> => {
    setPhase("importing");
    const compiled = await compileMapFile(bytes.slice().buffer, displayName);
    if (options.canReplace && !options.canReplace()) {
      settleCancelledReplacement();
      return false;
    }
    if (await presentCompiled(compiled, {
      keepCamera: options.keepCamera,
      sourceId: origin.sourceId,
      canReplace: options.canReplace,
    }) !== "loaded") return false;
    adoptOrigin(origin);
    if (options.replaced && options.replaced !== compiled.importedMap.sceneKey) removeWorkspaceMap(options.replaced);
    openWorkspaceMap({
      map: compiled.importedMap,
      origin: { kind: "source", sourceId: origin.sourceId, relativePath: origin.relativePath },
      openedAt: Date.now(),
    });
    return true;
  }, [adoptOrigin, openWorkspaceMap, presentCompiled, removeWorkspaceMap, setPhase, settleCancelledReplacement]);

  /**
   * The bytes an append is spliced into: the open map as it stands on screen.
   *
   * Pending edits are written into them first rather than dropped. Appending
   * starts a fresh edit session over the file it produces, so a placement made a
   * minute ago and not yet saved would otherwise be silently gone -- and "追加到
   * 当前地图" can only sensibly mean the map the user is looking at.
  */
  const appendBaseBytes = useCallback(async (source: Uint8Array): Promise<ArrayBuffer> => {
    const session = projectSessionRef.current;
    if (session?.readOnlyReason) {
      throw new Error(`项目为只读，不能追加生成内容或导出当前场景：${session.readOnlyReason}`);
    }
    const model = useEditorStore.getState().model;
    if (!model) return source.slice().buffer;
    // A checkpoint save marks the live content revision clean without swapping
    // this old source baseline. Its cumulative plan is still what turns that
    // baseline into the map on screen, so `dirty` cannot decide whether to apply it.
    const livePlan = model.plan(useViewerStore.getState().itemCatalog?.itemParams);
    const editorWritten = await editMapFile(
      source.slice().buffer,
      livePlan,
    );
    const domainPlan = session?.model
      ? projectDomainExportPlan(
          session.model,
          model,
          livePlan.links ?? { pairs: [], groups: [] },
          session.actorProjection,
        )
      : null;
    if (!domainPlan) return Uint8Array.from(editorWritten.bytes).buffer;
    const domainWritten = await editMapFile(Uint8Array.from(editorWritten.bytes).buffer, domainPlan);
    return Uint8Array.from(domainWritten.bytes).buffer;
  }, []);

  /**
   * Run a generator: write a `.data` file, then put it somewhere.
   *
   * The bytes are written by the same protected worker that reads maps, and the
   * result is a normal map file from that point on -- "preview" just feeds it
   * back through the ordinary compile path.
   *
   * A new map is written with the panel's map settings; an append inherits
   * everything from the file it is spliced into, and -- unlike a new map -- has
   * a file of its own to go back to. That is what the three actions are:
   * `overwrite` writes it back over that file, exactly as 保存 does for an edit;
   * `save` puts it in a new file beside it and opens that instead; `preview`
   * writes nothing and leaves the choice for later, which is why the scene it
   * leaves behind keeps the map's identity and is marked unsaved rather than
   * being cast adrift with no file to be saved to.
   *
   * Shared by every generator, because none of this is about what was
   * generated: `batch` is one packed batch or several, which is how the model
   * tool mixes compact grid records with scaled ones in a single file.
   */
  const runGenerator = useCallback(async (
    submission: { batch: ActorBatch | ActorBatch[]; target: BuildTarget; action: GeneratorAction },
    close: () => void,
  ): Promise<void> => {
    const appending = submission.target === "append";
    const blankPreview = !appending && submission.action === "preview";
    const appendSession = projectSessionRef.current;
    if (appending && appendSession?.readOnlyReason) {
      setError(`项目为只读，不能追加生成内容或导出当前场景：${appendSession.readOnlyReason}`);
      return;
    }
    // A generator export is named before it is built, and the picker only opens
    // while the click that asked for it is still a live gesture: choose the
    // destination here, ahead of the writer mutex and the build.
    const earlyShown = useViewerStore.getState().currentMap;
    const exportTarget = submission.action === "preview"
      ? null
      : await pickSaveFileTarget(appending && earlyShown
        ? copyFileNameFor(earlyShown, effectiveSettingsRef.current)
        : mapFileName(useMapSettingsStore.getState().settings, new Date()));
    if (submission.action !== "preview" && !exportTarget) return;
    // Capture the exact scene the confirmation is about. If anything changes
    // while the prompt is open or while this run waits for a writer, the result
    // must not silently broaden that earlier approval to include the new work.
    if (blankPreview) await waitForMapWrites();
    const approvedReplacement = blankPreview ? captureSceneReplacement(replacementState()) : null;
    if (blankPreview && !approvedReplacement) return;
    // Only a preview of a new map discards the outgoing content. An append
    // carries it into the generated file, but still needs the same checkpoint
    // so edits made while the worker runs cannot be replaced afterwards.
    if (blankPreview && !await confirmDiscardEdits()) return;

    // Autosave deliberately leaves the viewer in `ready`, so phase alone is
    // not a write lock. Wait for any older snapshot, then claim the same mutex
    // saves use before taking references that the generator will write/reload.
    while (saveInFlightRef.current) await saveSettledRef.current;
    saveInFlightRef.current = true;
    let settleWrite = (): void => undefined;
    const writeSettled = new Promise<void>((resolve) => { settleWrite = resolve; });
    saveSettledRef.current = writeSettled;
    try {
      const source = sourceBytesRef.current;
      const shown = useViewerStore.getState().currentMap;
      if (appending && (!source || !shown)) {
        setError("当前没有已打开的地图可供追加，请改为新建空白地图。");
        return;
      }
      const map = useMapSettingsStore.getState().settings;
      const nameProblem = mapNameError(map.mapName);
      // A new map is named from the panel; an append is named by the file it goes
      // into, which already exists and already has a name the game accepts.
      if (!appending && nameProblem) {
        setError(`${nameProblem}（右上角「地图设置」）。`);
        return;
      }
      const replacement = approvedReplacement ?? (appending ? captureSceneReplacement(replacementState()) : null);
      if ((blankPreview || appending) && !replacement) return;
      const canReplace = replacement
        ? (): boolean => replacementCurrent(replacement)
        : undefined;
      if (canReplace && !canReplace()) return;
      const origin = appending ? originRef.current : null;
      setError(null);
      setPhase("exporting-data");
      const written = await buildMapFile(
        submission.batch,
        appending
          // The worker transfers what it gets, so it receives a copy and the
          // open map stays exportable.
          ? {
            sourceBytes: await appendBaseBytes(source as Uint8Array),
            itemParams: useViewerStore.getState().itemCatalog?.itemParams,
          }
          : {
            blankOptions: {
              gameMode: map.gameMode,
              mapSize: map.mapSize,
              // The payload name is the constant the game itself writes; the
              // player-visible name rides on the file name below.
              mapName: PAYLOAD_MAP_NAME,
              skyLevelNameIndex: map.skyLevelNameIndex,
              groundNameIndex: map.groundNameIndex,
            },
            // A batch names only an ItemID per actor, so the floats a record
            // has to carry after its dye are looked up rather than carried.
            itemParams: useViewerStore.getState().itemCatalog?.itemParams,
          },
      );
      // Both targets are named the way the game names its own saves. An append
      // that goes back into its own file keeps that file's name instead: the
      // name is the file, so renaming it here would be a rename nobody asked
      // for, and 保存 does not rename either.
      const fileName = mapFileName(map, new Date());

      setPhase("importing");
      // Preview under the name the save would have used, so the viewer, the
      // settings panel and the file on disk all agree on what this map is
      // called -- except an append, which is still the map it was appended to.
      const compiled = await compileMapFile(
        written.bytes.slice().buffer,
        appending ? exportStem((shown as ImportedMap).name) : fileName.replace(/\.data$/i, ""),
      );
      if (submission.action !== "preview" && exportTarget) {
        // Generator bytes are an explicit game export. They never replace a
        // `.cugc` container and never turn an imported `.data` file into the
        // project's save target; the picker/download owns only this copy.
        await exportTarget.write(written.bytes);
        setAutoSaveNotice({ text: "已导出游戏 .data；项目保存状态未改变。" });
        setPhase("export-ready");
        // Back to whichever idle state is true: a generator can run with no
        // scene open, and "ready" would claim one is.
        window.setTimeout(() => {
          if (useViewerStore.getState().phase !== "export-ready") return;
          setPhase(useViewerStore.getState().currentMap ? "ready" : "source-ready");
        }, 1200);
        close();
        return;
      }
      if (canReplace && !canReplace()) {
        settleCancelledReplacement();
        return;
      }
      // An append is the same map with more in it, so the camera stays where it
      // was standing; a new map is a new place and gets framed.
      if (await presentCompiled(compiled, {
        keepCamera: appending,
        sourceId: origin?.sourceId,
        canReplace,
      }) !== "loaded") return;
      // A generated preview is not a replayable Project command. Keeping the
      // outgoing ProjectModel/target here would pair new scene bytes with the
      // old baseline and could export old Object/Prefab state into this map.
      // It is therefore an explicit export-only session until another project
      // is opened; Ctrl+S/autosave have no target to write through.
      publishProjectSession(null);
      adoptOrigin(null);
      markGenerated(true);
      close();
    } catch (caught) {
      if (isAbortError(caught)) {
        settleCancelledReplacement();
        return;
      }
      setError(messageFor(caught));
      setPhase("error");
    } finally {
      saveInFlightRef.current = false;
      if (saveSettledRef.current === writeSettled) saveSettledRef.current = null;
      settleWrite();
    }
  }, [
    adoptOrigin, appendBaseBytes, confirmDiscardEdits, markGenerated,
    presentCompiled, publishProjectSession, replacementCurrent,
    replacementState, setError, setPhase, settleCancelledReplacement,
  ]);

  const runImageTool = useCallback(
    (submission: ImageToMapSubmission): Promise<void> => runGenerator(submission, () => setImageToolOpen(false)),
    [runGenerator],
  );

  const runModelTool = useCallback(
    (submission: ModelToMapSubmission): Promise<void> =>
      runGenerator({ ...submission, batch: submission.batches }, () => setModelToolOpen(false)),
    [runGenerator],
  );

  /**
   * Edit the map settings, and stage the change against the open map.
   *
   * With a map open, what a field change means is not "remember this" but "the
   * file should say this": the difference against the map's own header is
   * handed to the model whole, joins the same pending edit the blocks are in,
   * and is written by the same save. Nothing is written from the dialog itself.
   *
   * The name goes to the template either way, because that is the only thing it
   * can name -- see `effectiveMapSettings`. With nothing open, so does the rest.
   */
  const editMapSettings = useCallback((patch: Partial<MapSettings>) => {
    if (prefabEditSessionRef.current) return;
    if (projectSessionRef.current?.readOnlyReason) return;
    if (useEditorStore.getState().editJobActive) return;
    const original = currentMapSettings;
    if (!original) {
      patchMapSettings(patch);
      return;
    }
    if (patch.mapName !== undefined) patchMapSettings({ mapName: patch.mapName });
    const next = { ...effectiveMapSettings, ...patch };
    useEditorStore.getState().mutate((model) => model.setHeader(headerPatchFor(next, original)));
  }, [currentMapSettings, effectiveMapSettings, patchMapSettings]);

  /**
   * Put the settings back the way they were found.
   *
   * The open map's own header, which means dropping what is staged; or, with
   * nothing open, the defaults a fresh install starts from. One button for
   * both, because in both cases it is the same question -- what did this say
   * before I started? -- and in neither is it "apply", which is now what saving
   * the map is.
   */
  const resetMapSettings = useCallback(() => {
    if (prefabEditSessionRef.current) return;
    if (projectSessionRef.current?.readOnlyReason) return;
    if (useEditorStore.getState().editJobActive) return;
    if (currentMapSettings) {
      useEditorStore.getState().mutate((model) => model.setHeader({}));
      patchMapSettings({ mapName: currentMapSettings.mapName });
      return;
    }
    useMapSettingsStore.getState().reset();
  }, [currentMapSettings, patchMapSettings]);

  /* ------------------------------------------------------------------ *
   * Editing
   * ------------------------------------------------------------------ */

  /**
   * Push contiguous editor patches into the stable scene instance slots.
   *
   * Streamed jobs publish faster than React can commit. Subscribing to their
   * render token through a hook makes useSyncExternalStore repeatedly schedule
   * passive consistency updates. Keep that hot path imperative and coalesce it
   * to one overlay sync per animation frame instead.
   */
  useEffect(() => {
    let frame = 0;
    const sync = (): void => {
      frame = 0;
      const controller = controllerRef.current;
      if (!controller) return;
      const editor = useEditorStore.getState();
      controller.setEditJobActive(editor.editJobActive);
      const model = editor.model;
      if (!model) {
        controller.clearEditOverlay();
        controller.setEditSelection([]);
        controller.setEditLinks([]);
        return;
      }

      const delta = editor.takeRenderDelta();
      // Resolved every sync rather than only when the hidden set changes: a
      // hidden Prefab instance can gain members when its definition refreshes.
      const temporaryHidden = resolveTemporaryHidden(model, useTemporaryVisibilityStore.getState().hiddenFor(model));
      controller.setTemporaryHiddenIds(temporaryHidden);
      const incremental = controller.applyEditDelta(delta);
      if (!incremental) {
        const reset = controller.resetEditOverlay(
          model.editSessionId,
          model.revisions,
          model.overlayActors(),
          model.hiddenSourceIndices(),
          temporaryHidden,
        );
        if (!reset) return;
      }

      const selection = model.selection;
      const changedIds = new Set(delta?.actors.map((change) => change.id) ?? []);
      const selectionAffected = !incremental
        || delta?.selection !== null
        || selection.some((id) => changedIds.has(id));
      if (selectionAffected) {
        controller.setEditSelection(selection, selection.map((id) => {
          const actor = model.actor(id);
          if (!actor) return null;
          const transform = model.persistentTransformOf(actor);
          if (transform.mode === 1 || (transform.mode === 2 && !transform.scale.includes(0))) return null;
          return transform === actor.transform ? actor : { ...actor, transform };
        }), selection.flatMap((id) => {
          const actor = model.actor(id);
          return actor ? [actorCell(model.persistentTransformOf(actor))] : [];
        }));
      }

      const links = model.links;
      const linksAffected = !incremental
        || delta?.links !== null
        || (changedIds.size > 0 && links.some((link) =>
          linkMembers(link).some((id) => changedIds.has(id))));
      if (linksAffected) controller.setEditLinks(links);
    };
    const schedule = (): void => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(sync);
    };
    const unsubscribe = useEditorStore.subscribe((state, previous) => {
      if (state.editJobActive !== previous.editJobActive) {
        controllerRef.current?.setEditJobActive(state.editJobActive);
      }
      if (editorRenderStateChanged(state, previous)) schedule();
    });
    const unsubscribeVisibility = useTemporaryVisibilityStore.subscribe((state, previous) => {
      if (state.revision !== previous.revision) schedule();
    });
    schedule();
    return () => {
      unsubscribe();
      unsubscribeVisibility();
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, [editModel]);

  useEffect(() => {
    const stage = prefabEditSessionRef.current;
    controllerRef.current?.setEditing(stage ? true : editing, activeEditGrid);
  }, [activeEditGrid, editing, prefabEditSession]);
  // The panel describes one interaction mode and one map. Do not carry its old
  // coordinates or controls across either boundary.
  useEffect(() => { closeEditMenu(); }, [editing, currentMap?.sceneKey, closeEditMenu]);
  // G captures one model and one selection. A scene swap or leaving edit mode
  // invalidates that snapshot even if a record with the same numeric id exists.
  useEffect(() => {
    setSelectionParametersSession(null);
    setTowerModuleSettingsSession(null);
    setMapOptimizationKind(null);
  }, [editModel]);
  useEffect(() => {
    if (!editing) {
      setSelectionParametersSession(null);
      setTowerModuleSettingsSession(null);
    }
  }, [editing]);
  useEffect(() => {
    if (effectiveMapSettings.gameMode !== 21) setTowerModuleSettingsSession(null);
  }, [effectiveMapSettings.gameMode]);
  const buildXValue = clampBuildPlaneValue(buildX, activeEditGrid, 0);
  const buildZValue = clampBuildPlaneValue(buildHeight, activeEditGrid, 2);
  useEffect(() => {
    controllerRef.current?.setBuildPlanes(buildXValue, buildZValue);
  }, [buildXValue, buildZValue]);
  /**
   * Where the region box stands.
   *
   * This is the authoritative copy: the viewport draws it, and a handle drag
   * proposes a new one through `onEditCommit` rather than keeping its own. The
   * one exception is the drag itself, which the controller refuses to have
   * overwritten while a face is being held -- see `SceneController.setRegionBox`.
   */
  useEffect(() => {
    controllerRef.current?.setRegionBox(editing && !pendingPrefabPlacement ? regionBox : null, regionFace);
  }, [editing, pendingPrefabPlacement, regionBox, regionFace]);
  // Pasting drops blocks whatever tool is armed, so it reads as adding while it
  // is up: green outline, ghost visible, and the cell against the hit face.
  useEffect(() => {
    const prefabTone: HoverTone = !prefabPlacementPlan
      ? "add"
      : !prefabPlacementPlan.valid
        ? "remove"
        : prefabPlacementPlan.warnings.length > 0 ? "paint" : "add";
    controllerRef.current?.setHoverTone(
      pendingPrefabPlacement ? prefabTone : pasting ? "add" : TOOL_TONES[editTool],
    );
  }, [editTool, pasting, pendingPrefabPlacement, prefabPlacementPlan]);
  /**
   * What a held drag means.
   *
   * The renderer has no idea what a tool is, so the policy is worked out here
   * and pushed at it: a pending paste owns the click outright, while selection
   * picks or moves an already-selected group. Region selection is not another
   * mode here; holding the middle button temporarily owns that gesture in the
   * controller.
   */
  useEffect(() => {
    const mode: EditDragMode = pasting || pendingPrefabPlacement !== null
      || pendingPair !== null || connecting !== null
      ? "single"
      : editTool === "select" || editTool === "transform" ? "select" : "stroke";
    controllerRef.current?.setDragMode(mode);
  }, [connecting, editTool, pasting, pendingPair, pendingPrefabPlacement]);

  /**
   * Where the transformer stands.
   *
   * At the selection's own centre, which is also what a turn and a scale work
   * about -- so the handles are on the thing they act on rather than off at an
   * origin nobody chose. Only while its tool is armed: three sets of handles
   * standing over every selection would be furniture in the way of the four
   * tools that do not use them.
   *
   * The centre comes out of the model in Unreal centimetres, because that is
   * what an actor's transform is stored in, and crosses into the scene's metres
   * here -- the renderer draws in metres and has no idea the file exists.
   */
  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    const active = editing && editTool === "transform" && !pasting && !pendingPrefabPlacement;
    const pivot = active && editModel
      ? editModel.pivotLocationOf(transformSelectionActors.map((actor) => actor.id))
      : null;
    controller.setTransformGizmo(
      pivot ? ueLocationToScene(pivot) : null,
      transformMode,
      selectedTransformCapabilities,
    );
  }, [
    editing, editTool, editModel, editRevision, pasting, pendingPrefabPlacement, transformMode,
    selectedTransformCapabilities, transformSelectionActors,
  ]);

  useEffect(() => {
    const forced = {
      ...(selectedModes.has(1) ? { translate: 1, rotate: 90 } : {}),
    };
    controllerRef.current?.setTransformSnap(transformSnap, transformSnapping, forced);
  }, [transformSnap, transformSnapping, selectedModes]);

  /**
   * A transformer handle let go of.
   *
   * The controller reports in the scene's axes because that is what the pointer
   * produced; each of the three crosses into the file's own terms here. A move
   * is a basis change away from centimetres, a scale is the same two axes
   * traded that every other scale in the editor goes through, and a turn is
   * built back into a quaternion for `spin` to compose with what the actor
   * already carries.
   */
  const handleTransformCommit = useCallback((change: TransformChange) => {
    if (projectSessionRef.current?.readOnlyReason) return;
    const editor = useEditorStore.getState();
    const model = editor.model;
    if (!model) return;
    const selection = model.selection;
    if (selection.length === 0) return;
    const prefabInstanceId = projectedSelectionOwnerId(model, selection);
    if (prefabInstanceId) {
      transformPrefabInstanceRef.current(prefabInstanceId, prefabOperationForTransformChange(change));
      return;
    }
    if (change.kind === "translate") {
      editor.mutate((current) => current.nudge(selection, sceneToUeLocation(change.delta)));
      return;
    }
    if (change.kind === "rotate") {
      editor.mutate((current) => current.spin(selection, quaternionFromAxisAngle(change.axis, change.angle)));
      return;
    }
    editor.mutate((current) => current.rescale(selection, swapScaleAxes(change.factor)));
  }, []);
  // Leaving edit mode drops the selection outline with it: a highlighted block
  // you can no longer act on is furniture.
  useEffect(() => {
    if (editing) return;
    useEditorStore.getState().mutate((model) => model.clearSelection());
    useClipboardStore.getState().endPaste();
  }, [editing]);

  /**
   * The preview of what the next click would write.
   *
   * Rebuilt from the same encoder the overlay uses, so a ghost is the real
   * item's real geometry -- a slope previews as a slope -- rather than a box
   * that turns out to be the wrong shape once placed. A pending paste previews
   * the same way, up to the point where rebuilding the batch per cell crossed
   * would cost more than the preview is worth.
   */
  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    if (!editing) {
      controller.setGhost(null);
      return;
    }
    if (pendingPrefabPlacement) {
      const previewActors = prefabPlacementPlan
        ? placementGhostActorsOrNull(prefabPlacementPlan.ghostActors)
        : null;
      if (!prefabPlacementPlan || !previewActors?.length) {
        prefabGhostCacheRef.current = null;
        controller.setGhost(null);
        return;
      }
      let cached = prefabGhostCacheRef.current;
      if (!cached || cached.actors !== previewActors) {
        cached = {
          actors: previewActors,
          artifact: encodeOverlay(previewActors),
        };
        prefabGhostCacheRef.current = cached;
      }
      const sceneOffset = ueLocationToScene(prefabPlacementPlan.ghostTranslation);
      controller.setGhost(
        cached.artifact,
        prefabPlacementPlan.actorCount,
        prefabPlacementPlan.valid,
        sceneOffset,
      );
      return;
    }
    prefabGhostCacheRef.current = null;
    if (pasteStamp) {
      const previewActors = placementGhostActorsOrNull(pasteStamp.actors);
      controller.setGhost(editHover && previewActors
        ? encodeOverlay(stampPlacements(pasteStamp, stampAnchor(pasteStamp, editHover.cell))
          .map((actor, index) => ({ ...actor, id: -1 - index })))
        : null);
      return;
    }
    if (editTool !== "place") {
      controller.setGhost(null);
      return;
    }
    const stroke = editDrag?.kind === "stroke" ? editDrag : null;
    const previewCenter = stroke?.cell ?? editHover?.cell ?? null;
    const previewAxis = stroke?.planeAxis ?? editHover?.planeAxis ?? null;
    const previewUpperBound = activeBrush ? brushFootprintCellUpperBound(activeBrush) : 0;
    const canExpandPreview = previewUpperBound <= MAX_DETAILED_BRUSH_PREVIEW_CELLS;
    const previewCells = canExpandPreview && previewCenter && previewAxis !== null && editModel && activeBrush
      ? placementBrushCellsForAnchors(
        [previewCenter],
        previewAxis,
        activeBrush,
        editModel.bounds,
        editFillMode === "shell" ? "shell" : "solid",
      )
      : [];
    const strokeTargetValid = stroke && previewCenter && editModel
      ? withinGrid(previewCenter, editModel.bounds)
      : null;
    const preview = editModel && canExpandPreview ? placementBrushPreviewActors({
        cells: previewCells,
        itemId: editItemId,
        rotationIndex: editRotation,
        color: editColor,
        pendingPair,
        pairConstrained: brushConstrained,
        policy: placeBrushPolicy,
        model: editModel,
        itemParams: itemCatalog?.itemParams,
        transformModeFor: (itemId) => itemCatalog?.byId.get(itemId)?.transformMode ?? 1,
      })
      : { actors: [], persistentCount: 0, targetValid: Boolean(previewCenter && editModel && withinGrid(previewCenter, editModel.bounds)) };
    const ghostActors = placementGhostActorsOrNull(preview.actors);
    // Broad brushes deliberately omit Actor ghosts. Their aggregate extent and
    // eventual commit still cover the requested footprint.
    controller.setGhost(
      ghostActors?.length ? encodeOverlay(ghostActors) : null,
      preview.persistentCount,
      stroke ? strokeTargetValid === true && preview.targetValid : null,
    );
  }, [editing, editTool, editHover, editDrag, editItemId, editColor, editRotation, editModel, editRevision, pasteStamp, pendingPair, pendingPrefabPlacement, prefabPlacementPlan, itemCatalog, activeBrush, editFillMode, placeBrushPolicy, brushConstrained]);
  /**
   * Where a paste would land.
   *
   * The same outline a dragged region uses, which is safe because the two can
   * never be on screen together -- a pending paste takes the drag away from the
   * tools entirely. The cleanup is what puts it away again, whether the paste
   * was committed, cancelled or simply left behind by closing the map.
   */
  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller || !pasteStamp) return;
    controller.setRegionOutline(editing && editHover
      ? stampBox(pasteStamp, stampAnchor(pasteStamp, editHover.cell))
      : null);
    return () => controller.setRegionOutline(null);
  }, [editing, editHover, pasteStamp]);

  /** The exact footprint, including the missing corners of a circular brush. */
  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    const stroke = editDrag?.kind === "stroke" ? editDrag : null;
    if (!editing || pasteStamp || !editModel) {
      controller.setBrushOutline(null);
      return;
    }
    if (pendingPrefabPlacement) {
      if (!prefabPlacementPlan) {
        controller.setBrushOutline(null);
      } else if (
        prefabPlacementPlan.footprintDetailed
        && prefabPlacementPlan.footprintCells.length > 0
        && prefabPlacementPlan.footprintCells.length <= MAX_DETAILED_BRUSH_PREVIEW_CELLS
        && prefabPlacementPlan.allVisibleActorsCompact
      ) {
        controller.setBrushOutline(prefabPlacementPlan.footprintCells, prefabPlacementPlan.valid);
      } else {
        controller.setBrushBounds(prefabPlacementPlan.cellBounds, prefabPlacementPlan.valid);
      }
      return () => controller.setBrushOutline(null);
    }
    if ((!editHover && !stroke) || !activeBrushTool || !activeBrush) {
      controller.setBrushOutline(null);
      return;
    }
    const center = stroke?.cell
      ?? (activeBrushTool === "place" ? editHover!.cell : editHover!.hitCell);
    const axis = stroke?.planeAxis ?? editHover!.planeAxis;
    // A point paint/erase hit acts on the whole Actor, whose bounds the scene
    // already knows. Larger footprints keep their cells beside those bounds.
    const exactActorOnly = !stroke
      && activeBrushTool !== "place"
      && activeBrush.shape === "point"
      && editHover?.id != null;
    const aggregatePreview = !exactActorOnly
      && brushFootprintCellUpperBound(activeBrush) > MAX_DETAILED_BRUSH_PREVIEW_CELLS;
    if (aggregatePreview) {
      const bounds = activeBrushTool === "place"
        ? placementBrushCellBounds(center, axis, activeBrush, editModel.bounds)
        : brushCellBounds(center, axis, activeBrush, editModel.bounds);
      const targetValid = stroke && activeBrushTool === "place" ? bounds !== null : null;
      if (activeBrush.shape === "circle") {
        controller.setRoundBrushOutline(center, axis, activeBrush.dimension, activeBrush.size, bounds, targetValid);
      } else {
        controller.setBrushBounds(bounds, targetValid);
      }
      return () => controller.setBrushOutline(null);
    }
    const outlineCells = exactActorOnly
      ? null
      : activeBrushTool === "place"
        ? placementBrushCellsForAnchors(
          [center],
          axis,
          activeBrush,
          editModel.bounds,
          editFillMode === "shell" ? "shell" : "solid",
        )
        : brushCellsForAnchors([center], axis, activeBrush, editModel.bounds);
    controller.setBrushOutline(
      outlineCells,
      stroke && activeBrushTool === "place" ? Boolean(outlineCells?.length) : null,
    );
    return () => controller.setBrushOutline(null);
  }, [editing, pasteStamp, editHover, editModel, editDrag, pendingPrefabPlacement, prefabPlacementPlan, activeBrushTool, activeBrush, editFillMode]);

  const handleEditHover = useCallback((hit: EditHit | null) => {
    useEditorStore.getState().setHover(hit === null ? null : {
      cell: hit.cell,
      hitCell: hit.hitCell,
      id: hit.id,
      onSurface: hit.onSurface,
      planeAxis: hit.planeAxis,
    });
  }, []);

  /**
   * The drag in progress, for the readout -- and for the undo stack.
   *
   * A stroke reports itself the moment the button goes down so that everything
   * it goes on to do collapses into one undoable step: thirty blocks dragged
   * out in one sweep is one gesture, and taking it back should be one press.
   */
  const endStrokeGroup = useCallback(() => {
    const editor = useEditorStore.getState();
    if (!strokeGroupRef.current) return;
    strokeGroupRef.current = false;
    editor.mutate((model) => model.endGroup());
    brushStrokeRef.current = null;
    if (editor.drag?.kind === "stroke") editor.setDrag(null);
  }, []);

  useEffect(() => {
    const onCancel = (): void => endStrokeGroup();
    const onVisibility = (): void => {
      if (document.visibilityState === "hidden") endStrokeGroup();
    };
    window.addEventListener("blur", onCancel);
    window.addEventListener("pointercancel", onCancel);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", onCancel);
      window.removeEventListener("pointercancel", onCancel);
      document.removeEventListener("visibilitychange", onVisibility);
      endStrokeGroup();
    };
  }, [endStrokeGroup]);

  const handleEditDrag = useCallback((drag: EditDrag | null) => {
    const editor = useEditorStore.getState();
    if (projectSessionRef.current?.readOnlyReason) {
      if (drag === null) editor.setDrag(null);
      return;
    }
    // A job may begin while the first point is waiting. Its controller-side
    // cancellation must still clear the mirrored store state.
    if (editor.editJobActive && drag !== null) return;
    if (drag?.kind === "region" && drag.awaitingSecondPoint) setEditMenu(null);
    if (drag?.kind === "stroke" && !strokeGroupRef.current) {
      strokeGroupRef.current = true;
      const label = editor.tool === "erase" ? "删除" : editor.tool === "paint" ? "涂装" : "放置";
      editor.mutate((model) => model.beginGroup(label));
    } else if (drag?.kind !== "stroke" && strokeGroupRef.current) {
      strokeGroupRef.current = false;
      editor.mutate((model) => model.endGroup());
      brushStrokeRef.current = null;
    }
    editor.setDrag(drag);
  }, []);

  /**
   * One click, interpreted by whichever tool is armed.
   *
   * Read from the store rather than closed over, because this is handed to the
   * renderer once and then called from its animation loop: a captured tool or
   * colour would be whatever was armed when the scene was built.
   */
  // 中文：视口点击的总入口，按当前工具分派到选择/放置/涂装/删除/连接。
  const handleEditPick = useCallback((hit: EditHit, modifiers: EditModifiers) => {
    if (projectSessionRef.current?.readOnlyReason) return;
    const editor = useEditorStore.getState();
    if (editor.editJobActive) return;
    const model = editor.model;
    if (!model) return;
    if (pendingPrefabPlacementRef.current) {
      commitPrefabPlacementRef.current(hit, modifiers);
      return;
    }
    const clipboard = useClipboardStore.getState();
    // A pending paste outranks the armed tool: the stamp is what is under the
    // cursor, and it stays armed afterwards so a shape can be stamped repeatedly.
    if (clipboard.pasting && clipboard.stamp) {
      const stamp = rotateStamp(clipboard.stamp, clipboard.rotation);
      const anchor = stampAnchor(stamp, hit.cell);
      const box = stampBox(stamp, anchor);
      // Refused rather than clipped, unlike a dragged region: half a pasted
      // group is not a smaller version of what was asked for.
      if (!withinGrid(box.min, model.bounds) || !withinGrid(box.max, model.bounds)) return;
      editor.mutate((current) => current.paste(stampPlacements(stamp, anchor), stamp.links));
      return;
    }
    const brushTool = editor.tool === "place" || editor.tool === "paint" || editor.tool === "erase"
      ? editor.tool
      : null;
    const catalog = useViewerStore.getState().itemCatalog;
    const constrained = brushTool === "place" && Boolean(catalog?.byId.get(editor.itemId)?.connectItemId);
    const brushSettings = brushTool
      ? constrained
        ? { ...defaultBrushSettings("place"), continuous: false }
        : brushSettingsForGrid(editor.brushes[brushTool], model.bounds)
      : null;
    let brushCells: Cell[] | null = null;
    if (brushTool && brushSettings) {
      const center = brushTool === "place" ? hit.cell : hit.hitCell;
      if (modifiers.repeat && !brushSettings.continuous) return;
      let stroke = brushStrokeRef.current;
      if (!modifiers.repeat || !stroke || stroke.tool !== brushTool || stroke.sampler.planeAxis !== hit.planeAxis) {
        stroke = {
          sampler: new BrushStrokeSampler(hit.planeAxis, brushSettings, model.bounds, brushTool),
          tool: brushTool,
          settings: { ...brushSettings },
          fillPattern: editor.fillMode === "shell" ? "shell" : "solid",
          appliedCells: new BrushCellTracker(),
        };
        brushStrokeRef.current = stroke;
      }
      const anchors = stroke.sampler.push(center);
      if (anchors.length === 0) return;
      brushCells = brushTool === "place"
        ? placementBrushCellsForAnchors(
          anchors,
          hit.planeAxis,
          stroke.settings,
          model.bounds,
          stroke.fillPattern,
        )
        : brushCellsForAnchors(anchors, hit.planeAxis, stroke.settings, model.bounds);
      brushCells = stroke.appliedCells.take(brushCells);
      // Paint and erase still honour an exact Actor hit when its rounded cell
      // lies beyond the grid. Placement has no legal target in that case.
      if (brushCells.length === 0 && brushTool === "place") return;
    }
    if (editor.tool === "place") {
      // The second click of a 功能套件: the first only aimed the main half, and
      // both go down together so the undo stack never sees a lone 传送门.
      const pending = editor.pendingPair;
      if (pending) {
        let placed = false;
        editor.mutate((current) => {
          placed = current.placePair({
            main: {
              cell: pending.cell,
              itemId: pending.itemId,
              rotationIndex: pending.rotationIndex,
              transformMode: catalog?.byId.get(pending.itemId)?.transformMode ?? 1,
              color: pending.color,
              params: catalog?.itemParams[pending.itemId],
            },
            partner: {
              cell: hit.cell,
              itemId: pending.partnerItemId,
              rotationIndex: editor.rotationIndex,
              transformMode: catalog?.byId.get(pending.partnerItemId)?.transformMode ?? 1,
              color: pending.color,
              params: catalog?.itemParams[pending.partnerItemId],
            },
          }, editor.placeBrushPolicy) !== null;
        });
        if (placed) editor.setPendingPair(null);
        return;
      }
      const item = catalog?.byId.get(editor.itemId);
      // An item the game will not dye still gets the three dye floats -- the
      // game stores white for those and reads them back regardless. Null here
      // means "not the user's colour", which the writer turns into that white.
      const color = item && !item.colorable ? null : ([...editor.color] as [number, number, number]);
      // A 传送门 or a 机关门套件 needs its partner aimed before either exists,
      // the way the game's own build flow asks for it.
      if (item?.connectItemId) {
        // Keep the first endpoint on the same occupancy contract as preview
        // and commit. Otherwise a kit can enter a state no second click can
        // complete: occupied in gaps mode, or already linked in replace mode.
        if (!placementPairCellAvailable(model, hit.cell, editor.placeBrushPolicy)) return;
        editor.setPendingPair({
          itemId: editor.itemId,
          partnerItemId: item.connectItemId,
          cell: [...hit.cell] as Cell,
          rotationIndex: editor.rotationIndex,
          color,
        });
        return;
      }
      editor.mutate((current) => current.placeBrush(brushCells ?? [hit.cell], {
        itemId: editor.itemId,
        rotationIndex: editor.rotationIndex,
        transformMode: item?.transformMode ?? 1,
        color,
        params: catalog?.itemParams[editor.itemId],
      }, editor.placeBrushPolicy));
      return;
    }
    if (hit.id === null && editor.tool !== "paint" && editor.tool !== "erase") {
      if (editor.tool === "select" && !modifiers.repeat && !modifiers.shift && !modifiers.ctrl) {
        editor.setRegionBox(null);
        editor.mutate((current) => current.clearSelection());
      }
      return;
    }
    const id = hit.id;
    if (editor.tool === "connect") {
      if (id === null) return;
      const catalog = useViewerStore.getState().itemCatalog;
      const actor = model.actor(id);
      if (!actor) return;
      const session = editor.connecting;
      // No main yet: this click chooses one, and only an item whose Blueprint
      // declares a `ChildItemID` can be one.
      if (!session) {
        const childItemId = catalog?.byId.get(actor.itemId)?.childItemId ?? 0;
        if (!childItemId) {
          setError(`${catalog?.byId.get(actor.itemId)?.name || `物品 ${actor.itemId}`} 不能作为连接的主件。先点击计分板、小兵出生点、检查点这类主件。`);
          return;
        }
        const existing = model.linkFor(id);
        editor.setConnecting({
          main: id,
          childItemId,
          children: existing?.kind === "group" && existing.main === id ? [...existing.children] : [],
        });
        editor.mutate((current) => current.select([id]));
        return;
      }
      // Clicking the main again ends the session, which is how a group of the
      // size you wanted is finished without reaching for a second control.
      if (id === session.main) {
        editor.setConnecting(null);
        return;
      }
      if (actor.itemId !== session.childItemId) {
        setError(`只能连接 ${catalog?.byId.get(session.childItemId)?.name || `物品 ${session.childItemId}`}。`);
        return;
      }
      // Removing a path node also disconnects everything after it. Keeping the
      // later ids here would bridge the two sides of the gap on the next render.
      const existingIndex = session.children.indexOf(id);
      const children = existingIndex >= 0
        ? session.children.slice(0, existingIndex)
        : [...session.children, id];
      editor.setConnecting({ ...session, children });
      editor.mutate((current) => current.connect(session.main, children));
      return;
    }
    if (editor.tool === "erase") {
      const exactOnly = brushSettings?.shape === "point" && id !== null && !modifiers.repeat;
      const ids = withoutTemporaryHidden(model, model.idsInCells(brushCells ?? [hit.hitCell], modifiers.repeat ? null : id, exactOnly));
      if (ids.length) editor.mutate((current) => current.erase(ids));
      return;
    }
    if (editor.tool === "paint") {
      // Ctrl is the eyedropper while the paint tool is armed; without it
      // matching an existing block's dye means reading it off the inspector.
      if (modifiers.ctrl) {
        const picked = id === null ? null : model.actor(id)?.color;
        if (picked) editor.setColor([...picked]);
        return;
      }
      const exactOnly = brushSettings?.shape === "point" && id !== null && !modifiers.repeat;
      const ids = withoutTemporaryHidden(model, model.idsInCells(brushCells ?? [hit.hitCell], modifiers.repeat ? null : id, exactOnly));
      if (ids.length) editor.mutate((current) => current.paint(ids, [...editor.color]));
      return;
    }
    if (id === null) return;
    if (modifiers.repeat) return;
    const prefabStage = prefabEditSessionRef.current;
    const projectSession = projectSessionRef.current;
    const drillIntoObject = selectionDrillHeldCodeRef.current !== null || useVirtualInputStore.getState().drill;
    const selection = prefabStage
      ? prefabEditorSelectionForHit(prefabStage, id, { drillIntoObject })
      : projectSession?.model
      ? authoringSelectionForHit(
          projectSession.model,
          model,
          projectSession.actorProjection,
          id,
          { drillIntoObject },
        )
      : [id];
    setPrefabObjectPreviewTarget(null);
    editor.mutate((current) => current.select(
      selection,
      modifiers.ctrl ? "toggle" : modifiers.shift ? "add" : "replace",
    ));
  }, []);

  /**
   * A drag that finished: a move applied whole, or a region box stood up.
   *
   * A move is the whole operation and lands here. A box is not an operation at
   * all any more -- it is a thing put on screen, to be adjusted by its handles
   * and then pointed at a verb. That separation is the point of the redesign:
   * three axes cannot be got right in one press, so getting one of them wrong
   * should cost a second drag rather than an undo.
   */
  const handleEditCommit = useCallback((drag: EditCommit, modifiers: EditModifiers) => {
    void modifiers;
    if (projectSessionRef.current?.readOnlyReason) return;
    const editor = useEditorStore.getState();
    const model = editor.model;
    if (!model) return;
    if (drag.kind === "move") {
      const prefabInstanceId = projectedSelectionOwnerId(model);
      if (prefabInstanceId) {
        transformPrefabInstanceRef.current(prefabInstanceId, {
          kind: "translate",
          delta: prefabTranslationForCellDelta(drag.delta),
        });
        return;
      }
      editor.mutate((current) => current.move(current.selection, [...drag.delta] as Cell));
      return;
    }
    // A box freshly dragged out and a face freshly pushed leave the same thing:
    // where the region box now is, and which of its faces is armed.
    // Clipped rather than refused, as a dragged floor always was: running off
    // the edge of the map means "as much of it as fits".
    const region = committedRegion(drag);
    if (!region) return;
    editor.setRegionBox(clipBox(region.box, model.bounds), region.face);
  }, []);

  /**
   * Point a verb at the region box.
   *
   * The four verbs are the four tools, but they are taken as an argument rather
   * than read off whatever is armed, because the panel offers all four at once:
   * having drawn a box, "fill it" and "select what is in it" are equally likely
   * next thoughts, and making one of them cost a trip to the tool row would be
   * a strange thing to charge for. The box survives, so the same volume can be
   * filled, then painted, then copied.
   */
  const applyRegion = useCallback((action: RegionAction, modifiers?: { ctrl?: boolean; shift?: boolean }, airWallFaces?: AirWallFaces) => {
    if (projectSessionRef.current?.readOnlyReason) return;
    const editor = useEditorStore.getState();
    if (editor.drag) return;
    if (saveInFlightRef.current) return;
    const model = editor.model;
    const region = editor.regionBox;
    if (!model || !region) return;
    if (action === "air-wall" && airWallSpanTooLarge(region)) {
      setError(`空气墙选区单轴长度不能超过 ${AIR_WALL_MAX_SPAN} 格。`);
      return;
    }

    let request: RegionActionRequest;
    if (action === "erase") {
      request = { action };
    } else if (action === "paint") {
      request = {
        action,
        color: [...editor.color],
      };
    } else if (action === "select") {
      const mode = modifiers?.ctrl ? "toggle" : modifiers?.shift ? "add" : "replace";
      request = { action, mode };
    } else {
      const catalog = useViewerStore.getState().itemCatalog;
      const itemId = action === "air-wall" ? 63 : editor.itemId;
      const item = catalog?.byId.get(itemId);
      const color = item && !item.colorable ? null : ([...editor.color] as [number, number, number]);
      request = action === "air-wall"
        ? {
          action,
          placement: {
            itemId,
            rotationIndex: 0,
            transformMode: 3,
            color,
            params: catalog?.itemParams[itemId],
          },
          optimization: "merge",
          faces: airWallFaces,
        }
        : {
          action,
          placement: {
            itemId,
            rotationIndex: editor.rotationIndex,
            transformMode: item?.transformMode ?? 1,
            color,
            params: catalog?.itemParams[itemId],
          },
          mode: editor.fillMode,
        };
    }

    const previousSettled = regionJobSettledRef.current;
    let abort = regionJobAbortRef.current;
    if (!previousSettled) {
      if (!editor.beginEditJob(model)) return;
      abort = new AbortController();
      regionJobAbortRef.current = abort;
    }
    if (!abort || abort.signal.aborted) return;

    const execute = async (): Promise<void> => {
      if (abort.signal.aborted || useEditorStore.getState().model !== model) return;
      try {
        const result = await runRegionActionJob(model, region, request, {
          signal: abort.signal,
          publish: () => {
            const current = useEditorStore.getState();
            if (abort.signal.aborted || current.model !== model) return;
            current.publishEditJob(model);
          },
        });
        if (result?.status === "failed"
          && !abort.signal.aborted
          && useEditorStore.getState().model === model) {
          setError(messageFor(result.error));
        }
      } catch (caught) {
        if (abort.signal.aborted
          || isAbortError(caught)
          || useEditorStore.getState().model !== model) return;
        setError(messageFor(caught));
      }
    };

    // Region commands run in click order. Cancelling a streamed command commits
    // completed chunks, so replacing it with another verb could otherwise leave
    // half of the first command underneath the second one.
    const settled = previousSettled
      ? previousSettled.then(execute, execute)
      : execute();
    regionJobSettledRef.current = settled;
    const clearIfCurrent = (): void => {
      if (regionJobSettledRef.current !== settled) return;
      regionJobSettledRef.current = null;
      if (regionJobAbortRef.current === abort) regionJobAbortRef.current = null;
      useEditorStore.getState().endEditJob(model);
    };
    void settled.then(clearIfCurrent, clearIfCurrent);
  }, [setError]);

  /** Push the armed face of the box out or in by one layer. */
  const stepRegionFace = useCallback((delta: number) => {
    const editor = useEditorStore.getState();
    const model = editor.model;
    if (!model || !editor.regionBox || !editor.regionFace) return;
    // Outwards for a step forwards, whichever end of the axis is armed, so that
    // Page Up always means a bigger box.
    const outward = delta * (editor.regionFace.side === 1 ? 1 : -1);
    const next = resizeFace(editor.regionBox, editor.regionFace, outward, model.bounds);
    editor.setRegionBox(next.box, next.face);
  }, []);

  /**
   * Put some blocks on the clipboard, along with the map they came from.
   *
   * A stamp holds no record indices and no map (see `editor/stamp.ts`), which
   * is what lets it be pasted into a different one -- and why the clipboard
   * store outlives the model rather than being part of it.
   */
  const copyIds = useCallback((ids: readonly number[]): boolean => {
    const editor = useEditorStore.getState();
    if (editor.drag || editor.editJobActive) return false;
    const model = editor.model;
    if (!model) return false;
    const durableIds = ids.filter((id) => !model.isProjectedActor(id));
    // A connect partner comes along whether it was selected or not: 传送门's
    // exit has no entry in the build menu, so pasting the entrance alone would
    // create a portal nothing can come out of.
    const whole = [...durableIds, ...model.pairPartners(durableIds)]
      .filter((id) => !model.isProjectedActor(id));
    const actors = whole
      .map((id) => model.actor(id))
      .filter((actor): actor is EditorActor => actor !== null)
      .map((actor) => ({ ...actor, transform: model.persistentTransformOf(actor) }));
    const stamp = stampFrom(actors, model.links, useViewerStore.getState().currentMap?.name ?? "", Date.now());
    if (!stamp) return false;
    useClipboardStore.getState().copy(stamp);
    return true;
  }, []);

  const copySelection = useCallback((): boolean => {
    const model = useEditorStore.getState().model;
    return model ? copyIds(model.selection) : false;
  }, [copyIds]);

  /** Copy what stands inside the region box, without selecting it first. */
  const copyRegion = useCallback((): boolean => {
    const editor = useEditorStore.getState();
    const model = editor.model;
    if (!model || !editor.regionBox) return false;
    const box = clipBox(editor.regionBox, model.bounds);
    return box ? copyIds(model.idsInRegion(box)) : false;
  }, [copyIds]);

  const cutSelection = useCallback(() => {
    if (projectSessionRef.current?.readOnlyReason) return;
    if (!copySelection()) return;
    useEditorStore.getState().mutate((model) => model.erase(model.selection));
  }, [copySelection]);

  const runEdit = useCallback((run: (model: EditorModel) => unknown) => {
    if (projectSessionRef.current?.readOnlyReason) return;
    const editor = useEditorStore.getState();
    if (!editor.drag && !editor.editJobActive) editor.mutate(run);
  }, []);

  const openSelectionParameters = useCallback((): boolean => {
    if (projectSessionRef.current?.readOnlyReason) return false;
    const editor = useEditorStore.getState();
    const catalog = useViewerStore.getState().itemCatalog;
    const model = editor.model;
    if (!editor.enabled || !model || !catalog || editor.drag || editor.editJobActive) return false;
    if (model.selection.some((id) => model.isProjectedActor(id))) return false;
    const actors = model.selection
      .map((id) => model.actor(id))
      .filter((actor): actor is EditorActor => actor !== null);
    if (actors.length === 0) return false;
    const itemId = actors[0].itemId;
    if (!actors.every((actor) => actor.itemId === itemId)) return false;
    const item = catalog.byId.get(itemId);
    if (!item || item.customProperty.length === 0) return false;
    const draft = item.customProperty.map((attributeId, index) => (
      actors[0].params[index] ?? item.customDefaults[index]
        ?? catalog.attributeById.get(attributeId)?.default ?? 0
    ));
    setSelectionParametersSession({
      model,
      item: {
        id: item.id,
        name: item.name,
        customProperty: [...item.customProperty],
        customDefaults: [...item.customDefaults],
      },
      actors: [...actors],
      draft,
      gameMode: effectiveSettingsRef.current.gameMode,
    });
    setEditMenu(null);
    return true;
  }, []);

  const openTowerModuleSettings = useCallback((): boolean => {
    if (projectSessionRef.current?.readOnlyReason) return false;
    const editor = useEditorStore.getState();
    const model = editor.model;
    if (!editor.enabled || !model || editor.drag || editor.editJobActive) return false;
    if (effectiveSettingsRef.current.gameMode !== 21) return false;
    let initial: MosaSettings | null = null;
    try {
      const params = model.mosaSettingsParams();
      if (params !== null) {
        initial = decodeMosaSettings(params);
      }
    } catch (cause) {
      setError(`模块设置读取失败：${messageFor(cause)}`);
      return false;
    }
    setTowerModuleSettingsSession({ model, initial });
    setEditMenu(null);
    return true;
  }, [setError]);

  /** Undo and redo wait for a held brush to finish its single transaction. */
  // 中文：撤销/重做，需同时协调编辑器历史与工程域历史。
  const runHistory = useCallback((direction: "undo" | "redo") => {
    if (projectSessionRef.current?.readOnlyReason) return;
    const editorState = useEditorStore.getState();
    const editor = editorState.model;
    const session = projectSessionRef.current;
    const domain = session?.model ?? null;
    if (!editor || !historyAvailable(editorState.drag)) return;
    if (prefabEditSessionRef.current) {
      editorState.mutate((model) => { model[direction](); });
      return;
    }

    const bridge = projectHistoryBridgeRef.current;
    const stack = direction === "undo" ? bridge.undo : bridge.redo;
    discardUnreachableProjectionCoverage(
      stack,
      direction,
      (state) => editor.hasHistoryState(state),
      (candidate) => candidate.session === session && candidate.editor === editor,
    );
    const entry = stack.at(-1);
    const scopedEntry = entry && session === entry.session && editor === entry.editor && domain
      ? entry
      : null;
    const moveEditorToCheckpoint = (state: HistoryStateToken, contentRevision: string): boolean => {
      let reached = false;
      editorState.mutate((liveModel) => {
        if (liveModel !== editor) return;
        if (liveModel.historyStateToken !== state) liveModel.jumpHistoryState(state);
        reached = liveModel.historyStateToken === state
          && liveModel.contentRevision === contentRevision;
      });
      return reached;
    };

    if (scopedEntry?.projectionCoverage && domain && session) {
      const expectedState = direction === "undo"
        ? scopedEntry.editorStateAfter
        : scopedEntry.editorStateBefore;
      const expectedContentRevision = direction === "undo"
        ? scopedEntry.editorContentRevisionAfter
        : scopedEntry.editorContentRevisionBefore;
      if (editor.historyStateToken !== expectedState
        || editor.contentRevision !== expectedContentRevision) {
        let moved = false;
        editorState.mutate((model) => { moved = model[direction](); });
        if (!moved) setError("投影覆盖的 Editor 检查点已失效；未移动 Project。");
        return;
      }

      const targetState = direction === "undo"
        ? scopedEntry.editorStateBefore
        : scopedEntry.editorStateAfter;
      const targetContentRevision = direction === "undo"
        ? scopedEntry.editorContentRevisionBefore
        : scopedEntry.editorContentRevisionAfter;
      if (!moveEditorToCheckpoint(targetState, targetContentRevision)) {
        moveEditorToCheckpoint(expectedState, expectedContentRevision);
        setError("投影覆盖的 Editor 目标检查点已淘汰；未移动 Project。");
        return;
      }

      const projectionBefore = new Map(session.actorProjection);
      let projectionUndoCount = 0;
      try {
        // A failed save and repeated saves may leave more than one derived
        // synchronization above the same user Project command. Return to that
        // non-projection baseline before deriving the newly selected Editor state.
        while (domain.undoLabel === PROJECT_PROJECTION_HISTORY_LABEL) {
          if (!domain.commands.undo()) throw new Error("Project projection history could not move.");
          projectionUndoCount += 1;
        }
        session.actorProjection = actorProjectionForEditor(domain, editor, session.actorProjection);
        session.actorProjection = synchronizeProjectMaterialization(
          domain,
          editor,
          session.actorProjection,
        );
      } catch (caught) {
        session.actorProjection = projectionBefore;
        let projectionRestored = true;
        while (projectionUndoCount > 0) {
          if (domain.redoLabel !== PROJECT_PROJECTION_HISTORY_LABEL || !domain.commands.redo()) {
            projectionRestored = false;
            break;
          }
          projectionUndoCount -= 1;
        }
        const editorRestored = moveEditorToCheckpoint(expectedState, expectedContentRevision);
        publishProjectSession(session);
        setError(
          `Project projection 重建失败；${editorRestored ? "场景已回滚" : "场景检查点无法恢复"}`
          + `${projectionRestored ? "" : "，Project projection 也未能完整恢复"}：${projectCommandMessage(caught)}`,
        );
        return;
      }

      stack.pop();
      (direction === "undo" ? bridge.redo : bridge.undo).push(scopedEntry);
      publishProjectSession(session);
      return;
    }

    if (scopedEntry && domain) {
      const expectedState = direction === "undo"
        ? scopedEntry.editorStateAfter
        : scopedEntry.editorStateBefore;
      const expectedContentRevision = direction === "undo"
        ? scopedEntry.editorContentRevisionAfter
        : scopedEntry.editorContentRevisionBefore;
      const expectedDepth = direction === "undo"
        ? scopedEntry.domainUndoDepthAfter
        : scopedEntry.domainUndoDepthBefore;
      const editorAtCheckpoint = editor.historyStateToken === expectedState
        && editor.contentRevision === expectedContentRevision;
      const checkpointDomainLabel = direction === "undo" ? domain.undoLabel : domain.redoLabel;
      const exactDomainCheckpoint = domain.undoDepth === expectedDepth
        && (!scopedEntry.domainChanged || checkpointDomainLabel === scopedEntry.label);
      // Only projection-reconciliation commands may sit above the bridged
      // Project checkpoint. They are inspected here but not moved until the
      // Editor target has been proven retained and reached.
      const projectionCoveredCheckpoint = direction === "undo"
        && domain.undoDepth > expectedDepth
        && domain.undoLabel === PROJECT_PROJECTION_HISTORY_LABEL;
      const domainAtCheckpoint = exactDomainCheckpoint || projectionCoveredCheckpoint;

      if (!editorAtCheckpoint) {
        let moved = false;
        editorState.mutate((model) => { moved = model[direction](); });
        if (!moved) setError("统一历史检查点已失效；已停止以避免对 Project 单边 Undo/Redo。");
        return;
      }
      if (!domainAtCheckpoint) {
        setError("Project 历史不在统一操作的预期检查点；未移动场景或 Project。");
        return;
      }

      const editorTarget = direction === "undo"
        ? scopedEntry.editorStateBefore
        : scopedEntry.editorStateAfter;
      const editorTargetContentRevision = direction === "undo"
        ? scopedEntry.editorContentRevisionBefore
        : scopedEntry.editorContentRevisionAfter;

      // The Editor branch is checked and moved first. Project undo/redo raises
      // its monotonic revision even when immediately reversed, so touching it
      // before proving the retained Editor checkpoint would not be zero-write.
      if (!moveEditorToCheckpoint(editorTarget, editorTargetContentRevision)) {
        moveEditorToCheckpoint(expectedState, expectedContentRevision);
        setError("场景历史已不包含统一操作的目标检查点；已停止以避免状态分叉。");
        return;
      }

      let domainMoved = !scopedEntry.domainChanged;
      let projectionUndoCount = 0;
      let projectHistoryAttempted = false;
      const restoreProjectionHistory = (count: number): boolean => {
        try {
          while (count > 0) {
            if (domain.redoLabel !== PROJECT_PROJECTION_HISTORY_LABEL || !domain.commands.redo()) {
              return false;
            }
            count -= 1;
          }
          return true;
        } catch {
          return false;
        }
      };
      try {
        if (direction === "undo") {
          while (domain.undoDepth > expectedDepth) {
            if (domain.undoLabel !== PROJECT_PROJECTION_HISTORY_LABEL) {
              throw new Error("Project checkpoint is covered by a non-projection command.");
            }
            projectHistoryAttempted = true;
            if (!domain.commands.undo()) {
              throw new Error("Project projection history could not move.");
            }
            projectionUndoCount += 1;
          }
        }
        if (domain.undoDepth !== expectedDepth) {
          throw new Error("Project history did not reach the bridged checkpoint.");
        }
        if (scopedEntry.domainChanged) {
          const domainCommandLabel = direction === "undo" ? domain.undoLabel : domain.redoLabel;
          if (domainCommandLabel !== scopedEntry.label) {
            throw new Error("Project history reached a different command at the bridged checkpoint.");
          }
          projectHistoryAttempted = true;
          domainMoved = direction === "undo" ? domain.commands.undo() : domain.commands.redo();
        }
      } catch (caught) {
        const projectionRestored = restoreProjectionHistory(projectionUndoCount);
        const editorRestored = moveEditorToCheckpoint(expectedState, expectedContentRevision);
        if (projectHistoryAttempted) publishProjectSession(session);
        setError(
          `Project 历史移动失败；${editorRestored ? "场景已回滚" : "场景检查点无法恢复"}`
          + `${projectionRestored ? "" : "，Project projection 也未能完整恢复"}：${projectCommandMessage(caught)}`,
        );
        return;
      }
      if (domainMoved) {
        stack.pop();
        (direction === "undo" ? bridge.redo : bridge.undo).push(scopedEntry);
        session!.materializationBaseEditorState = direction === "undo"
          ? scopedEntry.materializationBaseBefore ?? session!.materializationBaseEditorState
          : scopedEntry.materializationBaseAfter ?? session!.materializationBaseEditorState;
        publishProjectSession(session);
        if (direction === "redo" && scopedEntry.projectedSelectionOwnerAfter) {
          const ownerId = scopedEntry.projectedSelectionOwnerAfter;
          editorState.mutate((liveModel) => {
            if (liveModel !== editor) return;
            const projectedIds = liveModel.projectedActorIds(ownerId);
            if (projectedIds.length > 0) liveModel.select(projectedIds);
          });
        }
        return;
      }
      const projectionRestored = restoreProjectionHistory(projectionUndoCount);
      moveEditorToCheckpoint(expectedState, expectedContentRevision);
      if (projectHistoryAttempted) publishProjectSession(session);
      setError(projectionRestored
        ? "Project 历史无法移动；场景与 projection 已回滚到原检查点。"
        : "Project 历史无法移动，且 projection 未能完整回滚；已发布当前状态以避免静默分叉。");
      return;
    }

    let moved = false;
    editorState.mutate((model) => { moved = model[direction](); });
    const domainLabel = direction === "undo" ? domain?.undoLabel : domain?.redoLabel;
    if (!moved && domain && domainLabel !== PROJECT_PROJECTION_HISTORY_LABEL) {
      moved = direction === "undo" ? domain.commands.undo() : domain.commands.redo();
      if (moved && session) publishProjectSession(session);
    }
  }, [publishProjectSession, setError]);

  /** A timeline jump is history traversal, but never closes a live stroke/job. */
  const jumpHistory = useCallback((cursor: number) => {
    if (projectSessionRef.current?.readOnlyReason) return;
    const editor = useEditorStore.getState();
    if (!historyJumpAvailable(editor.drag, editor.editJobActive)) return;
    const session = projectSessionRef.current;
    const model = editor.model;
    if (!model) return;
    const bridge = projectHistoryBridgeRef.current;
    const scoped = (entry: ProjectHistoryBridgeEntry): boolean => (
      entry.session === session && entry.editor === model
    );
    const currentView = combineHistoryTimeline(
      model.historyTimeline,
      model.historyCursor,
      bridge.undo.filter(scoped),
      bridge.redo.filter(scoped),
      (state) => model.historyCursorForState(state),
    );
    if (currentView.requiresCoordinatedTraversal) return;
    editor.mutate((model) => model.jumpHistory(cursor));
  }, []);

  /** Run one Object/Prefab command against the currently published project. */
  const runProjectAction = useCallback((
    label: string,
    action: (session: AuthoringProjectSession, domain: ProjectModel, editor: EditorModel) => void,
    options: {
      readonly singleCommandWhenMaterialized?: boolean;
      readonly appendedPrefabInstanceId?: () => string | null;
      readonly appendedPrefabPlacementPlan?: () => PrefabPlacementPreviewPlan | null;
      readonly affectedPrefabInstanceIds?: () => readonly string[] | null;
    } = {},
  ): boolean => {
    const session = projectSessionRef.current;
    const editorState = useEditorStore.getState();
    const editor = editorState.model;
    if (!session?.model || !editor || prefabEditSessionRef.current) return false;
    if (session.readOnlyReason) {
      setError(`项目为只读：${session.readOnlyReason}`);
      return false;
    }
    if (editorState.drag || editorState.editJobActive || generatedUnsavedRef.current) return false;
    const projectionBefore = new Map(session.actorProjection);
    const editorStateBefore = editor.historyStateToken;
    const editorContentRevisionBefore = editor.contentRevision;
    const domainUndoDepthBefore = session.model.undoDepth;
    const materializationBaseBefore = session.materializationBaseEditorState;
    try {
      setError(null);
      const materializationCurrent = session.materializationBaseEditorState === editor.historyStateToken;
      const execution = options.singleCommandWhenMaterialized && materializationCurrent
        ? (() => {
            // The action must contain exactly one atomic Project command. Its
            // own history entry is already the desired user-visible step, so
            // an outer transaction would only repeat whole-project snapshots.
            const revisionBefore = session.model!.currentRevision;
            action(session, session.model!, editor);
            return { changed: session.model!.currentRevision !== revisionBefore };
          })()
        : session.model.commands.transaction(label, () => {
        // Project-only commands do not change persistent Editor history. Keep
        // the last materialization when its opaque state token is still exact;
        // this is the common path for repeated Prefab placement.
        if (session.materializationBaseEditorState !== editor.historyStateToken) {
          session.actorProjection = synchronizeProjectMaterialization(
            session.model!,
            editor,
            session.actorProjection,
          );
        }
        action(session, session.model!, editor);
      });
      if (execution.changed) discardEditorRedoBranch(editor);
      const editorStateAfter = editor.historyStateToken;
      const editorContentRevisionAfter = editor.contentRevision;
      if (execution.changed) {
        clearProjectProjectionCoverage(projectHistoryBridgeRef.current, session, editor);
        session.materializationBaseEditorState = editorStateAfter;
      }
      if (execution.changed || editorStateAfter !== editorStateBefore) {
        projectHistoryBridgeRef.current.undo.push({
          session,
          editor,
          label,
          domainUndoDepthBefore,
          domainUndoDepthAfter: session.model.undoDepth,
          editorStateBefore,
          editorStateAfter,
          editorContentRevisionBefore,
          editorContentRevisionAfter,
          domainChanged: execution.changed,
          materializationBaseBefore,
          materializationBaseAfter: execution.changed ? editorStateAfter : materializationBaseBefore,
        });
        projectHistoryBridgeRef.current.redo = [];
      }
      const appendedPrefabInstanceId = options.appendedPrefabInstanceId?.() ?? undefined;
      const appendedPrefabPlacementPlan = appendedPrefabInstanceId
        ? options.appendedPrefabPlacementPlan?.() ?? undefined
        : undefined;
      const affectedPrefabInstanceIds = appendedPrefabInstanceId
        ? undefined
        : options.affectedPrefabInstanceIds?.() ?? undefined;
      publishProjectSession(session, appendedPrefabInstanceId ? {
        appendPrefabInstanceId: appendedPrefabInstanceId,
        appendPrefabPlacementPlan: appendedPrefabPlacementPlan,
      } : affectedPrefabInstanceIds !== undefined ? {
        reconcilePrefabInstanceIds: affectedPrefabInstanceIds,
      } : {});
      return true;
    } catch (caught) {
      session.actorProjection = projectionBefore;
      const needsEditorRollback = editor.historyStateToken !== editorStateBefore
        || editor.contentRevision !== editorContentRevisionBefore;
      let editorRolledBack = !needsEditorRollback;
      if (needsEditorRollback) {
        useEditorStore.getState().mutate((liveModel) => {
          if (liveModel !== editor) return;
          liveModel.jumpHistoryState(editorStateBefore);
          editorRolledBack = liveModel.historyStateToken === editorStateBefore
            && liveModel.contentRevision === editorContentRevisionBefore;
          // Only discard the failed action's future after proving that the
          // exact pre-action state was restored. Otherwise the retained branch
          // is the only recovery path left to the user.
          if (editorRolledBack) liveModel.discardRedo();
        });
      }
      setError(editorRolledBack
        ? projectCommandMessage(caught)
        : `${projectCommandMessage(caught)}；场景历史已淘汰事务前检查点，未清除剩余恢复分支。`);
      return false;
    }
  }, [publishProjectSession, setError]);

  const createProjectObject = useCallback((name: string) => {
    runProjectAction("创建对象", (session, domain, editor) => {
      const memberIds = selectedProjectActorIds(domain, editor, session.actorProjection);
      if (memberIds.length === 0) {
        throw new ProjectDomainError("OBJECT_EMPTY_SELECTION", "请先在场景中选择至少一个结构体。");
      }
      for (const actorId of memberIds) {
        const owner = domain.sceneObjects.find((object) => object.memberActorIds.includes(actorId));
        if (owner) {
          throw new ProjectDomainError(
            "OBJECT_MEMBER_ALREADY_OWNED",
            `结构体 ${actorId} 已属于对象「${owner.name}」。`,
          );
        }
      }
      domain.commands.createSceneObject({
        name,
        memberActorIds: memberIds,
      });
    });
  }, [runProjectAction]);

  const addTextToMap = useCallback(async (batch: ActorBatch | ActorBatch[], text: string): Promise<void> => {
    const editor = useEditorStore.getState();
    if (projectSessionRef.current?.readOnlyReason) {
      throw new Error(`项目为只读，不能修改当前地图：${projectSessionRef.current.readOnlyReason}`);
    }
    if (prefabEditSessionRef.current) throw new Error("正在编辑预制件，不能添加文字。");
    if (!editor.model) throw new Error("请先打开一张地图。");
    if (editor.editJobActive) throw new Error("正在执行编辑任务，请稍候。");
    const actors = actorsFromBatch(batch);
    if (actors.length === 0) return;

    let placed: number[] = [];
    editor.mutate((model) => {
      placed = model.placeAll(actors, `添加文字 ${actors.length} 个`);
    });
    if (placed.length === 0) return;
    // A direct addition should be visible and immediately editable, so enter
    // edit mode if the user was only viewing the map.
    if (!useEditorStore.getState().enabled) useEditorStore.getState().setEnabled(true);

    const session = projectSessionRef.current;
    if (!session?.model) {
      setAutoSaveNotice({ text: "已添加文字；当前地图没有工程会话，未创建对象。" });
      return;
    }

    const objectLabel = text.trim().replace(/\s+/g, " ").slice(0, 40);
    const objectName = objectLabel ? `文字 ${objectLabel}` : "文字对象";
    const created = runProjectAction("创建文字对象", (active, domain, model) => {
      // runProjectAction synchronizes the new editor actors into the domain
      // before running this action, so every placed id has a project actor.
      const memberActorIds = placed.map((editorId) => {
        const actor = model.actor(editorId);
        if (!actor) throw new ProjectDomainError("PROJECT_ENTITY_NOT_FOUND", `结构体 ${editorId} 不存在。`);
        const projectActor = projectActorForEditor(domain, actor, active.actorProjection);
        if (!projectActor) {
          throw new ProjectDomainError("PROJECT_ENTITY_NOT_FOUND", `结构体 ${editorId} 尚未同步到项目。`);
        }
        return projectActor.id;
      });
      domain.commands.createSceneObject({ name: objectName, memberActorIds });
    });
    if (!created) {
      setAutoSaveNotice({ text: "已添加文字；当前工程状态无法创建对象。" });
    }
  }, [runProjectAction]);

  const transformProjectObject = useCallback((
    objectId: string,
    kind: "translate" | "rotate" | "scale",
  ) => {
    const action = kind === "translate" ? "移动" : kind === "rotate" ? "旋转" : "缩放";
    runProjectAction(`${action}对象`, (session, domain, editor) => {
      const object = domain.sceneObject(objectId);
      if (!object) throw new ProjectDomainError("PROJECT_ENTITY_NOT_FOUND", `对象 ${objectId} 不存在。`);
      const members = object.memberActorIds
        .map((id) => domain.actor(id))
        .filter((actor): actor is ProjectActorRecord => actor !== null);
      const editorIds = editorIdsForProjectActors(editor, members, session.actorProjection);

      const operation: SceneObjectTransformOperation = kind === "translate"
        ? { kind, delta: [100, 0, 0] }
        : kind === "rotate"
          ? { kind, rotation: [0, 90, 0] }
          : { kind, factor: [2, 2, 2] };
      const plan = domain.commands.planSceneObjectTransform(objectId, operation);
      if (!plan.ok) {
        const details = plan.incompatibleMembers
          .map((member) => `${member.actorId}: ${member.missingCapabilities.join("/")}`)
          .join("；");
        throw new ProjectDomainError("OBJECT_TRANSFORM_UNSUPPORTED", details || "成员能力不兼容。");
      }
      domain.commands.applySceneObjectTransform(plan);
      const afterById = new Map(plan.actorsAfter.map((actor) => [actor.id, actor]));
      useEditorStore.getState().mutate((liveModel) => {
        if (liveModel !== editor) return;
        liveModel.transaction(`${action}对象`, (draft) => {
          for (const [projectActorId, editorId] of editorIds) {
            const current = draft.get(editorId);
            const after = afterById.get(projectActorId);
            if (current && after) draft.set(editorId, { ...current, transform: structuredClone(after.transform) });
          }
        });
      });
    });
  }, [runProjectAction]);

  const unpackProjectObject = useCallback((objectId: string) => {
    runProjectAction("解散对象", (_session, domain) => { domain.commands.unpackSceneObject(objectId); });
  }, [runProjectAction]);

  const copyProjectObject = useCallback((objectId: string) => {
    runProjectAction("复制对象", (session, domain, editor) => {
      const copied = domain.commands.copySceneObject(objectId, { offset: [100, 0, 0] });
      const object = domain.sceneObject(copied.objectId);
      if (!object) throw new ProjectDomainError("PROJECT_ENTITY_NOT_FOUND", "对象副本未创建。");
      const actors = object.memberActorIds.map((id) => domain.actor(id));
      if (actors.some((actor) => actor === null)) {
        throw new ProjectDomainError("PROJECT_ENTITY_NOT_FOUND", "对象副本包含缺失结构体。");
      }
      const memberIds = new Set(object.memberActorIds);
      const links = domain.links.filter((link) => (
        [link.mainActorId, ...link.childActorIds].every((id) => memberIds.has(id))
      ));
      let editorIds: readonly number[] = [];
      useEditorStore.getState().mutate((liveModel) => {
        if (liveModel === editor) {
          editorIds = materializeProjectActors(
            liveModel,
            "复制对象",
            actors as readonly ProjectActorRecord[],
            links,
          );
        }
      });
      if (editorIds.length !== object.memberActorIds.length) {
        throw new Error("对象副本未能完整放置到当前场景。");
      }
      object.memberActorIds.forEach((projectId, index) => {
        session.actorProjection.set(editorIds[index], projectId);
      });
    });
  }, [runProjectAction]);

  const deleteProjectObject = useCallback((objectId: string) => {
    void (async () => {
      const session = projectSessionRef.current;
      const object = session?.model?.sceneObject(objectId);
      if (!session || !object) return;
      const confirmed = await askConfirm({
        title: `删除对象「${object.name}」？`,
        message: `将同时删除 ${object.memberActorIds.length} 个成员结构体。`,
        note: "该操作可通过统一 Undo 恢复。",
        confirmLabel: "删除对象",
        danger: true,
      });
      if (!confirmed || projectSessionRef.current !== session) return;
        runProjectAction("删除对象", (active, domain, editor) => {
        const current = domain.sceneObject(objectId);
          if (!current) throw new ProjectDomainError("PROJECT_ENTITY_NOT_FOUND", `对象 ${objectId} 不存在。`);
        const members = current.memberActorIds
          .map((id) => domain.actor(id))
          .filter((actor): actor is ProjectActorRecord => actor !== null);
        const editorIds = [...editorIdsForProjectActors(editor, members, active.actorProjection).values()];
        domain.commands.deleteSceneObject(objectId);
        useEditorStore.getState().mutate((liveModel) => {
            if (liveModel === editor) removeEditorActors(liveModel, "删除对象", editorIds);
        });
        for (const editorId of editorIds) active.actorProjection.delete(editorId);
      });
    })();
  }, [runProjectAction]);

  const createProjectPrefabFromObject = useCallback((objectId: string, replaceSourceWithInstance: boolean, name?: string) => {
    runProjectAction(
      replaceSourceWithInstance ? "将对象转换为预制件实例" : "创建预制件",
      (session, domain, editor) => {
        const object = domain.sceneObject(objectId);
        if (!object) throw new ProjectDomainError("PROJECT_ENTITY_NOT_FOUND", `对象 ${objectId} 不存在。`);
        const members = object.memberActorIds
          .map((id) => domain.actor(id))
          .filter((actor): actor is ProjectActorRecord => actor !== null);
        const editorIds = [...editorIdsForProjectActors(editor, members, session.actorProjection).values()];
        domain.commands.createPrefabDefinitionFromObject(objectId, {
          replaceSourceWithInstance,
          ...(name ? { name } : {}),
        });
        if (replaceSourceWithInstance) {
          useEditorStore.getState().mutate((liveModel) => {
            if (liveModel === editor) removeEditorActors(liveModel, "将对象转换为预制件实例", editorIds);
          });
          for (const editorId of editorIds) session.actorProjection.delete(editorId);
        }
      },
    );
  }, [runProjectAction]);

  const createProjectPrefab = useCallback((objectId: string, name: string) => {
    createProjectPrefabFromObject(objectId, false, name);
  }, [createProjectPrefabFromObject]);

  const createProjectPrefabFromSelection = useCallback((name: string) => {
    runProjectAction("创建预制件", (session, domain, editor) => {
      const memberActorIds = selectedProjectActorIds(domain, editor, session.actorProjection);
      if (memberActorIds.length === 0) {
        throw new ProjectDomainError("OBJECT_EMPTY_SELECTION", "请先完整选择对象或游离结构体。");
      }
      domain.commands.createPrefabDefinitionFromSelection(memberActorIds, { name });
    });
  }, [runProjectAction]);

  const activatePrefabStage = useCallback((
    stage: PrefabEditSession,
    camera: CameraPose | null = null,
  ): void => {
    const editor = useEditorStore.getState();
    const controller = controllerRef.current;
    publishPrefabEditSession(stage);
    editor.activateSession(stage.model);
    if (!editor.enabled) editor.setEnabled(true);
    if (!controller) return;
    controller.ensurePrefabStageOverlay(
      useViewerStore.getState().assetMap,
      meshLibraryRef.current,
      textureLibraryRef.current,
      useViewerStore.getState().itemCatalog,
    );
    controller.setMapGrid(stage.model.bounds);
    controller.setPrefabStageActive(true);
    controller.resetEditOverlay(
      stage.model.editSessionId,
      stage.model.revisions,
      stage.model.overlayActors(),
      stage.model.hiddenSourceIndices(),
      resolveTemporaryHidden(stage.model, useTemporaryVisibilityStore.getState().hiddenFor(stage.model)),
    );
    controller.setEditSelection([]);
    controller.setEditLinks(stage.model.links);
    controller.setEditing(true, stage.model.bounds);
    if (camera) {
      controller.restoreCamera(camera);
      return;
    }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (prefabEditSessionRef.current === stage) controllerRef.current?.home();
    }));
  }, [publishPrefabEditSession]);

  const restoreMapFromPrefabStage = useCallback((stage: PrefabEditSession): boolean => {
    const editor = useEditorStore.getState();
    if (editor.model !== stage.model) return false;
    const controller = controllerRef.current;
    publishPrefabEditSession(null);
    if (stage.mapModel) {
      editor.activateSession(stage.mapModel);
      editor.setEnabled(stage.mapEditing);
    } else {
      editor.endSession();
    }
    if (controller) {
      controller.setPrefabStageActive(false);
      controller.setMapGrid(stage.mapGrid);
      if (stage.mapModel) {
        controller.resetEditOverlay(
          stage.mapModel.editSessionId,
          stage.mapModel.revisions,
          stage.mapModel.overlayActors(),
          stage.mapModel.hiddenSourceIndices(),
          resolveTemporaryHidden(stage.mapModel, useTemporaryVisibilityStore.getState().hiddenFor(stage.mapModel)),
        );
      } else {
        controller.clearEditOverlay();
      }
      controller.setEditSelection([]);
      controller.setEditLinks(stage.mapModel?.links ?? []);
      controller.setEditing(stage.mapModel ? stage.mapEditing : false, stage.mapModel?.bounds ?? null);
      controller.restoreCamera(stage.mapCamera);
    }
    return true;
  }, [publishPrefabEditSession]);

  const beginProjectPrefabEditing = useCallback((definitionId: string) => {
    const session = projectSessionRef.current;
    const editor = useEditorStore.getState();
    const mapModel = editor.model;
    const controller = controllerRef.current;
    if (prefabEditSessionRef.current || !session?.model || !mapModel || !controller) return;
    if (session.readOnlyReason || !editor.enabled || editor.drag || editor.editJobActive
      || controller.hasActiveEditGesture() || session.editorModel !== mapModel) return;
    const definition = session.model.prefabDefinition(definitionId);
    if (!definition) {
      setError(`预制件 ${definitionId} 不存在，无法编辑。`);
      return;
    }
    try {
      const catalog = useViewerStore.getState().itemCatalog;
      const draft = createPrefabEditorDraft(definition.objectTemplate, mapModel.bounds, {
        paintableItemIds: catalog?.paintableItemIds ?? null,
        transformModes: catalog
          ? new Map([...catalog.byId].map(([itemId, item]) => [itemId, item.transformMode] as [number, PersistentTransformMode]))
          : null,
      });
      const stage: PrefabEditSession = {
        ...draft,
        kind: "project",
        definitionId,
        definitionName: definition.name,
        baseContentRevision: definition.contentRevision,
        mapModel,
        mapGrid: mapModel.bounds,
        mapCamera: controller.cameraPose(),
        mapEditing: editor.enabled,
      };
      cancelPrefabPlacement();
      useClipboardStore.getState().endPaste();
      editor.setPendingPair(null);
      editor.setConnecting(null);
      setMapSettingsOpen(false);
      setMapOptimizationKind(null);
      setSelectionParametersSession(null);
      setTowerModuleSettingsSession(null);
      setImageToolOpen(false);
      setTextToolOpen(false);
      setModelToolOpen(false);
      setEditMenu(null);
      setPrefabObjectPreviewTarget(null);
      setError(null);
      activatePrefabStage(stage);
    } catch (caught) {
      setError(`无法打开预制件编辑：${projectCommandMessage(caught)}`);
    }
  }, [activatePrefabStage, cancelPrefabPlacement, setError]);

  const closePrefabStage = useCallback(async (): Promise<boolean> => {
    const stage = prefabEditSessionRef.current;
    if (!stage) return false;
    if (projectExchangeBusyRef.current || useEditorStore.getState().editJobActive) return false;
    if (stage.model.dirty) {
      const preview = stage.kind === "ugcp-preview";
      const confirmed = await askConfirm({
        title: preview ? `关闭 UGCP 编辑「${stage.definitionName}」？` : `取消编辑「${stage.definitionName}」？`,
        message: preview ? "尚未保存到原 UGCP 文件的修改将在关闭时丢弃。" : "尚未应用的预制件修改将被丢弃。",
        note: preview ? "原 UGCP、地图和项目内容不会改变。" : "地图和项目内容不会改变。",
        confirmLabel: preview ? "关闭并丢弃" : "丢弃修改",
        cancelLabel: "继续编辑",
        danger: true,
      });
      if (!confirmed || prefabEditSessionRef.current !== stage) return false;
    }
    return restoreMapFromPrefabStage(stage);
  }, [restoreMapFromPrefabStage]);

  const applyProjectPrefabEditing = useCallback((): boolean => {
    const stage = prefabEditSessionRef.current;
    const session = projectSessionRef.current;
    const editor = useEditorStore.getState();
    if (!stage || stage.kind !== "project" || !session?.model || editor.model !== stage.model
      || editor.drag || editor.editJobActive || controllerRef.current?.hasActiveEditGesture()) return false;
    const definition = session.model.prefabDefinition(stage.definitionId);
    if (!definition || definition.contentRevision !== stage.baseContentRevision) {
      setError("预制件定义已发生变化；当前草稿仍保留，请取消后重新打开以避免覆盖较新的内容。");
      return false;
    }

    let template: ReturnType<typeof prefabTemplateFromEditorDraft>;
    try {
      template = prefabTemplateFromEditorDraft(stage);
    } catch (caught) {
      setError(`无法应用预制件：${projectCommandMessage(caught)}`);
      return false;
    }

    const stageCamera = controllerRef.current?.cameraPose() ?? null;
    if (!restoreMapFromPrefabStage(stage)) return false;
    let affectedInstanceIds: readonly string[] = [];
    const committed = runProjectAction("编辑预制件", (_active, domain) => {
      if (domain.prefabDefinitionContentRevision(stage.definitionId) !== stage.baseContentRevision) {
        throw new ProjectDomainError("PROJECT_PLAN_STALE", "预制件定义版本已变化，请重新打开后编辑。");
      }
      const updated = domain.commands.updatePrefabDefinition(stage.definitionId, template);
      affectedInstanceIds = updated.affectedInstanceIds;
      setAutoSaveNotice({
        text: `预制件已更新到版本 ${updated.contentRevision}，并刷新 ${updated.affectedInstanceIds.length} 个实例。`,
      });
    }, {
      singleCommandWhenMaterialized: true,
      affectedPrefabInstanceIds: () => affectedInstanceIds,
    });
    if (committed) return true;

    if (projectSessionRef.current === session
      && useEditorStore.getState().model === stage.mapModel) {
      activatePrefabStage(stage, stageCamera);
    }
    return false;
  }, [activatePrefabStage, restoreMapFromPrefabStage, runProjectAction, setError]);

  const replaceProjectObjectWithPrefab = useCallback((objectId: string) => {
    createProjectPrefabFromObject(objectId, true);
  }, [createProjectPrefabFromObject]);

  const beginProjectPrefabPlacement = useCallback((definitionId: string) => {
    if (prefabEditSessionRef.current) return;
    withoutActiveGesture(() => {
      const session = projectSessionRef.current;
      const editor = useEditorStore.getState();
      if (!session?.model || !editor.enabled || !editor.model) return;
      const current = pendingPrefabPlacementRef.current;
      if (current?.definitionId === definitionId) {
        cancelPrefabPlacement();
        return;
      }
      const definition = session.model.prefabDefinition(definitionId);
      if (!definition) {
        setError(`预制件 ${definitionId} 不存在，无法开始放置。`);
        return;
      }
      useClipboardStore.getState().endPaste();
      editor.setPendingPair(null);
      editor.setConnecting(null);
      setPrefabObjectPreviewTarget(null);
      setEditMenu(null);
      setError(null);
      setPendingPrefabPlacement({ definitionId, yawQuarterTurns: 0 });
    });
  }, [cancelPrefabPlacement, setError, setPendingPrefabPlacement, withoutActiveGesture]);

  const commitProjectPrefabPlacement = useCallback((hit: EditHit, modifiers: EditModifiers): boolean => {
    const pending = pendingPrefabPlacementRef.current;
    if (!pending) return false;
    let instanceId: string | null = null;
    let committedEditor: EditorModel | null = null;
    let committedPlan: PrefabPlacementPreviewPlan | null = null;
    const committed = runProjectAction("放置预制件实例", (_session, domain, editor) => {
      const currentDefinitionRevision = domain.prefabDefinitionContentRevision(pending.definitionId);
      const reusableHoverPlan = prefabPlacementPlan
        && prefabPlacementPlan.definitionId === pending.definitionId
        && prefabPlacementPlan.definitionRevision === currentDefinitionRevision
        && prefabPlacementPlan.editorRevision === editor.revision
        && cellsEqual(prefabPlacementPlan.anchorCell, hit.cell)
        ? prefabPlacementPlan
        : null;
      const prepared = preparedPrefabPlacement?.definitionId === pending.definitionId
        && preparedPrefabPlacement.yawQuarterTurns === pending.yawQuarterTurns
        && preparedPrefabPlacement.definitionRevision === currentDefinitionRevision
        ? preparedPrefabPlacement
        : preparePrefabPlacement(domain, pending);
      const plan = reusableHoverPlan ?? planPreparedPrefabPlacement(
        domain,
        editor,
        prepared,
        hit.cell,
        { detailedCellLimit: 0 },
      );
      if (!plan.valid) {
        throw new ProjectDomainError(
          "PROJECT_INVALID_INPUT",
          plan.blockers.map((issue) => issue.message).join("；") || "当前目标不能放置该预制件。",
          { blockers: plan.blockers },
        );
      }
      committedPlan = plan;
      committedEditor = editor;
      instanceId = domain.commands.createPrefabInstance(pending.definitionId, {
        transform: plan.transform,
      });
    }, {
      singleCommandWhenMaterialized: true,
      appendedPrefabInstanceId: () => instanceId,
      appendedPrefabPlacementPlan: () => committedPlan,
    });
    if (!committed || instanceId === null || committedEditor === null) return false;

    const editor = committedEditor as EditorModel;
    const placedInstanceId = instanceId as string;
    const bridgeUndo = projectHistoryBridgeRef.current.undo;
    const bridgeEntry = bridgeUndo.at(-1);
    if (bridgeEntry?.editor === editor && bridgeEntry.label === "放置预制件实例") {
      bridgeUndo[bridgeUndo.length - 1] = {
        ...bridgeEntry,
        projectedSelectionOwnerAfter: placedInstanceId,
      };
    }
    const projectedIds = editor.projectedActorIds(placedInstanceId);
    useEditorStore.getState().mutate((liveModel) => {
      if (liveModel === editor) liveModel.select(projectedIds);
    });
    setPrefabObjectPreviewTarget(null);
    const warning = (committedPlan as PrefabPlacementPreviewPlan | null)?.warnings[0];
    if (warning) setAutoSaveNotice({ text: `已放置预制件；${warning.message}` });
    if (!modifiers.shift) {
      setPendingPrefabPlacement(null);
      setEditTool("transform");
    }
    return true;
  }, [prefabPlacementPlan, preparedPrefabPlacement, runProjectAction, setEditTool, setPendingPrefabPlacement]);
  commitPrefabPlacementRef.current = commitProjectPrefabPlacement;

  const copyProjectPrefabInstance = useCallback((instanceId: string) => {
    runProjectAction("复制预制件实例", (_session, domain) => {
      domain.commands.copyPrefabInstance(instanceId, { offset: [100, 0, 0] });
    });
  }, [runProjectAction]);

  const transformProjectPrefabInstanceBy = useCallback((
    instanceId: string,
    operation: SceneObjectTransformOperation,
  ): boolean => {
    const action = operation.kind === "translate" ? "移动" : operation.kind === "rotate" ? "旋转" : "缩放";
    return runProjectAction(`${action}预制件实例`, (_session, domain) => {
      domain.commands.transformPrefabInstance(instanceId, operation);
    });
  }, [runProjectAction]);
  transformPrefabInstanceRef.current = transformProjectPrefabInstanceBy;

  const transformProjectPrefabInstance = useCallback((
    instanceId: string,
    kind: "translate" | "rotate" | "scale",
  ) => {
    const operation: SceneObjectTransformOperation = kind === "translate"
      ? { kind, delta: [100, 0, 0] }
      : kind === "rotate"
        ? { kind, rotation: [0, 90, 0] }
        : { kind, factor: [2, 2, 2] };
    transformProjectPrefabInstanceBy(instanceId, operation);
  }, [transformProjectPrefabInstanceBy]);

  const deleteProjectPrefabInstance = useCallback((instanceId: string) => {
    runProjectAction("删除预制件实例", (_session, domain) => {
      domain.commands.deletePrefabInstance(instanceId);
    });
  }, [runProjectAction]);

  const detachProjectPrefabInstance = useCallback((instanceId: string) => {
    runProjectAction("解除预制件实例关联", (session, domain, editor) => {
      const instance = domain.prefabInstance(instanceId);
      const definition = instance ? domain.prefabDefinition(instance.definitionId) : null;
      if (!instance || !definition) {
        throw new ProjectDomainError("PREFAB_BROKEN_REFERENCE", `预制件实例 ${instanceId} 无法解析。`);
      }
      const resolved = domain.resolvePrefabInstance(instanceId);
      const detached = domain.commands.detachPrefabInstance(instanceId);
      let editorIds: readonly number[] = [];
      useEditorStore.getState().mutate((liveModel) => {
        if (liveModel === editor) editorIds = materializeDetachedPrefab(liveModel, resolved);
      });
      if (editorIds.length !== definition.objectTemplate.actors.length) {
        throw new Error("解除预制件关联后，未能完整放置到当前编辑场景。");
      }
      definition.objectTemplate.actors.forEach((actor, index) => {
        const projectId = detached.actorIdMap[actor.id];
        const editorId = editorIds[index];
        if (projectId && editorId !== undefined) session.actorProjection.set(editorId, projectId);
      });
    });
  }, [runProjectAction]);

  const propagateProjectPrefab = useCallback((definitionId: string) => {
    runProjectAction("刷新预制件实例", (_session, domain) => {
      const instanceIds = domain.referenceIndex.byDefinition[definitionId] ?? [];
      for (const instanceId of instanceIds) domain.resolvePrefabInstance(instanceId);
      setAutoSaveNotice({ text: `已刷新该预制件的 ${instanceIds.length} 个实例。` });
    });
  }, [runProjectAction]);

  const updateProjectPrefabFromSelection = useCallback((definitionId: string) => {
    let affectedInstanceIds: readonly string[] = [];
    runProjectAction("用所选内容更新预制件", (session, domain, editor) => {
      const memberActorIds = selectedProjectActorIds(domain, editor, session.actorProjection);
      if (memberActorIds.length === 0) {
        throw new ProjectDomainError("OBJECT_EMPTY_SELECTION", "请先完整选择对象或游离结构体。");
      }
      const updated = domain.commands.updatePrefabDefinitionFromSelection(definitionId, memberActorIds);
      affectedInstanceIds = updated.affectedInstanceIds;
      setAutoSaveNotice({ text: `预制件已更新到版本 ${updated.contentRevision}，并刷新 ${updated.affectedInstanceIds.length} 个实例。` });
    }, { affectedPrefabInstanceIds: () => affectedInstanceIds });
  }, [runProjectAction]);

  const deleteProjectPrefab = useCallback((definitionId: string) => {
    void (async () => {
      const session = projectSessionRef.current;
      const definition = session?.model?.prefabDefinition(definitionId);
      if (!session || !definition) return;
      const instanceIds = session.model?.referenceIndex.byDefinition[definitionId] ?? [];
      if (instanceIds.length > 0) {
        const detachAll = await askConfirm({
          title: `预制件「${definition.name}」仍有 ${instanceIds.length} 个实例`,
          message: "删除预制件前必须先处理全部引用。",
          details: [...instanceIds],
          note: "继续会把每个实例转换为普通对象；取消后可在预览列表中定位实例。",
          confirmLabel: "全部解除关联后删除",
          cancelLabel: "定位实例 / 取消",
          danger: true,
        });
        if (!detachAll || projectSessionRef.current !== session) {
          setAutoSaveNotice({ text: `未删除预制件；请在预制件列表中处理 ${instanceIds.length} 个引用实例。` });
          return;
        }
        runProjectAction("解除全部实例关联并删除预制件", (active, domain, editor) => {
          for (const instanceId of instanceIds) {
            const instance = domain.prefabInstance(instanceId);
            const currentDefinition = instance ? domain.prefabDefinition(instance.definitionId) : null;
            if (!instance || !currentDefinition) {
              throw new ProjectDomainError("PREFAB_BROKEN_REFERENCE", `预制件实例 ${instanceId} 无法解析。`);
            }
            const resolved = domain.resolvePrefabInstance(instanceId);
            const detached = domain.commands.detachPrefabInstance(instanceId);
            let editorIds: readonly number[] = [];
            useEditorStore.getState().mutate((liveModel) => {
              if (liveModel === editor) editorIds = materializeDetachedPrefab(liveModel, resolved);
            });
            if (editorIds.length !== currentDefinition.objectTemplate.actors.length) {
              throw new Error(`预制件实例 ${instanceId} 未能完整解除关联。`);
            }
            currentDefinition.objectTemplate.actors.forEach((actor, index) => {
              const projectId = detached.actorIdMap[actor.id];
              if (projectId) active.actorProjection.set(editorIds[index], projectId);
            });
          }
          domain.commands.deletePrefabDefinition(definitionId);
        });
        return;
      }
      const confirmed = await askConfirm({
        title: `删除预制件「${definition.name}」？`,
        message: "预制件删除后无法直接恢复。",
        note: "该操作可通过统一 Undo 恢复。",
        confirmLabel: "删除预制件",
        danger: true,
      });
      if (confirmed && projectSessionRef.current === session) {
        runProjectAction("删除预制件", (_session, domain) => {
          domain.commands.deletePrefabDefinition(definitionId);
        });
      }
    })();
  }, [runProjectAction, setAutoSaveNotice]);

  const beginProjectExchange = useCallback((): boolean => {
    if (prefabEditSessionRef.current || projectExchangeBusyRef.current || saveInFlightRef.current) return false;
    projectExchangeBusyRef.current = true;
    setProjectExchangeBusy(true);
    return true;
  }, []);

  const finishProjectExchange = useCallback((): void => {
    projectExchangeBusyRef.current = false;
    setProjectExchangeBusy(false);
  }, []);

  const saveUgcpPrefabDraft = useCallback((): void => {
    const stage = prefabEditSessionRef.current;
    if (!stage || stage.kind !== "ugcp-preview") return;
    const editor = useEditorStore.getState();
    const controller = controllerRef.current;
    if (projectExchangeBusyRef.current || saveInFlightRef.current) return;
    if (editor.model !== stage.model || editor.drag || editor.editJobActive
      || controller?.hasActiveEditGesture()) {
      setError("请先完成当前编辑操作，再保存 UGCP。");
      return;
    }
    if (!stage.model.dirty) {
      setAutoSaveNotice({ text: "UGCP 已与原文件同步。" });
      return;
    }
    if (!editor.beginEditJob(stage.model)) return;
    projectExchangeBusyRef.current = true;
    setProjectExchangeBusy(true);

    void (async () => {
      const savedContentRevision = stage.model.contentRevision;
      let prepared: Awaited<ReturnType<typeof prepareUgcpPrefabDraftWrite>> | null = null;
      let nextStage: UgcpPrefabPreviewSession | null = null;
      try {
        setError(null);
        const versions = buildVersionManifest(CURRENT_PRODUCT_RELEASE);
        prepared = await prepareUgcpPrefabDraftWrite(
          stage,
          stage.sourcePackage,
          stage.packageLocalIdByTemplateActorId,
          {
            exportedAt: new Date().toISOString(),
            exporter: {
              productVersion: CURRENT_PRODUCT_RELEASE,
              packageVersion: versions.packageVersion,
              ugcpSchemaVersion: UGCP_SCHEMA_VERSION,
              commit: import.meta.env.VITE_GIT_COMMIT || "development",
            },
          },
        );
        if (prefabEditSessionRef.current !== stage || useEditorStore.getState().model !== stage.model) return;

        const currentArchive = new Uint8Array((await readMapFile(
          stage.sourceId,
          MAX_UGCP_COMPRESSED_BYTES,
        )).bytes);
        if (await ugcpArchiveDigest(currentArchive) !== stage.sourcePackage.packageDigest) {
          throw new Error("原 UGCP 文件已在外部发生变化；为避免覆盖较新的内容，已停止写入。");
        }
        await writeMapFile(stage.sourceId, prepared.archive);
        nextStage = {
          ...stage,
          packageId: prepared.package.manifest.packageId,
          sourcePackage: prepared.package,
          sourceTemplate: prepared.sourceTemplate,
          templateActorIdByEditorId: prepared.templateActorIdByEditorId,
          packageLocalIdByTemplateActorId: prepared.packageLocalIdByTemplateActorId,
        };
      } catch (caught) {
        if (!prepared) {
          setError(`UGCP 保存编码失败：${projectCommandMessage(caught)}`);
          return;
        }
        const detail = projectCommandMessage(caught);
        const saveCopy = await askConfirm({
          title: "无法覆盖原 UGCP",
          message: detail,
          note: "草稿仍完整保留；可将已验证的修改另存为新的 .ugcp 副本。",
          confirmLabel: "另存副本",
          cancelLabel: "保留草稿",
        });
        if (!saveCopy || prefabEditSessionRef.current !== stage) {
          setError(`UGCP 保存失败：${detail}`);
          return;
        }
        try {
          const saved = await saveMapFile(prepared.archive, stage.sourceName);
          if (saved) {
            setError(null);
            setAutoSaveNotice({ text: "已另存 UGCP 副本；原文件未修改，当前草稿仍保留为未保存状态。" });
          }
        } catch (copyError) {
          setError(`UGCP 另存失败：${projectCommandMessage(copyError)}`);
        }
      } finally {
        editor.endEditJob(stage.model);
        if (nextStage && prefabEditSessionRef.current === stage
          && useEditorStore.getState().model === stage.model) {
          useEditorStore.getState().markSaved(stage.model, savedContentRevision);
          publishPrefabEditSession(nextStage);
          setRootsRevision((revision) => revision + 1);
          setAutoSaveNotice({ text: `已保存 UGCP「${stage.sourceName}」。` });
        }
        finishProjectExchange();
      }
    })();
  }, [finishProjectExchange, publishPrefabEditSession, setError]);

  /** Register a Project-only exchange command at the Editor cursor where it committed. */
  const recordProjectExchangeHistory = useCallback((
    session: AuthoringProjectSession,
    editor: EditorModel,
    label: string,
    domainUndoDepthBefore: number,
    changed: boolean,
  ): void => {
    const domain = session.model;
    if (!domain || !changed) return;
    discardEditorRedoBranch(editor);
    const editorState = editor.historyStateToken;
    const editorContentRevision = editor.contentRevision;
    projectHistoryBridgeRef.current.undo.push({
      session,
      editor,
      label,
      domainUndoDepthBefore,
      domainUndoDepthAfter: domain.undoDepth,
      editorStateBefore: editorState,
      editorStateAfter: editorState,
      editorContentRevisionBefore: editorContentRevision,
      editorContentRevisionAfter: editorContentRevision,
      domainChanged: true,
    });
    projectHistoryBridgeRef.current.redo = [];
  }, []);

  const exportProjectPrefabDefinition = useCallback((definitionId: string) => {
    void (async () => {
      if (!beginProjectExchange()) return;
      const session = projectSessionRef.current;
      const domain = session?.model ?? null;
      const editor = useEditorStore.getState().model;
      try {
        if (!session || !domain || !editor) throw new Error("当前没有可导出预制件的项目。");
        if (session.readOnlyReason) throw new Error(`项目为只读：${session.readOnlyReason}`);
        requireReleaseFeature(session.release, "ugcpExchange");
        const definition = domain.prefabDefinition(definitionId);
        if (!definition) throw new ProjectDomainError("PROJECT_ENTITY_NOT_FOUND", `预制件 ${definitionId} 不存在。`);
        setError(null);
        // Ask where the package goes while the click that started this export
        // is still a live gesture: packaging can outlast that window.
        const target = await pickSaveFileTarget(`${exportStem(definition.name)}.ugcp`);
        if (!target) return;
        const versions = buildVersionManifest(session.release);
        const prepared = await prepareProjectPrefabUgcp(domain, definitionId, {
          exportedAt: new Date().toISOString(),
          exporter: {
            productVersion: session.release,
            packageVersion: versions.packageVersion,
            ugcpSchemaVersion: UGCP_SCHEMA_VERSION,
            commit: import.meta.env.VITE_GIT_COMMIT || "development",
          },
        });
        await target.write(prepared.archive);
        if (!target.confirmed) {
          setAutoSaveNotice({ text: "已触发 .ugcp 下载；浏览器无法确认文件是否落盘，因此未记录导出结果。" });
          return;
        }
        if (projectSessionRef.current !== session || session.model !== domain
          || useEditorStore.getState().model !== editor) {
          return;
        }
        const domainUndoDepthBefore = domain.undoDepth;
        const result = await finalizeProjectPrefabUgcp(domain, prepared, prepared.archive);
        recordProjectExchangeHistory(session, editor, "导出预制件 .ugcp", domainUndoDepthBefore, result.changed);
        publishProjectSession(session);
        setAutoSaveNotice({ text: `已导出预制件「${definition.name}」并记录导出结果。` });
      } catch (caught) {
        setError(`UGCP 导出失败：${projectCommandMessage(caught)}`);
      } finally {
        finishProjectExchange();
      }
    })();
  }, [
    beginProjectExchange, finishProjectExchange, publishProjectSession,
    recordProjectExchangeHistory, setError,
  ]);

  const previewUgcpPrefabPackage = useCallback((input: MapSource) => {
    const activeStage = prefabEditSessionRef.current;
    if (activeStage) {
      setError(prefabStageBlockingMessage(activeStage, "预览其他预制件"));
      return;
    }
    void (async () => {
      if (!beginProjectExchange()) return;
      const editor = useEditorStore.getState();
      const mapModel = editor.model;
      const controller = controllerRef.current;
      try {
        if (!controller) throw new Error("查看器尚未初始化。");
        if (editor.drag || editor.editJobActive || controller.hasActiveEditGesture()) {
          throw new Error("请先完成当前编辑操作，再预览 UGCP 草稿。");
        }
        requireReleaseFeature(CURRENT_PRODUCT_RELEASE, "ugcpExchange");
        setError(null);
        const archive = await readBoundedUgcpArchive(input);
        const prepared = await prepareUgcpPrefabPreview(archive);
        await librariesRef.current?.ready;
        const currentEditor = useEditorStore.getState();
        if (currentEditor.model !== mapModel || controllerRef.current !== controller
          || prefabEditSessionRef.current || currentEditor.drag || currentEditor.editJobActive
          || controller.hasActiveEditGesture()) {
          return;
        }
        const catalog = useViewerStore.getState().itemCatalog;
        const layout = layoutStandalonePrefabEditor(prepared.template);
        const draft = createPrefabEditorDraft(prepared.template, layout.grid, {
          editorCellOffset: layout.editorCellOffset,
          paintableItemIds: catalog?.paintableItemIds ?? null,
          transformModes: catalog
            ? new Map([...catalog.byId].map(([itemId, item]) => (
              [itemId, item.transformMode] as [number, PersistentTransformMode]
            )))
            : null,
        });
        const stage: UgcpPrefabPreviewSession = {
          ...draft,
          kind: "ugcp-preview",
          packageId: prepared.packageId,
          sourceId: input.sourceId,
          sourceName: input.name,
          sourcePackage: prepared.sourcePackage,
          packageLocalIdByTemplateActorId: prepared.packageLocalIdByTemplateActorId,
          definitionName: prepared.definitionName,
          mapModel,
          mapGrid: mapModel?.bounds ?? mapGrid,
          mapCamera: controller.cameraPose(),
          mapEditing: currentEditor.enabled,
        };
        cancelPrefabPlacement();
        useClipboardStore.getState().endPaste();
        currentEditor.setPendingPair(null);
        currentEditor.setConnecting(null);
        setMapSettingsOpen(false);
        setMapOptimizationKind(null);
        setSelectionParametersSession(null);
        setTowerModuleSettingsSession(null);
        setImageToolOpen(false);
        setTextToolOpen(false);
        setModelToolOpen(false);
        setEditMenu(null);
        setPrefabObjectPreviewTarget(null);
        activatePrefabStage(stage);
        const missingItems = prepared.sourcePackage.dependencies.itemIds.filter((itemId) => !catalog?.byId.has(itemId));
        if (missingItems.length > 0) {
          setAutoSaveNotice({
            text: `UGCP 已独立打开；${missingItems.length} 个物件资源不可用，当前以占位对象显示。`,
          });
        }
      } catch (caught) {
        setError(`UGCP 独立编辑打开失败：${projectCommandMessage(caught)}`);
      } finally {
        finishProjectExchange();
      }
    })();
  }, [
    activatePrefabStage, beginProjectExchange, cancelPrefabPlacement,
    finishProjectExchange, mapGrid, setError,
  ]);

  const importProjectUgcp = useCallback((input: File | MapSource) => {
    void (async () => {
      if (!beginProjectExchange()) return;
      const session = projectSessionRef.current;
      const domain = session?.model ?? null;
      const editor = useEditorStore.getState().model;
      try {
        if (!session || !domain || !editor) throw new Error("当前没有可接收 UGCP 的项目。");
        if (session.readOnlyReason) throw new Error(`项目为只读：${session.readOnlyReason}`);
        requireReleaseFeature(session.release, "ugcpExchange");
        setError(null);
        const archive = await readBoundedUgcpArchive(input);
        const dependencyPolicy = projectUgcpDependencyPolicy(
          domain,
          useViewerStore.getState().itemCatalog,
        );
        const attempt = async (
          lineageConflict: "reject" | "replace" | "fork",
          forkLineageId?: string,
        ) => {
          const domainUndoDepthBefore = domain.undoDepth;
          const result = await importProjectPrefabUgcp(domain, archive, dependencyPolicy, {
            lineageConflict,
            ...(forkLineageId === undefined ? {} : { forkLineageId }),
          });
          return { domainUndoDepthBefore, result };
        };

        let committed: Awaited<ReturnType<typeof attempt>>;
        try {
          committed = await attempt("reject");
        } catch (caught) {
          if (!(caught instanceof UgcpError) || caught.code !== "LINEAGE_CONTENT_CONFLICT") throw caught;
          const replace = await askConfirm({
            title: "UGCP 来源内容冲突",
            message: "该来源已存在，但包内容不同。替换会更新既有预制件及其全部实例。",
            note: "替换前会验证所有实例的变换能力；任何一个不兼容都不会写入项目。",
            confirmLabel: "替换既有预制件",
            cancelLabel: "不替换",
            danger: true,
          });
          if (projectSessionRef.current !== session || session.model !== domain) return;
          if (replace) {
            committed = await attempt("replace");
          } else {
            const fork = await askConfirm({
              title: "改为独立副本导入？",
              message: "将保留既有预制件，并以新的来源标识创建独立副本。",
              note: "取消将不更改项目。",
              confirmLabel: "导入为新预制件",
              cancelLabel: "取消导入",
            });
            if (!fork || projectSessionRef.current !== session || session.model !== domain) return;
            committed = await attempt("fork", randomUuid());
          }
        }
        if (projectSessionRef.current !== session || session.model !== domain
          || useEditorStore.getState().model !== editor) {
          return;
        }
        recordProjectExchangeHistory(
          session,
          editor,
          "导入预制件 .ugcp",
          committed.domainUndoDepthBefore,
          committed.result.command.changed,
        );
        publishProjectSession(session);
        const statusText: Record<typeof committed.result.plan.status, string> = {
          "already-imported": "包已导入，无需重复处理",
          idempotent: "已登记同内容的新导入记录",
          inserted: "已创建预制件",
          replaced: "已替换既有预制件",
          forked: "已导入为新的独立预制件",
        };
        setAutoSaveNotice({ text: `UGCP 导入完成：${statusText[committed.result.plan.status]}。` });
      } catch (caught) {
        setError(`UGCP 导入失败：${projectCommandMessage(caught)}`);
      } finally {
        finishProjectExchange();
      }
    })();
  }, [
    beginProjectExchange, finishProjectExchange, publishProjectSession,
    recordProjectExchangeHistory, setError,
  ]);

  const projectPreview = useMemo(() => {
    void projectDomainUiRevision;
    const preview = projectPreviewFromModel(projectSession?.model ?? null, projectSession?.readOnlyReason ?? undefined);
    if (!prefabEditSession || prefabEditSession.kind !== "project") return preview;
    return {
      ...preview,
      prefabs: preview.prefabs.map((item) => item.id === prefabEditSession.definitionId
        ? { ...item, status: "editing" as const }
        : item),
    };
  }, [prefabEditSession, projectDomainUiRevision, projectSession]);
  const selectedProjectObject = useMemo(
    () => prefabEditSession
      ? undefined
      : selectedWholeObjectPreview(projectPreview, projectPreviewSelection),
    [prefabEditSession, projectPreview, projectPreviewSelection],
  );

  const mapStructureEditor = prefabEditSession?.model ?? editModel;
  const mapStructureActorRevision = mapStructureEditor?.structureRevision ?? 0;
  const currentMapStructure = useMemo(() => {
    void mapStructureActorRevision;
    void projectDomainUiRevision;
    if (prefabEditSession && prefabStageStructure) {
      return buildCurrentMapStructure({
        projectKey: prefabEditSession.kind === "ugcp-preview"
          ? `ugcp:${prefabEditSession.sourceId}`
          : `project-prefab:${prefabEditSession.definitionId}`,
        mapName: prefabEditSession.definitionName,
        actors: prefabStageStructure.actors,
        sceneObjects: prefabStageStructure.objects,
      }, mapOptimizationItemNames);
    }
    if (!currentMap) return EMPTY_CURRENT_MAP_STRUCTURE;

    const snapshot = projectSession?.model?.toSnapshot() ?? null;
    const liveActors = mapStructureEditor?.savedActors().map((actor) => ({
      id: projectSession?.actorProjection.get(actor.id) ?? `editor:${actor.id}`,
      ...(actor.id >= 0 ? { nativeId: actor.id } : {}),
      itemId: actor.itemId,
      actorId: actor.actorId,
    })) ?? snapshot?.actors ?? [];
    return buildCurrentMapStructure({
      projectKey: snapshot?.project.id ?? currentMap.sceneKey,
      mapName: snapshot?.project.projectSettings.mapName || snapshot?.project.name || currentMap.name,
      actors: liveActors,
      sceneObjects: snapshot?.sceneObjects,
      prefabDefinitions: snapshot?.prefabDefinitions,
      prefabInstances: snapshot?.prefabInstances,
      ...(projectSession?.readOnlyReason ? { readOnlyReason: projectSession.readOnlyReason } : {}),
    }, mapOptimizationItemNames);
  }, [
    currentMap, mapOptimizationItemNames, mapStructureActorRevision, mapStructureEditor,
    prefabEditSession, prefabStageStructure, projectDomainUiRevision, projectSession,
  ]);

  const selectCurrentMapEntity = useCallback((target: CurrentMapStructureSelectionTarget) => {
    const activeStage = prefabEditSessionRef.current;
    const editorState = useEditorStore.getState();
    const editor = editorState.model;
    if (!editor || editorState.drag || editorState.editJobActive) return;
    if (activeStage && editor !== activeStage.model) return;
    const session = projectSessionRef.current;
    let editorIds: number[] = [];

    if (activeStage) {
      if (target.kind === "object") {
        editorIds = prefabEditorObjectIds(activeStage, target.id);
      } else if (target.kind === "actor") {
        const parsedEditorId = target.id.startsWith("editor:")
          ? Number(target.id.slice("editor:".length))
          : target.editorId;
        if (parsedEditorId !== undefined && Number.isInteger(parsedEditorId)
          && editor.actor(parsedEditorId) !== null) editorIds = [parsedEditorId];
      }
    } else if (target.kind === "prefab-instance-object") {
      editorIds = [...projectedEditorIdsForPrefabObject(editor, target.instanceId, target.memberActorIds)];
    } else if (target.kind === "prefab-instance") {
      editorIds = [...editor.projectedActorIds(target.id)];
    } else if (target.kind === "object") {
      const object = session?.model?.sceneObjects.find((candidate) => candidate.id === target.id);
      if (object && session?.model) {
        const actors = object.memberActorIds
          .map((actorId) => session.model?.actor(actorId) ?? null)
          .filter((actor): actor is ProjectActorRecord => actor !== null);
        editorIds = [...editorIdsForProjectActors(editor, actors, session.actorProjection).values()];
      }
    } else if (session?.model) {
      const actor = session.model.actor(target.id);
      if (actor) {
        editorIds = [...editorIdsForProjectActors(editor, [actor], session.actorProjection).values()];
      }
    } else {
      const parsedEditorId = target.id.startsWith("editor:")
        ? Number(target.id.slice("editor:".length))
        : target.editorId;
      if (parsedEditorId !== undefined && Number.isInteger(parsedEditorId)
        && editor.actor(parsedEditorId) !== null) editorIds = [parsedEditorId];
    }

    if (editorIds.length === 0) {
      setPrefabObjectPreviewTarget(null);
      return;
    }
    editorState.mutate((current) => {
      if (current === editor) current.select(editorIds);
    });
    // Outside edit mode the viewport pick and the tree are one selection.
    if (!editorState.enabled) controllerRef.current?.clearViewSelection();
    setPrefabObjectPreviewTarget(target.kind === "prefab-instance-object" ? target : null);
  }, []);

  const projectAuthoringAvailable = Boolean(
    projectSession?.model
    && editModel
    && editing
    && !projectSession.readOnlyReason
    && !generatedUnsaved
    && !prefabEditSession
  );

  const projectCommands = useMemo<ProjectPreviewCommands>(() => ({
    selection: projectPreviewSelection,
    disabled: busy || !projectAuthoringAvailable,
    onCreateObject: createProjectObject,
    onCreatePrefabFromSelection: createProjectPrefabFromSelection,
    onTransformObject: transformProjectObject,
    onCopyObject: copyProjectObject,
    onDeleteObject: deleteProjectObject,
    onUnpackObject: unpackProjectObject,
    onCreatePrefab: createProjectPrefab,
    onReplaceObjectWithPrefab: replaceProjectObjectWithPrefab,
    onBeginPrefabPlacement: beginProjectPrefabPlacement,
    onEditPrefab: beginProjectPrefabEditing,
    onDetachPrefabInstance: detachProjectPrefabInstance,
    onCopyPrefabInstance: copyProjectPrefabInstance,
    onTransformPrefabInstance: transformProjectPrefabInstance,
    onDeletePrefabInstance: deleteProjectPrefabInstance,
    onUpdatePrefabFromSelection: updateProjectPrefabFromSelection,
    onPropagatePrefab: propagateProjectPrefab,
    onDeletePrefab: deleteProjectPrefab,
    onExportPrefabDefinition: exportProjectPrefabDefinition,
    onImportUgcp: importProjectUgcp,
  }), [
    busy, copyProjectObject, copyProjectPrefabInstance, createProjectObject, createProjectPrefab,
    beginProjectPrefabEditing, beginProjectPrefabPlacement, createProjectPrefabFromSelection,
    deleteProjectObject, deleteProjectPrefab, deleteProjectPrefabInstance,
    detachProjectPrefabInstance, exportProjectPrefabDefinition, importProjectUgcp,
    projectAuthoringAvailable, projectPreviewSelection, propagateProjectPrefab, replaceProjectObjectWithPrefab,
    transformProjectObject, transformProjectPrefabInstance,
    unpackProjectObject, updateProjectPrefabFromSelection,
  ]);

  /**
   * Write the current edit snapshot.
   *
   * Both a manual overwrite and autosave are write-only checkpoints: they keep
   * the live model, selection and undo stack, and record only which content
   * revision successfully reached disk. Later saves still apply the cumulative
   * plan to the original source, so the model's source record indices remain
   * valid. A foreground save differs only in the progress and error UI it owns.
   */
  // 中文：保存入口——同步编辑器到工程域，再交给 SaveCoordinator 落盘。
  const saveEdits = useCallback(async (
    mode: "overwrite" | "copy" | "recovery",
    options: {
      background?: boolean;
      expectedModel?: EditorModel;
      onRepaired?: (count: number) => void;
    } = {},
  ): Promise<boolean> => {
    const activeStage = prefabEditSessionRef.current;
    if (activeStage) {
      if (!options.background) setError(prefabStageBlockingMessage(activeStage, "保存项目"));
      return false;
    }
    if (saveInFlightRef.current || projectExchangeBusyRef.current) return false;
    const editor = useEditorStore.getState();
    if (editor.drag || editor.editJobActive) return false;
    const model = editor.model;
    const session = projectSessionRef.current;
    const map = useViewerStore.getState().currentMap;
    if (generatedUnsavedRef.current && !session) {
      if (!options.background) setError("生成预览是仅导出会话；请使用“导出为 .data”，不能写入先前项目。");
      return false;
    }
    if (!session || !session.model || !model || !map) return false;
    if (options.expectedModel && options.expectedModel !== model) return false;
    if (session.readOnlyReason) {
      if (!options.background) setError(`项目为只读：${session.readOnlyReason}`);
      return false;
    }
    if (generatedUnsavedRef.current) {
      if (!options.background) setError("当前生成预览尚未形成可重放 EditPlan；请先显式导出 .data，或撤回预览后保存项目。");
      return false;
    }
    if (mode === "overwrite" && !session.coordinator.dirty) return true;
    if (mode === "recovery" && (!session.recoveryTarget || session.recoveryProtected)) return false;
    const background = options.background === true;
    const wantsCopyTarget = mode !== "recovery" && (mode === "copy" || !session.target);
    if (background && wantsCopyTarget) return false;
    const target = mode === "recovery" ? session.recoveryTarget : session.target;
    const sameSession = (): boolean => projectSessionRef.current === session
      && useEditorStore.getState().model === model
      && useViewerStore.getState().currentMap?.sceneKey === map.sceneKey;
    const sessionCurrent = (): boolean => sameSession()
      && (wantsCopyTarget || (mode === "recovery" ? session.recoveryTarget : session.target) === target);
    saveInFlightRef.current = true;
    let settleSave = (): void => undefined;
    const settled = new Promise<void>((resolve) => { settleSave = resolve; });
    saveSettledRef.current = settled;
    if (!background) {
      setError(null);
      setPhase("saving-project");
    }
    let journalUnavailable = false;
    try {
      // Acquire a destination or directory grant while the save click is fresh,
      // before synchronizing the scene or encoding a potentially large project.
      const copyTarget = wantsCopyTarget
        ? await pickSaveFileTarget(cugcFileName(session.suggestedFileName))
        : null;
      if (!sessionCurrent()) return false;
      if (wantsCopyTarget && !copyTarget) {
        if (!background) setPhase("ready");
        return false;
      }
      if (!background && !wantsCopyTarget && target?.kind === "main") {
        await prepareSaveTarget(target);
      }
      if (!sessionCurrent()) return false;
      const currentEditor = useEditorStore.getState();
      if (currentEditor.drag || currentEditor.editJobActive || prefabEditSessionRef.current) {
        if (!background) setPhase("ready");
        return false;
      }
      const domainUndoDepthBeforeSync = session.model.undoDepth;
      session.actorProjection = synchronizeProjectMaterialization(
        session.model,
        model,
        session.actorProjection,
      );
      // A changed synchronization is a real Project branch commit and has
      // already discarded ProjectModel's redo stack. Cover every retained Editor
      // content transition before encoding or writing, so a failed save cannot
      // strand the hidden Project command outside unified Undo/Redo.
      if (session.model.undoDepth !== domainUndoDepthBeforeSync) {
        replaceProjectProjectionCoverage(projectHistoryBridgeRef.current, session, model);
        publishProjectSession(session);
      }
      const contentRevision = model.contentRevision;
      const domainRevision = session.model.currentRevision;
      const livePlan = model.plan(useViewerStore.getState().itemCatalog?.itemParams);
      const editPlanChain = Object.freeze([...session.baseEditPlanChain, livePlan]);
      const snapshotRevision = authoringRevision(session);
      setActiveSaveRevision(snapshotRevision);
      const commitId = randomUuid();
      const versions = buildVersionManifest(session.release);
      const payloadOptions = {
        persistedRevision: snapshotRevision,
        commitId,
        createdBy: {
          app: "calabiyau-map-engine",
          packageVersion: versions.packageVersion,
          commit: import.meta.env.VITE_GIT_COMMIT || "development",
        },
        optionalEntries: session.optionalEntries,
      };
      const candidate = await encodeCugcProject(session.model, editPlanChain, session.baseline, payloadOptions);
      if (!sessionCurrent()) return false;
      if (wantsCopyTarget && copyTarget) {
        await session.coordinator.downloadCopy({
          snapshotRevision,
          commitId,
          candidate,
          download: async (bytes) => { await copyTarget.write(bytes); },
        });
        if (!sessionCurrent()) return false;
        if (!background) setAutoSaveNotice({ text: "已导出 .cugc 副本；当前项目仍为 Dirty，且未绑定下载位置。" });
        setPhase("export-ready");
        window.setTimeout(() => { if (useViewerStore.getState().phase === "export-ready") setPhase("ready"); }, 1200);
        return true;
      }

      if (!target) return false;
      const result = await session.coordinator.save({
        snapshotRevision,
        commitId,
        candidate,
        target,
        expectedFingerprint: mode === "recovery"
          ? session.recoveryFingerprint
          : session.expectedFingerprint,
        ...(pendingSaveJournal
          ? { onPendingRecord: (record) => {
              try {
                pendingSaveJournal.write(record);
              } catch {
                // localStorage is only restart evidence. Quota/privacy failures
                // must not prevent SaveCoordinator from committing and verifying
                // the user's actual target.
                journalUnavailable = true;
              }
            } }
          : {}),
      });
      if (!sessionCurrent()) return false;
      try {
        pendingSaveJournal?.clear(session.coordinator.projectId, target.identity);
      } catch {
        journalUnavailable = true;
      }
      if (mode === "recovery") {
        session.recoveryFingerprint = result.fingerprint;
        session.recoveryProtected = false;
      } else {
        session.expectedFingerprint = result.fingerprint;
      }
      if (mode !== "recovery" && result.acknowledged) {
        useEditorStore.getState().markSaved(model, contentRevision);
        session.model.commands.acknowledgeSaved(domainRevision);
      }
      if (mode !== "recovery" && isNewDirectoryCugcSaveTarget(target)) {
        const created = target.createdSource();
        if (created) {
          const origin: WorkspaceMapOrigin = {
            kind: "source",
            sourceId: created.sourceId,
            relativePath: created.relativePath ?? created.name,
            fileKind: "cugc",
          };
          adoptOrigin(writableSource(origin));
          openWorkspaceMap({ map, origin, openedAt: Date.now() });
          setRootsRevision((revision) => revision + 1);
        }
      }
      publishProjectSession(session);
      if (journalUnavailable) {
        setAutoSaveNotice({ text: "项目已写入并回读确认，但浏览器无法更新崩溃恢复日志。" });
      }
      if (!background) setPhase("ready");
      return true;
    } catch (caught) {
      if (!sessionCurrent()) return false;
      if (isAbortError(caught)) {
        if (!background) setPhase("ready");
        return false;
      }
      if (!background) {
        setError(messageFor(caught));
        setPhase("error");
      } else if (useViewerStore.getState().error === null) {
        // Do not erase or replace an unrelated error just because a background
        // checkpoint failed. The usable scene remains in the ready phase.
        setError(`自动保存失败：${messageFor(caught)}`);
      }
      return false;
    } finally {
      saveInFlightRef.current = false;
      if (saveSettledRef.current === settled) saveSettledRef.current = null;
      settleSave();
      setActiveSaveRevision(null);
      if (!background && sameSession() && useViewerStore.getState().phase === "saving-project") {
        setPhase("ready");
      }
    }
  }, [adoptOrigin, openWorkspaceMap, pendingSaveJournal, publishProjectSession, setError, setPhase]);

  const mcpProjectCreateSceneObject = useCallback((name: string, editorActorIds: readonly number[]): string => {
    const session = projectSessionRef.current;
    const editor = useEditorStore.getState().model;
    if (!session?.model || !editor) throw new MapEngineAdapterError("PROJECT_UNAVAILABLE", "工程编辑器尚未就绪。");
    let objectId: string | null = null;
    const ok = runProjectAction("创建对象", (_active, domain) => {
      const memberActorIds = editorActorIds.map((editorId) => {
        const actor = editor.actor(editorId);
        if (!actor) throw new ProjectDomainError("PROJECT_ENTITY_NOT_FOUND", `结构体 ${editorId} 不存在。`);
        const projectActor = projectActorForEditor(domain, actor, session.actorProjection);
        if (!projectActor) throw new ProjectDomainError("PROJECT_ENTITY_NOT_FOUND", `结构体 ${editorId} 尚未同步到项目。`);
        return projectActor.id;
      });
      objectId = domain.commands.createSceneObject({ name, memberActorIds });
    });
    if (!ok || objectId === null) throw new MapEngineAdapterError("PROJECT_COMMAND_FAILED", "创建对象失败。");
    return objectId;
  }, [runProjectAction]);

  const mcpProjectDeleteSceneObject = useCallback((objectId: string): void => {
    const session = projectSessionRef.current;
    if (!session?.model) throw new MapEngineAdapterError("PROJECT_UNAVAILABLE", "工程编辑器尚未就绪。");
    const ok = runProjectAction("删除对象", (active, domain, editor) => {
      const object = domain.sceneObject(objectId);
      if (!object) throw new ProjectDomainError("PROJECT_ENTITY_NOT_FOUND", `对象 ${objectId} 不存在。`);
      const members = object.memberActorIds
        .map((id) => domain.actor(id))
        .filter((actor): actor is ProjectActorRecord => actor !== null);
      const editorIds = [...editorIdsForProjectActors(editor, members, active.actorProjection).values()];
      domain.commands.deleteSceneObject(objectId);
      useEditorStore.getState().mutate((liveModel) => {
        if (liveModel === editor) removeEditorActors(liveModel, "删除对象", editorIds);
      });
      for (const editorId of editorIds) active.actorProjection.delete(editorId);
    });
    if (!ok) throw new MapEngineAdapterError("PROJECT_COMMAND_FAILED", "删除对象失败。");
  }, [runProjectAction]);

  const mcpAdapter = useMemo(() => createMapEngineAdapter({
    getState: () => {
      const editor = useEditorStore.getState();
      const viewer = useViewerStore.getState();
      const session = projectSessionRef.current;
      const prefabActive = prefabEditSessionRef.current !== null;
      const history = combinedHistoryState(session, editor.model, prefabActive, projectHistoryBridgeRef.current);
      return {
        model: editor.model,
        project: session?.model ?? null,
        currentMap: viewer.currentMap,
        itemCatalog: viewer.itemCatalog,
        projectRevision: session?.model?.currentRevision ?? 0,
        phase: viewer.phase,
        editing: editor.enabled,
        tool: editor.tool,
        busy: editor.editJobActive || editor.drag !== null || saveInFlightRef.current
          || projectExchangeBusyRef.current || editor.pendingPair !== null
          || editor.connecting !== null || useClipboardStore.getState().pasting
          || pendingPrefabPlacementRef.current !== null,
        readOnly: Boolean(session?.readOnlyReason),
        readOnlyReason: session?.readOnlyReason ?? null,
        preview: generatedUnsavedRef.current || prefabActive,
        dirty: (session?.coordinator.dirty ?? editor.model?.dirty ?? false) || generatedUnsavedRef.current,
        ...history,
        dragActive: editor.drag !== null,
        busyReasons: [
          ...(editor.drag !== null ? ["drag"] : []),
          ...(editor.editJobActive ? ["edit_job"] : []),
          ...(saveInFlightRef.current ? ["save"] : []),
          ...(projectExchangeBusyRef.current ? ["project_exchange"] : []),
          ...(editor.pendingPair !== null ? ["pending_pair"] : []),
          ...(editor.connecting !== null ? ["connecting"] : []),
          ...(useClipboardStore.getState().pasting ? ["pasting"] : []),
          ...(pendingPrefabPlacementRef.current !== null ? ["prefab_placement"] : []),
        ],
        historyJumpAvailable: editor.model?.historyJumpAvailable === true,
        requiresCoordinatedTraversal: history.requiresCoordinatedTraversal ?? false,
      };
    },
    mutate: (run) => useEditorStore.getState().mutate(run),
    projectCreateSceneObject: mcpProjectCreateSceneObject,
    projectDeleteSceneObject: mcpProjectDeleteSceneObject,
    runHistory: (direction) => {
      let historyError: string | null = null;
      const unsubscribe = useViewerStore.subscribe((state) => {
        if (state.error !== null) historyError = state.error;
      });
      try {
        runHistory(direction);
      } finally {
        unsubscribe();
      }
      if (historyError) throw new MapEngineAdapterError("HISTORY_FAILED", historyError);
    },
    clearSelectionPreview: () => setPrefabObjectPreviewTarget(null),
    cameraPose: () => {
      const controller = controllerRef.current;
      if (!controller) throw new MapEngineAdapterError("SCENE_NOT_READY", "3D 场景尚未就绪。");
      return controller.cameraPose();
    },
    placeCamera: (position, target) => {
      const controller = controllerRef.current;
      if (!controller) throw new MapEngineAdapterError("SCENE_NOT_READY", "3D 场景尚未就绪。");
      controller.restoreCamera({ position, target });
      return controller.cameraPose();
    },
    captureView: (options) => {
      const controller = controllerRef.current;
      if (!controller) throw new MapEngineAdapterError("SCENE_NOT_READY", "3D 场景尚未就绪。");
      return controller.captureView(options);
    },
  }), [mcpProjectCreateSceneObject, mcpProjectDeleteSceneObject, runHistory]);
  useMapEngineMcpBridge(mcpAdapter);

  /** Materialize the current authoring snapshot as a game `.data` export only. */
  // 中文：只导出游戏原生 .data，不改动当前工程文件。
  const exportNativeData = useCallback(async (): Promise<boolean> => {
    const activeStage = prefabEditSessionRef.current;
    if (activeStage) {
      setError(prefabStageBlockingMessage(activeStage, "导出地图"));
      return false;
    }
    if (saveInFlightRef.current || projectExchangeBusyRef.current) return false;
    const editor = useEditorStore.getState();
    const model = editor.model;
    const session = projectSessionRef.current;
    const source = sourceBytesRef.current;
    const map = useViewerStore.getState().currentMap;
    const generatedPreview = generatedUnsavedRef.current;
    const domain = session?.model ?? null;
    if (!model || !source || !map || editor.drag || editor.editJobActive) return false;
    if (session?.readOnlyReason) {
      setError(`项目为只读，不能使用当前写入配置导出：${session.readOnlyReason}`);
      return false;
    }
    if (!generatedPreview && !domain) return false;
    saveInFlightRef.current = true;
    let settleSave = (): void => undefined;
    const settled = new Promise<void>((resolve) => { settleSave = resolve; });
    saveSettledRef.current = settled;
    setError(null);
    setPhase("exporting-data");
    try {
      // Ask where the file goes before compiling it: the export below can
      // easily outlast the click that asked for it.
      const target = await pickSaveFileTarget(copyFileNameFor(map, effectiveSettingsRef.current));
      if (!target) {
        setPhase("ready");
        return false;
      }
      if (!generatedPreview && session && domain) {
        const domainUndoDepthBeforeSync = domain.undoDepth;
        session.actorProjection = synchronizeProjectMaterialization(
          domain,
          model,
          session.actorProjection,
        );
        if (domain.undoDepth !== domainUndoDepthBeforeSync) {
          replaceProjectProjectionCoverage(projectHistoryBridgeRef.current, session, model);
          publishProjectSession(session);
        }
        await validateNativeBaseline(session.baseline, {
          parser: parseNativeBaselineBytes,
          projectSettings: { gameMode: domain.project.projectSettings.gameMode },
        });
      }
      // Freeze both plans only after Editor -> Project synchronization. A stale
      // domain snapshot could otherwise re-materialize an Object Actor that the
      // live Editor has just deleted.
      const plan = model.plan(useViewerStore.getState().itemCatalog?.itemParams);
      const editorWritten = await editMapFile(await copyMapSnapshot(source), plan);
      const domainPlan = !generatedPreview && session && domain
        ? projectDomainExportPlan(
            domain,
            model,
            plan.links ?? { pairs: [], groups: [] },
            session.actorProjection,
          )
        : null;
      const written = domainPlan
        ? await editMapFile(Uint8Array.from(editorWritten.bytes).buffer, domainPlan)
        : editorWritten;
      const verified = await parseNativeBaselineBytes(Uint8Array.from(written.bytes));
      if (verified.actorCount !== written.actorCount) {
        throw new Error(`导出回读 Actor 数不一致：写入 ${written.actorCount}，回读 ${verified.actorCount}。`);
      }
      await target.write(written.bytes);
      const repairedCount = (editorWritten.repairedCount ?? 0) + (domainPlan ? written.repairedCount ?? 0 : 0);
      setAutoSaveNotice({
        text: repairedCount
          ? `已导出 .data，并修复 ${repairedCount} 个游戏无法加载的记录；${generatedPreview ? "生成预览仍为未绑定状态。" : "项目保存状态未改变。"}`
          : generatedPreview
            ? "已导出生成预览 .data；预览仍未绑定项目文件。"
            : "已导出游戏 .data；项目保存状态未改变。",
      });
      setPhase("export-ready");
      window.setTimeout(() => { if (useViewerStore.getState().phase === "export-ready") setPhase("ready"); }, 1200);
      return true;
    } catch (caught) {
      setError(messageFor(caught));
      setPhase("error");
      return false;
    } finally {
      saveInFlightRef.current = false;
      if (saveSettledRef.current === settled) saveSettledRef.current = null;
      settleSave();
    }
  }, [publishProjectSession, setError, setPhase]);

  /** The latest `saveEdits`, so the autosave clock is never rebuilt under itself. */
  const saveEditsRef = useRef(saveEdits);
  useEffect(() => { saveEditsRef.current = saveEdits; }, [saveEdits]);

  // The autosave notice fades on its own; a save still running keeps its line up
  // until the save that follows replaces it.
  useEffect(() => {
    if (!autoSaveNotice || autoSaveNotice.pending) return;
    const timer = window.setTimeout(() => {
      setAutoSaveNotice((current) => current === autoSaveNotice ? null : current);
    }, 2600);
    return () => window.clearTimeout(timer);
  }, [autoSaveNotice]);

  /**
   * Autosave prefers the bound main CUGC when its directory grant is already
   * writable.  Missing permission, an unbound project, or a failed main commit
   * falls back to the isolated OPFS recovery slot without acknowledging Clean.
   */
  useEffect(() => {
    if (!settings.autoSave) return;
    const timer = window.setInterval(() => {
      const session = projectSessionRef.current;
      const mainTarget = session?.target ?? null;
      const recoveryTarget = session?.recoveryTarget ?? null;
      const model = useEditorStore.getState().model;
      const map = useViewerStore.getState().currentMap;
      const source = sourceBytesRef.current;
      if (saveInFlightRef.current || !session || (!mainTarget && !recoveryTarget) || !model || !map || !source) return;
      if (session.readOnlyReason || !session.coordinator.dirty) return;
      if (useEditorStore.getState().editJobActive) return;
      if (useViewerStore.getState().phase !== "ready") return;
      // A save is deliberately allowed while normal editing continues, but it
      // should not start in the middle of a pointer gesture.
      if (useEditorStore.getState().drag) return;
      // A generated preview cannot yet be represented by a replayable EditPlan.
      // `saveEdits` reports this on a foreground save; autosave quietly waits.
      if (generatedUnsavedRef.current) return;
      void (async () => {
        const sameSession = (): boolean => projectSessionRef.current === session
          && projectSessionRef.current?.target === mainTarget
          && projectSessionRef.current?.recoveryTarget === recoveryTarget
          && useEditorStore.getState().model === model
          && useViewerStore.getState().currentMap?.sceneKey === map.sceneKey
          && sourceBytesRef.current === source;
        if (!sameSession()) return;
        if (saveInFlightRef.current || useViewerStore.getState().phase !== "ready") return;
        if (useEditorStore.getState().model !== model || useEditorStore.getState().drag) return;
        if (projectSessionRef.current !== session || !session.coordinator.dirty || generatedUnsavedRef.current) return;

        let mainAllowed = false;
        if (mainTarget) {
          const directoryTarget = mainTarget as Partial<NewDirectoryCugcSaveTarget>;
          const permissionId = typeof directoryTarget.directoryId === "string"
            ? directoryTarget.directoryId
            : originRef.current?.sourceId ?? null;
          mainAllowed = permissionId !== null && await writeAllowed(permissionId);
          if (!sameSession() || saveInFlightRef.current || useViewerStore.getState().phase !== "ready") return;
        }
        if (!mainAllowed) {
          const recoveryCurrent = session.coordinator.lastRecoveryRevision === authoringRevision(session);
          if (!recoveryTarget || session.recoveryProtected || recoveryCurrent) return;
        }

        const pendingNotice: ToastNotice = {
          text: mainAllowed ? "正在自动保存主项目…" : "正在写入自动恢复槽…",
          pending: true,
        };
        setAutoSaveNotice(pendingNotice);
        const mainSaved = mainAllowed && await saveEditsRef.current("overwrite", {
          background: true,
          expectedModel: model,
        });
        if (!sameSession()) {
          setAutoSaveNotice((current) => current === pendingNotice ? null : current);
          return;
        }

        let recoverySaved = false;
        const recoveryCurrent = session.coordinator.lastRecoveryRevision === authoringRevision(session);
        if (!mainSaved
          && recoveryTarget
          && !session.recoveryProtected
          && !recoveryCurrent
          && session.coordinator.dirty) {
          recoverySaved = await saveEditsRef.current("recovery", {
            background: true,
            expectedModel: model,
          });
        }
        const stillSameSession = sameSession();
        // Only the save that published this pending notice may replace it. A
        // repair, a newer command, or a new session owns whatever it put there.
        setAutoSaveNotice((current) => current === pendingNotice
          ? !stillSameSession || (!mainSaved && !recoverySaved)
            ? null
            : mainSaved
              ? { text: `已自动保存 ${clockLabel(new Date())}` }
              : { text: `已写入 Recovery ${clockLabel(new Date())}；主项目仍为 Dirty` }
          : current);
      })();
    }, settings.autoSaveMinutes * 60_000);
    return () => window.clearInterval(timer);
  }, [settings.autoSave, settings.autoSaveMinutes]);

  /**
   * The editor's keyboard.
   *
   * On `window` and gated on edit mode, beside the camera's own listener rather
   * than inside it: these are commands against the model, and the camera has no
   * business knowing about a model. Transform mode uses Q/E/R, outside the
   * camera's WASD + Space/LAlt movement set, so one press has one owner.
   *
   * The touch overlay's command buttons reach the very same body through
   * `virtualEditorCommandRef`, with a stand-in event that carries no key and
   * names its command exactly -- so every gate below (read-only, live drag,
   * edit job, edit mode) applies to a finger just as it does to a key.
   */
  useEffect(() => {
    const runCommand = (
      event: EditorCommandEvent,
      matches: (command: ShortcutCommandId) => boolean,
      bindings: ShortcutBindings,
    ): void => {
      const editor = useEditorStore.getState();
      if (projectSessionRef.current?.readOnlyReason) {
        if (EDIT_GESTURE_BLOCKED_COMMANDS.find((command) => matches(command))) event.preventDefault();
        cancelPrefabPlacement();
        if (editor.enabled) editor.setEnabled(false);
        return;
      }
      // The controller is authoritative from pointer-down. Store mirroring is
      // intentionally frame-sized for some previews, so it cannot by itself
      // guard the first key pressed while a face, move or transform is held.
      const dragActive = editor.drag !== null || controllerRef.current?.hasActiveEditGesture() === true;
      const pointRegionPending = editor.drag?.kind === "region" && editor.drag.awaitingSecondPoint;
      // Every held gesture has an uncommitted final state. Do not let a
      // keyboard command swap the tool, clear its original region or start a
      // region job underneath it; pointer release still owns the commit. The
      // two-click region is the one exception: Esc explicitly cancels it.
      if (pointRegionPending && matches("editor-cancel")) {
        event.preventDefault();
        controllerRef.current?.cancelPointRegion();
        return;
      }
      if (EDIT_GESTURE_BLOCKED_COMMANDS.some((command) => (
        matches(command)
        && (dragActive || editor.editJobActive && command !== "region-apply")
      ))) {
        event.preventDefault();
        return;
      }
      if (matches("edit-mode")) {
        event.preventDefault();
        if (prefabEditSessionRef.current) return;
        if (useViewerStore.getState().currentMap) {
          if (editor.enabled) cancelPrefabPlacement();
          editor.setEnabled(!editor.enabled);
        }
        return;
      }
      if (!editor.enabled || !editor.model) return;
      if (pointRegionPending) {
        // Camera and global help bindings still reach their own listeners; no
        // model command may act on the preserved old selection or region box.
        return;
      }
      if (matches("tower-module-settings")) {
        event.preventDefault();
        if (!event.repeat) openTowerModuleSettings();
        return;
      }
      if (matches("selection-parameters")) {
        event.preventDefault();
        if (!event.repeat) openSelectionParameters();
        return;
      }
      const selection = editor.model.selection;
      const prefabInstanceId = projectedSelectionOwnerId(editor.model, selection);
      const clipboard = useClipboardStore.getState();
      if (matches("editor-redo")) {
        event.preventDefault();
        if (combinedCanRedo && historyAvailable(editor.drag)) runHistory("redo");
        return;
      }
      if (matches("editor-undo")) {
        event.preventDefault();
        if (combinedCanUndo && historyAvailable(editor.drag)) runHistory("undo");
        return;
      }
      if (matches("editor-copy") && selection.length) {
        event.preventDefault();
        copySelection();
        return;
      }
      if (matches("editor-copy") && editor.regionBox) {
        event.preventDefault();
        copyRegion();
        return;
      }
      if (matches("editor-cut") && selection.length) {
        event.preventDefault();
        cutSelection();
        return;
      }
      if (matches("editor-paste")) {
        event.preventDefault();
        cancelPrefabPlacement();
        clipboard.beginPaste();
        return;
      }
      if (matches("editor-duplicate") && selection.length) {
        event.preventDefault();
        if (prefabInstanceId) copyProjectPrefabInstance(prefabInstanceId);
        else editor.mutate((model) => model.duplicate(selection, [0, 0, 1]));
        return;
      }
      if (matches("editor-save")) {
        event.preventDefault();
        if (prefabEditSessionRef.current?.kind === "ugcp-preview") saveUgcpPrefabDraft();
        else void saveEdits(projectSessionRef.current?.target ? "overwrite" : "copy");
        return;
      }
      const tool = EDIT_TOOL_COMMANDS.find(([command]) => matches(command))?.[1];
      if (tool) {
        event.preventDefault();
        cancelPrefabPlacement();
        editor.setTool(tool);
        return;
      }
      const rotateDirection = matches("editor-rotate-counterclockwise") ? -1
        : matches("editor-rotate-clockwise") ? 1 : 0;
      if (rotateDirection !== 0 && pendingPrefabPlacementRef.current) {
        event.preventDefault();
        rotatePrefabPlacement(rotateDirection);
        return;
      }
      // The transformer's own three, and only while it is armed. R already
      // means "turn this a quarter" for every other tool, and taking that away
      // from four tools to give one of them a mode switch would be a bad trade;
      // scoping the chord to the mode that needs it costs nobody anything.
      if (editor.tool === "transform") {
        const unshifted = event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey
          ? {
            code: event.code,
            key: event.key,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
          }
          : null;
        const mode = TRANSFORM_MODE_COMMANDS.find(([command]) => (
          matches(command) || (unshifted && shortcutMatches(unshifted, command, bindings))
        ))?.[1];
        if (mode) {
          event.preventDefault();
          editor.setTransformMode(mode);
          return;
        }
      }
      if (rotateDirection !== 0) {
        event.preventDefault();
        // Turning the thing that is about to land, whichever that is: the
        // pending stamp, the selection, or the block on the cursor.
        if (clipboard.pasting) clipboard.rotatePaste(rotateDirection);
        else if (prefabInstanceId) transformProjectPrefabInstanceBy(prefabInstanceId, {
          kind: "rotate",
          rotation: [0, rotateDirection * 90, 0],
        });
        else if (selection.length) editor.mutate((model) => model.rotate(selection, rotateDirection));
        else editor.rotatePlacement(rotateDirection);
        return;
      }
      if (matches("editor-delete")) {
        if (!selection.length && !editor.regionBox) return;
        event.preventDefault();
        // A standing region is the active editor selection. Keep the box after
        // erasing so it can be reused, but do not queue one full scan per key repeat.
        if (editor.regionBox) {
          if (!event.repeat) applyRegion("erase");
        } else if (prefabInstanceId) deleteProjectPrefabInstance(prefabInstanceId);
        else editor.mutate((model) => model.erase(selection));
        return;
      }
      // A box does nothing to the map until it is pointed at a verb, and this
      // is the verb: whichever tool is armed, applied to the whole box at once.
      if (matches("region-apply")) {
        if (!editor.regionBox) return;
        event.preventDefault();
        const bindingModifiers = bindings["region-apply"].find((binding) => binding.code === event.code);
        applyRegion(REGION_ACTION_OF_TOOL[editor.tool], {
          ctrl: (event.ctrlKey || event.metaKey) && bindingModifiers?.primary !== true,
          shift: event.shiftKey && bindingModifiers?.shift !== true,
        });
        return;
      }
      // Innermost first: the stamp on the cursor, then the half-aimed kit or
      // half-built group, then the box standing in the map, then the selection.
      // Each is one press further from being gone.
      if (matches("editor-cancel")) {
        if (pendingPrefabPlacementRef.current) {
          event.preventDefault();
          cancelPrefabPlacement();
        }
        else if (clipboard.pasting) clipboard.endPaste();
        else if (editor.pendingPair) editor.setPendingPair(null);
        else if (editor.connecting) editor.setConnecting(null);
        else if (editor.drag?.kind === "region" && editor.drag.awaitingSecondPoint) {
          controllerRef.current?.cancelPointRegion();
        }
        else if (editor.regionBox) editor.setRegionBox(null);
        else if (prefabEditSessionRef.current) void closePrefabStage();
        else editor.mutate((model) => model.clearSelection());
        return;
      }
      // Page Up and Page Down belong to a drag while one is in progress: the
      // viewport is using them to lift its far corner off the ground, which is
      // the only way to reach a cell nothing has been built at yet. With no
      // drag but a box standing, they push its armed face -- the box is the
      // thing being shaped, and the selection can still be nudged with arrows.
      const verticalStep = matches("editor-move-up") ? 1 : matches("editor-move-down") ? -1 : 0;
      if (!editor.drag && editor.regionBox && verticalStep !== 0) {
        event.preventDefault();
        stepRegionFace(verticalStep);
        return;
      }
      const delta = dragActive ? null : controllerRef.current?.editorMoveDelta(matches);
      if (delta && selection.length) {
        event.preventDefault();
        const step = editor.tool === "transform" ? editor.transformMoveStep : 1;
        const compactSelection = editor.tool === "transform" && selection.some((id) => {
          const actor = editor.model?.actor(id);
          return actor !== null && actor !== undefined && editor.model?.transformModeOf(actor) === 1;
        });
        const moveDelta = scaledMoveDelta(delta, step, compactSelection);
        if (prefabInstanceId) transformProjectPrefabInstanceBy(prefabInstanceId, {
          kind: "translate",
          delta: prefabTranslationForCellDelta(moveDelta),
        });
        else editor.mutate((model) => model.move(selection, moveDelta));
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (viewportKeyboardBlocked(event.target)) return;
      const bindings = useShortcutStore.getState().bindings;
      runCommand(event, (command) => shortcutMatches(event, command, bindings), bindings);
    };
    const runVirtualCommand = (event: EditorCommandEvent, command: ShortcutCommandId): void => {
      runCommand(event, (candidate) => candidate === command, useShortcutStore.getState().bindings);
    };
    virtualEditorCommandRef.current = runVirtualCommand;
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (virtualEditorCommandRef.current === runVirtualCommand) virtualEditorCommandRef.current = null;
    };
  }, [
    applyRegion, cancelPrefabPlacement, closePrefabStage, combinedCanRedo, combinedCanUndo, copyProjectPrefabInstance, copyRegion, copySelection, cutSelection,
    deleteProjectPrefabInstance, openSelectionParameters, openTowerModuleSettings, runHistory, saveEdits, saveUgcpPrefabDraft,
    stepRegionFace, rotatePrefabPlacement, transformProjectPrefabInstanceBy,
  ]);

  const openEditMenu = useCallback((point: { x: number; y: number }) => {
    if (pendingPrefabPlacementRef.current) {
      cancelPrefabPlacement();
      return;
    }
    if (useEditorStore.getState().enabled) {
      // 设置 → 编辑与保存 decides which gesture owns the editor panel. In
      // box-selection mode the right button is left entirely to the camera.
      // 中文：框选模式下右键不再打开面板。
      if (useSettingsStore.getState().settings.selectionPanelTrigger !== "context-menu") return;
      setEditMenu(point);
      return;
    }
    // The read-only viewer has no editor column; its details are still asked
    // for by a right click, and only after an Actor has been picked.
    if (!useViewerStore.getState().selectedActor) return;
    setEditMenu(point);
  }, [cancelPrefabPlacement]);

  /**
   * A read-only pick, widened to what the authoring model selects as a unit.
   *
   * Same promotion as an edit-mode click (Object members together, a Prefab
   * instance whole). The viewport pick and the structure tree are one
   * selection outside edit mode, so a pick replaces a tree selection.
   */
  const handleViewPick = useCallback((id: number | null) => {
    const editor = useEditorStore.getState();
    const model = editor.model;
    let ids: readonly number[] = [];
    if (id !== null && model && model.actor(id) !== null) {
      const session = projectSessionRef.current;
      ids = session?.model && session.editorModel === model
        ? authoringSelectionForHit(session.model, model, session.actorProjection, id)
        : [id];
    }
    viewPickedIdsRef.current = ids;
    setViewPickedIds(ids);
    if (ids.length === 0) return;
    controllerRef.current?.setViewSelectionGroup(ids);
    if (model && model.selectionSize > 0 && !editor.enabled) {
      setPrefabObjectPreviewTarget(null);
      editor.mutate((current) => current.clearSelection());
    }
  }, []);

  // 中文：把 App 的回调打包给 SceneController，避免其随渲染重建。
  const callbacks = useMemo<SceneControllerCallbacks>(() => ({
    onMetrics: setMetrics,
    onSelection: setSelectedActor,
    onGpuChanged: (report, accelerated) => setActiveGpu({ report, accelerated }),
    onContextState: (state) => {
      if (state === "lost") setError("WebGL 上下文已丢失，正在等待浏览器恢复。");
      if (state === "restored") setError(null);
    },
    onEditHover: handleEditHover,
    onEditPick: handleEditPick,
    onEditDrag: handleEditDrag,
    onEditCommit: handleEditCommit,
    onEditMenu: openEditMenu,
    onTransformCommit: handleTransformCommit,
    onViewPick: handleViewPick,
  }), [handleEditCommit, handleEditDrag, handleEditHover, handleEditPick, handleTransformCommit, handleViewPick, openEditMenu, setError, setMetrics, setSelectedActor]);

  const toggleNavmesh = useCallback(() => {
    const next = !navmeshVisible;
    setNavmeshVisible(next);
    controllerRef.current?.setNavmeshVisible(next);
  }, [navmeshVisible, setNavmeshVisible]);
  const toggleGrid = useCallback(() => {
    const next = !gridVisible;
    setGridVisible(next);
    controllerRef.current?.setGridVisible(next);
  }, [gridVisible, setGridVisible]);
  // No toolbar switch any more; kept as a whole-layer diagnostic (e2e) that
  // the controller follows whenever the store changes.
  useEffect(() => {
    controllerRef.current?.setActorsVisible(actorsVisible);
  }, [actorsVisible]);
  /**
   * The 临时显示开关.
   *
   * With a selection: hide it, or show it again when every selected id is
   * already hidden. The selection is kept either way -- its outline marks
   * where hidden actors stood -- so two presses are a round trip, and a
   * hidden entity can also be selected again from the structure tree. With
   * nothing selected: show everything this edit session hid.
   * View state only -- never written to the file, never on the undo stack.
   */
  const toggleTemporaryVisibility = useCallback(() => {
    const editor = useEditorStore.getState();
    const model = editor.model;
    if (!model || editor.drag || editor.editJobActive) return;
    const visibility = useTemporaryVisibilityStore.getState();
    const selection = model.selection.length > 0
      ? model.selection
      : viewPickedIdsRef.current.filter((id) => model.actor(id) !== null);
    if (selection.length === 0) {
      const revealed = visibility.showAll(model);
      // Reselecting is the round trip in edit mode. Outside it the editor's
      // selection is not drawn, so selecting there would arm the button with
      // something the viewport does not show.
      if (revealed.length > 0 && editor.enabled) editor.mutate((current) => current.select(revealed));
      return;
    }
    const hidden = resolveTemporaryHidden(model, visibility.hiddenFor(model));
    // A toggle on the selection, which survives both ways: the outline stays
    // where the hidden actors stood, so the next press brings them back.
    if (selection.every((id) => hidden.has(id))) visibility.show(model, selection);
    else visibility.hide(model, selection);
  }, []);
  const temporaryVisibility = useMemo<TemporaryVisibilityToolbarState>(() => {
    void editRevision;
    void temporaryVisibilityRevision;
    const selection = editModel && editModel.selectionSize > 0
      ? editModel.selection
      : viewPickedIds.filter((id) => editModel?.actor(id) != null);
    const hidden = editModel
      ? resolveTemporaryHidden(editModel, useTemporaryVisibilityStore.getState().hiddenFor(editModel))
      : new Set<number>();
    return {
      selectedCount: selection.length,
      selectionHidden: selection.length > 0 && hidden.size > 0 && selection.every((id) => hidden.has(id)),
      hiddenCount: hidden.size,
      blocked: editJobActive || editDrag !== null,
    };
  }, [editDrag, editJobActive, editModel, editRevision, temporaryVisibilityRevision, viewPickedIds]);
  const toggleZeroScaleGlass = useCallback(() => {
    const next = !zeroScaleGlassVisible;
    setZeroScaleGlassVisible(next);
    controllerRef.current?.setZeroScaleGlassVisible(next);
  }, [zeroScaleGlassVisible, setZeroScaleGlassVisible]);
  const toggleLinks = useCallback(() => {
    const store = useViewPreferencesStore.getState();
    const next = !store.linksVisible;
    store.setLinksVisible(next);
    controllerRef.current?.setLinksVisible(next);
  }, []);

  const items = useMemo(() => (itemCatalog ? [...itemCatalog.byId.values()] : null), [itemCatalog]);
  /**
   * The box as it is right now.
   *
   * A drag's own copy while one is under way, and the store's the rest of the
   * time. The drag is already published per frame for the readout, so reading
   * the live numbers off it costs nothing extra -- and it keeps the panel's
   * fields moving with the hand rather than only at the end of the gesture.
   */
  const liveRegionBox = useMemo(() => {
    if (editDrag?.kind === "face") return editDrag.box;
    if (editDrag?.kind === "region") return editDrag.box;
    return regionBox;
  }, [editDrag, regionBox]);
  /**
   * The one readout being watched while building: what the next click does.
   *
   * Assembled from parts rather than one template because a drag adds to it
   * rather than replacing it -- the cell under the cursor still matters while a
   * box is being dragged out of it.
   */
  const hoverReadout = useMemo(() => {
    if (!editing) return null;
    const parts: string[] = [];
    if (pendingPrefabPlacement) {
      void projectDomainUiRevision;
      const definitionName = prefabPlacementPlan?.definitionName
        ?? preparedPrefabPlacement?.definitionName
        ?? projectSession?.model?.prefabDefinition(pendingPrefabPlacement.definitionId)?.name
        ?? pendingPrefabPlacement.definitionId;
      const facing = pendingPrefabPlacement.yawQuarterTurns * 90;
      parts.push(inputInterfaceMode === "touch"
        ? `放置「${definitionName}」 · 朝向 ${facing}° · 轻触场景放置`
        : `放置「${definitionName}」 · 朝向 ${facing}° · 左键放置 · Shift+左键连续 · R 旋转 · Esc/右键取消`);
      if (prefabPlacementPlan?.blockers[0]) parts.push(`不可放置：${prefabPlacementPlan.blockers[0].message}`);
      else if (prefabPlacementPlan?.warnings[0]) parts.push(`注意：${prefabPlacementPlan.warnings[0].message}`);
    }
    if (editHover) parts.push(`格 ${editHover.cell.join(", ")}${editHover.onSurface
      ? ""
      : editHover.planeAxis === 0 ? " · YZ 面（X 限位）" : " · XY 面（Z 限位）"}`);
    if (liveRegionBox) parts.push(`区域 ${boxSize(liveRegionBox).join("×")} · ${boxVolume(liveRegionBox)} 格`);
    // The one thing that reshapes a box without the hand doing it, so it says
    // so rather than leaving a box that has turned ninety degrees unexplained.
    if (editDrag?.kind === "region" && editDrag.replanted) parts.push("已贴到新面");
    if (editDrag?.kind === "region" && editDrag.awaitingSecondPoint) {
      parts.push(inputInterfaceMode === "touch"
        ? "已确定区域选框第一点"
        : "已确定第一点，中键单击确定第二点，Esc 取消");
    }
    if (editDrag?.kind === "move") parts.push(`移动 ${editDrag.delta.join(", ")}`);
    if (pasteStamp) parts.push(`粘贴 ${pasteStamp.actors.length} 个`);
    // The two states where a click means something other than what the armed
    // tool usually means, so the bar says what the next click will do.
    if (pendingPair) {
      const partner = itemCatalog?.byId.get(pendingPair.partnerItemId);
      const main = itemCatalog?.byId.get(pendingPair.itemId);
      parts.push(inputInterfaceMode === "touch"
        ? `单指轻触场景，放置${main?.name ?? pendingPair.itemId}的配对件${partner?.name ? `（${partner.name}）` : ""}`
        : `放置${main?.name ?? pendingPair.itemId}的配对件${partner?.name ? `（${partner.name}）` : ""}，Esc 取消`);
    }
    if (connecting) {
      const child = itemCatalog?.byId.get(connecting.childItemId);
      parts.push(`连接中：已选 ${connecting.children.length} 个${child?.name ?? ""}，再次${inputInterfaceMode === "touch" ? "轻触" : "点击"}主件结束`);
    }
    if (selectedActors.length) parts.push(`选中 ${selectedActors.length}`);
    return parts.length ? parts.join(" · ") : null;
  }, [
    connecting, editDrag, editHover, editing, inputInterfaceMode, itemCatalog, liveRegionBox,
    pasteStamp, pendingPair, pendingPrefabPlacement, prefabPlacementPlan, preparedPrefabPlacement, projectDomainUiRevision,
    projectSession, selectedActors.length,
  ]);

  const shortcutHints = useMemo(() => contextualShortcuts({
    hasScene: currentMap !== null || prefabEditSession !== null,
    editing,
    tool: editTool,
    selectionCount: selectedActors.length,
    viewerSelection: selectedActor !== null,
    hasRegion: liveRegionBox !== null,
    dragKind: editDrag?.kind ?? null,
    awaitingRegionPoint: editDrag?.kind === "region" && editDrag.awaitingSecondPoint,
    pasting,
    hasClipboard: clipboardStamp !== null,
    prefabPlacement: pendingPrefabPlacement !== null,
    pendingPair: pendingPair !== null,
    connecting: connecting !== null,
    canUndo: !editJobActive && historyAvailable(editDrag) && combinedCanUndo,
    canRedo: !editJobActive && historyAvailable(editDrag) && combinedCanRedo,
    canOpenSelectionParameters,
    canOpenTowerModuleSettings,
    objectDrillAvailable: (prefabStageStructure?.objects.length ?? 0) > 0
      || (!prefabEditSession && (projectSession?.model?.sceneObjects.length ?? 0) > 0),
  }, shortcutBindings, inputInterfaceMode), [
    canOpenSelectionParameters, canOpenTowerModuleSettings, clipboardStamp, connecting, currentMap,
    editDrag?.kind, editDrag?.kind === "region" && editDrag.awaitingSecondPoint,
    combinedCanRedo, combinedCanUndo, editJobActive, editTool, editing,
    liveRegionBox, pasting, pendingPair, pendingPrefabPlacement, prefabEditSession, prefabStageStructure,
    projectSession, selectedActor, selectedActors.length, shortcutBindings, inputInterfaceMode,
  ]);
  /**
   * The touch overlay: shown by the capability-only device default (or the
   * user's explicit choice), never by the live input vocabulary -- a single
   * stray key or mouse press on a tablet must not make the stick vanish
   * under the thumb that is holding it. A desktop on "auto" never mounts it.
   */
  const virtualCapabilityMode = useDefaultInputInterfaceMode();
  const virtualControlsMode = useVirtualControlsStore((state) => state.mode);
  const virtualControlsShown = shouldShowVirtualControls(virtualControlsMode, virtualCapabilityMode, isMobileDevice());
  const virtualLayoutEditing = useVirtualInputStore((state) => state.layoutEditing);
  const shortcutReference = useMemo(
    () => shortcutSections(shortcutBindings, inputInterfaceMode, virtualControlsShown),
    [shortcutBindings, inputInterfaceMode, virtualControlsShown],
  );
  const virtualControlsContext = useMemo<VirtualControlsContext>(() => ({
    hasScene: currentMap !== null || prefabEditSession !== null,
    editing,
    editable: editing && !projectReadOnly,
    editJobActive,
    canToggleEditing: currentMap !== null && !projectReadOnly && prefabEditSession === null,
    tool: editTool,
    selectionCount: selectedActors.length,
    hasRegion: liveRegionBox !== null,
    regionAvailable: !pasting && pendingPrefabPlacement === null && pendingPair === null && connecting === null,
    dragActive: editDrag !== null,
    awaitingRegionPoint: editDrag?.kind === "region" && editDrag.awaitingSecondPoint,
    canUndo: !editJobActive && historyAvailable(editDrag) && combinedCanUndo,
    canRedo: !editJobActive && historyAvailable(editDrag) && combinedCanRedo,
    canPaste: clipboardStamp !== null,
    towerAvailable: canOpenTowerModuleSettings,
    menuAvailable: settings.selectionPanelTrigger === "context-menu",
    selectionPanelAvailable: settings.selectionPanelTrigger !== "context-menu" && editing && !projectReadOnly,
    // `viewer-focus` acts on the viewer pick alone, which edit mode retires. A
    // pick of a placed actor or Prefab member has no record row, so the
    // projected ids count as well as `selectedActor`.
    canFocus: !editing && (selectedActor !== null || viewPickedIds.length > 0),
  }), [
    canOpenTowerModuleSettings, clipboardStamp, combinedCanRedo, combinedCanUndo, connecting, currentMap, editDrag,
    editJobActive, editTool, editing, liveRegionBox, pasting, pendingPair, pendingPrefabPlacement, prefabEditSession,
    projectReadOnly, selectedActor, selectedActors.length, settings.selectionPanelTrigger, viewPickedIds.length,
  ]);
  const virtualControlsActions = useMemo<VirtualControlsActions>(() => ({
    runCommand: (command, { repeat }) => {
      if (useVirtualInputStore.getState().layoutEditing) return;
      // A modal dialog owns the page exactly as it owns the keyboard.
      if (modalOpen()) return;
      if (command === "help") {
        setShortcutHelpOpen(true);
        return;
      }
      // The same two listeners a key reaches, in the same order: the viewport
      // registered its window listener first (live nudge, lift, home, focus),
      // then the editor's command body runs with all of its own gates.
      controllerRef.current?.runViewportCommand(command);
      virtualEditorCommandRef.current?.(virtualCommandEvent(repeat, virtualModifierLatches()), command);
    },
    openMenu: (point) => openEditMenu(point),
    openHelp: () => setShortcutHelpOpen(true),
    toggleSelectionPanel: () => {
      const workspace = useWorkspaceStore.getState();
      workspace.setSelectionPanelOpen(!workspace.selectionPanelOpen);
    },
  }), [openEditMenu]);

  /** The editor latches belong to an editing session, like a held key does. */
  useEffect(() => {
    if (!editing) useVirtualInputStore.getState().resetEditLatches();
  }, [editing]);

  /** The layout editor lives in the overlay; with no overlay it must not stay latched. */
  useEffect(() => {
    if (!virtualControlsShown && virtualLayoutEditing) useVirtualInputStore.getState().setLayoutEditing(false);
  }, [virtualControlsShown, virtualLayoutEditing]);

  // The former right-click panel has two homes, chosen in 设置 → 编辑与保存:
  // the original click-anchored popup, or the editor's own right-hand column
  // that opens when a box is finished. The contents are the same either way.
  // 中文：可切换“原始右键弹窗”或“框选完成打开右侧栏”。
  const contextMenuPanel = settings.selectionPanelTrigger === "context-menu";
  const hasSelectedContent = Boolean(
    selectedPrefabInstanceObject || selectedPrefabInstanceId || selectedProjectObject || selectedActors.length,
  );
  // The column belongs to the edit layout, not to the selection: it stays
  // mounted for the whole edit session and only the user expands or collapses
  // it, the way the workspace column answers to the activity bar. Mounting it
  // per selection resized the viewport -- and with it the canvas -- on every
  // pick, delete and deselect.
  // 中文：右侧栏在编辑期间常驻，只由用户手动展开/收起；选中、删除或取消选择都不再改变视口宽度。
  const selectionSidebarAvailable = !contextMenuPanel && editing && !projectReadOnly;
  const showSelectionSidebar = selectionSidebarAvailable && selectionSidebarOpen;
  const selectionSidebarCount = selectedActors.length || (hasSelectedContent ? 1 : 0);
  const editorMenuProps = {
    editing: true as const,
    details: selectedPrefabInstanceObject ? <PrefabInstanceObjectDetail
      selection={selectedPrefabInstanceObject}
      item={projectPreview.prefabs.find((item) => item.instanceIds?.includes(selectedPrefabInstanceObject.instanceId))}
      commands={projectCommands}
    /> : selectedPrefabInstanceId ? <PrefabInstanceDetail
      item={projectPreview.prefabs.find((item) => item.instanceIds?.includes(selectedPrefabInstanceId))}
      instanceId={selectedPrefabInstanceId}
      commands={projectCommands}
    /> : selectedProjectObject ? <ObjectDetail
      item={selectedProjectObject}
      commands={projectCommands}
    /> : selectedActors.length ? <SelectionInspector
        actors={selectedActors}
        itemFor={(itemId) => itemCatalog?.byId.get(itemId) ?? null}
        transformModeFor={(actor) => itemCatalog?.byId.get(actor.itemId)?.transformMode ?? actor.transform.mode}
        linkFor={(id) => editModel?.linkFor(id) ?? null}
        onDisconnect={(id) => runEdit((model) => model.disconnect([id]))}
        onPaint={(color) => runEdit((model) => model.paint(model.selection, color))}
        onMoveTo={(id, cell) => runEdit((model) => model.moveTo(id, cell))}
        onTransform={(id, transform) => runEdit((model) => model.replaceTransform(id, transform))}
        onMove={(delta) => runEdit((model) => model.move(model.selection, delta))}
        onRotate={(turns) => runEdit((model) => model.rotate(model.selection, turns))}
        onFlip={(axis) => runEdit((model) => model.flip(model.selection, axis))}
        onMirrorSlopeHorizontal={() => runEdit((model) => model.mirrorSlopeHorizontal(model.selection))}
        onDuplicate={() => runEdit((model) => model.duplicate(model.selection, [0, 0, 1]))}
        onCopy={() => copySelection()}
        onDelete={() => runEdit((model) => model.erase(model.selection))}
        onClearSelection={() => runEdit((model) => model.clearSelection())}
        onFocus={(id) => controllerRef.current?.focusOnActor(id)}
      /> : undefined,
    tool: editTool,
    itemId: editItemId,
    color: editColor,
    rotationIndex: editRotation,
    buildX: buildXValue,
    buildZ: buildZValue,
    fillMode: editFillMode,
    brushSettings: activeBrush ?? defaultBrushSettings("place"),
    placeBrushPolicy,
    brushConstrained,
    regionBox: liveRegionBox,
    regionFace,
    grid: activeEditGrid,
    selectionCount: selectedActors.length,
    showClipboard: !selectedPrefabInstanceId && !selectedProjectObject,
    stamp: clipboardStamp,
    pasting,
    onColor: (color: [number, number, number]) => withoutActiveGesture(() => setEditColor(color)),
    onRotation: (rotation: number) => withoutActiveGesture(() => setEditRotation(rotation)),
    onBuildPlaneValue: (axis: BuildPlaneAxis, value: number) => withoutActiveGesture(() => {
      if (axis === 0) setBuildX(clampBuildPlaneValue(value, activeEditGrid, 0));
      else setBuildHeight(clampBuildPlaneValue(value, activeEditGrid, 2));
    }),
    onFillMode: (mode: FillMode) => withoutActiveGesture(() => setEditFillMode(mode)),
    onBrushSettings: (patch: Partial<BrushSettings>) => {
      if (activeBrushTool) withoutActiveGesture(() => setEditBrush(activeBrushTool, patch));
    },
    onPlaceBrushPolicy: (policy: PlaceBrushPolicy) => withoutActiveGesture(() => setPlaceBrushPolicy(policy)),
    onRegionBox: (box: CellBox | null, face?: RegionFace | null) => withoutActiveGesture(() => setRegionBox(box, face)),
    onRegionApply: applyRegion,
    onAirWallPreview: (faces: AirWallFaces | null, refreshKey?: string) => {
      setAirWallPreviewFaces(faces);
      const editor = useEditorStore.getState();
      const region = editor.regionBox;
      const model = editor.model;
      const catalog = useViewerStore.getState().itemCatalog;
      if (!faces || !region || !model || !catalog?.byId.has(63)) {
        controllerRef.current?.setAirWallPreview(null);
        return;
      }
      const effectiveRegion = refreshKey ? JSON.parse(refreshKey) as CellBox : region;
      if (airWallSpanTooLarge(effectiveRegion)) {
        controllerRef.current?.setAirWallPreview(null);
        setError(`空气墙选区单轴长度不能超过 ${AIR_WALL_MAX_SPAN} 格。`);
        return;
      }
      const actors = planAirWall(effectiveRegion, {
        itemId: 63,
        color: null,
        params: catalog.itemParams[63] ?? [],
      }, "merge", faces);
      controllerRef.current?.setAirWallPreview(actors.map((actor, id) => ({ ...actor, id: -id - 1, actorId: 0, color: actor.color === null ? null : [...actor.color], params: [...actor.params] })));
    },
    onAirWallConfirm: (faces: AirWallFaces) => {
      applyRegion("air-wall", undefined, faces);
      closeEditMenu();
    },
    zeroScaleGlassVisible,
    airWallDisabled: !itemCatalog?.byId.has(63),
    onCopy: () => copySelection(),
    onCut: cutSelection,
    onPaste: () => withoutActiveGesture(() => {
      cancelPrefabPlacement();
      useClipboardStore.getState().beginPaste();
    }),
    onCancelPaste: () => withoutActiveGesture(() => useClipboardStore.getState().endPaste()),
    onRotatePaste: () => withoutActiveGesture(() => useClipboardStore.getState().rotatePaste(1)),
    onClearClipboard: () => withoutActiveGesture(() => useClipboardStore.getState().clear()),
    onClose: closeEditMenu,
  };

  return <div
    className="app-shell"
    data-input-mode={inputInterfaceMode}
    data-virtual-controls={virtualControlsShown ? "on" : undefined}
  >
    <TopToolbar
      phase={phase}
      hasScene={currentMap !== null || prefabEditSession !== null}
      mapSettingsOpen={mapSettingsOpen}
      navmeshAvailable={navmeshAvailable}
      navmeshVisible={navmeshVisible}
      gridVisible={gridVisible}
      temporaryVisibility={temporaryVisibility}
      linksVisible={linksVisible}
      zeroScaleGlassVisible={zeroScaleGlassVisible}
      editing={editing}
      editDirty={unsavedWork}
      projectReadOnly={projectReadOnly}
      prefabEditing={prefabEditSession !== null}
      canOverwrite={canOverwrite}
      tool={editTool}
      canUndo={!projectReadOnly && !editJobActive && historyAvailable(editDrag) && combinedCanUndo}
      canRedo={!projectReadOnly && !editJobActive && historyAvailable(editDrag) && combinedCanRedo}
      undoLabel={combinedUndoLabel}
      redoLabel={combinedRedoLabel}
      onCreateProject={() => openCreateProject(null)}
      onOpen={() => setDialogOpen(true)}
      onMapSettings={() => { if (!projectReadOnly && !prefabEditSessionRef.current) setMapSettingsOpen(!mapSettingsOpen); }}
      onRefresh={() => void refreshSources()}
      onHome={() => controllerRef.current?.home()}
      onToggleNavmesh={toggleNavmesh}
      onToggleGrid={toggleGrid}
      onToggleTemporaryVisibility={toggleTemporaryVisibility}
      onToggleLinks={toggleLinks}
      onToggleZeroScaleGlass={toggleZeroScaleGlass}
      onToggleEditing={() => withoutActiveGesture(() => {
        if (prefabEditSessionRef.current) return;
        if (editing) cancelPrefabPlacement();
        setEditing(!editing);
      })}
      onTool={(tool) => withoutActiveGesture(() => {
        cancelPrefabPlacement();
        setEditTool(tool);
      })}
      onUndo={() => runHistory("undo")}
      onRedo={() => runHistory("redo")}
      onSave={() => void saveEdits(canOverwrite ? "overwrite" : "copy")}
      onSaveCopy={() => void saveEdits("copy")}
      onExportData={() => void exportNativeData()}
    />
    <div className="workspace">
      <ActivityBar
        panelOpen={workspaceOpen}
        panelView={panelView}
        workspaceCount={workspaceEntries.length}
        settingsOpen={settingsOpen}
        editing={editing}
        onShowPanel={showPanel}
        onToggleSettings={() => setSettingsOpen(!settingsOpen)}
      />
      {workspaceOpen ? <button
        className="workspace-drawer-scrim"
        type="button"
        aria-label="关闭侧边面板"
        onClick={() => setWorkspaceOpen(false)}
      /> : null}
      {workspaceOpen && panelView === "maps" ? <WorkspacePanel
        entries={workspaceEntries}
        activeSceneKey={currentMap?.sceneKey ?? null}
        expandedPaths={workspaceExpanded}
        width={workspaceWidth}
        busy={busy || prefabEditSession !== null}
        rootsRevision={rootsRevision}
        onToggleExpanded={setWorkspaceExpanded}
        onWidthChange={setWorkspaceWidth}
        onActivate={(entry) => void activateWorkspaceMap(entry)}
        onClose={(entry) => void closeWorkspaceEntry(entry)}
        onImportSource={(source) => void importSource(source)}
        onPreviewPrefabPackage={previewUgcpPrefabPackage}
        onImportPrefabPackage={projectAuthoringAvailable ? importProjectUgcp : undefined}
        onOpenDialog={() => setDialogOpen(true)}
        onError={setError}
        onPathsChanged={adoptPathChanges}
        onPathsRemoved={adoptPathRemovals}
        onCreateProject={(directoryId) => openCreateProject(directoryId)}
      /> : null}
      {workspaceOpen && panelView === "edit" ? <EditorPanel
        width={workspaceWidth}
        busy={busy || projectReadOnly}
        hasScene={currentMap !== null || prefabEditSession !== null}
        enabled={editing}
        tool={editTool}
        itemId={editItemId}
        recentItemIds={recentItemIds}
        items={items}
        assets={assetMap}
        icons={iconLibrary}
        mapStructure={currentMapStructure}
        projectPreview={projectPreview}
        projectCommands={projectCommands}
        activePrefabPlacementId={pendingPrefabPlacement?.definitionId}
        onWidthChange={setWorkspaceWidth}
        onToggleEnabled={() => withoutActiveGesture(() => {
          if (prefabEditSessionRef.current) return;
          if (editing) cancelPrefabPlacement();
          setEditing(!editing);
        })}
        onItem={(itemId) => withoutActiveGesture(() => {
          cancelPrefabPlacement();
          setEditItemId(itemId);
        })}
        onOpenDialog={() => { if (!prefabEditSessionRef.current) setDialogOpen(true); }}
        onSelectMapEntity={selectCurrentMapEntity}
      /> : null}
      {workspaceOpen && panelView === "tools" ? <ToolsPanel
        width={workspaceWidth}
        busy={busy}
        hasScene={editModel !== null && !projectReadOnly && !prefabEditSession}
        librariesMissing={librariesMissing}
        onWidthChange={setWorkspaceWidth}
        onOpenImageToMap={() => setImageToolOpen(true)}
        onOpenTextToModel={() => setTextToolOpen(true)}
        onOpenModelToBlocks={() => setModelToolOpen(true)}
        onOpenDeduplicate={() => setMapOptimizationKind("deduplicate")}
        onOpenModelOptimization={() => setMapOptimizationKind("model")}
      /> : null}
      {/* The tab strip is a row of the wrap's own grid rather than an overlay:
          `.scene-viewport` is absolutely positioned, so an in-flow sibling
          would be drawn over rather than make room, and the canvas would sit
          under the tabs. The stage is what the canvas now fills. */}
      <div className="viewport-wrap">
        <MapTabs
          entries={workspaceEntries}
          activeSceneKey={currentMap?.sceneKey ?? null}
          dirty={unsavedWork}
          busy={busy || prefabEditSession !== null}
          onActivate={(entry) => void activateWorkspaceMap(entry)}
          onClose={(entry) => void closeWorkspaceEntry(entry)}
        />
        {prefabEditSession ? <PrefabStageBar
          name={prefabEditSession.definitionName}
          dirty={prefabEditDirty}
          busy={editJobActive || projectExchangeBusy}
          mode={prefabEditSession.kind === "ugcp-preview" ? "preview" : "edit"}
          onApply={prefabEditSession.kind === "project" ? applyProjectPrefabEditing : undefined}
          onSave={prefabEditSession.kind === "ugcp-preview" ? saveUgcpPrefabDraft : undefined}
          onCancel={() => { void closePrefabStage(); }}
        /> : null}
        <div className={virtualControlsShown ? "viewport-stage has-virtual-controls" : "viewport-stage"}>
          <SceneViewport controllerRef={controllerRef} callbacks={callbacks} />
          {/* The layout editor needs no map: it is the overlay's own screen. */}
          {virtualControlsShown ? <VirtualControls
            host={controllerRef}
            context={virtualControlsContext}
            actions={virtualControlsActions}
          /> : null}
          <MobileFullscreenGuide />
          <LoadingState phase={phase} onCancel={cancelActiveLoad} />
          {/* Only while the viewport really is empty: opening anything at all,
              including a different map, answers the question it asks. */}
          {draftRecoveryOffer && !currentMap && !prefabEditSession ? <RestorePrompt
            kind="recovery"
            name={draftRecoveryOffer.entry.map.name}
            detail={`Recovery r${draftRecoveryOffer.fingerprint.persistedRevision} · ${draftRecoveryOffer.intendedTarget.fileName}`}
            busy={busy}
            onRestore={() => void restoreDraftRecovery(draftRecoveryOffer)}
            onDismiss={() => {
              markWorkspaceUnavailable(draftRecoveryOffer.entry.map.sceneKey);
              setDraftRecoveryOffer(null);
            }}
          /> : restorable && !currentMap && !prefabEditSession ? <RestorePrompt
            name={restorable.map.name}
            detail={restorable.origin.kind === "source"
              ? restorable.origin.relativePath
              : restorable.origin.kind === "mobile" ? restorable.origin.fileName : restorable.map.name}
            busy={busy}
            onRestore={() => { setRestorable(null); void activateWorkspaceMap(restorable); }}
            onDismiss={() => setRestorable(null)}
          /> : null}
          {editing && !projectReadOnly && !pendingPrefabPlacement && editTool === "transform" ? <TransformToggle
            mode={transformMode}
            snapping={transformSnapping}
            snap={transformSnap}
            moveStep={transformMoveStep}
            compactSelection={selectedModes.has(1)}
            selectionCount={transformSelectionActors.length}
            capabilities={selectedTransformCapabilities}
            onMode={(mode) => withoutActiveGesture(() => setTransformMode(mode))}
            onSnapping={(snapping) => withoutActiveGesture(() => setTransformSnapping(snapping))}
            onMoveStep={(step) => withoutActiveGesture(() => setTransformMoveStep(step))}
          /> : null}
          {/* The virtual pad covers the strip's corner and lists every command
              itself (更多 → 操作说明), so the strip stands down beside it. */}
          {virtualControlsShown ? null : <ContextShortcutHints items={shortcutHints} onOpen={openShortcutHelp} />}
        </div>
      </div>
      {/* The editor's own right-hand column. It is not the workspace sidebar:
          it is expanded and collapsed by hand, independently of whichever
          panel the activity bar is showing, and collapsed it leaves a rail so
          the viewport keeps the same width either way of a selection. */}
      {showSelectionSidebar ? <aside
        className="selection-sidebar"
        style={{ width: selectionSidebarWidth }}
        ref={selectionSidebarRef}
        aria-label={editing ? "选中内容" : "Actor 详情"}
      >
        <header className="selection-sidebar-head">
          <h2>{editing ? "选中内容" : "Actor 详情"}</h2>
          <button
            type="button"
            className="icon-button"
            title="收起"
            aria-label="收起选中内容面板"
            aria-expanded
            onClick={() => { setSelectionSidebarOpen(false); closeEditMenu(); }}
          ><PanelRightClose size={14} aria-hidden="true" /></button>
        </header>
        <div className="selection-sidebar-body"><EditMenu
          {...editorMenuProps}
          details={editorMenuProps.details ?? (editorMenuProps.regionBox
            ? undefined
            : <div className="inspector-empty">未选中内容。点击或框选方块后在这里查看和编辑属性。</div>)}
          docked
        /></div>
        <PanelResizer
          panelRef={selectionSidebarRef}
          edge="start"
          width={selectionSidebarWidth}
          onWidthChange={setSelectionSidebarWidth}
        />
      </aside> : selectionSidebarAvailable ? <nav className="selection-sidebar-rail" aria-label="选中内容面板">
        <button
          type="button"
          className="activity-button"
          title={selectionSidebarCount ? `展开选中内容（已选 ${selectionSidebarCount} 个）` : "展开选中内容"}
          aria-label={selectionSidebarCount ? `展开选中内容面板（已选 ${selectionSidebarCount} 个）` : "展开选中内容面板"}
          aria-expanded={false}
          onClick={() => setSelectionSidebarOpen(true)}
        >
          <PanelRightOpen size={19} aria-hidden="true" />
          {selectionSidebarCount ? <span className="activity-badge">{selectionSidebarCount}</span> : null}
        </button>
      </nav> : null}
    </div>
    <StatusBar phase={phase} metrics={metrics} edit={hoverReadout} project={projectStatus}>
      {(editing || (workspaceOpen && panelView === "edit")) && (currentMap !== null || prefabEditSession !== null) ? <HistoryPanel
        timeline={visibleHistory.timeline}
        cursor={visibleHistory.cursor}
        disabled={projectReadOnly || visibleHistory.requiresCoordinatedTraversal
          || !historyJumpAvailable(editDrag, editJobActive) || editModel?.historyJumpAvailable !== true}
        counts={editCounts}
        onJump={jumpHistory}
      /> : null}
    </StatusBar>
    <KeyboardHelpDialog open={shortcutHelpOpen} sections={shortcutReference} onClose={closeShortcutHelp} />
    {createProjectOpen ? <CreateProjectDialog
      open
      listing={sourceListing}
      currentDirectoryId={currentSourceDirectoryId}
      initialSettings={mapSettings}
      busy={busy}
      onClose={() => setCreateProjectOpen(false)}
      onRefresh={() => void refreshSources()}
      onBrowseDirectory={(directoryId) => void browseSourceDirectory(directoryId)}
      onBrowseRoots={() => void browseSourceDirectory(null)}
      onAddRoot={browseMapRoot}
      onSubmit={async (location, nextSettings) => {
        const created = await createNewProject(location, nextSettings);
        if (created) useMapSettingsStore.getState().patch(nextSettings);
        return created;
      }}
    /> : null}
    <OpenMapDialog
      open={dialogOpen}
      listing={sourceListing}
      currentDirectoryId={currentSourceDirectoryId}
      busy={busy}
      onClose={() => setDialogOpen(false)}
      onRefresh={() => void refreshSources()}
      onBrowseDirectory={(directoryId) => void browseSourceDirectory(directoryId)}
      onBrowseRoots={() => void browseSourceDirectory(null)}
      onSelect={(source) => void importSource(source)}
      onSelectFiles={(files) => void importMobileFiles(files)}
      onAddRoot={browseMapRoot}
    />
    <MapSettingsDialog
      open={mapSettingsOpen && !projectReadOnly}
      settings={effectiveMapSettings}
      current={currentMapSettings}
      map={currentMap}
      staged={stagedHeader}
      canReset={canResetMapSettings}
      busy={busy}
      preview={environmentPreview}
      previewLoading={environmentLoading}
      previewBlocked={environmentBlocked}
      onPatch={editMapSettings}
      onPreview={setEnvironmentPreview}
      onReset={resetMapSettings}
      onClose={() => setMapSettingsOpen(false)}
    />
    <SettingsDialog
      virtualLayoutEditable={virtualControlsShown}
      open={settingsOpen}
      settings={settings}
      activeGpu={activeGpu}
      busy={busy}
      fileSystemSupported={config === null ? null : config.available}
      librariesMissing={librariesMissing}
      initialSection={settingsInitialSection}
      onPatch={patchSettings}
      onReset={resetSettings}
      onClose={() => setSettingsOpen(false)}
      onRootsChanged={adoptRootsListing}
    />
    <ImageToMapDialog
      open={imageToolOpen}
      busy={busy}
      itemCatalog={itemCatalog}
      currentMap={currentMap}
      currentMapSize={currentMapSettings?.mapSize ?? null}
      currentMapWritable={!projectReadOnly}
      blankMapSize={mapSettings.mapSize}
      onBlankMapSizeChange={(mapSize) => patchMapSettings({ mapSize })}
      onClose={() => setImageToolOpen(false)}
      onSubmit={runImageTool}
    />
    <ModelToBlocksDialog
      open={modelToolOpen}
      busy={busy}
      itemCatalog={itemCatalog}
      currentMap={currentMap}
      currentMapSize={currentMapSettings?.mapSize ?? null}
      currentMapWritable={!projectReadOnly}
      blankMapSize={mapSettings.mapSize}
      onBlankMapSizeChange={(mapSize) => patchMapSettings({ mapSize })}
      onClose={() => setModelToolOpen(false)}
      onSubmit={runModelTool}
    />
    <TextToModelDialog
      open={textToolOpen}
      itemCatalog={itemCatalog}
      currentMap={currentMap}
      currentMapSize={currentMapSettings?.mapSize ?? null}
      blockedReason={busy
        ? "正在读写地图，请稍候。"
        : prefabEditSession
          ? "正在编辑预制件，不能添加文字。"
          : projectReadOnly
            ? "项目为只读，不能修改当前地图。"
            : !currentMap || !editModel
              ? "请先打开一张地图。"
              : null}
      onClose={() => setTextToolOpen(false)}
      onAddToMap={addTextToMap}
    />
    <MapOptimizationDialog
      open={mapOptimizationKind !== null && !projectReadOnly}
      kind={mapOptimizationKind ?? "deduplicate"}
      actors={mapOptimizationActors}
      selectedIds={editModel?.selection ?? []}
      regionBox={regionBox}
      protectedIds={mapOptimizationProtectedIds}
      items={items}
      assets={assetMap}
      icons={iconLibrary}
      recentItemIds={recentItemIds}
      itemNames={mapOptimizationItemNames}
      busy={busy || editJobActive}
      onClose={() => setMapOptimizationKind(null)}
      onApply={(ids, label) => {
        if (projectSessionRef.current?.readOnlyReason) return false;
        const editor = useEditorStore.getState();
        if (!editor.model || editor.editJobActive) return false;
        let changed = false;
        editor.mutate((model) => { changed = model.erase([...ids], label); });
        return changed;
      }}
    />
    <SelectionParametersDialog
      open={selectionParametersSession !== null && !projectReadOnly}
      item={selectionParametersSession?.item ?? null}
      actors={selectionParametersSession?.actors ?? []}
      gameMode={selectionParametersSession?.gameMode ?? effectiveMapSettings.gameMode}
      attributeFor={(id) => itemCatalog?.attributeById.get(id) ?? null}
      draft={selectionParametersSession?.draft ?? []}
      onDraftChange={(draft) => setSelectionParametersSession((current) => (
        current ? { ...current, draft } : null
      ))}
      onApply={(actorIds, values) => {
        if (projectSessionRef.current?.readOnlyReason) return;
        const session = selectionParametersSession;
        const editor = useEditorStore.getState();
        if (!session || editor.model !== session.model) return;
        editor.mutate((model) => model.setParams(actorIds, values));
      }}
      onClose={() => setSelectionParametersSession(null)}
    />
    <TowerModuleSettingsDialog
      open={towerModuleSettingsSession !== null && !projectReadOnly}
      initial={towerModuleSettingsSession?.initial ?? null}
      onApply={(settings) => {
        if (projectSessionRef.current?.readOnlyReason) return false;
        const session = towerModuleSettingsSession;
        const editor = useEditorStore.getState();
        if (!session || editor.model !== session.model || effectiveSettingsRef.current.gameMode !== 21) return false;
        try {
          const params = encodeMosaSettings(settings);
          editor.mutate((model) => model.setMosaSettingsParams(params));
          return true;
        } catch (cause) {
          setError(`模块设置保存失败：${messageFor(cause)}`);
          return false;
        }
      }}
      onClose={() => setTowerModuleSettingsSession(null)}
    />
    <ConfirmDialog />
    {/* The original click-anchored panel, kept as the other half of the
        setting: with 右键打开 selected it is the same popup it always was. */}
    {contextMenuPanel && editing && !projectReadOnly && editMenu ? <EditMenu
      {...editorMenuProps}
      x={editMenu.x}
      y={editMenu.y}
    /> : null}
    {!editing && editMenu && selectedActor ? <EditMenu
      editing={false}
      x={editMenu.x}
      y={editMenu.y}
      details={<ActorInspector
        actor={selectedActor}
        item={itemCatalog?.byId.get(selectedActor.itemId) ?? null}
      />}
      onClose={closeEditMenu}
    /> : null}
    {/* One stack in the corner, so a notice and an error cannot draw over each
        other -- and so neither of them is ever over the map. */}
    <div className="notice-stack">
      <Toast notice={autoSaveNotice} />
      <ErrorState error={error} onDismiss={() => setError(null)} />
    </div>
  </div>;
}
