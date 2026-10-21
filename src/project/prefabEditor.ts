// 中文：预制件独立编辑器草稿：布局、结构视图与模板回写。
import { gridForMapSize, type MapGrid } from "../data/mapGrid";
import {
  actorCell,
  translateTransform,
  type PersistentTransformMode,
} from "../editor/actors";
import type { Cell } from "../editor/cells";
import type { EditorLink } from "../editor/links";
import { EditorModel } from "../editor/model";
import { encodeOverlay } from "../editor/overlay";
import {
  ProjectDomainError,
  capabilitiesForTransform,
  prefabTemplateObjects,
  randomUuid,
  type ActorRecord,
  type IdFactory,
  type PrefabObjectTemplate,
  type ProjectLink,
} from "./model";

export interface PrefabEditorDraft {
  readonly model: EditorModel;
  readonly templateActorIdByEditorId: ReadonlyMap<number, string>;
  readonly sourceTemplate: PrefabObjectTemplate;
  /** Temporary stage translation removed again when the draft is saved. */
  readonly editorCellOffset: Cell;
}

export interface PrefabEditorDraftOptions {
  readonly paintableItemIds?: readonly number[] | null;
  readonly transformModes?: ReadonlyMap<number, PersistentTransformMode> | null;
  readonly editorCellOffset?: Cell;
}

export interface PrefabEditorSnapshot {
  readonly template: PrefabObjectTemplate;
  readonly templateActorIdByEditorId: ReadonlyMap<number, string>;
}

export interface PrefabEditorStructureActor {
  /** Stable template identity, or a session-local identity for newly placed Actors. */
  readonly id: string;
  readonly editorId: number;
  readonly itemId: number;
  readonly actorId: number;
}

export interface PrefabEditorStructureObject {
  readonly id: string;
  readonly name: string;
  readonly memberActorIds: readonly string[];
}

export interface PrefabEditorStructure {
  readonly actors: readonly PrefabEditorStructureActor[];
  readonly objects: readonly PrefabEditorStructureObject[];
  readonly actorIdByEditorId: ReadonlyMap<number, string>;
  readonly editorIdByActorId: ReadonlyMap<string, number>;
}

export interface PrefabEditorStageLayout {
  readonly grid: MapGrid;
  readonly editorCellOffset: Cell;
}

const STANDALONE_STAGE_MARGIN_CELLS = 16;

function shiftedTransform(
  transform: ActorRecord["transform"],
  offset: Cell,
): ActorRecord["transform"] {
  const clone = structuredClone(transform);
  return offset.every((axis) => axis === 0) ? clone : translateTransform(clone, offset);
}

// 中文：围绕内容计算独立预制件舞台的尺寸与临时偏移。
/**
 * Size and position an isolated Prefab stage around its contents.
 *
 * The source coordinates stay untouched: X/Y are temporarily centred and the
 * lowest actor is placed on Z=0. A stage never shrinks below the largest native
 * map, while genuinely broader or taller content grows the relevant axis only.
 */
export function layoutStandalonePrefabEditor(
  template: PrefabObjectTemplate,
  minimumGrid: MapGrid = gridForMapSize(3),
): PrefabEditorStageLayout {
  const gridFloor: MapGrid = {
    x: Math.max(1, Math.ceil(minimumGrid.x)),
    y: Math.max(1, Math.ceil(minimumGrid.y)),
    z: Math.max(1, Math.ceil(minimumGrid.z)),
  };
  if (template.actors.length === 0) {
    return { grid: gridFloor, editorCellOffset: [0, 0, 0] };
  }

  const min: Cell = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const max: Cell = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (const actor of template.actors) {
    const cell = actorCell(actor.transform);
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis], Math.floor(cell[axis]));
      max[axis] = Math.max(max[axis], Math.ceil(cell[axis]));
    }
  }
  const span = min.map((value, axis) => max[axis] - value + 1) as Cell;
  const grid: MapGrid = {
    x: Math.max(gridFloor.x, span[0] + STANDALONE_STAGE_MARGIN_CELLS * 2),
    y: Math.max(gridFloor.y, span[1] + STANDALONE_STAGE_MARGIN_CELLS * 2),
    z: Math.max(gridFloor.z, span[2] + STANDALONE_STAGE_MARGIN_CELLS),
  };
  return {
    grid,
    editorCellOffset: [
      Math.floor((grid.x - span[0]) / 2) - min[0],
      Math.floor((grid.y - span[1]) / 2) - min[1],
      -min[2],
    ],
  };
}

function editorLinkOf(
  link: ProjectLink,
  editorIdByTemplateActorId: ReadonlyMap<string, number>,
): EditorLink {
  const main = editorIdByTemplateActorId.get(link.mainActorId);
  const children = link.childActorIds.map((id) => editorIdByTemplateActorId.get(id));
  if (main === undefined || children.some((id) => id === undefined)) {
    throw new ProjectDomainError("PROJECT_INVALID_INPUT", "预制件连接引用了缺失结构体。");
  }
  return { kind: link.kind, main, children: children as number[] };
}

// 中文：在零记录 UGCA 源上建立可编辑草稿模型。
/** Build a standalone mutable editor over a zero-record UGCA source. */
export function createPrefabEditorDraft(
  template: PrefabObjectTemplate,
  grid: MapGrid,
  options: PrefabEditorDraftOptions = {},
): PrefabEditorDraft {
  const editorCellOffset: Cell = [...(options.editorCellOffset ?? [0, 0, 0])];
  const model = new EditorModel(
    encodeOverlay([]).buffer,
    { ...grid },
    { pairs: [], groups: [] },
    [],
    options.paintableItemIds ?? null,
    options.transformModes ?? null,
  );
  const templateActorIdByEditorId = new Map<number, string>();
  const editorIdByTemplateActorId = new Map<string, number>();
  model.transaction("初始化预制件草稿", (draft) => {
    for (const actor of template.actors) {
      const editorId = draft.create({
        itemId: actor.itemId,
        actorId: actor.actorId,
        transform: shiftedTransform(actor.transform, editorCellOffset),
        color: actor.color === null ? null : [...actor.color],
        params: [...actor.params],
      });
      templateActorIdByEditorId.set(editorId, actor.id);
      editorIdByTemplateActorId.set(actor.id, editorId);
    }
    const links = template.links.map((link) => editorLinkOf(link, editorIdByTemplateActorId));
    if (links.length > 0) draft.link(links);
  });
  model.establishBaseline();
  return {
    model,
    templateActorIdByEditorId,
    sourceTemplate: structuredClone(template),
    editorCellOffset,
  };
}

// 中文：将草稿投影为对象/游离 Actor 结构，新放置项使用会话内临时 ID。
/**
 * Project one live standalone draft into the Object/loose-Actor structure UI.
 *
 * Existing template ids stay stable, deleted members disappear immediately,
 * and newly placed Actors receive session-local ids until the next save assigns
 * their durable template ids.
 */
export function prefabEditorStructure(draft: PrefabEditorDraft): PrefabEditorStructure {
  const actorIdByEditorId = new Map<number, string>();
  const editorIdByActorId = new Map<string, number>();
  const actors = draft.model.savedActors().map((actor): PrefabEditorStructureActor => {
    const id = draft.templateActorIdByEditorId.get(actor.id) ?? `editor:${actor.id}`;
    actorIdByEditorId.set(actor.id, id);
    editorIdByActorId.set(id, actor.id);
    return Object.freeze({
      id,
      editorId: actor.id,
      itemId: actor.itemId,
      actorId: actor.actorId,
    });
  });
  const objects = prefabTemplateObjects(draft.sourceTemplate).flatMap((object) => {
    const memberActorIds = object.memberActorIds.filter((id) => editorIdByActorId.has(id));
    return memberActorIds.length === 0 ? [] : [Object.freeze({
      id: object.id,
      name: object.name,
      memberActorIds: Object.freeze(memberActorIds),
    })];
  });
  return Object.freeze({
    actors: Object.freeze(actors),
    objects: Object.freeze(objects),
    actorIdByEditorId,
    editorIdByActorId,
  });
}

/** Resolve one Object row to its currently live EditorModel members. */
export function prefabEditorObjectIds(draft: PrefabEditorDraft, objectId: string): number[] {
  const structure = prefabEditorStructure(draft);
  const object = structure.objects.find((candidate) => candidate.id === objectId);
  if (!object) return [];
  return object.memberActorIds.flatMap((actorId) => {
    const editorId = structure.editorIdByActorId.get(actorId);
    return editorId === undefined ? [] : [editorId];
  });
}

/** Select an Object as one authoring entity while retaining explicit member drill-down. */
export function prefabEditorSelectionForHit(
  draft: PrefabEditorDraft,
  editorId: number,
  options: { readonly drillIntoObject?: boolean } = {},
): number[] {
  if (options.drillIntoObject) return [editorId];
  const structure = prefabEditorStructure(draft);
  const actorId = structure.actorIdByEditorId.get(editorId);
  if (!actorId) return [editorId];
  const object = structure.objects.find((candidate) => candidate.memberActorIds.includes(actorId));
  if (!object) return [editorId];
  return object.memberActorIds.flatMap((memberActorId) => {
    const memberEditorId = structure.editorIdByActorId.get(memberActorId);
    return memberEditorId === undefined ? [] : [memberEditorId];
  });
}

function allocateActorId(used: Set<string>, idFactory: IdFactory): string {
  const id = idFactory();
  if (typeof id !== "string" || id.length === 0) {
    throw new ProjectDomainError("PROJECT_INVALID_INPUT", "预制件结构体 ID 不能为空。");
  }
  if (used.has(id)) {
    throw new ProjectDomainError("PROJECT_DUPLICATE_ID", `预制件结构体 ID 重复：${id}`);
  }
  used.add(id);
  return id;
}

// 中文：快照草稿并保留新结构体已分配的模板 ID。
/** Snapshot the live draft and retain the IDs assigned to newly-created actors. */
export function prefabEditorSnapshot(
  draft: PrefabEditorDraft,
  idFactory: IdFactory = randomUuid,
): PrefabEditorSnapshot {
  const liveActors = draft.model.savedActors();
  if (liveActors.length === 0) {
    throw new ProjectDomainError("OBJECT_EMPTY_SELECTION", "预制件至少需要一个结构体。");
  }

  const sourceActorById = new Map(draft.sourceTemplate.actors.map((actor) => [actor.id, actor]));
  const sourceCellOffset = draft.editorCellOffset.map((axis) => -axis) as Cell;
  const usedIds = new Set(draft.sourceTemplate.actors.map((actor) => actor.id));
  const actorIdByEditorId = new Map<number, string>();
  for (const actor of liveActors) {
    const retainedId = draft.templateActorIdByEditorId.get(actor.id);
    actorIdByEditorId.set(actor.id, retainedId ?? allocateActorId(usedIds, idFactory));
  }

  const actors: ActorRecord[] = liveActors.map((actor) => {
    const id = actorIdByEditorId.get(actor.id)!;
    const source = sourceActorById.get(id);
    return {
      id,
      ...(source?.nativeId === undefined ? {} : { nativeId: source.nativeId }),
      itemId: actor.itemId,
      actorId: actor.actorId,
      transform: shiftedTransform(actor.transform, sourceCellOffset),
      color: actor.color === null ? null : [...actor.color],
      params: [...actor.params],
      capabilities: capabilitiesForTransform(actor.transform),
    };
  });

  const editorIdByTemplateActorId = new Map(
    [...draft.templateActorIdByEditorId].map(([editorId, templateActorId]) => [templateActorId, editorId]),
  );
  const retainedMemberIds = draft.sourceTemplate.memberActorIds.flatMap((templateActorId) => {
    const editorId = editorIdByTemplateActorId.get(templateActorId);
    const outputId = editorId === undefined ? undefined : actorIdByEditorId.get(editorId);
    return outputId === undefined ? [] : [outputId];
  });
  const newMemberIds = liveActors.flatMap((actor) => (
    draft.templateActorIdByEditorId.has(actor.id) ? [] : [actorIdByEditorId.get(actor.id)!]
  ));

  const links: ProjectLink[] = [];
  for (const link of draft.model.links) {
    if (link.kind === "orphan") continue;
    const mainActorId = actorIdByEditorId.get(link.main);
    const children = link.children.flatMap((id) => {
      const actorId = actorIdByEditorId.get(id);
      return actorId === undefined ? [] : [actorId];
    });
    if (!mainActorId || children.length !== link.children.length) continue;
    if (link.kind === "pair") {
      if (children.length === 1) links.push({ kind: "pair", mainActorId, childActorIds: [children[0]] });
      continue;
    }
    if (children.length > 0) links.push({ kind: "group", mainActorId, childActorIds: children });
  }

  const objects = prefabTemplateObjects(draft.sourceTemplate).flatMap((object) => {
    const memberActorIds = object.memberActorIds.flatMap((templateActorId) => {
      const editorId = editorIdByTemplateActorId.get(templateActorId);
      const outputId = editorId === undefined ? undefined : actorIdByEditorId.get(editorId);
      return outputId === undefined ? [] : [outputId];
    });
    return memberActorIds.length === 0 ? [] : [{
      id: object.id,
      name: object.name,
      memberActorIds,
    }];
  });

  return {
    template: {
      name: draft.sourceTemplate.name,
      memberActorIds: [...retainedMemberIds, ...newMemberIds],
      origin: [...draft.sourceTemplate.origin],
      actors,
      links,
      objects,
      nestedDefinitionIds: [...draft.sourceTemplate.nestedDefinitionIds],
    },
    templateActorIdByEditorId: actorIdByEditorId,
  };
}

// 中文：把实时草稿回转为一个不可变模板。
/** Convert the live draft back to one immutable Prefab template. */
export function prefabTemplateFromEditorDraft(
  draft: PrefabEditorDraft,
  idFactory: IdFactory = randomUuid,
): PrefabObjectTemplate {
  return prefabEditorSnapshot(draft, idFactory).template;
}
