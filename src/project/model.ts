// 中文：工程领域模型——不可变数据、引用校验、命令总线与撤销历史。
import {
  actorLocation,
  offsetTransform,
  scaleTransformAbout,
  spinTransform,
  transformCapabilities,
  type EditorTransform,
} from "../editor/actors";
import {
  multiplyQuaternions,
  quaternionToUeRotation,
  scaleByFactors,
  ueRotationToQuaternion,
  type Vector3,
} from "../editor/transform";
import { isBase64Bytes } from "./base64";
import { isLinearRgb, linearRgb } from "../editor/linearColor";
import { CUGC_SCHEMA_VERSION } from "./versionRegistry";
import type { NativeBaselineDescriptor } from "./nativeBaseline";
import {
  UGCP_SCHEMA_VERSION,
  type UgcpImportPlan,
  type UgcpImportStatus,
  type UgcpPackageReceipt,
  type UgcpProvenance,
} from "./ugcpTypes";

export type { NativeBaselineDescriptor, NativeBaselineSource } from "./nativeBaseline";

export type ProjectEntityId = string;
export type IdFactory = () => ProjectEntityId;

export const randomUuid: IdFactory = () => {
  if (!globalThis.crypto?.randomUUID) {
    throw new ProjectDomainError("PROJECT_ID_FACTORY_UNAVAILABLE", "crypto.randomUUID is unavailable");
  }
  return globalThis.crypto.randomUUID();
};

export type ProjectDomainErrorCode =
  | "PROJECT_ID_FACTORY_UNAVAILABLE"
  | "PROJECT_DUPLICATE_ID"
  | "PROJECT_ENTITY_NOT_FOUND"
  | "PROJECT_INVALID_INPUT"
  | "PROJECT_PLAN_STALE"
  | "PROJECT_SAVE_REVISION_INVALID"
  | "OBJECT_EMPTY_SELECTION"
  | "OBJECT_MEMBER_ALREADY_OWNED"
  | "OBJECT_ACTOR_NOT_MEMBER"
  | "OBJECT_TRANSFORM_UNSUPPORTED"
  | "PREFAB_DEFINITION_IN_USE"
  | "PREFAB_NESTING_UNSUPPORTED"
  | "PREFAB_OVERRIDES_UNSUPPORTED"
  | "PREFAB_CYCLE_DETECTED"
  | "PREFAB_BROKEN_REFERENCE"
  | "PREFAB_TRANSFORM_UNSUPPORTED";

// 中文：领域错误，携带稳定的错误码与可选上下文。
export class ProjectDomainError extends Error {
  constructor(
    readonly code: ProjectDomainErrorCode,
    message: string,
    readonly details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "ProjectDomainError";
  }
}

export interface ActorTransformCapabilities {
  readonly translate: boolean;
  readonly rotateAxes: readonly [boolean, boolean, boolean];
  readonly scale: boolean;
}

export interface ActorRecord {
  readonly id: ProjectEntityId;
  /** Source record index, when the actor came from native data. */
  readonly nativeId?: number;
  readonly itemId: number;
  /** Native Ord. Copies deliberately reset this to zero. */
  readonly actorId: number;
  readonly transform: EditorTransform;
  readonly color: [number, number, number] | null;
  readonly params: readonly number[];
  readonly capabilities: ActorTransformCapabilities;
}

export interface NewActorRecord {
  readonly id?: ProjectEntityId;
  readonly nativeId?: number;
  readonly itemId: number;
  readonly actorId?: number;
  readonly transform: EditorTransform;
  readonly color?: [number, number, number] | null;
  readonly params?: readonly number[];
  readonly capabilities?: ActorTransformCapabilities;
}

export interface ProjectPairLink {
  readonly kind: "pair";
  readonly mainActorId: ProjectEntityId;
  readonly childActorIds: readonly [ProjectEntityId];
}

export interface ProjectGroupLink {
  readonly kind: "group";
  readonly mainActorId: ProjectEntityId;
  /** Native group order is gameplay-significant. */
  readonly childActorIds: readonly ProjectEntityId[];
}

export type ProjectLink = ProjectPairLink | ProjectGroupLink;

export interface ProjectSettings {
  readonly mapName: string;
  readonly gameMode: number;
  readonly mapSize: number;
  readonly skyLevelNameIndex: number;
  readonly groundNameIndex: number;
}

/** Metadata only. The opaque native bytes live behind the codec boundary. */
export interface CompatibilityIdentity {
  readonly profileId: string;
  readonly profileRevision: number;
  readonly gameBuildId: string;
  readonly dataFileVersion: number;
}

export interface Project {
  readonly id: ProjectEntityId;
  readonly name: string;
  readonly cugcSchemaVersion: string;
  readonly compatibilityIdentity: CompatibilityIdentity;
  readonly projectSettings: ProjectSettings;
  readonly currentRevision: number;
}

export interface AuthorTransform {
  /** Unreal centimetres. */
  readonly translation: Vector3;
  /** Incremental Unreal rotator, in degrees. */
  readonly rotation: Vector3;
  readonly scale: Vector3;
}

export interface SceneObject {
  readonly id: ProjectEntityId;
  readonly name: string;
  /** Ordered, directly owned ActorRecord members. */
  readonly memberActorIds: readonly ProjectEntityId[];
  readonly origin: Vector3;
  readonly transform: AuthorTransform;
}

export interface PrefabTemplateObject {
  /** Scoped to this Prefab template. */
  readonly id: ProjectEntityId;
  readonly name: string;
  readonly memberActorIds: readonly ProjectEntityId[];
}

export interface PrefabObjectTemplate {
  readonly name: string;
  /** Ordered complete Actor membership, including object-owned and loose Actors. */
  readonly memberActorIds: readonly ProjectEntityId[];
  readonly origin: Vector3;
  readonly actors: readonly ActorRecord[];
  readonly links: readonly ProjectLink[];
  /**
   * Object groups inside the Prefab. Actors not listed by an object are loose
   * structure members. Missing means a legacy single-object template.
   */
  readonly objects?: readonly PrefabTemplateObject[];
  /** Always empty in V1; retained so malformed/nested input can be diagnosed. */
  readonly nestedDefinitionIds: readonly ProjectEntityId[];
}

export function prefabTemplateObjects(template: PrefabObjectTemplate): readonly PrefabTemplateObject[] {
  if (template.objects !== undefined) return template.objects;
  return Object.freeze([Object.freeze({
    id: "legacy-root-object",
    name: template.name,
    memberActorIds: template.memberActorIds,
  })]);
}

/**
 * Optional exchange lineage carried by a real project PrefabDefinition.
 *
 * Canonical bytes are base64 rather than a Uint8Array so snapshots remain
 * deeply immutable and JSON-persistable. `canonicalContentRevision` tells the
 * import bridge whether those bytes still describe the current Definition; a
 * later local edit deliberately leaves the previous receipt as ancestry while
 * forcing an explicit Replace/Fork decision for that lineage.
 */
export interface PrefabUgcpExchangeMetadata {
  readonly lineageId: string;
  readonly templateRootId: ProjectEntityId;
  readonly canonicalDigest: string;
  readonly canonicalBytesBase64: string;
  readonly canonicalContentRevision: number;
  readonly provenance: UgcpProvenance;
  readonly packageReceipts: readonly UgcpPackageReceipt[];
}

export interface PrefabDefinition {
  readonly id: ProjectEntityId;
  readonly name: string;
  readonly contentRevision: number;
  readonly objectTemplate: PrefabObjectTemplate;
  readonly exchange?: PrefabUgcpExchangeMetadata;
}

export type PrefabInstanceStatus = "ready" | "broken";

export interface PrefabInstance {
  readonly id: ProjectEntityId;
  readonly definitionId: ProjectEntityId;
  readonly instanceTransform: AuthorTransform;
  readonly status: PrefabInstanceStatus;
}

export interface ReferenceIndex {
  readonly byDefinition: Readonly<Record<ProjectEntityId, readonly ProjectEntityId[]>>;
  readonly byActor: Readonly<Record<ProjectEntityId, readonly ProjectEntityId[]>>;
  readonly byObject: Readonly<Record<ProjectEntityId, readonly ProjectEntityId[]>>;
}

export interface ProjectSnapshot {
  readonly project: Project;
  readonly nativeBaseline: NativeBaselineDescriptor;
  readonly actors: readonly ActorRecord[];
  readonly sceneObjects: readonly SceneObject[];
  readonly prefabDefinitions: readonly PrefabDefinition[];
  readonly prefabInstances: readonly PrefabInstance[];
  readonly links: readonly ProjectLink[];
}

export interface CapturedProjectSnapshot {
  readonly snapshotRevision: number;
  readonly snapshot: ProjectSnapshot;
}

export interface NewProjectInput {
  readonly id?: ProjectEntityId;
  readonly name: string;
  readonly cugcSchemaVersion?: string;
  readonly settings: ProjectSettings;
  readonly nativeBaseline: NativeBaselineDescriptor;
  readonly actors?: readonly NewActorRecord[];
  readonly links?: readonly ProjectLink[];
}

export interface ProjectModelOptions {
  readonly idFactory?: IdFactory;
}

export type SceneObjectTransformOperation =
  | { readonly kind: "translate"; readonly delta: Vector3 }
  | { readonly kind: "rotate"; readonly rotation: Vector3 }
  | { readonly kind: "scale"; readonly factor: Vector3 };

export interface IncompatibleObjectMember {
  readonly actorId: ProjectEntityId;
  readonly missingCapabilities: readonly string[];
}

export interface RejectedSceneObjectTransformPlan {
  readonly ok: false;
  readonly code: "OBJECT_TRANSFORM_UNSUPPORTED";
  readonly objectId: ProjectEntityId;
  readonly baseRevision: number;
  readonly operation: SceneObjectTransformOperation;
  readonly incompatibleMembers: readonly IncompatibleObjectMember[];
}

export interface ApplicableSceneObjectTransformPlan {
  readonly ok: true;
  readonly objectId: ProjectEntityId;
  readonly baseRevision: number;
  readonly operation: SceneObjectTransformOperation;
  readonly objectAfter: SceneObject;
  readonly actorsAfter: readonly ActorRecord[];
  readonly incompatibleMembers: readonly [];
}

export type SceneObjectTransformPlan =
  | RejectedSceneObjectTransformPlan
  | ApplicableSceneObjectTransformPlan;

export interface ResolvedPrefab {
  readonly instanceId: ProjectEntityId;
  readonly definitionId: ProjectEntityId;
  readonly contentRevision: number;
  readonly actors: readonly ActorRecord[];
  readonly links: readonly ProjectLink[];
}

/**
 * One Prefab Definition resolved at a candidate instance transform without
 * inserting an instance into the project. Placement previews and the eventual
 * create command can therefore share the exact same AuthorTransform.
 */
export interface ResolvedPrefabDefinition {
  readonly definitionId: ProjectEntityId;
  readonly definitionName: string;
  readonly contentRevision: number;
  readonly transform: AuthorTransform;
  readonly actors: readonly ActorRecord[];
  readonly links: readonly ProjectLink[];
}

export interface FlattenedActor extends ActorRecord {
  readonly source:
    | { readonly kind: "project-actor"; readonly actorId: ProjectEntityId }
    | {
        readonly kind: "prefab-instance";
        readonly instanceId: ProjectEntityId;
        readonly definitionId: ProjectEntityId;
        readonly templateActorId: ProjectEntityId;
      };
}

export interface FlattenedProject {
  readonly revision: number;
  readonly actors: readonly FlattenedActor[];
  readonly links: readonly ProjectLink[];
}

interface ProjectData {
  project: Project;
  nativeBaseline: NativeBaselineDescriptor;
  actors: ActorRecord[];
  sceneObjects: SceneObject[];
  prefabDefinitions: PrefabDefinition[];
  prefabInstances: PrefabInstance[];
  links: ProjectLink[];
}

interface HistoryEntry {
  readonly label: string;
  readonly before: ProjectData;
  readonly after: ProjectData;
}

interface ModelControl {
  execute<T>(
    label: string,
    mutate: (draft: ProjectData) => T,
    options?: { readonly assumeChanged?: boolean },
  ): { changed: boolean; result: T };
  transaction<T>(label: string, body: () => T): { changed: boolean; result: T };
  acknowledgeSaved(snapshotRevision: number): void;
  undo(): boolean;
  redo(): boolean;
  invalidateDefinition(definitionId: ProjectEntityId): void;
  invalidateInstance(instanceId: ProjectEntityId): void;
}

const controls = new WeakMap<ProjectModel, ModelControl>();

function domainError(
  code: ProjectDomainErrorCode,
  message: string,
  details?: Record<string, unknown>,
): never {
  throw new ProjectDomainError(code, message, details ? readonlyClone(details) : undefined);
}

const deeplyFrozen = new WeakSet<object>();

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== "object") return value;
  const object = value as object;
  if (deeplyFrozen.has(object) || seen.has(object)) return value;
  seen.add(object);
  for (const child of Object.values(object as Record<string, unknown>)) deepFreeze(child, seen);
  Object.freeze(value);
  deeplyFrozen.add(object);
  return value;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function readonlyClone<T>(value: T): T {
  return deepFreeze(clone(value));
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function finiteVector(value: readonly number[], field: string): asserts value is Vector3 {
  if (value.length !== 3 || !value.every(Number.isFinite)) {
    domainError("PROJECT_INVALID_INPUT", `${field} must contain three finite numbers`, { field, value });
  }
}

function identityTransform(): AuthorTransform {
  return { translation: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] };
}

function normalizeAuthorTransform(value: AuthorTransform | undefined): AuthorTransform {
  const result = value ? clone(value) : identityTransform();
  finiteVector(result.translation, "translation");
  finiteVector(result.rotation, "rotation");
  finiteVector(result.scale, "scale");
  return result;
}

export function capabilitiesForTransform(transform: EditorTransform): ActorTransformCapabilities {
  const capabilities = transformCapabilities([transform]);
  return {
    translate: true,
    rotateAxes: [...capabilities.rotateAxes] as [boolean, boolean, boolean],
    scale: capabilities.scale,
  };
}

function normalizeActor(input: NewActorRecord | ActorRecord, id: string): ActorRecord {
  if (!id) domainError("PROJECT_INVALID_INPUT", "actor id must not be empty");
  if (!Number.isFinite(input.itemId)) domainError("PROJECT_INVALID_INPUT", "actor itemId must be finite", { id });
  const transform = clone(input.transform);
  const capabilities = input.capabilities ? clone(input.capabilities) : capabilitiesForTransform(transform);
  if (capabilities.rotateAxes.length !== 3) {
    domainError("PROJECT_INVALID_INPUT", "actor rotateAxes must have exactly three entries", { id });
  }
  return {
    id,
    ...(input.nativeId === undefined ? {} : { nativeId: input.nativeId }),
    itemId: input.itemId,
    actorId: input.actorId ?? 0,
    transform,
    color: input.color === undefined || input.color === null ? null : (
      isLinearRgb(input.color) ? linearRgb(input.color)
        : domainError("PROJECT_INVALID_INPUT", "actor color must contain three finite float32 values", { actorId: id })
    ),
    params: [...(input.params ?? [])],
    capabilities,
  };
}

const validatedActors = new WeakSet<ActorRecord>();

function validateActor(actor: ActorRecord): void {
  if (deeplyFrozen.has(actor) && validatedActors.has(actor)) return;
  if (!Number.isSafeInteger(actor.itemId) || actor.itemId < 0
    || !Number.isSafeInteger(actor.actorId)
    || (actor.nativeId !== undefined && !Number.isSafeInteger(actor.nativeId))) {
    domainError("PROJECT_INVALID_INPUT", "actor native identifiers must be safe integers", { actorId: actor.id });
  }
  if (actor.color !== null && !isLinearRgb(actor.color)) {
    domainError("PROJECT_INVALID_INPUT", "actor color must contain three finite float32 values", { actorId: actor.id });
  }
  if (actor.params.some((value) => !Number.isFinite(value))) {
    domainError("PROJECT_INVALID_INPUT", "actor params must be finite", { actorId: actor.id });
  }
  const transform = actor.transform;
  if (transform.mode === 1) {
    finiteVector(transform.cell, "actor cell");
    if (!Number.isSafeInteger(transform.rotationIndex)) {
      domainError("PROJECT_INVALID_INPUT", "compact actor rotationIndex must be an integer", { actorId: actor.id });
    }
  } else {
    finiteVector(transform.location, "actor location");
    finiteVector(transform.scale, "actor scale");
    if (transform.mode === 2) finiteVector(transform.rotation, "actor rotation");
  }
  if (!actor.capabilities
    || actor.capabilities.rotateAxes.length !== 3
    || typeof actor.capabilities.translate !== "boolean"
    || typeof actor.capabilities.scale !== "boolean"
    || actor.capabilities.rotateAxes.some((value) => typeof value !== "boolean")) {
    domainError("PROJECT_INVALID_INPUT", "actor capabilities are invalid", { actorId: actor.id });
  }
}

function actorAsNew(actor: ActorRecord): NewActorRecord {
  return {
    id: actor.id,
    ...(actor.nativeId === undefined ? {} : { nativeId: actor.nativeId }),
    itemId: actor.itemId,
    actorId: actor.actorId,
    transform: actor.transform,
    color: actor.color,
    params: actor.params,
    capabilities: actor.capabilities,
  };
}

function nextEntityId(factory: IdFactory): string {
  const id = factory();
  if (typeof id !== "string" || id.length === 0) {
    domainError("PROJECT_INVALID_INPUT", "id factory must return a non-empty string");
  }
  return id;
}

function findActor(data: ProjectData, id: string): ActorRecord {
  const actor = indexedActor(data.actors, id);
  if (!actor) domainError("PROJECT_ENTITY_NOT_FOUND", `actor ${id} was not found`, { entity: "actor", id });
  return actor;
}

const actorIndexes = new WeakMap<ActorRecord[], ReadonlyMap<string, ActorRecord>>();

function indexedActor(actors: ActorRecord[], id: string): ActorRecord | undefined {
  if (!deeplyFrozen.has(actors)) return actors.find((actor) => actor.id === id);
  let index = actorIndexes.get(actors);
  if (!index) {
    index = new Map(actors.map((actor) => [actor.id, actor]));
    actorIndexes.set(actors, index);
  }
  return index.get(id);
}

function actorsForIds(data: ProjectData, ids: readonly string[]): ActorRecord[] {
  if (deeplyFrozen.has(data.actors) || ids.length < 8) return ids.map((id) => findActor(data, id));
  const byId = new Map(data.actors.map((actor) => [actor.id, actor]));
  return ids.map((id) => {
    const actor = byId.get(id);
    if (!actor) domainError("PROJECT_ENTITY_NOT_FOUND", `actor ${id} was not found`, { entity: "actor", id });
    return actor;
  });
}

function findObject(data: ProjectData, id: string): SceneObject {
  const object = data.sceneObjects.find((candidate) => candidate.id === id);
  if (!object) domainError("PROJECT_ENTITY_NOT_FOUND", `object ${id} was not found`, { entity: "object", id });
  return object;
}

function findDefinition(data: ProjectData, id: string): PrefabDefinition {
  const definition = data.prefabDefinitions.find((candidate) => candidate.id === id);
  if (!definition) {
    domainError("PROJECT_ENTITY_NOT_FOUND", `prefab definition ${id} was not found`, {
      entity: "prefab-definition",
      id,
    });
  }
  return definition;
}

function findInstance(data: ProjectData, id: string): PrefabInstance {
  const instance = data.prefabInstances.find((candidate) => candidate.id === id);
  if (!instance) {
    domainError("PROJECT_ENTITY_NOT_FOUND", `prefab instance ${id} was not found`, {
      entity: "prefab-instance",
      id,
    });
  }
  return instance;
}

function memberOwner(data: ProjectData, actorId: string): SceneObject | undefined {
  return data.sceneObjects.find((object) => object.memberActorIds.includes(actorId));
}

interface ResolvedPrefabSourceSelection {
  readonly actors: readonly ActorRecord[];
  readonly objects: readonly SceneObject[];
  readonly looseActorIds: readonly ProjectEntityId[];
}

function resolvePrefabSourceSelection(
  data: ProjectData,
  memberActorIds: readonly ProjectEntityId[],
): ResolvedPrefabSourceSelection {
  if (memberActorIds.length === 0 || new Set(memberActorIds).size !== memberActorIds.length) {
    domainError("OBJECT_EMPTY_SELECTION", "a prefab needs a non-empty unique actor selection");
  }
  const actors = actorsForIds(data, memberActorIds);
  const selected = new Set(memberActorIds);
  const objects = data.sceneObjects.filter((object) => {
    const selectedMembers = object.memberActorIds.filter((id) => selected.has(id));
    if (selectedMembers.length === 0) return false;
    if (selectedMembers.length !== object.memberActorIds.length) {
      domainError("PROJECT_INVALID_INPUT", `selection contains only part of object ${object.id}`, {
        objectId: object.id,
        selectedMemberIds: selectedMembers,
        memberActorIds: object.memberActorIds,
      });
    }
    return true;
  });
  const objectOwned = new Set(objects.flatMap((object) => [...object.memberActorIds]));
  return {
    actors,
    objects,
    looseActorIds: memberActorIds.filter((id) => !objectOwned.has(id)),
  };
}

function defaultOrigin(actors: readonly ActorRecord[]): Vector3 {
  if (actors.length === 0) domainError("OBJECT_EMPTY_SELECTION", "an object must contain at least one actor");
  const locations = actors.map((actor) => actorLocation(actor.transform));
  const min: Vector3 = [...locations[0]];
  const max: Vector3 = [...locations[0]];
  for (const location of locations.slice(1)) {
    for (const axis of [0, 1, 2] as const) {
      min[axis] = Math.min(min[axis], location[axis]);
      max[axis] = Math.max(max[axis], location[axis]);
    }
  }
  return [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
}

function prefabTemplateFromSelection(
  data: ProjectData,
  memberActorIds: readonly ProjectEntityId[],
  actorIdMap: ReadonlyMap<ProjectEntityId, ProjectEntityId>,
  objectIdMap: ReadonlyMap<ProjectEntityId, ProjectEntityId>,
  name: string,
): PrefabObjectTemplate {
  const selection = resolvePrefabSourceSelection(data, memberActorIds);
  const selected = new Set(memberActorIds);
  const actors = selection.actors.map((actor) => {
    const id = actorIdMap.get(actor.id) as string;
    return normalizeActor({
      ...actorAsNew(actor),
      id,
      nativeId: undefined,
      actorId: 0,
      params: [...actor.params],
    }, id);
  });
  return {
    name: selection.objects.length === 1 && selection.looseActorIds.length === 0
      ? selection.objects[0].name
      : name,
    memberActorIds: memberActorIds.map((id) => actorIdMap.get(id) as string),
    origin: selection.objects.length === 1 && selection.looseActorIds.length === 0
      ? [...selection.objects[0].origin]
      : defaultOrigin(selection.actors),
    actors,
    links: data.links
      .filter((link) => linkMembers(link).every((id) => selected.has(id)))
      .map((link) => remapLink(link, actorIdMap)),
    objects: selection.objects.map((object) => ({
      id: objectIdMap.get(object.id) as string,
      name: object.name,
      memberActorIds: object.memberActorIds.map((id) => actorIdMap.get(id) as string),
    })),
    nestedDefinitionIds: [],
  };
}

function linkMembers(link: ProjectLink): readonly string[] {
  return [link.mainActorId, ...link.childActorIds];
}

function remapLink(link: ProjectLink, remap: ReadonlyMap<string, string>): ProjectLink {
  const mainActorId = remap.get(link.mainActorId) ?? link.mainActorId;
  const children = link.childActorIds.map((id) => remap.get(id) ?? id);
  return link.kind === "pair"
    ? { kind: "pair", mainActorId, childActorIds: [children[0]] }
    : { kind: "group", mainActorId, childActorIds: children };
}

function linkKey(link: ProjectLink): string {
  return `${link.kind}:${link.mainActorId}:${link.childActorIds.join(",")}`;
}

function buildReferenceIndex(data: ProjectData): ReferenceIndex {
  const byDefinition: Record<string, string[]> = {};
  const byActor: Record<string, string[]> = {};
  const byObject: Record<string, string[]> = {};
  for (const definition of data.prefabDefinitions) byDefinition[definition.id] = [];
  for (const instance of data.prefabInstances) {
    (byDefinition[instance.definitionId] ??= []).push(instance.id);
  }
  for (const object of data.sceneObjects) {
    byObject[object.id] = [...object.memberActorIds];
    for (const actorId of object.memberActorIds) (byActor[actorId] ??= []).push(object.id);
  }
  for (const values of Object.values(byDefinition)) values.sort(compareIds);
  for (const values of Object.values(byActor)) values.sort(compareIds);
  return { byDefinition, byActor, byObject };
}

function definitionCycle(data: ProjectData): readonly string[] | null {
  const graph = new Map(data.prefabDefinitions.map((definition) => [
    definition.id,
    [...definition.objectTemplate.nestedDefinitionIds],
  ]));
  const visited = new Set<string>();
  const active = new Set<string>();
  const path: string[] = [];
  const visit = (id: string): string[] | null => {
    if (active.has(id)) {
      const start = path.indexOf(id);
      return [...path.slice(start), id];
    }
    if (visited.has(id)) return null;
    visited.add(id);
    active.add(id);
    path.push(id);
    for (const child of graph.get(id) ?? []) {
      const cycle = visit(child);
      if (cycle) return cycle;
    }
    path.pop();
    active.delete(id);
    return null;
  };
  for (const id of graph.keys()) {
    const cycle = visit(id);
    if (cycle) return cycle;
  }
  return null;
}

function normalizeInstanceStatuses(data: ProjectData): void {
  const definitions = new Set(data.prefabDefinitions.map((definition) => definition.id));
  if (data.prefabInstances.every((instance) =>
    instance.status === (definitions.has(instance.definitionId) ? "ready" : "broken"))) return;
  data.prefabInstances = data.prefabInstances.map((instance) => {
    const status = definitions.has(instance.definitionId) ? "ready" : "broken";
    return instance.status === status ? instance : { ...instance, status };
  });
}

function validateTemplate(template: PrefabObjectTemplate): void {
  finiteVector(template.origin, "prefab origin");
  if (template.memberActorIds.length === 0) {
    domainError("OBJECT_EMPTY_SELECTION", "a prefab template must contain at least one actor");
  }
  const actorIds = new Set(template.actors.map((actor) => actor.id));
  if (actorIds.size !== template.actors.length) {
    domainError("PROJECT_DUPLICATE_ID", "prefab template actor ids must be unique");
  }
  for (const actor of template.actors) validateActor(actor);
  if (new Set(template.memberActorIds).size !== template.memberActorIds.length
    || template.memberActorIds.some((id) => !actorIds.has(id))) {
    domainError("PROJECT_INVALID_INPUT", "prefab template membership is invalid");
  }
  const memberIds = new Set(template.memberActorIds);
  const objectIds = new Set<string>();
  const objectOwnedActorIds = new Set<string>();
  for (const object of template.objects ?? []) {
    if (!object.id || objectIds.has(object.id)) {
      domainError("PROJECT_DUPLICATE_ID", "prefab template object ids must be non-empty and unique");
    }
    objectIds.add(object.id);
    if (!object.name || object.memberActorIds.length === 0
      || new Set(object.memberActorIds).size !== object.memberActorIds.length) {
      domainError("PROJECT_INVALID_INPUT", "prefab template object membership must be a non-empty ordered set");
    }
    for (const actorId of object.memberActorIds) {
      if (!memberIds.has(actorId)) {
        domainError("PROJECT_INVALID_INPUT", `prefab template object ${object.id} references a non-member actor ${actorId}`);
      }
      if (objectOwnedActorIds.has(actorId)) {
        domainError("OBJECT_MEMBER_ALREADY_OWNED", `prefab template actor ${actorId} belongs to more than one object`);
      }
      objectOwnedActorIds.add(actorId);
    }
  }
  for (const link of template.links) {
    if (link.kind === "pair" && link.childActorIds.length !== 1) {
      domainError("PROJECT_INVALID_INPUT", "a pair link must have exactly one child");
    }
    if (linkMembers(link).some((id) => !actorIds.has(id))) {
      domainError("PROJECT_INVALID_INPUT", "prefab links must remain inside the template", { link });
    }
  }
}

const PORTABLE_UGCP_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;

function validateUgcpProvenance(provenance: UgcpProvenance, field: string): void {
  if (!PORTABLE_UGCP_ID.test(provenance.originProjectId)
    || !PORTABLE_UGCP_ID.test(provenance.originDefinitionId)
    || !Number.isSafeInteger(provenance.sourceContentRevision)
    || provenance.sourceContentRevision < 0
    || !Number.isFinite(Date.parse(provenance.exportedAt))
    || typeof provenance.exporter.productVersion !== "string"
    || provenance.exporter.productVersion.length === 0
    || typeof provenance.exporter.packageVersion !== "string"
    || provenance.exporter.packageVersion.length === 0
    || (provenance.exporter.ugcpSchemaVersion !== 1 && provenance.exporter.ugcpSchemaVersion !== UGCP_SCHEMA_VERSION)
    || (provenance.exporter.commit !== undefined && !PORTABLE_UGCP_ID.test(provenance.exporter.commit))) {
    domainError("PROJECT_INVALID_INPUT", `${field} provenance is invalid`);
  }
  const hasParentId = provenance.parentPackageId !== undefined;
  const hasParentDigest = provenance.parentCanonicalDigest !== undefined;
  if (hasParentId !== hasParentDigest
    || (hasParentId && !PORTABLE_UGCP_ID.test(provenance.parentPackageId!))
    || (hasParentDigest && !SHA256_HEX.test(provenance.parentCanonicalDigest!))) {
    domainError("PROJECT_INVALID_INPUT", `${field} provenance parent is invalid`);
  }
}

function validatePrefabExchange(
  definition: PrefabDefinition,
  exchange: PrefabUgcpExchangeMetadata,
  lineageIds: Set<string>,
  packageIds: Set<string>,
): void {
  const field = `prefab definition ${definition.id} exchange`;
  if (!PORTABLE_UGCP_ID.test(definition.id)
    || definition.objectTemplate.actors.some((actor) => !PORTABLE_UGCP_ID.test(actor.id))
    || !PORTABLE_UGCP_ID.test(exchange.lineageId)
    || lineageIds.has(exchange.lineageId)) {
    domainError("PROJECT_INVALID_INPUT", `${field} lineage is invalid or duplicated`);
  }
  lineageIds.add(exchange.lineageId);
  if (!PORTABLE_UGCP_ID.test(exchange.templateRootId)
    || !SHA256_HEX.test(exchange.canonicalDigest)
    || exchange.canonicalBytesBase64.length === 0
    || !isBase64Bytes(exchange.canonicalBytesBase64)
    || !Number.isSafeInteger(exchange.canonicalContentRevision)
    || exchange.canonicalContentRevision < 1
    || exchange.canonicalContentRevision > definition.contentRevision
    || !Array.isArray(exchange.packageReceipts)
    || exchange.packageReceipts.length === 0) {
    domainError("PROJECT_INVALID_INPUT", `${field} canonical metadata is invalid`);
  }
  validateUgcpProvenance(exchange.provenance, field);
  for (const receipt of exchange.packageReceipts) {
    if (!PORTABLE_UGCP_ID.test(receipt.packageId)
      || packageIds.has(receipt.packageId)
      || !SHA256_HEX.test(receipt.packageDigest)
      || !SHA256_HEX.test(receipt.canonicalDigest)
      || !PORTABLE_UGCP_ID.test(receipt.sourceLineageId)
      || receipt.importedLineageId !== exchange.lineageId
      || receipt.definitionId !== definition.id) {
      domainError("PROJECT_INVALID_INPUT", `${field} package receipt is invalid or duplicated`);
    }
    packageIds.add(receipt.packageId);
  }
}

const actorIdSets = new WeakMap<ActorRecord[], ReadonlySet<string>>();

function validateData(data: ProjectData, allowBroken: boolean): void {
  if (!Number.isSafeInteger(data.project.currentRevision) || data.project.currentRevision < 0) {
    domainError("PROJECT_INVALID_INPUT", "currentRevision must be a non-negative safe integer");
  }
  if (data.project.id.length === 0 || data.project.name.length === 0) {
    domainError("PROJECT_INVALID_INPUT", "project id and name must not be empty");
  }
  const settings = data.project.projectSettings;
  if (typeof settings.mapName !== "string"
    || ![settings.gameMode, settings.mapSize, settings.skyLevelNameIndex, settings.groundNameIndex]
      .every(Number.isFinite)) {
    domainError("PROJECT_INVALID_INPUT", "project settings are invalid");
  }
  if (data.nativeBaseline.path !== "native/base.data"
    || data.nativeBaseline.byteLength < 0
    || !Number.isSafeInteger(data.nativeBaseline.byteLength)) {
    domainError("PROJECT_INVALID_INPUT", "native baseline descriptor is invalid");
  }

  let actorIds = deeplyFrozen.has(data.actors) ? actorIdSets.get(data.actors) : undefined;
  if (!actorIds) {
    const checked = new Set<string>();
    for (const actor of data.actors) {
      if (!actor.id || checked.has(actor.id)) {
        domainError("PROJECT_DUPLICATE_ID", `duplicate actor id ${actor.id}`, { entity: "actor", id: actor.id });
      }
      checked.add(actor.id);
      validateActor(actor);
      validatedActors.add(actor);
    }
    actorIds = checked;
    actorIdSets.set(data.actors, checked);
  }
  if (actorIds.has(data.project.id)) {
    domainError("PROJECT_DUPLICATE_ID", `duplicate actor id ${data.project.id}`);
  }
  const ids = new Set<string>([data.project.id]);
  const register = (id: string, entity: string): void => {
    if (!id || ids.has(id) || actorIds.has(id)) domainError("PROJECT_DUPLICATE_ID", `duplicate ${entity} id ${id}`, { entity, id });
    ids.add(id);
  };
  for (const object of data.sceneObjects) register(object.id, "object");
  for (const definition of data.prefabDefinitions) {
    register(definition.id, "prefab-definition");
    for (const actor of definition.objectTemplate.actors) register(actor.id, "prefab-template-actor");
    if (definition.exchange) register(definition.exchange.templateRootId, "prefab-template-root");
  }
  for (const instance of data.prefabInstances) register(instance.id, "prefab-instance");

  const ownedActors = new Set<string>();
  for (const object of data.sceneObjects) {
    finiteVector(object.origin, "object origin");
    normalizeAuthorTransform(object.transform);
    if (object.memberActorIds.length === 0 || new Set(object.memberActorIds).size !== object.memberActorIds.length) {
      domainError("PROJECT_INVALID_INPUT", "object membership must be a non-empty ordered set", { objectId: object.id });
    }
    for (const actorId of object.memberActorIds) {
      if (!actorIds.has(actorId)) {
        domainError("PROJECT_ENTITY_NOT_FOUND", `object ${object.id} references missing actor ${actorId}`);
      }
      if (ownedActors.has(actorId)) {
        domainError("OBJECT_MEMBER_ALREADY_OWNED", `actor ${actorId} belongs to more than one object`, { actorId });
      }
      ownedActors.add(actorId);
    }
  }
  for (const link of data.links) {
    if (link.kind === "pair" && link.childActorIds.length !== 1) {
      domainError("PROJECT_INVALID_INPUT", "a pair link must have exactly one child");
    }
    if (linkMembers(link).some((id) => !actorIds.has(id))) {
      domainError("PROJECT_ENTITY_NOT_FOUND", "project link references a missing actor", { link });
    }
  }
  const lineageIds = new Set<string>();
  const packageIds = new Set<string>();
  for (const definition of data.prefabDefinitions) {
    if (!Number.isSafeInteger(definition.contentRevision) || definition.contentRevision < 1) {
      domainError("PROJECT_INVALID_INPUT", `prefab definition ${definition.id} contentRevision is invalid`);
    }
    validateTemplate(definition.objectTemplate);
    if (definition.exchange) validatePrefabExchange(definition, definition.exchange, lineageIds, packageIds);
  }
  const cycle = definitionCycle(data);
  if (cycle) domainError("PREFAB_CYCLE_DETECTED", "prefab definition cycle detected", { cycle });
  const nested = data.prefabDefinitions.find((definition) => definition.objectTemplate.nestedDefinitionIds.length > 0);
  if (nested) {
    domainError("PREFAB_NESTING_UNSUPPORTED", "nested prefabs are not supported in V1", {
      definitionId: nested.id,
      nestedDefinitionIds: nested.objectTemplate.nestedDefinitionIds,
    });
  }
  const definitionIds = new Set(data.prefabDefinitions.map((definition) => definition.id));
  for (const instance of data.prefabInstances) {
    normalizeAuthorTransform(instance.instanceTransform);
    if (!definitionIds.has(instance.definitionId) && !allowBroken) {
      domainError("PREFAB_BROKEN_REFERENCE", `instance ${instance.id} references a missing definition`, {
        instanceId: instance.id,
        definitionId: instance.definitionId,
      });
    }
  }
  normalizeInstanceStatuses(data);
}

function dataFromSnapshot(snapshot: ProjectSnapshot): ProjectData {
  return {
    project: clone(snapshot.project),
    nativeBaseline: clone(snapshot.nativeBaseline),
    actors: snapshot.actors.map((actor) => normalizeActor(actorAsNew(actor), actor.id)),
    sceneObjects: clone([...snapshot.sceneObjects]),
    prefabDefinitions: clone([...snapshot.prefabDefinitions]),
    prefabInstances: clone([...snapshot.prefabInstances]),
    links: clone([...snapshot.links]),
  };
}

function snapshotFromData(data: ProjectData): ProjectSnapshot {
  return data;
}

function dataEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length
      && left.every((value, index) => dataEqual(value, right[index]));
  }
  const keys = Object.keys(left);
  const other = right as Record<string, unknown>;
  return keys.length === Object.keys(right).length
    && keys.every((key) => Object.hasOwn(other, key) && dataEqual((left as Record<string, unknown>)[key], other[key]));
}

function commandDraft(data: ProjectData): ProjectData {
  // Commands replace records; only the collection containers need private copies.
  return {
    ...data,
    actors: [...data.actors],
    sceneObjects: [...data.sceneObjects],
    prefabDefinitions: [...data.prefabDefinitions],
    prefabInstances: [...data.prefabInstances],
    links: [...data.links],
  };
}

function shareUnchangedCollections(before: ProjectData, after: ProjectData): void {
  for (const key of ["actors", "sceneObjects", "prefabDefinitions", "prefabInstances", "links"] as const) {
    const previous = before[key];
    const next = after[key];
    if (previous.length === next.length && previous.every((value, index) => value === next[index])) {
      Object.assign(after, { [key]: previous });
    }
  }
}

function materializedActorPayloadKey(
  actor: Pick<ActorRecord, "itemId" | "transform" | "color" | "params">,
): string {
  const transform = actor.transform;
  const transformKey = transform.mode === 1
    ? [1, transform.cell[0], transform.cell[1], transform.cell[2], transform.rotationIndex]
    : transform.mode === 2
      ? [
          2,
          transform.location[0], transform.location[1], transform.location[2],
          transform.rotation[0], transform.rotation[1], transform.rotation[2],
          transform.scale[0], transform.scale[1], transform.scale[2],
        ]
      : [
          3,
          transform.location[0], transform.location[1], transform.location[2],
          transform.scale[0], transform.scale[1], transform.scale[2],
        ];
  return JSON.stringify([actor.itemId, transformKey, actor.color, actor.params]);
}

function operationRequirements(
  operation: SceneObjectTransformOperation,
  actor: ActorRecord,
): string[] {
  const capabilities = actor.capabilities;
  if (operation.kind === "translate") return capabilities.translate ? [] : ["translate"];
  if (operation.kind === "scale") {
    const changesScale = operation.factor.some((value) => value !== 1);
    return changesScale && !capabilities.scale ? ["scale"] : [];
  }
  const missingAxes = operation.rotation.flatMap((value, axis) =>
    value !== 0 && !capabilities.rotateAxes[axis] ? [`rotate-axis-${axis}`] : []);
  if (missingAxes.length > 0) return missingAxes;
  if (actor.transform.mode === 1 && operation.rotation[1] !== 0) {
    const quarterTurns = operation.rotation[1] / 90;
    if (Math.abs(quarterTurns - Math.round(quarterTurns)) > 1e-9) return ["rotate-step-90"];
  }
  return [];
}

function applyOperation(
  transform: EditorTransform,
  operation: SceneObjectTransformOperation,
  origin: Vector3,
): EditorTransform {
  if (operation.kind === "translate") return offsetTransform(transform, operation.delta);
  if (operation.kind === "scale") return scaleTransformAbout(transform, operation.factor, origin);
  return spinTransform(transform, ueRotationToQuaternion(operation.rotation), origin);
}

function nextObjectAfterOperation(object: SceneObject, operation: SceneObjectTransformOperation): SceneObject {
  const transform = clone(object.transform);
  if (operation.kind === "translate") {
    return {
      ...object,
      origin: object.origin.map((value, axis) => value + operation.delta[axis]) as Vector3,
      transform: {
        ...transform,
        translation: transform.translation.map((value, axis) => value + operation.delta[axis]) as Vector3,
      },
    };
  }
  if (operation.kind === "scale") {
    return {
      ...object,
      transform: {
        ...transform,
        scale: scaleByFactors(transform.scale, operation.factor),
      },
    };
  }
  const nextRotation = quaternionToUeRotation(multiplyQuaternions(
    ueRotationToQuaternion(operation.rotation),
    ueRotationToQuaternion(transform.rotation),
  ));
  return { ...object, transform: { ...transform, rotation: nextRotation } };
}

function planObjectTransform(data: ProjectData, objectId: string, operation: SceneObjectTransformOperation): SceneObjectTransformPlan {
  if (operation.kind === "translate") finiteVector(operation.delta, "translation delta");
  else if (operation.kind === "rotate") finiteVector(operation.rotation, "rotation delta");
  else finiteVector(operation.factor, "scale factor");
  const object = findObject(data, objectId);
  const actors = object.memberActorIds.map((id) => findActor(data, id));
  const incompatibleMembers = actors.flatMap((actor) => {
    const missingCapabilities = operationRequirements(operation, actor);
    return missingCapabilities.length > 0 ? [{ actorId: actor.id, missingCapabilities }] : [];
  });
  if (incompatibleMembers.length > 0) {
    return readonlyClone({
      ok: false,
      code: "OBJECT_TRANSFORM_UNSUPPORTED",
      objectId,
      baseRevision: data.project.currentRevision,
      operation,
      incompatibleMembers,
    });
  }
  return readonlyClone({
    ok: true,
    objectId,
    baseRevision: data.project.currentRevision,
    operation,
    objectAfter: nextObjectAfterOperation(object, operation),
    actorsAfter: actors.map((actor) => ({
      ...actor,
      transform: applyOperation(actor.transform, operation, object.origin),
    })),
    incompatibleMembers: [],
  });
}

function transformHasWork(transform: AuthorTransform): boolean {
  return transform.translation.some((value) => value !== 0)
    || transform.rotation.some((value) => value !== 0)
    || transform.scale.some((value) => value !== 1);
}

function assertPrefabTransformSupported(template: PrefabObjectTemplate, transform: AuthorTransform): void {
  if (!transformHasWork(transform)) return;
  const operations: SceneObjectTransformOperation[] = [
    { kind: "scale", factor: transform.scale },
    { kind: "rotate", rotation: transform.rotation },
    { kind: "translate", delta: transform.translation },
  ];
  const incompatible = template.actors.flatMap((actor) => operations.flatMap((operation) => {
    const missingCapabilities = operationRequirements(operation, actor);
    return missingCapabilities.length > 0 ? [{ actorId: actor.id, missingCapabilities }] : [];
  }));
  if (incompatible.length > 0) {
    domainError("PREFAB_TRANSFORM_UNSUPPORTED", "prefab instance transform exceeds member capabilities", {
      incompatibleMembers: incompatible,
    });
  }
}

function assertDefinitionInstancesSupported(
  data: ProjectData,
  definitionId: ProjectEntityId,
  template: PrefabObjectTemplate,
): void {
  for (const instance of data.prefabInstances) {
    if (instance.definitionId === definitionId) {
      assertPrefabTransformSupported(template, instance.instanceTransform);
    }
  }
}

function applyAuthorTransform(transform: EditorTransform, author: AuthorTransform, origin: Vector3): EditorTransform {
  let result = transform;
  // An absolute instance transform must retain zero axes authored in its template.
  if (author.scale.some((value) => value !== 1)) result = scaleTransformAbout(result, author.scale, origin, false);
  if (author.rotation.some((value) => value !== 0)) {
    result = spinTransform(result, ueRotationToQuaternion(author.rotation), origin);
  }
  if (author.translation.some((value) => value !== 0)) result = offsetTransform(result, author.translation);
  return result;
}

function resolvePrefab(
  data: ProjectData,
  instance: PrefabInstance,
  actorIdFor: (templateActorId: string) => string,
): ResolvedPrefab {
  const definition = data.prefabDefinitions.find((candidate) => candidate.id === instance.definitionId);
  if (!definition) {
    domainError("PREFAB_BROKEN_REFERENCE", `instance ${instance.id} references missing definition ${instance.definitionId}`, {
      instanceId: instance.id,
      definitionId: instance.definitionId,
    });
  }
  assertPrefabTransformSupported(definition.objectTemplate, instance.instanceTransform);
  const remap = new Map(definition.objectTemplate.actors.map((actor) => [actor.id, actorIdFor(actor.id)]));
  const actors = definition.objectTemplate.actors.map((actor) => ({
    ...actor,
    id: remap.get(actor.id) as string,
    actorId: 0,
    nativeId: undefined,
    transform: applyAuthorTransform(actor.transform, instance.instanceTransform, definition.objectTemplate.origin),
    params: [...actor.params],
    capabilities: clone(actor.capabilities),
  }));
  const links = definition.objectTemplate.links.map((link) => remapLink(link, remap));
  return {
    instanceId: instance.id,
    definitionId: definition.id,
    contentRevision: definition.contentRevision,
    actors,
    links,
  };
}

// 中文：以事务方式修改工程数据，维护 revision、撤销/重做与预制件缓存。
export class ProjectModel {
  #data: ProjectData;
  #lastSavedRevision: number | null;
  #undoStack: HistoryEntry[] = [];
  #redoStack: HistoryEntry[] = [];
  #prefabCache = new Map<string, ResolvedPrefab>();

  readonly commands: ProjectCommandBus;

  private constructor(
    data: ProjectData,
    lastSavedRevision: number | null,
    options: ProjectModelOptions,
    allowBroken: boolean,
  ) {
    validateData(data, allowBroken);
    this.#data = deepFreeze(data);
    this.#lastSavedRevision = lastSavedRevision;
    let transactionDepth = 0;
    controls.set(this, {
      execute: <T>(
        label: string,
        mutate: (draft: ProjectData) => T,
        executeOptions: { readonly assumeChanged?: boolean } = {},
      ): { changed: boolean; result: T } => {
        const before = this.#data;
        const draft = commandDraft(before);
        const result = mutate(draft);
        shareUnchangedCollections(before, draft);
        validateData(draft, true);
        if (!executeOptions.assumeChanged && dataEqual(before, draft)) return { changed: false, result };
        draft.project = { ...draft.project, currentRevision: this.#data.project.currentRevision + 1 };
        this.#data = deepFreeze(draft);
        this.#undoStack.push({ label, before, after: draft });
        this.#redoStack = [];
        return { changed: true, result };
      },
      transaction: <T>(label: string, body: () => T): { changed: boolean; result: T } => {
        if (transactionDepth > 0) {
          const revisionBefore = this.#data.project.currentRevision;
          const result = body();
          return { changed: this.#data.project.currentRevision !== revisionBefore, result };
        }
        const before = this.#data;
        const undoBefore = [...this.#undoStack];
        const redoBefore = [...this.#redoStack];
        const lastSavedBefore = this.#lastSavedRevision;
        const cacheBefore = new Map(this.#prefabCache);
        transactionDepth += 1;
        try {
          const result = body();
          const comparableAfter: ProjectData = {
            ...this.#data,
            project: { ...this.#data.project, currentRevision: before.project.currentRevision },
          };
          const changed = !dataEqual(before, comparableAfter);
          if (!changed) {
            this.#data = before;
            this.#undoStack = undoBefore;
            this.#redoStack = redoBefore;
            this.#lastSavedRevision = lastSavedBefore;
            this.#prefabCache = cacheBefore;
            return { changed: false, result };
          }
          const after: ProjectData = {
            ...this.#data,
            project: { ...this.#data.project, currentRevision: before.project.currentRevision + 1 },
          };
          validateData(after, true);
          this.#data = deepFreeze(after);
          this.#undoStack = [...undoBefore, { label, before, after }];
          this.#redoStack = [];
          this.#prefabCache.clear();
          return { changed: true, result };
        } catch (error) {
          this.#data = before;
          this.#undoStack = undoBefore;
          this.#redoStack = redoBefore;
          this.#lastSavedRevision = lastSavedBefore;
          this.#prefabCache = cacheBefore;
          throw error;
        } finally {
          transactionDepth -= 1;
        }
      },
      acknowledgeSaved: (snapshotRevision: number): void => {
        if (!Number.isSafeInteger(snapshotRevision)
          || snapshotRevision < 0
          || snapshotRevision > this.#data.project.currentRevision) {
          domainError("PROJECT_SAVE_REVISION_INVALID", "saved revision is outside the project revision range", {
            snapshotRevision,
            currentRevision: this.#data.project.currentRevision,
          });
        }
        if (this.#lastSavedRevision === null || snapshotRevision > this.#lastSavedRevision) {
          this.#lastSavedRevision = snapshotRevision;
        }
      },
      undo: (): boolean => {
        const entry = this.#undoStack.pop();
        if (!entry) return false;
        const revision = this.#data.project.currentRevision + 1;
        const restored = { ...entry.before, project: { ...entry.before.project, currentRevision: revision } };
        validateData(restored, true);
        this.#data = deepFreeze(restored);
        this.#redoStack.push(entry);
        this.#prefabCache.clear();
        return true;
      },
      redo: (): boolean => {
        const entry = this.#redoStack.pop();
        if (!entry) return false;
        const revision = this.#data.project.currentRevision + 1;
        const restored = { ...entry.after, project: { ...entry.after.project, currentRevision: revision } };
        validateData(restored, true);
        this.#data = deepFreeze(restored);
        this.#undoStack.push(entry);
        this.#prefabCache.clear();
        return true;
      },
      invalidateDefinition: (definitionId: string): void => {
        const index = buildReferenceIndex(this.#data);
        for (const instanceId of index.byDefinition[definitionId] ?? []) this.#prefabCache.delete(instanceId);
      },
      invalidateInstance: (instanceId: string): void => {
        this.#prefabCache.delete(instanceId);
      },
    });
    this.commands = new ProjectCommandBus(this, options.idFactory ?? randomUuid);
  }

  static create(input: NewProjectInput, options: ProjectModelOptions = {}): ProjectModel {
    const idFactory = options.idFactory ?? randomUuid;
    const projectId = input.id ?? nextEntityId(idFactory);
    const actors = (input.actors ?? []).map((actor) => normalizeActor(actor, actor.id ?? nextEntityId(idFactory)));
    const data: ProjectData = {
      project: {
        id: projectId,
        name: input.name,
        cugcSchemaVersion: input.cugcSchemaVersion ?? CUGC_SCHEMA_VERSION,
        compatibilityIdentity: {
          profileId: input.nativeBaseline.profileId,
          profileRevision: input.nativeBaseline.profileRevision,
          gameBuildId: input.nativeBaseline.gameBuildId,
          dataFileVersion: input.nativeBaseline.dataFileVersion,
        },
        projectSettings: clone(input.settings),
        currentRevision: 0,
      },
      nativeBaseline: clone(input.nativeBaseline),
      actors,
      sceneObjects: [],
      prefabDefinitions: [],
      prefabInstances: [],
      links: clone([...(input.links ?? [])]),
    };
    return new ProjectModel(data, null, { idFactory }, false);
  }

  static fromSnapshot(snapshot: ProjectSnapshot, options: ProjectModelOptions = {}): ProjectModel {
    const data = dataFromSnapshot(snapshot);
    return new ProjectModel(data, data.project.currentRevision, options, true);
  }

  /** Restore large maps in bounded tasks while keeping the same validation boundary. */
  static async fromSnapshotAsync(
    snapshot: ProjectSnapshot,
    options: ProjectModelOptions = {},
    signal?: AbortSignal,
  ): Promise<ProjectModel> {
    const actors: ActorRecord[] = [];
    for (let start = 0; start < snapshot.actors.length; start += 2_000) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const end = Math.min(start + 2_000, snapshot.actors.length);
      for (let index = start; index < end; index += 1) {
        const actor = snapshot.actors[index];
        const owned = normalizeActor(actorAsNew(actor), actor.id);
        validateActor(owned);
        validatedActors.add(owned);
        actors.push(deepFreeze(owned));
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const data: ProjectData = {
      project: clone(snapshot.project),
      nativeBaseline: clone(snapshot.nativeBaseline),
      actors,
      sceneObjects: clone([...snapshot.sceneObjects]),
      prefabDefinitions: clone([...snapshot.prefabDefinitions]),
      prefabInstances: clone([...snapshot.prefabInstances]),
      links: clone([...snapshot.links]),
    };
    return new ProjectModel(data, data.project.currentRevision, options, true);
  }

  get project(): Project { return this.#data.project; }
  get nativeBaseline(): NativeBaselineDescriptor { return this.#data.nativeBaseline; }
  get actors(): readonly ActorRecord[] { return this.#data.actors; }
  get sceneObjects(): readonly SceneObject[] { return this.#data.sceneObjects; }
  get prefabDefinitions(): readonly PrefabDefinition[] { return this.#data.prefabDefinitions; }
  get prefabInstances(): readonly PrefabInstance[] { return this.#data.prefabInstances; }
  get links(): readonly ProjectLink[] { return this.#data.links; }
  get currentRevision(): number { return this.#data.project.currentRevision; }
  get lastSavedRevision(): number | null { return this.#lastSavedRevision; }
  get dirty(): boolean {
    return this.#lastSavedRevision === null || this.#lastSavedRevision !== this.#data.project.currentRevision;
  }
  get canUndo(): boolean { return this.#undoStack.length > 0; }
  get canRedo(): boolean { return this.#redoStack.length > 0; }
  get undoDepth(): number { return this.#undoStack.length; }
  get redoDepth(): number { return this.#redoStack.length; }
  get undoLabel(): string | null { return this.#undoStack.at(-1)?.label ?? null; }
  get redoLabel(): string | null { return this.#redoStack.at(-1)?.label ?? null; }
  get referenceIndex(): ReferenceIndex { return readonlyClone(buildReferenceIndex(this.#data)); }

  actor(id: string): ActorRecord | null {
    const actor = indexedActor(this.#data.actors, id);
    return actor ?? null;
  }

  sceneObject(id: string): SceneObject | null {
    const object = this.#data.sceneObjects.find((candidate) => candidate.id === id);
    return object ?? null;
  }

  prefabDefinition(id: string): PrefabDefinition | null {
    const definition = this.#data.prefabDefinitions.find((candidate) => candidate.id === id);
    return definition ?? null;
  }

  /** Cheap placement-cache key that does not clone the Definition template. */
  prefabDefinitionContentRevision(id: string): number | null {
    return this.#data.prefabDefinitions.find((candidate) => candidate.id === id)?.contentRevision ?? null;
  }

  prefabInstance(id: string): PrefabInstance | null {
    const instance = this.#data.prefabInstances.find((candidate) => candidate.id === id);
    return instance ?? null;
  }

  toSnapshot(): ProjectSnapshot {
    return snapshotFromData(this.#data);
  }

  captureSnapshot(): CapturedProjectSnapshot {
    return Object.freeze({ snapshotRevision: this.currentRevision, snapshot: this.toSnapshot() });
  }

  planSceneObjectTransform(objectId: string, operation: SceneObjectTransformOperation): SceneObjectTransformPlan {
    return planObjectTransform(this.#data, objectId, operation);
  }

  /** Resolve a Definition for preview or validation without creating project state. */
  resolvePrefabDefinition(
    definitionId: string,
    transform: AuthorTransform = identityTransform(),
  ): ResolvedPrefabDefinition {
    const definition = findDefinition(this.#data, definitionId);
    const normalized = normalizeAuthorTransform(transform);
    const resolved = resolvePrefab(this.#data, {
      id: "prefab-definition-preview",
      definitionId,
      instanceTransform: normalized,
      status: "ready",
    }, (templateActorId) => templateActorId);
    return readonlyClone({
      definitionId,
      definitionName: definition.name,
      contentRevision: definition.contentRevision,
      transform: normalized,
      actors: resolved.actors,
      links: resolved.links,
    });
  }

  resolvePrefabInstance(instanceId: string): ResolvedPrefab {
    const instance = findInstance(this.#data, instanceId);
    const definition = this.#data.prefabDefinitions.find((candidate) => candidate.id === instance.definitionId);
    const cached = this.#prefabCache.get(instanceId);
    if (definition && cached?.contentRevision === definition.contentRevision) return cached;
    const resolved = resolvePrefab(this.#data, instance, (templateActorId) => `prefab:${instance.id}:${templateActorId}`);
    const owned = deepFreeze(clone(resolved));
    this.#prefabCache.set(instanceId, owned);
    return owned;
  }

  flattenForExport(): FlattenedProject {
    const actors: FlattenedActor[] = this.#data.actors.map((actor) => ({
      ...clone(actor),
      source: { kind: "project-actor", actorId: actor.id },
    }));
    const links = clone(this.#data.links);
    for (const instance of [...this.#data.prefabInstances].sort((a, b) => compareIds(a.id, b.id))) {
      if (instance.status === "broken") {
        domainError("PREFAB_BROKEN_REFERENCE", `broken prefab instance ${instance.id} blocks export`, {
          instanceId: instance.id,
          definitionId: instance.definitionId,
        });
      }
      const resolved = resolvePrefab(this.#data, instance, (templateActorId) => `prefab:${instance.id}:${templateActorId}`);
      const definition = findDefinition(this.#data, instance.definitionId);
      for (const actor of resolved.actors) {
        const templateActorId = actor.id.slice(`prefab:${instance.id}:`.length);
        actors.push({
          ...actor,
          source: {
            kind: "prefab-instance",
            instanceId: instance.id,
            definitionId: definition.id,
            templateActorId,
          },
        });
      }
      links.push(...resolved.links);
    }
    actors.sort((a, b) => compareIds(a.id, b.id));
    links.sort((a, b) => compareIds(linkKey(a), linkKey(b)));
    return readonlyClone({ revision: this.currentRevision, actors, links });
  }
}

export interface CreateSceneObjectInput {
  readonly id?: ProjectEntityId;
  readonly name: string;
  readonly memberActorIds: readonly ProjectEntityId[];
  readonly origin?: Vector3;
}

export interface CopySceneObjectOptions {
  readonly id?: ProjectEntityId;
  readonly name?: string;
  readonly offset?: Vector3;
  readonly externalLinks?: "preserve" | "drop";
}

export interface CopySceneObjectResult {
  readonly objectId: ProjectEntityId;
  readonly actorIdMap: Readonly<Record<ProjectEntityId, ProjectEntityId>>;
}

export interface ActorPatch {
  readonly itemId?: number;
  readonly transform?: EditorTransform;
  readonly color?: [number, number, number] | null;
  readonly params?: readonly number[];
  readonly capabilities?: ActorTransformCapabilities;
}

export interface CreatePrefabDefinitionOptions {
  readonly id?: ProjectEntityId;
  readonly name?: string;
  readonly replaceSourceWithInstance?: boolean;
}

export interface CreatePrefabDefinitionResult {
  readonly definitionId: ProjectEntityId;
  readonly instanceId: ProjectEntityId | null;
  readonly templateActorIdMap: Readonly<Record<ProjectEntityId, ProjectEntityId>>;
}

export interface CreatePrefabInstanceOptions {
  readonly id?: ProjectEntityId;
  readonly transform?: AuthorTransform;
  /** Present only to return the mandated V1 rejection instead of silently dropping it. */
  readonly overrides?: Readonly<Record<string, unknown>>;
}

export interface CommitPrefabUgcpImportInput {
  readonly plan: UgcpImportPlan;
  readonly provenance: UgcpProvenance;
  readonly canonicalBytesBase64: string;
  /** Required only when the plan inserts, replaces, or forks a Definition. */
  readonly objectTemplate?: PrefabObjectTemplate;
}

export interface RecordPrefabUgcpExportInput {
  readonly baseRevision: number;
  readonly lineageId: string;
  readonly templateRootId: ProjectEntityId;
  readonly canonicalDigest: string;
  readonly canonicalBytesBase64: string;
  readonly provenance: UgcpProvenance;
  readonly receipt: UgcpPackageReceipt;
}

export interface PrefabUgcpCommandResult {
  readonly status: UgcpImportStatus | "exported";
  readonly changed: boolean;
  readonly definitionId: ProjectEntityId | null;
}

export interface DetachPrefabResult {
  readonly objectIds: readonly ProjectEntityId[];
  readonly actorIdMap: Readonly<Record<ProjectEntityId, ProjectEntityId>>;
}

export interface SynchronizeProjectActorInput extends NewActorRecord {
  /** EditorModel id used only to rebuild durable relationships for this snapshot. */
  readonly sourceKey: number;
  /** Session projection wins when the Actor was edited beyond content matching. */
  readonly projectId?: ProjectEntityId;
}

export interface SynchronizeProjectLinkInput {
  readonly kind: "pair" | "group";
  readonly mainSourceKey: number;
  readonly childSourceKeys: readonly number[];
}

export interface SynchronizeProjectActorsResult {
  readonly actorIdBySourceKey: Readonly<Record<string, ProjectEntityId>>;
  readonly addedActorIds: readonly ProjectEntityId[];
  readonly removedActorIds: readonly ProjectEntityId[];
}

function controlFor(model: ProjectModel): ModelControl {
  const control = controls.get(model);
  if (!control) throw new Error("ProjectModel control was not initialized");
  return control;
}

function patchActor(actor: ActorRecord, patch: ActorPatch): ActorRecord {
  const transform = patch.transform ? clone(patch.transform) : clone(actor.transform);
  return normalizeActor({
    id: actor.id,
    ...(actor.nativeId === undefined ? {} : { nativeId: actor.nativeId }),
    itemId: patch.itemId ?? actor.itemId,
    actorId: actor.actorId,
    transform,
    color: patch.color === undefined ? actor.color : patch.color,
    params: patch.params ?? actor.params,
    capabilities: patch.capabilities ?? (patch.transform ? capabilitiesForTransform(transform) : actor.capabilities),
  }, actor.id);
}

// 中文：对外暴露的具名命令集合，每个命令作为一个事务提交。
export class ProjectCommandBus {
  readonly #control: ModelControl;

  constructor(readonly model: ProjectModel, readonly idFactory: IdFactory = randomUuid) {
    this.#control = controlFor(model);
  }

  acknowledgeSaved(snapshotRevision: number): void {
    this.#control.acknowledgeSaved(snapshotRevision);
  }

  /** Collapse a multi-command user intent into one revision/history entry. */
  transaction<T>(label: string, body: () => T): { readonly changed: boolean; readonly result: T } {
    return this.#control.transaction(label, body);
  }

  undo(): boolean { return this.#control.undo(); }
  redo(): boolean { return this.#control.redo(); }

  updateProjectSettings(patch: Partial<ProjectSettings>): boolean {
    return this.#control.execute("Update project settings", (draft) => {
      draft.project = {
        ...draft.project,
        projectSettings: { ...draft.project.projectSettings, ...clone(patch) },
      };
    }).changed;
  }

  addActor(input: NewActorRecord): ProjectEntityId {
    const id = input.id ?? nextEntityId(this.idFactory);
    this.#control.execute("添加结构体", (draft) => {
      draft.actors.push(normalizeActor(input, id));
    });
    return id;
  }

  /**
   * Replace the project-level relationship index with a validated snapshot.
   *
   * The native editor owns links by numeric session ids while Object/Prefab
   * metadata owns them by durable project Actor ids.  Importing a selected
   * Object therefore has to publish the internal links at the same boundary as
   * its members; keeping this on the command bus gives that bridge the same
   * revision and undo/redo guarantees as every other project mutation.
   */
  replaceProjectLinks(links: readonly ProjectLink[]): boolean {
    return this.#control.execute("Replace project links", (draft) => {
      draft.links = clone([...links]);
    }).changed;
  }

  /**
   * Reconcile the complete materialized EditorModel projection in one command.
   * Stable project ids survive by native index first, positive Ord second, then
   * exact actor content. Object membership is pruned when its physical member
   * was deleted; empty Objects disappear rather than retaining broken ids.
   */
  synchronizeMaterializedActors(
    inputs: readonly SynchronizeProjectActorInput[],
    links: readonly SynchronizeProjectLinkInput[] = [],
  ): SynchronizeProjectActorsResult {
    const duplicateSourceKeys = inputs.length !== new Set(inputs.map((input) => input.sourceKey)).size;
    if (duplicateSourceKeys) {
      domainError("PROJECT_INVALID_INPUT", "materialized Actor source keys must be unique");
    }
    let removedActorIds: string[] = [];
    const addedActorIds: string[] = [];
    const actorIdBySourceKey: Record<string, string> = {};
    this.#control.execute("同步项目结构体", (draft) => {
      interface ActorBucket {
        readonly actors: ActorRecord[];
        cursor: number;
      }
      const append = <K>(index: Map<K, ActorBucket>, key: K, actor: ActorRecord): void => {
        const bucket = index.get(key) ?? { actors: [], cursor: 0 };
        bucket.actors.push(actor);
        index.set(key, bucket);
      };
      const unused = new Set(draft.actors.map((actor) => actor.id));
      const byId = new Map(draft.actors.map((actor) => [actor.id, actor]));
      const byNativeId = new Map<number, ActorBucket>();
      const byActorId = new Map<number, ActorBucket>();
      const byPayload = new Map<string, ActorBucket>();
      let fallbackIndexed = false;
      let payloadIndexed = false;
      const indexFallback = (): void => {
        if (fallbackIndexed) return;
        fallbackIndexed = true;
        for (const actor of draft.actors) {
          if (!unused.has(actor.id)) continue;
          if (actor.nativeId !== undefined) append(byNativeId, actor.nativeId, actor);
          if (actor.actorId > 0) append(byActorId, actor.actorId, actor);
        }
      };
      const indexPayload = (): void => {
        if (payloadIndexed) return;
        payloadIndexed = true;
        for (const actor of draft.actors) {
          if (!unused.has(actor.id)) continue;
          append(byPayload, materializedActorPayloadKey(actor), actor);
        }
      };
      const takeFirstUnused = <K>(index: Map<K, ActorBucket>, key: K): ActorRecord | null => {
        const bucket = index.get(key);
        if (!bucket) return null;
        while (bucket.cursor < bucket.actors.length) {
          const actor = bucket.actors[bucket.cursor++];
          if (unused.has(actor.id)) return actor;
        }
        return null;
      };
      const nextActors: ActorRecord[] = [];
      const claim = (input: SynchronizeProjectActorInput): ActorRecord | null => {
        if (input.projectId) {
          const projected = byId.get(input.projectId);
          if (projected && unused.has(projected.id)) return projected;
        }
        indexFallback();
        if (input.nativeId !== undefined) {
          const native = takeFirstUnused(byNativeId, input.nativeId);
          if (native) return native;
        }
        if ((input.actorId ?? 0) > 0) {
          const byOrd = takeFirstUnused(byActorId, input.actorId as number);
          if (byOrd) return byOrd;
        }
        indexPayload();
        return takeFirstUnused(byPayload, materializedActorPayloadKey({
          itemId: input.itemId,
          transform: input.transform,
          color: input.color ?? null,
          params: input.params ?? [],
        }));
      };
      for (const input of inputs) {
        const existing = claim(input);
        const id = existing?.id ?? nextEntityId(this.idFactory);
        const unchanged = existing
          && existing.itemId === input.itemId && existing.actorId === (input.actorId ?? 0)
          && dataEqual(existing.transform, input.transform)
          && dataEqual(existing.color, input.color ?? null)
          && dataEqual(existing.params, input.params ?? [])
          && (input.capabilities === undefined
            ? input.projectId === existing.id || dataEqual(existing.capabilities, capabilitiesForTransform(input.transform))
            : dataEqual(existing.capabilities, input.capabilities));
        const normalized = unchanged
          ? existing.nativeId === input.nativeId
            ? existing
            : { ...existing, nativeId: input.nativeId }
          : normalizeActor(input, id);
        if (!existing) addedActorIds.push(id);
        unused.delete(id);
        actorIdBySourceKey[String(input.sourceKey)] = id;
        nextActors.push(normalized);
      }
      removedActorIds = [...unused];
      const surviving = new Set(nextActors.map((actor) => actor.id));
      draft.actors = nextActors;
      draft.sceneObjects = draft.sceneObjects.flatMap((object) => {
        const memberActorIds = object.memberActorIds.filter((id) => surviving.has(id));
        return memberActorIds.length > 0
          ? [memberActorIds.length === object.memberActorIds.length ? object : { ...object, memberActorIds }]
          : [];
      });
      draft.links = links.map((link) => {
        const mainActorId = actorIdBySourceKey[String(link.mainSourceKey)];
        const childActorIds = link.childSourceKeys.map((key) => actorIdBySourceKey[String(key)]);
        if (!mainActorId || childActorIds.some((id) => !id)) {
          domainError("PROJECT_INVALID_INPUT", "materialized link references an unknown Actor source key", { link });
        }
        if (link.kind === "pair") {
          if (childActorIds.length !== 1) {
            domainError("PROJECT_INVALID_INPUT", "a pair link needs exactly one child", { link });
          }
          return { kind: "pair" as const, mainActorId, childActorIds: [childActorIds[0]] as [string] };
        }
        return { kind: "group" as const, mainActorId, childActorIds };
      });
      return undefined;
    });
    return Object.freeze({
      actorIdBySourceKey: Object.freeze(actorIdBySourceKey),
      addedActorIds: Object.freeze(addedActorIds),
      removedActorIds: Object.freeze(removedActorIds),
    });
  }

  createSceneObject(input: CreateSceneObjectInput): ProjectEntityId {
    const objectId = input.id ?? nextEntityId(this.idFactory);
    const memberActorIds = [...input.memberActorIds];
    this.#control.execute("创建对象", (draft) => {
      if (memberActorIds.length === 0 || new Set(memberActorIds).size !== memberActorIds.length) {
        domainError("OBJECT_EMPTY_SELECTION", "an object needs a non-empty unique actor selection");
      }
      const actors = actorsForIds(draft, memberActorIds);
      for (const actor of actors) {
        const owner = memberOwner(draft, actor.id);
        if (owner) {
          domainError("OBJECT_MEMBER_ALREADY_OWNED", `actor ${actor.id} already belongs to object ${owner.id}`, {
            actorId: actor.id,
            objectId: owner.id,
          });
        }
      }
      const origin = input.origin ? clone(input.origin) : defaultOrigin(actors);
      finiteVector(origin, "object origin");
      draft.sceneObjects.push({
        id: objectId,
        name: input.name,
        memberActorIds,
        origin,
        transform: identityTransform(),
      });
    });
    return objectId;
  }

  planSceneObjectTransform(objectId: string, operation: SceneObjectTransformOperation): SceneObjectTransformPlan {
    return this.model.planSceneObjectTransform(objectId, operation);
  }

  applySceneObjectTransform(plan: ApplicableSceneObjectTransformPlan): boolean {
    if (plan.baseRevision !== this.model.currentRevision) {
      domainError("PROJECT_PLAN_STALE", "object transform plan was created for an older revision", {
        planRevision: plan.baseRevision,
        currentRevision: this.model.currentRevision,
        objectId: plan.objectId,
      });
    }
    return this.#control.execute("变换对象", (draft) => {
      const objectIndex = draft.sceneObjects.findIndex((object) => object.id === plan.objectId);
      if (objectIndex < 0) findObject(draft, plan.objectId);
      draft.sceneObjects[objectIndex] = clone(plan.objectAfter);
      const actorIndexById = new Map(draft.actors.map((actor, index) => [actor.id, index]));
      for (const actorAfter of plan.actorsAfter) {
        const actorIndex = actorIndexById.get(actorAfter.id);
        if (actorIndex === undefined) {
          findActor(draft, actorAfter.id);
          continue;
        }
        draft.actors[actorIndex] = clone(actorAfter);
      }
    }).changed;
  }

  editSceneObjectActor(objectId: string, actorId: string, patch: ActorPatch): boolean {
    return this.#control.execute("编辑对象成员", (draft) => {
      const object = findObject(draft, objectId);
      if (!object.memberActorIds.includes(actorId)) {
        domainError("OBJECT_ACTOR_NOT_MEMBER", `actor ${actorId} is not a member of object ${objectId}`, {
          actorId,
          objectId,
        });
      }
      const index = draft.actors.findIndex((actor) => actor.id === actorId);
      draft.actors[index] = patchActor(findActor(draft, actorId), patch);
    }).changed;
  }

  unpackSceneObject(objectId: string): boolean {
    return this.#control.execute("解散对象", (draft) => {
      findObject(draft, objectId);
      draft.sceneObjects = draft.sceneObjects.filter((object) => object.id !== objectId);
    }).changed;
  }

  deleteSceneObject(objectId: string): boolean {
    return this.#control.execute("删除对象", (draft) => {
      const object = findObject(draft, objectId);
      const removed = new Set(object.memberActorIds);
      draft.sceneObjects = draft.sceneObjects.filter((candidate) => candidate.id !== objectId);
      draft.actors = draft.actors.filter((actor) => !removed.has(actor.id));
      draft.links = draft.links.filter((link) => !linkMembers(link).some((id) => removed.has(id)));
    }).changed;
  }

  copySceneObject(objectId: string, options: CopySceneObjectOptions = {}): CopySceneObjectResult {
    const source = this.model.sceneObject(objectId);
    if (!source) domainError("PROJECT_ENTITY_NOT_FOUND", `object ${objectId} was not found`);
    const newObjectId = options.id ?? nextEntityId(this.idFactory);
    const remap = new Map(source.memberActorIds.map((actorId) => [actorId, nextEntityId(this.idFactory)]));
    const offset = clone(options.offset ?? [0, 0, 0] as Vector3);
    finiteVector(offset, "copy offset");
    this.#control.execute("复制对象", (draft) => {
      const object = findObject(draft, objectId);
      const selected = new Set(object.memberActorIds);
      for (const actor of actorsForIds(draft, object.memberActorIds)) {
        const actorId = actor.id;
        draft.actors.push(normalizeActor({
          ...actorAsNew(actor),
          id: remap.get(actorId),
          nativeId: undefined,
          actorId: 0,
          transform: offsetTransform(actor.transform, offset),
          params: [...actor.params],
        }, remap.get(actorId) as string));
      }
      const copiedLinks = draft.links.flatMap((link) => {
        const members = linkMembers(link);
        if (!members.some((id) => selected.has(id))) return [];
        if (options.externalLinks === "drop" && members.some((id) => !selected.has(id))) return [];
        return [remapLink(link, remap)];
      });
      draft.links.push(...copiedLinks);
      draft.sceneObjects.push({
        ...clone(object),
        id: newObjectId,
        name: options.name ?? `${object.name} 副本`,
        memberActorIds: object.memberActorIds.map((id) => remap.get(id) as string),
        origin: object.origin.map((value, axis) => value + offset[axis]) as Vector3,
        transform: {
          ...clone(object.transform),
          translation: object.transform.translation.map((value, axis) => value + offset[axis]) as Vector3,
        },
      });
    });
    return readonlyClone({ objectId: newObjectId, actorIdMap: Object.fromEntries(remap) });
  }

  createPrefabDefinitionFromSelection(
    memberActorIds: readonly ProjectEntityId[],
    options: CreatePrefabDefinitionOptions = {},
  ): CreatePrefabDefinitionResult {
    const selectedIds = [...memberActorIds];
    const selected = new Set(selectedIds);
    const sourceObjects = this.model.sceneObjects.filter((object) =>
      object.memberActorIds.some((id) => selected.has(id)));
    const definitionId = options.id ?? nextEntityId(this.idFactory);
    const templateActorIds = new Map(selectedIds.map((actorId) => [actorId, nextEntityId(this.idFactory)]));
    const templateObjectIds = new Map(sourceObjects.map((object) => [object.id, nextEntityId(this.idFactory)]));
    const instanceId = options.replaceSourceWithInstance ? nextEntityId(this.idFactory) : null;
    const defaultName = sourceObjects.length === 1 ? sourceObjects[0].name : "预制件";
    this.#control.execute("创建预制件", (draft) => {
      const selection = resolvePrefabSourceSelection(draft, selectedIds);
      const template = prefabTemplateFromSelection(
        draft,
        selectedIds,
        templateActorIds,
        templateObjectIds,
        options.name ?? defaultName,
      );
      draft.prefabDefinitions.push({
        id: definitionId,
        name: options.name ?? defaultName,
        contentRevision: 1,
        objectTemplate: template,
      });
      if (instanceId) {
        const selectedObjectIds = new Set(selection.objects.map((object) => object.id));
        draft.sceneObjects = draft.sceneObjects.filter((object) => !selectedObjectIds.has(object.id));
        draft.actors = draft.actors.filter((actor) => !selected.has(actor.id));
        draft.links = draft.links.filter((link) => !linkMembers(link).some((id) => selected.has(id)));
        draft.prefabInstances.push({
          id: instanceId,
          definitionId,
          instanceTransform: identityTransform(),
          status: "ready",
        });
      }
    });
    return readonlyClone({
      definitionId,
      instanceId,
      templateActorIdMap: Object.fromEntries(templateActorIds),
    });
  }

  createPrefabDefinitionFromObject(
    objectId: string,
    options: CreatePrefabDefinitionOptions = {},
  ): CreatePrefabDefinitionResult {
    const source = this.model.sceneObject(objectId);
    if (!source) domainError("PROJECT_ENTITY_NOT_FOUND", `object ${objectId} was not found`);
    return this.createPrefabDefinitionFromSelection(source.memberActorIds, {
      ...options,
      name: options.name ?? source.name,
    });
  }

  createPrefabDefinition(input: {
    readonly id?: ProjectEntityId;
    readonly name: string;
    readonly template: PrefabObjectTemplate;
  }): ProjectEntityId {
    const definitionId = input.id ?? nextEntityId(this.idFactory);
    this.#control.execute("创建预制件", (draft) => {
      const template = clone(input.template);
      const definition: PrefabDefinition = {
        id: definitionId,
        name: input.name,
        contentRevision: 1,
        objectTemplate: template,
      };
      draft.prefabDefinitions.push(definition);
      const cycle = definitionCycle(draft);
      if (cycle) domainError("PREFAB_CYCLE_DETECTED", "prefab definition cycle detected", { cycle });
      if (template.nestedDefinitionIds.length > 0) {
        domainError("PREFAB_NESTING_UNSUPPORTED", "nested prefabs are not supported in V1", {
          definitionId,
          nestedDefinitionIds: template.nestedDefinitionIds,
        });
      }
    });
    return definitionId;
  }

  updatePrefabDefinitionFromSelection(
    definitionId: string,
    memberActorIds: readonly ProjectEntityId[],
    name?: string,
    actionLabel = "用所选内容更新预制件",
  ): {
    readonly contentRevision: number;
    readonly affectedInstanceIds: readonly string[];
  } {
    const selectedIds = [...memberActorIds];
    const selected = new Set(selectedIds);
    const sourceObjects = this.model.sceneObjects.filter((object) =>
      object.memberActorIds.some((id) => selected.has(id)));
    const templateActorIds = new Map(selectedIds.map((actorId) => [actorId, nextEntityId(this.idFactory)]));
    const templateObjectIds = new Map(sourceObjects.map((object) => [object.id, nextEntityId(this.idFactory)]));
    const affected = [...(this.model.referenceIndex.byDefinition[definitionId] ?? [])];
    const execution = this.#control.execute(actionLabel, (draft) => {
      const definitionIndex = draft.prefabDefinitions.findIndex((definition) => definition.id === definitionId);
      const definition = findDefinition(draft, definitionId);
      const template = prefabTemplateFromSelection(
        draft,
        selectedIds,
        templateActorIds,
        templateObjectIds,
        name ?? definition.name,
      );
      assertDefinitionInstancesSupported(draft, definitionId, template);
      draft.prefabDefinitions[definitionIndex] = {
        ...definition,
        contentRevision: definition.contentRevision + 1,
        objectTemplate: template,
      };
      return draft.prefabDefinitions[definitionIndex].contentRevision;
    });
    if (execution.changed) this.#control.invalidateDefinition(definitionId);
    return readonlyClone({ contentRevision: execution.result, affectedInstanceIds: affected });
  }

  /** Replace a committed Definition from a live project Object in one command. */
  updatePrefabDefinitionFromObject(definitionId: string, objectId: string): {
    readonly contentRevision: number;
    readonly affectedInstanceIds: readonly string[];
  } {
    const source = this.model.sceneObject(objectId);
    if (!source) domainError("PROJECT_ENTITY_NOT_FOUND", `object ${objectId} was not found`);
    return this.updatePrefabDefinitionFromSelection(
      definitionId,
      source.memberActorIds,
      source.name,
      "用对象更新预制件",
    );
  }

  updatePrefabDefinition(definitionId: string, template: PrefabObjectTemplate): {
    readonly contentRevision: number;
    readonly affectedInstanceIds: readonly string[];
  } {
    const affected = [...(this.model.referenceIndex.byDefinition[definitionId] ?? [])];
    const execution = this.#control.execute("编辑预制件", (draft) => {
      const index = draft.prefabDefinitions.findIndex((definition) => definition.id === definitionId);
      const definition = findDefinition(draft, definitionId);
      assertDefinitionInstancesSupported(draft, definitionId, template);
      draft.prefabDefinitions[index] = {
        ...definition,
        contentRevision: definition.contentRevision + 1,
        objectTemplate: clone(template),
      };
      const cycle = definitionCycle(draft);
      if (cycle) domainError("PREFAB_CYCLE_DETECTED", "prefab definition cycle detected", { cycle });
      if (template.nestedDefinitionIds.length > 0) {
        domainError("PREFAB_NESTING_UNSUPPORTED", "nested prefabs are not supported in V1", {
          definitionId,
          nestedDefinitionIds: template.nestedDefinitionIds,
        });
      }
      return draft.prefabDefinitions[index].contentRevision;
    });
    if (execution.changed) this.#control.invalidateDefinition(definitionId);
    return readonlyClone({ contentRevision: execution.result, affectedInstanceIds: affected });
  }

  editPrefabTemplateActor(definitionId: string, templateActorId: string, patch: ActorPatch): boolean {
    const execution = this.#control.execute("编辑预制件", (draft) => {
      const definitionIndex = draft.prefabDefinitions.findIndex((definition) => definition.id === definitionId);
      const definition = findDefinition(draft, definitionId);
      const actorIndex = definition.objectTemplate.actors.findIndex((actor) => actor.id === templateActorId);
      if (actorIndex < 0) {
        domainError("PROJECT_ENTITY_NOT_FOUND", `template actor ${templateActorId} was not found`, {
          entity: "prefab-template-actor",
          id: templateActorId,
        });
      }
      const actors = [...definition.objectTemplate.actors];
      actors[actorIndex] = patchActor(actors[actorIndex], patch);
      const nextTemplate = { ...definition.objectTemplate, actors };
      assertDefinitionInstancesSupported(draft, definitionId, nextTemplate);
      draft.prefabDefinitions[definitionIndex] = {
        ...definition,
        contentRevision: definition.contentRevision + 1,
        objectTemplate: nextTemplate,
      };
    });
    if (execution.changed) this.#control.invalidateDefinition(definitionId);
    return execution.changed;
  }

  /**
   * Commit one fully preflighted UGCP plan as exactly one project history item.
   * Any stale or malformed plan throws while mutating only a private draft, so
   * the live model, revision, Dirty state, and undo/redo stacks remain intact.
   */
  commitPrefabUgcpImport(input: CommitPrefabUgcpImportInput): PrefabUgcpCommandResult {
    const plan = input.plan;
    let definitionId: string | null = plan.definition?.id ?? plan.receipt?.definitionId ?? null;
    const execution = this.#control.execute("导入预制件包", (draft) => {
      if (draft.project.currentRevision !== plan.baseRevision) {
        domainError("PROJECT_PLAN_STALE", "UGCP import plan is stale", {
          baseRevision: plan.baseRevision,
          currentRevision: draft.project.currentRevision,
        });
      }
      if (plan.status === "already-imported") return;
      const receipt = plan.receipt;
      if (!receipt) domainError("PROJECT_INVALID_INPUT", "UGCP import plan is missing its package receipt");
      const priorReceipt = draft.prefabDefinitions
        .flatMap((definition) => definition.exchange?.packageReceipts ?? [])
        .find((candidate) => candidate.packageId === receipt.packageId);
      if (priorReceipt) {
        domainError("PROJECT_INVALID_INPUT", "UGCP import plan reuses a package receipt", {
          packageId: receipt.packageId,
        });
      }

      if (plan.status === "idempotent") {
        const index = draft.prefabDefinitions.findIndex((definition) => definition.id === receipt.definitionId);
        if (index < 0) domainError("PROJECT_ENTITY_NOT_FOUND", `prefab definition ${receipt.definitionId} was not found`);
        const definition = draft.prefabDefinitions[index];
        const exchange = definition.exchange;
        if (!exchange || exchange.lineageId !== receipt.importedLineageId) {
          domainError("PROJECT_INVALID_INPUT", "UGCP idempotent plan does not match Definition lineage");
        }
        draft.prefabDefinitions[index] = {
          ...definition,
          exchange: {
            ...exchange,
            provenance: clone(input.provenance),
            packageReceipts: [...exchange.packageReceipts, clone(receipt)],
          },
        };
        definitionId = definition.id;
        return;
      }

      const imported = plan.definition;
      const objectTemplate = input.objectTemplate;
      if (!imported || !objectTemplate || imported.id !== receipt.definitionId
        || imported.lineageId !== receipt.importedLineageId
        || imported.canonicalDigest !== receipt.canonicalDigest) {
        domainError("PROJECT_INVALID_INPUT", "UGCP import plan is missing consistent Definition data");
      }
      const replaceIndex = plan.status === "replaced"
        ? draft.prefabDefinitions.findIndex((definition) => definition.id === plan.replacedDefinitionId)
        : -1;
      if (plan.status === "replaced" && (replaceIndex < 0 || plan.replacedDefinitionId !== imported.id)) {
        domainError("PROJECT_PLAN_STALE", "UGCP replacement target no longer exists");
      }
      if (plan.status !== "replaced" && draft.prefabDefinitions.some((definition) => definition.id === imported.id)) {
        domainError("PROJECT_DUPLICATE_ID", `duplicate prefab definition id ${imported.id}`);
      }
      const previous = replaceIndex < 0 ? null : draft.prefabDefinitions[replaceIndex];
      const contentRevision = previous === null ? 1 : previous.contentRevision + 1;
      const priorReceipts = previous?.exchange?.packageReceipts ?? [];
      if (previous !== null) {
        assertDefinitionInstancesSupported(draft, imported.id, objectTemplate);
      }
      const definition: PrefabDefinition = {
        id: imported.id,
        name: imported.name,
        contentRevision,
        objectTemplate: clone(objectTemplate),
        exchange: {
          lineageId: imported.lineageId,
          templateRootId: imported.template.rootId,
          canonicalDigest: imported.canonicalDigest,
          canonicalBytesBase64: input.canonicalBytesBase64,
          canonicalContentRevision: contentRevision,
          provenance: clone(input.provenance),
          packageReceipts: [...priorReceipts.map(clone), clone(receipt)],
        },
      };
      if (replaceIndex < 0) draft.prefabDefinitions.push(definition);
      else draft.prefabDefinitions[replaceIndex] = definition;
      definitionId = definition.id;
    });
    if (execution.changed && definitionId) this.#control.invalidateDefinition(definitionId);
    return readonlyClone({ status: plan.status, changed: execution.changed, definitionId });
  }

  /** Record a successfully encoded package and establish/preserve its lineage. */
  recordPrefabUgcpExport(
    definitionId: string,
    input: RecordPrefabUgcpExportInput,
  ): PrefabUgcpCommandResult {
    const execution = this.#control.execute("导出预制件包", (draft) => {
      if (draft.project.currentRevision !== input.baseRevision) {
        domainError("PROJECT_PLAN_STALE", "Prefab changed while its UGCP package was being encoded", {
          baseRevision: input.baseRevision,
          currentRevision: draft.project.currentRevision,
        });
      }
      const index = draft.prefabDefinitions.findIndex((definition) => definition.id === definitionId);
      const definition = findDefinition(draft, definitionId);
      const previous = definition.exchange;
      if (previous && (previous.lineageId !== input.lineageId
        || previous.templateRootId !== input.templateRootId)) {
        domainError("PROJECT_INVALID_INPUT", "UGCP export cannot rewrite an established lineage or template root");
      }
      const duplicatePackage = draft.prefabDefinitions
        .flatMap((candidate) => candidate.exchange?.packageReceipts ?? [])
        .some((receipt) => receipt.packageId === input.receipt.packageId);
      if (duplicatePackage) {
        domainError("PROJECT_INVALID_INPUT", "UGCP export packageId was already recorded", {
          packageId: input.receipt.packageId,
        });
      }
      draft.prefabDefinitions[index] = {
        ...definition,
        exchange: {
          lineageId: input.lineageId,
          templateRootId: input.templateRootId,
          canonicalDigest: input.canonicalDigest,
          canonicalBytesBase64: input.canonicalBytesBase64,
          canonicalContentRevision: definition.contentRevision,
          provenance: clone(input.provenance),
          packageReceipts: [...(previous?.packageReceipts ?? []).map(clone), clone(input.receipt)],
        },
      };
    });
    return readonlyClone({ status: "exported", changed: execution.changed, definitionId });
  }

  deletePrefabDefinition(definitionId: string): boolean {
    const references = this.model.referenceIndex.byDefinition[definitionId] ?? [];
    if (references.length > 0) {
      domainError("PREFAB_DEFINITION_IN_USE", "a definition with instances cannot be deleted", {
        definitionId,
        instanceIds: references,
      });
    }
    return this.#control.execute("删除预制件", (draft) => {
      findDefinition(draft, definitionId);
      draft.prefabDefinitions = draft.prefabDefinitions.filter((definition) => definition.id !== definitionId);
    }).changed;
  }

  createPrefabInstance(definitionId: string, options: CreatePrefabInstanceOptions = {}): ProjectEntityId {
    if (options.overrides && Object.keys(options.overrides).length > 0) {
      domainError("PREFAB_OVERRIDES_UNSUPPORTED", "prefab instance overrides are not supported in V1", {
        definitionId,
      });
    }
    const instanceId = options.id ?? nextEntityId(this.idFactory);
    const transform = normalizeAuthorTransform(options.transform);
    this.#control.execute("放置预制件实例", (draft) => {
      const definition = findDefinition(draft, definitionId);
      assertPrefabTransformSupported(definition.objectTemplate, transform);
      draft.prefabInstances.push({
        id: instanceId,
        definitionId,
        instanceTransform: transform,
        status: "ready",
      });
    }, { assumeChanged: true });
    return instanceId;
  }

  copyPrefabInstance(instanceId: string, options: { readonly id?: string; readonly offset?: Vector3 } = {}): string {
    const copyId = options.id ?? nextEntityId(this.idFactory);
    const offset = clone(options.offset ?? [0, 0, 0] as Vector3);
    finiteVector(offset, "instance copy offset");
    this.#control.execute("复制预制件实例", (draft) => {
      const instance = findInstance(draft, instanceId);
      const transform: AuthorTransform = {
        ...clone(instance.instanceTransform),
        translation: instance.instanceTransform.translation.map((value, axis) =>
          value + offset[axis]) as Vector3,
      };
      draft.prefabInstances.push({ ...instance, id: copyId, instanceTransform: transform });
    });
    return copyId;
  }

  setPrefabInstanceTransform(instanceId: string, transform: AuthorTransform): boolean {
    const normalized = normalizeAuthorTransform(transform);
    const execution = this.#control.execute("变换预制件实例", (draft) => {
      const index = draft.prefabInstances.findIndex((instance) => instance.id === instanceId);
      const instance = findInstance(draft, instanceId);
      const definition = findDefinition(draft, instance.definitionId);
      assertPrefabTransformSupported(definition.objectTemplate, normalized);
      draft.prefabInstances[index] = { ...instance, instanceTransform: normalized };
    });
    if (execution.changed) this.#control.invalidateInstance(instanceId);
    return execution.changed;
  }

  /** Apply one editor-style delta to the Prefab instance as a single domain command. */
  transformPrefabInstance(instanceId: string, operation: SceneObjectTransformOperation): boolean {
    const instance = this.model.prefabInstance(instanceId);
    if (!instance) {
      domainError("PROJECT_ENTITY_NOT_FOUND", `prefab instance ${instanceId} was not found`, {
        entity: "prefab-instance",
        id: instanceId,
      });
    }
    if (operation.kind === "translate") finiteVector(operation.delta, "prefab translation delta");
    else if (operation.kind === "rotate") finiteVector(operation.rotation, "prefab rotation delta");
    else finiteVector(operation.factor, "prefab scale factor");

    const current = clone(instance.instanceTransform);
    const next: AuthorTransform = operation.kind === "translate"
      ? {
        ...current,
        translation: current.translation.map((value, axis) => value + operation.delta[axis]) as Vector3,
      }
      : operation.kind === "scale"
        ? {
          ...current,
          scale: scaleByFactors(current.scale, operation.factor),
        }
        : {
          ...current,
          rotation: quaternionToUeRotation(multiplyQuaternions(
            ueRotationToQuaternion(operation.rotation),
            ueRotationToQuaternion(current.rotation),
          )),
        };
    return this.setPrefabInstanceTransform(instanceId, next);
  }

  retargetPrefabInstance(instanceId: string, definitionId: string): boolean {
    const execution = this.#control.execute("修复预制件实例", (draft) => {
      findDefinition(draft, definitionId);
      const index = draft.prefabInstances.findIndex((instance) => instance.id === instanceId);
      const instance = findInstance(draft, instanceId);
      draft.prefabInstances[index] = { ...instance, definitionId, status: "ready" };
    });
    if (execution.changed) this.#control.invalidateInstance(instanceId);
    return execution.changed;
  }

  deletePrefabInstance(instanceId: string): boolean {
    const changed = this.#control.execute("删除预制件实例", (draft) => {
      findInstance(draft, instanceId);
      draft.prefabInstances = draft.prefabInstances.filter((instance) => instance.id !== instanceId);
    }).changed;
    if (changed) this.#control.invalidateInstance(instanceId);
    return changed;
  }

  detachPrefabInstance(instanceId: string, name?: string): DetachPrefabResult {
    const instance = this.model.prefabInstance(instanceId);
    if (!instance) domainError("PROJECT_ENTITY_NOT_FOUND", `prefab instance ${instanceId} was not found`);
    const definition = this.model.prefabDefinition(instance.definitionId);
    if (!definition) {
      domainError("PREFAB_BROKEN_REFERENCE", `instance ${instanceId} references a missing definition`, {
        instanceId,
        definitionId: instance.definitionId,
      });
    }
    const remap = new Map(definition.objectTemplate.actors.map((actor) => [actor.id, nextEntityId(this.idFactory)]));
    const templateObjects = prefabTemplateObjects(definition.objectTemplate);
    const objectIds = templateObjects.map(() => nextEntityId(this.idFactory));
    this.#control.execute("解除预制件关联", (draft) => {
      const current = findInstance(draft, instanceId);
      const currentDefinition = findDefinition(draft, current.definitionId);
      const resolved = resolvePrefab(draft, current, (templateActorId) => remap.get(templateActorId) as string);
      draft.actors.push(...resolved.actors.map((actor) => normalizeActor(actorAsNew(actor), actor.id)));
      draft.links.push(...resolved.links);
      const resolvedById = new Map(resolved.actors.map((actor) => [actor.id, actor]));
      prefabTemplateObjects(currentDefinition.objectTemplate).forEach((object, index) => {
        const memberActorIds = object.memberActorIds.map((id) => remap.get(id) as string);
        const memberActors = memberActorIds.map((id) => resolvedById.get(id) as ActorRecord);
        draft.sceneObjects.push({
          id: objectIds[index],
          name: name && templateObjects.length === 1 ? name : object.name,
          memberActorIds,
          origin: defaultOrigin(memberActors),
          transform: clone(current.instanceTransform),
        });
      });
      draft.prefabInstances = draft.prefabInstances.filter((candidate) => candidate.id !== instanceId);
    });
    this.#control.invalidateInstance(instanceId);
    return readonlyClone({ objectIds, actorIdMap: Object.fromEntries(remap) });
  }
}
