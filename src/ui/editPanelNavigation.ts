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
