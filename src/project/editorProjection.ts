// 中文：预制件实例到扁平 EditorModel 视图的投影与管理选取解析。
import { offsetTransform } from "../editor/actors";
import type { PrefabPlacementPreviewPlan } from "../editor/prefabPlacement";
import type { EditorModel, ProjectedActorInput, ProjectedLinkInput } from "../editor/model";
import type { AuthorTransform, ProjectModel } from "./model";

// 中文：合并兼容链接组，仅丢弃无法满足单属主不变量的关系。
/**
 * Project data is intentionally more permissive than the flat native Editor
 * link view. Coalesce compatible groups and omit only relationships that
 * cannot satisfy the Editor's single-owner invariant; actor projection must
 * never disappear merely because one package carries a non-renderable link.
 */
function normalizeProjectedLinks(inputs: readonly ProjectedLinkInput[]): ProjectedLinkInput[] {
  const candidates: ProjectedLinkInput[] = [];
  const groupIndexByMain = new Map<string, number>();
  for (const input of inputs) {
    const children = [...new Set(input.childStableKeys)]
      .filter((stableKey) => stableKey !== input.mainStableKey);
    if (input.kind === "pair") {
      if (children.length === 1) candidates.push({ ...input, childStableKeys: children });
      continue;
    }
    if (children.length === 0) continue;
    const existingIndex = groupIndexByMain.get(input.mainStableKey);
    if (existingIndex === undefined) {
      groupIndexByMain.set(input.mainStableKey, candidates.length);
      candidates.push({ ...input, childStableKeys: children });
      continue;
    }
    const existing = candidates[existingIndex];
    candidates[existingIndex] = {
      kind: "group",
      mainStableKey: input.mainStableKey,
      childStableKeys: [...new Set([...existing.childStableKeys, ...children])],
    };
  }

  const claimed = new Set<string>();
  return candidates.filter((link) => {
    const members = [link.mainStableKey, ...link.childStableKeys];
    if (members.some((stableKey) => claimed.has(stableKey))) return false;
    for (const stableKey of members) claimed.add(stableKey);
    return true;
  });
}

function authorTransformsEqual(left: AuthorTransform, right: AuthorTransform): boolean {
  return left.translation.every((value, axis) => value === right.translation[axis])
    && left.rotation.every((value, axis) => value === right.rotation[axis])
    && left.scale.every((value, axis) => value === right.scale[axis]);
}

function prefabStableKey(instanceId: string, templateActorId: string): string {
  return `prefab:${instanceId}:${templateActorId}`;
}

function placementPrefabInstanceProjection(
  project: ProjectModel,
  instanceId: string,
  plan: PrefabPlacementPreviewPlan,
): { readonly actors: ProjectedActorInput[]; readonly links: ProjectedLinkInput[] } | null {
  const instance = project.prefabInstance(instanceId);
  if (!plan.valid
    || !instance
    || instance.status !== "ready"
    || instance.definitionId !== plan.definitionId
    || project.prefabDefinitionContentRevision(plan.definitionId) !== plan.definitionRevision
    || !authorTransformsEqual(instance.instanceTransform, plan.transform)
    || plan.actorCount !== plan.ghostActors.length
    || plan.templateActorIds.length !== plan.ghostActors.length
    || new Set(plan.templateActorIds).size !== plan.templateActorIds.length) return null;

  const templateActorIds = new Set(plan.templateActorIds);
  if (plan.templateLinks.some((link) => (
    !templateActorIds.has(link.mainActorId)
    || link.childActorIds.some((actorId) => !templateActorIds.has(actorId))
  ))) return null;

  const translationIsZero = plan.ghostTranslation.every((value) => value === 0);
  const actors = plan.ghostActors.map((actor, index) => ({
    stableKey: prefabStableKey(instanceId, plan.templateActorIds[index]),
    ownerId: instanceId,
    actor: {
      itemId: actor.itemId,
      actorId: actor.actorId,
      transform: translationIsZero
        ? actor.transform
        : offsetTransform(actor.transform, [...plan.ghostTranslation]),
      color: actor.color,
      params: actor.params,
    },
  }));
  const links = normalizeProjectedLinks(plan.templateLinks.map((link) => ({
    kind: link.kind,
    mainStableKey: prefabStableKey(instanceId, link.mainActorId),
    childStableKeys: link.childActorIds.map((actorId) => prefabStableKey(instanceId, actorId)),
  })));
  return { actors, links };
}

function prefabInstanceProjection(
  project: ProjectModel,
  instanceId: string,
  placementPlan?: PrefabPlacementPreviewPlan,
): { readonly actors: ProjectedActorInput[]; readonly links: ProjectedLinkInput[] } {
  if (placementPlan) {
    const projection = placementPrefabInstanceProjection(project, instanceId, placementPlan);
    if (projection) return projection;
  }
  const resolved = project.resolvePrefabInstance(instanceId);
  const actors = resolved.actors.map((actor) => ({
    stableKey: actor.id,
    ownerId: instanceId,
    actor: {
      itemId: actor.itemId,
      actorId: actor.actorId,
      transform: actor.transform,
      color: actor.color,
      params: actor.params,
    },
  }));
  const links = normalizeProjectedLinks(resolved.links.map((link) => ({
    kind: link.kind,
    mainStableKey: link.mainActorId,
    childStableKeys: [...link.childActorIds],
  })));
  return { actors, links };
}

/** Resolve one template Object to the live viewport ids of a specific Prefab instance. */
export function projectedEditorIdsForPrefabObject(
  editor: EditorModel,
  instanceId: string,
  templateActorIds: readonly string[],
): readonly number[] {
  return templateActorIds.flatMap((templateActorId) => {
    const editorId = editor.projectedActorId(`prefab:${instanceId}:${templateActorId}`);
    return editorId === null ? [] : [editorId];
  });
}

/**
 * Resolve a projected-only selection to its single authoring owner.
 *
 * A child Object preview may select only part of a Prefab projection, but its
 * editing scope is still the whole instance. Mixed durable/projected or
 * multi-instance selections deliberately have no single owner.
 */
export function projectedSelectionOwnerId(
  editor: EditorModel,
  selection: readonly number[] = editor.selection,
): string | null {
  let ownerId: string | null = null;
  for (const id of selection) {
    const candidate = editor.projectedOwnerId(id);
    if (candidate === null) return null;
    if (ownerId !== null && ownerId !== candidate) return null;
    ownerId = candidate;
  }
  return ownerId;
}

// 中文：把全部就绪的预制件实例调和进编辑器视图，并保留已选属主。
/**
 * Reconcile every ready Prefab instance into the flat EditorModel view.
 *
 * Resolved actor ids already use the mandated
 * `prefab:${instanceId}:${templateActorId}` stable key.  EditorModel owns the
 * numeric viewport ids and keeps this layer outside native edits, history and
 * save plans.
 */
export function reconcileProjectPrefabProjection(
  project: ProjectModel,
  editor: EditorModel,
): boolean {
  const selectedOwnerIds = new Set(editor.selection.flatMap((id) => {
    const ownerId = editor.projectedOwnerId(id);
    return ownerId === null ? [] : [ownerId];
  }));
  const durableSelection = editor.selection.filter((id) => !editor.isProjectedActor(id));
  const actors: ProjectedActorInput[] = [];
  const links: ProjectedLinkInput[] = [];
  const instances = [...project.prefabInstances]
    .filter((instance) => instance.status === "ready")
    .sort((left, right) => left.id.localeCompare(right.id));

  for (const instance of instances) {
    const projection = prefabInstanceProjection(project, instance.id);
    actors.push(...projection.actors);
    links.push(...projection.links);
  }

  const changed = editor.reconcileProjectedActors(actors, links);
  if (selectedOwnerIds.size > 0) {
    const projectedSelection = [...selectedOwnerIds]
      .flatMap((ownerId) => editor.projectedActorIds(ownerId));
    editor.select([...durableSelection, ...projectedSelection]);
  }
  return changed;
}

/** Append one newly-created Prefab instance without rebuilding older owners. */
export function appendProjectPrefabInstanceProjection(
  project: ProjectModel,
  editor: EditorModel,
  instanceId: string,
  placementPlan?: PrefabPlacementPreviewPlan,
): boolean {
  const instance = project.prefabInstance(instanceId);
  if (!instance || instance.status !== "ready") return false;
  const projection = prefabInstanceProjection(project, instanceId, placementPlan);
  return editor.appendProjectedOwner(instanceId, projection.actors, projection.links);
}

/** Refresh or remove exactly one Prefab instance projection. */
export function reconcileProjectPrefabInstanceProjection(
  project: ProjectModel,
  editor: EditorModel,
  instanceId: string,
): boolean {
  const selected = editor.projectedActorIds(instanceId).some((id) => editor.isSelected(id));
  const selectionOutsideOwner = editor.selection.filter((id) => editor.projectedOwnerId(id) !== instanceId);
  const instance = project.prefabInstance(instanceId);
  const changed = !instance || instance.status !== "ready"
    ? editor.removeProjectedOwner(instanceId)
    : (() => {
        const projection = prefabInstanceProjection(project, instanceId);
        return editor.reconcileProjectedOwner(instanceId, projection.actors, projection.links);
      })();
  if (selected) editor.select([
    ...selectionOutsideOwner,
    ...editor.projectedActorIds(instanceId),
  ]);
  return changed;
}

// 中文：将命中提升到授权属主；预制件始终整实例选中。
/**
 * Promote a viewport hit to its authoring owner.
 *
 * Prefab contents are references and therefore always select as one instance.
 * Object members select as one Object by default; the configured drill gesture
 * selects one durable member so the Object's supported internal-edit workflow
 * remains available.
 */
export function authoringSelectionForHit(
  project: ProjectModel,
  editor: EditorModel,
  actorProjection: ReadonlyMap<number, string>,
  hitId: number,
  options: { readonly drillIntoObject?: boolean } = {},
): readonly number[] {
  const prefabOwnerId = editor.projectedOwnerId(hitId);
  if (prefabOwnerId !== null) {
    const instanceIds = editor.projectedActorIds(prefabOwnerId);
    return instanceIds.length > 0 ? instanceIds : [hitId];
  }
  if (options.drillIntoObject) return [hitId];

  const projectActorId = actorProjection.get(hitId);
  if (!projectActorId) return [hitId];
  const object = project.sceneObjects.find((candidate) => candidate.memberActorIds.includes(projectActorId));
  if (!object) return [hitId];

  const editorIdByProjectId = new Map<string, number>();
  for (const [editorId, durableId] of actorProjection) {
    if (editor.isProjectedActor(editorId) || editor.actor(editorId) === null) continue;
    editorIdByProjectId.set(durableId, editorId);
  }
  const memberIds = object.memberActorIds.flatMap((durableId) => {
    const editorId = editorIdByProjectId.get(durableId);
    return editorId === undefined ? [] : [editorId];
  });
  return memberIds.length > 0 ? memberIds : [hitId];
}
