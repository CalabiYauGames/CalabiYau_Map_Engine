// 中文：打开项目弹窗：桌面端浏览文件目录，移动端使用系统文件选择器。
import { useState } from "react";
import { AlertTriangle, ChevronRight, Download, File, FileInput, FileUp, Folder, FolderOpen, FolderPlus, FolderUp, HardDrive, RefreshCw, X } from "lucide-react";
import type { MapSource, SourceBrowserListing, SourceDirectory, SourceRoot } from "../api/contracts";
import { useMapFileAccessMode } from "./mapFileAccessMode";
import { listingSummary, parentDirectoryId } from "./sourceBrowser";
import { isPrimaryButton } from "./pointerGuards";

interface OpenMapDialogProps {
  open: boolean;
  listing: SourceBrowserListing | null;
  currentDirectoryId: string | null;
  busy: boolean;
  onClose(): void;
  onRefresh(): void;
  onBrowseDirectory(directoryId: string): void;
  onBrowseRoots(): void;
  onSelect(source: MapSource): void;
  /** Files selected by the mobile system picker; an empty cancellation is omitted. */
  onSelectFiles(files: File[]): void;
  /** Opens the host folder picker; resolves once the roots have been refreshed. */
  onAddRoot(): Promise<void>;
}

export function MobileMapFilePicker({ busy, onSelectFiles }: {
  busy: boolean;
  onSelectFiles(files: File[]): void;
}) {
  return <label className={`mobile-map-file-picker${busy ? " is-disabled" : ""}`}>
    <input
      type="file"
      accept=".cugc,.data"
      multiple
      disabled={busy}
      aria-label="选择一个或多个 .cugc 或 .data 项目文件"
      // Clear before opening as well as after change. Mobile Safari and Android
      // Chrome otherwise suppress change when the same named file is picked a
      // second time, which makes retrying a failed import appear to do nothing.
      // 中文：每次选择前先清空 value，否则移动端重选同名文件不会触发 change。
      onClick={(event) => { event.currentTarget.value = ""; }}
      onChange={(event) => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = "";
        if (files.length) onSelectFiles(files);
      }}
    />
    <FileUp size={20} aria-hidden="true" />
    <span>{busy ? "正在读取文件..." : "选择并打开项目文件"}</span>
  </label>;
}

function formatBytes(bytes: number): string {
  return new Intl.NumberFormat("zh-CN", { style: "unit", unit: "megabyte", maximumFractionDigits: 2 }).format(bytes / 1024 / 1024);
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium" }).format(new Date(value));
}

function sortedByName<T extends { name: string }>(items: T[]): T[] {
  return [...items].sort((left, right) => left.name.localeCompare(right.name, "zh-CN", { numeric: true, sensitivity: "base" }));
}

function SourceName({ icon, name, detail }: { icon: React.ReactNode; name: string; detail?: string }) {
  return <span className="source-name"><span className="source-icon" aria-hidden="true">{icon}</span><span className="source-name-copy"><strong title={name}>{name}</strong>{detail ? <small title={detail}>{detail}</small> : null}</span></span>;
}

function Breadcrumbs({ breadcrumbs, currentDirectoryId, busy, onBrowseDirectory, onBrowseRoots }: {
  breadcrumbs: SourceDirectory[];
  currentDirectoryId: string;
  busy: boolean;
  onBrowseDirectory(directoryId: string): void;
  onBrowseRoots(): void;
}) {
  const parentId = parentDirectoryId(breadcrumbs, currentDirectoryId);
  return <nav className="source-breadcrumbs" aria-label="文件目录路径">
    <button className="breadcrumb-root" type="button" title="文件目录位置" disabled={busy} onClick={onBrowseRoots}><HardDrive size={14} /><span>文件目录</span></button>
    {breadcrumbs.map((item) => <span className="breadcrumb-item" key={item.directoryId}>
      <ChevronRight size={14} aria-hidden="true" />
      <button type="button" disabled={busy || item.directoryId === currentDirectoryId} aria-current={item.directoryId === currentDirectoryId ? "page" : undefined} onClick={() => onBrowseDirectory(item.directoryId)}>{item.name}</button>
    </span>)}
    <button className="breadcrumb-up" type="button" title="上一级目录" aria-label="上一级目录" disabled={busy} onClick={() => parentId ? onBrowseDirectory(parentId) : onBrowseRoots()}><FolderUp size={16} /></button>
  </nav>;
}

function RootRow({ root, busy, onBrowseDirectory }: { root: SourceRoot; busy: boolean; onBrowseDirectory(directoryId: string): void }) {
  const canBrowse = root.available && root.directoryId !== null;
  return <tr className="source-row source-row--directory">
    <td><SourceName icon={<HardDrive size={18} />} name={root.name} detail={root.directory} /></td>
    <td>{root.isDefault ? "当前用户默认目录" : root.available ? "已发现的用户目录" : "目录不可访问"}</td>
    <td>{root.available ? "目录" : "-"}</td>
    <td><button className="table-command" type="button" disabled={busy || !canBrowse} onClick={() => root.directoryId && onBrowseDirectory(root.directoryId)}>打开</button></td>
  </tr>;
}

function DirectoryRow({ directory, busy, onBrowseDirectory }: { directory: SourceDirectory; busy: boolean; onBrowseDirectory(directoryId: string): void }) {
  return <tr className="source-row source-row--directory">
    <td><button className="source-entry-button" type="button" disabled={busy} onClick={() => onBrowseDirectory(directory.directoryId)}><SourceName icon={<Folder size={18} />} name={directory.name} detail={directory.relativePath !== directory.name ? directory.relativePath : undefined} /></button></td>
    <td>文件夹</td>
    <td>-</td>
    <td><button className="table-command" type="button" disabled={busy} onClick={() => onBrowseDirectory(directory.directoryId)}>打开</button></td>
  </tr>;
}

function FileRow({ source, busy, onSelect }: { source: MapSource; busy: boolean; onSelect(source: MapSource): void }) {
  return <tr className="source-row source-row--file">
    <td><SourceName icon={<File size={18} />} name={source.name} detail={source.relativePath !== source.name ? source.relativePath : undefined} /></td>
    <td>{formatBytes(source.size)}</td>
    <td>{formatDate(source.modifiedAt)}</td>
    <td><button className="table-command" type="button" disabled={busy} onClick={() => onSelect(source)}>打开</button></td>
  </tr>;
}

/**
 * The footer control that adds a local folder to the map roots.
 *
 * The picker itself is opened by the local service, so the button stays busy
 * for as long as that dialog is on screen.
 */
function AddRootButton({ busy, onAddRoot }: { busy: boolean; onAddRoot(): Promise<void> }) {
  const [picking, setPicking] = useState(false);

  async function browse(): Promise<void> {
    if (picking) return;
    setPicking(true);
    try {
      await onAddRoot();
    } finally {
      setPicking(false);
    }
  }

  return <button className="primary-command" type="button" disabled={busy || picking} onClick={() => void browse()}>
    <FolderPlus size={16} />{picking ? "正在选择目录..." : "新增目录"}
  </button>;
}

export function OpenMapDialog(props: OpenMapDialogProps) {
  const fileAccessMode = useMapFileAccessMode();
  if (!props.open) return null;

  if (fileAccessMode === "picker") {
    return (
      <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (isPrimaryButton(event)) props.onClose(); }}>
        <section className="map-dialog mobile-map-dialog" role="dialog" aria-modal="true" aria-label="打开项目" onMouseDown={(event) => event.stopPropagation()}>
          <header className="dialog-header">
            <div><h2>打开项目</h2></div>
            <button className="icon-button" type="button" title="关闭" aria-label="关闭" onClick={props.onClose}><X size={18} /></button>
          </header>
          <div className="mobile-map-file-body">
            <FileInput size={32} aria-hidden="true" />
            <div className="mobile-map-file-copy">
              <h3>使用系统文件选择器</h3>
              <p>打开 .cugc 会直接加载项目；打开 .data 会基于地图内容创建一个未保存项目。支持一次选择多个文件，且文件不会上传。</p>
            </div>
            <MobileMapFilePicker busy={props.busy} onSelectFiles={props.onSelectFiles} />
            <div className="mobile-map-file-notice">
              <Download size={17} aria-hidden="true" />
              <p>系统文件选择器不会授予原文件的写入句柄。编辑后只能另存或下载副本，不能覆盖原文件，也不会对该文件自动保存。</p>
            </div>
          </div>
          <footer className="dialog-footer"><button className="secondary-command" type="button" disabled={props.busy} onClick={props.onClose}>取消</button></footer>
        </section>
      </div>
    );
  }

  const listing = props.listing;
  const rootListing = listing && "roots" in listing ? listing : null;
  const roots = sortedByName(rootListing?.roots ?? []).sort((left, right) => Number(right.isDefault) - Number(left.isDefault));
  const showingRoots = props.currentDirectoryId === null && roots.length > 0;
  const directories = sortedByName(listing?.directories ?? []);
  // UGCP packages are managed from the persistent file tree because they need
  // an already-open editable project; this dialog only opens projects/maps.
  const sources = [...(listing?.sources ?? [])]
    .filter((source) => source.fileKind !== "ugcp")
    .sort((left, right) => Date.parse(right.modifiedAt) - Date.parse(left.modifiedAt));
  const listingCounts = listing ? listingSummary(listing) : { directoryCount: 0, sourceCount: 0 };
  const summary = { ...listingCounts, sourceCount: sources.length };
  const directoryIsAvailable = rootListing?.available ?? true;
  const emptyDirectory = !showingRoots && directoryIsAvailable && directories.length === 0 && sources.length === 0;

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (isPrimaryButton(event)) props.onClose(); }}>
      <section className="map-dialog" role="dialog" aria-modal="true" aria-label="打开项目" onMouseDown={(event) => event.stopPropagation()}>
        <header className="dialog-header">
          <div><h2>打开项目</h2></div>
          <button className="icon-button" type="button" title="关闭" aria-label="关闭" onClick={props.onClose}><X size={18} /></button>
        </header>
        <div className="source-browser-body">
          <div className="dialog-notice">打开 .cugc 会直接加载项目；打开 .data 会基于地图内容创建一个未保存项目。</div>
          {props.currentDirectoryId && listing ? <Breadcrumbs breadcrumbs={listing.breadcrumbs} currentDirectoryId={props.currentDirectoryId} busy={props.busy} onBrowseDirectory={props.onBrowseDirectory} onBrowseRoots={props.onBrowseRoots} /> : null}
          {showingRoots ? <div className="directory-preview"><HardDrive size={16} /><span>已发现 {roots.filter((root) => root.available).length} 个可用文件目录</span></div> : listing ? <div className="directory-preview"><FolderOpen size={16} /><span>{summary.directoryCount} 个子目录</span><span className="directory-preview-separator" aria-hidden="true">·</span><span>{summary.sourceCount} 个项目或地图文件</span></div> : null}
          {!directoryIsAvailable ? <div className="dialog-empty"><AlertTriangle size={20} /><p>默认文件目录不可用。</p></div> : null}
          {listing?.truncated ? <div className="dialog-notice">目录条目达到显示上限，请缩小目录内容后刷新。</div> : null}
          {!listing ? <div className="dialog-empty"><RefreshCw size={20} /><p>正在读取文件目录...</p></div> : null}
          {showingRoots ? <div className="source-table-wrap"><table className="source-table"><thead><tr><th>文件目录</th><th>来源</th><th>状态</th><th /></tr></thead><tbody>
            {roots.map((root) => <RootRow key={root.rootId} root={root} busy={props.busy} onBrowseDirectory={props.onBrowseDirectory} />)}
          </tbody></table></div> : null}
          {emptyDirectory ? <div className="dialog-empty"><FileInput size={20} /><p>该目录中没有文件夹、.cugc 项目或 .data 地图文件。</p></div> : null}
          {!showingRoots && directoryIsAvailable && (directories.length > 0 || sources.length > 0) ? <div className="source-table-wrap"><table className="source-table"><thead><tr><th>名称</th><th>内容</th><th>修改时间</th><th /></tr></thead><tbody>
            {directories.map((directory) => <DirectoryRow key={directory.directoryId} directory={directory} busy={props.busy} onBrowseDirectory={props.onBrowseDirectory} />)}
            {sources.map((source) => <FileRow key={source.sourceId} source={source} busy={props.busy} onSelect={props.onSelect} />)}
          </tbody></table></div> : null}
        </div>
        <footer className="dialog-footer"><button className="secondary-command" type="button" disabled={props.busy} onClick={props.onRefresh}><RefreshCw size={16} />刷新目录</button><AddRootButton busy={props.busy} onAddRoot={props.onAddRoot} /></footer>
      </section>
    </div>
  );
}
