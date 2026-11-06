// 中文：顶部工具栏：文件菜单、视图开关、编辑模式与编辑工具。
import { useEffect, useRef, useState } from "react";
import {
  Box,
  ChevronDown,
  Eraser,
  FileDown,
  FilePlus2,
  FolderOpen,
  Grid3X3,
  Home,
  Move3D,
  MousePointer2,
  Navigation,
  PaintBucket,
  PanelsTopLeft,
  PencilRuler,
  Plus,
  Redo2,
  RefreshCw,
  Save,
  SaveAll,
  SlidersHorizontal,
  Undo2,
  Waypoints,
} from "lucide-react";
import type { ViewerPhase } from "../api/contracts";
import { EDIT_TOOLS, type EditTool } from "../state/editorStore";
import { shortcutLabel, useShortcutStore, type ShortcutCommandId } from "../state/shortcutStore";
import { useInputInterfaceMode } from "./inputInterface";
import { useMapFileAccessMode } from "./mapFileAccessMode";

/** The six tools, drawn at the bar's icon size rather than the panel's. */
const TOOL_ICONS: Record<EditTool, React.ReactNode> = {
  select: <MousePointer2 size={17} />,
  place: <Plus size={17} />,
  paint: <PaintBucket size={17} />,
  erase: <Eraser size={17} />,
  transform: <Move3D size={17} />,
  connect: <Waypoints size={17} />,
};

const FILE_MENU_WIDTH = 252;
const FILE_MENU_GAP = 8;

interface FileMenuPlacement {
  left: number;
  top: number;
  maxHeight: number;
}

function placeFileMenu(trigger: HTMLButtonElement | null): FileMenuPlacement {
  if (!trigger) return { left: FILE_MENU_GAP, top: 48, maxHeight: 320 };
  const bounds = trigger.getBoundingClientRect();
  const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
  const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
  const top = bounds.bottom + 4;
  return {
    left: Math.max(FILE_MENU_GAP, Math.min(bounds.left, viewportWidth - FILE_MENU_WIDTH - FILE_MENU_GAP)),
    top,
    maxHeight: Math.max(120, viewportHeight - top - FILE_MENU_GAP),
  };
}

interface TopToolbarProps {
  phase: ViewerPhase;
  hasScene: boolean;
  /** Whether the map settings dialog is up, so its button can show it. */
  mapSettingsOpen: boolean;
  navmeshAvailable: boolean;
  navmeshVisible: boolean;
  gridVisible: boolean;
  actorsVisible: boolean;
  zeroScaleGlassVisible?: boolean;
  editing: boolean;
  editDirty: boolean;
  projectReadOnly?: boolean;
  /** Map/file commands pause while a standalone Prefab draft owns the stage. */
  prefabEditing?: boolean;
  /** A real directory handle exists; false means 保存 creates a copy/download. */
  canOverwrite?: boolean;
  /** Which tool a click in the viewport is armed with. */
  tool: EditTool;
  canUndo: boolean;
  canRedo: boolean;
  /** What the next undo would take back, so the button can name it. */
  undoLabel: string | null;
  redoLabel: string | null;
  onCreateProject?(): void;
  onOpen(): void;
  onMapSettings(): void;
  onRefresh(): void;
  onHome(): void;
  onToggleNavmesh(): void;
  onToggleGrid(): void;
  onToggleActors(): void;
  onToggleZeroScaleGlass?(): void;
  onToggleEditing(): void;
  onTool(tool: EditTool): void;
  onUndo(): void;
  onRedo(): void;
  onSave(): void;
  /** Always writes an unbound copy; it never acknowledges or changes the main target. */
  onSaveCopy?(): void;
  onExportData?(): void;
}

interface ToolButtonProps {
  title: string;
  active?: boolean;
  disabled?: boolean;
  /** Set when the button opens a dialog, and says whether that dialog is up. */
  expanded?: boolean;
  /** Set when the button is one of a set that arms something, not a command. */
  pressed?: boolean;
  onClick(): void;
  children: React.ReactNode;
}

function ToolButton({ title, active, disabled, expanded, pressed, onClick, children }: ToolButtonProps) {
  return <button
    type="button"
    className={`tool-button${active ? " is-active" : ""}`}
    title={title}
    aria-label={title}
    aria-haspopup={expanded === undefined ? undefined : "dialog"}
    aria-expanded={expanded}
    aria-pressed={pressed}
    disabled={disabled}
    onClick={onClick}
  >{children}</button>;
}

export function TopToolbar(props: TopToolbarProps) {
  const busy = props.phase === "importing" || props.phase === "saving-project" || props.phase === "exporting-data";
  const [fileMenuOpen, setFileMenuOpen] = useState(false);
  const [fileMenuPlacement, setFileMenuPlacement] = useState<FileMenuPlacement>({ left: FILE_MENU_GAP, top: 48, maxHeight: 320 });
  const fileMenuRootRef = useRef<HTMLDivElement>(null);
  const fileMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const bindings = useShortcutStore((state) => state.bindings);
  const inputMode = useInputInterfaceMode();
  const fileAccessMode = useMapFileAccessMode();
  const key = (command: ShortcutCommandId): string => shortcutLabel(command, bindings);
  const commandTitle = (label: string, command: ShortcutCommandId): string => (
    inputMode === "desktop" ? `${label} (${key(command)})` : label
  );
  const openTitle = "打开项目";
  const saveLabel = props.canOverwrite
    ? "保存 .cugc 项目"
    : fileAccessMode === "picker"
      ? "另存或下载 .cugc 项目副本"
      : "另存 .cugc 项目";
  const saveTitle = commandTitle(saveLabel, "editor-save");

  useEffect(() => {
    if (!fileMenuOpen) return;
    const updatePlacement = () => setFileMenuPlacement(placeFileMenu(fileMenuTriggerRef.current));
    const closeFromOutside = (event: PointerEvent) => {
      if (!fileMenuRootRef.current?.contains(event.target as Node)) setFileMenuOpen(false);
    };
    const closeFromKeyboard = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setFileMenuOpen(false);
      // 中文：Escape 关闭菜单后把焦点还给触发按钮。
      fileMenuTriggerRef.current?.focus();
    };
    updatePlacement();
    document.addEventListener("pointerdown", closeFromOutside);
    document.addEventListener("keydown", closeFromKeyboard);
    document.addEventListener("scroll", updatePlacement, true);
    window.addEventListener("resize", updatePlacement);
    return () => {
      document.removeEventListener("pointerdown", closeFromOutside);
      document.removeEventListener("keydown", closeFromKeyboard);
      document.removeEventListener("scroll", updatePlacement, true);
      window.removeEventListener("resize", updatePlacement);
    };
  }, [fileMenuOpen]);

  const toggleFileMenu = () => {
    if (!fileMenuOpen) setFileMenuPlacement(placeFileMenu(fileMenuTriggerRef.current));
    setFileMenuOpen((open) => !open);
  };
  const runFileCommand = (command: () => void) => {
    setFileMenuOpen(false);
    command();
  };

  return (
    <header className="top-toolbar">
      <div className="brand-mark" aria-label="CalabiYau Map Engine">
        <img className="brand-mark-logo" src="/map-engine-logo.png" alt="" draggable={false} />
        <img className="brand-mark-icon" src="/map-engine-mark.png" alt="" draggable={false} />
      </div>
      <div className="toolbar-group">
        <div className="file-menu-root" ref={fileMenuRootRef}>
          <button
            ref={fileMenuTriggerRef}
            type="button"
            className="tool-button file-menu-trigger"
            title="文件"
            aria-label="文件"
            aria-haspopup="menu"
            aria-expanded={fileMenuOpen}
            disabled={busy || props.prefabEditing}
            onClick={toggleFileMenu}
          >
            <FolderOpen size={17} />
            <span>文件</span>
            <ChevronDown className="file-menu-chevron" size={14} aria-hidden="true" />
          </button>
          <div
            className="file-menu"
            role="menu"
            aria-label="文件"
            hidden={!fileMenuOpen}
            style={{
              left: fileMenuPlacement.left,
              top: fileMenuPlacement.top,
              maxHeight: fileMenuPlacement.maxHeight,
            }}
          >
            <button className="file-menu-item" type="button" role="menuitem" title="创建项目" disabled={busy || props.prefabEditing} onClick={() => runFileCommand(() => props.onCreateProject?.())}>
              <FilePlus2 size={17} aria-hidden="true" />
              <span>创建项目</span>
            </button>
            <button className="file-menu-item" type="button" role="menuitem" title={openTitle} disabled={busy || props.prefabEditing} onClick={() => runFileCommand(props.onOpen)}>
              <FolderOpen size={17} aria-hidden="true" />
              <span>打开项目</span>
            </button>
            <div className="file-menu-separator" role="separator" />
            <button
              className={`file-menu-item${props.editDirty ? " is-active" : ""}`}
              type="button"
              role="menuitem"
              title={saveTitle}
              disabled={!props.editDirty || props.projectReadOnly || props.prefabEditing || busy}
              onClick={() => runFileCommand(props.onSave)}
            >
              <Save size={17} aria-hidden="true" />
              <span>{saveLabel}</span>
              {inputMode === "desktop" ? <kbd>{key("editor-save")}</kbd> : null}
            </button>
            {props.canOverwrite ? <button
              className={`file-menu-item${props.editDirty ? " is-active" : ""}`}
              type="button"
              role="menuitem"
              title="另存 .cugc 项目副本"
              disabled={!props.editDirty || props.projectReadOnly || props.prefabEditing || busy}
              onClick={() => runFileCommand(() => props.onSaveCopy?.())}
            >
              <SaveAll size={17} aria-hidden="true" />
              <span>另存 .cugc 项目副本</span>
            </button> : null}
            <button
              className="file-menu-item"
              type="button"
              role="menuitem"
              title="导出为 .data"
              disabled={!props.hasScene || props.projectReadOnly || props.prefabEditing || busy}
              onClick={() => runFileCommand(() => props.onExportData?.())}
            >
              <FileDown size={17} aria-hidden="true" />
              <span>导出为 .data</span>
            </button>
          </div>
        </div>
        {fileAccessMode === "directory" ? <ToolButton title="刷新目录" disabled={busy} onClick={props.onRefresh}><RefreshCw size={17} /></ToolButton> : null}
      </div>
      <div className="toolbar-group toolbar-group--divided">
        <ToolButton title={commandTitle("返回默认视角", "home")} disabled={!props.hasScene} onClick={props.onHome}><Home size={17} /></ToolButton>
        <ToolButton title="NavMesh" active={props.navmeshVisible} disabled={!props.navmeshAvailable || props.prefabEditing} onClick={props.onToggleNavmesh}><Navigation size={17} /></ToolButton>
        <ToolButton title="网格" active={props.gridVisible} onClick={props.onToggleGrid}><Grid3X3 size={17} /></ToolButton>
        <ToolButton title="Actor 占位对象" active={props.actorsVisible} onClick={props.onToggleActors}><Box size={17} /></ToolButton>
        <ToolButton title="显示零厚度玻璃柱" active={props.zeroScaleGlassVisible === true} pressed={props.zeroScaleGlassVisible === true} onClick={() => props.onToggleZeroScaleGlass?.()}><PanelsTopLeft size={17} /></ToolButton>
      </div>
      {/* Editing sits in its own group next to the scene toggles rather than by
          the file commands: what it changes is what a click in the viewport
          means, which is a property of the view, not of the file. */}
      {/* 中文：编辑模式与场景开关同组：它改的是点击语义，而不是文件内容。 */}
      <div className="toolbar-group toolbar-group--divided">
        <ToolButton title={commandTitle("编辑模式", "edit-mode")} active={props.editing} disabled={!props.hasScene || props.projectReadOnly || props.prefabEditing} onClick={props.onToggleEditing}>
          <PencilRuler size={17} /><span>编辑</span>
        </ToolButton>
      </div>
      {/* The tools ride next to the switch that turns them on, and only while it
          is on: they are the answer to "what does a click do", which is the same
          question 编辑 asks, and a builder reaches for them far more often than
          for anything in a column that can be folded away or scrolled off.
          Outside edit mode they would be four dead buttons. */}
      {props.editing ? <div className="toolbar-group" role="group" aria-label="编辑工具">
        {EDIT_TOOLS.map((tool) => <ToolButton
          key={tool.id}
          title={inputMode === "touch"
            ? tool.id === "select"
              ? `${tool.label}：单指轻触选择物件，拖动已选物件可移动`
              : `${tool.label}：单指轻触或拖动操作`
            : tool.id === "select"
              ? `${tool.label}（${key(`tool-${tool.id}` as ShortcutCommandId)}）：左键单选，中键拖动或单击两点选择区域`
              : `${tool.label}（${key(`tool-${tool.id}` as ShortcutCommandId)}）：左键操作`}
          active={props.tool === tool.id}
          pressed={props.tool === tool.id}
          disabled={props.projectReadOnly}
          onClick={() => props.onTool(tool.id)}
        >{TOOL_ICONS[tool.id]}<span>{tool.label}</span></ToolButton>)}
      </div> : null}
      <div className="toolbar-spacer" />
      {/* Undo and redo stay at the far end as editing-history commands. File
          persistence and export live in the 文件 menu at the start of the bar.

          This is the only place undo and redo appear. The editor panel used to
          carry a second pair with its own disabled rule, which meant the same
          command was greyed out in one place and live in the other. */}
      <div className="toolbar-group">
        <ToolButton
          title={commandTitle(props.undoLabel ? `撤销${props.undoLabel}` : "撤销", "editor-undo")}
          disabled={props.projectReadOnly || !props.editing || !props.canUndo}
          onClick={props.onUndo}
        ><Undo2 size={17} /></ToolButton>
        <ToolButton
          title={commandTitle(props.redoLabel ? `重做${props.redoLabel}` : "重做", "editor-redo")}
          disabled={props.projectReadOnly || !props.editing || !props.canRedo}
          onClick={props.onRedo}
        ><Redo2 size={17} /></ToolButton>
      </div>
      {/* The far end of the bar is where the map itself is described, rather
          than any one view of it: what the file is called, how big it is, which
          mode, ground and sky it carries. It is a dialog because it is about the
          map, not about the column the side panel happens to be showing. */}
      <div className="toolbar-group toolbar-group--divided">
        <ToolButton
          title="地图设置"
          active={props.mapSettingsOpen}
          expanded={props.mapSettingsOpen}
          disabled={props.projectReadOnly || props.prefabEditing}
          onClick={props.onMapSettings}
        ><SlidersHorizontal size={17} /><span>地图设置</span></ToolButton>
      </div>
    </header>
  );
}
