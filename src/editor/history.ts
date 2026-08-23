import type { ShortcutCommandId } from "../state/shortcutStore";
import type { EditDrag } from "./drag";

/**
 * Editor commands that must wait until a live pointer gesture commits.
 *
 * This includes read-only copy because it is still an editor route whose
 * selection or region could otherwise describe a half-finished transaction.
 * Movement commands stay in this list too: SceneController may consume them
 * into the live preview, but App must never also send that press to the model.
 * Camera and help commands are deliberately absent.
 */
export const EDIT_GESTURE_BLOCKED_COMMANDS: readonly ShortcutCommandId[] = [
  "edit-mode",
  "tool-select", "tool-place", "tool-paint", "tool-erase", "tool-transform", "tool-connect",
  "transform-translate", "transform-rotate", "transform-scale",
  "editor-undo", "editor-redo", "editor-save",
  "editor-copy", "editor-cut", "editor-paste", "editor-duplicate", "editor-delete", "editor-cancel",
  "editor-rotate-clockwise", "editor-rotate-counterclockwise",
  "editor-move-left", "editor-move-right", "editor-move-forward", "editor-move-backward",
  "editor-move-up", "editor-move-down",
  "selection-parameters", "tower-module-settings",
  "region-apply",
];

/** No history traversal may race a gesture whose final state is not committed yet. */
export function historyAvailable(drag: EditDrag | null): boolean {
  return drag === null;
}

/** Timeline traversal waits for every live gesture and cooperative edit job to release the model. */
export function historyJumpAvailable(drag: EditDrag | null, editJobActive: boolean): boolean {
  return drag === null && !editJobActive;
}
