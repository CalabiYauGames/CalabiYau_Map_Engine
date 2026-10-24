// 中文：UGCP 规范化编解码：JSON 预算、清单/MANIFEST 校验与确定性打包。
import { strToU8, unzipSync, zipSync } from "fflate";
import { sha256Hex } from "../api/sha256";
import {
  encryptedContainerByteLength,
  openEncryptedContainer,
  sealEncryptedContainer,
} from "./encryptedContainer";
import { inspectUgcpArchive, MAX_UGCP_COMPRESSED_BYTES } from "./ugcpArchive";
import {
  UGCP_DEPENDENCIES_PATH,
  UGCP_DEPENDENCY_SCHEMA_VERSION,
  UGCP_FORMAT,
  UGCP_MANIFEST_PATH,
  UGCP_PREVIEW_PATH,
  UGCP_SCHEMA_VERSION,
  UGCP_TEMPLATE_PATH,
  UGCP_TEMPLATE_SCHEMA_VERSION,
  UgcpError,
  type DecodedUgcpPackage,
  type UgcpApprovedLink,
  type UgcpDependencyPolicy,
  type UgcpExportSource,
  type UgcpExporterIdentity,
  type UgcpManifest,
  type UgcpManifestEntry,
  type UgcpNativeDependencies,
  type UgcpNativeReference,
  type UgcpParameterSchemaDependency,
  type UgcpProvenance,
  type UgcpRelativeTransform,
  type UgcpTemplateMember,
  type UgcpTemplateObject,
  type UgcpTypedParameter,
  type UgcpTypedValue,
  type UgcpVector3,
} from "./ugcpTypes";

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_TEMPLATE_BYTES = 8 * 1024 * 1024;
const MAX_DEPENDENCIES_BYTES = 256 * 1024;
const MAX_PREVIEW_BYTES = 1024 * 1024;
export const MAX_UGCP_PREVIEW_DIMENSION = 8_192;
export const MAX_UGCP_PREVIEW_PIXELS = 32 * 1024 * 1024;
const MAX_OBJECTS = 100_000;
const MAX_PARAMETERS_PER_OBJECT = 512;
const MAX_LINKS_PER_OBJECT = 512;
const MAX_JSON_DEPTH = 24;
// A maximally dense schema-valid 8 MiB V1 template is about 1.15M nodes.
const MAX_JSON_NODES = 1_500_000;
const MAX_JSON_STRING = 16 * 1024;
const FIXED_ZIP_TIME = new Date("1980-01-01T00:00:00.000Z");

type JsonRecord = Record<string, unknown>;
type SupportedUgcpSchema = 1 | typeof UGCP_SCHEMA_VERSION;
type VersionedTemplate<V extends SupportedUgcpSchema> =
  Omit<UgcpTemplateObject, "schemaVersion"> & { readonly schemaVersion: V };
type VersionedManifest<V extends SupportedUgcpSchema> =
  Omit<UgcpManifest, "schemaVersion"> & { readonly schemaVersion: V };

const ACTOR_STATE_SCHEMA_ID = "calabiyau.actor-state-v1";

/** Locale-independent UTF-16 ordering used by every canonical collection. */
function lexicalCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function schemaFailure(path: string, detail: string, code: "INVALID_SCHEMA" | "FORBIDDEN_FIELD" = "INVALID_SCHEMA"): never {
  throw new UgcpError(code, `${path}：${detail}`);
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown, path: string): JsonRecord {
  if (!isRecord(value)) schemaFailure(path, "必须是对象。");
  return value;
}

function exactKeys(
  value: JsonRecord,
  path: string,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) schemaFailure(`${path}.${key}`, "V1 禁止该字段。", "FORBIDDEN_FIELD");
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) schemaFailure(`${path}.${key}`, "缺少必需字段。");
  }
}

function finiteNumber(value: unknown, path: string, bound = 1_000_000_000): number {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > bound) {
    schemaFailure(path, `必须是绝对值不超过 ${bound} 的有限数值。`);
  }
  return Object.is(value, -0) ? 0 : value;
}

function integer(value: unknown, path: string, minimum = 0, maximum = 0x7fff_ffff): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    schemaFailure(path, `必须是 ${minimum} 到 ${maximum} 的安全整数。`);
  }
  return value as number;
}

function normalizedString(value: unknown, path: string, maximum: number, allowEmpty = false): string {
  if (typeof value !== "string") schemaFailure(path, "必须是字符串。");
  const normalized = value.normalize("NFC");
  if ((!allowEmpty && normalized.trim().length === 0) || normalized.length > maximum || normalized.includes("\0")) {
    schemaFailure(path, `字符串长度必须在 ${allowEmpty ? 0 : 1} 到 ${maximum} 之间且不能包含 NUL。`);
  }
  return normalized;
}

function portableId(value: unknown, path: string): string {
  const id = normalizedString(value, path, 128);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) {
    schemaFailure(path, "必须是可移植的不透明 ID。\n");
  }
  return id;
}

function digest(value: unknown, path: string): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
    schemaFailure(path, "必须是小写 SHA-256 十六进制。\n");
  }
  return value;
}

function vector3(value: unknown, path: string, bound = 1_000_000_000): UgcpVector3 {
  if (!Array.isArray(value) || value.length !== 3) schemaFailure(path, "必须是三个数值的数组。\n");
  return [
    finiteNumber(value[0], `${path}[0]`, bound),
    finiteNumber(value[1], `${path}[1]`, bound),
    finiteNumber(value[2], `${path}[2]`, bound),
  ];
}

function normalizeTransform(value: unknown, path: string): UgcpRelativeTransform {
  const input = record(value, path);
  exactKeys(input, path, ["translation", "rotation", "scale"]);
  const scale = vector3(input.scale, `${path}.scale`, 1_000_000);
  if (scale.some((part) => part <= 0)) schemaFailure(`${path}.scale`, "各轴缩放必须大于 0。\n");
  return {
    translation: vector3(input.translation, `${path}.translation`),
    rotation: vector3(input.rotation, `${path}.rotation`, 1_000_000),
    scale,
  };
}

function normalizeTypedValue(value: unknown, path: string, schemaVersion: SupportedUgcpSchema): UgcpTypedValue {
  const input = record(value, path);
  exactKeys(input, path, ["type", "value"]);
  switch (input.type) {
    case "boolean":
      if (typeof input.value !== "boolean") schemaFailure(`${path}.value`, "必须是布尔值。\n");
      return { type: "boolean", value: input.value };
    case "integer":
      return { type: "integer", value: integer(input.value, `${path}.value`, -0x7fff_ffff, 0x7fff_ffff) };
    case "number":
      return { type: "number", value: finiteNumber(input.value, `${path}.value`) };
    case "string":
      return { type: "string", value: normalizedString(input.value, `${path}.value`, 4_096, true) };
    case "vector3":
      return { type: "vector3", value: vector3(input.value, `${path}.value`) };
    case "color": {
      if (!Array.isArray(input.value) || input.value.length !== 4) {
        schemaFailure(`${path}.value`, "颜色必须是四个数值的数组。\n");
      }
      const color = Array.from(input.value, (part, index) => {
        if (schemaVersion === 1) {
          const component = finiteNumber(part, `${path}.value[${index}]`, 1);
          if (component < 0) schemaFailure(`${path}.value`, "V1 颜色分量必须在 0 到 1 之间。\n");
          return component;
        }
        const value = finiteNumber(part, `${path}.value[${index}]`, Number.MAX_VALUE);
        if (!Number.isFinite(Math.fround(value))) schemaFailure(`${path}.value[${index}]`, "颜色必须能表示为有限 float32。\n");
        return Math.fround(value);
      });
      return { type: "color", value: color as [number, number, number, number] };
    }
    default:
      return schemaFailure(`${path}.type`, "不是 V1 支持的参数类型。\n");
  }
}

function normalizeParameter(value: unknown, path: string, schemaVersion: SupportedUgcpSchema): UgcpTypedParameter {
  const input = record(value, path);
  exactKeys(input, path, ["schemaId", "schemaVersion", "key", "value"]);
  const schemaId = portableId(input.schemaId, `${path}.schemaId`);
  const parameterVersion = integer(input.schemaVersion, `${path}.schemaVersion`, 1, 65_535);
  if (schemaId === ACTOR_STATE_SCHEMA_ID && parameterVersion !== schemaVersion) {
    schemaFailure(`${path}.schemaVersion`, `Actor 状态参数必须与 UGCP schema ${schemaVersion} 一致。\n`);
  }
  return {
    schemaId,
    schemaVersion: parameterVersion,
    key: portableId(input.key, `${path}.key`),
    value: normalizeTypedValue(input.value, `${path}.value`, schemaVersion),
  };
}

function normalizeNativeReference(value: unknown, path: string): UgcpNativeReference {
  const input = record(value, path);
  exactKeys(input, path, [], ["itemId", "actorClassId"]);
  if (!Object.hasOwn(input, "itemId") && !Object.hasOwn(input, "actorClassId")) {
    schemaFailure(path, "至少需要 itemId 或 actorClassId。\n");
  }
  return {
    ...(Object.hasOwn(input, "itemId") ? { itemId: integer(input.itemId, `${path}.itemId`) } : {}),
    ...(Object.hasOwn(input, "actorClassId") ? { actorClassId: portableId(input.actorClassId, `${path}.actorClassId`) } : {}),
  };
}

function normalizeLink(value: unknown, path: string): UgcpApprovedLink {
  const input = record(value, path);
  exactKeys(input, path, ["featureId", "targetLocalId"], ["sourceSlot", "targetSlot"]);
  return {
    featureId: portableId(input.featureId, `${path}.featureId`),
    targetLocalId: portableId(input.targetLocalId, `${path}.targetLocalId`),
    ...(Object.hasOwn(input, "sourceSlot") ? { sourceSlot: portableId(input.sourceSlot, `${path}.sourceSlot`) } : {}),
    ...(Object.hasOwn(input, "targetSlot") ? { targetSlot: portableId(input.targetSlot, `${path}.targetSlot`) } : {}),
  };
}

function parameterKey(parameter: UgcpTypedParameter): string {
  return `${parameter.schemaId}\0${parameter.schemaVersion.toString().padStart(5, "0")}\0${parameter.key}`;
}

function linkKey(link: UgcpApprovedLink): string {
  return [link.featureId, link.targetLocalId, link.sourceSlot ?? "", link.targetSlot ?? ""].join("\0");
}

function normalizeMember(value: unknown, path: string, schemaVersion: SupportedUgcpSchema): UgcpTemplateMember {
  const input = record(value, path);
  exactKeys(input, path, ["localId", "native", "transform", "parameters", "links"]);
  if (!Array.isArray(input.parameters) || input.parameters.length > MAX_PARAMETERS_PER_OBJECT) {
    schemaFailure(`${path}.parameters`, `必须是至多 ${MAX_PARAMETERS_PER_OBJECT} 项的数组。`);
  }
  if (!Array.isArray(input.links) || input.links.length > MAX_LINKS_PER_OBJECT) {
    schemaFailure(`${path}.links`, `必须是至多 ${MAX_LINKS_PER_OBJECT} 项的数组。`);
  }
  const parameters = input.parameters.map((parameter, index) =>
    normalizeParameter(parameter, `${path}.parameters[${index}]`, schemaVersion));
  parameters.sort((left, right) => lexicalCompare(parameterKey(left), parameterKey(right)));
  const parameterKeys = parameters.map(parameterKey);
  if (new Set(parameterKeys).size !== parameterKeys.length) schemaFailure(`${path}.parameters`, "参数键重复。\n");

  const links = input.links.map((link, index) => normalizeLink(link, `${path}.links[${index}]`));
  links.sort((left, right) => lexicalCompare(linkKey(left), linkKey(right)));
  const linkKeys = links.map(linkKey);
  if (new Set(linkKeys).size !== linkKeys.length) schemaFailure(`${path}.links`, "链接重复。\n");

  return {
    localId: portableId(input.localId, `${path}.localId`),
    native: normalizeNativeReference(input.native, `${path}.native`),
    transform: normalizeTransform(input.transform, `${path}.transform`),
    parameters,
    links,
  };
}

function normalizeTemplate<V extends SupportedUgcpSchema>(value: unknown, schemaVersion: V): VersionedTemplate<V> {
  const input = record(value, "template");
  exactKeys(input, "template", ["schemaVersion", "localId", "displayName", "pivot", "objects"]);
  if (input.schemaVersion !== schemaVersion) {
    schemaFailure("template.schemaVersion", `必须与 UGCP schema ${schemaVersion} 一致。\n`);
  }
  if (!Array.isArray(input.objects) || input.objects.length === 0 || input.objects.length > MAX_OBJECTS) {
    schemaFailure("template.objects", `必须是 1 到 ${MAX_OBJECTS} 项的扁平数组。`);
  }
  const localId = portableId(input.localId, "template.localId");
  const objects = input.objects.map((member, index) => normalizeMember(member, `template.objects[${index}]`, schemaVersion));
  objects.sort((left, right) => lexicalCompare(left.localId, right.localId));
  const ids = [localId, ...objects.map((member) => member.localId)];
  if (new Set(ids).size !== ids.length) schemaFailure("template.objects", "包内局部 ID 必须唯一。\n");
  const memberIds = new Set(objects.map((member) => member.localId));
  for (const member of objects) {
    for (const link of member.links) {
      if (!memberIds.has(link.targetLocalId)) {
        schemaFailure("template.objects.links.targetLocalId", "链接目标不存在。\n");
      }
    }
  }
  return {
    schemaVersion,
    localId,
    displayName: normalizedString(input.displayName, "template.displayName", 128),
    pivot: vector3(input.pivot, "template.pivot"),
    objects,
  };
}

export function normalizeUgcpTemplate(value: unknown): UgcpTemplateObject {
  return normalizeTemplate(value, UGCP_TEMPLATE_SCHEMA_VERSION);
}

function normalizeStringList(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) schemaFailure(path, "必须是数组。\n");
  const result = value.map((item, index) => portableId(item, `${path}[${index}]`)).sort();
  if (new Set(result).size !== result.length) schemaFailure(path, "不能包含重复项。\n");
  return result;
}

function normalizeIntegerList(value: unknown, path: string): number[] {
  if (!Array.isArray(value)) schemaFailure(path, "必须是数组。\n");
  const result = value.map((item, index) => integer(item, `${path}[${index}]`)).sort((left, right) => left - right);
  if (new Set(result).size !== result.length) schemaFailure(path, "不能包含重复项。\n");
  return result;
}

function dependencyKey(dependency: UgcpParameterSchemaDependency): string {
  return `${dependency.schemaId}\0${dependency.schemaVersion.toString().padStart(5, "0")}`;
}

export function normalizeUgcpDependencies(value: unknown): UgcpNativeDependencies {
  const input = record(value, "dependencies");
  exactKeys(input, "dependencies", [
    "schemaVersion",
    "nativeProfile",
    "itemIds",
    "actorClassIds",
    "parameterSchemas",
    "linkFeatureIds",
    "requiredFeatureIds",
  ]);
  if (input.schemaVersion !== UGCP_DEPENDENCY_SCHEMA_VERSION) {
    schemaFailure("dependencies.schemaVersion", "只支持版本 1。\n");
  }
  const nativeProfileInput = record(input.nativeProfile, "dependencies.nativeProfile");
  exactKeys(nativeProfileInput, "dependencies.nativeProfile", ["profileId", "dataFileVersion", "gameMode"]);
  if (!Array.isArray(input.parameterSchemas)) schemaFailure("dependencies.parameterSchemas", "必须是数组。\n");
  const parameterSchemas = input.parameterSchemas.map((value, index) => {
    const dependency = record(value, `dependencies.parameterSchemas[${index}]`);
    exactKeys(dependency, `dependencies.parameterSchemas[${index}]`, ["schemaId", "schemaVersion"]);
    return {
      schemaId: portableId(dependency.schemaId, `dependencies.parameterSchemas[${index}].schemaId`),
      schemaVersion: integer(dependency.schemaVersion, `dependencies.parameterSchemas[${index}].schemaVersion`, 1, 65_535),
    };
  }).sort((left, right) => lexicalCompare(dependencyKey(left), dependencyKey(right)));
  const parameterKeys = parameterSchemas.map(dependencyKey);
  if (new Set(parameterKeys).size !== parameterKeys.length) {
    schemaFailure("dependencies.parameterSchemas", "不能包含重复项。\n");
  }
  return {
    schemaVersion: UGCP_DEPENDENCY_SCHEMA_VERSION,
    nativeProfile: {
      profileId: portableId(nativeProfileInput.profileId, "dependencies.nativeProfile.profileId"),
      dataFileVersion: integer(nativeProfileInput.dataFileVersion, "dependencies.nativeProfile.dataFileVersion", 1, 65_535),
      gameMode: integer(nativeProfileInput.gameMode, "dependencies.nativeProfile.gameMode", 0, 65_535),
    },
    itemIds: normalizeIntegerList(input.itemIds, "dependencies.itemIds"),
    actorClassIds: normalizeStringList(input.actorClassIds, "dependencies.actorClassIds"),
    parameterSchemas,
    linkFeatureIds: normalizeStringList(input.linkFeatureIds, "dependencies.linkFeatureIds"),
    requiredFeatureIds: normalizeStringList(input.requiredFeatureIds, "dependencies.requiredFeatureIds"),
  };
}

function assertActorStateDependencyVersion(
  dependencies: UgcpNativeDependencies,
  schemaVersion: SupportedUgcpSchema,
): void {
  for (const dependency of dependencies.parameterSchemas) {
    if (dependency.schemaId === ACTOR_STATE_SCHEMA_ID && dependency.schemaVersion !== schemaVersion) {
      schemaFailure("dependencies.parameterSchemas", `Actor 状态依赖必须与 UGCP schema ${schemaVersion} 一致。\n`);
    }
  }
}

function assertDeclaredDependencies(
  template: Pick<UgcpTemplateObject, "objects">,
  dependencies: UgcpNativeDependencies,
): void {
  const itemIds = new Set(dependencies.itemIds);
  const actorClasses = new Set(dependencies.actorClassIds);
  const parameterSchemas = new Set(dependencies.parameterSchemas.map(dependencyKey));
  const linkFeatures = new Set(dependencies.linkFeatureIds);
  for (const member of template.objects) {
    if (member.native.itemId !== undefined && !itemIds.has(member.native.itemId)) {
      throw new UgcpError("UNDECLARED_DEPENDENCY", "TemplateObject 使用了未声明的 stable itemId。\n");
    }
    if (member.native.actorClassId !== undefined && !actorClasses.has(member.native.actorClassId)) {
      throw new UgcpError("UNDECLARED_DEPENDENCY", "TemplateObject 使用了未声明的 stable actorClassId。\n");
    }
    for (const parameter of member.parameters) {
      if (!parameterSchemas.has(dependencyKey(parameter))) {
        throw new UgcpError("UNDECLARED_DEPENDENCY", "TemplateObject 使用了未声明的参数 schema。\n");
      }
    }
    for (const link of member.links) {
      if (!linkFeatures.has(link.featureId)) {
        throw new UgcpError("UNDECLARED_DEPENDENCY", "TemplateObject 使用了未声明的 link feature。\n");
      }
    }
  }
}

function assertSupportedDependencies(dependencies: UgcpNativeDependencies, policy: UgcpDependencyPolicy): void {
  const profile = policy.nativeProfiles.find((candidate) =>
    candidate.profileId === dependencies.nativeProfile.profileId
    && candidate.dataFileVersion === dependencies.nativeProfile.dataFileVersion
    && candidate.gameModes.includes(dependencies.nativeProfile.gameMode));
  if (!profile) throw new UgcpError("UNKNOWN_DEPENDENCY", "目标项目不支持 UGCP 要求的 native profile/file version/game mode。\n");

  const requireKnown = <T>(required: readonly T[], known: readonly T[], label: string): void => {
    const knownSet = new Set(known);
    if (required.some((value) => !knownSet.has(value))) {
      throw new UgcpError("UNKNOWN_DEPENDENCY", `目标项目不支持 UGCP 要求的 ${label}。`);
    }
  };
  requireKnown(dependencies.itemIds, policy.itemIds, "stable itemId");
  requireKnown(dependencies.actorClassIds, policy.actorClassIds, "stable actorClassId");
  requireKnown(dependencies.linkFeatureIds, policy.linkFeatureIds, "link feature");
  requireKnown(dependencies.requiredFeatureIds, policy.featureIds, "required feature");

  const knownSchemas = new Set(policy.parameterSchemas.map(dependencyKey));
  if (dependencies.parameterSchemas.some((dependency) => !knownSchemas.has(dependencyKey(dependency)))) {
    throw new UgcpError("UNKNOWN_DEPENDENCY", "目标项目不支持 UGCP 要求的参数 schema/version。\n");
  }
}

function normalizeExporter(
  value: unknown,
  path: string,
  schemaVersion: SupportedUgcpSchema,
): UgcpExporterIdentity {
  const input = record(value, path);
  exactKeys(input, path, ["productVersion", "packageVersion", "ugcpSchemaVersion"], ["commit"]);
  if (input.ugcpSchemaVersion !== schemaVersion) {
    schemaFailure(`${path}.ugcpSchemaVersion`, `必须为独立 UGCP schema ${schemaVersion}。\n`);
  }
  return {
    productVersion: normalizedString(input.productVersion, `${path}.productVersion`, 64),
    packageVersion: normalizedString(input.packageVersion, `${path}.packageVersion`, 64),
    ugcpSchemaVersion: schemaVersion,
    ...(Object.hasOwn(input, "commit") ? { commit: portableId(input.commit, `${path}.commit`) } : {}),
  };
}

function normalizeProvenance(
  value: unknown,
  path = "manifest.provenance",
  schemaVersion: SupportedUgcpSchema = UGCP_SCHEMA_VERSION,
): UgcpProvenance {
  const input = record(value, path);
  exactKeys(input, path, [
    "originProjectId",
    "originDefinitionId",
    "sourceContentRevision",
    "exportedAt",
    "exporter",
  ], ["parentPackageId", "parentCanonicalDigest"]);
  const hasParentId = Object.hasOwn(input, "parentPackageId");
  const hasParentDigest = Object.hasOwn(input, "parentCanonicalDigest");
  if (hasParentId !== hasParentDigest) schemaFailure(path, "parentPackageId 与 parentCanonicalDigest 必须同时出现。\n");
  const exportedAt = normalizedString(input.exportedAt, `${path}.exportedAt`, 64);
  const parsedTime = Date.parse(exportedAt);
  if (!Number.isFinite(parsedTime)) schemaFailure(`${path}.exportedAt`, "必须是有效的时间戳。\n");
  return {
    originProjectId: portableId(input.originProjectId, `${path}.originProjectId`),
    originDefinitionId: portableId(input.originDefinitionId, `${path}.originDefinitionId`),
    sourceContentRevision: integer(input.sourceContentRevision, `${path}.sourceContentRevision`),
    ...(hasParentId ? {
      parentPackageId: portableId(input.parentPackageId, `${path}.parentPackageId`),
      parentCanonicalDigest: digest(input.parentCanonicalDigest, `${path}.parentCanonicalDigest`),
    } : {}),
    exportedAt: new Date(parsedTime).toISOString(),
    exporter: normalizeExporter(input.exporter, `${path}.exporter`, schemaVersion),
  };
}

function normalizeManifestEntry(value: unknown, path: string): UgcpManifestEntry {
  const input = record(value, path);
  exactKeys(input, path, ["path", "byteLength", "sha256"]);
  return {
    path: normalizedString(input.path, `${path}.path`, 160),
    byteLength: integer(input.byteLength, `${path}.byteLength`, 0, 16 * 1024 * 1024),
    sha256: digest(input.sha256, `${path}.sha256`),
  };
}

function normalizeManifest<V extends SupportedUgcpSchema>(value: unknown, schemaVersion: V): VersionedManifest<V> {
  const input = record(value, "manifest");
  exactKeys(input, "manifest", [
    "format",
    "schemaVersion",
    "packageId",
    "definitionLineageId",
    "rootTemplateObjectId",
    "canonicalTemplateDigest",
    "provenance",
    "entries",
  ]);
  if (input.format !== UGCP_FORMAT) schemaFailure("manifest.format", `必须为 ${UGCP_FORMAT}。`);
  if (input.schemaVersion !== schemaVersion) schemaFailure("manifest.schemaVersion", `必须为独立 UGCP schema ${schemaVersion}。\n`);
  if (!Array.isArray(input.entries)) schemaFailure("manifest.entries", "必须是数组。\n");
  const entries = input.entries.map((entry, index) => normalizeManifestEntry(entry, `manifest.entries[${index}]`));
  entries.sort((left, right) => lexicalCompare(left.path, right.path));
  const paths = entries.map((entry) => entry.path.toLowerCase());
  if (new Set(paths).size !== paths.length) schemaFailure("manifest.entries", "包含重复或大小写冲突的路径。\n");
  return {
    format: UGCP_FORMAT,
    schemaVersion,
    packageId: portableId(input.packageId, "manifest.packageId"),
    definitionLineageId: portableId(input.definitionLineageId, "manifest.definitionLineageId"),
    rootTemplateObjectId: portableId(input.rootTemplateObjectId, "manifest.rootTemplateObjectId"),
    canonicalTemplateDigest: digest(input.canonicalTemplateDigest, "manifest.canonicalTemplateDigest"),
    provenance: normalizeProvenance(input.provenance, "manifest.provenance", schemaVersion),
    entries,
  };
}

function validateJsonBudget(value: unknown): void {
  let nodes = 0;
  const visit = (current: unknown, depth: number): void => {
    nodes += 1;
    if (nodes > MAX_JSON_NODES) {
      throw new UgcpError("INVALID_JSON", "UGCP JSON 超过节点配额。\n");
    }
    if (depth > MAX_JSON_DEPTH) {
      throw new UgcpError("INVALID_JSON", "UGCP JSON 超过结构深度配额。\n");
    }
    if (typeof current === "string" && current.length > MAX_JSON_STRING) {
      throw new UgcpError("INVALID_JSON", "UGCP JSON 包含过长字符串。\n");
    }
    if (Array.isArray(current)) {
      for (const item of current) visit(item, depth + 1);
    } else if (isRecord(current)) {
      for (const [key, item] of Object.entries(current)) {
        if (key.length > 128) throw new UgcpError("INVALID_JSON", "UGCP JSON 包含过长键名。\n");
        visit(item, depth + 1);
      }
    }
  };
  visit(value, 0);
}

function parseJson(bytes: Uint8Array, path: string, maximum: number): unknown {
  if (bytes.byteLength > maximum) throw new UgcpError("ARCHIVE_LIMIT", `${path} 超过大小配额。`);
  let value: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    value = JSON.parse(text);
  } catch {
    throw new UgcpError("INVALID_JSON", `${path} 不是有效的 UTF-8 JSON。`);
  }
  validateJsonBudget(value);
  return value;
}

function canonicalValue(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) schemaFailure("canonical", "不能包含非有限数值。\n");
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalValue).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalValue(value[key])}`).join(",")}}`;
  }
  return schemaFailure("canonical", "包含不能序列化的值。\n");
}

/** Canonical content excludes manifest/provenance/export time and preview. */
export function canonicalUgcpBytes(
  template: UgcpTemplateObject,
  dependencies: UgcpNativeDependencies,
): Uint8Array {
  return canonicalContentsBytes(template, dependencies);
}

function canonicalContentsBytes(
  template: VersionedTemplate<SupportedUgcpSchema>,
  dependencies: UgcpNativeDependencies,
): Uint8Array {
  return strToU8(canonicalValue({ dependencies, template }));
}

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function bytesDigest(bytes: Uint8Array): Promise<string> {
  return sha256Hex(arrayBuffer(bytes));
}

interface WebpInfo {
  readonly width: number;
  readonly height: number;
  readonly animated: boolean;
}

function inspectWebp(bytes: Uint8Array): WebpInfo | null {
  if (bytes.byteLength < 20) return null;
  const text = (offset: number, length: number): string =>
    String.fromCharCode(...bytes.subarray(offset, offset + length));
  if (text(0, 4) !== "RIFF" || text(8, 4) !== "WEBP") return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const declared = view.getUint32(4, true) + 8;
  if (declared !== bytes.byteLength || !Number.isSafeInteger(declared)) return null;

  const chunks: Array<{ type: string; offset: number; size: number }> = [];
  let at = 12;
  while (at < bytes.byteLength) {
    if (at + 8 > bytes.byteLength) return null;
    const size = view.getUint32(at + 4, true);
    const offset = at + 8;
    const end = offset + size;
    const paddedEnd = end + (size & 1);
    if (!Number.isSafeInteger(paddedEnd) || paddedEnd > bytes.byteLength) return null;
    chunks.push({ type: text(at, 4), offset, size });
    at = paddedEnd;
  }
  if (at !== bytes.byteLength || chunks.length === 0) return null;

  const first = chunks[0];
  const hasAnimationChunk = chunks.some((chunk) => chunk.type === "ANIM" || chunk.type === "ANMF");
  if (first.type === "VP8X") {
    if (first.size !== 10
      || (bytes[first.offset] & 0xc1) !== 0
      || bytes[first.offset + 1] !== 0
      || bytes[first.offset + 2] !== 0
      || bytes[first.offset + 3] !== 0) return null;
    const width = 1 + bytes[first.offset + 4] + (bytes[first.offset + 5] << 8) + (bytes[first.offset + 6] << 16);
    const height = 1 + bytes[first.offset + 7] + (bytes[first.offset + 8] << 8) + (bytes[first.offset + 9] << 16);
    return { width, height, animated: (bytes[first.offset] & 0x02) !== 0 || hasAnimationChunk };
  }
  if (first.type === "VP8 ") {
    if (first.size < 10
      || bytes[first.offset + 3] !== 0x9d
      || bytes[first.offset + 4] !== 0x01
      || bytes[first.offset + 5] !== 0x2a) return null;
    const width = view.getUint16(first.offset + 6, true) & 0x3fff;
    const height = view.getUint16(first.offset + 8, true) & 0x3fff;
    return width === 0 || height === 0 ? null : { width, height, animated: hasAnimationChunk };
  }
  if (first.type === "VP8L") {
    if (first.size < 5 || bytes[first.offset] !== 0x2f || (bytes[first.offset + 4] & 0xf0) !== 0) return null;
    const firstDimensionByte = bytes[first.offset + 1];
    const sharedDimensionByte = bytes[first.offset + 2];
    const thirdDimensionByte = bytes[first.offset + 3];
    const fourthDimensionByte = bytes[first.offset + 4];
    const width = 1 + firstDimensionByte + ((sharedDimensionByte & 0x3f) << 8);
    const height = 1
      + (sharedDimensionByte >> 6)
      + (thirdDimensionByte << 2)
      + ((fourthDimensionByte & 0x0f) << 10);
    return { width, height, animated: hasAnimationChunk };
  }
  return null;
}

function validatePreview(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength > MAX_PREVIEW_BYTES) throw new UgcpError("ARCHIVE_LIMIT", "UGCP WebP 预览超过 1 MiB。\n");
  const info = inspectWebp(bytes);
  if (!info) {
    throw new UgcpError("ACTIVE_CONTENT", "UGCP V2 预览必须是内嵌静态 WebP，禁止 SVG/HTML/JS/WASM 或外部 URL。\n");
  }
  if (info.animated) {
    throw new UgcpError("ACTIVE_CONTENT", "UGCP V2 预览必须是静态 WebP，禁止动画帧。\n");
  }
  if (info.width > MAX_UGCP_PREVIEW_DIMENSION
    || info.height > MAX_UGCP_PREVIEW_DIMENSION
    || info.width * info.height > MAX_UGCP_PREVIEW_PIXELS) {
    throw new UgcpError(
      "ARCHIVE_LIMIT",
      `UGCP WebP 预览超过 ${MAX_UGCP_PREVIEW_DIMENSION} px 单边或 ${MAX_UGCP_PREVIEW_PIXELS} 总像素配额。`,
    );
  }
  return bytes.slice();
}

function assertKnownArchivePaths(paths: readonly string[]): void {
  const allowed = new Set<string>([UGCP_MANIFEST_PATH, UGCP_TEMPLATE_PATH, UGCP_DEPENDENCIES_PATH, UGCP_PREVIEW_PATH]);
  for (const path of paths) {
    if (path.startsWith("assets/") || /(?:^|\/)(?:base\.data|[^/]+\.(?:data|pak|uasset|uexp|ubulk))$/i.test(path)) {
      throw new UgcpError("FORBIDDEN_RESOURCE", "UGCP V2 禁止 authoritative assets、NativeBaseline 和游戏资源。\n");
    }
    if (/\.(?:svg|html?|m?js|wasm)$/i.test(path)) {
      throw new UgcpError("ACTIVE_CONTENT", "UGCP V2 禁止主动内容条目。\n");
    }
    if (!allowed.has(path)) throw new UgcpError("UNEXPECTED_ENTRY", "UGCP V2 包含未声明的物理条目。\n");
  }
  for (const required of [UGCP_MANIFEST_PATH, UGCP_TEMPLATE_PATH, UGCP_DEPENDENCIES_PATH]) {
    if (!paths.includes(required)) throw new UgcpError("MISSING_ENTRY", `UGCP 缺少 ${required}。`);
  }
}

function normalizeExportSource(source: UgcpExportSource): {
  packageId: string;
  definitionLineageId: string;
  provenance: UgcpProvenance;
  template: UgcpTemplateObject;
  dependencies: UgcpNativeDependencies;
  previewWebp?: Uint8Array;
} {
  const packageId = portableId(source.packageId, "source.packageId");
  const definitionLineageId = portableId(source.definitionLineageId, "source.definitionLineageId");
  const provenance = normalizeProvenance(source.provenance, "source.provenance");
  const template = normalizeUgcpTemplate(source.template);
  const dependencies = normalizeUgcpDependencies(source.dependencies);
  assertActorStateDependencyVersion(dependencies, UGCP_SCHEMA_VERSION);
  assertDeclaredDependencies(template, dependencies);
  return {
    packageId,
    definitionLineageId,
    provenance,
    template,
    dependencies,
    ...(source.previewWebp === undefined ? {} : { previewWebp: validatePreview(source.previewWebp) }),
  };
}

// 中文：生成确定性 ZIP 并封装进 .data 信封。
/** Create a deterministic ZIP and seal it in the native `.data` envelope. */
export async function encodeUgcp(source: UgcpExportSource): Promise<Uint8Array> {
  const normalized = normalizeExportSource(source);
  const templateBytes = strToU8(canonicalValue(normalized.template));
  const dependencyBytes = strToU8(canonicalValue(normalized.dependencies));
  const canonicalBytes = canonicalUgcpBytes(normalized.template, normalized.dependencies);
  const canonicalTemplateDigest = await bytesDigest(canonicalBytes);

  const payloads: Record<string, Uint8Array> = {
    [UGCP_TEMPLATE_PATH]: templateBytes,
    [UGCP_DEPENDENCIES_PATH]: dependencyBytes,
    ...(normalized.previewWebp === undefined ? {} : { [UGCP_PREVIEW_PATH]: normalized.previewWebp }),
  };
  const entries = await Promise.all(Object.entries(payloads).map(async ([path, bytes]): Promise<UgcpManifestEntry> => ({
    path,
    byteLength: bytes.byteLength,
    sha256: await bytesDigest(bytes),
  })));
  entries.sort((left, right) => lexicalCompare(left.path, right.path));
  const manifest: UgcpManifest = {
    format: UGCP_FORMAT,
    schemaVersion: UGCP_SCHEMA_VERSION,
    packageId: normalized.packageId,
    definitionLineageId: normalized.definitionLineageId,
    rootTemplateObjectId: normalized.template.localId,
    canonicalTemplateDigest,
    provenance: normalized.provenance,
    entries,
  };
  const files = {
    [UGCP_MANIFEST_PATH]: strToU8(canonicalValue(manifest)),
    ...payloads,
  };
  const zip = zipSync(files, { level: 6, mtime: FIXED_ZIP_TIME });
  if (encryptedContainerByteLength(zip.byteLength) > MAX_UGCP_COMPRESSED_BYTES) {
    throw new UgcpError("ARCHIVE_LIMIT", "UGCP 加密文件超过压缩包字节上限。\n");
  }
  try {
    return await sealEncryptedContainer("ugcp", zip);
  } catch {
    throw new UgcpError("INVALID_ENVELOPE", "UGCP 外层 .data 加密失败。\n");
  }
}

function unzipBounded(archive: Uint8Array, entries: readonly { path: string; expandedSize: number }[]): Record<string, Uint8Array> {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(archive);
  } catch (error) {
    if (error instanceof UgcpError) throw error;
    throw new UgcpError("INVALID_ARCHIVE", "UGCP ZIP 无法解压。\n");
  }
  if (Object.keys(files).length !== entries.length) throw new UgcpError("INVALID_ARCHIVE", "UGCP 解压结果与中央目录不一致。\n");
  for (const entry of entries) {
    const bytes = files[entry.path];
    if (!bytes || bytes.byteLength !== entry.expandedSize) {
      throw new UgcpError("INVALID_ARCHIVE", "UGCP 条目实际大小与中央目录不一致。\n");
    }
  }
  return files;
}

async function migrateVerifiedV1(
  manifest: VersionedManifest<SupportedUgcpSchema>,
  legacyTemplate: VersionedTemplate<SupportedUgcpSchema>,
  legacyDependencies: UgcpNativeDependencies,
  sourceCanonicalDigest: string,
  packageDigest: string,
  previewWebp: Uint8Array | undefined,
): Promise<DecodedUgcpPackage> {
  let convertedActorColors = 0;
  const objects = legacyTemplate.objects.map((member) => ({
    ...member,
    parameters: member.parameters.map((parameter): UgcpTypedParameter => {
      if (parameter.schemaId !== ACTOR_STATE_SCHEMA_ID || parameter.schemaVersion !== 1) return parameter;
      if (parameter.key !== "color") return { ...parameter, schemaVersion: 2 };
      const color = parameter.value;
      if (color.type !== "color" || color.value[3] !== 1) {
        schemaFailure(`template.objects.${member.localId}.parameters.color`, "V1 Actor 染色必须是不透明的 RGB8 归一化颜色。\n");
      }
      // The old exporter already divided RGB8 by 255; do not divide it twice.
      const channels = color.value.slice(0, 3).map((value) => {
        const byte = Math.round(value * 255);
        if (Math.abs(value * 255 - byte) > 1e-7) {
          schemaFailure(`template.objects.${member.localId}.parameters.color`, "V1 Actor 染色无法无损还原 RGB8。\n");
        }
        return Math.fround(byte / 255);
      });
      convertedActorColors += 1;
      return {
        ...parameter,
        schemaVersion: 2,
        value: { type: "color", value: [channels[0], channels[1], channels[2], 1] },
      };
    }),
  }));
  const template = normalizeUgcpTemplate({
    ...legacyTemplate, schemaVersion: UGCP_TEMPLATE_SCHEMA_VERSION, objects,
  });
  const schemas = new Map<string, UgcpParameterSchemaDependency>();
  for (const dependency of legacyDependencies.parameterSchemas) {
    const upgraded = dependency.schemaId === ACTOR_STATE_SCHEMA_ID && dependency.schemaVersion === 1
      ? { ...dependency, schemaVersion: 2 } : dependency;
    schemas.set(dependencyKey(upgraded), upgraded);
  }
  const dependencies = normalizeUgcpDependencies({
    ...legacyDependencies, parameterSchemas: [...schemas.values()],
  });
  assertActorStateDependencyVersion(dependencies, UGCP_SCHEMA_VERSION);
  assertDeclaredDependencies(template, dependencies);

  const templateBytes = strToU8(canonicalValue(template));
  const dependencyBytes = strToU8(canonicalValue(dependencies));
  if (templateBytes.byteLength > MAX_TEMPLATE_BYTES || dependencyBytes.byteLength > MAX_DEPENDENCIES_BYTES) {
    throw new UgcpError("ARCHIVE_LIMIT", "UGCP 升级后的内容超过当前格式大小配额。\n");
  }
  const canonicalBytes = canonicalUgcpBytes(template, dependencies);
  const canonicalDigest = await bytesDigest(canonicalBytes);
  const payloads = {
    [UGCP_TEMPLATE_PATH]: templateBytes,
    [UGCP_DEPENDENCIES_PATH]: dependencyBytes,
    ...(previewWebp === undefined ? {} : { [UGCP_PREVIEW_PATH]: previewWebp }),
  };
  const entries = await Promise.all(Object.entries(payloads).map(async ([path, bytes]): Promise<UgcpManifestEntry> => ({
    path, byteLength: bytes.byteLength, sha256: await bytesDigest(bytes),
  })));
  entries.sort((left, right) => lexicalCompare(left.path, right.path));
  return {
    manifest: {
      ...manifest, schemaVersion: UGCP_SCHEMA_VERSION, canonicalTemplateDigest: canonicalDigest, entries,
    },
    template,
    dependencies,
    ...(previewWebp === undefined ? {} : { previewWebp }),
    canonicalBytes,
    canonicalDigest,
    // Immutable package identity still refers to the validated input envelope.
    packageDigest,
    migration: {
      sourceSchemaVersion: 1,
      targetSchemaVersion: UGCP_SCHEMA_VERSION,
      sourceCanonicalDigest,
      sourcePackageDigest: packageDigest,
      convertedActorColors,
    },
  };
}

/** Fully validate every byte and reference without binding it to one project. */
async function decodeUgcpPackage(archive: Uint8Array): Promise<DecodedUgcpPackage> {
  if (archive.byteLength > MAX_UGCP_COMPRESSED_BYTES) {
    throw new UgcpError("ARCHIVE_LIMIT", "UGCP 文件超过压缩包字节上限。\n");
  }
  const packageDigest = await bytesDigest(archive);
  let zipBytes: Uint8Array<ArrayBuffer>;
  try {
    zipBytes = (await openEncryptedContainer("ugcp", archive)).archive;
  } catch {
    throw new UgcpError("INVALID_ENVELOPE", "UGCP 外层 .data 封装无效或已损坏。\n");
  }
  const inspected = inspectUgcpArchive(zipBytes);
  const paths = inspected.map((entry) => entry.path);
  assertKnownArchivePaths(paths);
  const files = unzipBounded(zipBytes, inspected);

  const manifestJson = record(parseJson(files[UGCP_MANIFEST_PATH], UGCP_MANIFEST_PATH, MAX_MANIFEST_BYTES), "manifest");
  const schemaVersion = manifestJson.schemaVersion;
  if (schemaVersion !== 1 && schemaVersion !== UGCP_SCHEMA_VERSION) {
    schemaFailure("manifest.schemaVersion", "只支持独立 UGCP schema 1 和 2。\n");
  }
  const manifest = normalizeManifest(manifestJson, schemaVersion);
  const actualPayloadPaths = paths.filter((path) => path !== UGCP_MANIFEST_PATH).sort();
  const declaredPaths = manifest.entries.map((entry) => entry.path).sort();
  if (actualPayloadPaths.length !== declaredPaths.length
    || actualPayloadPaths.some((path, index) => path !== declaredPaths[index])) {
    throw new UgcpError("MISSING_ENTRY", "UGCP manifest 条目索引与物理条目不一致。\n");
  }
  for (const entry of manifest.entries) {
    const bytes = files[entry.path];
    if (!bytes || bytes.byteLength !== entry.byteLength || await bytesDigest(bytes) !== entry.sha256) {
      throw new UgcpError("DIGEST_MISMATCH", "UGCP 条目大小或摘要不一致，文件可能损坏或条目错配。\n");
    }
  }

  const template = normalizeTemplate(
    parseJson(files[UGCP_TEMPLATE_PATH], UGCP_TEMPLATE_PATH, MAX_TEMPLATE_BYTES),
    schemaVersion,
  );
  const dependencies = normalizeUgcpDependencies(parseJson(
    files[UGCP_DEPENDENCIES_PATH],
    UGCP_DEPENDENCIES_PATH,
    MAX_DEPENDENCIES_BYTES,
  ));
  assertActorStateDependencyVersion(dependencies, schemaVersion);
  if (manifest.rootTemplateObjectId !== template.localId) {
    throw new UgcpError("INVALID_SCHEMA", "manifest.rootTemplateObjectId 与 TemplateObject 不一致。\n");
  }
  assertDeclaredDependencies(template, dependencies);

  const canonicalBytes = canonicalContentsBytes(template, dependencies);
  const canonicalDigest = await bytesDigest(canonicalBytes);
  if (canonicalDigest !== manifest.canonicalTemplateDigest) {
    throw new UgcpError("DIGEST_MISMATCH", "UGCP canonical digest 不一致，文件可能损坏或内容索引错配。\n");
  }

  const preview = files[UGCP_PREVIEW_PATH];
  const previewWebp = preview === undefined ? undefined : validatePreview(preview);
  if (schemaVersion === 1) {
    return migrateVerifiedV1(manifest, template, dependencies, canonicalDigest, packageDigest, previewWebp);
  }
  return {
    manifest: { ...manifest, schemaVersion: UGCP_SCHEMA_VERSION },
    template: { ...template, schemaVersion: UGCP_TEMPLATE_SCHEMA_VERSION },
    dependencies,
    ...(previewWebp === undefined ? {} : { previewWebp }),
    canonicalBytes,
    canonicalDigest,
    packageDigest,
  };
}

// 中文：单独解码用的入口，不向已打开工程确认依赖。
/**
 * Decode a package for an isolated viewer/editor.
 *
 * This still validates the archive, schema, declared dependencies and every
 * digest. It deliberately does not ask a currently-open project to approve
 * those dependencies, because a standalone draft has no target project.
 */
export async function decodeUgcpStandalone(archive: Uint8Array): Promise<DecodedUgcpPackage> {
  return decodeUgcpPackage(archive);
}

// 中文：返回可导入数据前先完整校验字节与依赖声明。
/** Fully validate every byte and dependency before returning importable data. */
export async function decodeUgcp(
  archive: Uint8Array,
  dependencyPolicy: UgcpDependencyPolicy,
): Promise<DecodedUgcpPackage> {
  const decoded = await decodeUgcpPackage(archive);
  assertSupportedDependencies(decoded.dependencies, dependencyPolicy);
  return decoded;
}
