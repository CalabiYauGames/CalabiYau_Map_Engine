import { Box, Download, FolderOpen, Grid3X3, Home, Navigation, PencilRuler, Redo2, RefreshCw, Save, Undo2 } from "lucide-react";
import type { ViewerPhase } from "../api/contracts";

interface TopToolbarProps {
  phase: ViewerPhase;
  hasScene: boolean;
  canExport: boolean;
  navmeshAvailable: boolean;
  navmeshVisible: boolean;
  gridVisible: boolean;
  actorsVisible: boolean;
  editing: boolean;
  editDirty: boolean;
  canUndo: boolean;
  canRedo: boolean;
  onOpen(): void;
  onExport(): void;
  onRefresh(): void;
  onFrame(): void;
  onToggleNavmesh(): void;
  onToggleGrid(): void;
  onToggleActors(): void;
  onToggleEditing(): void;
  onUndo(): void;
  onRedo(): void;
  onSave(): void;
}

interface ToolButtonProps {
  title: string;
  active?: boolean;
  disabled?: boolean;
  onClick(): void;
  children: React.ReactNode;
}

function ToolButton({ title, active, disabled, onClick, children }: ToolButtonProps) {
  return <button className={`tool-button${active ? " is-active" : ""}`} title={title} aria-label={title} disabled={disabled} onClick={onClick}>{children}</button>;
}

export function TopToolbar(props: TopToolbarProps) {
  const busy = props.phase === "importing" || props.phase === "exporting-data";
  return (
    <header className="top-toolbar">
      <div className="brand-mark" aria-label="CalabiYau Map Engine"><img src="/map-engine-mark.png" alt="" draggable={false} /><span>Map Engine</span></div>
      <div className="toolbar-group">
        <ToolButton title="地图目录" disabled={busy} onClick={props.onOpen}><FolderOpen size={17} /><span>打开</span></ToolButton>
        <ToolButton title="刷新目录" disabled={busy} onClick={props.onRefresh}><RefreshCw size={17} /></ToolButton>
      </div>
      <div className="toolbar-group toolbar-group--scene">
        <ToolButton title="全图取景 (Home)" disabled={!props.hasScene} onClick={props.onFrame}><Home size={17} /></ToolButton>
        <ToolButton title="NavMesh" active={props.navmeshVisible} disabled={!props.navmeshAvailable} onClick={props.onToggleNavmesh}><Navigation size={17} /></ToolButton>
        <ToolButton title="网格" active={props.gridVisible} onClick={props.onToggleGrid}><Grid3X3 size={17} /></ToolButton>
        <ToolButton title="Actor 占位对象" active={props.actorsVisible} onClick={props.onToggleActors}><Box size={17} /></ToolButton>
      </div>
      {/* Editing sits in its own group next to the scene toggles rather than by
          the file commands: what it changes is what a click in the viewport
          means, which is a property of the view, not of the file. */}
      <div className="toolbar-group toolbar-group--scene">
        <ToolButton title="编辑模式 (E)" active={props.editing} disabled={!props.hasScene} onClick={props.onToggleEditing}>
          <PencilRuler size={17} /><span>编辑</span>
        </ToolButton>
        <ToolButton title="撤销 (Ctrl+Z)" disabled={!props.editing || !props.canUndo} onClick={props.onUndo}><Undo2 size={17} /></ToolButton>
        <ToolButton title="重做 (Ctrl+Y)" disabled={!props.editing || !props.canRedo} onClick={props.onRedo}><Redo2 size={17} /></ToolButton>
        <ToolButton title="保存修改 (Ctrl+S)" active={props.editDirty} disabled={!props.editDirty || busy} onClick={props.onSave}><Save size={17} /></ToolButton>
      </div>
      <div className="toolbar-spacer" />
      <div className="toolbar-group">
        <ToolButton title="导出 .data" disabled={!props.canExport || busy} onClick={props.onExport}><Download size={17} /><span>导出</span></ToolButton>
      </div>
    </header>
  );
}
