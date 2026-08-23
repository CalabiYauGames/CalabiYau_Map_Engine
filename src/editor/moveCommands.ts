import type { ShortcutCommandId } from "../state/shortcutStore";
import type { Cell } from "./cells";

/**
 * The cell-space meaning of the editor's six movement commands.
 *
 * Kept outside the app and viewport so a live pointer preview and an already
 * committed selection cannot drift into two different ideas of "left". The
 * first four are the horizontal arrow-key nudges; the final pair remain the
 * third-axis Page Up / Page Down commands.
 */
export const MOVE_COMMANDS: readonly [ShortcutCommandId, readonly [...Cell]][] = [
  ["editor-move-left", [1, 0, 0]],
  ["editor-move-right", [-1, 0, 0]],
  ["editor-move-forward", [0, 1, 0]],
  ["editor-move-backward", [0, -1, 0]],
  ["editor-move-up", [0, 0, 1]],
  ["editor-move-down", [0, 0, -1]],
];

/** Commands that offset a live drag without taking over its third-axis lift. */
export const LIVE_NUDGE_COMMANDS = MOVE_COMMANDS.slice(0, 4);

/** Resolve the first matching movement command without tying the mapping to a DOM event. */
export function matchedMoveDelta(
  matches: (command: ShortcutCommandId) => boolean,
  commands: readonly [ShortcutCommandId, readonly [...Cell]][] = MOVE_COMMANDS,
): Cell | null {
  const delta = commands.find(([command]) => matches(command))?.[1];
  return delta ? [...delta] : null;
}
