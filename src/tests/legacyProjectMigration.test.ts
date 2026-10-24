// @vitest-environment node
import { createHash } from "node:crypto";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import type { EditPlan } from "../data/compileInWorker";
import { openArchiveEnvelope, sealArchiveEnvelope } from "../data/ugc/archiveEnvelope";
import {
  ActorChunkCodecError,
  decodeActorChunk,
  encodeActorChunk,
  type ActorChunkCodecLimits,
} from "../project/actorChunkCodec";
import { CugcFormatError, decodeCugc, encodeCugc, type DecodedCugcProject } from "../project/cugc";
import { ProjectModel, type ActorRecord, type PrefabDefinition, type ProjectSnapshot } from "../project/model";
import {
  NATIVE_V7_DEFAULT_PROFILE,
  OpaqueNativeBaseline,
  type NativeBaselineDescriptor,
} from "../project/nativeBaseline";
import {
  ProjectPersistenceError,
  buildCugcProjectPayload,
  restoreProjectFromCugc,
  restoreProjectFromCugcAsync,
} from "../project/projectPersistence";
import { downgradeCugcV2ForTest, encodeLegacyActorChunk as encodeLegacyChunk } from "./fixtures/legacyProject";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const COMMIT_ID = "22222222-2222-4222-8222-222222222222";
const RAW_BITS = [0x7fc0_1234, 0x8000_0000, 0xff80_0000, 0xffff_ffff];
const LIMITS: ActorChunkCodecLimits = { maxActors: 100, maxBytes: 1_000_000, maxParamsPerActor: 16 };
const NATIVE_BYTES = Uint8Array.from([
  7, 13, 2, 4, 5, 6,
  0x34, 0x12, 0xc0, 0x7f,
  0, 0, 0, 0x80,
  0, 0, 0x80, 0xff,
  0xff, 0xff, 0xff, 0xff,
]);
const OPTIONAL_ENTRIES = [
  {
    path: "assets/preview.png",
    bytes: Uint8Array.from(Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDWQAAAAASUVORK5CYII=",
      "base64",
    )),
  },
  { path: "meta/legacy-colors.json", bytes: strToU8(' { "color": [255, 128, 0], "rawParamBits": [2143294004] }\n') },
  { path: "meta/source.txt", bytes: strToU8("Original passive entry.\r\n") },
];

type ArchiveFiles = Record<string, Uint8Array>;
interface TestManifest {
  schemaVersion: string;
  requiredFeatures: string[];
  entries: Array<{ path: string; bytes: number; sha256: string }>;
}
interface TestProject {
  schemaVersion: string;
  project: { cugcSchemaVersion: string };
  editPlanChain?: EditPlan[];
  editPlan?: EditPlan;
}
interface TestPrefabs {
  schemaVersion: number;
  definitions: PrefabDefinition[];
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function linearColor(color: readonly number[] | null): [number, number, number] | null {
  return color === null ? null : color.map((value) => Math.fround(value / 255)) as [number, number, number];
}

function legacyActor(id: string, mode: 1 | 2 | 3, color: ActorRecord["color"], nativeId?: number): ActorRecord {
  return {
    id,
    ...(nativeId === undefined ? {} : { nativeId }),
    itemId: mode === 2 ? 7 : 63,
    actorId: id === "actor-grid" ? 101 : id === "actor-free" ? 102 : id === "actor-box" ? 103 : 104,
    transform: mode === 1
      ? { mode: 1, cell: [-12, 3, 8], rotationIndex: 3 }
      : mode === 2
        ? { mode: 2, location: [125.5, -25, 75], rotation: [15, 90, -30], scale: [1.5, 2, 0.5] }
        : { mode: 3, location: [200, 100, -100], scale: [2, 4, 8] },
    color,
    params: [17, 0.25, -3.75],
    capabilities: {
      translate: true,
      rotateAxes: mode === 3 ? [false, false, false] : [true, true, true],
      scale: mode !== 1,
    },
  };
}

function legacyActors(): ActorRecord[] {
  return [
    legacyActor("actor-grid", 1, [255, 128, 0], 0),
    { ...legacyActor("actor-free", 2, null, 1), params: [...RAW_BITS] },
    { ...legacyActor("actor-box", 3, [0, 1, 255]), params: [Math.PI, -12, 1e30] },
    { ...legacyActor("actor-raw-added", 2, null), params: [...RAW_BITS] },
  ];
}

function legacyDefinitions(): PrefabDefinition[] {
  const first = legacyActor("template-colored", 2, [128, 255, 3]);
  const second = legacyActor("template-neutral", 1, null);
  const white = legacyActor("template-white", 3, [255, 255, 255]);
  return [{
    id: "definition-main",
    name: "Legacy grouped prefab",
    contentRevision: 3,
    objectTemplate: {
      name: "Template root",
      memberActorIds: [first.id, second.id],
      origin: [10, 20, 30],
      actors: [first, second],
      links: [{ kind: "pair", mainActorId: first.id, childActorIds: [second.id] }],
      objects: [{ id: "template-object", name: "Inner object", memberActorIds: [first.id, second.id] }],
      nestedDefinitionIds: [],
    },
  }, {
    id: "definition-legacy-grouping",
    name: "Legacy implicit grouping",
    contentRevision: 1,
    objectTemplate: {
      name: "Implicit object",
      memberActorIds: [white.id],
      origin: [0, 0, 0],
      actors: [white],
      links: [],
      nestedDefinitionIds: [],
    },
  }];
}

function legacyPlans(): EditPlan[] {
  return [{
    edited: [
      { index: 0, color: [255, 128, 0], params: [17, 0.25, -3.75] },
      { index: 1, rawParamBits: [...RAW_BITS] },
    ],
    added: [{
      transform: { mode: 3, location: [200, 100, -100], scale: [2, 4, 8] },
      itemId: 63,
      actorId: 103,
      color: [1, 254, 64],
      params: [Math.PI, -12, 1e30],
    }, {
      transform: { mode: 2, location: [125.5, -25, 75], rotation: [15, 90, -30], scale: [1.5, 2, 0.5] },
      itemId: 7,
      actorId: 104,
      color: null,
      rawParamBits: [...RAW_BITS],
    }],
    header: { mapName: "Legacy fixture", gameMode: 13, mapSize: 128, skyLevelNameIndex: 2, groundNameIndex: 3 },
    links: { pairs: [[101, 102]], groups: [] },
  }, {
    edited: [{ index: 2, color: [0, 1, 255] }],
  }];
}

function linearPlans(plans = legacyPlans()): EditPlan[] {
  const result = structuredClone(plans);
  for (const plan of result) {
    for (const actor of plan.added ?? []) actor.color = linearColor(actor.color);
    for (const actor of plan.edited ?? []) {
      if (actor.color !== undefined) actor.color = linearColor(actor.color)!;
    }
  }
  return result;
}

function nativeDescriptor(): NativeBaselineDescriptor {
  return {
    source: "imported",
    path: "native/base.data",
    profileId: NATIVE_V7_DEFAULT_PROFILE.profileId,
    profileRevision: NATIVE_V7_DEFAULT_PROFILE.profileRevision,
    gameBuildId: NATIVE_V7_DEFAULT_PROFILE.gameBuildId,
    dataFileVersion: 7,
    baseGameMode: 13,
    baseMapSize: 128,
    byteLength: NATIVE_BYTES.byteLength,
    sha256: digest(NATIVE_BYTES),
    writerBuildId: NATIVE_V7_DEFAULT_PROFILE.writerBuildId,
    parserBuildId: NATIVE_V7_DEFAULT_PROFILE.parserBuildId,
    sourceActorCount: 2,
    sourceAnchorDigest: "ab".repeat(32),
  };
}

function expectedSnapshot(): ProjectSnapshot {
  return {
    project: {
      id: PROJECT_ID,
      name: "Legacy fixture",
      cugcSchemaVersion: "2.0.0",
      compatibilityIdentity: {
        profileId: NATIVE_V7_DEFAULT_PROFILE.profileId,
        profileRevision: NATIVE_V7_DEFAULT_PROFILE.profileRevision,
        gameBuildId: NATIVE_V7_DEFAULT_PROFILE.gameBuildId,
        dataFileVersion: 7,
      },
      projectSettings: { mapName: "Legacy fixture", gameMode: 13, mapSize: 128, skyLevelNameIndex: 2, groundNameIndex: 3 },
      currentRevision: 7,
    },
    nativeBaseline: nativeDescriptor(),
    actors: legacyActors().map((actor) => ({ ...actor, color: linearColor(actor.color) })),
    sceneObjects: [{
      id: "object-main",
      name: "Source object",
      memberActorIds: ["actor-grid", "actor-free"],
      origin: [0, 0, 0],
      transform: { translation: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
    }],
    prefabDefinitions: legacyDefinitions().map((definition) => ({
      ...definition,
      objectTemplate: {
        ...definition.objectTemplate,
        actors: definition.objectTemplate.actors.map((actor) => ({ ...actor, color: linearColor(actor.color) })),
      },
    })),
    prefabInstances: [{
      id: "instance-main",
      definitionId: "definition-main",
      instanceTransform: { translation: [300, 0, 0], rotation: [0, 90, 0], scale: [1, 1, 1] },
      status: "ready",
    }],
    links: [{ kind: "pair", mainActorId: "actor-grid", childActorIds: ["actor-free"] }],
  };
}

function readJson<T>(files: ArchiveFiles, path: string): T {
  return JSON.parse(strFromU8(files[path])) as T;
}

function writeJson(files: ArchiveFiles, path: string, value: unknown): void {
  files[path] = strToU8(JSON.stringify(value));
}

async function rewriteArchive(
  encoded: Uint8Array,
  mutate: (files: ArchiveFiles, manifest: TestManifest) => void,
  refreshDigests = true,
): Promise<Uint8Array> {
  const files = unzipSync(await openArchiveEnvelope("cugc", encoded));
  const manifest = readJson<TestManifest>(files, "manifest.json");
  mutate(files, manifest);
  if (refreshDigests) {
    for (const entry of manifest.entries) {
      entry.bytes = files[entry.path].byteLength;
      entry.sha256 = digest(files[entry.path]);
    }
  }
  writeJson(files, "manifest.json", manifest);
  return sealArchiveEnvelope("cugc", zipSync(files, { level: 6, mtime: new Date(Date.UTC(1980, 0, 1)) }));
}

async function makeFixture(): Promise<{ legacy: Uint8Array; current: Uint8Array }> {
  const snapshot = expectedSnapshot();
  const model = ProjectModel.fromSnapshot(snapshot);
  const payload = buildCugcProjectPayload(model, linearPlans(), new OpaqueNativeBaseline(nativeDescriptor(), NATIVE_BYTES), {
    commitId: COMMIT_ID,
    createdBy: { app: "Map Engine", packageVersion: "0.1.0", commit: "legacy-test" },
    persistedRevision: snapshot.project.currentRevision,
    actorsPerChunk: 2,
    optionalEntries: OPTIONAL_ENTRIES,
  });
  const current = await encodeCugc(payload);
  const legacy = await rewriteArchive(current, (files, manifest) => {
    manifest.schemaVersion = "1.0.0";
    const project = readJson<TestProject>(files, "project/project.json");
    project.schemaVersion = "1.0.0";
    project.project.cugcSchemaVersion = "1.0.0";
    project.editPlanChain = legacyPlans();
    writeJson(files, "project/project.json", project);
    writeJson(files, "prefabs/definitions.json", { schemaVersion: 1, definitions: legacyDefinitions() });
    const actors = legacyActors();
    files["actors/chunk-000000.bin"] = encodeLegacyChunk(0, actors.slice(0, 2));
    files["actors/chunk-000001.bin"] = encodeLegacyChunk(1, actors.slice(2));
  });
  return { legacy, current };
}

let pendingFixture: ReturnType<typeof makeFixture> | undefined;
function fixture(): ReturnType<typeof makeFixture> {
  return pendingFixture ??= makeFixture();
}

async function decodeLegacy(bytes?: Uint8Array): Promise<DecodedCugcProject> {
  return decodeCugc(bytes ?? (await fixture()).legacy, {
    nativeParser: (native) => ({
      dataFileVersion: native[0],
      gameMode: native[1],
      actorCount: native[2],
      mapSize: 128,
      sourceAnchorDigest: "ab".repeat(32),
      parserBuildId: NATIVE_V7_DEFAULT_PROFILE.parserBuildId,
    }),
  });
}

describe("explicit CUGC 1.0.0 migration", () => {
  it("decodes the HEAD V1 byte grammar only through the explicit legacy version", () => {
    const actors = legacyActors();
    const bytes = encodeLegacyChunk(17, actors);
    expect(new DataView(bytes.buffer).getUint16(8, true)).toBe(1);
    expect(() => decodeActorChunk(bytes, 17, LIMITS)).toThrow(ActorChunkCodecError);
    const decoded = decodeActorChunk(bytes, 17, LIMITS, 1);
    expect(decoded.version).toBe(1);
    expect(decoded.chunkIndex).toBe(17);
    expect(decoded.actors).toEqual(actors.map((actor) => ({ ...actor, color: linearColor(actor.color) })));
    const current = encodeActorChunk(17, decoded.actors, LIMITS);
    expect(new DataView(current.buffer).getUint16(8, true)).toBe(2);
    expect(current.byteLength - bytes.byteLength).toBe(18);
    expect(decodeActorChunk(current, 17, LIMITS).actors).toEqual(decoded.actors);
    expect(() => decodeActorChunk(current, 17, LIMITS, 1)).toThrow(ActorChunkCodecError);
    expect(() => decodeActorChunk(bytes, 17, { ...LIMITS, maxBytes: bytes.byteLength }, 1))
      .toThrow(ActorChunkCodecError);
    const hdr = [{ ...decoded.actors[0], color: [255, 128, -2] as [number, number, number] }];
    expect(decodeActorChunk(encodeActorChunk(17, hdr, LIMITS), 17, LIMITS).actors).toEqual(hdr);
  });

  it("shares a browser-compatible downgrade helper that creates a verifiable old container", async () => {
    const old = await downgradeCugcV2ForTest((await fixture()).current);
    const decoded = await decodeLegacy(old);
    expect(decoded.manifest.schemaVersion).toBe("1.0.0");
    expect(restoreProjectFromCugc(decoded).snapshot).toEqual(expectedSnapshot());
    expect(decoded.payload.nativeBaseline.copyBytes()).toEqual(NATIVE_BYTES);
    expect(decoded.payload.optionalEntries).toEqual(OPTIONAL_ENTRIES);
    const first = decodeActorChunk(decoded.payload.actorChunks[0].bytes, 0, LIMITS, 1);
    expect(first.actors[0].color).toEqual([1, Math.fround(128 / 255), 0]);
  });

  it("keeps binary structural validation strict when the legacy grammar is explicitly selected", () => {
    const bytes = encodeLegacyChunk(0, [legacyActors()[0]]);
    const badFlags = Uint8Array.from(bytes);
    new DataView(badFlags.buffer).setUint16(10, 1, true);
    const trailing = new Uint8Array(bytes.byteLength + 1);
    trailing.set(bytes);
    const invalidParam = Uint8Array.from(bytes);
    const paramsAt = 20 + 2 + strToU8(legacyActors()[0].id).byteLength
      + 1 + 8 + 8 + 8 + 1 + 24 + 8 + 1 + 3 + 4;
    new DataView(invalidParam.buffer).setFloat64(paramsAt, NaN, true);
    for (const invalid of [badFlags, trailing, invalidParam, bytes.subarray(0, bytes.byteLength - 1)]) {
      expect(() => decodeActorChunk(invalid, 0, LIMITS, 1)).toThrow(ActorChunkCodecError);
    }
    expect(() => decodeActorChunk(bytes, 1, LIMITS, 1)).toThrow(ActorChunkCodecError);
  });

  it("restores all transform modes, Prefab members and raw EditPlan state without mutating the source DTOs", async () => {
    const decoded = await decodeLegacy();
    const originalProject = structuredClone(decoded.payload.project);
    const originalPrefabs = structuredClone(decoded.payload.prefabDefinitions);
    const originalChunks = decoded.payload.actorChunks.map((chunk) => Uint8Array.from(chunk.bytes));
    const restored = restoreProjectFromCugc(decoded);
    expect(restored.access).toBe("editable");
    expect(restored).toHaveProperty("migration", { fromSchemaVersion: "1.0.0", toSchemaVersion: "2.0.0" });
    expect(restored.snapshot).toEqual(expectedSnapshot());
    expect(restored.editPlanChain).toEqual(linearPlans());
    expect(restored.snapshot?.actors.map((actor) => actor.transform.mode)).toEqual([1, 2, 3, 2]);
    expect(restored.snapshot?.actors.map((actor) => actor.color)).toEqual([
      [1, Math.fround(128 / 255), 0], null, [0, Math.fround(1 / 255), 1], null,
    ]);
    expect(restored.snapshot?.prefabDefinitions[0].objectTemplate.objects).toEqual(
      expectedSnapshot().prefabDefinitions[0].objectTemplate.objects,
    );
    expect(restored.snapshot?.prefabDefinitions[1].objectTemplate.objects).toBeUndefined();
    expect(restored.snapshot?.prefabDefinitions.map((definition) => definition.objectTemplate.nestedDefinitionIds))
      .toEqual([[], []]);
    expect(restored.snapshot?.actors[1].params).toEqual(RAW_BITS);
    expect(restored.snapshot?.actors[2].params).toEqual([Math.PI, -12, 1e30]);
    expect(restored.editPlanChain?.[0].edited?.[1]).toEqual({ index: 1, rawParamBits: RAW_BITS });
    expect(restored.editPlanChain?.[0].added?.[1]).toMatchObject({ color: null, rawParamBits: RAW_BITS });
    expect(restored.editPlanChain?.[0].added?.[1]).not.toHaveProperty("params");
    expect(restored.nativeBaseline.copyBytes()).toEqual(NATIVE_BYTES);
    expect(restored.nativeBaseline.descriptor).toEqual(nativeDescriptor());
    expect(restored.raw.optionalEntries).toEqual(OPTIONAL_ENTRIES);
    expect(decoded.manifest.schemaVersion).toBe("1.0.0");
    expect(decoded.payload.project).toEqual(originalProject);
    expect(decoded.payload.prefabDefinitions).toEqual(originalPrefabs);
    expect(restored.raw.project).toEqual(originalProject);
    expect(restored.raw.prefabDefinitions).toEqual(originalPrefabs);
    expect(restored.raw.actorChunks.map((chunk) => chunk.bytes)).toEqual(originalChunks);
  });

  it("performs the same explicit migration through the asynchronous restore API", async () => {
    const decoded = await decodeLegacy();
    const asyncRestored = await restoreProjectFromCugcAsync(decoded);
    expect(asyncRestored).toHaveProperty("migration", { fromSchemaVersion: "1.0.0", toSchemaVersion: "2.0.0" });
    expect(asyncRestored.snapshot).toEqual(restoreProjectFromCugc(decoded).snapshot);
    expect(asyncRestored.editPlanChain).toEqual(linearPlans());
    expect(asyncRestored.raw.actorChunks.map((chunk) => chunk.bytes))
      .toEqual(decoded.payload.actorChunks.map((chunk) => chunk.bytes));
  });

  it("does not grant mutable access when a legacy container requires unknown features", async () => {
    const bytes = await rewriteArchive((await fixture()).legacy, (_files, manifest) => {
      manifest.requiredFeatures.push("unknown-authoring-feature-v1");
    });
    const decoded = await decodeLegacy(bytes);
    expect(decoded.access).toBe("read-only");
    const restored = restoreProjectFromCugc(decoded);
    expect(restored.access).toBe("read-only");
    expect(restored.projectModel).toBeNull();
    expect(restored.readOnlyReasons).toEqual(decoded.readOnlyReasons);
    expect(restored.raw.project).toHaveProperty("schemaVersion", "1.0.0");
  });

  it("accepts the legacy single editPlan spelling without dropping its color or raw-bit edits", async () => {
    const legacy = await rewriteArchive((await fixture()).legacy, (files) => {
      const project = readJson<TestProject>(files, "project/project.json");
      project.editPlan = legacyPlans()[0];
      project.editPlan.added![0].color = [0, 1, 255];
      delete project.editPlanChain;
      writeJson(files, "project/project.json", project);
    });
    const restored = restoreProjectFromCugc(await decodeLegacy(legacy));
    const expected = legacyPlans()[0];
    expected.added![0].color = [0, 1, 255];
    expect(restored.editPlanChain).toEqual(linearPlans([expected]));
    expect(restored.snapshot).toEqual(expectedSnapshot());
    expect(restored.raw.project).toHaveProperty("editPlan");
    expect(restored.raw.project).not.toHaveProperty("editPlanChain");
  });

  it("saves as V2 and reopens without dividing any color a second time or rewriting opaque bytes", async () => {
    const migrated = restoreProjectFromCugc(await decodeLegacy());
    if (migrated.access !== "editable") throw new Error("legacy fixture was not editable");
    const payload = buildCugcProjectPayload(migrated.projectModel, migrated.editPlanChain, migrated.nativeBaseline, {
      commitId: COMMIT_ID,
      createdBy: { app: "Map Engine", packageVersion: "0.1.0", commit: "upgraded" },
      persistedRevision: migrated.projectModel.currentRevision,
      actorsPerChunk: 2,
      optionalEntries: migrated.raw.optionalEntries,
    });
    const encoded = await encodeCugc(payload);
    const decoded = await decodeLegacy(encoded);
    const reopened = restoreProjectFromCugc(decoded);
    expect(decoded.manifest.schemaVersion).toBe("2.0.0");
    expect(decoded.payload.project).toMatchObject({ schemaVersion: "2.0.0", project: { cugcSchemaVersion: "2.0.0" } });
    expect(decoded.payload.prefabDefinitions).toHaveProperty("schemaVersion", 2);
    for (const [index, chunk] of decoded.payload.actorChunks.entries()) {
      expect(decodeActorChunk(chunk.bytes, index, LIMITS).version).toBe(2);
    }
    expect(reopened).not.toHaveProperty("migration");
    expect(reopened.snapshot).toEqual(expectedSnapshot());
    expect(reopened.editPlanChain).toEqual(linearPlans());
    expect(reopened.nativeBaseline.copyBytes()).toEqual(NATIVE_BYTES);
    expect(reopened.raw.optionalEntries).toEqual(OPTIONAL_ENTRIES);
    const files = unzipSync(await openArchiveEnvelope("cugc", encoded));
    expect(files["native/base.data"]).toEqual(NATIVE_BYTES);
    for (const entry of OPTIONAL_ENTRIES) expect(files[entry.path]).toEqual(entry.bytes);
  });

  it.each(["project/project.json", "actors/chunk-000000.bin", "native/base.data"])(
    "verifies the original SHA before migrating %s",
    async (path) => {
      const damaged = await rewriteArchive((await fixture()).legacy, (files) => {
        files[path][files[path].byteLength - 1] ^= 1;
      }, false);
      await expect(decodeCugc(damaged)).rejects.toMatchObject({
        code: "CUGC_ENTRY_DIGEST_MISMATCH",
        entryPath: path,
      });
    },
  );

  it.each(["manifest", "project", "project-metadata", "prefabs", "actor-chunk"])(
    "rejects mixed legacy/current %s versions rather than guessing color units",
    async (mixed) => {
      const currentFiles = unzipSync(await openArchiveEnvelope("cugc", (await fixture()).current));
      const bytes = await rewriteArchive((await fixture()).legacy, (files, manifest) => {
        if (mixed === "manifest") manifest.schemaVersion = "2.0.0";
        if (mixed === "project" || mixed === "project-metadata") {
          const project = readJson<TestProject>(files, "project/project.json");
          if (mixed === "project") project.schemaVersion = "2.0.0";
          else project.project.cugcSchemaVersion = "2.0.0";
          writeJson(files, "project/project.json", project);
        }
        if (mixed === "prefabs") {
          const prefabs = readJson<TestPrefabs>(files, "prefabs/definitions.json");
          prefabs.schemaVersion = 2;
          writeJson(files, "prefabs/definitions.json", prefabs);
        }
        if (mixed === "actor-chunk") files["actors/chunk-000000.bin"] = currentFiles["actors/chunk-000000.bin"];
      });
      const decoded = await decodeLegacy(bytes);
      expect(() => restoreProjectFromCugc(decoded)).toThrow(ProjectPersistenceError);
      await expect(restoreProjectFromCugcAsync(decoded)).rejects.toBeInstanceOf(ProjectPersistenceError);
    },
  );

  it.each(["prefab-fraction", "added-overflow", "edited-negative"])(
    "enforces the old RGB8 domain before converting %s",
    async (invalid) => {
      const bytes = await rewriteArchive((await fixture()).legacy, (files) => {
        if (invalid === "prefab-fraction") {
          const prefabs = readJson<TestPrefabs>(files, "prefabs/definitions.json");
          const definition = prefabs.definitions[0];
          prefabs.definitions[0] = {
            ...definition,
            objectTemplate: {
              ...definition.objectTemplate,
              actors: [{ ...definition.objectTemplate.actors[0], color: [1.5, 0, 255] }, definition.objectTemplate.actors[1]],
            },
          };
          writeJson(files, "prefabs/definitions.json", prefabs);
        } else {
          const project = readJson<TestProject>(files, "project/project.json");
          if (invalid === "added-overflow") project.editPlanChain![0].added![0].color = [256, 0, 0];
          else project.editPlanChain![0].edited![0].color = [-1, 0, 0];
          writeJson(files, "project/project.json", project);
        }
      });
      const decoded = await decodeLegacy(bytes);
      expect(() => restoreProjectFromCugc(decoded)).toThrow(ProjectPersistenceError);
    },
  );

  it("does not flatten or repair unsupported nested Prefab IDs during migration", async () => {
    const bytes = await rewriteArchive((await fixture()).legacy, (files) => {
      const prefabs = readJson<TestPrefabs>(files, "prefabs/definitions.json");
      const definition = prefabs.definitions[0];
      prefabs.definitions[0] = {
        ...definition,
        objectTemplate: { ...definition.objectTemplate, nestedDefinitionIds: ["definition-legacy-grouping"] },
      };
      writeJson(files, "prefabs/definitions.json", prefabs);
    });
    const decoded = await decodeLegacy(bytes);
    expect(() => restoreProjectFromCugc(decoded)).toThrow(ProjectPersistenceError);
  });

  it("retains source entry and Actor quotas on the legacy path", async () => {
    const bytes = (await fixture()).legacy;
    await expect(decodeCugc(bytes, { limits: { maxActors: 3 } })).rejects.toMatchObject({
      code: "CUGC_ACTOR_QUOTA_EXCEEDED",
    });
    await expect(decodeCugc(bytes, { limits: { maxMetadataEntryBytes: 1 } })).rejects.toMatchObject({
      code: "CUGC_ENTRY_TOO_LARGE",
    });
    await expect(decodeCugc(bytes, { limits: { maxOptionalEntryBytes: 1 } })).rejects.toMatchObject({
      code: "CUGC_ENTRY_TOO_LARGE",
    });
    const decoded = await decodeLegacy();
    expect(() => restoreProjectFromCugc(decoded, { limits: { maxActors: 3 } })).toThrow(ProjectPersistenceError);
    expect(() => restoreProjectFromCugc(decoded, {
      limits: { maxActorChunkBytes: decoded.payload.actorChunks[0].bytes.byteLength - 1 },
    })).toThrow(ProjectPersistenceError);
  });

  it.each(["1.1.0", "3.0.0"])("refuses an unimplemented outer schema migration from %s", async (version) => {
    const bytes = await rewriteArchive((await fixture()).legacy, (_files, manifest) => {
      manifest.schemaVersion = version;
    });
    await expect(decodeCugc(bytes)).rejects.toBeInstanceOf(CugcFormatError);
  });

  it("rejects a future inner Project schema instead of treating it as legacy RGB8", async () => {
    const bytes = await rewriteArchive((await fixture()).legacy, (files) => {
      const project = readJson<TestProject>(files, "project/project.json");
      project.schemaVersion = "3.0.0";
      project.project.cugcSchemaVersion = "3.0.0";
      writeJson(files, "project/project.json", project);
    });
    const decoded = await decodeLegacy(bytes);
    expect(() => restoreProjectFromCugc(decoded)).toThrow(ProjectPersistenceError);
  });
});
