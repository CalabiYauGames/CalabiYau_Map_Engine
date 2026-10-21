// 中文：文件树选择与拖放规则：单击/Ctrl/Shift 选择、刷新后剪枝、重命名重映射。
import type { MapSource, SourceDirectory, SourceRoot } from "../../api/contracts";
import type { EntryKind } from "../../fs/entryNames";
import type { EntryRef, PathChange } from "../../fs/mapRoots";
import { directoryKey, rootPathKey, type TreeChildren } from "./sourceTree";

/**
 * One row of the map tree, as the file commands need to see it.
 *
 * The listings hand out two shapes -- `SourceDirectory` and `MapSource` -- and
 * every command here (rename, delete, drag) treats them the same way, so they
 * are flattened into one. `id` is the live id from the listing rather than the
 * tree's own path key: it is what the filesystem layer takes, and selection is
 * transient, so it never has to survive a reload the way an unfolded path does.
 */
export interface TreeNodeRef {
  kind: EntryKind;
  /** `directoryId` for a folder, `sourceId` for a map. */
  id: string;
  name: string;
  rootId: string;
  relativePath: string;
  /** The folder that holds it; null for a mounted root, which has no parent. */
  parentDirectoryId: string | null;
  isRoot: boolean;
}

export interface TreeSelection {
  ids: string[];
  /** Where a shift-click measures from. */
  anchorId: string | null;
}

export const EMPTY_SELECTION: TreeSelection = { ids: [], anchorId: null };

export function nodeForRoot(root: SourceRoot): TreeNodeRef {
  return {
    kind: "directory",
    id: root.directoryId as string,
    name: root.name,
    rootId: root.rootId,
    relativePath: "",
    parentDirectoryId: null,
    isRoot: true,
  };
}

export function nodeForDirectory(directory: SourceDirectory): TreeNodeRef {
  return {
    kind: "directory",
    id: directory.directoryId,
    name: directory.name,
    rootId: directory.rootId,
    relativePath: directory.relativePath,
    parentDirectoryId: directory.parentDirectoryId,
    isRoot: false,
  };
}

export function nodeForSource(source: MapSource, rootId: string, parentDirectoryId: string): TreeNodeRef {
  return {
    kind: "file",
    id: source.sourceId,
    name: source.name,
    rootId,
    relativePath: source.relativePath ?? source.name,
    parentDirectoryId,
    isRoot: false,
  };
}

export function toEntryRef(node: TreeNodeRef): EntryRef {
  return { kind: node.kind, id: node.id };
}

/**
 * Every row currently on screen, top to bottom.
 *
 * Shift-click needs the order the rows are drawn in, and so does "select the
 * next thing after what was deleted", so the walk that produces it is shared
 * with nothing -- it is cheap, and duplicating the panel's own render order
 * anywhere else is how the two drift apart.
 */
export function flattenTree(
  roots: readonly SourceRoot[],
  childrenOf: (pathKey: string) => TreeChildren | undefined,
  expandedPaths: readonly string[],
): TreeNodeRef[] {
  const expanded = new Set(expandedPaths);
  const rows: TreeNodeRef[] = [];

  function walk(pathKey: string, rootId: string, directoryId: string): void {
    if (!expanded.has(pathKey)) return;
    const children = childrenOf(pathKey);
    if (!children) return;
    for (const child of children.directories) {
      rows.push(nodeForDirectory(child));
      walk(directoryKey(child), rootId, child.directoryId);
    }
    for (const source of children.sources) rows.push(nodeForSource(source, rootId, directoryId));
  }

  for (const root of roots) {
    if (!root.available || !root.directoryId) continue;
    rows.push(nodeForRoot(root));
    walk(rootPathKey(root), root.rootId, root.directoryId);
  }
  return rows;
}

/**
 * What a click does to the selection.
 *
 * The three behaviours every file tree has: plain replaces, Ctrl toggles one,
 * Shift takes the run between the anchor and here. The anchor follows the last
 * plain or Ctrl click, so a shift-click can be adjusted by shift-clicking again
 * without the range creeping.
 */
export function applySelectionClick(
  selection: TreeSelection,
  order: readonly string[],
  id: string,
  modifiers: { ctrl?: boolean; shift?: boolean },
): TreeSelection {
  if (modifiers.shift && selection.anchorId) {
    // 中文：Shift 从锚点取连续区间，锚点不随区间点击移动。
    const from = order.indexOf(selection.anchorId);
    const to = order.indexOf(id);
    if (from >= 0 && to >= 0) {
      const [start, end] = from <= to ? [from, to] : [to, from];
      return { ids: order.slice(start, end + 1), anchorId: selection.anchorId };
    }
  }
  if (modifiers.ctrl) {
    const held = selection.ids.includes(id);
    return { ids: held ? selection.ids.filter((current) => current !== id) : [...selection.ids, id], anchorId: id };
  }
  return { ids: [id], anchorId: id };
}

/** Drop whatever the last refresh no longer shows, so commands cannot aim at it. */
export function pruneSelection(selection: TreeSelection, visibleIds: readonly string[]): TreeSelection {
  const visible = new Set(visibleIds);
  const ids = selection.ids.filter((id) => visible.has(id));
  if (ids.length === selection.ids.length) return selection;
  return { ids, anchorId: selection.anchorId && visible.has(selection.anchorId) ? selection.anchorId : null };
}

/** Whether `id` is that entry or something inside it; ids carry the path. */
export function isUnderId(id: string, ancestorId: string): boolean {
  return id === ancestorId || id.startsWith(`${ancestorId}/`);
}

/** `id` after one rename or move, unchanged when the change does not cover it. */
export function remapId(id: string, change: PathChange): string {
  if (!isUnderId(id, change.from)) return id;
  return `${change.to}${id.slice(change.from.length)}`;
}

export function remapIdThrough(id: string, changes: readonly PathChange[]): string {
  return changes.reduce((current, change) => remapId(current, change), id);
}

/**
 * Whether these rows can be dropped into that folder.
 *
 * Four refusals, and the last is the one that matters: dropping a selection
 * back where it already lives is not an error worth a message, it is simply
 * nothing, so the tree should not offer it as a target at all.
 */
export function canDropInto(refs: readonly TreeNodeRef[], target: TreeNodeRef | null): boolean {
  if (!refs.length || !target || target.kind !== "directory") return false;
  if (refs.some((ref) => ref.id === target.id)) return false;
  if (refs.some((ref) => ref.kind === "directory" && isUnderId(target.id, ref.id))) return false;
  return refs.some((ref) => ref.parentDirectoryId !== target.id);
}

/**
 * Where a new folder or a new map should be written.
 *
 * The selected folder, the folder holding the selected map, or -- with nothing
 * selected -- the root the tree opened with. Nothing is created outside a
 * mounted root, so a null here means the command is unavailable rather than
 * that it should pick somewhere.
 */
export function newEntryTarget(
  selected: readonly TreeNodeRef[],
  fallbackDirectoryId: string | null,
): string | null {
  const last = selected[selected.length - 1];
  if (last?.kind === "directory") return last.id;
  if (last?.parentDirectoryId) return last.parentDirectoryId;
  return fallbackDirectoryId;
}
