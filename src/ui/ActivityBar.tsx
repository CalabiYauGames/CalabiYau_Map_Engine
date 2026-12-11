// 中文：左侧常驻活动栏：切换侧栏视图（工作区/编辑器/工具）并打开设置。
import { BookOpen, FolderTree, PencilRuler, Settings, Wrench } from "lucide-react";
import type { SidePanelView } from "../state/workspaceStore";

interface ActivityBarProps {
  panelOpen: boolean;
  panelView: SidePanelView;
  workspaceCount: number;
  settingsOpen: boolean;
  /** Whether edit mode is armed, so the strip shows it even when collapsed. */
  editing: boolean;
  onShowPanel(view: SidePanelView): void;
  onToggleSettings(): void;
}

/**
 * The always-present icon strip on the far left.
 *
 * Panel visibility lives here rather than in the top toolbar or on a floating
 * edge handle: the bar never moves, so the control for a hidden panel sits
 * exactly where the panel itself will appear, and a collapsed workspace still
 * shows how many maps it holds.
 *
 * The buttons switch the side column between views rather than each owning
 * their own column: two panels side by side would leave the viewport a slot,
 * and the two are never needed at once.
 *
 * The settings button is pinned to the bottom, away from the panel toggles it
 * has nothing in common with -- it opens a dialog rather than a column.
 */
export function ActivityBar({ panelOpen, panelView, workspaceCount, settingsOpen, editing, onShowPanel, onToggleSettings }: ActivityBarProps) {
  const views: { view: SidePanelView; icon: React.ReactNode; name: string; badge?: number; lit?: boolean }[] = [
    { view: "maps", icon: <FolderTree size={19} />, name: "工作区", badge: workspaceCount },
    { view: "edit", icon: <PencilRuler size={19} />, name: "世界编辑器", lit: editing },
    { view: "tools", icon: <Wrench size={19} />, name: "工具" },
  ];
  return <nav className="activity-bar" aria-label="侧边栏">
    {views.map((item) => {
      const active = panelOpen && panelView === item.view;
      const label = `${active ? "隐藏" : "显示"}${item.name}`;
      return <button
        key={item.view}
        // 中文：active 表示侧栏正显示该视图，lit 表示编辑器已激活，两者独立。
        // `is-armed` is not `is-active`: one says the column is showing this
        // panel, the other says the viewport is in edit mode, and the whole
        // point of the second is that it is true while the panel is collapsed.
        className={`activity-button${active ? " is-active" : ""}${item.lit ? " is-armed" : ""}`}
        type="button"
        title={item.lit ? `${label}（编辑中）` : label}
        aria-label={item.badge ? `${label}（${item.badge}）` : label}
        aria-pressed={active}
        onClick={() => onShowPanel(item.view)}
      >
        {item.icon}
        {item.badge ? <span className="activity-badge">{item.badge}</span> : null}
      </button>;
    })}
    <div className="activity-spacer" aria-hidden="true" />
    <a className="activity-button" href="/guide.html" target="_blank" rel="noopener" title="使用指南（新标签页）" aria-label="使用指南（新标签页）">
      <BookOpen size={19} aria-hidden="true" />
    </a>
    <button
      className={`activity-button${settingsOpen ? " is-active" : ""}`}
      type="button"
      title="设置"
      aria-label="设置"
      aria-haspopup="dialog"
      aria-expanded={settingsOpen}
      onClick={onToggleSettings}
    >
      <Settings size={19} />
    </button>
  </nav>;
}
