// 中文：工作区侧栏：已打开地图列表 + 本地文件树（新建/重命名/移动/删除）。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Copy,
  FileBox,
  FileInput,
  FilePlus2,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Ellipsis,
  Map as MapIcon,
  PackageOpen,
  Pencil,
  RefreshCw,
  Scissors,
  Trash2,
} from "lucide-react";
import { listMapDirectory, listMaps } from "../api/listMaps";
import { isAbortError, messageFor } from "../api/errorMessage";
import type { MapSource, SourceRoot } from "../api/contracts";
import {
  authoringFileKind,
  entryNameError,
  splitFileName,
  withMapExtension,
  withPrefabPackageExtension,
  withProjectExtension,
  type AuthoringFileKind,
} from "../fs/entryNames";
import {
  createDirectory,
  deleteEntries,
  duplicateMapFile,
  FileSystemSourceError,
  renameEntry,
  transferEntries,
  type PathChange,
} from "../fs/mapRoots";
import { askConfirm } from "../state/confirmStore";
import { shortcutLabel, shortcutMatches, useShortcutStore } from "../state/shortcutStore";
import { PanelResizer } from "./PanelResizer";
import { useInputInterfaceMode } from "./inputInterface";
import { useMapFileAccessMode } from "./mapFileAccessMode";
import { requiresRootRefresh } from "./sourceBrowser";
import { NameDialog } from "./workspace/NameDialog";
import { TreeContextMenu, type TreeMenuItem } from "./workspace/TreeContextMenu";
import {
  autoExpandTargets,
  directoryKey,
  mergeChildren,
  pathKeyForEntryId,
  rootPathKey,
  sortRoots,
  type TreeChildren,
} from "./workspace/sourceTree";
import {
  applySelectionClick,
  canDropInto,
  EMPTY_SELECTION,
  flattenTree,
  isUnderId,
  newEntryTarget,
  nodeForRoot,
  pruneSelection,
  toEntryRef,
  type TreeNodeRef,
  type TreeSelection,
} from "./workspace/treeSelection";
import type { WorkspaceMapEntry } from "./workspace/workspaceMaps";

interface WorkspacePanelProps {
  entries: WorkspaceMapEntry[];
  activeSceneKey: string | null;
  expandedPaths: string[];
  width: number;
  busy: boolean;
  /** Bumped when a map root is added, so the tree picks the new root up. */
  rootsRevision: number;
  onToggleExpanded(pathKey: string, expanded: boolean): void;
  onWidthChange(width: number): void;
  onActivate(entry: WorkspaceMapEntry): void;
  onClose(entry: WorkspaceMapEntry): void;
  onImportSource(source: MapSource): void;
  /** Open a listed `.ugcp` package as an isolated draft that can save back to its source. */
  onPreviewPrefabPackage(source: MapSource): void;
  /** Import a listed `.ugcp` package into the active authoring project. */
  onImportPrefabPackage?(source: MapSource): void;
  onOpenDialog(): void;
  onError(message: string): void;
  /** Files that have just been renamed or moved, so open maps can follow them. */
  onPathsChanged(changes: readonly PathChange[]): void;
  /** Files that have just been deleted, folders included. */
  onPathsRemoved(removedIds: readonly string[]): void;
  /** Open the shared location-first creation flow with this directory preselected. */
  onCreateProject?(directoryId: string): void;
  /** @deprecated Compatibility-only prop; new-project creation no longer writes `.data`. */
  onOpenProject?(source: MapSource): void;
}

interface TreeNode extends TreeChildren {
  status: "loading" | "loaded" | "error";
}

interface TreeView {
  nodes: ReadonlyMap<string, TreeNode>;
  expandedPaths: readonly string[];
  selected: ReadonlySet<string>;
  /** Entries on the clipboard for a move, drawn faded until it is pasted. */
  cut: ReadonlySet<string>;
  dropTargetId: string | null;
  openMenuId: string | null;
  onToggle(pathKey: string, directoryId: string): void;
  onSelect(node: TreeNodeRef, event: React.MouseEvent): void;
  onOpen(node: TreeNodeRef): void;
  onMenu(node: TreeNodeRef, event: React.MouseEvent): void;
  onMore(node: TreeNodeRef, event: React.MouseEvent<HTMLButtonElement>): void;
  onDragStart(node: TreeNodeRef, event: React.DragEvent): void;
  onDragOver(node: TreeNodeRef, event: React.DragEvent): void;
  onDragLeave(node: TreeNodeRef): void;
  onDrop(node: TreeNodeRef, event: React.DragEvent): void;
  onDragEnd(): void;
}

/** Which one-field dialog is up, and what it will act on. */
type DialogState =
  | { kind: "new-folder"; directoryId: string }
  | { kind: "rename"; node: TreeNodeRef };

const EMPTY_NODE: TreeNode = { status: "loading", directories: [], sources: [] };

function indent(depth: number): React.CSSProperties {
  return { paddingLeft: 10 + depth * 13 };
}

interface FilePresentation {
  kind: AuthoringFileKind;
  iconName: "file-box" | "map" | "package-open";
  typeLabel: string;
  actionLabel: string;
  icon: React.ReactNode;
}

function filePresentation(name: string, size = 15): FilePresentation {
  const kind = authoringFileKind(name) ?? "data";
  if (kind === "project") {
    return { kind, iconName: "file-box", typeLabel: "CUGC 项目", actionLabel: "打开项目", icon: <FileBox size={size} /> };
  }
  if (kind === "prefab-package") {
    return { kind, iconName: "package-open", typeLabel: "UGCP 预制件包", actionLabel: "独立预览与编辑", icon: <PackageOpen size={size} /> };
  }
  return { kind, iconName: "map", typeLabel: "DATA 地图", actionLabel: "打开地图", icon: <MapIcon size={size} /> };
}

function fileRenameHint(name: string): string {
  const kind = authoringFileKind(name);
  if (kind === "project") return "项目按文件名显示，请保留 .cugc 扩展名。";
  if (kind === "prefab-package") return "预制件包按文件名显示，请保留 .ugcp 扩展名。";
  return "游戏按文件名显示地图，请保留 .data 扩展名。";
}

/**
 * What went wrong, in words.
 *
 * `messageFor` prefixes an error's code, which is right for an API fault nobody
 * can act on without it and wrong for these: "「地图.data」已存在" is the whole
 * message, and "NAME_TAKEN: " in front of it is noise.
 */
function reasonFor(error: unknown): string {
  return error instanceof FileSystemSourceError ? error.message : messageFor(error);
}

/** The row's own classes: what it is, and what is being done to it. */
function rowClasses(node: TreeNodeRef, tree: TreeView, extra: string): string {
  return [
    "tree-row",
    extra,
    tree.selected.has(node.id) ? "is-selected" : "",
    tree.cut.has(node.id) ? "is-cut" : "",
    tree.dropTargetId === node.id ? "is-drop-target" : "",
  ].filter(Boolean).join(" ");
}

/** The handlers every row shares: selection, the menu, and dragging. */
function rowHandlers(node: TreeNodeRef, tree: TreeView) {
  return {
    draggable: !node.isRoot,
    onClick: (event: React.MouseEvent) => tree.onSelect(node, event),
    onDoubleClick: () => tree.onOpen(node),
    onContextMenu: (event: React.MouseEvent) => tree.onMenu(node, event),
    onDragStart: (event: React.DragEvent) => tree.onDragStart(node, event),
    onDragOver: (event: React.DragEvent) => tree.onDragOver(node, event),
    onDragLeave: () => tree.onDragLeave(node),
    onDrop: (event: React.DragEvent) => tree.onDrop(node, event),
    onDragEnd: () => tree.onDragEnd(),
  };
}

/** A native button makes the row's file commands reachable without a right click. */
function RowMoreButton({ node, tree }: { node: TreeNodeRef; tree: TreeView }) {
  return <button
    className="tree-row-more"
    type="button"
    title="更多操作"
    aria-label={`更多操作：${node.name}`}
    aria-haspopup="menu"
    aria-expanded={tree.openMenuId === node.id}
    onClick={(event) => tree.onMore(node, event)}
    onContextMenu={(event) => tree.onMenu(node, event)}
  ><Ellipsis size={16} /></button>;
}

function DirectoryBranch({ node, detail, depth, tree }: {
  node: TreeNodeRef;
  detail?: string;
  depth: number;
  tree: TreeView;
}) {
  const pathKey = pathKeyForEntryId(node.id);
  const expanded = tree.expandedPaths.includes(pathKey);
  const treeNode = tree.nodes.get(pathKey);
  const empty = treeNode?.status === "loaded" && treeNode.directories.length === 0 && treeNode.sources.length === 0;
  return <li className="tree-item" role="treeitem" aria-expanded={expanded} aria-selected={tree.selected.has(node.id)}>
    <div className="tree-row-wrap">
      <button
        className={rowClasses(node, tree, "")}
        type="button"
        style={indent(depth)}
        title={detail ?? node.name}
        {...rowHandlers(node, tree)}
      >
        <span className="tree-twisty" aria-hidden="true">{expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</span>
        <span className="tree-icon" aria-hidden="true">{node.isRoot ? <HardDrive size={14} /> : expanded ? <FolderOpen size={14} /> : <Folder size={14} />}</span>
        <span className="tree-label">{node.name}</span>
      </button>
      <RowMoreButton node={node} tree={tree} />
    </div>
    {expanded ? <ul className="tree-group" role="group">
      {treeNode?.status === "loading" ? <li className="tree-hint" style={indent(depth + 1)}>正在读取...</li> : null}
      {treeNode?.status === "error" ? <li className="tree-hint is-error" style={indent(depth + 1)}>目录读取失败</li> : null}
      {empty ? <li className="tree-hint" style={indent(depth + 1)}>空目录</li> : null}
      {treeNode?.directories.map((child) => <DirectoryBranch
        key={child.directoryId}
        node={{
          kind: "directory",
          id: child.directoryId,
          name: child.name,
          rootId: child.rootId,
          relativePath: child.relativePath,
          parentDirectoryId: child.parentDirectoryId,
          isRoot: false,
        }}
        detail={child.relativePath || child.name}
        depth={depth + 1}
        tree={tree}
      />)}
      {treeNode?.sources.map((source) => {
        const presentation = filePresentation(source.name);
        const leaf: TreeNodeRef = {
          kind: "file",
          id: source.sourceId,
          name: source.name,
          rootId: node.rootId,
          relativePath: source.relativePath ?? source.name,
          parentDirectoryId: node.id,
          isRoot: false,
        };
        return <li className="tree-item" role="treeitem" aria-selected={tree.selected.has(leaf.id)} key={source.sourceId}>
          <div className="tree-row-wrap">
            <button
              className={rowClasses(leaf, tree, `tree-row--file tree-row--${presentation.kind}`)}
              type="button"
              style={indent(depth + 1)}
              title={`${source.relativePath ?? source.name} · ${presentation.typeLabel}（双击${presentation.actionLabel}）`}
              {...rowHandlers(leaf, tree)}
            >
              <span className="tree-twisty" aria-hidden="true" />
              <span
                className={`tree-icon tree-file-icon is-${presentation.kind}`}
                data-file-kind={presentation.kind}
                data-file-icon={presentation.iconName}
                aria-hidden="true"
              >{presentation.icon}</span>
              <span className="tree-label">{source.name}</span>
            </button>
            <RowMoreButton node={leaf} tree={tree} />
          </div>
        </li>;
      })}
    </ul> : null}
  </li>;
}

/**
 * The workspace bar.
 *
 * Opened maps come from persisted state and reactivate straight from their
 * published artifacts, so switching costs no server work. The directory tree
 * below fetches one level at a time through the same endpoints the open dialog
 * uses, and keeps its fetched nodes in component state because the server hands
 * out a new `directoryId` for every process.
 *
 * The tree is also where map files are managed -- created, renamed, moved,
 * duplicated and deleted -- because it is the only place that shows where they
 * actually live. A click selects rather than opens, the way a file manager
 * does: opening a map compiles tens of megabytes, which is not what someone
 * reaching for the third file in a row of five is asking for. Double-click
 * opens; the commands act on the selection.
 */
export function WorkspacePanel(props: WorkspacePanelProps) {
  const {
    busy,
    expandedPaths,
    onCreateProject,
    onError,
    onImportPrefabPackage,
    onImportSource,
    onPreviewPrefabPackage,
    onPathsChanged,
    onPathsRemoved,
    onToggleExpanded,
    onWidthChange,
  } = props;
  const shortcutBindings = useShortcutStore((state) => state.bindings);
  const inputMode = useInputInterfaceMode();
  const fileAccessMode = useMapFileAccessMode();
  const [roots, setRoots] = useState<SourceRoot[] | null>(null);
  const [nodes, setNodes] = useState<ReadonlyMap<string, TreeNode>>(() => new Map());
  const [selection, setSelection] = useState<TreeSelection>(EMPTY_SELECTION);
  const [menu, setMenu] = useState<{ x: number; y: number; nodeId: string; returnFocusTo: HTMLElement } | null>(null);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [clipboard, setClipboard] = useState<{ mode: "cut" | "copy"; refs: TreeNodeRef[] } | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);
  /** True while a filesystem command is running, so a second cannot start. */
  const [working, setWorking] = useState(false);
  const panelRef = useRef<HTMLElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const expandedRef = useRef(expandedPaths);
  expandedRef.current = expandedPaths;
  /**
   * What is being dragged.
   *
   * On a ref rather than in `dataTransfer`, which is write-only until the drop:
   * `dragover` has to know whether these rows may land here to say so, and it
   * cannot read what it is carrying.
   */
  const dragRef = useRef<TreeNodeRef[]>([]);

  const loadDirectory = useCallback(async (pathKey: string, directoryId: string): Promise<void> => {
    const abort = abortRef.current;
    if (!abort) return;
    setNodes((current) => {
      const next = new Map(current);
      const existing = current.get(pathKey) ?? EMPTY_NODE;
      next.set(pathKey, { ...existing, status: "loading" });
      return next;
    });
    try {
      const listing = await listMapDirectory(directoryId, abort.signal);
      if (abort.signal.aborted) return;
      const children = mergeChildren(listing);
      setNodes((current) => new Map(current).set(pathKey, { status: "loaded", ...children }));
      await Promise.all(autoExpandTargets(children.directories, expandedRef.current)
        .map((child) => loadDirectory(directoryKey(child), child.directoryId)));
    } catch (caught) {
      if (abort.signal.aborted || isAbortError(caught)) return;
      setNodes((current) => new Map(current).set(pathKey, { status: "error", directories: [], sources: [] }));
      onError(requiresRootRefresh(caught) ? "目录内容已更新，请刷新工作区。" : messageFor(caught));
    }
  }, [onError]);

  const loadRoots = useCallback(async (): Promise<void> => {
    abortRef.current?.abort();
    const abort = new AbortController();
    abortRef.current = abort;
    setNodes(new Map());
    try {
      const listing = await listMaps(abort.signal);
      if (abort.signal.aborted) return;
      const sorted = sortRoots(listing.roots);
      setRoots(sorted);
      const browsable = sorted.filter((root) => root.available && root.directoryId);
      // A first-run workspace has nothing unfolded; open the default root so the
      // panel is useful before the user has expanded anything.
      // 中文：首次使用时自动展开默认根目录，避免面板空着。
      if (expandedRef.current.length === 0 && browsable[0]) onToggleExpanded(rootPathKey(browsable[0]), true);
      const wanted = expandedRef.current.length === 0 ? browsable.slice(0, 1) : browsable.filter((root) => expandedRef.current.includes(rootPathKey(root)));
      await Promise.all(wanted.map((root) => loadDirectory(rootPathKey(root), root.directoryId as string)));
    } catch (caught) {
      if (abort.signal.aborted || isAbortError(caught)) return;
      setRoots([]);
      onError(messageFor(caught));
    }
  }, [loadDirectory, onError, onToggleExpanded]);

  useEffect(() => {
    if (fileAccessMode === "picker") {
      abortRef.current?.abort();
      setRoots([]);
      setNodes(new Map());
      return;
    }
    void loadRoots();
    return () => abortRef.current?.abort();
  }, [fileAccessMode, loadRoots, props.rootsRevision]);

  const toggleDirectory = useCallback((pathKey: string, directoryId: string) => {
    const expanded = expandedRef.current.includes(pathKey);
    onToggleExpanded(pathKey, !expanded);
    if (!expanded) void loadDirectory(pathKey, directoryId);
  }, [loadDirectory, onToggleExpanded]);

  /* ------------------------------------------------------------------ *
   * What is on screen, and what is selected
   * ------------------------------------------------------------------ */

  const rows = useMemo(
    () => flattenTree(roots ?? [], (pathKey) => nodes.get(pathKey), expandedPaths),
    [expandedPaths, nodes, roots],
  );
  const order = useMemo(() => rows.map((row) => row.id), [rows]);
  const rowById = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);
  /** Every map file the tree has read, so a row can be opened as the source it is. */
  const sourceById = useMemo(() => {
    const map = new Map<string, MapSource>();
    for (const node of nodes.values()) for (const source of node.sources) map.set(source.sourceId, source);
    return map;
  }, [nodes]);
  const selectedNodes = useMemo(
    () => selection.ids.map((id) => rowById.get(id)).filter((node): node is TreeNodeRef => node !== undefined),
    [rowById, selection],
  );
  const defaultDirectoryId = useMemo(
    () => roots?.find((root) => root.available && root.directoryId)?.directoryId ?? null,
    [roots],
  );
  const commandTarget = useMemo(
    () => newEntryTarget(selectedNodes, defaultDirectoryId),
    [defaultDirectoryId, selectedNodes],
  );

  // Rows that have gone -- deleted, or inside a folder that was collapsed --
  // must not stay selected: every command reads the selection, and one aimed at
  // something no longer on screen is aimed at nothing.
  useEffect(() => { setSelection((current) => pruneSelection(current, order)); }, [order]);

  /* ------------------------------------------------------------------ *
   * File commands
   * ------------------------------------------------------------------ */

  /** Re-read the folders a command touched, ignoring ones never opened. */
  const refreshDirectories = useCallback(async (directoryIds: readonly (string | null)[]): Promise<void> => {
    const seen = new Set<string>();
    for (const directoryId of directoryIds) {
      if (!directoryId || seen.has(directoryId)) continue;
      seen.add(directoryId);
      await loadDirectory(pathKeyForEntryId(directoryId), directoryId);
    }
  }, [loadDirectory]);

  /**
   * Run one filesystem command; false when it failed and was reported.
   *
   * Serialised on `working` because these are not independent: two renames of
   * the same folder, or a delete racing the refresh that follows a move, would
   * each be reading a tree the other has already changed.
   */
  const run = useCallback(async (label: string, action: () => Promise<void>): Promise<boolean> => {
    setWorking(true);
    try {
      await action();
      return true;
    } catch (caught) {
      if (!isAbortError(caught)) onError(`${label}失败：${reasonFor(caught)}`);
      return false;
    } finally {
      setWorking(false);
    }
  }, [onError]);

  const openNode = useCallback((node: TreeNodeRef) => {
    if (node.kind !== "file" || busy) return;
    const source = sourceById.get(node.id);
    if (!source) return;
    if (authoringFileKind(source.name) === "prefab-package") {
      onPreviewPrefabPackage(source);
      return;
    }
    onImportSource(source);
  }, [busy, onImportSource, onPreviewPrefabPackage, sourceById]);

  const createFolder = useCallback((directoryId: string, name: string) => run("新建文件夹", async () => {
    const created = await createDirectory(directoryId, name);
    onToggleExpanded(pathKeyForEntryId(directoryId), true);
    await refreshDirectories([directoryId]);
    setSelection({ ids: [created.directoryId], anchorId: created.directoryId });
  }), [onToggleExpanded, refreshDirectories, run]);

  const renamedFileName = useCallback((node: TreeNodeRef, nextName: string): string => {
    const kind = authoringFileKind(node.name);
    if (kind === "project") return withProjectExtension(nextName);
    if (kind === "prefab-package") return withPrefabPackageExtension(nextName);
    return withMapExtension(nextName);
  }, []);

  const renameNode = useCallback((node: TreeNodeRef, nextName: string) => run("重命名", async () => {
    const wasExpanded = expandedRef.current.includes(pathKeyForEntryId(node.id));
    const change = await renameEntry(toEntryRef(node), node.kind === "file" ? renamedFileName(node, nextName) : nextName);
    onPathsChanged([change]);
    await refreshDirectories([node.parentDirectoryId]);
    // The unfolded key holds the old path, so the folder would fold itself the
    // moment it was renamed; App remaps the key and this refills it.
    if (node.kind === "directory" && wasExpanded) {
      onToggleExpanded(pathKeyForEntryId(change.to), true);
      await loadDirectory(pathKeyForEntryId(change.to), change.to);
    }
    setSelection({ ids: [change.to], anchorId: change.to });
  }), [loadDirectory, onPathsChanged, onToggleExpanded, refreshDirectories, renamedFileName, run]);

  const duplicateNode = useCallback((node: TreeNodeRef) => run("创建副本", async () => {
    const created = await duplicateMapFile(node.id);
    await refreshDirectories([node.parentDirectoryId]);
    setSelection({ ids: [created.sourceId], anchorId: created.sourceId });
  }), [refreshDirectories, run]);

  const deleteNodes = useCallback(async (targets: readonly TreeNodeRef[]): Promise<void> => {
    const removable = targets.filter((node) => !node.isRoot);
    if (!removable.length) return;
    const folders = removable.filter((node) => node.kind === "directory").length;
    const confirmed = await askConfirm({
      title: removable.length > 1 ? `删除这 ${removable.length} 项？` : "删除这一项？",
      message: "删除后无法恢复，本应用没有回收站。",
      // Named rather than counted: a delete aimed at the wrong row is caught by
      // reading the names back, and by nothing else.
      details: removable.map((node) => (node.kind === "directory" ? `${node.name}（文件夹）` : node.name)),
      note: folders ? "文件夹里的所有内容都会一起删除。" : undefined,
      confirmLabel: "删除",
      danger: true,
    });
    if (!confirmed) return;
    await run("删除", async () => {
      const removed = await deleteEntries(removable.map(toEntryRef));
      onPathsRemoved(removed);
      await refreshDirectories(removable.map((node) => node.parentDirectoryId));
      setSelection(EMPTY_SELECTION);
      // A cut entry that has just been deleted -- on its own, or with the folder
      // holding it -- is not something a later paste should go looking for.
      setClipboard((current) => (current?.refs.some((ref) => removed.some((id) => isUnderId(ref.id, id))) ? null : current));
    });
  }, [onPathsRemoved, refreshDirectories, run]);

  const transferInto = useCallback((refs: readonly TreeNodeRef[], targetDirectoryId: string, mode: "move" | "copy") => run(
    mode === "move" ? "移动" : "复制",
    async () => {
      const changes = await transferEntries(refs.map(toEntryRef), targetDirectoryId, mode);
      if (changes.length) onPathsChanged(changes);
      onToggleExpanded(pathKeyForEntryId(targetDirectoryId), true);
      await refreshDirectories([targetDirectoryId, ...refs.map((ref) => ref.parentDirectoryId)]);
      const landed = changes.map((change) => change.to);
      if (landed.length) setSelection({ ids: landed, anchorId: landed[landed.length - 1] });
    },
  ), [onPathsChanged, onToggleExpanded, refreshDirectories, run]);

  /** Paste what is held; a cut is only forgotten once it has actually moved. */
  const paste = useCallback(async (targetDirectoryId: string): Promise<void> => {
    if (!clipboard) return;
    const { mode, refs } = clipboard;
    const moved = await transferInto(refs, targetDirectoryId, mode === "cut" ? "move" : "copy");
    if (moved && mode === "cut") setClipboard(null);
  }, [clipboard, transferInto]);

  /* ------------------------------------------------------------------ *
   * Pointer, drag and keyboard
   * ------------------------------------------------------------------ */

  const selectNode = useCallback((node: TreeNodeRef, event: React.MouseEvent) => {
    setSelection((current) => applySelectionClick(current, order, node.id, { ctrl: event.ctrlKey || event.metaKey, shift: event.shiftKey }));
    // A plain click on a folder is also how it is unfolded; with a modifier it
    // is only a selection gesture, and folding rows away mid-range-select would
    // move everything the range was measured against.
    // 中文：无修饰键点击文件夹会同时展开/折叠；带修饰键时只做选择。
    if (node.kind === "directory" && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      toggleDirectory(pathKeyForEntryId(node.id), node.id);
    }
  }, [order, toggleDirectory]);

  const openMenuAt = useCallback((node: TreeNodeRef, x: number, y: number, returnFocusTo: HTMLElement) => {
    // Opening either entry outside the selection acts on that entry. Keeping
    // an existing multi-selection lets its cut/copy/delete commands keep the
    // same meaning whether the menu came from a right click or this button.
    setSelection((current) => (current.ids.includes(node.id) ? current : { ids: [node.id], anchorId: node.id }));
    setMenu({ x, y, nodeId: node.id, returnFocusTo });
  }, []);

  const openMenu = useCallback((node: TreeNodeRef, event: React.MouseEvent) => {
    event.preventDefault();
    // Right-clicking outside the selection acts on what was right-clicked,
    // which is what every file manager does and what the pointer means.
    openMenuAt(node, event.clientX, event.clientY, event.currentTarget as HTMLElement);
  }, [openMenuAt]);

  const openMoreMenu = useCallback((node: TreeNodeRef, event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const bounds = event.currentTarget.getBoundingClientRect();
    openMenuAt(node, bounds.left, bounds.bottom + 2, event.currentTarget);
  }, [openMenuAt]);

  const startDrag = useCallback((node: TreeNodeRef, event: React.DragEvent) => {
    const dragged = selection.ids.includes(node.id) ? selectedNodes.filter((current) => !current.isRoot) : [node];
    dragRef.current = dragged;
    event.dataTransfer.effectAllowed = "copyMove";
    event.dataTransfer.setData("text/plain", dragged.map((current) => current.name).join("\n"));
  }, [selectedNodes, selection]);

  const dragOver = useCallback((node: TreeNodeRef, event: React.DragEvent) => {
    if (!canDropInto(dragRef.current, node)) return;
    // Only a prevented dragover marks an element as a drop target at all.
    event.preventDefault();
    event.dataTransfer.dropEffect = event.ctrlKey ? "copy" : "move";
    setDropTargetId(node.id);
  }, []);

  const drop = useCallback((node: TreeNodeRef, event: React.DragEvent) => {
    event.preventDefault();
    const dragged = dragRef.current;
    setDropTargetId(null);
    dragRef.current = [];
    if (!canDropInto(dragged, node)) return;
    void transferInto(dragged, node.id, event.ctrlKey ? "copy" : "move");
  }, [transferInto]);

  const onTreeKeyDown = useCallback((event: React.KeyboardEvent) => {
    if (working) return;
    const bindings = useShortcutStore.getState().bindings;
    const matches = (command: Parameters<typeof shortcutMatches>[1]): boolean => shortcutMatches(event.nativeEvent, command, bindings);
    const movable = selectedNodes.filter((node) => !node.isRoot);
    const single = selectedNodes.length === 1 ? selectedNodes[0] : null;
    // Every branch that acts stops the event: the editor's own Delete, copy and
    // paste live on `window`, and a file tree that also deletes blocks from the
    // open map would be a surprising place to press Delete.
    // 中文：所有命令都阻止冒泡，避免触发编辑器全局的删除/复制快捷键。
    if (matches("tree-rename") && single && !single.isRoot) {
      event.preventDefault();
      event.stopPropagation();
      setDialog({ kind: "rename", node: single });
      return;
    }
    if (matches("tree-open") && single?.kind === "file") {
      event.preventDefault();
      event.stopPropagation();
      openNode(single);
      return;
    }
    if (matches("tree-delete") && movable.length) {
      event.preventDefault();
      event.stopPropagation();
      void deleteNodes(movable);
      return;
    }
    if (matches("tree-clear") && selection.ids.length) {
      event.stopPropagation();
      setSelection(EMPTY_SELECTION);
      return;
    }
    if ((matches("tree-cut") || matches("tree-copy")) && movable.length) {
      event.preventDefault();
      event.stopPropagation();
      setClipboard({ mode: matches("tree-cut") ? "cut" : "copy", refs: movable });
      return;
    }
    if (matches("tree-paste") && clipboard && commandTarget) {
      event.preventDefault();
      event.stopPropagation();
      void paste(commandTarget);
      return;
    }
    if (matches("tree-all") && order.length) {
      event.preventDefault();
      event.stopPropagation();
      setSelection({ ids: [...order], anchorId: order[order.length - 1] });
    }
  }, [clipboard, commandTarget, deleteNodes, openNode, order, paste, selectedNodes, selection, working]);

  /* ------------------------------------------------------------------ *
   * Commands, as the menu and the header offer them
   * ------------------------------------------------------------------ */

  const menuItems = useMemo((): TreeMenuItem[] => {
    const single = selectedNodes.length === 1 ? selectedNodes[0] : null;
    const movable = selectedNodes.filter((node) => !node.isRoot);
    const disabled = working || busy;
    const openPresentation = single?.kind === "file" ? filePresentation(single.name, 14) : null;
    const prefabImportUnavailable = openPresentation?.kind === "prefab-package" && !onImportPrefabPackage;
    return [
      {
        id: "open",
        label: openPresentation?.actionLabel ?? "打开",
        icon: openPresentation?.icon ?? <FileInput size={14} />,
        disabled: disabled || single?.kind !== "file",
        run: () => single && openNode(single),
      },
      ...(openPresentation?.kind === "prefab-package" ? [{
        id: "import-prefab-package",
        label: prefabImportUnavailable ? "导入预制件包（请先打开可编辑项目）" : "导入预制件包",
        icon: <FileInput size={14} />,
        disabled: disabled || !single || prefabImportUnavailable,
        run: () => {
          if (!single || !onImportPrefabPackage) return;
          const source = sourceById.get(single.id);
          if (source) onImportPrefabPackage(source);
        },
      } satisfies TreeMenuItem] : []),
      {
        id: "new-project",
        label: "新建项目",
        icon: <FilePlus2 size={14} />,
        separated: true,
        disabled: disabled || !commandTarget || !onCreateProject,
        run: () => commandTarget && onCreateProject?.(commandTarget),
      },
      {
        id: "new-folder",
        label: "新建文件夹",
        icon: <FolderPlus size={14} />,
        disabled: disabled || !commandTarget,
        run: () => commandTarget && setDialog({ kind: "new-folder", directoryId: commandTarget }),
      },
      {
        id: "cut",
        label: "剪切",
        icon: <Scissors size={14} />,
        shortcut: inputMode === "desktop" ? shortcutLabel("tree-cut", shortcutBindings) : undefined,
        separated: true,
        disabled: disabled || !movable.length,
        run: () => setClipboard({ mode: "cut", refs: movable }),
      },
      {
        id: "copy",
        label: "复制",
        icon: <Copy size={14} />,
        shortcut: inputMode === "desktop" ? shortcutLabel("tree-copy", shortcutBindings) : undefined,
        disabled: disabled || !movable.length,
        run: () => setClipboard({ mode: "copy", refs: movable }),
      },
      {
        id: "paste",
        label: "粘贴",
        icon: <ClipboardPaste size={14} />,
        shortcut: inputMode === "desktop" ? shortcutLabel("tree-paste", shortcutBindings) : undefined,
        disabled: disabled || !clipboard || !commandTarget,
        run: () => commandTarget && void paste(commandTarget),
      },
      {
        id: "duplicate",
        label: "创建副本",
        icon: <Copy size={14} />,
        disabled: disabled || single?.kind !== "file",
        run: () => single && void duplicateNode(single),
      },
      {
        id: "rename",
        label: "重命名",
        icon: <Pencil size={14} />,
        shortcut: inputMode === "desktop" ? shortcutLabel("tree-rename", shortcutBindings) : undefined,
        separated: true,
        disabled: disabled || !single || single.isRoot,
        run: () => single && setDialog({ kind: "rename", node: single }),
      },
      {
        id: "refresh",
        label: "刷新",
        icon: <RefreshCw size={14} />,
        disabled: disabled || !commandTarget,
        run: () => commandTarget && void refreshDirectories([commandTarget]),
      },
      {
        id: "delete",
        label: "删除",
        icon: <Trash2 size={14} />,
        shortcut: inputMode === "desktop" ? shortcutLabel("tree-delete", shortcutBindings) : undefined,
        danger: true,
        separated: true,
        disabled: disabled || !movable.length,
        run: () => void deleteNodes(movable),
      },
    ];
  }, [clipboard, commandTarget, deleteNodes, duplicateNode, busy, inputMode, onCreateProject, onImportPrefabPackage, openNode, paste, refreshDirectories, selectedNodes, shortcutBindings, sourceById, working]);

  const tree: TreeView = {
    nodes,
    expandedPaths,
    selected: new Set(selection.ids),
    cut: new Set(clipboard?.mode === "cut" ? clipboard.refs.map((ref) => ref.id) : []),
    dropTargetId,
    openMenuId: menu?.nodeId ?? null,
    onToggle: toggleDirectory,
    onSelect: selectNode,
    onOpen: openNode,
    onMenu: openMenu,
    onMore: openMoreMenu,
    onDragStart: startDrag,
    onDragOver: dragOver,
    // Only the row that is armed clears it: leaving a folder for one of its own
    // children raises a leave after the child's enter, which would otherwise
    // unhighlight the target the pointer is standing on.
    onDragLeave: (node) => setDropTargetId((current) => (current === node.id ? null : current)),
    onDrop: drop,
    onDragEnd: () => { dragRef.current = []; setDropTargetId(null); },
  };

  return <aside className="workspace-panel workspace-panel--maps" style={{ width: props.width }} ref={panelRef} aria-label="工作区">
    {fileAccessMode === "picker" ? <section className="workspace-section workspace-section--mobile-files">
      {/* 中文：移动端无目录句柄，只提供系统文件选择器入口。 */}
      <h3>系统文件</h3>
      <div className="workspace-mobile-files">
        <FileInput size={24} aria-hidden="true" />
        <p>通过系统文件选择器打开 .cugc 或 .data；支持一次选择多个文件。</p>
        <button className="primary-command" type="button" disabled={busy} onClick={props.onOpenDialog}><FileInput size={15} />打开项目</button>
        <small>所选文件只在本次页面会话中可读。保存会另存或下载副本，不会覆盖原文件或自动保存。</small>
      </div>
    </section> : <section className="workspace-section workspace-section--tree">
      <div className="workspace-section-head">
        <h3>文件目录</h3>
        <div className="tree-actions">
          <button
            className="icon-button"
            type="button"
            title="刷新文件目录"
            aria-label="刷新文件目录"
            disabled={working || busy}
            onClick={() => void loadRoots()}
          ><RefreshCw size={14} /></button>
          <button
            className="icon-button"
            type="button"
            title="在选中的文件夹中新建项目"
            aria-label="新建项目"
            disabled={working || busy || !commandTarget || !onCreateProject}
            onClick={() => commandTarget && onCreateProject?.(commandTarget)}
          ><FilePlus2 size={14} /></button>
          <button
            className="icon-button"
            type="button"
            title="在选中的文件夹中新建文件夹"
            aria-label="新建文件夹"
            disabled={working || busy || !commandTarget}
            onClick={() => commandTarget && setDialog({ kind: "new-folder", directoryId: commandTarget })}
          ><FolderPlus size={14} /></button>
          <button
            className="icon-button"
            type="button"
            title="刷新选中的文件夹"
            aria-label="刷新选中的文件夹"
            disabled={working || busy || !commandTarget}
            onClick={() => commandTarget && void refreshDirectories([commandTarget])}
          ><RefreshCw size={14} /></button>
        </div>
      </div>
      <div
        className={`workspace-tree${working ? " is-working" : ""}`}
        onKeyDown={onTreeKeyDown}
        onClick={(event) => { if (event.target === event.currentTarget) setSelection(EMPTY_SELECTION); }}
      >
        {roots === null ? <p className="tree-hint" style={indent(0)}>正在读取文件目录...</p> : null}
        {roots?.length === 0 ? <p className="tree-hint" style={indent(0)}>未发现可用的文件目录。</p> : null}
        {roots?.length ? <ul className="tree-group" role="tree" aria-label="文件目录" aria-multiselectable="true">
          {roots.map((root) => root.available && root.directoryId
            ? <DirectoryBranch key={root.rootId} node={nodeForRoot(root)} detail={root.directory} depth={0} tree={tree} />
            : <li className="tree-item" role="treeitem" key={root.rootId}>
              <span className="tree-row is-disabled" style={indent(0)} title={root.directory}>
                <span className="tree-twisty" aria-hidden="true" />
                <span className="tree-icon" aria-hidden="true"><HardDrive size={14} /></span>
                <span className="tree-label">{root.name}（不可访问）</span>
              </span>
            </li>)}
        </ul> : null}
      </div>
    </section>}

    {menu ? <TreeContextMenu
      x={menu.x}
      y={menu.y}
      items={menuItems}
      returnFocusTo={menu.returnFocusTo}
      onClose={() => setMenu(null)}
    /> : null}

    {dialog?.kind === "new-folder" ? <NameDialog
      title="新建文件夹"
      label="文件夹名称"
      initialValue="新建文件夹"
      confirmLabel="创建"
      busy={working}
      hint="将创建在当前选中的文件夹中。"
      validate={(value) => entryNameError(value, "directory")}
      onSubmit={(value) => { setDialog(null); void createFolder(dialog.directoryId, value); }}
      onClose={() => setDialog(null)}
    /> : null}

    {dialog?.kind === "rename" ? <NameDialog
      title="重命名"
      label={dialog.node.kind === "file" ? "文件名" : "文件夹名称"}
      initialValue={dialog.node.name}
      selectionEnd={dialog.node.kind === "file" ? splitFileName(dialog.node.name).stem.length : undefined}
      confirmLabel="重命名"
      busy={working}
      hint={dialog.node.kind === "file" ? fileRenameHint(dialog.node.name) : undefined}
      validate={(value) => entryNameError(
        dialog.node.kind === "file" ? renamedFileName(dialog.node, value) : value,
        dialog.node.kind,
        dialog.node.kind === "file" ? authoringFileKind(dialog.node.name) ?? "data" : "data",
      )}
      onSubmit={(value) => { setDialog(null); void renameNode(dialog.node, value); }}
      onClose={() => setDialog(null)}
    /> : null}

    <PanelResizer panelRef={panelRef} width={props.width} onWidthChange={onWidthChange} />
  </aside>;
}
