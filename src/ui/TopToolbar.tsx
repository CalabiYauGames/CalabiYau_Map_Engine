import {
  Box,
  Eraser,
  FolderOpen,
  Grid3X3,
  Home,
  Move3D,
  MousePointer2,
  Navigation,
  PaintBucket,
  PencilRuler,
  Plus,
  Redo2,
  RefreshCw,
  Save,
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

interface TopToolbarProps {
  phase: ViewerPhase;
  hasScene: boolean;
  /** Whether the map settings dialog is up, so its button can show it. */
  mapSettingsOpen: boolean;
  navmeshAvailable: boolean;
  navmeshVisible: boolean;
  gridVisible: boolean;
  actorsVisible: boolean;
  editing: boolean;
  editDirty: boolean;
  /** A real directory handle exists; false means 保存 creates a copy/download. */
  canOverwrite?: boolean;
  /** Which tool a click in the viewport is armed with. */
  tool: EditTool;
  canUndo: boolean;
  canRedo: boolean;
  /** What the next undo would take back, so the button can name it. */
  undoLabel: string | null;
  redoLabel: string | null;
  onOpen(): void;
  onMapSettings(): void;
  onRefresh(): void;
  onHome(): void;
  onToggleNavmesh(): void;
  onToggleGrid(): void;
  onToggleActors(): void;
  onToggleEditing(): void;
  onTool(tool: EditTool): void;
  onUndo(): void;
  onRedo(): void;
  onSave(): void;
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
  const busy = props.phase === "importing" || props.phase === "exporting-data";
  const bindings = useShortcutStore((state) => state.bindings);
  const inputMode = useInputInterfaceMode();
  const fileAccessMode = useMapFileAccessMode();
  const key = (command: ShortcutCommandId): string => shortcutLabel(command, bindings);
  const commandTitle = (label: string, command: ShortcutCommandId): string => (
    inputMode === "desktop" ? `${label} (${key(command)})` : label
  );
  return (
    <header className="top-toolbar">
      <div className="brand-mark" aria-label="CalabiYau Map Engine">
        <img className="brand-mark-logo" src="/map-engine-logo.png" alt="" draggable={false} />
        <img className="brand-mark-icon" src="/map-engine-mark.png" alt="" draggable={false} />
      </div>
      <div className="toolbar-group">
        <ToolButton title={fileAccessMode === "picker" ? "选择地图文件" : "地图目录"} disabled={busy} onClick={props.onOpen}><FolderOpen size={17} /><span>打开</span></ToolButton>
        {fileAccessMode === "directory" ? <ToolButton title="刷新目录" disabled={busy} onClick={props.onRefresh}><RefreshCw size={17} /></ToolButton> : null}
      </div>
      <div className="toolbar-group toolbar-group--divided">
        <ToolButton title={commandTitle("返回默认视角", "home")} disabled={!props.hasScene} onClick={props.onHome}><Home size={17} /></ToolButton>
        <ToolButton title="NavMesh" active={props.navmeshVisible} disabled={!props.navmeshAvailable} onClick={props.onToggleNavmesh}><Navigation size={17} /></ToolButton>
        <ToolButton title="网格" active={props.gridVisible} onClick={props.onToggleGrid}><Grid3X3 size={17} /></ToolButton>
        <ToolButton title="Actor 占位对象" active={props.actorsVisible} onClick={props.onToggleActors}><Box size={17} /></ToolButton>
      </div>
      {/* Editing sits in its own group next to the scene toggles rather than by
          the file commands: what it changes is what a click in the viewport
          means, which is a property of the view, not of the file. */}
      <div className="toolbar-group toolbar-group--divided">
        <ToolButton title={commandTitle("编辑模式", "edit-mode")} active={props.editing} disabled={!props.hasScene} onClick={props.onToggleEditing}>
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
          onClick={() => props.onTool(tool.id)}
        >{TOOL_ICONS[tool.id]}<span>{tool.label}</span></ToolButton>)}
      </div> : null}
      <div className="toolbar-spacer" />
      {/* Undo, redo and save are about the file, so they keep the far end of the
          bar with 地图设置 rather than sitting among the view toggles.

          This is the only place undo and redo appear. The editor panel used to
          carry a second pair with its own disabled rule, which meant the same
          command was greyed out in one place and live in the other. */}
      <div className="toolbar-group">
        <ToolButton
          title={commandTitle(props.undoLabel ? `撤销${props.undoLabel}` : "撤销", "editor-undo")}
          disabled={!props.editing || !props.canUndo}
          onClick={props.onUndo}
        ><Undo2 size={17} /></ToolButton>
        <ToolButton
          title={commandTitle(props.redoLabel ? `重做${props.redoLabel}` : "重做", "editor-redo")}
          disabled={!props.editing || !props.canRedo}
          onClick={props.onRedo}
        ><Redo2 size={17} /></ToolButton>
        <ToolButton
          title={commandTitle(props.canOverwrite ? "保存修改" : fileAccessMode === "picker" ? "另存或下载修改" : "另存修改", "editor-save")}
          active={props.editDirty}
          disabled={!props.editDirty || busy}
          onClick={props.onSave}
        ><Save size={17} /></ToolButton>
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
          onClick={props.onMapSettings}
        ><SlidersHorizontal size={17} /><span>地图设置</span></ToolButton>
      </div>
    </header>
  );
}
