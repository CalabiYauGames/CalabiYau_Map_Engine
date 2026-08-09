import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, File, Folder, FolderOpen, FolderPlus, HardDrive, RefreshCw, X } from "lucide-react";
import { listMapDirectory, listMaps } from "../api/listMaps";
import { isAbortError, messageFor } from "../api/errorMessage";
import type { MapSource, SourceRoot } from "../api/contracts";
import { WORKSPACE_MAX_WIDTH, WORKSPACE_MIN_WIDTH } from "../state/workspaceStore";
import { requiresRootRefresh } from "./sourceBrowser";
import { autoExpandTargets, directoryKey, mergeChildren, rootPathKey, sortRoots, type TreeChildren } from "./workspace/sourceTree";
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
  onOpenDialog(): void;
  onError(message: string): void;
}

interface TreeNode extends TreeChildren {
  status: "loading" | "loaded" | "error";
}

interface TreeView {
  nodes: ReadonlyMap<string, TreeNode>;
  expandedPaths: readonly string[];
  busy: boolean;
  onToggle(pathKey: string, directoryId: string): void;
  onImport(source: MapSource): void;
}

const EMPTY_NODE: TreeNode = { status: "loading", directories: [], sources: [] };

function indent(depth: number): React.CSSProperties {
  return { paddingLeft: 10 + depth * 13 };
}

function originLabel(entry: WorkspaceMapEntry): string {
  if (entry.unavailable) return "产物已失效，点击重新导入";
  return entry.origin.kind === "source" ? entry.origin.relativePath : entry.origin.fileName;
}

function DirectoryBranch({ pathKey, directoryId, name, detail, depth, isRoot, tree }: {
  pathKey: string;
  directoryId: string;
  name: string;
  detail?: string;
  depth: number;
  isRoot: boolean;
  tree: TreeView;
}) {
  const expanded = tree.expandedPaths.includes(pathKey);
  const node = tree.nodes.get(pathKey);
  const empty = node?.status === "loaded" && node.directories.length === 0 && node.sources.length === 0;
  return <li className="tree-item" role="treeitem" aria-expanded={expanded}>
    <button className="tree-row" type="button" style={indent(depth)} title={detail ?? name} onClick={() => tree.onToggle(pathKey, directoryId)}>
      <span className="tree-twisty" aria-hidden="true">{expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</span>
      <span className="tree-icon" aria-hidden="true">{isRoot ? <HardDrive size={14} /> : expanded ? <FolderOpen size={14} /> : <Folder size={14} />}</span>
      <span className="tree-label">{name}</span>
    </button>
    {expanded ? <ul className="tree-group" role="group">
      {node?.status === "loading" ? <li className="tree-hint" style={indent(depth + 1)}>正在读取...</li> : null}
      {node?.status === "error" ? <li className="tree-hint is-error" style={indent(depth + 1)}>目录读取失败</li> : null}
      {empty ? <li className="tree-hint" style={indent(depth + 1)}>空目录</li> : null}
      {node?.directories.map((child) => <DirectoryBranch
        key={child.directoryId}
        pathKey={directoryKey(child)}
        directoryId={child.directoryId}
        name={child.name}
        detail={child.relativePath || child.name}
        depth={depth + 1}
        isRoot={false}
        tree={tree}
      />)}
      {node?.sources.map((source) => <li className="tree-item" role="treeitem" key={source.sourceId}>
        <button className="tree-row tree-row--file" type="button" style={indent(depth + 1)} disabled={tree.busy} title={source.relativePath ?? source.name} onClick={() => tree.onImport(source)}>
          <span className="tree-twisty" aria-hidden="true" />
          <span className="tree-icon" aria-hidden="true"><File size={14} /></span>
          <span className="tree-label">{source.name}</span>
        </button>
      </li>)}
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
 */
export function WorkspacePanel(props: WorkspacePanelProps) {
  const { expandedPaths, onError, onToggleExpanded, onWidthChange } = props;
  const [roots, setRoots] = useState<SourceRoot[] | null>(null);
  const [nodes, setNodes] = useState<ReadonlyMap<string, TreeNode>>(() => new Map());
  const [dragging, setDragging] = useState(false);
  const panelRef = useRef<HTMLElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const expandedRef = useRef(expandedPaths);
  expandedRef.current = expandedPaths;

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
    void loadRoots();
    return () => abortRef.current?.abort();
  }, [loadRoots, props.rootsRevision]);

  const toggleDirectory = useCallback((pathKey: string, directoryId: string) => {
    const expanded = expandedRef.current.includes(pathKey);
    onToggleExpanded(pathKey, !expanded);
    if (!expanded) void loadDirectory(pathKey, directoryId);
  }, [loadDirectory, onToggleExpanded]);

  const resizeTo = useCallback((clientX: number) => {
    const bounds = panelRef.current?.getBoundingClientRect();
    if (bounds) onWidthChange(clientX - bounds.left);
  }, [onWidthChange]);

  const tree: TreeView = {
    nodes,
    expandedPaths,
    busy: props.busy,
    onToggle: toggleDirectory,
    onImport: props.onImportSource,
  };

  return <aside className="workspace-panel" style={{ width: props.width }} ref={panelRef} aria-label="工作区">
    <header>
      <h2>工作区</h2>
      <button className="icon-button" type="button" title="刷新地图目录" aria-label="刷新地图目录" onClick={() => void loadRoots()}><RefreshCw size={16} /></button>
    </header>

    <section className="workspace-section">
      <h3>已打开 ({props.entries.length})</h3>
      {props.entries.length === 0
        ? <div className="workspace-empty">
          <p>工作区还没有地图。请从下方的地图目录中选择一个 .data 文件。</p>
          <div>
            <button className="secondary-command" type="button" disabled={props.busy} onClick={props.onOpenDialog}><FolderPlus size={15} />打开地图</button>
          </div>
        </div>
        : <ul className="workspace-list">
          {props.entries.map((entry) => {
            const active = entry.map.sceneKey === props.activeSceneKey;
            return <li key={entry.map.sceneKey} className={`workspace-entry${active ? " is-active" : ""}${entry.unavailable ? " is-unavailable" : ""}`}>
              <button className="workspace-entry-button" type="button" disabled={props.busy} aria-current={active ? "true" : undefined} onClick={() => props.onActivate(entry)}>
                <span className="workspace-entry-dot" aria-hidden="true" />
                <span className="workspace-entry-copy">
                  <strong title={entry.map.name}>{entry.map.name}</strong>
                  <small title={originLabel(entry)}>{originLabel(entry)}</small>
                </span>
              </button>
              <button className="icon-button workspace-entry-close" type="button" title="从工作区移除" aria-label={`从工作区移除 ${entry.map.name}`} onClick={() => props.onClose(entry)}><X size={14} /></button>
            </li>;
          })}
        </ul>}
    </section>

    <section className="workspace-section workspace-section--tree">
      <h3>地图目录</h3>
      <div className="workspace-tree">
        {roots === null ? <p className="tree-hint" style={indent(0)}>正在读取地图目录...</p> : null}
        {roots?.length === 0 ? <p className="tree-hint" style={indent(0)}>未发现可用的地图目录。</p> : null}
        {roots?.length ? <ul className="tree-group" role="tree" aria-label="地图目录">
          {roots.map((root) => root.available && root.directoryId
            ? <DirectoryBranch key={root.rootId} pathKey={rootPathKey(root)} directoryId={root.directoryId} name={root.name} detail={root.directory} depth={0} isRoot tree={tree} />
            : <li className="tree-item" role="treeitem" key={root.rootId}>
              <span className="tree-row is-disabled" style={indent(0)} title={root.directory}>
                <span className="tree-twisty" aria-hidden="true" />
                <span className="tree-icon" aria-hidden="true"><HardDrive size={14} /></span>
                <span className="tree-label">{root.name}（不可访问）</span>
              </span>
            </li>)}
        </ul> : null}
      </div>
    </section>

    <div
      className={`workspace-resizer${dragging ? " is-dragging" : ""}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="调整工作区栏宽度"
      aria-valuenow={props.width}
      aria-valuemin={WORKSPACE_MIN_WIDTH}
      aria-valuemax={WORKSPACE_MAX_WIDTH}
      tabIndex={0}
      onPointerDown={(event) => {
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        setDragging(true);
      }}
      onPointerMove={(event) => { if (dragging) resizeTo(event.clientX); }}
      onPointerUp={(event) => {
        if (!dragging) return;
        event.currentTarget.releasePointerCapture(event.pointerId);
        setDragging(false);
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        onWidthChange(props.width + (event.key === "ArrowRight" ? 16 : -16));
      }}
    />
  </aside>;
}
