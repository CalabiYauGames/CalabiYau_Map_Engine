// 中文：文件树的路径键与排序工具：键跨刷新稳定，重命名后同步重映射。
import type { MapSource, SourceDirectory, SourceListing, SourceRoot } from "../../api/contracts";
import { splitEntryId } from "../../fs/mapRoots";

/**
 * Directory identity that survives a reload.
 *
 * `directoryId` is issued per server process, so it cannot be persisted. Root
 * IDs are derived from the normalised root path and relative paths are stable,
 * so the pair addresses a directory across restarts and is remapped to the
 * live `directoryId` as each level of the tree arrives. The separator is
 * invalid in a Windows path, and root IDs are fixed-length hashes, so the two
 * halves can never collide.
 */
const SEPARATOR = "|";

export function directoryPathKey(rootId: string, relativePath: string): string {
  return `${rootId}${SEPARATOR}${relativePath}`;
}

export function rootPathKey(root: Pick<SourceRoot, "rootId">): string {
  return directoryPathKey(root.rootId, "");
}

export function directoryKey(directory: Pick<SourceDirectory, "rootId" | "relativePath">): string {
  return directoryPathKey(directory.rootId, directory.relativePath);
}

function byName(left: { name: string }, right: { name: string }): number {
  return left.name.localeCompare(right.name, "zh-CN", { numeric: true, sensitivity: "base" });
}

export function sortDirectories(items: readonly SourceDirectory[]): SourceDirectory[] {
  return [...items].sort(byName);
}

/** Newest first, matching the open dialog's map table. */
export function sortSources(items: readonly MapSource[]): MapSource[] {
  return [...items].sort((left, right) => Date.parse(right.modifiedAt) - Date.parse(left.modifiedAt));
}

export function sortRoots(items: readonly SourceRoot[]): SourceRoot[] {
  return [...items].sort((left, right) => Number(right.isDefault) - Number(left.isDefault) || byName(left, right));
}

export interface TreeChildren {
  directories: SourceDirectory[];
  sources: MapSource[];
}

export function mergeChildren(listing: Pick<SourceListing, "directories" | "sources">): TreeChildren {
  return { directories: sortDirectories(listing.directories), sources: sortSources(listing.sources) };
}

/** Children that were expanded before the reload and must be fetched again. */
export function autoExpandTargets(
  directories: readonly SourceDirectory[],
  expandedPaths: readonly string[],
): SourceDirectory[] {
  const wanted = new Set(expandedPaths);
  return directories.filter((directory) => wanted.has(directoryKey(directory)));
}

export function toggleExpandedPaths(
  expandedPaths: readonly string[],
  pathKey: string,
  expanded: boolean,
): string[] {
  const without = expandedPaths.filter((current) => current !== pathKey);
  return expanded ? [...without, pathKey] : without;
}

/** The tree's own key for an id the filesystem layer hands out. */
export function pathKeyForEntryId(id: string): string {
  const { rootId, relativePath } = splitEntryId(id);
  return directoryPathKey(rootId, relativePath);
}

/**
 * Carry unfolded state across a rename or a move.
 *
 * The keys hold the path, so a renamed folder would otherwise fold itself and
 * everything under it the moment it was renamed -- and leave a key behind that
 * never matches anything again.
 */
export function remapExpandedPaths(
  expandedPaths: readonly string[],
  fromKey: string,
  toKey: string,
): string[] {
  if (fromKey === toKey) return [...expandedPaths];
  const moved = expandedPaths.map((path) => {
    if (path === fromKey) return toKey;
    return path.startsWith(`${fromKey}/`) ? `${toKey}${path.slice(fromKey.length)}` : path;
  });
  // A move can land a folder where a key for that path already existed.
  // 中文：移动可能使目标路径已存在同名键，这里去重。
  return [...new Set(moved)];
}
