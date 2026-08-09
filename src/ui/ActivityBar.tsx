import { FolderTree } from "lucide-react";

interface ActivityBarProps {
  workspaceOpen: boolean;
  workspaceCount: number;
  onToggleWorkspace(): void;
}

/**
 * The always-present icon strip on the far left.
 *
 * Panel visibility lives here rather than in the top toolbar or on a floating
 * edge handle: the bar never moves, so the control for a hidden panel sits
 * exactly where the panel itself will appear, and a collapsed workspace still
 * shows how many maps it holds.
 */
export function ActivityBar({ workspaceOpen, workspaceCount, onToggleWorkspace }: ActivityBarProps) {
  const label = workspaceOpen ? "隐藏工作区" : "显示工作区";
  return <nav className="activity-bar" aria-label="侧边栏">
    <button
      className={`activity-button${workspaceOpen ? " is-active" : ""}`}
      type="button"
      title={label}
      aria-label={workspaceCount > 0 ? `${label}（${workspaceCount}）` : label}
      aria-pressed={workspaceOpen}
      onClick={onToggleWorkspace}
    >
      <FolderTree size={19} />
      {workspaceCount > 0 ? <span className="activity-badge">{workspaceCount}</span> : null}
    </button>
  </nav>;
}
