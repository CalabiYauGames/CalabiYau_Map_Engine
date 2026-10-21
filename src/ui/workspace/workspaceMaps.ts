// 中文：工作区已打开地图的入口模型：来源类型、增删、目录修正与路径重映射。
import type { ImportedMap } from "../../api/contracts";
import { splitEntryId, type PathChange } from "../../fs/mapRoots";
import { isUnderId, remapIdThrough } from "./treeSelection";

export type WorkspaceMapOrigin =
  | { kind: "source"; sourceId: string; relativePath: string; fileKind?: "data" | "cugc" }
  /**
   * A system-picker `File` held for this page session only. It can be reopened
   * while the page stays alive, but never written back or restored after reload.
   */
  | { kind: "mobile"; sourceId: string; fileName: string; fileKind?: "data" | "cugc" }
  /**
   * An unsaved project with a preferred mounted-directory save location.
   * `projectId` was added after V0.0.2 shipped, so it remains optional for
   * persisted legacy drafts; only a validated value may be used for recovery.
   */
  | { kind: "draft"; directoryId: string | null; fileName: string; fileKind: "cugc"; projectId?: string }
  /**
   * A map added by the browser uploader that no longer exists. Kept so a
   * workspace persisted before its removal still restores; such an entry can be
   * shown and closed, but never re-imported.
   */
  | { kind: "upload"; fileName: string; fileKind?: "data" | "cugc" };

/** Resolve persisted V1 origins by extension without ever guessing `.data` is a project. */
export function workspaceOriginFileKind(origin: WorkspaceMapOrigin): "data" | "cugc" {
  if (origin.fileKind) return origin.fileKind;
  const name = origin.kind === "source" ? origin.relativePath : origin.fileName;
  return /\.cugc$/i.test(name) ? "cugc" : "data";
}

/** A bounded stable id that may scope exact-slot draft recovery, if present. */
export function workspaceDraftProjectId(origin: WorkspaceMapOrigin): string | null {
  if (origin.kind !== "draft") return null;
  const projectId = (origin as { projectId?: unknown }).projectId;
  return typeof projectId === "string"
    && projectId.length > 0
    && projectId.length <= 4_096
    && !projectId.includes("\0")
    && projectId === projectId.normalize("NFC")
    ? projectId
    : null;
}

/** The readable source id an origin has in this session, if it has one. */
export function readableSourceId(origin: WorkspaceMapOrigin): string | null {
  return origin.kind === "source" || origin.kind === "mobile" ? origin.sourceId : null;
}

/** Only mounted `.cugc` sources are project save targets; `.data` is export-only. */
export function writableSource(origin: WorkspaceMapOrigin): { sourceId: string; relativePath: string } | null {
  return origin.kind === "source" && workspaceOriginFileKind(origin) === "cugc"
    ? { sourceId: origin.sourceId, relativePath: origin.relativePath }
    : null;
}

/**
 * One map held by the workspace.
 *
 * The entry is keyed by `sceneKey` because that is what survives a reload: the
 * exported artifacts are content addressed and stay on disk, while `sourceId`
 * is only re-resolvable while the server still has the directory scanned.
 */
export interface WorkspaceMapEntry {
  map: ImportedMap;
  origin: WorkspaceMapOrigin;
  openedAt: number;
  /** The scene is no longer published in the catalog and needs a re-import. */
  unavailable?: boolean;
}

/** Add a map, or refresh one already open without disturbing the list order. */
export function upsertWorkspaceMap(
  entries: readonly WorkspaceMapEntry[],
  entry: WorkspaceMapEntry,
): WorkspaceMapEntry[] {
  const index = entries.findIndex((current) => current.map.sceneKey === entry.map.sceneKey);
  if (index < 0) return [...entries, entry];
  const next = [...entries];
  next[index] = { map: entry.map, origin: entry.origin, openedAt: entries[index].openedAt };
  return next;
}

export function closeWorkspaceMap(
  entries: readonly WorkspaceMapEntry[],
  sceneKey: string,
): WorkspaceMapEntry[] {
  return entries.filter((entry) => entry.map.sceneKey !== sceneKey);
}

/** The scene that should take over when the active map is closed. */
export function nextActiveAfterClose(
  entries: readonly WorkspaceMapEntry[],
  sceneKey: string,
): string | null {
  const index = entries.findIndex((entry) => entry.map.sceneKey === sceneKey);
  if (index < 0) return null;
  // 中文：关闭后优先激活右侧标签，没有则退回左侧。
  const neighbour = entries[index + 1] ?? entries[index - 1] ?? null;
  return neighbour?.map.sceneKey ?? null;
}

/**
 * Check a restored workspace against the published scene catalog.
 *
 * A catalog that cannot be read is not evidence of anything, so entries are
 * left alone and validated again when the user activates them.
 */
export function reconcileWithCatalog(
  entries: readonly WorkspaceMapEntry[],
  catalog: ReadonlyMap<string, ImportedMap> | null,
): WorkspaceMapEntry[] {
  if (!catalog) return [...entries];
  return entries.map((entry) => {
    const published = catalog.get(entry.map.sceneKey);
    if (!published) return entry.unavailable ? entry : { ...entry, unavailable: true };
    return { map: { ...entry.map, ...published }, origin: entry.origin, openedAt: entry.openedAt };
  });
}

/**
 * Follow open maps to their file's new name or folder.
 *
 * An entry points at its file by id, and the id is the path, so a rename in the
 * tree would otherwise leave every open map pointing at somewhere nothing is --
 * and the next 保存 writing to a file that no longer exists. Entries that were
 * already unavailable stay so: a path that has been renamed is still a path
 * this session could not read.
 */
export function remapWorkspacePaths(
  entries: readonly WorkspaceMapEntry[],
  changes: readonly PathChange[],
): WorkspaceMapEntry[] {
  if (!changes.length) return [...entries];
  return entries.map((entry) => {
    if (entry.origin.kind !== "source") return entry;
    const sourceId = remapIdThrough(entry.origin.sourceId, changes);
    if (sourceId === entry.origin.sourceId) return entry;
    return {
      ...entry,
      origin: {
        kind: "source",
        sourceId,
        relativePath: splitEntryId(sourceId).relativePath,
        fileKind: workspaceOriginFileKind(entry.origin),
      },
    };
  });
}

/** Flag the open maps whose files have just been deleted, folders included. */
export function markWorkspaceMissing(
  entries: readonly WorkspaceMapEntry[],
  removedIds: readonly string[],
): WorkspaceMapEntry[] {
  if (!removedIds.length) return [...entries];
  return entries.map((entry) => {
    if (entry.origin.kind !== "source" || entry.unavailable) return entry;
    const gone = removedIds.some((removed) => isUnderId((entry.origin as { sourceId: string }).sourceId, removed));
    return gone ? { ...entry, unavailable: true } : entry;
  });
}
