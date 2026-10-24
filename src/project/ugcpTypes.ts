// 中文：UGCP 数据契约与错误类型；仅是传输 DTO，不是工程实体。
import { UGCP_SCHEMA_VERSION } from "./versionRegistry";

export { UGCP_SCHEMA_VERSION };

export const UGCP_FORMAT = "ugcp" as const;
export const UGCP_TEMPLATE_SCHEMA_VERSION = 2 as const;
export const UGCP_DEPENDENCY_SCHEMA_VERSION = 1 as const;

export const UGCP_MANIFEST_PATH = "manifest.json" as const;
export const UGCP_TEMPLATE_PATH = "prefab/template-object.json" as const;
export const UGCP_DEPENDENCIES_PATH = "dependencies/native.json" as const;
export const UGCP_PREVIEW_PATH = "meta/preview.webp" as const;

export type UgcpErrorCode =
  | "INVALID_ARCHIVE"
  | "INVALID_ENVELOPE"
  | "ARCHIVE_LIMIT"
  | "UNSAFE_PATH"
  | "MISSING_ENTRY"
  | "UNEXPECTED_ENTRY"
  | "FORBIDDEN_RESOURCE"
  | "ACTIVE_CONTENT"
  | "INVALID_JSON"
  | "INVALID_SCHEMA"
  | "FORBIDDEN_FIELD"
  | "DIGEST_MISMATCH"
  | "UNDECLARED_DEPENDENCY"
  | "UNKNOWN_DEPENDENCY"
  | "PACKAGE_ID_CONFLICT"
  | "LINEAGE_CONTENT_CONFLICT"
  | "FORK_LINEAGE_CONFLICT"
  | "INVALID_REMAP"
  | "STALE_IMPORT_PLAN";

// 中文：稳定可机读的失败类型；摘要失败只描述损坏，不表示鉴权。
/**
 * A stable machine-readable failure. Digest failures deliberately describe
 * corruption or entry mismatch, never authorship or authorization. The outer
 * `.data` encryption has no external secret key, and UGCP V2 has no signature.
 */
export class UgcpError extends Error {
  constructor(
    readonly code: UgcpErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "UgcpError";
  }
}

export type UgcpVector3 = readonly [number, number, number];

export interface UgcpRelativeTransform {
  readonly translation: UgcpVector3;
  /** Unreal-style relative Euler rotation, in degrees. */
  readonly rotation: UgcpVector3;
  readonly scale: UgcpVector3;
}

export type UgcpTypedValue =
  | { readonly type: "boolean"; readonly value: boolean }
  | { readonly type: "integer"; readonly value: number }
  | { readonly type: "number"; readonly value: number }
  | { readonly type: "string"; readonly value: string }
  | { readonly type: "vector3"; readonly value: UgcpVector3 }
  | { readonly type: "color"; readonly value: readonly [number, number, number, number] };

export interface UgcpTypedParameter {
  readonly schemaId: string;
  readonly schemaVersion: number;
  readonly key: string;
  readonly value: UgcpTypedValue;
}

export interface UgcpNativeReference {
  readonly itemId?: number;
  readonly actorClassId?: string;
}

export interface UgcpApprovedLink {
  readonly featureId: string;
  readonly targetLocalId: string;
  readonly sourceSlot?: string;
  readonly targetSlot?: string;
}

/** One flat, package-local member of the transported prefab definition. */
export interface UgcpTemplateMember {
  readonly localId: string;
  readonly native: UgcpNativeReference;
  readonly transform: UgcpRelativeTransform;
  readonly parameters: readonly UgcpTypedParameter[];
  readonly links: readonly UgcpApprovedLink[];
}

// 中文：可移植传输 DTO，不对应工程实体、实例或原生记录索引。
/**
 * Portable transport DTO. It is not a project entity, prefab instance, live
 * link, native record index, or editable NativeBaseline.
 */
export interface UgcpTemplateObject {
  readonly schemaVersion: typeof UGCP_TEMPLATE_SCHEMA_VERSION;
  readonly localId: string;
  readonly displayName: string;
  readonly pivot: UgcpVector3;
  readonly objects: readonly UgcpTemplateMember[];
}

export interface UgcpNativeProfileDependency {
  readonly profileId: string;
  readonly dataFileVersion: number;
  readonly gameMode: number;
}

export interface UgcpParameterSchemaDependency {
  readonly schemaId: string;
  readonly schemaVersion: number;
}

/** V1's complete dependency whitelist; no URL, path, code, or plugin hooks. */
export interface UgcpNativeDependencies {
  readonly schemaVersion: typeof UGCP_DEPENDENCY_SCHEMA_VERSION;
  readonly nativeProfile: UgcpNativeProfileDependency;
  readonly itemIds: readonly number[];
  readonly actorClassIds: readonly string[];
  readonly parameterSchemas: readonly UgcpParameterSchemaDependency[];
  readonly linkFeatureIds: readonly string[];
  readonly requiredFeatureIds: readonly string[];
}

export interface UgcpExporterIdentity {
  readonly productVersion: string;
  readonly packageVersion: string;
  /** Historical provenance keeps its original schema; new exports use V2. */
  readonly ugcpSchemaVersion: 1 | typeof UGCP_SCHEMA_VERSION;
  readonly commit?: string;
}

/** Untrusted origin hints. They never establish authorship or authorization. */
export interface UgcpProvenance {
  readonly originProjectId: string;
  readonly originDefinitionId: string;
  readonly sourceContentRevision: number;
  readonly parentPackageId?: string;
  readonly parentCanonicalDigest?: string;
  readonly exportedAt: string;
  readonly exporter: UgcpExporterIdentity;
}

export interface UgcpManifestEntry {
  readonly path: string;
  readonly byteLength: number;
  readonly sha256: string;
}

export interface UgcpManifest {
  readonly format: typeof UGCP_FORMAT;
  readonly schemaVersion: typeof UGCP_SCHEMA_VERSION;
  readonly packageId: string;
  readonly definitionLineageId: string;
  readonly rootTemplateObjectId: string;
  /** Content index only; not an authentication or authorization proof. */
  readonly canonicalTemplateDigest: string;
  readonly provenance: UgcpProvenance;
  readonly entries: readonly UgcpManifestEntry[];
}

export interface UgcpExportSource {
  readonly packageId: string;
  readonly definitionLineageId: string;
  readonly provenance: UgcpProvenance;
  readonly template: UgcpTemplateObject;
  readonly dependencies: UgcpNativeDependencies;
  readonly previewWebp?: Uint8Array;
}

export interface UgcpSupportedNativeProfile {
  readonly profileId: string;
  readonly dataFileVersion: number;
  readonly gameModes: readonly number[];
}

/** Explicit target-project registry used to reject unknown required inputs. */
export interface UgcpDependencyPolicy {
  readonly nativeProfiles: readonly UgcpSupportedNativeProfile[];
  readonly itemIds: readonly number[];
  readonly actorClassIds: readonly string[];
  readonly parameterSchemas: readonly UgcpParameterSchemaDependency[];
  readonly linkFeatureIds: readonly string[];
  readonly featureIds: readonly string[];
}

export interface DecodedUgcpPackage {
  readonly manifest: UgcpManifest;
  readonly template: UgcpTemplateObject;
  readonly dependencies: UgcpNativeDependencies;
  readonly previewWebp?: Uint8Array;
  readonly canonicalBytes: Uint8Array;
  readonly canonicalDigest: string;
  /** SHA-256 of the envelope bytes, used for immutable packageId collisions. */
  readonly packageDigest: string;
  /** Original bytes were fully verified before this in-memory upgrade. */
  readonly migration?: UgcpSchemaMigration;
}

export interface UgcpSchemaMigration {
  readonly sourceSchemaVersion: 1;
  readonly targetSchemaVersion: typeof UGCP_SCHEMA_VERSION;
  readonly sourceCanonicalDigest: string;
  readonly sourcePackageDigest: string;
  readonly convertedActorColors: number;
}

export interface UgcpProjectLink {
  readonly featureId: string;
  readonly targetId: string;
  readonly sourceSlot?: string;
  readonly targetSlot?: string;
}

export interface UgcpProjectTemplateMember {
  readonly id: string;
  readonly native: UgcpNativeReference;
  readonly transform: UgcpRelativeTransform;
  readonly parameters: readonly UgcpTypedParameter[];
  readonly links: readonly UgcpProjectLink[];
}

export interface UgcpProjectTemplate {
  readonly rootId: string;
  readonly pivot: UgcpVector3;
  readonly objects: readonly UgcpProjectTemplateMember[];
}

export interface UgcpImportedDefinition {
  readonly id: string;
  readonly lineageId: string;
  readonly name: string;
  readonly canonicalDigest: string;
  /** Stored for byte comparison after a digest-index hit. */
  readonly canonicalBytes: Uint8Array;
  readonly template: UgcpProjectTemplate;
}

export interface UgcpPackageReceipt {
  readonly packageId: string;
  readonly packageDigest: string;
  readonly canonicalDigest: string;
  readonly sourceLineageId: string;
  readonly importedLineageId: string;
  readonly definitionId: string;
}

export interface UgcpImportState {
  readonly revision: number;
  readonly definitions: readonly UgcpImportedDefinition[];
  readonly packages: readonly UgcpPackageReceipt[];
}

export type UgcpLineageConflictMode = "reject" | "replace" | "fork";
export type UgcpAllocatedIdKind = "definition" | "template-root" | "object";

export interface UgcpImportRequest {
  readonly lineageConflict?: UgcpLineageConflictMode;
  /** Required for an explicit fork and required to differ from every known lineage. */
  readonly forkLineageId?: string;
  /** Called only after archive, schema, dependency, and conflict validation succeeds. */
  readonly allocateProjectId: (
    kind: UgcpAllocatedIdKind,
    packageLocalId: string,
    ordinal: number,
  ) => string;
}

export type UgcpImportStatus = "already-imported" | "idempotent" | "inserted" | "replaced" | "forked";

export interface UgcpImportPlan {
  readonly baseRevision: number;
  readonly status: UgcpImportStatus;
  readonly definition?: UgcpImportedDefinition;
  readonly replacedDefinitionId?: string;
  readonly receipt?: UgcpPackageReceipt;
  readonly idRemap: Readonly<Record<string, string>>;
}

export interface UgcpImportResult {
  readonly package: DecodedUgcpPackage;
  readonly plan: UgcpImportPlan;
  readonly state: UgcpImportState;
}
