// 中文：编辑态切换时自动切到对应侧栏（进入编辑 → 编辑器，退出 → 工作区）。
import type { SidePanelView } from "../state/workspaceStore";

/** Panel to force for an edit-state transition, or null when initial state is already coherent. */
export function panelForEditState(
  previousEditing: boolean | null,
  editing: boolean,
  currentView: SidePanelView,
): SidePanelView | null {
  if (previousEditing === editing) return null;
  if (previousEditing === null && !editing && currentView !== "edit") return null;
  return editing ? "edit" : "maps";
}
