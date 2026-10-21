// 中文：UGCP ZIP 中央目录预检——路径安全、条目数与压缩比配额。
import { UgcpError } from "./ugcpTypes";

export const MAX_UGCP_COMPRESSED_BYTES = 8 * 1024 * 1024;
export const MAX_UGCP_EXPANDED_BYTES = 16 * 1024 * 1024;
export const MAX_UGCP_ENTRY_BYTES = 8 * 1024 * 1024;
export const MAX_UGCP_ARCHIVE_ENTRIES = 8;
export const MAX_UGCP_COMPRESSION_RATIO = 500;

export interface UgcpArchiveEntry {
  readonly path: string;
  readonly compressedSize: number;
  readonly expandedSize: number;
}

const ZIP_LOCAL_SIGNATURE = 0x04034b50;
const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP32_SENTINEL = 0xffff_ffff;

function archiveFailure(detail: string): never {
  throw new UgcpError("INVALID_ARCHIVE", `UGCP ZIP 中央目录无效：${detail}`);
}

function uint16(view: DataView, offset: number): number {
  if (offset < 0 || offset + 2 > view.byteLength) archiveFailure("数据被截断。\n");
  return view.getUint16(offset, true);
}

function uint32(view: DataView, offset: number): number {
  if (offset < 0 || offset + 4 > view.byteLength) archiveFailure("数据被截断。\n");
  return view.getUint32(offset, true);
}

function findEndOfCentralDirectory(view: DataView): number {
  const first = Math.max(0, view.byteLength - 65_557);
  for (let offset = view.byteLength - 22; offset >= first; offset -= 1) {
    if (uint32(view, offset) !== ZIP_EOCD_SIGNATURE) continue;
    const commentLength = uint16(view, offset + 20);
    if (offset + 22 + commentLength === view.byteLength) return offset;
  }
  return archiveFailure("找不到结束记录。\n");
}

function decodePath(bytes: Uint8Array, utf8: boolean): string {
  if (!utf8 && bytes.some((byte) => byte >= 0x80)) {
    throw new UgcpError("UNSAFE_PATH", "UGCP 条目路径必须是 UTF-8 或 ASCII。\n");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new UgcpError("UNSAFE_PATH", "UGCP 条目路径不是有效的 UTF-8。\n");
  }
}

function validateArchivePath(path: string): string {
  if (
    path.length === 0
    || path.length > 160
    || path.includes("\0")
    || path.includes("\\")
    || path.startsWith("/")
    || /^[a-z]:/i.test(path)
  ) {
    throw new UgcpError("UNSAFE_PATH", "UGCP 包含不安全的条目路径。\n");
  }
  const parts = path.split("/");
  if (parts.some((part) => part.length === 0 || part === "." || part === "..")) {
    throw new UgcpError("UNSAFE_PATH", "UGCP 条目路径包含空段、`.` 或 `..`。\n");
  }
  if (path !== path.normalize("NFC")) {
    throw new UgcpError("UNSAFE_PATH", "UGCP 条目路径必须使用 NFC Unicode。\n");
  }
  return path;
}

// 中文：解压前解析并限制单卷 ZIP；V1 明确拒绝 ZIP64。
/**
 * Parse and bound a standard single-volume ZIP before decompression. UGCP V1
 * intentionally rejects ZIP64 because its tiny fixed entry set never needs it.
 */
export function inspectUgcpArchive(bytes: Uint8Array): readonly UgcpArchiveEntry[] {
  if (bytes.byteLength > MAX_UGCP_COMPRESSED_BYTES) {
    throw new UgcpError("ARCHIVE_LIMIT", "UGCP 压缩包超过 8 MiB。\n");
  }
  if (bytes.byteLength < 22) archiveFailure("文件过短。\n");

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEndOfCentralDirectory(view);
  const disk = uint16(view, eocd + 4);
  const directoryDisk = uint16(view, eocd + 6);
  const diskEntries = uint16(view, eocd + 8);
  const entryCount = uint16(view, eocd + 10);
  const directorySize = uint32(view, eocd + 12);
  const directoryOffset = uint32(view, eocd + 16);
  if (disk !== 0 || directoryDisk !== 0 || diskEntries !== entryCount) {
    archiveFailure("不支持多卷压缩包。\n");
  }
  if (
    entryCount === 0xffff
    || directorySize === ZIP32_SENTINEL
    || directoryOffset === ZIP32_SENTINEL
  ) {
    archiveFailure("UGCP V1 不支持 ZIP64。\n");
  }
  if (entryCount === 0) archiveFailure("压缩包为空。\n");
  if (entryCount > MAX_UGCP_ARCHIVE_ENTRIES) {
    throw new UgcpError("ARCHIVE_LIMIT", `UGCP 条目数超过 ${MAX_UGCP_ARCHIVE_ENTRIES}。`);
  }
  const directoryEnd = directoryOffset + directorySize;
  if (!Number.isSafeInteger(directoryEnd) || directoryEnd !== eocd) {
    archiveFailure("中央目录边界不一致。\n");
  }

  const entries: UgcpArchiveEntry[] = [];
  const seen = new Set<string>();
  let expandedTotal = 0;
  let at = directoryOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (uint32(view, at) !== ZIP_CENTRAL_SIGNATURE) archiveFailure("条目头签名无效。\n");
    const flags = uint16(view, at + 8);
    const method = uint16(view, at + 10);
    const compressedSize = uint32(view, at + 20);
    const expandedSize = uint32(view, at + 24);
    const nameLength = uint16(view, at + 28);
    const extraLength = uint16(view, at + 30);
    const commentLength = uint16(view, at + 32);
    const localOffset = uint32(view, at + 42);
    const next = at + 46 + nameLength + extraLength + commentLength;
    if (next > directoryEnd || nameLength === 0) archiveFailure("中央目录条目被截断。\n");
    if ((flags & 0x0001) !== 0) archiveFailure("不接受 ZIP 加密条目。\n");
    if (method !== 0 && method !== 8) archiveFailure("只接受 Store 或 Deflate 条目。\n");
    if (compressedSize === ZIP32_SENTINEL || expandedSize === ZIP32_SENTINEL || localOffset === ZIP32_SENTINEL) {
      archiveFailure("UGCP V1 不接受 ZIP64 条目。\n");
    }

    const centralName = bytes.subarray(at + 46, at + 46 + nameLength);
    const path = validateArchivePath(decodePath(centralName, (flags & 0x0800) !== 0));
    if (path.endsWith("/")) throw new UgcpError("UNEXPECTED_ENTRY", "UGCP 不接受目录占位条目。\n");
    const key = path.toLowerCase();
    if (seen.has(key)) {
      throw new UgcpError("UNSAFE_PATH", "UGCP 包含重复或大小写冲突的条目路径。\n");
    }
    seen.add(key);

    if (expandedSize > MAX_UGCP_ENTRY_BYTES) {
      throw new UgcpError("ARCHIVE_LIMIT", "UGCP 单条目展开后超过 8 MiB。\n");
    }
    expandedTotal += expandedSize;
    if (!Number.isSafeInteger(expandedTotal) || expandedTotal > MAX_UGCP_EXPANDED_BYTES) {
      throw new UgcpError("ARCHIVE_LIMIT", "UGCP 累计展开大小超过 16 MiB。\n");
    }
    if (compressedSize === 0 ? expandedSize !== 0 : expandedSize / compressedSize > MAX_UGCP_COMPRESSION_RATIO) {
      throw new UgcpError("ARCHIVE_LIMIT", "UGCP 条目的压缩比超过安全配额。\n");
    }

    if (uint32(view, localOffset) !== ZIP_LOCAL_SIGNATURE) archiveFailure("本地条目头签名无效。\n");
    const localFlags = uint16(view, localOffset + 6);
    const localMethod = uint16(view, localOffset + 8);
    const localNameLength = uint16(view, localOffset + 26);
    const localExtraLength = uint16(view, localOffset + 28);
    if (localFlags !== flags || localMethod !== method || localNameLength !== nameLength) {
      archiveFailure("本地条目头与中央目录不一致。\n");
    }
    const localNameOffset = localOffset + 30;
    const dataOffset = localNameOffset + localNameLength + localExtraLength;
    const dataEnd = dataOffset + compressedSize;
    if (!Number.isSafeInteger(dataEnd) || dataEnd > directoryOffset) archiveFailure("条目数据越界。\n");
    const localName = bytes.subarray(localNameOffset, localNameOffset + localNameLength);
    if (localName.byteLength !== centralName.byteLength
      || localName.some((byte, byteIndex) => byte !== centralName[byteIndex])) {
      archiveFailure("本地条目路径与中央目录不一致。\n");
    }

    entries.push({ path, compressedSize, expandedSize });
    at = next;
  }
  if (at !== directoryEnd) archiveFailure("中央目录大小与条目不一致。\n");
  return entries;
}
