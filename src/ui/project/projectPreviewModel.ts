// 中文：从工程模型派生侧栏预览数据（场景对象与预制件），不依赖 UI 计数器。
import {
  prefabTemplateObjects,
  type ActorRecord,
  type ProjectModel,
  type SceneObjectTransformOperation,
} from "../../project/model";
import type {
  ObjectPreviewItem,
  ObjectTransformCapability,
  PrefabPreviewItem,
  ProjectPreviewModel,
} from "./ProjectPreviews";

const CAPABILITY_PROBES: readonly SceneObjectTransformOperation[] = Object.freeze([
  { kind: "translate", delta: [100, 0, 0] },
  // Unreal rotators are pitch/yaw/roll. Compact Actors support yaw in 90° steps.
  { kind: "rotate", rotation: [0, 90, 0] },
  { kind: "scale", factor: [2, 2, 2] },
]);

function objectPreview(model: ProjectModel, objectId: string): ObjectPreviewItem {
  const object = model.sceneObject(objectId)!;
  // A capability badge only needs the members' capabilities, not three full
  // transform plans and cloned Actor payloads on every project UI refresh.
  // 中文：仅汇总成员能力，避免每次刷新都生成完整变换方案。
  const members = object.memberActorIds.map((id) => model.actor(id)).filter((actor): actor is ActorRecord => actor !== null);
  const transformCapabilities: readonly ObjectTransformCapability[] = Object.freeze(CAPABILITY_PROBES.map((probe) => Object.freeze({
    kind: probe.kind,
    unavailableCount: members.filter((actor) => probe.kind === "translate"
      ? !actor.capabilities.translate
      : probe.kind === "scale"
        ? !actor.capabilities.scale
        : !actor.capabilities.rotateAxes[1]).length,
  })));
  const supported = transformCapabilities.filter((capability) => capability.unavailableCount === 0).length;
  return Object.freeze({
    id: object.id,
    name: object.name,
    memberCount: object.memberActorIds.length,
    transformStatus: supported === CAPABILITY_PROBES.length ? "full" : supported > 0 ? "limited" : "blocked",
    transformCapabilities,
  });
}

function prefabPreview(model: ProjectModel, definitionId: string): PrefabPreviewItem {
  const definition = model.prefabDefinition(definitionId)!;
  const instanceIds = model.referenceIndex.byDefinition[definitionId] ?? [];
  const broken = instanceIds.some((instanceId) => model.prefabInstance(instanceId)?.status === "broken");
  const objects = prefabTemplateObjects(definition.objectTemplate);
  const ownedActorIds = new Set(objects.flatMap((object) => [...object.memberActorIds]));
  return Object.freeze({
    id: definition.id,
    name: definition.name,
    memberCount: definition.objectTemplate.actors.length,
    objectCount: objects.length,
    looseStructureCount: definition.objectTemplate.actors.filter((actor) => !ownedActorIds.has(actor.id)).length,
    instanceCount: instanceIds.length,
    instanceIds: Object.freeze([...instanceIds]),
    contentRevision: definition.contentRevision,
    status: broken ? "broken" : "ready",
    ...(broken ? { message: "至少一个实例引用的预制件定义缺失。" } : {}),
  });
}

/** Derive previews from the authoritative reference index, never UI-local counters. */
export function projectPreviewFromModel(
  model: ProjectModel | null,
  readOnlyReason?: string,
): ProjectPreviewModel {
  if (!model) {
    return Object.freeze({
      state: readOnlyReason ? "error" : "ready",
      ...(readOnlyReason ? { error: readOnlyReason } : {}),
      objects: Object.freeze([]),
      prefabs: Object.freeze([]),
    });
  }
  return Object.freeze({
    state: "ready",
    ...(readOnlyReason ? { readOnlyReason } : {}),
    objects: Object.freeze(model.sceneObjects.map((object) => objectPreview(model, object.id))),
    prefabs: Object.freeze(model.prefabDefinitions.map((definition) => prefabPreview(model, definition.id))),
  });
}
