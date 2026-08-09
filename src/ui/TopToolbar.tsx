import { Box, Download, FolderOpen, Grid3X3, Home, Navigation, RefreshCw } from "lucide-react";
import type { ViewerPhase } from "../api/contracts";

interface TopToolbarProps {
  phase: ViewerPhase;
  hasScene: boolean;
  canExport: boolean;
  navmeshAvailable: boolean;
  navmeshVisible: boolean;
  gridVisible: boolean;
  actorsVisible: boolean;
  onOpen(): void;
  onExport(): void;
  onRefresh(): void;
  onFrame(): void;
  onToggleNavmesh(): void;
  onToggleGrid(): void;
  onToggleActors(): void;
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
      <div className="brand-mark" aria-label="CalabiYau Map Engine"><img src="/map-engine-mark.png" alt="" /><span>Map Engine</span></div>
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
      <div className="toolbar-spacer" />
      <div className="toolbar-group">
        <ToolButton title="导出 .data" disabled={!props.canExport || busy} onClick={props.onExport}><Download size={17} /><span>导出</span></ToolButton>
      </div>
    </header>
  );
}
