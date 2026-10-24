// @vitest-environment node
import { createHash } from "node:crypto";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import { openArchiveEnvelope, sealArchiveEnvelope } from "../data/ugc/archiveEnvelope";
import {
  EMPTY_UGCP_IMPORT_STATE,
  UGCP_DEPENDENCIES_PATH,
  UGCP_MANIFEST_PATH,
  UGCP_PREVIEW_PATH,
  UGCP_SCHEMA_VERSION,
  UGCP_TEMPLATE_PATH,
  PROJECT_UGCP_PARAMETER_SCHEMA_ID,
  MAX_UGCP_ARCHIVE_ENTRIES,
  MAX_UGCP_EXPANDED_BYTES,
  MAX_UGCP_PREVIEW_DIMENSION,
  MAX_UGCP_PREVIEW_PIXELS,
  UgcpError,
  canonicalUgcpBytes,
  decodeUgcp,
  decodeUgcpStandalone,
  encodeUgcp,
  importUgcp,
  inspectUgcpArchive,
  normalizeUgcpDependencies,
  planUgcpImport,
  type UgcpDependencyPolicy,
  type UgcpExportSource,
  type UgcpImportRequest,
  type UgcpImportState,
  type UgcpNativeDependencies,
  type UgcpTemplateObject,
  type UgcpTypedParameter,
} from "../project/ugcp";

const ZIP_TIME = new Date("1980-01-01T00:00:00.000Z");

const POLICY: UgcpDependencyPolicy = {
  nativeProfiles: [{ profileId: "native-v7-default", dataFileVersion: 7, gameModes: [13] }],
  itemIds: [7, 63],
  actorClassIds: ["Gameplay.Block"],
  parameterSchemas: [{ schemaId: "ugc.health", schemaVersion: 1 }],
  linkFeatureIds: ["ugc.link"],
  featureIds: ["template-object-v1"],
};

function previewWebp(marker = 0, width = marker + 1, height = 1, flags = 0): Uint8Array {
  const bytes = new Uint8Array(30);
  bytes.set(strToU8("RIFF"), 0);
  new DataView(bytes.buffer).setUint32(4, bytes.byteLength - 8, true);
  bytes.set(strToU8("WEBP"), 8);
  bytes.set(strToU8("VP8X"), 12);
  new DataView(bytes.buffer).setUint32(16, 10, true);
  bytes[20] = flags;
  const widthMinusOne = width - 1;
  const heightMinusOne = height - 1;
  bytes[24] = widthMinusOne & 0xff;
  bytes[25] = (widthMinusOne >> 8) & 0xff;
  bytes[26] = (widthMinusOne >> 16) & 0xff;
  bytes[27] = heightMinusOne & 0xff;
  bytes[28] = (heightMinusOne >> 8) & 0xff;
  bytes[29] = (heightMinusOne >> 16) & 0xff;
  return bytes;
}

function source(overrides: Partial<UgcpExportSource> = {}): UgcpExportSource {
  return {
    packageId: "package-001",
    definitionLineageId: "lineage-bridge",
    provenance: {
      originProjectId: "origin-project",
      originDefinitionId: "origin-definition",
      sourceContentRevision: 4,
      exportedAt: "2026-08-26T01:00:00.000Z",
      exporter: {
        productVersion: "V0.0.3",
        packageVersion: "0.1.0",
        ugcpSchemaVersion: UGCP_SCHEMA_VERSION,
        commit: "abc123",
      },
    },
    template: {
      schemaVersion: 2,
      localId: "template-root",
      displayName: "Bridge",
      pivot: [1, 2, 3],
      objects: [
        {
          localId: "object-a",
          native: { itemId: 63, actorClassId: "Gameplay.Block" },
          transform: { translation: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
          parameters: [{
            schemaId: "ugc.health",
            schemaVersion: 1,
            key: "health",
            value: { type: "integer", value: 100 },
          }],
          links: [{ featureId: "ugc.link", targetLocalId: "object-b", sourceSlot: "out", targetSlot: "in" }],
        },
        {
          localId: "object-b",
          native: { itemId: 7, actorClassId: "Gameplay.Block" },
          transform: { translation: [100, 0, 0], rotation: [0, 90, 0], scale: [1, 1, 1] },
          parameters: [],
          links: [],
        },
      ],
    },
    dependencies: {
      schemaVersion: 1,
      nativeProfile: { profileId: "native-v7-default", dataFileVersion: 7, gameMode: 13 },
      itemIds: [7, 63],
      actorClassIds: ["Gameplay.Block"],
      parameterSchemas: [{ schemaId: "ugc.health", schemaVersion: 1 }],
      linkFeatureIds: ["ugc.link"],
      requiredFeatureIds: ["template-object-v1"],
    },
    ...overrides,
  };
}

function allocator(prefix: string): UgcpImportRequest["allocateProjectId"] {
  return (kind, localId) => `${prefix}.${kind}.${localId}`;
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function jsonFile(files: Record<string, Uint8Array>, path: string): Record<string, unknown> {
  return JSON.parse(strFromU8(files[path])) as Record<string, unknown>;
}

function writeJson(files: Record<string, Uint8Array>, path: string, value: unknown): void {
  files[path] = strToU8(JSON.stringify(value));
}

function refreshEntry(files: Record<string, Uint8Array>, path: string): void {
  const manifest = jsonFile(files, UGCP_MANIFEST_PATH);
  const entries = manifest.entries as Array<Record<string, unknown>>;
  const entry = entries.find((candidate) => candidate.path === path);
  if (!entry) throw new Error(`missing fixture entry ${path}`);
  entry.byteLength = files[path].byteLength;
  entry.sha256 = digest(files[path]);
  writeJson(files, UGCP_MANIFEST_PATH, manifest);
}

function rezip(files: Record<string, Uint8Array>): Uint8Array {
  return zipSync(files, { level: 0, mtime: ZIP_TIME });
}

async function unzipUgcp(source: Uint8Array): Promise<Record<string, Uint8Array>> {
  return unzipSync(await openArchiveEnvelope("ugcp", source));
}

async function sealUgcpFiles(files: Record<string, Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
  return sealArchiveEnvelope("ugcp", rezip(files));
}

type LegacyTemplate = Omit<UgcpTemplateObject, "schemaVersion"> & { readonly schemaVersion: 1 };

function parameterOrder(parameter: UgcpTypedParameter): string {
  return `${parameter.schemaId}\0${parameter.schemaVersion.toString().padStart(5, "0")}\0${parameter.key}`;
}

async function legacyFiles(
  actorColor: readonly [number, number, number, number] = [1 / 255, 128 / 255, 1, 1],
): Promise<{
  files: Record<string, Uint8Array>;
  template: LegacyTemplate;
  dependencies: UgcpNativeDependencies;
  canonicalDigest: string;
}> {
  const files = await unzipUgcp(await encodeUgcp(source({ previewWebp: previewWebp(3) })));
  const currentTemplate = jsonFile(files, UGCP_TEMPLATE_PATH) as unknown as UgcpTemplateObject;
  const template: LegacyTemplate = {
    ...currentTemplate,
    schemaVersion: 1,
    objects: currentTemplate.objects.map((member, index) => {
      if (index !== 0) return member;
      const parameters: UgcpTypedParameter[] = [
        ...member.parameters,
        {
          schemaId: PROJECT_UGCP_PARAMETER_SCHEMA_ID,
          schemaVersion: 1,
          key: "color",
          value: { type: "color", value: actorColor },
        },
        {
          schemaId: PROJECT_UGCP_PARAMETER_SCHEMA_ID,
          schemaVersion: 1,
          key: "param-000000",
          value: { type: "number", value: -12.123456789 },
        },
        {
          schemaId: PROJECT_UGCP_PARAMETER_SCHEMA_ID,
          schemaVersion: 1,
          key: "transform-mode",
          value: { type: "integer", value: 2 },
        },
        {
          schemaId: "ugc.health",
          schemaVersion: 1,
          key: "generic-color",
          value: { type: "color", value: [0.1, 0.5, 128 / 255, 1] },
        },
      ];
      parameters.sort((left, right) => {
        const a = parameterOrder(left);
        const b = parameterOrder(right);
        return a < b ? -1 : a > b ? 1 : 0;
      });
      return { ...member, parameters };
    }),
  };
  const dependencies = normalizeUgcpDependencies({
    ...jsonFile(files, UGCP_DEPENDENCIES_PATH),
    parameterSchemas: [
      { schemaId: PROJECT_UGCP_PARAMETER_SCHEMA_ID, schemaVersion: 1 },
      ...source().dependencies.parameterSchemas,
    ],
  });
  // Hash the exact normalized V1 doubles before any Float32 migration.
  const canonicalDigest = digest(canonicalUgcpBytes(template as unknown as UgcpTemplateObject, dependencies));
  const manifest = jsonFile(files, UGCP_MANIFEST_PATH);
  const provenance = manifest.provenance as Record<string, unknown>;
  (provenance.exporter as Record<string, unknown>).ugcpSchemaVersion = 1;
  manifest.schemaVersion = 1;
  manifest.canonicalTemplateDigest = canonicalDigest;
  writeJson(files, UGCP_MANIFEST_PATH, manifest);
  writeJson(files, UGCP_TEMPLATE_PATH, template);
  writeJson(files, UGCP_DEPENDENCIES_PATH, dependencies);
  refreshEntry(files, UGCP_TEMPLATE_PATH);
  refreshEntry(files, UGCP_DEPENDENCIES_PATH);
  return { files, template, dependencies, canonicalDigest };
}

const MIGRATED_POLICY: UgcpDependencyPolicy = {
  ...POLICY,
  parameterSchemas: [
    ...POLICY.parameterSchemas,
    { schemaId: PROJECT_UGCP_PARAMETER_SCHEMA_ID, schemaVersion: 2 },
  ],
};

function expectCode(error: unknown, code: UgcpError["code"]): void {
  expect(error).toBeInstanceOf(UgcpError);
  expect((error as UgcpError).code).toBe(code);
}

function expectSyncCode(run: () => unknown, code: UgcpError["code"]): void {
  let failure: unknown;
  try {
    run();
  } catch (error) {
    failure = error;
  }
  expectCode(failure, code);
}

describe("UGCP V2 codec", () => {
  it("round-trips a portable flat TemplateObject with typed params and approved links", async () => {
    const archive = await encodeUgcp(source({ previewWebp: previewWebp() }));
    expect([...archive.subarray(0, 2)]).not.toEqual([0x50, 0x4b]);
    const zip = await openArchiveEnvelope("ugcp", archive);
    expect(inspectUgcpArchive(zip).map((entry) => entry.path).sort()).toEqual([
      UGCP_DEPENDENCIES_PATH,
      UGCP_MANIFEST_PATH,
      UGCP_PREVIEW_PATH,
      UGCP_TEMPLATE_PATH,
    ].sort());

    const decoded = await decodeUgcp(archive, POLICY);
    expect(decoded.manifest).toMatchObject({
      format: "ugcp",
      schemaVersion: 2,
      packageId: "package-001",
      definitionLineageId: "lineage-bridge",
      rootTemplateObjectId: "template-root",
      provenance: {
        originProjectId: "origin-project",
        originDefinitionId: "origin-definition",
        sourceContentRevision: 4,
      },
    });
    expect(decoded.template.objects).toHaveLength(2);
    expect(decoded.template.objects[0].parameters[0].value).toEqual({ type: "integer", value: 100 });
    expect(decoded.template.objects[0].links[0]).toMatchObject({
      featureId: "ugc.link",
      targetLocalId: "object-b",
    });
    expect(decoded.previewWebp).toEqual(previewWebp());
    expect(decoded.canonicalDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(decoded.packageDigest).toBe(digest(archive));
  });

  it("reads legacy plain ZIP containers", async () => {
    const encrypted = await encodeUgcp(source());
    const legacyPlainZip = await openArchiveEnvelope("ugcp", encrypted);
    const decoded = await decodeUgcp(legacyPlainZip, POLICY);

    expect(decoded.manifest.packageId).toBe("package-001");
    expect(decoded.packageDigest).toBe(digest(legacyPlainZip));
  });

  it("round-trips large scalar-heavy templates within the JSON byte quota", async () => {
    const base = source();
    const member = base.template.objects[0];
    const objects = Array.from({ length: 20_000 }, (_, index) => ({
      ...member,
      localId: `object-${index.toString().padStart(6, "0")}`,
      transform: {
        ...member.transform,
        translation: [index, 0, 0] as const,
      },
      links: [],
    }));
    const archive = await encodeUgcp(source({
      template: {
        ...base.template,
        objects,
      },
    }));
    const templateBytes = (await unzipUgcp(archive))[UGCP_TEMPLATE_PATH];

    expect(templateBytes.byteLength).toBeLessThanOrEqual(8 * 1024 * 1024);
    await expect(decodeUgcp(archive, POLICY)).resolves.toMatchObject({
      template: { objects: { length: objects.length } },
    });
  }, 20_000);

  it("still rejects JSON that exceeds the structural depth quota", async () => {
    const files = await unzipUgcp(await encodeUgcp(source()));
    const template = jsonFile(files, UGCP_TEMPLATE_PATH);
    let nested: unknown = "leaf";
    for (let depth = 0; depth < 25; depth += 1) nested = [nested];
    template.excessiveDepth = nested;
    writeJson(files, UGCP_TEMPLATE_PATH, template);
    refreshEntry(files, UGCP_TEMPLATE_PATH);

    await expect(decodeUgcp(await sealUgcpFiles(files), POLICY)).rejects.toSatisfy((error: unknown) => {
      expectCode(error, "INVALID_JSON");
      expect((error as Error).message).toContain("结构深度");
      return true;
    });
  });

  it("canonicalizes ordering and excludes package identity, provenance, export time, and preview", async () => {
    const first = await decodeUgcp(await encodeUgcp(source({ previewWebp: previewWebp(1) })), POLICY);
    const reorderedTemplate = source().template;
    const secondSource = source({
      packageId: "package-002",
      definitionLineageId: "another-lineage",
      provenance: {
        ...source().provenance,
        originProjectId: "different-project",
        exportedAt: "2026-08-26T02:00:00.000Z",
      },
      template: {
        ...reorderedTemplate,
        objects: [...reorderedTemplate.objects].reverse(),
      },
      dependencies: {
        ...source().dependencies,
        itemIds: [...source().dependencies.itemIds].reverse(),
      },
      previewWebp: previewWebp(2),
    });
    const second = await decodeUgcp(await encodeUgcp(secondSource), POLICY);

    expect(second.canonicalDigest).toBe(first.canonicalDigest);
    expect(second.canonicalBytes).toEqual(first.canonicalBytes);
    expect(second.packageDigest).not.toBe(first.packageDigest);
  });

  it("rejects path traversal before decompression", async () => {
    const files = await unzipUgcp(await encodeUgcp(source()));
    files["../outside.json"] = strToU8("{}");
    const archive = await sealUgcpFiles(files);
    await expect(decodeUgcp(archive, POLICY)).rejects.toSatisfy((error: unknown) => {
      expectCode(error, "UNSAFE_PATH");
      return true;
    });
  });

  it("rejects authoritative native resources and active content in V1", async () => {
    const base = await unzipUgcp(await encodeUgcp(source()));
    const withBaseline = { ...base, "assets/base.data": new Uint8Array([1, 2, 3]) };
    await expect(decodeUgcp(await sealUgcpFiles(withBaseline), POLICY)).rejects.toSatisfy((error: unknown) => {
      expectCode(error, "FORBIDDEN_RESOURCE");
      return true;
    });

    const withScript = { ...base, "meta/preview.svg": strToU8("<svg><script/></svg>") };
    await expect(decodeUgcp(await sealUgcpFiles(withScript), POLICY)).rejects.toSatisfy((error: unknown) => {
      expectCode(error, "ACTIVE_CONTENT");
      return true;
    });
  });

  it("rejects WebP previews whose dimensions or decoded pixel count exceed quotas", async () => {
    await expect(encodeUgcp(source({
      previewWebp: previewWebp(0, MAX_UGCP_PREVIEW_DIMENSION + 1, 1),
    }))).rejects.toSatisfy((error: unknown) => {
      expectCode(error, "ARCHIVE_LIMIT");
      return true;
    });

    const files = await unzipUgcp(await encodeUgcp(source({ previewWebp: previewWebp() })));
    files[UGCP_PREVIEW_PATH] = new Uint8Array(
      previewWebp(0, 8_192, Math.floor(MAX_UGCP_PREVIEW_PIXELS / 8_192) + 1),
    );
    refreshEntry(files, UGCP_PREVIEW_PATH);
    await expect(decodeUgcp(await sealUgcpFiles(files), POLICY)).rejects.toSatisfy((error: unknown) => {
      expectCode(error, "ARCHIVE_LIMIT");
      return true;
    });
  });

  it("rejects animated and structurally truncated WebP previews", async () => {
    await expect(encodeUgcp(source({ previewWebp: previewWebp(0, 1, 1, 0x02) })))
      .rejects.toSatisfy((error: unknown) => {
        expectCode(error, "ACTIVE_CONTENT");
        return true;
      });
    await expect(encodeUgcp(source({ previewWebp: previewWebp().subarray(0, 29) })))
      .rejects.toSatisfy((error: unknown) => {
        expectCode(error, "ACTIVE_CONTENT");
        return true;
      });
  });

  it("rejects excessive ZIP entry counts and case-insensitive path collisions", () => {
    const tooManyEntries: Record<string, Uint8Array> = {};
    for (let index = 0; index <= MAX_UGCP_ARCHIVE_ENTRIES; index += 1) {
      tooManyEntries[`entry-${index}.json`] = strToU8("{}");
    }
    expectSyncCode(() => inspectUgcpArchive(rezip(tooManyEntries)), "ARCHIVE_LIMIT");

    expectSyncCode(() => inspectUgcpArchive(rezip({
      "manifest.json": strToU8("{}"),
      "Manifest.json": strToU8("{}"),
    })), "UNSAFE_PATH");
  });

  it("rejects excessive per-entry compression ratios before decompression", () => {
    const highlyCompressible = new Uint8Array(1024 * 1024);
    expectSyncCode(
      () => inspectUgcpArchive(zipSync({ "compressed.bin": highlyCompressible }, { level: 9, mtime: ZIP_TIME })),
      "ARCHIVE_LIMIT",
    );
  });

  it("rejects an excessive cumulative expanded size before decompression", () => {
    const entrySize = Math.floor(MAX_UGCP_EXPANDED_BYTES / 3) + 1;
    const seed = new Uint8Array(16 * 1024);
    let random = 0x1234_5678;
    for (let index = 0; index < seed.byteLength; index += 1) {
      random = (Math.imul(random, 1_664_525) + 1_013_904_223) >>> 0;
      seed[index] = random >>> 24;
    }
    const payload = new Uint8Array(entrySize);
    for (let offset = 0; offset < payload.byteLength; offset += seed.byteLength) {
      payload.set(seed.subarray(0, Math.min(seed.byteLength, payload.byteLength - offset)), offset);
    }
    const archive = zipSync({
      "one.bin": payload,
      "two.bin": payload,
      "three.bin": payload,
    }, { level: 9, mtime: ZIP_TIME });

    let failure: unknown;
    try {
      inspectUgcpArchive(archive);
    } catch (error) {
      failure = error;
    }
    expectCode(failure, "ARCHIVE_LIMIT");
    expect((failure as Error).message).toContain("累计展开大小");
  });

  it("rejects project identity and instance-only fields inside TemplateObject", async () => {
    const files = await unzipUgcp(await encodeUgcp(source()));
    const template = jsonFile(files, UGCP_TEMPLATE_PATH);
    const objects = template.objects as Array<Record<string, unknown>>;
    objects[0].projectId = "must-not-cross-projects";
    writeJson(files, UGCP_TEMPLATE_PATH, template);
    refreshEntry(files, UGCP_TEMPLATE_PATH);

    await expect(decodeUgcp(await sealUgcpFiles(files), POLICY)).rejects.toSatisfy((error: unknown) => {
      expectCode(error, "FORBIDDEN_FIELD");
      return true;
    });
  });

  it("rejects unknown required native dependencies before import planning", async () => {
    const unknown = source({
      template: {
        ...source().template,
        objects: source().template.objects.map((object, index) => index === 0
          ? { ...object, native: { ...object.native, itemId: 999 } }
          : object),
      },
      dependencies: { ...source().dependencies, itemIds: [7, 63, 999] },
    });
    const archive = await encodeUgcp(unknown);
    await expect(decodeUgcp(archive, POLICY)).rejects.toSatisfy((error: unknown) => {
      expectCode(error, "UNKNOWN_DEPENDENCY");
      return true;
    });
    await expect(decodeUgcpStandalone(archive)).resolves.toMatchObject({
      dependencies: { itemIds: [7, 63, 999] },
    });
  });

  it("checks indexed entry digests as corruption detection, not authentication", async () => {
    const files = await unzipUgcp(await encodeUgcp(source()));
    files[UGCP_TEMPLATE_PATH][files[UGCP_TEMPLATE_PATH].byteLength - 2] ^= 1;
    await expect(decodeUgcp(await sealUgcpFiles(files), POLICY)).rejects.toSatisfy((error: unknown) => {
      expectCode(error, "DIGEST_MISMATCH");
      expect((error as Error).message).toContain("损坏或条目错配");
      return true;
    });
  });
});

describe("UGCP V1 migration", () => {
  it.each(["encrypted", "plain"] as const)("verifies and upgrades a genuine %s V1 package once", async (container) => {
    const legacy = await legacyFiles();
    const archive = container === "plain" ? rezip(legacy.files) : await sealUgcpFiles(legacy.files);
    const decoded = await decodeUgcp(archive, MIGRATED_POLICY);
    const member = decoded.template.objects[0];
    const parameters = new Map(member.parameters.map((parameter) => [parameter.key, parameter]));

    expect(decoded.migration).toEqual({
      sourceSchemaVersion: 1,
      targetSchemaVersion: 2,
      sourceCanonicalDigest: legacy.canonicalDigest,
      sourcePackageDigest: digest(archive),
      convertedActorColors: 1,
    });
    expect(decoded.manifest.schemaVersion).toBe(2);
    expect(decoded.template.schemaVersion).toBe(2);
    expect(decoded.manifest.provenance.exporter.ugcpSchemaVersion).toBe(1);
    expect(parameters.get("color")).toMatchObject({
      schemaVersion: 2,
      value: { type: "color", value: [Math.fround(1 / 255), Math.fround(128 / 255), 1, 1] },
    });
    expect(parameters.get("param-000000")).toMatchObject({
      schemaVersion: 2,
      value: { type: "number", value: -12.123456789 },
    });
    expect(parameters.get("transform-mode")?.schemaVersion).toBe(2);
    expect(parameters.get("generic-color")).toMatchObject({
      schemaVersion: 1,
      value: { type: "color", value: [Math.fround(0.1), 0.5, Math.fround(128 / 255), 1] },
    });
    expect(member.native).toEqual(legacy.template.objects[0].native);
    expect(member.transform).toEqual(legacy.template.objects[0].transform);
    expect(member.links).toEqual(legacy.template.objects[0].links);
    expect(decoded.dependencies.parameterSchemas).toEqual([
      { schemaId: PROJECT_UGCP_PARAMETER_SCHEMA_ID, schemaVersion: 2 },
      { schemaId: "ugc.health", schemaVersion: 1 },
    ]);
    expect(decoded.previewWebp).toEqual(previewWebp(3));
    expect(decoded.canonicalDigest).toBe(digest(decoded.canonicalBytes));
    expect(decoded.canonicalDigest).not.toBe(legacy.canonicalDigest);
    expect(decoded.manifest.canonicalTemplateDigest).toBe(decoded.canonicalDigest);
    expect(decoded.packageDigest).toBe(digest(archive));
    const contents = JSON.parse(strFromU8(decoded.canonicalBytes)) as {
      template: unknown;
      dependencies: unknown;
    };
    expect(contents).toEqual({ template: decoded.template, dependencies: decoded.dependencies });
  });

  it("rejects corrupted V1 entry hashes before color migration", async () => {
    const legacy = await legacyFiles();
    legacy.files[UGCP_TEMPLATE_PATH][10] ^= 1;

    await expect(decodeUgcpStandalone(await sealUgcpFiles(legacy.files))).rejects.toSatisfy(
      (error: unknown) => {
        expectCode(error, "DIGEST_MISMATCH");
        expect((error as Error).message).toContain("条目");
        return true;
      },
    );
  });

  it("rejects a stale V1 canonical digest even when every entry hash was refreshed", async () => {
    const legacy = await legacyFiles();
    const template = jsonFile(legacy.files, UGCP_TEMPLATE_PATH);
    template.displayName = "Changed after hashing";
    writeJson(legacy.files, UGCP_TEMPLATE_PATH, template);
    refreshEntry(legacy.files, UGCP_TEMPLATE_PATH);

    await expect(decodeUgcpStandalone(await sealUgcpFiles(legacy.files))).rejects.toSatisfy(
      (error: unknown) => {
        expectCode(error, "DIGEST_MISMATCH");
        expect((error as Error).message).toContain("canonical");
        return true;
      },
    );
  });

  it.each([
    [0.5, 0, 1, 1],
    [1 / 255, 128 / 255, 1, 0.5],
    [-0.1, 0, 1, 1],
    [2, 0, 1, 1],
  ] as const)("rejects an invalid legacy Actor color %j", async (...channels) => {
    const legacy = await legacyFiles(channels);

    await expect(decodeUgcpStandalone(await sealUgcpFiles(legacy.files))).rejects.toSatisfy((error: unknown) => {
      expectCode(error, "INVALID_SCHEMA");
      return true;
    });
  });

  it.each(["future-manifest", "mismatched-template", "mismatched-exporter"] as const)(
    "rejects %s instead of guessing its color semantics",
    async (mutation) => {
      const legacy = await legacyFiles();
      if (mutation === "mismatched-template") {
        const template = jsonFile(legacy.files, UGCP_TEMPLATE_PATH);
        template.schemaVersion = 2;
        writeJson(legacy.files, UGCP_TEMPLATE_PATH, template);
        refreshEntry(legacy.files, UGCP_TEMPLATE_PATH);
      } else {
        const manifest = jsonFile(legacy.files, UGCP_MANIFEST_PATH);
        if (mutation === "future-manifest") manifest.schemaVersion = 3;
        else {
          const provenance = manifest.provenance as Record<string, unknown>;
          (provenance.exporter as Record<string, unknown>).ugcpSchemaVersion = 2;
        }
        writeJson(legacy.files, UGCP_MANIFEST_PATH, manifest);
      }

      await expect(decodeUgcpStandalone(await sealUgcpFiles(legacy.files))).rejects.toSatisfy((error: unknown) => {
        expectCode(error, "INVALID_SCHEMA");
        return true;
      });
    },
  );

  it.each([
    { wireVersion: 1, field: "parameter" },
    { wireVersion: 1, field: "dependency" },
    { wireVersion: 2, field: "parameter" },
    { wireVersion: 2, field: "dependency" },
  ] as const)("rejects Actor schema mixing in V$wireVersion $field", async ({ wireVersion, field }) => {
    const legacy = await legacyFiles();
    let files = legacy.files;
    if (wireVersion === 2) {
      const upgraded = await decodeUgcpStandalone(await sealUgcpFiles(files));
      files = await unzipUgcp(await encodeUgcp({
        packageId: "current-schema-mixing",
        definitionLineageId: upgraded.manifest.definitionLineageId,
        provenance: {
          ...upgraded.manifest.provenance,
          exporter: { ...upgraded.manifest.provenance.exporter, ugcpSchemaVersion: 2 },
        },
        template: upgraded.template,
        dependencies: upgraded.dependencies,
      }));
    }
    const incompatibleVersion = wireVersion === 1 ? 2 : 1;
    const path = field === "parameter" ? UGCP_TEMPLATE_PATH : UGCP_DEPENDENCIES_PATH;
    const contents = jsonFile(files, path);
    const entries = field === "parameter"
      ? (contents.objects as Array<Record<string, unknown>>)[0].parameters as Array<Record<string, unknown>>
      : contents.parameterSchemas as Array<Record<string, unknown>>;
    const actorState = entries.find((parameter) => parameter.schemaId === PROJECT_UGCP_PARAMETER_SCHEMA_ID)!;
    actorState.schemaVersion = incompatibleVersion;
    writeJson(files, path, contents);
    refreshEntry(files, path);

    await expect(decodeUgcpStandalone(await sealUgcpFiles(files))).rejects.toSatisfy((error: unknown) => {
      expectCode(error, "INVALID_SCHEMA");
      expect((error as Error).message).toContain(`必须与 UGCP schema ${wireVersion} 一致`);
      return true;
    });
  });

  it("writes only V2 with a new exporter identity and does not migrate current HDR colors", async () => {
    const legacy = await legacyFiles();
    const migrated = await decodeUgcpStandalone(await sealUgcpFiles(legacy.files));
    const upgradedSource = {
      packageId: "upgraded-package",
      definitionLineageId: migrated.manifest.definitionLineageId,
      provenance: migrated.manifest.provenance,
      template: migrated.template,
      dependencies: migrated.dependencies,
    };
    await expect(encodeUgcp(upgradedSource)).rejects.toSatisfy((error: unknown) => {
      expectCode(error, "INVALID_SCHEMA");
      return true;
    });
    const current = await decodeUgcpStandalone(await encodeUgcp({
      ...upgradedSource,
      provenance: {
        ...upgradedSource.provenance,
        exporter: { ...upgradedSource.provenance.exporter, ugcpSchemaVersion: 2 },
      },
      template: {
        ...migrated.template,
        objects: migrated.template.objects.map((member, index) => index === 0
          ? {
            ...member,
            parameters: member.parameters.map((parameter): UgcpTypedParameter => parameter.key === "color"
              ? { ...parameter, value: { type: "color", value: [-2, 1_000_000, Math.fround(0.1234567), 1] } }
              : parameter),
          }
          : member),
      },
    }));

    expect(current.migration).toBeUndefined();
    expect(current.manifest.schemaVersion).toBe(2);
    expect(current.manifest.provenance.exporter.ugcpSchemaVersion).toBe(2);
    expect(current.template.objects[0].parameters.find((parameter) => parameter.key === "color")?.value).toEqual({
      type: "color", value: [-2, 1_000_000, Math.fround(0.1234567), 1],
    });
  });
});

describe("UGCP atomic import and conflicts", () => {
  it("fully validates, atomically remaps every local ID, and rewrites links", async () => {
    const archive = await encodeUgcp(source());
    const result = await importUgcp(archive, EMPTY_UGCP_IMPORT_STATE, POLICY, {
      allocateProjectId: allocator("project"),
    });

    expect(result.plan.status).toBe("inserted");
    expect(result.state.revision).toBe(1);
    expect(result.state.definitions).toHaveLength(1);
    const definition = result.state.definitions[0];
    expect(definition).toMatchObject({
      id: "project.definition.template-root",
      lineageId: "lineage-bridge",
      name: "Bridge",
      template: { rootId: "project.template-root.template-root" },
    });
    expect(definition.template.objects.map((object) => object.id)).toEqual([
      "project.object.object-a",
      "project.object.object-b",
    ]);
    expect(definition.template.objects[0].links[0].targetId).toBe("project.object.object-b");
    expect(EMPTY_UGCP_IMPORT_STATE).toEqual({ revision: 0, definitions: [], packages: [] });
  });

  it("treats same-lineage byte-identical canonical content as idempotent", async () => {
    const first = await importUgcp(await encodeUgcp(source()), EMPTY_UGCP_IMPORT_STATE, POLICY, {
      allocateProjectId: allocator("first"),
    });
    const allocateAgain = vi.fn(allocator("unused"));
    const secondArchive = await encodeUgcp(source({
      packageId: "package-002",
      provenance: { ...source().provenance, exportedAt: "2026-08-26T03:00:00.000Z" },
    }));
    const second = await importUgcp(secondArchive, first.state, POLICY, { allocateProjectId: allocateAgain });

    expect(second.plan.status).toBe("idempotent");
    expect(second.state.definitions).toBe(first.state.definitions);
    expect(second.state.packages).toHaveLength(2);
    expect(allocateAgain).not.toHaveBeenCalled();
  });

  it("rejects one packageId with different envelope bytes even when canonical content matches", async () => {
    const first = await importUgcp(await encodeUgcp(source()), EMPTY_UGCP_IMPORT_STATE, POLICY, {
      allocateProjectId: allocator("first"),
    });
    const changedEnvelope = await encodeUgcp(source({
      provenance: { ...source().provenance, exportedAt: "2026-08-26T04:00:00.000Z" },
    }));
    const allocateAgain = vi.fn(allocator("unused"));
    await expect(importUgcp(changedEnvelope, first.state, POLICY, { allocateProjectId: allocateAgain }))
      .rejects.toSatisfy((error: unknown) => {
        expectCode(error, "PACKAGE_ID_CONFLICT");
        return true;
      });
    expect(allocateAgain).not.toHaveBeenCalled();
    expect(first.state.revision).toBe(1);
    expect(first.state.definitions).toHaveLength(1);
  });

  it("requires explicit replace or fork for same-lineage different content", async () => {
    const first = await importUgcp(await encodeUgcp(source()), EMPTY_UGCP_IMPORT_STATE, POLICY, {
      allocateProjectId: allocator("first"),
    });
    const changedTemplate = {
      ...source().template,
      objects: source().template.objects.map((object, index) => index === 0
        ? { ...object, transform: { ...object.transform, translation: [25, 0, 0] as const } }
        : object),
    };
    const changedArchive = await encodeUgcp(source({ packageId: "package-002", template: changedTemplate }));
    const decoded = await decodeUgcp(changedArchive, POLICY);
    const unused = vi.fn(allocator("unused"));
    expectSyncCode(
      () => planUgcpImport(decoded, first.state, { allocateProjectId: unused }),
      "LINEAGE_CONTENT_CONFLICT",
    );
    expect(unused).not.toHaveBeenCalled();

    const replaced = await importUgcp(changedArchive, first.state, POLICY, {
      lineageConflict: "replace",
      allocateProjectId: allocator("replacement"),
    });
    expect(replaced.plan.status).toBe("replaced");
    expect(replaced.state.definitions).toHaveLength(1);
    expect(replaced.state.definitions[0].id).toBe(first.state.definitions[0].id);
    expect(replaced.state.definitions[0].template.objects[0].transform.translation).toEqual([25, 0, 0]);

    const forked = await importUgcp(changedArchive, first.state, POLICY, {
      lineageConflict: "fork",
      forkLineageId: "lineage-bridge-fork",
      allocateProjectId: allocator("fork"),
    });
    expect(forked.plan.status).toBe("forked");
    expect(forked.state.definitions).toHaveLength(2);
    expect(forked.state.definitions[1]).toMatchObject({ lineageId: "lineage-bridge-fork", name: "Bridge (2)" });
  });

  it("does not merge distinct lineages with identical canonical bytes and suffixes names deterministically", async () => {
    const first = await importUgcp(await encodeUgcp(source()), EMPTY_UGCP_IMPORT_STATE, POLICY, {
      allocateProjectId: allocator("first"),
    });
    const secondArchive = await encodeUgcp(source({
      packageId: "package-002",
      definitionLineageId: "lineage-independent",
    }));
    const second = await importUgcp(secondArchive, first.state, POLICY, {
      allocateProjectId: allocator("second"),
    });
    expect(second.plan.status).toBe("inserted");
    expect(second.state.definitions.map((definition) => [definition.lineageId, definition.name])).toEqual([
      ["lineage-bridge", "Bridge"],
      ["lineage-independent", "Bridge (2)"],
    ]);
  });

  it("compares canonical bytes after a digest-index hit instead of trusting the digest", async () => {
    const first = await importUgcp(await encodeUgcp(source()), EMPTY_UGCP_IMPORT_STATE, POLICY, {
      allocateProjectId: allocator("first"),
    });
    const decoded = await decodeUgcp(await encodeUgcp(source({ packageId: "package-002" })), POLICY);
    const collisionState: UgcpImportState = {
      ...first.state,
      definitions: [{
        ...first.state.definitions[0],
        canonicalDigest: decoded.canonicalDigest,
        canonicalBytes: strToU8("different canonical bytes"),
      }],
    };
    expectSyncCode(
      () => planUgcpImport(decoded, collisionState, { allocateProjectId: allocator("unused") }),
      "LINEAGE_CONTENT_CONFLICT",
    );
  });

  it("performs zero writes and no ID allocation when complete preflight fails", async () => {
    const state = await importUgcp(await encodeUgcp(source()), EMPTY_UGCP_IMPORT_STATE, POLICY, {
      allocateProjectId: allocator("first"),
    });
    const definitions = state.state.definitions;
    const packages = state.state.packages;
    const allocateAgain = vi.fn(allocator("unused"));
    const unknown = source({
      packageId: "package-unknown",
      definitionLineageId: "lineage-unknown",
      template: {
        ...source().template,
        objects: source().template.objects.map((object) => ({ ...object, native: { itemId: 999 } })),
      },
      dependencies: {
        ...source().dependencies,
        itemIds: [999],
        actorClassIds: [],
      },
    });

    await expect(importUgcp(await encodeUgcp(unknown), state.state, POLICY, { allocateProjectId: allocateAgain }))
      .rejects.toSatisfy((error: unknown) => {
        expectCode(error, "UNKNOWN_DEPENDENCY");
        return true;
      });
    expect(allocateAgain).not.toHaveBeenCalled();
    expect(state.state.revision).toBe(1);
    expect(state.state.definitions).toBe(definitions);
    expect(state.state.packages).toBe(packages);
  });
});
