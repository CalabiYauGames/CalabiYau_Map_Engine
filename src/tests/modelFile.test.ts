import { describe, expect, it, vi } from "vitest";
import { strToU8, Zip, ZipDeflate, zipSync } from "fflate";
import {
  boundedVoxSourceCount,
  inspectVoxSource,
  isModelFileName,
  isModelSourceFileName,
  inspectModelArchive,
  loadModelFile,
  loadModelFiles,
  MAX_ARCHIVE_COMPRESSED_BYTES,
  MAX_ARCHIVE_ENTRIES,
  MAX_ARCHIVE_EXPANDED_BYTES,
  MAX_VOX_FILE_BYTES,
  MAX_VOX_CHUNKS,
  MAX_VOX_SOURCE_VOXELS,
  MODEL_FILE_ACCEPT,
  MAX_TRIANGLES,
  repairLegacyZipPath,
  resolveModelResourcePath,
  selectPrimaryModelPath,
} from "../tools/modelVoxel/loadModel";
import { modelTransferList } from "../tools/modelVoxel/planInWorker";
import type { SurfaceMaterial } from "../tools/modelVoxel/voxelize";

const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_SIGNATURE = 0x04034b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;

function zipView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function findZipSignature(bytes: Uint8Array, signature: number): number {
  const view = zipView(bytes);
  for (let offset = bytes.byteLength - 4; offset >= 0; offset -= 1) {
    if (view.getUint32(offset, true) === signature) return offset;
  }
  throw new Error(`missing ZIP signature ${signature.toString(16)}`);
}

function findZipSignatures(bytes: Uint8Array, signature: number): number[] {
  const view = zipView(bytes);
  const offsets: number[] = [];
  for (let offset = 0; offset <= bytes.byteLength - 4; offset += 1) {
    if (view.getUint32(offset, true) === signature) offsets.push(offset);
  }
  return offsets;
}

function joined(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function streamingZip(path: string, contents: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    const archive = new Zip((error, chunk, final) => {
      if (error) {
        reject(error);
        return;
      }
      if (chunk) chunks.push(chunk);
      if (final) resolve(joined(chunks));
    });
    const file = new ZipDeflate(path);
    archive.add(file);
    file.push(strToU8(contents), true);
    archive.end();
  });
}

function setUint64(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value >>> 0, true);
  view.setUint32(offset + 4, Math.floor(value / 0x1_0000_0000), true);
}

/** Upgrade fflate's one-entry ZIP into a standards-shaped small ZIP64 fixture. */
function zip64Archive(path: string, contents: string): Uint8Array<ArrayBuffer> {
  const source = new Uint8Array(zipSync({ [path]: strToU8(contents) }, { level: 0 }));
  const sourceView = zipView(source);
  const eocd = findZipSignature(source, ZIP_EOCD_SIGNATURE);
  const directoryOffset = sourceView.getUint32(eocd + 16, true);
  const directorySize = sourceView.getUint32(eocd + 12, true);
  const nameLength = sourceView.getUint16(directoryOffset + 28, true);
  const extraLength = sourceView.getUint16(directoryOffset + 30, true);
  const commentLength = sourceView.getUint16(directoryOffset + 32, true);
  const compressedSize = sourceView.getUint32(directoryOffset + 20, true);
  const expandedSize = sourceView.getUint32(directoryOffset + 24, true);
  const originalExtraEnd = 46 + nameLength + extraLength;

  const central = new Uint8Array(directorySize + 20);
  central.set(source.subarray(directoryOffset, directoryOffset + originalExtraEnd));
  central.set(source.subarray(
    directoryOffset + originalExtraEnd,
    directoryOffset + originalExtraEnd + commentLength,
  ), originalExtraEnd + 20);
  const centralView = zipView(central);
  centralView.setUint32(20, 0xffffffff, true);
  centralView.setUint32(24, 0xffffffff, true);
  centralView.setUint16(30, extraLength + 20, true);
  centralView.setUint16(originalExtraEnd, 1, true);
  centralView.setUint16(originalExtraEnd + 2, 16, true);
  setUint64(centralView, originalExtraEnd + 4, expandedSize);
  setUint64(centralView, originalExtraEnd + 12, compressedSize);

  const zip64Eocd = new Uint8Array(56);
  const zip64View = zipView(zip64Eocd);
  zip64View.setUint32(0, ZIP64_EOCD_SIGNATURE, true);
  setUint64(zip64View, 4, 44);
  zip64View.setUint16(12, 45, true);
  zip64View.setUint16(14, 45, true);
  setUint64(zip64View, 24, 1);
  setUint64(zip64View, 32, 1);
  setUint64(zip64View, 40, central.byteLength);
  setUint64(zip64View, 48, directoryOffset);

  const locator = new Uint8Array(20);
  const locatorView = zipView(locator);
  locatorView.setUint32(0, ZIP64_LOCATOR_SIGNATURE, true);
  setUint64(locatorView, 8, directoryOffset + central.byteLength);
  locatorView.setUint32(16, 1, true);

  const legacyEocd = new Uint8Array(22);
  const legacyView = zipView(legacyEocd);
  legacyView.setUint32(0, ZIP_EOCD_SIGNATURE, true);
  legacyView.setUint16(8, 0xffff, true);
  legacyView.setUint16(10, 0xffff, true);
  legacyView.setUint32(12, 0xffffffff, true);
  legacyView.setUint32(16, 0xffffffff, true);
  return joined([source.subarray(0, directoryOffset), central, zip64Eocd, locator, legacyEocd]);
}

function legacyNamedZip(rawLatin1Path: string, otherPath?: string): Uint8Array<ArrayBuffer> {
  const rawName = Uint8Array.from(rawLatin1Path, (character) => character.charCodeAt(0));
  const placeholder = `${"x".repeat(rawName.byteLength - 4)}.fbx`;
  const placeholderBytes = strToU8(placeholder);
  const files: Record<string, Uint8Array> = { [placeholder]: strToU8("legacy") };
  if (otherPath) files[otherPath] = strToU8("utf8");
  const zip = new Uint8Array(zipSync(files));
  const view = zipView(zip);
  for (const [signature, flagOffset, lengthOffset, nameOffset] of [
    [ZIP_LOCAL_SIGNATURE, 6, 26, 30],
    [ZIP_CENTRAL_SIGNATURE, 8, 28, 46],
  ] as const) {
    for (const offset of findZipSignatures(zip, signature)) {
      const length = view.getUint16(offset + lengthOffset, true);
      const name = zip.subarray(offset + nameOffset, offset + nameOffset + length);
      if (name.length !== placeholderBytes.length || !name.every((byte, index) => byte === placeholderBytes[index])) continue;
      name.set(rawName);
      view.setUint16(offset + flagOffset, view.getUint16(offset + flagOffset, true) & ~0x0800, true);
    }
  }
  return zip;
}

/** One real MagicaVoxel 150 model: a single white voxel in a 1x1x1 grid. */
function minimalVox(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(64);
  const view = zipView(bytes);
  bytes.set(strToU8("VOX "), 0);
  view.setUint32(4, 150, true);
  bytes.set(strToU8("MAIN"), 8);
  view.setUint32(16, 44, true);
  bytes.set(strToU8("SIZE"), 20);
  view.setUint32(24, 12, true);
  view.setUint32(32, 1, true);
  view.setUint32(36, 1, true);
  view.setUint32(40, 1, true);
  bytes.set(strToU8("XYZI"), 44);
  view.setUint32(48, 8, true);
  view.setUint32(56, 1, true);
  bytes.set([0, 0, 0, 1], 60);
  return bytes;
}

describe("model file names", () => {
  it("accepts every supported extension without depending on case", () => {
    for (const name of ["shape.glb", "scene.GLTF", "mesh.Obj", "solid.STL", "rig.fbx", "scan.PLY", "sprite.VOX"]) {
      expect(isModelFileName(name), name).toBe(true);
    }
    expect(MAX_TRIANGLES).toBeGreaterThan(2_000_000);
    expect(MODEL_FILE_ACCEPT).toContain(".bin");
    expect(MODEL_FILE_ACCEPT).toContain(".mtl");
    expect(MODEL_FILE_ACCEPT).toContain(".png");
  });

  it("rejects missing and unrelated extensions", () => {
    expect(isModelFileName("model")).toBe(false);
    expect(isModelFileName("model.zip")).toBe(false);
    expect(isModelSourceFileName("model.zip")).toBe(true);
    expect(isModelFileName("model.obj.txt")).toBe(false);
  });

  it("rejects an unsupported model before reading its contents", async () => {
    const arrayBuffer = vi.fn();
    const file = { name: "archive.7z", arrayBuffer } as unknown as File;
    await expect(loadModelFile(file)).rejects.toThrow(/不支持的文件格式/);
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it("reports a broken ZIP in the UI language", async () => {
    await expect(loadModelFile(new File(["not a zip"], "broken.zip")))
      .rejects.toThrow(/无法解压模型 ZIP.*broken\.zip/);
  });

  it("rejects an oversized compressed ZIP before reading its contents", async () => {
    const arrayBuffer = vi.fn();
    const file = {
      name: "huge.zip",
      size: MAX_ARCHIVE_COMPRESSED_BYTES + 1,
      arrayBuffer,
    } as unknown as File;
    await expect(loadModelFile(file)).rejects.toThrow(/压缩包超过.*MB/);
    expect(arrayBuffer).not.toHaveBeenCalled();
  });

  it("bounds VOX bytes and source records before expanding compact cells", async () => {
    const arrayBuffer = vi.fn();
    const file = {
      name: "huge.vox",
      size: MAX_VOX_FILE_BYTES + 1,
      arrayBuffer,
    } as unknown as File;
    await expect(loadModelFile(file)).rejects.toThrow(/\.vox 文件超过.*MB/);
    expect(arrayBuffer).not.toHaveBeenCalled();

    expect(boundedVoxSourceCount([4, 8])).toBe(3);
    expect(() => boundedVoxSourceCount([MAX_VOX_SOURCE_VOXELS * 4, 4]))
      .toThrow(/源体素.*超过上限/);
    expect(() => boundedVoxSourceCount([3])).toThrow(/XYZI.*长度无效/);
  });

  it("preflights VOX chunks and loads a real minimal voxel with its colour", async () => {
    const source = minimalVox();
    expect(inspectVoxSource(source.buffer)).toEqual({ chunks: 3, sourceVoxels: 1 });
    const model = await loadModelFile(new File([source], "one.vox"));
    expect(model).toMatchObject({ name: "one.vox", triangleCount: 0, nativeResolution: 1 });
    expect(model.voxels).toMatchObject({ size: { x: 1, y: 1, z: 1 }, count: 1 });
    expect(Array.from(model.voxels!.cells)).toEqual([0, 0, 0]);
    expect(Array.from(model.voxels!.colors)).toEqual([255, 255, 255]);
  });

  it("rejects excessive VOX chunks before Three can allocate per-chunk objects", () => {
    const bytes = new Uint8Array(8 + (MAX_VOX_CHUNKS + 1) * 12);
    const view = zipView(bytes);
    bytes.set(strToU8("VOX "), 0);
    view.setUint32(4, 150, true);
    for (let index = 0; index <= MAX_VOX_CHUNKS; index += 1) {
      bytes.set(strToU8("JUNK"), 8 + index * 12);
    }
    expect(() => inspectVoxSource(bytes.buffer)).toThrow(/chunk 数超过/);
  });

  it("rejects VOX chunk lengths that would desynchronise Three's parser", () => {
    const xyzi = minimalVox();
    zipView(xyzi).setUint32(48, 4, true);
    expect(() => inspectVoxSource(xyzi.buffer)).toThrow(/XYZI.*声明长度/);

    const rgba = new Uint8Array(20 + 12 + 1_020);
    const view = zipView(rgba);
    rgba.set(strToU8("VOX "), 0);
    view.setUint32(4, 150, true);
    rgba.set(strToU8("MAIN"), 8);
    view.setUint32(16, rgba.byteLength - 20, true);
    rgba.set(strToU8("RGBA"), 20);
    view.setUint32(24, 1_020, true);
    expect(() => inspectVoxSource(rgba.buffer)).toThrow(/RGBA.*长度无效/);
  });

  it("bounds central-directory entry count before extracting files", () => {
    const zip = new Uint8Array(zipSync({ "scene.gltf": strToU8("{}") }));
    const eocd = findZipSignature(zip, ZIP_EOCD_SIGNATURE);
    const view = zipView(zip);
    view.setUint16(eocd + 8, MAX_ARCHIVE_ENTRIES + 1, true);
    view.setUint16(eocd + 10, MAX_ARCHIVE_ENTRIES + 1, true);
    expect(() => inspectModelArchive(zip)).toThrow(/文件数超过/);
  });

  it("sums declared expanded sizes from the central directory before extraction", async () => {
    const zip = new Uint8Array(zipSync({ "scene.gltf": strToU8("{}"), "mesh.bin": strToU8("x") }));
    const central = findZipSignatures(zip, ZIP_CENTRAL_SIGNATURE);
    expect(central).toHaveLength(2);
    for (const offset of central) {
      zipView(zip).setUint32(offset + 24, Math.floor(MAX_ARCHIVE_EXPANDED_BYTES / 2) + 1, true);
    }
    await expect(loadModelFile(new File([zip], "expanded.zip"))).rejects.toThrow(/解压后超过 1 GB/);
  });

  it("rejects an oversized VOX entry from the central directory before extraction", async () => {
    const zip = new Uint8Array(zipSync({ "huge.vox": strToU8("tiny") }));
    const central = findZipSignature(zip, ZIP_CENTRAL_SIGNATURE);
    zipView(zip).setUint32(central + 24, MAX_VOX_FILE_BYTES + 1, true);
    await expect(loadModelFile(new File([zip], "huge-vox.zip")))
      .rejects.toThrow(/压缩包里的 \.vox 文件.*超过.*MB/);
  });

  it("rejects an extracted entry whose actual size disagrees with the central directory", async () => {
    const zip = new Uint8Array(zipSync({ "scene.gltf": strToU8("{}") }));
    const central = findZipSignature(zip, ZIP_CENTRAL_SIGNATURE);
    zipView(zip).setUint32(central + 24, 3, true);

    await expect(loadModelFile(new File([zip], "size-mismatch.zip")))
      .rejects.toThrow(/实际大小与中央目录不一致/);
  });

  it("rejects archive paths that collide after normalization", async () => {
    const zip = zipSync({
      "bundle/scene.gltf": strToU8("{}"),
      "bundle/./SCENE.gltf": strToU8("{}"),
    });
    expect(() => inspectModelArchive(zip)).toThrow(/重复路径/);
    await expect(loadModelFile(new File([zip], "duplicate.zip"))).rejects.toThrow(/重复路径/);
  });

  it("reads central-directory sizes from a data-descriptor ZIP before extracting it", async () => {
    const zip = await streamingZip("scene.obj", "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
    const local = findZipSignature(zip, ZIP_LOCAL_SIGNATURE);
    expect(zipView(zip).getUint16(local + 6, true) & 0x0008).toBe(0x0008);
    const inspected = inspectModelArchive(zip);
    expect(inspected).toMatchObject([{ rawPath: "scene.obj", directory: false }]);
    expect(inspected[0].expandedSize).toBeGreaterThan(0);
    const model = await loadModelFile(new File([zip.buffer], "streamed.zip"));
    expect(model).toMatchObject({ name: "scene.obj", triangleCount: 1 });
  });

  it("parses ZIP64 entry sizes and directory offsets before extraction", async () => {
    const zip = zip64Archive("scene.obj", "v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n");
    expect(inspectModelArchive(zip)).toMatchObject([{
      rawPath: "scene.obj",
      safePath: "scene.obj",
      expandedSize: 32,
    }]);
    const model = await loadModelFile(new File([zip.buffer], "zip64.zip"));
    expect(model).toMatchObject({ name: "scene.obj", triangleCount: 1 });
  });

  it("repairs GB18030 central-directory names and catches collisions after repair", () => {
    const legacy = legacyNamedZip("ÌìÖ®²Ô²Ô.fbx");
    expect(inspectModelArchive(legacy)[0].safePath).toBe("天之苍苍.fbx");
    const duplicate = legacyNamedZip("ÌìÖ®²Ô²Ô.fbx", "天之苍苍.fbx");
    expect(() => inspectModelArchive(duplicate)).toThrow(/重复路径/);
  });

  it("rejects multiple ZIPs and ZIP plus direct files before reading any of them", async () => {
    const firstRead = vi.fn();
    const secondRead = vi.fn();
    const modelRead = vi.fn();
    const first = { name: "first.zip", size: 10, arrayBuffer: firstRead } as unknown as File;
    const second = { name: "second.zip", size: 10, arrayBuffer: secondRead } as unknown as File;
    const model = { name: "scene.gltf", size: 2, arrayBuffer: modelRead } as unknown as File;

    await expect(loadModelFiles([first, second])).rejects.toThrow(/一次只能导入一个模型 ZIP/);
    await expect(loadModelFiles([first, model])).rejects.toThrow(/不能与直接选择的模型或旁车文件混合/);
    expect(firstRead).not.toHaveBeenCalled();
    expect(secondRead).not.toHaveBeenCalled();
    expect(modelRead).not.toHaveBeenCalled();
  });

  it("rejects direct files whose paths collide after normalization before reading them", async () => {
    const firstRead = vi.fn();
    const secondRead = vi.fn();
    const first = {
      name: "scene.gltf",
      webkitRelativePath: "bundle/scene.gltf",
      arrayBuffer: firstRead,
    } as unknown as File;
    const second = {
      name: "SCENE.gltf",
      webkitRelativePath: "bundle/./SCENE.gltf",
      arrayBuffer: secondRead,
    } as unknown as File;

    await expect(loadModelFiles([first, second])).rejects.toThrow(/选择的文件包含重复路径/);
    expect(firstRead).not.toHaveBeenCalled();
    expect(secondRead).not.toHaveBeenCalled();
  });

  it("selects a shallow model instead of sidecar-looking nested models", () => {
    expect(selectPrimaryModelPath(["tex/preview.obj", "hero.fbx", "nested/other.glb"])).toBe("hero.fbx");
    expect(selectPrimaryModelPath(["hero.fbx", "sidecars/preview.obj"])).toBe("hero.fbx");
    expect(selectPrimaryModelPath(["readme.txt", "tex/albedo.png"])).toBeNull();
  });

  it("rejects equally shallow primary models instead of depending on selection order", async () => {
    expect(() => selectPrimaryModelPath(["second.fbx", "first.glb", "nested/preview.obj"]))
      .toThrow(/多个同层级的主模型.*first\.glb.*second\.fbx/);
    await expect(loadModelFiles([
      new File(["not parsed"], "second.fbx"),
      new File(["not parsed"], "first.glb"),
    ])).rejects.toThrow(/多个同层级的主模型/);
  });

  it("resolves relative, Windows and uniquely-named exporter resources", () => {
    const paths = ["models/scene.gltf", "models/scene.bin", "textures/albedo.png", "other/normal.png"];
    expect(resolveModelResourcePath(paths, "models/scene.gltf", "scene.bin")).toBe("models/scene.bin");
    expect(resolveModelResourcePath(paths, "models/scene.gltf", "..\\textures\\albedo.png")).toBe("textures/albedo.png");
    expect(resolveModelResourcePath(paths, "models/scene.gltf", "C:\\export\\normal.png")).toBe("other/normal.png");
    expect(resolveModelResourcePath([...paths, "duplicate/normal.png"], "models/scene.gltf", "normal.png")).toBeNull();
    expect(resolveModelResourcePath(
      ["models/sub/scene.gltf", "models/shared/mesh.bin", "shared/mesh.bin"],
      "models/sub/scene.gltf",
      "../shared/mesh.bin",
    )).toBe("models/shared/mesh.bin");
    expect(resolveModelResourcePath(
      ["models/scene.gltf", "models/textures/a.png", "textures/a.png"],
      "models/scene.gltf",
      "textures/a.png",
    )).toBe("models/textures/a.png");
  });

  it("repairs legacy Windows Chinese ZIP names without changing normal names", () => {
    expect(repairLegacyZipPath("ÌìÖ®²Ô²Ô.fbx")).toBe("天之苍苍.fbx");
    expect(repairLegacyZipPath("scene-é.glb")).toBe("scene-é.glb");
    expect(repairLegacyZipPath("模型.glb")).toBe("模型.glb");
  });

  it("loads a GLTF JSON with an external binary buffer from the same selection", async () => {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const gltf = {
      asset: { version: "2.0" },
      buffers: [{ uri: "mesh.bin", byteLength: positions.byteLength }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: positions.byteLength }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }],
      scene: 0,
    };
    const model = await loadModelFiles([
      new File([JSON.stringify(gltf)], "scene.gltf", { type: "model/gltf+json" }),
      new File([positions.buffer], "mesh.bin"),
    ]);
    expect(model).toMatchObject({ name: "scene.gltf", triangleCount: 1, resources: 2, missingResources: [] });
    expect(Array.from(model.geometry!.positions)).toEqual(Array.from(positions));
  });

  it("loads a model and its external buffer directly from a ZIP", async () => {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const gltf = {
      asset: { version: "2.0" },
      buffers: [{ uri: "mesh.bin", byteLength: positions.byteLength }],
      bufferViews: [{ buffer: 0, byteLength: positions.byteLength }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ mesh: 0 }], scenes: [{ nodes: [0] }], scene: 0,
    };
    const zip = zipSync({
      "bundle/scene.gltf": strToU8(JSON.stringify(gltf)),
      "bundle/mesh.bin": new Uint8Array(positions.buffer),
    });
    const model = await loadModelFile(new File([zip], "bundle.zip", { type: "application/zip" }));
    expect(model).toMatchObject({ name: "scene.gltf", triangleCount: 1, resources: 2, missingResources: [] });
  });

  it("reports a missing external GLTF buffer without requesting the app origin", async () => {
    const gltf = {
      asset: { version: "2.0" },
      buffers: [{ uri: "missing.bin", byteLength: 36 }],
      bufferViews: [{ buffer: 0, byteLength: 36 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ mesh: 0 }], scenes: [{ nodes: [0] }], scene: 0,
    };
    await expect(loadModelFiles([new File([JSON.stringify(gltf)], "scene.gltf")]))
      .rejects.toThrow(/missing\.bin|Failed to load buffer/);
  });

  it("transfers each large model buffer once instead of cloning it to the worker", () => {
    const shared = new ArrayBuffer(64);
    const texture: SurfaceMaterial = {
      color: [255, 255, 255], opacity: 1,
      texture: { pixels: new Uint8ClampedArray(shared, 48, 16), width: 2, height: 2, repeat: false },
    };
    const model = {
      name: "large.ply",
      geometry: {
        positions: new Float32Array(shared, 0, 9),
        uvs: null,
        vertexColors: new Uint8Array(shared, 36, 9),
        materials: new Uint16Array(shared, 46, 1),
        triangleCount: 1,
      },
      materials: [texture], voxels: null, upAxis: "y" as const,
      nativeResolution: null, triangleCount: 1, size: [1, 1, 1] as [number, number, number],
      textures: 1, resources: 1, missingResources: [],
    };
    expect(modelTransferList(model)).toEqual([shared]);
  });
});
