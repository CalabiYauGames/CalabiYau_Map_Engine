import { describe, expect, it } from "vitest";
import { strToU8, unzipSync, Zip, ZipPassThrough, zipSync } from "fflate";
import { sha256Hex } from "../api/sha256";
import { openArchiveEnvelope, sealArchiveEnvelope } from "../data/ugc/archiveEnvelope";
import {
  CUGC_KNOWN_REQUIRED_FEATURES,
  CugcFormatError,
  decodeCugc,
  encodeCugc,
  inspectCugcArchive,
  validateCugcPath,
  verifyCugcCandidate,
  type CugcJsonObject,
  type CugcProjectPayload,
} from "../project/cugc";
import {
  NATIVE_V7_DEFAULT_PROFILE,
  OpaqueNativeBaseline,
  type NativeBaselineDescriptor,
} from "../project/nativeBaseline";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const COMMIT_ID = "22222222-2222-4222-8222-222222222222";
const nativeBytes = Uint8Array.from([7, 13, 0, 4, 5, 6]);

async function baseline(): Promise<OpaqueNativeBaseline> {
  const descriptor: NativeBaselineDescriptor = {
    source: "generated",
    profileId: NATIVE_V7_DEFAULT_PROFILE.profileId,
    profileRevision: NATIVE_V7_DEFAULT_PROFILE.profileRevision,
    gameBuildId: NATIVE_V7_DEFAULT_PROFILE.gameBuildId,
    dataFileVersion: 7,
    baseGameMode: 13,
    path: "native/base.data",
    byteLength: nativeBytes.byteLength,
    sha256: await sha256Hex(nativeBytes.buffer),
    writerBuildId: NATIVE_V7_DEFAULT_PROFILE.writerBuildId,
    parserBuildId: NATIVE_V7_DEFAULT_PROFILE.parserBuildId,
  };
  return new OpaqueNativeBaseline(descriptor, nativeBytes);
}

async function payload(): Promise<CugcProjectPayload> {
  return {
    projectId: PROJECT_ID,
    persistedRevision: 42,
    commitId: COMMIT_ID,
    createdBy: { app: "Map Engine", packageVersion: "0.1.0", commit: "fixture" },
    project: {
      settings: { gameMode: 13, mapName: "测试" },
      objects: [{ id: "object-a", transform: [1, 2, 3] }],
      prefabInstances: [{ id: "instance-a", definitionId: "definition-a" }],
      links: [{ from: "object-a", to: "instance-a" }],
    },
    actorChunks: [{ actorCount: 2, bytes: Uint8Array.from([2, 9, 8, 7]) }],
    prefabDefinitions: { definitions: [{ id: "definition-a", memberIds: ["actor-a"] }] },
    nativeBaseline: await baseline(),
    optionalEntries: [{ path: "meta/preview.txt", bytes: strToU8("passive") }],
  };
}

async function expectCode(action: () => unknown | Promise<unknown>, code: string): Promise<void> {
  try {
    await action();
    throw new Error("expected action to fail");
  } catch (error) {
    expect(error).toBeInstanceOf(CugcFormatError);
    expect((error as CugcFormatError).code).toBe(code);
  }
}

async function rewriteManifest(
  source: Uint8Array,
  mutate: (manifest: Record<string, unknown>) => void,
): Promise<Uint8Array<ArrayBuffer>> {
  const files = unzipSync(await openArchiveEnvelope("cugc", source));
  const manifest = JSON.parse(new TextDecoder().decode(files["manifest.json"])) as Record<string, unknown>;
  mutate(manifest);
  files["manifest.json"] = strToU8(JSON.stringify(manifest));
  const zip = zipSync(files, { level: 6, mtime: new Date(Date.UTC(1980, 0, 1)) });
  return sealArchiveEnvelope("cugc", zip);
}

function png(width: number, height: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(45);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13, false);
  bytes.set(strToU8("IHDR"), 12);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  bytes.set([8, 6, 0, 0, 0], 24);
  view.setUint32(33, 0, false);
  bytes.set(strToU8("IEND"), 37);
  return bytes;
}

async function replaceOptionalEntry(
  source: Uint8Array,
  previousPath: string,
  path: string,
  bytes: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const files = unzipSync(await openArchiveEnvelope("cugc", source));
  delete files[previousPath];
  files[path] = Uint8Array.from(bytes);
  const manifest = JSON.parse(new TextDecoder().decode(files["manifest.json"])) as Record<string, unknown>;
  const entries = manifest.entries as Array<Record<string, unknown>>;
  const descriptor = entries.find((entry) => entry.path === previousPath)!;
  descriptor.path = path;
  descriptor.kind = path.startsWith("assets/") ? "asset" : "meta";
  descriptor.bytes = bytes.byteLength;
  descriptor.sha256 = await sha256Hex(Uint8Array.from(bytes).buffer);
  files["manifest.json"] = strToU8(JSON.stringify(manifest));
  const zip = zipSync(files, { level: 6, mtime: new Date(Date.UTC(1980, 0, 1)) });
  return sealArchiveEnvelope("cugc", zip);
}

function duplicatePathZip(path: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    const archive = new Zip((error, chunk, final) => {
      if (error) reject(error);
      if (chunk) chunks.push(chunk);
      if (final) {
        const output = new Uint8Array(chunks.reduce((total, item) => total + item.byteLength, 0));
        let offset = 0;
        for (const item of chunks) {
          output.set(item, offset);
          offset += item.byteLength;
        }
        resolve(output);
      }
    });
    for (const value of [1, 2]) {
      const entry = new ZipPassThrough(path);
      archive.add(entry);
      entry.push(Uint8Array.of(value), true);
    }
    archive.end();
  });
}

describe("CUGC containerVersion 1", () => {
  it("reuses only fully verified identical bytes under the same validation policy", async () => {
    const encoded = await encodeCugc(await payload());
    const verified = await verifyCugcCandidate(encoded);
    expect(await verifyCugcCandidate(Uint8Array.from(encoded))).toBe(verified);
    await expectCode(
      () => verifyCugcCandidate(encoded, { limits: { maxActors: 1 } }),
      "CUGC_ACTOR_QUOTA_EXCEEDED",
    );
    await expectCode(
      () => verifyCugcCandidate(encoded, { limits: { maxInputBytes: encoded.byteLength - 1 } }),
      "CUGC_INPUT_TOO_LARGE",
    );
    await expectCode(
      () => verifyCugcCandidate(encoded, { knownRequiredFeatures: new Set() }),
      "CUGC_SCHEMA_UNSUPPORTED",
    );
    encoded[encoded.length - 1] ^= 1;
    await expectCode(() => verifyCugcCandidate(encoded), "CUGC_NOT_ZIP");
  });

  it("captures the validation policy before an asynchronous cache lookup", async () => {
    const encoded = await encodeCugc(await payload());
    const limits = { maxActors: 1 };
    const actorQuotaCheck = verifyCugcCandidate(encoded, { limits });
    limits.maxActors = 10;
    await expectCode(() => actorQuotaCheck, "CUGC_ACTOR_QUOTA_EXCEEDED");

    const knownRequiredFeatures = new Set<string>();
    const featureCheck = verifyCugcCandidate(encoded, { knownRequiredFeatures });
    for (const feature of CUGC_KNOWN_REQUIRED_FEATURES) knownRequiredFeatures.add(feature);
    await expectCode(() => featureCheck, "CUGC_SCHEMA_UNSUPPORTED");
  });

  it("owns the candidate snapshot and always repeats caller-supplied native validation", async () => {
    const encoded = await encodeCugc(await payload());
    const pending = verifyCugcCandidate(encoded);
    const original = Uint8Array.from(encoded);
    encoded.fill(0);
    expect(await pending).toMatchObject({ projectId: PROJECT_ID, persistedRevision: 42, commitId: COMMIT_ID });

    let validations = 0;
    const nativeParser = (bytes: Uint8Array) => {
      validations += 1;
      return {
        dataFileVersion: bytes[0],
        gameMode: bytes[1],
        actorCount: bytes[2],
        parserBuildId: NATIVE_V7_DEFAULT_PROFILE.parserBuildId,
      };
    };
    await verifyCugcCandidate(original, { nativeParser });
    await verifyCugcCandidate(original, { nativeParser });
    expect(validations).toBe(2);
    await expectCode(
      () => verifyCugcCandidate(original, { nativeParser: () => ({ ...nativeParser(nativeBytes), dataFileVersion: 1 }) }),
      "CUGC_NATIVE_BASE_INVALID",
    );
  });

  it("round-trips project/Object/Prefab semantics and validates the opaque baseline", async () => {
    const source = await payload();
    const encoded = await encodeCugc(source);
    const decoded = await decodeCugc(encoded, {
      nativeParser: (bytes) => ({
        dataFileVersion: bytes[0],
        gameMode: bytes[1],
        actorCount: bytes[2],
        parserBuildId: NATIVE_V7_DEFAULT_PROFILE.parserBuildId,
      }),
    });
    expect(decoded.access).toBe("editable");
    expect(decoded.manifest).toMatchObject({
      format: "cugc",
      containerVersion: 1,
      schemaVersion: "2.0.0",
      projectId: PROJECT_ID,
      persistedRevision: 42,
      commitId: COMMIT_ID,
    });
    expect(decoded.payload.project).toEqual(source.project);
    expect(decoded.payload.prefabDefinitions).toEqual(source.prefabDefinitions);
    expect(decoded.payload.actorChunks[0].actorCount).toBe(2);
    expect([...decoded.payload.actorChunks[0].bytes]).toEqual([2, 9, 8, 7]);
    expect([...decoded.payload.nativeBaseline.copyBytes()]).toEqual([...nativeBytes]);
    expect(decoded.payload.optionalEntries?.map((entry) => [entry.path, new TextDecoder().decode(entry.bytes)]))
      .toEqual([["meta/preview.txt", "passive"]]);
  });

  it("accepts only passive raster assets and bounded UTF-8/JSON metadata", async () => {
    const source = await payload();
    const encoded = await encodeCugc({
      ...source,
      optionalEntries: [
        { path: "assets/preview.png", bytes: png(320, 180) },
        { path: "meta/details.json", bytes: strToU8('{"kind":"preview"}') },
        { path: "meta/notes.txt", bytes: strToU8("passive") },
      ],
    });
    const decoded = await decodeCugc(encoded);
    expect(decoded.payload.optionalEntries?.map((entry) => entry.path)).toEqual([
      "assets/preview.png",
      "meta/details.json",
      "meta/notes.txt",
    ]);
    expect([...decoded.payload.optionalEntries![0].bytes]).toEqual([...png(320, 180)]);
  });

  it("rejects SVG, HTML, JavaScript, WASM, double-extension and unlisted optional content", async () => {
    const source = await payload();
    for (const path of [
      "assets/vector.svg",
      "meta/page.html",
      "meta/code.js",
      "assets/module.wasm",
      "assets/vector.svg.png",
    ]) {
      await expectCode(
        () => encodeCugc({ ...source, optionalEntries: [{ path, bytes: strToU8("active") }] }),
        "CUGC_ACTIVE_CONTENT",
      );
    }
    await expectCode(
      () => encodeCugc({ ...source, optionalEntries: [{ path: "assets/archive.bin", bytes: Uint8Array.of(1) }] }),
      "CUGC_OPTIONAL_ENTRY_UNSUPPORTED",
    );
    await expectCode(
      () => encodeCugc({ ...source, optionalEntries: [{ path: "assets/spoof.png", bytes: strToU8("<svg/>") }] }),
      "CUGC_OPTIONAL_ENTRY_UNSUPPORTED",
    );
  });

  it("rejects over-dimension images on encode and MIME-spoofed images on decode", async () => {
    const source = await payload();
    await expectCode(
      () => encodeCugc({
        ...source,
        optionalEntries: [{ path: "assets/huge.png", bytes: png(8_193, 1) }],
      }),
      "CUGC_IMAGE_QUOTA_EXCEEDED",
    );

    const encoded = await encodeCugc(source);
    const spoofed = await replaceOptionalEntry(
      encoded,
      "meta/preview.txt",
      "assets/preview.png",
      strToU8("<svg xmlns=\"http://www.w3.org/2000/svg\"/>")
    );
    await expectCode(() => decodeCugc(spoofed), "CUGC_OPTIONAL_ENTRY_UNSUPPORTED");
  });

  it("encodes identical snapshots byte-for-byte deterministically", async () => {
    const source = await payload();
    const first = await encodeCugc(source);
    const second = await encodeCugc(source);
    expect([...first.subarray(0, 2)]).not.toEqual([0x50, 0x4b]);
    expect([...second]).toEqual([...first]);
  });

  it("reads legacy plain ZIP containers", async () => {
    const encoded = await encodeCugc(await payload());
    const legacyPlainZip = await openArchiveEnvelope("cugc", encoded);
    const decoded = await decodeCugc(legacyPlainZip);
    expect(decoded.manifest.format).toBe("cugc");
    expect(decoded.payload.projectId).toBe(PROJECT_ID);
  });

  it("detects accidental entry corruption before publishing a payload", async () => {
    const encoded = await encodeCugc(await payload());
    const zip = await openArchiveEnvelope("cugc", encoded);
    const files = unzipSync(zip);
    files["project/project.json"][0] ^= 1;
    const corrupted = await sealArchiveEnvelope("cugc", zipSync(files));
    await expectCode(() => decodeCugc(corrupted), "CUGC_ENTRY_DIGEST_MISMATCH");
    await expectCode(() => decodeCugc(zip.subarray(0, zip.byteLength - 8)), "CUGC_NOT_ZIP");
    await expectCode(
      () => decodeCugc(encoded.subarray(0, encoded.byteLength - 8)),
      "CUGC_ENVELOPE_INVALID",
    );
  });

  it("makes higher minor and unknown required features read-only, and rejects future major", async () => {
    const encoded = await encodeCugc(await payload());
    const higherMinor = await rewriteManifest(encoded, (manifest) => { manifest.schemaVersion = "2.1.0"; });
    const minorDecoded = await decodeCugc(higherMinor);
    expect(minorDecoded.access).toBe("read-only");
    expect(minorDecoded.readOnlyReasons).toContainEqual({
      code: "CUGC_SCHEMA_HIGHER_MINOR",
      schemaVersion: "2.1.0",
    });

    const unknownFeature = await rewriteManifest(encoded, (manifest) => {
      manifest.requiredFeatures = [...manifest.requiredFeatures as string[], "future-required-v2"];
    });
    const featureDecoded = await decodeCugc(unknownFeature);
    expect(featureDecoded.access).toBe("read-only");
    expect(featureDecoded.readOnlyReasons[0]).toMatchObject({ code: "CUGC_REQUIRED_FEATURE_UNKNOWN" });

    const futureMajor = await rewriteManifest(encoded, (manifest) => { manifest.schemaVersion = "3.0.0"; });
    await expectCode(() => decodeCugc(futureMajor), "CUGC_SCHEMA_FUTURE_MAJOR");
  });

  it("rejects traversal, absolute, drive, backslash, NUL, duplicate and case-conflicting paths", async () => {
    for (const path of ["../escape", "/absolute", "C:/drive", "a\\b", "a\0b", "a//b", "a/./b"]) {
      await expectCode(() => validateCugcPath(path), "CUGC_PATH_INVALID");
    }
    await expectCode(() => inspectCugcArchive(zipSync({ "../escape": Uint8Array.of(1) })), "CUGC_PATH_INVALID");
    const duplicate = await duplicatePathZip("manifest.json");
    await expectCode(() => inspectCugcArchive(duplicate), "CUGC_PATH_DUPLICATE");
    await expectCode(
      () => inspectCugcArchive(zipSync({ "Meta/info": Uint8Array.of(1), "meta/info": Uint8Array.of(2) })),
      "CUGC_PATH_CASE_CONFLICT",
    );
  });

  it("enforces input, entry, expanded, JSON-depth and Actor quotas before return", async () => {
    const source = await payload();
    const encoded = await encodeCugc(source);
    const zip = await openArchiveEnvelope("cugc", encoded);
    await expectCode(
      () => inspectCugcArchive(zip, { maxInputBytes: zip.byteLength - 1 }),
      "CUGC_INPUT_TOO_LARGE",
    );
    await expectCode(
      () => inspectCugcArchive(zip, { maxEntryBytes: 2 }),
      "CUGC_ENTRY_TOO_LARGE",
    );
    await expectCode(
      () => inspectCugcArchive(zip, { maxExpandedBytes: 10 }),
      "CUGC_EXPANDED_TOO_LARGE",
    );
    await expectCode(
      () => decodeCugc(encoded, { limits: { maxMetadataEntryBytes: 1 } }),
      "CUGC_ENTRY_TOO_LARGE",
    );
    const nested: Record<string, unknown> = {};
    let cursor = nested;
    for (let index = 0; index < 10; index += 1) {
      const next: Record<string, unknown> = {};
      cursor.next = next;
      cursor = next;
    }
    await expectCode(
      () => encodeCugc({ ...source, project: nested as CugcJsonObject }, { limits: { maxJsonDepth: 5 } }),
      "CUGC_JSON_LIMIT_EXCEEDED",
    );
    await expectCode(
      () => encodeCugc({ ...source, actorChunks: [{ actorCount: 3, bytes: Uint8Array.of(1) }] }, {
        limits: { maxActors: 2 },
      }),
      "CUGC_ACTOR_QUOTA_EXCEEDED",
    );
  });

  it("keeps the JSON key quota proportional to the Actor quota", async () => {
    // Regression: the quota was a flat 250_000, which at ~7 keys per ActorSpec
    // only survived about 35k Actors. A panel-built character pushes a map past
    // that in one sitting, so an ordinary save died with
    // CUGC_JSON_LIMIT_EXCEEDED ("JSON key quota exceeded in project/project.json").
    const source = await payload();
    const actors = 36_000;
    const added = Array.from({ length: actors }, (_, index) => ({
      itemId: 7,
      color: [1, 1, 1],
      params: [0, 0, 0, 0],
      transform: { mode: 2, location: [index, 0, 0], rotation: [0, 0, 0], scale: [0.001, 0.01, 0.01] },
    }));
    const encoded = await encodeCugc({
      ...source,
      project: { ...source.project, editPlanChain: [{ added }] } as CugcJsonObject,
    });
    const decoded = await decodeCugc(encoded);
    const chain = (decoded.payload.project as Record<string, unknown>).editPlanChain as {
      added: unknown[];
    }[];
    expect(chain[0].added).toHaveLength(actors);
  });

  it("rejects undeclared ZIP content and NativeBaseline descriptor/index mismatch", async () => {
    const encoded = await encodeCugc(await payload());
    const files = unzipSync(await openArchiveEnvelope("cugc", encoded));
    files["meta/undeclared.bin"] = Uint8Array.of(1);
    const undeclared = await sealArchiveEnvelope("cugc", zipSync(files));
    await expectCode(() => decodeCugc(undeclared), "CUGC_ENTRY_UNDECLARED");

    const nativeMismatch = await rewriteManifest(encoded, (manifest) => {
      const native = manifest.nativeBase as Record<string, unknown>;
      native.sha256 = "0".repeat(64);
    });
    await expectCode(() => decodeCugc(nativeMismatch), "CUGC_NATIVE_BASE_INVALID");
  });
});
