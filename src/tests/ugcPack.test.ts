// @vitest-environment node
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { readActorHeader, readActorRecord } from "../data/ActorRecordReader";
import type {
  ActorSpec,
  AxisAlignedBatch,
  BlockBatch,
  BoxBatch,
  EditPlan,
  OrientedBoxBatch,
  PlateBatch,
} from "../data/compileInWorker";
import { WASM_PROTOCOL_VERSION, type WasmBuildRequest } from "../data/ugc/wasmProtocol";
import { ueRotationToQuaternion } from "../editor/transform";
import { GAME_MODE_OPTIONS } from "../tools/mapSettings";
import { planBatches, planModel } from "../tools/modelVoxel/planModel";
import type { SparseVoxels } from "../tools/modelVoxel/voxelize";
import { loadWasmPack, type WasmPack } from "./wasmPackHarness";

const here = dirname(fileURLToPath(import.meta.url));
const TEST_MAPS = resolve(here, "../../../Test_Maps");
const PACK = resolve(here, "../generated/ugc.pack");
const FIXED_SAMPLE_SHA256 = "1695b4357a98f0526f3e4e870efb44583347460f1016ed53729862e3e064feb0";
const OPTIONS = {
  gameMode: 13,
  mapSize: 2,
  mapName: "地图-编译测试",
  skyLevelNameIndex: 2,
  groundNameIndex: 3,
} as const;

function blocks(): BlockBatch {
  return {
    kind: "blocks",
    cells: Uint16Array.of(3, 4, 5, 300, 7, 8),
    colors: Float32Array.of(1, 0.5, 0, -2.5, 1.25, 65_536),
    itemIds: Uint16Array.of(1, 121),
    rotation: 2,
  };
}

function emptyBlocks(): BlockBatch {
  return {
    kind: "blocks",
    cells: new Uint16Array(0),
    colors: new Float32Array(0),
    itemIds: new Uint16Array(0),
    rotation: 0,
  };
}

function plates(): PlateBatch {
  return {
    kind: "plates",
    positions: Float32Array.of(25, 12.5, 25, 75, 12.5, 25),
    colors: Float32Array.of(1, 1, 1, 0, 0, 0),
    itemIds: Uint16Array.of(7, 10),
    scale: [1, 0.5, 0.25],
    rotation: [0, 90, 0],
  };
}

function boxes(): BoxBatch {
  return {
    kind: "boxes",
    positions: Float32Array.of(100, 200, 300, -50, 25, 75),
    scales: Float32Array.of(1, 2, 3, 0.25, 0.5, 0.75),
    colors: Float32Array.of(1, 2, 3, 250, 128, 64),
    itemIds: Uint16Array.of(1, 134),
    rotation: [0, 0, 0],
  };
}

function orientedBoxes(): OrientedBoxBatch {
  return {
    kind: "oriented-boxes",
    positions: Float32Array.of(100, 200, 300, -50, 25, 75),
    scales: Float32Array.of(1, 2, 3, 0.25, 0.5, 0.75),
    rotations: Float32Array.of(10, 20, 30, -35, 80, -15),
    colors: Float32Array.of(1, 2, 3, 250, 128, 64),
    itemIds: Uint16Array.of(7, 134),
  };
}

function axisAlignedBoxes(): AxisAlignedBatch {
  return {
    kind: "axis-aligned",
    positions: Float32Array.of(100, 200, 300, -50, 25, 75),
    scales: Uint8Array.of(1, 2, 3, 4, 5, 255),
    colors: Float32Array.of(1, 2, 3, 250, 128, 64),
    itemIds: Uint16Array.of(63, 5),
  };
}

function compact(
  cell: [number, number, number],
  itemId = 1,
  actorId?: number,
  color: [number, number, number] | null = [1, 1, 1],
): ActorSpec {
  return {
    transform: { mode: 1, cell, rotationIndex: 0 },
    itemId,
    ...(actorId === undefined ? {} : { actorId }),
    color,
  };
}

function axisAligned(
  location: [number, number, number],
  scale: [number, number, number],
  itemId = 63,
  actorId?: number,
): ActorSpec {
  return {
    transform: { mode: 3, location, scale },
    itemId,
    ...(actorId === undefined ? {} : { actorId }),
    color: null,
  };
}

/**
 * The one real map this suite pins, when this checkout has it.
 *
 * `Test_Maps` is game data, not something the repository carries, so a clone
 * without it is normal. Resolved once at collection time so the dependent test
 * reports as skipped instead of failing on a missing directory.
 */
function findSample(): { name: string; bytes: Uint8Array } | null {
  if (!existsSync(TEST_MAPS)) return null;
  const pending = [TEST_MAPS];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        pending.push(path);
        continue;
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".data")) continue;
      const bytes = new Uint8Array(readFileSync(path));
      if (sha256(bytes) === FIXED_SAMPLE_SHA256) {
        return { name: basename(entry.name, ".data"), bytes };
      }
    }
  }
  return null;
}

const SAMPLE = findSample();

function sha256(bytes: ArrayBuffer | Uint8Array): string {
  const value = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return createHash("sha256").update(value).digest("hex");
}

function expectVector(actual: readonly number[], expected: readonly number[], digits = 6): void {
  expect(actual).toHaveLength(expected.length);
  for (let index = 0; index < expected.length; index += 1) {
    expect(actual[index]).toBeCloseTo(expected[index], digits);
  }
}

describe("protected UGC WASM pack", () => {
  let pack: WasmPack;

  beforeAll(async () => {
    pack = await loadWasmPack(PACK);
  });

  it("decrypts to an import-free module with only the hardened ABI", () => {
    expect(WebAssembly.Module.imports(pack.module)).toEqual([]);
    expect(WebAssembly.Module.exports(pack.module).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "a", kind: "function" },
      { name: "f", kind: "function" },
      { name: "m", kind: "memory" },
      { name: "r", kind: "function" },
    ]);
    for (const section of ["name", "producers", "sourceMappingURL", "target_features"]) {
      expect(WebAssembly.Module.customSections(pack.module, section), section).toHaveLength(0);
    }
  });

  it("returns numeric error frames for malformed and unknown requests", () => {
    const malformed = pack.run(Uint8Array.of(0x55, 0x47, 0x43));
    expect([...malformed.subarray(0, 8)]).toEqual([
      0x55, 0x47, 0x43, 0x57, WASM_PROTOCOL_VERSION, 0, 0xff, 0,
    ]);
    expect(new DataView(malformed.buffer, malformed.byteOffset).getUint16(12, true)).toBe(1);

    const unknown = Uint8Array.of(
      0x55, 0x47, 0x43, 0x57, WASM_PROTOCOL_VERSION, 0, 0x77, 0, 0, 0, 0, 0,
    );
    const response = pack.run(unknown);
    expect(response[6]).toBe(0xff);
    expect(new DataView(response.buffer, response.byteOffset).getUint16(12, true)).toBe(3);
  });

  it("seals and opens CUGC and UGCP archives across AES block boundaries deterministically", () => {
    const prefix = Uint8Array.of(0x50, 0x4b, 0x03, 0x04);
    for (const kind of ["cugc", "ugcp"] as const) {
      const expectedHeader = new TextEncoder().encode(kind === "cugc" ? "CUGC1" : "UGCP1");
      for (const zipLength of [4, 15, 16, 17, 31, 32, 33]) {
        const zip = new Uint8Array(zipLength);
        zip.set(prefix);
        zip.fill(0x5a, prefix.length);

        const sealed = pack.sealArchive(kind, zip);
        expect(sealed.subarray(0, expectedHeader.length)).toEqual(expectedHeader);
        expect(sealed.subarray(0, 2)).not.toEqual(Uint8Array.of(0x50, 0x4b));
        expect(pack.sealArchive(kind, zip)).toEqual(sealed);
        expect(pack.openArchive(kind, sealed)).toEqual(zip);
      }
    }
  });

  it("rejects archive kind mismatches and ciphertext tampering", () => {
    const zip = Uint8Array.of(0x50, 0x4b, 0x03, 0x04, 0x61, 0x62, 0x63);
    const sealed = pack.sealArchive("cugc", zip);

    expect(() => pack.openArchive("ugcp", sealed)).toThrow(/code 4/);

    const tampered = sealed.slice();
    tampered[tampered.length - 1] ^= 1;
    expect(() => pack.openArchive("cugc", tampered)).toThrow(/code 6/);
  });

  // The real game map is a local fixture outside this repository. Clean CI
  // checkouts still exercise the synthetic WASM round trips below.
  it.skipIf(SAMPLE === null)("compiles the real sample to its fixed scene summary and valid artifacts", () => {
    const { name, bytes } = SAMPLE!;
    const compiled = pack.compile(bytes, name);
    const manifest = compiled.loadedScene.manifest;
    const actors = compiled.loadedScene.actors;
    const navmesh = compiled.loadedScene.navmesh!;

    expect(compiled.importedMap.sourceSha256).toBe("1695b4357a98f0526f3e4e870efb44583347460f1016ed53729862e3e064feb0");
    expect(compiled.importedMap.sceneKey).toBe("2473ad2faa2c05126449751f916a238ad7ac7065b13a216b797ff7bd818470b9");
    expect(compiled.sourceBytes).toBe(bytes);
    expect(manifest.mapName).toBe("UGCMap");
    expect(manifest.fileVersion).toBe(7);
    expect(manifest.actorCount).toBe(89_557);
    expect(manifest.links.pairs).toHaveLength(39);
    expect(manifest.links.groups).toEqual([]);
    expect(readActorHeader(actors)).toEqual({ count: 89_557, stride: 60 });
    expect(actors.byteLength).toBe(5_373_436);
    expect(sha256(actors)).toBe(manifest.actors.sha256);

    const nav = new DataView(navmesh);
    expect(String.fromCharCode(...new Uint8Array(navmesh, 0, 4))).toBe("UGCN");
    expect(nav.getUint16(4, true)).toBe(1);
    expect(nav.getUint16(6, true)).toBe(16);
    expect(nav.getUint32(8, true)).toBe(manifest.navmesh!.triangleCount);
    expect(nav.getUint32(12, true)).toBe(44);
    expect(navmesh.byteLength).toBe(16 + manifest.navmesh!.triangleCount * 44);
    expect(manifest.navmesh!.tileCount).toBeGreaterThan(0);
    expect(sha256(navmesh)).toBe(manifest.navmesh!.sha256);
  }, 60_000);

  it("writes compact blocks with the requested cells, rotation, items, and dye", () => {
    const written = pack.build({ target: "blank", batch: blocks(), options: OPTIONS });
    const compiled = pack.compile(written.bytes, "blocks");
    const first = readActorRecord(compiled.loadedScene.actors, 0);
    const second = readActorRecord(compiled.loadedScene.actors, 1);

    expect(written).toMatchObject({ actorCount: 2, mapSize: 2, gameMode: 13, fileVersion: 7 });
    expectVector(first.position, [-3.5, 5, -4.5]);
    expectVector(first.color, [1, 0.5, 0]);
    expect(first).toMatchObject({ itemId: 1, actorId: 0, transformMode: 1, hasColor: true });
    expectVector(second.position, [-300.5, 8, -7.5]);
    expectVector(second.color, [-2.5, 1.25, 65_536]);
    expect(second.itemId).toBe(121);
  });

  it("writes plates and boxes with free transforms and per-actor scales", () => {
    const written = pack.build({ target: "blank", batch: [plates(), boxes()], options: OPTIONS });
    const compiled = pack.compile(written.bytes, "free transforms");
    const plate = readActorRecord(compiled.loadedScene.actors, 0);
    const boxA = readActorRecord(compiled.loadedScene.actors, 2);
    const boxB = readActorRecord(compiled.loadedScene.actors, 3);

    expect(written.actorCount).toBe(4);
    expectVector(plate.position, [-0.25, 0.25, -0.125]);
    expectVector(plate.scale, [1, 0.25, 0.5]);
    expect(plate.transformMode).toBe(2);
    expectVector(boxA.position, [-1, 3, -2]);
    expectVector(boxA.scale, [1, 3, 2]);
    expectVector(boxB.position, [0.5, 0.75, -0.25]);
    expectVector(boxB.scale, [0.25, 0.75, 0.5]);
    expect(boxB.itemId).toBe(134);
  });

  it("round-trips a horizontally mirrored Item 7 as a positive mode-2 transform", () => {
    const rotation: [number, number, number] = [0.0932, 188.7221, -92.1474];
    const written = pack.build({
      target: "blank",
      actors: [{
        transform: {
          mode: 2,
          location: [5050, 9950, 1408.1585],
          scale: [1, 1, 3.2666],
          rotation,
        },
        itemId: 7,
        color: [12, 34, 56],
        params: [4, 5],
      }],
      options: OPTIONS,
    });
    const compiled = pack.compile(written.bytes, "mirrored slope");
    const record = readActorRecord(compiled.loadedScene.actors, 0);

    expect(record).toMatchObject({ itemId: 7, transformMode: 2, hasColor: true });
    expectVector(record.position, [-50.5, 14.081585, -99.5]);
    expectVector(record.scale, [1, 3.2666, 1]);
    expect(record.scale.every((axis) => axis > 0)).toBe(true);
    expectVector(record.quaternion, ueRotationToQuaternion(rotation));
    expect(compiled.loadedScene.manifest.customParams).toEqual([{ index: 0, values: [4, 5] }]);
  });

  it("round-trips an arbitrary-size full-size model as dyed Item 7 mode-2 actors", () => {
    const voxels: SparseVoxels = {
      size: { x: 2, y: 3, z: 4 },
      cells: Uint16Array.from(Array.from({ length: 24 }, (_, index) => [
        index % 2,
        Math.floor(index / 2) % 3,
        Math.floor(index / 6),
      ]).flat()),
      colors: Uint8Array.from({ length: 24 * 3 }, (_, index) => [64, 128, 255][index % 3]),
      count: 24,
    };
    const plan = planModel({
      source: { kind: "voxels", voxels },
      orientation: { upAxis: "z", yawTurns: 0, mirror: false },
      height: 0.2,
      resolution: 4,
      origin: { x: 2, y: 3, z: 4 },
      palette: [],
      plateCandidate: {
        itemId: 7,
        primitiveKind: "plate",
        transformMode: 2,
        surface: { base: [255, 255, 255], mask: 1 },
      },
      mapping: "clip",
      grid: { x: 128, y: 128, z: 128 },
      solid: false,
      generationMode: "full-size",
      merge: true,
      maxSpan: 0,
      levels: 0,
      alphaThreshold: -1,
    });
    const written = pack.build({ target: "blank", batch: planBatches(plan), options: OPTIONS });
    const record = readActorRecord(pack.compile(written.bytes, "full-size model").loadedScene.actors, 0);

    expect(written.actorCount).toBe(1);
    expect(record).toMatchObject({ itemId: 7, transformMode: 2, hasColor: true });
    expectVector(record.position, [-2.1, 4.1, -3.075]);
    expectVector(record.scale, [0.4, 0.2, 0.15]);
    expectVector(record.quaternion, [0, 0, 0, 1]);
    expectVector(record.color, [...plan.dyes]);
  });

  it("writes a distinct free rotation for every oriented box", () => {
    const written = pack.build({ target: "blank", batch: orientedBoxes(), options: OPTIONS });
    const compiled = pack.compile(written.bytes, "oriented boxes");
    const first = readActorRecord(compiled.loadedScene.actors, 0);
    const second = readActorRecord(compiled.loadedScene.actors, 1);

    expect(written.actorCount).toBe(2);
    expectVector(first.position, [-1, 3, -2]);
    expectVector(first.scale, [1, 3, 2]);
    expectVector(first.quaternion, ueRotationToQuaternion([10, 20, 30]));
    expectVector(second.position, [0.5, 0.75, -0.25]);
    expectVector(second.scale, [0.25, 0.75, 0.5]);
    expectVector(second.quaternion, ueRotationToQuaternion([-35, 80, -15]));
    expect(second.itemId).toBe(134);
  });

  it("round-trips axis-aligned integer transforms without rotation", () => {
    const actor = axisAligned([12.5, -20.25, 300.75], [2, 7, 255], 63, 40);
    const written = pack.build({ target: "blank", actors: [actor], options: OPTIONS });
    const record = readActorRecord(pack.compile(written.bytes, "axis aligned").loadedScene.actors, 0);

    expect(written.actorCount).toBe(1);
    expect(record).toMatchObject({ actorId: 40, itemId: 63, transformMode: 3 });
    expectVector(record.position, [-0.125, 3.0075, 0.2025]);
    expectVector(record.scale, [2, 255, 7]);
    expectVector(record.quaternion, [0, 0, 0, 1]);
  });

  it("writes a batch of native axis-aligned integer transforms", () => {
    const written = pack.build({ target: "blank", batch: axisAlignedBoxes(), options: OPTIONS });
    const compiled = pack.compile(written.bytes, "axis-aligned batch");
    const first = readActorRecord(compiled.loadedScene.actors, 0);
    const second = readActorRecord(compiled.loadedScene.actors, 1);

    expect(written.actorCount).toBe(2);
    expect(first.transformMode).toBe(3);
    expectVector(first.position, [-1, 3, -2]);
    expectVector(first.scale, [1, 3, 2]);
    expectVector(first.quaternion, [0, 0, 0, 1]);
    expect(second.transformMode).toBe(3);
    expectVector(second.position, [0.5, 0.75, -0.25]);
    expectVector(second.scale, [4, 255, 5]);
    expectVector(second.quaternion, [0, 0, 0, 1]);
  });

  it("writes mixed batches in order and preserves item parameter tails", () => {
    const batch: [BlockBatch, PlateBatch, BoxBatch] = [blocks(), plates(), boxes()];
    const itemParams = { 10: [5], 121: [], 134: [4_000_000, 1] };
    const written = pack.build({ target: "blank", batch, options: OPTIONS, itemParams });
    const compiled = pack.compile(written.bytes, "mixed");

    expect(written.actorCount).toBe(6);
    expect(Array.from({ length: 6 }, (_, index) => readActorRecord(compiled.loadedScene.actors, index).itemId))
      .toEqual([1, 121, 7, 10, 1, 134]);
    expect(compiled.loadedScene.manifest.customParams).toEqual([
      { index: 3, values: [5] },
      { index: 5, values: [4_000_000, 1] },
    ]);
  });

  it("uses white dye and item defaults when an actor supplies neither", () => {
    const written = pack.build({
      target: "blank",
      actors: [compact([0, 0, 0], 10, undefined, null)],
      options: OPTIONS,
      itemParams: { 10: [9] },
    });
    const compiled = pack.compile(written.bytes, "defaults");
    const actor = readActorRecord(compiled.loadedScene.actors, 0);
    expectVector(actor.color, [1, 1, 1]);
    expect(actor.hasColor).toBe(true);
    expect(compiled.loadedScene.manifest.customParams).toEqual([{ index: 0, values: [9] }]);
  });

  it("round-trips raw fractional, negative and HDR ActorSpec dye", () => {
    const color: [number, number, number] = [-3.5, 0.1, 1e20];
    const source = pack.build({
      target: "blank",
      actors: [compact([0, 0, 0], 1, 17, color)],
      options: OPTIONS,
    });
    const record = readActorRecord(pack.compile(source.bytes, "raw dye").loadedScene.actors, 0);
    expect(record.hasColor).toBe(true);
    expect(record.color).toEqual(color.map(Math.fround));
  });

  it.each([
    [0x8000_0000],
    [0x8000_0000, 0x3eaa_aaab, 0x4b80_0001, 0x8000_0000, 0x7fc0_1234, 0xff80_0000],
  ])("keeps native parameter words byte-exact through a transform-only save: %j", (...rawParamBits) => {
    const actor: ActorSpec = { ...compact([0, 0, 0], 1, 17, null), rawParamBits };
    const source = pack.build({ target: "blank", actors: [actor], options: OPTIONS });
    const untouched = pack.build({ target: "edit", sourceBytes: source.bytes, plan: {} });
    expect(untouched.bytes).toEqual(source.bytes);
    const transform = { mode: 1 as const, cell: [7, 8, 9] as [number, number, number], rotationIndex: 2 };
    const moved = pack.build({
      target: "edit",
      sourceBytes: source.bytes,
      plan: { edited: [{ index: 0, transform }] },
    });
    const expected = pack.build({ target: "blank", actors: [{ ...actor, transform }], options: OPTIONS });
    expect(moved.bytes).toEqual(expected.bytes);
    expect(moved.repairedCount).toBe(0);
  });

  it("round-trips Unicode options, actor parameters, and both link kinds", () => {
    const actors = [
      compact([0, 0, 0], 112, 10, [1, 0, 0.5]),
      compact([1, 0, 0], 113, 11, null),
      compact([2, 0, 0], 137, 20, null),
      compact([3, 0, 0], 136, 21, null),
      compact([4, 0, 0], 136, 22, null),
    ];
    actors[4].params = [7.5];
    const links = { pairs: [[10, 11] as [number, number]], groups: [{ main: 20, children: [21, 22] }] };
    const options = { ...OPTIONS, mapName: "编辑后的地图-测试", gameMode: 19, mapSize: 3 };
    const written = pack.build({ target: "blank", actors, options, links });
    const manifest = pack.compile(written.bytes, "Unicode 名称").loadedScene.manifest;

    expect(manifest).toMatchObject({
      displayName: "Unicode 名称",
      mapName: options.mapName,
      gameMode: 19,
      mapSize: 3,
      skyLevelNameIndex: 2,
      groundNameIndex: 3,
      links,
    });
    expect(manifest.customParams).toEqual([{ index: 4, values: [7.5] }]);
  });

  it("keeps no-op append and edit byte-exact", () => {
    const original = pack.build({ target: "blank", batch: blocks(), options: OPTIONS });
    const appended = pack.build({ target: "append", sourceBytes: original.bytes, batch: emptyBlocks() });
    const edited = pack.build({ target: "edit", sourceBytes: original.bytes, plan: {} });

    expect(appended.bytes).toEqual(original.bytes);
    expect(appended).toMatchObject({ actorCount: 2, sourceActorCount: 2 });
    expect(edited.bytes).toEqual(original.bytes);
    expect(edited).toMatchObject({
      actorCount: 2,
      sourceActorCount: 2,
      deletedCount: 0,
      editedCount: 0,
      addedCount: 0,
      repairedCount: 0,
    });
  });

  it.each(GAME_MODE_OPTIONS)("preserves mode $value through first-save replay and later edits", ({ value: gameMode }) => {
    const actors = [compact([1, 2, 0], 112, 10), compact([3, 4, 0], 113, 11)];
    actors[0].params = [7.5];
    const links = { pairs: [[10, 11] as [number, number]], groups: [] };
    const original = pack.build({
      target: "blank",
      actors,
      links,
      options: { ...OPTIONS, gameMode },
    });
    const source = pack.compile(original.bytes, "native import").loadedScene;
    const replay = pack.build({ target: "edit", sourceBytes: original.bytes, plan: {} });
    expect(replay.bytes).toEqual(original.bytes);
    const edited = pack.build({
      target: "edit",
      sourceBytes: replay.bytes,
      plan: { edited: [{ index: 0, color: [-2.5, 0.125, 1_000_000] }] },
    });
    const reopened = pack.compile(edited.bytes, "reopened project").loadedScene;
    expect(reopened.manifest).toMatchObject({
      gameMode,
      fileVersion: 7,
      actorCount: 2,
      mapSize: OPTIONS.mapSize,
      links,
      customParams: [{ index: 0, values: [7.5] }],
    });
    expect(readActorRecord(reopened.actors, 1)).toEqual(readActorRecord(source.actors, 1));
    expectVector(readActorRecord(reopened.actors, 0).color, [-2.5, 0.125, 1_000_000]);
    expect(pack.compile(original.bytes, "native import").loadedScene.manifest).toEqual(source.manifest);
  });

  it("appends actors while retaining the source scene", () => {
    const original = pack.build({ target: "blank", batch: blocks(), options: OPTIONS });
    const source = pack.compile(original.bytes, "before append");
    const written = pack.build({ target: "append", sourceBytes: original.bytes, batch: plates(), itemParams: { 10: [1] } });
    const after = pack.compile(written.bytes, "after append");

    expect(written).toMatchObject({ actorCount: 4, sourceActorCount: 2 });
    expect(readActorRecord(after.loadedScene.actors, 0)).toEqual(readActorRecord(source.loadedScene.actors, 0));
    expect(readActorRecord(after.loadedScene.actors, 1)).toEqual(readActorRecord(source.loadedScene.actors, 1));
    expect(readActorRecord(after.loadedScene.actors, 2).transformMode).toBe(2);
    expect(after.loadedScene.manifest.customParams).toEqual([{ index: 3, values: [1] }]);
  });

  it("applies deletion, repaint, transform, addition, header, and link edits", () => {
    const actors: ActorSpec[] = [
      compact([0, 0, 0], 112, 10),
      { ...compact([1, 0, 0], 10, 11, [10, 20, 30]), params: [9] },
      {
        transform: { mode: 2, location: [10, 20, 30], scale: [1, 2, 3], rotation: [0, 0, 0] },
        itemId: 137,
        actorId: 20,
        color: null,
      },
      compact([3, 0, 0], 136, 21),
    ];
    const original = pack.build({
      target: "blank",
      actors,
      options: OPTIONS,
      links: { pairs: [[10, 11]], groups: [{ main: 20, children: [21] }] },
    });
    const plan: EditPlan = {
      deleted: [0],
      edited: [
        { index: 1, transform: { mode: 1, cell: [40, 41, 42], rotationIndex: 3 }, color: [-1.5, 0.125, 128], params: [42] },
        { index: 2, transform: { mode: 2, location: [100, 200, 300], scale: [2, 4, 6], rotation: [0, 45, 0] }, itemId: 121 },
      ],
      added: [compact([9, 9, 9], 63, 30, [1, 2, 3])],
      header: { gameMode: 19, mapName: "已编辑地图", mapSize: 1, skyLevelNameIndex: 4, groundNameIndex: 5 },
      links: { pairs: [], groups: [{ main: 20, children: [21] }] },
    };
    const written = pack.build({ target: "edit", sourceBytes: original.bytes, plan });
    const compiled = pack.compile(written.bytes, "edited");
    const manifest = compiled.loadedScene.manifest;
    const repainted = readActorRecord(compiled.loadedScene.actors, 0);
    const transformed = readActorRecord(compiled.loadedScene.actors, 1);
    const added = readActorRecord(compiled.loadedScene.actors, 3);

    expect(written).toMatchObject({
      actorCount: 4,
      sourceActorCount: 4,
      deletedCount: 1,
      editedCount: 2,
      addedCount: 1,
      pairCount: 0,
      groupCount: 1,
    });
    expect(manifest).toMatchObject({
      actorCount: 4,
      gameMode: 19,
      mapName: "已编辑地图",
      mapSize: 1,
      skyLevelNameIndex: 4,
      groundNameIndex: 5,
      links: { pairs: [], groups: [{ main: 20, children: [21] }] },
    });
    expectVector(repainted.position, [-40.5, 42, -41.5]);
    expectVector(repainted.color, [-1.5, 0.125, 128]);
    expect(repainted).toMatchObject({ actorId: 11, itemId: 10, transformMode: 1 });
    expectVector(transformed.position, [-1, 3, -2]);
    expectVector(transformed.scale, [2, 6, 4]);
    expect(transformed.itemId).toBe(121);
    expect(added).toMatchObject({ actorId: 30, itemId: 63 });
    expectVector(added.position, [-9.5, 9, -9.5]);
    expect(manifest.customParams).toEqual([{ index: 0, values: [42] }]);
  });

  it("edits a free transform into an axis-aligned integer transform", () => {
    const original = pack.build({
      target: "blank",
      actors: [{
        transform: { mode: 2, location: [10, 20, 30], scale: [1.5, 2.5, 3.5], rotation: [15, 30, 45] },
        itemId: 63,
        actorId: 50,
        color: null,
      }],
      options: OPTIONS,
    });
    const edited = pack.build({
      target: "edit",
      sourceBytes: original.bytes,
      plan: { edited: [{ index: 0, transform: { mode: 3, location: [-50.5, 75.25, 125.5], scale: [4, 9, 12] } }] },
    });
    const record = readActorRecord(pack.compile(edited.bytes, "axis-aligned edit").loadedScene.actors, 0);

    expect(edited).toMatchObject({ actorCount: 1, editedCount: 1 });
    expect(record).toMatchObject({ actorId: 50, itemId: 63, transformMode: 3 });
    expectVector(record.position, [0.505, 1.255, -0.7525]);
    expectVector(record.scale, [4, 12, 9]);
    expectVector(record.quaternion, [0, 0, 0, 1]);
  });

  it("rejects malformed batches, contradictory edits, and invalid links", () => {
    expect(() => pack.build({
      target: "blank",
      actors: [axisAligned([0, 0, 0], [1, 2.5, 3])],
      options: OPTIONS,
    })).toThrow(/mode 3 scale axis 1/);

    expect(() => pack.build({
      target: "blank",
      batch: { ...emptyBlocks(), cells: new Uint16Array(3) },
      options: OPTIONS,
    })).toThrow(/code 9/);

    expect(() => pack.build({
      target: "blank",
      batch: { ...orientedBoxes(), rotations: new Float32Array(3) },
      options: OPTIONS,
    })).toThrow(/code 9/);

    const actors = [compact([0, 0, 0], 112, 10), compact([1, 0, 0], 113, 11)];
    expect(() => pack.build({
      target: "blank",
      actors,
      options: OPTIONS,
      links: { pairs: [[10, 99]], groups: [] },
    })).toThrow(/code 9/);
    expect(() => pack.build({
      target: "blank",
      actors,
      options: OPTIONS,
      links: { pairs: [[10, 0]], groups: [] },
    })).toThrow(/code 9/);
    expect(() => pack.build({
      target: "blank",
      actors,
      options: OPTIONS,
      links: { pairs: [[10, 10]], groups: [] },
    })).toThrow(/code 9/);

    const source = pack.build({ target: "blank", actors, options: OPTIONS }).bytes;
    expect(() => pack.build({
      target: "edit",
      sourceBytes: source,
      plan: { deleted: [0], edited: [{ index: 0, color: [1, 2, 3] }] },
    })).toThrow(/code 9/);
    expect(() => pack.build({
      target: "edit",
      sourceBytes: source,
      plan: { edited: [{ index: 0 }, { index: 0 }] },
    })).toThrow(/code 9/);
  });

  it("keeps servicing requests after every request and response allocation is freed", () => {
    const request: WasmBuildRequest = { target: "blank", batch: blocks(), options: OPTIONS };
    for (let index = 0; index < 32; index += 1) expect(pack.build(request).actorCount).toBe(2);
  });
});
