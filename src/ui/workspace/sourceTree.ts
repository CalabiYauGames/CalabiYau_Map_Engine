import type { MapSource, SourceDirectory, SourceListing, SourceRoot } from "../../api/contracts";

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
