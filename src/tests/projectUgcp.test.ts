// @vitest-environment node
import { createHash } from "node:crypto";
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import { openArchiveEnvelope } from "../data/ugc/archiveEnvelope";
import {
  CUGC_BASE_REQUIRED_FEATURES,
  CUGC_PREFAB_UGCP_METADATA_FEATURE,
  decodeCugc,
  encodeCugc,
  type CugcJsonObject,
  type CugcProjectPayload,
} from "../project/cugc";
import {
  ProjectDomainError,
  ProjectModel,
  type ActorRecord,
  type IdFactory,
  type NativeBaselineDescriptor as ProjectNativeBaselineDescriptor,
  type NewActorRecord,
} from "../project/model";
import { createPrefabEditorDraft, layoutStandalonePrefabEditor } from "../project/prefabEditor";
import {
  NATIVE_V7_DEFAULT_PROFILE,
  OpaqueNativeBaseline,
  type NativeBaselineDescriptor,
} from "../project/nativeBaseline";
import { buildCugcProjectPayload, ProjectPersistenceError, restoreProjectFromCugc } from "../project/projectPersistence";
import {
  PROJECT_UGCP_GROUP_LINK_FEATURE_ID,
  PROJECT_UGCP_PAIR_LINK_FEATURE_ID,
  PROJECT_UGCP_PARAMETER_SCHEMA_ID,
  PROJECT_UGCP_PARAMETER_SCHEMA_VERSION,
  UGCP_MANIFEST_PATH,
  UGCP_TEMPLATE_PATH,
  UgcpError,
  decodeUgcp,
  exportProjectPrefabUgcp,
  finalizeProjectPrefabUgcp,
  importProjectPrefabUgcp,
  prepareProjectPrefabUgcp,
  prepareUgcpPrefabDraftWrite,
  prepareUgcpPrefabPreview,
  type PreparedProjectPrefabUgcp,
  type UgcpDependencyPolicy,
} from "../project/ugcp";

const NATIVE_BYTES = Uint8Array.from([7, 13, 3, 0, 0, 0]);
const NATIVE_DIGEST = createHash("sha256").update(NATIVE_BYTES).digest("hex");
const SOURCE_PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const CUGC_COMMIT_ID = "22222222-2222-4222-8222-222222222222";

const BASELINE: ProjectNativeBaselineDescriptor = {
  source: "generated",
  path: "native/base.data",
  profileId: NATIVE_V7_DEFAULT_PROFILE.profileId,
  profileRevision: NATIVE_V7_DEFAULT_PROFILE.profileRevision,
  gameBuildId: NATIVE_V7_DEFAULT_PROFILE.gameBuildId,
  dataFileVersion: NATIVE_V7_DEFAULT_PROFILE.dataFileVersion,
  baseGameMode: 13,
  baseMapSize: 128,
  byteLength: NATIVE_BYTES.byteLength,
  sha256: NATIVE_DIGEST,
  writerBuildId: NATIVE_V7_DEFAULT_PROFILE.writerBuildId,
  parserBuildId: NATIVE_V7_DEFAULT_PROFILE.parserBuildId,
  sourceActorCount: 3,
  sourceAnchorDigest: "ab".repeat(32),
};

const POLICY: UgcpDependencyPolicy = {
  nativeProfiles: [{
    profileId: NATIVE_V7_DEFAULT_PROFILE.profileId,
    dataFileVersion: NATIVE_V7_DEFAULT_PROFILE.dataFileVersion,
    gameModes: [13],
  }],
  itemIds: [7, 63, 99],
  actorClassIds: [],
  parameterSchemas: [{
    schemaId: PROJECT_UGCP_PARAMETER_SCHEMA_ID,
    schemaVersion: PROJECT_UGCP_PARAMETER_SCHEMA_VERSION,
  }],
  linkFeatureIds: [PROJECT_UGCP_PAIR_LINK_FEATURE_ID, PROJECT_UGCP_GROUP_LINK_FEATURE_ID],
  featureIds: [],
};

function ids(prefix: string): IdFactory {
  let next = 0;
  return () => `${prefix}-${++next}`;
}

function actor(
  id: string,
  itemId: number,
  transform: ActorRecord["transform"],
  color: ActorRecord["color"],
  params: readonly number[],
): NewActorRecord {
  return { id, itemId, actorId: 100, transform, color, params };
}

function model(
  projectId: string,
  actors: readonly NewActorRecord[] = [],
  idFactory: IdFactory = ids(projectId),
): ProjectModel {
  return ProjectModel.create({
    id: projectId,
    name: projectId,
    settings: {
      mapName: "UGCP vertical slice",
      gameMode: 13,
      mapSize: 128,
      skyLevelNameIndex: 0,
      groundNameIndex: 0,
    },
    nativeBaseline: { ...BASELINE, sourceActorCount: actors.length },
    actors,
  }, { idFactory });
}

function sourceModel(): {
  model: ProjectModel;
  definitionId: string;
  templateActorIds: Readonly<Record<string, string>>;
} {
  const source = model(SOURCE_PROJECT_ID, [
    actor("secret-source-a", 63, { mode: 1, cell: [0, 0, 0], rotationIndex: 1 }, [255, 128, 0], [10]),
    actor("secret-source-b", 7, {
      mode: 2,
      location: [250, 50, 25],
      scale: [2, 1, 0.5],
      rotation: [10, 90, 20],
    }, null, [20, 21]),
    actor("secret-source-c", 99, {
      mode: 3,
      location: [300, 100, 50],
      scale: [2, 3, 4],
    }, [0, 64, 255], []),
  ], ids("source-generated"));
  source.commands.replaceProjectLinks([
    { kind: "pair", mainActorId: "secret-source-a", childActorIds: ["secret-source-b"] },
    { kind: "group", mainActorId: "secret-source-a", childActorIds: ["secret-source-c", "secret-source-b"] },
  ]);
  const objectId = source.commands.createSceneObject({
    id: "secret-object-id",
    name: "Portable trio",
    memberActorIds: ["secret-source-a", "secret-source-b", "secret-source-c"],
    origin: [150, 50, 25],
  });
  const created = source.commands.createPrefabDefinitionFromObject(objectId, {
    id: "secret-definition-id",
    name: "Portable trio",
  });
  return { model: source, definitionId: created.definitionId, templateActorIds: created.templateActorIdMap };
}

async function exported(
  source: ProjectModel,
  definitionId: string,
  packageId: string,
  overrides: Partial<Parameters<typeof exportProjectPrefabUgcp>[2]> = {},
): Promise<PreparedProjectPrefabUgcp & {
  readonly command: Awaited<ReturnType<typeof finalizeProjectPrefabUgcp>>;
}> {
  const prepared = await prepareProjectPrefabUgcp(source, definitionId, {
    packageId,
    lineageId: "portable-trio-lineage",
    templateRootId: "source-template-root",
    exportedAt: "2026-08-26T01:02:03.000Z",
    exporter: {
      productVersion: "V0.0.3",
      packageVersion: "0.0.3",
      ugcpSchemaVersion: 1,
      commit: "test-commit",
    },
    ...overrides,
  });
  const command = await finalizeProjectPrefabUgcp(source, prepared, prepared.archive);
  return Object.freeze({ ...prepared, command });
}

function targetAllocator(prefix: string): IdFactory & ((kind: string, localId: string, ordinal: number) => string) {
  return ((kind: string, localId: string, ordinal: number) => `${prefix}.${kind}.${localId}.${ordinal}`) as
    IdFactory & ((kind: string, localId: string, ordinal: number) => string);
}

function opaqueBaseline(actorCount = 3): OpaqueNativeBaseline {
  void actorCount;
  const descriptor: NativeBaselineDescriptor = {
    source: BASELINE.source,
    path: BASELINE.path,
    profileId: BASELINE.profileId,
    profileRevision: BASELINE.profileRevision,
    gameBuildId: BASELINE.gameBuildId,
    dataFileVersion: BASELINE.dataFileVersion,
    baseGameMode: BASELINE.baseGameMode,
    byteLength: BASELINE.byteLength,
    sha256: BASELINE.sha256,
    writerBuildId: BASELINE.writerBuildId,
    parserBuildId: BASELINE.parserBuildId,
  };
  return new OpaqueNativeBaseline(descriptor, NATIVE_BYTES);
}

function cugcPayload(project: ProjectModel, requiredFeatures?: readonly string[]): CugcProjectPayload {
  return buildCugcProjectPayload(project, [], opaqueBaseline(), {
    commitId: CUGC_COMMIT_ID,
    createdBy: { app: "Map Engine", packageVersion: "0.0.3", commit: "test-commit" },
    persistedRevision: project.currentRevision,
    ...(requiredFeatures === undefined ? {} : { requiredFeatures }),
  });
}

async function restore(payload: CugcProjectPayload) {
  const archive = await encodeCugc(payload);
  const decoded = await decodeCugc(archive, {
    nativeParser: () => ({
      dataFileVersion: BASELINE.dataFileVersion,
      gameMode: BASELINE.baseGameMode,
      actorCount: 3,
      parserBuildId: BASELINE.parserBuildId,
    }),
  });
  return restoreProjectFromCugc(decoded);
}

function expectUgcpCode(error: unknown, code: UgcpError["code"]): boolean {
  expect(error).toBeInstanceOf(UgcpError);
  expect((error as UgcpError).code).toBe(code);
  return true;
}

describe("ProjectModel UGCP vertical slice", () => {
  it("keeps prepare/cancel/write-failure read-only and records a receipt only after exact bytes are finalized", async () => {
    const fixture = sourceModel();
    fixture.model.commands.acknowledgeSaved(fixture.model.currentRevision);
    const before = fixture.model.toSnapshot();
    const beforeRevision = fixture.model.currentRevision;

    const cancelled = await prepareProjectPrefabUgcp(fixture.model, fixture.definitionId, {
      packageId: "package-cancelled",
      lineageId: "portable-trio-lineage",
      templateRootId: "source-template-root",
      exportedAt: "2026-08-26T01:02:03.000Z",
      exporter: {
        productVersion: "V0.0.3",
        packageVersion: "0.0.3",
        ugcpSchemaVersion: 1,
        commit: "test-commit",
      },
    });
    // Cancelling the picker or failing its write means finalize is never called.
    expect(fixture.model.currentRevision).toBe(beforeRevision);
    expect(fixture.model.dirty).toBe(false);
    expect(fixture.model.toSnapshot()).toEqual(before);
    expect(fixture.model.prefabDefinition(fixture.definitionId)?.exchange).toBeUndefined();

    const corruptedWrite = Uint8Array.from(cancelled.archive);
    corruptedWrite[corruptedWrite.length - 1] ^= 0xff;
    await expect(finalizeProjectPrefabUgcp(fixture.model, cancelled, corruptedWrite)).rejects.toSatisfy(
      (error: unknown) => expectUgcpCode(error, "DIGEST_MISMATCH"),
    );
    expect(fixture.model.currentRevision).toBe(beforeRevision);
    expect(fixture.model.prefabDefinition(fixture.definitionId)?.exchange).toBeUndefined();

    const command = await finalizeProjectPrefabUgcp(fixture.model, cancelled, cancelled.archive);
    expect(command).toEqual({ status: "exported", changed: true, definitionId: fixture.definitionId });
    expect(fixture.model.currentRevision).toBe(beforeRevision + 1);
    expect(fixture.model.prefabDefinition(fixture.definitionId)?.exchange?.packageReceipts).toHaveLength(1);
  });

  it("exports portable actors, transforms, parameters, and ordered native links in one undoable metadata command", async () => {
    const fixture = sourceModel();
    fixture.model.commands.createPrefabInstance(fixture.definitionId, { id: "source-instance-id" });
    fixture.model.commands.acknowledgeSaved(fixture.model.currentRevision);
    const beforeRevision = fixture.model.currentRevision;

    const result = await exported(fixture.model, fixture.definitionId, "package-export-1");
    const decoded = await decodeUgcp(result.archive, POLICY);
    expect(result.command).toEqual({ status: "exported", changed: true, definitionId: fixture.definitionId });
    expect(fixture.model.currentRevision).toBe(beforeRevision + 1);
    expect(fixture.model.dirty).toBe(true);
    expect(decoded.template.localId).toBe("root");
    expect(decoded.template.objects.map((entry) => entry.localId)).toEqual([
      "object-000000",
      "object-000001",
      "object-000002",
    ]);
    const portableJson = JSON.stringify(decoded.template);
    for (const secret of [
      "secret-definition-id",
      "secret-object-id",
      "secret-source-a",
      "secret-source-b",
      "secret-source-c",
      ...Object.values(fixture.templateActorIds),
    ]) {
      expect(portableJson).not.toContain(secret);
    }
    expect(decoded.template.pivot).toEqual([150, 50, 25]);
    expect(decoded.template.objects[0]).toMatchObject({
      native: { itemId: 63 },
      transform: { translation: [-100, 0, -25], rotation: [0, 90, 0], scale: [1, 1, 1] },
    });
    expect(decoded.template.objects[0].parameters.map((entry) => entry.key)).toEqual([
      "color",
      "object-id",
      "object-name",
      "param-000000",
      "transform-mode",
    ]);
    expect(decoded.template.objects[0].links).toEqual([
      {
        featureId: PROJECT_UGCP_GROUP_LINK_FEATURE_ID,
        targetLocalId: "object-000001",
        sourceSlot: "group-000001-child-000001",
      },
      {
        featureId: PROJECT_UGCP_GROUP_LINK_FEATURE_ID,
        targetLocalId: "object-000002",
        sourceSlot: "group-000001-child-000000",
      },
      {
        featureId: PROJECT_UGCP_PAIR_LINK_FEATURE_ID,
        targetLocalId: "object-000001",
        sourceSlot: "pair-000000",
      },
    ]);
    expect(fixture.model.prefabDefinition(fixture.definitionId)?.exchange).toMatchObject({
      lineageId: "portable-trio-lineage",
      templateRootId: "source-template-root",
      canonicalDigest: result.canonicalDigest,
      canonicalContentRevision: 1,
      packageReceipts: [{ packageId: "package-export-1" }],
    });

    expect(fixture.model.commands.undo()).toBe(true);
    expect(fixture.model.prefabDefinition(fixture.definitionId)?.exchange).toBeUndefined();
    expect(fixture.model.prefabInstance("source-instance-id")?.definitionId).toBe(fixture.definitionId);
    expect(fixture.model.commands.redo()).toBe(true);
    expect(fixture.model.prefabDefinition(fixture.definitionId)?.exchange?.canonicalDigest).toBe(result.canonicalDigest);
  });

  it("builds a deterministic standalone draft preview without writing Project history", async () => {
    const fixture = sourceModel();
    const exportedPackage = await exported(fixture.model, fixture.definitionId, "package-preview-1");
    const snapshotBefore = fixture.model.toSnapshot();
    const revisionBefore = fixture.model.currentRevision;
    const undoDepthBefore = fixture.model.undoDepth;

    const first = await prepareUgcpPrefabPreview(exportedPackage.archive, POLICY);
    const second = await prepareUgcpPrefabPreview(exportedPackage.archive, POLICY);

    expect(first).toEqual(second);
    expect(first).toMatchObject({
      packageId: "package-preview-1",
      canonicalDigest: exportedPackage.canonicalDigest,
      definitionName: "Portable trio",
    });
    expect(first.template.actors.map((actor) => actor.id)).toEqual([
      "ugcp-preview:object:0",
      "ugcp-preview:object:1",
      "ugcp-preview:object:2",
    ]);
    expect(first.template.actors).toHaveLength(3);
    expect(first.template.links).toHaveLength(2);
    expect(fixture.model.currentRevision).toBe(revisionBefore);
    expect(fixture.model.undoDepth).toBe(undoDepthBefore);
    expect(fixture.model.toSnapshot()).toEqual(snapshotBefore);

    await expect(prepareUgcpPrefabPreview(exportedPackage.archive, {
      ...POLICY,
      itemIds: [7, 63],
    })).rejects.toSatisfy((error: unknown) => expectUgcpCode(error, "UNKNOWN_DEPENDENCY"));
    expect(fixture.model.currentRevision).toBe(revisionBefore);
    expect(fixture.model.toSnapshot()).toEqual(snapshotBefore);
  });

  it("re-encodes an edited standalone draft as a new package in the same lineage", async () => {
    const fixture = sourceModel();
    const exportedPackage = await exported(fixture.model, fixture.definitionId, "package-edit-source");
    const preview = await prepareUgcpPrefabPreview(exportedPackage.archive);
    const layout = layoutStandalonePrefabEditor(preview.template);
    const draft = createPrefabEditorDraft(preview.template, layout.grid, {
      editorCellOffset: layout.editorCellOffset,
    });
    const firstEditorId = draft.templateActorIdByEditorId.keys().next().value;
    expect(firstEditorId).toBeTypeOf("number");
    draft.model.move([firstEditorId!], [0, 1, 0]);
    const addedEditorId = draft.model.place({
      itemId: 7,
      cell: [10, 10, 1],
      rotationIndex: 0,
      color: null,
    });
    expect(addedEditorId).not.toBeNull();

    let nextId = 0;
    const prepared = await prepareUgcpPrefabDraftWrite(
      draft,
      preview.sourcePackage,
      preview.packageLocalIdByTemplateActorId,
      {
        packageId: "package-edit-result",
        exportedAt: "2026-08-29T12:00:00.000Z",
        exporter: {
          productVersion: "V0.0.3",
          packageVersion: "0.0.3",
          ugcpSchemaVersion: 1,
          commit: "draft-edit-test",
        },
        idFactory: () => `draft-new-${++nextId}`,
      },
    );
    const decoded = await decodeUgcp(prepared.archive, POLICY);

    expect(decoded.manifest.packageId).toBe("package-edit-result");
    expect(decoded.manifest.definitionLineageId).toBe(exportedPackage.source.definitionLineageId);
    expect(decoded.manifest.provenance).toMatchObject({
      parentPackageId: "package-edit-source",
      parentCanonicalDigest: preview.canonicalDigest,
      sourceContentRevision: preview.sourcePackage.manifest.provenance.sourceContentRevision + 1,
      exportedAt: "2026-08-29T12:00:00.000Z",
    });
    expect(decoded.template.objects.map((member) => member.localId)).toEqual(
      [...preview.sourcePackage.template.objects.map((member) => member.localId), "draft-new-1"].sort(),
    );
    expect(decoded.canonicalDigest).not.toBe(preview.canonicalDigest);
    expect(prepared.sourceTemplate.actors[0].transform).not.toEqual(preview.template.actors[0].transform);
    expect(draft.model.dirty).toBe(true);

    draft.model.move([addedEditorId!], [1, 0, 0]);
    const second = await prepareUgcpPrefabDraftWrite(
      {
        model: draft.model,
        sourceTemplate: prepared.sourceTemplate,
        templateActorIdByEditorId: prepared.templateActorIdByEditorId,
        editorCellOffset: draft.editorCellOffset,
      },
      prepared.package,
      prepared.packageLocalIdByTemplateActorId,
      {
        packageId: "package-edit-result-2",
        exportedAt: "2026-08-29T12:05:00.000Z",
        exporter: {
          productVersion: "V0.0.3",
          packageVersion: "0.0.3",
          ugcpSchemaVersion: 1,
          commit: "draft-edit-test",
        },
        idFactory: () => `unexpected-new-${++nextId}`,
      },
    );
    expect(second.package.manifest.provenance.parentPackageId).toBe("package-edit-result");
    expect(second.package.template.objects.map((member) => member.localId)).toContain("draft-new-1");
    expect(second.packageLocalIdByTemplateActorId.get("draft-new-1")).toBe("draft-new-1");
  });

  it("imports a real Definition atomically and preserves it through snapshot, Undo, and Redo", async () => {
    const fixture = sourceModel();
    const packageOne = await exported(fixture.model, fixture.definitionId, "package-import-1");
    const target = model("target-project", [], ids("target-fallback"));
    target.commands.acknowledgeSaved(0);

    const imported = await importProjectPrefabUgcp(target, packageOne.archive, POLICY, {
      allocateProjectId: targetAllocator("target"),
    });
    expect(imported.plan.status).toBe("inserted");
    expect(imported.command.changed).toBe(true);
    expect(target.currentRevision).toBe(1);
    expect(target.dirty).toBe(true);
    const definitionId = imported.command.definitionId!;
    const definition = target.prefabDefinition(definitionId)!;
    expect(definition.contentRevision).toBe(1);
    expect(definition.objectTemplate.actors).toHaveLength(3);
    expect(definition.objectTemplate.actors.map((entry) => entry.transform)).toEqual(
      fixture.model.prefabDefinition(fixture.definitionId)?.objectTemplate.actors.map((entry) => entry.transform),
    );
    expect(definition.objectTemplate.actors.map((entry) => entry.color)).toEqual([
      [255, 128, 0],
      null,
      [0, 64, 255],
    ]);
    expect(definition.objectTemplate.actors.map((entry) => entry.params)).toEqual([[10], [20, 21], []]);
    expect(definition.objectTemplate.links.map((entry) => entry.kind)).toEqual(["pair", "group"]);
    expect(definition.objectTemplate.objects).toEqual([{
      id: expect.any(String),
      name: "Portable trio",
      memberActorIds: definition.objectTemplate.memberActorIds,
    }]);
    expect(definition.exchange).toMatchObject({
      lineageId: "portable-trio-lineage",
      canonicalDigest: packageOne.canonicalDigest,
      packageReceipts: [{ packageId: "package-import-1", definitionId }],
    });
    expect(target.toSnapshot().prefabDefinitions[0].exchange).toEqual(definition.exchange);

    expect(target.commands.undo()).toBe(true);
    expect(target.prefabDefinitions).toEqual([]);
    expect(target.commands.redo()).toBe(true);
    expect(target.prefabDefinition(definitionId)?.exchange).toEqual(definition.exchange);
  });

  it("handles already-imported and same-canonical packages without reallocating or changing Definition content", async () => {
    const fixture = sourceModel();
    const first = await exported(fixture.model, fixture.definitionId, "package-idempotent-1");
    const target = model("target-idempotent");
    const allocation = vi.fn(targetAllocator("idem"));
    const inserted = await importProjectPrefabUgcp(target, first.archive, POLICY, { allocateProjectId: allocation });
    const definitionId = inserted.command.definitionId!;
    const revisionAfterInsert = target.currentRevision;
    const callsAfterInsert = allocation.mock.calls.length;

    const duplicate = await importProjectPrefabUgcp(target, first.archive, POLICY, { allocateProjectId: allocation });
    expect(duplicate.plan.status).toBe("already-imported");
    expect(duplicate.command.changed).toBe(false);
    expect(target.currentRevision).toBe(revisionAfterInsert);
    expect(allocation).toHaveBeenCalledTimes(callsAfterInsert);

    const second = await exported(fixture.model, fixture.definitionId, "package-idempotent-2", {
      exportedAt: "2026-08-26T02:02:03.000Z",
    });
    const contentRevision = target.prefabDefinition(definitionId)!.contentRevision;
    const idempotent = await importProjectPrefabUgcp(target, second.archive, POLICY, { allocateProjectId: allocation });
    expect(idempotent.plan.status).toBe("idempotent");
    expect(idempotent.command.changed).toBe(true);
    expect(target.currentRevision).toBe(revisionAfterInsert + 1);
    expect(target.prefabDefinition(definitionId)?.contentRevision).toBe(contentRevision);
    expect(target.prefabDefinition(definitionId)?.exchange?.packageReceipts.map((entry) => entry.packageId)).toEqual([
      "package-idempotent-1",
      "package-idempotent-2",
    ]);
    expect(allocation).toHaveBeenCalledTimes(callsAfterInsert);
  });

  it("rejects a changed same-lineage package with zero writes, then replaces in one undoable command while retaining references", async () => {
    const fixture = sourceModel();
    const first = await exported(fixture.model, fixture.definitionId, "package-conflict-1");
    const target = model("target-conflict");
    const inserted = await importProjectPrefabUgcp(target, first.archive, POLICY, {
      allocateProjectId: targetAllocator("conflict-first"),
    });
    const definitionId = inserted.command.definitionId!;
    target.commands.createPrefabInstance(definitionId, { id: "retained-instance" });

    const sourceTemplateActor = fixture.templateActorIds["secret-source-b"];
    fixture.model.commands.editPrefabTemplateActor(fixture.definitionId, sourceTemplateActor, { params: [999] });
    const changed = await exported(fixture.model, fixture.definitionId, "package-conflict-2", {
      exportedAt: "2026-08-26T03:02:03.000Z",
    });
    const snapshotBeforeReject = target.toSnapshot();
    const revisionBeforeReject = target.currentRevision;
    const rejectedAllocator = vi.fn(targetAllocator("must-not-run"));
    await expect(importProjectPrefabUgcp(target, changed.archive, POLICY, {
      allocateProjectId: rejectedAllocator,
    })).rejects.toSatisfy((error: unknown) => expectUgcpCode(error, "LINEAGE_CONTENT_CONFLICT"));
    expect(rejectedAllocator).not.toHaveBeenCalled();
    expect(target.currentRevision).toBe(revisionBeforeReject);
    expect(target.toSnapshot()).toEqual(snapshotBeforeReject);

    const oldDefinition = target.prefabDefinition(definitionId)!;
    const replaced = await importProjectPrefabUgcp(target, changed.archive, POLICY, {
      lineageConflict: "replace",
      allocateProjectId: targetAllocator("replacement"),
    });
    expect(replaced.plan.status).toBe("replaced");
    expect(replaced.command.definitionId).toBe(definitionId);
    expect(target.currentRevision).toBe(revisionBeforeReject + 1);
    expect(target.prefabInstance("retained-instance")?.definitionId).toBe(definitionId);
    expect(target.prefabDefinition(definitionId)?.contentRevision).toBe(oldDefinition.contentRevision + 1);
    expect(target.prefabDefinition(definitionId)?.objectTemplate.actors[1].params).toEqual([999]);

    expect(target.commands.undo()).toBe(true);
    expect(target.prefabDefinition(definitionId)?.contentRevision).toBe(oldDefinition.contentRevision);
    expect(target.prefabDefinition(definitionId)?.objectTemplate.actors[1].params).toEqual([20, 21]);
    expect(target.prefabInstance("retained-instance")?.definitionId).toBe(definitionId);

    const forked = await importProjectPrefabUgcp(target, changed.archive, POLICY, {
      lineageConflict: "fork",
      forkLineageId: "portable-trio-local-fork",
      allocateProjectId: targetAllocator("fork"),
    });
    expect(forked.plan.status).toBe("forked");
    expect(forked.command.definitionId).not.toBe(definitionId);
    expect(target.prefabDefinitions).toHaveLength(2);
    expect(target.prefabDefinition(forked.command.definitionId!)?.exchange).toMatchObject({
      lineageId: "portable-trio-local-fork",
      packageReceipts: [{
        packageId: "package-conflict-2",
        sourceLineageId: "portable-trio-lineage",
        importedLineageId: "portable-trio-local-fork",
      }],
    });
  });

  it("rejects Replace with zero project writes when it would invalidate an existing instance transform", async () => {
    const source = model("source-scalable", [
      actor("source-free", 7, {
        mode: 2,
        location: [0, 0, 0],
        scale: [1, 1, 1],
        rotation: [0, 0, 0],
      }, null, []),
    ], ids("source-scalable-id"));
    const objectId = source.commands.createSceneObject({
      id: "source-scalable-object",
      name: "Scalable source",
      memberActorIds: ["source-free"],
    });
    const created = source.commands.createPrefabDefinitionFromObject(objectId, {
      id: "source-scalable-definition",
      name: "Scalable source",
    });
    const templateActorId = created.templateActorIdMap["source-free"];
    const first = await exported(source, created.definitionId, "package-scalable-first");
    const target = model("target-scaled-replace");
    const inserted = await importProjectPrefabUgcp(target, first.archive, POLICY, {
      allocateProjectId: targetAllocator("scaled-first"),
    });
    const definitionId = inserted.command.definitionId!;
    target.commands.createPrefabInstance(definitionId, {
      id: "retained-scaled-instance",
      transform: { translation: [10, 20, 30], rotation: [0, 0, 0], scale: [2, 2, 2] },
    });

    source.commands.editPrefabTemplateActor(created.definitionId, templateActorId, {
      transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 },
    });
    const incompatible = await exported(source, created.definitionId, "package-scalable-incompatible");
    const snapshotBefore = target.toSnapshot();
    const revisionBefore = target.currentRevision;
    const undoDepthBefore = target.undoDepth;
    const redoDepthBefore = target.redoDepth;
    await expect(importProjectPrefabUgcp(target, incompatible.archive, POLICY, {
      lineageConflict: "replace",
      allocateProjectId: targetAllocator("scaled-replacement"),
    })).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(ProjectDomainError);
      expect((error as ProjectDomainError).code).toBe("PREFAB_TRANSFORM_UNSUPPORTED");
      return true;
    });

    expect(target.toSnapshot()).toEqual(snapshotBefore);
    expect(target.currentRevision).toBe(revisionBefore);
    expect(target.undoDepth).toBe(undoDepthBefore);
    expect(target.redoDepth).toBe(redoDepthBefore);
    expect(target.prefabInstance("retained-scaled-instance")?.instanceTransform.scale).toEqual([2, 2, 2]);
  });

  it("rejects stale async export/import plans without partially committing exchange metadata or Definitions", async () => {
    const exportFixture = sourceModel();
    const exportRevision = exportFixture.model.currentRevision;
    const pendingExport = exported(exportFixture.model, exportFixture.definitionId, "package-stale-export");
    exportFixture.model.commands.updateProjectSettings({ mapName: "concurrent export edit" });
    await expect(pendingExport).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(ProjectDomainError);
      expect((error as ProjectDomainError).code).toBe("PROJECT_PLAN_STALE");
      return true;
    });
    expect(exportFixture.model.currentRevision).toBe(exportRevision + 1);
    expect(exportFixture.model.prefabDefinition(exportFixture.definitionId)?.exchange).toBeUndefined();

    const freshPackage = await exported(exportFixture.model, exportFixture.definitionId, "package-stale-import-source");
    const target = model("target-stale");
    const pendingImport = importProjectPrefabUgcp(target, freshPackage.archive, POLICY, {
      allocateProjectId: targetAllocator("stale-import"),
    });
    target.commands.updateProjectSettings({ mapName: "concurrent import edit" });
    await expect(pendingImport).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(ProjectDomainError);
      expect((error as ProjectDomainError).code).toBe("PROJECT_PLAN_STALE");
      return true;
    });
    expect(target.currentRevision).toBe(1);
    expect(target.prefabDefinitions).toEqual([]);
  });

  it("round-trips exchange metadata through CUGC, keeps legacy Definitions readable, and retains exact-key rejection", async () => {
    const fixture = sourceModel();
    const legacyPayload = cugcPayload(fixture.model);
    expect(legacyPayload.requiredFeatures).toEqual(CUGC_BASE_REQUIRED_FEATURES);
    const legacy = await restore(legacyPayload);
    expect(legacy.access).toBe("editable");
    if (legacy.access !== "editable") throw new Error("legacy project should be editable");
    expect(legacy.projectModel.prefabDefinition(fixture.definitionId)?.exchange).toBeUndefined();

    await exported(fixture.model, fixture.definitionId, "package-persisted");
    const metadataPayload = cugcPayload(fixture.model);
    expect(metadataPayload.requiredFeatures).toEqual([
      ...CUGC_BASE_REQUIRED_FEATURES,
      CUGC_PREFAB_UGCP_METADATA_FEATURE,
    ]);
    const restored = await restore(metadataPayload);
    expect(restored.access).toBe("editable");
    if (restored.access !== "editable") throw new Error("metadata project should be editable");
    expect(restored.projectModel.prefabDefinition(fixture.definitionId)?.exchange).toEqual(
      fixture.model.prefabDefinition(fixture.definitionId)?.exchange,
    );

    expect(cugcPayload(fixture.model, ["explicit-feature"]).requiredFeatures).toEqual(["explicit-feature"]);

    const malformedPrefabs = JSON.parse(JSON.stringify(metadataPayload.prefabDefinitions)) as Record<string, unknown>;
    const definitions = malformedPrefabs.definitions as Array<Record<string, unknown>>;
    const exchange = definitions[0].exchange as Record<string, unknown>;
    exchange.unexpectedFutureField = true;
    const malformedArchive = await encodeCugc({
      ...metadataPayload,
      prefabDefinitions: malformedPrefabs as CugcJsonObject,
    });
    const malformedDecoded = await decodeCugc(malformedArchive, {
      nativeParser: () => ({
        dataFileVersion: BASELINE.dataFileVersion,
        gameMode: BASELINE.baseGameMode,
        actorCount: 3,
        parserBuildId: BASELINE.parserBuildId,
      }),
    });
    expect(() => restoreProjectFromCugc(malformedDecoded)).toThrowError(ProjectPersistenceError);
  });

  it("stores only canonical metadata in CUGC rather than embedding the UGCP archive", async () => {
    const fixture = sourceModel();
    const packageOne = await exported(fixture.model, fixture.definitionId, "package-canonical-only");
    const payload = cugcPayload(fixture.model);
    const serializedPrefabs = JSON.stringify(payload.prefabDefinitions);
    const archive = unzipSync(await openArchiveEnvelope("ugcp", packageOne.archive));
    expect(serializedPrefabs).not.toContain(strFromU8(archive[UGCP_MANIFEST_PATH]));
    expect(serializedPrefabs).not.toContain(strFromU8(archive[UGCP_TEMPLATE_PATH]));
    expect(serializedPrefabs).toContain(packageOne.canonicalDigest);
  });
});
