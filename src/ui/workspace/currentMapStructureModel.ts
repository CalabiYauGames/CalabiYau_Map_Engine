// 中文：当前地图结构的节点模型：把工程快照扁平化为可分组、惰性展开的树。
import {
  prefabTemplateObjects,
  type ActorRecord,
  type PrefabDefinition,
  type PrefabInstance,
  type ProjectSnapshot,
  type SceneObject,
} from "../../project/model";

export type CurrentMapStructureNodeKind =
  | "group"
  | "actor-collection"
  | "actor-type"
  | "actor-page"
  | "actor"
  | "object"
  | "prefab-instance"
  | "missing";

export type CurrentMapStructureSelectionTarget =
  | { readonly kind: "actor"; readonly id: string; readonly editorId?: number }
  | { readonly kind: "object"; readonly id: string }
  | { readonly kind: "prefab-instance"; readonly id: string }
  | {
    readonly kind: "prefab-instance-object";
    readonly instanceId: string;
    readonly objectId: string;
    readonly name: string;
    readonly memberActorIds: readonly string[];
  };

export function prefabInstanceObjectSelectionKey(instanceId: string, objectId: string): string {
  return `${instanceId}:${objectId}`;
}

export interface CurrentMapStructureNode {
  /** Stable within a project, and therefore safe to use for persisted folding state. */
  readonly key: string;
  readonly kind: CurrentMapStructureNodeKind;
  readonly label: string;
  /** Item identity for nodes that can use the baked in-game thumbnail. */
  readonly itemId?: number;
  readonly detail?: string;
  readonly title?: string;
  /** Entity represented by this row, when it can become the shared scene selection. */
  readonly selection?: CurrentMapStructureSelectionTarget;
  readonly children?: readonly CurrentMapStructureNode[];
  /** Materialize large leaf collections only after their page is expanded. */
  readonly lazyChildren?: () => readonly CurrentMapStructureNode[];
  readonly emptyLabel?: string;
  readonly defaultExpanded?: boolean;
}

export interface CurrentMapStructureModel {
  readonly projectKey: string | null;
  readonly mapName: string | null;
  readonly readOnlyReason?: string;
  readonly groups: readonly CurrentMapStructureNode[];
}

export interface CurrentMapActorSource {
  readonly id: string;
  /** Live EditorModel identity, including negative ids owned by draft stages. */
  readonly editorId?: number;
  readonly nativeId?: number;
  readonly itemId: number;
  readonly actorId: number;
}

export interface CurrentMapSceneObjectSource extends Pick<SceneObject, "id" | "name" | "memberActorIds"> {
  readonly origin?: SceneObject["origin"];
  readonly transform?: SceneObject["transform"];
}

export interface CurrentMapStructureSource {
  readonly projectKey: string;
  readonly mapName: string;
  readonly actors: readonly CurrentMapActorSource[];
  readonly sceneObjects?: readonly CurrentMapSceneObjectSource[];
  readonly prefabDefinitions?: readonly PrefabDefinition[];
  readonly prefabInstances?: readonly PrefabInstance[];
  readonly readOnlyReason?: string;
}

export const EMPTY_CURRENT_MAP_STRUCTURE: CurrentMapStructureModel = Object.freeze({
  projectKey: null,
  mapName: null,
  groups: Object.freeze([]),
});

const ACTORS_PER_OUTLINER_PAGE = 200;
const COUNT_FORMATTER = new Intl.NumberFormat("zh-CN");

function formatCount(value: number): string {
  return COUNT_FORMATTER.format(value);
}

function structureCount(value: number): string {
  return `${formatCount(value)} 结构`;
}

function shortId(id: string): string {
  return id.length > 14 ? `${id.slice(0, 8)}…` : id;
}

function actorLabel(actor: CurrentMapActorSource, itemNames: ReadonlyMap<number, string> | null): string {
  return itemNames?.get(actor.itemId)?.trim() || `物品 ${actor.itemId}`;
}

function actorDetail(actor: CurrentMapActorSource, ownerName?: string): string {
  const identity = actor.actorId > 0
    ? `结构体 ${actor.actorId}`
    : actor.nativeId !== undefined ? `结构 #${actor.nativeId}` : shortId(actor.id);
  return ownerName ? `${identity} · ${ownerName}` : identity;
}

function actorNode(
  actor: CurrentMapActorSource,
  itemNames: ReadonlyMap<number, string> | null,
  keyPrefix = "actor",
  options: { readonly ownerName?: string; readonly selectable?: boolean } = {},
): CurrentMapStructureNode {
  const label = actorLabel(actor, itemNames);
  const detail = actorDetail(actor, options.ownerName);
  const editorId = actor.editorId ?? actor.nativeId;
  return Object.freeze({
    key: `${keyPrefix}:${actor.id}`,
    kind: "actor",
    label,
    detail,
    title: `${label} · 物品编号 ${actor.itemId} · ${detail}`,
    ...(options.selectable === false ? {} : {
      selection: Object.freeze({
        kind: "actor" as const,
        id: actor.id,
        ...(editorId !== undefined ? { editorId } : {}),
      }),
    }),
  });
}

function cachedChildren(
  build: () => readonly CurrentMapStructureNode[],
): () => readonly CurrentMapStructureNode[] {
  let cached: readonly CurrentMapStructureNode[] | undefined;
  return () => cached ?? (cached = build());
}

function actorTypeGroups(
  actors: readonly CurrentMapActorSource[],
  itemNames: ReadonlyMap<number, string> | null,
  options: { readonly keyPrefix?: string; readonly selectableActors?: boolean } = {},
): readonly CurrentMapStructureNode[] {
  const byItem = new Map<number, CurrentMapActorSource[]>();
  for (const actor of actors) {
    const bucket = byItem.get(actor.itemId);
    if (bucket) bucket.push(actor);
    else byItem.set(actor.itemId, [actor]);
  }
  return Object.freeze([...byItem.entries()]
    .sort(([left], [right]) => left - right)
    .map(([itemId, members]) => {
      const label = itemNames?.get(itemId)?.trim() || `物品 ${itemId}`;
      const typeKey = options.keyPrefix
        ? `${options.keyPrefix}:actor-type:${itemId}`
        : `actor-type:${itemId}`;
      const actorNodes = (page: readonly CurrentMapActorSource[], prefix: string) => Object.freeze(page.map((actor) => actorNode(
        actor,
        itemNames,
        prefix,
        { selectable: options.selectableActors ?? true },
      )));
      const children: readonly CurrentMapStructureNode[] = members.length <= ACTORS_PER_OUTLINER_PAGE
        ? actorNodes(members, `${typeKey}:actor`)
        : Object.freeze(Array.from(
          { length: Math.ceil(members.length / ACTORS_PER_OUTLINER_PAGE) },
          (_, pageIndex): CurrentMapStructureNode => {
            const start = pageIndex * ACTORS_PER_OUTLINER_PAGE;
            const end = Math.min(start + ACTORS_PER_OUTLINER_PAGE, members.length);
            const page = members.slice(start, end);
            const pageKey = options.keyPrefix
              ? `${options.keyPrefix}:actor-page:${itemId}:${start}-${end}`
              : `actor-page:${itemId}:${start}-${end}`;
            return Object.freeze({
              key: pageKey,
              kind: "actor-page",
              label: `第 ${pageIndex + 1} 页`,
              detail: `${formatCount(start + 1)}–${formatCount(end)}`,
              title: `${label} · 第 ${pageIndex + 1} 页 · 结构体 ${start + 1}–${end} · 共 ${page.length} 个`,
              lazyChildren: cachedChildren(() => actorNodes(page, `${pageKey}:actor`)),
              emptyLabel: "该分页没有结构体。",
              defaultExpanded: false,
            });
          },
        ));
      return Object.freeze({
        key: typeKey,
        kind: "actor-type" as const,
        label,
        itemId,
        detail: formatCount(members.length),
        title: `${label} · 物品编号 ${itemId} · ${members.length} 个结构体`,
        children,
        emptyLabel: "该类型没有结构体。",
        defaultExpanded: false,
      });
    }));
}

function memberActorGroups(
  memberActorIds: readonly string[],
  actorsById: ReadonlyMap<string, CurrentMapActorSource>,
  itemNames: ReadonlyMap<number, string> | null,
  keyPrefix: string,
  selectableActors: boolean,
): readonly CurrentMapStructureNode[] {
  const actors: CurrentMapActorSource[] = [];
  const missing: CurrentMapStructureNode[] = [];
  for (const actorId of memberActorIds) {
    const actor = actorsById.get(actorId);
    if (actor) actors.push(actor);
    else missing.push(Object.freeze({
      key: `${keyPrefix}:missing:${actorId}`,
      kind: "missing" as const,
      label: "缺失结构体",
      detail: shortId(actorId),
      title: `对象引用了不存在的结构体 ${actorId}`,
    }));
  }
  return Object.freeze([
    ...actorTypeGroups(actors, itemNames, { keyPrefix, selectableActors }),
    ...missing,
  ]);
}

function objectNodes(
  objects: readonly Pick<SceneObject, "id" | "name" | "memberActorIds">[],
  actorsById: ReadonlyMap<string, CurrentMapActorSource>,
  itemNames: ReadonlyMap<number, string> | null,
  keyPrefix = "object",
): readonly CurrentMapStructureNode[] {
  return Object.freeze(objects.map((object) => {
    const objectKey = `${keyPrefix}:${object.id}`;
    return Object.freeze({
      key: objectKey,
      kind: "object" as const,
      label: object.name,
      detail: structureCount(object.memberActorIds.length),
      title: `${object.name} · ${object.memberActorIds.length} 个结构体`,
      selection: Object.freeze({ kind: "object" as const, id: object.id }),
      lazyChildren: cachedChildren(() => memberActorGroups(
        object.memberActorIds,
        actorsById,
        itemNames,
        objectKey,
        true,
      )),
      emptyLabel: "该对象没有结构体成员。",
      defaultExpanded: false,
    });
  }));
}

function prefabInstanceNodes(
  instances: readonly PrefabInstance[],
  definitions: readonly PrefabDefinition[],
  itemNames: ReadonlyMap<number, string> | null,
): readonly CurrentMapStructureNode[] {
  const definitionsById = new Map(definitions.map((definition) => [definition.id, definition]));
  const ordinalByDefinition = new Map<string, number>();
  return Object.freeze(instances.map((instance) => {
    const definition = definitionsById.get(instance.definitionId);
    const definitionName = definition?.name;
    const broken = instance.status === "broken" || !definition;
    const ordinal = (ordinalByDefinition.get(instance.definitionId) ?? 0) + 1;
    ordinalByDefinition.set(instance.definitionId, ordinal);
    const objects = definition ? prefabTemplateObjects(definition.objectTemplate) : [];
    const templateActors: readonly CurrentMapActorSource[] = definition?.objectTemplate.actors.map((actor) => ({
      id: actor.id,
      itemId: actor.itemId,
      actorId: actor.actorId,
    })) ?? [];
    const templateActorsById = new Map(templateActors.map((actor) => [actor.id, actor]));
    const objectOwnedActorIds = new Set(objects.flatMap((object) => [...object.memberActorIds]));
    const looseActors = templateActors.filter((actor) => !objectOwnedActorIds.has(actor.id));
    const children: CurrentMapStructureNode[] = objects.map((object) => {
      const objectKey = `prefab-instance:${instance.id}:object:${object.id}`;
      return Object.freeze({
        key: objectKey,
        kind: "object" as const,
        label: object.name,
        detail: structureCount(object.memberActorIds.length),
        title: `${object.name} · ${object.memberActorIds.length} 个结构体 · 属于${definitionName ?? "缺失预制件"}实例`,
        selection: Object.freeze({
          kind: "prefab-instance-object" as const,
          instanceId: instance.id,
          objectId: object.id,
          name: object.name,
          memberActorIds: Object.freeze([...object.memberActorIds]),
        }),
        lazyChildren: cachedChildren(() => memberActorGroups(
          object.memberActorIds,
          templateActorsById,
          itemNames,
          objectKey,
          false,
        )),
        emptyLabel: "该实例对象没有结构体成员。",
        defaultExpanded: false,
      });
    });
    if (looseActors.length > 0) {
      const looseKey = `prefab-instance:${instance.id}:loose-structures`;
      children.push(Object.freeze({
        key: looseKey,
        kind: "actor-collection" as const,
        label: "游离结构体",
        detail: structureCount(looseActors.length),
        title: `${definitionName ?? "缺失预制件"}实例内未归属对象的 ${looseActors.length} 个结构体`,
        lazyChildren: cachedChildren(() => actorTypeGroups(looseActors, itemNames, {
          keyPrefix: looseKey,
          selectableActors: false,
        })),
        emptyLabel: "该实例没有游离结构体。",
        defaultExpanded: false,
      }));
    }
    const structureTotal = templateActors.length;
    const composition = [
      objects.length > 0 ? `${objects.length} 对象` : "",
      structureTotal > 0 ? structureCount(structureTotal) : "",
    ].filter(Boolean).join(" · ") || "空";
    return Object.freeze({
      key: `prefab-instance:${instance.id}`,
      kind: "prefab-instance" as const,
      label: definitionName ? `${definitionName} · 实例 ${ordinal}` : `预制件缺失 · 实例 ${ordinal}`,
      detail: broken ? "引用缺失" : composition,
      title: `${instance.id} · 预制件定义 ${instance.definitionId}`,
      selection: Object.freeze({ kind: "prefab-instance" as const, id: instance.id }),
      children: Object.freeze(children),
      emptyLabel: broken ? "预制件定义缺失，无法查看所属对象。" : "该实例没有对象或游离结构体。",
      defaultExpanded: false,
    });
  }));
}

/**
 * Build the outliner from authoring-domain data. Category and entity keys stay
 * stable across saves, so folding a group can be remembered without putting UI
 * metadata into the game's semantic Actor-link graph.
 */
export function buildCurrentMapStructure(
  source: CurrentMapStructureSource,
  itemNames: ReadonlyMap<number, string> | null = null,
): CurrentMapStructureModel {
  const objects = source.sceneObjects ?? [];
  const definitions = source.prefabDefinitions ?? [];
  const instances = source.prefabInstances ?? [];
  const actorsById = new Map(source.actors.map((actor) => [actor.id, actor]));
  const objectOwnedActorIds = new Set(objects.flatMap((object) => [...object.memberActorIds]));
  const looseActors = source.actors.filter((actor) => !objectOwnedActorIds.has(actor.id));
  const structureChildren = actorTypeGroups(looseActors, itemNames);
  const objectChildren = objectNodes(objects, actorsById, itemNames);
  const instanceChildren = prefabInstanceNodes(instances, definitions, itemNames);
  const groups: readonly CurrentMapStructureNode[] = Object.freeze([
    Object.freeze({
      key: "group:structures",
      kind: "group" as const,
      label: "游离结构体",
      detail: `${looseActors.length}`,
      title: `游离结构体 · ${looseActors.length} 个`,
      children: structureChildren,
      emptyLabel: "当前地图没有游离结构体。",
      defaultExpanded: true,
    }),
    Object.freeze({
      key: "group:objects",
      kind: "group" as const,
      label: "对象",
      detail: `${objects.length}`,
      title: `对象 · ${objects.length} 个`,
      children: objectChildren,
      emptyLabel: "当前地图尚未创建对象。",
      defaultExpanded: true,
    }),
    Object.freeze({
      key: "group:prefab-instances",
      kind: "group" as const,
      label: "预制件实例",
      detail: `${instances.length}`,
      title: `预制件实例 · ${instances.length} 个`,
      children: instanceChildren,
      emptyLabel: "当前地图没有预制件实例。",
      defaultExpanded: false,
    }),
  ]);
  return Object.freeze({
    projectKey: source.projectKey,
    mapName: source.mapName,
    ...(source.readOnlyReason ? { readOnlyReason: source.readOnlyReason } : {}),
    groups,
  });
}

export function currentMapStructureFromSnapshot(
  snapshot: ProjectSnapshot,
  itemNames: ReadonlyMap<number, string> | null = null,
  readOnlyReason?: string,
): CurrentMapStructureModel {
  return buildCurrentMapStructure({
    projectKey: snapshot.project.id,
    mapName: snapshot.project.name,
    actors: snapshot.actors as readonly ActorRecord[],
    sceneObjects: snapshot.sceneObjects,
    prefabDefinitions: snapshot.prefabDefinitions,
    prefabInstances: snapshot.prefabInstances,
    ...(readOnlyReason ? { readOnlyReason } : {}),
  }, itemNames);
}
