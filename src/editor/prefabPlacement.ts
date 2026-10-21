// 中文：预制体放置的解析、边界/重叠校验、幽灵预览与提交计划。
import {
  actorCell,
  actorLocation,
  MOSA_SETTINGS_ITEM_ID,
  offsetTransform,
  type EditorActor,
  type EditorTransform,
} from "./actors";
import { cellLocation, withinGrid, type Cell } from "./cells";
import type { EditorModel } from "./model";
import {
  ProjectDomainError,
  type ActorRecord,
  type AuthorTransform,
  type ProjectLink,
  type ProjectModel,
  type ResolvedPrefabDefinition,
} from "../project/model";

// 中文：放置失败原因码。
export type PrefabPlacementIssueCode =
  | "PREFAB_PLACEMENT_DEFINITION_NOT_FOUND"
  | "PREFAB_PLACEMENT_INVALID_TARGET"
  | "PREFAB_PLACEMENT_INVALID_YAW"
  | "PREFAB_PLACEMENT_TRANSFORM_UNSUPPORTED"
  | "PREFAB_PLACEMENT_OUT_OF_BOUNDS"
  | "PREFAB_PLACEMENT_OVERLAP";

// 中文：一条放置诊断。
export interface PrefabPlacementIssue {
  readonly code: PrefabPlacementIssueCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

// 中文：放置足迹的单元包围盒。
export interface PrefabPlacementCellBounds {
  readonly min: Cell;
  readonly max: Cell;
}

// 中文：预制体放置请求。
export interface PrefabPlacementRequest {
  readonly definitionId: string;
  readonly targetCell: Cell;
  /** Clockwise Unreal yaw steps, normalized modulo four. */
  readonly yawQuarterTurns?: number;
}

// 中文：可直接提交的放置计划。
/**
 * Complete, side-effect-free candidate used by both the ghost and commit path.
 * Commit only when `valid`, passing `transform` unchanged to
 * `createPrefabInstance`.
 */
export interface PrefabPlacementPlan {
  readonly valid: boolean;
  readonly definitionId: string;
  readonly definitionName: string;
  readonly definitionRevision: number | null;
  readonly anchorCell: Cell;
  readonly anchorTemplateActorId: string | null;
  readonly transform: AuthorTransform;
  /** Transform actually used by `actors` when an invalid request needs a fallback ghost. */
  readonly previewTransform: AuthorTransform;
  /** Direct input for `encodeOverlay`, including when the plan is invalid. */
  readonly actors: readonly EditorActor[];
  /** Unique compact-transform cells, suitable for an exact footprint outline. */
  readonly footprintCells: readonly Cell[];
  /** Bounds of every visible candidate actor's containing cell. */
  readonly cellBounds: PrefabPlacementCellBounds | null;
  readonly warnings: readonly PrefabPlacementIssue[];
  readonly blockers: readonly PrefabPlacementIssue[];
}

/** Definition/yaw work shared by every hovered cell during one placement session. */
// 中文：与悬停单元无关的预制体预处理结果。
export interface PreparedPrefabPlacement {
  readonly projectRevision: number;
  readonly definitionId: string;
  readonly definitionName: string;
  readonly definitionRevision: number | null;
  readonly yawQuarterTurns: number;
  readonly anchorTemplateActorId: string | null;
  readonly requestedYaw: AuthorTransform;
  readonly previewYaw: AuthorTransform;
  /** Yaw-resolved actors at zero placement translation. Stable across hover cells. */
  readonly actors: readonly EditorActor[];
  /** Parallel template identities retained for the commit projection fast path. */
  readonly templateActorIds: readonly string[];
  readonly templateLinks: readonly ProjectLink[];
  readonly visibleActors: readonly EditorActor[];
  readonly resolvedAnchorTransform: EditorTransform | null;
  readonly lowestResolvedCellZ: number;
  readonly containsCompact: boolean;
  readonly allVisibleActorsCompact: boolean;
  readonly translationSupported: boolean;
  readonly blockers: readonly PrefabPlacementIssue[];
}

// 中文：预览诊断的细化选项。
export interface PrefabPlacementPreviewOptions {
  /** Stop retaining exact footprint cells after this many; bounds remain exact. */
  readonly detailedCellLimit?: number;
  /** Commit/tests need full diagnostic arrays; hover UI only consumes messages. */
  readonly includeIssueDetails?: boolean;
}

/** Lightweight hover plan: render `ghostActors` once, then move it by `ghostTranslation`. */
// 中文：幽灵预览计划。
export interface PrefabPlacementPreviewPlan {
  readonly valid: boolean;
  readonly projectRevision: number;
  readonly editorRevision: number;
  readonly definitionId: string;
  readonly definitionName: string;
  readonly definitionRevision: number | null;
  readonly anchorCell: Cell;
  readonly anchorTemplateActorId: string | null;
  readonly transform: AuthorTransform;
  readonly previewTransform: AuthorTransform;
  readonly ghostActors: readonly EditorActor[];
  /** Parallel authoring identities for projecting the committed instance without resolving it again. */
  readonly templateActorIds: readonly string[];
  readonly templateLinks: readonly ProjectLink[];
  readonly ghostTranslation: readonly [number, number, number];
  readonly actorCount: number;
  readonly allVisibleActorsCompact: boolean;
  readonly footprintCells: readonly Cell[];
  readonly footprintDetailed: boolean;
  readonly cellBounds: PrefabPlacementCellBounds | null;
  readonly warnings: readonly PrefabPlacementIssue[];
  readonly blockers: readonly PrefabPlacementIssue[];
}

const IDENTITY_SCALE = [1, 1, 1] as const;

function identityPlacementTransform(yawQuarterTurns: number): AuthorTransform {
  return {
    translation: [0, 0, 0],
    rotation: [0, yawQuarterTurns * 90, 0],
    scale: [...IDENTITY_SCALE],
  };
}

function normalizedQuarterTurns(value: number): number {
  return ((value % 4) + 4) % 4;
}

function isValidCell(cell: readonly number[]): cell is Cell {
  return cell.length === 3 && cell.every(Number.isSafeInteger);
}

function safeCell(cell: readonly number[]): Cell {
  return cell.map((value) => Number.isFinite(value) ? Math.round(value) : 0) as Cell;
}

function placementActors(actors: readonly ActorRecord[]): readonly ActorRecord[] {
  const visible = actors.filter((actor) => actor.itemId !== MOSA_SETTINGS_ITEM_ID);
  return visible.length > 0 ? visible : actors;
}

function placementAnchorActor(actors: readonly ActorRecord[], origin: readonly number[]): ActorRecord {
  const available = placementActors(actors);
  const compact = available.filter((actor) => actor.transform.mode === 1);
  const anchored = compact.length > 0 ? compact : available;
  const lowestCellZ = Math.min(...anchored.map((actor) => actorCell(actor.transform)[2]));
  const candidates = anchored.filter((actor) => actorCell(actor.transform)[2] === lowestCellZ);
  return candidates.reduce((best, actor) => {
    const location = actorLocation(actor.transform);
    const bestLocation = actorLocation(best.transform);
    const distance = (location[0] - origin[0]) ** 2 + (location[1] - origin[1]) ** 2;
    const bestDistance = (bestLocation[0] - origin[0]) ** 2 + (bestLocation[1] - origin[1]) ** 2;
    if (distance !== bestDistance) return distance < bestDistance ? actor : best;
    if (location[2] !== bestLocation[2]) return location[2] < bestLocation[2] ? actor : best;
    return actor.id < best.id ? actor : best;
  });
}

function editorActors(resolved: ResolvedPrefabDefinition): EditorActor[] {
  return resolved.actors.map((actor, index) => ({
    id: -1 - index,
    itemId: actor.itemId,
    actorId: 0,
    transform: structuredClone(actor.transform),
    color: actor.color === null ? null : [...actor.color],
    params: [...actor.params],
  }));
}

function transformIssue(error: ProjectDomainError): PrefabPlacementIssue {
  return {
    code: "PREFAB_PLACEMENT_TRANSFORM_UNSUPPORTED",
    message: "该预制件包含无法保存当前旋转或位移的成员。",
    details: { domainCode: error.code, ...(error.details ?? {}) },
  };
}

function emptyPreparedPlacement(
  project: ProjectModel,
  definitionId: string,
  turns: number,
  requestedYaw: AuthorTransform,
  blockers: readonly PrefabPlacementIssue[],
): PreparedPrefabPlacement {
  return {
    projectRevision: project.currentRevision,
    definitionId,
    definitionName: definitionId,
    definitionRevision: null,
    yawQuarterTurns: turns,
    anchorTemplateActorId: null,
    requestedYaw,
    previewYaw: requestedYaw,
    actors: [],
    templateActorIds: [],
    templateLinks: [],
    visibleActors: [],
    resolvedAnchorTransform: null,
    lowestResolvedCellZ: 0,
    containsCompact: false,
    allVisibleActorsCompact: false,
    translationSupported: false,
    blockers,
  };
}

/** Resolve the expensive Definition/yaw portion once when placement starts or rotates. */
// 中文：解析定义、偏航与锚点，生成稳定预处理结果。
export function preparePrefabPlacement(
  project: ProjectModel,
  request: Pick<PrefabPlacementRequest, "definitionId" | "yawQuarterTurns">,
): PreparedPrefabPlacement {
  const blockers: PrefabPlacementIssue[] = [];
  const rawTurns = request.yawQuarterTurns ?? 0;
  const turnsValid = Number.isSafeInteger(rawTurns);
  const turns = turnsValid ? normalizedQuarterTurns(rawTurns) : 0;
  if (!turnsValid) {
    blockers.push({
      code: "PREFAB_PLACEMENT_INVALID_YAW",
      message: "预制件旋转必须是 90° 的整数倍。",
      details: { yawQuarterTurns: rawTurns },
    });
  }

  const requestedYaw = identityPlacementTransform(turns);
  const definition = project.prefabDefinition(request.definitionId);
  if (!definition) {
    blockers.push({
      code: "PREFAB_PLACEMENT_DEFINITION_NOT_FOUND",
      message: `预制件 ${request.definitionId} 不存在。`,
      details: { definitionId: request.definitionId },
    });
    return emptyPreparedPlacement(project, request.definitionId, turns, requestedYaw, blockers);
  }

  const anchor = placementAnchorActor(definition.objectTemplate.actors, definition.objectTemplate.origin);
  let previewYaw = requestedYaw;
  let yawResolved: ResolvedPrefabDefinition;
  try {
    yawResolved = project.resolvePrefabDefinition(request.definitionId, requestedYaw);
  } catch (error) {
    if (!(error instanceof ProjectDomainError)) throw error;
    blockers.push(transformIssue(error));
    previewYaw = identityPlacementTransform(0);
    yawResolved = project.resolvePrefabDefinition(request.definitionId, previewYaw);
  }

  const resolvedAnchor = yawResolved.actors.find((actor) => actor.id === anchor.id) ?? yawResolved.actors[0];
  const actors = editorActors(yawResolved);
  const visibleActors = actors.filter((actor) => actor.itemId !== MOSA_SETTINGS_ITEM_ID);
  const yawPlacementActors = placementActors(yawResolved.actors);
  return {
    projectRevision: project.currentRevision,
    definitionId: request.definitionId,
    definitionName: definition.name,
    definitionRevision: definition.contentRevision,
    yawQuarterTurns: turns,
    anchorTemplateActorId: anchor.id,
    requestedYaw,
    previewYaw,
    actors,
    templateActorIds: yawResolved.actors.map((actor) => actor.id),
    templateLinks: yawResolved.links,
    visibleActors,
    resolvedAnchorTransform: structuredClone(resolvedAnchor.transform),
    lowestResolvedCellZ: Math.min(...yawPlacementActors.map((actor) => actorCell(actor.transform)[2])),
    containsCompact: definition.objectTemplate.actors.some((actor) => (
      actor.itemId !== MOSA_SETTINGS_ITEM_ID && actor.transform.mode === 1
    )),
    allVisibleActorsCompact: visibleActors.length > 0
      && visibleActors.every((actor) => actor.transform.mode === 1),
    translationSupported: definition.objectTemplate.actors.every((actor) => actor.capabilities.translate),
    blockers,
  };
}

function translationForTarget(prepared: PreparedPrefabPlacement, targetCell: Cell): [number, number, number] {
  const anchor = prepared.resolvedAnchorTransform;
  if (!anchor) return [0, 0, 0];
  const verticalTranslation = (targetCell[2] - prepared.lowestResolvedCellZ) * 100;
  if (prepared.containsCompact) {
    const anchorCell = actorCell(anchor);
    return [
      (targetCell[0] - anchorCell[0]) * 100,
      (targetCell[1] - anchorCell[1]) * 100,
      verticalTranslation,
    ];
  }
  const anchorLocation = actorLocation(anchor);
  const targetLocation = cellLocation(targetCell);
  return [
    targetLocation[0] - anchorLocation[0],
    targetLocation[1] - anchorLocation[1],
    verticalTranslation,
  ];
}

interface PlacementSource {
  readonly actors: readonly EditorActor[];
  readonly translation: [number, number, number];
  readonly previewTransform: AuthorTransform;
  readonly blockers: PrefabPlacementIssue[];
}

function placementSource(
  project: ProjectModel,
  prepared: PreparedPrefabPlacement,
  translation: [number, number, number],
): PlacementSource {
  const blockers = [...prepared.blockers];
  const previewTransform: AuthorTransform = { ...prepared.previewYaw, translation: [...translation] };
  if (prepared.translationSupported || translation.every((value) => value === 0)) {
    return { actors: prepared.actors, translation, previewTransform, blockers };
  }

  try {
    const resolved = project.resolvePrefabDefinition(prepared.definitionId, previewTransform);
    return {
      actors: editorActors(resolved),
      translation: [0, 0, 0],
      previewTransform,
      blockers,
    };
  } catch (error) {
    if (!(error instanceof ProjectDomainError)) throw error;
    if (!blockers.some((issue) => issue.code === "PREFAB_PLACEMENT_TRANSFORM_UNSUPPORTED")) {
      blockers.push(transformIssue(error));
    }
    return {
      actors: editorActors(project.resolvePrefabDefinition(prepared.definitionId)),
      translation: [0, 0, 0],
      previewTransform: identityPlacementTransform(0),
      blockers,
    };
  }
}

function translatedActorCell(actor: EditorActor, translation: readonly [number, number, number]): Cell {
  if (translation.every((value) => value === 0)) return actorCell(actor.transform);
  if (actor.transform.mode === 1 && translation.every((value) => Number.isSafeInteger(value / 100))) {
    return actor.transform.cell.map((value, axis) => value + translation[axis] / 100) as Cell;
  }
  return actorCell(offsetTransform(actor.transform, [...translation]));
}

interface PlacementCells {
  readonly occupied: Cell[];
  readonly footprint: Cell[];
  readonly footprintDetailed: boolean;
  readonly bounds: PrefabPlacementCellBounds | null;
}

function placementCells(
  actors: readonly EditorActor[],
  translation: readonly [number, number, number],
  detailedCellLimit: number,
): PlacementCells {
  const occupied: Cell[] = [];
  const footprint: Cell[] = [];
  const occupiedSeen = new Set<string>();
  const footprintSeen = new Set<string>();
  let footprintDetailed = true;
  let min: Cell | null = null;
  let max: Cell | null = null;

  for (const actor of actors) {
    if (actor.itemId === MOSA_SETTINGS_ITEM_ID) continue;
    const cell = translatedActorCell(actor, translation);
    const key = `${cell[0]},${cell[1]},${cell[2]}`;
    if (!occupiedSeen.has(key)) {
      occupiedSeen.add(key);
      occupied.push(cell);
      if (!min || !max) {
        min = [...cell];
        max = [...cell];
      } else {
        for (const axis of [0, 1, 2] as const) {
          min[axis] = Math.min(min[axis], cell[axis]);
          max[axis] = Math.max(max[axis], cell[axis]);
        }
      }
    }
    if (actor.transform.mode !== 1 || !footprintDetailed || footprintSeen.has(key)) continue;
    footprintSeen.add(key);
    if (footprint.length >= detailedCellLimit) {
      footprint.length = 0;
      footprintDetailed = false;
    } else {
      footprint.push([...cell]);
    }
  }
  return { occupied, footprint, footprintDetailed, bounds: min && max ? { min, max } : null };
}

/**
 * Plan one hovered target from a prepared Definition without re-resolving or
 * cloning its actors. The renderer can keep `ghostActors` built and apply only
 * `ghostTranslation` while the pointer crosses cells.
 */
// 中文：在目标单元上检查越界与重叠并生成预览。
export function planPreparedPrefabPlacement(
  project: ProjectModel,
  editor: EditorModel,
  prepared: PreparedPrefabPlacement,
  requestedTargetCell: Cell,
  options: PrefabPlacementPreviewOptions = {},
): PrefabPlacementPreviewPlan {
  const targetCell = safeCell(requestedTargetCell);
  const targetBlockers: PrefabPlacementIssue[] = [];
  if (!isValidCell(requestedTargetCell)) {
    targetBlockers.push({
      code: "PREFAB_PLACEMENT_INVALID_TARGET",
      message: "预制件落点必须是有效的整数网格坐标。",
      details: { targetCell: [...requestedTargetCell] },
    });
  }
  const translation = translationForTarget(prepared, targetCell);
  const source = placementSource(project, prepared, translation);
  const blockers = [...source.blockers, ...targetBlockers];
  const warnings: PrefabPlacementIssue[] = [];
  const requestedTransform: AuthorTransform = {
    ...prepared.requestedYaw,
    translation: [...translation],
  };
  const detailedCellLimit = Math.max(0, Math.floor(options.detailedCellLimit ?? Number.POSITIVE_INFINITY));
  const cells = placementCells(source.actors, source.translation, detailedCellLimit);
  const outOfBounds = cells.occupied.filter((cell) => !withinGrid(cell, editor.bounds));
  if (outOfBounds.length > 0) {
    blockers.push({
      code: "PREFAB_PLACEMENT_OUT_OF_BOUNDS",
      message: `预制件有 ${outOfBounds.length} 个位置超出地图边界。`,
      ...(options.includeIssueDetails
        ? { details: { cells: outOfBounds.map((cell) => [...cell]), bounds: editor.bounds } }
        : {}),
    });
  }

  const collisionCells = cells.occupied.filter((cell) => withinGrid(cell, editor.bounds));
  const collisionIds = collisionCells.length > 0 ? editor.idsInCells(collisionCells) : [];
  if (collisionIds.length > 0) {
    warnings.push({
      code: "PREFAB_PLACEMENT_OVERLAP",
      message: `预制件将与 ${collisionIds.length} 个已有物件重叠。`,
      ...(options.includeIssueDetails ? {
        details: {
          cells: collisionCells.map((cell) => [...cell]),
          actorIds: collisionIds,
          projectedActorIds: collisionIds.filter((id) => editor.isProjectedActor(id)),
          persistentActorIds: collisionIds.filter((id) => !editor.isProjectedActor(id)),
        },
      } : {}),
    });
  }

  return {
    valid: blockers.length === 0,
    projectRevision: prepared.projectRevision,
    editorRevision: editor.revision,
    definitionId: prepared.definitionId,
    definitionName: prepared.definitionName,
    definitionRevision: prepared.definitionRevision,
    anchorCell: [...targetCell],
    anchorTemplateActorId: prepared.anchorTemplateActorId,
    transform: requestedTransform,
    previewTransform: source.previewTransform,
    ghostActors: source.actors,
    templateActorIds: prepared.templateActorIds,
    templateLinks: prepared.templateLinks,
    ghostTranslation: source.translation,
    actorCount: source.actors.length,
    allVisibleActorsCompact: prepared.allVisibleActorsCompact,
    footprintCells: cells.footprint,
    footprintDetailed: cells.footprintDetailed,
    cellBounds: cells.bounds,
    warnings,
    blockers,
  };
}

function materializedPreviewActors(plan: PrefabPlacementPreviewPlan): EditorActor[] {
  return plan.ghostActors.map((actor, index) => ({
    ...actor,
    id: -1 - index,
    transform: structuredClone(offsetTransform(actor.transform, [...plan.ghostTranslation])),
    color: actor.color === null ? null : [...actor.color],
    params: [...actor.params],
  }));
}

/** Complete placement plan for commit/tests; hover callers should prepare once and use the lightweight planner above. */
// 中文：完整放置计划（预处理 + 校验）。
export function planPrefabPlacement(
  project: ProjectModel,
  editor: EditorModel,
  request: PrefabPlacementRequest,
): PrefabPlacementPlan {
  const preview = planPreparedPrefabPlacement(
    project,
    editor,
    preparePrefabPlacement(project, request),
    request.targetCell,
    { includeIssueDetails: true },
  );
  return {
    valid: preview.valid,
    definitionId: preview.definitionId,
    definitionName: preview.definitionName,
    definitionRevision: preview.definitionRevision,
    anchorCell: preview.anchorCell,
    anchorTemplateActorId: preview.anchorTemplateActorId,
    transform: preview.transform,
    previewTransform: preview.previewTransform,
    actors: materializedPreviewActors(preview),
    footprintCells: preview.footprintCells,
    cellBounds: preview.cellBounds,
    warnings: preview.warnings,
    blockers: preview.blockers,
  };
}
