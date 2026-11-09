/**
 * File System Access-backed map source provider.
 *
 * The app used to browse maps through a local HTTP service; in the pure-frontend
 * build the browser owns filesystem access directly.  This module mounts local
 * directories as "map roots", persists their handles across sessions, and
 * enumerates `.data` files -- returning the same `contracts` shapes the old
 * `/api/sources` endpoints did, so `OpenMapDialog` and `WorkspacePanel` render
 * unchanged.
 *
 * Directory and file identifiers are `${rootId}::${relativePath}`.  Both halves
 * are stable across reloads (the root handle is persisted under a fixed
 * `rootId`), so a workspace entry re-resolves its file after a restart.
 *
 * Requires a Chromium-based browser (Chrome/Edge); Firefox and Safari lack the
 * File System Access API.
 */

// 中文：用 File System Access 挂载本地目录，并提供与旧 HTTP 接口同形的目录/文件契约。

import type {
  MapSource,
  SourceDirectory,
  SourceDirectoryListing,
  SourceListResponse,
  SourceRoot,
} from "../api/contracts";
import {
  authoringFileKind,
  copyEntryName,
  isFileDirectoryEntry,
  type EntryKind,
} from "./entryNames";
import { deleteRoot, getRoot, listStoredRoots, putRoot, type StoredRoot } from "./idb";
import { DEFAULT_CUGC_LIMITS } from "../project/cugc";

const ID_SEPARATOR = "::";
const MOBILE_SOURCE_PREFIX = "mobile-file:";
// 中文：移动端系统选择器的单文件上限 512 MB。
export const MOBILE_MAP_FILE_MAX_BYTES = 512 * 1024 * 1024;
const mobileMapFiles = new Map<string, File>();
let mobileSourceSequence = 0;

const SAVE_FILE_TYPES = Object.freeze({
  data: Object.freeze({ description: "UGC map", mimeType: "application/x-calabiyau-ugc-map" }),
  cugc: Object.freeze({ description: "CUGC project", mimeType: "application/x-calabiyau-cugc-project" }),
  ugcp: Object.freeze({ description: "UGCP Prefab package", mimeType: "application/x-calabiyau-ugcp-prefab" }),
});

function explicitSourceFileKind(name: string): MapSource["fileKind"] {
  const kind = authoringFileKind(name);
  if (kind === "project") return "cugc";
  if (kind === "prefab-package") return "ugcp";
  return undefined;
}

function supportedProjectSource(name: string): boolean {
  const kind = authoringFileKind(name);
  return kind === "project" || kind === "data";
}

function fileSizeLabel(bytes: number): string {
  const mebibytes = bytes / (1024 * 1024);
  return `${Number.isInteger(mebibytes) ? mebibytes : mebibytes.toFixed(1)} MB`;
}

// 中文：带错误码的文件系统访问异常。
export class FileSystemSourceError extends Error {
  constructor(message: string, readonly code: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "FileSystemSourceError";
  }
}

// 中文：是否支持目录选择器（仅 Chromium 系浏览器）。
export function fileSystemAccessSupported(): boolean {
  return typeof window !== "undefined" && typeof window.showDirectoryPicker === "function";
}

/** Whether an id names a file chosen from a mobile browser's system picker. */
export function isMobileMapSource(sourceId: string): boolean {
  return sourceId.startsWith(MOBILE_SOURCE_PREFIX);
}

function mobileSourceId(): string {
  mobileSourceSequence += 1;
  const random = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${mobileSourceSequence.toString(36)}`;
  return `${MOBILE_SOURCE_PREFIX}${random}-${mobileSourceSequence.toString(36)}`;
}

/**
 * Register files returned by a mobile browser's ordinary `<input type=file>`.
 *
 * These are intentionally session-only. A `File` grants read access to this
 * one selection, not a writable or persistent handle, so treating it like a
 * mounted directory would make 保存 and 自动保存 promise access the browser never
 * gave us. Validation happens before any file is registered, avoiding a partial
 * import when a picker returns a mixed selection despite its `accept` filter.
 */
// 中文：把系统选择器返回的 File 注册为仅本次会话可读的地图源。
export function registerMobileMapFiles(files: readonly File[]): MapSource[] {
  const invalid = files.filter((file) => !supportedProjectSource(file.name));
  if (invalid.length) {
    const names = invalid.map((file) => `「${file.name || "未命名文件"}」`).join("、");
    throw new FileSystemSourceError(`仅支持 .cugc 项目或 .data 地图文件，无法读取 ${names}。`, "UNSUPPORTED_FILE");
  }
  const empty = files.find((file) => file.size <= 0);
  if (empty) throw new FileSystemSourceError(`地图文件「${empty.name}」为空，无法读取。`, "FILE_READ_FAILED");
  const oversized = files.find((file) => file.size > MOBILE_MAP_FILE_MAX_BYTES);
  if (oversized) throw new FileSystemSourceError(`地图文件「${oversized.name}」超过 512 MB，无法在当前设备读取。`, "FILE_TOO_LARGE");
  return files.map((file) => {
    const sourceId = mobileSourceId();
    const fileKind = explicitSourceFileKind(file.name);
    mobileMapFiles.set(sourceId, file);
    const modifiedAt = Number.isFinite(file.lastModified) && file.lastModified > 0
      ? new Date(file.lastModified)
      : new Date();
    return {
      sourceId,
      name: file.name,
      ...(fileKind ? { fileKind } : {}),
      relativePath: file.name,
      size: file.size,
      modifiedAt: modifiedAt.toISOString(),
    };
  });
}

/** Drop a session file once its workspace entry no longer needs to reopen it. */
// 中文：释放会话内文件引用。
export function releaseMobileMapFile(sourceId: string): void {
  if (isMobileMapSource(sourceId)) mobileMapFiles.delete(sourceId);
}

function makeId(rootId: string, relativePath: string): string {
  return `${rootId}${ID_SEPARATOR}${relativePath}`;
}

function parseId(id: string): { rootId: string; relativePath: string } {
  const index = id.indexOf(ID_SEPARATOR);
  if (index < 0) throw new FileSystemSourceError("目录标识无效", "DIRECTORY_NOT_FOUND");
  return { rootId: id.slice(0, index), relativePath: id.slice(index + ID_SEPARATOR.length) };
}

/**
 * The two halves of an entry id, for callers that have to compare paths.
 *
 * The tree keys its unfolded state on `rootId` and `relativePath` rather than on
 * these ids (see `ui/workspace/sourceTree.ts`), so a rename has to translate
 * between the two -- and nothing outside this module should be splitting on the
 * separator by hand.
 */
// 中文：拆出条目 id 的 rootId 与相对路径两半。
export function splitEntryId(id: string): { rootId: string; relativePath: string } {
  return parseId(id);
}

/**
 * The folder that holds an entry, as a `directoryId`.
 *
 * What `createMapFile` wants, for a caller that has a map's `sourceId` and needs
 * to put a file *beside* it -- a generated copy of the open map, say. Built here
 * rather than by the caller because the id's two halves are this module's
 * business; the root itself answers with its own empty relative path.
 */
// 中文：取得条目所在目录的 directoryId。
export function parentDirectoryId(id: string): string {
  const { rootId, relativePath } = parseId(id);
  return makeId(rootId, splitRelative(relativePath).parentPath);
}

async function permissionState(handle: FileSystemHandle, mode: "read" | "readwrite" = "read"): Promise<PermissionState> {
  if (!handle.queryPermission) return "granted";
  try {
    return await handle.queryPermission({ mode });
  } catch {
    return "prompt";
  }
}

/**
 * Ensure this directory can be read -- and, while we are asking, written.
 *
 * readwrite rather than read, on the browse and on every open: this is a map
 * editor whose 自动保存 ships switched on, the grant is one prompt either way,
 * and the two modes are not interchangeable to the caller that matters most.
 * `requestPermission` needs a user gesture, so 自动保存 can never go and fetch a
 * write grant for itself -- a timer has no gesture to spend. Taking read alone
 * here is therefore not "ask for less now, ask for more later": it is the whole
 * session with autosave silently declining to run, once per period, because the
 * only clicks that could have asked for the grant have already been and gone.
 *
 * `requestPermission` returns "granted" without a prompt when access is already
 * held, so this is safe to call on every read; it only needs a user gesture the
 * first time after a reload, which every browse/import click provides.
 *
 * A refusal never costs a read that was already allowed. Someone who wants to
 * look at a directory and not have anything written to it says no once, keeps
 * browsing, and it is 自动保存 that stays quiet rather than the map that fails
 * to open.
 */
// 中文：一次手势同时申请读与写权限，让自动保存后续能静默工作。
async function ensureRead(handle: FileSystemHandle): Promise<void> {
  const query = await permissionState(handle, "readwrite");
  if (query === "granted") return;
  const readable = await permissionState(handle) === "granted";
  if (query === "denied" || !handle.requestPermission) {
    if (readable) return;
    throw new FileSystemSourceError("目录访问被拒绝，请重新授权。", "DIRECTORY_CHANGED");
  }
  let granted: PermissionState;
  try {
    granted = await handle.requestPermission({ mode: "readwrite" });
  } catch (cause) {
    // Called without an active user gesture (e.g. an automatic reload).
    if (readable) return;
    throw new FileSystemSourceError("需要在点击后重新授权本地目录。", "DIRECTORY_CHANGED", { cause });
  }
  if (granted !== "granted" && !readable) throw new FileSystemSourceError("目录访问未获授权。", "DIRECTORY_CHANGED");
}

async function requireRootHandle(rootId: string): Promise<StoredRoot> {
  const stored = await getRoot(rootId);
  if (!stored) throw new FileSystemSourceError("地图目录已被移除，请重新添加。", "DIRECTORY_NOT_FOUND");
  return stored;
}

/** Ensure read-write permission, prompting the first time it is needed. */
// 中文：确保读写权限，缺失时弹一次授权；被拒则抛错。
async function ensureWrite(handle: FileSystemHandle): Promise<void> {
  if (!handle.queryPermission || !handle.requestPermission) {
    throw new FileSystemSourceError("当前浏览器不支持写入本地文件。", "UNSUPPORTED");
  }
  let state: PermissionState;
  try {
    state = await handle.queryPermission({ mode: "readwrite" });
  } catch {
    state = "prompt";
  }
  if (state === "granted") return;
  let granted: PermissionState;
  try {
    granted = await handle.requestPermission({ mode: "readwrite" });
  } catch (cause) {
    throw new FileSystemSourceError("需要在点击后授予该目录的写入权限。", "WRITE_PERMISSION_REQUIRED", { cause });
  }
  if (granted !== "granted") throw new FileSystemSourceError("该目录未获写入授权，可改用“另存为”。", "WRITE_PERMISSION_DENIED");
}

async function resolveDirectory(rootHandle: FileSystemDirectoryHandle, relativePath: string): Promise<FileSystemDirectoryHandle> {
  let handle = rootHandle;
  if (!relativePath) return handle;
  for (const segment of relativePath.split("/")) {
    try {
      handle = await handle.getDirectoryHandle(segment);
    } catch {
      throw new FileSystemSourceError("目录不存在或已更改。", "DIRECTORY_CHANGED");
    }
  }
  return handle;
}

function roughlyName(handle: FileSystemDirectoryHandle): string {
  return handle.name || "本地目录";
}

async function toSourceRoot(stored: StoredRoot): Promise<SourceRoot> {
  const state = await permissionState(stored.handle);
  return {
    rootId: stored.rootId,
    directoryId: makeId(stored.rootId, ""),
    directory: roughlyName(stored.handle),
    name: roughlyName(stored.handle),
    // "prompt" roots stay browsable; the click that opens them re-grants access.
    available: state !== "denied",
    isDefault: stored.isDefault === true,
  };
}

const EMPTY_LISTING = {
  directory: "",
  truncated: false,
  sources: [] as MapSource[],
  directories: [] as SourceDirectory[],
  breadcrumbs: [] as SourceDirectory[],
  summary: { directoryCount: 0, sourceCount: 0 },
};

/** The roots view -- equivalent to the old `GET /api/v1/sources`. */
// 中文：列出所有已挂载的根目录。
export async function listRoots(): Promise<SourceListResponse> {
  const stored = (await listStoredRoots()).sort((a, b) => a.addedAt - b.addedAt);
  const roots = await Promise.all(stored.map(toSourceRoot));
  return { ...EMPTY_LISTING, available: true, roots };
}

function breadcrumbsFor(rootId: string, rootName: string, relativePath: string): SourceDirectory[] {
  const crumbs: SourceDirectory[] = [
    { directoryId: makeId(rootId, ""), rootId, name: rootName, relativePath: "", parentDirectoryId: null, isRoot: true },
  ];
  if (!relativePath) return crumbs;
  let cumulative = "";
  for (const segment of relativePath.split("/")) {
    const parent = crumbs[crumbs.length - 1];
    cumulative = cumulative ? `${cumulative}/${segment}` : segment;
    crumbs.push({
      directoryId: makeId(rootId, cumulative),
      rootId,
      name: segment,
      relativePath: cumulative,
      parentDirectoryId: parent.directoryId,
      isRoot: false,
    });
  }
  return crumbs;
}

/** One directory level -- equivalent to `GET /api/v1/sources/{directoryId}`. */
// 中文：枚举一级目录下的子目录与可识别的授权文件。
export async function listDirectory(directoryId: string, signal?: AbortSignal): Promise<SourceDirectoryListing> {
  const { rootId, relativePath } = parseId(directoryId);
  const stored = await requireRootHandle(rootId);
  await ensureRead(stored.handle);
  const directoryHandle = await resolveDirectory(stored.handle, relativePath);

  const directories: SourceDirectory[] = [];
  const sources: MapSource[] = [];
  for await (const [name, handle] of directoryHandle.entries()) {
    if (signal?.aborted) throw new DOMException("Listing aborted", "AbortError");
    const childRelative = relativePath ? `${relativePath}/${name}` : name;
    if (handle.kind === "directory") {
      directories.push({
        directoryId: makeId(rootId, childRelative),
        rootId,
        name,
        relativePath: childRelative,
        parentDirectoryId: directoryId,
        isRoot: false,
      });
    } else if (isFileDirectoryEntry(name)) {
      const file = await (handle as FileSystemFileHandle).getFile();
      const fileKind = explicitSourceFileKind(name);
      sources.push({
        sourceId: makeId(rootId, childRelative),
        name,
        ...(fileKind ? { fileKind } : {}),
        relativePath: childRelative,
        directoryId,
        size: file.size,
        modifiedAt: new Date(file.lastModified).toISOString(),
      });
    }
  }

  const breadcrumbs = breadcrumbsFor(rootId, roughlyName(stored.handle), relativePath);
  return {
    directory: relativePath || roughlyName(stored.handle),
    truncated: false,
    sources,
    directories,
    breadcrumbs,
    summary: { directoryCount: directories.length, sourceCount: sources.length },
    currentDirectory: breadcrumbs[breadcrumbs.length - 1],
  };
}

/** Read a listed authoring file without exceeding the caller's in-memory limit. */
// 中文：读取地图/工程文件，并在读入前后校验大小上限。
export async function readMapFile(
  sourceId: string,
  maxBytes = DEFAULT_CUGC_LIMITS.maxInputBytes,
): Promise<{ bytes: ArrayBuffer; name: string; relativePath: string }> {
  if (isMobileMapSource(sourceId)) {
    const file = mobileMapFiles.get(sourceId);
    if (!file) {
      throw new FileSystemSourceError("系统选择的文件仅在当前页面会话有效，请重新选择该 .cugc 或 .data 文件。", "FILE_SELECTION_EXPIRED");
    }
    if (file.size <= 0) throw new FileSystemSourceError(`地图文件「${file.name}」为空，无法读取。`, "FILE_READ_FAILED");
    if (file.size > maxBytes) {
      throw new FileSystemSourceError(`文件「${file.name}」超过 ${fileSizeLabel(maxBytes)}，无法在当前设备读取。`, "FILE_TOO_LARGE");
    }
    try {
      return {
        bytes: await file.arrayBuffer(),
        name: file.name.replace(/\.(?:data|cugc|ugcp)$/i, ""),
        relativePath: file.name,
      };
    } catch (error) {
      const reason = error instanceof Error && error.message ? `：${error.message}` : "";
      throw new FileSystemSourceError(`无法读取文件「${file.name}」${reason}`, "FILE_READ_FAILED");
    }
  }
  const { rootId, relativePath } = parseId(sourceId);
  const stored = await requireRootHandle(rootId);
  await ensureRead(stored.handle);
  const segments = relativePath.split("/");
  const fileName = segments.pop() as string;
  const directoryHandle = await resolveDirectory(stored.handle, segments.join("/"));
  let fileHandle: FileSystemFileHandle;
  try {
    fileHandle = await directoryHandle.getFileHandle(fileName);
  } catch {
    throw new FileSystemSourceError("文件不存在或已移动。", "DIRECTORY_CHANGED");
  }
  const file = await fileHandle.getFile();
  if (file.size > maxBytes) {
    throw new FileSystemSourceError(`文件「${fileName}」超过 ${fileSizeLabel(maxBytes)}，无法读取。`, "FILE_TOO_LARGE");
  }
  const bytes = await file.arrayBuffer();
  if (bytes.byteLength > maxBytes) {
    throw new FileSystemSourceError(`文件「${fileName}」超过 ${fileSizeLabel(maxBytes)}，无法读取。`, "FILE_TOO_LARGE");
  }
  return { bytes, name: fileName.replace(/\.(?:data|cugc|ugcp)$/i, ""), relativePath };
}

async function writableMapFileHandle(sourceId: string): Promise<FileSystemFileHandle> {
  const { rootId, relativePath } = parseId(sourceId);
  const stored = await requireRootHandle(rootId);
  await ensureWrite(stored.handle);
  const segments = relativePath.split("/");
  const fileName = segments.pop() as string;
  const directoryHandle = await resolveDirectory(stored.handle, segments.join("/"));
  try {
    return await directoryHandle.getFileHandle(fileName);
  } catch (cause) {
    throw new FileSystemSourceError("地图文件不存在或已移动。", "DIRECTORY_CHANGED", { cause });
  }
}

/** Request permission and verify the existing target before encoding, without writing. */
// 中文：编码前先取得写权限并检查原文件；不打开写入流。
export async function prepareMapFileWrite(sourceId: string): Promise<void> {
  await writableMapFileHandle(sourceId);
}

/** Overwrite an existing map, rechecking permission and existence at write time. */
// 中文：覆盖原文件保存；准备后仍重新检查，防止目标或权限在编码期间变化。
export async function writeMapFile(sourceId: string, bytes: Uint8Array): Promise<void> {
  await writeBytes(await writableMapFileHandle(sourceId), bytes);
}

/**
 * Whether this file could be written right now, without asking anyone.
 *
 * `queryPermission` only, never `requestPermission`: a prompt needs a user
 * gesture, so a timer that tried would be refused by the browser rather than
 * answered by the user. Autosave asks this first and stays quiet until a manual
 * save has granted the directory write access, instead of failing once a period
 * for as long as it is switched on.
 */
// 中文：只查询不请求，供自动保存判断能否静默写入。
export async function writeAllowed(sourceId: string): Promise<boolean> {
  try {
    const { rootId } = parseId(sourceId);
    const stored = await requireRootHandle(rootId);
    if (!stored.handle.queryPermission) return false;
    return (await stored.handle.queryPermission({ mode: "readwrite" })) === "granted";
  } catch {
    return false;
  }
}

/**
 * Whether this map can be read right now, without asking anyone.
 *
 * The same shape as `writeAllowed` and for the same reason: `requestPermission`
 * needs a user gesture, so anything that runs without one -- restoring the last
 * session's map at boot, say -- has to find out whether it may proceed before
 * it tries, and offer a click when the answer is no.
 */
// 中文：只查询读权限，供启动时恢复上一会话使用。
export async function readAllowed(sourceId: string): Promise<boolean> {
  try {
    const { rootId } = parseId(sourceId);
    const stored = await requireRootHandle(rootId);
    // A handle without the permission API is one this build cannot interrogate;
    // the read itself is allowed to go ahead and say so.
    if (!stored.handle.queryPermission) return true;
    return (await stored.handle.queryPermission({ mode: "read" })) === "granted";
  } catch {
    return false;
  }
}

/** Put bytes in a file handle, leaving nothing half-written behind on failure. */
async function writeBytes(fileHandle: FileSystemFileHandle, bytes: Uint8Array): Promise<void> {
  const writable = await fileHandle.createWritable();
  try {
    // Worker results already own a plain ArrayBuffer. Avoid copying the whole
    // map again on the UI thread; only shared-buffer callers need normalising.
    const writableBytes: Uint8Array<ArrayBuffer> = bytes.buffer instanceof ArrayBuffer
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : bytes.slice();
    await writable.write(writableBytes);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => undefined);
    throw error;
  }
}

// 中文：目录选择结果；用户取消也是正常返回。
export interface MapRootBrowseResult {
  cancelled: boolean;
  addedDirectory: string | null;
  listing: SourceListResponse | null;
}

/** Show the folder picker, persist the chosen directory, and refresh the roots. */
// 中文：弹出目录选择器，持久化所选目录并返回最新列表。
export async function browseForMapRoot(): Promise<MapRootBrowseResult> {
  if (!window.showDirectoryPicker) throw new FileSystemSourceError("当前浏览器不支持本地目录访问。", "UNSUPPORTED");
  let handle: FileSystemDirectoryHandle;
  try {
    // readwrite at the picker, for the reason spelled out on `ensureRead`: this
    // is the one moment a directory is mounted, and the grant it hands back is
    // the only one 自动保存 will ever have to work with.
    handle = await window.showDirectoryPicker({ id: "map-engine-root", mode: "readwrite" });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return { cancelled: true, addedDirectory: null, listing: null };
    throw error;
  }
  await ensureRead(handle);
  const existing = await listStoredRoots();
  const rootId = (crypto.randomUUID?.() ?? `root-${existing.length}-${handle.name}`);
  await putRoot({ rootId, name: handle.name, handle, addedAt: existing.length ? Math.max(...existing.map((r) => r.addedAt)) + 1 : 1, isDefault: existing.length === 0 });
  return { cancelled: false, addedDirectory: handle.name, listing: await listRoots() };
}

// 中文：移除已挂载的目录并返回新列表。
export async function removeMapRoot(rootId: string): Promise<SourceListResponse> {
  await deleteRoot(rootId);
  return listRoots();
}

/** A destination chosen while the click that asked for it was still a user gesture. */
// 中文：已选定的保存目的地，对话框与写入分开以便先弹框后编码。
export interface SaveFileTarget {
  /** True when a real file handle was chosen; false for the download fallback. */
  readonly confirmed: boolean;
  write(bytes: Uint8Array): Promise<void>;
}

/** Ask the picker for its file types: the name decides the one kind offered. */
function saveFileType(suggestedName: string) {
  const kind = /\.ugcp$/i.test(suggestedName)
    ? "ugcp"
    : /\.cugc$/i.test(suggestedName) ? "cugc" : "data";
  return { kind, fileType: SAVE_FILE_TYPES[kind] };
}

/**
 * Choose where a file will go, before the work that produces it.
 *
 * Browsers only raise the save picker while the click that asked for it is
 * still a live user gesture, and encoding a map (or a project) can outlast that
 * window -- which surfaces as "Must be handling a user gesture to show a file
 * picker". Callers therefore pick here first, synchronously, and write through
 * the returned target once the bytes exist.
 *
 * Returns null when the user cancels; unsupported pickers become a download.
 */
// 中文：先弹保存对话框拿到目标；不支持选择器时退化为浏览器下载。
export async function pickSaveFileTarget(suggestedName: string): Promise<SaveFileTarget | null> {
  if (window.showSaveFilePicker) {
    const { kind, fileType } = saveFileType(suggestedName);
    let handle: FileSystemFileHandle;
    try {
      handle = await window.showSaveFilePicker({
        suggestedName,
        types: [{
          description: fileType.description,
          // application/octet-stream makes Windows append .com/.exe/.bin.
          accept: { [fileType.mimeType]: [`.${kind}`] },
        }],
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return null;
      throw error;
    }
    // Keep the picker write transactional as far as the File System Access API
    // allows: writeBytes aborts an opened stream after either write or close
    // fails, while preserving the operation's original error.
    return Object.freeze({
      confirmed: true,
      write: async (bytes: Uint8Array) => { await writeBytes(handle, bytes.slice()); },
    });
  }
  return Object.freeze({
    confirmed: false,
    write: async (bytes: Uint8Array) => { downloadBytes(bytes, suggestedName); },
  });
}

/** Hand bytes to the browser's download machinery. */
function downloadBytes(bytes: Uint8Array, suggestedName: string): void {
  const anchor = document.createElement("a");
  const url = URL.createObjectURL(new Blob([bytes.slice()], { type: "application/octet-stream" }));
  anchor.href = url;
  anchor.download = suggestedName;
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

/**
 * Save bytes to a user-chosen location, falling back to a download.
 *
 * Returns whether a file was actually written: a cancelled picker is a normal
 * outcome, not an error, and a caller that reloads what it just saved must not
 * do so when nothing was saved.
 *
 * Only for callers whose bytes already exist when the click arrives; a caller
 * that has to encode first must call `pickSaveFileTarget` before it starts.
 */
// 中文：另存为；不支持保存选择器时退化为浏览器下载。
export async function saveMapFile(bytes: Uint8Array, suggestedName: string): Promise<boolean> {
  const target = await pickSaveFileTarget(suggestedName);
  if (!target) return false;
  await target.write(bytes);
  return true;
}

/* ------------------------------------------------------------------ *
 * Writing to the tree: new, renamed, moved and deleted entries
 * ------------------------------------------------------------------ */

/** One thing in a root, named the way the listings name it. */
// 中文：树中一个条目（目录或文件）的引用。
export interface EntryRef {
  kind: EntryKind;
  /** `directoryId` for a folder, `sourceId` for a map -- the same string. */
  id: string;
}

/**
 * An id that has become another one.
 *
 * Ids carry the relative path, so renaming or moving a folder changes the id of
 * everything beneath it too. Callers therefore treat `from` as a *prefix*: that
 * is what keeps an open map's write-back target correct when the folder holding
 * it is renamed, rather than only when the file itself is.
 */
// 中文：id 变化对调用方是前缀替换，子条目的路径随之更新。
export interface PathChange {
  kind: EntryKind;
  from: string;
  to: string;
}

function splitRelative(relativePath: string): { parentPath: string; name: string } {
  const index = relativePath.lastIndexOf("/");
  if (index < 0) return { parentPath: "", name: relativePath };
  return { parentPath: relativePath.slice(0, index), name: relativePath.slice(index + 1) };
}

function joinRelative(parentPath: string, name: string): string {
  return parentPath ? `${parentPath}/${name}` : name;
}

/** The root, the folder that holds the entry, and the entry's own name. */
async function locate(id: string): Promise<{
  rootId: string;
  parentPath: string;
  parent: FileSystemDirectoryHandle;
  name: string;
}> {
  const { rootId, relativePath } = parseId(id);
  const { parentPath, name } = splitRelative(relativePath);
  if (!name) throw new FileSystemSourceError("不能对地图目录本身做这个操作。", "UNSUPPORTED");
  const stored = await requireRootHandle(rootId);
  await ensureWrite(stored.handle);
  return { rootId, parentPath, parent: await resolveDirectory(stored.handle, parentPath), name };
}

/** Every name a folder already holds, for conflict checks and free-name search. */
async function namesIn(directoryHandle: FileSystemDirectoryHandle): Promise<string[]> {
  const names: string[] = [];
  for await (const name of directoryHandle.keys()) names.push(name);
  return names;
}

/**
 * Refuse a name the folder already holds.
 *
 * Case-insensitively, because the disk is: `getFileHandle("Map.data", {create})`
 * beside an existing `map.data` opens *that* file on Windows, so a create would
 * silently overwrite and a rename would silently merge. `allowed` is the entry's
 * own current name, so changing only the case of a name still works.
 */
async function requireFreeName(directoryHandle: FileSystemDirectoryHandle, name: string, allowed?: string): Promise<void> {
  const lowered = name.toLowerCase();
  if (allowed && allowed.toLowerCase() === lowered) return;
  for await (const existing of directoryHandle.keys()) {
    if (existing.toLowerCase() === lowered) throw new FileSystemSourceError(`「${name}」已存在。`, "NAME_TAKEN");
  }
}

async function childHandle(parent: FileSystemDirectoryHandle, kind: EntryKind, name: string): Promise<FileSystemHandle> {
  try {
    return kind === "file" ? await parent.getFileHandle(name) : await parent.getDirectoryHandle(name);
  } catch {
    throw new FileSystemSourceError(`「${name}」不存在或已被移动。`, "DIRECTORY_CHANGED");
  }
}

async function entryExists(parent: FileSystemDirectoryHandle, kind: EntryKind, name: string): Promise<boolean> {
  try {
    if (kind === "file") await parent.getFileHandle(name);
    else await parent.getDirectoryHandle(name);
    return true;
  } catch {
    return false;
  }
}

async function copyFileInto(source: FileSystemFileHandle, target: FileSystemDirectoryHandle, name: string): Promise<void> {
  const file = await source.getFile();
  const bytes = new Uint8Array(await file.arrayBuffer());
  const created = await target.getFileHandle(name, { create: true });
  try {
    await writeBytes(created, bytes);
  } catch (error) {
    // `create` has already made the entry, and half a file is worse than none:
    // it would list as a map and fail to compile.
    await target.removeEntry(name).catch(() => undefined);
    throw error;
  }
}

async function copyDirectoryInto(source: FileSystemDirectoryHandle, target: FileSystemDirectoryHandle, name: string): Promise<void> {
  const created = await target.getDirectoryHandle(name, { create: true });
  for await (const [childName, child] of source.entries()) {
    if (child.kind === "directory") await copyDirectoryInto(child as FileSystemDirectoryHandle, created, childName);
    else await copyFileInto(child as FileSystemFileHandle, created, childName);
  }
}

async function copyInto(handle: FileSystemHandle, kind: EntryKind, target: FileSystemDirectoryHandle, name: string): Promise<void> {
  if (kind === "file") await copyFileInto(handle as FileSystemFileHandle, target, name);
  else await copyDirectoryInto(handle as FileSystemDirectoryHandle, target, name);
}

/** Chrome's own move, where it exists; see `relocate` for when that is. */
type MovableHandle = FileSystemHandle & {
  move?(destination: FileSystemDirectoryHandle | string, name?: string): Promise<void>;
};

/**
 * Move or rename one entry, however this browser can.
 *
 * `FileSystemHandle.move()` is the cheap path -- a real rename, no bytes read --
 * but Chrome ships it for files only, and has shipped it for files outside the
 * OPFS only recently; no engine implements it for directories. So it is tried
 * when present and the copy-then-delete path takes over when it is not, which
 * is also the path every folder rename takes.
 *
 * A `move()` that throws is checked rather than trusted: if the source is gone
 * the move did land and the error came from somewhere else, and copying again
 * would write the entry twice.
 */
async function relocate(
  fromParent: FileSystemDirectoryHandle,
  kind: EntryKind,
  name: string,
  toParent: FileSystemDirectoryHandle,
  toName: string,
): Promise<void> {
  const handle = await childHandle(fromParent, kind, name) as MovableHandle;
  if (typeof handle.move === "function") {
    try {
      await (fromParent === toParent ? handle.move(toName) : handle.move(toParent, toName));
      return;
    } catch {
      // A source that has already gone means the move did land and the failure
      // came from somewhere after it; copying now would write the entry twice.
      if (!await entryExists(fromParent, kind, name)) return;
    }
  }
  await copyInto(handle, kind, toParent, toName);
  await fromParent.removeEntry(name, { recursive: kind === "directory" });
}

/** Create a subdirectory and describe it the way a listing would. */
// 中文：在指定目录下新建子目录。
export async function createDirectory(parentDirectoryId: string, name: string): Promise<SourceDirectory> {
  const { rootId, relativePath } = parseId(parentDirectoryId);
  const stored = await requireRootHandle(rootId);
  await ensureWrite(stored.handle);
  const parent = await resolveDirectory(stored.handle, relativePath);
  await requireFreeName(parent, name);
  await parent.getDirectoryHandle(name, { create: true });
  const childRelative = joinRelative(relativePath, name);
  return {
    directoryId: makeId(rootId, childRelative),
    rootId,
    name,
    relativePath: childRelative,
    parentDirectoryId,
    isRoot: false,
  };
}

async function writableMapFileDirectory(parentDirectoryId: string, fileName: string): Promise<{
  rootId: string;
  relativePath: string;
  parent: FileSystemDirectoryHandle;
}> {
  const { rootId, relativePath } = parseId(parentDirectoryId);
  const stored = await requireRootHandle(rootId);
  await ensureWrite(stored.handle);
  const parent = await resolveDirectory(stored.handle, relativePath);
  await requireFreeName(parent, fileName);
  return { rootId, relativePath, parent };
}

/** Request permission and check a new filename without reserving or creating it. */
// 中文：编码前取得权限并检查重名；不创建占位文件，实际写入时仍需复查。
export async function prepareMapFileCreate(parentDirectoryId: string, fileName: string): Promise<void> {
  await writableMapFileDirectory(parentDirectoryId, fileName);
}

/** Write a new map file into a folder, refusing to land on an existing one. */
// 中文：写入新文件；失败时清理刚创建的空/半成品文件。
export async function createMapFile(parentDirectoryId: string, fileName: string, bytes: Uint8Array): Promise<MapSource> {
  const { rootId, relativePath, parent } = await writableMapFileDirectory(parentDirectoryId, fileName);
  const fileHandle = await parent.getFileHandle(fileName, { create: true });
  try {
    await writeBytes(fileHandle, bytes);
    const childRelative = joinRelative(relativePath, fileName);
    const file = await fileHandle.getFile();
    const fileKind = explicitSourceFileKind(fileName);
    return {
      sourceId: makeId(rootId, childRelative),
      name: fileName,
      ...(fileKind ? { fileKind } : {}),
      relativePath: childRelative,
      directoryId: parentDirectoryId,
      size: file.size,
      modifiedAt: new Date(file.lastModified).toISOString(),
    };
  } catch (error) {
    // requireFreeName established that this leaf did not exist before this
    // create call. Never leave its empty/partial artifact behind, and never let
    // a cleanup failure hide the write/close/getFile error the caller needs.
    await parent.removeEntry(fileName).catch(() => undefined);
    throw error;
  }
}

/** Rename one entry in place. */
// 中文：原地重命名并返回 id 变化。
export async function renameEntry(ref: EntryRef, nextName: string): Promise<PathChange> {
  const { rootId, parentPath, parent, name } = await locate(ref.id);
  if (nextName === name) return { kind: ref.kind, from: ref.id, to: ref.id };
  await requireFreeName(parent, nextName, name);
  await relocate(parent, ref.kind, name, parent, nextName);
  return { kind: ref.kind, from: ref.id, to: makeId(rootId, joinRelative(parentPath, nextName)) };
}

/**
 * Move entries into another folder, or copy them there.
 *
 * A name the target already holds is refused rather than suffixed: this is a
 * move the user asked for by name, and quietly landing "地图 (2).data" beside the
 * map they meant to replace helps nobody. The one place a name is invented is a
 * copy that lands where it started, which is the same thing 创建副本 does and
 * cannot mean anything else.
 *
 * Moving an entry that is already in the target is a no-op rather than an
 * error, so dropping a selection back where it came from does nothing. Copies
 * report no path change: nothing that was open has moved, and the new entries
 * are picked up by the refresh that follows.
 */
// 中文：跨目录移动或复制；移动为目标已存在同名条目则报错。
export async function transferEntries(
  refs: readonly EntryRef[],
  targetDirectoryId: string,
  mode: "move" | "copy",
): Promise<PathChange[]> {
  const { rootId: targetRootId, relativePath: targetPath } = parseId(targetDirectoryId);
  const targetRoot = await requireRootHandle(targetRootId);
  await ensureWrite(targetRoot.handle);
  const target = await resolveDirectory(targetRoot.handle, targetPath);
  const changes: PathChange[] = [];
  for (const ref of refs) {
    const { parentPath, parent, name, rootId } = await locate(ref.id);
    const sameFolder = rootId === targetRootId && parentPath === targetPath;
    if (sameFolder && mode === "move") continue;
    const entryPath = joinRelative(parentPath, name);
    if (ref.kind === "directory" && rootId === targetRootId && (targetPath === entryPath || targetPath.startsWith(`${entryPath}/`))) {
      throw new FileSystemSourceError(`不能把「${name}」放进它自己里面。`, "UNSUPPORTED");
    }
    if (mode === "copy") {
      const landing = sameFolder ? copyEntryName(await namesIn(target), name) : name;
      if (!sameFolder) await requireFreeName(target, landing);
      await copyInto(await childHandle(parent, ref.kind, name), ref.kind, target, landing);
      continue;
    }
    await requireFreeName(target, name);
    await relocate(parent, ref.kind, name, target, name);
    changes.push({ kind: ref.kind, from: ref.id, to: makeId(targetRootId, joinRelative(targetPath, name)) });
  }
  return changes;
}

/** Copy a listed authoring file beside itself, under the first free 副本 name. */
// 中文：在同目录复制一份地图文件，命名规则交给 `copyEntryName`。
export async function duplicateMapFile(sourceId: string): Promise<MapSource> {
  const { rootId, parentPath, parent, name } = await locate(sourceId);
  const copyName = copyEntryName(await namesIn(parent), name);
  await copyFileInto(await childHandle(parent, "file", name) as FileSystemFileHandle, parent, copyName);
  const childRelative = joinRelative(parentPath, copyName);
  const file = await (await parent.getFileHandle(copyName)).getFile();
  const fileKind = explicitSourceFileKind(copyName);
  return {
    sourceId: makeId(rootId, childRelative),
    name: copyName,
    ...(fileKind ? { fileKind } : {}),
    relativePath: childRelative,
    directoryId: makeId(rootId, parentPath),
    size: file.size,
    modifiedAt: new Date(file.lastModified).toISOString(),
  };
}

/**
 * Delete entries, folders and all.
 *
 * Recursive for a folder, because the alternative -- refusing anything not
 * empty -- would mean emptying a tree by hand through a panel that intentionally
 * hides unrelated files, so the user could not even see what was left. The
 * caller confirms first; this reports which ids are now gone.
 */
// 中文：递归删除选中条目，已不存在的条目视为成功。
export async function deleteEntries(refs: readonly EntryRef[]): Promise<string[]> {
  const removed: string[] = [];
  for (const ref of refs) {
    const { parent, name } = await locate(ref.id);
    try {
      await parent.removeEntry(name, { recursive: ref.kind === "directory" });
    } catch (error) {
      // A missing entry is the state that was asked for; anything else is real.
      if (await entryExists(parent, ref.kind, name)) throw error;
    }
    removed.push(ref.id);
  }
  return removed;
}
