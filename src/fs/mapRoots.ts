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

import type {
  MapSource,
  SourceDirectory,
  SourceDirectoryListing,
  SourceListResponse,
  SourceRoot,
} from "../api/contracts";
import { deleteRoot, getRoot, listStoredRoots, putRoot, type StoredRoot } from "./idb";

const ID_SEPARATOR = "::";

export class FileSystemSourceError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "FileSystemSourceError";
  }
}

export function fileSystemAccessSupported(): boolean {
  return typeof window !== "undefined" && typeof window.showDirectoryPicker === "function";
}

function makeId(rootId: string, relativePath: string): string {
  return `${rootId}${ID_SEPARATOR}${relativePath}`;
}

function parseId(id: string): { rootId: string; relativePath: string } {
  const index = id.indexOf(ID_SEPARATOR);
  if (index < 0) throw new FileSystemSourceError("目录标识无效", "DIRECTORY_NOT_FOUND");
  return { rootId: id.slice(0, index), relativePath: id.slice(index + ID_SEPARATOR.length) };
}

async function permissionState(handle: FileSystemHandle): Promise<PermissionState> {
  if (!handle.queryPermission) return "granted";
  try {
    return await handle.queryPermission({ mode: "read" });
  } catch {
    return "prompt";
  }
}

/**
 * Ensure read permission, prompting when possible.
 *
 * `requestPermission` returns "granted" without a prompt when access is already
 * held, so this is safe to call on every read; it only needs a user gesture the
 * first time after a reload, which every browse/import click provides.
 */
async function ensureRead(handle: FileSystemHandle): Promise<void> {
  const query = await permissionState(handle);
  if (query === "granted") return;
  if (query === "denied" || !handle.requestPermission) {
    throw new FileSystemSourceError("目录访问被拒绝，请重新授权。", "DIRECTORY_CHANGED");
  }
  let granted: PermissionState;
  try {
    granted = await handle.requestPermission({ mode: "read" });
  } catch {
    // Called without an active user gesture (e.g. an automatic reload).
    throw new FileSystemSourceError("需要在点击后重新授权本地目录。", "DIRECTORY_CHANGED");
  }
  if (granted !== "granted") throw new FileSystemSourceError("目录访问未获授权。", "DIRECTORY_CHANGED");
}

async function requireRootHandle(rootId: string): Promise<StoredRoot> {
  const stored = await getRoot(rootId);
  if (!stored) throw new FileSystemSourceError("地图目录已被移除，请重新添加。", "DIRECTORY_NOT_FOUND");
  return stored;
}

/** Ensure read-write permission, prompting the first time it is needed. */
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
  } catch {
    throw new FileSystemSourceError("需要在点击后授予该目录的写入权限。", "DIRECTORY_CHANGED");
  }
  if (granted !== "granted") throw new FileSystemSourceError("该目录未获写入授权，可改用“另存为”。", "DIRECTORY_CHANGED");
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
    } else if (name.toLowerCase().endsWith(".data")) {
      const file = await (handle as FileSystemFileHandle).getFile();
      sources.push({
        sourceId: makeId(rootId, childRelative),
        name,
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

/** Read a map file's bytes for compilation. */
export async function readMapFile(sourceId: string): Promise<{ bytes: ArrayBuffer; name: string; relativePath: string }> {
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
    throw new FileSystemSourceError("地图文件不存在或已移动。", "DIRECTORY_CHANGED");
  }
  const file = await fileHandle.getFile();
  return { bytes: await file.arrayBuffer(), name: fileName.replace(/\.data$/i, ""), relativePath };
}

/**
 * Overwrite the file a map was read from.
 *
 * Roots are mounted read-only, so the first write to any of them prompts for
 * read-write access -- which is also the confirmation: the browser's own dialog
 * names the folder about to become writable, and it is far harder to click past
 * than a dialog of ours would be. A denial leaves the file untouched and is
 * reported as such, so the caller can offer "save as" instead.
 */
export async function writeMapFile(sourceId: string, bytes: Uint8Array): Promise<void> {
  const { rootId, relativePath } = parseId(sourceId);
  const stored = await requireRootHandle(rootId);
  await ensureWrite(stored.handle);
  const segments = relativePath.split("/");
  const fileName = segments.pop() as string;
  const directoryHandle = await resolveDirectory(stored.handle, segments.join("/"));
  let fileHandle: FileSystemFileHandle;
  try {
    fileHandle = await directoryHandle.getFileHandle(fileName);
  } catch {
    throw new FileSystemSourceError("地图文件不存在或已移动。", "DIRECTORY_CHANGED");
  }
  const writable = await fileHandle.createWritable();
  try {
    // A plain copy: `createWritable` rejects a view onto a shared buffer, and
    // the caller's bytes may be one.
    await writable.write(bytes.slice());
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => undefined);
    throw error;
  }
}

export interface MapRootBrowseResult {
  cancelled: boolean;
  addedDirectory: string | null;
  listing: SourceListResponse | null;
}

/** Show the folder picker, persist the chosen directory, and refresh the roots. */
export async function browseForMapRoot(): Promise<MapRootBrowseResult> {
  if (!window.showDirectoryPicker) throw new FileSystemSourceError("当前浏览器不支持本地目录访问。", "UNSUPPORTED");
  let handle: FileSystemDirectoryHandle;
  try {
    handle = await window.showDirectoryPicker({ id: "map-engine-root", mode: "read" });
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

export async function removeMapRoot(rootId: string): Promise<SourceListResponse> {
  await deleteRoot(rootId);
  return listRoots();
}

/**
 * Save bytes to a user-chosen location, falling back to a download.
 *
 * Returns whether a file was actually written: a cancelled picker is a normal
 * outcome, not an error, and a caller that reloads what it just saved must not
 * do so when nothing was saved.
 */
export async function saveMapFile(bytes: Uint8Array, suggestedName: string): Promise<boolean> {
  if (window.showSaveFilePicker) {
    let handle: FileSystemFileHandle;
    try {
      handle = await window.showSaveFilePicker({ suggestedName, types: [{ description: "UGC map", accept: { "application/octet-stream": [".data"] } }] });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return false;
      throw error;
    }
    const writable = await handle.createWritable();
    // Copy into a plain ArrayBuffer view the writer accepts without retaining the source.
    await writable.write(bytes.slice());
    await writable.close();
    return true;
  }
  const anchor = document.createElement("a");
  const url = URL.createObjectURL(new Blob([bytes.slice()], { type: "application/octet-stream" }));
  anchor.href = url;
  anchor.download = suggestedName;
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
  return true;
}
