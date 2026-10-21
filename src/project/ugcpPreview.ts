// 中文：UGCP 草稿预览与回写——包内局部 ID 与模板 Actor ID 的映射。
import {
  prefabTemplateObjects,
  randomUuid,
  type IdFactory,
  type PrefabObjectTemplate,
} from "./model";
import { prefabEditorSnapshot, type PrefabEditorDraft } from "./prefabEditor";
import {
  importedUgcpDefinitionToPrefabTemplate,
  prefabObjectTemplateToUgcpTemplateObject,
  PROJECT_UGCP_GROUP_LINK_FEATURE_ID,
  PROJECT_UGCP_PAIR_LINK_FEATURE_ID,
  PROJECT_UGCP_PARAMETER_SCHEMA_ID,
  PROJECT_UGCP_PARAMETER_SCHEMA_VERSION,
} from "./projectUgcp";
import {
  decodeUgcp,
  decodeUgcpStandalone,
  encodeUgcp,
  normalizeUgcpDependencies,
} from "./ugcpCodec";
import { EMPTY_UGCP_IMPORT_STATE, planUgcpImport } from "./ugcpImport";
import {
  UgcpError,
  type DecodedUgcpPackage,
  type UgcpAllocatedIdKind,
  type UgcpDependencyPolicy,
  type UgcpExporterIdentity,
  type UgcpImportRequest,
  type UgcpNativeReference,
} from "./ugcpTypes";

export interface PreparedUgcpPrefabPreview {
  readonly packageId: string;
  readonly canonicalDigest: string;
  readonly definitionName: string;
  readonly template: PrefabObjectTemplate;
  readonly sourcePackage: DecodedUgcpPackage;
  /** Live Prefab template Actor ID -> package-local member ID. */
  readonly packageLocalIdByTemplateActorId: ReadonlyMap<string, string>;
}

export interface PrepareUgcpPrefabDraftWriteOptions {
  readonly packageId?: string;
  readonly exportedAt: string;
  readonly exporter: UgcpExporterIdentity;
  readonly idFactory?: IdFactory;
}

export interface PreparedUgcpPrefabDraftWrite {
  readonly archive: Uint8Array;
  readonly package: DecodedUgcpPackage;
  readonly sourceTemplate: PrefabObjectTemplate;
  readonly templateActorIdByEditorId: ReadonlyMap<number, string>;
  readonly packageLocalIdByTemplateActorId: ReadonlyMap<string, string>;
}

function previewProjectId(
  kind: UgcpAllocatedIdKind,
  _packageLocalId: string,
  ordinal: number,
): string {
  return `ugcp-preview:${kind}:${ordinal}`;
}

// 中文：解码并完整重映射为一次性预览模板；未提供策略时按独立包处理。
/**
 * Decode and fully remap one package into a disposable Prefab template.
 *
 * Without a policy this is a true standalone decode: archive safety, schema,
 * declarations and digests are still enforced, while target-project
 * compatibility is intentionally deferred until an explicit import.
 */
export async function prepareUgcpPrefabPreview(
  archive: Uint8Array,
  dependencyPolicy?: UgcpDependencyPolicy,
  allocateProjectId: UgcpImportRequest["allocateProjectId"] = previewProjectId,
): Promise<PreparedUgcpPrefabPreview> {
  const source = dependencyPolicy
    ? await decodeUgcp(archive, dependencyPolicy)
    : await decodeUgcpStandalone(archive);
  const plan = planUgcpImport(source, EMPTY_UGCP_IMPORT_STATE, { allocateProjectId });
  const definition = plan.definition;
  if (!definition) {
    throw new UgcpError("INVALID_REMAP", "UGCP 草稿预览未生成预制件定义。\n");
  }

  const packageLocalIdByTemplateActorId = new Map<string, string>();
  for (const member of source.template.objects) {
    const templateActorId = plan.idRemap[member.localId];
    if (!templateActorId) {
      throw new UgcpError("INVALID_REMAP", "UGCP 草稿预览缺少结构体局部 ID 映射。\n");
    }
    packageLocalIdByTemplateActorId.set(templateActorId, member.localId);
  }

  return Object.freeze({
    packageId: source.manifest.packageId,
    canonicalDigest: source.canonicalDigest,
    definitionName: definition.name,
    template: importedUgcpDefinitionToPrefabTemplate(definition),
    sourcePackage: source,
    packageLocalIdByTemplateActorId,
  });
}

function nextSourceContentRevision(source: DecodedUgcpPackage): number {
  const revision = source.manifest.provenance.sourceContentRevision + 1;
  if (!Number.isSafeInteger(revision)) {
    throw new UgcpError("INVALID_REMAP", "UGCP 来源内容版本已达到可保存上限。\n");
  }
  return revision;
}

function draftDependencies(
  source: DecodedUgcpPackage,
  template: PrefabObjectTemplate,
) {
  const parameterSchemas = new Map(source.dependencies.parameterSchemas.map((entry) => [
    `${entry.schemaId}\0${entry.schemaVersion}`,
    entry,
  ]));
  parameterSchemas.set(
    `${PROJECT_UGCP_PARAMETER_SCHEMA_ID}\0${PROJECT_UGCP_PARAMETER_SCHEMA_VERSION}`,
    {
      schemaId: PROJECT_UGCP_PARAMETER_SCHEMA_ID,
      schemaVersion: PROJECT_UGCP_PARAMETER_SCHEMA_VERSION,
    },
  );
  const linkFeatureIds = new Set(source.dependencies.linkFeatureIds);
  for (const link of template.links) {
    linkFeatureIds.add(link.kind === "pair"
      ? PROJECT_UGCP_PAIR_LINK_FEATURE_ID
      : PROJECT_UGCP_GROUP_LINK_FEATURE_ID);
  }
  return normalizeUgcpDependencies({
    ...source.dependencies,
    itemIds: [...new Set([...source.dependencies.itemIds, ...template.actors.map((actor) => actor.itemId)])],
    parameterSchemas: [...parameterSchemas.values()],
    linkFeatureIds: [...linkFeatureIds],
  });
}

// 中文：先完整编码草稿，再交给调用方执行文件写入。
/** Encode one draft completely before a caller attempts any file write. */
export async function prepareUgcpPrefabDraftWrite(
  draft: PrefabEditorDraft,
  sourcePackage: DecodedUgcpPackage,
  sourcePackageLocalIdByTemplateActorId: ReadonlyMap<string, string>,
  options: PrepareUgcpPrefabDraftWriteOptions,
): Promise<PreparedUgcpPrefabDraftWrite> {
  const snapshot = prefabEditorSnapshot(draft, options.idFactory ?? randomUuid);
  const usedLocalIds = new Set<string>([sourcePackage.template.localId]);
  const packageLocalIdByTemplateActorId = new Map<string, string>();
  for (const actorId of snapshot.template.memberActorIds) {
    const localId = sourcePackageLocalIdByTemplateActorId.get(actorId) ?? actorId;
    if (usedLocalIds.has(localId)) {
      throw new UgcpError("INVALID_REMAP", `UGCP 草稿生成了重复的包内局部 ID：${localId}\n`);
    }
    usedLocalIds.add(localId);
    packageLocalIdByTemplateActorId.set(actorId, localId);
  }

  const sourceMemberByLocalId = new Map(sourcePackage.template.objects.map((member) => [member.localId, member]));
  const nativeByActorId = new Map<string, UgcpNativeReference>();
  for (const actor of snapshot.template.actors) {
    const sourceLocalId = sourcePackageLocalIdByTemplateActorId.get(actor.id);
    const sourceMember = sourceLocalId ? sourceMemberByLocalId.get(sourceLocalId) : undefined;
    if (sourceMember) nativeByActorId.set(actor.id, { ...sourceMember.native });
  }
  const objectGroupLocalIdByObjectId = new Map(
    prefabTemplateObjects(snapshot.template).map((object) => [object.id, object.id]),
  );
  const template = prefabObjectTemplateToUgcpTemplateObject(snapshot.template, {
    rootLocalId: sourcePackage.template.localId,
    localIdByActorId: packageLocalIdByTemplateActorId,
    nativeByActorId,
    objectGroupLocalIdByObjectId,
  });
  const dependencies = draftDependencies(sourcePackage, snapshot.template);
  const packageId = options.packageId ?? randomUuid();
  if (packageId === sourcePackage.manifest.packageId) {
    throw new UgcpError("PACKAGE_ID_CONFLICT", "修改后的 UGCP 必须使用新的 packageId。\n");
  }
  const archive = await encodeUgcp({
    packageId,
    definitionLineageId: sourcePackage.manifest.definitionLineageId,
    provenance: {
      originProjectId: sourcePackage.manifest.provenance.originProjectId,
      originDefinitionId: sourcePackage.manifest.provenance.originDefinitionId,
      sourceContentRevision: nextSourceContentRevision(sourcePackage),
      parentPackageId: sourcePackage.manifest.packageId,
      parentCanonicalDigest: sourcePackage.canonicalDigest,
      exportedAt: options.exportedAt,
      exporter: options.exporter,
    },
    template,
    dependencies,
  });
  // Decode the exact candidate that will be handed to the filesystem. This
  // catches any encoder/envelope regression before the original file is opened.
  const verified = await decodeUgcpStandalone(archive);
  return Object.freeze({
    archive,
    package: verified,
    sourceTemplate: snapshot.template,
    templateActorIdByEditorId: snapshot.templateActorIdByEditorId,
    packageLocalIdByTemplateActorId,
  });
}
