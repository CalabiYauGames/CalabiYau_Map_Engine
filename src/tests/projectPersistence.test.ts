// @vitest-environment node
import { createHash } from "node:crypto";
import { strFromU8, strToU8 } from "fflate";
import { describe, expect, it } from "vitest";
import type { EditPlan } from "../data/compileInWorker";
import { decodeActorChunk, encodeActorChunk } from "../project/actorChunkCodec";
import { CUGC_KNOWN_REQUIRED_FEATURES, decodeCugc, encodeCugc, type CugcJsonObject, type CugcProjectPayload } from "../project/cugc";
import { ProjectModel, type ActorRecord, type ProjectSnapshot } from "../project/model";
import { NATIVE_V7_DEFAULT_PROFILE, OpaqueNativeBaseline, type NativeBaselineDescriptor } from "../project/nativeBaseline";
import {
  PROJECT_PERSISTENCE_FORMAT,
  ProjectPersistenceError,
  buildCugcProjectPayload,
  encodeCugcProject,
  restoreProjectFromCugc,
  restoreProjectFromCugcAsync,
} from "../project/projectPersistence";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const COMMIT_ID = "22222222-2222-4222-8222-222222222222";
const NATIVE_BYTES = Uint8Array.from([7, 13, 2, 4, 5, 6]);

function actor(
  id: string,
  nativeId: number | undefined,
  actorId: number,
  mode: 1 | 2 | 3,
): ActorRecord {
  const transform = mode === 1
    ? { mode: 1 as const, cell: [nativeId ?? 2, 0, 0] as [number, number, number], rotationIndex: 0 }
    : mode === 2
      ? {
          mode: 2 as const,
          location: [100, 0, 0] as [number, number, number],
          scale: [1, 1, 1] as [number, number, number],
          rotation: [0, 90, 0] as [number, number, number],
        }
      : {
          mode: 3 as const,
          location: [200, 0, 0] as [number, number, number],
          scale: [2, 1, 1] as [number, number, number],
        };
  return {
    id,
    ...(nativeId === undefined ? {} : { nativeId }),
    itemId: mode === 2 ? 7 : 63,
    actorId,
    transform,
    color: [-2, Math.fround(0.1234567), 100],
    params: mode === 1 ? [100] : [],
    capabilities: {
      translate: true,
      rotateAxes: mode === 3 ? [false, false, false] : [true, true, true],
      scale: mode !== 1,
    },
  };
}

function projectBaselineDescriptor(): ProjectSnapshot["nativeBaseline"] {
  return {
    source: "generated",
    path: "native/base.data",
    profileId: NATIVE_V7_DEFAULT_PROFILE.profileId,
    profileRevision: NATIVE_V7_DEFAULT_PROFILE.profileRevision,
    gameBuildId: NATIVE_V7_DEFAULT_PROFILE.gameBuildId,
    dataFileVersion: 7,
    baseGameMode: 13,
    baseMapSize: 128,
    byteLength: NATIVE_BYTES.byteLength,
    sha256: createHash("sha256").update(NATIVE_BYTES).digest("hex"),
    writerBuildId: NATIVE_V7_DEFAULT_PROFILE.writerBuildId,
    parserBuildId: NATIVE_V7_DEFAULT_PROFILE.parserBuildId,
    sourceActorCount: 2,
    sourceAnchorDigest: "ab".repeat(32),
  };
}

function opaqueBaseline(): OpaqueNativeBaseline {
  const project = projectBaselineDescriptor();
  const descriptor: NativeBaselineDescriptor = {
    source: project.source,
    path: project.path,
    profileId: project.profileId,
    profileRevision: project.profileRevision,
    gameBuildId: project.gameBuildId,
    dataFileVersion: project.dataFileVersion,
    baseGameMode: project.baseGameMode,
    byteLength: project.byteLength,
    sha256: project.sha256,
    writerBuildId: project.writerBuildId,
    parserBuildId: project.parserBuildId,
  };
  return new OpaqueNativeBaseline(descriptor, NATIVE_BYTES);
}

function snapshot(): ProjectSnapshot {
  const actors = [
    actor("actor-native-a", 0, 100, 1),
    actor("actor-native-b", 1, 101, 2),
    actor("actor-added", undefined, 102, 3),
  ];
  const templateActor = actor("template-actor", undefined, 0, 2);
  return {
    project: {
      id: PROJECT_ID,
      name: "Persistence fixture",
      cugcSchemaVersion: "2.0.0",
      compatibilityIdentity: {
        profileId: NATIVE_V7_DEFAULT_PROFILE.profileId,
        profileRevision: NATIVE_V7_DEFAULT_PROFILE.profileRevision,
        gameBuildId: NATIVE_V7_DEFAULT_PROFILE.gameBuildId,
        dataFileVersion: 7,
      },
      projectSettings: {
        mapName: "持久化测试",
        gameMode: 13,
        mapSize: 128,
        skyLevelNameIndex: 2,
        groundNameIndex: 3,
      },
      currentRevision: 7,
    },
    nativeBaseline: projectBaselineDescriptor(),
    actors,
    sceneObjects: [{
      id: "object-main",
      name: "Main object",
      memberActorIds: ["actor-native-a", "actor-native-b"],
      origin: [50, 0, 0],
      transform: { translation: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
    }],
    prefabDefinitions: [{
      id: "definition-door",
      name: "Door",
      contentRevision: 3,
      objectTemplate: {
        name: "Door object",
        memberActorIds: ["template-actor"],
        origin: [100, 0, 0],
        actors: [templateActor],
        links: [],
        objects: [{ id: "template-object", name: "Door object", memberActorIds: ["template-actor"] }],
        nestedDefinitionIds: [],
      },
    }],
    prefabInstances: [{
      id: "instance-door",
      definitionId: "definition-door",
      instanceTransform: { translation: [300, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
      status: "ready",
    }],
    links: [{ kind: "pair", mainActorId: "actor-native-a", childActorIds: ["actor-native-b"] }],
  };
}

function editPlan(): EditPlan {
  return {
    edited: [{ index: 0, params: [250] }],
    added: [{
      transform: { mode: 3, location: [200, 0, 0], scale: [2, 1, 1] },
      itemId: 63,
      actorId: 102,
      color: [-2, Math.fround(0.1234567), 100],
      params: [],
    }],
    header: {
      mapName: "持久化测试",
      gameMode: 13,
      mapSize: 128,
      skyLevelNameIndex: 2,
      groundNameIndex: 3,
    },
    links: { pairs: [[100, 101]], groups: [] },
  };
}

function model(): ProjectModel {
  return ProjectModel.fromSnapshot(snapshot(), { idFactory: () => "future-id" });
}

function buildPayload(persistedRevision = snapshot().project.currentRevision): CugcProjectPayload {
  return buildCugcProjectPayload(model(), [editPlan()], opaqueBaseline(), {
    commitId: COMMIT_ID,
    createdBy: { app: "Map Engine", packageVersion: "0.1.0", commit: "fixture" },
    persistedRevision,
    actorsPerChunk: 2,
  });
}

async function decoded(payload = buildPayload(), requiredFeatures?: readonly string[]) {
  const bytes = await encodeCugc({ ...payload, ...(requiredFeatures === undefined ? {} : { requiredFeatures }) });
  return decodeCugc(bytes, {
    nativeParser: (native) => ({
      dataFileVersion: native[0],
      gameMode: native[1],
      actorCount: native[2],
      parserBuildId: NATIVE_V7_DEFAULT_PROFILE.parserBuildId,
    }),
  });
}

function projectJson(payload: CugcProjectPayload): Record<string, unknown> {
  return JSON.parse(JSON.stringify(payload.project)) as Record<string, unknown>;
}

function withProject(payload: CugcProjectPayload, project: Record<string, unknown>): CugcProjectPayload {
  return { ...payload, project: project as CugcJsonObject };
}

async function expectCode(action: () => unknown | Promise<unknown>, code: ProjectPersistenceError["code"]): Promise<void> {
  try {
    await action();
    throw new Error("expected persistence failure");
  } catch (error) {
    expect(error).toBeInstanceOf(ProjectPersistenceError);
    expect((error as ProjectPersistenceError).code).toBe(code);
  }
}

describe("ProjectModel CUGC persistence adapter", () => {
  it("encodes an immutable save capture while subsequent edits continue", async () => {
    const live = model();
    const captured = live.toSnapshot();
    const saving = encodeCugcProject(live, [editPlan()], opaqueBaseline(), {
      commitId: COMMIT_ID,
      createdBy: { app: "Map Engine", packageVersion: "0.1.0", commit: "fixture" },
      persistedRevision: live.currentRevision,
      actorsPerChunk: 1,
    });
    expect(live.commands.updateProjectSettings({ mapName: "Edited during save" })).toBe(true);
    expect(live.commands.editSceneObjectActor("object-main", "actor-native-a", { color: [1, 2, 3] })).toBe(true);

    const container = await decodeCugc(await saving);
    const restored = await restoreProjectFromCugcAsync(container);
    expect(restored.snapshot).toEqual(captured);
    expect(restored.editPlanChain).toEqual([editPlan()]);
    expect(live.project.projectSettings.mapName).toBe("Edited during save");
    expect(live.actor("actor-native-a")?.color).toEqual([1, 2, 3]);
    expect(live.dirty).toBe(true);
  });

  it("restores the same validated snapshot asynchronously and honors cancellation", async () => {
    const container = await decoded(buildPayload());
    const restored = await restoreProjectFromCugcAsync(container);
    expect(restored.snapshot).toEqual(restoreProjectFromCugc(container).snapshot);
    expect(restored.editPlanChain).toEqual(restoreProjectFromCugc(container).editPlanChain);
    const abort = new AbortController();
    abort.abort();
    await expect(restoreProjectFromCugcAsync(container, {}, abort.signal)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("stores strict project, actor-chunk, prefab, link, settings, revision and EditPlan DTOs", async () => {
    const payload = buildPayload();
    const root = payload.project as Record<string, unknown>;
    expect(root).toMatchObject({
      format: PROJECT_PERSISTENCE_FORMAT,
      schemaVersion: "2.0.0",
      actors: { actorCount: 3 },
      prefabDefinitions: { path: "prefabs/definitions.json", definitionCount: 1 },
      editPlanChain: [editPlan()],
    });
    expect(root).not.toHaveProperty("actors.records");
    expect(root).not.toHaveProperty("editPlan");
    expect(payload.actorChunks.map((chunk) => chunk.actorCount)).toEqual([2, 1]);
    const firstChunk = decodeActorChunk(payload.actorChunks[0].bytes, 0, {
      maxActors: 10_000,
      maxBytes: 64 * 1024 * 1024,
      maxParamsPerActor: 65_536,
    });
    expect(firstChunk).toMatchObject({ version: 2, chunkIndex: 0 });
    expect(firstChunk.actors).toHaveLength(2);
    expect(payload.prefabDefinitions).toMatchObject({ schemaVersion: 2 });

    const restored = restoreProjectFromCugc(await decoded(payload), { idFactory: () => "future-id" });
    expect(restored.access).toBe("editable");
    if (restored.access !== "editable") throw new Error("expected editable project");
    expect(restored.projectModel.toSnapshot()).toEqual(model().toSnapshot());
    expect(restored.projectModel.dirty).toBe(false);
    expect(restored.editPlanChain).toEqual([editPlan()]);
    expect([...restored.nativeBaseline.copyBytes()]).toEqual([...NATIVE_BYTES]);
  });

  it("round-trips UGCP canonical metadata larger than the old 8 MiB string limit", async () => {
    const base = snapshot();
    const definition = base.prefabDefinitions[0];
    const canonicalBytesBase64 = "QUJD".repeat(2_600_000);
    const source: ProjectSnapshot = {
      ...base,
      prefabDefinitions: [{
        ...definition,
        exchange: {
          lineageId: "lineage-large",
          templateRootId: "root",
          canonicalDigest: "cd".repeat(32),
          canonicalBytesBase64,
          canonicalContentRevision: definition.contentRevision,
          provenance: {
            originProjectId: "origin-project",
            originDefinitionId: "origin-definition",
            sourceContentRevision: 1,
            exportedAt: "2026-08-27T16:28:05.277Z",
            exporter: {
              productVersion: "V0.0.3",
              packageVersion: "0.1.0",
              ugcpSchemaVersion: 2,
              commit: "test",
            },
          },
          packageReceipts: [{
            packageId: "package-large",
            packageDigest: "ab".repeat(32),
            canonicalDigest: "cd".repeat(32),
            sourceLineageId: "lineage-large",
            importedLineageId: "lineage-large",
            definitionId: definition.id,
          }],
        },
      }],
    };
    const largeModel = ProjectModel.fromSnapshot(source, { idFactory: () => "future-id" });
    const payload = buildCugcProjectPayload(largeModel, [editPlan()], opaqueBaseline(), {
      commitId: COMMIT_ID,
      createdBy: { app: "Map Engine", packageVersion: "0.1.0", commit: "fixture" },
      persistedRevision: source.project.currentRevision,
      actorsPerChunk: 2,
    });

    const restored = restoreProjectFromCugc(await decoded(payload));
    expect(restored.snapshot?.prefabDefinitions[0].exchange?.canonicalBytesBase64)
      .toHaveLength(canonicalBytesBase64.length);
  }, 20_000);

  it("round-trips explicit Prefab object groups and keeps missing legacy grouping metadata", async () => {
    const explicit = restoreProjectFromCugc(await decoded(buildPayload()));
    expect(explicit.snapshot?.prefabDefinitions[0].objectTemplate.objects).toEqual([
      { id: "template-object", name: "Door object", memberActorIds: ["template-actor"] },
    ]);

    const payload = buildPayload();
    const prefabs = structuredClone(payload.prefabDefinitions) as {
      schemaVersion: number;
      definitions: Array<{ objectTemplate: { objects?: unknown } }>;
    };
    delete prefabs.definitions[0].objectTemplate.objects;
    const legacy = restoreProjectFromCugc(await decoded({
      ...payload,
      prefabDefinitions: prefabs as unknown as CugcJsonObject,
    }));
    expect(legacy.snapshot?.prefabDefinitions[0].objectTemplate.objects).toBeUndefined();
  });

  it("rejects actorCount mismatches before publishing a ProjectModel", async () => {
    const payload = buildPayload();
    const root = projectJson(payload);
    (root.actors as Record<string, unknown>).actorCount = 4;
    await expectCode(
      async () => restoreProjectFromCugc(await decoded(withProject(payload, root))),
      "PROJECT_PERSISTENCE_ACTOR_COUNT_MISMATCH",
    );
  });

  it("maps malformed binary Actor chunks and byte quotas to persistence errors", async () => {
    const payload = buildPayload();
    const truncated: CugcProjectPayload = {
      ...payload,
      actorChunks: [
        { ...payload.actorChunks[0], bytes: payload.actorChunks[0].bytes.subarray(0, payload.actorChunks[0].bytes.byteLength - 1) },
        payload.actorChunks[1],
      ],
    };
    await expectCode(
      async () => restoreProjectFromCugc(await decoded(truncated)),
      "PROJECT_PERSISTENCE_MALFORMED",
    );

    const legacyJson: CugcProjectPayload = {
      ...payload,
      actorChunks: [
        { actorCount: 2, bytes: strToU8('{"schemaVersion":1,"chunkIndex":0,"actors":[]}') },
        payload.actorChunks[1],
      ],
    };
    await expectCode(
      async () => restoreProjectFromCugc(await decoded(legacyJson)),
      "PROJECT_PERSISTENCE_MALFORMED",
    );

    await expectCode(
      async () => restoreProjectFromCugc(await decoded(payload), {
        limits: { maxActorChunkBytes: payload.actorChunks[0].bytes.byteLength - 1 },
      }),
      "PROJECT_PERSISTENCE_ACTOR_QUOTA",
    );
  });

  it("enforces the remaining global Actor quota before decoding later chunks", async () => {
    const payload = buildPayload();
    await expectCode(
      async () => restoreProjectFromCugc(await decoded(payload), {
        limits: { maxActors: 2, maxActorsPerChunk: 200_000 },
      }),
      "PROJECT_PERSISTENCE_ACTOR_QUOTA",
    );
  });

  it("rejects duplicate IDs across actor chunks instead of silently remapping", async () => {
    const payload = buildPayload();
    const limits = { maxActors: 10_000, maxBytes: 64 * 1024 * 1024, maxParamsPerActor: 65_536 };
    const second = decodeActorChunk(payload.actorChunks[1].bytes, 1, limits);
    const duplicate = { ...second.actors[0], id: "actor-native-a" };
    const malformed: CugcProjectPayload = {
      ...payload,
      actorChunks: [payload.actorChunks[0], { actorCount: 1, bytes: encodeActorChunk(1, [duplicate], limits) }],
    };
    await expectCode(
      async () => restoreProjectFromCugc(await decoded(malformed)),
      "PROJECT_PERSISTENCE_ID_MISMATCH",
    );
  });

  it("persists zero-scale mode-3 glass actors", async () => {
    const plan: EditPlan = {
      added: [{
        transform: { mode: 3, location: [200, 0, 0], scale: [0, 0, 1] },
        itemId: 63,
        actorId: 102,
        color: null,
      }],
    };
    const payload = buildCugcProjectPayload(model(), [plan], opaqueBaseline(), {
      commitId: COMMIT_ID,
      createdBy: { app: "Map Engine", packageVersion: "0.1.0", commit: "fixture" },
      persistedRevision: snapshot().project.currentRevision,
    });
    const restored = restoreProjectFromCugc(await decoded(payload));
    expect(restored.access).toBe("editable");
    if (restored.access !== "editable") throw new Error("expected editable project");
    expect(restored.editPlanChain[0]?.added?.[0]?.transform).toEqual({
      mode: 3,
      location: [200, 0, 0],
      scale: [0, 0, 1],
    });
  });

  it("rejects strict DTO extensions and NativeBaseline metadata disagreement", async () => {
    const payload = buildPayload();
    const extra = projectJson(payload);
    extra.undoHistory = [];
    await expectCode(
      async () => restoreProjectFromCugc(await decoded(withProject(payload, extra))),
      "PROJECT_PERSISTENCE_MALFORMED",
    );

    const baselineMismatch = projectJson(payload);
    (baselineMismatch.nativeBaseline as Record<string, unknown>).sha256 = "00".repeat(32);
    await expectCode(
      async () => restoreProjectFromCugc(await decoded(withProject(payload, baselineMismatch))),
      "PROJECT_PERSISTENCE_BASELINE_MISMATCH",
    );
  });

  it("rejects malformed EditPlan indices without repairing or applying them", async () => {
    const payload = buildPayload();
    const root = projectJson(payload);
    const chain = root.editPlanChain as Array<Record<string, unknown>>;
    ((chain[0].edited as Array<Record<string, unknown>>)[0]).index = 99;
    await expectCode(
      async () => restoreProjectFromCugc(await decoded(withProject(payload, root))),
      "PROJECT_PERSISTENCE_EDIT_PLAN_INVALID",
    );
  });

  it("preserves an ordered baseline-to-current EditPlan chain and migrates legacy single-plan DTOs", async () => {
    const firstPlan: EditPlan = {
      ...editPlan(),
      header: { ...editPlan().header, mapName: "历史名称" },
    };
    const secondPlan: EditPlan = {
      edited: [{ index: 2, params: [] }],
      header: { mapName: "持久化测试" },
    };
    const chainedPayload = buildCugcProjectPayload(model(), [firstPlan, secondPlan], opaqueBaseline(), {
      commitId: COMMIT_ID,
      createdBy: { app: "Map Engine", packageVersion: "0.1.0", commit: "fixture" },
      persistedRevision: snapshot().project.currentRevision,
      actorsPerChunk: 2,
    });
    const chained = restoreProjectFromCugc(await decoded(chainedPayload));
    expect(chained.editPlanChain).toEqual([firstPlan, secondPlan]);

    const legacyRoot = projectJson(buildPayload());
    const encodedChain = legacyRoot.editPlanChain as unknown[];
    legacyRoot.editPlan = encodedChain[0];
    delete legacyRoot.editPlanChain;
    const migrated = restoreProjectFromCugc(await decoded(withProject(buildPayload(), legacyRoot)));
    expect(migrated.editPlanChain).toEqual([editPlan()]);

    const ambiguousRoot = projectJson(buildPayload());
    ambiguousRoot.editPlan = (ambiguousRoot.editPlanChain as unknown[])[0];
    await expectCode(
      async () => restoreProjectFromCugc(await decoded(withProject(buildPayload(), ambiguousRoot))),
      "PROJECT_PERSISTENCE_EDIT_PLAN_INVALID",
    );
  });

  it("re-saves a reopened project by appending its live plan without replacing NativeBaseline", async () => {
    const passive = [
      { path: "meta/diagnostics.json", bytes: strToU8("{\"safe\":true}") },
      { path: "meta/preview.txt", bytes: strToU8("passive preview") },
    ];
    const opened = restoreProjectFromCugc(await decoded({ ...buildPayload(), optionalEntries: passive }));
    expect(opened.access).toBe("editable");
    if (opened.access !== "editable") throw new Error("expected editable project");

    const liveEditorPlan: EditPlan = {};
    const resaved = buildCugcProjectPayload(
      opened.projectModel,
      [...opened.editPlanChain, liveEditorPlan],
      opened.nativeBaseline,
      {
        commitId: COMMIT_ID,
        createdBy: { app: "Map Engine", packageVersion: "0.1.0", commit: "fixture" },
        persistedRevision: opened.projectModel.currentRevision,
        optionalEntries: opened.raw.optionalEntries,
      },
    );
    const reopened = restoreProjectFromCugc(await decoded(resaved));
    expect(reopened.editPlanChain).toEqual([editPlan(), liveEditorPlan]);
    expect([...reopened.nativeBaseline.copyBytes()]).toEqual([...NATIVE_BYTES]);
    expect(reopened.raw.optionalEntries.map((entry) => [entry.path, strFromU8(entry.bytes)])).toEqual([
      ["meta/diagnostics.json", "{\"safe\":true}"],
      ["meta/preview.txt", "passive preview"],
    ]);
    passive[0].bytes.fill(0);
    expect(strFromU8(reopened.raw.optionalEntries[0].bytes)).toBe("{\"safe\":true}");
  });

  it("validates every EditPlan against its preceding snapshot and enforces the chain quota", async () => {
    const build = (chain: readonly EditPlan[], maxEditPlanChain = 1_024) => buildCugcProjectPayload(
      model(),
      chain,
      opaqueBaseline(),
      {
        commitId: COMMIT_ID,
        createdBy: { app: "Map Engine", packageVersion: "0.1.0", commit: "fixture" },
        persistedRevision: snapshot().project.currentRevision,
        limits: { maxEditPlanChain },
      },
    );
    await expectCode(
      () => build([{ edited: [{ index: 2, params: [] }] }, editPlan()]),
      "PROJECT_PERSISTENCE_EDIT_PLAN_INVALID",
    );
    await expectCode(
      () => build([editPlan(), {}], 1),
      "PROJECT_PERSISTENCE_EDIT_PLAN_INVALID",
    );
  });

  it("uses one frozen cross-layer persistedRevision and resumes ProjectModel revisions from it", async () => {
    const payload = buildPayload(12);
    expect(payload.persistedRevision).toBe(12);
    expect(((payload.project as Record<string, unknown>).project as Record<string, unknown>).currentRevision).toBe(12);

    const restored = restoreProjectFromCugc(await decoded(payload));
    expect(restored.access).toBe("editable");
    if (restored.access !== "editable") throw new Error("expected editable project");
    expect(restored.snapshot.project.currentRevision).toBe(12);
    expect(restored.projectModel.currentRevision).toBe(12);
    expect(restored.projectModel.commands.updateProjectSettings({ mapName: "revision 13" })).toBe(true);
    expect(restored.projectModel.currentRevision).toBe(13);

    expect(() => buildPayload(6)).toThrow(RangeError);
    expect(() => buildPayload(-1)).toThrow(TypeError);
  });

  it("keeps higher minor project DTOs raw and read-only, but rejects an unknown major", async () => {
    const payload = buildPayload();
    const higherMinor = projectJson(payload);
    higherMinor.schemaVersion = "2.1.0";
    const readOnly = restoreProjectFromCugc(await decoded(withProject(payload, higherMinor)));
    expect(readOnly).toMatchObject({
      access: "read-only",
      projectModel: null,
      snapshot: null,
      editPlanChain: null,
    });
    expect(readOnly.readOnlyReasons).toContainEqual({
      code: "PROJECT_PERSISTENCE_SCHEMA_HIGHER_MINOR",
      schemaVersion: "2.1.0",
    });
    expect(readOnly.raw.project).toBeDefined();

    const futureMajor = projectJson(payload);
    futureMajor.schemaVersion = "3.0.0";
    await expectCode(
      async () => restoreProjectFromCugc(await decoded(withProject(payload, futureMajor))),
      "PROJECT_PERSISTENCE_FUTURE_MAJOR",
    );
    const legacy = projectJson(payload);
    legacy.schemaVersion = "1.0.0";
    await expectCode(
      async () => restoreProjectFromCugc(await decoded(withProject(payload, legacy))),
      "PROJECT_PERSISTENCE_SCHEMA_UNSUPPORTED",
    );
  });

  it("preserves validated snapshot access but withholds mutable ProjectModel for outer read-only CUGC", async () => {
    const readOnlyDecoded = await decoded(buildPayload(), [...CUGC_KNOWN_REQUIRED_FEATURES, "future-project-feature"]);
    expect(readOnlyDecoded.access).toBe("read-only");
    const restored = restoreProjectFromCugc(readOnlyDecoded);
    expect(restored.access).toBe("read-only");
    expect(restored.projectModel).toBeNull();
    expect(restored.snapshot).toEqual(model().toSnapshot());
    expect(restored.editPlanChain).toEqual([editPlan()]);
  });
});
