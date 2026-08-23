import type { ShortcutCommandId } from "../state/shortcutStore";
import type { EditDrag } from "./drag";

/**
 * Editor commands that must wait until a held stroke closes its history group.
 *
 * This includes read-only copy because it is still an editor route whose
 * selection or region could otherwise describe a half-finished transaction.
 * Camera and help commands are deliberately absent.
 */
export const STROKE_BLOCKED_COMMANDS: readonly ShortcutCommandId[] = [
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

/** A held stroke is one unfinished history entry, so it cannot be traversed. */
export function historyAvailable(drag: EditDrag | null): boolean {
  return drag?.kind !== "stroke";
}

/** Timeline traversal waits for every live gesture and cooperative edit job to release the model. */
export function historyJumpAvailable(drag: EditDrag | null, editJobActive: boolean): boolean {
  return drag === null && !editJobActive;
}
