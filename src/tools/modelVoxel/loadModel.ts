/**
 * Read a model file into the flat arrays the voxelizer wants.
 *
 * The browser-only half of the tool, and the only place three.js appears in
 * this generator. Everything downstream works on typed arrays, which is what
 * lets the solve run in a worker; this module's whole job is to get there from
 * a `File`.
 *
 * Two kinds of input, and they are genuinely different:
 *
 * - A **mesh** (glTF, GLB, OBJ, STL, FBX, PLY) is baked down to a triangle soup
 *   in world space, with every mesh's own transform already applied and every
 *   material's texture decoded to bytes. Instancing, hierarchies and skinning
 *   are all resolved here so nothing downstream has to know they existed.
 * - A **MagicaVoxel `.vox`** is already a voxel model, and turning it into
 *   triangles only to voxelize them back would be a lossy round trip of
 *   something that was exact to begin with. It keeps its own path.
 *
 * Colour comes out as sRGB display bytes throughout, because that is the space
 * the paint formula, the game's colour picker and an image file all agree on.
 */

import {
  BufferGeometry,
  Color,
  ClampToEdgeWrapping,
  type InstancedMesh,
  LoadingManager,
  type Material,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Object3D,
  SRGBColorSpace,
  Texture,
  Vector3,
} from "three";
import type { Rgb } from "../imageMap/paintFormula";
import type { ModelGeometry, SparseVoxels, SurfaceMaterial } from "./voxelize";
import { MAX_GRID_VOXELS, type UpAxis } from "./planModel";

// 中文：模型文件读取——把 glTF/OBJ/STL/FBX/PLY/`.vox` 解析为体素器可用的数组。

/** What every loader here can read, as lower-case extensions. */
// 中文：支持的模型格式扩展名。
export const MODEL_EXTENSIONS = ["glb", "gltf", "obj", "stl", "fbx", "ply", "vox"] as const;

/** A ZIP is a transport for a model and its sidecar buffers, materials and textures. */
export const MODEL_ARCHIVE_EXTENSION = "zip";

/** Files a supported model may reference and therefore need in one selection. */
// 中文：模型及其附属文件（缓冲区、材质、贴图）的扩展名列表。
export const MODEL_SIDECAR_EXTENSIONS = [
  "bin", "mtl", "png", "jpg", "jpeg", "webp", "bmp", "gif", "tif", "tiff", "tga",
] as const;

export const MODEL_FILE_ACCEPT = [...MODEL_EXTENSIONS, MODEL_ARCHIVE_EXTENSION, ...MODEL_SIDECAR_EXTENSIONS]
  .map((extension) => `.${extension}`)
  .join(",");

/**
 * The most triangles one model may carry.
 *
 * The collector allocates its typed arrays only after counting the scene, so a
 * two-million-face scan no longer spends hundreds of megabytes on temporary JS
 * number arrays. Four million still leaves room for the parser, the oriented
 * copy in the worker and an eight-million-cell voxel grid in a normal browser
 * process.
 */
export const MAX_TRIANGLES = 4_000_000;

/** Bounds for archives, checked from the central directory before extraction. */
export const MAX_ARCHIVE_COMPRESSED_BYTES = 268_435_456;
export const MAX_ARCHIVE_ENTRIES = 4_096;
export const MAX_ARCHIVE_EXPANDED_BYTES = 1_073_741_824;

/**
 * Bound MagicaVoxel before its compact chunks are parsed into objects or its
 * XYZI records are expanded to cells and colours on the UI thread. The source
 * voxel cap deliberately matches the largest target grid: denser sources could
 * technically be downsampled, but retaining them would spend memory on detail
 * this tool cannot put into a result. The file and chunk caps leave generous
 * room for palettes, scene graphs and multi-model packs while rejecting inputs
 * shaped to exhaust the browser before the voxel count can be checked.
 */
export const MAX_VOX_SOURCE_VOXELS = MAX_GRID_VOXELS;
export const MAX_VOX_FILE_BYTES = 134_217_728;
export const MAX_VOX_CHUNKS = 65_536;

/** Textures are decoded once and sampled per voxel, so oversized ones only cost memory. */
const MAX_TEXTURE_EDGE = 2048;

// 中文：载入结果：三角形或稀疏体素、材质、尺寸与资源统计。
export interface LoadedModel {
  name: string;
  /** Triangles in the file's own space, or null for a voxel model. */
  geometry: ModelGeometry | null;
  materials: SurfaceMaterial[];
  /** A voxel model straight from the file, or null for a mesh. */
  voxels: SparseVoxels | null;
  /** The axis the file's convention calls up, as a starting guess. */
  upAxis: UpAxis;
  /**
   * Resolution that reproduces the source exactly, when there is one.
   *
   * Only a voxel model has an answer: it is the model's own height in voxels.
   * A mesh has no native resolution at all, which is the point of asking for
   * one.
   */
  nativeResolution: number | null;
  triangleCount: number;
  /** The model's extent in its own units, before any orientation is applied. */
  size: [number, number, number];
  /** Textures that were decoded, for the caller to report. */
  textures: number;
  /** Sidecar files actually requested by the model loader. */
  resources: number;
  /** Referenced files that were absent or could not be decoded. */
  missingResources: string[];
}

function extensionOf(name: string): string {
  const match = /\.([^.]+)$/.exec(name);
  return match ? match[1].toLowerCase() : "";
}

export function isModelFileName(name: string): boolean {
  return (MODEL_EXTENSIONS as readonly string[]).includes(extensionOf(name));
}

export function isModelSourceFileName(name: string): boolean {
  return isModelFileName(name) || extensionOf(name) === MODEL_ARCHIVE_EXTENSION;
}

/** Collapse browser, ZIP and exporter path spelling into one lookup form. */
function normalizedPath(path: string): string {
  let decoded = decodedPath(path);
  decoded = decoded.replace(/^file:\/\/+/, "").replace(/^[a-z]:\//i, "").replace(/^\/+/, "");
  const parts: string[] = [];
  for (const part of decoded.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

function decodedPath(path: string): string {
  let decoded = path.split(/[?#]/, 1)[0].replace(/\\/g, "/");
  try { decoded = decodeURIComponent(decoded); } catch { /* Keep the literal spelling. */ }
  return decoded;
}

function directoryOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash + 1);
}

function basenameOf(path: string): string {
  const normalized = normalizedPath(path);
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

/**
 * Resolve a sidecar path the way exporters actually spell it.
 *
 * Exact and model-relative paths win. A unique basename is the final fallback
 * for FBX files, which routinely retain an absolute path from the export PC
 * even though the texture was delivered beside the model.
 */
export function resolveModelResourcePath(
  paths: readonly string[],
  primaryPath: string,
  request: string,
): string | null {
  if (/^(?:data|blob):/i.test(request)) return request;
  const rawRequest = decodedPath(request);
  const normalized = normalizedPath(rawRequest);
  const byPath = new Map(paths.map((path) => [normalizedPath(path).toLowerCase(), path]));
  const rooted = /^\/?(?:file:\/\/|[a-z]:\/)/i.test(rawRequest);
  const relative = rooted
    ? normalized.toLowerCase()
    : normalizedPath(`${directoryOf(normalizedPath(primaryPath))}${rawRequest}`).toLowerCase();
  const exact = byPath.get(relative) ?? byPath.get(normalized.toLowerCase());
  if (exact) return exact;

  const wanted = basenameOf(normalized).toLowerCase();
  let found: string | null = null;
  for (const path of paths) {
    if (basenameOf(path).toLowerCase() !== wanted) continue;
    if (found !== null) return null;
    found = path;
  }
  return found;
}

/** Prefer a root model in a bundle, but never guess between equally shallow models. */
export function selectPrimaryModelPath(paths: readonly string[]): string | null {
  const candidates = paths
    .filter(isModelFileName)
    .map((path) => ({ path, normalized: normalizedPath(path), depth: normalizedPath(path).split("/").length }));
  if (candidates.length === 0) return null;
  const shallowest = Math.min(...candidates.map((candidate) => candidate.depth));
  const primary = candidates.filter((candidate) => candidate.depth === shallowest);
  if (primary.length > 1) {
    const names = primary
      .map((candidate) => candidate.normalized)
      .sort((left, right) => left.toLowerCase() < right.toLowerCase() ? -1 : left.toLowerCase() > right.toLowerCase() ? 1 : 0);
    throw new Error(`找到多个同层级的主模型：${names.join("、")}。请只保留一个主模型，或把旁车模型放到更深的子目录。`);
  }
  return primary[0].path;
}

interface ModelSource {
  path: string;
  blob: Blob;
}

async function blobBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === "function") return blob.arrayBuffer();
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("读取文件失败。"));
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.readAsArrayBuffer(blob);
  });
}

function filePath(file: File): string {
  const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
  return normalizedPath(relative || file.name);
}

function mimeTypeFor(path: string): string {
  const extension = extensionOf(path);
  if (extension === "png") return "image/png";
  if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
  if (extension === "webp") return "image/webp";
  if (extension === "bmp") return "image/bmp";
  if (extension === "gif") return "image/gif";
  if (extension === "gltf" || extension === "json") return "application/json";
  return "application/octet-stream";
}

/**
 * Recover ZIP names written by older Windows tools without the UTF-8 flag.
 *
 * fflate deliberately exposes those raw filename bytes as Latin-1 characters.
 * Only reinterpret a name when the original is entirely byte-sized and the
 * GB18030 result adds CJK text; ordinary UTF-8, ASCII and Western names remain
 * untouched.
 */
export function repairLegacyZipPath(path: string): string {
  if (!/[\u0080-\u00ff]/.test(path) || /[\u3400-\u9fff]/.test(path)) return path;
  const codes = Array.from(path, (character) => character.charCodeAt(0));
  if (codes.some((code) => code > 0xff)) return path;
  try {
    const decoded = new TextDecoder("gb18030", { fatal: true }).decode(Uint8Array.from(codes));
    return /[\u3400-\u9fff]/.test(decoded) ? decoded : path;
  } catch {
    return path;
  }
}

interface ZipEntry {
  rawPath: string;
  safePath: string;
  directory: boolean;
  compressedSize: number;
  expandedSize: number;
}

const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EXTRA_ID = 0x0001;
const ZIP32_SENTINEL = 0xffffffff;

function zipFailure(detail: string): never {
  throw new Error(`ZIP 中央目录无效：${detail}`);
}

function uint16(view: DataView, offset: number): number {
  if (offset < 0 || offset + 2 > view.byteLength) zipFailure("数据被截断。");
  return view.getUint16(offset, true);
}

function uint32(view: DataView, offset: number): number {
  if (offset < 0 || offset + 4 > view.byteLength) zipFailure("数据被截断。");
  return view.getUint32(offset, true);
}

function uint64(view: DataView, offset: number): number {
  const low = uint32(view, offset);
  const high = uint32(view, offset + 4);
  const value = high * 0x1_0000_0000 + low;
  if (!Number.isSafeInteger(value)) zipFailure("ZIP64 数值超过浏览器可安全处理的范围。");
  return value;
}

function addZipSize(total: number, value: number): number {
  const next = total + value;
  if (!Number.isSafeInteger(next)) zipFailure("展开大小超过浏览器可安全处理的范围。");
  return next;
}

function findEndOfCentralDirectory(view: DataView): number {
  const first = Math.max(0, view.byteLength - 65_557);
  for (let offset = view.byteLength - 22; offset >= first; offset -= 1) {
    if (uint32(view, offset) !== ZIP_EOCD_SIGNATURE) continue;
    const commentLength = uint16(view, offset + 20);
    if (offset + 22 + commentLength === view.byteLength) return offset;
  }
  return zipFailure("找不到结束记录。");
}

function zip64Value(
  view: DataView,
  extraOffset: number,
  extraLength: number,
  needExpanded: boolean,
  needCompressed: boolean,
): { expanded?: number; compressed?: number } {
  const end = extraOffset + extraLength;
  let at = extraOffset;
  while (at + 4 <= end) {
    const id = uint16(view, at);
    const length = uint16(view, at + 2);
    const valueAt = at + 4;
    const valueEnd = valueAt + length;
    if (valueEnd > end) zipFailure("ZIP64 扩展字段被截断。");
    if (id === ZIP64_EXTRA_ID) {
      let cursor = valueAt;
      const result: { expanded?: number; compressed?: number } = {};
      if (needExpanded) {
        if (cursor + 8 > valueEnd) zipFailure("ZIP64 展开大小缺失。");
        result.expanded = uint64(view, cursor);
        cursor += 8;
      }
      if (needCompressed) {
        if (cursor + 8 > valueEnd) zipFailure("ZIP64 压缩大小缺失。");
        result.compressed = uint64(view, cursor);
      }
      return result;
    }
    at = valueEnd;
  }
  return zipFailure("条目缺少 ZIP64 扩展字段。");
}

/** Parse and bound the central directory before any output buffer is allocated. */
// 中文：读取 ZIP 中央目录，校验并返回安全路径下的条目。
export function inspectModelArchive(compressed: Uint8Array): ZipEntry[] {
  if (compressed.byteLength > MAX_ARCHIVE_COMPRESSED_BYTES) {
    throw new Error(`压缩包超过 ${(MAX_ARCHIVE_COMPRESSED_BYTES / 1_048_576).toLocaleString()} MB，已停止导入。`);
  }
  const view = new DataView(compressed.buffer, compressed.byteOffset, compressed.byteLength);
  const eocd = findEndOfCentralDirectory(view);
  const disk = uint16(view, eocd + 4);
  const directoryDisk = uint16(view, eocd + 6);
  let diskEntries = uint16(view, eocd + 8);
  let entryCount = uint16(view, eocd + 10);
  let directorySize = uint32(view, eocd + 12);
  let directoryOffset = uint32(view, eocd + 16);
  if (disk !== 0 || directoryDisk !== 0 || diskEntries !== entryCount) zipFailure("不支持多卷压缩包。");

  const needsZip64 = diskEntries === 0xffff || entryCount === 0xffff
    || directorySize === ZIP32_SENTINEL || directoryOffset === ZIP32_SENTINEL;
  const locator = eocd - 20;
  const hasZip64 = locator >= 0 && uint32(view, locator) === ZIP64_LOCATOR_SIGNATURE;
  if (needsZip64 && !hasZip64) zipFailure("缺少 ZIP64 定位记录。");
  if (hasZip64) {
    if (uint32(view, locator + 4) !== 0 || uint32(view, locator + 16) !== 1) zipFailure("不支持多卷 ZIP64 压缩包。");
    const zip64Eocd = uint64(view, locator + 8);
    if (uint32(view, zip64Eocd) !== ZIP64_EOCD_SIGNATURE) zipFailure("缺少 ZIP64 结束记录。");
    if (uint32(view, zip64Eocd + 16) !== 0 || uint32(view, zip64Eocd + 20) !== 0) zipFailure("不支持多卷 ZIP64 压缩包。");
    diskEntries = uint64(view, zip64Eocd + 24);
    entryCount = uint64(view, zip64Eocd + 32);
    directorySize = uint64(view, zip64Eocd + 40);
    directoryOffset = uint64(view, zip64Eocd + 48);
    if (diskEntries !== entryCount) zipFailure("ZIP64 条目数量不一致。");
  }

  if (entryCount > MAX_ARCHIVE_ENTRIES) {
    throw new Error(`压缩包文件数超过 ${MAX_ARCHIVE_ENTRIES.toLocaleString()}。`);
  }
  if (directoryOffset + directorySize > compressed.byteLength || !Number.isSafeInteger(directoryOffset + directorySize)) {
    zipFailure("中央目录越界。");
  }

  const decoder = new TextDecoder();
  const seen = new Map<string, string>();
  const entries: ZipEntry[] = [];
  let expanded = 0;
  let at = directoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (uint32(view, at) !== ZIP_CENTRAL_SIGNATURE) zipFailure(`第 ${index + 1} 个条目头无效。`);
    const flags = uint16(view, at + 8);
    const compressed32 = uint32(view, at + 20);
    const expanded32 = uint32(view, at + 24);
    const nameLength = uint16(view, at + 28);
    const extraLength = uint16(view, at + 30);
    const commentLength = uint16(view, at + 32);
    const next = at + 46 + nameLength + extraLength + commentLength;
    if (next > directoryOffset + directorySize || next > compressed.byteLength) zipFailure("条目数据越过中央目录边界。");

    const nameBytes = compressed.subarray(at + 46, at + 46 + nameLength);
    const rawPath = (flags & 0x0800) !== 0
      ? decoder.decode(nameBytes)
      : Array.from(nameBytes, (byte) => String.fromCharCode(byte)).join("");
    const safePath = normalizedPath(repairLegacyZipPath(rawPath));
    const directory = /[\\/]$/.test(rawPath);
    const needsExpanded64 = expanded32 === ZIP32_SENTINEL;
    const needsCompressed64 = compressed32 === ZIP32_SENTINEL;
    const zip64 = needsExpanded64 || needsCompressed64
      ? zip64Value(view, at + 46 + nameLength, extraLength, needsExpanded64, needsCompressed64)
      : {};
    const compressedSize = zip64.compressed ?? compressed32;
    const expandedSize = zip64.expanded ?? expanded32;
    if (!safePath) zipFailure("条目路径规范化后为空。");
    {
      const key = safePath.toLowerCase();
      const previous = seen.get(key);
      if (previous !== undefined) {
        throw new Error(`压缩包包含重复路径：${previous} 与 ${rawPath} 规范化后都为 ${safePath}。`);
      }
      seen.set(key, rawPath);
    }
    if (!directory) {
      if (extensionOf(safePath) === "vox" && expandedSize > MAX_VOX_FILE_BYTES) {
        throw new Error(
          `压缩包里的 .vox 文件 ${safePath} 超过 ${(MAX_VOX_FILE_BYTES / 1_048_576).toLocaleString()} MB，已停止导入。`,
        );
      }
      expanded = addZipSize(expanded, expandedSize);
      if (expanded > MAX_ARCHIVE_EXPANDED_BYTES) throw new Error("压缩包解压后超过 1 GB，已停止导入。");
    }
    entries.push({ rawPath, safePath, directory, compressedSize, expandedSize });
    at = next;
  }
  if (at !== directoryOffset + directorySize) zipFailure("中央目录大小与条目不一致。");
  return entries;
}

// 中文：解压 ZIP 条目并展开其中引用的模型与附属文件。
async function unzipSource(source: ModelSource): Promise<ModelSource[]> {
  let files: Record<string, Uint8Array<ArrayBuffer>>;
  let entries: ZipEntry[];
  try {
    if (source.blob.size > MAX_ARCHIVE_COMPRESSED_BYTES) {
      throw new Error(`压缩包超过 ${(MAX_ARCHIVE_COMPRESSED_BYTES / 1_048_576).toLocaleString()} MB，已停止导入。`);
    }
    const { unzip } = await import("fflate");
    const compressed = new Uint8Array(await blobBuffer(source.blob));
    entries = inspectModelArchive(compressed);
    const filesByRawPath = new Map(entries.filter((entry) => !entry.directory).map((entry) => [entry.rawPath, entry]));
    files = await new Promise<Record<string, Uint8Array<ArrayBuffer>>>((resolve, reject) => {
      try {
        unzip(compressed, {
          filter: (info) => filesByRawPath.has(info.name),
        }, (error, result) => error ? reject(error) : resolve(result));
      } catch (error) {
        reject(error);
      }
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`无法解压模型 ZIP（${basenameOf(source.path)}）：${detail}`);
  }

  const outputs = new Map(Object.entries(files));
  const extracted: ModelSource[] = [];
  let actualExpanded = 0;
  for (const entry of entries) {
    if (entry.directory) continue;
    const bytes = outputs.get(entry.rawPath);
    if (!bytes) throw new Error(`无法解压模型 ZIP（${basenameOf(source.path)}）：缺少条目 ${entry.safePath}。`);
    if (bytes.byteLength !== entry.expandedSize) {
      throw new Error(
        `无法解压模型 ZIP（${basenameOf(source.path)}）：条目 ${entry.safePath} 的实际大小与中央目录不一致。`,
      );
    }
    actualExpanded = addZipSize(actualExpanded, bytes.byteLength);
    if (actualExpanded > MAX_ARCHIVE_EXPANDED_BYTES) {
      throw new Error(`无法解压模型 ZIP（${basenameOf(source.path)}）：实际解压内容超过 1 GB，已停止导入。`);
    }
    outputs.delete(entry.rawPath);
    extracted.push({
      path: entry.safePath,
      blob: new Blob([bytes], { type: mimeTypeFor(entry.safePath) }),
    });
  }
  if (outputs.size > 0) {
    throw new Error(`无法解压模型 ZIP（${basenameOf(source.path)}）：解压结果包含中央目录之外的条目。`);
  }
  return extracted;
}

async function expandSources(files: readonly File[]): Promise<ModelSource[]> {
  const sources = files.map((file) => ({ path: filePath(file), blob: file as Blob }));
  const seen = new Map<string, string>();
  for (const source of sources) {
    const key = normalizedPath(source.path).toLowerCase();
    const previous = seen.get(key);
    if (previous !== undefined) {
      throw new Error(`选择的文件包含重复路径：${previous} 与 ${source.path}。`);
    }
    seen.set(key, source.path);
  }
  const archives = sources.filter((source) => extensionOf(source.path) === MODEL_ARCHIVE_EXTENSION);
  if (archives.length > 1) {
    throw new Error(`一次只能导入一个模型 ZIP，当前选择了 ${archives.length} 个：${archives.map((source) => basenameOf(source.path)).join("、")}。`);
  }
  if (archives.length === 1 && sources.length > 1) {
    throw new Error("模型 ZIP 不能与直接选择的模型或旁车文件混合导入；请只选择 ZIP，或改为直接选择全部文件。");
  }
  const expanded: ModelSource[] = [];
  for (const source of sources) {
    if (extensionOf(source.path) === MODEL_ARCHIVE_EXTENSION) expanded.push(...await unzipSource(source));
    else expanded.push(source);
  }
  return expanded;
}

// 中文：模型加载期的资源解析器，负责资源路径查找与对象 URL 管理。
class ModelResources {
  readonly used = new Set<string>();
  readonly missing = new Set<string>();
  private readonly urls = new Map<string, string>();
  private readonly fallbackUrls = new Map<string, string>();
  private readonly sourceByPath = new Map<string, ModelSource>();

  constructor(readonly sources: readonly ModelSource[], readonly primaryPath: string) {
    for (const source of sources) this.sourceByPath.set(normalizedPath(source.path).toLowerCase(), source);
  }

  find(request: string, relativeTo = this.primaryPath): ModelSource | null {
    const path = resolveModelResourcePath(this.sources.map((source) => source.path), relativeTo, request);
    if (!path || /^(?:data|blob):/i.test(path)) return null;
    return this.sourceByPath.get(normalizedPath(path).toLowerCase()) ?? null;
  }

  async text(source: ModelSource): Promise<string> {
    return new TextDecoder().decode(await blobBuffer(source.blob));
  }

  async prepare(): Promise<void> {
    if (typeof URL.createObjectURL === "function") return;
    await Promise.all(this.sources.map(async (source) => {
      const bytes = new Uint8Array(await blobBuffer(source.blob));
      let binary = "";
      for (let at = 0; at < bytes.length; at += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
      }
      this.fallbackUrls.set(source.path, `data:${source.blob.type || mimeTypeFor(source.path)};base64,${btoa(binary)}`);
    }));
  }

  url(request: string): string {
    if (/^(?:data|blob):/i.test(request)) return request;
    const source = this.find(request);
    if (!source) {
      this.missing.add(basenameOf(request) || request);
      const extension = extensionOf(request);
      // A missing colour texture can fall back to the material colour. Binary
      // geometry/buffer data cannot, and letting the parser consume zero bytes
      // only replaces this useful error with an opaque typed-array exception.
      if (["png", "jpg", "jpeg", "webp", "bmp", "gif", "tif", "tiff", "tga"].includes(extension)) {
        return "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=";
      }
      throw new Error(`找不到模型引用的外部资源：${basenameOf(request) || request}`);
    }
    this.used.add(source.path);
    const fallback = this.fallbackUrls.get(source.path);
    if (fallback) return fallback;
    let url = this.urls.get(source.path);
    if (!url) {
      url = URL.createObjectURL(source.blob);
      this.urls.set(source.path, url);
    }
    return url;
  }

  failed(url: string): void {
    for (const [path, objectUrl] of this.urls) {
      if (objectUrl === url) {
        this.missing.add(path);
        return;
      }
    }
  }

  dispose(): void {
    for (const url of this.urls.values()) URL.revokeObjectURL(url);
    this.urls.clear();
  }
}

/* -------------------------------------------------------------------------- *
 * Materials
 * -------------------------------------------------------------------------- */

/**
 * A texture's pixels, as straight sRGB bytes.
 *
 * Drawn through a canvas rather than read from the source: a texture's image
 * may be an `ImageBitmap`, an `HTMLImageElement` or a compressed blob, and the
 * canvas is the one thing that flattens all of them. Oversized images are
 * reduced on the way through, because one voxel already spans many texels and
 * an 8K albedo is 256 MB of bytes for detail nothing will ever sample.
 */
function decodeTexture(texture: Texture): { pixels: Uint8ClampedArray; width: number; height: number; repeat: boolean } | null {
  const image = texture.image as CanvasImageSource & { width?: number; height?: number };
  const width = Number(image?.width ?? 0);
  const height = Number(image?.height ?? 0);
  if (!(width > 0) || !(height > 0)) return null;
  const shrink = Math.min(1, MAX_TEXTURE_EDGE / Math.max(width, height));
  const targetWidth = Math.max(1, Math.round(width * shrink));
  const targetHeight = Math.max(1, Math.round(height * shrink));
  const canvas = document.createElement("canvas");
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  try {
    context.drawImage(image, 0, 0, targetWidth, targetHeight);
    return {
      pixels: context.getImageData(0, 0, targetWidth, targetHeight).data,
      width: targetWidth,
      height: targetHeight,
      repeat: texture.wrapS !== ClampToEdgeWrapping,
    };
  } catch {
    // A texture from another origin taints the canvas. Nothing can be read from
    // it, so the material falls back to its flat colour rather than failing.
    return null;
  }
}

/** A material's own colour as sRGB bytes; three keeps it in the working space. */
function materialColor(color: Color | undefined): Rgb {
  if (!color) return [255, 255, 255];
  const hex = color.getHex(SRGBColorSpace);
  return [(hex >> 16) & 0xff, (hex >> 8) & 0xff, hex & 0xff];
}

type AnyMaterial = MeshStandardMaterial | MeshBasicMaterial;

function readMaterial(material: AnyMaterial, cache: Map<Texture, ReturnType<typeof decodeTexture>>): SurfaceMaterial {
  const map = (material as MeshStandardMaterial).map ?? null;
  let texture = null;
  if (map) {
    if (!cache.has(map)) cache.set(map, decodeTexture(map));
    texture = cache.get(map) ?? null;
  }
  return {
    color: materialColor((material as MeshStandardMaterial).color),
    opacity: material.transparent ? material.opacity : 1,
    texture,
    // Exporters often pack masks or other material data in diffuse PNG alpha.
    // Treat it as transparency only when the material explicitly opts in.
    textureAlpha: material.transparent || material.alphaTest > 0,
  };
}

/* -------------------------------------------------------------------------- *
 * Meshes
 * -------------------------------------------------------------------------- */

interface Collected {
  positions: Float32Array;
  uvs: Float32Array | null;
  colors: Uint8Array | null;
  materials: Uint16Array;
  triangle: number;
  low: [number, number, number];
  high: [number, number, number];
}

interface SceneShape {
  triangleCount: number;
  hasUvs: boolean;
  hasColors: boolean;
}

function groupsOf(geometry: BufferGeometry): { start: number; count: number; materialIndex: number }[] {
  const position = geometry.getAttribute("position");
  const index = geometry.getIndex();
  if (!position) return [];
  const available = index ? index.count : position.count;
  const groups = geometry.groups.length > 0
    ? geometry.groups
    : [{ start: 0, count: available, materialIndex: 0 }];
  return groups.map((group) => ({
    start: Math.max(0, group.start),
    count: Math.max(0, Math.min(group.count === Infinity ? available : group.count, available - group.start)),
    materialIndex: group.materialIndex ?? 0,
  }));
}

function measureScene(root: Object3D): SceneShape {
  const shape: SceneShape = { triangleCount: 0, hasUvs: false, hasColors: false };
  root.traverse((node) => {
    const mesh = node as Mesh;
    if (!mesh.isMesh || !mesh.visible) return;
    const geometry = mesh.geometry as BufferGeometry;
    const instances = (mesh as InstancedMesh).isInstancedMesh ? Math.max(0, (mesh as InstancedMesh).count) : 1;
    shape.triangleCount += groupsOf(geometry).reduce((sum, group) => sum + Math.floor(group.count / 3), 0) * instances;
    shape.hasUvs ||= geometry.hasAttribute("uv");
    shape.hasColors ||= geometry.hasAttribute("color");
  });
  return shape;
}

/**
 * Vertex colour attributes are linear working-space values in three, and the
 * voxelizer wants display bytes, so the transfer curve is applied on the way
 * out. Attributes stored as bytes are already normalised to 0-1 by three.
 */
function linearToSrgbByte(value: number): number {
  const clamped = value <= 0 ? 0 : value >= 1 ? 1 : value;
  const channel = clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * clamped ** (1 / 2.4) - 0.055;
  return Math.round(channel * 255);
}

/** Append one mesh's triangles, in world space, to the pre-sized soup. */
function collectMesh(
  mesh: Mesh,
  out: Collected,
  materials: SurfaceMaterial[],
  materialIndices: Map<Material, number>,
  cache: Map<Texture, ReturnType<typeof decodeTexture>>,
): void {
  const geometry = mesh.geometry as BufferGeometry;
  const position = geometry.getAttribute("position");
  if (!position) return;
  const uv = geometry.getAttribute("uv");
  const color = geometry.getAttribute("color");
  const index = geometry.getIndex();
  const groups = groupsOf(geometry);
  const meshMaterials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const vertex = new Vector3();
  const world = new Matrix4();
  const instance = new Matrix4();
  mesh.updateWorldMatrix(true, false);

  const instanced = (mesh as InstancedMesh).isInstancedMesh ? mesh as InstancedMesh : null;
  const instanceCount = instanced ? Math.max(0, instanced.count) : 1;
  for (let instanceIndex = 0; instanceIndex < instanceCount; instanceIndex += 1) {
    if (instanced) {
      instanced.getMatrixAt(instanceIndex, instance);
      world.multiplyMatrices(mesh.matrixWorld, instance);
    } else {
      world.copy(mesh.matrixWorld);
    }
    for (const group of groups) {
      const source = (meshMaterials[group.materialIndex] ?? meshMaterials[0]) as Material;
      let materialIndex = materialIndices.get(source);
      if (materialIndex === undefined) {
        if (materials.length >= 65_536) throw new Error("模型材质超过 65,536 种，无法建立材质索引。");
        materialIndex = materials.length;
        materialIndices.set(source, materialIndex);
        materials.push(readMaterial(source as AnyMaterial, cache));
      }
      const end = group.start + group.count;
      for (let at = group.start; at + 2 < end; at += 3) {
        const triangle = out.triangle++;
        for (let corner = 0; corner < 3; corner += 1) {
          const vertexIndex = index ? index.getX(at + corner) : at + corner;
          mesh.getVertexPosition(vertexIndex, vertex).applyMatrix4(world);
          const positionAt = triangle * 9 + corner * 3;
          out.positions[positionAt] = vertex.x;
          out.positions[positionAt + 1] = vertex.y;
          out.positions[positionAt + 2] = vertex.z;
          out.low[0] = Math.min(out.low[0], vertex.x);
          out.low[1] = Math.min(out.low[1], vertex.y);
          out.low[2] = Math.min(out.low[2], vertex.z);
          out.high[0] = Math.max(out.high[0], vertex.x);
          out.high[1] = Math.max(out.high[1], vertex.y);
          out.high[2] = Math.max(out.high[2], vertex.z);
          if (out.uvs && uv) {
            const uvAt = triangle * 6 + corner * 2;
            out.uvs[uvAt] = uv.getX(vertexIndex);
            out.uvs[uvAt + 1] = uv.getY(vertexIndex);
          }
          if (out.colors) {
            out.colors[positionAt] = color ? linearToSrgbByte(color.getX(vertexIndex)) : 255;
            out.colors[positionAt + 1] = color ? linearToSrgbByte(color.getY(vertexIndex)) : 255;
            out.colors[positionAt + 2] = color ? linearToSrgbByte(color.getZ(vertexIndex)) : 255;
          }
        }
        out.materials[triangle] = materialIndex;
      }
    }
  }
}

function collectScene(root: Object3D): {
  geometry: ModelGeometry;
  materials: SurfaceMaterial[];
  textures: number;
  size: [number, number, number];
} {
  const shape = measureScene(root);
  if (shape.triangleCount === 0) throw new Error("这个文件里没有可用的网格。");
  if (shape.triangleCount > MAX_TRIANGLES) {
    throw new Error(`模型有 ${shape.triangleCount.toLocaleString()} 个三角面，超过上限 ${MAX_TRIANGLES.toLocaleString()}，请先在建模软件里减面。`);
  }
  const out: Collected = {
    positions: new Float32Array(shape.triangleCount * 9),
    uvs: shape.hasUvs ? new Float32Array(shape.triangleCount * 6) : null,
    colors: shape.hasColors ? new Uint8Array(shape.triangleCount * 9) : null,
    materials: new Uint16Array(shape.triangleCount),
    triangle: 0,
    low: [Infinity, Infinity, Infinity],
    high: [-Infinity, -Infinity, -Infinity],
  };
  const materials: SurfaceMaterial[] = [];
  const materialIndices = new Map<Material, number>();
  const cache = new Map<Texture, ReturnType<typeof decodeTexture>>();
  root.updateMatrixWorld(true);
  root.traverse((node) => {
    const mesh = node as Mesh;
    if (!mesh.isMesh || !mesh.visible) return;
    collectMesh(mesh, out, materials, materialIndices, cache);
  });
  let textures = 0;
  for (const decoded of cache.values()) if (decoded) textures += 1;
  return {
    geometry: {
      positions: out.positions,
      uvs: out.uvs,
      vertexColors: out.colors,
      materials: out.materials,
      triangleCount: out.triangle,
    },
    materials,
    textures,
    size: [out.high[0] - out.low[0], out.high[1] - out.low[1], out.high[2] - out.low[2]],
  };
}

/* -------------------------------------------------------------------------- *
 * MagicaVoxel
 * -------------------------------------------------------------------------- */

/**
 * Read every chunk of a `.vox` into one sparse voxel model.
 *
 * A file may hold several models; they are merged into the union of their
 * grids, which is what a viewer would show and what someone who exported a
 * multi-part figure means by "the model".
 *
 * Palette entries arrive as one little-endian word per colour, so the red
 * channel is the low byte.
 */
type VoxChunk = { size: { x: number; y: number; z: number }; data: Uint8Array; palette: number[] };

const VOX_MAGIC = 542_658_390;
const VOX_VERSION = 150;

function voxFailure(detail: string): never {
  throw new Error(`.vox 数据无效：${detail}`);
}

/**
 * Walk MagicaVoxel's flat chunk stream without constructing per-chunk objects.
 *
 * Three's loader pushes an object for every SIZE chunk, so limiting only the
 * parsed XYZI arrays is too late for a hostile file made from millions of tiny
 * chunks. This pass bounds both dimensions and validates offsets first.
 */
// 中文：读取 MagicaVoxel 文件结构体，统计块数与体素总数。
export function inspectVoxSource(buffer: ArrayBuffer): { chunks: number; sourceVoxels: number } {
  if (buffer.byteLength < 8) return voxFailure("文件头被截断。");
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (view.getUint32(0, true) !== VOX_MAGIC) return voxFailure("文件标识不是 VOX。");
  if (view.getUint32(4, true) !== VOX_VERSION) return voxFailure(`只支持版本 ${VOX_VERSION}。`);

  let at = 8;
  let chunks = 0;
  let sourceVoxels = 0;
  while (at < buffer.byteLength) {
    if (at + 12 > buffer.byteLength) return voxFailure("chunk 头被截断。");
    chunks += 1;
    if (chunks > MAX_VOX_CHUNKS) {
      throw new Error(`.vox chunk 数超过 ${MAX_VOX_CHUNKS.toLocaleString()}，已停止导入。`);
    }
    const id = String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
    const contentSize = view.getUint32(at + 4, true);
    const childSize = view.getUint32(at + 8, true);
    const contentAt = at + 12;
    const contentEnd = contentAt + contentSize;
    const childEnd = contentEnd + childSize;
    if (!Number.isSafeInteger(childEnd) || contentEnd > buffer.byteLength || childEnd > buffer.byteLength) {
      return voxFailure(`chunk ${id || "????"} 越过文件边界。`);
    }
    if (id === "XYZI") {
      if (contentSize < 4) return voxFailure("XYZI chunk 缺少体素数量。");
      const count = view.getUint32(contentAt, true);
      sourceVoxels += count;
      if (!Number.isSafeInteger(sourceVoxels) || sourceVoxels > MAX_VOX_SOURCE_VOXELS) {
        throw new Error(
          `.vox 包含 ${sourceVoxels.toLocaleString()} 个源体素，超过上限 ${MAX_VOX_SOURCE_VOXELS.toLocaleString()}，请先精简模型。`,
        );
      }
      if (4 + count * 4 !== contentSize) return voxFailure("XYZI chunk 的声明长度与体素记录不一致。");
    } else if (id === "SIZE" && contentSize < 12) {
      return voxFailure("SIZE chunk 被截断。");
    } else if (id === "RGBA" && contentSize !== 1_024) {
      return voxFailure("RGBA chunk 的调色板长度无效。");
    }
    // Child chunks immediately follow the content and are therefore visited by
    // subsequent iterations; childSize is used above only to validate bounds.
    at = contentEnd;
  }
  return { chunks, sourceVoxels };
}

/** Validate compact XYZI byte counts before allocating the expanded arrays. */
export function boundedVoxSourceCount(byteLengths: readonly number[]): number {
  let total = 0;
  for (const byteLength of byteLengths) {
    if (!Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength % 4 !== 0) {
      throw new Error(".vox 的 XYZI 体素数据长度无效。");
    }
    total += byteLength / 4;
    if (!Number.isSafeInteger(total) || total > MAX_VOX_SOURCE_VOXELS) {
      throw new Error(
        `.vox 包含 ${total.toLocaleString()} 个源体素，超过上限 ${MAX_VOX_SOURCE_VOXELS.toLocaleString()}，请先精简模型。`,
      );
    }
  }
  return total;
}

// 中文：将 XYZI 块展开为坐标与颜色数组。
function readVoxChunks(chunks: VoxChunk[]): SparseVoxels {
  const usable = chunks.filter((chunk) => chunk?.data && chunk.size);
  if (usable.length === 0) throw new Error("这个 .vox 文件里没有体素数据。");
  const size = { x: 0, y: 0, z: 0 };
  const byteLengths: number[] = [];
  for (const chunk of usable) {
    size.x = Math.max(size.x, chunk.size.x);
    size.y = Math.max(size.y, chunk.size.y);
    size.z = Math.max(size.z, chunk.size.z);
    byteLengths.push(chunk.data.byteLength);
  }
  const total = boundedVoxSourceCount(byteLengths);
  const cells = new Uint16Array(total * 3);
  const colors = new Uint8Array(total * 3);
  let count = 0;
  for (const chunk of usable) {
    for (let at = 0; at + 3 < chunk.data.length; at += 4) {
      const palette = chunk.palette[chunk.data[at + 3]] ?? 0xffffffff;
      cells[count * 3] = chunk.data[at];
      cells[count * 3 + 1] = chunk.data[at + 1];
      cells[count * 3 + 2] = chunk.data[at + 2];
      colors[count * 3] = palette & 0xff;
      colors[count * 3 + 1] = (palette >> 8) & 0xff;
      colors[count * 3 + 2] = (palette >> 16) & 0xff;
      count += 1;
    }
  }
  return { size, cells: cells.subarray(0, count * 3), colors: colors.subarray(0, count * 3), count };
}

/* -------------------------------------------------------------------------- *
 * The front door
 * -------------------------------------------------------------------------- */

/**
 * Parse a model file into a Three.js scene.
 *
 * The loaders are imported on demand rather than at module scope. Together they
 * are a few hundred kilobytes -- the FBX one alone carries a whole binary
 * parser and an inflate -- and nobody who never opens this tool should be
 * downloading any of it, let alone all six for the one format they picked.
 */
function trackedLoadingManager(resources: ModelResources): { manager: LoadingManager; idle(): Promise<void> } {
  const manager = new LoadingManager();
  manager.onError = (url) => resources.failed(url);
  let pending = 0;
  const waiters: (() => void)[] = [];
  const start = manager.itemStart;
  const end = manager.itemEnd;
  manager.itemStart = (url) => {
    pending += 1;
    start(url);
  };
  manager.itemEnd = (url) => {
    end(url);
    pending = Math.max(0, pending - 1);
    if (pending === 0) waiters.splice(0).forEach((resolve) => resolve());
  };
  manager.setURLModifier((url) => resources.url(url));
  return {
    manager,
    async idle() {
      // Loaders enqueue image requests synchronously while parsing. One task is
      // enough for an image element to report a cache hit before we inspect it.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (pending > 0) await new Promise<void>((resolve) => waiters.push(resolve));
    },
  };
}

// 中文：解析模型主文件（网格或 .vox），返回统一的载入结果。
async function parseScene(
  extension: string,
  source: ModelSource,
  resources: ModelResources,
): Promise<Object3D> {
  const buffer = await blobBuffer(source.blob);
  const loading = trackedLoadingManager(resources);
  const basePath = directoryOf(source.path);
  if (extension === "glb" || extension === "gltf") {
    const { GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js");
    const scene = (await new GLTFLoader(loading.manager).parseAsync(buffer, basePath)).scene;
    await loading.idle();
    return scene;
  }
  if (extension === "fbx") {
    const { FBXLoader } = await import("three/examples/jsm/loaders/FBXLoader.js");
    const scene = new FBXLoader(loading.manager).parse(buffer, basePath) as Object3D;
    await loading.idle();
    return scene;
  }
  if (extension === "obj") {
    const { OBJLoader } = await import("three/examples/jsm/loaders/OBJLoader.js");
    const contents = await resources.text(source);
    const libraries = Array.from(contents.matchAll(/^\s*mtllib\s+(.+?)\s*$/gim), (match) => match[1]);
    const materialSources = libraries
      .map((library) => resources.find(library, source.path))
      .filter((candidate): candidate is ModelSource => candidate !== null);
    const loader = new OBJLoader(loading.manager);
    if (materialSources.length > 0) {
      const { MTLLoader } = await import("three/examples/jsm/loaders/MTLLoader.js");
      const creators = await Promise.all(materialSources.map(async (material) => {
        resources.used.add(material.path);
        return new MTLLoader(loading.manager).parse(await resources.text(material), directoryOf(material.path));
      }));
      // OBJLoader only asks its material provider to create a name. Delegating
      // preserves each MTL's own base directory, which matters when two folders
      // both contain an `albedo.png` that means a different file.
      const materials = {
        create(name: string): Material | undefined {
          const creator = creators.find((candidate) => Object.prototype.hasOwnProperty.call(candidate.materialsInfo, name));
          return creator?.create(name);
        },
      } as Parameters<typeof loader.setMaterials>[0];
      loader.setMaterials(materials);
    } else {
      for (const library of libraries) resources.missing.add(library);
    }
    const scene = loader.parse(contents);
    await loading.idle();
    return scene;
  }
  if (extension === "stl") {
    const { STLLoader } = await import("three/examples/jsm/loaders/STLLoader.js");
    return new Mesh(new STLLoader().parse(buffer), new MeshStandardMaterial());
  }
  if (extension === "ply") {
    const { PLYLoader } = await import("three/examples/jsm/loaders/PLYLoader.js");
    const geometry = new PLYLoader().parse(buffer);
    return new Mesh(geometry, new MeshStandardMaterial({ vertexColors: geometry.hasAttribute("color") }));
  }
  throw new Error(`不支持的文件格式 .${extension}，可用：${MODEL_EXTENSIONS.join(" / ")}。`);
}

/**
 * Read a picked file.
 *
 * Loader failures are rewritten in the UI's language: three throws things like
 * "Unexpected token < in JSON" for a mislabelled file, which tells a user
 * nothing they can act on.
 */
// 中文：载入一组用户选择的文件（可含 ZIP），选出主模型并解析。
export async function loadModelFiles(files: readonly File[]): Promise<LoadedModel> {
  if (files.length === 0) throw new Error("没有选择模型文件。");
  const sources = await expandSources(files);
  const primaryPath = selectPrimaryModelPath(sources.map((source) => source.path));
  if (!primaryPath) {
    const archive = files.some((file) => extensionOf(file.name) === MODEL_ARCHIVE_EXTENSION);
    throw new Error(archive
      ? `压缩包里没有支持的模型，可用：${MODEL_EXTENSIONS.join(" / ")}。`
      : `没有支持的模型文件，可用：${MODEL_EXTENSIONS.join(" / ")}。`);
  }
  const primary = sources.find((source) => source.path === primaryPath)!;
  const extension = extensionOf(primary.path);
  if (extension === "vox" && primary.blob.size > MAX_VOX_FILE_BYTES) {
    throw new Error(
      `.vox 文件超过 ${(MAX_VOX_FILE_BYTES / 1_048_576).toLocaleString()} MB，已停止导入。请先精简模型。`,
    );
  }
  const resources = new ModelResources(sources, primary.path);
  resources.used.add(primary.path);
  await resources.prepare();

  if (extension === "vox") {
    const buffer = await blobBuffer(primary.blob);
    inspectVoxSource(buffer);
    const { VOXLoader } = await import("three/examples/jsm/loaders/VOXLoader.js");
    const chunks = new VOXLoader().parse(buffer) as unknown as VoxChunk[];
    if (!Array.isArray(chunks)) throw new Error("无法解析这个 .vox 文件，请确认它是 MagicaVoxel 150 版格式。");
    const voxels = readVoxChunks(chunks);
    return {
      name: basenameOf(primary.path),
      geometry: null,
      materials: [],
      voxels,
      // MagicaVoxel is Z-up, and its own grid is the resolution that reproduces
      // it block for block.
      upAxis: "z",
      nativeResolution: voxels.size.z,
      triangleCount: 0,
      size: [voxels.size.x, voxels.size.y, voxels.size.z],
      textures: 0,
      resources: 1,
      missingResources: [],
    };
  }

  let scene: Object3D;
  try {
    scene = await parseScene(extension, primary, resources);
  } catch (error) {
    resources.dispose();
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`无法读取该模型（.${extension || "?"}）：${detail}`);
  }

  try {
    const { geometry, materials, textures, size } = collectScene(scene);
    return {
      name: basenameOf(primary.path),
      geometry,
      materials,
      voxels: null,
      // glTF and FBX are Y-up by definition; OBJ, STL and PLY have no convention
      // at all, and Y-up is the guess three itself makes.
      upAxis: "y",
      nativeResolution: null,
      triangleCount: geometry.triangleCount,
      size,
      textures,
      resources: resources.used.size,
      missingResources: Array.from(resources.missing).sort(),
    };
  } finally {
    resources.dispose();
  }
}

/** Backward-compatible convenience for callers that truly have one file. */
// 中文：载入单个模型文件的便捷入口。
export async function loadModelFile(file: File): Promise<LoadedModel> {
  if (!isModelSourceFileName(file.name)) {
    const extension = extensionOf(file.name);
    throw new Error(`不支持的文件格式 .${extension || "?"}，可用：${MODEL_EXTENSIONS.join(" / ")} / ZIP。`);
  }
  return loadModelFiles([file]);
}
