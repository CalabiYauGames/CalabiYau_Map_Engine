// 中文：工程与 UGCP 预制件包之间的导出/导入适配与 ID 重映射。
import { sha256Hex } from "../api/sha256";
import {
  actorLocation,
  actorRotation,
  actorScale,
  type EditorTransform,
} from "../editor/actors";
import { cellFromLocation, cellLocation } from "../editor/cells";
import { compactRotationIndex, type Vector3 } from "../editor/transform";
import { BASE64_ALPHABET, isBase64Bytes } from "./base64";
import {
  ProjectDomainError,
  ProjectModel,
  capabilitiesForTransform,
  prefabTemplateObjects,
  type ActorRecord,
  type PrefabDefinition,
  type PrefabObjectTemplate,
  type PrefabUgcpCommandResult,
  type ProjectEntityId,
  type ProjectLink,
} from "./model";
import {
  canonicalUgcpBytes,
  encodeUgcp,
  normalizeUgcpDependencies,
  normalizeUgcpTemplate,
} from "./ugcpCodec";
import { importUgcp } from "./ugcpImport";
import {
  UGCP_DEPENDENCY_SCHEMA_VERSION,
  UGCP_SCHEMA_VERSION,
  UGCP_TEMPLATE_SCHEMA_VERSION,
  UgcpError,
  type DecodedUgcpPackage,
  type UgcpAllocatedIdKind,
  type UgcpDependencyPolicy,
  type UgcpExportSource,
  type UgcpExporterIdentity,
  type UgcpImportPlan,
  type UgcpImportRequest,
  type UgcpImportState,
  type UgcpImportedDefinition,
  type UgcpNativeDependencies,
  type UgcpNativeReference,
  type UgcpPackageReceipt,
  type UgcpProjectTemplate,
  type UgcpProjectTemplateMember,
  type UgcpProvenance,
  type UgcpTemplateMember,
  type UgcpTemplateObject,
  type UgcpTypedParameter,
} from "./ugcpTypes";

export const PROJECT_UGCP_PARAMETER_SCHEMA_ID = "calabiyau.actor-state-v1" as const;
export const PROJECT_UGCP_PARAMETER_SCHEMA_VERSION = 2 as const;
export const PROJECT_UGCP_PAIR_LINK_FEATURE_ID = "calabiyau.native-pair-v1" as const;
export const PROJECT_UGCP_GROUP_LINK_FEATURE_ID = "calabiyau.native-group-v1" as const;

const LOCAL_ROOT_ID = "root";
const STALE_CANONICAL_DIGEST = "0".repeat(64);
const PORTABLE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function copiedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = Uint8Array.from(bytes);
  return copy.buffer;
}

function bytesToBase64(bytes: Uint8Array): string {
  let output = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index];
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    const word = (first << 16) | ((second ?? 0) << 8) | (third ?? 0);
    output += BASE64_ALPHABET[(word >>> 18) & 63];
    output += BASE64_ALPHABET[(word >>> 12) & 63];
    output += second === undefined ? "=" : BASE64_ALPHABET[(word >>> 6) & 63];
    output += third === undefined ? "=" : BASE64_ALPHABET[word & 63];
  }
  return output;
}

function base64ToBytes(value: string): Uint8Array {
  if (value.length === 0 || !isBase64Bytes(value)) {
    throw new UgcpError("INVALID_REMAP", "项目中的 UGCP canonical bytes 不是有效 base64。\n");
  }
  const outputLength = value.length / 4 * 3
    - (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0);
  const output = new Uint8Array(outputLength);
  let cursor = 0;
  for (let index = 0; index < value.length; index += 4) {
    const a = BASE64_ALPHABET.indexOf(value[index]);
    const b = BASE64_ALPHABET.indexOf(value[index + 1]);
    const c = value[index + 2] === "=" ? 0 : BASE64_ALPHABET.indexOf(value[index + 2]);
    const d = value[index + 3] === "=" ? 0 : BASE64_ALPHABET.indexOf(value[index + 3]);
    if (a < 0 || b < 0 || c < 0 || d < 0) {
      throw new UgcpError("INVALID_REMAP", "项目中的 UGCP canonical bytes 不是有效 base64。\n");
    }
    const word = (a << 18) | (b << 12) | (c << 6) | d;
    if (cursor < output.length) output[cursor++] = (word >>> 16) & 0xff;
    if (cursor < output.length) output[cursor++] = (word >>> 8) & 0xff;
    if (cursor < output.length) output[cursor++] = word & 0xff;
  }
  return output;
}

function vector(values: readonly number[]): Vector3 {
  return [values[0], values[1], values[2]];
}

function subtract(left: readonly number[], right: readonly number[]): Vector3 {
  return [left[0] - right[0], left[1] - right[1], left[2] - right[2]];
}

function add(left: readonly number[], right: readonly number[]): Vector3 {
  return [left[0] + right[0], left[1] + right[1], left[2] + right[2]];
}

function sameVector(left: readonly number[], right: readonly number[], tolerance = 1e-7): boolean {
  return left.length === right.length
    && left.every((value, index) => Math.abs(value - right[index]) <= tolerance);
}

function objectLocalId(index: number): string {
  return `object-${index.toString().padStart(6, "0")}`;
}

function objectGroupLocalId(index: number): string {
  return `group-${index.toString().padStart(6, "0")}`;
}

function linkOrdinal(index: number): string {
  return index.toString().padStart(6, "0");
}

function actorParameters(
  actor: ActorRecord,
  objectGroup?: { readonly localId: string; readonly name: string },
): UgcpTypedParameter[] {
  const parameters: UgcpTypedParameter[] = [{
    schemaId: PROJECT_UGCP_PARAMETER_SCHEMA_ID,
    schemaVersion: PROJECT_UGCP_PARAMETER_SCHEMA_VERSION,
    key: "transform-mode",
    value: { type: "integer", value: actor.transform.mode },
  }];
  if (actor.color !== null) {
    parameters.push({
      schemaId: PROJECT_UGCP_PARAMETER_SCHEMA_ID,
      schemaVersion: PROJECT_UGCP_PARAMETER_SCHEMA_VERSION,
      key: "color",
      value: {
        type: "color",
        value: [actor.color[0], actor.color[1], actor.color[2], 1],
      },
    });
  }
  if (objectGroup) {
    parameters.push({
      schemaId: PROJECT_UGCP_PARAMETER_SCHEMA_ID,
      schemaVersion: PROJECT_UGCP_PARAMETER_SCHEMA_VERSION,
      key: "object-id",
      value: { type: "string", value: objectGroup.localId },
    }, {
      schemaId: PROJECT_UGCP_PARAMETER_SCHEMA_ID,
      schemaVersion: PROJECT_UGCP_PARAMETER_SCHEMA_VERSION,
      key: "object-name",
      value: { type: "string", value: objectGroup.name },
    });
  }
  actor.params.forEach((value, index) => {
    parameters.push({
      schemaId: PROJECT_UGCP_PARAMETER_SCHEMA_ID,
      schemaVersion: PROJECT_UGCP_PARAMETER_SCHEMA_VERSION,
      key: `param-${index.toString().padStart(6, "0")}`,
      value: { type: "number", value },
    });
  });
  return parameters;
}

export interface PrefabObjectTemplateUgcpOptions {
  readonly rootLocalId?: string;
  readonly localIdByActorId?: ReadonlyMap<string, string>;
  readonly nativeByActorId?: ReadonlyMap<string, UgcpNativeReference>;
  readonly objectGroupLocalIdByObjectId?: ReadonlyMap<string, string>;
}

/** Convert one Prefab template into a project-id-free portable DTO. */
export function prefabObjectTemplateToUgcpTemplateObject(
  template: PrefabObjectTemplate,
  options: PrefabObjectTemplateUgcpOptions = {},
): UgcpTemplateObject {
  const actorById = new Map(template.actors.map((actor) => [actor.id, actor]));
  const localIdByActor = new Map(template.memberActorIds.map((id, index) => {
    const localId = options.localIdByActorId?.get(id) ?? (options.localIdByActorId ? undefined : objectLocalId(index));
    if (!localId) throw new UgcpError("INVALID_REMAP", `Prefab Definition 缺少 Actor ${id} 的包内局部 ID。\n`);
    return [id, localId] as const;
  }));
  const objectGroupByActor = new Map<string, { readonly localId: string; readonly name: string }>();
  prefabTemplateObjects(template).forEach((object, index) => {
    const localId = options.objectGroupLocalIdByObjectId?.get(object.id)
      ?? (options.objectGroupLocalIdByObjectId ? undefined : objectGroupLocalId(index));
    if (!localId) throw new UgcpError("INVALID_REMAP", `Prefab Definition 缺少对象 ${object.id} 的包内局部 ID。\n`);
    const group = { localId, name: object.name };
    for (const actorId of object.memberActorIds) objectGroupByActor.set(actorId, group);
  });
  const linksByActor = new Map<string, UgcpTemplateMember["links"][number][]>();
  template.links.forEach((link, linkIndex) => {
    const targetIds = link.childActorIds.map((id) => localIdByActor.get(id));
    const sourceId = localIdByActor.get(link.mainActorId);
    if (!sourceId || targetIds.some((id) => id === undefined)) {
      throw new UgcpError("INVALID_REMAP", "Prefab Definition 包含无法映射的内部链接。\n");
    }
    const target = linksByActor.get(link.mainActorId) ?? [];
    if (link.kind === "pair") {
      target.push({
        featureId: PROJECT_UGCP_PAIR_LINK_FEATURE_ID,
        targetLocalId: targetIds[0]!,
        sourceSlot: `pair-${linkOrdinal(linkIndex)}`,
      });
    } else {
      targetIds.forEach((targetLocalId, childIndex) => target.push({
        featureId: PROJECT_UGCP_GROUP_LINK_FEATURE_ID,
        targetLocalId: targetLocalId!,
        sourceSlot: `group-${linkOrdinal(linkIndex)}-child-${linkOrdinal(childIndex)}`,
      }));
    }
    linksByActor.set(link.mainActorId, target);
  });

  const objects = template.memberActorIds.map((id, index): UgcpTemplateMember => {
    const actor = actorById.get(id);
    if (!actor) throw new UgcpError("INVALID_REMAP", `Prefab Definition 缺少成员 Actor ${id}。\n`);
    return {
      localId: localIdByActor.get(id)!,
      native: { ...(options.nativeByActorId?.get(id) ?? {}), itemId: actor.itemId },
      transform: {
        translation: subtract(actorLocation(actor.transform), template.origin),
        rotation: vector(actorRotation(actor.transform)),
        scale: vector(actorScale(actor.transform)),
      },
      parameters: actorParameters(actor, objectGroupByActor.get(id)),
      links: linksByActor.get(id) ?? [],
    };
  });
  return normalizeUgcpTemplate({
    schemaVersion: UGCP_TEMPLATE_SCHEMA_VERSION,
    localId: options.rootLocalId ?? LOCAL_ROOT_ID,
    displayName: template.name,
    pivot: vector(template.origin),
    objects,
  });
}

/** Convert one committed project Definition into a project-id-free portable DTO. */
export function prefabDefinitionToUgcpTemplateObject(definition: PrefabDefinition): UgcpTemplateObject {
  return prefabObjectTemplateToUgcpTemplateObject(definition.objectTemplate);
}

/** Derive V1's strict native dependency whitelist from the Definition itself. */
export function prefabDefinitionUgcpDependencies(
  model: ProjectModel,
  definition: PrefabDefinition,
): UgcpNativeDependencies {
  const linkFeatureIds = new Set<string>();
  for (const link of definition.objectTemplate.links) {
    linkFeatureIds.add(link.kind === "pair"
      ? PROJECT_UGCP_PAIR_LINK_FEATURE_ID
      : PROJECT_UGCP_GROUP_LINK_FEATURE_ID);
  }
  return normalizeUgcpDependencies({
    schemaVersion: UGCP_DEPENDENCY_SCHEMA_VERSION,
    nativeProfile: {
      profileId: model.project.compatibilityIdentity.profileId,
      dataFileVersion: model.project.compatibilityIdentity.dataFileVersion,
      gameMode: model.project.projectSettings.gameMode,
    },
    itemIds: [...new Set(definition.objectTemplate.actors.map((actor) => actor.itemId))],
    actorClassIds: [],
    parameterSchemas: [{
      schemaId: PROJECT_UGCP_PARAMETER_SCHEMA_ID,
      schemaVersion: PROJECT_UGCP_PARAMETER_SCHEMA_VERSION,
    }],
    linkFeatureIds: [...linkFeatureIds],
    requiredFeatureIds: [],
  });
}

export interface ExportProjectPrefabUgcpOptions {
  readonly packageId?: string;
  /** Required only for a Definition whose lineage has not yet been established. */
  readonly lineageId?: string;
  /** Project-local identity for the portable root; generated when omitted. */
  readonly templateRootId?: ProjectEntityId;
  readonly exportedAt: string;
  readonly exporter: UgcpExporterIdentity;
  readonly previewWebp?: Uint8Array;
}

/**
 * Immutable description of a fully encoded export candidate. Preparing it is
 * read-only: no receipt, lineage, Dirty transition, or history item exists
 * until `finalizeProjectPrefabUgcp` is called after the bytes were written.
 */
export interface PreparedProjectPrefabUgcp {
  readonly projectId: ProjectEntityId;
  readonly definitionId: ProjectEntityId;
  readonly baseRevision: number;
  readonly archive: Uint8Array;
  readonly source: UgcpExportSource;
  readonly canonicalDigest: string;
  readonly packageDigest: string;
  readonly receipt: UgcpPackageReceipt;
}

/** Compatibility name retained with safe prepare-only semantics. */
export type ExportedProjectPrefabUgcp = PreparedProjectPrefabUgcp;

interface PendingProjectPrefabUgcpCommit {
  readonly model: ProjectModel;
  readonly projectId: ProjectEntityId;
  readonly definitionId: ProjectEntityId;
  readonly input: Parameters<ProjectModel["commands"]["recordPrefabUgcpExport"]>[1];
}

const pendingProjectPrefabUgcpCommits = new WeakMap<object, PendingProjectPrefabUgcpCommit>();

function assertExportMetadataIds(
  model: ProjectModel,
  definition: PrefabDefinition,
  packageId: string,
  lineageId: string,
  templateRootId: string,
): void {
  if (!PORTABLE_ID.test(definition.id)
    || definition.objectTemplate.actors.some((actor) => !PORTABLE_ID.test(actor.id))
    || !PORTABLE_ID.test(templateRootId)) {
    throw new UgcpError("INVALID_REMAP", "Prefab Definition 的项目 ID 无法建立可持久化 UGCP lineage。\n");
  }
  const definitions = model.prefabDefinitions;
  if (definitions.some((candidate) => candidate.exchange?.packageReceipts
    .some((receipt) => receipt.packageId === packageId))) {
    throw new UgcpError("PACKAGE_ID_CONFLICT", "UGCP packageId 已被当前项目记录。\n");
  }
  if (definitions.some((candidate) => candidate.id !== definition.id
    && candidate.exchange?.lineageId === lineageId)) {
    throw new UgcpError("LINEAGE_CONTENT_CONFLICT", "UGCP lineage 已属于另一个 Prefab Definition。\n");
  }
  if (!definition.exchange && occupiedProjectIds(model).has(templateRootId)) {
    throw new UgcpError("INVALID_REMAP", "UGCP template root 与现有项目实体 ID 冲突。\n");
  }
}

// 中文：编码并预检导出包，不修改 ProjectModel 状态。
/** Encode and preflight one package without mutating ProjectModel state. */
export async function prepareProjectPrefabUgcp(
  model: ProjectModel,
  definitionId: string,
  options: ExportProjectPrefabUgcpOptions,
): Promise<PreparedProjectPrefabUgcp> {
  const baseRevision = model.currentRevision;
  const definition = model.prefabDefinition(definitionId);
  if (!definition) throw new UgcpError("INVALID_REMAP", `Prefab Definition ${definitionId} 不存在。\n`);
  const established = definition.exchange;
  if (established && options.lineageId !== undefined && options.lineageId !== established.lineageId) {
    throw new UgcpError("LINEAGE_CONTENT_CONFLICT", "不能在普通重导出时改写已建立的 lineage。\n");
  }
  if (established && options.templateRootId !== undefined
    && options.templateRootId !== established.templateRootId) {
    throw new UgcpError("INVALID_REMAP", "不能在普通重导出时改写已建立的 template root。\n");
  }
  const packageId = options.packageId ?? model.commands.idFactory();
  const lineageId = established?.lineageId ?? options.lineageId ?? model.commands.idFactory();
  const templateRootId = established?.templateRootId ?? options.templateRootId ?? model.commands.idFactory();
  assertExportMetadataIds(model, definition, packageId, lineageId, templateRootId);
  const parent = established?.packageReceipts.at(-1);
  const parsedExportTime = Date.parse(options.exportedAt);
  const provenance: UgcpProvenance = {
    originProjectId: established?.provenance.originProjectId ?? model.project.id,
    originDefinitionId: established?.provenance.originDefinitionId ?? definition.id,
    sourceContentRevision: definition.contentRevision,
    ...(parent === undefined ? {} : {
      parentPackageId: parent.packageId,
      parentCanonicalDigest: parent.canonicalDigest,
    }),
    // Match the normalized value written by the codec so CUGC reopen is exact.
    exportedAt: Number.isFinite(parsedExportTime)
      ? new Date(parsedExportTime).toISOString()
      : options.exportedAt,
    exporter: {
      ...options.exporter,
      productVersion: options.exporter.productVersion.normalize("NFC"),
      packageVersion: options.exporter.packageVersion.normalize("NFC"),
      ugcpSchemaVersion: UGCP_SCHEMA_VERSION,
    },
  };
  const template = prefabDefinitionToUgcpTemplateObject(definition);
  const dependencies = prefabDefinitionUgcpDependencies(model, definition);
  const source: UgcpExportSource = {
    packageId,
    definitionLineageId: lineageId,
    provenance,
    template,
    dependencies,
    ...(options.previewWebp === undefined ? {} : { previewWebp: Uint8Array.from(options.previewWebp) }),
  };
  const archive = await encodeUgcp(source);
  const canonicalBytes = canonicalUgcpBytes(template, dependencies);
  const canonicalDigest = await sha256Hex(copiedArrayBuffer(canonicalBytes));
  const packageDigest = await sha256Hex(copiedArrayBuffer(archive));
  const receipt: UgcpPackageReceipt = {
    packageId,
    packageDigest,
    canonicalDigest,
    sourceLineageId: lineageId,
    importedLineageId: lineageId,
    definitionId,
  };
  if (model.currentRevision !== baseRevision) {
    throw new ProjectDomainError("PROJECT_PLAN_STALE", "Prefab changed while its UGCP package was being encoded", {
      baseRevision,
      currentRevision: model.currentRevision,
    });
  }
  const prepared: PreparedProjectPrefabUgcp = Object.freeze({
    projectId: model.project.id,
    definitionId,
    baseRevision,
    archive: Uint8Array.from(archive),
    source,
    canonicalDigest,
    packageDigest,
    receipt: Object.freeze({ ...receipt }),
  });
  pendingProjectPrefabUgcpCommits.set(prepared, {
    model,
    projectId: model.project.id,
    definitionId,
    input: {
      baseRevision,
      lineageId,
      templateRootId,
      canonicalDigest,
      canonicalBytesBase64: bytesToBase64(canonicalBytes),
      provenance: {
        ...provenance,
        exporter: { ...provenance.exporter },
      },
      receipt,
    },
  });
  return prepared;
}

// 中文：仅在字节真正写入成功后提交导出收据。
/**
 * Commit the receipt only after the caller successfully wrote these exact
 * bytes. A cancelled/failed picker simply never calls this function.
 */
export async function finalizeProjectPrefabUgcp(
  model: ProjectModel,
  prepared: PreparedProjectPrefabUgcp,
  writtenArchive: Uint8Array = prepared.archive,
): Promise<PrefabUgcpCommandResult> {
  const pending = pendingProjectPrefabUgcpCommits.get(prepared as object);
  if (!pending || pending.model !== model || pending.projectId !== model.project.id
    || pending.definitionId !== prepared.definitionId) {
    throw new UgcpError("INVALID_REMAP", "UGCP 导出候选不属于当前 ProjectModel。\n");
  }
  const writtenDigest = await sha256Hex(copiedArrayBuffer(writtenArchive));
  if (writtenDigest !== prepared.packageDigest) {
    throw new UgcpError("DIGEST_MISMATCH", "已写出的 UGCP 字节与准备阶段包摘要不一致。\n");
  }
  const command = model.commands.recordPrefabUgcpExport(pending.definitionId, pending.input);
  pendingProjectPrefabUgcpCommits.delete(prepared as object);
  return command;
}

/**
 * @deprecated Safe compatibility alias. This prepares bytes only; call
 * `finalizeProjectPrefabUgcp` after the destination write succeeds.
 */
export async function exportProjectPrefabUgcp(
  model: ProjectModel,
  definitionId: string,
  options: ExportProjectPrefabUgcpOptions,
): Promise<PreparedProjectPrefabUgcp> {
  return prepareProjectPrefabUgcp(model, definitionId, options);
}

function placeholderProjectTemplate(definition: PrefabDefinition): UgcpProjectTemplate {
  const rootId = definition.exchange?.templateRootId;
  if (!rootId) throw new UgcpError("INVALID_REMAP", "UGCP Definition 缺少 project-local template root。\n");
  const objects: UgcpProjectTemplateMember[] = definition.objectTemplate.actors.map((actor) => ({
    id: actor.id,
    native: { itemId: actor.itemId },
    transform: { translation: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
    parameters: [],
    links: [],
  }));
  return { rootId, pivot: vector(definition.objectTemplate.origin), objects };
}

function hasCurrentCanonicalTemplate(bytes: Uint8Array): boolean {
  try {
    const content = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as {
      template?: { schemaVersion?: unknown };
    } | null;
    return content?.template?.schemaVersion === UGCP_TEMPLATE_SCHEMA_VERSION;
  } catch {
    return false;
  }
}

/** Build the exact immutable state expected by the existing conflict planner. */
export function projectUgcpImportState(model: ProjectModel): UgcpImportState {
  const definitions: UgcpImportedDefinition[] = model.prefabDefinitions.flatMap((definition) => {
    const exchange = definition.exchange;
    if (!exchange) return [];
    const canonicalBytes = exchange.canonicalContentRevision === definition.contentRevision
      ? base64ToBytes(exchange.canonicalBytesBase64) : new Uint8Array();
    const canonicalCurrent = hasCurrentCanonicalTemplate(canonicalBytes);
    return [{
      id: definition.id,
      lineageId: exchange.lineageId,
      name: definition.name,
      canonicalDigest: canonicalCurrent ? exchange.canonicalDigest : STALE_CANONICAL_DIGEST,
      canonicalBytes: canonicalCurrent ? canonicalBytes : new Uint8Array(),
      template: placeholderProjectTemplate(definition),
    }];
  });
  return Object.freeze({
    revision: model.currentRevision,
    definitions: Object.freeze(definitions),
    packages: Object.freeze(model.prefabDefinitions.flatMap((definition) =>
      definition.exchange?.packageReceipts.map((receipt) => Object.freeze({ ...receipt })) ?? [])),
  });
}

function decodedParameters(member: UgcpProjectTemplateMember): {
  mode: 1 | 2 | 3;
  color: [number, number, number] | null;
  params: number[];
  objectId: string | null;
  objectName: string | null;
} {
  let mode: 1 | 2 | 3 | null = null;
  let color: [number, number, number] | null = null;
  let objectId: string | null = null;
  let objectName: string | null = null;
  const params = new Map<number, number>();
  for (const parameter of member.parameters) {
    if (parameter.schemaId !== PROJECT_UGCP_PARAMETER_SCHEMA_ID
      || parameter.schemaVersion !== PROJECT_UGCP_PARAMETER_SCHEMA_VERSION) {
      throw new UgcpError("INVALID_REMAP", "ProjectModel 不支持包内参数 schema。\n");
    }
    if (parameter.key === "transform-mode") {
      const value = parameter.value;
      if (value.type !== "integer" || (value.value !== 1 && value.value !== 2 && value.value !== 3) || mode !== null) {
        throw new UgcpError("INVALID_REMAP", "UGCP Actor transform-mode 无效或重复。\n");
      }
      mode = value.value;
      continue;
    }
    if (parameter.key === "color") {
      if (parameter.value.type !== "color" || color !== null) {
        throw new UgcpError("INVALID_REMAP", "UGCP Actor color 无效或重复。\n");
      }
      const rgba = parameter.value.value;
      if (rgba[3] !== 1) {
        throw new UgcpError("INVALID_REMAP", "UGCP Actor color 必须使用不透明 alpha。\n");
      }
      color = [Math.fround(rgba[0]), Math.fround(rgba[1]), Math.fround(rgba[2])];
      continue;
    }
    if (parameter.key === "object-id") {
      if (parameter.value.type !== "string" || objectId !== null || !PORTABLE_ID.test(parameter.value.value)) {
        throw new UgcpError("INVALID_REMAP", "UGCP Actor object-id 无效或重复。\n");
      }
      objectId = parameter.value.value;
      continue;
    }
    if (parameter.key === "object-name") {
      if (parameter.value.type !== "string" || parameter.value.value.length === 0 || objectName !== null) {
        throw new UgcpError("INVALID_REMAP", "UGCP Actor object-name 无效或重复。\n");
      }
      objectName = parameter.value.value;
      continue;
    }
    const match = /^param-([0-9]{6})$/.exec(parameter.key);
    if (!match || (parameter.value.type !== "number" && parameter.value.type !== "integer")) {
      throw new UgcpError("INVALID_REMAP", "ProjectModel 无法映射包内参数键或类型。\n");
    }
    const index = Number(match[1]);
    if (params.has(index)) throw new UgcpError("INVALID_REMAP", "UGCP Actor 参数索引重复。\n");
    params.set(index, parameter.value.value);
  }
  if (mode === null) throw new UgcpError("INVALID_REMAP", "UGCP Actor 缺少 transform-mode。\n");
  if ((objectId === null) !== (objectName === null)) {
    throw new UgcpError("INVALID_REMAP", "UGCP Actor 的 object-id 与 object-name 必须同时存在。\n");
  }
  const indexes = [...params.keys()].sort((left, right) => left - right);
  if (indexes.some((value, index) => value !== index)) {
    throw new UgcpError("INVALID_REMAP", "UGCP Actor 参数索引必须从零连续。\n");
  }
  return { mode, color, params: indexes.map((index) => params.get(index)!), objectId, objectName };
}

function importedTransform(
  member: UgcpProjectTemplateMember,
  pivot: readonly number[],
  mode: 1 | 2 | 3,
): EditorTransform {
  const location = add(pivot, member.transform.translation);
  if (mode === 1) {
    if (!sameVector(member.transform.scale, [1, 1, 1])) {
      throw new UgcpError("INVALID_REMAP", "紧凑 Actor 的 UGCP scale 必须为 1。\n");
    }
    const rotationIndex = compactRotationIndex(member.transform.rotation);
    const cell = cellFromLocation(location);
    if (rotationIndex === null || !sameVector(cellLocation(cell), location)) {
      throw new UgcpError("INVALID_REMAP", "紧凑 Actor 的 UGCP 变换无法无损映射到网格。\n");
    }
    return { mode: 1, cell, rotationIndex };
  }
  if (mode === 3) {
    if (!sameVector(member.transform.rotation, [0, 0, 0])
      || member.transform.scale.some((value) => !Number.isSafeInteger(value) || value < 0 || value > 255)) {
      throw new UgcpError("INVALID_REMAP", "Mode 3 Actor 的 UGCP rotation/scale 无法无损映射。\n");
    }
    return { mode: 3, location, scale: vector(member.transform.scale) };
  }
  return {
    mode: 2,
    location,
    scale: vector(member.transform.scale),
    rotation: vector(member.transform.rotation),
  };
}

function importedLinks(template: UgcpProjectTemplate): ProjectLink[] {
  const actorIds = new Set(template.objects.map((object) => object.id));
  const ordered: Array<{ order: number; link: ProjectLink }> = [];
  const groups = new Map<string, { mainActorId: string; order: number; children: Map<number, string> }>();
  for (const member of template.objects) {
    for (const link of member.links) {
      if (!actorIds.has(link.targetId) || link.targetSlot !== undefined) {
        throw new UgcpError("INVALID_REMAP", "UGCP 链接无法映射到项目内 Actor。\n");
      }
      if (link.featureId === PROJECT_UGCP_PAIR_LINK_FEATURE_ID) {
        const match = /^pair-([0-9]{6})$/.exec(link.sourceSlot ?? "");
        if (!match) throw new UgcpError("INVALID_REMAP", "UGCP pair slot 无效。\n");
        ordered.push({
          order: Number(match[1]),
          link: { kind: "pair", mainActorId: member.id, childActorIds: [link.targetId] },
        });
        continue;
      }
      if (link.featureId === PROJECT_UGCP_GROUP_LINK_FEATURE_ID) {
        const match = /^group-([0-9]{6})-child-([0-9]{6})$/.exec(link.sourceSlot ?? "");
        if (!match) throw new UgcpError("INVALID_REMAP", "UGCP group slot 无效。\n");
        const order = Number(match[1]);
        const child = Number(match[2]);
        const key = `${member.id}\0${order}`;
        const group = groups.get(key) ?? { mainActorId: member.id, order, children: new Map<number, string>() };
        if (group.children.has(child)) throw new UgcpError("INVALID_REMAP", "UGCP group child slot 重复。\n");
        group.children.set(child, link.targetId);
        groups.set(key, group);
        continue;
      }
      throw new UgcpError("INVALID_REMAP", `ProjectModel 不支持链接 feature ${link.featureId}。\n`);
    }
  }
  for (const group of [...groups.values()].sort((left, right) => left.order - right.order)) {
    const indexes = [...group.children.keys()].sort((left, right) => left - right);
    if (indexes.some((value, index) => value !== index)) {
      throw new UgcpError("INVALID_REMAP", "UGCP group child slot 必须从零连续。\n");
    }
    ordered.push({
      order: group.order,
      link: {
        kind: "group",
        mainActorId: group.mainActorId,
        childActorIds: indexes.map((index) => group.children.get(index)!),
      },
    });
  }
  ordered.sort((left, right) => left.order - right.order);
  if (ordered.some((entry, index) => index > 0 && entry.order === ordered[index - 1].order)) {
    throw new UgcpError("INVALID_REMAP", "UGCP link slot 顺序重复。\n");
  }
  return ordered.map((entry) => entry.link);
}

/** Convert the planner's fully remapped portable template into a real Definition template. */
export function importedUgcpDefinitionToPrefabTemplate(
  definition: UgcpImportedDefinition,
): PrefabObjectTemplate {
  const decodedActors = definition.template.objects.map((member) => {
    if (member.native.itemId === undefined) {
      throw new UgcpError("INVALID_REMAP", "ProjectModel V1 导入要求稳定 itemId。\n");
    }
    const decoded = decodedParameters(member);
    const transform = importedTransform(member, definition.template.pivot, decoded.mode);
    const actor: ActorRecord = {
      id: member.id,
      itemId: member.native.itemId,
      actorId: 0,
      transform,
      color: decoded.color,
      params: decoded.params,
      capabilities: capabilitiesForTransform(transform),
    };
    return { actor, objectId: decoded.objectId, objectName: decoded.objectName };
  });
  const actors = decodedActors.map((entry) => entry.actor);
  const objectsById = new Map<string, { id: string; name: string; memberActorIds: string[] }>();
  for (const entry of decodedActors) {
    if (!entry.objectId || !entry.objectName) continue;
    const existing = objectsById.get(entry.objectId);
    if (existing && existing.name !== entry.objectName) {
      throw new UgcpError("INVALID_REMAP", `UGCP object ${entry.objectId} 的名称不一致。\n`);
    }
    const object = existing ?? { id: entry.objectId, name: entry.objectName, memberActorIds: [] };
    object.memberActorIds.push(entry.actor.id);
    objectsById.set(entry.objectId, object);
  }
  return {
    name: definition.name,
    memberActorIds: actors.map((actor) => actor.id),
    origin: vector(definition.template.pivot),
    actors,
    links: importedLinks(definition.template),
    objects: [...objectsById.values()],
    nestedDefinitionIds: [],
  };
}

function occupiedProjectIds(model: ProjectModel): Set<string> {
  const snapshot = model.toSnapshot();
  return new Set([
    snapshot.project.id,
    ...snapshot.actors.map((actor) => actor.id),
    ...snapshot.sceneObjects.map((object) => object.id),
    ...snapshot.prefabDefinitions.flatMap((definition) => [
      definition.id,
      ...definition.objectTemplate.actors.map((actor) => actor.id),
      ...(definition.exchange ? [definition.exchange.templateRootId] : []),
    ]),
    ...snapshot.prefabInstances.map((instance) => instance.id),
  ]);
}

export interface ImportProjectPrefabUgcpRequest {
  readonly lineageConflict?: UgcpImportRequest["lineageConflict"];
  readonly forkLineageId?: string;
  readonly allocateProjectId?: UgcpImportRequest["allocateProjectId"];
}

export interface ImportedProjectPrefabUgcp {
  readonly package: DecodedUgcpPackage;
  readonly plan: UgcpImportPlan;
  readonly command: PrefabUgcpCommandResult;
}

// 中文：解码、预检、重映射后通过一次命令事务提交导入。
/** Decode, preflight, remap, and commit through one ProjectCommandBus transaction. */
export async function importProjectPrefabUgcp(
  model: ProjectModel,
  archive: Uint8Array,
  dependencyPolicy: UgcpDependencyPolicy,
  request: ImportProjectPrefabUgcpRequest = {},
): Promise<ImportedProjectPrefabUgcp> {
  const state = projectUgcpImportState(model);
  const occupied = occupiedProjectIds(model);
  const requestedAllocator = request.allocateProjectId
    ?? ((_kind: UgcpAllocatedIdKind, _localId: string, _ordinal: number) => model.commands.idFactory());
  const allocateProjectId: UgcpImportRequest["allocateProjectId"] = (kind, localId, ordinal) => {
    const id = requestedAllocator(kind, localId, ordinal);
    if (typeof id !== "string" || !PORTABLE_ID.test(id) || occupied.has(id)) {
      throw new UgcpError("INVALID_REMAP", "UGCP 项目 ID 与现有项目实体冲突。\n");
    }
    occupied.add(id);
    return id;
  };
  const result = await importUgcp(archive, state, dependencyPolicy, {
    ...(request.lineageConflict === undefined ? {} : { lineageConflict: request.lineageConflict }),
    ...(request.forkLineageId === undefined ? {} : { forkLineageId: request.forkLineageId }),
    allocateProjectId,
  });
  const objectTemplate = result.plan.definition === undefined
    ? undefined
    : importedUgcpDefinitionToPrefabTemplate(result.plan.definition);
  const command = model.commands.commitPrefabUgcpImport({
    plan: result.plan,
    provenance: result.package.manifest.provenance,
    canonicalBytesBase64: bytesToBase64(result.package.canonicalBytes),
    ...(objectTemplate === undefined ? {} : { objectTemplate }),
  });
  return Object.freeze({ package: result.package, plan: result.plan, command });
}
