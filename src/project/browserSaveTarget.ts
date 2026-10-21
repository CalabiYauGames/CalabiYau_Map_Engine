// 中文：把浏览器文件系统适配为 SaveCoordinator 的 .cugc 保存目标。
import type { MapSource } from "../api/contracts";
import {
  createMapFile,
  parentDirectoryId,
  readMapFile,
  saveMapFile,
  splitEntryId,
  writeMapFile,
} from "../fs/mapRoots";
import type { SaveTarget, SaveTargetSnapshot } from "./saveCoordinator";

export interface BrowserSaveTargetDependencies {
  readonly readMapFile: typeof readMapFile;
  readonly writeMapFile: typeof writeMapFile;
  readonly createMapFile: typeof createMapFile;
  readonly saveMapFile: typeof saveMapFile;
}

const DEFAULT_DEPENDENCIES: BrowserSaveTargetDependencies = Object.freeze({
  readMapFile,
  writeMapFile,
  createMapFile,
  saveMapFile,
});

function copiedBytes(bytes: Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
  return bytes instanceof Uint8Array
    ? Uint8Array.from(bytes)
    : Uint8Array.from(new Uint8Array(bytes));
}

// 中文：将任意文件名归一为 .cugc 叶子名，拒绝路径分隔符。
/**
 * Produce a leaf filename for a CUGC project, never a path.
 * Existing `.data` suggestions are migrated; other names gain `.cugc`.
 */
export function cugcFileName(fileName: string): string {
  const trimmed = fileName.trim();
  if (
    trimmed.length === 0
    || trimmed === "."
    || trimmed === ".."
    || trimmed.includes("/")
    || trimmed.includes("\\")
    || trimmed.includes("\0")
  ) {
    throw new TypeError("A CUGC save target requires a safe leaf filename.");
  }
  if (/\.(?:cugc|data)$/i.test(trimmed)) {
    const base = trimmed.slice(0, -5);
    if (base.length === 0) throw new TypeError("A CUGC filename requires a project name.");
    return `${base}.cugc`;
  }
  return `${trimmed}.cugc`;
}

function requireExistingCugcSource(sourceId: string): void {
  if (!sourceId || !/\.cugc$/i.test(sourceId)) {
    throw new TypeError("An existing CUGC save target requires a .cugc sourceId.");
  }
}

function directoryIdentity(directoryId: string, fileName: string): string {
  return `cugc-directory:${JSON.stringify([directoryId, fileName])}`;
}

function existingIdentity(sourceId: string): string {
  const { relativePath } = splitEntryId(sourceId);
  const fileName = relativePath.slice(relativePath.lastIndexOf("/") + 1);
  return directoryIdentity(parentDirectoryId(sourceId), cugcFileName(fileName));
}

async function readSnapshot(
  sourceId: string,
  identity: string,
  dependencies: BrowserSaveTargetDependencies,
): Promise<SaveTargetSnapshot> {
  const loaded = await dependencies.readMapFile(sourceId);
  return Object.freeze({
    identity,
    bytes: copiedBytes(loaded.bytes),
    // mapRoots intentionally does not promise filesystem mtime on reads.
    lastModifiedHint: null,
  });
}

// 中文：适配已打开的 .cugc 文件，以字节加内容指纹标识目标。
/** Adapt an already-opened writable CUGC directory source to SaveCoordinator. */
export function existingCugcSaveTarget(
  sourceId: string,
  dependencies: BrowserSaveTargetDependencies = DEFAULT_DEPENDENCIES,
): SaveTarget {
  requireExistingCugcSource(sourceId);
  const identity = existingIdentity(sourceId);
  return Object.freeze({
    kind: "main" as const,
    identity,
    read: () => readSnapshot(sourceId, identity, dependencies),
    write: async (bytes: Uint8Array) => {
      await dependencies.writeMapFile(sourceId, copiedBytes(bytes));
    },
  });
}

export interface NewDirectoryCugcSaveTarget extends SaveTarget {
  readonly kind: "main";
  readonly directoryId: string;
  readonly fileName: string;
  /** Becomes non-null only after createMapFile completed successfully. */
  createdSource(): MapSource | null;
}

function copiedSource(source: MapSource): MapSource {
  return Object.freeze({ ...source });
}

// 中文：首次写入前为占位目标预留文件名；内部写队列避免并发重复创建。
/**
 * A stable logical target for a file that does not exist yet.
 *
 * The first read is `null`, the first write reserves the name with
 * `createMapFile`, and all later reads/writes use the returned sourceId.  A
 * private write queue prevents concurrent callers from attempting a second
 * create for the same placeholder.
 */
export function newDirectoryCugcSaveTarget(
  directoryId: string,
  suggestedFileName: string,
  dependencies: BrowserSaveTargetDependencies = DEFAULT_DEPENDENCIES,
): NewDirectoryCugcSaveTarget {
  if (!directoryId) throw new TypeError("A directoryId is required for a new CUGC save target.");
  const fileName = cugcFileName(suggestedFileName);
  const identity = directoryIdentity(directoryId, fileName);
  let source: MapSource | null = null;
  let writeTail: Promise<void> = Promise.resolve();

  const target: NewDirectoryCugcSaveTarget = {
    kind: "main",
    identity,
    directoryId,
    fileName,
    createdSource: () => source === null ? null : copiedSource(source),
    read: async () => source === null
      ? null
      : readSnapshot(source.sourceId, identity, dependencies),
    write: (bytes: Uint8Array) => {
      const owned = copiedBytes(bytes);
      const write = writeTail.catch(() => undefined).then(async () => {
        if (source === null) {
          const created = await dependencies.createMapFile(directoryId, fileName, owned);
          if (!created.sourceId || !/\.cugc$/i.test(created.name || created.sourceId)) {
            throw new Error("createMapFile returned an invalid CUGC source.");
          }
          source = copiedSource(created);
          return;
        }
        await dependencies.writeMapFile(source.sourceId, owned);
      });
      writeTail = write;
      return write;
    },
  };
  return Object.freeze(target);
}

// 中文：触发另存为/下载；返回的布尔值不代表保存已确认。
/** Trigger the `.cugc` save picker/download; its boolean never acknowledges a save. */
export async function saveCugcCopy(
  bytes: Uint8Array,
  suggestedFileName: string,
  dependencies: BrowserSaveTargetDependencies = DEFAULT_DEPENDENCIES,
): Promise<boolean> {
  return dependencies.saveMapFile(copiedBytes(bytes), cugcFileName(suggestedFileName));
}

/** Callback shape accepted directly by `SaveCoordinator.downloadCopy`. */
export function cugcDownload(
  suggestedFileName: string,
  dependencies: BrowserSaveTargetDependencies = DEFAULT_DEPENDENCIES,
): (bytes: Uint8Array) => Promise<void> {
  const fileName = cugcFileName(suggestedFileName);
  return async (bytes: Uint8Array) => {
    // Cancellation and an anchor click both leave SaveCoordinator Dirty; the
    // download path intentionally has no acknowledgement channel.
    const saved = await dependencies.saveMapFile(copiedBytes(bytes), fileName);
    if (!saved) throw new DOMException("Save cancelled", "AbortError");
  };
}
