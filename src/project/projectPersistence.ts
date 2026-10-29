// 中文：工程持久化——快照/恢复为 CUGC 载荷，包含 Actor 分块与预制件。
import { strToU8 } from "fflate";
import type { MapLinks } from "../api/contracts";
import type { ActorEditSpec, ActorSpec, EditPlan, TransformSpec } from "../data/compileInWorker";
import type { EditorTransform } from "../editor/actors";
import {
  ACTOR_CHUNK_BINARY_VERSION,
  ActorChunkCodecError,
  decodeActorChunk,
  encodeActorChunk,
} from "./actorChunkCodec";
import { isBase64Bytes } from "./base64";
import {
  CUGC_BASE_REQUIRED_FEATURES,
  CUGC_PREFAB_UGCP_METADATA_FEATURE,
  DEFAULT_CUGC_LIMITS,
  type CugcCreatedBy,
  type CugcJsonObject,
  type CugcOptionalEntry,
  type CugcProjectPayload,
  type CugcReadOnlyReason,
  type DecodedCugcProject,
} from "./cugc";
import {
  ProjectDomainError,
  ProjectModel,
  type ActorRecord,
  type ActorTransformCapabilities,
  type AuthorTransform,
  type IdFactory,
  type NativeBaselineDescriptor as ProjectNativeBaselineDescriptor,
  type PrefabDefinition,
  type PrefabInstance,
  type PrefabUgcpExchangeMetadata,
  type Project,
  type ProjectLink,
  type ProjectSettings,
  type ProjectSnapshot,
  type SceneObject,
} from "./model";
import { OpaqueNativeBaseline, type NativeBaselineDescriptor } from "./nativeBaseline";
import {
  UGCP_SCHEMA_VERSION,
  type UgcpExporterIdentity,
  type UgcpPackageReceipt,
  type UgcpProvenance,
} from "./ugcpTypes";
import { CUGC_SCHEMA_VERSION, LEGACY_CUGC_SCHEMA_VERSION } from "./versionRegistry";
import { encodeCugc } from "./cugc";
import { isLinearRgb, linearRgb } from "../editor/linearColor";

export const PROJECT_PERSISTENCE_FORMAT = "calabiyau-project" as const;
export const PROJECT_PERSISTENCE_SCHEMA_VERSION = CUGC_SCHEMA_VERSION;
export const PROJECT_ACTOR_CHUNK_SCHEMA_VERSION = ACTOR_CHUNK_BINARY_VERSION;
export const PROJECT_PREFAB_SCHEMA_VERSION = 2 as const;

export interface ProjectPersistenceLimits {
  readonly maxActors: number;
  readonly maxActorChunks: number;
  readonly maxActorsPerChunk: number;
  readonly maxActorChunkBytes: number;
  readonly maxPrefabDefinitions: number;
  readonly maxPrefabActors: number;
  readonly maxParamsPerActor: number;
  readonly maxEditPlanChain: number;
}

export const DEFAULT_PROJECT_PERSISTENCE_LIMITS: ProjectPersistenceLimits = Object.freeze({
  maxActors: DEFAULT_CUGC_LIMITS.maxActors,
  maxActorChunks: DEFAULT_CUGC_LIMITS.maxActorChunks,
  maxActorsPerChunk: 10_000,
  maxActorChunkBytes: DEFAULT_CUGC_LIMITS.maxJsonEntryBytes,
  maxPrefabDefinitions: 100_000,
  maxPrefabActors: DEFAULT_CUGC_LIMITS.maxActors,
  maxParamsPerActor: 65_536,
  maxEditPlanChain: 1_024,
});

export type ProjectPersistenceErrorCode =
  | "PROJECT_PERSISTENCE_MALFORMED"
  | "PROJECT_PERSISTENCE_SCHEMA_INVALID"
  | "PROJECT_PERSISTENCE_SCHEMA_UNSUPPORTED"
  | "PROJECT_PERSISTENCE_FUTURE_MAJOR"
  | "PROJECT_PERSISTENCE_ACTOR_QUOTA"
  | "PROJECT_PERSISTENCE_ACTOR_COUNT_MISMATCH"
  | "PROJECT_PERSISTENCE_ID_MISMATCH"
  | "PROJECT_PERSISTENCE_BASELINE_MISMATCH"
  | "PROJECT_PERSISTENCE_EDIT_PLAN_INVALID";

// 中文：持久化错误，区分格式损坏、版本不支持与一致性不匹配。
export class ProjectPersistenceError extends Error {
  constructor(
    readonly code: ProjectPersistenceErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ProjectPersistenceError";
  }
}

export interface PersistedActorChunkIndex {
  readonly path: string;
  readonly actorCount: number;
}

export interface ProjectJsonV1 {
  readonly format: typeof PROJECT_PERSISTENCE_FORMAT;
  readonly schemaVersion: typeof PROJECT_PERSISTENCE_SCHEMA_VERSION;
  readonly project: Project;
  readonly nativeBaseline: ProjectNativeBaselineDescriptor;
  readonly actors: {
    readonly actorCount: number;
    readonly chunks: readonly PersistedActorChunkIndex[];
  };
  readonly sceneObjects: readonly SceneObject[];
  readonly prefabInstances: readonly PrefabInstance[];
  readonly links: readonly ProjectLink[];
  readonly prefabDefinitions: {
    readonly path: "prefabs/definitions.json";
    readonly definitionCount: number;
  };
  /** Ordered baseline-to-current plans; every plan targets the preceding materialized snapshot. */
  readonly editPlanChain: readonly EditPlan[];
}

export interface PrefabDefinitionsJsonV1 {
  readonly schemaVersion: typeof PROJECT_PREFAB_SCHEMA_VERSION;
  readonly definitions: readonly PrefabDefinition[];
}

export interface BuildCugcProjectPayloadOptions {
  readonly commitId: string;
  readonly createdBy: CugcCreatedBy;
  /** Frozen cross-layer revision used by both the DTO and the outer CUGC manifest. */
  readonly persistedRevision: number;
  readonly requiredFeatures?: readonly string[];
  /** Passive container entries carried byte-for-byte across ordinary saves. */
  readonly optionalEntries?: readonly CugcOptionalEntry[];
  readonly actorsPerChunk?: number;
  readonly limits?: Partial<ProjectPersistenceLimits>;
}

export type ProjectPersistenceReadOnlyReason = CugcReadOnlyReason | {
  readonly code: "PROJECT_PERSISTENCE_SCHEMA_HIGHER_MINOR";
  readonly schemaVersion: string;
};

export interface ProjectPersistenceRawAccess {
  readonly project: CugcJsonObject;
  readonly actorChunks: CugcProjectPayload["actorChunks"];
  readonly prefabDefinitions?: CugcJsonObject;
  readonly optionalEntries: readonly CugcOptionalEntry[];
}

export interface EditableRestoredProject {
  readonly access: "editable";
  readonly readOnlyReasons: readonly [];
  readonly projectModel: ProjectModel;
  readonly snapshot: ProjectSnapshot;
  readonly editPlanChain: readonly EditPlan[];
  readonly nativeBaseline: OpaqueNativeBaseline;
  readonly raw: ProjectPersistenceRawAccess;
  readonly migration?: ProjectSchemaMigration;
}

export interface ReadOnlyRestoredProject {
  readonly access: "read-only";
  readonly readOnlyReasons: readonly ProjectPersistenceReadOnlyReason[];
  /** Never expose a mutable ProjectModel while the container is read-only. */
  readonly projectModel: null;
  /** Null when the inner project schema itself is a higher minor. */
  readonly snapshot: ProjectSnapshot | null;
  readonly editPlanChain: readonly EditPlan[] | null;
  readonly nativeBaseline: OpaqueNativeBaseline;
  readonly raw: ProjectPersistenceRawAccess;
  readonly migration?: ProjectSchemaMigration;
}

export interface ProjectSchemaMigration {
  readonly fromSchemaVersion: typeof LEGACY_CUGC_SCHEMA_VERSION;
  readonly toSchemaVersion: typeof CUGC_SCHEMA_VERSION;
}

export type RestoredCugcProject = EditableRestoredProject | ReadOnlyRestoredProject;

export interface RestoreProjectPersistenceOptions {
  readonly idFactory?: IdFactory;
  readonly limits?: Partial<ProjectPersistenceLimits>;
}

type JsonRecord = Record<string, unknown>;

function fail(code: ProjectPersistenceErrorCode, message: string, cause?: unknown): never {
  throw new ProjectPersistenceError(code, message, cause === undefined ? undefined : { cause });
}

function limitsWith(overrides?: Partial<ProjectPersistenceLimits>): ProjectPersistenceLimits {
  const limits = Object.freeze({ ...DEFAULT_PROJECT_PERSISTENCE_LIMITS, ...overrides });
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new TypeError(`Invalid project persistence limit ${name}: ${String(value)}.`);
    }
  }
  return limits;
}

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function object(value: unknown, path: string): JsonRecord {
  if (!isRecord(value)) fail("PROJECT_PERSISTENCE_MALFORMED", `${path} must be an object.`);
  return value;
}

function exactKeys(value: JsonRecord, path: string, required: readonly string[], optional: readonly string[] = []): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail("PROJECT_PERSISTENCE_MALFORMED", `${path}.${key} is not a V1 field.`);
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) fail("PROJECT_PERSISTENCE_MALFORMED", `${path}.${key} is required.`);
  }
}

function string(value: unknown, path: string, maximum = 1_024): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum || value.includes("\0")) {
    fail("PROJECT_PERSISTENCE_MALFORMED", `${path} must be a bounded non-empty string.`);
  }
  return value.normalize("NFC");
}

function integer(value: unknown, path: string, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    fail("PROJECT_PERSISTENCE_MALFORMED", `${path} must be a safe integer in range.`);
  }
  return value as number;
}

function finite(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail("PROJECT_PERSISTENCE_MALFORMED", `${path} must be finite.`);
  }
  return Object.is(value, -0) ? 0 : value;
}

function boolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") fail("PROJECT_PERSISTENCE_MALFORMED", `${path} must be boolean.`);
  return value;
}

function vector3(value: unknown, path: string): [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3) {
    fail("PROJECT_PERSISTENCE_MALFORMED", `${path} must contain three numbers.`);
  }
  return [finite(value[0], `${path}[0]`), finite(value[1], `${path}[1]`), finite(value[2], `${path}[2]`)];
}

function numericArray(value: unknown, path: string, maximum: number): number[] {
  if (!Array.isArray(value) || value.length > maximum) {
    fail("PROJECT_PERSISTENCE_MALFORMED", `${path} exceeds its numeric-array quota.`);
  }
  return value.map((item, index) => finite(item, `${path}[${index}]`));
}

function idArray(value: unknown, path: string, allowEmpty = true): string[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    fail("PROJECT_PERSISTENCE_MALFORMED", `${path} must be an array of IDs.`);
  }
  const ids = value.map((item, index) => string(item, `${path}[${index}]`, 256));
  if (new Set(ids).size !== ids.length) fail("PROJECT_PERSISTENCE_ID_MISMATCH", `${path} contains duplicate IDs.`);
  return ids;
}

function parseEditorTransform(value: unknown, path: string): EditorTransform {
  const input = object(value, path);
  if (input.mode === 1) {
    exactKeys(input, path, ["mode", "cell", "rotationIndex"]);
    return { mode: 1, cell: vector3(input.cell, `${path}.cell`), rotationIndex: integer(input.rotationIndex, `${path}.rotationIndex`) };
  }
  if (input.mode === 2) {
    exactKeys(input, path, ["mode", "location", "scale", "rotation"]);
    return {
      mode: 2,
      location: vector3(input.location, `${path}.location`),
      scale: vector3(input.scale, `${path}.scale`),
      rotation: vector3(input.rotation, `${path}.rotation`),
    };
  }
  if (input.mode === 3) {
    exactKeys(input, path, ["mode", "location", "scale"]);
    return { mode: 3, location: vector3(input.location, `${path}.location`), scale: vector3(input.scale, `${path}.scale`) };
  }
  return fail("PROJECT_PERSISTENCE_MALFORMED", `${path}.mode is unsupported.`);
}

function parseCapabilities(value: unknown, path: string): ActorTransformCapabilities {
  const input = object(value, path);
  exactKeys(input, path, ["translate", "rotateAxes", "scale"]);
  if (!Array.isArray(input.rotateAxes) || input.rotateAxes.length !== 3) {
    fail("PROJECT_PERSISTENCE_MALFORMED", `${path}.rotateAxes must contain three booleans.`);
  }
  return {
    translate: boolean(input.translate, `${path}.translate`),
    rotateAxes: [
      boolean(input.rotateAxes[0], `${path}.rotateAxes[0]`),
      boolean(input.rotateAxes[1], `${path}.rotateAxes[1]`),
      boolean(input.rotateAxes[2], `${path}.rotateAxes[2]`),
    ],
    scale: boolean(input.scale, `${path}.scale`),
  };
}

function parseColor(value: unknown, path: string, legacy = false): [number, number, number] | null {
  if (value === null) return null;
  if (legacy) {
    if (!Array.isArray(value) || value.length !== 3) {
      fail("PROJECT_PERSISTENCE_MALFORMED", `${path} must be RGB8 or null.`);
    }
    return [
      Math.fround(integer(value[0], `${path}[0]`, 0, 255) / 255),
      Math.fround(integer(value[1], `${path}[1]`, 0, 255) / 255),
      Math.fround(integer(value[2], `${path}[2]`, 0, 255) / 255),
    ];
  }
  if (!isLinearRgb(value)) fail("PROJECT_PERSISTENCE_MALFORMED", `${path} must be finite float32 RGB or null.`);
  return linearRgb(value);
}

function parseActor(value: unknown, path: string, limits: ProjectPersistenceLimits, legacy = false): ActorRecord {
  const input = object(value, path);
  exactKeys(input, path, ["id", "itemId", "actorId", "transform", "color", "params", "capabilities"], ["nativeId"]);
  return {
    id: string(input.id, `${path}.id`, 256),
    ...(Object.hasOwn(input, "nativeId") ? { nativeId: integer(input.nativeId, `${path}.nativeId`) } : {}),
    itemId: integer(input.itemId, `${path}.itemId`),
    actorId: integer(input.actorId, `${path}.actorId`),
    transform: parseEditorTransform(input.transform, `${path}.transform`),
    color: parseColor(input.color, `${path}.color`, legacy),
    params: numericArray(input.params, `${path}.params`, limits.maxParamsPerActor),
    capabilities: parseCapabilities(input.capabilities, `${path}.capabilities`),
  };
}

function parseAuthorTransform(value: unknown, path: string): AuthorTransform {
  const input = object(value, path);
  exactKeys(input, path, ["translation", "rotation", "scale"]);
  return {
    translation: vector3(input.translation, `${path}.translation`),
    rotation: vector3(input.rotation, `${path}.rotation`),
    scale: vector3(input.scale, `${path}.scale`),
  };
}

function parseLink(value: unknown, path: string): ProjectLink {
  const input = object(value, path);
  exactKeys(input, path, ["kind", "mainActorId", "childActorIds"]);
  const children = idArray(input.childActorIds, `${path}.childActorIds`, false);
  if (input.kind === "pair") {
    if (children.length !== 1) fail("PROJECT_PERSISTENCE_ID_MISMATCH", `${path} pair must have one child.`);
    return { kind: "pair", mainActorId: string(input.mainActorId, `${path}.mainActorId`, 256), childActorIds: [children[0]] };
  }
  if (input.kind === "group") {
    return { kind: "group", mainActorId: string(input.mainActorId, `${path}.mainActorId`, 256), childActorIds: children };
  }
  return fail("PROJECT_PERSISTENCE_MALFORMED", `${path}.kind is unsupported.`);
}

function parseLinks(value: unknown, path: string): ProjectLink[] {
  if (!Array.isArray(value)) fail("PROJECT_PERSISTENCE_MALFORMED", `${path} must be an array.`);
  return value.map((link, index) => parseLink(link, `${path}[${index}]`));
}

function parseSettings(value: unknown, path: string): ProjectSettings {
  const input = object(value, path);
  exactKeys(input, path, ["mapName", "gameMode", "mapSize", "skyLevelNameIndex", "groundNameIndex"]);
  return {
    mapName: string(input.mapName, `${path}.mapName`, 1_024),
    gameMode: integer(input.gameMode, `${path}.gameMode`, 0, 255),
    mapSize: integer(input.mapSize, `${path}.mapSize`),
    skyLevelNameIndex: integer(input.skyLevelNameIndex, `${path}.skyLevelNameIndex`),
    groundNameIndex: integer(input.groundNameIndex, `${path}.groundNameIndex`),
  };
}

function parseProject(value: unknown, path: string): Project {
  const input = object(value, path);
  exactKeys(input, path, ["id", "name", "cugcSchemaVersion", "compatibilityIdentity", "projectSettings", "currentRevision"]);
  const compatibility = object(input.compatibilityIdentity, `${path}.compatibilityIdentity`);
  exactKeys(compatibility, `${path}.compatibilityIdentity`, ["profileId", "profileRevision", "gameBuildId", "dataFileVersion"]);
  return {
    id: string(input.id, `${path}.id`, 256),
    name: string(input.name, `${path}.name`, 1_024),
    cugcSchemaVersion: string(input.cugcSchemaVersion, `${path}.cugcSchemaVersion`, 32),
    compatibilityIdentity: {
      profileId: string(compatibility.profileId, `${path}.compatibilityIdentity.profileId`, 128),
      profileRevision: integer(compatibility.profileRevision, `${path}.compatibilityIdentity.profileRevision`, 1),
      gameBuildId: string(compatibility.gameBuildId, `${path}.compatibilityIdentity.gameBuildId`, 128),
      dataFileVersion: integer(compatibility.dataFileVersion, `${path}.compatibilityIdentity.dataFileVersion`, 1),
    },
    projectSettings: parseSettings(input.projectSettings, `${path}.projectSettings`),
    currentRevision: integer(input.currentRevision, `${path}.currentRevision`),
  };
}

function parseNativeBaseline(value: unknown, path: string): ProjectNativeBaselineDescriptor {
  const input = object(value, path);
  exactKeys(input, path, [
    "source", "path", "profileId", "profileRevision", "gameBuildId", "dataFileVersion", "baseGameMode",
    "byteLength", "sha256", "writerBuildId", "parserBuildId",
  ], ["baseMapSize", "sourceActorCount", "sourceAnchorDigest"]);
  if (!(["generated", "imported", "template"] as const).includes(input.source as never) || input.path !== "native/base.data") {
    fail("PROJECT_PERSISTENCE_MALFORMED", `${path} source/path is invalid.`);
  }
  const sha256 = string(input.sha256, `${path}.sha256`, 64);
  if (!/^[a-f0-9]{64}$/.test(sha256)) fail("PROJECT_PERSISTENCE_MALFORMED", `${path}.sha256 is invalid.`);
  const anchor = Object.hasOwn(input, "sourceAnchorDigest")
    ? string(input.sourceAnchorDigest, `${path}.sourceAnchorDigest`, 64)
    : undefined;
  if (anchor !== undefined && !/^[a-f0-9]{64}$/.test(anchor)) {
    fail("PROJECT_PERSISTENCE_MALFORMED", `${path}.sourceAnchorDigest is invalid.`);
  }
  return {
    source: input.source as ProjectNativeBaselineDescriptor["source"],
    path: "native/base.data",
    profileId: string(input.profileId, `${path}.profileId`, 128),
    profileRevision: integer(input.profileRevision, `${path}.profileRevision`, 1),
    gameBuildId: string(input.gameBuildId, `${path}.gameBuildId`, 128),
    dataFileVersion: integer(input.dataFileVersion, `${path}.dataFileVersion`, 1),
    baseGameMode: integer(input.baseGameMode, `${path}.baseGameMode`, 0, 255),
    ...(Object.hasOwn(input, "baseMapSize") ? { baseMapSize: integer(input.baseMapSize, `${path}.baseMapSize`) } : {}),
    byteLength: integer(input.byteLength, `${path}.byteLength`),
    sha256,
    writerBuildId: string(input.writerBuildId, `${path}.writerBuildId`, 128),
    parserBuildId: string(input.parserBuildId, `${path}.parserBuildId`, 128),
    ...(Object.hasOwn(input, "sourceActorCount")
      ? { sourceActorCount: integer(input.sourceActorCount, `${path}.sourceActorCount`) }
      : {}),
    ...(anchor === undefined ? {} : { sourceAnchorDigest: anchor }),
  };
}

function parseSceneObject(value: unknown, path: string): SceneObject {
  const input = object(value, path);
  exactKeys(input, path, ["id", "name", "memberActorIds", "origin", "transform"]);
  return {
    id: string(input.id, `${path}.id`, 256),
    name: string(input.name, `${path}.name`, 1_024),
    memberActorIds: idArray(input.memberActorIds, `${path}.memberActorIds`, false),
    origin: vector3(input.origin, `${path}.origin`),
    transform: parseAuthorTransform(input.transform, `${path}.transform`),
  };
}

function parsePrefabInstance(value: unknown, path: string): PrefabInstance {
  const input = object(value, path);
  exactKeys(input, path, ["id", "definitionId", "instanceTransform", "status"]);
  if (input.status !== "ready" && input.status !== "broken") {
    fail("PROJECT_PERSISTENCE_MALFORMED", `${path}.status is invalid.`);
  }
  return {
    id: string(input.id, `${path}.id`, 256),
    definitionId: string(input.definitionId, `${path}.definitionId`, 256),
    instanceTransform: parseAuthorTransform(input.instanceTransform, `${path}.instanceTransform`),
    status: input.status,
  };
}

const PORTABLE_UGCP_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;

function portableUgcpId(value: unknown, path: string): string {
  const parsed = string(value, path, 128);
  if (!PORTABLE_UGCP_ID.test(parsed)) {
    fail("PROJECT_PERSISTENCE_MALFORMED", `${path} must be a portable UGCP ID.`);
  }
  return parsed;
}

function sha256Digest(value: unknown, path: string): string {
  const parsed = string(value, path, 64);
  if (!SHA256_HEX.test(parsed)) {
    fail("PROJECT_PERSISTENCE_MALFORMED", `${path} must be a lowercase SHA-256 digest.`);
  }
  return parsed;
}

function parseUgcpExporter(value: unknown, path: string): UgcpExporterIdentity {
  const input = object(value, path);
  exactKeys(input, path, ["productVersion", "packageVersion", "ugcpSchemaVersion"], ["commit"]);
  if (input.ugcpSchemaVersion !== 1 && input.ugcpSchemaVersion !== UGCP_SCHEMA_VERSION) {
    fail("PROJECT_PERSISTENCE_MALFORMED", `${path}.ugcpSchemaVersion is unsupported.`);
  }
  return {
    productVersion: string(input.productVersion, `${path}.productVersion`, 64),
    packageVersion: string(input.packageVersion, `${path}.packageVersion`, 64),
    ugcpSchemaVersion: input.ugcpSchemaVersion,
    ...(Object.hasOwn(input, "commit") ? { commit: portableUgcpId(input.commit, `${path}.commit`) } : {}),
  };
}

function parseUgcpProvenance(value: unknown, path: string): UgcpProvenance {
  const input = object(value, path);
  exactKeys(input, path, [
    "originProjectId",
    "originDefinitionId",
    "sourceContentRevision",
    "exportedAt",
    "exporter",
  ], ["parentPackageId", "parentCanonicalDigest"]);
  const hasParentPackage = Object.hasOwn(input, "parentPackageId");
  const hasParentDigest = Object.hasOwn(input, "parentCanonicalDigest");
  if (hasParentPackage !== hasParentDigest) {
    fail("PROJECT_PERSISTENCE_MALFORMED", `${path} parentPackageId and parentCanonicalDigest must appear together.`);
  }
  const exportedAt = string(input.exportedAt, `${path}.exportedAt`, 64);
  const timestamp = Date.parse(exportedAt);
  if (!Number.isFinite(timestamp)) {
    fail("PROJECT_PERSISTENCE_MALFORMED", `${path}.exportedAt must be a valid timestamp.`);
  }
  return {
    originProjectId: portableUgcpId(input.originProjectId, `${path}.originProjectId`),
    originDefinitionId: portableUgcpId(input.originDefinitionId, `${path}.originDefinitionId`),
    sourceContentRevision: integer(input.sourceContentRevision, `${path}.sourceContentRevision`),
    ...(hasParentPackage ? {
      parentPackageId: portableUgcpId(input.parentPackageId, `${path}.parentPackageId`),
      parentCanonicalDigest: sha256Digest(input.parentCanonicalDigest, `${path}.parentCanonicalDigest`),
    } : {}),
    exportedAt: new Date(timestamp).toISOString(),
    exporter: parseUgcpExporter(input.exporter, `${path}.exporter`),
  };
}

function parseUgcpPackageReceipt(value: unknown, path: string): UgcpPackageReceipt {
  const input = object(value, path);
  exactKeys(input, path, [
    "packageId",
    "packageDigest",
    "canonicalDigest",
    "sourceLineageId",
    "importedLineageId",
    "definitionId",
  ]);
  return {
    packageId: portableUgcpId(input.packageId, `${path}.packageId`),
    packageDigest: sha256Digest(input.packageDigest, `${path}.packageDigest`),
    canonicalDigest: sha256Digest(input.canonicalDigest, `${path}.canonicalDigest`),
    sourceLineageId: portableUgcpId(input.sourceLineageId, `${path}.sourceLineageId`),
    importedLineageId: portableUgcpId(input.importedLineageId, `${path}.importedLineageId`),
    definitionId: string(input.definitionId, `${path}.definitionId`, 256),
  };
}

function parsePrefabUgcpExchange(value: unknown, path: string): PrefabUgcpExchangeMetadata {
  const input = object(value, path);
  exactKeys(input, path, [
    "lineageId",
    "templateRootId",
    "canonicalDigest",
    "canonicalBytesBase64",
    "canonicalContentRevision",
    "provenance",
    "packageReceipts",
  ]);
  const canonicalBytesBase64 = string(
    input.canonicalBytesBase64,
    `${path}.canonicalBytesBase64`,
    DEFAULT_CUGC_LIMITS.maxJsonStringLength,
  );
  if (!isBase64Bytes(canonicalBytesBase64)) {
    fail("PROJECT_PERSISTENCE_MALFORMED", `${path}.canonicalBytesBase64 must contain canonical base64 bytes.`);
  }
  if (!Array.isArray(input.packageReceipts) || input.packageReceipts.length === 0) {
    fail("PROJECT_PERSISTENCE_MALFORMED", `${path}.packageReceipts must be a non-empty array.`);
  }
  return {
    lineageId: portableUgcpId(input.lineageId, `${path}.lineageId`),
    templateRootId: string(input.templateRootId, `${path}.templateRootId`, 256),
    canonicalDigest: sha256Digest(input.canonicalDigest, `${path}.canonicalDigest`),
    canonicalBytesBase64,
    canonicalContentRevision: integer(input.canonicalContentRevision, `${path}.canonicalContentRevision`, 1),
    provenance: parseUgcpProvenance(input.provenance, `${path}.provenance`),
    packageReceipts: input.packageReceipts.map((receipt, index) =>
      parseUgcpPackageReceipt(receipt, `${path}.packageReceipts[${index}]`)),
  };
}

function parsePrefabDefinition(value: unknown, path: string, limits: ProjectPersistenceLimits, legacy = false): PrefabDefinition {
  const input = object(value, path);
  exactKeys(input, path, ["id", "name", "contentRevision", "objectTemplate"], ["exchange"]);
  const template = object(input.objectTemplate, `${path}.objectTemplate`);
  exactKeys(
    template,
    `${path}.objectTemplate`,
    ["name", "memberActorIds", "origin", "actors", "links", "nestedDefinitionIds"],
    ["objects"],
  );
  if (!Array.isArray(template.actors)) fail("PROJECT_PERSISTENCE_MALFORMED", `${path}.objectTemplate.actors must be an array.`);
  const templateObjects = Object.hasOwn(template, "objects")
    ? (() => {
      if (!Array.isArray(template.objects)) {
        fail("PROJECT_PERSISTENCE_MALFORMED", `${path}.objectTemplate.objects must be an array.`);
      }
      return template.objects.map((value, index) => {
        const entryPath = `${path}.objectTemplate.objects[${index}]`;
        const entry = object(value, entryPath);
        exactKeys(entry, entryPath, ["id", "name", "memberActorIds"]);
        return {
          id: string(entry.id, `${entryPath}.id`, 256),
          name: string(entry.name, `${entryPath}.name`, 1_024),
          memberActorIds: idArray(entry.memberActorIds, `${entryPath}.memberActorIds`, false),
        };
      });
    })()
    : undefined;
  return {
    id: string(input.id, `${path}.id`, 256),
    name: string(input.name, `${path}.name`, 1_024),
    contentRevision: integer(input.contentRevision, `${path}.contentRevision`),
    objectTemplate: {
      name: string(template.name, `${path}.objectTemplate.name`, 1_024),
      memberActorIds: idArray(template.memberActorIds, `${path}.objectTemplate.memberActorIds`, false),
      origin: vector3(template.origin, `${path}.objectTemplate.origin`),
      actors: template.actors.map((actor, index) => parseActor(actor, `${path}.objectTemplate.actors[${index}]`, limits, legacy)),
      links: parseLinks(template.links, `${path}.objectTemplate.links`),
      ...(templateObjects === undefined ? {} : { objects: templateObjects }),
      nestedDefinitionIds: idArray(template.nestedDefinitionIds, `${path}.objectTemplate.nestedDefinitionIds`),
    },
    ...(Object.hasOwn(input, "exchange")
      ? { exchange: parsePrefabUgcpExchange(input.exchange, `${path}.exchange`) }
      : {}),
  };
}

function parseTransformSpec(value: unknown, path: string): TransformSpec {
  const input = object(value, path);
  if (input.mode === 1) {
    exactKeys(input, path, ["mode", "cell", "rotationIndex"]);
    const rawCell = vector3(input.cell, `${path}.cell`);
    const cell: [number, number, number] = [
      integer(rawCell[0], `${path}.cell[0]`, -0x8000_0000, 0x7fff_ffff),
      integer(rawCell[1], `${path}.cell[1]`, -0x8000_0000, 0x7fff_ffff),
      integer(rawCell[2], `${path}.cell[2]`, -0x8000_0000, 0x7fff_ffff),
    ];
    return { mode: 1, cell, rotationIndex: integer(input.rotationIndex, `${path}.rotationIndex`, 0, 255) };
  }
  if (input.mode === 2) {
    exactKeys(input, path, ["mode", "location", "scale", "rotation"]);
    return {
      mode: 2,
      location: vector3(input.location, `${path}.location`),
      scale: vector3(input.scale, `${path}.scale`),
      rotation: vector3(input.rotation, `${path}.rotation`),
    };
  }
  if (input.mode === 3) {
    exactKeys(input, path, ["mode", "location", "scale"]);
    const rawScale = vector3(input.scale, `${path}.scale`);
    const scale: [number, number, number] = [
      integer(rawScale[0], `${path}.scale[0]`, 0, 255),
      integer(rawScale[1], `${path}.scale[1]`, 0, 255),
      integer(rawScale[2], `${path}.scale[2]`, 0, 255),
    ];
    return { mode: 3, location: vector3(input.location, `${path}.location`), scale };
  }
  return fail("PROJECT_PERSISTENCE_EDIT_PLAN_INVALID", `${path}.mode is unsupported.`);
}

function parseRawParamBits(value: unknown, path: string, limits: ProjectPersistenceLimits): number[] {
  if (!Array.isArray(value) || value.length > limits.maxParamsPerActor) {
    fail("PROJECT_PERSISTENCE_EDIT_PLAN_INVALID", `${path} exceeds its uint32-array quota.`);
  }
  return value.map((part, index) => integer(part, `${path}[${index}]`, 0, 0xffff_ffff));
}

function parseActorSpec(value: unknown, path: string, limits: ProjectPersistenceLimits, legacy = false): ActorSpec {
  const input = object(value, path);
  exactKeys(input, path, ["transform", "itemId", "color"], ["actorId", "params", "rawParamBits"]);
  const hasRaw = Object.hasOwn(input, "rawParamBits");
  if (hasRaw && (input.color !== null || Object.hasOwn(input, "params"))) {
    fail("PROJECT_PERSISTENCE_EDIT_PLAN_INVALID", `${path} rawParamBits is exclusive with color/params.`);
  }
  return {
    transform: parseTransformSpec(input.transform, `${path}.transform`),
    itemId: integer(input.itemId, `${path}.itemId`, 0, 65_535),
    ...(Object.hasOwn(input, "actorId") ? { actorId: integer(input.actorId, `${path}.actorId`) } : {}),
    color: parseColor(input.color, `${path}.color`, legacy),
    ...(Object.hasOwn(input, "params") ? { params: numericArray(input.params, `${path}.params`, limits.maxParamsPerActor) } : {}),
    ...(hasRaw ? { rawParamBits: parseRawParamBits(input.rawParamBits, `${path}.rawParamBits`, limits) } : {}),
  };
}

function parseActorEdit(value: unknown, path: string, limits: ProjectPersistenceLimits, legacy = false): ActorEditSpec {
  const input = object(value, path);
  exactKeys(input, path, ["index"], ["transform", "itemId", "actorId", "color", "params", "rawParamBits"]);
  const hasRaw = Object.hasOwn(input, "rawParamBits");
  if (hasRaw && (Object.hasOwn(input, "color") || Object.hasOwn(input, "params"))) {
    fail("PROJECT_PERSISTENCE_EDIT_PLAN_INVALID", `${path} rawParamBits is exclusive with color/params.`);
  }
  const parsedColor = Object.hasOwn(input, "color") ? parseColor(input.color, `${path}.color`, legacy) : undefined;
  if (parsedColor === null) fail("PROJECT_PERSISTENCE_EDIT_PLAN_INVALID", `${path}.color cannot be null on an edit.`);
  return {
    index: integer(input.index, `${path}.index`),
    ...(Object.hasOwn(input, "transform") ? { transform: parseTransformSpec(input.transform, `${path}.transform`) } : {}),
    ...(Object.hasOwn(input, "itemId") ? { itemId: integer(input.itemId, `${path}.itemId`, 0, 65_535) } : {}),
    ...(Object.hasOwn(input, "actorId") ? { actorId: integer(input.actorId, `${path}.actorId`) } : {}),
    ...(parsedColor === undefined ? {} : { color: parsedColor }),
    ...(Object.hasOwn(input, "params") ? { params: numericArray(input.params, `${path}.params`, limits.maxParamsPerActor) } : {}),
    ...(hasRaw ? { rawParamBits: parseRawParamBits(input.rawParamBits, `${path}.rawParamBits`, limits) } : {}),
  };
}

function parseMapLinks(value: unknown, path: string): MapLinks {
  const input = object(value, path);
  exactKeys(input, path, ["pairs", "groups"]);
  if (!Array.isArray(input.pairs) || !Array.isArray(input.groups)) {
    fail("PROJECT_PERSISTENCE_EDIT_PLAN_INVALID", `${path} pairs/groups must be arrays.`);
  }
  return {
    pairs: input.pairs.map((pair, index) => {
      if (!Array.isArray(pair) || pair.length !== 2) {
        fail("PROJECT_PERSISTENCE_EDIT_PLAN_INVALID", `${path}.pairs[${index}] must contain two actor IDs.`);
      }
      return [integer(pair[0], `${path}.pairs[${index}][0]`), integer(pair[1], `${path}.pairs[${index}][1]`)] as [number, number];
    }),
    groups: input.groups.map((group, index) => {
      const parsed = object(group, `${path}.groups[${index}]`);
      exactKeys(parsed, `${path}.groups[${index}]`, ["main", "children"]);
      if (!Array.isArray(parsed.children)) fail("PROJECT_PERSISTENCE_EDIT_PLAN_INVALID", `${path}.groups[${index}].children must be an array.`);
      return {
        main: integer(parsed.main, `${path}.groups[${index}].main`),
        children: parsed.children.map((child, childIndex) =>
          integer(child, `${path}.groups[${index}].children[${childIndex}]`)),
      };
    }),
  };
}

function parseEditPlan(value: unknown, path: string, limits: ProjectPersistenceLimits, legacy = false): EditPlan {
  const input = object(value, path);
  exactKeys(input, path, [], ["deleted", "edited", "added", "header", "links"]);
  const deleted = Object.hasOwn(input, "deleted")
    ? (Array.isArray(input.deleted) ? input.deleted.map((item, index) => integer(item, `${path}.deleted[${index}]`)) : null)
    : undefined;
  if (deleted === null) fail("PROJECT_PERSISTENCE_EDIT_PLAN_INVALID", `${path}.deleted must be an array.`);
  if (deleted && new Set(deleted).size !== deleted.length) fail("PROJECT_PERSISTENCE_EDIT_PLAN_INVALID", `${path}.deleted contains duplicates.`);
  let edited: ActorEditSpec[] | undefined;
  if (Object.hasOwn(input, "edited")) {
    if (!Array.isArray(input.edited)) fail("PROJECT_PERSISTENCE_EDIT_PLAN_INVALID", `${path}.edited must be an array.`);
    edited = input.edited.map((item, index) => parseActorEdit(item, `${path}.edited[${index}]`, limits, legacy));
    if (new Set(edited.map((item) => item.index)).size !== edited.length) {
      fail("PROJECT_PERSISTENCE_EDIT_PLAN_INVALID", `${path}.edited contains duplicate indices.`);
    }
  }
  let added: ActorSpec[] | undefined;
  if (Object.hasOwn(input, "added")) {
    if (!Array.isArray(input.added) || input.added.length > limits.maxActors) {
      fail("PROJECT_PERSISTENCE_EDIT_PLAN_INVALID", `${path}.added exceeds quota.`);
    }
    added = input.added.map((item, index) => parseActorSpec(item, `${path}.added[${index}]`, limits, legacy));
  }
  let header: EditPlan["header"];
  if (Object.hasOwn(input, "header")) {
    const source = object(input.header, `${path}.header`);
    exactKeys(source, `${path}.header`, [], ["gameMode", "mapName", "mapSize", "skyLevelNameIndex", "groundNameIndex"]);
    header = {
      ...(Object.hasOwn(source, "gameMode") ? { gameMode: integer(source.gameMode, `${path}.header.gameMode`, 0, 255) } : {}),
      ...(Object.hasOwn(source, "mapName") ? { mapName: string(source.mapName, `${path}.header.mapName`, 1_024) } : {}),
      ...(Object.hasOwn(source, "mapSize") ? { mapSize: integer(source.mapSize, `${path}.header.mapSize`) } : {}),
      ...(Object.hasOwn(source, "skyLevelNameIndex")
        ? { skyLevelNameIndex: integer(source.skyLevelNameIndex, `${path}.header.skyLevelNameIndex`) }
        : {}),
      ...(Object.hasOwn(source, "groundNameIndex")
        ? { groundNameIndex: integer(source.groundNameIndex, `${path}.header.groundNameIndex`) }
        : {}),
    };
  }
  return {
    ...(deleted === undefined ? {} : { deleted }),
    ...(edited === undefined ? {} : { edited }),
    ...(added === undefined ? {} : { added }),
    ...(header === undefined ? {} : { header }),
    ...(Object.hasOwn(input, "links") ? { links: parseMapLinks(input.links, `${path}.links`) } : {}),
  };
}

function parseEditPlanChain(value: unknown, path: string, limits: ProjectPersistenceLimits, legacy = false): EditPlan[] {
  if (!Array.isArray(value)) {
    fail("PROJECT_PERSISTENCE_EDIT_PLAN_INVALID", `${path} must be an array.`);
  }
  if (value.length > limits.maxEditPlanChain) {
    fail("PROJECT_PERSISTENCE_EDIT_PLAN_INVALID", `${path} exceeds its plan-count quota.`);
  }
  return value.map((plan, index) => parseEditPlan(plan, `${path}[${index}]`, limits, legacy));
}

function parseSemver(value: unknown): { value: string; major: number; minor: number; patch: number } {
  if (typeof value !== "string") fail("PROJECT_PERSISTENCE_SCHEMA_INVALID", "Project schemaVersion must be a string.");
  const match = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.exec(value);
  if (!match) fail("PROJECT_PERSISTENCE_SCHEMA_INVALID", `Malformed project schemaVersion ${value}.`);
  const parts = match.slice(1).map(Number);
  if (parts.some((part) => !Number.isSafeInteger(part))) fail("PROJECT_PERSISTENCE_SCHEMA_INVALID", "Project schemaVersion is too large.");
  return { value, major: parts[0], minor: parts[1], patch: parts[2] };
}

function compareSchema(left: ReturnType<typeof parseSemver>, right: ReturnType<typeof parseSemver>): number {
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch;
}

function parseProjectRoot(value: unknown, limits: ProjectPersistenceLimits, legacy = false): ProjectJsonV1 {
  const input = object(value, "project/project.json");
  exactKeys(input, "project/project.json", [
    "format", "schemaVersion", "project", "nativeBaseline", "actors", "sceneObjects", "prefabInstances", "links",
    "prefabDefinitions",
  ], ["editPlanChain", "editPlan"]);
  const hasPlanChain = Object.hasOwn(input, "editPlanChain");
  const hasLegacyPlan = Object.hasOwn(input, "editPlan");
  if (hasPlanChain === hasLegacyPlan) {
    fail(
      "PROJECT_PERSISTENCE_EDIT_PLAN_INVALID",
      "project/project.json must contain exactly one of editPlanChain or legacy editPlan.",
    );
  }
  const schemaVersion = legacy ? LEGACY_CUGC_SCHEMA_VERSION : PROJECT_PERSISTENCE_SCHEMA_VERSION;
  if (input.format !== PROJECT_PERSISTENCE_FORMAT || input.schemaVersion !== schemaVersion) {
    fail("PROJECT_PERSISTENCE_SCHEMA_UNSUPPORTED", "Project DTO format/schema is unsupported for editing.");
  }
  const actors = object(input.actors, "project/project.json.actors");
  exactKeys(actors, "project/project.json.actors", ["actorCount", "chunks"]);
  if (!Array.isArray(actors.chunks) || actors.chunks.length === 0 || actors.chunks.length > limits.maxActorChunks) {
    fail("PROJECT_PERSISTENCE_ACTOR_QUOTA", "Project actor chunk index exceeds quota.");
  }
  const chunks = actors.chunks.map((value, index): PersistedActorChunkIndex => {
    const chunk = object(value, `project/project.json.actors.chunks[${index}]`);
    exactKeys(chunk, `project/project.json.actors.chunks[${index}]`, ["path", "actorCount"]);
    const expected = `actors/chunk-${index.toString().padStart(6, "0")}.bin`;
    if (chunk.path !== expected) fail("PROJECT_PERSISTENCE_ACTOR_COUNT_MISMATCH", `Expected actor chunk ${expected}.`);
    return { path: expected, actorCount: integer(chunk.actorCount, `project/project.json.actors.chunks[${index}].actorCount`) };
  });
  const prefabs = object(input.prefabDefinitions, "project/project.json.prefabDefinitions");
  exactKeys(prefabs, "project/project.json.prefabDefinitions", ["path", "definitionCount"]);
  if (prefabs.path !== "prefabs/definitions.json") fail("PROJECT_PERSISTENCE_MALFORMED", "Prefab definition path is invalid.");
  if (!Array.isArray(input.sceneObjects) || !Array.isArray(input.prefabInstances)) {
    fail("PROJECT_PERSISTENCE_MALFORMED", "Project Object/Prefab instance arrays are malformed.");
  }
  const project = parseProject(input.project, "project/project.json.project");
  if (project.cugcSchemaVersion !== schemaVersion) {
    fail("PROJECT_PERSISTENCE_SCHEMA_UNSUPPORTED", "Project metadata schema disagrees with its persistence DTO.");
  }
  return {
    format: PROJECT_PERSISTENCE_FORMAT,
    schemaVersion: PROJECT_PERSISTENCE_SCHEMA_VERSION,
    project: legacy ? { ...project, cugcSchemaVersion: PROJECT_PERSISTENCE_SCHEMA_VERSION } : project,
    nativeBaseline: parseNativeBaseline(input.nativeBaseline, "project/project.json.nativeBaseline"),
    actors: { actorCount: integer(actors.actorCount, "project/project.json.actors.actorCount"), chunks },
    sceneObjects: input.sceneObjects.map((item, index) => parseSceneObject(item, `project/project.json.sceneObjects[${index}]`)),
    prefabInstances: input.prefabInstances.map((item, index) =>
      parsePrefabInstance(item, `project/project.json.prefabInstances[${index}]`)),
    links: parseLinks(input.links, "project/project.json.links"),
    prefabDefinitions: {
      path: "prefabs/definitions.json",
      definitionCount: integer(prefabs.definitionCount, "project/project.json.prefabDefinitions.definitionCount"),
    },
    editPlanChain: hasPlanChain
      ? parseEditPlanChain(input.editPlanChain, "project/project.json.editPlanChain", limits, legacy)
      : [parseEditPlan(input.editPlan, "project/project.json.editPlan", limits, legacy)],
  };
}

function parseActorChunk(
  bytes: Uint8Array,
  index: number,
  limits: ProjectPersistenceLimits,
  maxActors = limits.maxActorsPerChunk,
  version: 1 | 2 = ACTOR_CHUNK_BINARY_VERSION,
): readonly ActorRecord[] {
  try {
    const decoded = decodeActorChunk(bytes, index, {
      maxActors,
      maxBytes: limits.maxActorChunkBytes,
      maxParamsPerActor: limits.maxParamsPerActor,
    }, version);
    // Keep persistence-layer field validation authoritative in addition to the byte grammar.
    return decoded.actors.map((actor, actorIndex) =>
      parseActor(actor, `actorChunks[${index}].actors[${actorIndex}]`, limits));
  } catch (error) {
    if (error instanceof ActorChunkCodecError) {
      fail(
        error.kind === "quota" ? "PROJECT_PERSISTENCE_ACTOR_QUOTA" : "PROJECT_PERSISTENCE_MALFORMED",
        `Actor chunk ${index} is invalid: ${error.message}`,
        error,
      );
    }
    throw error;
  }
}

function parsePrefabRoot(value: unknown, limits: ProjectPersistenceLimits, legacy = false): PrefabDefinitionsJsonV1 {
  const input = object(value, "prefabs/definitions.json");
  exactKeys(input, "prefabs/definitions.json", ["schemaVersion", "definitions"]);
  if (input.schemaVersion !== (legacy ? 1 : PROJECT_PREFAB_SCHEMA_VERSION) || !Array.isArray(input.definitions)) {
    fail("PROJECT_PERSISTENCE_MALFORMED", "Prefab definitions header is invalid.");
  }
  if (input.definitions.length > limits.maxPrefabDefinitions) fail("PROJECT_PERSISTENCE_ACTOR_QUOTA", "Prefab definition quota exceeded.");
  const definitions = input.definitions.map((definition, index) =>
    parsePrefabDefinition(definition, `prefabs/definitions.json.definitions[${index}]`, limits, legacy));
  const prefabActors = definitions.reduce((count, definition) => count + definition.objectTemplate.actors.length, 0);
  if (prefabActors > limits.maxPrefabActors) fail("PROJECT_PERSISTENCE_ACTOR_QUOTA", "Prefab actor quota exceeded.");
  return { schemaVersion: PROJECT_PREFAB_SCHEMA_VERSION, definitions };
}

function baselineMatches(project: ProjectNativeBaselineDescriptor, opaque: NativeBaselineDescriptor): boolean {
  return project.source === opaque.source
    && project.path === opaque.path
    && project.profileId === opaque.profileId
    && project.profileRevision === opaque.profileRevision
    && project.gameBuildId === opaque.gameBuildId
    && project.dataFileVersion === opaque.dataFileVersion
    && project.baseGameMode === opaque.baseGameMode
    && project.byteLength === opaque.byteLength
    && project.sha256 === opaque.sha256
    && project.writerBuildId === opaque.writerBuildId
    && project.parserBuildId === opaque.parserBuildId;
}

function assertSnapshotConsistency(
  snapshot: ProjectSnapshot,
  editPlanChain: readonly EditPlan[],
  baseline: OpaqueNativeBaseline,
  projectId: string,
  persistedRevision: number,
  limits: ProjectPersistenceLimits,
): void {
  if (snapshot.project.id !== projectId || snapshot.project.currentRevision !== persistedRevision) {
    fail("PROJECT_PERSISTENCE_ID_MISMATCH", "Project identity/revision disagrees with the CUGC manifest.");
  }
  if (!baselineMatches(snapshot.nativeBaseline, baseline.descriptor)) {
    fail("PROJECT_PERSISTENCE_BASELINE_MISMATCH", "Project NativeBaseline metadata disagrees with opaque native/base.data.");
  }
  const identity = snapshot.project.compatibilityIdentity;
  if (identity.profileId !== snapshot.nativeBaseline.profileId
    || identity.profileRevision !== snapshot.nativeBaseline.profileRevision
    || identity.gameBuildId !== snapshot.nativeBaseline.gameBuildId
    || identity.dataFileVersion !== snapshot.nativeBaseline.dataFileVersion) {
    fail("PROJECT_PERSISTENCE_BASELINE_MISMATCH", "Project compatibility identity disagrees with NativeBaseline metadata.");
  }
  const settings = snapshot.project.projectSettings;
  const materializedHeader: ProjectSettings = {
    // The opaque descriptor exposes only the baseline mode and, optionally,
    // size. Unknown baseline header values can still be checked once a plan
    // supplies their first patch.
    ...settings,
    gameMode: snapshot.nativeBaseline.baseGameMode,
    mapSize: snapshot.nativeBaseline.baseMapSize ?? settings.mapSize,
  };
  let inferredSourceActorCount = snapshot.actors.length;
  for (const plan of editPlanChain) {
    inferredSourceActorCount += (plan.deleted?.length ?? 0) - (plan.added?.length ?? 0);
  }
  const sourceActorCount = snapshot.nativeBaseline.sourceActorCount ?? inferredSourceActorCount;
  if (!Number.isSafeInteger(sourceActorCount) || sourceActorCount < 0 || sourceActorCount > limits.maxActors) {
    fail("PROJECT_PERSISTENCE_EDIT_PLAN_INVALID", "EditPlan chain implies an invalid NativeBaseline Actor count.");
  }

  let materializedActorCount = sourceActorCount;
  for (const [planIndex, editPlan] of editPlanChain.entries()) {
    const deleted = new Set(editPlan.deleted ?? []);
    const edited = editPlan.edited ?? [];
    for (const index of [...deleted, ...edited.map((edit) => edit.index)]) {
      if (index >= materializedActorCount) {
        fail(
          "PROJECT_PERSISTENCE_EDIT_PLAN_INVALID",
          `editPlanChain[${planIndex}] references an Actor index outside its preceding snapshot.`,
        );
      }
    }
    if (edited.some((edit) => deleted.has(edit.index))) {
      fail(
        "PROJECT_PERSISTENCE_EDIT_PLAN_INVALID",
        `editPlanChain[${planIndex}] cannot edit and delete the same source Actor.`,
      );
    }
    materializedActorCount = materializedActorCount - deleted.size + (editPlan.added?.length ?? 0);
    if (!Number.isSafeInteger(materializedActorCount)
      || materializedActorCount < 0
      || materializedActorCount > limits.maxActors) {
      fail("PROJECT_PERSISTENCE_EDIT_PLAN_INVALID", `editPlanChain[${planIndex}] produces an invalid Actor count.`);
    }
    if (editPlan.header) Object.assign(materializedHeader, editPlan.header);
  }
  if (materializedActorCount !== snapshot.actors.length) {
    fail(
      "PROJECT_PERSISTENCE_EDIT_PLAN_INVALID",
      "EditPlan chain does not materialize the persisted Project Actor count.",
    );
  }
  if (materializedHeader.gameMode !== settings.gameMode
    || materializedHeader.mapName !== settings.mapName
    || materializedHeader.mapSize !== settings.mapSize
    || materializedHeader.skyLevelNameIndex !== settings.skyLevelNameIndex
    || materializedHeader.groundNameIndex !== settings.groundNameIndex) {
    fail("PROJECT_PERSISTENCE_EDIT_PLAN_INVALID", "Final EditPlan header state disagrees with ProjectSettings.");
  }
  const definitionIds = new Set(snapshot.prefabDefinitions.map((definition) => definition.id));
  for (const instance of snapshot.prefabInstances) {
    const expected = definitionIds.has(instance.definitionId) ? "ready" : "broken";
    if (instance.status !== expected) {
      fail("PROJECT_PERSISTENCE_ID_MISMATCH", "Prefab instance status disagrees with its Definition reference.");
    }
  }
}

function jsonValue(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("PROJECT_PERSISTENCE_MALFORMED", "Canonical project JSON contains a non-finite number.");
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (Array.isArray(value)) return `[${value.map(jsonValue).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${jsonValue(value[key])}`).join(",")}}`;
  }
  return fail("PROJECT_PERSISTENCE_MALFORMED", "Canonical project JSON contains an unsupported value.");
}

function canonicalBytes(value: unknown): Uint8Array {
  return strToU8(jsonValue(value));
}

function asCugcObject<T extends object>(value: T): CugcJsonObject {
  return value as unknown as CugcJsonObject;
}

function copiedOptionalEntries(entries: readonly CugcOptionalEntry[] | undefined): readonly CugcOptionalEntry[] {
  return Object.freeze((entries ?? []).map((entry) => Object.freeze({
    path: entry.path,
    bytes: Uint8Array.from(entry.bytes),
  })));
}

/** Convert one immutable ProjectModel snapshot and its baseline-to-current EditPlan chain into CUGC payload entries. */
export function buildCugcProjectPayload(
  model: ProjectModel,
  editPlanChain: readonly EditPlan[],
  nativeBaseline: OpaqueNativeBaseline,
  options: BuildCugcProjectPayloadOptions,
): CugcProjectPayload {
  const capture = model.captureSnapshot();
  return buildCugcProjectPayloadFromSnapshot(capture.snapshot, editPlanChain, nativeBaseline, options);
}

// 中文：把不可变快照与 EditPlan 链编码为 CUGC 字节。
export async function encodeCugcProject(
  model: ProjectModel,
  editPlanChain: readonly EditPlan[],
  nativeBaseline: OpaqueNativeBaseline,
  options: BuildCugcProjectPayloadOptions,
): Promise<Uint8Array<ArrayBuffer>> {
  const snapshot = model.captureSnapshot().snapshot;
  const steps = buildCugcProjectPayloadSteps(snapshot, editPlanChain, nativeBaseline, options);
  let step = steps.next();
  while (!step.done) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    step = steps.next();
  }
  return encodeCugc(step.value);
}

/** Convert an immutable capture to compact Actor buffers before crossing threads. */
export function buildCugcProjectPayloadFromSnapshot(
  captured: ProjectSnapshot,
  editPlanChain: readonly EditPlan[],
  nativeBaseline: OpaqueNativeBaseline,
  options: BuildCugcProjectPayloadOptions,
): CugcProjectPayload {
  const steps = buildCugcProjectPayloadSteps(captured, editPlanChain, nativeBaseline, options);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

function* buildCugcProjectPayloadSteps(
  captured: ProjectSnapshot,
  editPlanChain: readonly EditPlan[],
  nativeBaseline: OpaqueNativeBaseline,
  options: BuildCugcProjectPayloadOptions,
): Generator<void, CugcProjectPayload> {
  const limits = limitsWith(options.limits);
  if (!Number.isSafeInteger(options.persistedRevision) || options.persistedRevision < 0) {
    throw new TypeError("persistedRevision must be a non-negative safe integer.");
  }
  if (options.persistedRevision < captured.project.currentRevision) {
    throw new RangeError("persistedRevision cannot predate the captured ProjectModel revision.");
  }
  const snapshot: ProjectSnapshot = {
    ...captured,
    project: { ...captured.project, currentRevision: options.persistedRevision },
  };
  if (snapshot.project.cugcSchemaVersion !== CUGC_SCHEMA_VERSION) {
    fail("PROJECT_PERSISTENCE_SCHEMA_UNSUPPORTED", "Saving this ProjectModel requires an explicit schema migration.");
  }
  const parsedPlanChain = parseEditPlanChain(editPlanChain, "editPlanChain", limits);
  assertSnapshotConsistency(
    snapshot,
    parsedPlanChain,
    nativeBaseline,
    snapshot.project.id,
    options.persistedRevision,
    limits,
  );

  if (snapshot.actors.length > limits.maxActors) fail("PROJECT_PERSISTENCE_ACTOR_QUOTA", "Project actor quota exceeded.");
  const actorsPerChunk = options.actorsPerChunk ?? limits.maxActorsPerChunk;
  if (!Number.isSafeInteger(actorsPerChunk) || actorsPerChunk <= 0 || actorsPerChunk > limits.maxActorsPerChunk) {
    throw new TypeError("actorsPerChunk is outside the project persistence limit.");
  }
  const actorChunks = [] as { actorCount: number; bytes: Uint8Array }[];
  const indexes: PersistedActorChunkIndex[] = [];
  const chunkCount = Math.max(1, Math.ceil(snapshot.actors.length / actorsPerChunk));
  if (chunkCount > limits.maxActorChunks) fail("PROJECT_PERSISTENCE_ACTOR_QUOTA", "Project actor chunk quota exceeded.");
  for (let index = 0; index < chunkCount; index += 1) {
    const actors = snapshot.actors.slice(index * actorsPerChunk, (index + 1) * actorsPerChunk);
    let bytes: Uint8Array;
    try {
      bytes = encodeActorChunk(index, actors, {
        maxActors: limits.maxActorsPerChunk,
        maxBytes: limits.maxActorChunkBytes,
        maxParamsPerActor: limits.maxParamsPerActor,
      });
    } catch (error) {
      if (error instanceof ActorChunkCodecError) {
        fail(
          error.kind === "quota" ? "PROJECT_PERSISTENCE_ACTOR_QUOTA" : "PROJECT_PERSISTENCE_MALFORMED",
          `Actor chunk ${index} cannot be encoded: ${error.message}`,
          error,
        );
      }
      throw error;
    }
    actorChunks.push({ actorCount: actors.length, bytes });
    indexes.push({ path: `actors/chunk-${index.toString().padStart(6, "0")}.bin`, actorCount: actors.length });
    yield;
  }
  const projectJson: ProjectJsonV1 = {
    format: PROJECT_PERSISTENCE_FORMAT,
    schemaVersion: PROJECT_PERSISTENCE_SCHEMA_VERSION,
    project: snapshot.project,
    nativeBaseline: snapshot.nativeBaseline,
    actors: { actorCount: snapshot.actors.length, chunks: indexes },
    sceneObjects: snapshot.sceneObjects,
    prefabInstances: snapshot.prefabInstances,
    links: snapshot.links,
    prefabDefinitions: { path: "prefabs/definitions.json", definitionCount: snapshot.prefabDefinitions.length },
    editPlanChain: parsedPlanChain,
  };
  const prefabJson: PrefabDefinitionsJsonV1 = {
    schemaVersion: PROJECT_PREFAB_SCHEMA_VERSION,
    definitions: snapshot.prefabDefinitions,
  };
  return {
    projectId: snapshot.project.id,
    persistedRevision: options.persistedRevision,
    commitId: options.commitId,
    createdBy: options.createdBy,
    requiredFeatures: options.requiredFeatures ?? (
      snapshot.prefabDefinitions.some((definition) => definition.exchange !== undefined)
        ? [...CUGC_BASE_REQUIRED_FEATURES, CUGC_PREFAB_UGCP_METADATA_FEATURE]
        : CUGC_BASE_REQUIRED_FEATURES
    ),
    project: asCugcObject(projectJson),
    actorChunks,
    prefabDefinitions: asCugcObject(prefabJson),
    nativeBaseline,
    optionalEntries: copiedOptionalEntries(options.optionalEntries),
  };
}

function rawAccess(decoded: DecodedCugcProject): ProjectPersistenceRawAccess {
  return {
    project: decoded.payload.project,
    actorChunks: decoded.payload.actorChunks,
    ...(decoded.payload.prefabDefinitions === undefined ? {} : { prefabDefinitions: decoded.payload.prefabDefinitions }),
    optionalEntries: copiedOptionalEntries(decoded.payload.optionalEntries),
  };
}

/** Restore exact known DTOs; future minor DTOs remain raw and read-only. */
function* restoreProjectSteps(
  decoded: DecodedCugcProject,
  options: RestoreProjectPersistenceOptions = {},
): Generator<ProjectSnapshot | null, RestoredCugcProject, ProjectModel | undefined> {
  const limits = limitsWith(options.limits);
  const root = object(decoded.payload.project, "project/project.json");
  if (root.format !== PROJECT_PERSISTENCE_FORMAT) {
    fail("PROJECT_PERSISTENCE_MALFORMED", "project/project.json format is invalid.");
  }
  const incoming = parseSemver(root.schemaVersion);
  const current = parseSemver(PROJECT_PERSISTENCE_SCHEMA_VERSION);
  const legacy = incoming.value === LEGACY_CUGC_SCHEMA_VERSION;
  if (incoming.major > current.major) {
    fail("PROJECT_PERSISTENCE_FUTURE_MAJOR", `Future project schema major ${incoming.major} is unsafe to parse.`);
  }
  if (incoming.major < current.major && !legacy) {
    fail("PROJECT_PERSISTENCE_SCHEMA_UNSUPPORTED", `Project schema major ${incoming.major} needs an explicit migration.`);
  }
  if (legacy !== (decoded.manifest.schemaVersion === LEGACY_CUGC_SCHEMA_VERSION)) {
    fail("PROJECT_PERSISTENCE_SCHEMA_UNSUPPORTED", "CUGC container and project migration versions disagree.");
  }
  if (compareSchema(incoming, current) > 0) {
    return {
      access: "read-only",
      readOnlyReasons: [
        ...decoded.readOnlyReasons,
        { code: "PROJECT_PERSISTENCE_SCHEMA_HIGHER_MINOR", schemaVersion: incoming.value },
      ],
      projectModel: null,
      snapshot: null,
      editPlanChain: null,
      nativeBaseline: decoded.payload.nativeBaseline,
      raw: rawAccess(decoded),
    };
  }
  if (compareSchema(incoming, current) < 0 && !legacy) {
    fail("PROJECT_PERSISTENCE_SCHEMA_UNSUPPORTED", `Project schema ${incoming.value} needs an explicit migration.`);
  }

  const migration: ProjectSchemaMigration | undefined = legacy ? Object.freeze({
    fromSchemaVersion: LEGACY_CUGC_SCHEMA_VERSION,
    toSchemaVersion: CUGC_SCHEMA_VERSION,
  }) : undefined;
  const projectDto = parseProjectRoot(root, limits, legacy);
  if (!decoded.payload.prefabDefinitions) fail("PROJECT_PERSISTENCE_MALFORMED", "prefabs/definitions.json is required by Project DTO V1.");
  const prefabDto = parsePrefabRoot(decoded.payload.prefabDefinitions, limits, legacy);
  if (prefabDto.definitions.length !== projectDto.prefabDefinitions.definitionCount) {
    fail("PROJECT_PERSISTENCE_ACTOR_COUNT_MISMATCH", "Prefab definition count disagrees with project/project.json.");
  }
  if (decoded.payload.actorChunks.length !== projectDto.actors.chunks.length) {
    fail("PROJECT_PERSISTENCE_ACTOR_COUNT_MISMATCH", "Actor chunk count disagrees with project/project.json.");
  }
  const actors: ActorRecord[] = [];
  for (const [index, chunk] of decoded.payload.actorChunks.entries()) {
    const declared = projectDto.actors.chunks[index];
    if (chunk.actorCount !== declared.actorCount) {
      fail("PROJECT_PERSISTENCE_ACTOR_COUNT_MISMATCH", `Actor count disagrees for chunk ${index}.`);
    }
    const remainingActorQuota = limits.maxActors - actors.length;
    if (declared.actorCount > remainingActorQuota) {
      fail("PROJECT_PERSISTENCE_ACTOR_QUOTA", `Actor chunk ${index} exceeds the remaining Project Actor quota.`);
    }
    const parsed = parseActorChunk(
      chunk.bytes,
      index,
      limits,
      Math.max(1, Math.min(limits.maxActorsPerChunk, remainingActorQuota)),
      legacy ? 1 : ACTOR_CHUNK_BINARY_VERSION,
    );
    if (parsed.length !== declared.actorCount) {
      fail("PROJECT_PERSISTENCE_ACTOR_COUNT_MISMATCH", `Actor count disagrees for chunk ${index}.`);
    }
    // Archive callers can raise the per-chunk quota beyond V8's function
    // argument limit, so never spread an archive-controlled collection here.
    for (const actor of parsed) actors.push(actor);
    yield null;
  }
  if (actors.length !== projectDto.actors.actorCount || actors.length > limits.maxActors) {
    fail("PROJECT_PERSISTENCE_ACTOR_COUNT_MISMATCH", "Total Actor count disagrees with project/project.json.");
  }
  const snapshot: ProjectSnapshot = {
    project: projectDto.project,
    nativeBaseline: projectDto.nativeBaseline,
    actors,
    sceneObjects: projectDto.sceneObjects,
    prefabDefinitions: prefabDto.definitions,
    prefabInstances: projectDto.prefabInstances,
    links: projectDto.links,
  };
  assertSnapshotConsistency(
    snapshot,
    projectDto.editPlanChain,
    decoded.payload.nativeBaseline,
    decoded.manifest.projectId,
    decoded.manifest.persistedRevision,
    limits,
  );
  if (snapshot.project.cugcSchemaVersion !== PROJECT_PERSISTENCE_SCHEMA_VERSION) {
    fail("PROJECT_PERSISTENCE_SCHEMA_UNSUPPORTED", "Project metadata schema disagrees with its persistence DTO.");
  }

  let model: ProjectModel;
  try {
    const restored = yield snapshot;
    if (!restored) throw new Error("Project restoration did not provide a model.");
    model = restored;
  } catch (error) {
    if (error instanceof ProjectDomainError) {
      fail("PROJECT_PERSISTENCE_ID_MISMATCH", "ProjectModel rejected persisted identity or references.", error);
    }
    throw error;
  }
  if (decoded.access === "read-only") {
    return {
      access: "read-only",
      readOnlyReasons: decoded.readOnlyReasons,
      projectModel: null,
      snapshot: model.toSnapshot(),
      editPlanChain: projectDto.editPlanChain,
      nativeBaseline: decoded.payload.nativeBaseline,
      raw: rawAccess(decoded),
      ...(migration ? { migration } : {}),
    };
  }
  return {
    access: "editable",
    readOnlyReasons: [],
    projectModel: model,
    snapshot: model.toSnapshot(),
    editPlanChain: projectDto.editPlanChain,
    nativeBaseline: decoded.payload.nativeBaseline,
    raw: rawAccess(decoded),
    ...(migration ? { migration } : {}),
  };
}

// 中文：同步恢复适配器，供小快照或非浏览器调用方使用。
/** Synchronous adapter for small snapshots and non-browser consumers. */
export function restoreProjectFromCugc(
  decoded: DecodedCugcProject,
  options: RestoreProjectPersistenceOptions = {},
): RestoredCugcProject {
  const steps = restoreProjectSteps(decoded, options);
  let step = steps.next();
  while (!step.done) {
    if (step.value === null) {
      step = steps.next();
    } else {
      try {
        step = steps.next(ProjectModel.fromSnapshot(step.value, { idFactory: options.idFactory }));
      } catch (error) {
        step = steps.throw(error);
      }
    }
  }
  return step.value;
}

// 中文：异步恢复，避免把多秒的重建阻塞在 UI 线程。
/** Actor chunks and model ownership are restored without one multi-second UI task. */
export async function restoreProjectFromCugcAsync(
  decoded: DecodedCugcProject,
  options: RestoreProjectPersistenceOptions = {},
  signal?: AbortSignal,
): Promise<RestoredCugcProject> {
  const steps = restoreProjectSteps(decoded, options);
  let step = steps.next();
  while (!step.done) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (step.value === null) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      step = steps.next();
    } else {
      try {
        const model = await ProjectModel.fromSnapshotAsync(step.value, { idFactory: options.idFactory }, signal);
        step = steps.next(model);
      } catch (error) {
        step = steps.throw(error);
      }
    }
  }
  return step.value;
}
